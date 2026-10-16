//! Trailer fetching: download a YouTube trailer with yt-dlp, upload it to the
//! bucket's `trailers/` folder with the correct slug filename, then delete the
//! local copy. The `hf` CLI does the upload (it already handles the bucket
//! chunked-upload protocol) and `yt-dlp` does the download.

use anyhow::{Context, Result};
use colored::*;
use std::process::Stdio;

/// `tenbit trailer fetch <url> [--movie <id-or-title>] [--cookies <path>]`
///
/// Downloads the YouTube URL at max 1080p (locked), merged to an MP4 container,
/// uploads it to `trailers/{slug}.mp4` in the bucket, then deletes the temp
/// file. The slug comes from the movie title in the manifest (or the `--movie`
/// query when the movie isn't in the manifest yet).
///
/// A cookies file can be passed with `--cookies`, or it is auto-detected at
/// `youtube-cookies.txt` in the working directory / `/opt/tenbit/youtube-cookies.txt`.
/// Datacenter IPs (VPS) are often flagged by YouTube's bot check and need
/// cookies exported from a logged-in browser to download.
pub async fn run_trailer_fetch(
    url: &str,
    movie_query: Option<&str>,
    cookies: Option<&str>,
) -> Result<()> {
    println!();
    println!("{}", "Fetching trailer".bright_cyan().bold());
    println!();

    if url.trim().is_empty() {
        anyhow::bail!("No YouTube URL given — pass the trailer URL as the first argument.");
    }
    if !(url.contains("youtube.com") || url.contains("youtu.be") || url.contains("youtube-nocookie.com")) {
        println!(
            "  {} Not a YouTube URL ({}). yt-dlp may still handle it, but results are not guaranteed.",
            "⚠".bright_yellow(),
            url
        );
    }

    // 1. Resolve the slug: movie title from the manifest if we can match it,
    //    otherwise slugify whatever the user typed.
    let slug = match movie_query {
        Some(q) if !q.trim().is_empty() => {
            let q = q.trim();
            let slug_from_title = crate::manifest::read_manifest("manifest.json").ok().and_then(
                |m| {
                    m.movies
                        .iter()
                        .find(|mv| {
                            mv.id.eq_ignore_ascii_case(q) || mv.title.eq_ignore_ascii_case(q)
                        })
                        .map(|mv| crate::hf::slugify(&mv.title))
                        .or_else(|| {
                            m.shows
                                .iter()
                                .find(|s| {
                                    s.id.eq_ignore_ascii_case(q) || s.title.eq_ignore_ascii_case(q)
                                })
                                .map(|s| crate::hf::slugify(&s.title))
                        })
                },
            );
            let matched = slug_from_title
                .as_ref()
                .cloned()
                .unwrap_or_else(|| crate::hf::slugify(q));
            println!(
                "  {} Trailer will be named {}{}",
                "✓".bright_green(),
                format!("trailers/{}.mp4", matched).bright_white(),
                if slug_from_title.is_some() {
                    " (slug derived from the movie title in the manifest)".bright_black()
                } else {
                    "".bright_black()
                }
            );
            matched
        }
        _ => {
            anyhow::bail!(
                "No movie specified — pass --movie <id-or-title> so the trailer gets the correct filename (trailers/<slug>.mp4)."
            );
        }
    };

    // 2. Download with yt-dlp — 1080p locked, mp4 container.
    println!(
        "  {} Downloading from yt-dlp (max 1080p, mp4)...",
        "↓".bright_cyan()
    );
    let tmp_pattern = format!("/tmp/tenbit-trailer-{}.%(ext)s", slug);
    let mut cmd = tokio::process::Command::new("yt-dlp");
    cmd.args([
        "-f",
        "bv*[height<=1080]+ba/b[height<=1080]",
        "--merge-output-format",
        "mp4",
        "--no-playlist",
        "--no-warnings",
        "-o",
        &tmp_pattern,
    ]);
    // Try android, web_embedded, and ios player clients for highest reliability
    cmd.args(["--extractor-args", "youtube:player_client=android,web_embedded,ios"]);
    let cookies_path = cookies
        .map(|c| c.to_string())
        .filter(|c| !c.trim().is_empty())
        .or_else(find_default_cookies);
    if let Some(cp) = &cookies_path {
        if std::path::Path::new(cp).exists() {
            println!(
                "  {} Using cookies file {}",
                "[COOKIE]".bright_yellow(),
                cp.bright_white()
            );
            cmd.arg("--cookies").arg(cp);
        } else if cookies.is_some() {
            anyhow::bail!("Cookies file not found: {}", cp);
        }
    }
    cmd.arg(url);
    let dl_status = cmd
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .await
        .context("Failed to run yt-dlp — is it installed? (brew install yt-dlp or pip install yt-dlp)")?;

    if !dl_status.success() {
        if cookies_path.is_none() {
            eprintln!(
                "{}",
                "\n  Note: YouTube often blocks datacenter IPs. Export cookies from a logged-in \n     browser (e.g. 'Get cookies.txt LOCALLY' extension), save as \n     youtube-cookies.txt next to the CLI (or /opt/tenbit/youtube-cookies.txt \n     on the server), and retry."
                    .bright_yellow()
            );
        }
        anyhow::bail!("yt-dlp exited with {}", dl_status);
    }

    // 3. Locate the downloaded file (usually .mp4 after the merge).
    let tmp_file = find_downloaded_file(&slug)
        .context("yt-dlp finished but the downloaded file was not found in /tmp")?;
    let tmp_path_str = tmp_file.to_string_lossy().to_string();
    println!(
        "  {} Downloaded {} ({})",
        "✓".bright_green(),
        tmp_path_str.bright_white(),
        format_bytes(std::fs::metadata(&tmp_file).map(|m| m.len()).unwrap_or(0)).bright_black()
    );

    // 4. Upload via the hf CLI to trailers/{slug}.mp4.
    let bucket = std::env::var("HF_BUCKET").unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string());
    let dest = format!("hf://buckets/{}/trailers/{}.mp4", bucket, slug);
    println!("  {} Uploading to {}{}", "↑".bright_cyan(), dest.bright_white(), " …".bright_black());
    let mut hf_cmd = tokio::process::Command::new("hf");
    hf_cmd.args(["buckets", "cp", &tmp_path_str, &dest]);
    if let Ok(token) = std::env::var("HF_TOKEN") {
        if !token.trim().is_empty() {
            hf_cmd.args(["--token", token.trim()]);
        }
    }
    let up_status = hf_cmd
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .await
        .context("Failed to run `hf` — is the Hugging Face CLI installed?")?;

    if !up_status.success() {
        anyhow::bail!("`hf buckets cp` exited with {}", up_status);
    }

    // 5. Delete the temp file.
    let _ = std::fs::remove_file(&tmp_file);
    println!(
        "  {} Uploaded {} and cleaned up the temp file",
        "✓".bright_green(),
        format!("trailers/{}.mp4", slug).bright_white()
    );
    println!();
    println!(
        "{}",
        "Run `tenbit sync` (or hit Sync in the admin panel) to publish the trailer to the site."
            .bright_black()
    );
    Ok(())
}

/// Look for a YouTube cookies file at the conventional locations.
fn find_default_cookies() -> Option<String> {
    ["youtube-cookies.txt", "/opt/tenbit/youtube-cookies.txt"]
        .iter()
        .find(|p| std::path::Path::new(p).exists())
        .map(|p| p.to_string())
}

/// Find the file yt-dlp wrote for this slug (glob `/tmp/tenbit-trailer-<slug>.*`).
fn find_downloaded_file(slug: &str) -> Option<std::path::PathBuf> {
    let dir = std::path::Path::new("/tmp");
    let prefix = format!("tenbit-trailer-{}.", slug);
    let entries = std::fs::read_dir(dir).ok()?;
    let mut candidates: Vec<std::path::PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with(&prefix))
                .unwrap_or(false)
        })
        .collect();
    // Prefer .mp4, then any video extension.
    candidates.sort_by_key(|p| {
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.ends_with(".mp4") {
            0
        } else if name.ends_with(".webm") || name.ends_with(".mkv") || name.ends_with(".mov") {
            1
        } else {
            2
        }
    });
    candidates.into_iter().next()
}

fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    if bytes == 0 {
        return "0 B".to_string();
    }
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{} {}", bytes, UNITS[unit])
    } else {
        format!("{:.1} {}", value, UNITS[unit])
    }
}
