//! D1 (Cloudflare SQLite) publishing.
//!
//! Mirrors the manifest + vidmoly state into the D1 database so the Worker
//! can serve **strongly-consistent** reads (no KV propagation lag). KV stays
//! as a JSON-blob cache during the transition: every publish writes BOTH the
//! D1 rows and the KV blob, and the Worker reads D1 first, falling back to KV
//! and then the HF bucket.
//!
//! Writes go through the Cloudflare D1 REST API — the same token/account as
//! the KV writes, no extra credentials:
//!   POST /client/v4/accounts/{CF_ACCOUNT_ID}/d1/database/{CF_D1_DATABASE_ID}/query
//!
//! Requires `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_D1_DATABASE_ID`.
//!
//! Batch requests are SQL transactions: each `execute_batch` call commits
//! atomically or rolls back entirely. The manifest is written **per movie**
//! so a read never observes a half-written movie.

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::manifest::{AudioTrack, Manifest, Movie, SubtitleTrack};
use crate::vidmoly::VidmolyState;

/// Max statements per batch request (D1 API limit).
const MAX_BATCH: usize = 100;

type Stmt = (String, Vec<Value>);

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/// Upsert the whole manifest into D1. Per-movie transactions; best-effort at
/// the call site (a failure leaves the previous publish intact per movie).
pub async fn push_manifest_to_d1(manifest: &Manifest) -> Result<()> {
    let meta_stmts = vec![
        upsert_meta("manifest_version", &manifest.version.to_string()),
        upsert_meta("generated_at", &manifest.generated_at),
        upsert_meta("total_movies", &manifest.total_movies.to_string()),
        upsert_meta("total_size", &manifest.total_size.to_string()),
        upsert_meta("published_at", &chrono::Utc::now().to_rfc3339()),
    ];
    execute_batch(&meta_stmts).await?;

    for (order, movie) in manifest.movies.iter().enumerate() {
        let stmts = movie_statements(movie, order);
        // A very large movie (many versions/tracks) may exceed MAX_BATCH;
        // chunk it, accepting that such a movie straddles two transactions.
        for chunk in stmts.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
    }
    Ok(())
}

/// Replace the vidmoly link rows with the current state (keyed by stream path).
pub async fn push_vidmoly_to_d1(state: &VidmolyState) -> Result<()> {
    let mut stmts: Vec<Stmt> = vec![("DELETE FROM vidmoly_links".to_string(), vec![])];
    stmts.push(upsert_meta(
        "vidmoly_updated_at",
        state.updated_at.as_deref().unwrap_or(""),
    ));
    for (stream, entry) in &state.entries {
        stmts.push((
            "INSERT INTO vidmoly_links \
             (stream_path, file_code, embed_url, status, canplay, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?)"
                .to_string(),
            vec![
                json!(stream),
                json!(entry.file_code),
                json!(entry.embed_url),
                json!(entry.status),
                json!(i32::from(entry.canplay)),
                json!(entry.requested_at.clone().unwrap_or_default()),
            ],
        ));
    }
    run_in_chunks(&stmts).await
}

// ---------------------------------------------------------------------------
// Statement builders
// ---------------------------------------------------------------------------

fn upsert_meta(key: &str, value: &str) -> Stmt {
    (
        "INSERT INTO meta (key, value) VALUES (?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            .to_string(),
        vec![json!(key), json!(value)],
    )
}

/// All statements needed to replace one movie (delete old rows, upsert new).
/// One movie == one transaction at the call site.
fn movie_statements(movie: &Movie, order: usize) -> Vec<Stmt> {
    let mut out: Vec<Stmt> = Vec::new();

    out.push((
        "DELETE FROM audio_tracks WHERE owner_type = 'movie' AND owner_id = ?".to_string(),
        vec![json!(movie.id)],
    ));
    out.push((
        "DELETE FROM subtitle_tracks WHERE owner_type = 'movie' AND owner_id = ?".to_string(),
        vec![json!(movie.id)],
    ));
    out.push(("DELETE FROM versions WHERE movie_id = ?".to_string(), vec![json!(movie.id)]));
    out.push(("DELETE FROM movies WHERE id = ?".to_string(), vec![json!(movie.id)]));
    out.push(upsert_movie(movie, order));

    for (vi, version) in movie.versions.iter().enumerate() {
        out.push(insert_version(movie.id.as_str(), version, vi));
        for track in &version.audioTracks {
            out.push(insert_audio("version", &version.id, track));
        }
        for track in &version.subtitleTracks {
            out.push(insert_subtitle("version", &version.id, track));
        }
    }
    for track in &movie.audioTracks {
        out.push(insert_audio("movie", &movie.id, track));
    }
    for track in &movie.subtitleTracks {
        out.push(insert_subtitle("movie", &movie.id, track));
    }
    out
}

fn upsert_movie(m: &Movie, order: usize) -> Stmt {
    (
        "INSERT INTO movies \
         (id, title, year, duration, resolution, codec, bitrate, fps, hdr, \
          dolby_vision, container, file_size, stream, trailer, poster, backdrop, \
          tmdb_id, overview, genres, rating, tmdb_poster_url, tmdb_backdrop_url, \
          badges, sort_order) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
          title = excluded.title, year = excluded.year, duration = excluded.duration, \
          resolution = excluded.resolution, codec = excluded.codec, \
          bitrate = excluded.bitrate, fps = excluded.fps, hdr = excluded.hdr, \
          dolby_vision = excluded.dolby_vision, container = excluded.container, \
          file_size = excluded.file_size, stream = excluded.stream, \
          trailer = excluded.trailer, poster = excluded.poster, \
          backdrop = excluded.backdrop, tmdb_id = excluded.tmdb_id, \
          overview = excluded.overview, genres = excluded.genres, \
          rating = excluded.rating, tmdb_poster_url = excluded.tmdb_poster_url, \
          tmdb_backdrop_url = excluded.tmdb_backdrop_url, badges = excluded.badges, \
          sort_order = excluded.sort_order"
            .to_string(),
        vec![
            json!(m.id),
            json!(m.title),
            json!(m.year),
            json!(m.duration),
            json!(m.resolution),
            json!(m.codec),
            json!(m.bitrate),
            json!(m.fps),
            json!(i32::from(m.hdr)),
            json!(i32::from(m.dolbyVision)),
            json!(m.container),
            json!(m.fileSize),
            json!(m.stream),
            json!(m.trailer),
            json!(m.poster),
            json!(m.backdrop),
            json!(m.tmdbId),
            json!(m.overview),
            json!(m.genres.as_ref().map(|g| json!(g).to_string())),
            json!(m.rating),
            json!(m.tmdbPosterUrl),
            json!(m.tmdbBackdropUrl),
            json!(json!(m.badges).to_string()),
            json!(order),
        ],
    )
}

fn insert_version(movie_id: &str, v: &crate::manifest::MovieVersion, order: usize) -> Stmt {
    (
        "INSERT INTO versions \
         (id, movie_id, label, stream, resolution, codec, bitrate, fps, hdr, \
          dolby_vision, container, file_size, badges, sort_order) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            .to_string(),
        vec![
            json!(v.id),
            json!(movie_id),
            json!(v.label),
            json!(v.stream),
            json!(v.resolution),
            json!(v.codec),
            json!(v.bitrate),
            json!(v.fps),
            json!(i32::from(v.hdr)),
            json!(i32::from(v.dolbyVision)),
            json!(v.container),
            json!(v.fileSize),
            json!(json!(v.badges).to_string()),
            json!(order),
        ],
    )
}

fn insert_audio(owner_type: &str, owner_id: &str, t: &AudioTrack) -> Stmt {
    (
        "INSERT INTO audio_tracks \
         (owner_type, owner_id, idx, codec, language, channels, bitrate, is_default) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            .to_string(),
        vec![
            json!(owner_type),
            json!(owner_id),
            json!(t.index),
            json!(t.codec),
            json!(t.language),
            json!(t.channels),
            json!(t.bitrate),
            json!(i32::from(t.isDefault)),
        ],
    )
}

fn insert_subtitle(owner_type: &str, owner_id: &str, t: &SubtitleTrack) -> Stmt {
    (
        "INSERT INTO subtitle_tracks \
         (owner_type, owner_id, idx, language, codec, is_default, forced, vtt_url) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            .to_string(),
        vec![
            json!(owner_type),
            json!(owner_id),
            json!(t.index),
            json!(t.language),
            json!(t.codec),
            json!(i32::from(t.isDefault)),
            json!(i32::from(t.forced)),
            json!(t.vtt_url),
        ],
    )
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

async fn run_in_chunks(stmts: &[Stmt]) -> Result<()> {
    for chunk in stmts.chunks(MAX_BATCH) {
        execute_batch(chunk).await?;
    }
    Ok(())
}

/// Execute a batch of statements via the D1 REST API. The whole batch is a
/// single SQL transaction (rolls back on any statement failure).
async fn execute_batch(statements: &[Stmt]) -> Result<()> {
    if statements.is_empty() {
        return Ok(());
    }
    let token = std::env::var("CF_API_TOKEN").context("CF_API_TOKEN not set")?;
    let account_id = std::env::var("CF_ACCOUNT_ID").context("CF_ACCOUNT_ID not set")?;
    let db_id = std::env::var("CF_D1_DATABASE_ID")
        .context("CF_D1_DATABASE_ID not set (add it to your env / .env)")?;

    let url = format!(
        "https://api.cloudflare.com/client/v4/accounts/{}/d1/database/{}/query",
        account_id, db_id
    );

    let batch: Vec<Value> = statements
        .iter()
        .map(|(sql, params)| json!({ "sql": sql, "params": params }))
        .collect();
    let body = serde_json::to_vec(&json!({ "batch": batch })).context("Failed to encode D1 batch")?;

    let client = reqwest::Client::new();
    let response = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .context("D1 query request failed")?;

    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        anyhow::bail!("Cloudflare D1 API returned {}: {}", status, text);
    }
    let parsed: Value = serde_json::from_str(&text).context("D1 API returned invalid JSON")?;
    if parsed["success"] != Value::Bool(true) {
        let msg = parsed["errors"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|e| e["message"].as_str())
            .unwrap_or("unknown D1 API error");
        anyhow::bail!("D1 API error: {}", msg);
    }
    if let Some(results) = parsed["result"].as_array() {
        for r in results {
            if r["success"] != Value::Bool(true) {
                let msg = r["error"]
                    .as_str()
                    .or_else(|| r["message"].as_str())
                    .unwrap_or("unknown statement error");
                anyhow::bail!("D1 statement failed: {}", msg);
            }
        }
    }
    Ok(())
}
