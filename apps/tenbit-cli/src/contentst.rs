//! content.st integration — remote upload + status tracking for in-browser playback.
//!
//! content.st is a video host in the Streamtape family: 15 GB per file, no
//! storage limit per account, automatic transcoding, and a real `/e/<file_code>`
//! embed. Its API is GET-only (`?key=`), with `account/info`, a paged
//! `file/list`, a batched `file/info`, and **`upload/url?url=`** — the remote
//! add, which answers the new `file_code` immediately and reports progress
//! through `file/info` (`processing` → `ready`).
//!
//! It has no delete and no subtitle endpoint, so unlinking/removing only drops
//! the local mapping, and subtitles stay Vidara's job.

use anyhow::{Context, Result};
use chrono::Utc;
use colored::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::manifest::{Manifest, Movie};
use crate::matcher;
use crate::vidmoly::resolution_tier;

pub const CONTENTST_STATE_FILE: &str = "contentst.json";
pub const CONTENTST_API_BASE: &str = "https://content.st/api";
pub const CONTENTST_EMBED_BASE: &str = "https://content.st/e";
pub const CONTENTST_MAX_FILE_BYTES: u64 = 15 * 1024 * 1024 * 1024; // 15 GB per file

/// An import that has moved 0 bytes this long after it was queued is stalled —
/// content.st accepts the link, creates the entry, and (when its importer is
/// backed up or wedged) never downloads it. Those entries are marked `failed`
pub const CONTENTST_STALL_MINUTES: i64 = 180;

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
pub struct ContentstEntry {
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

impl From<ContentstEntry> for crate::vidmoly::VidmolyEntry {
    fn from(e: ContentstEntry) -> Self {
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
pub struct ContentstAccount {
    pub login: String,
    pub email: String,
    pub balance: String,
    pub storage_used: u64,
    /// 0 means unlimited.
    pub storage_limit: u64,
    pub files_total: usize,
    #[serde(default)]
    pub registered: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ContentstState {
    pub account: Option<ContentstAccount>,
    pub account_cached_at: Option<String>,
    pub entries: HashMap<String, ContentstEntry>,
    pub updated_at: Option<String>,
    pub last_sync: Option<String>,
}

impl ContentstState {
    pub fn load() -> Result<Self> {
        let candidates = [
            "/opt/tenbit/contentst.json",
            "state/contentst.json",
            CONTENTST_STATE_FILE,
        ];
        for path in &candidates {
            if std::path::Path::new(path).exists() {
                let content = std::fs::read_to_string(path)
                    .with_context(|| format!("Failed to read {}", path))?;
                let state: ContentstState = serde_json::from_str(&content)
                    .with_context(|| format!("Failed to parse {}", path))?;
                return Ok(state);
            }
        }
        Ok(Self::default())
    }

    pub fn save(&self) -> Result<()> {
        let path = if std::path::Path::new("/opt/tenbit").exists() {
            "/opt/tenbit/contentst.json"
        } else if std::path::Path::new("state").exists() {
            "state/contentst.json"
        } else {
            CONTENTST_STATE_FILE
        };
        let content = serde_json::to_string_pretty(self)?;
        std::fs::write(path, content).with_context(|| format!("Failed to write {}", path))?;
        Ok(())
    }

    pub fn get(&self, stream: &str) -> Option<&ContentstEntry> {
        self.entries.get(stream)
    }

    pub fn entry_for(&self, stream: &str) -> Option<&ContentstEntry> {
        self.entries.get(stream)
    }

    pub fn set(&mut self, stream: String, entry: ContentstEntry) {
        self.entries.insert(stream, entry);
        self.updated_at = Some(Utc::now().to_rfc3339());
    }

    pub fn remove_stream(&mut self, stream: &str) -> Option<ContentstEntry> {
        let prev = self.entries.remove(stream);
        if prev.is_some() {
            self.updated_at = Some(Utc::now().to_rfc3339());
        }
        prev
    }
}

// ---------------------------------------------------------------------------
// content.st API wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct RawAccountResponse {
    status: Option<serde_json::Value>,
    msg: Option<String>,
    result: Option<RawAccountResult>,
}

#[derive(Debug, Deserialize)]
struct RawAccountResult {
    login: Option<String>,
    email: Option<String>,
    balance: Option<serde_json::Value>,
    storage_used: Option<serde_json::Value>,
    storage_limit: Option<serde_json::Value>,
    files_total: Option<usize>,
    registered: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RawFileItem {
    pub file_code: Option<String>,
    pub title: Option<String>,
    pub status: Option<String>,
    pub size: Option<serde_json::Value>,
    pub duration: Option<serde_json::Value>,
    pub link: Option<String>,
    pub embed: Option<String>,
    pub uploaded: Option<String>,
    pub thumbnail: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawFileListResult {
    total: Option<usize>,
    pages: Option<usize>,
    page: Option<usize>,
    files: Option<Vec<RawFileItem>>,
}

#[derive(Debug, Deserialize)]
struct RawFileListResponse {
    status: Option<serde_json::Value>,
    msg: Option<String>,
    result: Option<RawFileListResult>,
}

#[derive(Debug, Deserialize)]
struct RawFileInfoResponse {
    status: Option<serde_json::Value>,
    msg: Option<String>,
    result: Option<Vec<RawFileItem>>,
}

#[derive(Debug, Deserialize)]
struct RawUploadUrlResult {
    file_code: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawUploadUrlResponse {
    status: Option<serde_json::Value>,
    msg: Option<String>,
    result: Option<RawUploadUrlResult>,
}

fn as_u64(v: &Option<serde_json::Value>) -> u64 {
    match v {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(serde_json::Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

fn as_string(v: &Option<serde_json::Value>) -> String {
    match v {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ContentstClient {
    key: String,
    client: reqwest::Client,
}

impl ContentstClient {
    pub fn new() -> Result<Self> {
        let key = std::env::var("CONTENTST_API_KEY")
            .or_else(|_| std::env::var("CONTENT_ST_API_KEY"))
            .context("CONTENTST_API_KEY environment variable is not set")?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()?;
        Ok(Self { key, client })
    }

    pub fn embed_url_for(file_code: &str) -> String {
        format!("{}/{}", CONTENTST_EMBED_BASE, file_code)
    }

    async fn get_json<T: for<'de> Deserialize<'de>>(&self, path: &str, params: &[(&str, &str)]) -> Result<T> {
        let mut url = format!("{}{}?key={}", CONTENTST_API_BASE, path, crate::vidara::url_encode(&self.key));
        for (k, v) in params {
            url.push('&');
            url.push_str(k);
            url.push('=');
            url.push_str(&crate::vidara::url_encode(v));
        }
        let resp = self.client.get(&url).send().await?;
        let http = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if !http.is_success() {
            anyhow::bail!("content.st {} failed with HTTP {}: {}", path, http, body);
        }
        serde_json::from_str(&body)
            .with_context(|| format!("Failed to parse content.st {} response: {}", path, body))
    }

    pub async fn account_info(&self) -> Result<ContentstAccount> {
        let resp: RawAccountResponse = self.get_json("/account/info", &[]).await?;
        let Some(r) = resp.result else {
            anyhow::bail!("content.st account/info error: {:?}", resp.msg);
        };
        Ok(ContentstAccount {
            login: r.login.unwrap_or_default(),
            email: r.email.unwrap_or_default(),
            balance: as_string(&r.balance),
            storage_used: as_u64(&r.storage_used),
            storage_limit: as_u64(&r.storage_limit),
            files_total: r.files_total.unwrap_or(0),
            registered: r.registered,
        })
    }

    /// Every file on the account, page by page (`per_page` 100 is the API max).
    pub async fn file_list(&self) -> Result<Vec<RawFileItem>> {
        let mut all = Vec::new();
        let mut page = 1usize;
        loop {
            let page_s = page.to_string();
            let resp: RawFileListResponse = self
                .get_json("/file/list", &[("page", page_s.as_str()), ("per_page", "100")])
                .await?;
            let Some(res) = resp.result else { break };
            let files = res.files.unwrap_or_default();
            if files.is_empty() {
                break;
            }
            all.extend(files);
            let pages = res.pages.unwrap_or(1);
            if page >= pages {
                break;
            }
            page += 1;
        }
        Ok(all)
    }

    /// File info in batches of 100 (the API max per call).
    pub async fn file_info(&self, file_codes: &[String]) -> Result<Vec<RawFileItem>> {
        let mut out = Vec::new();
        // content.st accepts at most 50 codes per call; a larger batch answers
        // `403 Forbidden` and repeated failures block the API for a few minutes.
        for chunk in file_codes.chunks(50) {
            let joined = chunk.join(",");
            let resp: RawFileInfoResponse = self
                .get_json("/file/info", &[("file_code", joined.as_str())])
                .await?;
            if let Some(items) = resp.result {
                out.extend(items);
            }
        }
        Ok(out)
    }

    /// Queue a remote download of `source_url`; the API answers the new file_code
    /// immediately — progress is tracked with `file_info`.
    pub async fn remote_add(&self, source_url: &str) -> Result<String> {
        let resp: RawUploadUrlResponse = self
            .get_json("/upload/url", &[("url", source_url)])
            .await?;
        if let Some(r) = resp.result {
            if let Some(fc) = r.file_code {
                return Ok(fc);
            }
        }
        anyhow::bail!("content.st upload/url failed: {:?}", resp.msg)
    }
}

// ---------------------------------------------------------------------------
// Publishing to Cloudflare KV
// ---------------------------------------------------------------------------

pub async fn push_to_kv(state: &ContentstState) -> Result<()> {
    let json = serde_json::to_vec(state).context("Failed to serialize content.st state")?;
    crate::scanner::push_kv_value("contentst", &json).await
}

pub async fn publish_state(state: &ContentstState) -> Result<()> {
    push_to_kv(state).await
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

fn canplay_for(file: &RawFileItem) -> bool {
    file.status.as_deref() == Some(status::READY)
}

fn entry_from(file: &RawFileItem, code: &str) -> ContentstEntry {
    ContentstEntry {
        file_code: code.to_string(),
        embed_url: ContentstClient::embed_url_for(code),
        status: file.status.clone().unwrap_or_else(|| status::PROCESSING.to_string()),
        canplay: canplay_for(file),
        requested_at: file.uploaded.clone(),
        updated_at: Some(Utc::now().to_rfc3339()),
        checked_at: Some(Utc::now().to_rfc3339()),
    }
}

pub async fn sync(force: bool) -> Result<String> {
    let client = ContentstClient::new()?;
    let mut state = ContentstState::load().unwrap_or_default();
    let manifest = matcher::load_manifest()?;

    println!("{}", "Fetching content.st account & file list…".bright_cyan());
    let (acc_res, files_res) = tokio::join!(client.account_info(), client.file_list());
    if let Ok(acc) = acc_res {
        state.account = Some(acc);
        state.account_cached_at = Some(Utc::now().to_rfc3339());
    }
    let files = files_res.unwrap_or_default();
    println!("Found {} files on content.st.", files.len());

    let files_by_code: HashMap<&str, &RawFileItem> = files
        .iter()
        .filter_map(|f| f.file_code.as_deref().map(|fc| (fc, f)))
        .collect();

    // Prune only entries whose file is gone from the host; a failed entry is
    // kept (the file may still be processing) but never offered to the player.
    let mut pruned_dead = 0;
    state.entries.retain(|stream, entry| {
        if entry.status == status::FAILED {
            pruned_dead += 1;
            return false;
        }
        if !files_by_code.contains_key(entry.file_code.as_str()) {
            println!("  pruning deleted content.st entry {} for {}", entry.file_code, stream);
            pruned_dead += 1;
            return false;
        }
        true
    });
    if pruned_dead > 0 {
        println!("  pruned {} dead/failed content.st entr(y/ies)", pruned_dead);
    }

    // Refresh the status of every tracked entry (uploading/processing → ready).
    // `file/list` already carries each file's status, so use that first (one
    // call) and only ask `file/info` for codes outside the list (page 2+).
    // `file/info` accepts at most 50 codes per call: a larger batch answers
    // `403 Forbidden`, and repeated failures block the API for a few minutes
    // — the old 100-code chunks were silently ignored, so statuses went stale.
    let mut refreshed = 0;
    for entry in state.entries.values_mut() {
        let Some(file) = files_by_code.get(entry.file_code.as_str()) else { continue };
        let new_status = file.status.clone().unwrap_or_else(|| entry.status.clone());
        let new_canplay = canplay_for(file);
        if entry.status != new_status || entry.canplay != new_canplay {
            entry.status = new_status;
            entry.canplay = new_canplay;
            entry.checked_at = Some(Utc::now().to_rfc3339());
            refreshed += 1;
        }
    }
    let unlisted_codes: Vec<String> = state
        .entries
        .values()
        .filter(|e| !files_by_code.contains_key(e.file_code.as_str()))
        .map(|e| e.file_code.clone())
        .collect();
    for chunk in unlisted_codes.chunks(50) {
        match client.file_info(chunk).await {
            Ok(items) => {
                for item in items {
                    let Some(code) = item.file_code.as_deref() else { continue };
                    for entry in state.entries.values_mut() {
                        if entry.file_code != code {
                            continue;
                        }
                        let new_status = item.status.clone().unwrap_or_else(|| entry.status.clone());
                        let new_canplay = new_status == status::READY;
                        if entry.status != new_status || entry.canplay != new_canplay {
                            entry.status = new_status;
                            entry.canplay = new_canplay;
                            entry.checked_at = Some(Utc::now().to_rfc3339());
                            refreshed += 1;
                        }
                    }
                }
            }
            Err(e) => println!(
                "  ~ content.st file/info skipped for {} code(s): {}",
                chunk.len(),
                e
            ),
        }
    }
    if refreshed > 0 {
        println!("  refreshed {} content.st status(es)", refreshed);
    }

    // Stall detection: a queued import still at 0 bytes after CONTENTST_STALL_MINUTES
    // never downloaded (content.st accepts the link, then its importer does nothing).
    let mut stalled = 0usize;
    let now = Utc::now();
    for entry in state.entries.values_mut() {
        if entry.canplay || entry.status == status::FAILED {
            continue;
        }
        let Some(file) = files_by_code.get(entry.file_code.as_str()) else { continue };
        if as_u64(&file.size) > 0 {
            continue;
        }
        let age_min = entry
            .requested_at
            .as_deref()
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
            .map(|t| (now - t.with_timezone(&Utc)).num_minutes())
            .unwrap_or(0);
        if age_min >= CONTENTST_STALL_MINUTES {
            println!(
                "  stalled import {} (0 bytes after {} min) — marking failed",
                entry.file_code, age_min
            );
            entry.status = status::FAILED.to_string();
            entry.canplay = false;
            entry.checked_at = Some(Utc::now().to_rfc3339());
            stalled += 1;
        }
    }
    if stalled > 0 {
        println!(
            "  {} stalled content.st import(s) marked failed — `tenbit contentst remove-failed` clears them",
            stalled
        );
    }

    let mut auto_linked = 0;
    let mut claimed_codes: HashSet<String> = state
        .entries
        .values()
        .map(|e| e.file_code.clone())
        .collect();

    for f in &files {
        let Some(file_code) = f.file_code.as_deref() else { continue };
        if claimed_codes.contains(file_code) {
            continue;
        }
        let title = f.title.as_deref().unwrap_or_default();
        let file_tokens = matcher::normalize_tokens(title);
        let file_tier = resolution_tier(title);
        let canplay = canplay_for(f);

        // Movies: lowest tier first, so a 1080p encode never lands on a 4K slot.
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

            for (stream, slot_tier) in slots {
                if let Some(existing) = state.entries.get(&stream) {
                    if existing.status != status::FAILED && files_by_code.contains_key(existing.file_code.as_str()) {
                        continue;
                    }
                }
                if !matcher::file_matches_stream(&file_tokens, &m.title, &stream) {
                    continue;
                }
                if !matcher::tier_allows_link(file_tier, slot_tier) {
                    continue;
                }
                println!("  link: {} <- {} (file tier {})", stream, file_code, file_tier);
                state.set(stream.clone(), entry_from(f, file_code));
                claimed_codes.insert(file_code.to_string());
                auto_linked += 1;
                matched = true;
                break;
            }
            if matched {
                break;
            }
        }

        // Shows: match a season/episode file to the episode's slots.
        if !matched {
            'shows: for show in &manifest.shows {
                for season in &show.seasons {
                    for ep in &season.episodes {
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

                        for (stream, slot_tier) in slots {
                            if !matcher::file_matches_show(
                                &file_tokens,
                                &show.title,
                                ep.seasonNumber,
                                ep.episodeNumber,
                                &stream,
                            ) {
                                continue;
                            }
                            if !matcher::tier_allows_link(file_tier, slot_tier) {
                                continue;
                            }
                            if let Some(existing) = state.entries.get(&stream) {
                                if existing.status != status::FAILED
                                    && files_by_code.contains_key(existing.file_code.as_str())
                                {
                                    continue;
                                }
                            }
                            println!("  link: {} <- {} (file tier {})", stream, file_code, file_tier);
                            state.set(stream.clone(), entry_from(f, file_code));
                            claimed_codes.insert(file_code.to_string());
                            auto_linked += 1;
                            matched = true;
                            break 'shows;
                        }
                    }
                }
            }
        }
    }
    if auto_linked > 0 {
        println!("  auto-linked {} content.st file(s)", auto_linked);
    }

    state.last_sync = Some(Utc::now().to_rfc3339());
    state.updated_at = Some(Utc::now().to_rfc3339());
    state.save()?;
    publish_state(&state).await?;

    let _ = force;
    Ok(format!(
        "content.st sync: {} files, {} tracked, {} auto-linked, {} stalled",
        files.len(),
        state.entries.len(),
        auto_linked,
        stalled
    ))
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

fn ensure_under_limit(manifest: &Manifest, stream: &str) -> Result<()> {
    let limit = CONTENTST_MAX_FILE_BYTES;
    let too_big = |size: u64| -> Result<()> {
        if size > limit {
            anyhow::bail!(
                "File size ({:.2} GB) exceeds the 15 GB limit for content.st",
                size as f64 / (1024.0 * 1024.0 * 1024.0)
            );
        }
        Ok(())
    };
    for m in &manifest.movies {
        if m.stream == stream {
            return too_big(m.fileSize);
        }
        if let Some(v) = m.versions.iter().find(|v| v.stream == stream) {
            return too_big(if v.fileSize > 0 { v.fileSize } else { m.fileSize });
        }
    }
    for s in &manifest.shows {
        for sn in &s.seasons {
            for ep in &sn.episodes {
                if ep.stream == stream {
                    return too_big(ep.fileSize);
                }
                if let Some(v) = ep.versions.iter().find(|v| v.stream == stream) {
                    return too_big(if v.fileSize > 0 { v.fileSize } else { ep.fileSize });
                }
            }
        }
    }
    Ok(())
}

pub async fn upload_stream(stream: &str) -> Result<String> {
    if let Ok(manifest) = matcher::load_manifest() {
        ensure_under_limit(&manifest, stream)?;
    }

    let client = ContentstClient::new()?;
    let mut state = ContentstState::load().unwrap_or_default();

    if let Some(entry) = state.entry_for(stream) {
        if entry.status != status::FAILED && !entry.file_code.is_empty() {
            println!(
                "Stream {} already uploaded to content.st (file code: {})",
                stream, entry.file_code
            );
            return Ok(entry.file_code.clone());
        }
    }

    println!("Preparing signed worker URL for: {}", stream);
    let source_url = crate::vidara::upload_source_url_for_stream(stream);
    println!("Queueing remote upload on content.st…");
    let file_code = client.remote_add(&source_url).await?;
    println!("content.st returned file code: {}", file_code.bright_green());

    let entry = ContentstEntry {
        file_code: file_code.clone(),
        embed_url: ContentstClient::embed_url_for(&file_code),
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

    let client = match ContentstClient::new() {
        Ok(c) => c,
        Err(e) => {
            return targets
                .iter()
                .map(|(t, s)| (t.clone(), s.clone(), Err(anyhow::anyhow!("content.st client init failed: {}", e))))
                .collect();
        }
    };

    let mut state = ContentstState::load().unwrap_or_default();
    let mut results = Vec::new();
    let mut new_entries = Vec::new();
    let mut filtered = Vec::new();

    for (title, stream) in targets {
        if let Some(entry) = state.entry_for(stream) {
            if entry.status != status::FAILED && !entry.file_code.is_empty() {
                results.push((title.clone(), stream.clone(), Ok(entry.file_code.clone())));
                continue;
            }
        }
        filtered.push((title.clone(), stream.clone()));
    }

    for chunk in filtered.chunks(4) {
        let futures = chunk.iter().map(|(title, stream)| {
            let client = client.clone();
            let source_url = crate::vidara::upload_source_url_for_stream(stream);
            async move {
                let res = client.remote_add(&source_url).await;
                (title.clone(), stream.clone(), res)
            }
        });
        for (title, stream, res) in futures::future::join_all(futures).await {
            if let Ok(file_code) = &res {
                new_entries.push((
                    stream.clone(),
                    ContentstEntry {
                        file_code: file_code.clone(),
                        embed_url: ContentstClient::embed_url_for(file_code),
                        status: status::UPLOADING.to_string(),
                        canplay: false,
                        requested_at: Some(Utc::now().to_rfc3339()),
                        updated_at: Some(Utc::now().to_rfc3339()),
                        checked_at: Some(Utc::now().to_rfc3339()),
                    },
                ));
            }
            results.push((title, stream, res));
        }
    }

    if !new_entries.is_empty() {
        for (stream, entry) in new_entries {
            state.set(stream, entry);
        }
        if let Err(e) = state.save() {
            eprintln!("Failed to save content.st state: {}", e);
        }
        if let Err(e) = publish_state(&state).await {
            eprintln!("Failed to publish content.st state: {}", e);
        }
    }

    results
}

pub async fn upload_movie(query: &str) -> Result<String> {
    let manifest = matcher::load_manifest()?;
    let q = query.trim().to_lowercase();
    let movie = manifest
        .movies
        .iter()
        .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
        .context(format!("Movie not found: {}", query))?;
    let (stream, _size, _vid) = crate::vidara::pick_upload_stream(movie);
    upload_stream(&stream).await
}

pub async fn link_movie(query: &str, file_code: &str, version_stream: Option<&str>) -> Result<()> {
    let client = ContentstClient::new()?;
    let mut state = ContentstState::load().unwrap_or_default();

    let stream = match version_stream {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            let manifest = matcher::load_manifest()?;
            let q = query.trim().to_lowercase();
            let movie = manifest
                .movies
                .iter()
                .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
                .context(format!("Movie not found: {}", query))?;
            let (stream, _, _) = crate::vidara::pick_upload_stream(movie);
            stream
        }
    };

    let (status_str, canplay) = match client.file_info(&[file_code.to_string()]).await {
        Ok(items) => match items.into_iter().next() {
            Some(info) => {
                let cp = canplay_for(&info);
                if cp {
                    (status::READY.to_string(), true)
                } else {
                    (status::PROCESSING.to_string(), false)
                }
            }
            None => (status::READY.to_string(), true),
        },
        _ => (status::READY.to_string(), true),
    };

    state.set(
        stream,
        ContentstEntry {
            file_code: file_code.to_string(),
            embed_url: ContentstClient::embed_url_for(file_code),
            status: status_str,
            canplay,
            requested_at: Some(Utc::now().to_rfc3339()),
            updated_at: Some(Utc::now().to_rfc3339()),
            checked_at: Some(Utc::now().to_rfc3339()),
        },
    );
    state.save()?;
    publish_state(&state).await?;
    Ok(())
}

/// content.st has no delete endpoint — this drops the local mapping only, so
/// the site stops offering the player. The file stays on the host and is
/// removed from its dashboard.
pub async fn unlink_movie(query: &str, version_stream: Option<&str>) -> Result<()> {
    let mut state = ContentstState::load().unwrap_or_default();
    let stream = match version_stream {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            let manifest = matcher::load_manifest()?;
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
    let mut state = ContentstState::load().unwrap_or_default();
    let mut count = 0;
    if let Some(q) = query {
        let q = q.trim().to_lowercase();
        if let Ok(manifest) = matcher::load_manifest() {
            if let Some(m) = manifest.movies.iter().find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q) {
                let streams: Vec<String> = std::iter::once(m.stream.clone())
                    .chain(m.versions.iter().map(|v| v.stream.clone()))
                    .collect();
                for s in streams {
                    if let Some(e) = state.entries.get_mut(&s) {
                        e.status = status::READY.to_string();
                        e.canplay = true;
                        count += 1;
                    }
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
    let mut state = ContentstState::load().unwrap_or_default();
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
    let manifest = matcher::load_manifest()?;
    let state = ContentstState::load().unwrap_or_default();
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
                let (stream, size, _) = crate::vidara::pick_upload_stream(m);
                candidates.push(Candidate { title: m.title.clone(), stream, size });
            }
        }
    } else {
        for m in &manifest.movies {
            let has_active = m.versions.iter().any(|v| {
                state
                    .entry_for(&v.stream)
                    .map(|e| e.status != status::FAILED && !e.file_code.is_empty())
                    .unwrap_or(false)
            }) || state
                .entry_for(&m.stream)
                .map(|e| e.status != status::FAILED && !e.file_code.is_empty())
                .unwrap_or(false);
            if has_active {
                continue;
            }
            let (stream, size, _) = crate::vidara::pick_upload_stream(m);
            if max_bytes > 0 && size > max_bytes {
                continue;
            }
            candidates.push(Candidate { title: m.title.clone(), stream, size });
        }
    }

    candidates.sort_by_key(|c| c.size);
    let batch_targets: Vec<(String, String)> = candidates
        .into_iter()
        .take(limit)
        .map(|c| (c.title, c.stream))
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
// CLI command runners
// ---------------------------------------------------------------------------

pub async fn run_status() -> Result<()> {
    println!("{}", "content.st (content.st) Status".bright_cyan().bold());
    println!();

    let state = ContentstState::load().unwrap_or_default();
    if let Some(acc) = &state.account {
        let limit = if acc.storage_limit == 0 {
            "unlimited".to_string()
        } else {
            format!("{:.1} GB", acc.storage_limit as f64 / (1024.0 * 1024.0 * 1024.0))
        };
        println!("  {} Account: {} ({})", "✓".bright_green(), acc.login.bright_white().bold(), acc.email);
        println!(
            "  {} Storage used: {:.2} GB | limit: {}",
            "✓".bright_green(),
            acc.storage_used as f64 / (1024.0 * 1024.0 * 1024.0),
            limit
        );
        println!("  {} Files on host: {} | balance: {}", "✓".bright_green(), acc.files_total, acc.balance);
    } else {
        println!("  {} Account: not fetched yet (run `tenbit contentst sync`)", "~".bright_yellow());
    }

    let manifest = match matcher::load_manifest() {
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
    println!("  {} Tracked content.st entries: {}", "•".bright_cyan(), state.entries.len());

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
    let message = sync(force).await?;
    println!("{}", format!("✓ {}", message).bright_green());
    Ok(())
}

pub async fn run_upload(movie: &str) -> Result<()> {
    let file_code = upload_movie(movie).await?;
    println!("Upload queued successfully. File code: {}", file_code.bright_green());
    Ok(())
}

pub async fn run_link(movie: &str, file_code: &str) -> Result<()> {
    link_movie(movie, file_code, None).await?;
    println!("Linked '{}' to content.st code: {}", movie, file_code.bright_green());
    Ok(())
}

pub async fn run_unlink(movie: &str) -> Result<()> {
    unlink_movie(movie, None).await?;
    println!("Unlinked content.st entry for: {}", movie);
    Ok(())
}

pub async fn run_publish() -> Result<()> {
    let state = ContentstState::load().unwrap_or_default();
    publish_state(&state).await?;
    println!("{}", "✓ Published content.st state to KV".bright_green());
    Ok(())
}

pub async fn run_mark_ready(movie: Option<&str>) -> Result<()> {
    let count = mark_ready(movie).await?;
    println!("Marked {} entries ready.", count.to_string().bright_green());
    Ok(())
}

pub async fn run_remove_failed() -> Result<()> {
    let removed = remove_failed().await?;
    println!("Removed {} failed content.st entries.", removed);
    Ok(())
}

pub async fn run_queue(movies: Vec<String>, limit: usize, max_size: f64) -> Result<()> {
    println!(
        "{}",
        format!(
            "Queueing up to {} movies to content.st (max size: {:.1} GB)…",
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
