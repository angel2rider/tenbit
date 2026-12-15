//! Admin web server (`tenbit serve`).
//!
//! A small self-contained HTTP server that:
//! - serves the built admin UI (`apps/tenbit-admin/dist` by default)
//! - runs CLI commands (sync / validate / doctor) as child processes and
//!   streams their output to the log bus for live progress in the UI
//! - exposes the overrides API so metadata can be corrected from the browser
//! - exposes TMDb search / re-match and trailer assignment endpoints
//!
//! Optional auth: set `TENBIT_ADMIN_TOKEN` and every `/api/*` request must
//! include `Authorization: Bearer <token>`. The UI itself can additionally be
//! locked behind Cloudflare Access in front of the tunnel.

use std::os::unix::fs::OpenOptionsExt;
use std::process::Stdio;
use std::sync::Arc;

use anyhow::{Context, Result};
use axum::extract::{Path as AxPath, Query, State};
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::Mutex;

use crate::log;
use crate::manifest::{self, Manifest, Movie};
use crate::overrides::{self, Overrides};
use crate::tmdb::TmdbClient;
use crate::vidmoly;
use crate::contentst;
use crate::vidara;

pub const MAX_ENCODE_FILE_SIZE_BYTES: u64 = 15 * 1024 * 1024 * 1024; // 15 GB

/// The built admin UI, embedded into the binary at compile time.
/// Built from `apps/tenbit-admin` with `npm run build`.
#[derive(RustEmbed)]
#[folder = "../tenbit-admin/dist/"]
struct AdminAssets;

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------

/// Google OAuth configuration, loaded from env:
///   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI / GOOGLE_ALLOWED_EMAIL
#[derive(Clone)]
pub struct GoogleAuth {
    pub client_id: String,
    pub client_secret: String,
    pub redirect_uri: String,
    pub allowed_email: Option<String>,
}

impl GoogleAuth {
    /// Build config from env — `None` if Google login is not configured.
    fn from_env() -> Option<Self> {
        let client_id = std::env::var("GOOGLE_CLIENT_ID").ok()?;
        let client_secret = std::env::var("GOOGLE_CLIENT_SECRET").ok()?;
        let redirect_uri = std::env::var("GOOGLE_REDIRECT_URI")
            .unwrap_or_else(|_| "https://panel.thegt.dpdns.org/api/auth/callback".to_string());
        let allowed_email = std::env::var("GOOGLE_ALLOWED_EMAIL").ok();
        Some(Self {
            client_id,
            client_secret,
            redirect_uri,
            allowed_email,
        })
    }
}

/// An active admin session (created after Google login).
/// Persisted to `sessions.json` so restarts don't log the user out.
#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    pub email: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Clone)]
pub struct AppState {
    pub sync: Arc<Mutex<SyncState>>,
    pub token: Option<String>,
    pub google: Option<GoogleAuth>,
    pub sessions: Arc<Mutex<std::collections::HashMap<String, Session>>>,
    pub pending_states: Arc<Mutex<std::collections::HashMap<String, chrono::DateTime<chrono::Utc>>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[derive(Default)]
pub struct SyncState {
    pub running: bool,
    pub command: Option<String>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub last_ok: Option<bool>,
}


// ---------------------------------------------------------------------------
// Request / response models
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct RunRequest {
    /// Top-level CLI command: sync | validate | doctor | trailers | manifest | inspect | vidmoly
    pub command: String,
    /// Vidmoly subcommand: status | sync | upload | link | unlink | mark-ready
    #[serde(default)]
    pub sub: Option<String>,
    /// Movie ID or title (inspect / vidmoly upload / link / unlink / mark-ready)
    #[serde(default)]
    pub target: Option<String>,
    /// Vidmoly file code (vidmoly link)
    #[serde(default)]
    pub file_code: Option<String>,
    /// YouTube URL (trailer fetch)
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub force: bool,
}

impl RunRequest {
    /// Full command id, e.g. "vidmoly sync" — matches a CommandSpec id.
    fn full_id(&self) -> String {
        match &self.sub {
            Some(s) if !s.is_empty() => format!("{} {}", self.command, s),
            _ => self.command.clone(),
        }
    }
}

/// A CLI command the admin UI can run, described for the generic runner.
/// `group`/`why`/`effects`/`cost` are plain-language strings the admin UI
/// renders so the user understands what a command does *before* running it.
#[derive(Debug, Serialize)]
pub struct CommandSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    /// Grouping shown in the admin UI (Library / Diagnostics / Trailers / Vidmoly).
    pub group: &'static str,
    /// When you'd use this — plain language.
    pub why: &'static str,
    /// What running it actually does.
    pub effects: &'static str,
    /// Time / API budget / side-effect cost.
    pub cost: &'static str,
    #[serde(default)]
    pub force: bool,
    /// Require an extra "tap again to confirm" in the UI (destructive / irreversible).
    #[serde(default)]
    pub confirm: bool,
    #[serde(default)]
    pub args: Vec<CommandArgSpec>,
}

#[derive(Debug, Serialize)]
pub struct CommandArgSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub placeholder: &'static str,
    #[serde(default)]
    pub required: bool,
}

/// Catalog of every CLI command exposed to the admin panel. Adding a new CLI
/// command here (plus a `build_args` arm) makes it available in the admin UI
/// automatically — no per-command endpoints needed.
pub fn command_catalog() -> Vec<CommandSpec> {
    vec![
        CommandSpec {
            id: "sync",
            label: "Sync library",
            description: "Scan the HF bucket, probe media, enrich with TMDb and publish the library to the live site.",
            group: "Library",
            why: "You added, renamed or removed a movie file (or trailer) in the bucket and want the website to reflect it.",
            effects: "Scans the bucket, probes every media file, matches TMDb metadata, regenerates the manifest, and publishes everything to Cloudflare KV — the live site updates instantly.",
            cost: "Takes a few minutes with a full library. No vidmoly API cost. New/changed files only (incremental).",
            force: true,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "validate",
            label: "Validate manifest",
            description: "Check the manifest for broken entries, missing posters and missing movie files.",
            group: "Diagnostics",
            why: "Something looks broken — a movie page fails, posters are missing, or metadata seems off.",
            effects: "Checks every manifest entry against the bucket and reports issues. Changes nothing.",
            cost: "Free, read-only, usually fast.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "doctor",
            label: "System doctor",
            description: "Check the environment: HF token, bucket access, TMDb key, ffprobe.",
            group: "Diagnostics",
            why: "The admin panel or website isn't working and you're not sure why.",
            effects: "Verifies every credential and tool the system needs (Hugging Face, TMDb, ffprobe) and reports what's missing or broken.",
            cost: "Free, read-only, seconds.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "trailers",
            label: "Trailer status",
            description: "Show which movies have trailers and the exact filename each movie needs.",
            group: "Trailers",
            why: "You want to know which movies still need a trailer, or the exact filename a trailer must have before uploading it to the trailers/ folder.",
            effects: "Lists every movie, its current trailer, and the exact filename to use. Safe to run any time.",
            cost: "Free, read-only.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "trailer fetch",
            label: "Fetch trailer from YouTube",
            description: "Download a YouTube trailer (max 1080p, mp4) and upload it to the bucket's trailers/ folder automatically.",
            group: "Trailers",
            why: "You found a trailer on YouTube and want it on the site without manually downloading, renaming and uploading.",
            effects: "Downloads the YouTube video with yt-dlp (capped at 1080p, mp4), uploads it to trailers/<slug>.mp4 in the bucket using the hf CLI, and deletes the temp file. Run Sync afterwards to publish it.",
            cost: "Downloads ~20–100 MB. Requires yt-dlp and the hf CLI on the server.",
            force: false,
            confirm: false,
            args: vec![
                CommandArgSpec {
                    key: "url",
                    label: "YouTube URL",
                    placeholder: "https://www.youtube.com/watch?v=…",
                    required: true,
                },
                CommandArgSpec {
                    key: "target",
                    label: "Movie (id or title)",
                    placeholder: "e.g. Interstellar — sets the trailer filename",
                    required: true,
                },
            ],
        },
        CommandSpec {
            id: "manifest",
            label: "Regenerate manifest",
            description: "Generate manifest.json from existing data without a full rescan.",
            group: "Library",
            why: "You fixed metadata in the admin panel and want the manifest rebuilt from existing data without re-probing everything.",
            effects: "Rebuilds manifest.json from cached data (no media probing) and publishes to KV.",
            cost: "Fast. Uses existing probe data.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "inspect",
            label: "Inspect a movie",
            description: "Show a movie's full technical + metadata details.",
            group: "Diagnostics",
            why: "A movie's page shows wrong info (resolution, HDR, audio tracks) and you want the raw technical details.",
            effects: "Prints the movie's complete technical and metadata details to the console below.",
            cost: "Free, read-only.",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "vidara status",
            label: "Vidara status",
            description: "Show account info + per-movie Vidara encode status.",
            group: "Vidara",
            why: "You want to see which movies have Vidara in-browser encodes and what state they're in.",
            effects: "Shows Vidara account usage plus the encode status of every movie (from cached local state).",
            cost: "Free — served from local state, no API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "vidara sync",
            label: "Vidara sync",
            description: "Fetch file list, auto-link movies, refresh statuses, push to KV.",
            group: "Vidara",
            why: "You want to check all Vidara encodes for updates, auto-link new files to movies, and refresh statuses.",
            effects: "Fetches the file list, auto-links movies to matching encodes, refreshes statuses, and publishes to KV.",
            cost: "Fast and lightweight via Vidara API.",
            force: true,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "vidara upload",
            label: "Vidara upload",
            description: "Queue a remote upload to Vidara. Multi-version movies use the smallest file <= 15 GB.",
            group: "Vidara",
            why: "You want a movie or episode to be watchable in the browser on Vidara (supports multi-audio).",
            effects: "Queues a remote upload. Vidara fetches the file from your worker and encodes it for fast CDN streaming with multi-audio preserved.",
            cost: "Free remote upload API call. Capped at 15 GB file size.",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie or Episode",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "vidara link",
            label: "Vidara link",
            description: "Link a movie to an existing Vidara file code.",
            group: "Vidara",
            why: "You have a file code from the Vidara dashboard and want to attach it to a movie manually.",
            effects: "Links the movie to the given file code so the site can play it via Vidara. Status is refreshed on the next sync.",
            cost: "Free to set — no API call.",
            force: false,
            confirm: false,
            args: vec![
                CommandArgSpec {
                    key: "target",
                    label: "Movie",
                    placeholder: "Movie ID or title",
                    required: true,
                },
                CommandArgSpec {
                    key: "file_code",
                    label: "File code",
                    placeholder: "e.g. e5927ab12eff",
                    required: true,
                },
            ],
        },
        CommandSpec {
            id: "vidara unlink",
            label: "Vidara unlink",
            description: "Remove the Vidara link for a movie.",
            group: "Vidara",
            why: "A movie is linked to the wrong Vidara encode, or you want to remove its Vidara player button.",
            effects: "Removes the Vidara entry for the movie and publishes the change to the live site.",
            cost: "Free.",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "vidara publish",
            label: "Vidara republish",
            description: "Re-push the cached Vidara status to the live site (no API calls).",
            group: "Vidara",
            why: "You deployed a new binary or the live site shows a stale Vidara status.",
            effects: "Loads the persisted vidara.json state and publishes it to Cloudflare KV.",
            cost: "Free — zero API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "vidara mark-ready",
            label: "Vidara mark ready",
            description: "Force-mark Vidara entries as ready (no API calls). Leave Movie empty to mark ALL.",
            group: "Vidara",
            why: "You verified a Vidara encode works but the site still shows it as encoding.",
            effects: "Force-marks the movie's entries as ready so the Vidara player button appears.",
            cost: "Free — no API calls.",
            force: false,
            confirm: true,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie (optional)",
                placeholder: "Movie ID or title — empty = all",
                required: false,
            }],
        },
        CommandSpec {
            id: "vidara remove-failed",
            label: "Vidara remove failed",
            description: "Prune failed Vidara entries so they can be re-queued.",
            group: "Vidara",
            why: "Clear failed entries that failed during download/encode on Vidara.",
            effects: "Removes all entries with 'failed' status and republishes to KV.",
            cost: "Free — no API calls.",
            force: false,
            confirm: true,
            args: vec![],
        },
        CommandSpec {
            id: "contentst status",
            label: "Contentst status",
            description: "Show account info + per-movie Contentst encode status.",
            group: "Contentst",
            why: "You want to see which movies have Contentst in-browser encodes and what state they're in.",
            effects: "Shows Contentst account usage plus the encode status of every movie (from cached local state).",
            cost: "Free — served from local state, no API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "contentst sync",
            label: "Contentst sync",
            description: "Fetch file list, auto-link movies, refresh statuses, push to KV.",
            group: "Contentst",
            why: "You want to check all Contentst encodes for updates, auto-link new files to movies, and refresh statuses.",
            effects: "Fetches the file list, auto-links movies to matching encodes, refreshes statuses, and publishes to KV.",
            cost: "Fast and lightweight via Contentst API.",
            force: true,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "contentst upload",
            label: "Contentst upload",
            description: "Queue a remote upload to Contentst. Multi-version movies use the smallest file <= 15 GB.",
            group: "Contentst",
            why: "You want a movie or episode to be watchable in the browser on Contentst (supports multi-audio).",
            effects: "Queues a remote upload. Contentst fetches the file from your worker and encodes it for fast CDN streaming with multi-audio preserved.",
            cost: "Free remote upload API call. Capped at 15 GB file size.",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie or Episode",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "contentst link",
            label: "Contentst link",
            description: "Link a movie to an existing Contentst file code.",
            group: "Contentst",
            why: "You have a file code from the Contentst dashboard and want to attach it to a movie manually.",
            effects: "Links the movie to the given file code so the site can play it via Contentst. Status is refreshed on the next sync.",
            cost: "Free to set — no API call.",
            force: false,
            confirm: false,
            args: vec![
                CommandArgSpec {
                    key: "target",
                    label: "Movie",
                    placeholder: "Movie ID or title",
                    required: true,
                },
                CommandArgSpec {
                    key: "file_code",
                    label: "File code",
                    placeholder: "e.g. e5927ab12eff",
                    required: true,
                },
            ],
        },
        CommandSpec {
            id: "contentst unlink",
            label: "Contentst unlink",
            description: "Remove the Contentst link for a movie.",
            group: "Contentst",
            why: "A movie is linked to the wrong Contentst encode, or you want to remove its Contentst player button.",
            effects: "Removes the Contentst entry for the movie and publishes the change to the live site.",
            cost: "Free.",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "contentst publish",
            label: "Contentst republish",
            description: "Re-push the cached Contentst status to the live site (no API calls).",
            group: "Contentst",
            why: "You deployed a new binary or the live site shows a stale Contentst status.",
            effects: "Loads the persisted contentst.json state and publishes it to Cloudflare KV.",
            cost: "Free — zero API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "contentst mark-ready",
            label: "Contentst mark ready",
            description: "Force-mark Contentst entries as ready (no API calls). Leave Movie empty to mark ALL.",
            group: "Contentst",
            why: "You verified a Contentst encode works but the site still shows it as encoding.",
            effects: "Force-marks the movie's entries as ready so the Contentst player button appears.",
            cost: "Free — no API calls.",
            force: false,
            confirm: true,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie (optional)",
                placeholder: "Movie ID or title — empty = all",
                required: false,
            }],
        },
        CommandSpec {
            id: "contentst remove-failed",
            label: "Contentst remove failed",
            description: "Prune failed Contentst entries so they can be re-queued.",
            group: "Contentst",
            why: "Clear failed entries that failed during download/encode on Contentst.",
            effects: "Removes all entries with 'failed' status and republishes to KV.",
            cost: "Free — no API calls.",
            force: false,
            confirm: true,
            args: vec![],
        },
        CommandSpec {
            id: "subtitles status",
            label: "Subtitle redundancy status",
            description: "Show coverage stats for subtitles across the Hugging Face bucket.",
            group: "Subtitles",
            why: "Check which streams have multi-language subtitles backed up.",
            effects: "Summarizes subtitle counts and storage bytes in HF.",
            cost: "Free — served from local state, no API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "subtitles sync",
            label: "Subtitle sync",
            description: "Extract WebVTT tracks from Vidara and back them up to the HF bucket.",
            group: "Subtitles",
            why: "Ensure all streams have their subtitles backed up.",
            effects: "Queries the Vidara stream API and stores VTT files in the Hugging Face bucket.",
            cost: "Spends Vidara API calls.",
            force: false,
            confirm: false,
            args: vec![
                CommandArgSpec {
                    key: "target",
                    label: "Stream or movie title (optional)",
                    placeholder: "Leave empty for all",
                    required: false,
                },
            ],
        },
        CommandSpec {
            id: "vidmoly status",
            label: "Vidmoly status (legacy)",
            description: "Show account info + per-movie encode status.",
            group: "Vidmoly",
            why: "You want to see which movies have in-browser encodes and what state they're in.",
            effects: "Shows vidmoly account usage plus the encode status of every movie (from cached local state).",
            cost: "Free — served from local state, no API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "vidmoly sync",
            label: "Vidmoly sync (legacy)",
            description: "Fetch file list, auto-link movies, refresh statuses, push to KV.",
            group: "Vidmoly",
            why: "You want to check all encodes for updates, auto-link new files to movies, and refresh statuses.",
            effects: "Fetches the file list (cached), auto-links movies to matching encodes, refreshes stale statuses in one batched request, prunes dead entries and publishes to KV.",
            cost: "~1–3 vidmoly API requests when caches are stale, 0 when fresh. Force bypasses cooldowns and spends more (50/day limit).",
            force: true,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "vidmoly upload",
            label: "Vidmoly upload (legacy)",
            description: "Queue a remote upload to vidmoly (spends 1 API request). Multi-version movies use the SMALLEST file.",
            group: "Vidmoly",
            why: "You want a movie to be watchable in the browser — vidmoly downloads it from your worker and encodes it.",
            effects: "Queues a remote upload. Vidmoly fetches the movie from your worker and encodes it — typically hours to days. Movies with multiple versions automatically upload the smallest file, so the encode finishes faster.",
            cost: "Spends 1 API request (50/day).",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "vidmoly link",
            label: "Vidmoly link (legacy)",
            description: "Link a movie to an existing vidmoly file code.",
            group: "Vidmoly",
            why: "You have a file code from the vidmoly dashboard and want to attach it to a movie manually (e.g. the auto-link matched the wrong encode).",
            effects: "Links the movie to the given file code so the site can play it. Status is refreshed on the next sync.",
            cost: "Free to set — no API call.",
            force: false,
            confirm: false,
            args: vec![
                CommandArgSpec {
                    key: "target",
                    label: "Movie",
                    placeholder: "Movie ID or title",
                    required: true,
                },
                CommandArgSpec {
                    key: "file_code",
                    label: "File code",
                    placeholder: "e.g. a1b2c3d4e5f6",
                    required: true,
                },
            ],
        },
        CommandSpec {
            id: "vidmoly unlink",
            label: "Vidmoly unlink (legacy)",
            description: "Remove the vidmoly link for a movie.",
            group: "Vidmoly",
            why: "A movie is linked to the wrong encode, or you want to remove its Watch-in-Browser button.",
            effects: "Removes the vidmoly entry for the movie and publishes the change to the live site.",
            cost: "Free.",
            force: false,
            confirm: false,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie",
                placeholder: "Movie ID or title",
                required: true,
            }],
        },
        CommandSpec {
            id: "vidmoly publish",
            label: "Vidmoly republish (legacy)",
            description: "Re-push the cached vidmoly status to the live site (no API calls).",
            group: "Vidmoly",
            why: "You deployed a new binary or the live site shows a stale 'Watch in browser' status — this re-syncs the live site from the cached local state.",
            effects: "Loads the persisted vidmoly.json state and publishes it to Cloudflare KV. Statuses themselves only change via vidmoly sync/refresh.",
            cost: "Free — zero vidmoly API calls.",
            force: false,
            confirm: false,
            args: vec![],
        },
        CommandSpec {
            id: "vidmoly mark-ready",
            label: "Vidmoly mark ready (legacy)",
            description: "Force-mark entries as ready (no API calls). Leave Movie empty to mark ALL entries.",
            group: "Vidmoly",
            why: "You verified an encode works on the vidmoly dashboard but the site still shows it as encoding.",
            effects: "Force-marks the movie's entries as ready so the Watch-in-Browser button appears. With no movie, marks EVERY entry ready and publishes to KV.",
            cost: "Free — no API calls.",
            force: false,
            confirm: true,
            args: vec![CommandArgSpec {
                key: "target",
                label: "Movie (optional)",
                placeholder: "Movie ID or title — empty = all",
                required: false,
            }],
        },
    ]
}

/// Validate a RunRequest against the catalog; returns an error message on failure.
fn run_request_error(req: &RunRequest) -> Option<String> {
    let id = req.full_id();
    let spec = command_catalog().into_iter().find(|s| s.id == id)?;
    for a in &spec.args {
        if !a.required {
            continue;
        }
        let present = match a.key {
            "target" => req.target.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false),
            "file_code" => req.file_code.as_deref().map(|c| !c.trim().is_empty()).unwrap_or(false),
            "url" => req.url.as_deref().map(|u| !u.trim().is_empty()).unwrap_or(false),
            _ => true,
        };
        if !present {
            return Some(format!("{} requires '{}'", id, a.label));
        }
    }
    None
}

#[derive(Debug, Serialize)]
pub struct RunAccepted {
    pub started: bool,
    pub command: String,
}

#[derive(Debug, Serialize)]
pub struct LogResponse {
    pub lines: Vec<log::LogLine>,
    pub next: u64,
}

#[derive(Debug, Serialize)]
pub struct StatusResponse {
    pub version: &'static str,
    pub auth_required: bool,
    pub google_auth: bool,
    pub authed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hf_token_set: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hf_bucket: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmdb_configured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ffprobe_present: Option<bool>,
    pub ui_built: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<ManifestSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync: Option<SyncState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overrides_count: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct ManifestSummary {
    pub generated_at: String,
    pub total_movies: usize,
    pub total_shows: usize,
    pub total_episodes: usize,
    pub total_size: u64,
}

#[derive(Debug, Serialize)]
pub struct MoviesResponse {
    pub movies: Vec<MovieView>,
    pub manifest_generated_at: Option<String>,
}

/// `noMerge` is camelCase on purpose — the admin UI reads it as-is.
#[allow(non_snake_case)]
#[derive(Debug, Serialize)]
pub struct MovieView {
    #[serde(flatten)]
    pub movie: Movie,
    pub overridden: bool,
    pub hidden: bool,
    /// From the override: whether this movie is flagged no-merge (split).
    #[serde(default)]
    pub noMerge: bool,
}

/// CamelCase fields are intentional — MoviePatch mirrors the admin UI's
/// JSON payloads (and MovieView's flatten of Movie).
#[allow(non_snake_case)]
#[derive(Debug, Deserialize)]
pub struct MoviePatch {
    pub title: Option<String>,
    pub year: Option<u32>,
    pub tmdbId: Option<u32>,
    pub overview: Option<String>,
    pub genres: Option<Vec<String>>,
    pub rating: Option<f64>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub badges: Option<Vec<String>>,
    pub trailer: Option<String>,
    pub contentRating: Option<String>,
    pub hidden: Option<bool>,
    pub noMerge: Option<bool>,
    pub versions: Option<std::collections::HashMap<String, overrides::VersionOverride>>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbSearchQuery {
    pub q: String,
    pub year: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct TmdbSearchHit {
    pub id: u32,
    pub title: String,
    pub year: Option<u32>,
    pub overview: String,
    pub poster: Option<String>,
    pub rating: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct RematchRequest {
    pub movie_id: String,
    pub tmdb_id: u32,
}

#[derive(Debug, Serialize)]
pub struct RematchResponse {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Deserialize)]
pub struct AssignTrailerRequest {
    pub movie_id: String,
    pub trailer: String,
}

#[derive(Debug, Serialize)]
pub struct TrailersResponse {
    pub movies: Vec<TrailerStatus>,
    pub available: Vec<String>,
    pub overrides: std::collections::HashMap<String, Option<String>>,
}

#[derive(Debug, Serialize)]
pub struct TrailerStatus {
    pub id: String,
    pub title: String,
    pub current: Option<String>,
    pub expected: String,
}

#[derive(Debug, Deserialize)]
pub struct VersionEditRequest {
    pub stream: String,
    pub label: Option<String>,
    pub hidden: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct VidmolyOverview {
    pub account: Option<VidmolyAccountView>,
    pub movies: Vec<VidmolyMovieView>,
    #[serde(default)]
    pub shows: Vec<VidmolyShowView>,
    pub updated_at: Option<String>,
    pub quota: Option<VidmolyQuotaView>,
    /// True when VIDMOLY_API_KEY is set on the server. Independent of the
    /// account cache — the cache can be empty (budget exhausted / not synced
    /// yet) even though the key is configured.
    pub configured: bool,
}

#[derive(Debug, Serialize)]
pub struct VidmolyQuotaView {
    pub limit: u32,
    pub used_today: u32,
    pub remaining_today: i64,
    pub date: String,
    pub exhausted: bool,
    /// True when the reading is stale (old date / old age) — vidmoly only
    /// reports the real counters in 429-exhausted responses, so between
    /// daily resets the recorded numbers can be from yesterday. When stale,
    /// "exhausted" is meaningless and a probe call is allowed.
    pub stale: bool,
}

#[derive(Debug, Serialize)]
pub struct VidmolyAccountView {
    pub login: String,
    pub email: String,
    pub storage_used: u64,
    pub storage_left: u64,
    pub files: usize,
    /// True when `storage_used` is our own estimate (sum of source file sizes
    /// mirrored to vidmoly) rather than vidmoly's reported number. Vidmoly's
    /// `account/info` storage figures are unreliable (it reported ~113 MB for
    /// an account holding dozens of multi-GB films), so we prefer our data.
    pub storage_estimated: bool,
}

#[allow(non_snake_case)]
#[derive(Debug, Serialize)]
pub struct VidmolyMovieView {
    pub id: String,
    pub title: String,
    pub year: u32,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub tmdbPosterUrl: Option<String>,
    pub tmdbBackdropUrl: Option<String>,
    pub fileSize: u64,
    pub versions: Vec<VidmolyVersionView>,
}

#[allow(non_snake_case)]
#[derive(Debug, Serialize)]
pub struct VidmolyShowView {
    pub id: String,
    pub title: String,
    pub firstAirYear: u32,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub tmdbPosterUrl: Option<String>,
    pub tmdbBackdropUrl: Option<String>,
    pub seasons: Vec<VidmolySeasonView>,
}

#[allow(non_snake_case)]
#[derive(Debug, Serialize)]
pub struct VidmolySeasonView {
    pub seasonNumber: u32,
    pub episodes: Vec<VidmolyEpisodeView>,
}

#[allow(non_snake_case)]
#[derive(Debug, Serialize)]
pub struct VidmolyEpisodeView {
    pub id: String,
    pub episodeNumber: u32,
    pub seasonNumber: u32,
    pub title: String,
    pub stream: String,
    pub resolution: String,
    pub fileSize: u64,
    pub vidmoly: Option<vidmoly::VidmolyEntry>,
    pub versions: Vec<VidmolyVersionView>,
}

#[allow(non_snake_case)]
#[derive(Debug, Serialize)]
pub struct VidmolyVersionView {
    pub id: String,
    pub label: String,
    pub resolution: String,
    pub stream: String,
    pub fileSize: u64,
    pub vidmoly: Option<vidmoly::VidmolyEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VidmolyUploadRequest {
    #[serde(alias = "movie_id")]
    pub movie_id: String,
    /// Optional version stream path. Defaults to the movie's primary stream.
    #[serde(default, alias = "version_stream")]
    pub version_stream: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VidmolyLinkRequest {
    #[serde(alias = "movie_id")]
    pub movie_id: String,
    #[serde(alias = "file_code")]
    pub file_code: String,
    #[serde(default, alias = "version_stream")]
    pub version_stream: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VidmolyUnlinkRequest {
    #[serde(alias = "movie_id")]
    pub movie_id: String,
    #[serde(default, alias = "version_stream")]
    pub version_stream: Option<String>,
}

// ---------------------------------------------------------------------------
// Server entry point
// ---------------------------------------------------------------------------

pub async fn run(host: &str, port: u16, _ui_dir_override: Option<String>) -> Result<()> {
    log::reset();
    log::emit_line(format!(
        "tenbit admin server starting (v{})",
        env!("CARGO_PKG_VERSION")
    ));

    let token = std::env::var("TENBIT_ADMIN_TOKEN").ok();
    let google = GoogleAuth::from_env();

    let sessions = load_sessions();
    if !sessions.is_empty() {
        log::emit_line(format!(
            "Auth: {} persisted session(s) restored",
            sessions.len()
        ));
    }
    let state = AppState {
        sync: Arc::new(Mutex::new(SyncState::default())),
        token,
        google,
        sessions: Arc::new(Mutex::new(sessions)),
        pending_states: Arc::new(Mutex::new(std::collections::HashMap::new())),
    };

    let ui_built = AdminAssets::get("index.html").is_some();
    log::emit_line(format!("Serving admin UI from embedded assets (built: {})", ui_built));

    // Periodic background provider sync (every 30 mins, and after 15s on boot)
    tokio::spawn(async {
        tokio::time::sleep(tokio::time::Duration::from_secs(15)).await;
        loop {
            if std::env::var("VIDARA_API_KEY").is_ok() {
                if let Err(e) = crate::vidara::sync(false).await {
                    log::emit_line(format!("~ Periodic Vidara sync skipped/failed: {}", e));
                }
            }
            tokio::time::sleep(tokio::time::Duration::from_secs(1800)).await;
        }
    });

    // Auth: these routes are public (needed to start the login flow).
    // status is public too so the UI can show the right login screen.
    let public_api = Router::new()
        .route("/status", get(status_handler))
        .route("/auth/login", get(google_login_handler))
        .route("/auth/callback", get(google_callback_handler))
        .route("/auth/logout", post(google_logout_handler))
        .with_state(state.clone());

    // Note: axum can't have a `{*id}` catch-all followed by more segments,
    // so all `/movies/*` routes (detail, patch, delete, split, versions) are
    // handled by `movies_router` which dispatches on method + path suffix.
    let protected_api = Router::new()
        .route("/logs", get(logs_handler))
        .route("/run", post(run_handler))
        .route("/commands", get(commands_handler))
        .route("/movies", get(movies_handler))
        .route("/movies/{*rest}", axum::routing::any(movies_router))
        .route("/shows", get(shows_handler))
        .route("/shows/{*rest}", axum::routing::any(shows_router))
        .route("/tmdb/search", get(tmdb_search_handler))
        .route("/tmdb/search-tv", get(tmdb_search_tv_handler))
        .route("/tmdb/rematch", post(tmdb_rematch_handler))
        .route("/tmdb/rematch-tv", post(tmdb_rematch_tv_handler))
        .route("/analyze", post(analyze_handler))
        .route("/trailers", get(trailers_handler))
        .route("/trailers/assign", post(trailers_assign_handler))
        .route("/publish", post(publish_handler))
        .route("/vidmoly", get(vidmoly_overview_handler))
        .route("/vidmoly/summary", get(vidmoly_summary_handler))
        .route("/vidmoly/upload", post(vidmoly_upload_handler))
        .route("/vidmoly/bulk-upload", post(vidmoly_bulk_upload_handler))
        .route("/vidmoly/refresh", post(vidmoly_refresh_handler))
        .route("/vidmoly/mark-ready", post(vidmoly_mark_ready_handler))
        .route("/vidmoly/link", post(vidmoly_link_handler))
        .route("/vidmoly/unlink", post(vidmoly_unlink_handler))
        .route("/vidmoly/remove-failed", post(vidmoly_remove_failed_handler))
        .route("/vidara", get(vidara_overview_handler))
        .route("/vidara/summary", get(vidara_summary_handler))
        .route("/vidara/upload", post(vidara_upload_handler))
        .route("/vidara/bulk-upload", post(vidara_bulk_upload_handler))
        .route("/vidara/refresh", post(vidara_refresh_handler))
        .route("/vidara/mark-ready", post(vidara_mark_ready_handler))
        .route("/vidara/link", post(vidara_link_handler))
        .route("/vidara/unlink", post(vidara_unlink_handler))
        .route("/vidara/remove-failed", post(vidara_remove_failed_handler))
        .route("/contentst", get(contentst_overview_handler))
        .route("/contentst/summary", get(contentst_summary_handler))
        .route("/contentst/upload", post(contentst_upload_handler))
        .route("/contentst/bulk-upload", post(contentst_bulk_upload_handler))
        .route("/contentst/refresh", post(contentst_refresh_handler))
        .route("/contentst/mark-ready", post(contentst_mark_ready_handler))
        .route("/contentst/link", post(contentst_link_handler))
        .route("/contentst/unlink", post(contentst_unlink_handler))
        .route("/contentst/remove-failed", post(contentst_remove_failed_handler))
        .route("/subtitles/overview", get(subtitles_overview_handler))
        .route("/subtitles/sync", post(subtitles_sync_handler))
        .route("/subtitles/progress", get(subtitles_progress_handler))
        .route("/actions/dispatch-ingest", post(actions_dispatch_ingest_handler))
        .route("/actions/dispatch-subtitles", post(actions_dispatch_subtitles_handler))
        .route("/actions/runs", get(actions_runs_handler))
        .route("/actions/runs/{id}/jobs", get(actions_run_jobs_handler))
        .route("/actions/runs/{id}/cancel", post(actions_run_cancel_handler))
        .route("/actions/runs/{id}/logs", get(actions_run_logs_handler))
        .route("/actions/ingest-progress", get(actions_ingest_progress_handler))
        .route("/cookies/youtube", get(cookies_youtube_get_handler))
        .route("/cookies/youtube", post(cookies_youtube_save_handler))
        .route("/actions/probe-url", post(actions_probe_url_handler))
        .route("/ingest/probe-url", post(actions_probe_url_handler))
        .route("/acquire/health", get(acquire_health_handler))
        .route("/acquire/search", get(acquire_search_handler))
        .route("/acquire/resolve", get(acquire_resolve_handler))
        .with_state(state.clone());

    // Protect the API only if some auth method is configured.
    let auth_enabled = state.token.is_some() || state.google.is_some();
    let protected_api = if auth_enabled {
        protected_api.layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ))
    } else {
        protected_api
    };

    let api = public_api
        .merge(protected_api)
        // Never let Cloudflare (or any proxy/browser) cache API responses.
        // The admin tunnel sits behind a Cloudflare zone whose cache rules
        // were serving 4-hour-old JSON (the stale-poster bug: a rematch
        // updated the server but the edge kept answering with the old movie).
        // API data must always be fetched fresh from the server.
        .layer(axum::middleware::from_fn(no_store_middleware));

    // Static UI: serve embedded assets with SPA fallback to index.html
    let app = Router::new()
        .nest("/api", api)
        .fallback(serve_embedded_ui)
        .layer(axum::middleware::from_fn(security_headers_middleware));

    let addr = format!("{}:{}", host, port);
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .with_context(|| format!("Failed to bind {addr}"))?;

    log::emit_line(format!("Listening on http://{addr}"));
    if let Some(g) = &state.google {
        log::emit_line(format!(
            "Auth: Google login enabled (redirect: {})",
            g.redirect_uri
        ));
    } else if state.token.is_some() {
        log::emit_line("Auth: bearer token required (TENBIT_ADMIN_TOKEN set)".to_string());
    } else {
        log::emit_line("Auth: none (set TENBIT_ADMIN_TOKEN or GOOGLE_CLIENT_ID to protect the API)".to_string());
    }
    log::emit_line("Ready.".to_string());

    axum::serve(listener, app)
        .await
        .context("Server terminated")?;
    Ok(())
}

fn cache_control_for_path(path: &str, is_fallback_html: bool) -> &'static str {
    if is_fallback_html || path.ends_with(".html") || path == "index.html" {
        "no-cache, no-store, must-revalidate"
    } else {
        "public, max-age=31536000, immutable"
    }
}

/// Serve a file from the admin UI (checks on-disk dist first, then embedded fallback).
/// Falls back to `index.html` for any path without a matching asset (SPA routing).
async fn serve_embedded_ui(req: axum::extract::Request) -> Response {
    let path = req.uri().path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    // 1. Optional explicit override via TENBIT_DIST_DIR environment variable
    if let Ok(custom_dir) = std::env::var("TENBIT_DIST_DIR") {
        let p = std::path::Path::new(&custom_dir).join(path);
        let (target, is_fallback) = if p.is_file() {
            (Some(p), false)
        } else {
            let index_p = std::path::Path::new(&custom_dir).join("index.html");
            if index_p.is_file() { (Some(index_p), true) } else { (None, false) }
        };
        if let Some(file_path) = target {
            if let Ok(bytes) = std::fs::read(&file_path) {
                let mime = mime_for_path(if is_fallback { "index.html" } else { path });
                let cc = cache_control_for_path(path, is_fallback);
                return (
                    [
                        (header::CONTENT_TYPE, mime),
                        (header::CACHE_CONTROL, cc),
                    ],
                    bytes,
                ).into_response();
            }
        }
    }

    // 2. Embedded asset (primary source of truth for production binary)
    let (asset, is_fallback) = if let Some(file) = AdminAssets::get(path) {
        (Some(file), false)
    } else if let Some(file) = AdminAssets::get("index.html") {
        (Some(file), true)
    } else {
        (None, false)
    };
    if let Some(file) = asset {
        let mime = mime_for_path(if is_fallback { "index.html" } else { path });
        let cc = cache_control_for_path(path, is_fallback);
        let body = file.data.into_owned();
        return (
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, cc),
            ],
            body,
        ).into_response();
    }

    // 3. Local dev fallback (checks on-disk dist folder if embedded assets were not compiled)
    for base in &["../tenbit-admin/dist", "./dist", "dist"] {
        let p = std::path::Path::new(base).join(path);
        let (target, is_fallback) = if p.is_file() {
            (Some(p), false)
        } else {
            let index_p = std::path::Path::new(base).join("index.html");
            if index_p.is_file() { (Some(index_p), true) } else { (None, false) }
        };
        if let Some(file_path) = target {
            if let Ok(bytes) = std::fs::read(&file_path) {
                let mime = mime_for_path(if is_fallback { "index.html" } else { path });
                let cc = cache_control_for_path(path, is_fallback);
                return (
                    [
                        (header::CONTENT_TYPE, mime),
                        (header::CACHE_CONTROL, cc),
                    ],
                    bytes,
                ).into_response();
            }
        }
    }

    let msg = ui_not_built_html();
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache, no-store, must-revalidate"),
        ],
        msg,
    ).into_response()
}

fn mime_for_path(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

fn ui_not_built_html() -> String {
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Tenbit Admin</title>\n<style>body{font-family:system-ui;background:#0c0a09;color:#f0ede8;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}\n.card{text-align:center;padding:40px;border:1px solid rgba(200,148,92,.2);border-radius:20px;background:rgba(200,148,92,.04)}\nh1{color:#c8945c;margin-top:0}code{background:rgba(255,255,255,.06);padding:2px 8px;border-radius:6px}</style></head>\n<body><div class=\"card\"><h1>Tenbit Admin</h1>\n<p>The admin UI is not built yet — rebuild it and recompile:</p>\n<p><code>cd apps/tenbit-admin && npm install && npm run build</code></p>\n</div></body></html>".to_string()
}

// ---------------------------------------------------------------------------
// No-store middleware: force every /api/* response to bypass caches.
// ---------------------------------------------------------------------------

async fn no_store_middleware(req: axum::extract::Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store, max-age=0"),
    );
    resp
}

/// Attach standard security headers to every response served by the admin server.
/// Prevents MIME-confusion attacks, disables referrer leaks, blocks clickjacking,
/// and enforces a strict Content Security Policy with self-hosted fonts.
async fn security_headers_middleware(req: axum::extract::Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        axum::http::HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        axum::http::HeaderValue::from_static("SAMEORIGIN"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        axum::http::HeaderValue::from_static(
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://image.tmdb.org; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self';",
        ),
    );
    resp
}

// Auth middleware
// ---------------------------------------------------------------------------

async fn auth_middleware(
    State(state): State<AppState>,
    req: axum::extract::Request,
    next: Next,
) -> Response {
    if is_authed(&state, req.headers()).await {
        next.run(req).await
    } else {
        (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "unauthorized" }))).into_response()
    }
}

/// Is this request authenticated? Either a valid bearer token (TENBIT_ADMIN_TOKEN)
/// or a valid Google session cookie.
async fn is_authed(state: &AppState, headers: &axum::http::HeaderMap) -> bool {
    // No auth configured → everything is allowed.
    if state.token.is_none() && state.google.is_none() {
        return true;
    }

    // Bearer token path
    if let Some(expected) = &state.token {
        let provided = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(|t| t.to_string());
        if provided.as_deref() == Some(expected.as_str()) {
            return true;
        }
    }

    // Google session cookie path
    if state.google.is_some() {
        if let Some(sid) = session_cookie_value(headers) {
            let sessions = state.sessions.lock().await;
            if let Some(s) = sessions.get(&sid) {
                if s.expires_at > chrono::Utc::now() {
                    return true;
                }
            }
        }
    }

    false
}

/// Read the `tenbit_session` cookie value from a request, if present.
fn session_cookie_value(headers: &axum::http::HeaderMap) -> Option<String> {
    let cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in cookie.split(';') {
        let part = part.trim();
        if let Some((k, v)) = part.split_once('=') {
            if k.trim() == "tenbit_session" {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async fn status_handler(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
) -> impl IntoResponse {
    let authed = is_authed(&state, &headers).await;

    if authed {
        let manifest = load_manifest().ok();
        let overrides = Overrides::load().unwrap_or_default();
        let sync = state.sync.lock().await.clone();

        Json(StatusResponse {
            version: env!("CARGO_PKG_VERSION"),
            auth_required: state.token.is_some() || state.google.is_some(),
            google_auth: state.google.is_some(),
            authed: true,
            hf_token_set: Some(std::env::var("HF_TOKEN").is_ok()),
            hf_bucket: std::env::var("HF_BUCKET").ok(),
            tmdb_configured: Some(std::env::var("TMDB_API_KEY").is_ok()),
            ffprobe_present: Some(ffprobe_present()),
            ui_built: AdminAssets::get("index.html").is_some(),
            manifest: manifest.as_ref().map(|m| ManifestSummary {
                generated_at: m.generated_at.clone(),
                total_movies: m.total_movies,
                total_shows: m.total_shows,
                total_episodes: m.total_episodes,
                total_size: m.total_size,
            }),
            sync: Some(sync),
            overrides_count: Some(overrides.movies.len() + overrides.shows.len()),
        })
    } else {
        Json(StatusResponse {
            version: env!("CARGO_PKG_VERSION"),
            auth_required: state.token.is_some() || state.google.is_some(),
            google_auth: state.google.is_some(),
            authed: false,
            hf_token_set: None,
            hf_bucket: None,
            tmdb_configured: None,
            ffprobe_present: None,
            ui_built: AdminAssets::get("index.html").is_some(),
            manifest: None,
            sync: None,
            overrides_count: None,
        })
    }
}

async fn logs_handler(Query(q): Query<std::collections::HashMap<String, String>>) -> impl IntoResponse {
    let after = q.get("after").and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let lines = log::lines_after(after);
    let next = log::latest_seq();
    Json(LogResponse { lines, next })
}

/// GET /api/commands — the catalog of runnable CLI commands for the admin UI.
async fn commands_handler() -> Response {
    Json(command_catalog()).into_response()
}

async fn run_handler(
    State(state): State<AppState>,
    Json(req): Json<RunRequest>,
) -> Response {
    // Whitelist commands against the catalog — never pass user input to a shell.
    if let Some(err) = run_request_error(&req) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    let mut sync = state.sync.lock().await;
    if sync.running {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "a command is already running" })),
        )
            .into_response();
    }

    let command = req.full_id();

    *sync = SyncState {
        running: true,
        command: Some(command.clone()),
        started_at: Some(Utc::now().to_rfc3339()),
        finished_at: None,
        last_ok: None,
    };
    drop(sync);

    let command_for_task = command.clone();
    let state_for_task = state.clone();
    tokio::spawn(async move {
        let args = build_args(&req);
        log::emit_line(format!(
            "▶ Running `tenbit {}`",
            args.join(" ")
        ));
        let result = spawn_and_stream(&state_for_task, &command_for_task, &args).await;
        log::emit_line(if result {
            "[OK] Command finished OK".to_string()
        } else {
            "[ERROR] Command finished with errors".to_string()
        });

        let mut sync = state_for_task.sync.lock().await;
        sync.running = false;
        sync.finished_at = Some(Utc::now().to_rfc3339());
        sync.last_ok = Some(result);
    });

    Json(RunAccepted {
        started: true,
        command,
    })
    .into_response()
}

/// Build the argv for `tenbit <...>` from a validated RunRequest.
fn build_args(req: &RunRequest) -> Vec<String> {
    // trailer fetch has a dedicated shape: trailer-fetch <url> --movie <target>
    if req.command == "trailer" && req.sub.as_deref() == Some("fetch") {
        let mut args = vec!["trailer-fetch".to_string()];
        if let Some(u) = &req.url {
            if !u.trim().is_empty() {
                args.push(u.trim().to_string());
            }
        }
        if let Some(t) = &req.target {
            if !t.trim().is_empty() {
                args.push("--movie".to_string());
                args.push(t.trim().to_string());
            }
        }
        return args;
    }

    let mut args = vec![req.command.clone()];
    if let Some(s) = &req.sub {
        if !s.is_empty() {
            args.push(s.clone());
        }
    }
    if let Some(t) = &req.target {
        if !t.trim().is_empty() {
            args.push(t.trim().to_string());
        }
    }
    if let Some(c) = &req.file_code {
        if !c.trim().is_empty() {
            args.push(c.trim().to_string());
        }
    }
    if req.force {
        args.push("--force".to_string());
    }
    args
}

/// Spawn `tenbit <args>` as a child process and stream its stdout + stderr
/// into the log bus line by line. Returns true if the exit status was success.
async fn spawn_and_stream(_state: &AppState, _command: &str, args: &[String]) -> bool {
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            log::emit_line(format!("✗ Cannot find own binary: {e}"));
            return false;
        }
    };

    let mut child = match tokio::process::Command::new(&exe)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            log::emit_line(format!("✗ Failed to spawn `tenbit {}`: {e}", args.join(" ")));
            return false;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let mut tasks = Vec::new();
    if let Some(out) = stdout {
        tasks.push(tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                log::emit_line(clean_line(&line));
            }
        }));
    }
    if let Some(err) = stderr {
        tasks.push(tokio::spawn(async move {
            let mut reader = BufReader::new(err).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                log::emit_line(clean_line(&line));
            }
        }));
    }

    let status = child.wait().await;
    for t in tasks {
        let _ = t.await;
    }

    match status {
        Ok(s) => s.success(),
        Err(e) => {
            log::emit_line(format!("✗ Command failed to run: {e}"));
            false
        }
    }
}

/// Progress bars use \r and ANSI codes — strip to plain text for the UI.
fn clean_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            continue;
        }
        if c == '\u{1b}' {
            // consume until 'm' (ANSI color sequence) or other terminator
            while let Some(&n) = chars.peek() {
                chars.next();
                if n == 'm' || n == 'K' || n == 'A' || n == 'B' || n == 'J' {
                    break;
                }
            }
            continue;
        }
        out.push(c);
    }
    out.trim().to_string()
}

// ---------------------------------------------------------------------------
// Movies + overrides
// ---------------------------------------------------------------------------

fn load_manifest() -> Result<Manifest> {
    for p in &["/opt/tenbit/manifest.json", "manifest.json", "state/manifest.json"] {
        if std::path::Path::new(p).exists() {
            return manifest::read_manifest(p);
        }
    }
    manifest::read_manifest("manifest.json")
}

/// POST /api/publish — rebuild the manifest from disk + current overrides and
/// push it to Cloudflare KV **synchronously**, so the admin UI can confirm
/// "the live site is updated" right away (no sync needed).
///
/// This is the same work the background `spawn_kv_publish` does after every
/// metadata edit — exposed as a route so the user can (a) see it succeed or
/// fail, and (b) republish manually whenever they want.
async fn publish_handler() -> Response {
    match rebuild_and_push_kv().await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}

/// Rebuild the manifest from disk + current overrides and publish it to
/// Cloudflare KV so the live site reflects admin edits instantly — no sync
/// needed. Runs the same merge + override pipeline as sync, so a re-match
/// (e.g. setting the same title/TMDb id on two duplicates) merges them into
/// one movie immediately, without waiting for the next full sync.
///
/// `generated_at` is bumped so clients that poll on it detect the change.
async fn rebuild_and_push_kv() -> Result<(), anyhow::Error> {
    let mut manifest = load_manifest()?;
    let overrides = Overrides::load().unwrap_or_default();

    // 1. Apply movie overrides and merges
    let movies = std::mem::take(&mut manifest.movies);
    manifest.movies = crate::scanner::apply_merges_and_overrides(movies, &overrides);
    manifest.total_movies = manifest.movies.len();

    // 2. Apply TV show overrides and drop hidden shows from the catalog
    crate::overrides::apply_post_merge_shows(&mut manifest.shows, &overrides);
    manifest.total_shows = manifest.shows.len();
    manifest.total_episodes = manifest
        .shows
        .iter()
        .map(|s| s.seasons.iter().map(|sn| sn.episodes.len()).sum::<usize>())
        .sum();

    let total_movie_size: u64 = manifest
        .movies
        .iter()
        .flat_map(|m| m.versions.iter().map(|v| v.fileSize))
        .sum();
    let total_show_size: u64 = manifest
        .shows
        .iter()
        .flat_map(|s| s.seasons.iter().flat_map(|sn| sn.episodes.iter().flat_map(|e| e.versions.iter().map(|v| v.fileSize))))
        .sum();
    manifest.total_size = total_movie_size + total_show_size;
    manifest.generated_at = Utc::now().to_rfc3339();

    // Save manifest to disk so server, admin, and sync stay in sync
    let _ = manifest::write_manifest(&manifest, "manifest.json");

    // Push to Cloudflare KV (live site updated instantly)
    crate::scanner::push_to_kv(&manifest).await?;

    // Mirror into D1 (source of truth)
    match crate::d1::push_manifest_to_d1(&manifest).await {
        Ok(stats) => {
            log::emit_line(format!(
                "✓ Manifest written to D1 ({} changed, {} skipped)",
                stats.changed + stats.shows_changed,
                stats.skipped + stats.shows_skipped
            ));
        }
        Err(e) => log::emit_line(format!("~ D1 write skipped: {}", e)),
    }

    // Mirror the shared state files to bucket and git
    if let Err(e) = crate::state_backup::push_state_to_bucket().await {
        log::emit_line(format!("~ State upload skipped: {}", e));
    }
    if let Err(e) = crate::state_backup::git_backup().await {
        log::emit_line(format!("~ Git backup skipped: {}", e));
    }
    Ok(())
}

/// Fire-and-forget publish: rebuild + push to KV in the background and log
/// the outcome. Never fails the mutation that triggered it — if KV env vars
/// are missing (e.g. local dev) it just logs and moves on.
fn spawn_kv_publish() {
    tokio::spawn(async {
        match rebuild_and_push_kv().await {
            Ok(()) => log::emit_line("✓ Published metadata to KV (live site updated)".to_string()),
            Err(e) => log::emit_line(format!("~ KV publish skipped: {}", e)),
        }
    });
}

/// Merge a partial patch into the overrides store for a movie id.
fn apply_patch(movie_id: &str, patch: MoviePatch) -> Result<Overrides> {
    let mut overrides = Overrides::load()?;
    let entry = overrides.movies.entry(movie_id.to_string()).or_default();

    if let Some(v) = patch.title {
        entry.title = Some(v);
    }
    if let Some(v) = patch.year {
        entry.year = Some(v);
    }
    if let Some(v) = patch.tmdbId {
        entry.tmdbId = Some(v);
    }
    if let Some(v) = patch.overview {
        entry.overview = Some(v);
    }
    if let Some(v) = patch.genres {
        entry.genres = Some(v);
    }
    if let Some(v) = patch.rating {
        entry.rating = Some(v);
    }
    // Empty string means "clear the override so the auto/TMDb value wins".
    if let Some(v) = patch.poster {
        entry.poster = if v.is_empty() { None } else { Some(v) };
    }
    if let Some(v) = patch.backdrop {
        entry.backdrop = if v.is_empty() { None } else { Some(v) };
    }
    if let Some(v) = patch.badges {
        entry.badges = Some(v);
    }
    if let Some(v) = patch.trailer {
        entry.trailer = Some(v);
    }
    if let Some(v) = patch.contentRating {
        entry.contentRating = if v.is_empty() { None } else { Some(v) };
    }
    if let Some(v) = patch.hidden {
        entry.hidden = Some(v);
    }
    if let Some(v) = patch.noMerge {
        entry.noMerge = Some(v);
    }
    if let Some(v) = patch.versions {
        for (stream, vov) in v {
            let ve = entry.versions.entry(stream).or_default();
            if let Some(label) = vov.label {
                ve.label = Some(label);
            }
            if let Some(h) = vov.hidden {
                ve.hidden = Some(h);
            }
        }
    }

    overrides.save()?;
    Ok(overrides)
}

async fn movies_handler() -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "manifest.json not found — run a sync first" })),
            )
                .into_response()
        }
    };
    let overrides = Overrides::load().unwrap_or_default();

    // Run the same merge + override pipeline as sync/publish so the admin
    // library reflects re-matches instantly (e.g. two duplicates renamed to
    // the same title merge into one entry without waiting for a sync).
    let movies = crate::scanner::apply_merges_and_overrides(manifest.movies, &overrides);

    let views: Vec<MovieView> = movies
        .iter()
        .map(|m| {
            let ov = overrides::resolve_override(&overrides, m);
            let hidden = ov.and_then(|o| o.hidden).unwrap_or(false);
            let no_merge = ov.and_then(|o| o.noMerge).unwrap_or(false);
            MovieView {
                movie: overrides::effective_movie(m, ov),
                overridden: ov.is_some(),
                hidden,
                noMerge: no_merge,
            }
        })
        .collect();

    Json(MoviesResponse {
        movies: views,
        manifest_generated_at: Some(manifest.generated_at),
    })
    .into_response()
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize)]
pub struct TvShowView {
    #[serde(flatten)]
    pub show: crate::manifest::TvShow,
    pub overridden: bool,
    pub hidden: bool,
}

#[derive(Debug, Serialize)]
pub struct ShowsResponse {
    pub shows: Vec<TvShowView>,
    pub total: usize,
    pub manifest_generated_at: Option<String>,
}

async fn shows_handler() -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "manifest.json not found — run a sync first" })),
            )
                .into_response()
        }
    };
    let overrides = Overrides::load().unwrap_or_default();

    let views: Vec<TvShowView> = manifest
        .shows
        .iter()
        .map(|s| {
            let ov = overrides::resolve_show_override(&overrides, s);
            let hidden = ov.and_then(|o| o.hidden).unwrap_or(false);
            TvShowView {
                show: overrides::effective_show(s, ov),
                overridden: ov.is_some(),
                hidden,
            }
        })
        .collect();

    let total = views.len();
    Json(ShowsResponse {
        shows: views,
        total,
        manifest_generated_at: Some(manifest.generated_at),
    })
    .into_response()
}

async fn shows_router(
    AxPath(rest): AxPath<Vec<String>>,
    method: axum::http::Method,
    State(_state): State<AppState>,
    body: axum::body::Bytes,
) -> Response {
    let show_id = rest.join("/");
    match method {
        axum::http::Method::GET => show_get(&show_id).await,
        axum::http::Method::PUT => match serde_json::from_slice::<crate::overrides::ShowOverride>(&body) {
            Ok(patch) => show_patch(&show_id, patch).await,
            Err(e) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("Invalid show patch JSON: {e}") })),
            )
                .into_response(),
        },
        axum::http::Method::DELETE => {
            let delete_storage = match serde_json::from_slice::<serde_json::Value>(&body) {
                Ok(v) => v.get("deleteStorage").and_then(|b| b.as_bool()).unwrap_or(true),
                Err(_) => true,
            };
            show_delete(&show_id, delete_storage).await
        }
        _ => (
            StatusCode::METHOD_NOT_ALLOWED,
            Json(serde_json::json!({ "error": "Method not allowed on /api/shows/*" })),
        )
            .into_response(),
    }
}

async fn show_get(show_id: &str) -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "manifest.json not found — run a sync first" })),
            )
                .into_response()
        }
    };
    let overrides = Overrides::load().unwrap_or_default();

    let id_clean = show_id.trim().to_lowercase();
    let raw = manifest.shows.iter().find(|s| {
        s.id.to_lowercase() == id_clean || s.title.to_lowercase() == id_clean
    });

    match raw {
        Some(s) => {
            let ov = overrides::resolve_show_override(&overrides, s);
            let hidden = ov.and_then(|o| o.hidden).unwrap_or(false);
            let view = TvShowView {
                show: overrides::effective_show(s, ov),
                overridden: ov.is_some(),
                hidden,
            };
            Json(serde_json::json!({ "show": view })).into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("TV show '{}' not found", show_id) })),
        )
            .into_response(),
    }
}

async fn show_patch(show_id: &str, patch: crate::overrides::ShowOverride) -> Response {
    let mut overrides = match Overrides::load() {
        Ok(o) => o,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    let entry = overrides.shows.entry(show_id.to_string()).or_default();
    if let Some(t) = patch.title { entry.title = Some(t); }
    if let Some(y) = patch.firstAirYear { entry.firstAirYear = Some(y); }
    if let Some(t) = patch.tmdbId { entry.tmdbId = Some(t); }
    if let Some(o) = patch.overview { entry.overview = Some(o); }
    if let Some(g) = patch.genres { entry.genres = Some(g); }
    if let Some(r) = patch.rating { entry.rating = Some(r); }
    if let Some(p) = patch.poster {
        entry.poster = if p.is_empty() { None } else { Some(p) };
    }
    if let Some(b) = patch.backdrop {
        entry.backdrop = if b.is_empty() { None } else { Some(b) };
    }
    if let Some(b) = patch.badges { entry.badges = Some(b); }
    if let Some(tr) = patch.trailer { entry.trailer = Some(tr); }
    if let Some(cr) = patch.contentRating { entry.contentRating = if cr.is_empty() { None } else { Some(cr) }; }
    if let Some(h) = patch.hidden { entry.hidden = Some(h); }

    if let Err(e) = overrides.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_kv_publish();
    Json(serde_json::json!({ "ok": true, "showId": show_id })).into_response()
}

async fn show_delete(show_id: &str, delete_storage: bool) -> Response {
    match crate::remover::remove_show(show_id, delete_storage).await {
        Ok(res) => Json(serde_json::to_value(res).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

/// Unified handler for `/api/movies/{*rest}`.
///
/// The movie id is a file path (may contain slashes). We split on the last
/// segment: `/split` and `/versions` are sub-actions; otherwise the whole
/// rest (minus trailing slash) is the movie id. Method decides the operation.
async fn movies_router(
    AxPath(rest): AxPath<Vec<String>>,
    method: axum::http::Method,
    State(_state): State<AppState>,
    body: axum::body::Bytes,
) -> Response {
    // Reconstruct the full rest path
    let full = rest.join("/");

    // Detect sub-actions by trailing segment
    let (movie_id, action) = if let Some(stripped) = full.strip_suffix("/split") {
        (stripped.to_string(), "split")
    } else if let Some(stripped) = full.strip_suffix("/versions") {
        (stripped.to_string(), "versions")
    } else {
        (full.clone(), "")
    };

    match (method.as_str(), action) {
        ("GET", "") => movie_get(&movie_id),
        ("PUT", "") => {
            let patch: MoviePatch = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(_) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!({ "error": "invalid JSON body" })),
                    )
                        .into_response()
                }
            };
            movie_patch(&movie_id, patch).await
        }
        ("DELETE", "") => {
            let delete_storage = match serde_json::from_slice::<serde_json::Value>(&body) {
                Ok(v) => v.get("deleteStorage").and_then(|b| b.as_bool()).unwrap_or(true),
                Err(_) => true,
            };
            movie_delete(&movie_id, delete_storage).await
        }
        ("POST", "split") => movie_split(&movie_id).await,
        ("POST", "versions") => {
            let req: VersionEditRequest = match serde_json::from_slice(&body) {
                Ok(r) => r,
                Err(_) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!({ "error": "invalid JSON body" })),
                    )
                        .into_response()
                }
            };
            version_edit(&movie_id, req).await
        }
        _ => (
            StatusCode::METHOD_NOT_ALLOWED,
            Json(serde_json::json!({ "error": "method not allowed" })),
        )
            .into_response(),
    }
}

fn movie_get(movie_id: &str) -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest" })),
            )
                .into_response()
        }
    };
    let overrides = Overrides::load().unwrap_or_default();

    // Same merge + override pipeline as the library list + publish, so a
    // re-match that merges two entries is reflected in the detail view too
    // (the merged movie keeps one of the ids; find it after merging).
    let movies = crate::scanner::apply_merges_and_overrides(manifest.movies, &overrides);
    let movie = movies.iter().find(|m| m.id == movie_id);
    let movie = match movie {
        Some(m) => m,
        None => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": format!("movie '{movie_id}' not found") })),
            )
                .into_response()
        }
    };
    let ov = overrides::resolve_override(&overrides, movie);
    let hidden = ov.and_then(|o| o.hidden).unwrap_or(false);
    let no_merge = ov.and_then(|o| o.noMerge).unwrap_or(false);
    Json(MovieView {
        movie: overrides::effective_movie(movie, ov),
        overridden: ov.is_some(),
        hidden,
        noMerge: no_merge,
    })
    .into_response()
}

async fn movie_patch(movie_id: &str, patch: MoviePatch) -> Response {
    match apply_patch(movie_id, patch) {
        Ok(_) => {
            spawn_kv_publish();
            Json(serde_json::json!({ "ok": true, "movieId": movie_id })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn movie_delete(movie_id: &str, delete_storage: bool) -> Response {
    match crate::remover::remove_movie(movie_id, delete_storage).await {
        Ok(res) => Json(serde_json::to_value(res).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn movie_split(movie_id: &str) -> Response {
    let mut overrides = match Overrides::load() {
        Ok(o) => o,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    let entry = overrides.movies.entry(movie_id.to_string()).or_default();
    entry.noMerge = Some(true);
    if let Err(e) = overrides.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_kv_publish();
    log::emit_line(format!(
        "~ Split (noMerge) for \"{}\" is saved — it takes effect on the next sync (merging is a sync-time operation).",
        movie_id
    ));
    Json(serde_json::json!({ "ok": true, "movieId": movie_id, "noMerge": true })).into_response()
}

async fn version_edit(movie_id: &str, req: VersionEditRequest) -> Response {
    let mut overrides = match Overrides::load() {
        Ok(o) => o,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    let entry = overrides.movies.entry(movie_id.to_string()).or_default();
    let ve = entry.versions.entry(req.stream.clone()).or_default();
    if let Some(label) = req.label {
        ve.label = Some(label);
    }
    if let Some(h) = req.hidden {
        ve.hidden = Some(h);
    }
    if let Err(e) = overrides.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_kv_publish();
    Json(serde_json::json!({ "ok": true, "movieId": movie_id, "stream": req.stream })).into_response()
}

// ---------------------------------------------------------------------------
// TMDb
// ---------------------------------------------------------------------------

async fn tmdb_search_handler(Query(q): Query<TmdbSearchQuery>) -> Response {
    let key = match std::env::var("TMDB_API_KEY") {
        Ok(k) => k,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "TMDB_API_KEY not set" })),
            )
                .into_response()
        }
    };
    let client = match TmdbClient::new(&key) {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    // A pure-numeric query is a TMDb ID — fetch that film directly instead of
    // running a text search, so you can search by TMDb title # (e.g.
    // "859987") to grab the exact movie you want.
    if let Ok(tmdb_id) = q.q.trim().parse::<u32>() {
        match client.get_movie_details(tmdb_id).await {
            Ok(d) => {
                let hits = vec![TmdbSearchHit {
                    id: d.id,
                    title: d.title,
                    year: crate::tmdb::TmdbClient::extract_year(&d.release_date),
                    overview: d.overview,
                    poster: d
                        .poster_path
                        .as_ref()
                        .map(|p| TmdbClient::poster_url(p, "w342")),
                    rating: d.vote_average,
                }];
                return Json(serde_json::json!({ "results": hits })).into_response();
            }
            Err(e) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({
                        "error": format!("No TMDb movie with ID {tmdb_id}: {e}")
                    })),
                )
                    .into_response();
            }
        }
    }
    match client.search_movie(&q.q, q.year).await {
        Ok(results) => {
            let hits: Vec<TmdbSearchHit> = results
                .into_iter()
                .take(10)
                .map(|r| TmdbSearchHit {
                    id: r.id,
                    title: r.title,
                    year: crate::tmdb::TmdbClient::extract_year(&r.release_date),
                    overview: r.overview,
                    poster: r
                        .poster_path
                        .as_ref()
                        .map(|p| TmdbClient::poster_url(p, "w342")),
                    rating: r.vote_average,
                })
                .collect();
            Json(serde_json::json!({ "results": hits })).into_response()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn tmdb_rematch_handler(Json(req): Json<RematchRequest>) -> Response {
    let key = match std::env::var("TMDB_API_KEY") {
        Ok(k) => k,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "TMDB_API_KEY not set" })),
            )
                .into_response()
        }
    };
    let client = match TmdbClient::new(&key) {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    let details = match client.get_movie_details(req.tmdb_id).await {
        Ok(d) => d,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(RematchResponse {
                    ok: false,
                    message: format!("TMDb lookup failed: {e}"),
                }),
            )
                .into_response()
        }
    };

    let mut overrides = match Overrides::load() {
        Ok(o) => o,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(RematchResponse {
                    ok: false,
                    message: e.to_string(),
                }),
            )
                .into_response()
        }
    };
    let entry = overrides.movies.entry(req.movie_id.clone()).or_default();
    entry.tmdbId = Some(details.id);
    entry.title = Some(details.title.clone());
    entry.overview = Some(details.overview.clone());
    entry.genres = Some(details.genres.iter().map(|g| g.name.clone()).collect());
    entry.rating = details.vote_average;
    entry.year = TmdbClient::extract_year(&details.release_date);
    if let Some(p) = &details.poster_path {
        entry.poster = Some(TmdbClient::poster_url(p, "w500"));
    }
    if let Some(b) = &details.backdrop_path {
        entry.backdrop = Some(TmdbClient::backdrop_url(b, "w1280"));
    }
    entry.contentRating = details.content_rating();

    if let Err(e) = overrides.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(RematchResponse {
                ok: false,
                message: e.to_string(),
            }),
        )
            .into_response();
    }
    spawn_kv_publish();

    Json(RematchResponse {
        ok: true,
        message: format!("Re-matched to {} (TMDb #{})", details.title, details.id),
    })
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct RematchTvRequest {
    pub show_id: String,
    pub tmdb_id: u32,
}

async fn tmdb_search_tv_handler(Query(q): Query<TmdbSearchQuery>) -> Response {
    let key = match std::env::var("TMDB_API_KEY") {
        Ok(k) => k,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "TMDB_API_KEY not set" })),
            )
                .into_response()
        }
    };
    let client = match TmdbClient::new(&key) {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    if let Ok(tmdb_id) = q.q.trim().parse::<u32>() {
        match client.get_tv_show_details(tmdb_id).await {
            Ok(d) => {
                let hits = vec![TmdbSearchHit {
                    id: d.id,
                    title: d.name,
                    year: crate::tmdb::TmdbClient::extract_year(&d.first_air_date),
                    overview: d.overview,
                    poster: d
                        .poster_path
                        .as_ref()
                        .map(|p| TmdbClient::poster_url(p, "w342")),
                    rating: d.vote_average,
                }];
                return Json(serde_json::json!({ "results": hits })).into_response();
            }
            Err(e) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({
                        "error": format!("No TMDb TV show with ID {tmdb_id}: {e}")
                    })),
                )
                    .into_response();
            }
        }
    }
    match client.search_tv_show(&q.q, q.year).await {
        Ok(results) => {
            let hits: Vec<TmdbSearchHit> = results
                .into_iter()
                .take(10)
                .map(|r| TmdbSearchHit {
                    id: r.id,
                    title: r.name,
                    year: crate::tmdb::TmdbClient::extract_year(&r.first_air_date),
                    overview: r.overview,
                    poster: r
                        .poster_path
                        .as_ref()
                        .map(|p| TmdbClient::poster_url(p, "w342")),
                    rating: r.vote_average,
                })
                .collect();
            Json(serde_json::json!({ "results": hits })).into_response()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn tmdb_rematch_tv_handler(Json(req): Json<RematchTvRequest>) -> Response {
    let key = match std::env::var("TMDB_API_KEY") {
        Ok(k) => k,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "TMDB_API_KEY not set" })),
            )
                .into_response()
        }
    };
    let client = match TmdbClient::new(&key) {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    let details = match client.get_tv_show_details(req.tmdb_id).await {
        Ok(d) => d,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(RematchResponse {
                    ok: false,
                    message: format!("TMDb TV lookup failed: {e}"),
                }),
            )
                .into_response()
        }
    };

    let mut overrides = match Overrides::load() {
        Ok(o) => o,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(RematchResponse {
                    ok: false,
                    message: e.to_string(),
                }),
            )
                .into_response()
        }
    };
    let entry = overrides.shows.entry(req.show_id.clone()).or_default();
    entry.tmdbId = Some(details.id);
    entry.title = Some(details.name.clone());
    entry.overview = Some(details.overview.clone());
    entry.genres = Some(details.genres.iter().map(|g| g.name.clone()).collect());
    entry.rating = details.vote_average;
    entry.firstAirYear = TmdbClient::extract_year(&details.first_air_date);
    if let Some(p) = &details.poster_path {
        entry.poster = Some(TmdbClient::poster_url(p, "w500"));
    }
    if let Some(b) = &details.backdrop_path {
        entry.backdrop = Some(TmdbClient::backdrop_url(b, "w1280"));
    }
    entry.contentRating = details.content_rating();

    if let Err(e) = overrides.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(RematchResponse {
                ok: false,
                message: e.to_string(),
            }),
        )
            .into_response();
    }
    spawn_kv_publish();
    Json(RematchResponse {
        ok: true,
        message: format!("Re-matched to {} (TMDb #{})", details.name, details.id),
    })
    .into_response()
}

// ---------------------------------------------------------------------------
// Filename analyzer
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct AnalyzeRequest {
    /// Video filename to analyze
    pub filename: String,
    /// File size in bytes (optional — improves bitrate estimate)
    #[serde(default)]
    pub size: Option<u64>,
    /// Duration in seconds (optional — improves bitrate estimate)
    #[serde(default)]
    pub duration: Option<u64>,
    /// Skip the Gemini AI pass (rules only)
    #[serde(default)]
    pub no_ai: bool,
}

/// POST /api/analyze — guess a video's quality from its filename, size and
/// duration. Rule-based by default; optionally enhanced by Gemini when
/// GEMINI_API_KEY is set. Returns the full `AnalyzeResult` JSON.
async fn analyze_handler(Json(req): Json<AnalyzeRequest>) -> Response {
    let filename = req.filename.trim().to_string();
    if filename.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "missing 'filename'" })),
        )
            .into_response();
    }
    match crate::analyze::analyze(&filename, req.size, req.duration, req.no_ai).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// Trailers
// ---------------------------------------------------------------------------

async fn trailers_handler() -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest" })),
            )
                .into_response()
        }
    };
    let overrides = Overrides::load().unwrap_or_default();

    // List trailer files from the bucket (if token present)
    let available = list_bucket_trailers().await.unwrap_or_default();

    let mut override_trailers: std::collections::HashMap<String, Option<String>> = manifest
        .movies
        .iter()
        .map(|m| {
            let t = overrides::resolve_override(&overrides, m)
                .and_then(|o| o.trailer.clone());
            (m.id.clone(), t)
        })
        .collect();

    for s in &manifest.shows {
        let t = overrides.shows.get(&s.id).and_then(|o| o.trailer.clone());
        override_trailers.insert(s.id.clone(), t);
    }

    let mut movies: Vec<TrailerStatus> = manifest
        .movies
        .iter()
        .map(|m| TrailerStatus {
            id: m.id.clone(),
            title: m.title.clone(),
            current: m.trailer.clone(),
            expected: format!("trailers/{}.mp4", crate::hf::slugify(&m.title)),
        })
        .collect();

    for s in &manifest.shows {
        movies.push(TrailerStatus {
            id: s.id.clone(),
            title: s.title.clone(),
            current: s.trailer.clone(),
            expected: format!("trailers/{}.mp4", crate::hf::slugify(&s.title)),
        });
    }

    Json(TrailersResponse {
        movies,
        available,
        overrides: override_trailers,
    })
    .into_response()
}

async fn trailers_assign_handler(Json(req): Json<AssignTrailerRequest>) -> Response {
    let mut overrides = match Overrides::load() {
        Ok(o) => o,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    let manifest = load_manifest().unwrap_or_default();
    let is_show = manifest.shows.iter().any(|s| s.id == req.movie_id);
    if is_show {
        let entry = overrides.shows.entry(req.movie_id.clone()).or_default();
        entry.trailer = Some(req.trailer.clone());
    } else {
        let entry = overrides.movies.entry(req.movie_id.clone()).or_default();
        entry.trailer = Some(req.trailer.clone());
    }
    if let Err(e) = overrides.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_kv_publish();
    Json(serde_json::json!({ "ok": true, "movieId": req.movie_id, "trailer": req.trailer })).into_response()
}

async fn list_bucket_trailers() -> Result<Vec<String>> {
    let token = std::env::var("HF_TOKEN").context("HF_TOKEN not set")?;
    let bucket = std::env::var("HF_BUCKET").unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string());
    let client = crate::hf::HfClient::new(&token, &bucket)?;
    let files = client.list_files().await?;
    Ok(crate::hf::list_trailer_files(&files))
}

// ---------------------------------------------------------------------------
// Vidmoly (in-browser encodes)
// ---------------------------------------------------------------------------

/// Rebuild the vidmoly overview for the admin UI.
fn build_vidmoly_overview(state: &vidmoly::VidmolyState) -> Result<VidmolyOverview> {
    let manifest = load_manifest()?;
    let movies = manifest
        .movies
        .iter()
        .map(|m| {
            let versions = m
                .versions
                .iter()
                .map(|v| VidmolyVersionView {
                    id: v.id.clone(),
                    label: v.label.clone(),
                    resolution: v.resolution.clone(),
                    stream: v.stream.clone(),
                    fileSize: v.fileSize,
                    vidmoly: state.entry_for(&v.stream).cloned(),
                })
                .collect();
            VidmolyMovieView {
                id: m.id.clone(),
                title: m.title.clone(),
                year: m.year,
                poster: m.poster.clone(),
                backdrop: m.backdrop.clone(),
                tmdbPosterUrl: m.tmdbPosterUrl.clone(),
                tmdbBackdropUrl: m.tmdbBackdropUrl.clone(),
                fileSize: m.fileSize,
                versions,
            }
        })
        .collect();

    let shows = manifest
        .shows
        .iter()
        .map(|s| {
            let seasons = s
                .seasons
                .iter()
                .map(|sn| {
                    let episodes = sn
                        .episodes
                        .iter()
                        .map(|ep| {
                            let versions = ep
                                .versions
                                .iter()
                                .map(|v| VidmolyVersionView {
                                    id: v.id.clone(),
                                    label: v.label.clone(),
                                    resolution: v.resolution.clone(),
                                    stream: v.stream.clone(),
                                    fileSize: v.fileSize,
                                    vidmoly: state.entry_for(&v.stream).cloned(),
                                })
                                .collect();
                            VidmolyEpisodeView {
                                id: ep.id.clone(),
                                episodeNumber: ep.episodeNumber,
                                seasonNumber: ep.seasonNumber,
                                title: ep.title.clone(),
                                stream: ep.stream.clone(),
                                resolution: ep.resolution.clone(),
                                fileSize: ep.fileSize,
                                vidmoly: state.entry_for(&ep.stream).cloned(),
                                versions,
                            }
                        })
                        .collect();
                    VidmolySeasonView {
                        seasonNumber: sn.seasonNumber,
                        episodes,
                    }
                })
                .collect();
            VidmolyShowView {
                id: s.id.clone(),
                title: s.title.clone(),
                firstAirYear: s.firstAirYear,
                poster: s.poster.clone(),
                backdrop: s.backdrop.clone(),
                tmdbPosterUrl: s.tmdbPosterUrl.clone(),
                tmdbBackdropUrl: s.tmdbBackdropUrl.clone(),
                seasons,
            }
        })
        .collect();

    // Honest storage estimate: sum the SOURCE file sizes of every stream
    // (version or primary) that has a vidmoly entry. Vidmoly's own
    // `account/info` numbers are unreliable — the API reported ~113 MB used
    // for an account holding dozens of multi-GB films, and `file/list`
    // exposes no sizes — so we compute what we actually mirrored instead of
    // parroting that.
    let mut stream_size: std::collections::HashMap<&str, u64> =
        std::collections::HashMap::new();
    for m in &manifest.movies {
        if !m.stream.is_empty() {
            stream_size.insert(m.stream.as_str(), m.fileSize);
        }
        for v in &m.versions {
            if !v.stream.is_empty() {
                stream_size.insert(v.stream.as_str(), v.fileSize);
            }
        }
    }
    for s in &manifest.shows {
        for sn in &s.seasons {
            for ep in &sn.episodes {
                if !ep.stream.is_empty() {
                    stream_size.insert(ep.stream.as_str(), ep.fileSize);
                }
                for v in &ep.versions {
                    if !v.stream.is_empty() {
                        stream_size.insert(v.stream.as_str(), v.fileSize);
                    }
                }
            }
        }
    }
    let mut storage_used: u64 = 0;
    for stream in state.entries.keys() {
        if let Some(size) = stream_size.get(stream.as_str()) {
            storage_used += size;
        }
    }

    Ok(VidmolyOverview {
        account: state.account_cache.as_ref().map(|c| VidmolyAccountView {
            login: c.account.login.clone(),
            email: c.account.email.clone(),
            storage_used,
            storage_left: c.account.storage_left,
            files: state.files_cache.as_ref().map(|f| f.files.len()).unwrap_or(0),
            storage_estimated: true,
        }),
        movies,
        shows,
        updated_at: state.updated_at.clone(),
        quota: vidmoly::quota_view().map(|(q, stale)| VidmolyQuotaView {
            limit: q.limit,
            used_today: q.used_today,
            remaining_today: q.remaining_today.max(0),
            date: q.date,
            exhausted: vidmoly::quota_exhausted(),
            stale,
        }),
        configured: std::env::var("VIDMOLY_API_KEY")
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
    })
}

fn build_vidara_overview(state: &vidara::VidaraState) -> Result<VidmolyOverview> {
    let manifest = load_manifest()?;
    let movies = manifest
        .movies
        .iter()
        .map(|m| {
            let versions = m
                .versions
                .iter()
                .map(|v| VidmolyVersionView {
                    id: v.id.clone(),
                    label: v.label.clone(),
                    resolution: v.resolution.clone(),
                    stream: v.stream.clone(),
                    fileSize: v.fileSize,
                    vidmoly: state.entry_for(&v.stream).cloned().map(Into::into),
                })
                .collect();
            VidmolyMovieView {
                id: m.id.clone(),
                title: m.title.clone(),
                year: m.year,
                poster: m.poster.clone(),
                backdrop: m.backdrop.clone(),
                tmdbPosterUrl: m.tmdbPosterUrl.clone(),
                tmdbBackdropUrl: m.tmdbBackdropUrl.clone(),
                fileSize: m.fileSize,
                versions,
            }
        })
        .collect();

    let shows = manifest
        .shows
        .iter()
        .map(|s| {
            let seasons = s
                .seasons
                .iter()
                .map(|sn| {
                    let episodes = sn
                        .episodes
                        .iter()
                        .map(|ep| {
                            let versions = ep
                                .versions
                                .iter()
                                .map(|v| VidmolyVersionView {
                                    id: v.id.clone(),
                                    label: v.label.clone(),
                                    resolution: v.resolution.clone(),
                                    stream: v.stream.clone(),
                                    fileSize: v.fileSize,
                                    vidmoly: state.entry_for(&v.stream).cloned().map(Into::into),
                                })
                                .collect();
                            VidmolyEpisodeView {
                                id: ep.id.clone(),
                                episodeNumber: ep.episodeNumber,
                                seasonNumber: ep.seasonNumber,
                                title: ep.title.clone(),
                                stream: ep.stream.clone(),
                                resolution: ep.resolution.clone(),
                                fileSize: ep.fileSize,
                                vidmoly: state.entry_for(&ep.stream).cloned().map(Into::into),
                                versions,
                            }
                        })
                        .collect();
                    VidmolySeasonView {
                        seasonNumber: sn.seasonNumber,
                        episodes,
                    }
                })
                .collect();
            VidmolyShowView {
                id: s.id.clone(),
                title: s.title.clone(),
                firstAirYear: s.firstAirYear,
                poster: s.poster.clone(),
                backdrop: s.backdrop.clone(),
                tmdbPosterUrl: s.tmdbPosterUrl.clone(),
                tmdbBackdropUrl: s.tmdbBackdropUrl.clone(),
                seasons,
            }
        })
        .collect();

    let account = state.account.as_ref().map(|a| {
        let storage_used = match &a.storage_used {
            serde_json::Value::Number(n) => n.as_u64().unwrap_or(0),
            serde_json::Value::String(s) => s.parse::<u64>().unwrap_or(0),
            _ => 0,
        };
        VidmolyAccountView {
            login: a.username.clone(),
            email: a.email.clone(),
            storage_used,
            storage_left: 0,
            files: a.videos_total,
            storage_estimated: false,
        }
    });

    Ok(VidmolyOverview {
        account,
        movies,
        shows,
        updated_at: state.updated_at.clone(),
        quota: None,
        configured: std::env::var("VIDARA_API_KEY").is_ok(),
    })
}

fn build_contentst_overview(state: &contentst::ContentstState) -> Result<VidmolyOverview> {
    let manifest = load_manifest()?;
    let movies = manifest
        .movies
        .iter()
        .map(|m| {
            let versions = m
                .versions
                .iter()
                .map(|v| VidmolyVersionView {
                    id: v.id.clone(),
                    label: v.label.clone(),
                    resolution: v.resolution.clone(),
                    stream: v.stream.clone(),
                    fileSize: v.fileSize,
                    vidmoly: state.entry_for(&v.stream).cloned().map(Into::into),
                })
                .collect();
            VidmolyMovieView {
                id: m.id.clone(),
                title: m.title.clone(),
                year: m.year,
                poster: m.poster.clone(),
                backdrop: m.backdrop.clone(),
                tmdbPosterUrl: m.tmdbPosterUrl.clone(),
                tmdbBackdropUrl: m.tmdbBackdropUrl.clone(),
                fileSize: m.fileSize,
                versions,
            }
        })
        .collect();

    let shows = manifest
        .shows
        .iter()
        .map(|s| {
            let seasons = s
                .seasons
                .iter()
                .map(|sn| {
                    let episodes = sn
                        .episodes
                        .iter()
                        .map(|ep| {
                            let versions = ep
                                .versions
                                .iter()
                                .map(|v| VidmolyVersionView {
                                    id: v.id.clone(),
                                    label: v.label.clone(),
                                    resolution: v.resolution.clone(),
                                    stream: v.stream.clone(),
                                    fileSize: v.fileSize,
                                    vidmoly: state.entry_for(&v.stream).cloned().map(Into::into),
                                })
                                .collect();
                            VidmolyEpisodeView {
                                id: ep.id.clone(),
                                episodeNumber: ep.episodeNumber,
                                seasonNumber: ep.seasonNumber,
                                title: ep.title.clone(),
                                stream: ep.stream.clone(),
                                resolution: ep.resolution.clone(),
                                fileSize: ep.fileSize,
                                vidmoly: state.entry_for(&ep.stream).cloned().map(Into::into),
                                versions,
                            }
                        })
                        .collect();
                    VidmolySeasonView {
                        seasonNumber: sn.seasonNumber,
                        episodes,
                    }
                })
                .collect();
            VidmolyShowView {
                id: s.id.clone(),
                title: s.title.clone(),
                firstAirYear: s.firstAirYear,
                poster: s.poster.clone(),
                backdrop: s.backdrop.clone(),
                tmdbPosterUrl: s.tmdbPosterUrl.clone(),
                tmdbBackdropUrl: s.tmdbBackdropUrl.clone(),
                seasons,
            }
        })
        .collect();

    let account = state.account.as_ref().map(|a| {
        VidmolyAccountView {
            login: a.login.clone(),
            email: a.email.clone(),
            storage_used: a.storage_used,
            storage_left: 0,
            files: a.files_total,
            storage_estimated: false,
        }
    });

    Ok(VidmolyOverview {
        account,
        movies,
        shows,
        updated_at: state.updated_at.clone(),
        quota: None,
        configured: std::env::var("CONTENTST_API_KEY").or_else(|_| std::env::var("CONTENT_ST_API_KEY")).is_ok(),
    })
}

/// Fire-and-forget vidmoly publish: push the vidmoly state to KV so the live
/// site's "Watch in Browser" button appears.
fn spawn_vidmoly_publish() {
    tokio::spawn(async {
        match vidmoly::VidmolyState::load() {
            Ok(state) => match vidmoly::publish_state(&state).await {
                Ok(()) => log::emit_line("✓ Published vidmoly state to KV (live site updated)".to_string()),
                Err(e) => log::emit_line(format!("~ vidmoly publish skipped: {}", e)),
            },
            Err(e) => log::emit_line(format!("~ vidmoly state load failed: {}", e)),
        }
    });
}

/// GET /api/vidmoly/summary — lightweight counts for the admin Dashboard
/// strip (ready / uploading / processing / failed + storage + quota).
///
/// NEVER calls the vidmoly API — everything is from the persisted state +
/// cached account/quota, so the Dashboard can poll this freely.
async fn vidmoly_summary_handler() -> Response {

    let state = vidmoly::VidmolyState::load().unwrap_or_default();
    let mut counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut total = 0usize;
    for e in state.entries.values() {
        total += 1;
        let key = if e.status.is_empty() { "processing" } else { e.status.as_str() };
        *counts.entry(key).or_insert(0) += 1;
    }
    let (quota_remaining, quota_date, quota_exhausted) = vidmoly::quota_view()
        .map(|(q, _)| (q.remaining_today.max(0), q.date, q.remaining_today <= 0))
        .unwrap_or((0, String::new(), false));
    let (storage_used, storage_left) = state
        .account_cache
        .as_ref()
        .map(|c| (c.account.storage_used, c.account.storage_left))
        .unwrap_or((0, 0));
    Json(serde_json::json!({
        "configured": std::env::var("VIDMOLY_API_KEY")
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
        "total": total,
        "ready": counts.get("ready").copied().unwrap_or(0),
        "uploading": counts.get("uploading").copied().unwrap_or(0),
        "processing": counts.get("processing").copied().unwrap_or(0),
        "failed": counts.get("failed").copied().unwrap_or(0),
        "storage_used": storage_used,
        "storage_left": storage_left,
        "quota_remaining": quota_remaining,
        "quota_date": quota_date,
        "quota_exhausted": quota_exhausted,
        "updated_at": state.updated_at.clone(),
    }))
    .into_response()
}

/// GET /api/vidmoly — per-movie vidmoly status + account usage.
///
/// IMPORTANT: this handler is polled by the admin UI every few seconds, so it
/// must NEVER call the vidmoly API — vidmoly enforces a hard 50-requests/day
/// limit and even rejected calls count against it. Everything is served from
/// the persisted state + caches written by `vidmoly sync`/`refresh`.
async fn vidmoly_overview_handler() -> Response {

    let state = vidmoly::VidmolyState::load().unwrap_or_default();
    let overview = match build_vidmoly_overview(&state) {
        Ok(o) => o,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    Json(overview).into_response()
}

/// POST /api/vidmoly/upload — queue a remote upload for a movie version.
async fn vidmoly_upload_handler(Json(req): Json<VidmolyUploadRequest>) -> Response {

    let client = match vidmoly::VidmolyClient::new() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("VIDMOLY_API_KEY not set: {}", e) })),
            )
                .into_response()
        }
    };

    // Uploads are the one call that MUST reach the API — refuse early if the
    // daily budget won't allow it (an exhausted attempt still counts against it).
    if let Err(e) = vidmoly::ensure_quota(1) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }

    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };
    let (title, stream, source_url) = if let Some(movie) = manifest.movies.iter().find(|m| m.id == req.movie_id) {
        let (stream, _size, version_id) = match &req.version_stream {
            Some(ws) if !ws.is_empty() => {
                let vid = movie
                    .versions
                    .iter()
                    .find(|v| &v.stream == ws)
                    .map(|v| v.id.clone());
                (ws.clone(), 0, vid)
            }
            _ => vidmoly::pick_upload_stream(movie),
        };
        let source_url = vidmoly::upload_source_url(movie, version_id.as_deref());
        (movie.title.clone(), stream, source_url)
    } else {
        // Look up episode in shows
        let mut ep_match = None;
        for s in &manifest.shows {
            for sn in &s.seasons {
                for ep in &sn.episodes {
                    if ep.id == req.movie_id || ep.stream == req.movie_id || req.version_stream.as_deref() == Some(&ep.stream) {
                        ep_match = Some((format!("{} S{:02}E{:02}", s.title, sn.seasonNumber, ep.episodeNumber), ep));
                        break;
                    }
                }
            }
        }
        if let Some((ep_title, ep)) = ep_match {
            let stream = req.version_stream.clone().unwrap_or_else(|| ep.stream.clone());
            let source_url = vidmoly::upload_source_url_for_stream(&stream);
            (ep_title, stream, source_url)
        } else {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": format!("media '{}' not found", req.movie_id) })),
            )
                .into_response();
        }
    };

    let file_code = match client.upload_url(&source_url).await {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": format!("vidmoly upload failed: {}", e) })),
            )
                .into_response()
        }
    };

    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();
    state.set(
        stream.clone(),
        vidmoly::VidmolyEntry {
            file_code: file_code.clone(),
            embed_url: vidmoly::embed_url_for(&file_code),
            status: vidmoly::status::UPLOADING.to_string(),
            canplay: false,
            requested_at: Some(chrono::Utc::now().to_rfc3339()),
            updated_at: Some(chrono::Utc::now().to_rfc3339()),
            checked_at: None,
        },
    );
    if let Err(e) = state.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_vidmoly_publish();
    log::emit_line(format!(
        "↑ Queued vidmoly upload for {} ({}) — file code {}",
        title, stream, file_code
    ));

    Json(serde_json::json!({ "ok": true, "movieId": req.movie_id, "stream": stream, "file_code": file_code }))
        .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VidmolyBulkUploadRequest {
    #[serde(default, alias = "show_id")]
    pub show_id: Option<String>,
    #[serde(default, alias = "season_number")]
    pub season_number: Option<u32>,
    #[serde(default)]
    pub items: Option<Vec<VidmolyUploadRequest>>,
}

/// Helper: is this stream already uploaded (ready, processing, or uploading)?
fn is_vidmoly_uploaded(entry: Option<&vidmoly::VidmolyEntry>) -> bool {
    match entry {
        Some(e) => {
            if e.file_code.trim().is_empty() {
                return false;
            }
            match e.status.as_str() {
                vidmoly::status::FAILED => false, // failed previously, eligible for retry
                _ => true, // ready, processing, uploading, or linked
            }
        }
        None => false,
    }
}

/// POST /api/vidmoly/bulk-upload — queue remote uploads in bulk for entire shows, seasons, or lists.
/// Strictly filters to items that have NOT been uploaded yet (skips ready, processing, and uploading items).
async fn vidmoly_bulk_upload_handler(Json(req): Json<VidmolyBulkUploadRequest>) -> Response {

    let client = match vidmoly::VidmolyClient::new() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("VIDMOLY_API_KEY not set: {}", e) })),
            )
                .into_response()
        }
    };

    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();

    // Collect target streams to upload: Vec<(title, stream, source_url)>
    let mut targets: Vec<(String, String, String)> = Vec::new();

    if let Some(show_id) = &req.show_id {
        if let Some(show) = manifest.shows.iter().find(|s| &s.id == show_id) {
            for sn in &show.seasons {
                if let Some(req_sn) = req.season_number {
                    if sn.seasonNumber != req_sn {
                        continue;
                    }
                }
                for ep in &sn.episodes {
                    let entry = state.entry_for(&ep.stream);
                    if !is_vidmoly_uploaded(entry) {
                        let title = format!("{} S{:02}E{:02}", show.title, sn.seasonNumber, ep.episodeNumber);
                        let source_url = vidmoly::upload_source_url_for_stream(&ep.stream);
                        targets.push((title, ep.stream.clone(), source_url));
                    }
                }
            }
        } else {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": format!("show '{}' not found", show_id) })),
            )
                .into_response();
        }
    } else if let Some(items) = &req.items {
        for it in items {
            if let Some(movie) = manifest.movies.iter().find(|m| m.id == it.movie_id) {
                let (stream, _size, version_id) = match &it.version_stream {
                    Some(ws) if !ws.is_empty() => {
                        let vid = movie
                            .versions
                            .iter()
                            .find(|v| &v.stream == ws)
                            .map(|v| v.id.clone());
                        (ws.clone(), 0, vid)
                    }
                    _ => vidmoly::pick_upload_stream(movie),
                };
                let entry = state.entry_for(&stream);
                if !is_vidmoly_uploaded(entry) {
                    let source_url = vidmoly::upload_source_url(movie, version_id.as_deref());
                    targets.push((movie.title.clone(), stream, source_url));
                }
            } else {
                for s in &manifest.shows {
                    for sn in &s.seasons {
                        for ep in &sn.episodes {
                            if ep.id == it.movie_id || ep.stream == it.movie_id || it.version_stream.as_deref() == Some(&ep.stream) {
                                let stream = it.version_stream.clone().unwrap_or_else(|| ep.stream.clone());
                                let entry = state.entry_for(&stream);
                                if !is_vidmoly_uploaded(entry) {
                                    let source_url = vidmoly::upload_source_url_for_stream(&stream);
                                    let title = format!("{} S{:02}E{:02}", s.title, sn.seasonNumber, ep.episodeNumber);
                                    targets.push((title, stream, source_url));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if targets.is_empty() {
        return Json(serde_json::json!({
            "ok": true,
            "queued": 0,
            "message": "All requested episodes/movies are already uploaded or currently processing."
        }))
        .into_response();
    }

    // Check daily quota before proceeding
    if let Err(e) = vidmoly::ensure_quota(targets.len() as i64) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }

    let mut queued_count = 0usize;
    let mut failed_count = 0usize;
    let mut results = Vec::new();
    let total = targets.len();

    for (i, (title, stream, source_url)) in targets.into_iter().enumerate() {
        match client.upload_url(&source_url).await {
            Ok(file_code) => {
                state.set(
                    stream.clone(),
                    vidmoly::VidmolyEntry {
                        file_code: file_code.clone(),
                        embed_url: vidmoly::embed_url_for(&file_code),
                        status: vidmoly::status::UPLOADING.to_string(),
                        canplay: false,
                        requested_at: Some(chrono::Utc::now().to_rfc3339()),
                        updated_at: Some(chrono::Utc::now().to_rfc3339()),
                        checked_at: None,
                    },
                );
                log::emit_line(format!(
                    "↑ Queued vidmoly bulk upload ({}/{}) for {} ({}) — file code {}",
                    i + 1, total, title, stream, file_code
                ));
                results.push(serde_json::json!({
                    "title": title,
                    "stream": stream,
                    "file_code": file_code,
                    "status": "queued"
                }));
                queued_count += 1;
            }
            Err(e) => {
                log::emit_line(format!(
                    "✗ Vidmoly bulk upload failed for {} ({}): {}",
                    title, stream, e
                ));
                results.push(serde_json::json!({
                    "title": title,
                    "stream": stream,
                    "error": e.to_string(),
                    "status": "failed"
                }));
                failed_count += 1;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }

    let _ = state.save();
    spawn_vidmoly_publish();

    Json(serde_json::json!({
        "ok": true,
        "queued": queued_count,
        "failed": failed_count,
        "total": total,
        "results": results
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct VidmolyMarkReadyRequest {
    /// Optional movie id — when omitted, marks ALL entries ready.
    #[serde(default)]
    pub movie_id: Option<String>,
}

/// POST /api/vidmoly/mark-ready — force-mark entries as `ready`.
///
/// This is a **user-confirmed override**: it does NOT call the vidmoly API.
/// With no movie_id, every entry is marked ready; with a movie_id, only that
/// movie's versions. Mirrors `tenbit vidmoly mark-ready`.
async fn vidmoly_mark_ready_handler(Json(req): Json<VidmolyMarkReadyRequest>) -> Response {

    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };
    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();
    let mut marked = 0usize;

    let streams: Vec<String> = match &req.movie_id {
        None => state.entries.keys().cloned().collect(),
        Some(mid) => {
            if let Some(movie) = manifest.movies.iter().find(|m| m.id == *mid) {
                movie
                    .versions
                    .iter()
                    .map(|v| v.stream.clone())
                    .chain(std::iter::once(movie.stream.clone()))
                    .collect()
            } else {
                let mut ep_streams = Vec::new();
                for s in &manifest.shows {
                    if s.id == *mid {
                        for sn in &s.seasons {
                            for ep in &sn.episodes {
                                ep_streams.push(ep.stream.clone());
                                for v in &ep.versions {
                                    ep_streams.push(v.stream.clone());
                                }
                            }
                        }
                    } else {
                        for sn in &s.seasons {
                            for ep in &sn.episodes {
                                if ep.id == *mid || ep.stream == *mid {
                                    ep_streams.push(ep.stream.clone());
                                    for v in &ep.versions {
                                        ep_streams.push(v.stream.clone());
                                    }
                                }
                            }
                        }
                    }
                }
                if ep_streams.is_empty() {
                    return (
                        StatusCode::NOT_FOUND,
                        Json(serde_json::json!({ "error": format!("media '{}' not found", mid) })),
                    )
                        .into_response();
                }
                ep_streams
            }
        }
    };

    for s in streams {
        if let Some(entry) = state.entries.get_mut(&s) {
            if entry.status != vidmoly::status::READY || !entry.canplay {
                entry.status = vidmoly::status::READY.to_string();
                entry.canplay = true;
                entry.updated_at = Some(Utc::now().to_rfc3339());
                entry.checked_at = Some(Utc::now().to_rfc3339());
                marked += 1;
            }
        }
    }

    if let Err(e) = state.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_vidmoly_publish();
    log::emit_line(format!(
        "✓ Marked {} vidmoly entr(ies) as READY (manual override — no API calls)",
        marked
    ));
    Json(serde_json::json!({ "ok": true, "marked": marked })).into_response()
}

/// POST /api/vidmoly/refresh — re-check statuses + auto-link unmatched movies.
/// `?force=1` bypasses cooldowns (spends API requests).
async fn vidmoly_refresh_handler(
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let force = q.get("force").map(|v| v == "1").unwrap_or(false);

    let client = match vidmoly::VidmolyClient::new() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("VIDMOLY_API_KEY not set: {}", e) })),
            )
                .into_response()
        }
    };

    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    // Refresh the account cache FIRST — it self-persists to vidmoly.json, so
    // it must be written before we load `state` (the final state.save() below
    // would otherwise clobber it). Budget-guarded + cached 24h, so this is a
    // no-op most days.
    if let Err(e) = client.account_info_cached().await {
        log::emit_line(format!("~ vidmoly account cache skipped: {}", e));
    }

    // File list — respects cache unless force is requested.
    let files = match client.list_files_cached(force).await {
        Ok(f) => f,
        Err(e) => {
            if vidmoly::quota_exhausted() {
                // Fall back to the cached list so auto-linking still works.
                vidmoly::VidmolyState::load()
                    .unwrap_or_default()
                    .files_cache
                    .map(|c| c.files)
                    .unwrap_or_default()
            } else {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({ "error": format!("vidmoly file list failed: {}", e) })),
                )
                    .into_response();
            }
        }
    };

    // Load state AFTER the cached calls so their self-persisted caches
    // (account + files) survive the final save.
    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();
    let mut linked = 0usize;

    // Reconcile against the REAL file list — phantom uploads (codes that
    // never materialized on vidmoly, e.g. oversized remote uploads) become
    // `failed` instead of miscounted as encoding forever.
    let marked_failed = vidmoly::reconcile_entries(&mut state, &files);
    if marked_failed > 0 {
        log::emit_line(format!(
            "⚠ vidmoly reconcile: marked {} phantom upload(s) as failed (code not on vidmoly)",
            marked_failed
        ));
    }

    // Auto-link unmatched movies to vidmoly files (fuzzy title matching).
    // Gap-fill only: never overwrite an existing link (which may be a manual
    // one from the admin panel or a previous fix) — auto-matching must not
    // re-steal encodes within franchises (e.g. Kantara 2022 vs Chapter 1).
    let matches = vidmoly::match_vidmoly_files(&files, &manifest);
    for (stream, (file_code, _score)) in &matches {
        if state.entry_for(stream).is_some() {
            continue;
        }
        state.set(
            stream.clone(),
            vidmoly::VidmolyEntry {
                file_code: file_code.clone(),
                embed_url: vidmoly::embed_url_for(file_code),
                status: vidmoly::status::PROCESSING.to_string(),
                canplay: false,
                requested_at: Some(chrono::Utc::now().to_rfc3339()),
                updated_at: Some(chrono::Utc::now().to_rfc3339()),
                checked_at: None,
            },
        );
        linked += 1;
    }

    // Refresh stale statuses — one batched request, cooldown-aware
    // (force=true bypasses the cooldown and spends API requests).
    let mut became_ready = 0usize;
    match client.refresh_stale_entries(&mut state, force).await {
        Ok((_probed, ready)) => became_ready = ready,
        Err(e) => {
            log::emit_line(format!(
                "~ vidmoly status refresh skipped: {}",
                e
            ));
        }
    }

    // Prune entries whose file no longer exists in the bucket
    let mut live: std::collections::HashSet<String> = manifest
        .movies
        .iter()
        .flat_map(|m| m.versions.iter().map(|v| v.stream.clone()))
        .chain(manifest.movies.iter().map(|m| m.stream.clone()))
        .collect();
    for s in &manifest.shows {
        for sn in &s.seasons {
            for ep in &sn.episodes {
                live.insert(ep.stream.clone());
                for v in &ep.versions {
                    live.insert(v.stream.clone());
                }
            }
        }
    }
    let pruned = state.prune_missing(&live);
    if let Err(e) = state.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_vidmoly_publish();
    log::emit_line(format!(
        "vidmoly refresh: linked {}, {} newly ready, pruned {}",
        linked, became_ready, pruned
    ));

    Json(serde_json::json!({
        "ok": true,
        "linked": linked,
        "became_ready": became_ready,
        "pruned": pruned,
        "marked_failed": marked_failed,
        "quota": vidmoly::quota_view().map(|(q, stale)| serde_json::json!({
            "limit": q.limit,
            "used_today": q.used_today,
            "remaining_today": q.remaining_today.max(0),
            "date": q.date,
            "exhausted": vidmoly::quota_exhausted(),
            "stale": stale,
        })),
    }))
    .into_response()
}

/// POST /api/vidmoly/link — manually link a movie or episode to an existing file code.
async fn vidmoly_link_handler(Json(req): Json<VidmolyLinkRequest>) -> Response {

    let client = match vidmoly::VidmolyClient::new() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("VIDMOLY_API_KEY not set: {}", e) })),
            )
                .into_response()
        }
    };

    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest" })),
            )
                .into_response()
        }
    };
    let (title, stream) = if let Some(movie) = manifest.movies.iter().find(|m| m.id == req.movie_id) {
        let stream = match &req.version_stream {
            Some(ws) if !ws.is_empty() => ws.clone(),
            _ => movie.stream.clone(),
        };
        (movie.title.clone(), stream)
    } else {
        let mut ep_match = None;
        for s in &manifest.shows {
            for sn in &s.seasons {
                for ep in &sn.episodes {
                    if ep.id == req.movie_id || ep.stream == req.movie_id || req.version_stream.as_deref() == Some(&ep.stream) {
                        ep_match = Some((format!("{} S{:02}E{:02}", s.title, sn.seasonNumber, ep.episodeNumber), ep.stream.clone()));
                        break;
                    }
                }
            }
        }
        if let Some((ep_title, ep_stream)) = ep_match {
            let stream = req.version_stream.clone().unwrap_or(ep_stream);
            (ep_title, stream)
        } else {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": format!("media '{}' not found", req.movie_id) })),
            )
                .into_response();
        }
    };

    let mut entry = vidmoly::VidmolyEntry {
        file_code: req.file_code.clone(),
        embed_url: vidmoly::embed_url_for(&req.file_code),
        status: vidmoly::status::PROCESSING.to_string(),
        canplay: false,
        requested_at: Some(chrono::Utc::now().to_rfc3339()),
        updated_at: Some(chrono::Utc::now().to_rfc3339()),
        checked_at: None,
    };
    // Status probe is optional — skip it when the daily budget is tight.
    if vidmoly::ensure_quota(1).is_ok() {
        let _ = client.refresh_entry(&mut entry).await;
    }

    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();
    state.set(stream.clone(), entry);
    if let Err(e) = state.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_vidmoly_publish();
    log::emit_line(format!(
        "Linked {} to vidmoly file {}",
        title, req.file_code
    ));
    Json(serde_json::json!({ "ok": true, "movieId": req.movie_id, "stream": stream })).into_response()
}

/// POST /api/vidmoly/unlink — remove the vidmoly link for a movie version.
async fn vidmoly_unlink_handler(Json(req): Json<VidmolyUnlinkRequest>) -> Response {

    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();
    let removed = match &req.version_stream {
        Some(ws) if !ws.is_empty() => state.remove_stream(ws),
        _ => state.remove_stream(&req.movie_id),
    };
    if let Err(e) = state.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_vidmoly_publish();
    Json(serde_json::json!({ "ok": true, "removed": removed })).into_response()
}

/// POST /api/vidmoly/remove-failed — drop every entry marked `failed` from the
/// vidmoly state (phantom uploads that never materialized). No API calls made;
/// the cleaned state is published to KV so the live site reflects it.
async fn vidmoly_remove_failed_handler() -> Response {

    let mut state = vidmoly::VidmolyState::load().unwrap_or_default();
    let removed = state.prune_failed();
    if let Err(e) = state.save() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    spawn_vidmoly_publish();
    log::emit_line(format!(
        "✗ Removed {} failed vidmoly entr(y/ies) from the state",
        removed
    ));
    Json(serde_json::json!({ "ok": true, "removed": removed })).into_response()
}

// ---------------------------------------------------------------------------
// Vidara API Handlers
// ---------------------------------------------------------------------------

async fn vidara_overview_handler() -> Response {
    let state = vidara::VidaraState::load().unwrap_or_default();
    let overview = match build_vidara_overview(&state) {
        Ok(o) => o,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };
    Json(overview).into_response()
}

async fn vidara_summary_handler() -> Response {
    let state = vidara::VidaraState::load().unwrap_or_default();
    let mut counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut total = 0usize;
    for e in state.entries.values() {
        total += 1;
        let key = if e.status.is_empty() { "processing" } else { e.status.as_str() };
        *counts.entry(key).or_insert(0) += 1;
    }
    let (storage_used, files) = match &state.account {
        Some(a) => {
            let used = match &a.storage_used {
                serde_json::Value::Number(n) => n.as_u64().unwrap_or(0),
                serde_json::Value::String(s) => s.parse::<u64>().unwrap_or(0),
                _ => 0,
            };
            (used, a.videos_total)
        }
        None => (0, 0),
    };
    Json(serde_json::json!({
        "configured": std::env::var("VIDARA_API_KEY").map(|s| !s.trim().is_empty()).unwrap_or(false),
        "total": total,
        "ready": counts.get("ready").copied().unwrap_or(0),
        "uploading": counts.get("uploading").copied().unwrap_or(0),
        "processing": counts.get("processing").copied().unwrap_or(0),
        "failed": counts.get("failed").copied().unwrap_or(0),
        "storage_used": storage_used,
        "storage_left": 0,
        "files": files,
        "quota_remaining": 9999,
        "quota_date": "",
        "quota_exhausted": false,
        "updated_at": state.updated_at.clone(),
    }))
    .into_response()
}

async fn vidara_upload_handler(Json(req): Json<VidmolyUploadRequest>) -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    let (stream, file_size) = if let Some(movie) = manifest.movies.iter().find(|m| m.id == req.movie_id) {
        match &req.version_stream {
            Some(ws) if !ws.is_empty() => {
                let sz = movie.versions.iter().find(|v| &v.stream == ws).map(|v| v.fileSize).unwrap_or(movie.fileSize);
                (ws.clone(), sz)
            }
            _ => {
                let (st, sz, _) = crate::vidara::pick_upload_stream(movie);
                (st, sz)
            }
        }
    } else {
        let mut ep_stream = None;
        let mut ep_size = 0;
        for s in &manifest.shows {
            for sn in &s.seasons {
                for ep in &sn.episodes {
                    if ep.id == req.movie_id || ep.stream == req.movie_id {
                        ep_stream = Some(ep.stream.clone());
                        ep_size = ep.fileSize;
                        break;
                    }
                }
            }
        }
        let stream = match ep_stream {
            Some(es) => req.version_stream.clone().unwrap_or(es),
            None => req.version_stream.clone().unwrap_or_else(|| req.movie_id.clone()),
        };
        (stream, ep_size)
    };

    if file_size > MAX_ENCODE_FILE_SIZE_BYTES {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!(
                    "File size ({:.2} GB) exceeds 15 GB limit for Vidara upload",
                    file_size as f64 / (1024.0 * 1024.0 * 1024.0)
                )
            })),
        )
            .into_response();
    }

    match vidara::upload_stream(&stream).await {
        Ok(code) => Json(serde_json::json!({
            "ok": true,
            "movieId": req.movie_id,
            "stream": stream,
            "file_code": code,
        }))
        .into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("Vidara upload failed: {}", e) })),
        )
            .into_response(),
    }
}

async fn vidara_bulk_upload_handler(Json(req): Json<VidmolyBulkUploadRequest>) -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    let vidara_state = vidara::VidaraState::load().unwrap_or_default();
    let mut targets: Vec<(String, String, u64)> = Vec::new();

    if let Some(show_id) = &req.show_id {
        if let Some(show) = manifest.shows.iter().find(|s| &s.id == show_id) {
            for sn in &show.seasons {
                if let Some(req_sn) = req.season_number {
                    if sn.seasonNumber != req_sn {
                        continue;
                    }
                }
                for ep in &sn.episodes {
                    targets.push((
                        format!("{} S{:02}E{:02}", show.title, sn.seasonNumber, ep.episodeNumber),
                        ep.stream.clone(),
                        ep.fileSize,
                    ));
                }
            }
        }
    } else if let Some(items) = &req.items {
        for it in items {
            if let Some(m) = manifest.movies.iter().find(|m| m.id == it.movie_id) {
                let (stream, size) = match &it.version_stream {
                    Some(ws) if !ws.is_empty() => {
                        let sz = m.versions.iter().find(|v| &v.stream == ws).map(|v| v.fileSize).unwrap_or(m.fileSize);
                        (ws.clone(), sz)
                    }
                    _ => {
                        let (st, sz, _) = crate::vidara::pick_upload_stream(m);
                        (st, sz)
                    }
                };
                targets.push((m.title.clone(), stream, size));
            } else {
                for s in &manifest.shows {
                    for sn in &s.seasons {
                        for ep in &sn.episodes {
                            if ep.id == it.movie_id || ep.stream == it.movie_id || it.version_stream.as_deref() == Some(&ep.stream) {
                                let stream = it.version_stream.clone().unwrap_or_else(|| ep.stream.clone());
                                let sz = if stream == ep.stream {
                                    ep.fileSize
                                } else {
                                    ep.versions.iter().find(|v| v.stream == stream).map(|v| v.fileSize).unwrap_or(ep.fileSize)
                                };
                                let title = format!("{} S{:02}E{:02}", s.title, sn.seasonNumber, ep.episodeNumber);
                                targets.push((title, stream, sz));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut queued_count = 0;
    let mut failed_count = 0;
    let total = targets.len();
    let mut results = Vec::new();

    let mut valid_targets: Vec<(String, String)> = Vec::new();
    for (title, stream, size) in targets {
        if size > MAX_ENCODE_FILE_SIZE_BYTES {
            log::emit_line(format!("Skipping '{}' ({:.2} GB): exceeds 15 GB limit", title, size as f64 / (1024.0 * 1024.0 * 1024.0)));
            results.push(serde_json::json!({
                "title": title,
                "stream": stream,
                "error": format!("File size ({:.2} GB) exceeds 15 GB limit", size as f64 / (1024.0 * 1024.0 * 1024.0)),
                "ok": false,
            }));
            continue;
        }
        if let Some(e) = vidara_state.entry_for(&stream) {
            if e.status != vidara::status::FAILED && !e.file_code.is_empty() {
                continue;
            }
        }
        valid_targets.push((title, stream));
    }

    if !valid_targets.is_empty() {
        log::emit_line(format!("Batch queueing {} upload(s) to Vidara…", valid_targets.len()));
        let batch_results = vidara::upload_streams_batch(&valid_targets).await;
        for (title, stream, res) in batch_results {
            match res {
                Ok(fc) => {
                    queued_count += 1;
                    results.push(serde_json::json!({ "title": title, "stream": stream, "file_code": fc, "ok": true }));
                }
                Err(e) => {
                    failed_count += 1;
                    log::emit_line(format!("Failed to upload '{}' to Vidara: {}", title, e));
                    results.push(serde_json::json!({ "title": title, "stream": stream, "error": e.to_string(), "ok": false }));
                }
            }
        }
    }

    Json(serde_json::json!({
        "ok": failed_count == 0,
        "queued": queued_count,
        "failed": failed_count,
        "total": total,
        "results": results,
    }))
    .into_response()
}

async fn vidara_refresh_handler(
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let force = q.get("force").map(|v| v == "1").unwrap_or(false);
    log::emit_line(format!("Vidara refresh started (force={})…", force));
    match vidara::sync(force).await {
        Ok(msg) => {
            log::emit_line(format!("✓ Vidara refresh finished: {}", msg));
            Json(serde_json::json!({ "ok": true, "message": msg })).into_response()
        }
        Err(e) => {
            log::emit_line(format!("Vidara refresh failed: {}", e));
            (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": format!("Vidara refresh failed: {}", e) })),
            )
                .into_response()
        }
    }
}

async fn vidara_mark_ready_handler(Json(req): Json<VidmolyMarkReadyRequest>) -> Response {
    let q = req.movie_id.as_deref();
    match vidara::mark_ready(q).await {
        Ok(count) => {
            log::emit_line(format!("✓ Marked {} Vidara entr(ies) as READY", count));
            Json(serde_json::json!({ "ok": true, "became_ready": count })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to mark ready: {}", e) })),
        )
            .into_response(),
    }
}

async fn vidara_link_handler(Json(req): Json<VidmolyLinkRequest>) -> Response {
    match vidara::link_movie(&req.movie_id, &req.file_code, req.version_stream.as_deref()).await {
        Ok(()) => Json(serde_json::json!({ "ok": true, "movieId": req.movie_id, "file_code": req.file_code })).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("Failed to link to Vidara: {}", e) })),
        )
            .into_response(),
    }
}

async fn vidara_unlink_handler(Json(req): Json<VidmolyUploadRequest>) -> Response {
    match vidara::unlink_movie(&req.movie_id, req.version_stream.as_deref()).await {
        Ok(()) => Json(serde_json::json!({ "ok": true, "movieId": req.movie_id })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to unlink: {}", e) })),
        )
            .into_response(),
    }
}

async fn vidara_remove_failed_handler() -> Response {
    match vidara::remove_failed().await {
        Ok(removed) => Json(serde_json::json!({ "ok": true, "removed": removed })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to remove failed entries: {}", e) })),
        )
            .into_response(),
    }
}

async fn contentst_overview_handler() -> Response {
    let state = contentst::ContentstState::load().unwrap_or_default();
    let overview = match build_contentst_overview(&state) {
        Ok(o) => o,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };
    Json(overview).into_response()
}

async fn contentst_summary_handler() -> Response {
    let state = contentst::ContentstState::load().unwrap_or_default();
    let mut counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut total = 0usize;
    for e in state.entries.values() {
        total += 1;
        let key = if e.status.is_empty() { "processing" } else { e.status.as_str() };
        *counts.entry(key).or_insert(0) += 1;
    }
    let (storage_used, files) = match &state.account {
        Some(a) => (a.storage_used, a.files_total),
        None => (0, 0),
    };
    Json(serde_json::json!({
        "configured": std::env::var("CONTENTST_API_KEY").or_else(|_| std::env::var("CONTENT_ST_API_KEY")).map(|s| !s.trim().is_empty()).unwrap_or(false),
        "total": total,
        "ready": counts.get("ready").copied().unwrap_or(0),
        "uploading": counts.get("uploading").copied().unwrap_or(0),
        "processing": counts.get("processing").copied().unwrap_or(0),
        "failed": counts.get("failed").copied().unwrap_or(0),
        "storage_used": storage_used,
        "storage_left": 0,
        "files": files,
        "quota_remaining": 9999,
        "quota_date": "",
        "quota_exhausted": false,
        "updated_at": state.updated_at.clone(),
    }))
    .into_response()
}

async fn contentst_upload_handler(Json(req): Json<VidmolyUploadRequest>) -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    let (stream, file_size) = if let Some(movie) = manifest.movies.iter().find(|m| m.id == req.movie_id) {
        match &req.version_stream {
            Some(ws) if !ws.is_empty() => {
                let sz = movie.versions.iter().find(|v| &v.stream == ws).map(|v| v.fileSize).unwrap_or(movie.fileSize);
                (ws.clone(), sz)
            }
            _ => {
                let (st, sz, _) = crate::vidara::pick_upload_stream(movie);
                (st, sz)
            }
        }
    } else {
        let mut ep_stream = None;
        let mut ep_size = 0;
        for s in &manifest.shows {
            for sn in &s.seasons {
                for ep in &sn.episodes {
                    if ep.id == req.movie_id || ep.stream == req.movie_id {
                        ep_stream = Some(ep.stream.clone());
                        ep_size = ep.fileSize;
                        break;
                    }
                }
            }
        }
        let stream = match ep_stream {
            Some(es) => req.version_stream.clone().unwrap_or(es),
            None => req.version_stream.clone().unwrap_or_else(|| req.movie_id.clone()),
        };
        (stream, ep_size)
    };

    if file_size > MAX_ENCODE_FILE_SIZE_BYTES {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!(
                    "File size ({:.2} GB) exceeds 15 GB limit for Contentst upload",
                    file_size as f64 / (1024.0 * 1024.0 * 1024.0)
                )
            })),
        )
            .into_response();
    }

    match contentst::upload_stream(&stream).await {
        Ok(code) => Json(serde_json::json!({
            "ok": true,
            "movieId": req.movie_id,
            "stream": stream,
            "file_code": code,
        }))
        .into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("Contentst upload failed: {}", e) })),
        )
            .into_response(),
    }
}

async fn contentst_bulk_upload_handler(Json(req): Json<VidmolyBulkUploadRequest>) -> Response {
    let manifest = match load_manifest() {
        Ok(m) => m,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no manifest — run a sync first" })),
            )
                .into_response()
        }
    };

    let contentst_state = contentst::ContentstState::load().unwrap_or_default();
    let mut targets: Vec<(String, String, u64)> = Vec::new();

    if let Some(show_id) = &req.show_id {
        if let Some(show) = manifest.shows.iter().find(|s| &s.id == show_id) {
            for sn in &show.seasons {
                if let Some(req_sn) = req.season_number {
                    if sn.seasonNumber != req_sn {
                        continue;
                    }
                }
                for ep in &sn.episodes {
                    targets.push((
                        format!("{} S{:02}E{:02}", show.title, sn.seasonNumber, ep.episodeNumber),
                        ep.stream.clone(),
                        ep.fileSize,
                    ));
                }
            }
        }
    } else if let Some(items) = &req.items {
        for it in items {
            if let Some(m) = manifest.movies.iter().find(|m| m.id == it.movie_id) {
                let (stream, size) = match &it.version_stream {
                    Some(ws) if !ws.is_empty() => {
                        let sz = m.versions.iter().find(|v| &v.stream == ws).map(|v| v.fileSize).unwrap_or(m.fileSize);
                        (ws.clone(), sz)
                    }
                    _ => {
                        let (st, sz, _) = crate::vidara::pick_upload_stream(m);
                        (st, sz)
                    }
                };
                targets.push((m.title.clone(), stream, size));
            } else {
                for s in &manifest.shows {
                    for sn in &s.seasons {
                        for ep in &sn.episodes {
                            if ep.id == it.movie_id || ep.stream == it.movie_id || it.version_stream.as_deref() == Some(&ep.stream) {
                                let stream = it.version_stream.clone().unwrap_or_else(|| ep.stream.clone());
                                let sz = if stream == ep.stream {
                                    ep.fileSize
                                } else {
                                    ep.versions.iter().find(|v| v.stream == stream).map(|v| v.fileSize).unwrap_or(ep.fileSize)
                                };
                                let title = format!("{} S{:02}E{:02}", s.title, sn.seasonNumber, ep.episodeNumber);
                                targets.push((title, stream, sz));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut queued_count = 0;
    let mut failed_count = 0;
    let total = targets.len();
    let mut results = Vec::new();

    let mut valid_targets: Vec<(String, String)> = Vec::new();
    for (title, stream, size) in targets {
        if size > MAX_ENCODE_FILE_SIZE_BYTES {
            log::emit_line(format!("Skipping '{}' ({:.2} GB): exceeds 15 GB limit", title, size as f64 / (1024.0 * 1024.0 * 1024.0)));
            results.push(serde_json::json!({
                "title": title,
                "stream": stream,
                "error": format!("File size ({:.2} GB) exceeds 15 GB limit", size as f64 / (1024.0 * 1024.0 * 1024.0)),
                "ok": false,
            }));
            continue;
        }
        if let Some(e) = contentst_state.entry_for(&stream) {
            if e.status != contentst::status::FAILED && !e.file_code.is_empty() {
                continue;
            }
        }
        valid_targets.push((title, stream));
    }

    if !valid_targets.is_empty() {
        log::emit_line(format!("Batch queueing {} upload(s) to Contentst…", valid_targets.len()));
        let batch_results = contentst::upload_streams_batch(&valid_targets).await;
        for (title, stream, res) in batch_results {
            match res {
                Ok(fc) => {
                    queued_count += 1;
                    results.push(serde_json::json!({ "title": title, "stream": stream, "file_code": fc, "ok": true }));
                }
                Err(e) => {
                    failed_count += 1;
                    log::emit_line(format!("Failed to upload '{}' to Contentst: {}", title, e));
                    results.push(serde_json::json!({ "title": title, "stream": stream, "error": e.to_string(), "ok": false }));
                }
            }
        }
    }

    Json(serde_json::json!({
        "ok": failed_count == 0,
        "queued": queued_count,
        "failed": failed_count,
        "total": total,
        "results": results,
    }))
    .into_response()
}

async fn contentst_refresh_handler(
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let force = q.get("force").map(|v| v == "1").unwrap_or(false);
    log::emit_line(format!("Contentst refresh started (force={})…", force));
    match contentst::sync(force).await {
        Ok(msg) => {
            log::emit_line(format!("✓ Contentst refresh finished: {}", msg));
            Json(serde_json::json!({ "ok": true, "message": msg })).into_response()
        }
        Err(e) => {
            log::emit_line(format!("Contentst refresh failed: {}", e));
            (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": format!("Contentst refresh failed: {}", e) })),
            )
                .into_response()
        }
    }
}

async fn contentst_mark_ready_handler(Json(req): Json<VidmolyMarkReadyRequest>) -> Response {
    let q = req.movie_id.as_deref();
    match contentst::mark_ready(q).await {
        Ok(count) => {
            log::emit_line(format!("✓ Marked {} Contentst entr(ies) as READY", count));
            Json(serde_json::json!({ "ok": true, "became_ready": count })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to mark ready: {}", e) })),
        )
            .into_response(),
    }
}

async fn contentst_link_handler(Json(req): Json<VidmolyLinkRequest>) -> Response {
    match contentst::link_movie(&req.movie_id, &req.file_code, req.version_stream.as_deref()).await {
        Ok(()) => Json(serde_json::json!({ "ok": true, "movieId": req.movie_id, "file_code": req.file_code })).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("Failed to link to Contentst: {}", e) })),
        )
            .into_response(),
    }
}

async fn contentst_unlink_handler(Json(req): Json<VidmolyUploadRequest>) -> Response {
    match contentst::unlink_movie(&req.movie_id, req.version_stream.as_deref()).await {
        Ok(()) => Json(serde_json::json!({ "ok": true, "movieId": req.movie_id })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to unlink: {}", e) })),
        )
            .into_response(),
    }
}

async fn contentst_remove_failed_handler() -> Response {
    match contentst::remove_failed().await {
        Ok(removed) => Json(serde_json::json!({ "ok": true, "removed": removed })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to remove failed entries: {}", e) })),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// Subtitles
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct SubtitlesSyncRequest {
    pub limit: Option<usize>,
    pub stream: Option<String>,
    pub force: Option<bool>,
}

async fn subtitles_overview_handler() -> Response {
    match crate::subtitles::get_subtitles_overview().await {
        Ok(overview) => Json(overview).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn subtitles_progress_handler() -> Response {
    let prog = crate::subtitles::get_sync_progress().await;
    Json(prog).into_response()
}

async fn subtitles_sync_handler(Json(req): Json<SubtitlesSyncRequest>) -> Response {
    let progress = crate::subtitles::progress_handle();
    let is_running = progress.read().await.running;
    if is_running {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "Subtitle sync is already running" })),
        )
            .into_response();
    }

    let stream = req.stream.clone();
    let limit = req.limit;
    let force = req.force.unwrap_or(false);

    tokio::spawn(async move {
        log::emit_line(format!(
            "▶ Subtitle sync task started (limit: {:?}, stream: {:?}, force: {})",
            limit, stream, force
        ));
        if let Err(e) = crate::subtitles::run_subtitles_sync(stream.as_deref(), limit, false, force).await {
            log::emit_line(format!("✗ Subtitle sync error: {}", e));
            let p = crate::subtitles::progress_handle();
            let mut prog = p.write().await;
            prog.running = false;
            prog.error = Some(e.to_string());
        } else {
            log::emit_line("[OK] Subtitle sync task finished successfully".to_string());
        }
    });

    Json(serde_json::json!({
        "ok": true,
        "message": "Subtitle sync started in background"
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// GitHub Actions Workflow Dispatches & Runs
// ---------------------------------------------------------------------------

const GITHUB_REPO: &str = "angel2rider/tenbit";

fn get_github_token(headers: &axum::http::HeaderMap) -> Option<String> {
    headers
        .get("x-github-token")
        .and_then(|h| h.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .or_else(|| std::env::var("GITHUB_TOKEN").ok().filter(|s| !s.trim().is_empty()))
}

#[derive(serde::Deserialize)]
struct DispatchIngestRequest {
    url: String,
    target_folder: String,
    custom_filename: Option<String>,
    extract_archives: Option<bool>,
    resync_vps: Option<bool>,
    runner_type: Option<String>,
}

#[derive(serde::Deserialize)]
struct DispatchSubtitlesRequest {
    stream: Option<String>,
    limit: Option<usize>,
    force: Option<bool>,
}

#[derive(serde::Deserialize)]
struct ActionsRunsQuery {
    workflow: Option<String>,
}

async fn actions_dispatch_ingest_handler(
    headers: axum::http::HeaderMap,
    Json(req): Json<DispatchIngestRequest>,
) -> Response {
    let token = match get_github_token(&headers) {
        Some(t) => t,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "GITHUB_TOKEN not configured. Please set GITHUB_TOKEN in your environment or provide it in the admin UI."
                })),
            )
                .into_response();
        }
    };

    let client = reqwest::Client::new();
    let url = format!(
        "https://api.github.com/repos/{}/actions/workflows/remote-ingest.yml/dispatches",
        GITHUB_REPO
    );

    let runner_type = req
        .runner_type
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("ubuntu-22.04");

    let inputs = serde_json::json!({
        "url": req.url.trim(),
        "target_folder": req.target_folder.trim(),
        "custom_filename": req.custom_filename.as_deref().unwrap_or("").trim(),
        "extract_archives": req.extract_archives.unwrap_or(true),
        "resync_vps": req.resync_vps.unwrap_or(true),
        "runner_type": runner_type.trim(),
    });

    let payload = serde_json::json!({
        "ref": "main",
        "inputs": inputs,
    });

    let resp = match client
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Tenbit-Admin")
        .json(&payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to reach GitHub API: {}", e) })),
            )
                .into_response();
        }
    };

    if resp.status().is_success() {
        log::emit_line(format!("[ACTIONS] Dispatched remote-ingest.yml runner for: {}", req.url));
        Json(serde_json::json!({
            "ok": true,
            "message": "Remote ingest workflow dispatched successfully on GitHub Actions!"
        }))
        .into_response()
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": format!("GitHub API returned {}: {}", status, body)
            })),
        )
            .into_response()
    }
}

#[derive(serde::Deserialize)]
struct ProbeUrlRequest {
    url: String,
}

#[derive(serde::Serialize)]
struct ProbeUrlResponse {
    ok: bool,
    url: String,
    filename: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    formatted_size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clean_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    season: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    episode: Option<u32>,
    is_archive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    suggested_folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn percent_decode_str(input: &str) -> String {
    let mut bytes = Vec::new();
    let mut chars = input.bytes();
    while let Some(b) = chars.next() {
        if b == b'%' {
            if let (Some(h1), Some(h2)) = (chars.next(), chars.next()) {
                let hex_str = format!("{}{}", h1 as char, h2 as char);
                if let Ok(num) = u8::from_str_radix(&hex_str, 16) {
                    bytes.push(num);
                    continue;
                }
            }
        }
        bytes.push(b);
    }
    String::from_utf8_lossy(&bytes).to_string()
}

/// Keep only the final path component of a reported filename so a host that
/// sends "Movies/Kaithi.mkv" can't leak a directory into the title or upload
/// path.
fn basename_from_path(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    normalized
        .rsplit('/')
        .next()
        .unwrap_or(&normalized)
        .trim()
        .to_string()
}

fn extract_filename_from_header(disposition: &str) -> Option<String> {
    // 1. Check RFC 5987 / 6266 filename*=UTF-8''...
    if let Some(pos) = disposition.to_ascii_lowercase().find("filename*=") {
        let after = &disposition[pos + 10..];
        let val = after.split(';').next().unwrap_or(after).trim();
        let encoded = if val.to_lowercase().starts_with("utf-8''") {
            &val[7..]
        } else {
            val
        };
        let decoded = percent_decode_str(encoded.trim_matches('"'));
        let clean = basename_from_path(&decoded);
        if !clean.is_empty() {
            return Some(clean);
        }
    }

    // 2. Check standard filename="..." or filename=...
    if let Some(pos) = disposition.to_ascii_lowercase().find("filename=") {
        let after = &disposition[pos + 9..];
        let val = after.split(';').next().unwrap_or(after).trim();
        let clean_raw = val.trim_matches('"').trim_matches('\'').trim();
        let clean = basename_from_path(clean_raw);
        if !clean.is_empty() {
            return Some(clean);
        }
    }

    None
}

fn extract_filename_from_url(url_str: &str) -> String {
    let url_clean = url_str.split('#').next().unwrap_or(url_str);
    let path = url_clean.split('?').next().unwrap_or(url_clean);
    let last = path.split('/').filter(|s| !s.is_empty()).last().unwrap_or("");
    let decoded = percent_decode_str(last);
    if decoded.is_empty() {
        "media-file.mkv".to_string()
    } else {
        decoded
    }
}

fn parse_media_metadata(
    filename: &str,
) -> (
    Option<String>,
    Option<u32>,
    Option<u32>,
    Option<u32>,
    bool,
    Option<String>,
) {
    // Parse only the basename — directory prefixes would otherwise leak into
    // the guessed title (e.g. "Movies/kaithi").
    let basename = basename_from_path(filename);
    let filename = basename.as_str();
    let lower = filename.to_lowercase();
    let is_archive = lower.ends_with(".zip")
        || lower.ends_with(".rar")
        || lower.ends_with(".7z")
        || lower.ends_with(".tar")
        || lower.ends_with(".gz");

    let sxe_re = regex::Regex::new(r"(?i)[sS](\d{1,2})[.\s_\-]*[eE](\d{1,3})").ok();
    let season_re =
        regex::Regex::new(r"(?i)(?:^|[.\s_\-\(\[])(?:s|season)[.\s_\-]*(\d{1,2})(?:[.\s_\-\)\]]|$)")
            .ok();
    let ep_re =
        regex::Regex::new(r"(?i)(?:^|[.\s_\-\(\[])(?:ep|episode|e)[.\s_\-]*(\d{1,3})(?:[.\s_\-\)\]]|$)")
            .ok();
    let year_re = regex::Regex::new(r"\b(19\d\d|20\d\d)\b").ok();

    let mut season: Option<u32> = None;
    let mut episode: Option<u32> = None;

    if let Some(re) = &sxe_re {
        if let Some(caps) = re.captures(filename) {
            season = caps.get(1).and_then(|m| m.as_str().parse().ok());
            episode = caps.get(2).and_then(|m| m.as_str().parse().ok());
        }
    }

    if season.is_none() {
        if let Some(re) = &season_re {
            if let Some(caps) = re.captures(filename) {
                season = caps.get(1).and_then(|m| m.as_str().parse().ok());
            }
        }
    }

    if episode.is_none() {
        if let Some(re) = &ep_re {
            if let Some(caps) = re.captures(filename) {
                episode = caps.get(1).and_then(|m| m.as_str().parse().ok());
            }
        }
    }

    // A year must be plausible (bounded by the current year) and the last
    // such token wins: "Blade Runner 2049 2017" → 2017, not 2049.
    let max_year = crate::hf::max_plausible_year();
    let year: Option<u32> = year_re.as_ref().and_then(|re| {
        re.find_iter(filename)
            .filter_map(|m| m.as_str().parse::<u32>().ok())
            .filter(|y| (1900..=max_year).contains(y))
            .last()
    });

    let mut title_part = filename;
    if let Some(dot_pos) = title_part.rfind('.') {
        title_part = &title_part[..dot_pos];
    }

    if let Some(re) = &sxe_re {
        if let Some(m) = re.find(title_part) {
            title_part = &title_part[..m.start()];
        }
    } else if let Some(re) = &season_re {
        if let Some(m) = re.find(title_part) {
            title_part = &title_part[..m.start()];
        }
    }

    let clean_tags_re = regex::Regex::new(
        r"(?i)\b(1080p|720p|2160p|4k|uhd|bluray|web-dl|webrip|hevc|x264|x265|ddp5\.1|10bit|hdr|dv|remux|proper|repack)\b",
    )
    .ok();
    if let Some(re) = &clean_tags_re {
        if let Some(m) = re.find(title_part) {
            title_part = &title_part[..m.start()];
        }
    }

    if season.is_none() {
        if let Some(re) = &year_re {
            // Cut at the exact year-token position (not the first substring
            // occurrence, which broke titles like "Blade Runner 2049").
            let cut = re
                .find_iter(title_part)
                .filter_map(|m| {
                    let y = m.as_str().parse::<u32>().ok()?;
                    ((1900..=max_year).contains(&y)).then_some(m.start())
                })
                .last();
            if let Some(pos) = cut {
                let prefix = title_part[..pos].trim();
                if !prefix.is_empty() && prefix.chars().any(|c| c.is_alphanumeric()) {
                    title_part = &title_part[..pos];
                }
            }
        }
    }

    let clean_name = title_part
        .replace('.', " ")
        .replace('_', " ")
        .replace('-', " ")
        .trim()
        .to_string();

    let clean_title = if clean_name.is_empty() {
        None
    } else {
        Some(clean_name.clone())
    };

    let suggested_folder = if season.is_some() || (is_archive && lower.contains("season")) {
        let s = season.unwrap_or(1);
        let show = clean_title.as_deref().unwrap_or("Show");
        Some(format!("shows/{}/Season {:02}", show, s))
    } else if let Some(title) = &clean_title {
        if let Some(y) = year {
            Some(format!("movies/{} ({})", title, y))
        } else {
            Some(format!("movies/{}", title))
        }
    } else {
        None
    };

    (clean_title, year, season, episode, is_archive, suggested_folder)
}

async fn actions_probe_url_handler(
    Json(req): Json<ProbeUrlRequest>,
) -> Response {
    let raw_url = req.url.trim().to_string();
    if raw_url.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "error": "URL cannot be empty"
            })),
        )
            .into_response();
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .timeout(std::time::Duration::from_secs(12))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    // 1. Try HEAD first
    let mut resp = client.head(&raw_url)
        .header("Accept", "*/*")
        .send()
        .await;

    // 2. Fallback to GET with 1 byte Range if HEAD is not supported or missing metadata
    let head_insufficient = match &resp {
        Ok(r) => !r.status().is_success() || (r.headers().get("content-disposition").is_none() && r.headers().get("content-length").is_none()),
        Err(_) => true,
    };

    if head_insufficient {
        if let Ok(get_resp) = client.get(&raw_url)
            .header("Range", "bytes=0-0")
            .header("Accept", "*/*")
            .send()
            .await
        {
            resp = Ok(get_resp);
        }
    }

    match resp {
        Ok(r) => {
            let final_url = r.url().to_string();
            let headers = r.headers();

            let mut file_size: Option<u64> = None;
            if let Some(cr) = headers.get("content-range").and_then(|v| v.to_str().ok()) {
                if let Some(total_str) = cr.split('/').last() {
                    if let Ok(sz) = total_str.trim().parse::<u64>() {
                        file_size = Some(sz);
                    }
                }
            }
            if file_size.is_none() {
                if let Some(cl) = headers.get("content-length").and_then(|v| v.to_str().ok()) {
                    if let Ok(sz) = cl.trim().parse::<u64>() {
                        file_size = Some(sz);
                    }
                }
            }

            let content_type = headers.get("content-type").and_then(|v| v.to_str().ok()).map(|s| s.to_string());

            let filename = headers
                .get("content-disposition")
                .and_then(|v| v.to_str().ok())
                .and_then(extract_filename_from_header)
                .unwrap_or_else(|| extract_filename_from_url(&final_url));

            let formatted_size = file_size.map(crate::analyze::format_size);

            let (clean_title, year, season, episode, is_archive, suggested_folder) = parse_media_metadata(&filename);

            log::emit_line(format!("[INGEST] Probed remote URL: {} -> {} ({})", raw_url, filename, formatted_size.as_deref().unwrap_or("unknown size")));

            Json(ProbeUrlResponse {
                ok: true,
                url: final_url,
                filename,
                file_size,
                formatted_size,
                content_type,
                clean_title,
                year,
                season,
                episode,
                is_archive,
                suggested_folder,
                error: None,
            })
            .into_response()
        }
        Err(e) => {
            let fallback_filename = extract_filename_from_url(&raw_url);
            let (clean_title, year, season, episode, is_archive, suggested_folder) = parse_media_metadata(&fallback_filename);

            Json(ProbeUrlResponse {
                ok: false,
                url: raw_url,
                filename: fallback_filename,
                file_size: None,
                formatted_size: None,
                content_type: None,
                clean_title,
                year,
                season,
                episode,
                is_archive,
                suggested_folder,
                error: Some(format!("Failed to probe URL: {}", e)),
            })
            .into_response()
        }
    }
}

// ---------------------------------------------------------------------------
// Acquire (external source resolver)
// ---------------------------------------------------------------------------

/// Base URL of the acquire resolver (`hdhub_agent.py serve`, deployed as
/// `tenbit-acquire.service` on the VPS). Override with TENBIT_ACQUIRE_URL.
fn acquire_base_url() -> String {
    std::env::var("TENBIT_ACQUIRE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:8377".to_string())
}

/// Join the resolver base and a path without double or missing slashes.
fn acquire_upstream_url(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim().trim_end_matches('/'),
        path.trim().trim_start_matches('/')
    )
}

#[derive(Debug, Deserialize)]
pub struct AcquireSearchQuery {
    pub q: String,
}

#[derive(Debug, Deserialize)]
pub struct AcquireResolveQuery {
    pub q: String,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub index: Option<u32>,
}

/// GET a resolver endpoint and pass its JSON (and status) through unchanged.
/// The resolver is local to the VPS, so a short, fixed timeout is enough;
/// resolving is the slow path and gets its own generous budget.
async fn acquire_proxy(path: &str, params: &[(&str, String)], timeout_secs: u64) -> Response {
    let url = acquire_upstream_url(&acquire_base_url(), path);
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };

    match client.get(&url).query(params).send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            match resp.json::<serde_json::Value>().await {
                Ok(value) => (status, Json(value)).into_response(),
                Err(e) => (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "error": format!("acquire resolver returned invalid JSON: {}", e)
                    })),
                )
                    .into_response(),
            }
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": format!(
                    "acquire resolver unreachable at {}: {} (is tenbit-acquire.service running?)",
                    url, e
                )
            })),
        )
            .into_response(),
    }
}

async fn acquire_health_handler() -> Response {
    acquire_proxy("health", &[], 20).await
}

async fn acquire_search_handler(Query(q): Query<AcquireSearchQuery>) -> Response {
    let query = q.q.trim();
    if query.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "missing ?q=" })),
        )
            .into_response();
    }
    acquire_proxy("search", &[("q", query.to_string())], 60).await
}

async fn acquire_resolve_handler(Query(q): Query<AcquireResolveQuery>) -> Response {
    let query = q.q.trim();
    if query.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "missing ?q=" })),
        )
            .into_response();
    }
    let mut params = vec![("q", query.to_string())];
    if let Some(quality) = q.quality.filter(|s| !s.trim().is_empty()) {
        params.push(("quality", quality));
    }
    if let Some(index) = q.index {
        params.push(("index", index.to_string()));
    }
    // Resolving unwinds the whole chain (hubdrive -> hubcloud -> gamerxyt ->
    // signed R2), several hops per quality: give it a long budget.
    acquire_proxy("resolve", &params, 300).await
}

async fn actions_dispatch_subtitles_handler(
    headers: axum::http::HeaderMap,
    Json(req): Json<DispatchSubtitlesRequest>,
) -> Response {
    let token = match get_github_token(&headers) {
        Some(t) => t,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "GITHUB_TOKEN not configured. Please set GITHUB_TOKEN in your environment or provide it in the admin UI."
                })),
            )
                .into_response();
        }
    };

    let client = reqwest::Client::new();
    let url = format!(
        "https://api.github.com/repos/{}/actions/workflows/subtitles-sync.yml/dispatches",
        GITHUB_REPO
    );

    let inputs = serde_json::json!({
        "stream": req.stream.as_deref().unwrap_or("").trim(),
        "limit": req.limit.map(|l| l.to_string()).unwrap_or_else(|| "50".to_string()),
        "force": req.force.unwrap_or(false),
    });

    let payload = serde_json::json!({
        "ref": "main",
        "inputs": inputs,
    });

    let resp = match client
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Tenbit-Admin")
        .json(&payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to reach GitHub API: {}", e) })),
            )
                .into_response();
        }
    };

    if resp.status().is_success() {
        log::emit_line(format!(
            "[DISPATCH] Dispatched subtitles-sync.yml runner (stream: {:?})",
            req.stream
        ));
        Json(serde_json::json!({
            "ok": true,
            "message": "Subtitle sync workflow dispatched successfully on GitHub Actions!"
        }))
        .into_response()
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": format!("GitHub API returned {}: {}", status, body)
            })),
        )
            .into_response()
    }
}

async fn actions_runs_handler(
    headers: axum::http::HeaderMap,
    axum::extract::Query(query): axum::extract::Query<ActionsRunsQuery>,
) -> Response {
    let token = match get_github_token(&headers) {
        Some(t) => t,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "GITHUB_TOKEN not configured"
                })),
            )
                .into_response();
        }
    };

    let workflow = query.workflow.unwrap_or_else(|| "remote-ingest.yml".to_string());
    let client = reqwest::Client::new();
    let url = format!(
        "https://api.github.com/repos/{}/actions/workflows/{}/runs?per_page=5",
        GITHUB_REPO, workflow
    );

    let resp = match client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Tenbit-Admin")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to fetch runs: {}", e) })),
            )
                .into_response();
        }
    };

    if resp.status().is_success() {
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        let runs = body.get("workflow_runs").cloned().unwrap_or(serde_json::json!([]));
        Json(serde_json::json!({
            "ok": true,
            "runs": runs,
            "total_count": body.get("total_count").and_then(|t| t.as_u64()).unwrap_or(0)
        }))
        .into_response()
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("GitHub API {}: {}", status, body) })),
        )
            .into_response()
    }
}

async fn actions_run_jobs_handler(
    headers: axum::http::HeaderMap,
    AxPath(run_id): AxPath<u64>,
) -> Response {
    let token = match get_github_token(&headers) {
        Some(t) => t,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "GITHUB_TOKEN not configured" })),
            )
                .into_response();
        }
    };

    let client = reqwest::Client::new();
    let url = format!(
        "https://api.github.com/repos/{}/actions/runs/{}/jobs",
        GITHUB_REPO, run_id
    );

    let resp = match client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Tenbit-Admin")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to fetch jobs: {}", e) })),
            )
                .into_response();
        }
    };

    if resp.status().is_success() {
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        let jobs = body.get("jobs").cloned().unwrap_or(serde_json::json!([]));
        Json(serde_json::json!({
            "ok": true,
            "jobs": jobs,
        }))
        .into_response()
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("GitHub API {}: {}", status, body) })),
        )
            .into_response()
    }
}

async fn actions_run_cancel_handler(
    headers: axum::http::HeaderMap,
    AxPath(run_id): AxPath<u64>,
) -> Response {
    let token = match get_github_token(&headers) {
        Some(t) => t,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "GITHUB_TOKEN not configured" })),
            )
                .into_response();
        }
    };

    let client = reqwest::Client::new();
    let url = format!(
        "https://api.github.com/repos/{}/actions/runs/{}/cancel",
        GITHUB_REPO, run_id
    );

    let resp = match client
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Tenbit-Admin")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to cancel run: {}", e) })),
            )
                .into_response();
        }
    };

    if resp.status().is_success() || resp.status() == StatusCode::ACCEPTED {
        Json(serde_json::json!({
            "ok": true,
            "message": "Cancellation request submitted to GitHub Actions"
        }))
        .into_response()
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("GitHub API {}: {}", status, body) })),
        )
            .into_response()
    }
}

async fn actions_run_logs_handler(
    headers: axum::http::HeaderMap,
    AxPath(job_id): AxPath<u64>,
) -> Response {
    let token = match get_github_token(&headers) {
        Some(t) => t,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "GITHUB_TOKEN not configured" })),
            )
                .into_response();
        }
    };

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .unwrap_or_default();

    let url = format!(
        "https://api.github.com/repos/{}/actions/jobs/{}/logs",
        GITHUB_REPO, job_id
    );

    let resp = match client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("User-Agent", "Tenbit-Admin")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to fetch logs: {}", e) })),
            )
                .into_response();
        }
    };

    if resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        let lines: Vec<&str> = text.lines().collect();
        let tail_lines = if lines.len() > 300 {
            lines[lines.len() - 300..].join("\n")
        } else {
            text
        };
        Json(serde_json::json!({
            "ok": true,
            "logs": tail_lines,
        }))
        .into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Job logs not yet available (may still be running or archived)" })),
        )
            .into_response()
    }
}

fn read_local_ingest_progress() -> Option<serde_json::Value> {
    let candidates = [
        std::path::Path::new("ingest_progress.json"),
        std::path::Path::new("/opt/tenbit/ingest_progress.json"),
        std::path::Path::new("/tmp/ingest_progress.json"),
    ];

    for path in &candidates {
        if path.is_file() {
            if let Ok(content) = std::fs::read_to_string(path) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                    return Some(val);
                }
            }
        }
    }
    None
}

async fn actions_ingest_progress_handler(headers: axum::http::HeaderMap) -> Response {
    let live_progress = read_local_ingest_progress();
    let token = get_github_token(&headers);

    let (runs_val, latest_job_val) = if let Some(ref t) = token {
        let client = reqwest::Client::new();
        let runs_url = format!(
            "https://api.github.com/repos/{}/actions/workflows/remote-ingest.yml/runs?per_page=6",
            GITHUB_REPO
        );

        let runs_res = client
            .get(&runs_url)
            .header("Authorization", format!("Bearer {}", t))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "Tenbit-Admin")
            .send()
            .await;

        if let Ok(resp) = runs_res {
            if resp.status().is_success() {
                let body: serde_json::Value = resp.json().await.unwrap_or_default();
                let runs = body
                    .get("workflow_runs")
                    .and_then(|r| r.as_array())
                    .cloned()
                    .unwrap_or_default();

                let latest_run_id = runs.first().and_then(|r| r.get("id")).and_then(|id| id.as_u64());

                let job_val = if let Some(run_id) = latest_run_id {
                    let jobs_url = format!(
                        "https://api.github.com/repos/{}/actions/runs/{}/jobs",
                        GITHUB_REPO, run_id
                    );
                    let j_res = client
                        .get(&jobs_url)
                        .header("Authorization", format!("Bearer {}", t))
                        .header("Accept", "application/vnd.github+json")
                        .header("User-Agent", "Tenbit-Admin")
                        .send()
                        .await;

                    if let Ok(jr) = j_res {
                        if jr.status().is_success() {
                            let jb: serde_json::Value = jr.json().await.unwrap_or_default();
                            jb.get("jobs")
                                .and_then(|j| j.as_array())
                                .and_then(|arr| arr.first())
                                .cloned()
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };

                (serde_json::Value::Array(runs), job_val)
            } else {
                (serde_json::json!([]), None)
            }
        } else {
            (serde_json::json!([]), None)
        }
    } else {
        (serde_json::json!([]), None)
    };

    let runs_list = runs_val.as_array().cloned().unwrap_or_default();
    let latest_run = runs_list.first().cloned();
    let is_active = latest_run.as_ref().map_or(false, |r| {
        let status = r.get("status").and_then(|s| s.as_str()).unwrap_or("");
        status == "in_progress" || status == "queued"
    });

    Json(serde_json::json!({
        "ok": true,
        "has_active_run": is_active,
        "latest_run": latest_run,
        "active_job": latest_job_val,
        "live_runner": live_progress,
        "recent_runs": runs_list,
        "github_configured": token.is_some()
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// Google OAuth
// ---------------------------------------------------------------------------

const SESSION_COOKIE_NAME: &str = "tenbit_session";
const SESSION_TTL_SECS: i64 = 60 * 60 * 24 * 30; // 30 days
const STATE_TTL_MINS: i64 = 10;
const SESSIONS_FILE: &str = "sessions.json";

/// Load persisted sessions from disk, dropping any that already expired.
fn load_sessions() -> std::collections::HashMap<String, Session> {
    let now = chrono::Utc::now();
    let sessions: std::collections::HashMap<String, Session> =
        match std::fs::read_to_string(SESSIONS_FILE) {
            Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
            Err(_) => std::collections::HashMap::new(),
        };
    sessions
        .into_iter()
        .filter(|(_, s)| s.expires_at > now)
        .collect()
}

/// Persist sessions to disk so a service restart keeps users logged in.
///
/// Session IDs are bearer tokens, so the file is written 0600 and atomically
/// (temp file + rename) so a crash mid-write can't corrupt the session store.
fn save_sessions(sessions: &std::collections::HashMap<String, Session>) {
    let json = serde_json::to_string(sessions).unwrap_or_default();
    let tmp = format!("{}.tmp", SESSIONS_FILE);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
    {
        if f.write_all(json.as_bytes()).is_ok() {
            let _ = std::fs::rename(&tmp, SESSIONS_FILE);
        }
    }
}

/// Generate a cryptographically-random hex string (used for OAuth state + session ids).
fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    let _ = getrandom::getrandom(&mut buf);
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Build the Google OAuth authorize URL for this app.
fn google_auth_url(google: &GoogleAuth, state: &str) -> String {
    let scope = "openid email profile".to_string();
    let params = [("client_id", google.client_id.clone()),
        ("redirect_uri", google.redirect_uri.clone()),
        ("response_type", "code".to_string()),
        ("scope", scope.clone()),
        ("state", state.to_string()),
        ("access_type", "online".to_string()),
        ("prompt", "select_account".to_string())];
    let qs = params
        .iter()
        .map(|(k, v)| format!("{}={}", k, urlencode(v)))
        .collect::<Vec<_>>()
        .join("&");
    format!("https://accounts.google.com/o/oauth2/v2/auth?{}", qs)
}

fn urlencode(s: &str) -> String {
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

/// GET /api/auth/login — redirect the browser to Google's consent screen.
async fn google_login_handler(State(state): State<AppState>) -> Response {
    let Some(google) = state.google.clone() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "google auth not configured" })),
        )
            .into_response();
    };

    let state_param = random_hex(16);
    state
        .pending_states
        .lock()
        .await
        .insert(state_param.clone(), chrono::Utc::now());

    let url = google_auth_url(&google, &state_param);
    axum::response::Redirect::temporary(&url).into_response()
}

/// GET /api/auth/callback?code=...&state=... — exchange the code, verify the
/// user, create a session cookie and redirect back to the UI.
async fn google_callback_handler(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let Some(google) = state.google.clone() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "google auth not configured" })),
        )
            .into_response();
    };

    let code = q.get("code").cloned().unwrap_or_default();
    let state_param = q.get("state").cloned().unwrap_or_default();

    // Validate + consume the CSRF state token
    {
        let mut pending = state.pending_states.lock().await;
        let created = pending.get(&state_param).copied();
        let ok = created.map(|t| (chrono::Utc::now() - t).num_minutes() < STATE_TTL_MINS)
            .unwrap_or(false);
        pending.remove(&state_param);
        if !ok {
            return redirect_to_ui("error=state");
        }
    }

    // Exchange the authorization code for tokens
    let client = reqwest::Client::new();
    let token_resp = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("code", code),
            ("client_id", google.client_id.clone()),
            ("client_secret", google.client_secret.clone()),
            ("redirect_uri", google.redirect_uri.clone()),
            ("grant_type", "authorization_code".to_string()),
        ])
        .send()
        .await;

    let token_json: serde_json::Value = match token_resp {
        Ok(r) => match r.json().await {
            Ok(v) => v,
            Err(_) => return redirect_to_ui("error=token"),
        },
        Err(_) => return redirect_to_ui("error=network"),
    };

    let access_token = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    if access_token.is_empty() {
        return redirect_to_ui("error=token");
    }

    // Fetch the user's profile to get their email
    let profile_resp = client
        .get("https://www.googleapis.com/oauth2/v2/userinfo")
        .bearer_auth(&access_token)
        .send()
        .await;

    let profile: serde_json::Value = match profile_resp {
        Ok(r) => match r.json().await {
            Ok(v) => v,
            Err(_) => return redirect_to_ui("error=profile"),
        },
        Err(_) => return redirect_to_ui("error=network"),
    };

    let email = profile.get("email").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if email.is_empty() {
        return redirect_to_ui("error=email");
    }

    // Enforce the allowed-email allowlist if configured
    if let Some(allowed) = &google.allowed_email {
        if allowed.to_lowercase() != email.to_lowercase() {
            return redirect_to_ui("error=forbidden");
        }
    }

    // Create the session
    let sid = random_hex(24);
    let mut sessions = state.sessions.lock().await;
    sessions.insert(
        sid.clone(),
        Session {
            email: email.clone(),
            expires_at: chrono::Utc::now() + chrono::Duration::seconds(SESSION_TTL_SECS),
        },
    );
    save_sessions(&sessions);
    drop(sessions);

    let mut resp = Redirect::to("/").into_response();
    resp.headers_mut().insert(
        header::SET_COOKIE,
        format!(
            "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
            SESSION_COOKIE_NAME, sid, SESSION_TTL_SECS
        )
        .parse()
        .unwrap(),
    );
    resp
}

/// POST /api/auth/logout — destroy the session and clear the cookie.
async fn google_logout_handler(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Some(sid) = session_cookie_value(&headers) {
        let mut sessions = state.sessions.lock().await;
        sessions.remove(&sid);
        save_sessions(&sessions);
    }
    let mut resp = Json(serde_json::json!({ "ok": true })).into_response();
    resp.headers_mut().insert(
        header::SET_COOKIE,
        format!("{}={}; Path=/; Max-Age=0", SESSION_COOKIE_NAME, "").parse().unwrap(),
    );
    resp
}

/// Redirect back to the UI with an error fragment (e.g. /#error=state)
fn redirect_to_ui(fragment: &str) -> Response {
    Redirect::to(&format!("/#{}", fragment)).into_response()
}

// ---------------------------------------------------------------------------
// YouTube Cookies Management
// ---------------------------------------------------------------------------

#[derive(Serialize)]
pub struct CookiesStatusResponse {
    pub present: bool,
    pub path: Option<String>,
    pub cookie_count: usize,
    pub byte_size: u64,
    pub updated_at: Option<String>,
}

#[derive(Deserialize)]
pub struct CookiesSaveRequest {
    pub cookies: String,
}

#[derive(Serialize)]
pub struct CookiesSaveResponse {
    pub ok: bool,
    pub message: String,
    pub path: String,
    pub cookie_count: usize,
    pub byte_size: u64,
    pub updated_at: String,
}

fn count_cookie_entries(content: &str) -> usize {
    content
        .lines()
        .filter(|line| {
            let trimmed = line.trim();
            !trimmed.is_empty() && !trimmed.starts_with('#')
        })
        .count()
}

fn find_youtube_cookies_file() -> Option<std::path::PathBuf> {
    for p in &["/opt/tenbit/youtube-cookies.txt", "youtube-cookies.txt"] {
        let path = std::path::Path::new(p);
        if path.exists() {
            return Some(path.to_path_buf());
        }
    }
    None
}

fn determine_youtube_cookies_save_path() -> std::path::PathBuf {
    let opt_path = std::path::Path::new("/opt/tenbit/youtube-cookies.txt");
    if let Some(parent) = opt_path.parent() {
        if parent.exists() {
            // Check if we can write to /opt/tenbit or update existing file
            if opt_path.exists() {
                if std::fs::OpenOptions::new().write(true).open(opt_path).is_ok() {
                    return opt_path.to_path_buf();
                }
            } else {
                let test_path = parent.join(".test_cookie_write");
                if std::fs::write(&test_path, b"").is_ok() {
                    let _ = std::fs::remove_file(&test_path);
                    return opt_path.to_path_buf();
                }
            }
        }
    }
    std::path::PathBuf::from("youtube-cookies.txt")
}

async fn cookies_youtube_get_handler() -> Response {
    if let Some(path) = find_youtube_cookies_file() {
        let meta = std::fs::metadata(&path).ok();
        let byte_size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let updated_at = meta
            .and_then(|m| m.modified().ok())
            .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339());
        let content = std::fs::read_to_string(&path).unwrap_or_default();
        let cookie_count = count_cookie_entries(&content);

        Json(CookiesStatusResponse {
            present: true,
            path: Some(path.to_string_lossy().to_string()),
            cookie_count,
            byte_size,
            updated_at,
        })
        .into_response()
    } else {
        Json(CookiesStatusResponse {
            present: false,
            path: None,
            cookie_count: 0,
            byte_size: 0,
            updated_at: None,
        })
        .into_response()
    }
}

async fn cookies_youtube_save_handler(
    Json(payload): Json<CookiesSaveRequest>,
) -> Response {
    let raw = payload.cookies.trim();
    if raw.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "message": "Cookies text cannot be empty"
            })),
        )
            .into_response();
    }

    let cookie_count = count_cookie_entries(raw);
    if cookie_count == 0 {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "message": "No valid cookie lines detected. Please paste cookies in standard Netscape format."
            })),
        )
            .into_response();
    }

    let target_path = determine_youtube_cookies_save_path();
    if let Err(e) = std::fs::write(&target_path, raw.as_bytes()) {
        return (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "message": format!("Failed to write cookies to {}: {}", target_path.display(), e)
            })),
        )
            .into_response();
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Cookies are auth credentials — keep them owner-only.
        let _ = std::fs::set_permissions(&target_path, std::fs::Permissions::from_mode(0o600));
    }

    let byte_size = raw.len() as u64;
    let now = chrono::Utc::now().to_rfc3339();
    let path_str = target_path.to_string_lossy().to_string();

    crate::log::emit_line(format!(
        "✓ Updated YouTube cookies at {} ({} cookies, {} bytes)",
        path_str, cookie_count, byte_size
    ));

    Json(CookiesSaveResponse {
        ok: true,
        message: format!("Successfully saved {} cookies to {}", cookie_count, path_str),
        path: path_str,
        cookie_count,
        byte_size,
        updated_at: now,
    })
    .into_response()
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------

fn ffprobe_present() -> bool {
    std::process::Command::new("ffprobe")
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_media_metadata_keeps_title_numbers_out_of_the_year() {
        let (title, year, season, episode, _, folder) =
            parse_media_metadata("Blade.Runner.2049.2017.1080p.BluRay.mkv");
        assert_eq!(title.as_deref(), Some("Blade Runner 2049"));
        assert_eq!(year, Some(2017));
        assert_eq!((season, episode), (None, None));
        assert_eq!(folder.as_deref(), Some("movies/Blade Runner 2049 (2017)"));

        let (title, year, _, _, _, _) = parse_media_metadata("2012.2009.1080p.mkv");
        assert_eq!(title.as_deref(), Some("2012"));
        assert_eq!(year, Some(2009));

        // A title that is itself a year with no release-year token in the name.
        let (title, year, _, _, _, _) = parse_media_metadata("1917.1080p.mkv");
        assert_eq!(title.as_deref(), Some("1917"));
        assert_eq!(year, Some(1917));
    }

    #[test]
    fn acquire_upstream_url_joins_without_double_slashes() {
        assert_eq!(
            acquire_upstream_url("http://127.0.0.1:8377", "search"),
            "http://127.0.0.1:8377/search"
        );
        assert_eq!(
            acquire_upstream_url("http://127.0.0.1:8377/", "/resolve"),
            "http://127.0.0.1:8377/resolve"
        );
        assert_eq!(
            acquire_upstream_url("  http://host:1/acquire/  ", "health"),
            "http://host:1/acquire/health"
        );
    }

    #[test]
    fn filename_from_header_handles_expanding_lowercase_chars() {
        // 'İ'.to_lowercase() is 3 bytes ("i̇"), which used to shift the
        // filename*= search offset and slice the original header mid-string.
        let h = "attachment; name=\"\u{130}\"; filename*=UTF-8''%C3%89tude.mkv";
        assert_eq!(extract_filename_from_header(h).as_deref(), Some("\u{00c9}tude.mkv"));
        let plain = "attachment; filename=\"My Movie 2020.mkv\"";
        assert_eq!(extract_filename_from_header(plain).as_deref(), Some("My Movie 2020.mkv"));
    }

    #[test]
    fn parse_media_metadata_still_parses_episodes() {
        let (title, year, season, episode, _, folder) =
            parse_media_metadata("Show.Name.S02E03.2020.1080p.WEB-DL.mkv");
        assert_eq!(title.as_deref(), Some("Show Name"));
        assert_eq!(year, Some(2020));
        assert_eq!((season, episode), (Some(2), Some(3)));
        assert_eq!(folder.as_deref(), Some("shows/Show Name/Season 02"));
    }
}

