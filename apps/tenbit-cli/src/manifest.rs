use anyhow::{Context, Result};
use colored::*;

use crate::utils::format_bytes;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Manifest {
    pub version: u32,
    pub generated_at: String,
    pub total_movies: usize,
    #[serde(default)]
    pub total_shows: usize,
    #[serde(default)]
    pub total_episodes: usize,
    pub total_size: u64,
    pub movies: Vec<Movie>,
    #[serde(default)]
    pub shows: Vec<TvShow>,
}

/// CamelCase field names are intentional — the manifest JSON is consumed
/// directly by the JS frontend (Movie, MovieVersion, AudioTrack, SubtitleTrack).
#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Movie {
    pub id: String,
    pub title: String,
    pub year: u32,
    pub duration: u32,
    pub resolution: String,
    pub codec: String,
    pub bitrate: u32,
    pub fps: f64,
    pub hdr: bool,
    pub dolbyVision: bool,
    pub container: String,
    pub fileSize: u64,
    pub audioTracks: Vec<AudioTrack>,
    pub subtitleTracks: Vec<SubtitleTrack>,
    pub stream: String,
    #[serde(default)]
    pub trailer: Option<String>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub tmdbId: Option<u32>,
    pub overview: Option<String>,
    pub genres: Option<Vec<String>>,
    pub rating: Option<f64>,
    pub tmdbPosterUrl: Option<String>,
    pub tmdbBackdropUrl: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contentRating: Option<String>,
    pub badges: Vec<String>,
    pub versions: Vec<MovieVersion>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TvShow {
    pub id: String,
    pub title: String,
    pub firstAirYear: u32,
    pub overview: Option<String>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub tmdbId: Option<u32>,
    pub genres: Option<Vec<String>>,
    pub rating: Option<f64>,
    pub tmdbPosterUrl: Option<String>,
    pub tmdbBackdropUrl: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contentRating: Option<String>,
    #[serde(default)]
    pub trailer: Option<String>,
    #[serde(default)]
    pub badges: Vec<String>,
    #[serde(default)]
    pub seasons: Vec<TvSeason>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TvSeason {
    pub seasonNumber: u32,
    pub title: Option<String>,
    pub overview: Option<String>,
    pub poster: Option<String>,
    pub tmdbPosterUrl: Option<String>,
    #[serde(default)]
    pub episodes: Vec<TvEpisode>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TvEpisode {
    pub id: String,
    pub episodeNumber: u32,
    pub seasonNumber: u32,
    pub title: String,
    pub overview: Option<String>,
    pub airDate: Option<String>,
    pub stillPath: Option<String>,
    pub tmdbStillUrl: Option<String>,
    pub rating: Option<f64>,
    pub duration: u32,
    pub resolution: String,
    pub codec: String,
    pub bitrate: u32,
    #[serde(default)]
    pub fps: f64,
    pub hdr: bool,
    pub dolbyVision: bool,
    pub container: String,
    pub fileSize: u64,
    pub stream: String,
    #[serde(default)]
    pub audioTracks: Vec<AudioTrack>,
    #[serde(default)]
    pub subtitleTracks: Vec<SubtitleTrack>,
    #[serde(default)]
    pub badges: Vec<String>,
    #[serde(default)]
    pub versions: Vec<EpisodeVersion>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpisodeVersion {
    pub id: String,
    pub label: String,
    pub stream: String,
    pub resolution: String,
    pub codec: String,
    pub bitrate: u32,
    #[serde(default)]
    pub fps: f64,
    pub hdr: bool,
    pub dolbyVision: bool,
    pub container: String,
    pub fileSize: u64,
    #[serde(default)]
    pub audioTracks: Vec<AudioTrack>,
    #[serde(default)]
    pub subtitleTracks: Vec<SubtitleTrack>,
    #[serde(default)]
    pub badges: Vec<String>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MovieVersion {
    pub id: String,
    pub label: String,
    pub stream: String,
    pub resolution: String,
    pub codec: String,
    pub bitrate: u32,
    #[serde(default)]
    pub fps: f64,
    pub hdr: bool,
    pub dolbyVision: bool,
    pub container: String,
    pub fileSize: u64,
    pub audioTracks: Vec<AudioTrack>,
    pub subtitleTracks: Vec<SubtitleTrack>,
    pub badges: Vec<String>,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioTrack {
    pub index: u32,
    pub codec: String,
    pub language: String,
    pub channels: u32,
    pub bitrate: Option<u32>,
    pub isDefault: bool,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleTrack {
    pub index: u32,
    pub language: String,
    pub codec: String,
    pub isDefault: bool,
    pub forced: bool,
    #[serde(rename = "vttUrl", skip_serializing_if = "Option::is_none")]
    pub vtt_url: Option<String>,
}

/// Write manifest to file
pub fn write_manifest(manifest: &Manifest, path: &str) -> Result<()> {
    let json = serde_json::to_string_pretty(manifest)
        .context("Failed to serialize manifest")?;
    std::fs::write(path, json).context("Failed to write manifest")?;
    Ok(())
}

/// Read manifest from file
pub fn read_manifest(path: &str) -> Result<Manifest> {
    let content = std::fs::read_to_string(path)
        .context(format!("Failed to read manifest from {}", path))?;
    let manifest: Manifest =
        serde_json::from_str(&content).context("Failed to parse manifest")?;
    Ok(manifest)
}

/// Repair derived manifest fields that can be fixed safely:
/// empty movie stream paths (from the primary version) and the aggregate
/// counts/size. Returns the number of fields changed.
pub fn repair_manifest(manifest: &mut Manifest) -> usize {
    let mut fixes = 0usize;

    for movie in &mut manifest.movies {
        if movie.stream.is_empty() {
            if let Some(v) = movie.versions.first() {
                movie.stream = v.stream.clone();
                fixes += 1;
            }
        }
    }

    let total_movies = manifest.movies.len();
    let total_shows = manifest.shows.len();
    let total_episodes: usize = manifest
        .shows
        .iter()
        .map(|s| s.seasons.iter().map(|sn| sn.episodes.len()).sum::<usize>())
        .sum();
    let total_size: u64 = manifest
        .movies
        .iter()
        .flat_map(|m| m.versions.iter().map(|v| v.fileSize))
        .sum::<u64>()
        + manifest
            .shows
            .iter()
            .flat_map(|s| {
                s.seasons
                    .iter()
                    .flat_map(|sn| sn.episodes.iter().flat_map(|e| e.versions.iter().map(|v| v.fileSize)))
            })
            .sum::<u64>();

    if manifest.total_movies != total_movies {
        manifest.total_movies = total_movies;
        fixes += 1;
    }
    if manifest.total_shows != total_shows {
        manifest.total_shows = total_shows;
        fixes += 1;
    }
    if manifest.total_episodes != total_episodes {
        manifest.total_episodes = total_episodes;
        fixes += 1;
    }
    if manifest.total_size != total_size {
        manifest.total_size = total_size;
        fixes += 1;
    }

    fixes
}

/// Validate manifest and detect issues
pub async fn run_validate(repair: bool) -> Result<()> {
    println!("{}", "Validating manifest...".bright_cyan().bold());
    println!();

    let mut manifest = read_manifest("manifest.json")?;
    if repair {
        let fixes = repair_manifest(&mut manifest);
        if fixes > 0 {
            write_manifest(&manifest, "manifest.json")?;
            println!(
                "  {} Repaired {} manifest field(s) in manifest.json",
                "✓".bright_green(),
                fixes.to_string().bright_yellow()
            );
            println!();
        } else {
            println!("  {} Nothing to repair", "✓".bright_green());
            println!();
        }
    }

    let mut issues = Vec::new();
    let mut warnings = Vec::new();

    // Check version
    if manifest.version != 1 {
        warnings.push(format!("Manifest version {} (expected 1)", manifest.version));
    }

    // Check each movie
    for movie in &manifest.movies {
        // Check for missing poster
        if movie.poster.is_none() && movie.tmdbPosterUrl.is_none() {
            issues.push(format!("{}: Missing poster", movie.title));
        }

        // Check for missing backdrop
        if movie.backdrop.is_none() && movie.tmdbBackdropUrl.is_none() {
            warnings.push(format!("{}: Missing backdrop", movie.title));
        }

        // Check for missing overview
        if movie.overview.is_none() {
            warnings.push(format!("{}: Missing synopsis", movie.title));
        }

        // Check for missing genres
        if movie.genres.is_none() || movie.genres.as_ref().is_some_and(|g| g.is_empty()) {
            warnings.push(format!("{}: No genres", movie.title));
        }

        // Check for zero duration
        if movie.duration == 0 {
            warnings.push(format!("{}: Duration not set", movie.title));
        }

        // Check stream path exists
        if movie.stream.is_empty() {
            issues.push(format!("{}: Empty stream path", movie.title));
        }

        // Check for missing trailer
        if movie.trailer.is_none() {
            warnings.push(format!(
                "{}: No trailer — upload as trailers/{}.mp4",
                movie.title,
                crate::hf::slugify(&movie.title)
            ));
        }

        // Check versions
        if movie.versions.is_empty() {
            issues.push(format!("{}: No versions", movie.title));
        }
    }

    // Print results
    if issues.is_empty() && warnings.is_empty() {
        println!("  {} Manifest is valid!", "✓".bright_green().bold());
        println!(
            "    {} movies, {} total",
            manifest.total_movies.to_string().bright_yellow(),
            format_bytes(manifest.total_size)
        );
    } else {
        if !issues.is_empty() {
            println!(
                "  {} {} issues found:",
                "✗".bright_red().bold(),
                issues.len().to_string().bright_red()
            );
            for issue in &issues {
                println!("    {} {}", "•".bright_red(), issue.bright_white());
            }
        }

        if !warnings.is_empty() {
            println!();
            println!(
                "  {} {} warnings:",
                "⚠".bright_yellow().bold(),
                warnings.len().to_string().bright_yellow()
            );
            for warning in &warnings {
                println!("    {} {}", "•".bright_yellow(), warning.bright_white());
            }
        }
    }

    println!();
    Ok(())
}

/// Inspect a specific movie
pub async fn run_inspect(movie_id: &str) -> Result<()> {
    let manifest = read_manifest("manifest.json")?;

    let movie = manifest
        .movies
        .iter()
        .find(|m| m.id == movie_id || m.title.to_lowercase() == movie_id.to_lowercase())
        .context(format!("Movie '{}' not found", movie_id))?;

    println!(
        "{} {} ({})",
        "[FILM]".bright_cyan(),
        movie.title.bright_white().bold(),
        movie.year.to_string().bright_yellow()
    );
    println!();
    println!("  {} {}", "ID:".bright_black(), movie.id.bright_white());
    println!(
        "  {} {}",
        "Resolution:".bright_black(),
        movie.resolution.bright_cyan()
    );
    println!(
        "  {} {}",
        "Codec:".bright_black(),
        movie.codec.bright_cyan()
    );
    println!(
        "  {} {}",
        "Bitrate:".bright_black(),
        crate::utils::format_bitrate(movie.bitrate).bright_cyan()
    );
    println!(
        "  {} {}",
        "Container:".bright_black(),
        movie.container.bright_cyan()
    );
    println!(
        "  {} {}",
        "Trailer:".bright_black(),
        movie.trailer.as_deref().unwrap_or("None").bright_cyan()
    );
    println!(
        "  {} {}",
        "HDR:".bright_black(),
        if movie.hdr {
            "Yes".bright_green()
        } else {
            "No".bright_red()
        }
    );
    println!(
        "  {} {}",
        "Dolby Vision:".bright_black(),
        if movie.dolbyVision {
            "Yes".bright_green()
        } else {
            "No".bright_red()
        }
    );
    println!(
        "  {} {}",
        "File Size:".bright_black(),
        format_bytes(movie.fileSize).bright_cyan()
    );
    println!(
        "  {} {}",
        "Badges:".bright_black(),
        movie.badges.join(", ").bright_magenta()
    );

    if let Some(overview) = &movie.overview {
        println!();
        println!("  {} {}", "Synopsis:".bright_black(), overview.bright_white());
    }

    if let Some(genres) = &movie.genres {
        println!(
            "  {} {}",
            "Genres:".bright_black(),
            genres.join(", ").bright_cyan()
        );
    }

    if let Some(rating) = &movie.rating {
        println!(
            "  {} Rating: {:.1}",
            "Rating:".bright_black(),
            rating
        );
    }

    println!();
    println!("  {} {} versions", "Versions:".bright_black(), movie.versions.len().to_string().bright_yellow());
    for version in &movie.versions {
        println!(
            "    {} {} ({}) - {}",
            "•".bright_cyan(),
            version.label.bright_white(),
            version.resolution.bright_cyan(),
            format_bytes(version.fileSize).bright_yellow()
        );
    }

    println!();
    println!("  {} {} audio tracks", "Audio:".bright_black(), movie.audioTracks.len().to_string().bright_yellow());
    for track in &movie.audioTracks {
        println!(
            "    {} {} ({}, {}ch)",
            "•".bright_cyan(),
            track.codec.bright_white(),
            track.language.bright_cyan(),
            track.channels
        );
    }

    if !movie.subtitleTracks.is_empty() {
        println!();
        println!("  {} {} subtitle tracks", "Subtitles:".bright_black(), movie.subtitleTracks.len().to_string().bright_yellow());
        for track in &movie.subtitleTracks {
            println!(
                "    {} {} ({})",
                "•".bright_cyan(),
                track.codec.bright_white(),
                track.language.bright_cyan()
            );
        }
    }

    println!();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repair_manifest_fixes_stream_and_totals() {
        let mut manifest = Manifest {
            version: 1,
            generated_at: "now".into(),
            total_movies: 99,
            total_shows: 99,
            total_episodes: 99,
            total_size: 123,
            movies: vec![serde_json::from_value(serde_json::json!({
                "id": "movies/a.mkv",
                "title": "A",
                "year": 2020,
                "duration": 100,
                "resolution": "1920x1080",
                "codec": "hevc",
                "bitrate": 0,
                "fps": 0.0,
                "hdr": false,
                "dolbyVision": false,
                "container": "mkv",
                "fileSize": 0,
                "audioTracks": [],
                "subtitleTracks": [],
                "stream": "",
                "poster": null,
                "backdrop": null,
                "tmdbId": null,
                "overview": null,
                "genres": null,
                "rating": null,
                "tmdbPosterUrl": null,
                "tmdbBackdropUrl": null,
                "badges": [],
                "versions": [{
                    "id": "1080p",
                    "label": "1080p SDR",
                    "stream": "movies/a.mkv",
                    "resolution": "1920x1080",
                    "codec": "hevc",
                    "bitrate": 0,
                    "hdr": false,
                    "dolbyVision": false,
                    "container": "mkv",
                    "fileSize": 42,
                    "audioTracks": [],
                    "subtitleTracks": [],
                    "badges": []
                }]
            })).unwrap()],
            shows: vec![],
        };
        let fixes = repair_manifest(&mut manifest);
        assert_eq!(fixes, 5); // stream + 4 aggregate fields
        assert_eq!(manifest.movies[0].stream, "movies/a.mkv");
        assert_eq!(manifest.total_movies, 1);
        assert_eq!(manifest.total_shows, 0);
        assert_eq!(manifest.total_episodes, 0);
        assert_eq!(manifest.total_size, 42);
        assert_eq!(repair_manifest(&mut manifest), 0);
    }
}


