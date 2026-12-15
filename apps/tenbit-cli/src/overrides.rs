//! Metadata overrides store.
//!
//! The auto-detected metadata (from filename, ffprobe, TMDb) is usually right,
//! but sometimes wrong (wrong TMDb match, wrong year, bad title). Rather than
//! editing the scanner, users should be able to *correct* metadata and have
//! those corrections survive every future sync.
//!
//! This module provides a persistent `overrides.json` file, keyed by movie id
//! (the first version's stream path — stable as long as the file exists).
//! Overrides are applied *after* enrichment and merging, so they always win
//! over auto-detected data.
//!
//! Supported corrections:
//! - title, year, tmdbId (re-match), overview, genres, rating
//! - poster / backdrop (explicit URLs or bucket paths)
//! - badges (replacement list)
//! - trailer (explicit assignment)
//! - hidden (exclude from library entirely)
//! - noMerge (never merge this movie with others sharing a TMDb id)
//! - per-version: label + hidden

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::manifest::Movie;

pub const OVERRIDES_FILE: &str = "overrides.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Overrides {
    pub version: u32,
    #[serde(default)]
    pub movies: HashMap<String, MovieOverride>,
    #[serde(default)]
    pub shows: HashMap<String, ShowOverride>,
}

impl Default for Overrides {
    fn default() -> Self {
        Self {
            version: 1,
            movies: HashMap::new(),
            shows: HashMap::new(),
        }
    }
}

/// CamelCase fields are intentional — the overrides JSON is shared with the
/// admin UI (MovieOverride + VersionOverride).
#[allow(non_snake_case)]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MovieOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmdbId: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genres: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub poster: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backdrop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badges: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trailer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contentRating: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub noMerge: Option<bool>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub versions: HashMap<String, VersionOverride>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VersionOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ShowOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub firstAirYear: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmdbId: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genres: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub poster: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backdrop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badges: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trailer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contentRating: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
}

impl Overrides {
    /// Load overrides from disk. Missing file -> empty overrides.
    pub fn load() -> Result<Self> {
        match std::fs::read_to_string(OVERRIDES_FILE) {
            Ok(content) => {
                let overrides: Overrides = serde_json::from_str(&content)
                    .context("Failed to parse overrides.json")?;
                Ok(overrides)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e).context("Failed to read overrides.json"),
        }
    }

    /// Save overrides to disk (pretty-printed).
    pub fn save(&self) -> Result<()> {
        let json = serde_json::to_string_pretty(self).context("Failed to serialize overrides")?;
        std::fs::write(OVERRIDES_FILE, json).context("Failed to write overrides.json")?;
        Ok(())
    }

    /// Remove any overrides whose movie or show id no longer exists in the
    /// bucket (the physical source of truth — unlike the manifest, this is not
    /// affected by hidden/merged filtering). Returns the number removed.
    ///
    /// `live_paths` should be every file path present in the bucket, and
    /// `live_show_ids` every discovered TV show slug.
    pub fn prune_missing(
        &mut self,
        live_paths: &HashSet<String>,
        live_show_ids: &HashSet<String>,
    ) -> usize {
        let before = self.movies.len() + self.shows.len();
        self.movies.retain(|id, _| live_paths.contains(id));
        self.shows.retain(|id, _| live_show_ids.contains(id));
        before - (self.movies.len() + self.shows.len())
    }
}

/// Resolve the override that applies to a movie.
///
/// Overrides are keyed by the *first version's stream path* (movie id). Because
/// merging can promote a different movie to be the parent, we also fall back to
/// any of the movie's version stream paths — so an override keyed by any of the
/// physical files still applies after a merge.
pub fn resolve_override<'a>(
    overrides: &'a Overrides,
    movie: &Movie,
) -> Option<&'a MovieOverride> {
    if let Some(ov) = overrides.movies.get(&movie.id) {
        return Some(ov);
    }
    for v in &movie.versions {
        if let Some(ov) = overrides.movies.get(&v.stream) {
            return Some(ov);
        }
    }
    None
}

/// Apply a single movie override onto a Movie, mutating it in place.
pub fn apply_movie_override(movie: &mut Movie, ov: &MovieOverride) {
    if let Some(t) = &ov.title {
        movie.title = t.clone();
    }
    if let Some(y) = ov.year {
        movie.year = y;
    }
    if let Some(t) = ov.tmdbId {
        movie.tmdbId = Some(t);
    }
    if let Some(o) = &ov.overview {
        movie.overview = Some(o.clone());
    }
    if let Some(g) = &ov.genres {
        movie.genres = Some(g.clone());
    }
    if let Some(r) = ov.rating {
        movie.rating = Some(r);
    }
    if let Some(p) = &ov.poster {
        movie.poster = Some(p.clone());
        movie.tmdbPosterUrl = Some(p.clone());
    }
    if let Some(b) = &ov.backdrop {
        movie.backdrop = Some(b.clone());
        movie.tmdbBackdropUrl = Some(b.clone());
    }
    if let Some(b) = &ov.badges {
        movie.badges = b.clone();
    }
    if let Some(t) = &ov.trailer {
        movie.trailer = Some(t.clone());
    }
    if let Some(cr) = &ov.contentRating {
        movie.contentRating = Some(cr.clone());
    }

    // Version-level overrides keyed by stream path. Hidden versions are marked
    // with a `-hidden` suffix on the version id so filtering is stable across
    // syncs (they're dropped from the final manifest by the callers).
    for version in &mut movie.versions {
        if let Some(vov) = ov.versions.get(&version.stream) {
            if let Some(label) = &vov.label {
                version.label = label.clone();
            }
            if let Some(hidden) = vov.hidden {
                if hidden && !version.id.ends_with("-hidden") {
                    version.id = format!("{}-hidden", version.id);
                }
                if !hidden {
                    version.id = version.id.trim_end_matches("-hidden").to_string();
                }
            }
        }
    }
}

/// Set of movie ids that must never be merged with others (noMerge).
///
/// Resolved through the same `resolve_override` fallback used everywhere else,
/// so a noMerge override keyed by *any* of the movie's stream paths is honored
/// during merge — not just one keyed by the primary movie id.
pub fn no_merge_ids(movies: &[Movie], overrides: &Overrides) -> HashSet<String> {
    movies
        .iter()
        .filter(|m| {
            resolve_override(overrides, m)
                .and_then(|ov| ov.noMerge)
                .unwrap_or(false)
        })
        .map(|m| m.id.clone())
        .collect()
}

/// Apply title / year / tmdbId / noMerge overrides *before* merging so merge
/// decisions use corrected values. Mutates movies in place.
///
/// Title + year are applied too, not just tmdbId: the admin panel lets a user
/// rename a mis-detected duplicate to match the "real" movie (e.g. two Jawan
/// files detected as two movies), and the title-based merge fallback in the
/// scanner needs to see that corrected name to group them.
pub fn apply_pre_merge(movies: &mut [Movie], overrides: &Overrides) {
    for movie in movies.iter_mut() {
        if let Some(ov) = resolve_override(overrides, movie) {
            if let Some(t) = &ov.title {
                movie.title = t.clone();
            }
            if let Some(y) = ov.year {
                movie.year = y;
            }
            if let Some(t) = ov.tmdbId {
                movie.tmdbId = Some(t);
            }
        }
    }
}

/// Apply full overrides to a list of movies in place (post-merge), then remove
/// hidden versions and hidden movies.
pub fn apply_post_merge(movies: &mut Vec<Movie>, overrides: &Overrides) {
    for movie in movies.iter_mut() {
        if let Some(ov) = resolve_override(overrides, movie) {
            apply_movie_override(movie, ov);
        }
        // Remove hidden versions
        movie.versions.retain(|v| !v.id.ends_with("-hidden"));
    }
    // Remove hidden movies
    movies.retain(|m| {
        !resolve_override(overrides, m)
            .and_then(|ov| ov.hidden)
            .unwrap_or(false)
    });
}

/// Clone of a movie with its override applied (for preview without syncing).
pub fn effective_movie(movie: &Movie, ov: Option<&MovieOverride>) -> Movie {
    let mut clone = movie.clone();
    if let Some(ov) = ov {
        apply_movie_override(&mut clone, ov);
        clone.versions.retain(|v| !v.id.ends_with("-hidden"));
    }
    clone
}

/// Resolve the override that applies to a TV show.
pub fn resolve_show_override<'a>(
    overrides: &'a Overrides,
    show: &crate::manifest::TvShow,
) -> Option<&'a ShowOverride> {
    overrides.shows.get(&show.id)
}

/// Apply a single show override onto a TvShow, mutating it in place.
pub fn apply_show_override(show: &mut crate::manifest::TvShow, ov: &ShowOverride) {
    if let Some(t) = &ov.title {
        show.title = t.clone();
    }
    if let Some(y) = ov.firstAirYear {
        show.firstAirYear = y;
    }
    if let Some(t) = ov.tmdbId {
        show.tmdbId = Some(t);
    }
    if let Some(o) = &ov.overview {
        show.overview = Some(o.clone());
    }
    if let Some(g) = &ov.genres {
        show.genres = Some(g.clone());
    }
    if let Some(r) = ov.rating {
        show.rating = Some(r);
    }
    if let Some(p) = &ov.poster {
        show.poster = Some(p.clone());
        show.tmdbPosterUrl = Some(p.clone());
    }
    if let Some(b) = &ov.backdrop {
        show.backdrop = Some(b.clone());
        show.tmdbBackdropUrl = Some(b.clone());
    }
    if let Some(b) = &ov.badges {
        show.badges = b.clone();
    }
    if let Some(t) = &ov.trailer {
        show.trailer = Some(t.clone());
    }
    if let Some(cr) = &ov.contentRating {
        show.contentRating = Some(cr.clone());
    }
}

/// Clone of a TV show with its override applied.
pub fn effective_show(show: &crate::manifest::TvShow, ov: Option<&ShowOverride>) -> crate::manifest::TvShow {
    let mut clone = show.clone();
    if let Some(ov) = ov {
        apply_show_override(&mut clone, ov);
    }
    clone
}

/// Apply full show overrides in place, then remove hidden shows from the
/// published catalog (mirrors `apply_post_merge` for movies).
pub fn apply_post_merge_shows(
    shows: &mut Vec<crate::manifest::TvShow>,
    overrides: &Overrides,
) {
    for show in shows.iter_mut() {
        if let Some(ov) = overrides.shows.get(&show.id) {
            apply_show_override(show, ov);
        }
    }
    shows.retain(|show| {
        !overrides
            .shows
            .get(&show.id)
            .and_then(|ov| ov.hidden)
            .unwrap_or(false)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn show(id: &str) -> crate::manifest::TvShow {
        crate::manifest::TvShow {
            id: id.to_string(),
            title: id.to_string(),
            firstAirYear: 2020,
            overview: None,
            poster: None,
            backdrop: None,
            tmdbId: None,
            genres: None,
            rating: None,
            tmdbPosterUrl: None,
            tmdbBackdropUrl: None,
            contentRating: None,
            trailer: None,
            badges: vec![],
            seasons: vec![],
        }
    }

    #[test]
    fn prune_missing_removes_stale_show_overrides_too() {
        let mut ov = Overrides::default();
        ov.movies.insert("movies/live.mkv".into(), MovieOverride::default());
        ov.movies.insert("movies/gone.mkv".into(), MovieOverride::default());
        ov.shows.insert("live-show".into(), ShowOverride::default());
        ov.shows.insert("gone-show".into(), ShowOverride::default());

        let live_paths: HashSet<String> = ["movies/live.mkv".to_string()].into_iter().collect();
        let live_shows: HashSet<String> = ["live-show".to_string()].into_iter().collect();
        let pruned = ov.prune_missing(&live_paths, &live_shows);
        assert_eq!(pruned, 2);
        assert!(ov.movies.contains_key("movies/live.mkv"));
        assert!(ov.shows.contains_key("live-show"));
        assert!(!ov.movies.contains_key("movies/gone.mkv"));
        assert!(!ov.shows.contains_key("gone-show"));
    }

    #[test]
    fn hidden_shows_are_filtered_from_published_catalog() {
        let mut ov = Overrides::default();
        ov.shows.insert(
            "hidden-show".into(),
            ShowOverride { hidden: Some(true), ..Default::default() },
        );
        ov.shows.insert(
            "renamed-show".into(),
            ShowOverride { title: Some("Renamed".into()), ..Default::default() },
        );
        let mut shows = vec![show("keep"), show("hidden-show"), show("renamed-show")];
        apply_post_merge_shows(&mut shows, &ov);
        let ids: Vec<&str> = shows.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["keep", "renamed-show"]);
        assert_eq!(shows[1].title, "Renamed");
    }
}
