-- Migration 0007: sync schema with the CLI's D1 upserts (d1.rs).
--
-- The incremental publisher inserts:
--   movies.fingerprint  (added to movies by no migration; the old
--                        account DB received it via a manual ALTER)
--   shows.trailer       (same story — shows gained a trailer field
--                        in code without a migration)
-- On a fresh database the publish batch failed with
-- "table shows has no column named trailer" and rolled back entirely.
-- Additive only; safe on databases that already have either column
-- never re-runs (wrangler tracks applied migrations).

ALTER TABLE movies ADD COLUMN fingerprint TEXT;
ALTER TABLE shows ADD COLUMN trailer TEXT;
