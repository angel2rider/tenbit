-- Migration 0006: Add content_rating to movies and shows tables
ALTER TABLE movies ADD COLUMN content_rating TEXT;
ALTER TABLE shows ADD COLUMN content_rating TEXT;
