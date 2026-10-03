//! Tenbit CLI — personal movie and show library manager.

mod hf;
mod probe;
mod tmdb;
mod manifest;
mod scanner;
mod utils;
mod overrides;
mod log;
mod server;
mod vidmoly;
mod byse;
mod vidara;
mod analyze;
mod trailer;
mod d1;
mod state_backup;
mod remover;
mod subtitles;

use anyhow::Result;
use clap::{Parser, Subcommand};
use colored::*;

#[derive(Parser)]
#[command(
    name = "tenbit",
    about = "Tenbit - A personal movie library companion",
    version,
    long_about = "Scan Hugging Face buckets, probe media files, enrich with TMDb metadata, and generate manifests for your personal movie library."
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Scan bucket and generate/update manifest
    Sync {
        /// Force full rebuild (ignore cache)
        #[arg(short, long)]
        force: bool,
    },
    /// Validate manifest and detect issues
    Validate {
        /// Fix issues automatically when possible
        #[arg(short, long)]
        repair: bool,
    },
    /// Inspect a specific movie's details
    Inspect {
        /// Movie ID or name to inspect
        movie: String,
    },
    /// Generate manifest without validation
    Manifest {
        /// Output file path
        #[arg(short, long, default_value = "manifest.json")]
        output: String,
    },
    /// Show trailer status — and the exact filename to use for each movie
    Trailers,
    /// Download a YouTube trailer (1080p locked, mp4) and upload it to the bucket's trailers/ folder
    TrailerFetch {
        /// YouTube URL of the trailer
        url: String,
        /// Movie ID or title — determines the trailer filename (trailers/<slug>.mp4)
        #[arg(long)]
        movie: Option<String>,
        /// Path to a Netscape-format cookies file (for YouTube bot checks on datacenter IPs)
        #[arg(long)]
        cookies: Option<String>,
    },
    /// Analyze a video filename and guess its quality from name + size + metadata
    Analyze {
        /// Video filename (e.g. Movie.2024.2160p.HDR10.HEVC.Atmos.mkv)
        filename: String,
        /// File size in bytes (optional — improves bitrate estimate)
        #[arg(long)]
        size: Option<u64>,
        /// Duration in seconds (optional — improves bitrate estimate)
        #[arg(long)]
        duration: Option<u64>,
        /// Skip the Gemini AI pass (rules only)
        #[arg(long)]
        no_ai: bool,
    },
    /// Check system requirements and configuration
    Doctor,
    /// Run the admin web server (UI + overrides API)
    Serve {
        /// Bind host
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        /// Bind port
        #[arg(short, long, default_value_t = 8788)]
        port: u16,
        /// Path to built admin UI (default: ../tenbit-admin/dist or TENBIT_UI_DIR)
        #[arg(long)]
        ui_dir: Option<String>,
    },
    /// Manage Byse (byse.sx) in-browser encodes (status / sync / upload / link / unlink / publish)
    Byse {
        #[command(subcommand)]
        command: ByseCommand,
    },
    /// Manage Vidara (vidara.to) in-browser encodes (status / sync / upload / queue / link / unlink / publish)
    Vidara {
        #[command(subcommand)]
        command: VidaraCommand,
    },
    /// Manage legacy vidmoly in-browser encodes (status / sync / upload / link / unlink)
    Vidmoly {
        #[command(subcommand)]
        command: VidmolyCommand,
    },
    /// Manage subtitles (extract from Vidara, backup to Hugging Face bucket, link to Byse)
    Subtitles {
        #[command(subcommand)]
        command: SubtitlesCommand,
    },
}

#[derive(Subcommand)]
enum SubtitlesCommand {
    /// Sync subtitles from Vidara -> Hugging Face bucket -> Byse
    Sync {
        /// Optional stream path or movie title filter
        #[arg(short, long)]
        stream: Option<String>,
        /// Max number of streams to process
        #[arg(short, long)]
        limit: Option<usize>,
        /// Dry run: simulate without uploading
        #[arg(long)]
        dry_run: bool,
        /// Force re-sync even if already synced
        #[arg(short, long)]
        force: bool,
    },
    /// Show subtitle redundancy coverage & status across catalog
    Status,
    /// Enrich Byse embed URLs with subtitle query parameters from subtitles.json and push to KV & D1
    EnrichByse {
        /// Dry run: show changes without saving or publishing
        #[arg(long)]
        dry_run: bool,
    },
    /// Ingest external subtitles for items with missing or bitmap subtitles (fallback pipeline)
    Fallback {
        /// Optional stream path or title filter (omit for all missing items)
        #[arg(short, long)]
        stream: Option<String>,
        /// Force re-ingestion even if subtitles already exist
        #[arg(short, long)]
        force: bool,
    },
}

#[derive(Subcommand)]
enum ByseCommand {
    /// Show account info + per-movie Byse status
    Status,
    /// Fetch the Byse file list, auto-link movies, refresh statuses, push to KV + D1
    Sync {
        /// Bypass caches and force a full refresh
        #[arg(short, long)]
        force: bool,
    },
    /// Queue a remote upload of a movie's stream to Byse
    Upload {
        /// Movie ID or title
        movie: String,
    },
    /// Manually link a movie to an existing Byse file code
    Link {
        /// Movie ID or title
        movie: String,
        /// Byse file code (e.g. fxor14dxow1s)
        file_code: String,
    },
    /// Remove the Byse link for a movie
    Unlink {
        /// Movie ID or title
        movie: String,
    },
    /// Republish the persisted state to KV + D1
    Publish,
    /// Force-mark entries as ready
    MarkReady {
        /// Optional movie ID or title — when omitted, marks ALL entries ready
        movie: Option<String>,
    },
    /// Queue multiple movies for remote upload to Byse
    Queue {
        /// Specific movie titles or IDs (if empty, queues unuploaded movies)
        #[arg(value_name = "MOVIES")]
        movies: Vec<String>,

        /// Maximum number of movies to queue (default: 10)
        #[arg(short, long, default_value = "10")]
        limit: usize,

        /// Maximum file size in GB to consider (default: 15.0)
        #[arg(long, default_value = "15.0")]
        max_size: f64,
    },
    /// Remove failed Byse entries so they can be re-queued
    RemoveFailed,
    /// Sync subtitles from Vidara into Hugging Face bucket and Byse
    SyncSubs {
        /// Optional stream path or movie title filter
        #[arg(short, long)]
        stream: Option<String>,
        /// Max number of streams to process
        #[arg(short, long)]
        limit: Option<usize>,
        /// Dry run: simulate without uploading
        #[arg(long)]
        dry_run: bool,
        /// Force re-sync even if already synced
        #[arg(short, long)]
        force: bool,
    },
}

#[derive(Subcommand)]
enum VidaraCommand {
    /// Show account info + per-movie Vidara status
    Status,
    /// Fetch the Vidara file list, auto-link movies, refresh statuses, push to KV + D1
    Sync {
        /// Bypass caches and force a full refresh
        #[arg(short, long)]
        force: bool,
    },
    /// Queue a remote upload of a movie's stream to Vidara
    Upload {
        /// Movie ID or title
        movie: String,
    },
    /// Manually link a movie to an existing Vidara file code
    Link {
        /// Movie ID or title
        movie: String,
        /// Vidara file code (e.g. e5927ab12eff)
        file_code: String,
    },
    /// Remove the Vidara link for a movie
    Unlink {
        /// Movie ID or title
        movie: String,
    },
    /// Republish the persisted state to KV + D1
    Publish,
    /// Force-mark entries as ready
    MarkReady {
        /// Optional movie ID or title — when omitted, marks ALL entries ready
        movie: Option<String>,
    },
    /// Queue multiple movies for remote upload to Vidara
    Queue {
        /// Specific movie titles or IDs (if empty, queues unuploaded movies)
        #[arg(value_name = "MOVIES")]
        movies: Vec<String>,

        /// Maximum number of movies to queue (default: 10)
        #[arg(short, long, default_value = "10")]
        limit: usize,

        /// Maximum file size in GB to consider (default: 15.0)
        #[arg(long, default_value = "15.0")]
        max_size: f64,
    },
    /// Remove failed Vidara entries so they can be re-queued
    RemoveFailed,
}

#[derive(Subcommand)]
enum VidmolyCommand {
    /// Show account info + per-movie vidmoly status
    Status,
    /// Fetch the vidmoly file list, auto-link movies, refresh statuses, push to KV
    Sync {
        /// Bypass caches and force a full refresh (spends API requests)
        #[arg(short, long)]
        force: bool,
    },
    /// Queue a remote upload of a movie's stream to vidmoly
    Upload {
        /// Movie ID or title
        movie: String,
    },
    /// Manually link a movie to an existing vidmoly file code
    Link {
        /// Movie ID or title
        movie: String,
        /// Vidmoly file code (from the vidmoly dashboard)
        file_code: String,
    },
    /// Remove the vidmoly link for a movie
    Unlink {
        /// Movie ID or title
        movie: String,
    },
    /// Republish the persisted state to KV + D1 (no API calls — backfills
    /// D1 after a deploy / syncs the source of truth)
    Publish,
    /// Remove every entry currently marked `failed` (phantom uploads that
    /// never materialized — no API calls made)
    PruneFailed,
    /// Force-mark entries as ready (no API call — for when encodes are known
    /// done but the recorded status is stale)
    MarkReady {
        /// Optional movie ID or title — when omitted, marks ALL entries ready
        movie: Option<String>,
    },
}

fn load_env_if_present() {
    let candidates = [".env", "/opt/tenbit/.env"];
    for path in &candidates {
        if let Ok(content) = std::fs::read_to_string(path) {
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = trimmed.split_once('=') {
                    let key = k.trim();
                    let mut val = v.trim();
                    if (val.starts_with('"') && val.ends_with('"'))
                        || (val.starts_with('\'') && val.ends_with('\''))
                    {
                        val = &val[1..val.len() - 1];
                    }
                    if std::env::var(key).is_err() {
                        std::env::set_var(key, val);
                    }
                }
            }
            break;
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    load_env_if_present();

    let cli = Cli::parse();

    // Print banner
    println!();
    println!(
        "{} {}",
        "[FILM]".bright_cyan(),
        "tenbit".bright_white().bold()
    );
    println!(
        "   {}",
        "A personal movie library companion".bright_black()
    );
    println!();

    match cli.command {
        Commands::Sync { force } => {
            scanner::run_sync(force).await?;
        }
        Commands::Validate { repair } => {
            manifest::run_validate(repair).await?;
        }
        Commands::Inspect { movie } => {
            manifest::run_inspect(&movie).await?;
        }
        Commands::Manifest { output } => {
            scanner::generate_manifest(&output).await?;
        }
        Commands::Trailers => {
            scanner::run_trailer_list().await?;
        }
        Commands::TrailerFetch { url, movie, cookies } => {
            trailer::run_trailer_fetch(&url, movie.as_deref(), cookies.as_deref()).await?;
        }
        Commands::Analyze {
            filename,
            size,
            duration,
            no_ai,
        } => {
            analyze::run_analyze_cli(&filename, size, duration, no_ai).await?;
        }
        Commands::Doctor => {
            run_doctor().await?;
        }
        Commands::Serve { host, port, ui_dir } => {
            server::run(&host, port, ui_dir).await?;
        }
        Commands::Byse { command } => match command {
            ByseCommand::Status => byse::run_status().await?,
            ByseCommand::Sync { force } => byse::run_sync(force).await?,
            ByseCommand::Upload { movie } => byse::run_upload(&movie).await?,
            ByseCommand::Link { movie, file_code } => byse::run_link(&movie, &file_code).await?,
            ByseCommand::Unlink { movie } => byse::run_unlink(&movie).await?,
            ByseCommand::Publish => byse::run_publish().await?,
            ByseCommand::MarkReady { movie } => byse::run_mark_ready(movie.as_deref()).await?,
            ByseCommand::Queue { movies, limit, max_size } => {
                byse::run_queue(movies, limit, max_size).await?;
            }
            ByseCommand::RemoveFailed => byse::run_remove_failed().await?,
            ByseCommand::SyncSubs { stream, limit, dry_run, force } => {
                subtitles::run_subtitles_sync(stream.as_deref(), limit, dry_run, force).await?;
            }
        },
        Commands::Vidara { command } => match command {
            VidaraCommand::Status => vidara::run_status().await?,
            VidaraCommand::Sync { force } => vidara::run_sync(force).await?,
            VidaraCommand::Upload { movie } => vidara::run_upload(&movie).await?,
            VidaraCommand::Link { movie, file_code } => vidara::run_link(&movie, &file_code).await?,
            VidaraCommand::Unlink { movie } => vidara::run_unlink(&movie).await?,
            VidaraCommand::Publish => vidara::run_publish().await?,
            VidaraCommand::MarkReady { movie } => vidara::run_mark_ready(movie.as_deref()).await?,
            VidaraCommand::Queue { movies, limit, max_size } => {
                vidara::run_queue(movies, limit, max_size).await?;
            }
            VidaraCommand::RemoveFailed => vidara::run_remove_failed().await?,
        },
        Commands::Vidmoly { command } => match command {
            VidmolyCommand::Status => vidmoly::run_status().await?,
            VidmolyCommand::Sync { force } => vidmoly::run_sync(force).await?,
            VidmolyCommand::Upload { movie } => vidmoly::run_upload(&movie).await?,
            VidmolyCommand::Link { movie, file_code } => {
                vidmoly::run_link(&movie, &file_code).await?;
            }
            VidmolyCommand::Unlink { movie } => vidmoly::run_unlink(&movie).await?,
            VidmolyCommand::Publish => vidmoly::run_publish().await?,
            VidmolyCommand::PruneFailed => vidmoly::run_prune_failed().await?,
            VidmolyCommand::MarkReady { movie } => {
                vidmoly::run_mark_ready(movie.as_deref()).await?;
            }
        },
        Commands::Subtitles { command } => match command {
            SubtitlesCommand::Sync { stream, limit, dry_run, force } => {
                subtitles::run_subtitles_sync(stream.as_deref(), limit, dry_run, force).await?;
            }
            SubtitlesCommand::Status => {
                subtitles::run_subtitles_status()?;
            }
            SubtitlesCommand::EnrichByse { dry_run } => {
                subtitles::run_enrich_byse_subtitles(dry_run).await?;
            }
            SubtitlesCommand::Fallback { stream, force } => {
                subtitles::run_external_fallback(stream.as_deref(), force).await?;
            }
        },
    }

    Ok(())
}

async fn run_doctor() -> Result<()> {
    println!("{}", "System Doctor".bright_cyan().bold());
    println!();

    // Check HF token
    match std::env::var("HF_TOKEN") {
        Ok(token) => {
            println!(
                "  {} HF_TOKEN: {}...",
                "✓".bright_green(),
                &token[..10].bright_yellow()
            );
        }
        Err(_) => {
            println!(
                "  {} HF_TOKEN: {}",
                "✗".bright_red(),
                "Not set".bright_red()
            );
        }
    }

    // Check HF bucket
    match std::env::var("HF_BUCKET") {
        Ok(bucket) => {
            println!(
                "  {} HF_BUCKET: {}",
                "✓".bright_green(),
                bucket.bright_yellow()
            );
        }
        Err(_) => {
            println!(
                "  {} HF_BUCKET: {}",
                "✗".bright_red(),
                "Not set (using default)".bright_yellow()
            );
        }
    }

    // Check TMDb
    match std::env::var("TMDB_API_KEY") {
        Ok(_) => {
            println!(
                "  {} TMDB_API_KEY: {}",
                "✓".bright_green(),
                "Configured".bright_green()
            );
        }
        Err(_) => {
            println!(
                "  {} TMDB_API_KEY: {}",
                "~".bright_yellow(),
                "Not set (metadata enrichment disabled)".bright_yellow()
            );
        }
    }

    // Check ffprobe
    match tokio::process::Command::new("ffprobe")
        .arg("-version")
        .output()
        .await
    {
        Ok(output) => {
            let version = String::from_utf8_lossy(&output.stdout);
            let first_line = version.lines().next().unwrap_or("unknown");
            println!(
                "  {} ffprobe: {}",
                "✓".bright_green(),
                first_line.bright_green()
            );
        }
        Err(_) => {
            println!(
                "  {} ffprobe: {}",
                "✗".bright_red(),
                "Not found - install ffmpeg".bright_red()
            );
        }
    }

    println!();
    println!("{}", "Done.".bright_green());
    Ok(())
}
