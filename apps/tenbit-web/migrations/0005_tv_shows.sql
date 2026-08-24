-- Migration 0005: TV Shows, Seasons, Episodes, and Episode Versions schema for TenBit
--
-- Supports multi-season series, per-episode metadata (stills, overviews, ratings,
-- runtimes), audio/subtitle tracks, and multiple quality versions per episode.

CREATE TABLE IF NOT EXISTS shows (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  first_air_year    INTEGER NOT NULL DEFAULT 0,
  overview          TEXT,
  poster            TEXT,
  backdrop          TEXT,
  tmdb_id           INTEGER,
  genres            TEXT,                        -- JSON array or NULL
  rating            REAL,
  tmdb_poster_url   TEXT,
  tmdb_backdrop_url TEXT,
  badges            TEXT NOT NULL DEFAULT '[]',  -- JSON array
  sort_order        INTEGER NOT NULL DEFAULT 0,
  fingerprint       TEXT
);
CREATE INDEX IF NOT EXISTS idx_shows_title ON shows(title);

CREATE TABLE IF NOT EXISTS seasons (
  id              TEXT PRIMARY KEY,            -- e.g. "breaking-bad-s1"
  show_id         TEXT NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  season_number   INTEGER NOT NULL DEFAULT 1,
  title           TEXT NOT NULL DEFAULT '',
  overview        TEXT,
  poster          TEXT,
  tmdb_poster_url TEXT,
  sort_order      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_seasons_show ON seasons(show_id);
CREATE INDEX IF NOT EXISTS idx_seasons_show_number ON seasons(show_id, season_number);

CREATE TABLE IF NOT EXISTS episodes (
  id                TEXT PRIMARY KEY,            -- e.g. "breaking-bad-s01e01"
  show_id           TEXT NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  season_number     INTEGER NOT NULL DEFAULT 1,
  episode_number    INTEGER NOT NULL DEFAULT 1,
  title             TEXT NOT NULL DEFAULT '',
  overview          TEXT,
  air_date          TEXT,
  still_path        TEXT,
  tmdb_still_url    TEXT,
  rating            REAL,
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
  badges            TEXT NOT NULL DEFAULT '[]',  -- JSON array
  sort_order        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_episodes_show_season ON episodes(show_id, season_number);
CREATE INDEX IF NOT EXISTS idx_episodes_show_ep ON episodes(show_id, season_number, episode_number);

CREATE TABLE IF NOT EXISTS episode_versions (
  id           TEXT PRIMARY KEY,
  episode_id   TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS idx_ep_versions_episode ON episode_versions(episode_id);

-- FTS5 full-text search index for TV shows & episodes
CREATE VIRTUAL TABLE IF NOT EXISTS shows_fts USING fts5(
  id UNINDEXED,
  title,
  genres,
  tokenize = 'unicode61'
);
