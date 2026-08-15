-- Migration 0004: remove favorites (the favorites feature was removed —
-- single-user library, no collection to maintain).

DROP TABLE IF EXISTS favorites;
