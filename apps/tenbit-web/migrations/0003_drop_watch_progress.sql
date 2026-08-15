-- Migration 0003: remove watch progress (continue-watching feature was
-- removed — playback is external via VLC / vidmoly encodes, so there is no
-- in-browser position to persist).

DROP TABLE IF EXISTS watch_progress;
