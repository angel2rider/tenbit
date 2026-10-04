use anyhow::{Context, Result};
use reqwest::Client;
use serde::Deserialize;

const TMDB_BASE_URL: &str = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE: &str = "https://image.tmdb.org/t/p";

#[derive(Debug, Deserialize)]
struct TmdbSearchResponse {
    results: Vec<TmdbSearchResult>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbSearchResult {
    pub id: u32,
    pub title: String,
    pub overview: String,
    pub release_date: Option<String>,
    pub poster_path: Option<String>,
    pub vote_average: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbMovieDetails {
    pub id: u32,
    pub title: String,
    pub overview: String,
    pub release_date: Option<String>,
    pub poster_path: Option<String>,
    pub backdrop_path: Option<String>,
    pub vote_average: Option<f64>,
    pub genres: Vec<TmdbGenre>,
    #[serde(default)]
    pub release_dates: Option<TmdbReleaseDatesResults>,
}

#[derive(Debug, Deserialize, Default)]
pub struct TmdbReleaseDatesResults {
    #[serde(default)]
    pub results: Vec<TmdbCountryReleaseDates>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbCountryReleaseDates {
    #[serde(default)]
    pub iso_3166_1: String,
    #[serde(default)]
    pub release_dates: Vec<TmdbReleaseDateItem>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbReleaseDateItem {
    #[serde(default)]
    pub certification: String,
    #[serde(rename = "type", default)]
    pub release_type: u32,
    #[serde(default)]
    pub release_date: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct TmdbContentRatingsResults {
    #[serde(default)]
    pub results: Vec<TmdbCountryContentRating>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbCountryContentRating {
    #[serde(default)]
    pub iso_3166_1: String,
    #[serde(default)]
    pub rating: String,
}

#[derive(Debug, Deserialize)]
struct TmdbTvSearchResponse {
    results: Vec<TmdbTvSearchResult>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
pub struct TmdbTvSearchResult {
    pub id: u32,
    pub name: String,
    pub overview: String,
    pub first_air_date: Option<String>,
    pub poster_path: Option<String>,
    pub backdrop_path: Option<String>,
    pub vote_average: Option<f64>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
pub struct TmdbTvShowDetails {
    pub id: u32,
    pub name: String,
    pub overview: String,
    pub first_air_date: Option<String>,
    pub poster_path: Option<String>,
    pub backdrop_path: Option<String>,
    pub vote_average: Option<f64>,
    pub genres: Vec<TmdbGenre>,
    pub number_of_seasons: Option<u32>,
    pub number_of_episodes: Option<u32>,
    #[serde(default)]
    pub content_ratings: Option<TmdbContentRatingsResults>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
pub struct TmdbSeasonDetails {
    pub id: u32,
    pub season_number: u32,
    pub name: Option<String>,
    pub overview: Option<String>,
    pub poster_path: Option<String>,
    #[serde(default)]
    pub episodes: Vec<TmdbEpisodeDetails>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
pub struct TmdbEpisodeDetails {
    pub id: u32,
    pub episode_number: u32,
    pub season_number: u32,
    pub name: String,
    pub overview: Option<String>,
    pub air_date: Option<String>,
    pub still_path: Option<String>,
    pub vote_average: Option<f64>,
    pub runtime: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct TmdbGenre {
    pub name: String,
}

impl TmdbMovieDetails {
    pub fn content_rating(&self) -> Option<String> {
        let rd_results = self.release_dates.as_ref()?;

        // 1. Try US release dates (primary for MPA ratings)
        if let Some(us) = rd_results.results.iter().find(|r| r.iso_3166_1.eq_ignore_ascii_case("US")) {
            let mut best_cert: Option<&str> = None;
            let mut best_score: u32 = 0;
            for rd in &us.release_dates {
                let cert = rd.certification.trim();
                if !cert.is_empty() {
                    let score = match rd.release_type {
                        3 => 10, // Theatrical
                        4 => 8,  // Digital
                        5 => 7,  // Physical
                        2 => 6,  // Theatrical (limited)
                        1 => 5,  // Premiere
                        6 => 4,  // TV
                        _ => 3,
                    };
                    if score > best_score {
                        best_score = score;
                        best_cert = Some(cert);
                    }
                }
            }
            if let Some(cert) = best_cert {
                return Some(normalize_mpa_rating(cert));
            }
        }

        // 2. Fallback to common English-speaking regions if US not listed
        for country in &["GB", "CA", "AU"] {
            if let Some(entry) = rd_results.results.iter().find(|r| r.iso_3166_1.eq_ignore_ascii_case(country)) {
                for rd in &entry.release_dates {
                    let cert = rd.certification.trim();
                    if !cert.is_empty() {
                        return Some(normalize_mpa_rating(cert));
                    }
                }
            }
        }

        None
    }
}

impl TmdbTvShowDetails {
    pub fn content_rating(&self) -> Option<String> {
        let cr_results = self.content_ratings.as_ref()?;

        // 1. Try US TV Parental Guidelines rating
        if let Some(us) = cr_results.results.iter().find(|r| r.iso_3166_1.eq_ignore_ascii_case("US")) {
            let rating = us.rating.trim();
            if !rating.is_empty() {
                return Some(normalize_tv_rating(rating));
            }
        }

        // 2. Fallback to other regions
        for country in &["GB", "CA", "AU"] {
            if let Some(entry) = cr_results.results.iter().find(|r| r.iso_3166_1.eq_ignore_ascii_case(country)) {
                let rating = entry.rating.trim();
                if !rating.is_empty() {
                    return Some(rating.to_string());
                }
            }
        }

        None
    }
}

pub fn normalize_mpa_rating(raw: &str) -> String {
    let clean = raw.trim().to_uppercase();
    match clean.as_str() {
        "G" => "G".to_string(),
        "PG" => "PG".to_string(),
        "PG-13" | "PG13" | "PG 13" => "PG-13".to_string(),
        "R" | "RATED R" => "R".to_string(),
        "NC-17" | "NC17" | "NC 17" => "NC-17".to_string(),
        "NR" | "NOT RATED" => "NR".to_string(),
        "UR" | "UNRATED" => "Unrated".to_string(),
        _ => raw.trim().to_string(),
    }
}

pub fn normalize_tv_rating(raw: &str) -> String {
    let clean = raw.trim().to_uppercase();
    match clean.as_str() {
        "TV-Y" | "TVY" => "TV-Y".to_string(),
        "TV-Y7" | "TVY7" => "TV-Y7".to_string(),
        "TV-G" | "TVG" => "TV-G".to_string(),
        "TV-PG" | "TVPG" => "TV-PG".to_string(),
        "TV-14" | "TV14" => "TV-14".to_string(),
        "TV-MA" | "TVMA" => "TV-MA".to_string(),
        _ => raw.trim().to_string(),
    }
}

#[derive(Clone)]
pub struct TmdbClient {
    client: Client,
    api_key: String,
}

/// Number of attempts for a single TMDb HTTP request.
///
/// TMDb (and the network path to it, e.g. from a VPS) is sometimes flaky —
/// connections get reset mid-TLS, or the API returns 429/5xx under load.
/// Retrying with a short backoff makes enrichment resilient so a transient
/// reset doesn't permanently cost a movie its poster/backdrop/metadata.
const MAX_ATTEMPTS: u32 = 5;

impl TmdbClient {
    pub fn new(api_key: &str) -> Result<Self> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()?;

        Ok(Self {
            client,
            api_key: api_key.to_string(),
        })
    }

    /// Whether an HTTP status is worth retrying (rate limit / server error).
    fn retryable_status(status: reqwest::StatusCode) -> bool {
        status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || status.is_server_error()
    }

    /// Send a GET request, retrying transient failures with exponential backoff.
    ///
    /// Retries on transport errors (connection reset, timeout, etc.) and on
    /// 429/5xx responses. Non-retryable statuses are returned for the caller
    /// to turn into a proper error.
    async fn get_with_retry(
        &self,
        url: &str,
    ) -> Result<reqwest::Response> {
        let mut attempt: u32 = 0;
        loop {
            match self.client.get(url).send().await {
                Ok(response) => {
                    if !TmdbClient::retryable_status(response.status()) || attempt + 1 >= MAX_ATTEMPTS {
                        return Ok(response);
                    }
                    // 429/5xx — back off and retry
                }
                Err(e) => {
                    if attempt + 1 >= MAX_ATTEMPTS {
                        return Err(e).context("TMDb request failed after retries");
                    }
                    // transport error — back off and retry
                }
            }

            attempt += 1;
            let delay_ms = 300u64 * 2u64.pow(attempt - 1); // 300ms, 600ms, 1.2s
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        }
    }

    /// Search for a movie by title
    pub async fn search_movie(&self, query: &str, year: Option<u32>) -> Result<Vec<TmdbSearchResult>> {
        let mut url = format!(
            "{}/search/movie?api_key={}&query={}&language=en-US",
            TMDB_BASE_URL,
            self.api_key,
            urlencoding::encode(query)
        );

        if let Some(year) = year {
            url.push_str(&format!("&year={}", year));
        }

        let response = self.get_with_retry(&url).await?;

        if !response.status().is_success() {
            anyhow::bail!("TMDb search failed: {}", response.status());
        }

        let data: TmdbSearchResponse = response.json().await.context("Failed to parse TMDb response")?;
        Ok(data.results)
    }

    /// Search BOTH movies and TV shows (TMDb `/search/multi`, popularity order).
    ///
    /// Get detailed movie information
    pub async fn get_movie_details(&self, movie_id: u32) -> Result<TmdbMovieDetails> {
        let url = format!(
            "{}/movie/{}?api_key={}&language=en-US&append_to_response=release_dates",
            TMDB_BASE_URL, movie_id, self.api_key
        );

        let response = self.get_with_retry(&url).await?;

        if !response.status().is_success() {
            anyhow::bail!("TMDb details failed: {}", response.status());
        }

        let data: TmdbMovieDetails = response.json().await.context("Failed to parse TMDb details")?;
        Ok(data)
    }

    /// Search for a TV show by title
    pub async fn search_tv_show(&self, query: &str, year: Option<u32>) -> Result<Vec<TmdbTvSearchResult>> {
        let mut url = format!(
            "{}/search/tv?api_key={}&query={}&language=en-US",
            TMDB_BASE_URL,
            self.api_key,
            urlencoding::encode(query)
        );

        if let Some(year) = year {
            url.push_str(&format!("&first_air_date_year={}", year));
        }

        let response = self.get_with_retry(&url).await?;

        if !response.status().is_success() {
            anyhow::bail!("TMDb TV search failed: {}", response.status());
        }

        let data: TmdbTvSearchResponse = response.json().await.context("Failed to parse TMDb TV response")?;
        Ok(data.results)
    }

    /// Get detailed TV show information
    pub async fn get_tv_show_details(&self, show_id: u32) -> Result<TmdbTvShowDetails> {
        let url = format!(
            "{}/tv/{}?api_key={}&language=en-US&append_to_response=content_ratings",
            TMDB_BASE_URL, show_id, self.api_key
        );

        let response = self.get_with_retry(&url).await?;

        if !response.status().is_success() {
            anyhow::bail!("TMDb TV show details failed: {}", response.status());
        }

        let data: TmdbTvShowDetails = response.json().await.context("Failed to parse TMDb TV show details")?;
        Ok(data)
    }

    /// Get detailed TV season information with episode listing
    pub async fn get_tv_season_details(&self, show_id: u32, season_number: u32) -> Result<TmdbSeasonDetails> {
        let url = format!(
            "{}/tv/{}/season/{}?api_key={}&language=en-US",
            TMDB_BASE_URL, show_id, season_number, self.api_key
        );

        let response = self.get_with_retry(&url).await?;

        if !response.status().is_success() {
            anyhow::bail!("TMDb TV season details failed: {}", response.status());
        }

        let data: TmdbSeasonDetails = response.json().await.context("Failed to parse TMDb TV season details")?;
        Ok(data)
    }

    /// Find a TV show by title with smart fallback
    pub async fn find_tv_show(&self, title: &str, year: Option<u32>) -> Result<Option<TmdbTvShowDetails>> {
        let mut results = self.search_tv_show(title, year).await?;

        if results.is_empty() && year.is_some() {
            results = self.search_tv_show(title, None).await?;
        }

        if let Some(best) = results.first() {
            let details = self.get_tv_show_details(best.id).await?;
            Ok(Some(details))
        } else {
            Ok(None)
        }
    }

    /// Build poster URL from path
    pub fn poster_url(path: &str, size: &str) -> String {
        format!("{}/{}{}", TMDB_IMAGE_BASE, size, path)
    }

    /// Build backdrop URL from path
    pub fn backdrop_url(path: &str, size: &str) -> String {
        format!("{}/{}{}", TMDB_IMAGE_BASE, size, path)
    }

    /// Extract year from release date string
    pub fn extract_year(release_date: &Option<String>) -> Option<u32> {
        release_date
            .as_ref()
            .and_then(|d| d.split('-').next())
            .and_then(|y| y.parse().ok())
    }
}

impl TmdbClient {
    /// Try to match a movie by searching TMDb
    /// Uses smart matching: prefers exact title matches, checks year alignment,
    /// and validates word overlap to avoid picking completely wrong movies.
    /// If year is provided but returns no results, retries without year.
    pub async fn find_movie(&self, title: &str, year: Option<u32>) -> Result<Option<TmdbMovieDetails>> {
        // First try with year (if provided)
        let results = self.search_movie(title, year).await?;

        if results.is_empty() && year.is_some() {
            // Year filter eliminated all results — retry without year
            // The year might not match TMDb's release date exactly
            let results_no_year = self.search_movie(title, None).await?;
            if !results_no_year.is_empty() {
                // Try to find a match that aligns with our extracted year
                let best = self.find_best_match(title, year, &results_no_year);
                match best {
                    Some(result) => {
                        let details = self.get_movie_details(result.id).await?;
                        return Ok(Some(details));
                    }
                    None => return Ok(None),
                }
            }
            return Ok(None);
        }

        if results.is_empty() {
            return Ok(None);
        }

        // Find the best matching result instead of blindly taking the first
        let best = self.find_best_match(title, year, &results);

        match best {
            Some(result) => {
                let details = self.get_movie_details(result.id).await?;
                Ok(Some(details))
            }
            None => Ok(None),
        }
    }

    /// Normalize a title for comparison: lowercase, replace every
    /// non-alphanumeric character with a space, collapse whitespace.
    /// Makes "Top Gun: Maverick" compare equal to "Top Gun Maverick" —
    /// so punctuation differences never push the match to a different result
    /// (e.g. a localized-edition entry like "Top Gun Maverick : Le phénomène").
    fn normalize_title(s: &str) -> String {
        s.to_lowercase()
            .chars()
            .map(|c| if c.is_alphanumeric() { c } else { ' ' })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Find the best matching TMDb result for a given query.
    /// Uses multiple passes: exact match, substring match, word overlap.
    /// When year is available, prefers results that match the year.
    fn find_best_match<'a>(
        &self,
        query: &str,
        year: Option<u32>,
        results: &'a [TmdbSearchResult],
    ) -> Option<&'a TmdbSearchResult> {
        let query_norm = Self::normalize_title(query);
        let query_words: Vec<String> = query_norm
            .split_whitespace()
            .filter(|w| w.len() > 2) // Skip small words ("the", "a", "an", etc.)
            .map(|w| w.to_string())
            .collect();

        // Pass 1: Exact title match (case-insensitive, punctuation-insensitive)
        for result in results {
            if Self::normalize_title(&result.title) == query_norm {
                // Year bonus: prefer exact year match if available
                if let Some(y) = year {
                    if let Some(ry) = Self::extract_year(&result.release_date) {
                        if ry == y {
                            return Some(result);
                        }
                    }
                } else {
                    return Some(result);
                }
            }
        }

        // Pass 2: One title contains the other (normalized)
        for result in results {
            let title_norm = Self::normalize_title(&result.title);
            if title_norm.contains(&query_norm) || query_norm.contains(&title_norm) {
                if let Some(y) = year {
                    if let Some(ry) = Self::extract_year(&result.release_date) {
                        if ry == y {
                            return Some(result);
                        }
                    }
                } else {
                    return Some(result);
                }
            }
        }

        // Pass 3: Word overlap — check how many query words appear in the title
        let threshold = query_words.len().div_ceil(2); // More than half
        for result in results {
            let title_norm = Self::normalize_title(&result.title);
            let matches = query_words
                .iter()
                .filter(|w| title_norm.contains(w.as_str()))
                .count();

            if matches >= threshold {
                if let Some(y) = year {
                    if let Some(ry) = Self::extract_year(&result.release_date) {
                        if ry == y {
                            return Some(result);
                        }
                    }
                } else {
                    return Some(result);
                }
            }
        }

        // Pass 4: Character-level similarity — handles near-miss spellings
        // (e.g. "Manichithrathazhu" vs "Manichitrathazhu")
        for result in results {
            let title_norm = Self::normalize_title(&result.title);
            let common: usize = query_norm
                .chars()
                .filter(|c| title_norm.contains(*c))
                .count();
            let similarity = common as f64 / query_norm.len() as f64;
            // If >80% characters match, it's very likely the same movie
            if similarity >= 0.8 {
                if let Some(y) = year {
                    if let Some(ry) = Self::extract_year(&result.release_date) {
                        if ry == y {
                            return Some(result);
                        }
                    }
                } else {
                    return Some(result);
                }
            }
        }

        // Pass 5: Last resort — if year matches, trust the API's top result
        if let Some(first) = results.first() {
            if let Some(y) = year {
                if let Some(ry) = Self::extract_year(&first.release_date) {
                    if ry == y {
                        return Some(first);
                    }
                }
            }
        }

        // Pass 6: Absolute last resort — return first result only if some word overlaps
        if let Some(first) = results.first() {
            let title_norm = Self::normalize_title(&first.title);
            let has_overlap = query_words.iter().any(|w| title_norm.contains(w.as_str()));
            if has_overlap {
                return Some(first);
            }
        }

        // No reasonable match found
        None
    }
}

// URL encoding helper (simple implementation)
mod urlencoding {
    pub fn encode(s: &str) -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    String::from(b as char)
                }
                _ => format!("%{:02X}", b),
            })
            .collect()
    }
}
