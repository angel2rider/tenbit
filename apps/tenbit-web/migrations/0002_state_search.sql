-- Migration 0002: incremental sync fingerprint, full-text search, and
-- user-state tables (favorites + watch progress) in D1.

-- 1. Per-movie fingerprint — lets the CLI skip unchanged movies on publish
--    (incremental sync) instead of rewriting every movie every time.
ALTER TABLE movies ADD COLUMN fingerprint TEXT;

-- 2. FTS5 search index (standalone — the CLI maintains it on publish).
--    `id` is stored unindexed so we can select it back; title + genres are
--    what gets matched (unicode61 tokenizer handles Unicode titles).
CREATE VIRTUAL TABLE IF NOT EXISTS movies_fts USING fts5(
  id UNINDEXED,
  title,
  genres,
  tokenize = 'unicode61'
);

-- 3. Favorites (single-user project — no user column needed).
CREATE TABLE IF NOT EXISTS favorites (
  movie_id TEXT PRIMARY KEY,
  added_at TEXT NOT NULL
);

-- 4. Watch progress (single-user). One row per movie; `version_id` records
--    which quality was being watched so playback resumes in the same spot.
CREATE TABLE IF NOT EXISTS watch_progress (
  movie_id   TEXT PRIMARY KEY,
  version_id TEXT NOT NULL DEFAULT '',
  position   REAL NOT NULL DEFAULT 0,
  duration   REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
