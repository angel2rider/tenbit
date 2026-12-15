use anyhow::{Context, Result};
use chrono::Datelike;
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct HfFileEntry {
    pub rfilename: String,
    pub size: Option<u64>,
}

/// Raw entry shape returned by the HF bucket tree API.
#[derive(Debug, Deserialize)]
struct HfTreeEntry {
    #[serde(rename = "type")]
    entry_type: String,
    path: String,
    size: Option<u64>,
}

pub struct HfClient {
    token: String,
    repo_id: String,
    http: reqwest::Client,
}

impl HfClient {
    pub fn new(token: &str, repo_id: &str) -> Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .context("Failed to build HTTP client")?;
        Ok(Self {
            token: token.to_string(),
            repo_id: repo_id.to_string(),
            http,
        })
    }

    /// Get the CDN URL for a file by following the 302 redirect from the resolve endpoint.
    /// The returned URL is self-signed and requires no auth headers — perfect for ffprobe.
    ///
    /// The file path is percent-encoded per segment (like the worker's proxy),
    /// so filenames containing URL-special characters — `#` (fragment
    /// delimiter), `?`, `%`, `&`, spaces — resolve correctly. A raw `#` in the
    /// path would truncate the URL at the fragment and HF would 404.
    pub async fn get_cdn_url(&self, file_path: &str) -> Result<String> {
        let encoded = crate::vidmoly::urlencode_path(file_path);
        let resolve_url = format!(
            "https://huggingface.co/buckets/{}/resolve/{}?download=true",
            self.repo_id, encoded
        );

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .context("Failed to build HTTP client")?;

        let response = client
            .get(&resolve_url)
            .header("Authorization", format!("Bearer {}", self.token))
            .send()
            .await
            .context("Failed to request resolve URL")?;

        // Follow the 302 redirect to get the CDN URL
        let cdn_url = response
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
            .context(format!(
                "No redirect from resolve URL (status: {}). Check that the file exists and the token has access.",
                response.status()
            ))?;

        Ok(cdn_url)
    }

    /// Download a small file (state JSON, < a few MB) from the bucket as raw
    /// bytes. Returns `None` when the file doesn't exist (404). Used to pull
    /// the shared overrides/vidmoly state before a sync.
    pub async fn download_bytes(&self, file_path: &str) -> Result<Option<Vec<u8>>> {
        let encoded = crate::vidmoly::urlencode_path(file_path);
        let url = format!(
            "https://huggingface.co/buckets/{}/resolve/{}?download=true",
            self.repo_id, encoded
        );
        let response = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .send()
            .await
            .context("Failed to download state file")?;
        match response.status() {
            reqwest::StatusCode::NOT_FOUND => Ok(None),
            s if s.is_success() => {
                let bytes = response.bytes().await.context("Failed to read response body")?;
                Ok(Some(bytes.to_vec()))
            }
            s => anyhow::bail!("Download failed with status {}", s),
        }
    }

fn parse_next_link(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let link_header = headers.get(reqwest::header::LINK)?.to_str().ok()?;
    for part in link_header.split(',') {
        let trimmed = part.trim();
        if trimmed.contains("rel=\"next\"") || trimmed.contains("rel=next") {
            if let Some(start) = trimmed.find('<') {
                if let Some(end) = trimmed.find('>') {
                    if start < end {
                        let target = &trimmed[start + 1..end];
                        if target.starts_with("http://") || target.starts_with("https://") {
                            return Some(target.to_string());
                        } else if target.starts_with('/') {
                            return Some(format!("https://huggingface.co{}", target));
                        } else {
                            return Some(target.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

    /// List all files in the bucket directly via the HF HTTP API,
    /// following RFC 5988 `Link: <...>; rel="next"` pagination so buckets
    /// exceeding 1,000 files (such as trailers, TV shows, and subtitles)
    /// are fully retrieved.
    pub async fn list_files(&self) -> Result<Vec<HfFileEntry>> {
        let mut all_files = Vec::new();
        let mut next_url = Some(format!(
            "https://huggingface.co/api/buckets/{}/tree?recursive=true",
            self.repo_id
        ));

        while let Some(url) = next_url {
            let response = self
                .http
                .get(&url)
                .header("Authorization", format!("Bearer {}", self.token))
                .send()
                .await
                .context("Failed to list bucket files")?;

            if !response.status().is_success() {
                anyhow::bail!(
                    "Bucket listing failed ({}). Check that HF_TOKEN is valid and the bucket exists.",
                    response.status()
                );
            }

            next_url = Self::parse_next_link(response.headers());

            let entries: Vec<HfTreeEntry> = response
                .json()
                .await
                .context("Failed to parse bucket file listing")?;

            for e in entries {
                if e.entry_type == "file" {
                    all_files.push(HfFileEntry {
                        rfilename: e.path,
                        size: e.size,
                    });
                }
            }
        }

        Ok(all_files)
    }
}

/// Upper bound for a plausible release year — anything newer is a title number
/// (e.g. "2049" in Blade Runner 2049), not a release year.
pub(crate) fn max_plausible_year() -> u32 {
    chrono::Utc::now().year() as u32 + 1
}

/// Is this 4-digit number a plausible release year?
fn is_plausible_year(n: u32) -> bool {
    (1900..=max_plausible_year()).contains(&n)
}

/// Convert a movie title into the trailer filename slug.
///
/// Must match the frontend convention in `apps/tenbit-web/src/lib/api.ts`:
/// lowercase, replace any run of non-alphanumeric characters with a single
/// dash, then strip leading/trailing dashes.
///   "Avengers: Endgame" -> "avengers-endgame"
///   "K.G.F - Chapter 1" -> "k-g-f-chapter-1"
pub fn slugify(title: &str) -> String {
    let lower = title.to_lowercase();
    let mut slug = String::with_capacity(lower.len());
    let mut last_was_dash = false;
    for c in lower.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
            last_was_dash = false;
        } else if !last_was_dash && !slug.is_empty() {
            slug.push('-');
            last_was_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

/// Return the bucket paths of all trailer files (anything under `trailers/`).
pub fn list_trailer_files(files: &[HfFileEntry]) -> Vec<String> {
    let video_extensions = ["mp4", "mkv", "mov", "webm", "m4v"];
    files
        .iter()
        .map(|f| f.rfilename.as_str())
        .filter(|p| {
            let lower = p.to_lowercase();
            lower.starts_with("trailers/")
                && video_extensions.iter().any(|ext| lower.ends_with(&format!(".{}", ext)))
        })
        .map(|s| s.to_string())
        .collect()
}

/// Discover movie folders from the file listing (excluding TV show episodes and trailers)
pub fn discover_movies(files: &[HfFileEntry]) -> Vec<MovieFolder> {
    let video_extensions = ["mkv", "mp4", "avi", "mov", "webm", "m4v"];
    let mut folders: std::collections::HashMap<String, MovieFolder> =
        std::collections::HashMap::new();

    for file in files {
        let filename = &file.rfilename;

        // Skip trailers and direct-HF conversion outputs (web/ mirrors of
        // real catalog files — the webstreams map layers them onto the
        // original movie/episode instead of adding duplicate catalog entries).
        let lower_filename = filename.to_lowercase();
        if lower_filename.starts_with("trailers/") || lower_filename.starts_with("web/") {
            continue;
        }

        let is_video = video_extensions.iter().any(|ext| {
            filename.to_lowercase().ends_with(&format!(".{}", ext))
        });

        if !is_video {
            continue;
        }

        // Skip TV episodes — they are handled by discover_tv_shows
        if parse_episode_info(filename).is_some() {
            continue;
        }

        let movie_name = extract_movie_name(filename);

        let folder = folders
            .entry(movie_name.clone())
            .or_insert_with(|| MovieFolder {
                name: movie_name.clone(),
                video_files: vec![],
                poster: None,
                backdrop: None,
            });

        folder.video_files.push(VideoFile {
            path: filename.clone(),
            filename: filename.clone(),
            size: file.size,
        });
    }

    folders.into_values().collect()
}

/// Parsed episode information extracted from a video filename or path
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct ParsedEpisode {
    pub show_name: String,
    pub season_number: u32,
    pub episode_number: u32,
    pub episode_title: Option<String>,
    pub year: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct TvShowFolder {
    pub show_name: String,
    pub first_air_year: Option<u32>,
    pub seasons: Vec<TvSeasonFolder>,
}

#[derive(Debug, Clone)]
pub struct TvSeasonFolder {
    pub season_number: u32,
    pub episodes: Vec<TvEpisodeFile>,
}

#[derive(Debug, Clone)]
pub struct TvEpisodeFile {
    pub episode_number: u32,
    pub episode_title: Option<String>,
    pub video_files: Vec<VideoFile>,
}

fn extract_season_from_folder(name: &str) -> Option<u32> {
    let lower = name.trim().to_lowercase();
    // 1. "Season 01" / "Season1"
    if let Some(rest) = lower.strip_prefix("season") {
        let trimmed = rest.trim_matches(|c: char| !c.is_ascii_digit());
        if let Ok(num) = trimmed.parse::<u32>() {
            return Some(num);
        }
    }
    // 2. "S1" / "S02"
    if let Some(rest) = lower.strip_prefix('s') {
        if let Ok(num) = rest.trim().parse::<u32>() {
            return Some(num);
        }
    }
    // 3. Embedded "S01" / "S1" tag in folder name (e.g. "Reacher.S01.2160p...")
    let re_s = regex::Regex::new(r"(?i)(?:^|[.\s_\-\(\[])[sS](\d{1,2})(?:[.\s_\-\)\]]|$)").ok()?;
    if let Some(caps) = re_s.captures(&lower) {
        if let Ok(num) = caps[1].parse::<u32>() {
            return Some(num);
        }
    }
    None
}

/// Extract a clean TV show title from a filename or folder name.
/// Matches the movie extraction logic by stripping site prefixes, season tags,
/// release groups, codecs, and scene quality markers.
pub fn clean_show_name(raw: &str) -> String {
    // Strip file extension only if it's a known video/archive extension
    let name = if let Some((base, ext)) = raw.rsplit_once('.') {
        let ext_lower = ext.to_lowercase();
        if matches!(ext_lower.as_str(), "mkv" | "mp4" | "avi" | "mov" | "webm" | "m4v" | "ts" | "zip" | "rar") {
            base
        } else {
            raw
        }
    } else {
        raw
    };

    // Normalize: replace underscores and dots with spaces
    let mut normalized = name.replace(['.', '_'], " ");
    // ASCII-only lowercase: byte lengths never change, so positions found in
    // `lower` are valid indices into `normalized` (full Unicode lowercase
    // can expand characters like 'İ' and shift every later index).
    let mut lower = normalized.to_ascii_lowercase();

    // Step 1: Remove site prefixes like "www.1TamilMV.cards - TITLE..."
    if let Some(pos) = lower.find(" - ") {
        let prefix = &lower[..pos];
        if prefix.starts_with("www.")
            || prefix.contains("1tamilmv")
            || prefix.contains("tamilyogi")
            || prefix.contains("isaimini")
            || prefix.contains("moviesda")
            || prefix.contains("todaypk")
        {
            normalized = normalized[pos + 3..].trim().to_string();
            lower = normalized.to_ascii_lowercase();
        }
    }

    // Step 2: Strip season/episode markers (e.g. "S01", "S01E01", "Season 1", "1x01")
    if let Ok(re_season) = regex::Regex::new(r"(?i)(?:^|\s)(?:s\d{1,2}(?:[.\s_\-]*e\d{1,3})?|season\s*\d{1,2}|\d{1,2}x\d{1,3})(?:\s|$)") {
        if let Some(mat) = re_season.find(&normalized) {
            let prefix = normalized[..mat.start()].trim();
            if prefix.is_empty() {
                // A pure season folder/marker ("Season 01", "S01E01") is not
                // a show name — callers fall back to an ancestor folder.
                return String::new();
            }
            normalized = prefix.to_string();
            lower = normalized.to_ascii_lowercase();
        }
    }

    // Step 3: Look for (YYYY) pattern
    if let Some(paren_pos) = normalized.find('(') {
        if let Some(close_paren) = normalized[paren_pos..].find(')') {
            let inner = &normalized[paren_pos + 1..paren_pos + close_paren];
            if inner.len() == 4 && inner.chars().all(|c| c.is_ascii_digit()) {
                let show = normalized[..paren_pos].trim();
                if !show.is_empty() {
                    normalized = show.to_string();
                    lower = normalized.to_ascii_lowercase();
                }
            }
        }
    }

    // Step 4: Look for standalone 4-digit year
    for year in (1900u32..=max_plausible_year()).rev() {
        let year_str = year.to_string();
        let spaced = format!(" {} ", year_str);
        if let Some(pos) = lower.find(&spaced) {
            let show = normalized[..pos].trim();
            if !show.is_empty() {
                normalized = show.to_string();
                lower = normalized.to_ascii_lowercase();
            }
            break;
        }
        if let Some(pos) = lower.rfind(&format!(" {}", year_str)) {
            if pos + 5 == lower.len() {
                let show = normalized[..pos].trim();
                if !show.is_empty() {
                    normalized = show.to_string();
                    lower = normalized.to_ascii_lowercase();
                }
                break;
            }
        }
    }

    // Step 5: Split on known quality/release markers
    let markers = [
        " true web-dl", " true_web", " web-dl", " webrip", " bluray", " bdrip", " remux",
        " 1080p", " 2160p", " 720p", " 480p", " 4k",
        " amzn", " amazon", " nf ", " netflix", " dsnp", " disney",
        " hdrip", " hq ", " hc ", " hdr",
        " x264", " x265", " hevc", " avc", " av1",
        " [", " -",
    ];

    let mut earliest_pos = normalized.len();
    for marker in &markers {
        if let Some(pos) = lower.find(marker) {
            if pos < earliest_pos && pos > 0 {
                earliest_pos = pos;
            }
        }
    }

    if earliest_pos < normalized.len() {
        normalized = normalized[..earliest_pos].trim().to_string();
    }

    // Clean up whitespace
    let parts: Vec<&str> = normalized.split_whitespace().collect();
    parts.join(" ")
}

/// Try to parse TV show episode information from a file path
pub fn parse_episode_info(file_path: &str) -> Option<ParsedEpisode> {
    let clean_path = file_path.replace('\\', "/");
    let parts: Vec<&str> = clean_path.split('/').collect();
    let filename = parts.last().unwrap_or(&"");

    // 1. Regex for standard S01E01 / S1E1 / S01.E01
    let re_sxe = regex::Regex::new(r"(?i)(?:^|[.\s_\-\(\[])[sS](\d{1,2})[.\s_\-]*[eE](\d{1,3})(?:[.\s_\-\)\]]|$)").ok()?;
    if let Some(caps) = re_sxe.captures(filename) {
        let s_num: u32 = caps.get(1)?.as_str().parse().ok()?;
        let e_num: u32 = caps.get(2)?.as_str().parse().ok()?;

        let fn_prefix = &filename[..caps.get(0)?.start()];
        let fn_cleaned = clean_show_name(fn_prefix);

        let show_name = if !fn_cleaned.is_empty() {
            fn_cleaned
        } else if parts.len() >= 2 {
            let parent = parts[parts.len() - 2];
            let p_cleaned = clean_show_name(parent);
            if !p_cleaned.is_empty() {
                p_cleaned
            } else if parts.len() >= 3 {
                clean_show_name(parts[parts.len() - 3])
            } else {
                "Unknown Show".to_string()
            }
        } else {
            "Unknown Show".to_string()
        };

        if !show_name.is_empty() {
            return Some(ParsedEpisode {
                show_name,
                season_number: s_num,
                episode_number: e_num,
                episode_title: None,
                year: None,
            });
        }
    }

    // 2. Regex for 1x01 / 01x02 format
    let re_x = regex::Regex::new(r"(?i)(?:^|[.\s_\-\(\[])(\d{1,2})x(\d{1,3})(?:[.\s_\-\)\]]|$)").ok()?;
    if let Some(caps) = re_x.captures(filename) {
        let s_num: u32 = caps.get(1)?.as_str().parse().ok()?;
        let e_num: u32 = caps.get(2)?.as_str().parse().ok()?;

        let fn_prefix = &filename[..caps.get(0)?.start()];
        let fn_cleaned = clean_show_name(fn_prefix);

        let show_name = if !fn_cleaned.is_empty() {
            fn_cleaned
        } else if parts.len() >= 2 {
            let parent = parts[parts.len() - 2];
            let p_cleaned = clean_show_name(parent);
            if !p_cleaned.is_empty() {
                p_cleaned
            } else if parts.len() >= 3 {
                clean_show_name(parts[parts.len() - 3])
            } else {
                "Unknown Show".to_string()
            }
        } else {
            "Unknown Show".to_string()
        };

        if !show_name.is_empty() {
            return Some(ParsedEpisode {
                show_name,
                season_number: s_num,
                episode_number: e_num,
                episode_title: None,
                year: None,
            });
        }
    }

    // 3. Check for Season folder + EPxx / Episode xx
    if parts.len() >= 2 {
        let parent = parts[parts.len() - 2];
        if let Some(s_num) = extract_season_from_folder(parent) {
            let re_ep = regex::Regex::new(r"(?i)(?:^|[.\s_\-\(\[])(?:ep|episode|e)[.\s_\-]*(\d{1,3})(?:[.\s_\-\)\]]|$)").ok()?;
            if let Some(caps) = re_ep.captures(filename) {
                let e_num: u32 = caps.get(1)?.as_str().parse().ok()?;
                let fn_prefix = &filename[..caps.get(0)?.start()];
                let fn_cleaned = clean_show_name(fn_prefix);

                let show_name = if !fn_cleaned.is_empty() {
                    fn_cleaned
                } else {
                    let p_cleaned = clean_show_name(parent);
                    if !p_cleaned.is_empty() {
                        p_cleaned
                    } else if parts.len() >= 3 {
                        clean_show_name(parts[parts.len() - 3])
                    } else {
                        "Unknown Show".to_string()
                    }
                };

                if !show_name.is_empty() {
                    return Some(ParsedEpisode {
                        show_name,
                        season_number: s_num,
                        episode_number: e_num,
                        episode_title: None,
                        year: None,
                    });
                }
            }
        }
    }

    None
}

/// Discover TV show series, seasons, and episodes from the bucket file listing
pub fn discover_tv_shows(files: &[HfFileEntry]) -> Vec<TvShowFolder> {
    let video_extensions = ["mkv", "mp4", "avi", "mov", "webm", "m4v"];
    // map: canonical show slug -> (display show name, season_number -> episode_number -> Vec<VideoFile>)
    let mut show_map: std::collections::BTreeMap<
        String,
        (
            String,
            std::collections::BTreeMap<u32, std::collections::BTreeMap<u32, Vec<VideoFile>>>,
        ),
    > = std::collections::BTreeMap::new();

    for file in files {
        let filename = &file.rfilename;

        let lower_filename = filename.to_lowercase();
        if lower_filename.starts_with("trailers/") || lower_filename.starts_with("web/") {
            continue;
        }

        let is_video = video_extensions.iter().any(|ext| {
            lower_filename.ends_with(&format!(".{}", ext))
        });

        if !is_video {
            continue;
        }

        if let Some(ep) = parse_episode_info(filename) {
            let video = VideoFile {
                path: filename.clone(),
                filename: filename.clone(),
                size: file.size,
            };

            let show_key = slugify(&ep.show_name);
            let entry = show_map
                .entry(show_key)
                .or_insert_with(|| (ep.show_name.clone(), std::collections::BTreeMap::new()));

            // Prefer display title with more uppercase letters / proper title case
            if ep.show_name.chars().filter(|c| c.is_uppercase()).count()
                > entry.0.chars().filter(|c| c.is_uppercase()).count()
            {
                entry.0 = ep.show_name.clone();
            }

            entry
                .1
                .entry(ep.season_number)
                .or_default()
                .entry(ep.episode_number)
                .or_default()
                .push(video);
        }
    }

    let mut shows = Vec::new();
    for (_show_key, (show_name, seasons_map)) in show_map {
        let mut seasons = Vec::new();
        for (season_number, episodes_map) in seasons_map {
            let mut episodes = Vec::new();
            for (episode_number, video_files) in episodes_map {
                episodes.push(TvEpisodeFile {
                    episode_number,
                    episode_title: None,
                    video_files,
                });
            }
            episodes.sort_by_key(|e| e.episode_number);
            seasons.push(TvSeasonFolder {
                season_number,
                episodes,
            });
        }
        seasons.sort_by_key(|s| s.season_number);
        shows.push(TvShowFolder {
            show_name,
            first_air_year: None,
            seasons,
        });
    }

    shows
}

/// Parsed metadata extracted from a video filename (fallback for when probing fails)
#[derive(Debug, Clone, Default)]
pub struct FilenameMetadata {
    pub resolution: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub hdr: bool,
    pub dolby_vision: bool,
    pub container: String,
    pub audio_codec: String,
    pub audio_channels: u32,
    pub source: String,
    pub year: Option<u32>,
}

/// Uppercase alphanumeric words of a filename — release tags are separated by
/// dots, spaces, dashes, brackets, etc. Matching whole words avoids false
/// positives on titles like "Inferno" (contains "NF") or "Adventure" (contains
/// "DV").
fn filename_words(filename: &str) -> Vec<String> {
    filename
        .to_uppercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| w.to_string())
        .collect()
}

fn has_word(words: &[String], word: &str) -> bool {
    words.iter().any(|w| w == word)
}

fn has_word_seq(words: &[String], seq: &[&str]) -> bool {
    !seq.is_empty()
        && words.len() >= seq.len()
        && words
            .windows(seq.len())
            .any(|win| win.iter().zip(seq).all(|(w, s)| w == s))
}

/// Parse metadata from a video filename — used as fallback when remote probing fails
pub fn parse_filename_metadata(filename: &str) -> FilenameMetadata {
    let upper = filename.to_uppercase();
    let words = filename_words(filename);
    let mut meta = FilenameMetadata::default();

    // Container
    if let Some(ext) = filename.rsplit('.').next() {
        meta.container = ext.to_lowercase();
    }

    // Resolution
    if has_word(&words, "2160P") || has_word(&words, "4K") {
        meta.resolution = "3840x2160".to_string();
        meta.width = 3840;
        meta.height = 2160;
    } else if has_word(&words, "1080P") {
        meta.resolution = "1920x1080".to_string();
        meta.width = 1920;
        meta.height = 1080;
    } else if has_word(&words, "720P") {
        meta.resolution = "1280x720".to_string();
        meta.width = 1280;
        meta.height = 720;
    } else if has_word(&words, "480P") {
        meta.resolution = "854x480".to_string();
        meta.width = 854;
        meta.height = 480;
    }

    // Video codec
    if has_word(&words, "HEVC")
        || has_word(&words, "X265")
        || has_word_seq(&words, &["H", "265"])
    {
        meta.codec = "HEVC".to_string();
    } else if has_word(&words, "X264")
        || has_word_seq(&words, &["H", "264"])
        || has_word(&words, "AVC")
    {
        meta.codec = "H264".to_string();
    } else if has_word(&words, "AV1") {
        meta.codec = "AV1".to_string();
    }

    // HDR / Dolby Vision
    let dolby_vision = has_word_seq(&words, &["DOLBY", "VISION"]) || has_word(&words, "DV");
    let hdr = has_word(&words, "HDR")
        || words.iter().any(|w| w.starts_with("HDR10"))
        || dolby_vision;
    if hdr {
        meta.hdr = true;
    }
    if dolby_vision {
        meta.dolby_vision = true;
        meta.hdr = true;
    }

    // Audio codec
    if has_word(&words, "ATMOS") {
        meta.audio_codec = "Atmos".to_string();
        meta.audio_channels = 8;
    } else if has_word_seq(&words, &["DTS", "HD"])
        || has_word_seq(&words, &["DTS", "HDMA"])
        || has_word_seq(&words, &["DTS", "HD", "MA"])
    {
        meta.audio_codec = "DTS-HD MA".to_string();
        meta.audio_channels = 8;
    } else if has_word(&words, "TRUEHD")
        || has_word_seq(&words, &["TRUE", "HD"])
        || has_word_seq(&words, &["TRUE", "HD", "MA"])
    {
        meta.audio_codec = "TrueHD".to_string();
        meta.audio_channels = 8;
    } else if words.iter().any(|w| w == "DDP" || w.starts_with("DDP"))
        || has_word(&words, "EAC3")
        || upper.contains("DD+")
    {
        meta.audio_codec = "EAC3".to_string();
        meta.audio_channels = 6;
    } else if upper.contains("DD5.1")
        || has_word(&words, "AC3")
        || has_word_seq(&words, &["DD", "5", "1"])
    {
        meta.audio_codec = "AC3".to_string();
        meta.audio_channels = 6;
    } else if has_word(&words, "AAC") {
        meta.audio_codec = "AAC".to_string();
        meta.audio_channels = 2;
    }

    // Source
    if has_word(&words, "BLURAY")
        || has_word(&words, "BDRIP")
        || has_word(&words, "REMUX")
    {
        meta.source = "BluRay".to_string();
    } else if has_word(&words, "AMZN") || has_word(&words, "AMAZON") {
        meta.source = "AMZN".to_string();
    } else if has_word(&words, "NF") || has_word(&words, "NETFLIX") {
        meta.source = "NF".to_string();
    } else if has_word(&words, "DISNEY") || has_word(&words, "DSNP") {
        meta.source = "DSNP".to_string();
    } else if has_word(&words, "WEBDL")
        || has_word_seq(&words, &["WEB", "DL"])
        || has_word_seq(&words, &["WEB", "DL", "RIP"])
    {
        meta.source = "WEB-DL".to_string();
    } else if has_word(&words, "WEBRIP") || has_word_seq(&words, &["WEB", "RIP"]) {
        meta.source = "WEBRip".to_string();
    } else if has_word(&words, "HDTV") {
        meta.source = "HDTV".to_string();
    }

    // Year — try multiple patterns
    let year_str = filename
        // Pattern 1: (YYYY) — parenthesized year
        .rsplit_once('.')
        .and_then(|(n, _)| {
            n.find('(').and_then(|start| {
                n[start..].find(')').and_then(|end| {
                    let y = &n[start + 1..start + end];
                    if y.len() == 4 && y.chars().all(|c| c.is_ascii_digit()) {
                        Some(y.to_string())
                    } else {
                        None
                    }
                })
            })
        })
        // Pattern 2: .YYYY. or .YYYY (dot-separated year, common in torrent releases)
        // Also handles _YYYY_ (underscore-separated, like Ghajini_2005_Remastered)
        .or_else(|| {
            // Normalize underscores to dots temporarily so both patterns are caught
            let normalized = filename.replace('_', ".");
            let upper = normalized.to_uppercase();
            for year_candidate in (1900u32..=max_plausible_year()).rev() {
                let dotted = format!(".{}.", year_candidate);
                let starts_with = format!("{}.", year_candidate);
                let ends_with = format!(".{}", year_candidate);
                if upper.contains(&dotted)
                    || upper.starts_with(&starts_with)
                    || upper.trim_end_matches(|c: char| !c.is_ascii_alphanumeric()).ends_with(&ends_with)
                {
                    return Some(year_candidate.to_string());
                }
            }
            None
        });

    if let Some(y) = year_str {
        meta.year = y.parse().ok();
    }

    meta
}

/// Build technical badges from parsed filename metadata (fallback)
pub fn badges_from_metadata(meta: &FilenameMetadata) -> Vec<String> {
    let mut badges = Vec::new();

    // Width is the primary indicator — 3840+ is 4K even if height < 2160 (ultrawide)
    if meta.width >= 3840 || meta.height >= 2160 {
        badges.push("4K".to_string());
    } else if meta.height >= 1080 {
        badges.push("1080p".to_string());
    } else if meta.height >= 720 {
        badges.push("720p".to_string());
    }

    match meta.codec.as_str() {
        "HEVC" => badges.push("HEVC".to_string()),
        "H264" => badges.push("H264".to_string()),
        "AV1" => badges.push("AV1".to_string()),
        _ => {}
    }

    if meta.hdr {
        badges.push("HDR10".to_string());
    }
    if meta.dolby_vision {
        badges.push("Dolby Vision".to_string());
    }

    if meta.audio_codec.contains("Atmos") {
        badges.push("Atmos".to_string());
    }
    if meta.audio_codec.contains("DTS-HD") {
        badges.push("DTS-HD".to_string());
    }
    if meta.audio_codec.contains("TrueHD") {
        badges.push("TrueHD".to_string());
    }

    badges.sort();
    badges.dedup();
    badges
}

/// Case-insensitive prefix strip (used for fixed bucket layout roots).
fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.get(..prefix.len()).is_some_and(|head| head.eq_ignore_ascii_case(prefix)) {
        s.get(prefix.len()..)
    } else {
        None
    }
}

/// Pick the part of a bucket path that carries the movie title.
///
/// Bucket layouts mix flat legacy uploads (`movies/Title.Year...mkv`) with
/// folder-based ingests (`movies/Title (Year)/file.mkv`) and direct-HF
/// conversion outputs (`web/<original path>.mp4`). Parsing the whole path
/// made folder uploads resolve as "movies/Title" (e.g. "Movies/Kaithi"),
/// which TMDb can't match. Strip the layout roots and prefer the top-level
/// folder name when one exists; otherwise use the filename.
fn movie_name_source(filename: &str) -> &str {
    let mut rest = filename;
    loop {
        if let Some(s) = strip_prefix_ci(rest, "web/") {
            rest = s;
        } else if let Some(s) = strip_prefix_ci(rest, "movies/") {
            rest = s;
        } else {
            break;
        }
    }
    rest.split('/').next().unwrap_or(rest)
}

/// Extract a clean movie name from a bucket path or filename.
///
/// Handles these bucket naming patterns:
/// - "K.G.F - Chapter 1 (2018) 1080p AMZN..."         → "K.G.F - Chapter 1"
/// - "Marco.2024.HQ.1080p.Hindi.WEB-DL..."            → "Marco"
/// - "www.1TamilMV.cards_-_Athiradi_2026_..."         → "Athiradi"
/// - "www.1TamilMV.rsvp_-_Marco_2024_BluRay..."        → "Marco"
/// - "The.Godfather.1972.1080p.NF.WEB-DL.AAC2.0..."   → "The Godfather"
/// - "movies/Kaithi (2019)/Kaithi.2019.Hindi...mkv"   → "Kaithi"
pub(crate) fn extract_movie_name(filename: &str) -> String {
    let source = movie_name_source(filename);
    // Strip a known media/archive extension. Only strip recognized suffixes so
    // dotted folder names like "K.G.F - Chapter 1 (2018)" aren't truncated.
    let name = source
        .rsplit_once('.')
        .filter(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "mkv" | "mp4" | "avi" | "mov" | "webm" | "m4v" | "ts" | "zip" | "rar" | "7z"
            )
        })
        .map(|(n, _)| n)
        .unwrap_or(source);

    // Normalize: replace underscores with spaces for consistent parsing
    let normalized = name.replace('_', " ");
    // ASCII-only lowercase keeps byte indices aligned with `normalized`.
    let lower = normalized.to_ascii_lowercase();

    // Step 1: Remove site prefixes like "www.1TamilMV.cards - TITLE..."
    // These follow the pattern: www.domain.xxx - TITLE_YEAR_QUALITY...
    let cleaned = if let Some(pos) = lower.find(" - ") {
        let prefix = &normalized[..pos];
        let prefix_lower = prefix.to_lowercase();
        // Check if the prefix looks like a site tag (contains www or common site names)
        if prefix_lower.starts_with("www.")
            || prefix_lower.contains("1tamilmv")
            || prefix_lower.contains("tamilyogi")
            || prefix_lower.contains("isaimini")
            || prefix_lower.contains("moviesda")
            || prefix_lower.contains("todaypk")
        {
            normalized[pos + 3..].trim().to_string()
        } else {
            normalized.clone()
        }
    } else {
        normalized.clone()
    };

    let cleaned_str = cleaned.trim();
    let lower_clean = cleaned_str.to_ascii_lowercase();

    // Step 2: Look for (YYYY) pattern — highest priority
    if let Some(paren_pos) = cleaned_str.find('(') {
        if let Some(close_paren) = cleaned_str[paren_pos..].find(')') {
            let inner = &cleaned_str[paren_pos + 1..paren_pos + close_paren];
            if inner.len() == 4 && inner.chars().all(|c| c.is_ascii_digit()) {
                let movie = cleaned_str[..paren_pos].trim();
                if !movie.is_empty() {
                    return movie.to_string();
                }
            }
        }
    }

    // Step 3: Look for a standalone 4-digit year (like " YYYY " or " YYYY" at end)
    // Try to find the year and take everything before it
    let mut best_pos: Option<usize> = None;
    for year in (1900u32..=max_plausible_year()).rev() {
        let year_str = year.to_string();
        // Match " YYYY " (year surrounded by spaces)
        let spaced = format!(" {} ", year_str);
        if let Some(pos) = lower_clean.find(&spaced) {
            best_pos = Some(pos);
            break;
        }
        // Match " YYYY" at end of string
        if let Some(pos) = lower_clean.rfind(&format!(" {}", year_str)) {
            if pos + 5 == lower_clean.len() {
                best_pos = Some(pos);
                break;
            }
        }
    }

    // Step 4: If found a year position, take everything before it
    if let Some(pos) = best_pos {
        let movie = cleaned_str[..pos].trim();
        if !movie.is_empty() {
            return movie.to_string();
        }
    }

    // Step 5: Split on known quality/release markers (normalized with spaces)
    let markers = [
        " TRUE WEB-DL", " TRUE_WEB", " WEB-DL", " WEBRip", " BluRay", " BDRip", " REMUX",
        " 1080p", " 2160p", " 720p", " 480p", " 4K ",
        " AMZN", " AMZN ", " AMAZON", " NF ", " NETFLIX", " DSNP", " DISNEY",
        " HDRip", " HQ ", " HC ", " HDR ",
        " x264", " x265", " HEVC", " AVC", " AV1",
        " [",
    ];
    for marker in &markers {
        if let Some(pos) = cleaned_str.find(marker) {
            let movie = cleaned_str[..pos].trim();
            if !movie.is_empty() {
                return movie.to_string();
            }
        }
    }

    // Check for " (" marker but only if content is NOT a duplicate number suffix
    // macOS/Windows adds " (1)", " (2)" for duplicate filenames — ignore those
    if let Some(paren_pos) = cleaned_str.find(" (") {
        let rest = &cleaned_str[paren_pos + 2..];
        // Extract what's inside the parentheses up to the closing paren
        let close = rest.find(')').unwrap_or(rest.len());
        let inner = &rest[..close];
        // If the content is 1-3 digits (like "1", "2", "10"), it's a duplicate suffix — skip
        let is_dup = inner.len() <= 3 && inner.chars().all(|c| c.is_ascii_digit());
        if !is_dup {
            let movie = cleaned_str[..paren_pos].trim();
            if !movie.is_empty() {
                return movie.to_string();
            }
        }
    }

    // Step 6: Handle dot-separated names.
    // Combine consecutive title segments until hitting a year or known quality marker.
    // e.g. "The.Godfather.1972.1080p..." → "The Godfather"
    // e.g. "Marco.2024.HQ.1080p.Hindi..." → "Marco"
    // e.g. "K.G.F- Chapter 2 2022.MULTI.4K..." → "K.G.F- Chapter 2"
    let is_quality_tag = |s: &str| -> bool {
        matches!(
            s.to_uppercase().as_str(),
            "1080P" | "2160P" | "720P" | "480P" | "4K"
                | "HQ" | "HDRIP" | "HDR" | "REMUX" | "BLURAY" | "BDRIP"
                | "WEB-DL" | "WEBDL" | "WEBRIP" | "WEB-RIP"
                | "TRUE-WEB-DL" | "TRUE-WEB" | "TRUEWEB"
                | "AMZN" | "NF" | "DSNP"
                | "X264" | "X265" | "HEVC" | "AVC" | "AV1"
                | "TRUEHD" | "DTS" | "DTS-HD" | "AAC" | "AC3" | "DDP" | "EAC3"
                | "MULTI" | "HINDI" | "TAMIL" | "TELUGU" | "MALAYALAM" | "KANNADA"
                | "DUBBED" | "ORG" | "ORIGINAL"
        )
    };

    let segments: Vec<&str> = cleaned_str.split('.').collect();
    if segments.len() >= 2 {
        // Check if second segment is a year (like "Marco.2024...")
        if let Some(second) = segments.get(1) {
            if second.len() == 4 && second.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(year) = second.parse::<u32>() {
                    if is_plausible_year(year) {
                        let movie = segments[0].trim();
                        if !movie.is_empty() {
                            return movie.to_string();
                        }
                    }
                }
            }
        }

        // Combine consecutive title segments until hitting a year or quality marker.
        // IMPORTANT: If a segment contains spaces, it likely includes the tail of the title
        // plus a year or quality marker in natural text form (e.g. "F- Chapter 2 2022").
        // In that case, check if any word in the segment is a year — stop before it.
        let mut title_parts: Vec<&str> = Vec::new();
        for seg in &segments {
            let seg = seg.trim();
            // Skip empty and pure separators
            if seg.is_empty() || seg == "-" || seg == "." {
                continue;
            }
            // Skip single non-alphanumeric chars
            if seg.len() == 1 && !seg.chars().next().unwrap().is_alphanumeric() {
                continue;
            }
            // Stop at a valid year (4 digits, 1900-present)
            if seg.len() == 4 && seg.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(year) = seg.parse::<u32>() {
                    if is_plausible_year(year) {
                        break;
                    }
                }
            }
            // Stop at a known quality/release tag
            if is_quality_tag(seg) {
                break;
            }
            // Handle segments that contain spaces (mixed dot/space patterns like "F- Chapter 2 2022")
            // Check if any word in this segment is a year — stop before the year word
            if seg.contains(' ') {
                let words: Vec<&str> = seg.split_whitespace().collect();
                let mut title_words: Vec<&str> = Vec::new();
                let mut found_year_or_tag = false;
                for word in &words {
                    if word.len() == 4 && word.chars().all(|c| c.is_ascii_digit()) {
                        if let Ok(year) = word.parse::<u32>() {
                            if is_plausible_year(year) {
                                found_year_or_tag = true;
                                break;
                            }
                        }
                    }
                    if is_quality_tag(word) {
                        found_year_or_tag = true;
                        break;
                    }
                    title_words.push(word);
                }
                if !title_words.is_empty() {
                    title_parts.push(seg[..(title_words.join(" ").len())].trim_end_matches(|c: char| c.is_whitespace() || c == '-'));
                }
                if found_year_or_tag {
                    break;
                }
                continue;
            }
            title_parts.push(seg);
        }

        if !title_parts.is_empty() {
            let movie = title_parts.join(" ");
            if movie.len() >= 2 && !movie.chars().all(|c| c.is_ascii_digit()) {
                return movie;
            }
        }
    }

    // Step 7: Take first significant part before any known separator
    if let Some(first_part) = segments.first() {
        let movie = first_part.trim();
        if !movie.is_empty() && movie.len() > 2 {
            return movie.to_string();
        }
    }

    // Final fallback: clean up and return
    cleaned_str.trim().to_string()
}

#[derive(Debug, Clone)]
pub struct MovieFolder {
    pub name: String,
    pub video_files: Vec<VideoFile>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
}

#[derive(Debug, Clone)]
pub struct VideoFile {
    pub path: String,
    pub filename: String,
    pub size: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_reacher_episode() {
        let path = "Reacher.S01.2160p.AMZN.WEB-DL.DDP5.1.HDR.H.265-XDMovies.com/Reacher.S01E05.2160p.AMZN.WEB-DL.DDP5.1.HDR.H.265-XDMovies.com.mkv";
        let parsed = parse_episode_info(path).expect("Should parse reacher episode");
        assert_eq!(parsed.show_name, "Reacher");
        assert_eq!(parsed.season_number, 1);
        assert_eq!(parsed.episode_number, 5);
    }

    #[test]
    fn test_parse_various_tv_formats() {
        let raw = "Stranger.Things";
        println!("CLEANED: '{}'", clean_show_name(raw));
        let p1 = "Stranger Things/Season 04/Stranger.Things.S04E01.1080p.mkv";
        let res1 = parse_episode_info(p1).unwrap();
        println!("RES1: '{:?}'", res1);
        assert_eq!(res1.show_name, "Stranger Things");
        assert_eq!(res1.season_number, 4);
        assert_eq!(res1.episode_number, 1);

        let p2 = "Chernobyl/1x01.mkv";
        let res2 = parse_episode_info(p2).unwrap();
        assert_eq!(res2.show_name, "Chernobyl");
        assert_eq!(res2.season_number, 1);
        assert_eq!(res2.episode_number, 1);

        let p3 = "Loki.S01E02.2160p.WEB-DL.mkv";
        let res3 = parse_episode_info(p3).unwrap();
        assert_eq!(res3.show_name, "Loki");
        assert_eq!(res3.season_number, 1);
        assert_eq!(res3.episode_number, 2);
    }

    #[test]
    fn test_extract_movie_name_strips_bucket_folders() {
        assert_eq!(
            extract_movie_name("movies/Kaithi (2019)/Kaithi.2019.Hindi.1080p.AMZN.WEB-DL.DDP2.0.H.264-PMI-XDMovies.mkv"),
            "Kaithi"
        );
        assert_eq!(
            extract_movie_name("movies/Bethlehem.Kudumba.Unit.2026.1080p.JHS.WEB-DL.MULTi.DDP5.1.Atmos.H.265-PMi-XDMovies.mkv"),
            "Bethlehem Kudumba Unit"
        );
        assert_eq!(
            extract_movie_name("web/movies/Kaithi (2019)/Kaithi.2019.Hindi.1080p.AMZN.WEB-DL.mkv.mp4"),
            "Kaithi"
        );
        assert_eq!(
            extract_movie_name("movies/K.G.F - Chapter 1 (2018)/K.G.F - Chapter 1 (2018) 1080p AMZN WEB-DL.mkv"),
            "K.G.F - Chapter 1"
        );
    }

    #[test]
    fn test_discover_movies_skips_web_overlay() {
        let files = vec![
            HfFileEntry {
                rfilename: "movies/Kaithi (2019)/Kaithi.2019.Hindi.1080p.AMZN.WEB-DL.mkv".into(),
                size: Some(1),
            },
            HfFileEntry {
                rfilename: "web/movies/Kaithi (2019)/Kaithi.2019.Hindi.1080p.AMZN.WEB-DL.mkv.mp4".into(),
                size: Some(1),
            },
        ];
        let folders = discover_movies(&files);
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].name, "Kaithi");
        assert_eq!(folders[0].video_files.len(), 1);
        assert_eq!(folders[0].video_files[0].path, "movies/Kaithi (2019)/Kaithi.2019.Hindi.1080p.AMZN.WEB-DL.mkv");
    }

    #[test]
    fn test_discover_tv_shows_skips_web_overlay() {
        let files = vec![
            HfFileEntry {
                rfilename: "shows/Breaking Bad/Season 04/Breaking.Bad.S04E02.1080p.mkv".into(),
                size: Some(1),
            },
            HfFileEntry {
                rfilename: "web/shows/Breaking Bad/Season 04/Breaking.Bad.S04E02.1080p.mkv.mp4".into(),
                size: Some(1),
            },
        ];
        let shows = discover_tv_shows(&files);
        assert_eq!(shows.len(), 1);
        let eps = &shows[0].seasons[0].episodes;
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].video_files.len(), 1);
        assert_eq!(eps[0].video_files[0].path, "shows/Breaking Bad/Season 04/Breaking.Bad.S04E02.1080p.mkv");
    }

    #[test]
    fn test_pure_season_folder_is_not_a_show_name() {
        assert_eq!(clean_show_name("Season 01"), "");
        assert_eq!(clean_show_name("S01"), "");

        // Filenames without a show prefix must fall back to the show ancestor,
        // never merge separate shows under "Season 01".
        let p1 = parse_episode_info("Show One/Season 01/EP01.mkv").unwrap();
        assert_eq!(p1.show_name, "Show One");
        assert_eq!((p1.season_number, p1.episode_number), (1, 1));

        let p2 = parse_episode_info("Show Two/Season 02/S02E01.mkv").unwrap();
        assert_eq!(p2.show_name, "Show Two");
        assert_eq!((p2.season_number, p2.episode_number), (2, 1));

        let shows = discover_tv_shows(&[
            HfFileEntry { rfilename: "Show One/Season 01/EP01.mkv".into(), size: Some(1) },
            HfFileEntry { rfilename: "Show Two/Season 01/EP01.mkv".into(), size: Some(1) },
        ]);
        let names: Vec<String> = shows.iter().map(|s| s.show_name.clone()).collect();
        assert!(names.contains(&"Show One".to_string()));
        assert!(names.contains(&"Show Two".to_string()));
        assert_eq!(shows.len(), 2);
    }

    #[test]
    fn strip_prefix_ci_never_panics_on_utf8_boundaries() {
        assert_eq!(strip_prefix_ci("ééé", "web/x"), None);
        assert_eq!(strip_prefix_ci("WEB/é", "web/"), Some("é"));
        assert_eq!(strip_prefix_ci("Movies/é", "movies/"), Some("é"));
    }

    #[test]
    fn filename_metadata_matches_whole_tokens_only() {
        // Substrings inside ordinary title words must not become tags.
        let inferno = parse_filename_metadata("The.Inferno.2016.1080p.mkv");
        assert_eq!(inferno.source, "");
        let adventure = parse_filename_metadata("Adventure.Time.1080p.mkv");
        assert!(!adventure.hdr);
        assert!(!adventure.dolby_vision);
        let isaac = parse_filename_metadata("Isaac.2020.1080p.mkv");
        assert_eq!(isaac.audio_codec, "");

        // Real release tags still parse.
        let dv = parse_filename_metadata("Movie.2020.1080p.DV.HDR.x265.DDP5.1.mkv");
        assert!(dv.hdr);
        assert!(dv.dolby_vision);
        assert_eq!(dv.codec, "HEVC");
        assert_eq!(dv.audio_codec, "EAC3");
        let nf = parse_filename_metadata("Movie.2020.NF.1080p.WEB-DL.AAC.mkv");
        assert_eq!(nf.source, "NF");
        assert_eq!(nf.audio_codec, "AAC");
        let hd = parse_filename_metadata("Movie.2020.BluRay.1080p.DTS-HD.MA.TrueHD.mkv");
        assert_eq!(hd.source, "BluRay");
    }
}
