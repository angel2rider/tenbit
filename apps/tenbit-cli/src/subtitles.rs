//! Subtitles sync & redundancy pipeline:
//! 1. Query Vidara stream API to extract auto-generated WebVTT (.vtt) tracks.
//! 2. Download each subtitle locally to a temporary scratch path.
//! 3. Upload and store permanently in the Hugging Face bucket (`subtitles/...`).
//! 4. Upload directly to Byse (`/upload/sub`) so Byse's player has native subtitles.
//! 5. Track state in `subtitles.json` for persistence, redundancy, and fast resume.

use anyhow::{Context, Result};
use chrono::Utc;
use colored::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;

use crate::byse::{ByseClient, ByseState};
use crate::hf::slugify;
use crate::manifest::{read_manifest, Manifest};
use crate::vidara::{VidaraClient, VidaraState};

pub const SUBTITLES_STATE_FILE: &str = "subtitles.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleTrack {
    pub language_raw: String,
    pub language_clean: String,
    pub hf_path: String,
    pub vidara_url: String,
    pub byse_uploaded: bool,
    pub file_size: u64,
    pub synced_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamSubtitleEntry {
    pub stream: String,
    pub vidara_file_code: Option<String>,
    pub byse_file_code: Option<String>,
    pub tracks: Vec<SubtitleTrack>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SubtitlesState {
    pub streams: HashMap<String, StreamSubtitleEntry>,
    pub updated_at: Option<String>,
}

impl SubtitlesState {
    pub fn load() -> Result<Self> {
        let candidates = [
            "/opt/tenbit/subtitles.json",
            "state/subtitles.json",
            SUBTITLES_STATE_FILE,
        ];
        for path in &candidates {
            if Path::new(path).exists() {
                let content = std::fs::read_to_string(path)
                    .with_context(|| format!("Failed to read {}", path))?;
                let state: SubtitlesState = serde_json::from_str(&content)
                    .with_context(|| format!("Failed to parse {}", path))?;
                return Ok(state);
            }
        }
        Ok(Self::default())
    }

    pub fn save(&mut self) -> Result<()> {
        self.updated_at = Some(Utc::now().to_rfc3339());
        let json = serde_json::to_string_pretty(self)
            .context("Failed to serialize subtitles state")?;

        let mut written = false;
        let candidates = [
            SUBTITLES_STATE_FILE,
            "state/subtitles.json",
            "/opt/tenbit/subtitles.json",
        ];
        for path in &candidates {
            if let Some(parent) = Path::new(path).parent() {
                if !parent.as_os_str().is_empty() && !parent.exists() {
                    continue;
                }
            }
            if let Ok(_) = std::fs::write(path, &json) {
                written = true;
            }
        }
        if !written {
            std::fs::write(SUBTITLES_STATE_FILE, &json)
                .with_context(|| format!("Failed to write {}", SUBTITLES_STATE_FILE))?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SubtitleSyncProgress {
    pub running: bool,
    pub current: usize,
    pub total: usize,
    pub current_stream: Option<String>,
    pub message: String,
    pub error: Option<String>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub synced_tracks: usize,
    pub byse_tracks: usize,
}

static SUBTITLE_PROGRESS: std::sync::OnceLock<std::sync::Arc<tokio::sync::RwLock<SubtitleSyncProgress>>> = std::sync::OnceLock::new();

pub fn progress_handle() -> std::sync::Arc<tokio::sync::RwLock<SubtitleSyncProgress>> {
    SUBTITLE_PROGRESS.get_or_init(|| std::sync::Arc::new(tokio::sync::RwLock::new(SubtitleSyncProgress::default()))).clone()
}

pub async fn get_sync_progress() -> SubtitleSyncProgress {
    let p = progress_handle();
    let res = p.read().await.clone();
    res
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleLanguageCount {
    pub language: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleStats {
    pub total_streams_probed: usize,
    pub streams_with_subtitles: usize,
    pub total_hf_tracks: usize,
    pub total_byse_tracks: usize,
    pub total_bytes: u64,
    pub last_updated: Option<String>,
    pub top_languages: Vec<SubtitleLanguageCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleStreamItem {
    pub stream: String,
    pub title: String,
    pub media_type: String, // "movie" | "show"
    pub resolution: String,
    pub file_size: u64,
    pub vidara_file_code: Option<String>,
    pub vidara_ready: bool,
    pub byse_file_code: Option<String>,
    pub byse_ready: bool,
    pub tracks_count: usize,
    pub byse_tracks_count: usize,
    pub languages: Vec<String>,
    pub tracks: Vec<SubtitleTrack>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitlesOverview {
    pub stats: SubtitleStats,
    pub streams: Vec<SubtitleStreamItem>,
    pub progress: SubtitleSyncProgress,
}

/// Normalize language name to standard Byse-accepted language label.
pub fn clean_byse_language(raw: &str) -> Option<&'static str> {
    let lower = raw.trim().to_lowercase();
    if lower.starts_with("english") || lower.starts_with("eng") {
        Some("English")
    } else if lower.starts_with("hindi") || lower.starts_with("hin") {
        Some("Hindi")
    } else if lower.starts_with("tamil") || lower.starts_with("tam") {
        Some("Tamil")
    } else if lower.starts_with("telugu") || lower.starts_with("tel") {
        Some("Telugu")
    } else if lower.starts_with("spanish") || lower.starts_with("spa") {
        Some("Spanish")
    } else if lower.starts_with("french") || lower.starts_with("fra") || lower.starts_with("fre") {
        Some("French")
    } else if lower.starts_with("german") || lower.starts_with("deu") || lower.starts_with("ger") {
        Some("German")
    } else if lower.starts_with("italian") || lower.starts_with("ita") {
        Some("Italian")
    } else if lower.starts_with("portuguese") || lower.starts_with("por") {
        Some("Portuguese")
    } else if lower.starts_with("russian") || lower.starts_with("rus") {
        Some("Russian")
    } else if lower.starts_with("chinese") || lower.starts_with("zho") || lower.starts_with("chi") {
        Some("Chinese")
    } else if lower.starts_with("japanese") || lower.starts_with("jpn") {
        Some("Japanese")
    } else if lower.starts_with("korean") || lower.starts_with("kor") {
        Some("Korean")
    } else if lower.starts_with("arabic") || lower.starts_with("ara") {
        Some("Arabic")
    } else if lower.starts_with("turkish") || lower.starts_with("tur") {
        Some("Turkish")
    } else if lower.starts_with("norwegian") || lower.starts_with("nor") {
        Some("Norwegian")
    } else if lower.starts_with("dutch") || lower.starts_with("nld") || lower.starts_with("dut") {
        Some("Dutch")
    } else if lower.starts_with("polish") || lower.starts_with("pol") {
        Some("Polish")
    } else if lower.starts_with("swedish") || lower.starts_with("swe") {
        Some("Swedish")
    } else if lower.starts_with("danish") || lower.starts_with("dan") {
        Some("Danish")
    } else if lower.starts_with("finnish") || lower.starts_with("fin") {
        Some("Finnish")
    } else if lower.starts_with("hebrew") || lower.starts_with("heb") {
        Some("Hebrew")
    } else if lower.starts_with("indonesian") || lower.starts_with("ind") {
        Some("Indonesian")
    } else if lower.starts_with("thai") || lower.starts_with("tha") {
        Some("Thai")
    } else if lower.starts_with("malayalam") || lower.starts_with("mal") {
        Some("Malayalam")
    } else if lower.starts_with("kannada") || lower.starts_with("kan") {
        Some("Kannada")
    } else {
        None
    }
}

/// Score a subtitle track's quality/preference based on its raw name.
/// Higher is better.
/// Full English/SDH/Default tracks get high scores; regional (e.g. ME) and forced tracks get low scores.
pub fn track_priority(raw: &str) -> i32 {
    let lower = raw.trim().to_lowercase();
    if lower.contains("forced") {
        return 10;
    }
    if lower.contains("(me)") || lower.contains("middle east") {
        return 20;
    }
    let mut score = 50;
    if lower.contains("[default]") || lower.contains("(default)") {
        score += 50;
    } else if lower.contains("(sdh)") {
        score += 45;
    } else if lower.contains("(org)") || lower.contains("[org]") {
        score += 40;
    } else if lower.contains("(cc)") {
        score += 35;
    } else if lower == "english" || lower == "hindi" || lower == "tamil" || lower == "telugu" || lower == "spanish" || lower == "french" || lower == "german" {
        score += 35;
    }
    score
}

/// Construct a Byse embed URL with external subtitle tracks as query parameters:
/// `https://bysefujedu.com/e/{file_code}?c1_file={url}&c1_label={label}&c2_file=...`
/// Sorts English as c1 if available, followed by other selected tracks.
pub fn build_byse_embed_url(base_embed_url_or_code: &str, tracks: &[SubtitleTrack]) -> String {
    let base = if base_embed_url_or_code.starts_with("http://") || base_embed_url_or_code.starts_with("https://") {
        base_embed_url_or_code.split('?').next().unwrap_or(base_embed_url_or_code).to_string()
    } else {
        format!("{}/{}", crate::byse::embed_base(), base_embed_url_or_code)
    };

    if tracks.is_empty() {
        return base;
    }

    // Deduplicate by clean language, picking the highest priority track per language
    let mut best_by_lang: HashMap<String, &SubtitleTrack> = HashMap::new();
    for track in tracks {
        let lang = if !track.language_clean.is_empty() && track.language_clean != "Unknown" {
            track.language_clean.clone()
        } else {
            clean_byse_language(&track.language_raw)
                .map(|s| s.to_string())
                .unwrap_or_else(|| track.language_raw.clone())
        };

        match best_by_lang.get(&lang) {
            Some(existing) => {
                let new_prio = track_priority(&track.language_raw);
                let existing_prio = track_priority(&existing.language_raw);
                // Prefer higher score, or larger file size on tie (full dialogue over tiny forced tracks)
                if new_prio > existing_prio || (new_prio == existing_prio && track.file_size > existing.file_size) {
                    best_by_lang.insert(lang, track);
                }
            }
            None => {
                best_by_lang.insert(lang, track);
            }
        }
    }

    let mut selected_tracks: Vec<&SubtitleTrack> = best_by_lang.into_values().collect();

    // Sort tracks: English always first (c1), then alphabetical by language
    selected_tracks.sort_by(|a, b| {
        let a_is_eng = a.language_clean.eq_ignore_ascii_case("English");
        let b_is_eng = b.language_clean.eq_ignore_ascii_case("English");
        b_is_eng.cmp(&a_is_eng).then_with(|| a.language_clean.cmp(&b.language_clean))
    });

    let mut query_params = Vec::new();
    for (idx, track) in selected_tracks.iter().enumerate() {
        let n = idx + 1;
        let sub_url = if !track.vidara_url.is_empty() {
            track.vidara_url.clone()
        } else if !track.hf_path.is_empty() {
            let rel_path = track
                .hf_path
                .strip_prefix("subtitles/")
                .unwrap_or(&track.hf_path)
                .trim_start_matches('/');
            let worker = std::env::var("TENBIT_WORKER_URL")
                .unwrap_or_else(|_| "https://tenbit.thegt.dpdns.org".to_string());
            format!("{}/api/subtitles/{}", worker.trim_end_matches('/'), rel_path)
        } else {
            continue;
        };
        let label = &track.language_clean;
        query_params.push(format!(
            "c{}_file={}&c{}_label={}",
            n,
            crate::byse::url_encode(&sub_url),
            n,
            crate::byse::url_encode(label)
        ));
    }

    if query_params.is_empty() {
        base
    } else {
        format!("{}?{}", base, query_params.join("&"))
    }
}

/// Convert raw language name to a safe slug for filenames.
/// "English (SDH)" -> "english-sdh", "English [Default]" -> "english", "Hindi" -> "hindi"
pub fn slugify_language(raw: &str) -> String {
    let cleaned = raw
        .replace("[Default]", "")
        .replace("[default]", "")
        .replace('(', " ")
        .replace(')', " ")
        .trim()
        .to_string();
    let s = slugify(&cleaned);
    if s.is_empty() {
        "sub".to_string()
    } else {
        s
    }
}

/// Determine standard HF bucket destination path for a subtitle track.
pub fn determine_hf_sub_path(manifest: Option<&Manifest>, stream_path: &str, lang_slug: &str) -> String {
    if let Some(m) = manifest {
        // Check movies
        for movie in &m.movies {
            for v in &movie.versions {
                if v.stream.eq_ignore_ascii_case(stream_path) {
                    let movie_slug = slugify(&movie.title);
                    return format!("subtitles/movies/{}/{}.vtt", movie_slug, lang_slug);
                }
            }
        }
        // Check TV shows
        for show in &m.shows {
            for season in &show.seasons {
                for ep in &season.episodes {
                    if ep.stream.eq_ignore_ascii_case(stream_path) {
                        let show_slug = slugify(&show.title);
                        return format!(
                            "subtitles/shows/{}/s{:02}e{:02}/{}.vtt",
                            show_slug, season.seasonNumber, ep.episodeNumber, lang_slug
                        );
                    }
                }
            }
        }
    }

    // Fallback: use filename stem
    let stem = Path::new(stream_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(stream_path);
    format!("subtitles/streams/{}/{}.vtt", slugify(stem), lang_slug)
}

/// Upload multiple files to Hugging Face bucket in a single batch session using `api.batch_bucket_files`.
/// This completely bypasses the ~2.5s Python CLI startup penalty per file by uploading dozens or hundreds of files in 1 shot.
pub async fn upload_batch_to_hf_bucket(items: &[(std::path::PathBuf, String)]) -> Result<()> {
    if items.is_empty() {
        return Ok(());
    }

    let bucket = std::env::var("HF_BUCKET").unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string());
    let token = std::env::var("HF_TOKEN").context("HF_TOKEN environment variable not set")?;

    let payload = serde_json::json!({
        "bucket": bucket,
        "token": token.trim(),
        "adds": items.iter().map(|(p, dest)| (p.to_string_lossy().to_string(), dest.clone())).collect::<Vec<_>>()
    });

    let script = r#"
import sys, json
from huggingface_hub import HfApi

data = json.load(sys.stdin)
bucket = data['bucket']
token = data['token']
adds = data['adds']

api = HfApi(token=token)
api.batch_bucket_files(bucket, add=adds, token=token)
"#;

    let mut child = tokio::process::Command::new("python3")
        .args(["-c", script])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .context("Failed to spawn python3 for batch Hugging Face upload")?;

    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let json_bytes = serde_json::to_vec(&payload)?;
        stdin.write_all(&json_bytes).await?;
        stdin.flush().await?;
    }

    let output = child.wait_with_output().await
        .context("Failed to wait for python3 batch HF upload")?;

    if !output.status.success() {
        let err_msg = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("Batch HF bucket upload failed: {}", err_msg);
    }

    Ok(())
}

/// Upload a single file to Hugging Face bucket (fallback via `upload_batch_to_hf_bucket` or `hf buckets cp`).
pub async fn upload_file_to_hf_bucket(local_path: &Path, hf_dest_rel_path: &str) -> Result<()> {
    if let Ok(()) = upload_batch_to_hf_bucket(&[(local_path.to_path_buf(), hf_dest_rel_path.to_string())]).await {
        return Ok(());
    }

    let bucket = std::env::var("HF_BUCKET").unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string());
    let token = std::env::var("HF_TOKEN").context("HF_TOKEN environment variable not set")?;
    let dest_uri = format!("hf://buckets/{}/{}", bucket, hf_dest_rel_path);

    let mut cmd = tokio::process::Command::new("hf");
    cmd.args(["buckets", "cp", &local_path.to_string_lossy(), &dest_uri, "--token", token.trim()]);
    cmd.stdout(Stdio::null()).stderr(Stdio::null());

    let status = cmd.status().await
        .context("Failed to invoke `hf` CLI — ensure `hf` is installed on PATH")?;

    if !status.success() {
        anyhow::bail!("`hf buckets cp` exited with status {}", status);
    }
    Ok(())
}

struct IntermediateTrack {
    raw_lang: String,
    clean_lang: Option<String>,
    hf_path: String,
    vidara_url: String,
    temp_file: std::path::PathBuf,
    file_size: u64,
    byse_uploaded: bool,
}

struct IntermediateStream {
    stream: String,
    vidara_file_code: String,
    byse_file_code: Option<String>,
    tracks: Vec<IntermediateTrack>,
    query_failed: bool,
}

/// Run full subtitle extraction, HF bucket backup, and Byse sync.
pub async fn run_subtitles_sync(
    stream_filter: Option<&str>,
    limit: Option<usize>,
    dry_run: bool,
    force: bool,
) -> Result<()> {
    println!("\n{}", "=== Subtitle Sync & Redundancy Pipeline (High Performance) ===".bright_cyan().bold());

    let vidara_client = VidaraClient::new().context("Failed to init VidaraClient (check VIDARA_API_KEY)")?;
    let byse_client = ByseClient::new().ok();
    let manifest = read_manifest("manifest.json").ok()
        .or_else(|| read_manifest("state/manifest.json").ok())
        .or_else(|| read_manifest("/opt/tenbit/manifest.json").ok())
        .map(std::sync::Arc::new);

    let vidara_state = VidaraState::load().unwrap_or_default();
    let mut byse_state = ByseState::load().unwrap_or_default();
    let mut sub_state = SubtitlesState::load().unwrap_or_default();

    let mut candidates: Vec<(String, String)> = Vec::new();
    for (stream, v_entry) in &vidara_state.entries {
        if !v_entry.canplay && v_entry.status != "ready" {
            continue;
        }
        if let Some(filter) = stream_filter {
            let filter_lower = filter.to_lowercase();
            if !stream.to_lowercase().contains(&filter_lower) {
                continue;
            }
        }

        let byse_entry = byse_state.entries.get(stream);
        let byse_ready = byse_entry.map(|e| e.canplay || e.status == "ready").unwrap_or(false);

        // Skip only if already fully synced with valid tracks and English (if available)
        if !force {
            if let Some(existing) = sub_state.streams.get(stream) {
                let has_eng = existing.tracks.iter().any(|t| t.language_clean == "English");
                // Only skip if it actually has tracks and English is present (or non-Byse), and Byse uploads completed
                if !existing.tracks.is_empty() && has_eng && (!byse_ready || existing.tracks.iter().all(|t| t.byse_uploaded)) {
                    continue;
                }
            }
        }

        candidates.push((stream.clone(), v_entry.file_code.clone()));
    }

    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    let _total_candidates = candidates.len();
    let to_process = if let Some(lim) = limit {
        candidates.into_iter().take(lim).collect::<Vec<_>>()
    } else {
        candidates
    };

    let progress = progress_handle();
    {
        let mut prog = progress.write().await;
        *prog = SubtitleSyncProgress {
            running: true,
            current: 0,
            total: to_process.len(),
            current_stream: None,
            message: format!("Processing {} streams for subtitles in high-performance batches…", to_process.len()),
            error: None,
            started_at: Some(Utc::now().to_rfc3339()),
            finished_at: None,
            synced_tracks: sub_state.streams.values().map(|s| s.tracks.len()).sum(),
            byse_tracks: sub_state.streams.values().flat_map(|s| &s.tracks).filter(|t| t.byse_uploaded).count(),
        };
    }

    println!(
        "Found {} streams to sync (already synced skipped). Batch concurrency: 5 streams/batch.",
        to_process.len().to_string().bright_cyan().bold()
    );

    let temp_dir = std::env::temp_dir().join("tenbit_subtitles");
    std::fs::create_dir_all(&temp_dir)?;

    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()?;

    let mut streams_synced = 0usize;
    let mut total_synced_tracks = 0usize;
    let mut total_byse_uploaded = 0usize;

    // Process streams in parallel chunks of 5
    for chunk in to_process.chunks(5) {
        let stream_futures = chunk.iter().map(|(stream, vidara_file_code)| {
            let stream = stream.clone();
            let vidara_file_code = vidara_file_code.clone();
            let byse_entry = byse_state.entries.get(&stream).cloned();
            let byse_file_code = byse_entry.as_ref().map(|e| e.file_code.clone());
            let byse_ready = byse_entry.as_ref().map(|e| e.canplay || e.status == "ready").unwrap_or(false);
            let vidara_client = vidara_client.clone();
            let byse_client = byse_client.clone();
            let manifest = manifest.clone();
            let http = http.clone();
            let temp_dir = temp_dir.clone();

            async move {
                // 1. Query Vidara stream API
                let mut query_failed = false;
                let mut tracks = match vidara_client.get_subtitles(&vidara_file_code).await {
                    Ok(t) => t,
                    Err(e) => {
                        crate::log::emit_line(format!("  ✗ Failed to query Vidara for {}: {}", vidara_file_code, e));
                        query_failed = true;
                        Vec::new()
                    }
                };

                if query_failed {
                    return IntermediateStream {
                        stream,
                        vidara_file_code,
                        byse_file_code,
                        tracks: Vec::new(),
                        query_failed: true,
                    };
                }

                // Automatic Fallback: If Vidara has 0 subtitles (e.g. source has PGS/VobSub bitmap subtitles),
                // automatically invoke the external subtitle ingestion pipeline.
                if tracks.is_empty() {
                    let fallback_candidates = [
                        "/opt/tenbit/tools/external_subtitles_pipeline.py",
                        "tools/external_subtitles_pipeline.py",
                    ];
                    if let Some(script) = fallback_candidates.iter().find(|p| std::path::Path::new(p).exists()) {
                        crate::log::emit_line(format!("  [SUB] 0 subtitles for {} — triggering external fallback pipeline…", vidara_file_code));
                        let mut cmd = tokio::process::Command::new("python3");
                        cmd.args([script, "--stream", &stream]);
                        if let Ok(st) = cmd.status().await {
                            if st.success() {
                                // Re-query Vidara stream API after external fallback ingestion
                                if let Ok(new_tracks) = vidara_client.get_subtitles(&vidara_file_code).await {
                                    tracks = new_tracks;
                                }
                            }
                        }
                    }
                }

                if tracks.is_empty() {
                    return IntermediateStream {
                        stream,
                        vidara_file_code,
                        byse_file_code,
                        tracks: Vec::new(),
                        query_failed: false,
                    };
                }

                // 2. Identify highest-priority Byse upload candidate per clean language
                let mut best_by_lang: HashMap<String, (usize, i32)> = HashMap::new();
                if byse_ready && byse_file_code.is_some() && byse_client.is_some() {
                    for (idx, track) in tracks.iter().enumerate() {
                        if let Some(clean) = clean_byse_language(&track.language) {
                            let prio = track_priority(&track.language);
                            match best_by_lang.get(clean) {
                                Some(&(_, best_prio)) if prio <= best_prio => {}
                                _ => {
                                    best_by_lang.insert(clean.to_string(), (idx, prio));
                                }
                            }
                        }
                    }
                }
                let eligible_byse_indices: HashSet<usize> = best_by_lang.values().map(|(idx, _)| *idx).collect();

                // Disambiguate duplicate language slugs across tracks (e.g. multiple "English (COM)")
                let mut slug_counts: HashMap<String, usize> = HashMap::new();
                for t in &tracks {
                    let s = slugify_language(&t.language);
                    *slug_counts.entry(s).or_default() += 1;
                }
                let mut slug_seen: HashMap<String, usize> = HashMap::new();
                let track_slugs: Vec<String> = tracks.iter().map(|t| {
                    let base = slugify_language(&t.language);
                    if slug_counts.get(&base).copied().unwrap_or(0) > 1 {
                        let count = slug_seen.entry(base.clone()).or_insert(0);
                        *count += 1;
                        if *count == 1 {
                            base
                        } else {
                            format!("{}-{}", base, count)
                        }
                    } else {
                        base
                    }
                }).collect();

                // 3. Download all tracks in parallel
                let track_slugs = std::sync::Arc::new(track_slugs);
                let track_futures = tracks.into_iter().enumerate().map(|(idx, track)| {
                    let http = http.clone();
                    let temp_dir = temp_dir.clone();
                    let manifest = manifest.clone();
                    let stream = stream.clone();
                    let vidara_file_code = vidara_file_code.clone();
                    let byse_client = byse_client.clone();
                    let byse_file_code = byse_file_code.clone();
                    let should_byse_upload = eligible_byse_indices.contains(&idx);
                    let track_slugs = track_slugs.clone();

                    async move {
                        let raw_lang = track.language.clone();
                        let lang_slug = track_slugs.get(idx).cloned().unwrap_or_else(|| slugify_language(&raw_lang));
                        let hf_path = determine_hf_sub_path(manifest.as_deref(), &stream, &lang_slug);
                        let clean_lang = clean_byse_language(&raw_lang);
                        let temp_file = temp_dir.join(format!("{}_{}_{}.vtt", vidara_file_code, idx, lang_slug));

                        // Download VTT bytes with retry (up to 3 attempts)
                        let mut bytes_opt = None;
                        for attempt in 0..3 {
                            if attempt > 0 {
                                tokio::time::sleep(std::time::Duration::from_millis(300 * attempt as u64)).await;
                            }
                            if let Ok(resp) = http.get(&track.file_path).send().await {
                                if resp.status().is_success() {
                                    if let Ok(b) = resp.bytes().await {
                                        bytes_opt = Some(b);
                                        break;
                                    }
                                }
                            }
                        }
                        let bytes = match bytes_opt {
                            Some(b) => b,
                            None => return None,
                        };

                        let file_size = bytes.len() as u64;
                        if tokio::fs::write(&temp_file, &bytes).await.is_err() {
                            return None;
                        }

                        let mut byse_ok = false;
                        if !dry_run && should_byse_upload {
                            if let (Some(ref client), Some(ref b_code), Some(b_lang)) =
                                (&byse_client, &byse_file_code, clean_lang)
                            {
                                if let Ok(()) = client.upload_sub_file(b_code, b_lang, &temp_file).await {
                                    byse_ok = true;
                                }
                            }
                        }

                        Some(IntermediateTrack {
                            raw_lang,
                            clean_lang: clean_lang.map(|s| s.to_string()),
                            hf_path,
                            vidara_url: track.file_path,
                            temp_file,
                            file_size,
                            byse_uploaded: byse_ok,
                        })
                    }
                });

                let downloaded_tracks = futures::future::join_all(track_futures).await
                    .into_iter()
                    .flatten()
                    .collect();

                IntermediateStream {
                    stream,
                    vidara_file_code,
                    byse_file_code,
                    tracks: downloaded_tracks,
                    query_failed: false,
                }
            }
        });

        let batch_results = futures::future::join_all(stream_futures).await;

        // 4. Collect all downloaded tracks across chunk for single batch HF upload
        let mut hf_batch: Vec<(std::path::PathBuf, String)> = Vec::new();
        let mut chunk_byse_count = 0usize;

        for s in &batch_results {
            for t in &s.tracks {
                hf_batch.push((t.temp_file.clone(), t.hf_path.clone()));
                if t.byse_uploaded {
                    chunk_byse_count += 1;
                }
            }
        }

        // 5. Upload all files in chunk to HF bucket in 1 batch call
        if !dry_run && !hf_batch.is_empty() {
            if let Err(e) = upload_batch_to_hf_bucket(&hf_batch).await {
                crate::log::emit_line(format!("  ~ Batch HF upload fallback: {}", e));
                for (local_p, dest) in &hf_batch {
                    let _ = upload_file_to_hf_bucket(local_p, dest).await;
                }
            }
        }

        // 6. Record state and cleanup temp files
        for s in batch_results {
            let first_stream_name = Path::new(&s.stream).file_name().and_then(|f| f.to_str()).unwrap_or(&s.stream).to_string();
            let track_count = s.tracks.len();

            if s.query_failed {
                streams_synced += 1;
                println!("  ⚠ [{}/{}] {} (Vidara query failed — preserving existing state)", streams_synced, to_process.len(), first_stream_name.yellow());
                continue;
            }

            let synced_tracks: Vec<SubtitleTrack> = s.tracks.into_iter().map(|t| {
                let _ = std::fs::remove_file(&t.temp_file);
                SubtitleTrack {
                    language_raw: t.raw_lang,
                    language_clean: t.clean_lang.unwrap_or_else(|| "Unknown".to_string()),
                    hf_path: t.hf_path,
                    vidara_url: t.vidara_url,
                    byse_uploaded: t.byse_uploaded,
                    file_size: t.file_size,
                    synced_at: Utc::now().to_rfc3339(),
                }
            }).collect();

            sub_state.streams.insert(
                s.stream.clone(),
                StreamSubtitleEntry {
                    stream: s.stream.clone(),
                    vidara_file_code: Some(s.vidara_file_code),
                    byse_file_code: s.byse_file_code,
                    tracks: synced_tracks.clone(),
                    updated_at: Utc::now().to_rfc3339(),
                },
            );

            // Enrich corresponding Byse entry's embed_url with subtitle query parameters
            if let Some(byse_entry) = byse_state.entries.get_mut(&s.stream) {
                if byse_entry.canplay || byse_entry.status == "ready" {
                    byse_entry.embed_url = build_byse_embed_url(&byse_entry.file_code, &synced_tracks);
                    byse_entry.updated_at = Some(Utc::now().to_rfc3339());
                }
            }

            streams_synced += 1;
            println!("  ✓ [{}/{}] {} ({} tracks)", streams_synced, to_process.len(), first_stream_name.bright_white(), track_count.to_string().bright_cyan());
        }

        total_synced_tracks += hf_batch.len();
        total_byse_uploaded += chunk_byse_count;

        let _ = sub_state.save();
        let _ = byse_state.save();

        {
            let mut prog = progress.write().await;
            prog.current = streams_synced;
            prog.synced_tracks = sub_state.streams.values().map(|s| s.tracks.len()).sum();
            prog.byse_tracks = sub_state.streams.values().flat_map(|s| &s.tracks).filter(|t| t.byse_uploaded).count();
            prog.message = format!("[{}/{}] Synced subtitles ({} HF tracks stored, {} Byse linked)", streams_synced, to_process.len(), prog.synced_tracks, prog.byse_tracks);
        }

        // Throttle slightly between chunk batches to avoid burst rate-limits from Vidara CDN
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }

    // Clean up temp dir if empty
    let _ = std::fs::remove_dir_all(&temp_dir);

    // Publish enriched Byse links to Cloudflare KV & D1
    if !dry_run {
        let _ = crate::byse::publish_state(&byse_state).await;
    }

    {
        let mut prog = progress.write().await;
        prog.running = false;
        prog.current_stream = None;
        prog.message = format!(
            "Sync complete: {} streams processed, {} tracks in HF bucket, {} in Byse",
            streams_synced, total_synced_tracks, total_byse_uploaded
        );
        prog.finished_at = Some(Utc::now().to_rfc3339());
        prog.synced_tracks = total_synced_tracks;
        prog.byse_tracks = total_byse_uploaded;
    }

    println!("\n{}", "=== Sync Complete ===".bright_green().bold());
    println!(
        "Streams processed: {} | Tracks stored in HF: {} | Tracks uploaded to Byse: {}",
        streams_synced.to_string().bright_white().bold(),
        total_synced_tracks.to_string().bright_green().bold(),
        total_byse_uploaded.to_string().bright_cyan().bold()
    );

    Ok(())
}

/// Iterate through all ready entries in `byse.json`, enrich their `embed_url` with
/// subtitle tracks from `subtitles.json`, save `byse.json`, and publish to Cloudflare KV and D1.
pub async fn run_enrich_byse_subtitles(dry_run: bool) -> Result<()> {
    println!("\n{}", "=== Enriching Byse Embed URLs with Subtitles ===".bright_cyan().bold());

    let mut byse_state = ByseState::load().context("Failed to load Byse state")?;
    let sub_state = SubtitlesState::load().context("Failed to load Subtitles state")?;

    let mut updated_count = 0usize;
    let mut total_with_subs = 0usize;

    for (stream, byse_entry) in byse_state.entries.iter_mut() {
        if !byse_entry.canplay && byse_entry.status != "ready" {
            continue;
        }

        if let Some(sub_entry) = sub_state.streams.get(stream) {
            if sub_entry.tracks.is_empty() {
                continue;
            }
            total_with_subs += 1;
            let enriched_url = build_byse_embed_url(&byse_entry.file_code, &sub_entry.tracks);
            if byse_entry.embed_url != enriched_url {
                byse_entry.embed_url = enriched_url;
                byse_entry.updated_at = Some(Utc::now().to_rfc3339());
                updated_count += 1;
            }
        }
    }

    println!(
        "Found {} streams with subtitles. {} Byse embed URLs updated.",
        total_with_subs.to_string().bright_cyan().bold(),
        updated_count.to_string().bright_green().bold()
    );

    if !dry_run {
        byse_state.save()?;
        println!("Saved updated {}", crate::byse::BYSE_STATE_FILE.bright_white());
        println!("Publishing updated Byse links to Cloudflare KV…");
        crate::byse::publish_state(&byse_state).await?;
        println!("{}", "✓ Successfully published enriched Byse URLs to KV!".bright_green().bold());
    } else {
        println!("{}", "[Dry run] No changes saved or published.".yellow());
    }

    Ok(())
}

/// Build complete subtitle catalog overview for the admin panel UI.
pub async fn get_subtitles_overview() -> Result<SubtitlesOverview> {
    let sub_state = SubtitlesState::load().unwrap_or_default();
    let vidara_state = VidaraState::load().unwrap_or_default();
    let byse_state = ByseState::load().unwrap_or_default();
    let manifest = read_manifest("manifest.json")
        .or_else(|_| read_manifest("state/manifest.json"))
        .or_else(|_| read_manifest("/opt/tenbit/manifest.json"))
        .ok();

    let mut items = Vec::new();

    if let Some(ref m) = manifest {
        // Collect movies
        for movie in &m.movies {
            let mut movie_streams = Vec::new();
            if !movie.stream.is_empty() {
                movie_streams.push((movie.stream.clone(), movie.resolution.clone(), movie.fileSize));
            }
            for v in &movie.versions {
                if !movie_streams.iter().any(|(s, _, _)| s == &v.stream) {
                    movie_streams.push((v.stream.clone(), v.resolution.clone(), v.fileSize));
                }
            }

            for (stream, resolution, file_size) in movie_streams {
                let vidara_entry = vidara_state.entries.get(&stream);
                let byse_entry = byse_state.entries.get(&stream);
                let sub_entry = sub_state.streams.get(&stream);

                let vidara_code = vidara_entry.map(|e| e.file_code.clone());
                let vidara_ready = vidara_entry.map(|e| e.canplay || e.status == "ready").unwrap_or(false);
                let byse_code = byse_entry.map(|e| e.file_code.clone());
                let byse_ready = byse_entry.map(|e| e.canplay || e.status == "ready").unwrap_or(false);

                let tracks = sub_entry.map(|e| e.tracks.clone()).unwrap_or_default();
                let tracks_count = tracks.len();
                let byse_tracks_count = tracks.iter().filter(|t| t.byse_uploaded).count();
                let languages = tracks.iter().map(|t| t.language_clean.clone()).collect();
                let updated_at = sub_entry.map(|e| e.updated_at.clone());

                items.push(SubtitleStreamItem {
                    stream,
                    title: format!("{} ({})", movie.title, movie.year),
                    media_type: "movie".to_string(),
                    resolution,
                    file_size,
                    vidara_file_code: vidara_code,
                    vidara_ready,
                    byse_file_code: byse_code,
                    byse_ready,
                    tracks_count,
                    byse_tracks_count,
                    languages,
                    tracks,
                    updated_at,
                });
            }
        }

        // Collect TV show episodes
        for show in &m.shows {
            for season in &show.seasons {
                for ep in &season.episodes {
                    let mut ep_streams = Vec::new();
                    if !ep.stream.is_empty() {
                        ep_streams.push((ep.stream.clone(), ep.resolution.clone(), ep.fileSize));
                    }
                    for v in &ep.versions {
                        if !ep_streams.iter().any(|(s, _, _)| s == &v.stream) {
                            ep_streams.push((v.stream.clone(), v.resolution.clone(), v.fileSize));
                        }
                    }

                    for (stream, resolution, file_size) in ep_streams {
                        let vidara_entry = vidara_state.entries.get(&stream);
                        let byse_entry = byse_state.entries.get(&stream);
                        let sub_entry = sub_state.streams.get(&stream);

                        let vidara_code = vidara_entry.map(|e| e.file_code.clone());
                        let vidara_ready = vidara_entry.map(|e| e.canplay || e.status == "ready").unwrap_or(false);
                        let byse_code = byse_entry.map(|e| e.file_code.clone());
                        let byse_ready = byse_entry.map(|e| e.canplay || e.status == "ready").unwrap_or(false);

                        let tracks = sub_entry.map(|e| e.tracks.clone()).unwrap_or_default();
                        let tracks_count = tracks.len();
                        let byse_tracks_count = tracks.iter().filter(|t| t.byse_uploaded).count();
                        let languages = tracks.iter().map(|t| t.language_clean.clone()).collect();
                        let updated_at = sub_entry.map(|e| e.updated_at.clone());

                        items.push(SubtitleStreamItem {
                            stream,
                            title: format!("{} S{:02}E{:02} · {}", show.title, season.seasonNumber, ep.episodeNumber, ep.title),
                            media_type: "show".to_string(),
                            resolution,
                            file_size,
                            vidara_file_code: vidara_code,
                            vidara_ready,
                            byse_file_code: byse_code,
                            byse_ready,
                            tracks_count,
                            byse_tracks_count,
                            languages,
                            tracks,
                            updated_at,
                        });
                    }
                }
            }
        }
    }

    // Sort items: items with tracks first, then items with vidara code, then alphabetically
    items.sort_by(|a, b| {
        let a_score = if a.tracks_count > 0 { 2 } else if a.vidara_file_code.is_some() { 1 } else { 0 };
        let b_score = if b.tracks_count > 0 { 2 } else if b.vidara_file_code.is_some() { 1 } else { 0 };
        b_score.cmp(&a_score).then_with(|| a.title.cmp(&b.title))
    });

    let total_streams_probed = sub_state.streams.len();
    let streams_with_subtitles = sub_state.streams.values().filter(|s| !s.tracks.is_empty()).count();
    let total_hf_tracks: usize = sub_state.streams.values().map(|s| s.tracks.len()).sum();
    let total_byse_tracks: usize = sub_state.streams.values().flat_map(|s| &s.tracks).filter(|t| t.byse_uploaded).count();
    let total_bytes: u64 = sub_state.streams.values().flat_map(|s| &s.tracks).map(|t| t.file_size).sum();

    let mut lang_map: HashMap<String, usize> = HashMap::new();
    for entry in sub_state.streams.values() {
        for track in &entry.tracks {
            *lang_map.entry(track.language_clean.clone()).or_insert(0) += 1;
        }
    }
    let mut top_languages: Vec<SubtitleLanguageCount> = lang_map
        .into_iter()
        .map(|(language, count)| SubtitleLanguageCount { language, count })
        .collect();
    top_languages.sort_by(|a, b| b.count.cmp(&a.count));

    let stats = SubtitleStats {
        total_streams_probed,
        streams_with_subtitles,
        total_hf_tracks,
        total_byse_tracks,
        total_bytes,
        last_updated: sub_state.updated_at.clone(),
        top_languages,
    };

    let progress = get_sync_progress().await;

    Ok(SubtitlesOverview {
        stats,
        streams: items,
        progress,
    })
}

/// Print comprehensive summary of subtitles across catalog.
pub fn run_subtitles_status() -> Result<()> {
    let state = SubtitlesState::load().unwrap_or_default();
    println!("\n{}", "=== Tenbit Subtitle Redundancy Status ===".bright_cyan().bold());
    println!("State file: {}", SUBTITLES_STATE_FILE.bright_white());
    println!(
        "Last updated: {}",
        state.updated_at.as_deref().unwrap_or("never").bright_black()
    );

    let total_streams = state.streams.len();
    let streams_with_tracks = state.streams.values().filter(|s| !s.tracks.is_empty()).count();
    let total_tracks: usize = state.streams.values().map(|s| s.tracks.len()).sum();
    let byse_tracks: usize = state.streams.values().flat_map(|s| &s.tracks).filter(|t| t.byse_uploaded).count();
    let total_bytes: u64 = state.streams.values().flat_map(|s| &s.tracks).map(|t| t.file_size).sum();

    println!("\n{}", "Catalog Coverage:".bold());
    println!("  Total streams probed: {}", total_streams.to_string().bright_white());
    println!("  Streams with subtitles: {}", streams_with_tracks.to_string().bright_green());
    println!(
        "  Total subtitle tracks stored in HF bucket: {} ({:.2} MB)",
        total_tracks.to_string().bright_cyan().bold(),
        total_bytes as f64 / (1024.0 * 1024.0)
    );
    println!("  Total tracks linked to Byse: {}", byse_tracks.to_string().bright_yellow().bold());

    let mut lang_counts: HashMap<String, usize> = HashMap::new();
    for entry in state.streams.values() {
        for track in &entry.tracks {
            *lang_counts.entry(track.language_clean.clone()).or_insert(0) += 1;
        }
    }

    if !lang_counts.is_empty() {
        println!("\n{}", "Languages stored in Hugging Face Bucket:".bold());
        let mut sorted_langs: Vec<(String, usize)> = lang_counts.into_iter().collect();
        sorted_langs.sort_by(|a, b| b.1.cmp(&a.1));
        for (lang, count) in sorted_langs {
            println!("  • {:<15} : {:>4} tracks", lang.bright_white(), count.to_string().bright_green());
        }
    }

    println!();
    Ok(())
}

/// Trigger the external subtitles fallback pipeline script (`tools/external_subtitles_pipeline.py`).
/// Used for movies/shows where source MKVs have bitmap subtitles (PGS/VobSub) or 0 extracted subtitles in Vidara.
pub async fn run_external_fallback(stream_filter: Option<&str>, force: bool) -> Result<()> {
    println!("\n{}", "=== External Subtitle Fallback Pipeline ===".bright_cyan().bold());

    let fallback_candidates = [
        "/opt/tenbit/tools/external_subtitles_pipeline.py",
        "tools/external_subtitles_pipeline.py",
    ];
    let script = fallback_candidates.iter().find(|p| std::path::Path::new(p).exists())
        .context("External subtitles pipeline script not found (tools/external_subtitles_pipeline.py)")?;

    let mut cmd = tokio::process::Command::new("python3");
    cmd.arg(script);
    if let Some(filter) = stream_filter {
        cmd.args(["--stream", filter]);
    }
    if force {
        cmd.arg("--force");
    }

    let status = cmd.status().await
        .context("Failed to spawn external subtitles pipeline (python3)")?;

    if !status.success() {
        anyhow::bail!("External subtitles pipeline exited with error status {}", status);
    }

    Ok(())
}

