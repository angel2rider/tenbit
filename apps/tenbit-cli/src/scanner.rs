use anyhow::Context as AnyhowContext;
use colored::*;
use indicatif::{ProgressBar, ProgressStyle};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::hf::{self, HfClient, MovieFolder, VideoFile};
use crate::log;
use crate::manifest::{self, Manifest, Movie, MovieVersion};
use crate::overrides::{self, Overrides};
use crate::probe::{self, get_audio_streams, get_subtitle_streams, get_video_stream, ProbeResult};
use crate::tmdb::TmdbClient;
use crate::utils::format_bytes;

/// Maximum concurrent probe operations (ffprobe over HTTP)
const MAX_CONCURRENT_PROBES: usize = 24;
/// Maximum concurrent TMDb API requests
const MAX_CONCURRENT_TMDB: usize = 16;

/// Load existing manifest in read-only mode for incremental sync decisions
fn load_existing_manifest() -> (Vec<Movie>, Vec<crate::manifest::TvShow>, HashSet<String>) {
    let manifest_path = ["/opt/tenbit/manifest.json", "manifest.json", "state/manifest.json"]
        .into_iter()
        .find(|p| std::path::Path::new(p).exists())
        .unwrap_or("manifest.json");

    match manifest::read_manifest(manifest_path) {
        Ok(m) => {
            let mut complete_streams = HashSet::new();
            for movie in &m.movies {
                complete_streams.insert(movie.stream.clone());
                for v in &movie.versions {
                    complete_streams.insert(v.stream.clone());
                }
            }
            for show in &m.shows {
                for sn in &show.seasons {
                    for ep in &sn.episodes {
                        complete_streams.insert(ep.stream.clone());
                        for v in &ep.versions {
                            complete_streams.insert(v.stream.clone());
                        }
                    }
                }
            }
            (m.movies, m.shows, complete_streams)
        }
        Err(_) => (vec![], vec![], HashSet::new()),
    }
}

/// Find the bucket path of a trailer file matching the given movie title.
///
/// Trailers live in the bucket under `trailers/` and are named after the movie
/// title slug (e.g. "Avengers: Endgame" -> "trailers/avengers-endgame.mp4").
/// Matching is case-insensitive on the filename stem.
fn find_trailer(trailer_files: &[String], title: &str) -> Option<String> {
    let slug = hf::slugify(title);
    trailer_files.iter().find(|p| {
        p.get(..9)
            .filter(|prefix| prefix.eq_ignore_ascii_case("trailers/"))
            .and_then(|_| p.get(9..))
            .and_then(|f| f.rsplit_once('.'))
            .map(|(stem, _)| stem.to_lowercase() == slug)
            .unwrap_or(false)
    }).cloned()
}

/// Resolve the effective trailer path for a movie, verifying against the bucket.
///
/// Priority:
/// 1. A trailer already recorded in the manifest — kept only if the file still
///    exists in the bucket (protects against title changes between syncs; a
///    stale path is treated as missing).
/// 2. A bucket trailer file whose slug matches the movie title.
///
/// Used by both `run_sync`'s status block and `tenbit trailers` so reporting
/// is always consistent.
fn resolve_trailer(
    trailer_files: &[String],
    title: &str,
    recorded: &Option<String>,
) -> Option<String> {
    if let Some(path) = recorded {
        if trailer_files.iter().any(|p| p == path) {
            return Some(path.clone());
        }
    }
    find_trailer(trailer_files, title)
}

/// Check if a Movie entry is considered "complete" (has probe metadata + TMDb enrichment)
fn is_movie_complete(movie: &Movie) -> bool {
    movie.tmdbId.is_some()
        && movie.duration > 0
        && !movie.resolution.is_empty()
        && movie.codec != "unknown"
}

/// Run the full sync process — probes via CDN URLs, no file downloads
pub async fn run_sync(force: bool) -> Result<(), anyhow::Error> {
    println!("{}", "Syncing library...".bright_cyan().bold());
    println!();
    log::emit_line("Syncing library...".to_string());

    // Pull the latest shared state (overrides.json, vidmoly.json) from the
    // bucket so this machine starts from the freshest data — a machine that
    // hasn't synced in a while can't clobber newer edits made elsewhere.
    if let Err(e) = crate::state_backup::pull_state_from_bucket().await {
        println!(
            "    ~ Pulling shared state skipped: {}",
            e.to_string().bright_black()
        );
    }

    // Load overrides (persistent metadata corrections)
    let mut overrides = Overrides::load()?;

    // Load environment
    let hf_token = std::env::var("HF_TOKEN")
        .context("HF_TOKEN environment variable not set")?;
    let hf_bucket = std::env::var("HF_BUCKET")
        .unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string());
    let tmdb_key = std::env::var("TMDB_API_KEY").ok();

    // Initialize clients (Arc for sharing across concurrent tasks)
    let hf = Arc::new(HfClient::new(&hf_token, &hf_bucket)?);
    let tmdb = tmdb_key.as_ref().map(|k| TmdbClient::new(k)).transpose()?;
    let tmdb = Arc::new(tmdb);

    // Load existing manifest for incremental sync
    let (existing_movies, existing_shows, complete_streams) = if !force {
        load_existing_manifest()
    } else {
        (vec![], vec![], HashSet::new())
    };

    let mut cached_episodes: HashMap<String, crate::manifest::TvEpisode> = HashMap::new();
    let mut cached_shows: HashMap<String, crate::manifest::TvShow> = HashMap::new();
    for show in &existing_shows {
        cached_shows.insert(show.id.clone(), show.clone());
        for sn in &show.seasons {
            for ep in &sn.episodes {
                cached_episodes.insert(ep.stream.clone(), ep.clone());
                for v in &ep.versions {
                    cached_episodes.insert(v.stream.clone(), ep.clone());
                }
            }
        }
    }

    // Step 1: List files (fast — just metadata from HF API)
    println!("  {}", "1/4 Scanning bucket...".bright_white());
    log::emit_line("1/4 Scanning bucket...".to_string());
    let files = hf.list_files().await?;

    let folders = hf::discover_movies(&files);
    let tv_show_folders = hf::discover_tv_shows(&files);
    println!(
        "    {} Found {} movies, {} TV shows",
        "✓".bright_green(),
        folders.len().to_string().bright_yellow().bold(),
        tv_show_folders.len().to_string().bright_yellow().bold()
    );
    log::emit_line(format!("✓ Found {} movies, {} TV shows", folders.len(), tv_show_folders.len()));
    println!();

    if folders.is_empty() && tv_show_folders.is_empty() {
        println!("  {} No media found in bucket", "⚠".bright_yellow());
        return Ok(());
    }

    // Determine which folders need processing and which can be reused
    let mut folders_to_process: Vec<MovieFolder> = Vec::new();
    let mut reused_movies: Vec<Movie> = Vec::new();
    // Version data (keyed by stream path) carried over from the previous
    // manifest, so a folder that gained a NEW file only re-probes that file —
    // its existing versions are reused as-is instead of being re-probed.
    let mut reusable_versions: HashMap<String, MovieVersion> = HashMap::new();
    // Existing duration per folder name — used when a rebuilt movie ends up
    // with every file reused (no fresh probe to read the duration from).
    let mut existing_durations: HashMap<String, u32> = HashMap::new();
    // Cached movie metadata per folder — preserved when a rebuild's TMDb
    // lookup fails transiently (or TMDb is not configured) instead of
    // regressing to a filename-derived title with no poster/overview.
    let mut cached_movies: HashMap<String, Movie> = HashMap::new();

    // Build lookup: stream path -> existing movie, covering the primary
    // stream AND every version stream (movie ids are filenames, and the main
    // filename changes when a version becomes the new main after another file
    // is deleted — e.g. Eyes Wide Shut's NF rip was removed, so the SoLaR rip
    // became the id).
    let stream_to_existing: HashMap<&str, &Movie> = existing_movies
        .iter()
        .flat_map(|m| {
            std::iter::once((m.id.as_str(), m))
                .chain(m.versions.iter().map(move |v| (v.stream.as_str(), m)))
        })
        .collect();

    for folder in &folders {
        let all_complete = folder.video_files.iter().all(|v| complete_streams.contains(&v.path));
        // The existing movie for this folder is the one that owns ANY of the
        // folder's files (primary or version stream).
        let existing_movie = folder
            .video_files
            .iter()
            .find_map(|v| stream_to_existing.get(v.path.as_str()).copied());
        // A cached movie whose primary stream is a `web/` conversion mirror is a
        // leftover from when web files were scanned as regular catalog items.
        // Rebuild it from its real bucket files so the original stream becomes
        // the primary entry again (the web copy layers on via webstreams.json).
        let primary_is_web_mirror = existing_movie
            .map(|m| m.stream.to_lowercase().starts_with("web/"))
            .unwrap_or(false);
        let has_complete_existing = existing_movie
            .map(|m| is_movie_complete(m) && !primary_is_web_mirror)
            .unwrap_or(false);

        if !force && all_complete && has_complete_existing {
            // Reuse existing movie entry — no probing or TMDb needed
            println!(
                "    {} {} — using cached data",
                "✓".bright_green(),
                folder.name.bright_white()
            );
            if let Some(movie) = existing_movie {
                reused_movies.push(movie.clone());
            }
        } else {
            // Partial: only files that are new/changed get probed; the rest of
            // the folder's versions are carried over from the previous manifest.
            folders_to_process.push(folder.clone());
            if let Some(movie) = existing_movie {
                for v in &movie.versions {
                    reusable_versions.insert(v.stream.clone(), v.clone());
                }
                existing_durations.insert(folder.name.clone(), movie.duration);
                cached_movies.insert(folder.name.clone(), movie.clone());
            }
        }
    }

    // Apply HDR filename fallback to cached movies — the stream path contains the
    // original filename with HDR/DV hints that ffprobe may have missed via HTTP probing.
    for movie in &mut reused_movies {
        for version in &mut movie.versions {
            let fname = version.stream.to_lowercase();
            if !version.hdr && fname.contains("hdr") {
                version.hdr = true;
                if !version.badges.iter().any(|b| b == "HDR10") {
                    version.badges.push("HDR10".to_string());
                }
                // Also update version ID and label to reflect HDR
                if !version.id.ends_with("-hdr") && version.id.ends_with('p') {
                    let base = &version.id[..version.id.len() - 1];
                    version.id = format!("{}p-hdr", base);
                }
                if !version.label.contains("HDR") {
                    version.label = version.label.replace("SDR", "HDR");
                }
            }
            if !version.dolbyVision &&
                (fname.contains("dovi") || fname.contains("dolby vision") || fname.contains("dolbyvision"))
            {
                version.dolbyVision = true;
                if !version.badges.iter().any(|b| b == "Dolby Vision") {
                    version.badges.push("Dolby Vision".to_string());
                }
                if !version.label.contains("+ DV") {
                    version.label.push_str(" + DV");
                }
            }
        }
        // IMAX filename fallback for cached data
        for version in &mut movie.versions {
            let fname = version.stream.to_lowercase();
            if fname.contains("imax") && !version.badges.iter().any(|b| b == "IMAX") {
                version.badges.push("IMAX".to_string());
            }
        }

        // Sync movie-level HDR/DV flags from versions
        movie.hdr = movie.versions.iter().any(|v| v.hdr);
        movie.dolbyVision = movie.versions.iter().any(|v| v.dolbyVision);
    }

    // Backfill content ratings for cached movies if missing
    if let Some(client) = tmdb.as_ref().as_ref() {
        let missing_indices: Vec<usize> = reused_movies
            .iter()
            .enumerate()
            .filter(|(_, m)| m.contentRating.is_none() && m.tmdbId.is_some())
            .map(|(i, _)| i)
            .collect();

        if !missing_indices.is_empty() {
            println!(
                "    {} Fetching age ratings for {} cached movie(s)...",
                "✓".bright_green(),
                missing_indices.len().to_string().bright_yellow()
            );
            let mut set = tokio::task::JoinSet::new();
            let sem = Arc::new(tokio::sync::Semaphore::new(10));
            for idx in missing_indices {
                if let Some(tmdb_id) = reused_movies[idx].tmdbId {
                    let c = client.clone();
                    let permit = sem.clone();
                    set.spawn(async move {
                        let _permit = permit.acquire_owned().await.ok();
                        let cr = match c.get_movie_details(tmdb_id).await {
                            Ok(details) => details.content_rating(),
                            Err(_) => None,
                        };
                        (idx, cr)
                    });
                }
            }
            while let Some(res) = set.join_next().await {
                if let Ok((idx, Some(cr))) = res {
                    reused_movies[idx].contentRating = Some(cr);
                }
            }
        }
    }

    // Log TV shows found and their season/episode counts
    for show in &tv_show_folders {
        let ep_count: usize = show.seasons.iter().map(|s| s.episodes.len()).sum();
        println!(
            "    {} [Series] {} ({} season(s), {} episode(s))",
            "✓".bright_green(),
            show.show_name.bright_white(),
            show.seasons.len(),
            ep_count
        );
        log::emit_line(format!(
            "✓ [Series] {} ({} season(s), {} episode(s))",
            show.show_name,
            show.seasons.len(),
            ep_count
        ));
    }

    println!(
        "    {} new/changed movie(s), {} cached movie(s)",
        folders_to_process.len().to_string().bright_yellow(),
        reused_movies.len().to_string().bright_green()
    );
    println!();

    // Step 2: Probe media files via CDN URLs (streams only headers via HTTP range requests)
    println!("  {}", "2/4 Probing media files via CDN...".bright_white());
    log::emit_line(format!(
        "2/4 Probing media files via CDN... ({} to process)",
        folders_to_process.len()
    ));
    let pb = ProgressBar::new(folders_to_process.len() as u64);
    pb.set_style(
        ProgressStyle::default_bar()
            .template(
                "    {spinner:.green} [{bar:40.cyan/blue}] {pos}/{len} {msg}",
            )
            .unwrap(),
    );

    let probe_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_PROBES));
    let probe_pb = Arc::new(pb);
    let mut probe_results: HashMap<String, Vec<(VideoFile, Option<ProbeResult>)>> =
        HashMap::new();

    let mut probe_set = JoinSet::new();

    for folder in &folders_to_process {
        let sem = probe_semaphore.clone();
        let pb = probe_pb.clone();
        let hf = hf.clone();
        let folder = folder.clone();
        // Incremental: only probe files that aren't already in the previous
        // manifest (unless forced). Existing versions are reused in
        // `build_movies`, so a new version doesn't re-probe its siblings.
        let to_probe: Vec<VideoFile> = if force {
            folder.video_files.clone()
        } else {
            folder
                .video_files
                .iter()
                .filter(|v| !complete_streams.contains(&v.path))
                .cloned()
                .collect()
        };

        probe_set.spawn(async move {
            let _permit = sem.acquire_owned().await.unwrap();
            let mut results = Vec::new();

            for video in &to_probe {
                let probe = match hf.get_cdn_url(&video.path).await {
                    Ok(cdn_url) => {
                        match probe::probe_url(&cdn_url).await {
                            Ok(result) => {
                                let dur = result.format.duration.unwrap_or(0.0);
                                println!(
                                    "    {} {} — {:.1} min, {}x{}, {}",
                                    "✓".bright_green(),
                                    folder.name.bright_white(),
                                    dur / 60.0,
                                    get_video_stream(&result)
                                        .and_then(|s| s.width)
                                        .unwrap_or(0),
                                    get_video_stream(&result)
                                        .and_then(|s| s.height)
                                        .unwrap_or(0),
                                    get_video_stream(&result)
                                        .and_then(|s| s.codec_name.as_deref())
                                        .unwrap_or("unknown")
                                        .bright_cyan(),
                                );
                                Some(result)
                            }
                            Err(e) => {
                                println!(
                                    "    {} {} — probe failed: {}",
                                    "✗".bright_red(),
                                    folder.name.bright_white(),
                                    e.to_string().bright_red()
                                );
                                log::emit_line(format!("✗ {} — probe failed: {}", folder.name, e));
                                None
                            }
                        }
                    }
                    Err(e) => {
                        println!(
                            "    {} {} — CDN URL failed: {}",
                            "✗".bright_red(),
                            folder.name.bright_white(),
                            e.to_string().bright_red()
                        );
                        log::emit_line(format!("✗ {} — CDN URL failed: {}", folder.name, e));
                        None
                    }
                };
                results.push((video.clone(), probe));
            }

            pb.inc(1);
            (folder.name.clone(), results)
        });
    }

    // Wait for all probe tasks and collect results
    while let Some(res) = probe_set.join_next().await {
        match res {
            Ok((name, results)) => {
                probe_results.insert(name, results);
            }
            Err(e) => {
                eprintln!("  {} Probe task panicked: {}", "✗".bright_red(), e);
            }
        }
    }

    probe_pb.finish_with_message("done");
    println!();

    // Step 3: TMDb enrichment (parallel)
    println!("  {}", "3/4 Enriching with TMDb metadata...".bright_white());
    log::emit_line("3/4 Enriching with TMDb metadata...".to_string());

    let tmdb_pb = ProgressBar::new(folders_to_process.len() as u64);
    tmdb_pb.set_style(
        ProgressStyle::default_bar()
            .template("    {spinner:.green} [{bar:40.cyan/blue}] {pos}/{len} {msg}")
            .unwrap(),
    );

    let tmdb_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_TMDB));
    let tmdb_pb = Arc::new(tmdb_pb);
    let mut tmdb_results: HashMap<String, Option<crate::tmdb::TmdbMovieDetails>> =
        HashMap::new();

    if !tmdb.is_some() {
        println!(
            "    {} TMDb not configured, skipping metadata enrichment",
            "~".bright_yellow()
        );
    }

    let mut tmdb_set = JoinSet::new();

    // Gemini smart-match is available when GEMINI_API_KEY is set; used as a
    // fallback below when TMDb's own search finds nothing.
    let gemini_available = std::env::var("GEMINI_API_KEY")
        .map(|k| !k.trim().is_empty())
        .unwrap_or(false);

    for folder in &folders_to_process {
        let sem = tmdb_semaphore.clone();
        let pb = tmdb_pb.clone();
        let tmdb = tmdb.clone();
        let folder_name = folder.name.clone();
        // The raw filename is the best hint for Gemini — it carries the
        // release-group tags, region, and spelling the folder name loses.
        let filename = folder
            .video_files
            .first()
            .map(|v| v.filename.clone())
            .unwrap_or_default();
        let year = folder
            .video_files
            .first()
            .and_then(|v| {
                let meta = crate::hf::parse_filename_metadata(&v.filename);
                meta.year
            });

        tmdb_set.spawn(async move {
            let _permit = sem.acquire_owned().await.unwrap();
            let result = match tmdb.as_ref() {
                Some(client) => {
                    let mut details = match client.find_movie(&folder_name, year).await {
                        Ok(details) => details,
                        Err(e) => {
                            // Log enrichment failures instead of silently dropping the movie.
                            eprintln!(
                                "    ~ {} — TMDb enrichment failed: {}",
                                folder_name.bright_yellow(),
                                e.to_string().bright_red()
                            );
                            log::emit_line(format!("~ {} — TMDb enrichment failed: {}", folder_name, e));
                            None
                        }
                    };

                    // Smart-match fallback: TMDb found nothing — ask Gemini to
                    // identify the film from the raw filename, then retry with
                    // the canonical title. Non-fatal: any Gemini failure keeps
                    // the original (empty) result.
                    if details.is_none() && gemini_available && !filename.is_empty() {
                        match crate::analyze::gemini_identify_movie(&filename).await {
                            Ok(Some((ai_title, ai_year))) if !ai_title.is_empty() => {
                                if let Ok(Some(found)) =
                                    client.find_movie(&ai_title, ai_year.or(year)).await
                                {
                                    details = Some(found);
                                    println!(
                                        "    {} {} — Gemini matched \"{}\"",
                                        "[AI]".bright_magenta(),
                                        folder_name.bright_white(),
                                        ai_title.bright_cyan()
                                    );
                                    log::emit_line(format!(
                                        "[AI] {} — Gemini matched \"{}\"",
                                        folder_name, ai_title
                                    ));
                                }
                            }
                            _ => {}
                        }
                    }

                    details
                }
                None => None,
            };
            pb.inc(1);
            (folder_name, result)
        });
    }

    while let Some(res) = tmdb_set.join_next().await {
        match res {
            Ok((name, details)) => {
                tmdb_results.insert(name, details);
            }
            Err(e) => {
                eprintln!("  {} TMDb task panicked: {}", "✗".bright_red(), e);
            }
        }
    }
    tmdb_pb.finish_with_message("done");
    println!();

    // Step 4: Generate manifest
    println!("  {}", "4/4 Generating manifest...".bright_white());
    log::emit_line("4/4 Generating manifest...".to_string());
    let movies = build_movies(
        &folders_to_process.iter().collect::<Vec<_>>(),
        &probe_results,
        &tmdb_results,
        &reusable_versions,
        &existing_durations,
        &cached_movies,
    );

    // Merge with reused movies (ones that were skipped because they're complete)
    let mut all_movies = movies;
    all_movies.extend(reused_movies);

    // Run the shared merge + override pipeline (also used by the admin
    // publish path so re-matches merge instantly, without a full sync).
    all_movies = apply_merges_and_overrides(all_movies, &overrides);

    // Prune overrides that no longer reference any live file in the bucket
    // (uses the raw file listing, so hidden/merged movies keep their overrides),
    // then persist.
    let live_paths: HashSet<String> = files.iter().map(|f| f.rfilename.clone()).collect();
    let live_show_ids: HashSet<String> = tv_show_folders
        .iter()
        .map(|s| hf::slugify(&s.show_name))
        .collect();
    let pruned = overrides.prune_missing(&live_paths, &live_show_ids);
    if pruned > 0 {
        println!(
            "    {} pruned {} stale override(s)",
            "~".bright_yellow(),
            pruned.to_string().bright_white()
        );
        log::emit_line(format!("~ pruned {} stale override(s)", pruned));
    }
    overrides.save()?;

    // Probe TV show episode files in parallel via CDN (with smart incremental caching)
    let mut tv_probe_map: HashMap<String, ProbeResult> = HashMap::new();
    if !tv_show_folders.is_empty() {
        let mut tv_videos_to_probe = Vec::new();
        let mut cached_count = 0usize;

        for show in &tv_show_folders {
            for season in &show.seasons {
                for ep in &season.episodes {
                    for video in &ep.video_files {
                        let is_cached = !force
                            && cached_episodes
                                .get(&video.path)
                                .map(|cached| cached.fileSize == video.size.unwrap_or(0))
                                .unwrap_or(false);
                        if is_cached {
                            cached_count += 1;
                        } else {
                            tv_videos_to_probe.push(video.clone());
                        }
                    }
                }
            }
        }

        if tv_videos_to_probe.is_empty() {
            println!(
                "  {} {} (all {} episodes cached)",
                "3.5/4 TV episodes:".bright_white(),
                "✓ verified".bright_green(),
                cached_count
            );
            log::emit_line(format!(
                "3.5/4 TV episodes verified from cache ({} cached, 0 to probe)",
                cached_count
            ));
        } else {
            println!(
                "  {}",
                format!(
                    "3.5/4 Probing {} TV episode files via CDN ({} cached)...",
                    tv_videos_to_probe.len(),
                    cached_count
                )
                .bright_white()
            );
            log::emit_line(format!(
                "3.5/4 Probing {} TV episode files via CDN...",
                tv_videos_to_probe.len()
            ));

            let tv_pb = ProgressBar::new(tv_videos_to_probe.len() as u64);
            tv_pb.set_style(
                ProgressStyle::default_bar()
                    .template("    {spinner:.green} [{bar:40.cyan/blue}] {pos}/{len} {msg}")
                    .unwrap(),
            );
            let tv_pb = Arc::new(tv_pb);
            let mut tv_set = JoinSet::new();

            for video in tv_videos_to_probe {
                let sem = probe_semaphore.clone();
                let pb = tv_pb.clone();
                let hf = hf.clone();

                tv_set.spawn(async move {
                    let _permit = sem.acquire_owned().await.unwrap();
                    let probe = match hf.get_cdn_url(&video.path).await {
                        Ok(cdn_url) => match probe::probe_url(&cdn_url).await {
                            Ok(res) => Some(res),
                            Err(e) => {
                                log::emit_line(format!("~ TV probe fallback for {}: {}", video.path, e));
                                None
                            }
                        },
                        Err(e) => {
                            log::emit_line(format!("~ TV CDN URL failed for {}: {}", video.path, e));
                            None
                        }
                    };
                    pb.inc(1);
                    (video.path, probe)
                });
            }

            while let Some(res) = tv_set.join_next().await {
                if let Ok((path, Some(probe))) = res {
                    tv_probe_map.insert(path, probe);
                }
            }
            tv_pb.finish_with_message("done");
        }
    }

    let mut all_shows = build_tv_shows(
        &tv_show_folders,
        &tv_probe_map,
        &cached_shows,
        &cached_episodes,
        tmdb.as_ref().as_ref(),
    )
    .await;

    // Apply manual show overrides (trailer, title, poster, ...) and drop
    // shows marked hidden from the published catalog.
    crate::overrides::apply_post_merge_shows(&mut all_shows, &overrides);

    // Match trailers from the bucket's trailers/ folder for BOTH movies and TV shows
    let trailer_files = hf::list_trailer_files(&files);
    let mut matched_trailers: HashSet<String> = HashSet::new();

    for movie in &mut all_movies {
        if let Some(path) = resolve_trailer(&trailer_files, &movie.title, &movie.trailer) {
            movie.trailer = Some(path.clone());
            matched_trailers.insert(path);
        } else {
            movie.trailer = None;
        }
    }

    for show in &mut all_shows {
        if let Some(path) = resolve_trailer(&trailer_files, &show.title, &show.trailer) {
            show.trailer = Some(path.clone());
            matched_trailers.insert(path);
        } else {
            show.trailer = None;
        }
    }

    // Report trailer status for movies and TV shows
    println!();
    println!("  {}", "Trailers:".bright_white().bold());
    for movie in &all_movies {
        match &movie.trailer {
            Some(path) => {
                println!(
                    "    {} [Movie] {} → {}",
                    "✓".bright_green(),
                    movie.title.bright_white(),
                    path.bright_cyan()
                );
            }
            None => {
                println!(
                    "    {} [Movie] {} — upload as {}",
                    "✗".bright_red(),
                    movie.title.bright_white(),
                    format!("trailers/{}.mp4", hf::slugify(&movie.title)).bright_yellow()
                );
            }
        }
    }
    for show in &all_shows {
        match &show.trailer {
            Some(path) => {
                println!(
                    "    {} [Series] {} → {}",
                    "✓".bright_green(),
                    show.title.bright_white(),
                    path.bright_cyan()
                );
            }
            None => {
                println!(
                    "    {} [Series] {} — upload as {}",
                    "✗".bright_red(),
                    show.title.bright_white(),
                    format!("trailers/{}.mp4", hf::slugify(&show.title)).bright_yellow()
                );
            }
        }
    }

    let orphaned: Vec<&String> = trailer_files
        .iter()
        .filter(|p| !matched_trailers.contains(*p))
        .collect();
    if !orphaned.is_empty() {
        println!(
            "    {} unused trailer file(s): {}",
            "⚠".bright_yellow(),
            orphaned
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
                .bright_black()
        );
    }

    let total_movie_size: u64 = all_movies
        .iter()
        .flat_map(|m| m.versions.iter().map(|v| v.fileSize))
        .sum();

    let total_show_size: u64 = all_shows
        .iter()
        .flat_map(|s| s.seasons.iter().flat_map(|sn| sn.episodes.iter().flat_map(|e| e.versions.iter().map(|v| v.fileSize))))
        .sum();

    let total_episodes: usize = all_shows
        .iter()
        .map(|s| s.seasons.iter().map(|sn| sn.episodes.len()).sum::<usize>())
        .sum();

    let manifest = Manifest {
        version: 1,
        generated_at: chrono::Utc::now().to_rfc3339(),
        total_movies: all_movies.len(),
        total_shows: all_shows.len(),
        total_episodes,
        total_size: total_movie_size + total_show_size,
        movies: all_movies,
        shows: all_shows,
    };

    let manifest_path = if std::path::Path::new("/opt/tenbit").is_dir() {
        "/opt/tenbit/manifest.json"
    } else if std::path::Path::new("manifest.json").exists() {
        "manifest.json"
    } else {
        "manifest.json"
    };
    manifest::write_manifest(&manifest, manifest_path)?;

    println!(
        "    {} Manifest written to {}",
        "✓".bright_green(),
        manifest_path.bright_yellow()
    );
    println!();

    // Step 5: Upload to Cloudflare KV via the REST API directly
    // (no Node / wrangler needed — keeps the binary self-contained)
    println!("  {}", "5/4 Syncing to Cloudflare KV...".bright_white());

    let kv_result = push_to_kv(&manifest).await;
    match kv_result {
        Ok(()) => {
            println!(
                "    {} Manifest uploaded to KV (live site updated)",
                "✓".bright_green()
            );
            log::emit_line("✓ Manifest uploaded to KV (live site updated)".to_string());
        }
        Err(e) => {
            println!(
                "    {} KV upload skipped: {}",
                "~".bright_yellow(),
                e.to_string().bright_white()
            );
            log::emit_line(format!("~ KV upload skipped: {}", e));
        }
    }

    // Step 5b: Mirror the manifest into D1 (source of truth for the Worker).
    // Best-effort like the KV push — a failure leaves KV covering reads.
    let d1_result = crate::d1::push_manifest_to_d1(&manifest).await;
    match d1_result {
        Ok(stats) => {
            println!(
                "    {} Manifest written to D1 ({} changed, {} skipped)",
                "✓".bright_green(),
                stats.changed.to_string().bright_yellow(),
                stats.skipped.to_string().bright_black()
            );
            log::emit_line(format!(
                "✓ Manifest written to D1 ({} changed, {} skipped)",
                stats.changed, stats.skipped
            ));
        }
        Err(e) => {
            println!(
                "    {} D1 write skipped: {}",
                "~".bright_yellow(),
                e.to_string().bright_white()
            );
            log::emit_line(format!("~ D1 write skipped: {}", e));
        }
    }
    println!();

    // Step 6: Push the shared state files (manifest, overrides, vidmoly) to
    // the bucket so the other machine sees them, and back them up to git.
    // Best-effort — a failure here must never fail the sync.
    if let Err(e) = crate::state_backup::push_state_to_bucket().await {
        println!(
            "    ~ State upload skipped: {}",
            e.to_string().bright_black()
        );
    }
    if let Err(e) = crate::state_backup::git_backup().await {
        println!(
            "    ~ Git backup skipped: {}",
            e.to_string().bright_black()
        );
    }

    if std::env::var("VIDARA_API_KEY").is_ok() {
        println!("  {}", "6/4 Auto-syncing Vidara encodes...".bright_white());
        match crate::vidara::sync(false).await {
            Ok(msg) => println!("    {} {}", "✓".bright_green(), msg),
            Err(e) => println!("    {} Vidara sync skipped: {}", "~".bright_yellow(), e),
        }
    }

    // Summary
    println!("{}", "Sync complete!".bright_green().bold());
    let tv_summary = if manifest.total_shows > 0 {
        format!(
            ", {} TV shows ({} episodes)",
            manifest.total_shows.to_string().bright_yellow().bold(),
            manifest.total_episodes.to_string().bright_cyan()
        )
    } else {
        String::new()
    };
    let tv_log = if manifest.total_shows > 0 {
        format!(
            ", {} TV shows ({} episodes)",
            manifest.total_shows, manifest.total_episodes
        )
    } else {
        String::new()
    };
    println!(
        "   {} movies{}, {} total",
        manifest.total_movies.to_string().bright_yellow().bold(),
        tv_summary,
        format_bytes(manifest.total_size).bright_cyan()
    );
    log::emit_line(format!(
        "Sync complete! {} movies{}, {} total",
        manifest.total_movies,
        tv_log,
        format_bytes(manifest.total_size)
    ));

    Ok(())
}

/// Generate manifest without the full sync (reuse existing data)
pub async fn generate_manifest(output: &str) -> Result<(), anyhow::Error> {
    println!("{}", "Generating manifest...".bright_cyan().bold());
    run_sync(false).await?;
    // `run_sync` writes to manifest.json in place; honor the requested output
    // path (if different) so `tenbit manifest -o out.json` doesn't silently
    // ignore the flag.
    if output != "manifest.json" {
        std::fs::copy("manifest.json", output)
            .with_context(|| format!("Failed to copy manifest to {}", output))?;
        println!(
            "    {} Manifest copied to {}",
            "✓".bright_green(),
            output.bright_yellow()
        );
    }
    Ok(())
}

/// List trailer status for every movie in the manifest.
/// Shows which trailers are matched and, for missing ones, the exact
/// filename to use — "the CLI gives you the name, you rename & upload".
pub async fn run_trailer_list() -> Result<(), anyhow::Error> {
    println!("{}", "Trailer status".bright_cyan().bold());
    println!();

    let manifest = manifest::read_manifest("manifest.json")?;
    let overrides = Overrides::load().unwrap_or_default();

    let hf_token = std::env::var("HF_TOKEN")
        .context("HF_TOKEN environment variable not set")?;
    let hf_bucket = std::env::var("HF_BUCKET")
        .unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string());

    let hf = HfClient::new(&hf_token, &hf_bucket)?;
    let files = hf.list_files().await?;
    let trailer_files = hf::list_trailer_files(&files);

    let mut matched = 0usize;
    let total_count = manifest.movies.len() + manifest.shows.len();
    let mut matched_files: HashSet<String> = HashSet::new();

    if !manifest.movies.is_empty() {
        println!("  {}", "Movies:".bright_white().bold());
        for movie in &manifest.movies {
            let ov_trailer = overrides.movies.get(&movie.id).and_then(|o| o.trailer.as_ref()).cloned();
            match resolve_trailer(&trailer_files, &movie.title, &ov_trailer.or(movie.trailer.clone())) {
                Some(path) => {
                    matched += 1;
                    matched_files.insert(path.clone());
                    println!(
                        "    {} {} → {}",
                        "✓".bright_green(),
                        movie.title.bright_white(),
                        path.bright_cyan()
                    );
                }
                None => {
                    println!(
                        "    {} {} — upload as {}",
                        "✗".bright_red(),
                        movie.title.bright_white(),
                        format!("trailers/{}.mp4", hf::slugify(&movie.title)).bright_yellow()
                    );
                }
            }
        }
    }

    if !manifest.shows.is_empty() {
        println!();
        println!("  {}", "TV Shows:".bright_white().bold());
        for show in &manifest.shows {
            let ov_trailer = overrides.shows.get(&show.id).and_then(|o| o.trailer.as_ref()).cloned();
            match resolve_trailer(&trailer_files, &show.title, &ov_trailer.or(show.trailer.clone())) {
                Some(path) => {
                    matched += 1;
                    matched_files.insert(path.clone());
                    println!(
                        "    {} {} → {}",
                        "✓".bright_green(),
                        show.title.bright_white(),
                        path.bright_cyan()
                    );
                }
                None => {
                    println!(
                        "    {} {} — upload as {}",
                        "✗".bright_red(),
                        show.title.bright_white(),
                        format!("trailers/{}.mp4", hf::slugify(&show.title)).bright_yellow()
                    );
                }
            }
        }
    }

    let unused: Vec<&String> = trailer_files
        .iter()
        .filter(|p| !matched_files.contains(*p))
        .collect();
    if !unused.is_empty() {
        println!();
        println!(
            "  {} unused trailer file(s): {}",
            "⚠".bright_yellow(),
            unused
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
                .bright_black()
        );
    }

    println!();
    println!(
        "  {} trailer(s) matched, {} missing",
        matched.to_string().bright_green().bold(),
        (total_count.saturating_sub(matched)).to_string().bright_yellow().bold()
    );
    println!();
    println!(
        "  {}",
        "How it works: rename your trailer file to the suggested name, upload it to the trailers/ folder in the bucket, then run `tenbit sync`.".bright_black()
    );
    Ok(())
}

/// Run the full merge + override pipeline over a movie list.
///
/// Shared by `run_sync` and the admin server's publish path so that the same
/// merge decisions (TMDb-ID merging, title-based fallback, label
/// normalization, post-merge overrides, badge aggregation, title sort) are
/// made everywhere — a metadata re-match in the admin panel merges instantly
/// instead of waiting for the next full sync.
pub fn apply_merges_and_overrides(
    mut movies: Vec<Movie>,
    overrides: &Overrides,
) -> Vec<Movie> {
    // Apply overrides *before* merging so corrected TMDb ids + titles drive
    // merge decisions (e.g. renaming a duplicate to the real movie's name).
    overrides::apply_pre_merge(&mut movies, overrides);
    let no_merge = overrides::no_merge_ids(&movies, overrides);

    // Merge movies that share a TMDb ID (or title+year fallback) into a
    // single entry with multiple versions.
    movies = merge_by_tmdb_id(movies, &no_merge);

    // Recompute version labels/ids from probed resolution so cached movies
    // pick up label fixes (e.g. 1920x1038 → "1080p HDR" instead of the old
    // "720p HDR") without re-probing. Runs BEFORE apply_post_merge, so a
    // manual label override from the admin panel still wins.
    for movie in &mut movies {
        normalize_version_labels(movie);
    }

    // Apply full overrides (title, year, overview, badges, hidden, version edits)
    overrides::apply_post_merge(&mut movies, overrides);

    // Union all version badges into movie-level badges so multi-version movies
    // show aggregated badges (e.g., "4K" shows on the card even if the first version is 720p)
    for movie in &mut movies {
        let mut all_badges: Vec<String> = movie.badges.clone();
        for version in &movie.versions {
            for b in &version.badges {
                if !all_badges.contains(b) {
                    all_badges.push(b.clone());
                }
            }
        }
        all_badges.sort();
        all_badges.dedup();
        movie.badges = all_badges;
    }

    movies.sort_by(|a, b| a.title.cmp(&b.title));
    movies
}

/// Merge movies that share the same TMDb ID into a single entry with combined versions.
///
/// When two separate movie entries have the same TMDb ID (e.g., 4K and 1080p versions
/// of the same film that were in different folders), this merges them:
/// - Keeps the entry with the most complete metadata (poster, backdrop, overview)
/// - Combines all versions from both entries into the merged movie
/// - Updates the total file size
fn merge_by_tmdb_id(movies: Vec<Movie>, no_merge: &HashSet<String>) -> Vec<Movie> {
    let mut groups: HashMap<Option<u32>, Vec<Movie>> = HashMap::new();
    let mut standalone = Vec::new();

    for movie in movies {
        if no_merge.contains(&movie.id) {
            // User explicitly split this movie — keep it separate even if it
            // shares a TMDb ID with another entry.
            standalone.push(movie);
        } else {
            groups.entry(movie.tmdbId).or_default().push(movie);
        }
    }

    let mut result = Vec::with_capacity(groups.len() + standalone.len());

    for (tmdb_id, group) in groups {
        if group.len() == 1 || tmdb_id.is_none() {
            // Single movie or no TMDb ID — keep as-is
            result.extend(group);
        } else {
            // Multiple movies share the same TMDb ID — merge them into one
            result.push(merge_movie_group(group));
        }
    }

    result.extend(standalone);

    // Title-based fallback: two versions of the same film that never got a
    // TMDb match (or only one did) end up as separate movies. If they share
    // the same normalized title + year, they are almost certainly the same
    // movie in different qualities — merge them too. This is what makes the
    // admin panel's "set the same name on both" flow merge without needing
    // the user to hunt down a TMDb ID.
    result = merge_by_title_fallback(result, no_merge);
    result
}

/// Normalize a title for grouping: lowercase, every non-alphanumeric char
/// becomes a space, whitespace collapsed. "K.G.F - Chapter 1" ==
/// "KGF Chapter 1", "Top Gun: Maverick" == "Top Gun Maverick".
fn normalize_title_key(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Merge movies that share the same normalized title + year into a single
/// entry. Runs after the TMDb-ID pass so it only sees movies the ID pass
/// couldn't unify (different IDs or None).
///
/// Safety: a group is only merged when its members don't disagree on TMDb —
/// i.e. all `tmdbId`s are the same (or None). If two same-titled movies
/// matched DIFFERENT TMDb entries, they are genuinely different films
/// (e.g. a remake) and are left separate.
fn merge_by_title_fallback(movies: Vec<Movie>, no_merge: &HashSet<String>) -> Vec<Movie> {
    let mut title_groups: HashMap<(String, u32), Vec<Movie>> = HashMap::new();
    let mut kept = Vec::new();

    for movie in movies {
        if no_merge.contains(&movie.id) {
            // User explicitly split this movie — keep it separate.
            kept.push(movie);
            continue;
        }
        let key = (normalize_title_key(&movie.title), movie.year);
        title_groups.entry(key).or_default().push(movie);
    }

    let mut result = Vec::with_capacity(kept.len() + title_groups.len());
    result.extend(kept);

    for (_, group) in title_groups {
        if group.len() < 2 {
            result.extend(group);
            continue;
        }

        // All members that matched TMDb must agree on the ID, or it's a
        // different film with the same title.
        let mut some_ids: HashSet<u32> = HashSet::new();
        for m in &group {
            if let Some(id) = m.tmdbId {
                some_ids.insert(id);
            }
        }
        if some_ids.len() > 1 {
            result.extend(group);
            continue;
        }

        result.push(merge_movie_group(group));
    }

    result
}

/// Merge a group of movies (same TMDb ID) into a single movie entry.
/// The "best" entry (richest metadata) becomes the parent; all versions from
/// other entries are collected into its versions list.
fn merge_movie_group(mut movies: Vec<Movie>) -> Movie {
    // Find the index of the movie with the richest metadata
    let best_idx = movies
        .iter()
        .enumerate()
        .max_by_key(|(_, m)| {
            let mut score: u32 = 0;
            // A TMDb-matched entry is the canonical parent — it carries real
            // metadata and its ID identifies the film. Scoring it far above
            // everything else also makes the choice deterministic: when an
            // unmatched duplicate ties on metadata, the matched entry always
            // wins regardless of (HashMap-randomized) group order.
            if m.tmdbId.is_some() { score += 100; }
            if m.overview.is_some() { score += 10; }
            if m.poster.is_some() || m.tmdbPosterUrl.is_some() { score += 5; }
            if m.backdrop.is_some() || m.tmdbBackdropUrl.is_some() { score += 3; }
            if m.rating.is_some() && m.rating.unwrap_or(0.0) > 0.0 { score += 2; }
            if m.contentRating.is_some() { score += 2; }
            score
        })
        .map(|(i, _)| i)
        .unwrap_or(0);

    // Swap-remove the best movie (O(1), preserves order of remaining)
    let mut best = movies.swap_remove(best_idx);

    // Collect all versions from the other movies into the best entry
    let version_count_before = best.versions.len();
    for other in movies {
        best.versions.extend(other.versions);
        // Carry over a trailer if the best entry doesn't have one
        if best.trailer.is_none() {
            best.trailer = other.trailer.clone();
        }
        if best.contentRating.is_none() {
            best.contentRating = other.contentRating.clone();
        }
    }

    // Deduplicate versions by stream path (same physical file can have different
    // version IDs when HDR/DV detection changes between syncs)
    let mut seen_streams: HashSet<String> = HashSet::new();
    let mut deduped: Vec<MovieVersion> = Vec::new();
    // Process in reverse so later entries (newer probes) override earlier ones
    for v in best.versions.into_iter().rev() {
        if seen_streams.insert(v.stream.clone()) {
            deduped.push(v);
        }
    }
    deduped.reverse();
    best.versions = deduped;

    let version_count_after = best.versions.len();
    let added = version_count_after.saturating_sub(version_count_before);

    if added > 0 || version_count_before > best.versions.len() {
        // Update total fileSize to reflect all versions
        best.fileSize = best.versions.iter().map(|v| v.fileSize).sum();
        if added > 0 {
            eprintln!(
                "    {} Merged {} additional version(s) into \"{}\" (TMDb ID: {})",
                "+".bright_magenta(),
                added.to_string().bright_yellow(),
                best.title.bright_white(),
                best.tmdbId.map(|id| id.to_string()).unwrap_or_default().bright_cyan()
            );
        }
    }

    best
}

/// Build movie list from scan + probe results + TMDb enrichment
fn build_movies(
    folders: &[&MovieFolder],
    probe_results: &HashMap<String, Vec<(VideoFile, Option<ProbeResult>)>>,
    tmdb_results: &HashMap<String, Option<crate::tmdb::TmdbMovieDetails>>,
    reusable_versions: &HashMap<String, MovieVersion>,
    existing_durations: &HashMap<String, u32>,
    cached_movies: &HashMap<String, Movie>,
) -> Vec<Movie> {
    let mut movies = Vec::new();

    for folder in folders {
        let probes = match probe_results.get(&folder.name) {
            Some(v) => v,
            None => continue,
        };

        let mut versions = Vec::new();

        // Incremental: probe_results only contains files that were re-probed
        // this sync. Walk the folder's files in order and use a fresh probe
        // when available, else the previous manifest's version for that
        // stream, else a filename-metadata fallback.
        let probe_map: HashMap<&str, &ProbeResult> = probes
            .iter()
            .filter_map(|(v, p)| p.as_ref().map(|p| (v.path.as_str(), p)))
            .collect();

        for video in &folder.video_files {
            let version = if let Some(probe) = probe_map.get(video.path.as_str()) {
                    let video_stream = get_video_stream(probe);
                    let audio_streams = get_audio_streams(probe);
                    let subtitle_streams = get_subtitle_streams(probe);

                    let width = video_stream.and_then(|s| s.width).unwrap_or(0);
                    let height = video_stream.and_then(|s| s.height).unwrap_or(0);
                    let codec = video_stream
                        .and_then(|s| s.codec_name.clone())
                        .unwrap_or_else(|| "unknown".to_string());
                    let mut hdr = probe::extract_badges(probe)
                        .iter()
                        .any(|b| b == "HDR10" || b == "Dolby Vision");
                    let mut dolby_vision = probe::has_dolby_vision(probe);

                    // Filename fallback: ffprobe often misses HDR/DV metadata when
                    // probing over HTTP range requests, so check the filename for hints.
                    if !hdr || !dolby_vision {
                        let fname = video.filename.to_lowercase();
                        if !hdr {
                            hdr = fname.contains("hdr");
                        }
                        if !dolby_vision {
                            dolby_vision = fname.contains("dovi") || fname.contains("dolby vision")
                                || fname.contains("dolbyvision");
                        }
                    }

                    let resolution = if width > 0 && height > 0 {
                        format!("{}x{}", width, height)
                    } else {
                        "Unknown".to_string()
                    };

                    let bitrate = probe.format.bit_rate.unwrap_or(0)
                        .max(video_stream.and_then(|s| s.bit_rate).unwrap_or(0)) as u32;

                    let container = probe
                        .format
                        .format_name
                        .clone()
                        .unwrap_or_else(|| "unknown".to_string());

                    let mut badges = probe::extract_badges(probe);

                    // IMAX filename detection (ffprobe doesn't report this)
                    let fname_imax = video.filename.to_lowercase().contains("imax");
                    if fname_imax && !badges.iter().any(|b| b == "IMAX") {
                        badges.push("IMAX".to_string());
                    }

                    // If filename fallback detected HDR/DV that ffprobe missed, add those badges
                    if hdr && !badges.iter().any(|b| b == "HDR10") {
                        badges.push("HDR10".to_string());
                    }
                    if dolby_vision && !badges.iter().any(|b| b == "Dolby Vision") {
                        badges.push("Dolby Vision".to_string());
                    }

                    // Build audio track manifest entries
                    let audio_tracks: Vec<crate::manifest::AudioTrack> = audio_streams
                        .iter()
                        .enumerate()
                        .map(|(idx, s)| {
                            let is_default = s
                                .disposition
                                .as_ref()
                                .and_then(|d| d.default)
                                .unwrap_or(0)
                                == 1;
                            crate::manifest::AudioTrack {
                                index: idx as u32,
                                codec: s
                                    .codec_name
                                    .clone()
                                    .unwrap_or_else(|| "unknown".to_string()),
                                language: s
                                    .tags
                                    .as_ref()
                                    .and_then(|t| t.get("language").cloned())
                                    .unwrap_or_else(|| "und".to_string()),
                                channels: s.channels.unwrap_or(2),
                                bitrate: s.bit_rate.map(|b| b as u32),
                                isDefault: is_default,
                            }
                        })
                        .collect();

                    // Build subtitle track manifest entries
                    let subtitle_tracks: Vec<crate::manifest::SubtitleTrack> = subtitle_streams
                        .iter()
                        .enumerate()
                        .map(|(idx, s)| {
                            let is_default = s
                                .disposition
                                .as_ref()
                                .and_then(|d| d.default)
                                .unwrap_or(0)
                                == 1;
                            crate::manifest::SubtitleTrack {
                                index: idx as u32,
                                language: s
                                    .tags
                                    .as_ref()
                                    .and_then(|t| t.get("language").cloned())
                                    .unwrap_or_else(|| "und".to_string()),
                                codec: s
                                    .codec_name
                                    .clone()
                                    .unwrap_or_else(|| "unknown".to_string()),
                                isDefault: is_default,
                                forced: s
                                    .disposition
                                    .as_ref()
                                    .and_then(|d| d.forced)
                                    .unwrap_or(0)
                                    == 1,
                                vtt_url: None,
                            }
                        })
                        .collect();

                    // Parse frame rate from ffprobe's r_frame_rate (e.g. "24000/1001")
                    let fps = video_stream
                        .and_then(|s| s.r_frame_rate.as_ref())
                        .map(|r| probe::parse_frame_rate(r))
                        .unwrap_or(0.0);

                    let eff_height = eff_height(width, height);
                    let version_id = format!(
                        "{}p{}{}",
                        eff_height,
                        if hdr { "-hdr" } else { "" },
                        version_id_suffix(&video.path),
                    );

                    let version = MovieVersion {
                        id: version_id,
                        label: format!(
                            "{} {}{}",
                            resolution_label(width, height),
                            if hdr { "HDR" } else { "SDR" },
                            if dolby_vision { " + DV" } else { "" },
                        ),
                        stream: video.path.clone(),
                        resolution,
                        codec: codec.clone(),
                        bitrate,
                        fps,
                        hdr,
                        dolbyVision: dolby_vision,
                        container: container.clone(),
                        fileSize: video.size.unwrap_or(0),
                        audioTracks: audio_tracks,
                        subtitleTracks: subtitle_tracks,
                        badges: badges.clone(),
                    };

                    version
            } else if let Some(existing) = reusable_versions.get(&video.path) {
                // Carry over the previous manifest's version for this file
                // (it wasn't re-probed — incremental sync).
                existing.clone()
            } else {
                // Fallback: minimal metadata from filename
                let meta = hf::parse_filename_metadata(&video.filename);
                    let badges = hf::badges_from_metadata(&meta);

                    let fallback_eff_height = eff_height(meta.width, meta.height);
                    let version = MovieVersion {
                        id: format!(
                            "{}p{}",
                            fallback_eff_height,
                            version_id_suffix(&video.path),
                        ),
                        label: format!(
                            "{}{}",
                            resolution_label(meta.width, meta.height),
                            if meta.hdr { " HDR" } else { "" },
                        ),
                        stream: video.path.clone(),
                        resolution: meta.resolution.clone(),
                        codec: meta.codec.clone(),
                        bitrate: 0,
                        fps: 0.0,
                        hdr: meta.hdr,
                        dolbyVision: meta.dolby_vision,
                        container: meta.container.clone(),
                        fileSize: video.size.unwrap_or(0),
                        audioTracks: vec![crate::manifest::AudioTrack {
                            index: 0,
                            codec: meta.audio_codec.clone(),
                            language: "und".to_string(),
                            channels: meta.audio_channels,
                            bitrate: None,
                            isDefault: true,
                        }],
                        subtitleTracks: vec![],
                        badges: badges.clone(),
                    };

                    version
            };

            versions.push(version);
        }

        if versions.is_empty() {
            continue;
        }

        let main = &versions[0];
        let tmdb = tmdb_results.get(&folder.name).and_then(|v| v.as_ref());
        let cached = cached_movies.get(&folder.name);

        // Use the actual filename from the bucket as the movie ID
        let movie_id = main.stream.clone();

        // If TMDb lookup failed (or is unconfigured) during a rebuild, keep
        // the previously cached metadata rather than regressing to a
        // filename-derived title with no poster/overview.
        let title = tmdb
            .map(|t| t.title.clone())
            .or_else(|| cached.map(|c| c.title.clone()))
            .unwrap_or_else(|| title_from_name(&folder.name));
        let year = tmdb
            .and_then(|t| TmdbClient::extract_year(&t.release_date))
            .or_else(|| cached.map(|c| c.year).filter(|y| *y > 0))
            .unwrap_or(0);
        let tmdb_id = tmdb
            .map(|t| t.id)
            .or_else(|| cached.and_then(|c| c.tmdbId));
        let overview = tmdb
            .map(|t| t.overview.clone())
            .or_else(|| cached.and_then(|c| c.overview.clone()));
        let genres = tmdb
            .map(|t| t.genres.iter().map(|g| g.name.clone()).collect())
            .or_else(|| cached.and_then(|c| c.genres.clone()));
        let rating = tmdb
            .map(|t| t.vote_average.unwrap_or(0.0))
            .or_else(|| cached.and_then(|c| c.rating));
        let tmdb_poster_url = tmdb
            .and_then(|t| t.poster_path.as_ref())
            .map(|p| TmdbClient::poster_url(p, "w500"))
            .or_else(|| cached.and_then(|c| c.tmdbPosterUrl.clone()));
        let tmdb_backdrop_url = tmdb
            .and_then(|t| t.backdrop_path.as_ref())
            .map(|p| TmdbClient::backdrop_url(p, "w1280"))
            .or_else(|| cached.and_then(|c| c.tmdbBackdropUrl.clone()));
        let content_rating = tmdb
            .and_then(|t| t.content_rating())
            .or_else(|| cached.and_then(|c| c.contentRating.clone()));

        let movie = Movie {
            id: movie_id,
            title,
            year,
            duration: probe_results
                .get(&folder.name)
                .and_then(|r| r.iter().find(|(_, p)| p.is_some()))
                .and_then(|(_, p)| p.as_ref())
                .and_then(|p| p.format.duration.map(|d| d as u32))
                .or_else(|| existing_durations.get(&folder.name).copied())
                .unwrap_or(0),
            resolution: main.resolution.clone(),
            codec: main.codec.clone(),
            bitrate: main.bitrate,
            fps: 0.0, // Not needed for main display
            hdr: main.hdr,
            dolbyVision: main.dolbyVision,
            container: main.container.clone(),
            fileSize: main.fileSize,
            audioTracks: main.audioTracks.clone(),
            subtitleTracks: main.subtitleTracks.clone(),
            stream: main.stream.clone(),
            trailer: None,
            poster: folder
                .poster
                .clone()
                .or_else(|| cached.and_then(|c| c.poster.clone())),
            backdrop: folder
                .backdrop
                .clone()
                .or_else(|| cached.and_then(|c| c.backdrop.clone())),
            tmdbId: tmdb_id,
            overview,
            genres,
            rating,
            tmdbPosterUrl: tmdb_poster_url,
            tmdbBackdropUrl: tmdb_backdrop_url,
            contentRating: content_rating,
            badges: main.badges.clone(),
            versions,
        };

        movies.push(movie);
    }

    movies
}

fn build_episode_version(video: &VideoFile, probe: Option<&ProbeResult>, idx: usize) -> crate::manifest::EpisodeVersion {
    if let Some(probe) = probe {
        let video_stream = get_video_stream(probe);
        let audio_streams = get_audio_streams(probe);
        let subtitle_streams = get_subtitle_streams(probe);

        let width = video_stream.and_then(|s| s.width).unwrap_or(0);
        let height = video_stream.and_then(|s| s.height).unwrap_or(0);
        let codec = video_stream
            .and_then(|s| s.codec_name.clone())
            .unwrap_or_else(|| "unknown".to_string());
        let mut hdr = probe::extract_badges(probe)
            .iter()
            .any(|b| b == "HDR10" || b == "Dolby Vision");
        let mut dolby_vision = probe::has_dolby_vision(probe);

        let fname = video.filename.to_lowercase();
        if !hdr && fname.contains("hdr") {
            hdr = true;
        }
        if !dolby_vision && (fname.contains("dovi") || fname.contains("dolby vision") || fname.contains("dolbyvision")) {
            dolby_vision = true;
        }

        let resolution = if width > 0 && height > 0 {
            format!("{}x{}", width, height)
        } else {
            "Unknown".to_string()
        };

        let bitrate = probe.format.bit_rate.unwrap_or(0)
            .max(video_stream.and_then(|s| s.bit_rate).unwrap_or(0)) as u32;

        let container = probe
            .format
            .format_name
            .clone()
            .unwrap_or_else(|| "unknown".to_string());

        let mut badges = probe::extract_badges(probe);
        if hdr && !badges.iter().any(|b| b == "HDR10") {
            badges.push("HDR10".to_string());
        }
        if dolby_vision && !badges.iter().any(|b| b == "Dolby Vision") {
            badges.push("Dolby Vision".to_string());
        }

        let audio_tracks: Vec<crate::manifest::AudioTrack> = audio_streams
            .iter()
            .enumerate()
            .map(|(a_idx, s)| {
                let is_default = s.disposition.as_ref().and_then(|d| d.default).unwrap_or(0) == 1;
                crate::manifest::AudioTrack {
                    index: a_idx as u32,
                    codec: s.codec_name.clone().unwrap_or_else(|| "unknown".to_string()),
                    language: s.tags.as_ref().and_then(|t| t.get("language").cloned()).unwrap_or_else(|| "und".to_string()),
                    channels: s.channels.unwrap_or(2),
                    bitrate: s.bit_rate.map(|b| b as u32),
                    isDefault: is_default,
                }
            })
            .collect();

        let subtitle_tracks: Vec<crate::manifest::SubtitleTrack> = subtitle_streams
            .iter()
            .enumerate()
            .map(|(s_idx, s)| {
                let is_default = s.disposition.as_ref().and_then(|d| d.default).unwrap_or(0) == 1;
                let is_forced = s.disposition.as_ref().and_then(|d| d.forced).unwrap_or(0) == 1;
                crate::manifest::SubtitleTrack {
                    index: s_idx as u32,
                    language: s.tags.as_ref().and_then(|t| t.get("language").cloned()).unwrap_or_else(|| "und".to_string()),
                    codec: s.codec_name.clone().unwrap_or_else(|| "unknown".to_string()),
                    isDefault: is_default,
                    forced: is_forced,
                    vtt_url: None,
                }
            })
            .collect();

        let fps = video_stream.and_then(|s| s.r_frame_rate.as_deref()).map(probe::parse_frame_rate).unwrap_or(0.0);
        let res_label = resolution_label(width, height);
        let label = format!("{} {}{}", res_label, if hdr { "HDR" } else { "SDR" }, if dolby_vision { " + DV" } else { "" });
        let version_id = if idx == 0 {
            res_label.to_lowercase()
        } else {
            format!("{}-{}", res_label.to_lowercase(), idx + 1)
        };

        crate::manifest::EpisodeVersion {
            id: version_id,
            label,
            stream: video.path.clone(),
            resolution,
            codec,
            bitrate,
            fps,
            hdr,
            dolbyVision: dolby_vision,
            container,
            fileSize: video.size.unwrap_or(0),
            audioTracks: audio_tracks,
            subtitleTracks: subtitle_tracks,
            badges,
        }
    } else {
        let meta = hf::parse_filename_metadata(&video.filename);
        let res_label = resolution_label(meta.width, meta.height);
        let label = format!("{} {}", res_label, if meta.hdr { "HDR" } else { "SDR" });
        let version_id = if idx == 0 {
            res_label.to_lowercase()
        } else {
            format!("{}-{}", res_label.to_lowercase(), idx + 1)
        };
        let badges = hf::badges_from_metadata(&meta);

        crate::manifest::EpisodeVersion {
            id: version_id,
            label,
            stream: video.path.clone(),
            resolution: meta.resolution,
            codec: meta.codec,
            bitrate: 0,
            fps: 0.0,
            hdr: meta.hdr,
            dolbyVision: meta.dolby_vision,
            container: meta.container,
            fileSize: video.size.unwrap_or(0),
            audioTracks: vec![],
            subtitleTracks: vec![],
            badges,
        }
    }
}

/// Match a cached episode version by stream path (not position) so reordering
/// or adding a version never attaches another file's cached metadata to it.
fn cached_version_for_video<'a>(
    cached_ep: &'a crate::manifest::TvEpisode,
    video: &VideoFile,
) -> Option<&'a crate::manifest::EpisodeVersion> {
    cached_ep
        .versions
        .iter()
        .find(|cv| cv.stream == video.path && cv.fileSize == video.size.unwrap_or(0))
}

pub async fn build_tv_shows(
    shows_to_process: &[hf::TvShowFolder],
    probe_map: &HashMap<String, ProbeResult>,
    cached_shows: &HashMap<String, crate::manifest::TvShow>,
    cached_episodes: &HashMap<String, crate::manifest::TvEpisode>,
    tmdb: Option<&TmdbClient>,
) -> Vec<crate::manifest::TvShow> {
    let mut out_shows = Vec::new();

    for show_folder in shows_to_process {
        let show_id = hf::slugify(&show_folder.show_name);
        let cached_show = cached_shows.get(&show_id);

        // Reuse cached TMDb metadata whenever the show was previously matched.
        // Only retry the lookup when the cached entry is missing an overview
        // (or was never matched), and fall back to the cached fields if that
        // retry fails so a transient TMDb outage never wipes metadata.
        let cached_tmdb = cached_show.filter(|s| s.tmdbId.is_some());
        let needs_lookup = cached_tmdb.is_none()
            || cached_tmdb.is_some_and(|s| s.overview.is_none());
        let mut tmdb_show: Option<crate::tmdb::TmdbTvShowDetails> = None;
        if needs_lookup {
            if let Some(client) = tmdb {
                if let Ok(Some(details)) = client.find_tv_show(&show_folder.show_name, show_folder.first_air_year).await {
                    tmdb_show = Some(details);
                }
            }
        }

        let (tmdb_id, title, first_air_year, overview, poster, backdrop, tmdb_poster_url, tmdb_backdrop_url, genres, rating, mut content_rating) =
            if let Some(d) = tmdb_show.as_ref() {
                let first_air_year = crate::tmdb::TmdbClient::extract_year(&d.first_air_date)
                    .or(show_folder.first_air_year)
                    .unwrap_or(0);
                let poster = d.poster_path.as_ref().map(|p| crate::tmdb::TmdbClient::poster_url(p, "w500"));
                let backdrop = d.backdrop_path.as_ref().map(|p| crate::tmdb::TmdbClient::backdrop_url(p, "original"));
                let tmdb_poster_url = poster.clone();
                let tmdb_backdrop_url = backdrop.clone();
                let overview = Some(d.overview.clone()).filter(|s| !s.is_empty());
                let genres = Some(d.genres.iter().map(|g| g.name.clone()).collect());
                (
                    Some(d.id),
                    d.name.clone(),
                    first_air_year,
                    overview,
                    poster,
                    backdrop,
                    tmdb_poster_url,
                    tmdb_backdrop_url,
                    genres,
                    d.vote_average,
                    d.content_rating(),
                )
            } else if let Some(cs) = cached_tmdb {
                (
                    cs.tmdbId,
                    cs.title.clone(),
                    cs.firstAirYear,
                    cs.overview.clone(),
                    cs.poster.clone(),
                    cs.backdrop.clone(),
                    cs.tmdbPosterUrl.clone(),
                    cs.tmdbBackdropUrl.clone(),
                    cs.genres.clone(),
                    cs.rating,
                    cs.contentRating.clone(),
                )
            } else {
                (
                    None,
                    show_folder.show_name.clone(),
                    show_folder.first_air_year.unwrap_or(0),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                )
            };

        // If cached show was missing content_rating, fetch it from TMDb now
        if content_rating.is_none() {
            if let (Some(client), Some(t_id)) = (tmdb, tmdb_id) {
                if let Ok(details) = client.get_tv_show_details(t_id).await {
                    content_rating = details.content_rating();
                }
            }
        }

        // Pre-fetch all needed TV season details from TMDb concurrently in parallel
        let mut tmdb_seasons_map: HashMap<u32, crate::tmdb::TmdbSeasonDetails> = HashMap::new();
        if let (Some(client), Some(t_id)) = (tmdb, tmdb_id) {
            let seasons_to_fetch: Vec<u32> = show_folder
                .seasons
                .iter()
                .filter(|sf| {
                    let cached_season = cached_show.and_then(|cs| cs.seasons.iter().find(|s| s.seasonNumber == sf.season_number));
                    cached_season.is_none() || cached_season.and_then(|cs| cs.overview.as_ref()).is_none()
                })
                .map(|sf| sf.season_number)
                .collect();

            if !seasons_to_fetch.is_empty() {
                let mut set = tokio::task::JoinSet::new();
                for s_num in seasons_to_fetch {
                    let c = (*client).clone();
                    set.spawn(async move {
                        let res = c.get_tv_season_details(t_id, s_num).await.ok();
                        (s_num, res)
                    });
                }
                while let Some(res) = set.join_next().await {
                    if let Ok((s_num, Some(details))) = res {
                        tmdb_seasons_map.insert(s_num, details);
                    }
                }
            }
        }

        let mut seasons = Vec::new();
        let mut show_badges_set: HashSet<String> = HashSet::new();

        for season_folder in &show_folder.seasons {
            let cached_season = cached_show.and_then(|cs| cs.seasons.iter().find(|s| s.seasonNumber == season_folder.season_number));
            let tmdb_season = tmdb_seasons_map.get(&season_folder.season_number);

            let mut episodes = Vec::new();

            for ep_file in &season_folder.episodes {
                let ep_id = format!("{}-s{:02}e{:02}", show_id, season_folder.season_number, ep_file.episode_number);

                let tmdb_ep = tmdb_season.as_ref().and_then(|s| {
                    s.episodes.iter().find(|e| e.episode_number == ep_file.episode_number)
                });

                let cached_ep = cached_season.and_then(|cs| cs.episodes.iter().find(|e| e.episodeNumber == ep_file.episode_number))
                    .or_else(|| ep_file.video_files.first().and_then(|v| cached_episodes.get(&v.path)));

                let ep_title = tmdb_ep.map(|e| e.name.clone())
                    .or_else(|| cached_ep.map(|e| e.title.clone()))
                    .or(ep_file.episode_title.clone())
                    .unwrap_or_else(|| format!("Episode {}", ep_file.episode_number));

                let ep_overview = tmdb_ep.and_then(|e| e.overview.clone()).filter(|s| !s.is_empty())
                    .or_else(|| cached_ep.and_then(|e| e.overview.clone()));
                let ep_air_date = tmdb_ep.and_then(|e| e.air_date.clone())
                    .or_else(|| cached_ep.and_then(|e| e.airDate.clone()));
                let ep_still = tmdb_ep.and_then(|e| e.still_path.clone())
                    .or_else(|| cached_ep.and_then(|e| e.stillPath.clone()));
                let ep_tmdb_still_url = ep_still.as_ref().map(|p| crate::tmdb::TmdbClient::backdrop_url(p, "w780"))
                    .or_else(|| cached_ep.and_then(|e| e.tmdbStillUrl.clone()));
                let ep_rating = tmdb_ep.and_then(|e| e.vote_average)
                    .or_else(|| cached_ep.and_then(|e| e.rating));

                let mut versions = Vec::new();
                for (v_idx, video) in ep_file.video_files.iter().enumerate() {
                    let probe = probe_map.get(&video.path);
                    if let Some(pr) = probe {
                        let version = build_episode_version(video, Some(pr), v_idx);
                        for b in &version.badges {
                            show_badges_set.insert(b.clone());
                        }
                        versions.push(version);
                    } else if let Some(ce) = cached_ep {
                        if let Some(cv) = cached_version_for_video(ce, video) {
                            for b in &cv.badges {
                                show_badges_set.insert(b.clone());
                            }
                            versions.push(cv.clone());
                        } else {
                            let version = build_episode_version(video, None, v_idx);
                            for b in &version.badges {
                                show_badges_set.insert(b.clone());
                            }
                            versions.push(version);
                        }
                    } else {
                        let version = build_episode_version(video, None, v_idx);
                        for b in &version.badges {
                            show_badges_set.insert(b.clone());
                        }
                        versions.push(version);
                    }
                }

                if let Some(first_v) = versions.first() {
                    let probe_dur = ep_file.video_files.iter().find_map(|v| {
                        probe_map.get(&v.path).and_then(|p| p.format.duration).map(|d| d as u32)
                    });
                    let ep_duration = probe_dur
                        .or_else(|| cached_ep.map(|e| e.duration))
                        .or(tmdb_ep.and_then(|e| e.runtime).map(|m| m * 60))
                        .unwrap_or(0);

                    episodes.push(crate::manifest::TvEpisode {
                        id: ep_id,
                        episodeNumber: ep_file.episode_number,
                        seasonNumber: season_folder.season_number,
                        title: ep_title,
                        overview: ep_overview,
                        airDate: ep_air_date,
                        stillPath: ep_still,
                        tmdbStillUrl: ep_tmdb_still_url,
                        rating: ep_rating,
                        duration: ep_duration,
                        resolution: first_v.resolution.clone(),
                        codec: first_v.codec.clone(),
                        bitrate: first_v.bitrate,
                        fps: first_v.fps,
                        hdr: first_v.hdr,
                        dolbyVision: first_v.dolbyVision,
                        container: first_v.container.clone(),
                        fileSize: first_v.fileSize,
                        stream: first_v.stream.clone(),
                        audioTracks: first_v.audioTracks.clone(),
                        subtitleTracks: first_v.subtitleTracks.clone(),
                        badges: first_v.badges.clone(),
                        versions,
                    });
                }
            }

            let season_title = tmdb_season.as_ref().and_then(|s| s.name.clone())
                .or_else(|| cached_season.and_then(|cs| cs.title.clone()))
                .or_else(|| Some(format!("Season {}", season_folder.season_number)));

            let season_overview = tmdb_season.as_ref().and_then(|s| s.overview.clone())
                .or_else(|| cached_season.and_then(|cs| cs.overview.clone()));

            let season_poster = tmdb_season.as_ref().and_then(|s| s.poster_path.clone())
                .or_else(|| cached_season.and_then(|cs| cs.poster.clone()));

            let season_tmdb_poster_url = season_poster.as_ref().map(|p| crate::tmdb::TmdbClient::poster_url(p, "w500"))
                .or_else(|| cached_season.and_then(|cs| cs.tmdbPosterUrl.clone()));

            seasons.push(crate::manifest::TvSeason {
                seasonNumber: season_folder.season_number,
                title: season_title,
                overview: season_overview,
                poster: season_poster,
                tmdbPosterUrl: season_tmdb_poster_url,
                episodes,
            });
        }

        let mut badges: Vec<String> = show_badges_set.into_iter().collect();
        badges.sort();

        out_shows.push(crate::manifest::TvShow {
            id: show_id,
            title,
            firstAirYear: first_air_year,
            overview,
            poster,
            backdrop,
            tmdbId: tmdb_id,
            genres,
            rating,
            tmdbPosterUrl: tmdb_poster_url,
            tmdbBackdropUrl: tmdb_backdrop_url,
            contentRating: content_rating,
            trailer: cached_show.and_then(|cs| cs.trailer.clone()),
            badges,
            seasons,
        });
    }

    out_shows
}

static KV_CLIENT: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
    reqwest::Client::builder()
        .tcp_keepalive(Some(std::time::Duration::from_secs(60)))
        .pool_max_idle_per_host(10)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

/// Push an arbitrary JSON value to a Cloudflare KV key using the REST API with retries.
pub async fn push_kv_value(key: &str, value: &[u8]) -> Result<(), anyhow::Error> {
    let token = match std::env::var("CF_API_TOKEN") {
        Ok(t) => t,
        Err(_) => anyhow::bail!("CF_API_TOKEN not set"),
    };
    let account_id = match std::env::var("CF_ACCOUNT_ID") {
        Ok(t) => t,
        Err(_) => anyhow::bail!("CF_ACCOUNT_ID not set"),
    };
    let namespace_id = std::env::var("CF_KV_NAMESPACE_ID")
        .unwrap_or_else(|_| "5014c9be679146ce8e0d333eb2feb61a".to_string());

    let url = format!(
        "https://api.cloudflare.com/client/v4/accounts/{}/storage/kv/namespaces/{}/values/{}",
        account_id, namespace_id, key
    );

    let mut last_err = String::new();
    for attempt in 1..=3 {
        let res = KV_CLIENT
            .put(&url)
            .header("Authorization", format!("Bearer {}", token))
            .header("Content-Type", "application/json")
            .body(value.to_vec())
            .send()
            .await;

        match res {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    return Ok(());
                }
                let body = response.text().await.unwrap_or_default();
                last_err = format!("Cloudflare API returned {}: {}", status, body);
            }
            Err(e) => {
                last_err = format!("KV upload network error: {}", e);
            }
        }

        if attempt < 3 {
            tokio::time::sleep(std::time::Duration::from_millis(500 * attempt as u64)).await;
        }
    }

    anyhow::bail!("KV upload request failed after 3 attempts: {}", last_err);
}

/// Push the manifest to Cloudflare KV under the `manifest` key.
///
/// Public so the admin server can re-publish the manifest to KV immediately
/// after an override edit — metadata/trailer changes go live without a sync.
pub async fn push_to_kv(manifest: &Manifest) -> Result<(), anyhow::Error> {
    let json = serde_json::to_vec(manifest).context("Failed to serialize manifest")?;
    push_kv_value("manifest", &json).await
}

/// Determine the resolution label from the video dimensions.
///
/// Classification is WIDTH-first because movie aspect ratios make height
/// unreliable: a 1.85:1 film is 1920x1038 (still a 1080p master), a 2.39:1
/// film is 3840x1608 (still 4K). Using height alone would demote both to
/// "720p"/"1080p" respectively.
fn resolution_label(width: u32, height: u32) -> &'static str {
    // One width-first rule for the label AND the badge — `probe::resolution_tier`.
    crate::probe::resolution_tier(width, height).unwrap_or("SD")
}

/// Effective height used for version ids — same width-first rule as
/// `resolution_label` (a 1920-wide 1.85:1 crop is "1080p", a 3840-wide
/// 2.39:1 crop is "2160p").
fn eff_height(width: u32, height: u32) -> u32 {
    match crate::probe::resolution_tier(width, height) {
        Some("4K") => 2160,
        Some("1440p") => 1440,
        Some("1080p") => 1080,
        Some("720p") => 720,
        _ => height,
    }
}

/// Parse a "WxH" resolution string into dimensions. `None` for anything else.
fn parse_dimensions(res: &str) -> Option<(u32, u32)> {
    let (w, h) = res.split_once('x')?;
    let w: u32 = w.trim().parse().ok()?;
    let h: u32 = h.trim().parse().ok()?;
    if w == 0 || h == 0 {
        None
    } else {
        Some((w, h))
    }
}

/// Stable short suffix for version ids. Two versions can share resolution +
/// HDR flags (e.g. two "1080p HDR + DV" files of the same film), which would
/// give them the SAME generated id and break the frontend's version selector
/// (both cards highlight, wrong "n / N" counter). Hashing the stream path
/// keeps ids unique AND stable across syncs.
fn version_id_suffix(stream: &str) -> String {
    let mut h: u32 = 2166136261; // FNV-1a
    for b in stream.bytes() {
        h = (h ^ b as u32).wrapping_mul(16777619);
    }
    format!("-{:04x}", h & 0xffff)
}

/// Recompute a version's display label + id from its probed `resolution`
/// ("WxH"), keeping the HDR/DV suffix. Idempotent — this lets CACHED movies
/// pick up label fixes (e.g. 1920x1038 → "1080p HDR" instead of the old
/// "720p HDR") without re-probing. Runs BEFORE `apply_post_merge`, so a
/// manual label override from the admin panel still wins.
fn normalize_version_labels(movie: &mut Movie) {
    for v in &mut movie.versions {
        let Some((w, h)) = parse_dimensions(&v.resolution) else {
            continue;
        };
        let tier = resolution_label(w, h);
        v.label = format!(
            "{} {}{}",
            tier,
            if v.hdr { "HDR" } else { "SDR" },
            if v.dolbyVision { " + DV" } else { "" },
        );
        // Heal the resolution badge with the same width-first tier. Cached
        // versions probed before that rule can carry "720p" on a 1080p master
        // (a 1920x1038 rip), so the poster badge contradicted the label.
        // Only the resolution badge is replaced — codec / HDR / audio badges
        // stay exactly as probed.
        v.badges.retain(|b| {
            !matches!(b.as_str(), "SD" | "720p" | "1080p" | "1440p" | "4K" | "2160p")
        });
        v.badges.push(tier.to_string());
        v.badges.sort();
        v.badges.dedup();
        // Unique + stable id: eff-height + HDR marker + stream hash (two
        // versions with identical specs must not share an id).
        let mut id = format!(
            "{}p{}",
            eff_height(w, h),
            if v.hdr { "-hdr" } else { "" }
        );
        id.push_str(&version_id_suffix(&v.stream));
        v.id = id;
    }
}

/// Simple title formatting from folder name
fn title_from_name(name: &str) -> String {
    let mut chars = name.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => name.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolution_label_is_width_first() {
        // 1.85:1 crop — 1920 wide is a 1080p master, not 720p.
        assert_eq!(resolution_label(1920, 1038), "1080p");
        // 2.39:1 ultrawide — 3840 wide is 4K.
        assert_eq!(resolution_label(3840, 1608), "4K");
        // Standard cases.
        assert_eq!(resolution_label(1920, 1080), "1080p");
        assert_eq!(resolution_label(3840, 2160), "4K");
        assert_eq!(resolution_label(1280, 720), "720p");
        assert_eq!(resolution_label(1280, 534), "720p");
        assert_eq!(resolution_label(854, 480), "SD");
    }

    #[test]
    fn eff_height_matches_the_label() {
        assert_eq!(eff_height(1920, 1038), 1080);
        assert_eq!(eff_height(3840, 1608), 2160);
        assert_eq!(eff_height(1280, 720), 720);
    }

    #[test]
    fn parse_dimensions_handles_wxh_and_garbage() {
        assert_eq!(parse_dimensions("1920x1038"), Some((1920, 1038)));
        assert_eq!(parse_dimensions("Unknown"), None);
        assert_eq!(parse_dimensions("abcxdef"), None);
        assert_eq!(parse_dimensions("0x0"), None);
    }

    #[test]
    fn version_ids_are_unique_per_stream() {
        // Two same-spec versions (same resolution + HDR) must not share an id.
        let a = "Eyes.Wide.Shut.1999.1080p.UHD.Blu-ray.DDP5.1.DV.HDR.x265-SoLaR.mkv";
        let b = "Eyes.Wide.Shut.1999.1080p.UHD.BluRay.x265.HDR.DV.DD%2B5.1-Pahe.in.mkv";
        assert_ne!(version_id_suffix(a), version_id_suffix(b));
        // Stable across calls.
        assert_eq!(version_id_suffix(a), version_id_suffix(a));
    }

    #[test]
    fn normalize_heals_a_stale_resolution_badge() {
        // A 1920x1038 (1.85:1) master is 1080p, but a version probed before
        // the width-first rule carried a "720p" badge — the card contradicted
        // the label. The heal replaces only the resolution badge.
        let mut movie = test_movie("Eyes.Wide.Shut.1999.1080p.mkv", "Eyes Wide Shut", 1999, None);
        {
            let v = &mut movie.versions[0];
            v.resolution = "1920x1038".to_string();
            v.hdr = true;
            v.badges = vec!["720p".to_string(), "HEVC".to_string(), "HDR10".to_string()];
        }
        normalize_version_labels(&mut movie);
        let v = &movie.versions[0];
        assert_eq!(v.label, "1080p HDR");
        assert!(v.badges.iter().any(|b| b == "1080p"));
        assert!(!v.badges.iter().any(|b| b == "720p"));
        assert!(v.badges.iter().any(|b| b == "HEVC"));
        assert!(v.badges.iter().any(|b| b == "HDR10"));
        assert_eq!(v.id, format!("1080p-hdr{}", version_id_suffix(&v.stream)));
    }

    fn test_movie(id: &str, title: &str, year: u32, tmdb_id: Option<u32>) -> Movie {
        Movie {
            id: id.to_string(),
            title: title.to_string(),
            year,
            duration: 0,
            resolution: "1920x1080".to_string(),
            codec: "hevc".to_string(),
            bitrate: 0,
            fps: 0.0,
            hdr: false,
            dolbyVision: false,
            container: "mkv".to_string(),
            fileSize: 0,
            audioTracks: vec![],
            subtitleTracks: vec![],
            stream: id.to_string(),
            trailer: None,
            poster: None,
            backdrop: None,
            tmdbId: tmdb_id,
            overview: None,
            genres: None,
            rating: None,
            tmdbPosterUrl: None,
            tmdbBackdropUrl: None,
            contentRating: None,
            badges: vec![],
            versions: vec![crate::manifest::MovieVersion {
                id: id.to_string(),
                label: "1080p SDR".to_string(),
                stream: id.to_string(),
                resolution: "1920x1080".to_string(),
                codec: "hevc".to_string(),
                bitrate: 0,
                fps: 0.0,
                hdr: false,
                dolbyVision: false,
                container: "mkv".to_string(),
                fileSize: 0,
                audioTracks: vec![],
                subtitleTracks: vec![],
                badges: vec![],
            }],
        }
    }

    #[test]
    fn title_fallback_merges_same_name_and_year_without_tmdb_id() {
        // Two Jawan files that TMDb never matched — same name + year must merge.
        let a = test_movie("Jawan.2023.2160p.mkv", "Jawan", 2023, None);
        let b = test_movie("(Movies4u.Foo).Jawan.2023.1080p.mkv", "Jawan", 2023, None);
        let out = merge_by_tmdb_id(vec![a, b], &HashSet::new());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].title, "Jawan");
        assert_eq!(out[0].versions.len(), 2);
    }

    #[test]
    fn title_fallback_does_not_merge_different_years() {
        // Ghajini 2005 (Tamil) vs Ghajini 2008 (Hindi) — different films.
        let a = test_movie("Ghajini.2005.mkv", "Ghajini", 2005, None);
        let b = test_movie("Ghajini.2008.mkv", "Ghajini", 2008, None);
        let out = merge_by_tmdb_id(vec![a, b], &HashSet::new());
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn title_fallback_respects_conflicting_tmdb_ids() {
        // Same title+year but matched to DIFFERENT TMDb entries — must NOT merge.
        let a = test_movie("A.mkv", "Jawan", 2023, Some(1));
        let b = test_movie("B.mkv", "Jawan", 2023, Some(2));
        let out = merge_by_tmdb_id(vec![a, b], &HashSet::new());
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn title_fallback_merges_one_matched_one_unmatched() {
        // The real Jawan case: the 2160p matched TMDb, the 1080p didn't.
        // Same title+year → merge into the matched entry.
        let a = test_movie("Jawan.2023.2160p.mkv", "Jawan", 2023, Some(872906));
        let b = test_movie("Jawan.2023.1080p.mkv", "Jawan", 2023, None);
        let out = merge_by_tmdb_id(vec![a, b], &HashSet::new());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].tmdbId, Some(872906));
        assert_eq!(out[0].versions.len(), 2);
    }

    #[test]
    fn title_fallback_respects_no_merge() {
        let a = test_movie("A.mkv", "Jawan", 2023, None);
        let b = test_movie("B.mkv", "Jawan", 2023, None);
        let no_merge: HashSet<String> = ["A.mkv".to_string()].into_iter().collect();
        let out = merge_by_tmdb_id(vec![a, b], &no_merge);
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn title_from_name_is_unicode_safe() {
        // &name[1..] panicked when the first char is multi-byte.
        assert_eq!(title_from_name("école"), "École");
        assert_eq!(title_from_name("東京物語"), "東京物語");
        assert_eq!(title_from_name(""), "");
        assert_eq!(title_from_name("kaithi"), "Kaithi");
    }

    #[test]
    fn trailer_matching_is_case_insensitive_for_folder_prefix() {
        let files = vec![
            "Trailers/Kaithi.mp4".to_string(),
            "trailers/Other.mkv".to_string(),
        ];
        assert_eq!(
            find_trailer(&files, "Kaithi"),
            Some("Trailers/Kaithi.mp4".to_string())
        );
        assert_eq!(find_trailer(&files, "Missing"), None);
    }

    #[test]
    fn cached_episode_version_matches_stream_not_position() {
        let cached: crate::manifest::TvEpisode = serde_json::from_value(serde_json::json!({
            "id": "test-show-s01e01",
            "episodeNumber": 1,
            "seasonNumber": 1,
            "title": "Episode 1",
            "overview": null,
            "airDate": null,
            "stillPath": null,
            "tmdbStillUrl": null,
            "rating": null,
            "duration": 1200,
            "resolution": "1920x1080",
            "codec": "hevc",
            "bitrate": 0,
            "hdr": false,
            "dolbyVision": false,
            "container": "mkv",
            "fileSize": 100,
            "stream": "shows/a/ep.a.mkv",
            "audioTracks": [],
            "subtitleTracks": [],
            "badges": [],
            "versions": [
                {
                    "id": "b", "label": "Version B", "stream": "shows/a/ep.b.mkv",
                    "resolution": "1920x1080", "codec": "hevc", "bitrate": 0,
                    "hdr": false, "dolbyVision": false, "container": "mkv",
                    "fileSize": 100, "audioTracks": [], "subtitleTracks": [], "badges": []
                },
                {
                    "id": "a", "label": "Version A", "stream": "shows/a/ep.a.mkv",
                    "resolution": "1920x1080", "codec": "hevc", "bitrate": 0,
                    "hdr": false, "dolbyVision": false, "container": "mkv",
                    "fileSize": 100, "audioTracks": [], "subtitleTracks": [], "badges": []
                }
            ]
        })).unwrap();
        let va = hf::VideoFile {
            path: "shows/a/ep.a.mkv".into(),
            filename: "shows/a/ep.a.mkv".into(),
            size: Some(100),
        };
        let vb = hf::VideoFile {
            path: "shows/a/ep.b.mkv".into(),
            filename: "shows/a/ep.b.mkv".into(),
            size: Some(100),
        };
        assert_eq!(cached_version_for_video(&cached, &va).unwrap().label, "Version A");
        assert_eq!(cached_version_for_video(&cached, &vb).unwrap().label, "Version B");
    }

    #[tokio::test]
    async fn build_tv_shows_keeps_cached_metadata_when_tmdb_unavailable() {
        let cached_show: crate::manifest::TvShow = serde_json::from_value(serde_json::json!({
            "id": "test-show",
            "title": "Cached Show",
            "firstAirYear": 2020,
            "overview": null,
            "poster": "bucket/poster.jpg",
            "backdrop": null,
            "tmdbId": 7,
            "genres": ["Drama"],
            "rating": 8.1,
            "tmdbPosterUrl": "https://img/poster.jpg",
            "tmdbBackdropUrl": null,
            "contentRating": "TV-MA",
            "badges": [],
            "seasons": []
        })).unwrap();
        let show_folder = hf::TvShowFolder {
            show_name: "Raw Folder Name".into(),
            first_air_year: Some(1999),
            seasons: vec![hf::TvSeasonFolder {
                season_number: 1,
                episodes: vec![hf::TvEpisodeFile {
                    episode_number: 1,
                    episode_title: None,
                    video_files: vec![hf::VideoFile {
                        path: "shows/Test Show/Season 01/EP01.mkv".into(),
                        filename: "EP01.mkv".into(),
                        size: Some(10),
                    }],
                }],
            }],
        };
        let cached_shows = HashMap::from([("raw-folder-name".to_string(), cached_show)]);
        let shows = build_tv_shows(
            &[show_folder],
            &HashMap::new(),
            &cached_shows,
            &HashMap::new(),
            None,
        ).await;
        assert_eq!(shows.len(), 1);
        let s = &shows[0];
        assert_eq!(s.title, "Cached Show");
        assert_eq!(s.firstAirYear, 2020);
        assert_eq!(s.tmdbId, Some(7));
        assert_eq!(s.poster.as_deref(), Some("bucket/poster.jpg"));
        assert_eq!(s.tmdbPosterUrl.as_deref(), Some("https://img/poster.jpg"));
        assert_eq!(s.contentRating.as_deref(), Some("TV-MA"));
    }

    #[test]
    fn build_movies_keeps_cached_metadata_when_tmdb_unavailable() {
        let video = hf::VideoFile {
            path: "movies/a.mkv".into(),
            filename: "movies/a.mkv".into(),
            size: Some(10),
        };
        let folder = hf::MovieFolder {
            name: "Raw Folder Name".into(),
            video_files: vec![video.clone()],
            poster: None,
            backdrop: None,
        };
        let mut cached = test_movie("movies/a.mkv", "Cached Title", 2021, Some(42));
        cached.overview = Some("Cached overview".into());
        cached.poster = Some("bucket/poster.jpg".into());
        cached.tmdbPosterUrl = Some("https://img/poster.jpg".into());
        cached.contentRating = Some("PG-13".into());
        cached.duration = 123;

        let reusable = HashMap::from([(
            video.path.clone(),
            cached.versions[0].clone(),
        )]);
        let probe_results = HashMap::from([(
            folder.name.clone(),
            vec![(video.clone(), None)],
        )]);
        let cached_movies = HashMap::from([(folder.name.clone(), cached.clone())]);
        let existing_durations = HashMap::from([(folder.name.clone(), cached.duration)]);
        let movies = build_movies(
            &[&folder],
            &probe_results,
            &HashMap::new(),
            &reusable,
            &existing_durations,
            &cached_movies,
        );
        assert_eq!(movies.len(), 1);
        let m = &movies[0];
        assert_eq!(m.title, "Cached Title");
        assert_eq!(m.year, 2021);
        assert_eq!(m.tmdbId, Some(42));
        assert_eq!(m.overview.as_deref(), Some("Cached overview"));
        assert_eq!(m.poster.as_deref(), Some("bucket/poster.jpg"));
        assert_eq!(m.tmdbPosterUrl.as_deref(), Some("https://img/poster.jpg"));
        assert_eq!(m.contentRating.as_deref(), Some("PG-13"));
        assert_eq!(m.duration, 123);
    }
}
