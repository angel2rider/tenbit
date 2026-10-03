//! Filename analyzer — guesses a video's quality from its filename, size and
//! duration.
//!
//! Two passes:
//!   1. **Rules** — deterministic parsing of the filename (resolution, codec,
//!      HDR, audio, source, container) plus a bitrate estimate from size +
//!      duration, and a size-tier sanity check against what that resolution
//!      normally looks like. Fast, free, always available.
//!   2. **Gemini AI (optional)** — when `GEMINI_API_KEY` is set, the filename
//!      is sent to Gemini for a second opinion. Used to refine ambiguous
//!      cases (weird release-group tags, non-standard naming) and to produce
//!      a plain-language note. Non-fatal: if the AI call fails or times out,
//!      the rule-based result is returned as-is.

use anyhow::{Context, Result};
use colored::*;
use serde::Serialize;

/// The full analysis of one video filename.
#[derive(Debug, Clone, Serialize)]
pub struct AnalyzeResult {
    pub filename: String,
    pub title: String,
    pub year: Option<u32>,
    /// "2160p" / "1080p" / "720p" / "480p" / "Unknown" — the display tier.
    pub resolution: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    /// "SDR" / "HDR10" / "HDR10+" / "Dolby Vision" / "HLG" / "Unknown".
    pub hdr: String,
    pub bit_depth: Option<u32>,
    /// e.g. "TrueHD Atmos 7.1" / "EAC3 5.1" / "AAC 2.0" / "Unknown".
    pub audio: String,
    pub audio_channels: Option<u32>,
    /// "BluRay" / "REMUX" / "WEB-DL" / "WEBRip" / "HDTV" / "DVD" / "Unknown".
    pub source: String,
    pub container: String,
    pub size_bytes: Option<u64>,
    pub size_label: Option<String>,
    pub duration_secs: Option<u64>,
    /// Estimated average bitrate, Mbps (size ÷ duration).
    pub bitrate_mbps: Option<f64>,
    /// Human label: "42.3 Mbps" or a heuristic note when no duration is known.
    pub bitrate_label: Option<String>,
    /// "Reference" / "Premium" / "High" / "Good" / "Fair" / "Low".
    pub quality_grade: String,
    /// 0–100 composite score.
    pub quality_score: u32,
    pub badges: Vec<String>,
    /// 0.0–1.0 — how many signals the filename actually carried.
    pub confidence: f64,
    pub ai_used: bool,
    pub ai_notes: Option<String>,
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/// Analyze a filename. `size`/`duration` are optional (they sharpen the
/// bitrate estimate). `no_ai` forces rule-based only.
pub async fn analyze(
    filename: &str,
    size: Option<u64>,
    duration: Option<u64>,
    no_ai: bool,
) -> Result<AnalyzeResult> {
    let mut result = rule_based(filename, size, duration);

    if !no_ai && std::env::var("GEMINI_API_KEY").is_ok() {
        match gemini_pass(&result).await {
            Ok(Some(mut ai)) => {
                // AI wins on the fields it actually filled; rules keep
                // everything else. Recompute the grade on merged data.
                merge_ai(&mut result, &mut ai);
                result.ai_used = true;
                result.ai_notes = ai.notes;
                recompute_grade(&mut result);
            }
            Ok(None) => {}
            Err(e) => {
                // Non-fatal — keep the rule-based result.
                result.ai_notes = Some(format!("AI pass failed (using rules): {e}"));
            }
        }
    }

    Ok(result)
}

/// CLI entry: `tenbit analyze <filename> [--size N] [--duration S] [--no-ai]`
pub async fn run_analyze_cli(
    filename: &str,
    size: Option<u64>,
    duration: Option<u64>,
    no_ai: bool,
) -> Result<()> {
    let res = analyze(filename, size, duration, no_ai).await?;

    println!();
    println!("{}", "Filename Analysis".bright_cyan().bold());
    println!();
    println!("  {}", res.filename.dimmed());
    println!();
    println!(
        "  {}  {}{}",
        "Title".bright_black(),
        res.title.bright_white().bold(),
        res
            .year
            .map(|y| format!(" ({})", y))
            .unwrap_or_default()
            .bright_white()
    );

    // Badges
    if !res.badges.is_empty() {
        println!(
            "  {}  {}",
            "Badges".bright_black(),
            res.badges
                .iter()
                .map(|b| format!("[{}]", b.yellow()))
                .collect::<Vec<_>>()
                .join(" ")
        );
    }

    println!();
    println!(
        "  {:<12} {}",
        "Resolution".bright_black(),
        if res.width > 0 {
            format!("{}×{}", res.width, res.height)
        } else {
            res.resolution.clone()
        }
    );
    println!("  {:<12} {}", "Codec".bright_black(), res.codec);
    println!("  {:<12} {}", "HDR".bright_black(), res.hdr);
    if let Some(bd) = res.bit_depth {
        println!("  {:<12} {}-bit", "Bit depth".bright_black(), bd);
    }
    println!("  {:<12} {}", "Audio".bright_black(), res.audio);
    println!("  {:<12} {}", "Source".bright_black(), res.source);
    println!("  {:<12} {}", "Container".bright_black(), res.container);
    if let Some(sz) = &res.size_label {
        println!("  {:<12} {}", "Size".bright_black(), sz);
    }
    if let Some(bl) = &res.bitrate_label {
        println!("  {:<12} {}", "Bitrate".bright_black(), bl);
    }

    println!();
    let grade_color: Box<dyn Fn(&str) -> ColoredString> = match res.quality_grade.as_str() {
        "Reference" => Box::new(|s| s.bright_green().bold()),
        "Premium" => Box::new(|s| s.green().bold()),
        "High" => Box::new(|s| s.cyan().bold()),
        "Good" => Box::new(|s| s.yellow().bold()),
        "Fair" => Box::new(|s| s.magenta().bold()),
        _ => Box::new(|s| s.red().bold()),
    };
    println!(
        "  {}  {}/100  ({})  [{} confidence]",
        "Quality".bright_black(),
        res.quality_score.to_string().bright_white().bold(),
        grade_color(&res.quality_grade),
        format!("{:.0}%", res.confidence * 100.0).bright_black()
    );

    if res.ai_used {
        println!(
            "  {}",
            "(enhanced by Gemini AI)".to_string().bright_black()
        );
    }
    if let Some(note) = &res.ai_notes {
        println!();
        println!("  {} {}", "[NOTE]".bright_black(), note.dimmed());
    }
    println!();
    Ok(())
}

// ---------------------------------------------------------------------------
// Rule-based pass
// ---------------------------------------------------------------------------

fn rule_based(filename: &str, size: Option<u64>, duration: Option<u64>) -> AnalyzeResult {
    let upper = filename.to_uppercase();

    // --- Container ---
    let container = filename
        .rsplit('.')
        .next()
        .map(|e| e.to_lowercase())
        .unwrap_or_default();

    // --- Resolution tier + exact dimensions ---
    let (res_tier, width, height) = detect_resolution(&upper);

    // --- Codec ---
    let codec = if upper.contains("AV1") {
        "AV1".to_string()
    } else if upper.contains("HEVC")
        || upper.contains("X265")
        || upper.contains("H.265")
        || upper.contains("H265")
    {
        "HEVC".to_string()
    } else if upper.contains("VP9") {
        "VP9".to_string()
    } else if upper.contains("X264")
        || upper.contains("H.264")
        || upper.contains("H264")
        || upper.contains("AVC")
    {
        "H264".to_string()
    } else {
        "Unknown".to_string()
    };

    // --- HDR flavor ---
    let hdr = if upper.contains("DOLBY VISION") || upper.contains(".DV.") || upper.contains("-DV-") {
        "Dolby Vision".to_string()
    } else if upper.contains("HDR10+") || upper.contains("HDR10PLUS") || upper.contains("DV.HDR10") {
        "HDR10+".to_string()
    } else if upper.contains("HDR10") {
        "HDR10".to_string()
    } else if upper.contains("HLG") {
        "HLG".to_string()
    } else if upper.contains("HDR") {
        "HDR10".to_string()
    } else {
        "SDR".to_string()
    };

    // --- Bit depth ---
    let bit_depth = if upper.contains("12BIT") || upper.contains("12-BIT") {
        Some(12)
    } else if upper.contains("10BIT") || upper.contains("10-BIT") {
        Some(10)
    } else if upper.contains("8BIT") || upper.contains("8-BIT") {
        Some(8)
    } else if hdr != "SDR" && hdr != "Unknown" {
        // HDR content is almost always 10-bit
        Some(10)
    } else {
        None
    };

    // --- Audio ---
    let (audio, audio_channels) = detect_audio(&upper);

    // --- Source ---
    let source = if upper.contains("REMUX") {
        "REMUX".to_string()
    } else if upper.contains("BLURAY") || upper.contains("BDRIP") || upper.contains("BDREMUX") {
        "BluRay".to_string()
    } else if upper.contains("WEB-DL")
        || upper.contains("WEBDL")
        || upper.contains("WEB.DL")
        || upper.contains("TRUEWEB")
    {
        "WEB-DL".to_string()
    } else if upper.contains("WEBRIP") || upper.contains("WEB-RIP") {
        "WEBRip".to_string()
    } else if upper.contains("HDTV") {
        "HDTV".to_string()
    } else if upper.contains("DVDRIP") || upper.contains("DVD") {
        "DVD".to_string()
    } else if upper.contains("CAM") || upper.contains("TELESYNC") || upper.contains("TS.") {
        "CAM".to_string()
    } else {
        "Unknown".to_string()
    };

    // --- Title + year ---
    let meta = crate::hf::parse_filename_metadata(filename);
    let year = meta.year;
    let title = crate::hf::extract_movie_name(filename);

    // --- Bitrate estimate ---
    let (bitrate_mbps, bitrate_label, size_tier_note) =
        estimate_bitrate(&res_tier, &codec, &hdr, size, duration, width, height);

    let mut result = AnalyzeResult {
        filename: filename.to_string(),
        title,
        year,
        resolution: res_tier.clone(),
        width,
        height,
        codec,
        hdr,
        bit_depth,
        audio,
        audio_channels,
        source,
        container,
        size_bytes: size,
        size_label: size.map(format_size),
        duration_secs: duration,
        bitrate_mbps,
        bitrate_label,
        quality_grade: String::new(),
        quality_score: 0,
        badges: Vec::new(),
        confidence: 0.0,
        ai_used: false,
        ai_notes: size_tier_note,
    };

    recompute_grade(&mut result);
    result
}

/// Parse the resolution tier and exact pixel dimensions from a filename.
/// Handles both explicit resolutions ("2160P", "1080P") and WxH patterns
/// ("3840x1608", "1920X800").
fn detect_resolution(upper: &str) -> (String, u32, u32) {
    // Explicit WxH first — most reliable when present.
    for (w, h) in [(3840u32, 2160u32), (2560, 1440), (1920, 1080), (1280, 720), (854, 480)] {
        let pat = format!("{}X{}", w, h);
        let pat_dot = format!(".{}.", w);
        if upper.contains(&pat) || upper.contains(&pat_dot) {
            return (tier_for(w, h), w, h);
        }
    }
    // Width-only patterns (ultrawide releases often label just the width).
    for w in [3840u32, 1920, 1280, 854] {
        if upper.contains(&format!("{}X", w)) || upper.contains(&format!(".{}.", w)) {
            return (tier_for(w, 0), w, 0);
        }
    }
    if upper.contains("2160P") || upper.contains("4K") {
        ("2160p".to_string(), 3840, 2160)
    } else if upper.contains("1080P") || upper.contains("FHD") {
        ("1080p".to_string(), 1920, 1080)
    } else if upper.contains("720P") || upper.contains("HD ") {
        ("720p".to_string(), 1280, 720)
    } else if upper.contains("480P") {
        ("480p".to_string(), 854, 480)
    } else {
        ("Unknown".to_string(), 0, 0)
    }
}

fn tier_for(width: u32, height: u32) -> String {
    let w = if width > 0 { width } else { height * 16 / 9 };
    if w >= 3840 {
        "2160p".to_string()
    } else if w >= 2560 {
        "1440p".to_string()
    } else if w >= 1920 {
        "1080p".to_string()
    } else if w >= 1280 {
        "720p".to_string()
    } else if w >= 854 {
        "480p".to_string()
    } else {
        "Unknown".to_string()
    }
}

/// Parse the audio codec + channel count.
fn detect_audio(upper: &str) -> (String, Option<u32>) {
    let channels = if upper.contains("7.1") || upper.contains("8CH") {
        Some(8)
    } else if upper.contains("5.1") || upper.contains("6CH") {
        Some(6)
    } else if upper.contains("2.0") || upper.contains("2CH") || upper.contains("STEREO") {
        Some(2)
    } else {
        None
    };

    let base = if upper.contains("ATMOS") {
        if upper.contains("TRUEHD") || upper.contains("TRUE-HD") {
            "TrueHD Atmos"
        } else {
            "Atmos"
        }
    } else if upper.contains("TRUEHD") || upper.contains("TRUE-HD") {
        "TrueHD"
    } else if upper.contains("DTS-HD") || upper.contains("DTS-HDMA") || upper.contains("DTS-HD MA") {
        "DTS-HD MA"
    } else if upper.contains("DTS:X") || upper.contains("DTSX") {
        "DTS:X"
    } else if upper.contains("DTS") {
        "DTS"
    } else if upper.contains("DDP") || upper.contains("EAC3") || upper.contains("DD+") || upper.contains("E-AC3") {
        "EAC3"
    } else if upper.contains("AC3") || upper.contains("DD5.1") || upper.contains("DOLBY DIGITAL") {
        "AC3"
    } else if upper.contains("AAC") {
        "AAC"
    } else if upper.contains("OPUS") {
        "Opus"
    } else if upper.contains("MP3") {
        "MP3"
    } else {
        "Unknown"
    };

    let ch_label = match channels {
        Some(8) => "7.1",
        Some(6) => "5.1",
        Some(2) => "2.0",
        _ => "",
    };

    let audio = if base == "Unknown" {
        if ch_label.is_empty() {
            "Unknown".to_string()
        } else {
            format!("Unknown {ch_label}")
        }
    } else if ch_label.is_empty() {
        base.to_string()
    } else {
        format!("{base} {ch_label}")
    };

    (audio, channels)
}

// ---------------------------------------------------------------------------
// Bitrate + size-tier heuristics
// ---------------------------------------------------------------------------

/// Typical average bitrate range (Mbps) for a given resolution tier + codec.
fn expected_bitrate_range(res_tier: &str, codec: &str, hdr: &str) -> (f64, f64) {
    let (lo, hi) = match res_tier {
        "2160p" => {
            if hdr != "SDR" && hdr != "Unknown" {
                (18.0, 60.0)
            } else {
                (15.0, 45.0)
            }
        }
        "1440p" => (10.0, 30.0),
        "1080p" => (5.0, 16.0),
        "720p" => (2.5, 8.0),
        "480p" => (1.0, 4.0),
        _ => (4.0, 20.0),
    };
    // HEVC/AV1 are ~40% more efficient than H264 at the same quality.
    match codec {
        "HEVC" | "AV1" => (lo * 0.7, hi * 0.7),
        _ => (lo, hi),
    }
}

/// Estimate the average bitrate from size + duration. When the duration is
/// unknown, assume a typical ~2h runtime so a size-tier sanity check can
/// still run (noted as an estimate in the label).
fn estimate_bitrate(
    res_tier: &str,
    codec: &str,
    hdr: &str,
    size: Option<u64>,
    duration: Option<u64>,
    _width: u32,
    _height: u32,
) -> (Option<f64>, Option<String>, Option<String>) {
    let size = match size {
        Some(s) if s > 0 => s,
        _ => return (None, None, None),
    };

    // A movie file is at least a few hundred MB at any resolution. Tiny sizes
    // mean the unit was wrong (e.g. "3.22" parsed as 3 bytes instead of GB) —
    // don't produce a misleading bitrate, tell the user instead.
    if size < 10_000_000 {
        return (
            None,
            None,
            Some(format!(
                "File size ({}) looks wrong for a movie — check the unit (bare numbers are treated as GB).",
                format_size(size)
            )),
        );
    }

    if let Some(d) = duration {
        if d > 0 {
            let mbps = (size as f64 * 8.0) / (d as f64 * 1_000_000.0);
            return (
                Some(mbps),
                Some(format!("{:.1} Mbps (from size ÷ duration)", mbps)),
                size_tier_note(mbps, res_tier, codec, hdr),
            );
        }
    }

    // No duration — assume ~2h for a sanity check and note the assumption.
    let assumed_secs = 2.0 * 3600.0;
    let mbps = (size as f64 * 8.0) / (assumed_secs * 1_000_000.0);
    (
        Some(mbps),
        Some(format!("~{:.1} Mbps (assuming ~2h runtime)", mbps)),
        size_tier_note(mbps, res_tier, codec, hdr),
    )
}

/// Compare the (assumed) bitrate against what this resolution normally looks
/// like, and produce a human note when something is off.
fn size_tier_note(mbps: f64, res_tier: &str, codec: &str, hdr: &str) -> Option<String> {
    let (lo, hi) = expected_bitrate_range(res_tier, codec, hdr);
    if mbps >= hi * 1.3 {
        Some(format!(
            "Size implies ~{mbps:.1} Mbps — well above the typical {lo:.0}–{hi:.0} Mbps for {res_tier} {codec}{}; likely a high-bitrate remux.",
            if hdr != "SDR" && hdr != "Unknown" { format!(" {hdr}") } else { String::new() }
        ))
    } else if mbps < lo * 0.6 {
        Some(format!(
            "Size implies only ~{mbps:.1} Mbps — below the typical {lo:.0}–{hi:.0} Mbps for {res_tier} {codec}{}; likely a soft re-encode, quality will suffer.",
            if hdr != "SDR" && hdr != "Unknown" { format!(" {hdr}") } else { String::new() }
        ))
    } else {
        None
    }
}

pub fn format_size(bytes: u64) -> String {
    const GB: f64 = 1_000_000_000.0;
    const MB: f64 = 1_000_000.0;
    const KB: f64 = 1_000.0;
    if bytes as f64 >= GB {
        format!("{:.1} GB", bytes as f64 / GB)
    } else if bytes as f64 >= MB {
        format!("{:.1} MB", bytes as f64 / MB)
    } else if bytes as f64 >= KB {
        format!("{:.1} KB", bytes as f64 / KB)
    } else {
        format!("{bytes} B")
    }
}

// ---------------------------------------------------------------------------
// Quality grading
// ---------------------------------------------------------------------------

fn recompute_grade(res: &mut AnalyzeResult) {
    let mut s: i32 = 0;
    let mut signals = 0;

    // Resolution (biggest driver)
    match res.resolution.as_str() {
        "2160p" => {
            s += 70;
            signals += 1;
        }
        "1440p" => {
            s += 52;
            signals += 1;
        }
        "1080p" => {
            s += 45;
            signals += 1;
        }
        "720p" => {
            s += 25;
            signals += 1;
        }
        "480p" => {
            s += 10;
            signals += 1;
        }
        _ => s += 30,
    }

    // HDR
    match res.hdr.as_str() {
        "Dolby Vision" => {
            s += 15;
            signals += 1;
        }
        "HDR10+" => {
            s += 13;
            signals += 1;
        }
        "HDR10" => {
            s += 10;
            signals += 1;
        }
        "HLG" => {
            s += 8;
            signals += 1;
        }
        _ => {}
    }

    // Codec
    match res.codec.as_str() {
        "AV1" => {
            s += 6;
            signals += 1;
        }
        "HEVC" => {
            s += 5;
            signals += 1;
        }
        "VP9" => {
            s += 4;
            signals += 1;
        }
        "H264" => signals += 1,
        _ => {}
    }

    // Bit depth
    if let Some(bd) = res.bit_depth {
        if bd >= 10 {
            s += 3;
        }
        signals += 1;
    }

    // Audio
    if res.audio.contains("Atmos") || res.audio.contains("TrueHD") || res.audio.contains("DTS-HD MA") {
        s += 8;
        signals += 1;
    } else if res.audio.contains("DTS") || res.audio.contains("EAC3") {
        s += 5;
        signals += 1;
    } else if res.audio.contains("AC3") || res.audio.contains("AAC") {
        s += 1;
        signals += 1;
    } else if res.audio != "Unknown" {
        signals += 1;
    }

    // Source
    match res.source.as_str() {
        "REMUX" => {
            s += 10;
            signals += 1;
        }
        "BluRay" => {
            s += 7;
            signals += 1;
        }
        "WEB-DL" => {
            s += 5;
            signals += 1;
        }
        "WEBRip" => {
            signals += 1;
        }
        "HDTV" => {
            s -= 3;
            signals += 1;
        }
        "CAM" => {
            s -= 20;
            signals += 1;
        }
        _ => {}
    }

    // Bitrate factor vs expectation
    if let Some(mbps) = res.bitrate_mbps {
        let (lo, hi) = expected_bitrate_range(&res.resolution, &res.codec, &res.hdr);
        if mbps >= hi * 1.3 {
            s += 8;
        } else if mbps >= lo {
            s += 6;
        } else if mbps < lo * 0.6 {
            s -= 12;
        } else {
            s -= 4;
        }
    }

    // IMAX tag
    let upper = res.filename.to_uppercase();
    if upper.contains("IMAX") {
        s += 3;
    }

    let score = s.clamp(0, 100) as u32;
    res.quality_score = score;
    res.quality_grade = match score {
        85..=100 => "Reference".to_string(),
        70..=84 => "Premium".to_string(),
        55..=69 => "High".to_string(),
        40..=54 => "Good".to_string(),
        25..=39 => "Fair".to_string(),
        _ => "Low".to_string(),
    };

    // Confidence: ratio of known signals out of the ~7 meaningful ones.
    let total_signals = 7;
    res.confidence = (signals.min(total_signals) as f64 / total_signals as f64).clamp(0.0, 1.0);

    res.badges = build_badges(res);
}

fn build_badges(res: &AnalyzeResult) -> Vec<String> {
    let mut badges = Vec::new();
    match res.resolution.as_str() {
        "2160p" => badges.push("4K".to_string()),
        "1440p" => badges.push("1440p".to_string()),
        "1080p" => badges.push("1080p".to_string()),
        "720p" => badges.push("720p".to_string()),
        "480p" => badges.push("480p".to_string()),
        _ => {}
    }
    match res.hdr.as_str() {
        "Dolby Vision" => badges.push("DV".to_string()),
        "HDR10+" => badges.push("HDR10+".to_string()),
        "HDR10" => badges.push("HDR10".to_string()),
        _ => {}
    }
    if let Some(bd) = res.bit_depth {
        if bd >= 10 {
            badges.push(format!("{bd}-bit"));
        }
    }
    if res.audio.contains("Atmos") {
        badges.push("Atmos".to_string());
    } else if res.audio.contains("TrueHD") {
        badges.push("TrueHD".to_string());
    } else if res.audio.contains("DTS-HD MA") {
        badges.push("DTS-HD MA".to_string());
    }
    if res.source == "REMUX" {
        badges.push("REMUX".to_string());
    }
    match res.codec.as_str() {
        "HEVC" => badges.push("HEVC".to_string()),
        "AV1" => badges.push("AV1".to_string()),
        "H264" => badges.push("H.264".to_string()),
        _ => {}
    }
    let upper = res.filename.to_uppercase();
    if upper.contains("IMAX") {
        badges.push("IMAX".to_string());
    }
    badges
}

// ---------------------------------------------------------------------------
// Gemini AI pass
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Serialize, serde::Deserialize)]
struct AiGuess {
    title: Option<String>,
    year: Option<u32>,
    resolution: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    codec: Option<String>,
    hdr: Option<String>,
    bit_depth: Option<u32>,
    audio: Option<String>,
    audio_channels: Option<u32>,
    source: Option<String>,
    container: Option<String>,
    notes: Option<String>,
}

/// Send a prompt to Gemini and return the parsed JSON text (or None when the
/// API key is missing / the model had nothing useful to say). Errors are
/// non-fatal: 429/5xx (capacity/rate limits) fall back silently, everything
/// else is surfaced so callers can log why AI was skipped.
async fn gemini_json(prompt: &str) -> Result<Option<serde_json::Value>> {
    let key = match std::env::var("GEMINI_API_KEY") {
        Ok(k) if !k.trim().is_empty() => k.trim().to_string(),
        _ => return Ok(None),
    };

    let body = serde_json::json!({
        "contents": [{ "parts": [{ "text": prompt }] }],
        "generationConfig": { "temperature": 0.0, "responseMimeType": "application/json" }
    });

    // gemini-2.0-flash was retired June 2026 and the 2.5 line is closed to
    // new users — default to the current stable model (gemini-3.6-flash).
    // Override with GEMINI_MODEL if Google rotates models again.
    let model = std::env::var("GEMINI_MODEL").unwrap_or_else(|_| "gemini-3.6-flash".to_string());
    let url = format!("https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .context("failed to build Gemini client")?;

    let resp = client
        .post(url)
        .header("x-goog-api-key", key.clone())
        .query(&[("key", key)])
        .json(&body)
        .send()
        .await
        .context("Gemini request failed")?;

    let status = resp.status();
    let text = resp.text().await.context("Gemini response read failed")?;
    if !status.is_success() {
        // Transient capacity/rate errors are expected — fall back silently.
        if status.as_u16() == 429 || status.as_u16() == 500 || status.as_u16() == 503 {
            return Ok(None);
        }
        anyhow::bail!("Gemini returned HTTP {status}: {}", text.chars().take(300).collect::<String>());
    }

    let v: serde_json::Value = serde_json::from_str(&text).context("Gemini returned non-JSON")?;
    let part = v
        .pointer("/candidates/0/content/parts/0/text")
        .and_then(|t| t.as_str())
        .unwrap_or("{}");

    // Gemini sometimes wraps JSON in markdown fences — strip them.
    let part = part
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();

    let parsed: serde_json::Value = serde_json::from_str(part).context("Gemini JSON schema mismatch")?;
    Ok(Some(parsed))
}

/// Ask Gemini for a structured second opinion on the filename. Returns None
/// when the API key is missing; errors are non-fatal (caller falls back).
async fn gemini_pass(rules: &AnalyzeResult) -> Result<Option<AiGuess>> {
    let mut prompt = format!(
        "You are a video-release filename analyzer. Given the filename below, extract the technical details.\n\
         Rules:\n\
         - Only fill a field when you are confident from the filename. Use null otherwise.\n\
         - resolution: '2160p'|'1440p'|'1080p'|'720p'|'480p'|null\n\
         - hdr: 'SDR'|'HDR10'|'HDR10+'|'Dolby Vision'|'HLG'|null\n\
         - codec: 'HEVC'|'H264'|'AV1'|'VP9'|null\n\
         - audio: short form like 'TrueHD Atmos 7.1', 'EAC3 5.1', 'AAC 2.0'\n\
         - source: 'REMUX'|'BluRay'|'WEB-DL'|'WEBRip'|'HDTV'|'CAM'|null\n\
         - title: clean movie title without year or release tags\n\
         - notes: one short sentence ONLY if something is unusual (e.g. weird naming, soft re-encode indicator, mismatch between size and resolution). Otherwise null.\n\
         Respond ONLY with JSON matching this schema:\n\
         {{\"title\": string|null, \"year\": int|null, \"resolution\": string|null, \"width\": int|null, \"height\": int|null, \"codec\": string|null, \"hdr\": string|null, \"bit_depth\": int|null, \"audio\": string|null, \"audio_channels\": int|null, \"source\": string|null, \"container\": string|null, \"notes\": string|null}}\n\n\
         Filename: {}\n",
        rules.filename
    );
    // Only give Gemini a sane size so it doesn't comment on wrong-unit input.
    if let Some(sz) = rules.size_bytes {
        if sz >= 10_000_000 {
            prompt.push_str(&format!("File size: {} bytes ({})\n", sz, format_size(sz)));
        }
    }
    if let Some(d) = rules.duration_secs {
        prompt.push_str(&format!("Duration: {} seconds\n", d));
    }

    let Some(v) = gemini_json(&prompt).await? else {
        return Ok(None);
    };
    let guess: AiGuess = serde_json::from_value(v).context("Gemini JSON schema mismatch")?;
    Ok(Some(guess))
}

/// Ask Gemini to identify the canonical movie title + year from a release
/// filename. Used during sync as a smart-match fallback when TMDb's own
/// search can't find the film (messy scene names, regional titles, typos).
/// Returns `(title, year)` — year may be None if the filename carries no
/// year and Gemini isn't sure.
pub async fn gemini_identify_movie(filename: &str) -> Result<Option<(String, Option<u32>)>> {
    let prompt = format!(
        "You are a movie-identification assistant. Given a video-release filename, return the canonical movie title and its release year.\n\
         Rules:\n\
         - title: the plain movie title as it appears on TMDb/IMDb. Strip year, resolution, codec, audio, release-group and site tags (e.g. \"(Movies4u.Foo).Jawan.2023.1080p.Multi.Audio.EXT-CUT.WEB-DL.ESub.mkv\" -> \"Jawan\").\n\
         - year: the release year (4 digits) if clearly present or well-known, else null.\n\
         - If the filename does not name a real movie, respond with null for both.\n\
         Respond ONLY with JSON: {{\"title\": string|null, \"year\": int|null}}\n\n\
         Filename: {}\n",
        filename
    );

    let Some(v) = gemini_json(&prompt).await? else {
        return Ok(None);
    };
    let title = v.get("title").and_then(|t| t.as_str()).map(|s| s.trim().to_string());
    let year = v.get("year").and_then(|y| y.as_u64()).map(|y| y as u32);
    let title = title.filter(|t| !t.is_empty() && t != "null");
    if title.is_none() && year.is_none() {
        return Ok(None);
    }
    Ok(Some((title.unwrap_or_default(), year)))
}

/// Merge the AI's guesses into the rule-based result.
///
/// Policy: the rules are deterministic and calibrated, so the AI only fills
/// GAPS — fields the rules left Unknown/empty. It never overrides a parsed
/// value (e.g. the AI saying "DD 5.1" instead of the cleaner "AC3 5.1" must
/// not win). Its real value is the free-text `notes` and resolving fields
/// the rules couldn't.
fn merge_ai(res: &mut AnalyzeResult, ai: &mut AiGuess) {
    if res.title.is_empty() {
        if let Some(t) = ai.title.take() {
            let t = t.trim();
            if !t.is_empty() {
                res.title = t.to_string();
            }
        }
    }
    if res.year.is_none() {
        if let Some(y) = ai.year.take() {
            res.year = Some(y);
        }
    }
    if res.resolution == "Unknown" || res.width == 0 {
        if let Some(r) = ai.resolution.take() {
            let r = r.trim().to_lowercase();
            if !r.is_empty() && r != "unknown" {
                res.resolution = r;
                if res.width == 0 {
                    let dims = match res.resolution.as_str() {
                        "2160p" => (3840, 2160),
                        "1440p" => (2560, 1440),
                        "1080p" => (1920, 1080),
                        "720p" => (1280, 720),
                        "480p" => (854, 480),
                        _ => (0, 0),
                    };
                    res.width = dims.0;
                    res.height = dims.1;
                }
            }
        }
    }
    if res.width == 0 {
        if let Some(w) = ai.width.take() {
            if w > 0 {
                res.width = w;
            }
        }
    }
    if res.height == 0 {
        if let Some(h) = ai.height.take() {
            if h > 0 {
                res.height = h;
            }
        }
    }
    if res.codec == "Unknown" {
        if let Some(c) = ai.codec.take() {
            let c = c.trim().to_uppercase();
            if !c.is_empty() {
                res.codec = c;
            }
        }
    }
    if res.hdr == "SDR" || res.hdr == "Unknown" {
        if let Some(h) = ai.hdr.take() {
            let h = h.trim();
            if !h.is_empty() && h != "null" && h != "unknown" {
                res.hdr = h.to_string();
            }
        }
    }
    if res.bit_depth.is_none() {
        if let Some(bd) = ai.bit_depth.take() {
            if (8..=12).contains(&bd) {
                res.bit_depth = Some(bd);
            }
        }
    }
    if res.audio == "Unknown" || res.audio.starts_with("Unknown") {
        if let Some(a) = ai.audio.take() {
            let a = a.trim();
            if !a.is_empty() && a != "Unknown" {
                res.audio = a.to_string();
            }
        }
    }
    if res.audio_channels.is_none() {
        if let Some(ch) = ai.audio_channels.take() {
            if ch > 0 && ch <= 16 {
                res.audio_channels = Some(ch);
            }
        }
    }
    if res.source == "Unknown" {
        if let Some(s) = ai.source.take() {
            let s = s.trim();
            if !s.is_empty() && s != "Unknown" {
                res.source = s.to_string();
            }
        }
    }
    if res.container.is_empty() {
        if let Some(c) = ai.container.take() {
            let c = c.trim().to_lowercase();
            if !c.is_empty() {
                res.container = c;
            }
        }
    }
}
