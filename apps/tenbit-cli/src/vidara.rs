//! Vidara (vidara.to) integration — remote upload + status tracking for in-browser playback.
//!
//! Vidara is a video hosting provider with unlimited storage, fast remote uploads,
//! automatic transcoding, clean JWPlayer web player, and frame-ancestors * embedding.
//!
//! This module provides:
//! - a REST API client (account info, file list, remote upload, file info, encoding status)
//! - persistent `vidara.json` state store
//! - automatic title/filename matching against the catalog
//! - pushing state to Cloudflare KV ("vidara" key) and D1 (`vidara_links` table)

use anyhow::{Context, Result};
use chrono::Utc;
use colored::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::manifest::{Manifest, Movie};
use crate::vidmoly::resolution_tier;

pub const VIDARA_STATE_FILE: &str = "vidara.json";
pub const VIDARA_API_BASE: &str = "https://api.vidara.so/v1";
pub const VIDARA_EMBED_BASE: &str = "https://vidara.to/e";

pub mod status {
    pub const UPLOADING: &str = "uploading";
    pub const PROCESSING: &str = "processing";
    pub const READY: &str = "ready";
    pub const FAILED: &str = "failed";
}

// ---------------------------------------------------------------------------
// State data structures
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidaraEntry {
    pub file_code: String,
    pub embed_url: String,
    pub status: String,
    #[serde(default)]
    pub canplay: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
}

impl From<VidaraEntry> for crate::vidmoly::VidmolyEntry {
    fn from(e: VidaraEntry) -> Self {
        crate::vidmoly::VidmolyEntry {
            file_code: e.file_code,
            embed_url: e.embed_url,
            status: e.status,
            canplay: e.canplay,
            requested_at: e.requested_at,
            updated_at: e.updated_at,
            checked_at: e.checked_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidaraAccount {
    pub username: String,
    pub email: String,
    pub storage_used: serde_json::Value,
    pub storage_left: String,
    pub videos_total: usize,
    #[serde(default)]
    pub premium: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct VidaraState {
    pub account: Option<VidaraAccount>,
    pub account_cached_at: Option<String>,
    pub entries: HashMap<String, VidaraEntry>,
    pub updated_at: Option<String>,
    pub last_sync: Option<String>,
}

impl VidaraState {
    pub fn load() -> Result<Self> {
        let candidates = [
            "/opt/tenbit/vidara.json",
            "state/vidara.json",
            VIDARA_STATE_FILE,
        ];
        for path in &candidates {
            if std::path::Path::new(path).exists() {
                let content = std::fs::read_to_string(path)
                    .with_context(|| format!("Failed to read {}", path))?;
                let state: VidaraState = serde_json::from_str(&content)
                    .with_context(|| format!("Failed to parse {}", path))?;
                return Ok(state);
            }
        }
        Ok(Self::default())
    }

    pub fn save(&self) -> Result<()> {
        let path = if std::path::Path::new("/opt/tenbit").exists() {
            "/opt/tenbit/vidara.json"
        } else if std::path::Path::new("state").exists() {
            "state/vidara.json"
        } else {
            VIDARA_STATE_FILE
        };
        let content = serde_json::to_string_pretty(self)?;
        std::fs::write(path, content).with_context(|| format!("Failed to write {}", path))?;
        Ok(())
    }

    pub fn get(&self, stream: &str) -> Option<&VidaraEntry> {
        self.entries.get(stream)
    }

    pub fn entry_for(&self, stream: &str) -> Option<&VidaraEntry> {
        self.entries.get(stream)
    }

    pub fn set(&mut self, stream: String, entry: VidaraEntry) {
        self.entries.insert(stream, entry);
        self.updated_at = Some(Utc::now().to_rfc3339());
    }

    pub fn remove_stream(&mut self, stream: &str) -> Option<VidaraEntry> {
        let prev = self.entries.remove(stream);
        if prev.is_some() {
            self.updated_at = Some(Utc::now().to_rfc3339());
        }
        prev
    }
}

// ---------------------------------------------------------------------------
// Vidara API Wire Types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct RawAccountResponse {
    status: Option<u16>,
    msg: Option<String>,
    result: Option<RawAccountResult>,
}

#[derive(Debug, Deserialize)]
struct RawAccountResult {
    username: Option<String>,
    email: Option<String>,
    storage_used: Option<serde_json::Value>,
    storage_left: Option<String>,
    videos_total: Option<usize>,
    premium: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawUploadUrlResponse {
    status: Option<u16>,
    msg: Option<String>,
    data: Option<RawUploadUrlData>,
}

#[derive(Debug, Deserialize)]
struct RawUploadUrlData {
    filecode: Option<String>,
    title: Option<String>,
    size: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct RawVideoInfoResponse {
    status: Option<u16>,
    msg: Option<String>,
    result: Option<Vec<RawVideoInfoItem>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RawVideoInfoItem {
    pub filecode: Option<String>,
    pub video_title: Option<String>,
    pub status: Option<String>,
    pub file_active: Option<serde_json::Value>,
    pub link: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawVideoStatusResponse {
    status: Option<u16>,
    msg: Option<String>,
    result: Option<RawVideoStatusResult>,
}

#[derive(Debug, Deserialize)]
struct RawVideoStatusResult {
    encodings: Option<Vec<RawEncodingItem>>,
    total: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct RawEncodingItem {
    filecode: Option<String>,
    progress_percentage: Option<String>,
    created_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawVideoListResponse {
    status: Option<u16>,
    msg: Option<String>,
    result: Option<RawVideoListResult>,
}

#[derive(Debug, Deserialize)]
struct RawVideoListResult {
    videos: Option<Vec<RawVideoListItem>>,
    total: Option<usize>,
    page: Option<usize>,
    total_pages: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RawVideoListItem {
    pub filecode: Option<String>,
    pub title: Option<String>,
    pub link: Option<String>,
    pub status: Option<String>,
    pub file_active: Option<serde_json::Value>,
    pub length: Option<String>,
    pub uploaded: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidaraSubtitleItem {
    #[serde(default)]
    pub id: Option<u64>,
    pub language: String,
    pub file_path: String,
}

#[derive(Debug, Deserialize)]
struct RawVidaraStreamResponse {
    #[serde(default)]
    pub filecode: Option<String>,
    #[serde(default)]
    pub default_sub_lang: Option<String>,
    #[serde(default)]
    pub subtitles: Option<Vec<VidaraSubtitleItem>>,
}

// ---------------------------------------------------------------------------
// Vidara Client
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct VidaraClient {
    key: String,
    client: reqwest::Client,
}

impl VidaraClient {
    pub fn new() -> Result<Self> {
        let key = std::env::var("VIDARA_API_KEY")
            .context("VIDARA_API_KEY environment variable is not set")?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()?;
        Ok(Self { key, client })
    }

    pub fn embed_url_for(file_code: &str) -> String {
        format!("{}/{}", VIDARA_EMBED_BASE, file_code)
    }

    pub async fn account_info(&self) -> Result<VidaraAccount> {
        let url = format!("{}/user/info?api_key={}", VIDARA_API_BASE, self.key);
        let resp: RawAccountResponse = self.client.get(&url).send().await?.json().await?;
        if let Some(r) = resp.result {
            return Ok(VidaraAccount {
                username: r.username.unwrap_or_default(),
                email: r.email.unwrap_or_default(),
                storage_used: r.storage_used.unwrap_or(serde_json::json!(0)),
                storage_left: r.storage_left.unwrap_or_else(|| "unlimited".to_string()),
                videos_total: r.videos_total.unwrap_or(0),
                premium: r.premium,
            });
        }
        anyhow::bail!("Vidara user/info returned error: {:?}", resp.msg)
    }

    pub async fn remote_add(&self, source_url: &str) -> Result<String> {
        let url = format!(
            "{}/upload/url?api_key={}&url={}",
            VIDARA_API_BASE,
            self.key,
            url_encode(source_url)
        );
        let resp: RawUploadUrlResponse = self.client.get(&url).send().await?.json().await?;
        if let Some(d) = resp.data {
            if let Some(fc) = d.filecode {
                return Ok(fc);
            }
        }
        anyhow::bail!("Vidara upload/url failed: {:?}", resp.msg)
    }

    pub async fn video_info(&self, file_code: &str) -> Result<Option<RawVideoInfoItem>> {
        let url = format!("{}/video/info?api_key={}&filecode={}", VIDARA_API_BASE, self.key, file_code);
        let resp: RawVideoInfoResponse = self.client.get(&url).send().await?.json().await?;
        if let Some(items) = resp.result {
            if let Some(item) = items.into_iter().next() {
                return Ok(Some(item));
            }
        }
        Ok(None)
    }

    pub async fn video_status(&self, file_code: &str) -> Result<Option<String>> {
        let url = format!("{}/video/status?api_key={}&filecode={}", VIDARA_API_BASE, self.key, file_code);
        let resp: RawVideoStatusResponse = self.client.get(&url).send().await?.json().await?;
        if let Some(r) = resp.result {
            if let Some(encs) = r.encodings {
                if let Some(enc) = encs.into_iter().next() {
                    return Ok(enc.progress_percentage);
                }
            }
        }
        Ok(None)
    }

    pub async fn file_list(&self) -> Result<Vec<RawVideoListItem>> {
        let mut all_files = Vec::new();
        let mut page = 1;
        loop {
            let url = format!("{}/video/list?api_key={}&page={}&limit=100", VIDARA_API_BASE, self.key, page);
            let resp: RawVideoListResponse = self.client.get(&url).send().await?.json().await?;
            let Some(res) = resp.result else { break };
            let videos = res.videos.unwrap_or_default();
            if videos.is_empty() { break }
            all_files.extend(videos);
            let total_pages = res.total_pages.unwrap_or(1);
            if page >= total_pages { break }
            page += 1;
        }
        Ok(all_files)
    }

    pub async fn upload_sub(&self, file_code: &str, sub_lang: &str, sub_url: &str) -> Result<()> {
        let url = format!(
            "{}/upload/sub?api_key={}&filecode={}&sub_lang={}&sub_url={}",
            VIDARA_API_BASE,
            self.key,
            file_code,
            url_encode(sub_lang),
            url_encode(sub_url)
        );
        let resp = self.client.get(&url).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Failed to upload subtitle: HTTP {}", resp.status());
        }
        Ok(())
    }

    pub async fn delete_video(&self, file_code: &str) -> Result<()> {
        let url = format!("{}/video/delete?api_key={}&filecode={}", VIDARA_API_BASE, self.key, file_code);
        let resp = self.client.get(&url).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Failed to delete video: HTTP {}", resp.status());
        }
        Ok(())
    }

    pub async fn get_subtitles(&self, file_code: &str) -> Result<Vec<VidaraSubtitleItem>> {
        let url = "https://vidara.so/api/stream";
        let body = serde_json::json!({
            "filecode": file_code,
            "device": "web"
        });

        let mut last_err = String::new();
        for attempt in 1..=3 {
            if attempt > 1 {
                tokio::time::sleep(std::time::Duration::from_millis(500 * (1 << (attempt - 1)))).await;
            }

            let resp_res = self.client
                .post(url)
                .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
                .json(&body)
                .send()
                .await;

            match resp_res {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_success() {
                        let data: RawVidaraStreamResponse = resp.json().await
                            .with_context(|| format!("Failed to parse Vidara stream response for {}", file_code))?;
                        return Ok(data.subtitles.unwrap_or_default());
                    } else if status.as_u16() == 429 || status.is_server_error() {
                        last_err = format!("Vidara stream API returned HTTP {} for {}", status, file_code);
                        continue;
                    } else {
                        anyhow::bail!("Vidara stream API returned HTTP {} for {}", status, file_code);
                    }
                }
                Err(e) => {
                    last_err = format!("Failed to request subtitles from Vidara for {}: {}", file_code, e);
                }
            }
        }

        anyhow::bail!("Vidara get_subtitles failed after 3 attempts: {}", last_err);
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

pub fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

pub fn urlencode_path(path: &str) -> String {
    path.split('/')
        .map(url_encode)
        .collect::<Vec<_>>()
        .join("/")
}

pub fn normalize_tokens(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect()
}

pub fn extract_year(tokens: &[String]) -> Option<u32> {
    tokens.iter().find_map(|t| {
        if t.len() == 4 {
            if let Ok(y) = t.parse::<u32>() {
                if (1900..=2100).contains(&y) {
                    return Some(y);
                }
            }
        }
        None
    })
}

pub fn file_matches_stream(file_tokens: &[String], movie_title: &str, stream: &str) -> bool {
    let title_tokens = normalize_tokens(movie_title);
    if title_tokens.is_empty() || !title_tokens.iter().all(|t| file_tokens.contains(t)) {
        return false;
    }
    match (extract_year(file_tokens), extract_year(&normalize_tokens(stream))) {
        (Some(fy), Some(sy)) => fy == sy,
        _ => true,
    }
}

pub fn upload_source_url_for_stream(stream: &str) -> String {
    let worker = std::env::var("TENBIT_WORKER_URL")
        .unwrap_or_else(|_| "https://tenbit.dpdns.org".to_string());
    let mut url = format!("{}/api/dl/{}", worker.trim_end_matches('/'), urlencode_path(stream));
    if let Ok(secret) = std::env::var("STREAM_SIGNING_SECRET") {
        if !secret.trim().is_empty() {
            let expires = Utc::now().timestamp() + 3 * 24 * 3600; // 3 days
            let sig = crate::byse::hmac_sha256_hex(secret.trim(), &format!("{}:{}", stream, expires));
            url = format!("{}?expires={}&sig={}", url, expires, sig);
        }
    }
    url
}

pub fn pick_upload_stream(movie: &Movie) -> (String, u64, Option<String>) {
    crate::byse::pick_upload_stream(movie)
}

// ---------------------------------------------------------------------------
// Cloudflare KV & D1 Publishing
// ---------------------------------------------------------------------------

pub async fn push_to_kv(state: &VidaraState) -> Result<()> {
    let json = serde_json::to_vec(state).context("Failed to serialize Vidara state")?;
    crate::scanner::push_kv_value("vidara", &json).await
}

#[allow(dead_code)]
async fn push_vidara_to_d1(state: &VidaraState) -> Result<()> {
    let mut stmts: Vec<(String, Vec<serde_json::Value>)> = vec![("DELETE FROM vidara_links".to_string(), vec![])];
    for (stream, entry) in &state.entries {
        stmts.push((
            "INSERT INTO vidara_links (stream_path, file_code, embed_url, status, canplay, updated_at) VALUES (?, ?, ?, ?, ?, ?)".to_string(),
            vec![
                serde_json::json!(stream),
                serde_json::json!(entry.file_code),
                serde_json::json!(entry.embed_url),
                serde_json::json!(entry.status),
                serde_json::json!(if entry.canplay { 1 } else { 0 }),
                serde_json::json!(entry.requested_at.clone().unwrap_or_default()),
            ],
        ));
    }
    crate::d1::run_in_chunks(&stmts).await
}

pub async fn publish_state(state: &VidaraState) -> Result<()> {
    push_to_kv(state).await?;
    // NOTE: D1 vidara_links writes removed — they caused ~62K+ row writes/day
    // (DELETE ALL + re-INSERT 643 rows every 30 min), exceeding Cloudflare's
    // free-plan 100K daily write limit. The worker reads Vidara data from KV
    // first (always populated), so D1 vidara_links is redundant.
    Ok(())
}

// ---------------------------------------------------------------------------
// Sync, Upload, Link, Queue Operations
// ---------------------------------------------------------------------------

pub fn heal_duplicate_links(state: &mut VidaraState, manifest: &Manifest) -> usize {
    let mut code_to_streams: HashMap<String, Vec<String>> = HashMap::new();
    for (stream, entry) in &state.entries {
        code_to_streams
            .entry(entry.file_code.clone())
            .or_default()
            .push(stream.clone());
    }

    let mut removed = 0;
    for (_file_code, streams) in code_to_streams {
        if streams.len() <= 1 {
            continue;
        }
        // Duplicate mappings for this file_code!
        // We only keep ONE stream. Prefer the one that is <= 15 GB, or smaller stream size.
        let mut ranked = streams.clone();
        ranked.sort_by_key(|s| {
            let size = manifest
                .movies
                .iter()
                .find_map(|m| {
                    if &m.stream == s {
                        Some(m.fileSize)
                    } else {
                        m.versions.iter().find(|v| &v.stream == s).map(|v| v.fileSize)
                    }
                })
                .unwrap_or(0);
            let over_15gb = if size > 15 * 1024 * 1024 * 1024 { 1 } else { 0 };
            (over_15gb, size)
        });

        // Keep the best (first) one, remove all other duplicate streams
        for s in &ranked[1..] {
            state.entries.remove(s);
            removed += 1;
        }
    }
    removed
}

pub async fn sync(force: bool) -> Result<String> {
    let client = VidaraClient::new()?;
    let mut state = VidaraState::load().unwrap_or_default();
    let manifest = crate::byse::load_manifest()?;

    // Heal any duplicate links
    let healed = heal_duplicate_links(&mut state, &manifest);
    if healed > 0 {
        println!("  healed {} duplicate Vidara link(s)", healed);
    }

    println!("{}", "Fetching Vidara account & file list…".bright_cyan());
    let (acc_res, files_res) = tokio::join!(
        client.account_info(),
        client.file_list()
    );
    if let Ok(acc) = acc_res {
        state.account = Some(acc);
        state.account_cached_at = Some(Utc::now().to_rfc3339());
    }
    let files = files_res.unwrap_or_default();
    println!("Found {} files on Vidara.", files.len());

    let files_by_code: HashMap<&str, &RawVideoListItem> = files
        .iter()
        .filter_map(|f| f.filecode.as_deref().map(|fc| (fc, f)))
        .collect();

    // Prune entries from state whose file_code is failed or not present on Vidara
    let mut pruned_dead = 0;
    state.entries.retain(|stream, entry| {
        if entry.status == status::FAILED {
            pruned_dead += 1;
            return false;
        }
        if !files_by_code.contains_key(entry.file_code.as_str()) {
            println!("  pruning deleted Vidara entry {} for {}", entry.file_code, stream);
            pruned_dead += 1;
            return false;
        }
        true
    });
    if pruned_dead > 0 {
        println!("  pruned {} dead/failed Vidara entr(y/ies)", pruned_dead);
    }

    let mut auto_linked = 0;
    let mut updated_count = 0;

    let mut claimed_codes: HashSet<String> = state
        .entries
        .values()
        .map(|e| e.file_code.clone())
        .collect();

    // Check existing files on Vidara to match with catalog
    for f in &files {
        let Some(file_code) = &f.filecode else { continue };
        if claimed_codes.contains(file_code) {
            continue;
        }
        let title = f.title.as_deref().unwrap_or_default();
        let file_tokens = normalize_tokens(title);
        let file_tier = resolution_tier(title);

        let canplay = match &f.file_active {
            Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) == 1,
            Some(serde_json::Value::Bool(b)) => *b,
            _ => f.status.as_deref() == Some("active"),
        };

        // Try to match against catalog movies: lowest tier first
        let mut matched = false;
        for m in &manifest.movies {
            let mut slots: Vec<(String, u32)> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            let mut push = |stream: &str, tier: u32| {
                if !stream.is_empty() && seen.insert(stream.to_string()) {
                    slots.push((stream.to_string(), tier));
                }
            };
            push(&m.stream, resolution_tier(&m.resolution));
            for v in &m.versions {
                push(&v.stream, resolution_tier(&v.resolution));
            }
            slots.sort_by_key(|(_, tier)| *tier);

            for (s, slot_tier) in slots {
                if let Some(existing) = state.entries.get(&s) {
                    if existing.status != status::FAILED && files_by_code.contains_key(existing.file_code.as_str()) {
                        continue;
                    }
                }
                if !file_matches_stream(&file_tokens, &m.title, &s) {
                    continue;
                }
                if !crate::byse::tier_allows_link(file_tier, slot_tier) {
                    continue;
                }
                println!(
                    "  link: {} <- {} (file tier {})",
                    s,
                    file_code,
                    file_tier
                );
                state.entries.insert(
                    s.clone(),
                    VidaraEntry {
                        file_code: file_code.clone(),
                        embed_url: VidaraClient::embed_url_for(file_code),
                        status: if canplay {
                            status::READY.to_string()
                        } else {
                            status::PROCESSING.to_string()
                        },
                        canplay,
                        requested_at: f.uploaded.clone(),
                        updated_at: Some(Utc::now().to_rfc3339()),
                        checked_at: Some(Utc::now().to_rfc3339()),
                    },
                );
                claimed_codes.insert(file_code.clone());
                auto_linked += 1;
                matched = true;
                break;
            }
            if matched {
                break;
            }
        }

        // Try to match against catalog shows: lowest tier first
        if !matched {
            for show in &manifest.shows {
                for sn in &show.seasons {
                    for ep in &sn.episodes {
                        let mut slots: Vec<(String, u32)> = Vec::new();
                        let mut seen: HashSet<String> = HashSet::new();
                        let mut push = |stream: &str, tier: u32| {
                            if !stream.is_empty() && seen.insert(stream.to_string()) {
                                slots.push((stream.to_string(), tier));
                            }
                        };
                        push(&ep.stream, resolution_tier(&ep.resolution));
                        for v in &ep.versions {
                            push(&v.stream, resolution_tier(&v.resolution));
                        }
                        slots.sort_by_key(|(_, tier)| *tier);

                        for (s, slot_tier) in slots {
                            if let Some(existing) = state.entries.get(&s) {
                                if existing.status != status::FAILED && files_by_code.contains_key(existing.file_code.as_str()) {
                                    continue;
                                }
                            }
                            if !crate::byse::file_matches_show(&file_tokens, &show.title, sn.seasonNumber, ep.episodeNumber, &s) {
                                continue;
                            }
                            if !crate::byse::tier_allows_link(file_tier, slot_tier) {
                                continue;
                            }
                            println!(
                                "  link: {} <- {} (file tier {})",
                                s,
                                file_code,
                                file_tier
                            );
                            state.entries.insert(
                                s.clone(),
                                VidaraEntry {
                                    file_code: file_code.clone(),
                                    embed_url: VidaraClient::embed_url_for(file_code),
                                    status: if canplay {
                                        status::READY.to_string()
                                    } else {
                                        status::PROCESSING.to_string()
                                    },
                                    canplay,
                                    requested_at: f.uploaded.clone(),
                                    updated_at: Some(Utc::now().to_rfc3339()),
                                    checked_at: Some(Utc::now().to_rfc3339()),
                                },
                            );
                            claimed_codes.insert(file_code.clone());
                            auto_linked += 1;
                            matched = true;
                            break;
                        }
                        if matched {
                            break;
                        }
                    }
                    if matched {
                        break;
                    }
                }
                if matched {
                    break;
                }
            }
        }
    }

    // Refresh pending/uploading entries: use files_by_code from file_list first (0 extra API calls)
    let mut missing_codes: Vec<(String, String)> = Vec::new();

    for (stream, entry) in state.entries.iter_mut() {
        if entry.status == status::READY && !force {
            continue;
        }

        if let Some(f) = files_by_code.get(entry.file_code.as_str()) {
            let canplay = match &f.file_active {
                Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) == 1,
                Some(serde_json::Value::Bool(b)) => *b,
                _ => f.status.as_deref() == Some("active"),
            };
            let is_error = f.status.as_deref() == Some("error") || f.status.as_deref() == Some("blocked");

            let st = f.status.as_deref().unwrap_or("");
            let is_uploading = st == "pending" || st == "downloading" || st == "queued" || st == "uploading";
            let new_status = if canplay {
                status::READY.to_string()
            } else if is_error {
                status::FAILED.to_string()
            } else if is_uploading {
                status::UPLOADING.to_string()
            } else {
                status::PROCESSING.to_string()
            };

            let changed = entry.status != new_status || entry.canplay != canplay;
            entry.status = new_status;
            entry.canplay = canplay;
            entry.checked_at = Some(Utc::now().to_rfc3339());
            if changed {
                entry.updated_at = Some(Utc::now().to_rfc3339());
                updated_count += 1;
            }
        } else {
            missing_codes.push((stream.clone(), entry.file_code.clone()));
        }
    }

    // Fallback: only probe individual video_info for codes missing from file_list, and do it concurrently
    if !missing_codes.is_empty() {
        let futures = missing_codes.iter().map(|(stream, code)| {
            let client = &client;
            async move {
                let info = client.video_info(code).await.ok().flatten();
                (stream.clone(), info)
            }
        });
        let results = futures::future::join_all(futures).await;
        for (stream, info_opt) in results {
            if let Some(info) = info_opt {
                let canplay = match &info.file_active {
                    Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) == 1,
                    Some(serde_json::Value::Bool(b)) => *b,
                    _ => info.status.as_deref() == Some("active"),
                };
                let is_error = info.status.as_deref() == Some("error") || info.status.as_deref() == Some("blocked");
                if let Some(e) = state.entries.get_mut(&stream) {
                    let st = info.status.as_deref().unwrap_or("");
                    let is_uploading = st == "pending" || st == "downloading" || st == "queued" || st == "uploading";
                    let new_status = if canplay {
                        status::READY.to_string()
                    } else if is_error {
                        status::FAILED.to_string()
                    } else if is_uploading {
                        status::UPLOADING.to_string()
                    } else {
                        status::PROCESSING.to_string()
                    };
                    let changed = e.status != new_status || e.canplay != canplay;
                    e.status = new_status;
                    e.canplay = canplay;
                    e.checked_at = Some(Utc::now().to_rfc3339());
                    if changed {
                        e.updated_at = Some(Utc::now().to_rfc3339());
                        updated_count += 1;
                    }
                }
            } else {
                println!("  removing missing/deleted Vidara code for stream: {}", stream);
                state.entries.remove(&stream);
                updated_count += 1;
            }
        }
    }

    state.last_sync = Some(Utc::now().to_rfc3339());
    state.save()?;
    publish_state(&state).await?;

    let msg = format!(
        "Vidara sync finished: {} auto-linked, {} entries updated.",
        auto_linked, updated_count
    );
    println!("{}", msg.bright_green());
    Ok(msg)
}

pub async fn upload_stream(stream: &str) -> Result<String> {
    // Enforce 15 GB file size limit
    if let Ok(manifest) = crate::byse::load_manifest() {
        let max_bytes: u64 = 15 * 1024 * 1024 * 1024;
        for m in &manifest.movies {
            if !m.versions.is_empty() {
                if let Some(v) = m.versions.iter().find(|v| v.stream == stream) {
                    if v.fileSize > max_bytes {
                        anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Vidara upload", v.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
                    }
                    continue;
                }
            }
            if m.stream == stream && m.fileSize > max_bytes {
                anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Vidara upload", m.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
            }
        }
        for s in &manifest.shows {
            for sn in &s.seasons {
                for ep in &sn.episodes {
                    if !ep.versions.is_empty() {
                        if let Some(v) = ep.versions.iter().find(|v| v.stream == stream) {
                            if v.fileSize > max_bytes {
                                anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Vidara upload", v.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
                            }
                            continue;
                        }
                    }
                    if ep.stream == stream && ep.fileSize > max_bytes {
                        anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Vidara upload", ep.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
                    }
                }
            }
        }
    }

    let client = VidaraClient::new()?;
    let mut state = VidaraState::load().unwrap_or_default();

    if let Some(entry) = state.entry_for(stream) {
        if entry.status != status::FAILED && !entry.file_code.is_empty() {
            println!("Stream {} already uploaded to Vidara (file code: {})", stream, entry.file_code);
            return Ok(entry.file_code.clone());
        }
    }

    println!("Preparing signed worker URL for: {}", stream);
    let source_url = upload_source_url_for_stream(stream);
    println!("Queueing remote upload on Vidara…");
    let file_code = client.remote_add(&source_url).await?;
    println!("Vidara returned file code: {}", file_code.bright_green());

    let entry = VidaraEntry {
        file_code: file_code.clone(),
        embed_url: VidaraClient::embed_url_for(&file_code),
        status: status::UPLOADING.to_string(),
        canplay: false,
        requested_at: Some(Utc::now().to_rfc3339()),
        updated_at: Some(Utc::now().to_rfc3339()),
        checked_at: Some(Utc::now().to_rfc3339()),
    };

    state.set(stream.to_string(), entry);
    state.save()?;
    publish_state(&state).await?;

    Ok(file_code)
}

pub async fn upload_streams_batch(
    targets: &[(String, String)],
) -> Vec<(String, String, Result<String>)> {
    if targets.is_empty() {
        return Vec::new();
    }

    let client = match VidaraClient::new() {
        Ok(c) => c,
        Err(e) => {
            return targets
                .iter()
                .map(|(t, s)| (t.clone(), s.clone(), Err(anyhow::anyhow!("Vidara client init failed: {}", e))))
                .collect();
        }
    };

    let mut state = VidaraState::load().unwrap_or_default();
    let mut results = Vec::new();
    let mut new_entries = Vec::new();

    let mut filtered_targets = Vec::new();
    for (title, stream) in targets {
        if let Some(entry) = state.entry_for(stream) {
            if entry.status != status::FAILED && !entry.file_code.is_empty() {
                results.push((title.clone(), stream.clone(), Ok(entry.file_code.clone())));
                continue;
            }
        }
        filtered_targets.push((title.clone(), stream.clone()));
    }

    // Process in parallel chunks of 4 concurrent uploads
    for chunk in filtered_targets.chunks(4) {
        let futures = chunk.iter().map(|(title, stream)| {
            let client = &client;
            let source_url = upload_source_url_for_stream(stream);
            async move {
                let res = client.remote_add(&source_url).await;
                (title.clone(), stream.clone(), res)
            }
        });
        let chunk_results = futures::future::join_all(futures).await;
        for (title, stream, res) in chunk_results {
            if let Ok(file_code) = &res {
                let entry = VidaraEntry {
                    file_code: file_code.clone(),
                    embed_url: VidaraClient::embed_url_for(file_code),
                    status: status::UPLOADING.to_string(),
                    canplay: false,
                    requested_at: Some(Utc::now().to_rfc3339()),
                    updated_at: Some(Utc::now().to_rfc3339()),
                    checked_at: Some(Utc::now().to_rfc3339()),
                };
                new_entries.push((stream.clone(), entry));
            }
            results.push((title, stream, res));
        }
    }

    if !new_entries.is_empty() {
        for (stream, entry) in new_entries {
            state.set(stream, entry);
        }
        if let Err(e) = state.save() {
            eprintln!("Failed to save Vidara state: {}", e);
        }
        if let Err(e) = publish_state(&state).await {
            eprintln!("Failed to publish Vidara state: {}", e);
        }
    }

    results
}

pub async fn upload_movie(query: &str) -> Result<String> {
    let manifest = crate::byse::load_manifest()?;
    let q = query.trim().to_lowercase();
    let movie = manifest
        .movies
        .iter()
        .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
        .context(format!("Movie not found: {}", query))?;

    let (stream, _size, _vid) = pick_upload_stream(movie);
    upload_stream(&stream).await
}

pub async fn link_movie(query: &str, file_code: &str, version_stream: Option<&str>) -> Result<()> {
    let client = VidaraClient::new()?;
    let mut state = VidaraState::load().unwrap_or_default();

    let stream = match version_stream {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            let manifest = crate::byse::load_manifest()?;
            let q = query.trim().to_lowercase();
            let movie = manifest
                .movies
                .iter()
                .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
                .context(format!("Movie not found: {}", query))?;
            let (stream, _, _) = pick_upload_stream(movie);
            stream
        }
    };

    let (status_str, canplay) = match client.video_info(file_code).await {
        Ok(Some(info)) => {
            let cp = match &info.file_active {
                Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) == 1,
                Some(serde_json::Value::Bool(b)) => *b,
                _ => info.status.as_deref() == Some("active"),
            };
            if cp {
                (status::READY.to_string(), true)
            } else {
                (status::PROCESSING.to_string(), false)
            }
        }
        _ => (status::READY.to_string(), true),
    };

    let entry = VidaraEntry {
        file_code: file_code.to_string(),
        embed_url: VidaraClient::embed_url_for(file_code),
        status: status_str,
        canplay,
        requested_at: Some(Utc::now().to_rfc3339()),
        updated_at: Some(Utc::now().to_rfc3339()),
        checked_at: Some(Utc::now().to_rfc3339()),
    };

    state.set(stream, entry);
    state.save()?;
    publish_state(&state).await?;
    Ok(())
}

pub async fn unlink_movie(query: &str, version_stream: Option<&str>) -> Result<()> {
    let mut state = VidaraState::load().unwrap_or_default();
    let stream = match version_stream {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            let manifest = crate::byse::load_manifest()?;
            let q = query.trim().to_lowercase();
            let movie = manifest
                .movies
                .iter()
                .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
                .context(format!("Movie not found: {}", query))?;
            movie.stream.clone()
        }
    };

    state.remove_stream(&stream);
    state.save()?;
    publish_state(&state).await?;
    Ok(())
}

pub async fn mark_ready(query: Option<&str>) -> Result<usize> {
    let mut state = VidaraState::load().unwrap_or_default();
    let mut count = 0;
    if let Some(q) = query {
        let q = q.trim().to_lowercase();
        let manifest = crate::byse::load_manifest()?;
        if let Some(m) = manifest.movies.iter().find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q) {
            let streams = std::iter::once(&m.stream).chain(m.versions.iter().map(|v| &v.stream));
            for s in streams {
                if let Some(e) = state.entries.get_mut(s) {
                    e.status = status::READY.to_string();
                    e.canplay = true;
                    count += 1;
                }
            }
        }
    } else {
        for e in state.entries.values_mut() {
            if e.status != status::READY {
                e.status = status::READY.to_string();
                e.canplay = true;
                count += 1;
            }
        }
    }
    state.save()?;
    publish_state(&state).await?;
    Ok(count)
}

pub async fn remove_failed() -> Result<usize> {
    let mut state = VidaraState::load().unwrap_or_default();
    let before = state.entries.len();
    state.entries.retain(|_, e| e.status != status::FAILED);
    let removed = before - state.entries.len();
    if removed > 0 {
        state.save()?;
        publish_state(&state).await?;
    }
    Ok(removed)
}

pub async fn queue_batch(
    movie_queries: &[String],
    limit: usize,
    max_size_gb: f64,
) -> Result<Vec<(String, Result<String>)>> {
    let manifest = crate::byse::load_manifest()?;
    let state = VidaraState::load().unwrap_or_default();
    let max_bytes = (max_size_gb * 1024.0 * 1024.0 * 1024.0) as u64;

    struct Candidate {
        title: String,
        stream: String,
        size: u64,
    }

    let mut candidates: Vec<Candidate> = Vec::new();

    if !movie_queries.is_empty() {
        for query in movie_queries {
            let q = query.trim().to_lowercase();
            if let Some(m) = manifest.movies.iter().find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q) {
                let (stream, size, _) = pick_upload_stream(m);
                candidates.push(Candidate {
                    title: m.title.clone(),
                    stream,
                    size,
                });
            }
        }
    } else {
        for m in &manifest.movies {
            let has_active = m.versions.iter().any(|v| {
                if let Some(e) = state.entry_for(&v.stream) {
                    e.status != status::FAILED && !e.file_code.is_empty()
                } else {
                    false
                }
            }) || state.entry_for(&m.stream).map_or(false, |e| e.status != status::FAILED && !e.file_code.is_empty());

            if has_active {
                continue;
            }

            let (stream, size, _) = pick_upload_stream(m);
            if max_bytes > 0 && size > max_bytes {
                continue;
            }

            candidates.push(Candidate {
                title: m.title.clone(),
                stream,
                size,
            });
        }
    }

    candidates.sort_by_key(|c| c.size);
    let to_queue: Vec<_> = candidates.into_iter().take(limit).collect();
    let batch_targets: Vec<(String, String)> = to_queue
        .iter()
        .map(|c| (c.title.clone(), c.stream.clone()))
        .collect();

    let batch_results = upload_streams_batch(&batch_targets).await;
    let mut results = Vec::new();
    for (title, _stream, res) in batch_results {
        match &res {
            Ok(code) => println!("  {} {}: File code {}", "✓".bright_green(), title, code),
            Err(e) => println!("  {} {}: Failed: {}", "✗".bright_red(), title, e),
        }
        results.push((title, res));
    }

    Ok(results)
}

// ---------------------------------------------------------------------------
// CLI Command Runners
// ---------------------------------------------------------------------------

pub async fn run_status() -> Result<()> {
    println!("{}", "🎥 Vidara (vidara.to) Status".bright_cyan().bold());
    println!();

    let state = VidaraState::load().unwrap_or_default();
    if let Some(acc) = &state.account {
        println!("  {} Account: {} ({})", "✓".bright_green(), acc.username.bright_white().bold(), acc.email);
        println!("  {} Storage used: {} | Storage left: {}", "✓".bright_green(), acc.storage_used, acc.storage_left);
        println!("  {} Files on host: {}", "✓".bright_green(), acc.videos_total);
    } else {
        println!("  {} Account: not fetched yet (run `tenbit vidara sync`)", "~".bright_yellow());
    }

    let manifest = match crate::byse::load_manifest() {
        Ok(m) => m,
        Err(_) => {
            println!("  {} manifest.json not found", "✗".bright_red());
            return Ok(());
        }
    };

    println!();
    println!(
        "  {} Total catalog: {} movies, {} TV series ({} episodes)",
        "•".bright_cyan(),
        manifest.movies.len(),
        manifest.shows.len(),
        manifest.total_episodes
    );
    println!("  {} Tracked Vidara entries: {}", "•".bright_cyan(), state.entries.len());

    let mut ready = 0;
    let mut processing = 0;
    let mut uploading = 0;
    let mut failed = 0;

    for e in state.entries.values() {
        match e.status.as_str() {
            status::READY => ready += 1,
            status::PROCESSING => processing += 1,
            status::UPLOADING => uploading += 1,
            status::FAILED => failed += 1,
            _ => {}
        }
    }

    println!(
        "  {} Breakdown: {} ready, {} encoding, {} uploading, {} failed",
        "•".bright_cyan(),
        ready.to_string().bright_green(),
        processing.to_string().bright_yellow(),
        uploading.to_string().bright_cyan(),
        failed.to_string().bright_red()
    );

    Ok(())
}

pub async fn run_sync(force: bool) -> Result<()> {
    sync(force).await?;
    Ok(())
}

pub async fn run_upload(movie: &str) -> Result<()> {
    let file_code = upload_movie(movie).await?;
    println!("Upload queued successfully. File code: {}", file_code.bright_green());
    Ok(())
}

pub async fn run_link(movie: &str, file_code: &str) -> Result<()> {
    link_movie(movie, file_code, None).await?;
    println!("Linked '{}' to Vidara code: {}", movie, file_code.bright_green());
    Ok(())
}

pub async fn run_unlink(movie: &str) -> Result<()> {
    unlink_movie(movie, None).await?;
    println!("Unlinked Vidara entry for: {}", movie);
    Ok(())
}

pub async fn run_publish() -> Result<()> {
    let state = VidaraState::load().unwrap_or_default();
    publish_state(&state).await?;
    println!("{}", "✓ Published Vidara state to KV and D1".bright_green());
    Ok(())
}

pub async fn run_mark_ready(movie: Option<&str>) -> Result<()> {
    let count = mark_ready(movie).await?;
    println!("Marked {} entries ready.", count.to_string().bright_green());
    Ok(())
}

pub async fn run_remove_failed() -> Result<()> {
    let removed = remove_failed().await?;
    println!("Removed {} failed Vidara entries.", removed);
    Ok(())
}

pub async fn run_queue(movies: Vec<String>, limit: usize, max_size: f64) -> Result<()> {
    println!(
        "{}",
        format!(
            "Queueing up to {} movies to Vidara (max size: {:.1} GB)…",
            limit, max_size
        )
        .bright_cyan()
    );
    let res = queue_batch(&movies, limit, max_size).await?;
    let queued = res.iter().filter(|(_, r)| r.is_ok()).count();
    let failed = res.iter().filter(|(_, r)| r.is_err()).count();
    println!();
    println!(
        "Batch queue completed: {} queued, {} failed.",
        queued.to_string().bright_green(),
        failed.to_string().bright_red()
    );
    Ok(())
}
