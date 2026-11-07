//! Vidmoly integration — remote upload + status tracking for in-browser playback.
//!
//! Vidmoly (vidmoly.me) is a video host that can *remote-upload* a movie from a
//! public URL, then automatically encodes it into streamable qualities on their
//! CDN. That gives the web frontend a fast "Watch in Browser" option while the
//! original master file stays safely in the Hugging Face bucket.
//!
//! This module provides:
//! - a small API client (account info, file list, remote upload, file info)
//! - a persistent `vidmoly.json` state store (like `overrides.json`) mapping
//!   each movie version's stream path to its vidmoly file code + status
//! - automatic matching: when a file already exists on vidmoly (uploaded
//!   manually or via the web UI), `sync` links it to the right movie by
//!   fuzzy title matching — no manual bookkeeping needed
//! - pushing the state to Cloudflare KV so the worker + frontend can serve it
//!
//! ## API budget
//!
//! Vidmoly enforces a **hard daily limit of 50 API requests** (even rejected
//! 429 responses count against the budget). Normal 200 responses do NOT carry
//! the quota counters — only exhausted (429) responses report `limit` /
//! `used_today` / `remaining_today`, so waiting for a 429 would only teach us
//! the budget AFTER it is already spent. To stay under the budget we:
//!
//! - **count every API request locally** in `vidmoly.json` and refuse new
//!   calls once ~48 of the 50 daily requests are used (the primary guard)
//! - also record quota fields from 429 responses when they do appear
//!   (`record_quota`) and honor them while fresh
//! - refuse to call the API when the budget is (nearly) exhausted
//! - cache account info and the file list with 24h TTLs
//! - batch all status probes into a single `file/info` request
//! - apply a per-entry status cooldown (never re-probe the same file too soon)
//! - serve the admin overview **entirely from the local state** — the admin UI
//!   polls every minute and must never touch the API
//!
//! Env vars:
//! - `VIDMOLY_API_KEY` (required) — the vidmoly API key
//! - `HF_BUCKET` (optional) — bucket for upload source URLs (defaults to
//!   `sacreblue/tenbit-bkp`); the direct HF resolve URL is handed to vidmoly

use anyhow::{Context, Result};
use chrono::Utc;
use colored::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::manifest::{Manifest, Movie};

pub const VIDMOLY_STATE_FILE: &str = "vidmoly.json";
pub const VIDMOLY_API_BASE: &str = "https://vidmoly.me/api";

/// Hard daily API request limit imposed by vidmoly.
pub const QUOTA_LIMIT: u32 = 50;
/// Always keep this many requests in reserve (we never spend the last one).
pub const QUOTA_SAFETY_MARGIN: i64 = 2;
/// Age-based backstop for quota staleness. The primary staleness signal is
/// the recorded `date` (see `quota_snapshot`) — vidmoly's `server_time` is
/// UTC, so an older date means the daily counter has reset and a probe call
/// is allowed immediately. The age backstop only matters for *same-day*
/// readings, where we want the numbers to stay authoritative for the rest of
/// the day (a fresh 429 must keep blocking uploads until midnight).
pub const QUOTA_RECORD_TTL_SECS: i64 = 24 * 3600;
/// Account-info cache lifetime (the account barely changes). Encodes take
/// hours to days, so a daily refresh is plenty — this keeps us far under the
/// 50-requests/day budget.
pub const ACCOUNT_CACHE_TTL_SECS: i64 = 24 * 3600;
/// File-list cache lifetime (the file list only changes when you upload).
pub const FILES_CACHE_TTL_SECS: i64 = 24 * 3600;
/// Minimum time between status probes for the same file. Encodes take hours
/// to days — a daily probe per file is enough, and all stale files share ONE
/// batched `file/info` request, so the whole library costs a single API call
/// per day while anything is still encoding.
pub const STATUS_COOLDOWN_SECS: i64 = 24 * 3600;

/// How long a freshly-requested upload may stay absent from vidmoly's file
/// list before we declare it failed. Remote uploads start pulling the source
/// within minutes, so an entry that still has no file record after 6 hours
/// will never appear (typically the source was too large for vidmoly).
pub const UPLOAD_GRACE_SECS: i64 = 6 * 3600;

/// Statuses a vidmoly entry can be in.
pub mod status {
    /// Remote upload queued — vidmoly is pulling the file down.
    pub const UPLOADING: &str = "uploading";
    /// File exists at vidmoly but is still being encoded / not playable yet.
    pub const PROCESSING: &str = "processing";
    /// Encoded and playable — the embed player can be used.
    pub const READY: &str = "ready";
    /// The upload never materialized — the file code is not (and will not
    /// be) on vidmoly. Typically a remote upload that failed (e.g. the
    /// source file exceeded vidmoly's size limit). Re-upload to retry.
    pub const FAILED: &str = "failed";
}

// ---------------------------------------------------------------------------
// State store
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidmolyEntry {
    pub file_code: String,
    pub embed_url: String,
    /// One of `status::{UPLOADING, PROCESSING, READY}`.
    pub status: String,
    #[serde(default)]
    pub canplay: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// Last time this entry's status was probed (drives the cooldown).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
}

/// The daily quota as reported by vidmoly in an API response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidmolyQuota {
    pub limit: u32,
    pub used_today: u32,
    pub remaining_today: i64,
    /// Server date (YYYY-MM-DD) the counters were reported for.
    pub date: String,
    /// When we recorded this locally (RFC3339 UTC) — for staleness checks.
    pub recorded_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedAccount {
    pub account: VidmolyAccount,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedFiles {
    pub files: Vec<VidmolyFile>,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidmolyState {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// Keyed by **version stream path** (the same key space as overrides),
    /// so each quality of a multi-version movie can have its own encode.
    #[serde(default)]
    pub entries: HashMap<String, VidmolyEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<VidmolyQuota>,
    /// Locally-counted API requests made on `requests_date` (server date).
    /// The vidmoly API reports its budget only on exhausted (429) responses,
    /// so this counter is the primary pre-exhaustion guard.
    #[serde(default)]
    pub requests_today: u32,
    /// Server date (YYYY-MM-DD) `requests_today` applies to.
    #[serde(default)]
    pub requests_date: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_cache: Option<CachedAccount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_cache: Option<CachedFiles>,
}

impl Default for VidmolyState {
    fn default() -> Self {
        Self {
            version: 1,
            updated_at: None,
            entries: HashMap::new(),
            quota: None,
            requests_today: 0,
            requests_date: String::new(),
            account_cache: None,
            files_cache: None,
        }
    }
}

impl VidmolyState {
    pub fn load() -> Result<Self> {
        match std::fs::read_to_string(VIDMOLY_STATE_FILE) {
            Ok(content) => serde_json::from_str(&content)
                .context("Failed to parse vidmoly.json"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e).context("Failed to read vidmoly.json"),
        }
    }

    pub fn save(&self) -> Result<()> {
        let mut merged = self.clone();
        // The local request counter is written by `record_local_request` right
        // after each API call, so the on-disk copy is always the freshest. A
        // stale in-memory snapshot — e.g. the refresh handler saves state it
        // loaded *before* its API calls ran — must never decrement or erase
        // it, or the 50/day guard silently resets mid-day.
        if let Ok(disk) = VidmolyState::load() {
            let adopt = if merged.requests_date.is_empty() {
                !disk.requests_date.is_empty()
            } else if disk.requests_date.is_empty() {
                false
            } else if disk.requests_date == merged.requests_date {
                disk.requests_today > merged.requests_today
            } else {
                // A later date wins — the counter resets at the daily rollover.
                disk.requests_date > merged.requests_date
            };
            if adopt {
                merged.requests_today = disk.requests_today;
                merged.requests_date = disk.requests_date;
            }
        }
        let json = serde_json::to_string_pretty(&merged)
            .context("Failed to serialize vidmoly state")?;
        std::fs::write(VIDMOLY_STATE_FILE, json)
            .context("Failed to write vidmoly.json")?;
        Ok(())
    }

    pub fn entry_for(&self, stream: &str) -> Option<&VidmolyEntry> {
        self.entries.get(stream)
    }

    pub fn set(&mut self, stream: String, entry: VidmolyEntry) {
        self.updated_at = Some(Utc::now().to_rfc3339());
        self.entries.insert(stream, entry);
    }

    pub fn remove_stream(&mut self, stream: &str) -> bool {
        self.updated_at = Some(Utc::now().to_rfc3339());
        self.entries.remove(stream).is_some()
    }

    /// Remove entries whose stream path no longer exists in the bucket.
    pub fn prune_missing(&mut self, live_paths: &HashSet<String>) -> usize {
        let before = self.entries.len();
        self.entries.retain(|path, _| live_paths.contains(path));
        let removed = before - self.entries.len();
        if removed > 0 {
            self.updated_at = Some(Utc::now().to_rfc3339());
        }
        removed
    }

    /// Drop every entry currently marked `failed` (phantom uploads that never
    /// materialized on vidmoly). Returns how many were removed.
    pub fn prune_failed(&mut self) -> usize {
        let before = self.entries.len();
        self.entries.retain(|_, e| e.status != status::FAILED);
        let removed = before - self.entries.len();
        if removed > 0 {
            self.updated_at = Some(Utc::now().to_rfc3339());
        }
        removed
    }
}

/// How fresh the cached file list must be for `reconcile_entries` to trust
/// it. The list cache has a 24h TTL, but a file uploaded minutes ago may be
/// missing from an otherwise-fresh cache — trusting a stale list to declare
/// entries `failed` would falsely kill legitimate recent uploads. We only
/// rely on it when it was fetched within this window.
pub const RECONCILE_LIST_FRESH_SECS: i64 = 2 * 3600;

/// Budget-free fallback that flags phantom uploads using the cached file
/// list. NOT the primary source of truth — the live `file/info` probe is
/// (see `refresh_stale_entries` / `missing_status`). This only runs when the
/// probe couldn't (quota exhausted), and only when the cached list is fresh
/// enough to be trusted.
///
/// Rules:
/// - If the cached list is missing or older than `RECONCILE_LIST_FRESH_SECS`,
///   do nothing (we can't be sure a missing code is truly absent).
/// - A non-ready entry whose code is NOT in a fresh list, older than
///   `UPLOAD_GRACE_SECS`, becomes `failed`.
/// - A `failed` entry whose code IS in a fresh list is revived to
///   `processing` — the file appeared after all (next probe confirms).
///
/// Returns the number of entries newly marked `failed`.
pub fn reconcile_entries(state: &mut VidmolyState, files: &[VidmolyFile]) -> usize {
    // Freshness guard — don't trust a stale cache for failure decisions.
    let list_age = state
        .files_cache
        .as_ref()
        .and_then(|c| chrono::DateTime::parse_from_rfc3339(&c.fetched_at).ok())
        .map(|t| (Utc::now() - t.with_timezone(&Utc)).num_seconds());
    match list_age {
        Some(age) if age <= RECONCILE_LIST_FRESH_SECS => {}
        _ => return 0,
    }

    let now = Utc::now();
    let known: HashSet<&str> = files.iter().map(|f| f.file_code.as_str()).collect();
    let mut marked_failed = 0usize;
    let mut revived = 0usize;

    for entry in state.entries.values_mut() {
        if entry.status == status::READY {
            continue;
        }
        let exists = known.contains(entry.file_code.as_str());
        if entry.status == status::FAILED {
            // Failed but the file appeared in a fresh list — revive it.
            if exists {
                entry.status = status::PROCESSING.to_string();
                entry.canplay = false;
                entry.updated_at = Some(Utc::now().to_rfc3339());
                revived += 1;
            }
            continue;
        }
        if exists {
            continue;
        }
        // Code missing from a fresh list — when was it requested?
        let age = match entry.requested_at.as_ref().and_then(|t| {
            chrono::DateTime::parse_from_rfc3339(t).ok()
        }) {
            Some(t) => (now - t.with_timezone(&Utc)).num_seconds(),
            None => i64::MAX, // no timestamp — treat as ancient
        };
        if age >= UPLOAD_GRACE_SECS {
            entry.status = status::FAILED.to_string();
            entry.canplay = false;
            entry.updated_at = Some(Utc::now().to_rfc3339());
            entry.checked_at = Some(Utc::now().to_rfc3339());
            marked_failed += 1;
        }
    }

    if marked_failed > 0 || revived > 0 {
        state.updated_at = Some(Utc::now().to_rfc3339());
    }
    marked_failed
}

// ---------------------------------------------------------------------------
// API budget tracking
// ---------------------------------------------------------------------------

/// Extract the quota fields vidmoly includes in **exhausted (429) responses**
/// and persist them, so callers can respect the daily budget. 200 responses
/// carry no counters (verified against the live API), so this is a secondary
/// signal — the primary guard is the local request counter
/// (`record_local_request`).
fn record_quota(json: &serde_json::Value) {
    let Some(limit) = json.get("limit").and_then(|v| v.as_u64()) else {
        return;
    };
    let Some(used) = json.get("used_today").and_then(|v| v.as_u64()) else {
        return;
    };
    let Some(remaining) = json.get("remaining_today").and_then(|v| v.as_i64()) else {
        return;
    };
    let date = json
        .get("server_time")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(10).collect())
        .unwrap_or_default();

    if let Ok(mut state) = VidmolyState::load() {
        // The 429-reported counters are unreliable (vidmoly once reported
        // used_today 128 against a limit of 50) — clamp to sane bounds so a
        // bogus reading can't poison the display or block uploads.
        let limit = (limit as u32).max(1);
        let used = (used as u32).min(limit);
        let remaining = remaining.clamp(0, limit as i64);
        // Only ever *increase* the recorded usage for the same day — a stale
        // response must not hide a higher reading from another caller.
        let merge = match &state.quota {
            Some(q) if q.date == date && q.used_today > used => q.used_today,
            _ => used,
        };
        state.quota = Some(VidmolyQuota {
            limit,
            used_today: merge,
            remaining_today: remaining,
            date,
            recorded_at: Utc::now().to_rfc3339(),
        });
        let _ = state.save();
    }
}

/// Count every API request locally. The vidmoly API reports its budget only
/// on exhausted (429) responses, so this counter is the primary guard against
/// exceeding the hard 50/day limit. The counter resets when the response's
/// `server_time` date rolls over (falling back to local UTC when absent).
fn record_local_request(json: &serde_json::Value) {
    let today = json
        .get("server_time")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(10).collect::<String>())
        .filter(|s| s.len() == 10)
        .unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
    if let Ok(mut state) = VidmolyState::load() {
        if state.requests_date != today {
            state.requests_today = 0;
            state.requests_date = today;
        }
        state.requests_today = state.requests_today.saturating_add(1);
        let _ = state.save();
    }
}

/// The locally-counted API budget for today: `(used, limit, exhausted)`.
/// Counts only requests recorded on the same (server) date as the counter.
pub fn local_budget() -> (u32, u32, bool) {
    let limit = QUOTA_LIMIT;
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let used = match VidmolyState::load() {
        Ok(state) if state.requests_date == today => state.requests_today,
        _ => 0,
    };
    let exhausted = used as i64 >= limit as i64 - QUOTA_SAFETY_MARGIN;
    (used, limit, exhausted)
}

/// Best-effort daily budget for display: the API-reported quota when a fresh
/// reading exists, otherwise the locally-counted usage. Returns `None` only
/// when no request has ever been made (nothing to show).
///
/// A stale API reading from a previous day is NEVER shown as the current
/// budget — vidmoly only reports counters on exhausted (429) responses, which
/// can be days old AND unreliable (e.g. it once reported `used_today: 128`
/// against a `limit: 50`). The local counter resets daily and counts every
/// request we actually made, so it's the honest "today" figure — including
/// 0 when we simply haven't spent budget yet.
pub fn quota_view() -> Option<(VidmolyQuota, bool)> {
    // Fresh API reading (same day, within TTL) — trust it.
    if let Some((q, false)) = quota_snapshot() {
        return Some((q, false));
    }
    let (used, limit, _) = local_budget();
    Some((
        VidmolyQuota {
            limit,
            used_today: used,
            remaining_today: (limit as i64 - used as i64).max(0),
            date: Utc::now().format("%Y-%m-%d").to_string(),
            recorded_at: Utc::now().to_rfc3339(),
        },
        false,
    ))
}

/// Snapshot of the last recorded quota. Returns `None` when we have no reading
/// yet (first run). `(quota, stale)` — `stale` means the reading is old enough
/// that the daily counter may have reset, so a probe call is allowed.
///
/// Staleness is either:
/// - age-based: the reading is older than `QUOTA_RECORD_TTL_SECS` (a small
///   backstop, well under 24h, so a midnight reset unblocks within hours), or
/// - date-based: the recorded `server_time` date is older than today's local
///   UTC date — the day has rolled over, so yesterday's counters no longer
///   apply even if the age is still small.
///
/// Date comparison is safe across timezones: the server date can differ from
/// the local date by at most ±1 day, and we only treat an *older* recorded
/// date as stale. The conservative direction (allow a single probe call to
/// re-sync the counter) costs at most one request and prevents the common
/// "budget reset but the app still thinks it's exhausted" lockout.
pub fn quota_snapshot() -> Option<(VidmolyQuota, bool)> {
    let state = VidmolyState::load().ok()?;
    let q = state.quota.clone()?;
    let stale = match chrono::DateTime::parse_from_rfc3339(&q.recorded_at) {
        Ok(t) => {
            let age = (Utc::now() - t.with_timezone(&Utc)).num_seconds();
            let age_stale = age > QUOTA_RECORD_TTL_SECS;
            let today = Utc::now().format("%Y-%m-%d").to_string();
            let date_stale = q.date.as_str() < today.as_str();
            age_stale || date_stale
        }
        Err(_) => true,
    };
    Some((q, stale))
}

/// Is the daily API budget exhausted (or near it)?
pub fn quota_exhausted() -> bool {
    // The local counter is the primary guard — the API reports its budget
    // only on 429s, i.e. after it is already spent.
    if local_budget().2 {
        return true;
    }
    match quota_snapshot() {
        Some((q, false)) => q.remaining_today <= QUOTA_SAFETY_MARGIN,
        // No reading yet, or the reading is stale (possibly a new day) — allow a call.
        _ => false,
    }
}

/// Refuse an API call when the daily budget is (nearly) exhausted.
pub fn ensure_quota(need: i64) -> Result<()> {
    let (used, limit, exhausted) = local_budget();
    if exhausted {
        anyhow::bail!(
            "vidmoly daily API budget nearly exhausted ({} of {} used today, {} remaining). \
             Wait for the daily reset (00:00 server time) — cached data is still served meanwhile.",
            used,
            limit,
            (limit as i64 - used as i64).max(0)
        );
    }
    match quota_snapshot() {
        Some((q, false)) if q.remaining_today < need + QUOTA_SAFETY_MARGIN => {
            anyhow::bail!(
                "vidmoly daily API budget nearly exhausted ({} of {} used today, {} remaining). \
                 Wait for the daily reset (00:00 server time) — cached data is still served meanwhile.",
                q.used_today,
                q.limit,
                q.remaining_today.max(0)
            );
        }
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct AccountInfoResp {
    #[serde(default)]
    status: u32,
    #[serde(default)]
    result: AccountInfoResult,
}

#[derive(Debug, Default, Deserialize)]
struct AccountInfoResult {
    #[serde(default)]
    storage_used: u64,
    #[serde(default)]
    storage_left: u64,
    #[serde(default)]
    login: String,
    #[serde(default)]
    email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidmolyFile {
    #[serde(rename = "file_code")]
    pub file_code: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub link: String,
    #[serde(default)]
    pub uploaded: String,
}

#[derive(Debug, Deserialize)]
struct FileListResp {
    #[serde(default)]
    status: u32,
    #[serde(default)]
    result: FileListResult,
}

#[derive(Debug, Default, Deserialize)]
struct FileListResult {
    #[serde(default)]
    files: Vec<VidmolyFile>,
}

#[derive(Debug, Deserialize)]
struct UploadResp {
    #[serde(default)]
    status: u32,
    #[serde(default)]
    result: UploadResult,
}

#[derive(Debug, Default, Deserialize)]
struct UploadResult {
    #[serde(default)]
    filecode: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FileInfoResp {
    #[serde(default)]
    status: u32,
    #[serde(default)]
    result: Vec<FileInfoEntry>,
}

#[derive(Debug, Default, Deserialize)]
struct FileInfoEntry {
    #[serde(default)]
    status: u32,
    #[serde(default)]
    canplay: u32,
    #[serde(rename = "file_code", default)]
    file_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VidmolyAccount {
    pub login: String,
    pub email: String,
    pub storage_used: u64,
    pub storage_left: u64,
}

pub struct VidmolyClient {
    key: String,
    http: reqwest::Client,
}

/// Decide the status for a file code vidmoly reports as missing (404 or
/// absent). Within the grace window after the request it's still `uploading`
/// (the remote download may be in progress); past the grace window the
/// upload failed — the code will never appear.
fn missing_status(entry: &VidmolyEntry) -> String {
    let age = match entry.requested_at.as_ref().and_then(|t| {
        chrono::DateTime::parse_from_rfc3339(t).ok()
    }) {
        Some(t) => (Utc::now() - t.with_timezone(&Utc)).num_seconds(),
        None => i64::MAX,
    };
    if age >= UPLOAD_GRACE_SECS {
        status::FAILED.to_string()
    } else {
        status::UPLOADING.to_string()
    }
}

fn api_key() -> Result<String> {
    std::env::var("VIDMOLY_API_KEY").context("VIDMOLY_API_KEY not set")
}

/// Build the vidmoly embed URL for a file code.
pub fn embed_url_for(file_code: &str) -> String {
    format!("https://vidmoly.biz/embed-{}.html", file_code)
}

impl VidmolyClient {
    pub fn new() -> Result<Self> {
        Ok(Self {
            key: api_key()?,
            http: reqwest::Client::new(),
        })
    }

    async fn get_json_async(
        &self,
        endpoint: &str,
        params: &[(&str, String)],
    ) -> Result<serde_json::Value, reqwest::Error> {
        let mut url = reqwest::Url::parse(&format!("{}/{}", VIDMOLY_API_BASE, endpoint))
            .expect("valid vidmoly base url");
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("key", &self.key);
            for (k, v) in params {
                q.append_pair(k, v);
            }
        }
        let json = self
            .http
            .get(url)
            .send()
            .await?
            .json::<serde_json::Value>()
            .await?;
        // A 429 reports the daily budget; every response counts toward it.
        record_quota(&json);
        record_local_request(&json);
        Ok(json)
    }

    /// Account info: storage used / left. Cached for `ACCOUNT_CACHE_TTL_SECS`.
    pub async fn account_info_cached(&self) -> Result<VidmolyAccount> {
        if let Ok(state) = VidmolyState::load() {
            if let Some(c) = &state.account_cache {
                if let Ok(t) = chrono::DateTime::parse_from_rfc3339(&c.fetched_at) {
                    if (Utc::now() - t.with_timezone(&Utc)).num_seconds() < ACCOUNT_CACHE_TTL_SECS
                    {
                        return Ok(c.account.clone());
                    }
                }
            }
        }
        ensure_quota(1)?;
        let account = self.account_info().await?;
        if let Ok(mut state) = VidmolyState::load() {
            state.account_cache = Some(CachedAccount {
                account: account.clone(),
                fetched_at: Utc::now().to_rfc3339(),
            });
            let _ = state.save();
        }
        Ok(account)
    }

    /// The raw (uncached) account info call.
    pub async fn account_info(&self) -> Result<VidmolyAccount> {
        let json = self
            .get_json_async("account/info", &[])
            .await
            .context("vidmoly account/info request failed")?;
        let resp: AccountInfoResp = serde_json::from_value(json.clone())
            .context("Failed to parse account/info response")?;
        if resp.status != 200 {
            // Includes quota-exhausted 429s — never cache a failed response.
            anyhow::bail!("vidmoly account/info returned status {}", resp.status);
        }
        Ok(VidmolyAccount {
            login: resp.result.login,
            email: resp.result.email,
            storage_used: resp.result.storage_used,
            storage_left: resp.result.storage_left,
        })
    }

    /// List every file in the vidmoly account. Cached for `FILES_CACHE_TTL_SECS`, or bypassed when `force` is true.
    pub async fn list_files_cached(&self, force: bool) -> Result<Vec<VidmolyFile>> {
        if !force {
            if let Ok(state) = VidmolyState::load() {
                if let Some(c) = &state.files_cache {
                    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(&c.fetched_at) {
                        if (Utc::now() - t.with_timezone(&Utc)).num_seconds() < FILES_CACHE_TTL_SECS {
                            return Ok(c.files.clone());
                        }
                    }
                }
            }
        }
        ensure_quota(1)?;
        let files = self.list_files().await?;
        if let Ok(mut state) = VidmolyState::load() {
            state.files_cache = Some(CachedFiles {
                files: files.clone(),
                fetched_at: Utc::now().to_rfc3339(),
            });
            let _ = state.save();
        }
        Ok(files)
    }

    /// The raw (uncached) file list call.
    pub async fn list_files(&self) -> Result<Vec<VidmolyFile>> {
        let json = self
            .get_json_async("file/list", &[])
            .await
            .context("vidmoly file/list request failed")?;
        let resp: FileListResp =
            serde_json::from_value(json).context("Failed to parse file/list response")?;
        if resp.status != 200 {
            anyhow::bail!("vidmoly file/list returned status {}", resp.status);
        }
        Ok(resp.result.files)
    }

    /// Trigger a remote upload. Vidmoly fetches `source_url` itself, then
    /// encodes it (can take hours to days for large films). Returns the file code.
    pub async fn upload_url(&self, source_url: &str) -> Result<String> {
        let json = self
            .get_json_async("upload/url", &[("url", source_url.to_string())])
            .await
            .context("vidmoly upload/url request failed")?;
        let resp: UploadResp =
            serde_json::from_value(json).context("Failed to parse upload/url response")?;
        if resp.status != 200 {
            anyhow::bail!("vidmoly upload/url returned status {}", resp.status);
        }
        resp.result
            .filecode
            .filter(|c| !c.is_empty())
            .context("vidmoly returned no filecode for the upload")
    }

    /// Check the status of many files in ONE request (comma-separated
    /// `file_code` — supported by the vidoza-family API). Returns a map of
    /// `file_code -> (http_status, canplay)`.
    pub async fn file_info_batch(
        &self,
        file_codes: &[String],
    ) -> Result<HashMap<String, (u32, u32)>> {
        if file_codes.is_empty() {
            return Ok(HashMap::new());
        }
        let joined = file_codes.join(",");
        let json = self
            .get_json_async("file/info", &[("file_code", joined)])
            .await
            .context("vidmoly file/info batch request failed")?;
        let resp: FileInfoResp =
            serde_json::from_value(json).context("Failed to parse file/info response")?;
        if resp.status != 200 {
            anyhow::bail!("vidmoly file/info returned status {}", resp.status);
        }
        Ok(resp
            .result
            .into_iter()
            .map(|e| (e.file_code, (e.status, e.canplay)))
            .collect())
    }

    /// Check the status of a single file. Returns `(http_status, canplay)`
    /// where `canplay == 1` means the encode is ready.
    pub async fn file_info(&self, file_code: &str) -> Result<Option<(u32, u32)>> {
        let json = self
            .get_json_async("file/info", &[("file_code", file_code.to_string())])
            .await
            .context("vidmoly file/info request failed")?;
        let resp: FileInfoResp =
            serde_json::from_value(json).context("Failed to parse file/info response")?;
        if resp.status != 200 {
            anyhow::bail!("vidmoly file/info returned status {}", resp.status);
        }
        Ok(resp.result.first().map(|e| (e.status, e.canplay)))
    }

    /// Refresh one entry's status from vidmoly, returning whether it changed.
    pub async fn refresh_entry(&self, entry: &mut VidmolyEntry) -> Result<bool> {
        let before = entry.status.clone();
        match self.file_info(&entry.file_code).await? {
            Some((http_status, canplay)) => {
                if canplay == 1 {
                    entry.status = status::READY.to_string();
                    entry.canplay = true;
                } else if http_status == 200 {
                    entry.status = status::PROCESSING.to_string();
                    entry.canplay = false;
                } else {
                    // Vidmoly returns 404 for files it doesn't have.
                    entry.status = missing_status(entry);
                    entry.canplay = false;
                }
            }
            None => {
                entry.status = missing_status(entry);
                entry.canplay = false;
            }
        }
        entry.updated_at = Some(Utc::now().to_rfc3339());
        entry.checked_at = Some(Utc::now().to_rfc3339());
        Ok(entry.status != before)
    }

    /// Probe the status of non-ready entries, **batched** into as few requests
    /// as possible. Respects the per-entry cooldown and the daily API budget.
    ///
    /// Returns `(probed, became_ready)`.
    pub async fn refresh_stale_entries(
        &self,
        state: &mut VidmolyState,
        force: bool,
    ) -> Result<(usize, usize)> {
        let now = Utc::now();
        let stale: Vec<String> = state
            .entries
            .iter()
            .filter(|(_, e)| e.status != status::READY && e.status != status::FAILED)
            .filter(|(_, e)| {
                if force {
                    return true;
                }
                match e.checked_at.as_ref().and_then(|t| {
                    chrono::DateTime::parse_from_rfc3339(t).ok()
                }) {
                    Some(t) => (now - t.with_timezone(&Utc)).num_seconds() >= STATUS_COOLDOWN_SECS,
                    None => true,
                }
            })
            .map(|(path, _)| path.clone())
            .collect();

        if stale.is_empty() {
            return Ok((0, 0));
        }

        let codes: Vec<String> = stale
            .iter()
            .filter_map(|p| state.entries.get(p).map(|e| e.file_code.clone()))
            .collect();
        if codes.is_empty() {
            return Ok((0, 0));
        }

        ensure_quota(1)?;
        let statuses = self.file_info_batch(&codes).await?;

        let mut probed = 0usize;
        let mut became_ready = 0usize;

        // Apply what the batch told us.
        for path in &stale {
            let entry = match state.entries.get_mut(path) {
                Some(e) => e,
                None => continue,
            };
            entry.checked_at = Some(Utc::now().to_rfc3339());
            if let Some(&(http_status, canplay)) = statuses.get(&entry.file_code) {
                probed += 1;
                if canplay == 1 {
                    entry.status = status::READY.to_string();
                    entry.canplay = true;
                    became_ready += 1;
                } else if http_status == 200 {
                    entry.status = status::PROCESSING.to_string();
                    entry.canplay = false;
                } else {
                    entry.status = missing_status(entry);
                    entry.canplay = false;
                }
                entry.updated_at = Some(Utc::now().to_rfc3339());
            }
        }

        // Fallback: if the batch response didn't cover some codes (the API may
        // not have returned an entry per code), probe the missing ones
        // individually — while the budget allows.
        let missing: Vec<String> = stale
            .iter()
            .filter(|p| {
                state
                    .entries
                    .get(*p)
                    .map(|e| !statuses.contains_key(&e.file_code))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        for path in missing {
            if ensure_quota(1).is_err() {
                break;
            }
            let entry = match state.entries.get_mut(&path) {
                Some(e) => e,
                None => continue,
            };
            let _ = self.refresh_entry(entry).await;
            probed += 1;
            if entry.status == status::READY {
                became_ready += 1;
            }
        }

        Ok((probed, became_ready))
    }
}

// ---------------------------------------------------------------------------
// Auto-matching
// ---------------------------------------------------------------------------

/// Lowercase alphanumeric-only form of a string (for fuzzy comparison).
fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Extract 4-digit years found in a normalized string (e.g. `2022` from
/// `kantaraalegend20222160p`). Used to reject cross-year substring matches
/// like "Kantara" (2022) vs "Kantara A Legend Chapter 1 2025".
///
/// Uses a sliding 4-char window so years embedded in longer digit runs are
/// found (e.g. `chapter120252160p` -> `2025`), not just 4-aligned ones.
fn years_in(s: &str) -> Vec<u32> {
    let chars: Vec<char> = s.chars().collect();
    let mut years = Vec::new();
    if chars.len() < 4 {
        return years;
    }
    for i in 0..=chars.len() - 4 {
        if chars[i..i + 4].iter().all(|c| c.is_ascii_digit()) {
            let y: u32 = chars[i..i + 4].iter().collect::<String>().parse().unwrap_or(0);
            if (1900..=2100).contains(&y) && !years.contains(&y) {
                years.push(y);
            }
        }
    }
    years
}

/// Score how well a vidmoly file title matches a movie title (0..=1).
fn title_match_score(vidmoly_title: &str, movie_title: &str, movie_year: u32) -> f64 {
    let vt = norm(vidmoly_title);
    let mt = norm(movie_title);
    if mt.is_empty() {
        return 0.0;
    }

    // A vidmoly title carrying a *different* year than the movie is a sequel,
    // prequel, remake or a different release — it must never match, even when
    // the title itself is a substring ("Kantara" 2022 vs "Kantara A Legend
    // Chapter 1 2025" / "Kantara" 2022 vs the 2025 Chapter 1 encode).
    let year_conflict = if movie_year > 0 {
        let year_str = movie_year.to_string();
        !vt.contains(&year_str) && years_in(&vt).iter().any(|&y| y != movie_year)
    } else {
        false
    };

    // Strong signal: the movie title (as a contiguous alphanumeric slug)
    // appears in the vidmoly title, or vice versa (e.g. vidmoly title stripped extension).
    if vt.contains(&mt) || mt.contains(&vt) {
        if year_conflict {
            return 0.0;
        }
        return 1.0;
    }

    // Token overlap, weighted by token length (longer tokens are more
    // distinctive — "godfather" beats "the").
    let vtokens = vt.split_whitespace().collect::<Vec<_>>();
    let mtokens: Vec<&str> = mt.split_whitespace().collect();
    if mtokens.is_empty() {
        return 0.0;
    }
    let vset: HashSet<&str> = vtokens.iter().copied().collect();
    let mut common_weight: usize = 0;
    let mut total_weight: usize = 0;
    for t in &mtokens {
        let w = t.len();
        total_weight += w;
        if vset.contains(t) {
            common_weight += w;
        }
    }
    let mut score = if total_weight > 0 {
        common_weight as f64 / total_weight as f64
    } else {
        0.0
    };

    // Year tiebreaker: a matching year strongly confirms; a differing year
    // penalizes (helps pick the right Godfather/sequel).
    if year_conflict {
        score = 0.0;
    } else if movie_year > 0 {
        let year_str = movie_year.to_string();
        if vt.contains(&year_str) {
            score += 0.25;
        } else if vt.chars().any(|c| c.is_ascii_digit()) {
            score -= 0.6;
        }
    }
    score.clamp(0.0, 1.0)
}

/// Find the best vidmoly file for a movie version by fuzzy title matching.
/// `stream_stem` is the filename (with separators) of the version's stream —
/// vidmoly titles are derived from the uploaded filename, so this is often
/// the best match even when the movie title differs from the filename.
///
/// A file whose own title names a HIGHER resolution than this slot is never
/// offered — a 4K encode must not be auto-linked to a 1080p slot (and the
/// resolution guard in `match_vidmoly_files` separately prevents up-linking).
fn best_file_for<'a>(
    vidmoly_files: &'a [VidmolyFile],
    movie: &Movie,
    stream_stem: &str,
    taken: &HashSet<String>,
) -> Option<(f64, &'a VidmolyFile)> {
    let mut best: Option<(f64, &VidmolyFile)> = None;
    for f in vidmoly_files {
        if taken.contains(&f.file_code) {
            continue;
        }
        let by_title = title_match_score(&f.title, &movie.title, movie.year);
        let by_filename = title_match_score(&f.title, stream_stem, movie.year);
        let score = by_title.max(by_filename);
        if score >= 0.55 {
            match &best {
                Some((bs, _)) if *bs >= score => {}
                _ => best = Some((score, f)),
            }
        }
    }
    best
}

/// Remove entries whose linked file's resolution does NOT match the slot it
/// sits on. Vidmoly file titles carry the source filename's resolution
/// (e.g. "... 2160p ..."), so a 1080p encode linked to a 4K slot — the
/// "Endgame 4K → Ready but plays 1080p" bug — is detectable. A file with an
/// UNKNOWN resolution (tier 0) is left alone (can't prove a mismatch), and a
/// file whose tier is LOWER than the slot's is unlinked so the site never
/// advertises a higher-quality version than it actually plays.
///
/// Note this is a one-way guard: a 4K file on a 1080p slot (file tier HIGHER
/// than slot tier) is also a mismatch worth healing. Returns the number of
/// entries removed.
pub fn heal_wrong_resolution_links(
    state: &mut VidmolyState,
    manifest: &Manifest,
    files: &[VidmolyFile],
) -> usize {
    // Map stream path -> tier for every version slot.
    let mut slot_tiers: HashMap<&str, u32> = HashMap::new();
    for movie in &manifest.movies {
        for v in &movie.versions {
            slot_tiers.insert(v.stream.as_str(), resolution_tier(&v.resolution));
        }
        slot_tiers.insert(movie.stream.as_str(), resolution_tier(&movie.resolution));
    }
    for show in &manifest.shows {
        for season in &show.seasons {
            for ep in &season.episodes {
                for v in &ep.versions {
                    slot_tiers.insert(v.stream.as_str(), resolution_tier(&v.resolution));
                }
                slot_tiers.insert(ep.stream.as_str(), resolution_tier(&ep.resolution));
            }
        }
    }

    // Map file_code -> tier from the vidmoly file list.
    let file_tiers: HashMap<&str, u32> = files
        .iter()
        .map(|f| (f.file_code.as_str(), resolution_tier(&f.title)))
        .collect();

    let mut healed = 0usize;
    let streams: Vec<String> = state.entries.keys().cloned().collect();
    for stream in streams {
        let Some(slot_tier) = slot_tiers.get(stream.as_str()).copied() else {
            continue; // slot no longer exists in the manifest — prune handles it
        };
        let Some(entry) = state.entries.get(&stream) else {
            continue;
        };
        // Unknown file resolution — can't prove a mismatch, leave it.
        let Some(file_tier) = file_tiers.get(entry.file_code.as_str()).copied() else {
            continue;
        };
        if file_tier == 0 || slot_tier == 0 || file_tier >= slot_tier {
            continue;
        }
        // Mismatch: a 1080p file (tier 2) sitting on a 4K slot (tier 4).
        // Unlink it — vidmoly re-encodes to 720p anyway, so the encode's own
        // resolution is all that matters, and advertising "4K" for a 1080p
        // encode is exactly the bug we're fixing. (A 4K file on a 1080p slot
        // is NOT a mismatch — it's the best available encode for that slot.)
        state.entries.remove(&stream);
        healed += 1;
    }
    if healed > 0 {
        state.updated_at = Some(Utc::now().to_rfc3339());
    }
    healed
}

/// Map a resolution string ("2160p", "4K", "1080p", "720p", "1440p", …) to a
/// numeric tier: higher tier = higher resolution. `0` = unknown/unparsable.
///
/// Vidmoly re-encodes everything to 720p, so the tier is used to decide which
/// version slot a file belongs to: a 1080p encode must NEVER be linked to a
/// 4K slot (that's how "4K → Ready" ended up playing 1080p before), and for
/// multi-version movies the LOWEST tier is preferred — uploading/encoding the
/// smallest quality is all that matters for an in-browser preview.
///
/// **Ambiguity handling**: explicit height markers ("2160p", "1080p", …)
/// always win over the fuzzy words "4K"/"UHD"/"2K"/"HD", because release
/// groups embed those words in their names ("…1080p … DS4K MA WEBRip",
/// "4K SDR HEVC", …) — the string "Ford v Ferrari 2019 1080p … DS4K" is a
/// 1080p file, not a 4K one. "4K"/"UHD" only count when NO explicit height
/// marker is present.
pub fn resolution_tier(s: &str) -> u32 {
    let n = s.to_lowercase();
    // Explicit height markers — authoritative when present.
    if n.contains("3840") || n.contains("2160") {
        return 4;
    }
    if n.contains("2560") || n.contains("1440") {
        return 3;
    }
    if n.contains("1920") || n.contains("1080") {
        return 2;
    }
    if n.contains("1280") || n.contains("720") {
        return 1;
    }
    // Fuzzy words — only when no explicit marker exists.
    if n.contains("4k") || n.contains("uhd") {
        return 4;
    }
    if n.contains("2k") || n.contains("qhd") {
        return 3;
    }
    if n.contains("fhd") {
        return 2;
    }
    if n.contains("hd") {
        return 1;
    }
    0
}

/// Auto-link vidmoly files to movies by fuzzy title matching, **aware of
/// resolution**. Returns a map of `version stream path -> (file_code, score)`
/// — at most ONE entry per version slot, and a file is only ever linked to a
/// slot whose resolution tier is >= the file's own tier (a 1080p file never
/// lands on a 4K slot). Version slots are considered in ascending resolution
/// (lowest quality first), so a multi-version movie's 1080p/720p slot wins the
/// encode over its 4K slot — matching the upload policy
/// (`pick_upload_stream` picks the smallest file).
///
/// Greedy: each vidmoly file is used at most once. Movies with no confident
/// match are skipped (they can be linked manually via the admin UI or
/// `tenbit vidmoly link`).
pub fn match_vidmoly_files(
    vidmoly_files: &[VidmolyFile],
    manifest: &Manifest,
) -> HashMap<String, (String, f64)> {
    let mut out: HashMap<String, (String, f64)> = HashMap::new();
    let mut taken: HashSet<String> = HashSet::new();

    for movie in &manifest.movies {
        // All distinct slots for this movie: the primary stream plus every
        // version stream (deduped — single-version movies collapse to one).
        let mut slots: Vec<(String, u32)> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut push = |stream: &str, tier: u32| {
            if !stream.is_empty() && seen.insert(stream.to_string()) {
                slots.push((stream.to_string(), tier));
            }
        };
        if !movie.stream.is_empty() {
            push(&movie.stream, resolution_tier(&movie.resolution));
        }
        for v in &movie.versions {
            push(&v.stream, resolution_tier(&v.resolution));
        }
        if slots.is_empty() {
            continue;
        }

        // Lowest resolution tier first — the 1080p slot gets first dibs on
        // the library's encodes, keeping 4K slots empty for real 4K only.
        slots.sort_by_key(|(_, tier)| *tier);

        for (stream, slot_tier) in &slots {
            // Gap-fill only: never steal an already-linked slot.
            if out.contains_key(stream) {
                continue;
            }
            let stem = stream.rsplit('/').next().unwrap_or(stream).to_string();
            let Some((score, f)) = best_file_for(vidmoly_files, movie, &stem, &taken) else {
                continue;
            };
            // Resolution guard: a file may only be linked to a slot whose
            // tier is <= the file's own tier. A 1080p file (tier 2) must
            // NEVER land on a 4K slot (tier 4) — vidmoly re-encodes to 720p
            // anyway, so advertising "4K" for a 1080p encode is a lie. A 4K
            // file (tier 4) on a 1080p slot is fine (best available). Tier 0
            // (unknown resolution) matches anything.
            let file_tier = resolution_tier(&f.title);
            if file_tier != 0 && file_tier < *slot_tier {
                continue;
            }
            taken.insert(f.file_code.clone());
            out.insert(stream.clone(), (f.file_code.clone(), score));
        }
    }

    for show in &manifest.shows {
        for season in &show.seasons {
            for ep in &season.episodes {
                let mut slots: Vec<(String, u32)> = Vec::new();
                let mut seen: HashSet<String> = HashSet::new();
                let mut push = |stream: &str, tier: u32| {
                    if !stream.is_empty() && seen.insert(stream.to_string()) {
                        slots.push((stream.to_string(), tier));
                    }
                };
                if !ep.stream.is_empty() {
                    push(&ep.stream, resolution_tier(&ep.resolution));
                }
                for v in &ep.versions {
                    push(&v.stream, resolution_tier(&v.resolution));
                }
                if slots.is_empty() {
                    continue;
                }

                slots.sort_by_key(|(_, tier)| *tier);

                for (stream, slot_tier) in &slots {
                    if out.contains_key(stream) {
                        continue;
                    }
                    let stem = stream.rsplit('/').next().unwrap_or(stream).to_string();
                    let Some((score, f)) = best_file_for_episode(
                        vidmoly_files,
                        &show.title,
                        season.seasonNumber,
                        ep.episodeNumber,
                        &stem,
                        &taken,
                    ) else {
                        continue;
                    };
                    let file_tier = resolution_tier(&f.title);
                    if file_tier != 0 && file_tier < *slot_tier {
                        continue;
                    }
                    taken.insert(f.file_code.clone());
                    out.insert(stream.clone(), (f.file_code.clone(), score));
                }
            }
        }
    }

    out
}

fn best_file_for_episode<'a>(
    vidmoly_files: &'a [VidmolyFile],
    show_title: &str,
    season_num: u32,
    ep_num: u32,
    stream_stem: &str,
    taken: &HashSet<String>,
) -> Option<(f64, &'a VidmolyFile)> {
    let ep_title = format!("{} S{:02}E{:02}", show_title, season_num, ep_num);
    let tag1 = format!("s{:02}e{:02}", season_num, ep_num);
    let tag2 = format!("s{}e{}", season_num, ep_num);
    let st_norm = norm(show_title);
    let clean_stem = stream_stem
        .trim_end_matches(".mkv")
        .trim_end_matches(".mp4");
    let stem_norm = norm(clean_stem);

    let mut best: Option<(f64, &VidmolyFile)> = None;
    for f in vidmoly_files {
        if taken.contains(&f.file_code) {
            continue;
        }
        let fn_norm = norm(&f.title);
        let mut score = 0.0;

        if (fn_norm.contains(&tag1) || fn_norm.contains(&tag2)) && fn_norm.contains(&st_norm) {
            score = 1.0;
        } else if fn_norm.contains(&stem_norm) || stem_norm.contains(&fn_norm) {
            score = 0.95;
        } else {
            let by_title = title_match_score(&f.title, &ep_title, 0);
            let by_filename = title_match_score(&f.title, stream_stem, 0);
            score = by_title.max(by_filename);
        }

        if score >= 0.50 {
            match &best {
                Some((bs, _)) if *bs >= score => {}
                _ => best = Some((score, f)),
            }
        }
    }
    best
}

// ---------------------------------------------------------------------------
// KV publishing
// ---------------------------------------------------------------------------

/// Push the vidmoly state to Cloudflare KV (key `vidmoly`) so the worker +
/// frontend can serve it. Reuses the same CF API helper as the manifest.
pub async fn push_to_kv(state: &VidmolyState) -> Result<(), anyhow::Error> {
    let json = serde_json::to_vec(state).context("Failed to serialize vidmoly state")?;
    crate::scanner::push_kv_value("vidmoly", &json).await
}

/// Publish the vidmoly state to BOTH Cloudflare KV (JSON blob, cache) and D1
/// (relational rows) so the Worker sees it strongly-consistently. KV errors
/// propagate (the caller logs them); D1 is best-effort on top of KV.
pub async fn publish_state(state: &VidmolyState) -> Result<(), anyhow::Error> {
    push_to_kv(state).await?;
    // NOTE: D1 vidmoly_links writes removed — they caused excessive row writes,
    // contributing to exceeding Cloudflare's free-plan 100K daily write limit.
    // The worker reads Vidmoly/Byse data from KV first, so D1 vidmoly_links is redundant.
    Ok(())
}

// ---------------------------------------------------------------------------
// CLI commands
// ---------------------------------------------------------------------------

fn find_movie<'m>(manifest: &'m Manifest, query: &str) -> Option<&'m Movie> {
    let q = query.trim().to_lowercase();
    manifest
        .movies
        .iter()
        .find(|m| m.id.to_lowercase() == q || m.title.to_lowercase() == q)
}

/// Choose which version's stream to upload to vidmoly.
///
/// For multi-version movies the SMALLEST file wins: the encode is just an
/// in-browser preview, and a smaller source encodes in hours instead of days
/// (a 9 GB 4K remux can take several days; its 3 GB 1080p sibling finishes
/// overnight). Returns `(stream_path, size_bytes, version_id)`.
pub fn pick_upload_stream(movie: &Movie) -> (String, u64, Option<String>) {
    if let Some(smallest) = movie.versions.iter().min_by_key(|v| v.fileSize) {
        return (
            smallest.stream.clone(),
            smallest.fileSize,
            Some(smallest.id.clone()),
        );
    }
    (movie.stream.clone(), movie.fileSize, None)
}

/// Build the source URL vidmoly's downloader will fetch.
///
/// Hands vidmoly the REAL filename through the WORKER's `/api/dl/` endpoint
/// (`https://<worker>/api/dl/<url-encoded real filename>`). The worker has a
/// fast path for real filenames (any path with a file extension skips the D1
/// manifest rebuild entirely), so vidmoly gets:
/// - a proper `.mkv` filename (slug URLs produced an extension-less name,
///   `home?version=2160p-eb2b`, that vidmoly's file server rejected as
///   "FS: Not video file"), and
/// - a stream relayed through Cloudflare's network instead of HF's direct
///   CDN URL, which is exactly the single-fetch passthrough (no chunked
///   re-resolution — that blew the free plan's 10ms CPU budget with 1102s).
///
/// The filename must contain NO special characters (`#` especially) —
/// vidmoly's downloader decodes `%23` back to `#`, which starts a URL
/// fragment and truncates the path, so the pull downloads garbage. Filenames
/// with a `#` should be renamed in the bucket (Xet dedup makes the copy
/// instant) before uploading.
pub fn upload_source_url_for_stream(stream: &str) -> String {
    let worker = std::env::var("TENBIT_WORKER_URL")
        .unwrap_or_else(|_| "https://tenbit.thegt.dpdns.org".to_string());
    let mut url = format!("{}/api/dl/{}", worker.trim_end_matches('/'), urlencode_path(stream));
    if let Ok(secret) = std::env::var("STREAM_SIGNING_SECRET") {
        if !secret.trim().is_empty() {
            let expires = chrono::Utc::now().timestamp() + 24 * 3600;
            let sig = hmac_sha256_hex(secret.trim(), &format!("{}:{}", stream, expires));
            url = format!("{}?expires={}&sig={}", url, expires, sig);
        }
    }
    url
}

pub fn upload_source_url(movie: &Movie, version_id: Option<&str>) -> String {
    let stream = match version_id {
        Some(vid) if !vid.is_empty() => movie
            .versions
            .iter()
            .find(|v| v.id == vid)
            .map(|v| v.stream.clone())
            .unwrap_or_else(|| movie.stream.clone()),
        _ => movie.stream.clone(),
    };
    upload_source_url_for_stream(&stream)
}

/// HMAC-SHA256 over `msg` with `secret`, hex-encoded (matches the worker's
/// Web Crypto implementation).
pub fn hmac_sha256_hex(secret: &str, msg: &str) -> String {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    type HmacSha256 = Hmac<Sha256>;
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(msg.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

/// `tenbit vidmoly status` — show account + per-movie vidmoly state.
pub async fn run_status() -> Result<()> {
    println!("{}", "Vidmoly status".bright_cyan().bold());
    println!();

    let manifest = match crate::manifest::read_manifest("manifest.json") {
        Ok(m) => m,
        Err(_) => {
            println!("  {} manifest.json not found — run `tenbit sync` first", "✗".bright_red());
            return Ok(());
        }
    };
    let state = VidmolyState::load().unwrap_or_default();

    // Daily budget (locally counted — no API call needed).
    match quota_view() {
        Some((q, stale)) => {
            let marker = if q.remaining_today <= QUOTA_SAFETY_MARGIN {
                "✗".bright_red()
            } else if q.remaining_today <= 10 {
                "⚠".bright_yellow()
            } else {
                "✓".bright_green()
            };
            let suffix = if stale {
                " (reading stale — may have reset)".bright_black()
            } else {
                "".bright_black()
            };
            println!(
                "  {} Daily API budget: {} of {} used, {} remaining{}",
                marker,
                q.used_today.to_string().bright_white(),
                q.limit.to_string().bright_black(),
                q.remaining_today.max(0).to_string().bright_yellow(),
                suffix
            );
        }
        None => {
            println!(
                "  {} No API request made yet today — budget untouched",
                "·".bright_black()
            );
        }
    }

    // Account info (cached — only hits the API when the cache is stale)
    match VidmolyClient::new() {
        Ok(client) => match client.account_info_cached().await {
            Ok(acc) => {
                println!(
                    "  {} Account: {} ({}) — {} used / {} left",
                    "✓".bright_green(),
                    acc.login.bright_white(),
                    acc.email.bright_black(),
                    crate::utils::format_bytes(acc.storage_used).bright_yellow(),
                    crate::utils::format_bytes(acc.storage_left).bright_yellow(),
                );
            }
            Err(e) => {
                if quota_exhausted() {
                    println!(
                        "  {} Account info: cached only (daily API budget exhausted: {})",
                        "~".bright_yellow(),
                        e.to_string().bright_yellow()
                    );
                } else {
                    println!(
                        "  {} Vidmoly API: {}",
                        "~".bright_yellow(),
                        e.to_string().bright_yellow()
                    );
                }
            }
        },
        Err(_) => {
            println!(
                "  {} VIDMOLY_API_KEY not set — set it to use remote uploads",
                "~".bright_yellow()
            );
        }
    }
    println!();

    let mut ready = 0;
    let mut processing = 0;
    let mut failed = 0;
    for movie in &manifest.movies {
        let entries: Vec<&VidmolyEntry> = movie
            .versions
            .iter()
            .filter_map(|v| state.entry_for(&v.stream))
            .collect();

        match entries.first() {
            None => {
                println!(
                    "  {} {} — {}",
                    "·".bright_black(),
                    movie.title.bright_white(),
                    "no vidmoly encode".bright_black()
                );
            }
            Some(e) => {
                let icon = match e.status.as_str() {
                    status::READY => "✓".bright_green(),
                    status::PROCESSING => "⏳".bright_yellow(),
                    status::FAILED => "✗".bright_red(),
                    _ => "↑".bright_cyan(),
                };
                if e.status == status::READY {
                    ready += 1;
                } else if e.status == status::FAILED {
                    failed += 1;
                } else {
                    processing += 1;
                }
                let extra = if movie.versions.len() > 1 {
                    format!(" ({}/{} versions)", entries.len(), movie.versions.len())
                } else {
                    String::new()
                };
                println!(
                    "  {} {} — {}{} {}",
                    icon,
                    movie.title.bright_white(),
                    e.status.bright_cyan(),
                    extra,
                    e.embed_url.bright_black()
                );
            }
        }
    }

    println!();
    println!(
        "  {} ready, {} processing/queued, {} failed, {} without",
        ready.to_string().bright_green().bold(),
        processing.to_string().bright_yellow().bold(),
        failed.to_string().bright_red().bold(),
        (manifest.movies.len() - ready - processing - failed)
            .to_string()
            .bright_black()
            .bold()
    );
    Ok(())
}

/// `tenbit vidmoly sync` — fetch the vidmoly file list (cached), auto-link
/// movies, refresh stale statuses (batched), then push to KV. Budget-aware:
/// never spends more API requests than the daily budget allows.
pub async fn run_sync(force: bool) -> Result<()> {
    println!("{}", "Syncing vidmoly...".bright_cyan().bold());
    println!();

    let client = VidmolyClient::new()?;
    let manifest = crate::manifest::read_manifest("manifest.json")?;

    // 1. File list (cached — no API call when the cache is fresh).
    //    `list_files_cached` self-persists its cache to vidmoly.json, so run
    //    it (and the account cache below) BEFORE loading `state` — the final
    //    state.save() would otherwise clobber those fresh caches.
    let files = match client.list_files_cached(force).await {
        Ok(f) => f,
        Err(e) => {
            if quota_exhausted() {
                // Fall back to any cached list so auto-linking still works.
                match VidmolyState::load().ok().and_then(|s| s.files_cache) {
                    Some(c) => {
                        println!(
                            "  {} Daily API budget exhausted — using cached file list ({})",
                            "~".bright_yellow(),
                            e.to_string().bright_yellow()
                        );
                        c.files
                    }
                    None => {
                        println!(
                            "  {} {}",
                            "✗".bright_red(),
                            e.to_string().bright_red()
                        );
                        Vec::new()
                    }
                }
            } else {
                return Err(e);
            }
        }
    };
    println!(
        "  {} {} file(s) in the vidmoly account{}",
        "✓".bright_green(),
        files.len().to_string().bright_yellow(),
        if force {
            " (forced)".bright_black()
        } else {
            " (cached)".bright_black()
        }
    );

    // 2. Refresh the account cache (cheap, budget-guarded, cached 24h) so the
    //    admin UI's account card is populated without ever polling the API.
    if let Ok(client) = VidmolyClient::new() {
        match client.account_info_cached().await {
            Ok(acc) => println!(
                "  {} Account: {} — {} used / {} left",
                "✓".bright_green(),
                acc.login.bright_white(),
                crate::utils::format_bytes(acc.storage_used).bright_yellow(),
                crate::utils::format_bytes(acc.storage_left).bright_yellow(),
            ),
            Err(e) => println!(
                "  {} Account info skipped: {}",
                "~".bright_yellow(),
                e.to_string().bright_yellow()
            ),
        }
    }

    // 3. Load state now — the cached calls above have persisted their caches,
    //    so this state (and the final save) retains them.
    let mut state = VidmolyState::load().unwrap_or_default();

    // 4. Self-heal: drop entries whose linked file's resolution contradicts
    //    the slot it sits on (a 1080p encode on a 4K slot, or vice versa —
    //    the pre-resolution-aware auto-matcher created these). The unlinked
    //    files become available again below and are re-linked to the right
    //    slot by the auto-matcher.
    let healed = heal_wrong_resolution_links(&mut state, &manifest, &files);
    if healed > 0 {
        println!(
            "  {} Unlinked {} wrong-resolution entry/entries (file tier ≠ slot tier)",
            "✗".bright_red(),
            healed.to_string().bright_white()
        );
    }

    // 5. Auto-match files to movies — gap-fill only: never overwrite an
    //    existing link (manual links from the admin panel, or links fixed
    //    previously) so franchises like Kantara 2022 vs Chapter 1 can't
    //    re-steal each other's encodes.
    let matches = match_vidmoly_files(&files, &manifest);
    let mut linked = 0usize;
    for (stream, (file_code, score)) in &matches {
        if state.entry_for(stream).is_some() {
            continue;
        }
        state.set(
            stream.clone(),
            VidmolyEntry {
                file_code: file_code.clone(),
                embed_url: embed_url_for(file_code),
                status: status::PROCESSING.to_string(),
                canplay: false,
                requested_at: Some(Utc::now().to_rfc3339()),
                updated_at: Some(Utc::now().to_rfc3339()),
                checked_at: None,
            },
        );
        linked += 1;
        println!(
            "    {} {} ({:.0}% match)",
            "+".bright_magenta(),
            stream.bright_white(),
            score * 100.0
        );
    }

    // 6. Refresh stale statuses — one batched request, cooldown-aware.
    //    The LIVE probe is the source of truth: it returns canplay/404 for
    //    every code, so phantom uploads (404, past grace) become `failed`
    //    here and recently-finished encodes become `ready`. The list-based
    //    reconcile only runs as a budget-free fallback when the probe can't.
    let (probed, became_ready) = match client.refresh_stale_entries(&mut state, force).await {
        Ok(v) => v,
        Err(e) => {
            println!(
                "  {} Status refresh skipped: {}",
                "~".bright_yellow(),
                e.to_string().bright_yellow()
            );
            // Fallback: flag phantom uploads from the cached file list.
            let marked_failed = reconcile_entries(&mut state, &files);
            if marked_failed > 0 {
                println!(
                    "  {} Marked {} phantom upload(s) as failed (code not on vidmoly)",
                    "⚠".bright_yellow(),
                    marked_failed.to_string().bright_yellow()
                );
            }
            (0, 0)
        }
    };

    // 7. Prune entries whose file no longer exists in the bucket.
    let mut live: HashSet<String> = manifest
        .movies
        .iter()
        .flat_map(|m| m.versions.iter().map(|v| v.stream.clone()))
        .chain(manifest.movies.iter().map(|m| m.stream.clone()))
        .collect();
    for show in &manifest.shows {
        for season in &show.seasons {
            for ep in &season.episodes {
                if !ep.stream.is_empty() {
                    live.insert(ep.stream.clone());
                }
                for v in &ep.versions {
                    if !v.stream.is_empty() {
                        live.insert(v.stream.clone());
                    }
                }
            }
        }
    }
    let pruned = state.prune_missing(&live);

    state.save()?;

    // 8. Push to KV (best-effort).
    match publish_state(&state).await {
        Ok(()) => {
            println!("  {} Vidmoly state pushed to KV (live site updated)", "✓".bright_green());
        }
        Err(e) => {
            println!(
                "  {} KV push skipped: {}",
                "~".bright_yellow(),
                e.to_string().bright_white()
            );
        }
    }

    println!();
    println!(
        "  [SYNC] Linked {}, probed {}, {} newly ready, pruned {}",
        linked.to_string().bright_green().bold(),
        probed.to_string().bright_yellow().bold(),
        became_ready.to_string().bright_green().bold(),
        pruned.to_string().bright_black().bold()
    );
    Ok(())
}

/// `tenbit vidmoly upload <movie>` — queue a remote upload for a movie.
pub async fn run_upload(movie_query: &str) -> Result<()> {
    // Uploads are the one call that MUST reach the API — refuse early if the
    // budget won't allow it (an exhausted attempt still counts against the day).
    ensure_quota(1)?;

    let client = VidmolyClient::new()?;
    let manifest = crate::manifest::read_manifest("manifest.json")?;
    let movie = find_movie(&manifest, movie_query)
        .context(format!("Movie '{}' not found in manifest", movie_query))?;

    // Upload the SMALLEST version (fastest encode — it's only a browser
    // preview). With a single version this is just the movie's own file.
    let (stream, size, version_id) = pick_upload_stream(movie);
    let source_url = upload_source_url(movie, version_id.as_deref());
    let size_note = if movie.versions.len() > 1 {
        format!(
            " (smallest of {} versions, {})",
            movie.versions.len(),
            crate::utils::format_bytes(size)
        )
    } else {
        format!(" ({})", crate::utils::format_bytes(size))
    };
    println!(
        "  {} Uploading {} → {}{}",
        "↑".bright_cyan(),
        movie.title.bright_white(),
        source_url.bright_black(),
        size_note.bright_black()
    );

    let file_code = client.upload_url(&source_url).await?;
    println!(
        "  {} Queued! file code: {}",
        "✓".bright_green(),
        file_code.bright_yellow()
    );

    let mut state = VidmolyState::load().unwrap_or_default();
    state.set(
        stream.clone(),
        VidmolyEntry {
            file_code: file_code.clone(),
            embed_url: embed_url_for(&file_code),
            status: status::UPLOADING.to_string(),
            canplay: false,
            requested_at: Some(Utc::now().to_rfc3339()),
            updated_at: Some(Utc::now().to_rfc3339()),
            checked_at: None,
        },
    );
    state.save()?;

    match publish_state(&state).await {
        Ok(()) => println!("  {} Vidmoly state pushed to KV", "✓".bright_green()),
        Err(e) => println!("  {} KV push skipped: {}", "~".bright_yellow(), e),
    }
    println!();
    println!(
        "  {}\n  {}",
        "Encoding can take hours to days for large films.".bright_black(),
        "Run `tenbit vidmoly sync` (or press Refresh in the admin panel) to check progress.".bright_black()
    );
    Ok(())
}

/// `tenbit vidmoly link <movie> <file_code>` — manually link a movie to an
/// existing vidmoly file.
pub async fn run_link(movie_query: &str, file_code: &str) -> Result<()> {
    let client = VidmolyClient::new()?;
    let manifest = crate::manifest::read_manifest("manifest.json")?;
    let movie = find_movie(&manifest, movie_query)
        .context(format!("Movie '{}' not found in manifest", movie_query))?;

    let mut entry = VidmolyEntry {
        file_code: file_code.to_string(),
        embed_url: embed_url_for(file_code),
        status: status::PROCESSING.to_string(),
        canplay: false,
        requested_at: Some(Utc::now().to_rfc3339()),
        updated_at: Some(Utc::now().to_rfc3339()),
        checked_at: None,
    };
    // Status probe is optional — skip it when the budget is tight.
    if ensure_quota(1).is_ok() {
        if client.refresh_entry(&mut entry).await? {
            println!(
                "  {} {} → {} ({})",
                "✓".bright_green(),
                movie.title.bright_white(),
                file_code.bright_yellow(),
                entry.status.bright_cyan()
            );
        }
    } else {
        println!(
            "  {} Linked {} → {} (status probe skipped — budget exhausted, will confirm on next sync)",
            "✓".bright_green(),
            movie.title.bright_white(),
            file_code.bright_yellow()
        );
    }

    let mut state = VidmolyState::load().unwrap_or_default();
    state.set(movie.stream.clone(), entry);
    state.save()?;
    match publish_state(&state).await {
        Ok(()) => println!("  {} Vidmoly state pushed to KV", "✓".bright_green()),
        Err(e) => println!("  {} KV push skipped: {}", "~".bright_yellow(), e),
    }
    Ok(())
}

/// `tenbit vidmoly mark-ready [movie]` — force-mark entries as `ready`.
///
/// This is a **user-confirmed override**: it does NOT call the vidmoly API.
/// Use it when you know encodes have finished but the recorded status is
/// stale (e.g. the daily API budget was exhausted before a status refresh).
/// With no movie query, every entry is marked ready. With a movie query, only
/// that movie's versions are marked.
pub async fn run_mark_ready(movie_query: Option<&str>) -> Result<()> {
    let manifest = match crate::manifest::read_manifest("manifest.json") {
        Ok(m) => m,
        Err(_) => {
            println!("  {} manifest.json not found — run `tenbit sync` first", "✗".bright_red());
            return Ok(());
        }
    };

    let mut state = VidmolyState::load().unwrap_or_default();
    let mut marked = 0usize;

    match movie_query {
        None => {
            for entry in state.entries.values_mut() {
                if entry.status == status::FAILED {
                    // Phantom upload — the code isn't on vidmoly; force-marking
                    // it ready would show a broken Watch button. Skip it.
                    continue;
                }
                if entry.status != status::READY || !entry.canplay {
                    entry.status = status::READY.to_string();
                    entry.canplay = true;
                    entry.updated_at = Some(Utc::now().to_rfc3339());
                    entry.checked_at = Some(Utc::now().to_rfc3339());
                    marked += 1;
                }
            }
        }
        Some(query) => {
            let movie = find_movie(&manifest, query)
                .context(format!("Movie '{}' not found in manifest", query))?;
            let streams: Vec<String> = movie
                .versions
                .iter()
                .map(|v| v.stream.clone())
                .chain(std::iter::once(movie.stream.clone()))
                .collect();
            for s in streams {
                if let Some(entry) = state.entries.get_mut(&s) {
                    if entry.status == status::FAILED {
                        continue;
                    }
                    if entry.status != status::READY || !entry.canplay {
                        entry.status = status::READY.to_string();
                        entry.canplay = true;
                        entry.updated_at = Some(Utc::now().to_rfc3339());
                        entry.checked_at = Some(Utc::now().to_rfc3339());
                        marked += 1;
                    }
                }
            }
        }
    }

    state.save()?;
    println!(
        "  {} Marked {} entry/entries as READY{}",
        "✓".bright_green(),
        marked.to_string().bright_white(),
        " (no API calls made — run `tenbit vidmoly sync` later to re-verify from vidmoly)"
            .bright_black()
    );

    match publish_state(&state).await {
        Ok(()) => println!("  {} Vidmoly state pushed to KV (live site updated)", "✓".bright_green()),
        Err(e) => println!("  {} KV push skipped: {}", "~".bright_yellow(), e),
    }
    Ok(())
}

/// `tenbit vidmoly unlink <movie>` — remove the vidmoly link for a movie
/// (and all of its versions).
pub async fn run_unlink(movie_query: &str) -> Result<()> {
    let manifest = crate::manifest::read_manifest("manifest.json")?;
    let movie = find_movie(&manifest, movie_query)
        .context(format!("Movie '{}' not found in manifest", movie_query))?;

    let mut state = VidmolyState::load().unwrap_or_default();
    let mut removed = 0usize;
    for v in &movie.versions {
        if state.remove_stream(&v.stream) {
            removed += 1;
        }
    }
    if state.remove_stream(&movie.stream) {
        removed += 1;
    }
    state.save()?;
    println!(
        "  {} Unlinked {} ({} stream path(s))",
        "✓".bright_green(),
        movie.title.bright_white(),
        removed
    );
    match publish_state(&state).await {
        Ok(()) => println!("  {} Vidmoly state pushed to KV", "✓".bright_green()),
        Err(e) => println!("  {} KV push skipped: {}", "~".bright_yellow(), e),
    }
    Ok(())
}

/// `tenbit vidmoly prune-failed` — drop every entry marked `failed` from the
/// state (phantom uploads that never materialized). No API calls made; the
/// cleaned state is pushed to KV so the live site reflects it.
/// Republish the persisted vidmoly state to KV + D1 with NO API calls.
/// Used to backfill D1 `vidmoly_links` after a deploy and to re-sync the
/// source of truth whenever needed (statuses refresh via `vidmoly sync`).
pub async fn run_publish() -> Result<()> {
    let state = VidmolyState::load().unwrap_or_default();
    let ready = state.entries.values().filter(|e| e.canplay).count();
    println!(
        "  [PUBLISH] Republishing vidmoly state ({} entries, {} ready)...",
        state.entries.len().to_string().bright_yellow(),
        ready.to_string().bright_green()
    );
    match publish_state(&state).await {
        Ok(()) => println!(
            "  {} Vidmoly state pushed to KV + D1 (live site updated)",
            "✓".bright_green()
        ),
        Err(e) => println!("  {} Publish failed: {}", "✗".bright_red(), e),
    }
    Ok(())
}

pub async fn run_prune_failed() -> Result<()> {
    let mut state = VidmolyState::load().unwrap_or_default();
    let removed = state.prune_failed();
    state.save()?;
    println!(
        "  {} Removed {} failed entr(y/ies){}",
        "✓".bright_green(),
        removed.to_string().bright_white(),
        " (no API calls made)".bright_black()
    );
    match publish_state(&state).await {
        Ok(()) => println!("  {} Vidmoly state pushed to KV (live site updated)", "✓".bright_green()),
        Err(e) => println!("  {} KV push skipped: {}", "~".bright_yellow(), e),
    }
    Ok(())
}

/// Percent-encode every path segment (keep `/` separators readable for the
/// worker's legacy file-path mode).
pub fn urlencode_path(path: &str) -> String {
    path.split('/')
        .map(|seg| {
            let mut out = String::with_capacity(seg.len() * 3);
            for b in seg.bytes() {
                match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                        out.push(b as char);
                    }
                    _ => out.push_str(&format!("%{:02X}", b)),
                }
            }
            out
        })
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::MovieVersion;

    fn movie(title: &str, stream: &str, res: &str) -> Movie {
        Movie {
            id: stream.to_string(),
            title: title.to_string(),
            year: 2020,
            duration: 7200,
            resolution: res.to_string(),
            codec: "hevc".into(),
            bitrate: 0,
            fps: 24.0,
            hdr: false,
            dolbyVision: false,
            container: "mkv".into(),
            fileSize: 0,
            audioTracks: vec![],
            subtitleTracks: vec![],
            stream: stream.to_string(),
            trailer: None,
            poster: None,
            backdrop: None,
            tmdbId: None,
            overview: None,
            genres: None,
            rating: None,
            tmdbPosterUrl: None,
            tmdbBackdropUrl: None,
            contentRating: None,
            badges: vec![],
            versions: vec![],
        }
    }

    fn version(label: &str, stream: &str, res: &str) -> MovieVersion {
        MovieVersion {
            id: label.to_string(),
            label: label.to_string(),
            stream: stream.to_string(),
            resolution: res.to_string(),
            codec: "hevc".into(),
            bitrate: 0,
            fps: 24.0,
            hdr: false,
            dolbyVision: false,
            container: "mkv".into(),
            fileSize: 0,
            audioTracks: vec![],
            subtitleTracks: vec![],
            badges: vec![],
        }
    }

    #[test]
    fn tier_detection_prefers_explicit_height_over_fuzzy_words() {
        // Explicit markers win over release-group noise.
        assert_eq!(resolution_tier("Ford v Ferrari 2019 1080p 10bit DS4K MA WEBRip"), 2);
        assert_eq!(resolution_tier("Terrifier 2 2022 1080p BluRay DS4K"), 2);
        assert_eq!(resolution_tier("Avengers 4K SDR HEVC WEBRip"), 4);
        assert_eq!(resolution_tier("The Movie 2160p UHD BluRay"), 4);
        // Manifest resolution strings (pixel dimensions).
        assert_eq!(resolution_tier("3840x1608"), 4);
        assert_eq!(resolution_tier("1920x1080"), 2);
        assert_eq!(resolution_tier("1920x800"), 2);
        assert_eq!(resolution_tier("1280x720"), 1);
        // Unknown.
        assert_eq!(resolution_tier("something"), 0);
    }

    #[test]
    fn matcher_never_links_a_lower_res_file_to_a_4k_slot() {
        // Endgame-style: a 4K slot (3840x1608) + a 1080p slot (1920x1080),
        // only a 1080p vidmoly file exists.
        let mut m = movie("Avengers: Endgame", "4k.mkv", "3840x1608");
        m.year = 2019;
        m.versions = vec![
            version("4K HDR", "4k.mkv", "3840x1608"),
            version("1080p SDR", "1080p.mkv", "1920x1080"),
        ];
        let manifest = Manifest {
            version: 1,
            generated_at: String::new(),
            total_movies: 1,
            total_shows: 0,
            total_episodes: 0,
            total_size: 0,
            movies: vec![m],
            shows: vec![],
        };
        let files = vec![VidmolyFile {
            file_code: "abc123".into(),
            title: "Avengers Endgame 2019 1080p WEB-DL x265-TombDoc".into(),
            link: String::new(),
            uploaded: String::new(),
        }];

        let out = match_vidmoly_files(&files, &manifest);
        // The 1080p encode lands on the 1080p slot, NOT the 4K slot.
        assert_eq!(out.len(), 1);
        assert!(out.contains_key("1080p.mkv"));
        assert!(!out.contains_key("4k.mkv"));
    }

    #[test]
    fn matcher_links_a_4k_file_to_the_4k_slot_when_it_exists() {
        let mut m = movie("Avengers: Endgame", "4k.mkv", "3840x1608");
        m.year = 2019;
        m.versions = vec![
            version("4K HDR", "4k.mkv", "3840x1608"),
            version("1080p SDR", "1080p.mkv", "1920x1080"),
        ];
        let manifest = Manifest {
            version: 1,
            generated_at: String::new(),
            total_movies: 1,
            total_shows: 0,
            total_episodes: 0,
            total_size: 0,
            movies: vec![m],
            shows: vec![],
        };
        let files = vec![
            VidmolyFile {
                file_code: "1080pfile".into(),
                title: "Avengers Endgame 2019 1080p WEB-DL x265-TombDoc".into(),
                link: String::new(),
                uploaded: String::new(),
            },
            VidmolyFile {
                file_code: "4kfile".into(),
                title: "Avengers Endgame 2019 2160p HDR BluRay x265 Tigole".into(),
                link: String::new(),
                uploaded: String::new(),
            },
        ];

        let out = match_vidmoly_files(&files, &manifest);
        // Each slot gets its own correctly-matched encode.
        assert_eq!(out.len(), 2);
        assert_eq!(out.get("1080p.mkv").unwrap().0, "1080pfile");
        assert_eq!(out.get("4k.mkv").unwrap().0, "4kfile");
    }

    #[test]
    fn hmac_matches_known_vector() {
        // RFC 4231 test case 1 — guarantees the CLI and the worker (Web
        // Crypto HMAC-SHA256) produce byte-identical signatures.
        assert_eq!(
            hmac_sha256_hex(
                "\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b\x0b",
                "Hi There"
            ),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn upload_source_url_signed_and_unsigned() {
        let _lock = ENV_MUTEX.lock().unwrap();

        // 1. Signed mode
        std::env::set_var("STREAM_SIGNING_SECRET", "test-secret");
        std::env::set_var("TENBIT_WORKER_URL", "https://worker.example");
        let m = movie("Test", "My Movie.mkv", "1920x1080");
        let url = upload_source_url(&m, None);
        // Signed form: /api/dl/<encoded path>?expires=...&sig=<64 hex>
        assert!(url.starts_with("https://worker.example/api/dl/My%20Movie.mkv?expires="));
        let after = url.split("sig=").nth(1).unwrap_or("");
        assert_eq!(after.len(), 64);
        let expires = url.split("expires=").nth(1).unwrap().split('&').next().unwrap();
        let expected = hmac_sha256_hex("test-secret", &format!("My Movie.mkv:{}", expires));
        assert_eq!(after, expected);

        // 2. Unsigned mode
        std::env::remove_var("STREAM_SIGNING_SECRET");
        std::env::remove_var("TENBIT_WORKER_URL");
        let m_plain = movie("Test", "plain.mkv", "1920x1080");
        let url_plain = upload_source_url(&m_plain, None);
        assert_eq!(url_plain, "https://tenbit.thegt.dpdns.org/api/dl/plain.mkv");
    }

    #[test]
    fn urlencode_path_handles_hash_and_special_chars() {
        // A `#` in a filename must become %23 — raw, it would start a URL
        // fragment and HF would 404 on the truncated path (the #Home bug).
        assert_eq!(
            urlencode_path("#Home.2021.2160p.AMZN.WEB-DL.DDP5.1.HEVC-Telly.mkv"),
            "%23Home.2021.2160p.AMZN.WEB-DL.DDP5.1.HEVC-Telly.mkv"
        );
        assert_eq!(urlencode_path("dir/My Movie [4K].mkv"), "dir/My%20Movie%20%5B4K%5D.mkv");
        assert_eq!(urlencode_path("plain.mkv"), "plain.mkv");
        assert_eq!(urlencode_path("a&b?c=d%20e.mkv"), "a%26b%3Fc%3Dd%2520e.mkv");
    }

    #[test]
    fn heal_removes_only_genuine_tier_mismatches() {
        let mut m = movie("Terrifier 2", "4k.mkv", "3840x1608");
        m.versions = vec![
            version("4K HDR", "4k.mkv", "3840x1608"),
            version("1080p SDR", "1080p.mkv", "1920x1080"),
        ];
        let manifest = Manifest {
            version: 1,
            generated_at: String::new(),
            total_movies: 1,
            total_shows: 0,
            total_episodes: 0,
            total_size: 0,
            movies: vec![m],
            shows: vec![],
        };
        // A genuine 1080p file wrongly linked to the 4K slot.
        let files = vec![VidmolyFile {
            file_code: "abc123".into(),
            title: "Terrifier 2 2022 1080p BluRay x265".into(),
            link: String::new(),
            uploaded: String::new(),
        }];
        let mut state = VidmolyState::default();
        state.set(
            "4k.mkv".into(),
            VidmolyEntry {
                file_code: "abc123".into(),
                embed_url: String::new(),
                status: status::READY.into(),
                canplay: true,
                requested_at: None,
                updated_at: None,
                checked_at: None,
            },
        );

        let healed = heal_wrong_resolution_links(&mut state, &manifest, &files);
        assert_eq!(healed, 1);
        assert!(!state.entries.contains_key("4k.mkv"));

        // A DS4K-named 1080p file on a 1080p slot is NOT a mismatch.
        let m2 = movie("Ford v Ferrari", "1080p.mkv", "1920x1080");
        let manifest2 = Manifest {
            version: 1,
            generated_at: String::new(),
            total_movies: 1,
            total_shows: 0,
            total_episodes: 0,
            total_size: 0,
            movies: vec![m2],
            shows: vec![],
        };
        let files2 = vec![VidmolyFile {
            file_code: "def456".into(),
            title: "Ford v Ferrari 2019 1080p 10bit DS4K MA WEBRip".into(),
            link: String::new(),
            uploaded: String::new(),
        }];
        let mut state2 = VidmolyState::default();
        state2.set(
            "1080p.mkv".into(),
            VidmolyEntry {
                file_code: "def456".into(),
                embed_url: String::new(),
                status: status::READY.into(),
                canplay: true,
                requested_at: None,
                updated_at: None,
                checked_at: None,
            },
        );
        let healed2 = heal_wrong_resolution_links(&mut state2, &manifest2, &files2);
        assert_eq!(healed2, 0);
        assert!(state2.entries.contains_key("1080p.mkv"));
    }
}
