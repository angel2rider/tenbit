//! D1 (Cloudflare SQLite) publishing.
//!
//! Mirrors the manifest + vidmoly state into the D1 database so the Worker
//! can serve **strongly-consistent** reads (no KV propagation lag). KV stays
//! as a JSON-blob cache during the transition: every publish writes BOTH the
//! D1 rows and the KV blob, and the Worker reads D1 first, falling back to KV
//! and then the HF bucket.
//!
//! **Incremental:** each movie row carries a `fingerprint` (hash of its
//! serialized JSON). On publish we fetch the existing fingerprints and only
//! rewrite movies that actually changed — a metadata edit rewrites one movie,
//! not the whole catalog. Movies that disappeared from the manifest (and
//! their search-index rows) are deleted.
//!
//! **Search index:** the standalone FTS5 table `movies_fts` (title + genres)
//! is maintained in the same per-movie transaction, so `/api/search` never
//! sees a movie that isn't in the catalog.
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

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::manifest::{AudioTrack, Manifest, Movie, SubtitleTrack, TvShow};
use crate::vidmoly::VidmolyState;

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

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/// Incrementally upsert the manifest into D1: skip unchanged movies & shows, rewrite
/// changed/new ones (including their FTS rows), delete stale ones.
pub async fn push_manifest_to_d1(manifest: &Manifest) -> Result<D1PublishStats> {
    let existing = fetch_movie_fingerprints().await?;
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

    // Meta always upserts (cheap, single statement).
    execute_batch(&[
        upsert_meta("manifest_version", &manifest.version.to_string()),
        upsert_meta("generated_at", &manifest.generated_at),
        upsert_meta("total_movies", &manifest.total_movies.to_string()),
        upsert_meta("total_shows", &manifest.total_shows.to_string()),
        upsert_meta("total_episodes", &manifest.total_episodes.to_string()),
        upsert_meta("total_size", &manifest.total_size.to_string()),
        upsert_meta("published_at", &chrono::Utc::now().to_rfc3339()),
    ])
    .await?;

    let mut order_only: Vec<Stmt> = Vec::new();

    for (order, movie) in manifest.movies.iter().enumerate() {
        let fp = movie_fingerprint(movie);
        if existing.get(&movie.id) == Some(&fp) {
            stats.skipped += 1;
            order_only.push((
                "UPDATE movies SET sort_order = ? WHERE id = ?".to_string(),
                vec![json!(order), json!(movie.id)],
            ));
            continue;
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
    let existing_shows = fetch_show_fingerprints().await.unwrap_or_default();
    let new_show_ids: HashSet<&str> = manifest.shows.iter().map(|s| s.id.as_str()).collect();

    for id in existing_shows.keys().filter(|id| !new_show_ids.contains(id.as_str())) {
        let del_stmts = delete_show_stmts(id);
        for chunk in del_stmts.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
        stats.shows_deleted += 1;
    }

    for (order, show) in manifest.shows.iter().enumerate() {
        let fp = show_fingerprint(show);
        if existing_shows.get(&show.id) == Some(&fp) {
            stats.shows_skipped += 1;
            execute_batch(&[(
                "UPDATE shows SET sort_order = ? WHERE id = ?".to_string(),
                vec![json!(order), json!(show.id)],
            )])
            .await?;
            continue;
        }
        stats.shows_changed += 1;
        let stmts = show_statements(show, order, &fp);
        for chunk in stmts.chunks(MAX_BATCH) {
            execute_batch(chunk).await?;
        }
    }

    Ok(stats)
}

/// Replace the vidmoly link rows with the current state (keyed by stream path).
#[allow(dead_code)]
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

/// All statements needed to replace one movie (delete old rows, upsert new
/// movie + versions + tracks, refresh the FTS search row). One movie == one
/// transaction at the call site.
fn movie_statements(movie: &Movie, order: usize, fingerprint: &str) -> Vec<Stmt> {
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
    out.push(("DELETE FROM movies_fts WHERE id = ?".to_string(), vec![json!(movie.id)]));
    out.push(upsert_movie(movie, order, fingerprint));
    out.push(insert_fts(movie));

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

/// Stable-ish fingerprint for a movie: hash of its serialized JSON. Used to
/// skip unchanged movies on publish. (Hash algorithm may change between Rust
/// versions — the worst case is one full rewrite after a compiler upgrade.)
fn movie_fingerprint(m: &Movie) -> String {
    let json = serde_json::to_string(m).unwrap_or_default();
    let mut h = DefaultHasher::new();
    json.hash(&mut h);
    format!("{:016x}", h.finish())
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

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

fn show_fingerprint(s: &TvShow) -> String {
    let json = serde_json::to_string(s).unwrap_or_default();
    let mut h = DefaultHasher::new();
    json.hash(&mut h);
    format!("{:016x}", h.finish())
}

fn delete_show_stmts(show_id: &str) -> Vec<Stmt> {
    vec![
        ("DELETE FROM shows_fts WHERE id = ?".to_string(), vec![json!(show_id)]),
        (
            "DELETE FROM audio_tracks WHERE owner_type = 'episode' AND owner_id IN (SELECT id FROM episodes WHERE show_id = ?)".to_string(),
            vec![json!(show_id)],
        ),
        (
            "DELETE FROM audio_tracks WHERE owner_type = 'episode_version' AND owner_id IN (SELECT ev.id FROM episode_versions ev JOIN episodes ep ON ev.episode_id = ep.id WHERE ep.show_id = ?)".to_string(),
            vec![json!(show_id)],
        ),
        (
            "DELETE FROM subtitle_tracks WHERE owner_type = 'episode' AND owner_id IN (SELECT id FROM episodes WHERE show_id = ?)".to_string(),
            vec![json!(show_id)],
        ),
        (
            "DELETE FROM subtitle_tracks WHERE owner_type = 'episode_version' AND owner_id IN (SELECT ev.id FROM episode_versions ev JOIN episodes ep ON ev.episode_id = ep.id WHERE ep.show_id = ?)".to_string(),
            vec![json!(show_id)],
        ),
        (
            "DELETE FROM episode_versions WHERE episode_id IN (SELECT id FROM episodes WHERE show_id = ?)".to_string(),
            vec![json!(show_id)],
        ),
        ("DELETE FROM episodes WHERE show_id = ?".to_string(), vec![json!(show_id)]),
        ("DELETE FROM seasons WHERE show_id = ?".to_string(), vec![json!(show_id)]),
        ("DELETE FROM shows WHERE id = ?".to_string(), vec![json!(show_id)]),
    ]
}

fn show_statements(show: &TvShow, order: usize, fingerprint: &str) -> Vec<Stmt> {
    let mut stmts = delete_show_stmts(&show.id);

    let genres_json = show.genres.as_ref().map(|g| serde_json::to_string(g).unwrap_or_default());
    let badges_json = serde_json::to_string(&show.badges).unwrap_or_else(|_| "[]".to_string());

    stmts.push((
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
    ));

    // FTS5 indexing
    let genres_fts = show.genres.as_deref().unwrap_or(&[]).join(" ");
    stmts.push((
        "INSERT INTO shows_fts (id, title, genres) VALUES (?, ?, ?)".to_string(),
        vec![json!(show.id), json!(show.title), json!(genres_fts)],
    ));

    for (s_order, season) in show.seasons.iter().enumerate() {
        let season_id = format!("{}-s{}", show.id, season.seasonNumber);
        stmts.push((
            "INSERT OR REPLACE INTO seasons \
             (id, show_id, season_number, title, overview, poster, tmdb_poster_url, sort_order) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
                .to_string(),
            vec![
                json!(season_id),
                json!(show.id),
                json!(season.seasonNumber),
                json!(season.title.clone().unwrap_or_else(|| format!("Season {}", season.seasonNumber))),
                json!(season.overview),
                json!(season.poster),
                json!(season.tmdbPosterUrl),
                json!(s_order),
            ],
        ));

        for (e_order, ep) in season.episodes.iter().enumerate() {
            let ep_badges = serde_json::to_string(&ep.badges).unwrap_or_else(|_| "[]".to_string());
            stmts.push((
                "INSERT OR REPLACE INTO episodes \
                 (id, show_id, season_number, episode_number, title, overview, air_date, \
                  still_path, tmdb_still_url, rating, duration, resolution, codec, bitrate, \
                  fps, hdr, dolby_vision, container, file_size, stream, badges, sort_order) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    .to_string(),
                vec![
                    json!(ep.id),
                    json!(show.id),
                    json!(ep.seasonNumber),
                    json!(ep.episodeNumber),
                    json!(ep.title),
                    json!(ep.overview),
                    json!(ep.airDate),
                    json!(ep.stillPath),
                    json!(ep.tmdbStillUrl),
                    json!(ep.rating),
                    json!(ep.duration),
                    json!(ep.resolution),
                    json!(ep.codec),
                    json!(ep.bitrate),
                    json!(ep.fps),
                    json!(i32::from(ep.hdr)),
                    json!(i32::from(ep.dolbyVision)),
                    json!(ep.container),
                    json!(ep.fileSize),
                    json!(ep.stream),
                    json!(ep_badges),
                    json!(e_order),
                ],
            ));

            for t in &ep.audioTracks {
                stmts.push(insert_audio("episode", &ep.id, t));
            }
            for t in &ep.subtitleTracks {
                stmts.push(insert_subtitle("episode", &ep.id, t));
            }

            for (v_order, v) in ep.versions.iter().enumerate() {
                let version_db_id = format!("{}-{}", ep.id, v.id);
                let v_badges = serde_json::to_string(&v.badges).unwrap_or_else(|_| "[]".to_string());
                stmts.push((
                    "INSERT OR REPLACE INTO episode_versions \
                     (id, episode_id, label, stream, resolution, codec, bitrate, fps, hdr, dolby_vision, container, file_size, badges, sort_order) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                        .to_string(),
                    vec![
                        json!(version_db_id),
                        json!(ep.id),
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
                        json!(v_badges),
                        json!(v_order),
                    ],
                ));

                for t in &v.audioTracks {
                    stmts.push(insert_audio("episode_version", &version_db_id, t));
                }
                for t in &v.subtitleTracks {
                    stmts.push(insert_subtitle("episode_version", &version_db_id, t));
                }
            }
        }
    }

    stmts
}

/// Fetch `id -> fingerprint` for every show currently in D1.
async fn fetch_show_fingerprints() -> Result<HashMap<String, String>> {
    let parsed = d1_request(json!({ "sql": "SELECT id, fingerprint FROM shows" })).await?;
    let mut out = HashMap::new();
    if let Some(results) = parsed["result"]
        .as_array()
        .and_then(|r| r.first())
        .and_then(|r| r["results"].as_array())
    {
        for row in results {
            if let (Some(id), Some(fp)) = (row["id"].as_str(), row["fingerprint"].as_str()) {
                out.insert(id.to_string(), fp.to_string());
            }
        }
    }
    Ok(out)
}

/// Fetch `id -> fingerprint` for every movie currently in D1.
async fn fetch_movie_fingerprints() -> Result<HashMap<String, String>> {
    let parsed = d1_request(json!({ "sql": "SELECT id, fingerprint FROM movies" })).await?;
    let mut out = HashMap::new();
    if let Some(results) = parsed["result"]
        .as_array()
        .and_then(|r| r.first())
        .and_then(|r| r["results"].as_array())
    {
        for row in results {
            if let (Some(id), Some(fp)) = (row["id"].as_str(), row["fingerprint"].as_str()) {
                out.insert(id.to_string(), fp.to_string());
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
