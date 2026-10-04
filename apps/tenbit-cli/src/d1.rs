//! D1 (Cloudflare SQLite) publishing.
//!
//! Mirrors search index and movie metadata into D1 for fast FTS5 search on the Worker.
//! Writes are strictly incremental and lean to stay far below Cloudflare's daily quotas:
//! - Skips movies/shows whose fingerprint AND sort_order have not changed (0 writes).
//! - Only updates sort_order when order actually changes.
//! - Only writes search-relevant tables (`movies`, `movies_fts`, `shows`, `shows_fts`).
//! - Sub-entity tables (audio_tracks, subtitle_tracks, versions, episodes, seasons)
//!   are served directly from Cloudflare KV (manifest.json) to eliminate wasted D1 row writes.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::manifest::{Manifest, Movie, TvShow};

/// Max statements per batch request (D1 API limit).
const MAX_BATCH: usize = 100;

type Stmt = (String, Vec<Value>);

/// Result of an incremental manifest publish.
#[derive(Debug, Default, Clone, Copy)]
pub struct D1PublishStats {
    /// Movies that were actually rewritten (new or changed).
    pub changed: usize,
    /// Movies that were already up-to-date and skipped.
    pub skipped: usize,
    /// Movies removed from the catalog (and deleted from D1).
    pub deleted: usize,
    /// Shows that were rewritten.
    pub shows_changed: usize,
    /// Shows skipped.
    pub shows_skipped: usize,
    /// Shows removed from the catalog (and deleted from D1).
    pub shows_deleted: usize,
}

#[derive(Debug, Clone)]
struct D1ItemState {
    fingerprint: String,
    sort_order: i64,
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/// Incrementally upsert the manifest into D1: skip unchanged movies & shows, rewrite
/// changed/new ones (including their FTS rows), delete stale ones.
pub async fn push_manifest_to_d1(manifest: &Manifest) -> Result<D1PublishStats> {
    let existing = fetch_movie_states().await?;
    let mut stats = D1PublishStats::default();

    // Delete movies that no longer exist in the manifest (+ their FTS rows).
    let new_ids: HashSet<&str> = manifest.movies.iter().map(|m| m.id.as_str()).collect();
    for id in existing.keys().filter(|id| !new_ids.contains(id.as_str())) {
        execute_batch(&[
            ("DELETE FROM movies_fts WHERE id = ?".to_string(), vec![json!(id)]),
            ("DELETE FROM movies WHERE id = ?".to_string(), vec![json!(id)]),
        ])
        .await?;
        stats.deleted += 1;
    }

    let mut order_only: Vec<Stmt> = Vec::new();

    for (order, movie) in manifest.movies.iter().enumerate() {
        let fp = movie_fingerprint(movie);
        if let Some(state) = existing.get(&movie.id) {
            if state.fingerprint == fp {
                stats.skipped += 1;
                // Only write if sort_order actually changed!
                if state.sort_order != order as i64 {
                    order_only.push((
                        "UPDATE movies SET sort_order = ? WHERE id = ?".to_string(),
                        vec![json!(order), json!(movie.id)],
                    ));
                }
                continue;
            }
        }
        stats.changed += 1;
        let stmts = movie_statements(movie, order, &fp);
        for chunk in stmts.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
    }
    if !order_only.is_empty() {
        for chunk in order_only.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
    }

    // Push TV Shows to D1
    let existing_shows = fetch_show_states().await.unwrap_or_default();
    let new_show_ids: HashSet<&str> = manifest.shows.iter().map(|s| s.id.as_str()).collect();

    for id in existing_shows.keys().filter(|id| !new_show_ids.contains(id.as_str())) {
        let del_stmts = delete_show_stmts(id);
        for chunk in del_stmts.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
        stats.shows_deleted += 1;
    }

    let mut show_order_only: Vec<Stmt> = Vec::new();

    for (order, show) in manifest.shows.iter().enumerate() {
        let fp = show_fingerprint(show);
        if let Some(state) = existing_shows.get(&show.id) {
            if state.fingerprint == fp {
                stats.shows_skipped += 1;
                // Only write if sort_order actually changed!
                if state.sort_order != order as i64 {
                    show_order_only.push((
                        "UPDATE shows SET sort_order = ? WHERE id = ?".to_string(),
                        vec![json!(order), json!(show.id)],
                    ));
                }
                continue;
            }
        }
        stats.shows_changed += 1;
        let stmts = show_statements(show, order, &fp);
        for chunk in stmts.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
    }
    if !show_order_only.is_empty() {
        for chunk in show_order_only.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
    }

    // Only update meta when actual catalog mutations occur to prevent quota drain
    let has_changes = stats.changed > 0
        || stats.deleted > 0
        || stats.shows_changed > 0
        || stats.shows_deleted > 0
        || !order_only.is_empty()
        || !show_order_only.is_empty();

    if has_changes {
        let _ = execute_batch(&[
            upsert_meta("manifest_version", &manifest.version.to_string()),
            upsert_meta("generated_at", &manifest.generated_at),
            upsert_meta("total_movies", &manifest.total_movies.to_string()),
            upsert_meta("total_shows", &manifest.total_shows.to_string()),
            upsert_meta("total_episodes", &manifest.total_episodes.to_string()),
            upsert_meta("total_size", &manifest.total_size.to_string()),
            upsert_meta("published_at", &chrono::Utc::now().to_rfc3339()),
        ])
        .await;
    }

    Ok(stats)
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

/// Statements needed to update one movie and its FTS search index.
fn movie_statements(movie: &Movie, order: usize, fingerprint: &str) -> Vec<Stmt> {
    vec![
        (
            "DELETE FROM movies_fts WHERE id = ?".to_string(),
            vec![json!(movie.id)],
        ),
        upsert_movie(movie, order, fingerprint),
        insert_fts(movie),
    ]
}

/// Search index row for a movie (title + genres, unicode61 tokenizer).
fn insert_fts(m: &Movie) -> Stmt {
    (
        "INSERT INTO movies_fts (id, title, genres) VALUES (?, ?, ?)".to_string(),
        vec![
            json!(m.id),
            json!(m.title),
            json!(m.genres.as_ref().map(|g| json!(g).to_string()).unwrap_or_default()),
        ],
    )
}

fn upsert_movie(m: &Movie, order: usize, fingerprint: &str) -> Stmt {
    (
        "INSERT INTO movies \
         (id, title, year, duration, resolution, codec, bitrate, fps, hdr, \
          dolby_vision, container, file_size, stream, trailer, poster, backdrop, \
          tmdb_id, overview, genres, rating, tmdb_poster_url, tmdb_backdrop_url, \
          badges, sort_order, fingerprint, content_rating) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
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
          sort_order = excluded.sort_order, fingerprint = excluded.fingerprint, \
          content_rating = excluded.content_rating"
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
            json!(fingerprint),
            json!(m.contentRating),
        ],
    )
}

fn delete_show_stmts(show_id: &str) -> Vec<Stmt> {
    vec![
        ("DELETE FROM shows_fts WHERE id = ?".to_string(), vec![json!(show_id)]),
        ("DELETE FROM shows WHERE id = ?".to_string(), vec![json!(show_id)]),
    ]
}

fn show_statements(show: &TvShow, order: usize, fingerprint: &str) -> Vec<Stmt> {
    let genres_json = show.genres.as_ref().map(|g| serde_json::to_string(g).unwrap_or_default());
    let badges_json = serde_json::to_string(&show.badges).unwrap_or_else(|_| "[]".to_string());
    let genres_fts = show.genres.as_deref().unwrap_or(&[]).join(" ");

    vec![
        ("DELETE FROM shows_fts WHERE id = ?".to_string(), vec![json!(show.id)]),
        (
            "INSERT OR REPLACE INTO shows \
             (id, title, first_air_year, overview, poster, backdrop, tmdb_id, genres, rating, \
              tmdb_poster_url, tmdb_backdrop_url, trailer, badges, sort_order, fingerprint, content_rating) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                .to_string(),
            vec![
                json!(show.id),
                json!(show.title),
                json!(show.firstAirYear),
                json!(show.overview),
                json!(show.poster),
                json!(show.backdrop),
                json!(show.tmdbId),
                json!(genres_json),
                json!(show.rating),
                json!(show.tmdbPosterUrl),
                json!(show.tmdbBackdropUrl),
                json!(show.trailer),
                json!(badges_json),
                json!(order),
                json!(fingerprint),
                json!(show.contentRating),
            ],
        ),
        (
            "INSERT INTO shows_fts (id, title, genres) VALUES (?, ?, ?)".to_string(),
            vec![json!(show.id), json!(show.title), json!(genres_fts)],
        ),
    ]
}

/// Stable fingerprint for a movie: hash of its serialized JSON.
fn movie_fingerprint(m: &Movie) -> String {
    let json = serde_json::to_string(m).unwrap_or_default();
    let mut h = DefaultHasher::new();
    json.hash(&mut h);
    format!("{:016x}", h.finish())
}

fn show_fingerprint(s: &TvShow) -> String {
    let json = serde_json::to_string(s).unwrap_or_default();
    let mut h = DefaultHasher::new();
    json.hash(&mut h);
    format!("{:016x}", h.finish())
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(crate) async fn run_in_chunks(stmts: &[Stmt]) -> Result<()> {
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
    let batch: Vec<Value> = statements
        .iter()
        .map(|(sql, params)| json!({ "sql": sql, "params": params }))
        .collect();
    let body = json!({ "batch": batch });
    let parsed = d1_request(body).await?;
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

/// Fetch `id -> D1ItemState` for every show currently in D1.
async fn fetch_show_states() -> Result<HashMap<String, D1ItemState>> {
    let parsed = d1_request(json!({ "sql": "SELECT id, fingerprint, sort_order FROM shows" })).await?;
    let mut out = HashMap::new();
    if let Some(results) = parsed["result"]
        .as_array()
        .and_then(|r| r.first())
        .and_then(|r| r["results"].as_array())
    {
        for row in results {
            if let (Some(id), Some(fp)) = (row["id"].as_str(), row["fingerprint"].as_str()) {
                let sort_order = row["sort_order"].as_i64().unwrap_or(-1);
                out.insert(id.to_string(), D1ItemState { fingerprint: fp.to_string(), sort_order });
            }
        }
    }
    Ok(out)
}

/// Fetch `id -> D1ItemState` for every movie currently in D1.
async fn fetch_movie_states() -> Result<HashMap<String, D1ItemState>> {
    let parsed = d1_request(json!({ "sql": "SELECT id, fingerprint, sort_order FROM movies" })).await?;
    let mut out = HashMap::new();
    if let Some(results) = parsed["result"]
        .as_array()
        .and_then(|r| r.first())
        .and_then(|r| r["results"].as_array())
    {
        for row in results {
            if let (Some(id), Some(fp)) = (row["id"].as_str(), row["fingerprint"].as_str()) {
                let sort_order = row["sort_order"].as_i64().unwrap_or(-1);
                out.insert(id.to_string(), D1ItemState { fingerprint: fp.to_string(), sort_order });
            }
        }
    }
    Ok(out)
}

static D1_CLIENT: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
    reqwest::Client::builder()
        .tcp_keepalive(Some(std::time::Duration::from_secs(60)))
        .pool_max_idle_per_host(10)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

/// POST a query body to the D1 REST API and return the parsed response.
async fn d1_request(body: Value) -> Result<Value> {
    let token = std::env::var("CF_API_TOKEN").context("CF_API_TOKEN not set")?;
    let account_id = std::env::var("CF_ACCOUNT_ID").context("CF_ACCOUNT_ID not set")?;
    let db_id = std::env::var("CF_D1_DATABASE_ID")
        .context("CF_D1_DATABASE_ID not set (add it to your env / .env)")?;

    let url = format!(
        "https://api.cloudflare.com/client/v4/accounts/{}/d1/database/{}/query",
        account_id, db_id
    );

    let response = D1_CLIENT
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Content-Type", "application/json")
        .body(serde_json::to_vec(&body).context("Failed to encode D1 request")?)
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
    Ok(parsed)
}
