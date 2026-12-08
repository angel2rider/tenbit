//! Shared encode-matching helpers.
//!
//! Used by the Vidara matcher and the admin server to line a provider's files
//! up with the catalogue: tokens from a release filename, the year, the
//! season/episode pair, and the resolution-tier rule (a 1080p file never lands
//! on a 4K slot).

use anyhow::Result;

use crate::manifest::{self, Manifest};

/// HMAC-SHA256 of `msg` with `secret`, lowercase hex — the stream-URL
/// signature shared with the Worker and used for signed remote uploads.
pub fn hmac_sha256_hex(secret: &str, msg: &str) -> String {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    type HmacSha256 = Hmac<Sha256>;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC can take key of any size");
    mac.update(msg.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

/// The manifest, from the VPS, the working directory or `state/`.
pub fn load_manifest() -> Result<Manifest> {
    for p in &["/opt/tenbit/manifest.json", "manifest.json", "state/manifest.json"] {
        if std::path::Path::new(p).exists() {
            return manifest::read_manifest(p);
        }
    }
    manifest::read_manifest("manifest.json")
}

/// Lowercase alphanumeric tokens of a name ("Jawan.2023.2160p" → jawan, 2023, …).
pub fn normalize_tokens(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

/// The first plausible release year in the tokens.
pub fn extract_year(tokens: &[String]) -> Option<u32> {
    tokens.iter().find_map(|t| {
        if t.len() == 4 {
            if let Ok(y) = t.parse::<u32>() {
                if (1900..=2100).contains(&y) {
                    return Some(y);
                }
            }
        }
        None
    })
}

/// The season/episode pair in the tokens — `s01e02` or `s01` + `e02`.
pub fn extract_season_episode(tokens: &[String]) -> Option<(u32, u32)> {
    for t in tokens {
        if t.starts_with('s') {
            if let Some(e_idx) = t.find('e') {
                if e_idx > 1 && e_idx < t.len() - 1 {
                    if let (Ok(s), Ok(e)) = (t[1..e_idx].parse::<u32>(), t[e_idx + 1..].parse::<u32>()) {
                        if (1..=99).contains(&s) && (1..=999).contains(&e) {
                            return Some((s, e));
                        }
                    }
                }
            }
        }
    }
    for i in 0..tokens.len().saturating_sub(1) {
        let t1 = &tokens[i];
        let t2 = &tokens[i + 1];
        if t1.starts_with('s') && t1.len() >= 2 && t2.starts_with('e') && t2.len() >= 2 {
            if let (Ok(s), Ok(e)) = (t1[1..].parse::<u32>(), t2[1..].parse::<u32>()) {
                if (1..=99).contains(&s) && (1..=999).contains(&e) {
                    return Some((s, e));
                }
            }
        }
    }
    None
}

/// A file matches a movie when every title token is present and the years agree
/// (a missing year on either side is not a conflict).
pub fn file_matches_stream(file_tokens: &[String], movie_title: &str, stream: &str) -> bool {
    let title_tokens = normalize_tokens(movie_title);
    if title_tokens.is_empty() || !title_tokens.iter().all(|t| file_tokens.contains(t)) {
        return false;
    }
    match (extract_year(file_tokens), extract_year(&normalize_tokens(stream))) {
        (Some(fy), Some(sy)) => fy == sy,
        _ => true,
    }
}

/// A file matches a show episode when the season/episode pair agrees and the
/// show's title tokens are present.
pub fn file_matches_show(
    file_tokens: &[String],
    show_title: &str,
    season_num: u32,
    ep_num: u32,
    stream: &str,
) -> bool {
    let stopwords = ["the", "a", "of", "and"];
    let title_tokens: Vec<String> = normalize_tokens(show_title)
        .into_iter()
        .filter(|t| !stopwords.contains(&t.as_str()))
        .collect();

    if let Some((s, e)) = extract_season_episode(file_tokens) {
        if s == season_num && e == ep_num {
            if !title_tokens.is_empty() && title_tokens.iter().all(|t| file_tokens.contains(t)) {
                return true;
            }
        }
    }

    let filename = stream.rsplit('/').next().unwrap_or(stream);
    let stream_tokens = normalize_tokens(filename);
    if let Some((s, e)) = extract_season_episode(&stream_tokens) {
        if s == season_num && e == ep_num {
            if let Some((fs, fe)) = extract_season_episode(file_tokens) {
                if fs == s && fe == e && !title_tokens.is_empty() && title_tokens.iter().all(|t| file_tokens.contains(t)) {
                    return true;
                }
            }
        }
    }

    false
}

/// A file may fill a slot only when its resolution tier is not lower: a 1080p
/// encode can never land on a 4K slot (an unknown tier never blocks).
pub fn tier_allows_link(file_tier: u32, slot_tier: u32) -> bool {
    file_tier == 0 || slot_tier == 0 || file_tier >= slot_tier
}

/// The stream to upload for a movie: the SMALLEST version (a host re-encodes
/// everything anyway, so pushing a 4K remux is wasted bandwidth), with its size
/// and version id.
pub fn pick_upload_stream(movie: &crate::manifest::Movie) -> (String, u64, Option<String>) {
    if movie.versions.is_empty() {
        return (movie.stream.clone(), movie.fileSize, None);
    }
    let mut best_stream = movie.stream.clone();
    let mut best_size = movie.fileSize;
    let mut best_id: Option<String> = None;

    for v in &movie.versions {
        let sz = if v.fileSize > 0 { v.fileSize } else { movie.fileSize };
        if best_size == 0 || (sz > 0 && sz < best_size) {
            best_size = sz;
            best_stream = v.stream.clone();
            best_id = Some(v.id.clone());
        }
    }
    (best_stream, best_size, best_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn season_episode_parses_both_shapes() {
        assert_eq!(extract_season_episode(&normalize_tokens("Friends.S05E01.1080p")), Some((5, 1)));
        assert_eq!(extract_season_episode(&normalize_tokens("Friends S05 E01 1080p")), Some((5, 1)));
        assert_eq!(extract_season_episode(&normalize_tokens("Dune 2021 2160p")), None);
    }

    #[test]
    fn pick_upload_stream_returns_the_smallest_version() {
        let mut movie = crate::manifest::Movie {
            id: "big.mkv".to_string(),
            title: "Big".to_string(),
            year: 2024,
            duration: 1,
            resolution: "3840x2160".to_string(),
            codec: "hevc".to_string(),
            bitrate: 1,
            fps: 24.0,
            hdr: false,
            dolbyVision: false,
            container: "mkv".to_string(),
            fileSize: 40_000_000_000,
            audioTracks: vec![],
            subtitleTracks: vec![],
            stream: "big.mkv".to_string(),
            trailer: None,
            poster: None,
            backdrop: None,
            tmdbId: None,
            overview: None,
            genres: None,
            rating: None,
            tmdbPosterUrl: None,
            tmdbBackdropUrl: None,
            contentRating: None,
            badges: vec![],
            versions: vec![],
        };
        movie.versions = vec![
            crate::manifest::MovieVersion {
                id: "2160p".to_string(),
                label: "4K SDR".to_string(),
                stream: "big-4k.mkv".to_string(),
                resolution: "3840x2160".to_string(),
                codec: "hevc".to_string(),
                bitrate: 1,
                fps: 24.0,
                hdr: false,
                dolbyVision: false,
                container: "mkv".to_string(),
                fileSize: 40_000_000_000,
                audioTracks: vec![],
                subtitleTracks: vec![],
                badges: vec![],
            },
            crate::manifest::MovieVersion {
                id: "1080p".to_string(),
                label: "1080p SDR".to_string(),
                stream: "big-1080.mkv".to_string(),
                resolution: "1920x1080".to_string(),
                codec: "hevc".to_string(),
                bitrate: 1,
                fps: 24.0,
                hdr: false,
                dolbyVision: false,
                container: "mkv".to_string(),
                fileSize: 4_000_000_000,
                audioTracks: vec![],
                subtitleTracks: vec![],
                badges: vec![],
            },
        ];
        let (stream, size, id) = pick_upload_stream(&movie);
        assert_eq!(stream, "big-1080.mkv");
        assert_eq!(size, 4_000_000_000);
        assert_eq!(id.as_deref(), Some("1080p"));
    }

    #[test]
    fn a_lower_resolution_file_never_fills_a_higher_slot() {
        assert!(!tier_allows_link(1080, 2160));
        assert!(tier_allows_link(2160, 2160));
        assert!(tier_allows_link(2160, 1080));
    }

    #[test]
    fn titles_match_on_tokens_and_year() {
        let tokens = normalize_tokens("Jawan.2023.1080p.WEB-DL");
        assert!(file_matches_stream(&tokens, "Jawan", "movies/jawan/Jawan.2023.1080p.mkv"));
        assert!(!file_matches_stream(&tokens, "Jawan", "movies/jawan/Jawan.2005.1080p.mkv"));
    }
}
