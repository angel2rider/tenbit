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
            SUBTITLES_STATE_FILE,
            "state/subtitles.json",
            "/opt/tenbit/subtitles.json",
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

/// Upload a file to Hugging Face bucket via `hf buckets cp`.
pub async fn upload_file_to_hf_bucket(local_path: &Path, hf_dest_rel_path: &str) -> Result<()> {
    let bucket = std::env::var("HF_BUCKET").unwrap_or_else(|_| "Angelrider/test".to_string());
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

/// Run full subtitle extraction, HF bucket backup, and Byse sync.
pub async fn run_subtitles_sync(
    stream_filter: Option<&str>,
    limit: Option<usize>,
    dry_run: bool,
    force: bool,
) -> Result<()> {
    println!("\n{}", "=== Subtitle Sync & Redundancy Pipeline ===".bright_cyan().bold());

    let vidara_client = VidaraClient::new().context("Failed to init VidaraClient (check VIDARA_API_KEY)")?;
    let byse_client = ByseClient::new().ok();
    let manifest = read_manifest("manifest.json").ok()
        .or_else(|| read_manifest("state/manifest.json").ok())
        .or_else(|| read_manifest("/opt/tenbit/manifest.json").ok());

    let vidara_state = VidaraState::load().unwrap_or_default();
    let byse_state = ByseState::load().unwrap_or_default();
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
        candidates.push((stream.clone(), v_entry.file_code.clone()));
    }

    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    let total_candidates = candidates.len();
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
            message: format!("Processing {} streams for subtitles…", to_process.len()),
            error: None,
            started_at: Some(Utc::now().to_rfc3339()),
            finished_at: None,
            synced_tracks: 0,
            byse_tracks: 0,
        };
    }

    println!(
        "Found {} ready Vidara videos in state. Processing {} streams…",
        total_candidates.to_string().bright_green(),
        to_process.len().to_string().bright_cyan()
    );

    let temp_dir = std::env::temp_dir().join("tenbit_subtitles");
    std::fs::create_dir_all(&temp_dir)?;

    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()?;

    let mut streams_synced = 0usize;
    let mut tracks_synced = 0usize;
    let mut tracks_byse_uploaded = 0usize;

    for (idx, (stream, vidara_file_code)) in to_process.iter().enumerate() {
        let stream_display = Path::new(stream).file_name().and_then(|f| f.to_str()).unwrap_or(stream);
        let byse_entry = byse_state.entries.get(stream);
        let byse_file_code = byse_entry.map(|e| e.file_code.clone());
        let byse_ready = byse_entry.map(|e| e.canplay || e.status == "ready").unwrap_or(false);

        {
            let mut prog = progress.write().await;
            prog.current = idx + 1;
            prog.current_stream = Some(stream.clone());
            prog.message = format!("[{}/{}] Syncing subtitles for {}", idx + 1, to_process.len(), stream_display);
            prog.synced_tracks = tracks_synced;
            prog.byse_tracks = tracks_byse_uploaded;
        }

        // Check existing state
        let existing = sub_state.streams.get(stream);
        if !force {
            if let Some(entry) = existing {
                // If we already have tracks, and either Byse is not ready or all tracks already uploaded to Byse:
                let byse_done = !byse_ready || entry.tracks.iter().all(|t| t.byse_uploaded);
                if !entry.tracks.is_empty() && byse_done {
                    continue;
                }
            }
        }

        println!(
            "\n[{}/{}] Stream: {}",
            idx + 1,
            to_process.len(),
            stream_display.bright_white()
        );
        println!(
            "  Vidara: {} | Byse: {}",
            vidara_file_code.bright_green(),
            if let Some(ref bc) = byse_file_code {
                if byse_ready {
                    format!("{} (ready)", bc).bright_green()
                } else {
                    format!("{} (encoding)", bc).bright_yellow()
                }
            } else {
                "not uploaded".bright_black()
            }
        );

        if dry_run {
            println!("  [dry-run] Would query Vidara stream API and backup subtitles.");
            continue;
        }

        // Query Vidara stream API
        let tracks = match vidara_client.get_subtitles(vidara_file_code).await {
            Ok(t) => t,
            Err(e) => {
                println!("  {} Failed to query Vidara stream API: {}", "✗".bright_red(), e);
                continue;
            }
        };

        if tracks.is_empty() {
            println!("  {} No embedded subtitle tracks found on Vidara.", "•".bright_black());
            // Record empty so we know it has been checked
            sub_state.streams.insert(
                stream.clone(),
                StreamSubtitleEntry {
                    stream: stream.clone(),
                    vidara_file_code: Some(vidara_file_code.clone()),
                    byse_file_code: byse_file_code.clone(),
                    tracks: Vec::new(),
                    updated_at: Utc::now().to_rfc3339(),
                },
            );
            let _ = sub_state.save();
            continue;
        }

        println!(
            "  {} Found {} subtitle track(s) from Vidara:",
            "✓".bright_green(),
            tracks.len().to_string().bright_cyan()
        );

        let mut synced_tracks: Vec<SubtitleTrack> = Vec::new();
        let mut byse_uploaded_langs: HashSet<String> = HashSet::new();

        for track in tracks {
            let raw_lang = track.language.clone();
            let lang_slug = slugify_language(&raw_lang);
            let hf_path = determine_hf_sub_path(manifest.as_ref(), stream, &lang_slug);
            let clean_lang = clean_byse_language(&raw_lang);

            print!(
                "    • {:<20} -> {} … ",
                raw_lang.bright_white(),
                hf_path.bright_black()
            );

            // Download VTT file to temp path
            let temp_file = temp_dir.join(format!("{}_{}.vtt", vidara_file_code, lang_slug));
            let dl_res = match http.get(&track.file_path).send().await {
                Ok(resp) if resp.status().is_success() => resp.bytes().await,
                Ok(resp) => {
                    println!("{} (download HTTP {})", "failed".bright_red(), resp.status());
                    continue;
                }
                Err(e) => {
                    println!("{} (download error: {})", "failed".bright_red(), e);
                    continue;
                }
            };

            let bytes = match dl_res {
                Ok(b) => b,
                Err(e) => {
                    println!("{} (read body error: {})", "failed".bright_red(), e);
                    continue;
                }
            };

            let file_size = bytes.len() as u64;
            if let Err(e) = tokio::fs::write(&temp_file, &bytes).await {
                println!("{} (write temp file: {})", "failed".bright_red(), e);
                continue;
            }

            // Upload to Hugging Face bucket
            let mut hf_ok = false;
            match upload_file_to_hf_bucket(&temp_file, &hf_path).await {
                Ok(_) => {
                    hf_ok = true;
                }
                Err(e) => {
                    print!("(HF err: {}) ", e.to_string().bright_yellow());
                }
            }

            // Upload to Byse if ready on Byse and language is valid
            let mut byse_ok = false;
            if let (Some(client), Some(ref b_code), true, Some(b_lang)) =
                (&byse_client, &byse_file_code, byse_ready, clean_lang)
            {
                // Only upload once per base language to Byse (e.g. upload first English track)
                if !byse_uploaded_langs.contains(b_lang) {
                    match client.upload_sub_file(b_code, b_lang, &temp_file).await {
                        Ok(_) => {
                            byse_ok = true;
                            byse_uploaded_langs.insert(b_lang.to_string());
                            tracks_byse_uploaded += 1;
                        }
                        Err(e) => {
                            print!("(Byse err: {}) ", e.to_string().bright_yellow());
                        }
                    }
                }
            }

            // Clean up temp file
            let _ = tokio::fs::remove_file(&temp_file).await;

            if hf_ok {
                if byse_ok {
                    println!("{}{} (HF + Byse synced)", "✓ ".bright_green(), format!("({} KB)", file_size / 1024).bright_black());
                } else {
                    println!("{}{} (HF bucket synced)", "✓ ".bright_green(), format!("({} KB)", file_size / 1024).bright_black());
                }
                tracks_synced += 1;
            } else {
                println!("{}", "failed".bright_red());
            }

            synced_tracks.push(SubtitleTrack {
                language_raw: raw_lang,
                language_clean: clean_lang.unwrap_or("Unknown").to_string(),
                hf_path,
                vidara_url: track.file_path,
                byse_uploaded: byse_ok,
                file_size,
                synced_at: Utc::now().to_rfc3339(),
            });
        }

        sub_state.streams.insert(
            stream.clone(),
            StreamSubtitleEntry {
                stream: stream.clone(),
                vidara_file_code: Some(vidara_file_code.clone()),
                byse_file_code: byse_file_code.clone(),
                tracks: synced_tracks,
                updated_at: Utc::now().to_rfc3339(),
            },
        );

        let _ = sub_state.save();
        streams_synced += 1;
    }

    // Clean up temp dir if empty
    let _ = std::fs::remove_dir_all(&temp_dir);

    {
        let mut prog = progress.write().await;
        prog.running = false;
        prog.current_stream = None;
        prog.message = format!(
            "Sync complete: {} streams processed, {} tracks in HF bucket, {} in Byse",
            streams_synced, tracks_synced, tracks_byse_uploaded
        );
        prog.finished_at = Some(Utc::now().to_rfc3339());
        prog.synced_tracks = tracks_synced;
        prog.byse_tracks = tracks_byse_uploaded;
    }

    println!("\n{}", "=== Sync Complete ===".bright_green().bold());
    println!(
        "Streams processed: {} | Tracks stored in HF: {} | Tracks uploaded to Byse: {}",
        streams_synced.to_string().bright_white().bold(),
        tracks_synced.to_string().bright_green().bold(),
        tracks_byse_uploaded.to_string().bright_cyan().bold()
    );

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
