//! Byse (byse.sx) integration — remote upload + status tracking for in-browser playback.
//!
//! Byse (byse.sx, formerly Filemoon) is a video host that remote-uploads movies
//! from signed worker URLs and encodes them into streamable qualities on their CDN.
//!
//! This module provides:
//! - a REST API client (account info, file list, remote upload, file info, encoding status)
//! - persistent `byse.json` state store
//! - automatic title/filename matching against the catalog
//! - pushing state to Cloudflare KV and D1 (updating `vidmoly_links` for seamless playback)

use anyhow::{Context, Result};
use chrono::Utc;
use colored::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::manifest::{Manifest, Movie};
use crate::vidmoly::resolution_tier;

pub const BYSE_STATE_FILE: &str = "byse.json";
pub const BYSE_API_BASE: &str = "https://api.byse.sx";
pub const DEFAULT_BYSE_EMBED_BASE: &str = "https://bysefujedu.com/e";
pub const BYSE_EMBED_BASE: &str = "https://bysefujedu.com/e";

pub mod status {
    pub const UPLOADING: &str = "uploading";
    pub const PROCESSING: &str = "processing";
    pub const READY: &str = "ready";
    pub const FAILED: &str = "failed";
    /// The provider disabled the account: the file code is kept, but nothing
    /// can play until it is re-enabled (see `sync`).
    pub const DISABLED: &str = "disabled";
}

// ---------------------------------------------------------------------------
// State data structures
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ByseEntry {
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

impl From<ByseEntry> for crate::vidmoly::VidmolyEntry {
    fn from(b: ByseEntry) -> Self {
        Self {
            file_code: b.file_code,
            embed_url: b.embed_url,
            status: b.status,
            canplay: b.canplay,
            requested_at: b.requested_at,
            updated_at: b.updated_at,
            checked_at: b.checked_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ByseAccount {
    pub login: String,
    pub email: String,
    pub storage_used: u64,
    pub storage_left: String,
    pub files_total: usize,
    pub premium: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ByseState {
    pub account: Option<ByseAccount>,
    pub account_cached_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embed_domain: Option<String>,
    pub entries: HashMap<String, ByseEntry>,
    pub updated_at: Option<String>,
    pub last_sync: Option<String>,
}

impl ByseState {
    pub fn load() -> Result<Self> {
        let candidates = [
            "/opt/tenbit/byse.json",
            "state/byse.json",
            BYSE_STATE_FILE,
        ];
        for path in &candidates {
            if std::path::Path::new(path).exists() {
                let content = std::fs::read_to_string(path)
                    .with_context(|| format!("Failed to read {}", path))?;
                let state: ByseState = serde_json::from_str(&content)
                    .with_context(|| format!("Failed to parse {}", path))?;
                return Ok(state);
            }
        }
        Ok(ByseState::default())
    }

    pub fn save(&self) -> Result<()> {
        let json = serde_json::to_string_pretty(self)
            .context("Failed to serialize Byse state")?;

        let _ = std::fs::write(BYSE_STATE_FILE, &json);
        if std::path::Path::new("state").is_dir() {
            let _ = std::fs::write("state/byse.json", &json);
        }
        if std::path::Path::new("/opt/tenbit").is_dir() {
            let _ = std::fs::write("/opt/tenbit/byse.json", &json);
        }
        Ok(())
    }

    pub fn entry_for(&self, stream: &str) -> Option<&ByseEntry> {
        self.entries.get(stream)
    }

    pub fn set(&mut self, stream: String, entry: ByseEntry) {
        // Enforce 1:1 invariant: a file_code can only belong to one stream
        self.entries.retain(|s, e| s == &stream || e.file_code != entry.file_code);
        self.entries.insert(stream, entry);
        self.updated_at = Some(Utc::now().to_rfc3339());
    }

    pub fn remove_stream(&mut self, stream: &str) -> bool {
        let removed = self.entries.remove(stream).is_some();
        if removed {
            self.updated_at = Some(Utc::now().to_rfc3339());
        }
        removed
    }
}

// ---------------------------------------------------------------------------
// Byse API Response Schemas
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct RawAccountInfoResult {
    login: Option<String>,
    email: Option<String>,
    storage_used: Option<serde_json::Value>,
    storage_left: Option<serde_json::Value>,
    files_total: Option<usize>,
    premium: Option<u8>,
}

#[derive(Debug, Deserialize)]
struct RawAccountInfoResponse {
    status: Option<serde_json::Value>,
    result: Option<RawAccountInfoResult>,
    msg: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ByseFileItem {
    pub file_code: String,
    pub title: String,
    pub canplay: Option<serde_json::Value>,
    pub length: Option<serde_json::Value>,
    pub uploaded: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawFileListResult {
    files: Option<Vec<ByseFileItem>>,
}

#[derive(Debug, Deserialize)]
struct RawFileListResponse {
    status: Option<serde_json::Value>,
    result: Option<RawFileListResult>,
    msg: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawRemoteAddResult {
    filecode: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawRemoteAddResponse {
    status: Option<serde_json::Value>,
    result: Option<RawRemoteAddResult>,
    msg: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ByseRemoteStatusItem {
    pub status: Option<String>,
    pub progress: Option<serde_json::Value>,
    pub error: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawRemoteStatusResponse {
    status: Option<serde_json::Value>,
    result: Option<Vec<ByseRemoteStatusItem>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ByseFileInfoItem {
    pub file_code: String,
    pub file_title: Option<String>,
    pub canplay: Option<serde_json::Value>,
    pub status: Option<serde_json::Value>,
    pub file_length: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct RawFileInfoResponse {
    status: Option<serde_json::Value>,
    result: Option<Vec<ByseFileInfoItem>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ByseEncodingItem {
    pub file_code: Option<String>,
    pub name: Option<String>,
    pub status: Option<String>,
    pub progress: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct RawEncodingStatusResponse {
    status: Option<serde_json::Value>,
    result: Option<Vec<ByseEncodingItem>>,
}

// ---------------------------------------------------------------------------
// Byse API Client
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ByseClient {
    client: reqwest::Client,
    key: String,
}

impl ByseClient {
    pub fn new() -> Result<Self> {
        let key = std::env::var("BYSE_API_KEY")
            .or_else(|_| std::env::var("VIDMOLY_API_KEY"))
            .context("Neither BYSE_API_KEY nor VIDMOLY_API_KEY is set")?;

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()?;

        Ok(Self { client, key })
    }

    pub async fn account_info(&self) -> Result<ByseAccount> {
        let url = format!("{}/account/info?key={}", BYSE_API_BASE, self.key);
        let resp: RawAccountInfoResponse = self.client.get(&url).send().await?.json().await?;
        // A disabled account answers `{"msg":"Your account was disabled by
        // administrator","status":403}` with no `result` — surface the API's
        // message (the caller detects "disabled") instead of a generic error.
        let res = match resp.result {
            Some(r) => r,
            None => anyhow::bail!(
                "{}",
                resp.msg.unwrap_or_else(|| "Empty account result".to_string())
            ),
        };

        let storage_used = match res.storage_used {
            Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0),
            Some(serde_json::Value::String(s)) => s.parse().unwrap_or(0),
            _ => 0,
        };

        let storage_left = match res.storage_left {
            Some(serde_json::Value::String(s)) => s,
            Some(serde_json::Value::Number(n)) => n.to_string(),
            _ => "unlimited".to_string(),
        };

        Ok(ByseAccount {
            login: res.login.unwrap_or_default(),
            email: res.email.unwrap_or_default(),
            storage_used,
            storage_left,
            files_total: res.files_total.unwrap_or(0),
            premium: res.premium.unwrap_or(0),
        })
    }

    pub async fn get_embed_domain(&self) -> Result<String> {
        let url = format!("{}/get/domain?key={}", BYSE_API_BASE, self.key);
        #[derive(Deserialize)]
        struct DomainResponse {
            embed_domain: Option<String>,
        }
        let resp: DomainResponse = self.client.get(&url).send().await?.json().await?;
        resp.embed_domain.context("Missing embed_domain in API response")
    }

    pub async fn file_list(&self) -> Result<Vec<ByseFileItem>> {
        let mut all_files = Vec::new();
        let mut page = 1;
        loop {
            let url = format!("{}/file/list?key={}&page={}&per_page=100", BYSE_API_BASE, self.key, page);
            let resp: RawFileListResponse = self.client.get(&url).send().await?.json().await?;

            // Byse returns API errors with HTTP 200 (e.g. a disabled account
            // responds {"status":403,"msg":"Your account was disabled..."}).
            // Treating that as an empty file list makes sync() prune every
            // tracked link — always surface it as an error instead.
            let api_status = match &resp.status {
                Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(200),
                Some(serde_json::Value::String(s)) => s.parse::<i64>().unwrap_or(200),
                _ => 200,
            };
            if (400..600).contains(&api_status) {
                anyhow::bail!(
                    "Byse file list error ({api_status}): {}",
                    resp.msg.as_deref().unwrap_or("no message")
                );
            }

            if let Some(res) = resp.result {
                if let Some(files) = res.files {
                    if files.is_empty() {
                        break;
                    }
                    let count = files.len();
                    all_files.extend(files);
                    if count < 100 {
                        break;
                    }
                    page += 1;
                    if page > 20 {
                        break; // safety cap
                    }
                    continue;
                }
            }
            break;
        }
        Ok(all_files)
    }

    pub async fn remote_add(&self, source_url: &str) -> Result<String> {
        let encoded_url = url_encode(source_url);
        let url = format!("{}/remote/add?key={}&url={}", BYSE_API_BASE, self.key, encoded_url);
        let resp = self.client.get(&url).send().await?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            anyhow::bail!("Byse remote/add failed with HTTP {}: {}", status, body);
        }
        let parsed: RawRemoteAddResponse = serde_json::from_str(&body)
            .with_context(|| format!("Failed to parse Byse remote/add response: {}", body))?;
        if let Some(res) = parsed.result {
            if let Some(code) = res.filecode {
                return Ok(code);
            }
        }
        anyhow::bail!("Byse remote/add failed: {:?}", parsed.msg)
    }

    pub async fn remote_status(&self, file_code: &str) -> Result<Option<ByseRemoteStatusItem>> {
        let url = format!("{}/remote/status?key={}&file_code={}", BYSE_API_BASE, self.key, file_code);
        let resp: RawRemoteStatusResponse = self.client.get(&url).send().await?.json().await?;
        if let Some(list) = resp.result {
            if let Some(item) = list.into_iter().next() {
                return Ok(Some(item));
            }
        }
        Ok(None)
    }

    pub async fn file_info(&self, file_codes: &[String]) -> Result<Vec<ByseFileInfoItem>> {
        if file_codes.is_empty() {
            return Ok(Vec::new());
        }
        let codes = file_codes.join(",");
        let url = format!("{}/file/info?key={}&file_code={}", BYSE_API_BASE, self.key, codes);
        let resp: RawFileInfoResponse = self.client.get(&url).send().await?.json().await?;
        Ok(resp.result.unwrap_or_default())
    }

    pub async fn encoding_status(&self, file_code: &str) -> Result<Option<ByseEncodingItem>> {
        let url = format!("{}/encoding/status?key={}&file_code={}", BYSE_API_BASE, self.key, file_code);
        let resp: RawEncodingStatusResponse = self.client.get(&url).send().await?.json().await?;
        if let Some(list) = resp.result {
            if let Some(item) = list.into_iter().next() {
                return Ok(Some(item));
            }
        }
        Ok(None)
    }

    pub async fn upload_sub_file(&self, file_code: &str, sub_lang: &str, file_path: &std::path::Path) -> Result<()> {
        let url = format!("{}/upload/sub", BYSE_API_BASE);
        let bytes = tokio::fs::read(file_path).await
            .with_context(|| format!("Failed to read subtitle file {}", file_path.display()))?;
        let filename = file_path.file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_else(|| "subtitle.vtt".to_string());
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(filename)
            .mime_str("text/vtt")?;
        let form = reqwest::multipart::Form::new()
            .text("key", self.key.clone())
            .text("file_code", file_code.to_string())
            .text("sub_lang", sub_lang.to_string())
            .part("sub_file", part);
        let resp = self.client.post(&url).multipart(form).send().await?;
        let body: serde_json::Value = resp.json().await?;
        if body.get("status").and_then(|s| s.as_i64()) == Some(200) {
            Ok(())
        } else {
            let msg = body.get("msg").and_then(|m| m.as_str()).unwrap_or("Unknown error");
            anyhow::bail!("Byse upload/sub failed: {}", msg)
        }
    }

    pub async fn upload_sub_url(&self, file_code: &str, sub_lang: &str, sub_url: &str) -> Result<()> {
        let url = format!(
            "{}/upload/sub?key={}&file_code={}&sub_lang={}&sub_url={}",
            BYSE_API_BASE,
            self.key,
            file_code,
            url_encode(sub_lang),
            url_encode(sub_url)
        );
        let resp = self.client.get(&url).send().await?;
        let body: serde_json::Value = resp.json().await?;
        if body.get("status").and_then(|s| s.as_i64()) == Some(200) {
            Ok(())
        } else {
            let msg = body.get("msg").and_then(|m| m.as_str()).unwrap_or("Unknown error");
            anyhow::bail!("Byse upload/sub failed: {}", msg)
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers: Signed download URLs & String Normalization
// ---------------------------------------------------------------------------

pub fn embed_base() -> String {
    if let Ok(base) = std::env::var("BYSE_EMBED_BASE") {
        let b = base.trim();
        if !b.is_empty() {
            return b.trim_end_matches('/').to_string();
        }
    }
    if let Ok(domain) = std::env::var("BYSE_EMBED_DOMAIN") {
        let d = domain.trim();
        if !d.is_empty() {
            return format!("https://{}/e", d.trim_end_matches('/'));
        }
    }
    if let Ok(state) = ByseState::load() {
        if let Some(domain) = &state.embed_domain {
            let d = domain.trim();
            if !d.is_empty() {
                return format!("https://{}/e", d.trim_end_matches('/'));
            }
        }
    }
    DEFAULT_BYSE_EMBED_BASE.to_string()
}

pub fn embed_url_for(file_code: &str) -> String {
    format!("{}/{}", embed_base(), file_code)
}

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

/// Split a filename/title into lowercase alphanumeric tokens so comparisons
/// are token-exact — `"drishyam"` must never match inside `"drishyam3"`.
pub fn normalize_tokens(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

/// First plausible release year in a token list.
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

/// Decide whether a Byse file (identified by its tokenized title) corresponds
/// to a catalog movie stream.
///
/// Requires token-exact title containment — so `"Drishyam"` does **not** match
/// `"Drishyam 3"` — and, when both sides state a release year, that the years
/// agree. When only one side has a year, the title match is trusted.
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

/// Extract season and episode numbers from tokens (e.g. "s01e02", "s1e2", or "s01", "e02").
pub fn extract_season_episode(tokens: &[String]) -> Option<(u32, u32)> {
    // 1. Single token format: "s01e02" or "s1e2"
    for t in tokens {
        if t.starts_with('s') {
            if let Some(e_idx) = t.find('e') {
                if e_idx > 1 && e_idx < t.len() - 1 {
                    if let (Ok(s), Ok(e)) = (t[1..e_idx].parse::<u32>(), t[e_idx + 1..].parse::<u32>()) {
                        if (1..=99).contains(&s) && (1..=999).contains(&e) {
                            return Some((s, e));
                        }
                    }
                }
            }
        }
    }
    // 2. Adjacent tokens format: ["s01", "e02"] or ["s1", "e2"]
    for i in 0..tokens.len().saturating_sub(1) {
        let t1 = &tokens[i];
        let t2 = &tokens[i + 1];
        if t1.starts_with('s') && t1.len() >= 2 && t2.starts_with('e') && t2.len() >= 2 {
            if let (Ok(s), Ok(e)) = (t1[1..].parse::<u32>(), t2[1..].parse::<u32>()) {
                if (1..=99).contains(&s) && (1..=999).contains(&e) {
                    return Some((s, e));
                }
            }
        }
    }
    None
}

/// Decide whether a Byse file corresponds to a TV show episode stream.
pub fn file_matches_show(file_tokens: &[String], show_title: &str, season_num: u32, ep_num: u32, stream: &str) -> bool {
    let stopwords = ["the", "a", "of", "and"];
    let title_tokens: Vec<String> = normalize_tokens(show_title)
        .into_iter()
        .filter(|t| !stopwords.contains(&t.as_str()))
        .collect();

    // Check season/episode from file title
    if let Some((s, e)) = extract_season_episode(file_tokens) {
        if s == season_num && e == ep_num {
            if !title_tokens.is_empty() && title_tokens.iter().all(|t| file_tokens.contains(t)) {
                return true;
            }
        }
    }

    // Fallback: match against filename tokens from the stream
    let filename = stream.rsplit('/').next().unwrap_or(stream);
    let stream_tokens = normalize_tokens(filename);
    if let Some((s, e)) = extract_season_episode(&stream_tokens) {
        if s == season_num && e == ep_num {
            if let Some((fs, fe)) = extract_season_episode(file_tokens) {
                if fs == s && fe == e && !title_tokens.is_empty() && title_tokens.iter().all(|t| file_tokens.contains(t)) {
                    return true;
                }
            }
        }
    }

    false
}

pub fn urlencode_path(path: &str) -> String {
    path.split('/')
        .map(url_encode)
        .collect::<Vec<_>>()
        .join("/")
}

pub fn hmac_sha256_hex(secret: &str, msg: &str) -> String {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    type HmacSha256 = Hmac<Sha256>;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC can take key of any size");
    mac.update(msg.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

pub fn upload_source_url_for_stream(stream: &str) -> String {
    let worker = std::env::var("TENBIT_WORKER_URL")
        .unwrap_or_else(|_| "https://tenbit.thegt.dpdns.org".to_string());
    let mut url = format!("{}/api/dl/{}", worker.trim_end_matches('/'), urlencode_path(stream));
    if let Ok(secret) = std::env::var("STREAM_SIGNING_SECRET") {
        if !secret.trim().is_empty() {
            let expires = Utc::now().timestamp() + 3 * 24 * 3600; // 3 days
            let sig = hmac_sha256_hex(secret.trim(), &format!("{}:{}", stream, expires));
            url = format!("{}?expires={}&sig={}", url, expires, sig);
        }
    }
    url
}

pub fn pick_upload_stream(movie: &Movie) -> (String, u64, Option<String>) {
    if movie.versions.is_empty() {
        return (movie.stream.clone(), movie.fileSize, None);
    }
    let mut best_stream = movie.stream.clone();
    let mut best_size = movie.fileSize;
    let mut best_id: Option<String> = None;

    for v in &movie.versions {
        let sz = if v.fileSize > 0 { v.fileSize } else { movie.fileSize };
        if best_size == 0 || (sz > 0 && sz < best_size) {
            best_size = sz;
            best_stream = v.stream.clone();
            best_id = Some(v.id.clone());
        }
    }
    (best_stream, best_size, best_id)
}

// ---------------------------------------------------------------------------
// Cloudflare KV & D1 Publishing
// ---------------------------------------------------------------------------

pub async fn push_to_kv(state: &ByseState) -> Result<()> {
    let json = serde_json::to_vec(state).context("Failed to serialize Byse state")?;
    // Push to 'byse_v2' key (high performance edge key)
    let _ = crate::scanner::push_kv_value("byse_v2", &json).await;
    // Push to 'byse' key
    let _ = crate::scanner::push_kv_value("byse", &json).await;
    // Also push to 'vidmoly' key for 100% backwards compatibility with existing clients
    crate::scanner::push_kv_value("vidmoly", &json).await
}

pub async fn publish_state(state: &ByseState) -> Result<()> {
    push_to_kv(state).await?;
    // NOTE: D1 vidmoly_links writes removed — they caused ~123K+ row writes/day
    // (DELETE ALL + re-INSERT 643 rows every 30 min), exceeding Cloudflare's
    // free-plan 100K daily write limit. The worker reads Byse/Vidmoly data
    // from KV first (always populated), so D1 vidmoly_links is redundant.
    Ok(())
}



pub fn load_manifest() -> Result<Manifest> {
    for p in &["/opt/tenbit/manifest.json", "manifest.json", "state/manifest.json"] {
        if std::path::Path::new(p).exists() {
            return crate::manifest::read_manifest(p);
        }
    }
    crate::manifest::read_manifest("manifest.json")
}

// ---------------------------------------------------------------------------
// Sync, Upload, Link, Status Operations
// ---------------------------------------------------------------------------

/// A Byse file may fill a slot only at or below its own resolution tier — an
/// unknown tier (0) matches anything, because a mismatch can't be proven.
pub fn tier_allows_link(file_tier: u32, slot_tier: u32) -> bool {
    file_tier == 0 || slot_tier == 0 || file_tier >= slot_tier
}

/// Resolution tier of every catalog stream — the "slot" each stream represents.
pub fn catalog_slot_tiers(manifest: &Manifest) -> HashMap<String, u32> {
    let mut tiers = HashMap::new();
    for movie in &manifest.movies {
        for v in &movie.versions {
            tiers.insert(v.stream.clone(), resolution_tier(&v.resolution));
        }
        tiers.insert(movie.stream.clone(), resolution_tier(&movie.resolution));
    }
    for show in &manifest.shows {
        for sn in &show.seasons {
            for ep in &sn.episodes {
                for v in &ep.versions {
                    tiers.insert(v.stream.clone(), resolution_tier(&v.resolution));
                }
                tiers.insert(ep.stream.clone(), resolution_tier(&ep.resolution));
            }
        }
    }
    tiers
}

/// Choose which catalog stream each Byse file should fill.
///
/// Pure (no I/O, no state mutation) so it can be unit-tested against the real
/// catalog, and so the heal pass and the linker can never disagree. Streams in
/// `already_linked` are never stolen — those already have an encode.
///
/// Returns `stream -> file_code`.
pub fn plan_auto_links(
    files: &[ByseFileItem],
    manifest: &Manifest,
    already_linked: &HashSet<String>,
    already_used_codes: &HashSet<String>,
) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    let mut claimed_codes: HashSet<String> = already_used_codes.clone();

    for file in files {
        // Enforce 1:1 bijection: a Byse file code can only ever match one stream
        if claimed_codes.contains(&file.file_code) {
            continue;
        }
        let file_tokens = normalize_tokens(&file.title);
        if file_tokens.is_empty() {
            continue;
        }
        let file_tier = resolution_tier(&file.title);

        let mut matched = false;
        // 1. Try matching against movies
        for movie in &manifest.movies {
            // All slots for this movie, exact resolution tier match first,
            // then closest lower resolution tier.
            let mut slots: Vec<(String, u32)> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            let mut push = |stream: &str, tier: u32| {
                if !stream.is_empty() && seen.insert(stream.to_string()) {
                    slots.push((stream.to_string(), tier));
                }
            };
            push(&movie.stream, resolution_tier(&movie.resolution));
            for v in &movie.versions {
                push(&v.stream, resolution_tier(&v.resolution));
            }
            slots.sort_by_key(|(_, tier)| {
                if file_tier == *tier {
                    0
                } else if file_tier > *tier {
                    file_tier - *tier + 10
                } else {
                    1000 + (*tier - file_tier)
                }
            });

            for (s, slot_tier) in &slots {
                if already_linked.contains(s) || out.contains_key(s) {
                    continue;
                }
                if !file_matches_stream(&file_tokens, &movie.title, s) {
                    continue;
                }
                // A file may only fill a slot at or below its own resolution:
                // never advertise "4K" for a 1080p encode.
                if !tier_allows_link(file_tier, *slot_tier) {
                    continue;
                }
                out.insert(s.clone(), file.file_code.clone());
                claimed_codes.insert(file.file_code.clone());
                matched = true;
                break;
            }
            if matched {
                break;
            }
        }

        // 2. If not matched to a movie, try matching against TV show episodes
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
                        slots.sort_by_key(|(_, tier)| {
                            if file_tier == *tier {
                                0
                            } else if file_tier > *tier {
                                file_tier - *tier + 10
                            } else {
                                1000 + (*tier - file_tier)
                            }
                        });

                        for (s, slot_tier) in &slots {
                            if already_linked.contains(s) || out.contains_key(s) {
                                continue;
                            }
                            if !file_matches_show(&file_tokens, &show.title, sn.seasonNumber, ep.episodeNumber, s) {
                                continue;
                            }
                            if !tier_allows_link(file_tier, *slot_tier) {
                                continue;
                            }
                            out.insert(s.clone(), file.file_code.clone());
                            claimed_codes.insert(file.file_code.clone());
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
    out
}

/// Remove links whose Byse file resolution is LOWER than the slot it fills —
/// e.g. a 1080p encode advertised as "4K", so the site promised a quality it
/// cannot play. Mirrors `vidmoly::heal_wrong_resolution_links`: a file with an
/// unknown resolution (tier 0) is left alone because a mismatch can't be
/// proven. Returns the number of entries removed.
pub fn heal_wrong_resolution_links(
    state: &mut ByseState,
    manifest: &Manifest,
    files: &[ByseFileItem],
) -> usize {
    // stream -> resolution tier of the slot it represents.
    let slot_tiers = catalog_slot_tiers(manifest);

    // file_code -> resolution tier of the uploaded file.
    let file_tiers: HashMap<&str, u32> = files
        .iter()
        .map(|f| (f.file_code.as_str(), resolution_tier(&f.title)))
        .collect();

    let mut healed = 0usize;
    let streams: Vec<String> = state.entries.keys().cloned().collect();
    for stream in streams {
        let Some(slot_tier) = slot_tiers.get(stream.as_str()).copied() else {
            continue; // slot no longer in the manifest — prune handles it
        };
        let Some(entry) = state.entries.get(&stream) else {
            continue;
        };
        let Some(file_tier) = file_tiers.get(entry.file_code.as_str()).copied() else {
            continue;
        };
        if tier_allows_link(file_tier, slot_tier) {
            continue;
        }
        println!(
            "  heal: unlink {} (file tier {} < slot tier {}) <- {}",
            stream, file_tier, slot_tier, entry.file_code
        );
        state.entries.remove(&stream);
        healed += 1;
    }
    if healed > 0 {
        state.updated_at = Some(Utc::now().to_rfc3339());
    }
    healed
}

/// Remove duplicate links: each Byse file_code can only belong to ONE catalog stream.
/// When multiple streams in state share the same file_code, rank them and keep only
/// the single best match:
/// 1. Resolution tier match (file tier == slot tier)
/// 2. Title token overlap between file title and stream filename
/// 3. Prefer explicit ISO uploads (`requested_at` with 'T') over auto-link dates
pub fn heal_duplicate_links(
    state: &mut ByseState,
    manifest: &Manifest,
    files: &[ByseFileItem],
) -> usize {
    let mut code_to_streams: HashMap<String, Vec<String>> = HashMap::new();
    for (stream, entry) in &state.entries {
        code_to_streams
            .entry(entry.file_code.clone())
            .or_default()
            .push(stream.clone());
    }

    let files_by_code: HashMap<&str, &ByseFileItem> = files
        .iter()
        .map(|f| (f.file_code.as_str(), f))
        .collect();

    let slot_tiers = catalog_slot_tiers(manifest);
    let mut healed = 0usize;

    for (file_code, streams) in code_to_streams {
        if streams.len() <= 1 {
            continue;
        }

        let file_item = files_by_code.get(file_code.as_str());
        let file_title = file_item.map(|f| f.title.as_str()).unwrap_or("");
        let file_tokens = normalize_tokens(file_title);
        let file_tier = resolution_tier(file_title);

        let mut ranked = streams.clone();
        ranked.sort_by_key(|s| {
            let s_tier = slot_tiers.get(s.as_str()).copied().unwrap_or(0);
            let tier_diff = if file_tier > 0 && s_tier > 0 {
                (file_tier as i32 - s_tier as i32).abs()
            } else {
                10
            };

            let s_tokens = normalize_tokens(s);
            let token_overlap = if !file_tokens.is_empty() {
                file_tokens.iter().filter(|t| s_tokens.contains(t)).count() as i32
            } else {
                0
            };

            let entry = state.entries.get(s);
            let has_iso = entry
                .and_then(|e| e.requested_at.as_ref())
                .map(|r| r.contains('T'))
                .unwrap_or(false);

            (
                tier_diff,
                -token_overlap,
                if has_iso { 0 } else { 1 },
            )
        });

        let winner = ranked[0].clone();
        for s in &ranked[1..] {
            println!(
                "  heal: unlink duplicate stream {} (file_code {}) in favor of {}",
                s, file_code, winner
            );
            state.entries.remove(s);
            healed += 1;
        }
    }

    if healed > 0 {
        state.updated_at = Some(Utc::now().to_rfc3339());
    }
    healed
}

/// An empty remote list alongside tracked links means the provider/auth is
/// broken — never treat it as "all files were deleted".
fn ensure_remote_list_usable(remote_count: usize, tracked_count: usize) -> Result<()> {
    if remote_count == 0 && tracked_count > 0 {
        anyhow::bail!(
            "Byse returned an empty file list while {} entries are tracked; \
             refusing to prune local Byse state",
            tracked_count
        );
    }
    Ok(())
}

pub async fn sync(force: bool) -> Result<String> {
    let client = ByseClient::new()?;
    let mut state = ByseState::load().unwrap_or_default();
    let manifest = load_manifest()?;

    println!("{}", "Fetching Byse account & file list…".bright_cyan());
    let (acc_res, domain_res, files_res) = tokio::join!(
        client.account_info(),
        client.get_embed_domain(),
        client.file_list()
    );

    if let Ok(ref acc) = acc_res {
        state.account = Some(acc.clone());
        state.account_cached_at = Some(Utc::now().to_rfc3339());
    }

    if let Ok(domain) = domain_res {
        println!("  Assigned embed domain: {}", domain.bright_green());
        state.embed_domain = Some(domain);
    }

    // A disabled provider account (Byse answers 403 "Your account was
    // disabled by administrator") cannot serve any encode. Mark every tracked
    // entry unplayable but KEEP its file code, then publish: the site stops
    // offering a player that 404s, and the links come back if the account
    // does. This is a state change, never a wipe.
    let disabled = |e: &anyhow::Error| e.to_string().to_lowercase().contains("disabled");
    if acc_res.as_ref().err().map(disabled).unwrap_or(false)
        || files_res.as_ref().err().map(disabled).unwrap_or(false)
    {
        let mut marked = 0usize;
        for entry in state.entries.values_mut() {
            if entry.canplay || entry.status != status::DISABLED {
                entry.canplay = false;
                entry.status = status::DISABLED.to_string();
                marked += 1;
            }
        }
        state.last_sync = Some(Utc::now().to_rfc3339());
        state.save()?;
        publish_state(&state).await?;
        println!(
            "{}",
            format!(
                "! Byse account is disabled — {} entries marked unplayable (file codes kept).",
                marked
            )
            .bright_yellow()
        );
        return Ok(format!("account disabled: {} entries marked unplayable", marked));
    }

    let files = files_res.context("Failed to fetch Byse file list")?;
    println!("Found {} files on Byse.", files.len());

    // Safety net: an empty remote list while links are tracked is almost
    // always a provider/auth problem, not a mass deletion. Never let it prune
    // the entire local state (and republish that empty state to KV).
    ensure_remote_list_usable(files.len(), state.entries.len())?;

    // Heal links left behind by the old matcher (a 1080p encode sitting on a
    // 4K slot) before re-matching.
    let healed_res = heal_wrong_resolution_links(&mut state, &manifest, &files);
    let healed_dupes = heal_duplicate_links(&mut state, &manifest, &files);
    let healed = healed_res + healed_dupes;
    if healed > 0 {
        println!(
            "{}",
            format!("Unlinked {} mismatched/duplicate entr{}.", healed, if healed == 1 { "y" } else { "ies" }).bright_yellow()
        );
    }

    // Build remote file lookup map
    let files_by_code: HashMap<&str, &ByseFileItem> = files
        .iter()
        .map(|f| (f.file_code.as_str(), f))
        .collect();

    // Prune entries from state whose file_code no longer exists on Byse or is failed
    let mut pruned_dead = 0;
    state.entries.retain(|stream, entry| {
        if entry.status == status::FAILED {
            pruned_dead += 1;
            return false;
        }
        if !files_by_code.contains_key(entry.file_code.as_str()) {
            println!("  pruning deleted Byse entry {} for {}", entry.file_code, stream);
            pruned_dead += 1;
            return false;
        }
        true
    });
    if pruned_dead > 0 {
        println!("  pruned {} dead/failed Byse entr(y/ies)", pruned_dead);
    }

    // Auto-match existing Byse files to catalog streams. `plan_auto_links` is
    // the single source of truth for the matching rules — the heal pass above
    // and this linker therefore can never disagree about a link.
    let already_linked: HashSet<String> = state.entries.keys().cloned().collect();
    let already_used_codes: HashSet<String> = state.entries.values().map(|e| e.file_code.clone()).collect();
    let plan = plan_auto_links(&files, &manifest, &already_linked, &already_used_codes);

    let mut auto_linked = 0;
    for (stream, file_code) in &plan {
        let Some(file) = files.iter().find(|f| &f.file_code == file_code) else {
            continue;
        };
        println!(
            "  link: {} <- {} (file tier {})",
            stream,
            file_code,
            resolution_tier(&file.title)
        );
        let canplay = match &file.canplay {
            Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) == 1,
            Some(serde_json::Value::Bool(b)) => *b,
            _ => false,
        };

        state.entries.insert(stream.clone(), ByseEntry {
            file_code: file_code.clone(),
            embed_url: embed_url_for(file_code),
            status: if canplay { status::READY.to_string() } else { status::PROCESSING.to_string() },
            canplay,
            requested_at: file.uploaded.clone(),
            updated_at: Some(Utc::now().to_rfc3339()),
            checked_at: Some(Utc::now().to_rfc3339()),
        });
        auto_linked += 1;
    }

    // Probe pending/uploading entries: use in-memory files_by_code first (0 extra API calls)
    let files_by_code: HashMap<&str, &ByseFileItem> = files
        .iter()
        .map(|f| (f.file_code.as_str(), f))
        .collect();

    let mut updated_count = 0;
    let mut check_remote_errors: Vec<(String, String)> = Vec::new();

    for (stream, entry) in state.entries.iter_mut() {
        if entry.status == status::READY && !force {
            continue;
        }

        if let Some(f) = files_by_code.get(entry.file_code.as_str()) {
            // File HAS been downloaded by Byse and is in Byse's library!
            let canplay = match &f.canplay {
                Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) == 1,
                Some(serde_json::Value::Bool(b)) => *b,
                _ => false,
            };

            let new_status = if canplay {
                status::READY.to_string()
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
            // File is NOT in Byse's file_list.
            // It has NOT finished downloading to Byse yet, so it is in the remote queue or downloading.
            // It CANNOT be 'ready' and CANNOT be 'processing' (encoding).
            if entry.status != status::FAILED {
                let new_status = status::UPLOADING.to_string();
                let changed = entry.status != new_status || entry.canplay;
                entry.status = new_status;
                entry.canplay = false;
                entry.checked_at = Some(Utc::now().to_rfc3339());
                if changed {
                    entry.updated_at = Some(Utc::now().to_rfc3339());
                    updated_count += 1;
                }
                check_remote_errors.push((stream.clone(), entry.file_code.clone()));
            }
        }
    }

    // Check remote upload status for a bounded sample (up to 16 concurrent) to detect any errors/failures
    let check_batch: Vec<_> = check_remote_errors.into_iter().take(16).collect();
    if !check_batch.is_empty() {
        let futures = check_batch.iter().map(|(stream, code)| {
            let client = &client;
            async move {
                let status = client.remote_status(code).await.ok().flatten();
                (stream.clone(), status)
            }
        });
        let results = futures::future::join_all(futures).await;
        for (stream, rs_opt) in results {
            if let Some(rs) = rs_opt {
                let is_err = rs.error.as_deref().map(|e| !e.trim().is_empty()).unwrap_or(false)
                    || rs.status.as_deref().map(|s| s.eq_ignore_ascii_case("error") || s.eq_ignore_ascii_case("failed")).unwrap_or(false);
                if is_err {
                    if let Some(e) = state.entries.get_mut(&stream) {
                        e.status = status::FAILED.to_string();
                        e.canplay = false;
                        e.updated_at = Some(Utc::now().to_rfc3339());
                        e.checked_at = Some(Utc::now().to_rfc3339());
                        updated_count += 1;
                    }
                }
            }
        }
    }

    // Normalize existing embed URLs to use the current embed domain while preserving any query parameters
    for entry in state.entries.values_mut() {
        let expected_base = embed_url_for(&entry.file_code);
        if let Some(pos) = entry.embed_url.find('?') {
            let query = &entry.embed_url[pos..];
            let current_base = &entry.embed_url[..pos];
            if current_base != expected_base {
                entry.embed_url = format!("{}{}", expected_base, query);
            }
        } else if entry.embed_url != expected_base {
            entry.embed_url = expected_base;
        }
    }

    state.last_sync = Some(Utc::now().to_rfc3339());
    state.save()?;
    publish_state(&state).await?;

    let msg = format!(
        "Byse sync finished: {} auto-linked, {} entries updated.",
        auto_linked, updated_count
    );
    println!("{}", msg.bright_green());
    Ok(msg)
}

pub async fn upload_stream(stream: &str) -> Result<String> {
    // Enforce 15 GB file size limit
    if let Ok(manifest) = load_manifest() {
        let max_bytes: u64 = 15 * 1024 * 1024 * 1024;
        for m in &manifest.movies {
            if !m.versions.is_empty() {
                if let Some(v) = m.versions.iter().find(|v| v.stream == stream) {
                    if v.fileSize > max_bytes {
                        anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Byse upload", v.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
                    }
                    continue;
                }
            }
            if m.stream == stream && m.fileSize > max_bytes {
                anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Byse upload", m.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
            }
        }
        for s in &manifest.shows {
            for sn in &s.seasons {
                for ep in &sn.episodes {
                    if !ep.versions.is_empty() {
                        if let Some(v) = ep.versions.iter().find(|v| v.stream == stream) {
                            if v.fileSize > max_bytes {
                                anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Byse upload", v.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
                            }
                            continue;
                        }
                    }
                    if ep.stream == stream && ep.fileSize > max_bytes {
                        anyhow::bail!("File size ({:.2} GB) exceeds 15 GB limit for Byse upload", ep.fileSize as f64 / (1024.0 * 1024.0 * 1024.0));
                    }
                }
            }
        }
    }

    let client = ByseClient::new()?;
    let mut state = ByseState::load().unwrap_or_default();

    if let Some(entry) = state.entry_for(stream) {
        if entry.status != status::FAILED && !entry.file_code.is_empty() {
            println!("Stream {} already uploaded to Byse (file code: {})", stream, entry.file_code);
            return Ok(entry.file_code.clone());
        }
    }

    println!("Preparing signed worker URL for: {}", stream);
    let source_url = upload_source_url_for_stream(stream);
    println!("Queueing remote upload on Byse…");
    let file_code = client.remote_add(&source_url).await?;
    println!("Byse returned file code: {}", file_code.bright_green());

    let entry = ByseEntry {
        file_code: file_code.clone(),
        embed_url: embed_url_for(&file_code),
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

    let client = match ByseClient::new() {
        Ok(c) => c,
        Err(e) => {
            return targets
                .iter()
                .map(|(t, s)| (t.clone(), s.clone(), Err(anyhow::anyhow!("Byse client init failed: {}", e))))
                .collect();
        }
    };

    let mut state = ByseState::load().unwrap_or_default();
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
                let entry = ByseEntry {
                    file_code: file_code.clone(),
                    embed_url: embed_url_for(file_code),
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
            eprintln!("Failed to save Byse state: {}", e);
        }
        if let Err(e) = publish_state(&state).await {
            eprintln!("Failed to publish Byse state: {}", e);
        }
    }

    results
}

pub async fn upload_movie(query: &str) -> Result<String> {
    let manifest = load_manifest()?;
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
    let mut state = ByseState::load().unwrap_or_default();
    let stream = match version_stream {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            let manifest = load_manifest()?;
            let q = query.trim().to_lowercase();
            let movie = manifest
                .movies
                .iter()
                .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
                .context(format!("Movie not found: {}", query))?;
            movie.stream.clone()
        }
    };

    let entry = ByseEntry {
        file_code: file_code.to_string(),
        embed_url: embed_url_for(file_code),
        status: status::READY.to_string(),
        canplay: true,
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
    let mut state = ByseState::load().unwrap_or_default();
    let stream = match version_stream {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            let manifest = load_manifest()?;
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
    let mut state = ByseState::load().unwrap_or_default();
    let mut count = 0;
    if let Some(q) = query {
        let q = q.trim().to_lowercase();
        let manifest = load_manifest()?;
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

// ---------------------------------------------------------------------------
// CLI Command Runners
// ---------------------------------------------------------------------------

pub async fn run_status() -> Result<()> {
    println!("{}", "Byse (byse.sx) Status".bright_cyan().bold());
    println!();

    let state = ByseState::load().unwrap_or_default();
    if let Some(acc) = &state.account {
        println!("  {} Account: {} ({})", "✓".bright_green(), acc.login.bright_white().bold(), acc.email);
        if let Some(domain) = &state.embed_domain {
            println!("  {} Embed domain: {}", "✓".bright_green(), domain.bright_green());
        }
        println!("  {} Storage used: {} bytes | Storage left: {}", "✓".bright_green(), acc.storage_used, acc.storage_left);
        println!("  {} Files on host: {}", "✓".bright_green(), acc.files_total);
    } else {
        println!("  {} Account: not fetched yet (run `tenbit byse sync`)", "~".bright_yellow());
    }

    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            println!("  {} manifest.json not found — run `tenbit sync` first", "✗".bright_red());
            return Ok(());
        }
    };

    println!();
    println!(
        "  {} Total catalog: {} movies, {} TV shows ({} episodes)",
        "•".bright_cyan(),
        manifest.movies.len(),
        manifest.shows.len(),
        manifest.total_episodes
    );
    println!("  {} Tracked Byse entries: {}", "•".bright_cyan(), state.entries.len());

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
    println!("Linked '{}' to Byse code: {}", movie, file_code.bright_green());
    Ok(())
}

pub async fn run_unlink(movie: &str) -> Result<()> {
    unlink_movie(movie, None).await?;
    println!("Unlinked Byse entry for: {}", movie);
    Ok(())
}

pub async fn run_publish() -> Result<()> {
    let state = ByseState::load().unwrap_or_default();
    publish_state(&state).await?;
    println!("{}", "✓ Published Byse state to KV and D1".bright_green());
    Ok(())
}

pub async fn run_mark_ready(movie: Option<&str>) -> Result<()> {
    let count = mark_ready(movie).await?;
    println!("Marked {} entries ready.", count.to_string().bright_green());
    Ok(())
}

pub async fn remove_failed() -> Result<usize> {
    let mut state = ByseState::load().unwrap_or_default();
    let before = state.entries.len();
    state.entries.retain(|_, e| e.status != status::FAILED);
    let removed = before - state.entries.len();
    if removed > 0 {
        state.save()?;
        publish_state(&state).await?;
    }
    Ok(removed)
}

pub async fn run_remove_failed() -> Result<()> {
    let count = remove_failed().await?;
    println!("Removed {} failed Byse entries.", count.to_string().bright_green());
    Ok(())
}

pub async fn queue_batch(
    movie_queries: &[String],
    limit: usize,
    max_size_gb: f64,
) -> Result<Vec<(String, Result<String>)>> {
    let manifest = load_manifest()?;
    let state = ByseState::load().unwrap_or_default();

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
            } else {
                eprintln!("Warning: Movie '{}' not found in catalog, skipping.", query);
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

        candidates.sort_by_key(|c| c.size);
    }

    let to_queue: Vec<Candidate> = candidates.into_iter().take(limit).collect();
    if to_queue.is_empty() {
        println!("{}", "No eligible movies to queue (all movies uploaded or exceeding size filter).".yellow());
        return Ok(Vec::new());
    }

    println!(
        "Queueing {} movies to Byse (max size: {:.1} GB)…",
        to_queue.len().to_string().bright_cyan(),
        max_size_gb
    );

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

pub async fn run_queue(movies: Vec<String>, limit: usize, max_size: f64) -> Result<()> {
    let res = queue_batch(&movies, limit, max_size).await?;
    let ok = res.iter().filter(|(_, r)| r.is_ok()).count();
    let err = res.len() - ok;
    println!("\nBatch queue completed: {} queued, {} failed.", ok.to_string().bright_green(), err.to_string().bright_red());
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn refuses_to_prune_on_empty_remote_list() {
        assert!(super::ensure_remote_list_usable(0, 747).is_err());
        assert!(super::ensure_remote_list_usable(0, 0).is_ok());
        assert!(super::ensure_remote_list_usable(5, 747).is_ok());
    }

    use super::*;

    fn tokens(s: &str) -> Vec<String> {
        normalize_tokens(s)
    }

    #[test]
    fn extract_year_ignores_resolution_tokens() {
        let t = tokens("Drishyam.3.2026.2160p.AMZN.WEB-DL.H.265-XDMovies.com.mkv");
        assert_eq!(extract_year(&t), Some(2026));
    }

    #[test]
    fn tokenizes_on_separators_and_drops_empty_parts() {
        assert_eq!(tokens("H.265"), vec!["h", "265"]);
        assert_eq!(tokens("  a--b._c  "), vec!["a", "b", "c"]);
        assert!(tokens("...").is_empty());
    }

    /// Regression: the old substring test linked "Drishyam" (2013) to the
    /// "Drishyam 3" encode, so the browser played the wrong film.
    #[test]
    fn does_not_match_sequel_file_to_original_movie() {
        let file = tokens(
            "Drishyam 3 (2026) DS4K Dual Audio Movie HD ESub 1080p HEVC 10bit - MoviesDrives.CV.mkv",
        );
        assert!(!file_matches_stream(
            &file,
            "Drishyam",
            "Drishyam.2013.1080p.BluRay.HIN.MAL.2.0.ESub.x264.mkv"
        ));
    }

    #[test]
    fn matches_the_correct_movie() {
        let file = tokens(
            "Drishyam 3 (2026) DS4K Dual Audio Movie HD ESub 1080p HEVC 10bit - MoviesDrives.CV.mkv",
        );
        assert!(file_matches_stream(
            &file,
            "Drishyam 3",
            "Drishyam.3.2026.2160p.AMZN.WEB-DL.DDP5.1.H.265-XDMovies.com.mkv"
        ));
    }

    #[test]
    fn does_not_match_a_different_year() {
        let file = tokens("Drishyam.2.Hindi.2022.1080p.AMZN.WEB-DL.DDP5.1.H.265-XDMovies.mkv");
        assert!(!file_matches_stream(
            &file,
            "Drishyam 2",
            "Drishyam.2.2021.2160p.AMZN.WEB-DL.DDP5.1.H.265-XDMovies.com.mkv"
        ));
    }

    #[test]
    fn title_matching_is_word_exact() {
        let file = tokens("Drishyam3.2026.1080p.WEB-DL.mkv");
        assert!(!file_matches_stream(
            &file,
            "Drishyam",
            "Drishyam.2013.1080p.WEB-DL.mkv"
        ));
    }

    #[test]
    fn matches_multi_word_titles() {
        let name = "Avengers.Age.of.Ultron.2015.1080p.BluRay.x265.10Bit.DD+7.1-Pahe.in.mkv";
        assert!(file_matches_stream(
            &tokens(name),
            "Avengers: Age of Ultron",
            name
        ));
    }

    #[test]
    fn matches_when_only_one_side_states_a_year() {
        let file = tokens("Some.Movie.1080p.WEB-DL.mkv");
        assert!(file_matches_stream(&file, "Some Movie", "Some.Movie.mkv"));
    }

    /// Regression: `byse sync` used to link the 4K "Avengers: Age of Ultron"
    /// version to the 1080p encode, so the UI advertised 4K but played 1080p.
    #[test]
    fn lower_resolution_file_cannot_fill_a_higher_resolution_slot() {
        let file_tier = resolution_tier("Avengers Age of Ultron 2015 1080p BluRay x265 10Bit");
        let slot_4k = resolution_tier("Avengers - Age of Ultron 2015 2160p 4K BluRay HDR");
        let slot_1080p = resolution_tier("Avengers.Age.of.Ultron.2015.1080p.BluRay.mkv");
        assert_eq!(file_tier, 2);
        assert_eq!(slot_4k, 4);
        assert_eq!(slot_1080p, 2);
        assert!(!tier_allows_link(file_tier, slot_4k));
        assert!(tier_allows_link(file_tier, slot_1080p));
    }

    #[test]
    fn higher_resolution_file_may_fill_a_lower_slot() {
        // A 4K encode on a 1080p slot is the best available file — allowed.
        assert!(tier_allows_link(4, 2));
    }

    #[test]
    fn unknown_tiers_never_block_or_force_a_link() {
        assert!(tier_allows_link(0, 4));
        assert!(tier_allows_link(2, 0));
        assert!(tier_allows_link(0, 0));
    }

    /// Temporary diagnostic: run the real planner against the live catalog
    /// dump (skipped when the fixture is absent).
    #[test]
    fn diag_plan_against_real_manifest() {
        let path = "/tmp/tenbit-diag/manifest.json";
        if !std::path::Path::new(path).exists() {
            return;
        }
        let manifest = crate::manifest::read_manifest(path).unwrap();
        let mk = |code: &str, title: &str| ByseFileItem {
            file_code: code.to_string(),
            title: title.to_string(),
            canplay: None,
            length: None,
            uploaded: None,
        };
        let files = vec![
            mk("18be6twy0im4", "Drishyam 2 Hindi 2022 1080p AMZN WEB-DL DDP5 1 H 265-XDMovies"),
            mk("2txct6exwcq0", "Drishyam 3 (2026) DS4K Dual Audio (Hindi (HQ Dub) + Malayalam) Movie HD ESub 1080p HEVC 10bit - MoviesDrives CV"),
            mk("fxor14dxow1s", "Avengers Age of Ultron 2015 1080p BluRay x265 10Bit DD 2B7 1-Pahe in"),
        ];
        // The three 1080p slots that survive the heal pass.
        let linked: HashSet<String> = [
            "Avengers.Age.of.Ultron.2015.1080p.BluRay.x265.10Bit.DD+7.1-Pahe.in.mkv",
            "Drishyam 3 (2026) DS4K Dual Audio (Hindi (HQ Dub) + Malayalam) Movie HD ESub 1080p HEVC 10bit - MoviesDrives.CV.mkv",
            "Drishyam.2.Hindi.2022.1080p.AMZN.WEB-DL.DDP5.1.H.265-XDMovies.mkv",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();

        let used_codes: HashSet<String> = HashSet::new();
        let plan = plan_auto_links(&files, &manifest, &linked, &used_codes);
        println!("PLAN ({} new links):", plan.len());
        for (s, c) in &plan {
            println!("   {} -> {}", c, &s[..s.len().min(70)]);
        }
        assert!(plan.is_empty(), "expected no new links, got {}", plan.len());
    }

    #[test]
    fn does_not_match_an_unrelated_file() {
        let file = tokens("Terrifier.2.2022.1080p.BluRay.HEVC.mkv");
        assert!(!file_matches_stream(
            &file,
            "Drishyam 3",
            "Drishyam.3.2026.2160p.mkv"
        ));
    }

    #[test]
    fn heal_duplicate_links_removes_mismatched_slot() {
        let mut state = ByseState::default();
        let s_4k = "Avengers Endgame 2019 2160p HDR BluRay 10Bit DDP5.1 Hindi - AAC7.1 English x265 ESUBS Tigole.mkv";
        let s_1080p = "Avengers-Endgame (2019) IMAX 1080p 10bit DSNP WEB-DL Org DDP 5.1 Hindi-English Atmos H.265-TombDoc.mkv";

        state.entries.insert(
            s_4k.to_string(),
            ByseEntry {
                file_code: "vsw9g7ebyjnh".to_string(),
                embed_url: "https://bysefujedu.com/e/vsw9g7ebyjnh".to_string(),
                status: "ready".to_string(),
                canplay: true,
                requested_at: Some("2026-09-18T12:45:44.018836855+00:00".to_string()),
                updated_at: None,
                checked_at: None,
            },
        );
        state.entries.insert(
            s_1080p.to_string(),
            ByseEntry {
                file_code: "vsw9g7ebyjnh".to_string(),
                embed_url: "https://bysefujedu.com/e/vsw9g7ebyjnh".to_string(),
                status: "ready".to_string(),
                canplay: true,
                requested_at: Some("2026-09-18 13:14:46".to_string()),
                updated_at: None,
                checked_at: None,
            },
        );

        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "version": 1,
            "generated_at": "2026-09-20T00:00:00Z",
            "total_movies": 1,
            "total_size": 0,
            "movies": [{
                "id": "Avengers.Endgame.2019",
                "title": "Avengers: Endgame",
                "year": 2019,
                "duration": 10800,
                "resolution": "3840x1608",
                "codec": "hevc",
                "bitrate": 5000000,
                "fps": 24.0,
                "hdr": true,
                "dolbyVision": false,
                "container": "mkv",
                "fileSize": 10000000000u64,
                "stream": s_4k,
                "audioTracks": [],
                "subtitleTracks": [],
                "badges": [],
                "versions": [
                    {
                        "id": "2160p",
                        "label": "4K HDR",
                        "resolution": "3840x1608",
                        "stream": s_4k,
                        "fileSize": 10000000000u64,
                        "codec": "hevc",
                        "container": "mkv",
                        "bitrate": 5000000,
                        "fps": 24.0,
                        "hdr": true,
                        "dolbyVision": false,
                        "audioTracks": [],
                        "subtitleTracks": [],
                        "badges": []
                    },
                    {
                        "id": "1080p",
                        "label": "1080p",
                        "resolution": "1920x1080",
                        "stream": s_1080p,
                        "fileSize": 5000000000u64,
                        "codec": "hevc",
                        "container": "mkv",
                        "bitrate": 2500000,
                        "fps": 24.0,
                        "hdr": false,
                        "dolbyVision": false,
                        "audioTracks": [],
                        "subtitleTracks": [],
                        "badges": []
                    }
                ]
            }],
            "shows": []
        })).unwrap();

        let files = vec![ByseFileItem {
            file_code: "vsw9g7ebyjnh".to_string(),
            title: "Avengers Endgame 2019 2160p HDR BluRay 10Bit DDP5 1 Hindi - AAC7 1 English x265 ESUBS Tigole".to_string(),
            canplay: Some(serde_json::json!(1)),
            length: None,
            uploaded: Some("2026-09-18 13:14:46".to_string()),
        }];

        let healed = heal_duplicate_links(&mut state, &manifest, &files);
        assert_eq!(healed, 1);
        assert_eq!(state.entries.len(), 1);
        assert!(state.entries.contains_key(s_4k));
        assert!(!state.entries.contains_key(s_1080p));
    }

    #[test]
    fn matches_tv_show_episodes() {
        let ep1_stream = "Game.Of.Thrones.S01.1080p.10Bit/Game.Of.Thrones.S01E01.1080p.10Bit.mkv";
        let ep2_stream = "Game.Of.Thrones.S01.1080p.10Bit/Game.Of.Thrones.S01E02.1080p.10Bit.mkv";

        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "version": 1,
            "generated_at": "2026-09-20T00:00:00Z",
            "total_movies": 0,
            "total_size": 0,
            "movies": [],
            "shows": [{
                "id": "game-of-thrones",
                "title": "Game of Thrones",
                "firstAirYear": 2011,
                "seasons": [{
                    "seasonNumber": 1,
                    "episodes": [
                        {
                            "id": "got-s01e01",
                            "episodeNumber": 1,
                            "seasonNumber": 1,
                            "title": "Winter Is Coming",
                            "stream": ep1_stream,
                            "duration": 3600,
                            "resolution": "1920x1080",
                            "codec": "hevc",
                            "bitrate": 2000000,
                            "hdr": false,
                            "dolbyVision": false,
                            "container": "mkv",
                            "fileSize": 2000000000u64,
                            "versions": []
                        },
                        {
                            "id": "got-s01e02",
                            "episodeNumber": 2,
                            "seasonNumber": 1,
                            "title": "The Kingsroad",
                            "stream": ep2_stream,
                            "duration": 3600,
                            "resolution": "1920x1080",
                            "codec": "hevc",
                            "bitrate": 2000000,
                            "hdr": false,
                            "dolbyVision": false,
                            "container": "mkv",
                            "fileSize": 2000000000u64,
                            "versions": []
                        }
                    ]
                }]
            }]
        })).unwrap();

        let files = vec![
            ByseFileItem {
                file_code: "got01code".to_string(),
                title: "Game Of Thrones S01E01 Winter Is Coming 1080p 10Bit BluRay Hindi English Esubs".to_string(),
                canplay: Some(serde_json::json!(1)),
                length: None,
                uploaded: Some("2026-09-18 13:14:46".to_string()),
            },
            ByseFileItem {
                file_code: "got02code".to_string(),
                title: "Game Of Thrones S01E02 The Kingsroad 1080p 10Bit BluRay Hindi English Esubs".to_string(),
                canplay: Some(serde_json::json!(1)),
                length: None,
                uploaded: Some("2026-09-18 13:15:46".to_string()),
            },
        ];

        let plan = plan_auto_links(&files, &manifest, &HashSet::new(), &HashSet::new());
        assert_eq!(plan.len(), 2);
        assert_eq!(plan.get(ep1_stream).unwrap(), "got01code");
        assert_eq!(plan.get(ep2_stream).unwrap(), "got02code");

        let slot_tiers = catalog_slot_tiers(&manifest);
        assert!(slot_tiers.contains_key(ep1_stream));
        assert!(slot_tiers.contains_key(ep2_stream));
    }
}

