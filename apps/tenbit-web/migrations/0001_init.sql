-- Migration 0001: Initial D1 schema for the TenBit catalog.
--
-- Mirrors the manifest data model (movies / versions / audio / subtitles)
-- so the Worker can serve strongly-consistent reads, while KV remains a
-- cache during the transition. The CLI (Rust) upserts rows into these tables
-- via the Cloudflare D1 REST API on every publish; the Worker reassembles the
-- manifest JSON shape from these rows.

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS movies (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  year              INTEGER NOT NULL DEFAULT 0,
  duration          INTEGER NOT NULL DEFAULT 0,
  resolution        TEXT NOT NULL DEFAULT '',
  codec             TEXT NOT NULL DEFAULT '',
  bitrate           INTEGER NOT NULL DEFAULT 0,
  fps               REAL NOT NULL DEFAULT 0,
  hdr               INTEGER NOT NULL DEFAULT 0,
  dolby_vision      INTEGER NOT NULL DEFAULT 0,
  container         TEXT NOT NULL DEFAULT '',
  file_size         INTEGER NOT NULL DEFAULT 0,
  stream            TEXT NOT NULL DEFAULT '',
  trailer           TEXT,
  poster            TEXT,
  backdrop          TEXT,
  tmdb_id           INTEGER,
  overview          TEXT,
  genres            TEXT,                        -- JSON array or NULL
  rating            REAL,
  tmdb_poster_url   TEXT,
  tmdb_backdrop_url TEXT,
  badges            TEXT NOT NULL DEFAULT '[]',  -- JSON array
  sort_order        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_movies_title ON movies(title);

CREATE TABLE IF NOT EXISTS versions (
  id           TEXT PRIMARY KEY,
  movie_id     TEXT NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
  label        TEXT NOT NULL DEFAULT '',
  stream       TEXT NOT NULL DEFAULT '',
  resolution   TEXT NOT NULL DEFAULT '',
  codec        TEXT NOT NULL DEFAULT '',
  bitrate      INTEGER NOT NULL DEFAULT 0,
  fps          REAL NOT NULL DEFAULT 0,
  hdr          INTEGER NOT NULL DEFAULT 0,
  dolby_vision INTEGER NOT NULL DEFAULT 0,
  container    TEXT NOT NULL DEFAULT '',
  file_size    INTEGER NOT NULL DEFAULT 0,
  badges       TEXT NOT NULL DEFAULT '[]',
  sort_order   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_versions_movie ON versions(movie_id);

CREATE TABLE IF NOT EXISTS audio_tracks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL,            -- 'movie' (primary version) | 'version'
  owner_id   TEXT NOT NULL,
  idx        INTEGER NOT NULL DEFAULT 0,
  codec      TEXT NOT NULL DEFAULT '',
  language   TEXT NOT NULL DEFAULT '',
  channels   INTEGER NOT NULL DEFAULT 0,
  bitrate    INTEGER,
  is_default INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_audio_owner ON audio_tracks(owner_type, owner_id);

CREATE TABLE IF NOT EXISTS subtitle_tracks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL,
  owner_id   TEXT NOT NULL,
  idx        INTEGER NOT NULL DEFAULT 0,
  language   TEXT NOT NULL DEFAULT '',
  codec      TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  forced     INTEGER NOT NULL DEFAULT 0,
  vtt_url    TEXT
);
CREATE INDEX IF NOT EXISTS idx_sub_owner ON subtitle_tracks(owner_type, owner_id);

CREATE TABLE IF NOT EXISTS vidmoly_links (
  stream_path TEXT PRIMARY KEY,
  file_code   TEXT NOT NULL DEFAULT '',
  embed_url   TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT '',
  canplay     INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT ''
);
