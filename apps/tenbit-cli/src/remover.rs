//! Automated movie and TV show deletion service.
//!
//! Handles full multi-tier removal:
//! 1. Permanently deletes media stream(s) and associated assets from the Hugging Face bucket (via `hf buckets rm`).
//! 2. Prunes the item from `manifest.json`.
//! 3. Prunes overrides from `overrides.json`.
//! 4. Prunes stream codes from `vidmoly.json`.
//! 5. Synchronously mirrors state to Cloudflare KV, Cloudflare D1 SQL, and state backup.

use anyhow::{Context, Result};
use chrono::Utc;
use serde::Serialize;
use std::collections::HashSet;
use std::process::Stdio;

use crate::log;
use crate::manifest;
use crate::overrides::Overrides;
use crate::vidmoly::VidmolyState;

#[derive(Debug, Serialize)]
pub struct RemoveResult {
    pub ok: bool,
    pub id: String,
    pub title: String,
    pub item_type: String,
    pub storage_files_deleted: Vec<String>,
    pub storage_delete_errors: Vec<String>,
    pub remaining_movies: usize,
    pub remaining_shows: usize,
}

fn bucket() -> String {
    std::env::var("HF_BUCKET").unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string())
}

/// Delete a file or folder from the Hugging Face bucket using the `hf` CLI.
pub async fn delete_from_hf_bucket(path: &str, recursive: bool) -> Result<()> {
    let bucket = bucket();
    let target = format!("hf://buckets/{}/{}", bucket, path.trim_start_matches('/'));
    
    let mut cmd = tokio::process::Command::new("hf");
    cmd.args(["buckets", "rm", &target, "-y"]);
    if recursive {
        cmd.arg("-R");
    }
    cmd.stdout(Stdio::null()).stderr(Stdio::null());

    let status = cmd
        .status()
        .await
        .context("Failed to run `hf buckets rm` — is the Hugging Face CLI installed?")?;

    if !status.success() {
        anyhow::bail!("`hf buckets rm` exited with error status: {:?}", status.code());
    }

    Ok(())
}

/// Delete a movie from the entire service (HF storage, manifest, overrides, vidmoly, D1, KV).
pub async fn remove_movie(movie_id: &str, delete_storage: bool) -> Result<RemoveResult> {
    log::emit_line(format!("[DELETE] Starting removal of movie: {}", movie_id));

    let manifest_path = "manifest.json";
    let mut manifest = manifest::read_manifest(manifest_path)?;
    let mut overrides = Overrides::load().unwrap_or_default();
    let mut vidmoly = VidmolyState::load().unwrap_or_default();

    // 1. Locate movie in manifest
    let movie_idx = manifest
        .movies
        .iter()
        .position(|m| m.id == movie_id || m.title.eq_ignore_ascii_case(movie_id))
        .context(format!("Movie '{}' not found in manifest", movie_id))?;

    let movie = manifest.movies.remove(movie_idx);
    let title = movie.title.clone();

    // 2. Gather all storage files to delete
    let mut files_to_delete: Vec<String> = Vec::new();
    if !movie.stream.is_empty() {
        files_to_delete.push(movie.stream.clone());
    }
    for v in &movie.versions {
        if !v.stream.is_empty() && !files_to_delete.contains(&v.stream) {
            files_to_delete.push(v.stream.clone());
        }
    }
    if let Some(ref t) = movie.trailer {
        if t.starts_with("trailers/") && !files_to_delete.contains(t) {
            files_to_delete.push(t.clone());
        }
    }
    let default_trailer = format!("trailers/{}.mp4", crate::hf::slugify(&title));
    if !files_to_delete.contains(&default_trailer) {
        files_to_delete.push(default_trailer);
    }
    let id_trailer = format!("trailers/{}.mp4", movie_id);
    if !files_to_delete.contains(&id_trailer) {
        files_to_delete.push(id_trailer);
    }

    let mut storage_files_deleted = Vec::new();
    let mut storage_delete_errors = Vec::new();

    // 3. Delete from HF storage bucket if requested
    if delete_storage {
        for file in &files_to_delete {
            log::emit_line(format!("  [DELETE] Deleting storage file: {}", file));
            match delete_from_hf_bucket(file, false).await {
                Ok(()) => {
                    log::emit_line(format!("  ✓ Deleted from bucket: {}", file));
                    storage_files_deleted.push(file.clone());
                }
                Err(e) => {
                    log::emit_line(format!("  ~ Failed to delete {}: {}", file, e));
                    storage_delete_errors.push(format!("{}: {}", file, e));
                }
            }
        }
    }

    // 4. Prune from overrides
    overrides.movies.remove(&movie.id);
    overrides.movies.remove(movie_id);
    let _ = overrides.save();

    // 5. Prune from vidmoly entries
    for file in &files_to_delete {
        vidmoly.entries.remove(file);
    }
    vidmoly.updated_at = Some(Utc::now().to_rfc3339());
    let _ = vidmoly.save();

    // 6. Update manifest totals & save
    manifest.total_movies = manifest.movies.len();
    manifest.total_size = manifest
        .movies
        .iter()
        .flat_map(|m| m.versions.iter().map(|v| v.fileSize))
        .sum();
    manifest.generated_at = Utc::now().to_rfc3339();
    manifest::write_manifest(&manifest, manifest_path)?;

    // 7. Synchronously push to Cloudflare KV & D1
    if let Err(e) = crate::scanner::push_to_kv(&manifest).await {
        log::emit_line(format!("~ KV push skipped: {}", e));
    }
    if let Err(e) = crate::d1::push_manifest_to_d1(&manifest).await {
        log::emit_line(format!("~ D1 manifest push skipped: {}", e));
    }
    if let Err(e) = crate::vidmoly::publish_state(&vidmoly).await {
        log::emit_line(format!("~ Vidmoly publish skipped: {}", e));
    }
    let _ = crate::state_backup::push_state_to_bucket().await;
    let _ = crate::state_backup::git_backup().await;

    log::emit_line(format!("[OK] Successfully removed movie: {}", title));

    Ok(RemoveResult {
        ok: true,
        id: movie.id,
        title,
        item_type: "movie".to_string(),
        storage_files_deleted,
        storage_delete_errors,
        remaining_movies: manifest.movies.len(),
        remaining_shows: manifest.shows.len(),
    })
}

/// Delete a TV show from the entire service (HF storage, manifest, overrides, vidmoly, D1, KV).
pub async fn remove_show(show_id: &str, delete_storage: bool) -> Result<RemoveResult> {
    log::emit_line(format!("[DELETE] Starting removal of TV show: {}", show_id));

    let manifest_path = "manifest.json";
    let mut manifest = manifest::read_manifest(manifest_path)?;
    let mut overrides = Overrides::load().unwrap_or_default();
    let mut vidmoly = VidmolyState::load().unwrap_or_default();

    // 1. Locate show in manifest
    let show_idx = manifest
        .shows
        .iter()
        .position(|s| s.id == show_id || s.title.eq_ignore_ascii_case(show_id))
        .context(format!("TV show '{}' not found in manifest", show_id))?;

    let show = manifest.shows.remove(show_idx);
    let title = show.title.clone();

    // 2. Gather all episode stream paths and show folder prefixes
    let mut files_to_delete: Vec<String> = Vec::new();
    let mut folder_prefixes: HashSet<String> = HashSet::new();

    for season in &show.seasons {
        for ep in &season.episodes {
            if !ep.stream.is_empty() {
                files_to_delete.push(ep.stream.clone());
                if let Some(slash_idx) = ep.stream.find('/') {
                    let folder = &ep.stream[..slash_idx];
                    if !folder.is_empty() {
                        folder_prefixes.insert(folder.to_string());
                    }
                }
            }
            for v in &ep.versions {
                if !v.stream.is_empty() {
                    files_to_delete.push(v.stream.clone());
                }
            }
        }
    }

    if let Some(ref t) = show.trailer {
        if t.starts_with("trailers/") && !files_to_delete.contains(t) {
            files_to_delete.push(t.clone());
        }
    }
    let default_trailer = format!("trailers/{}.mp4", crate::hf::slugify(&title));
    if !files_to_delete.contains(&default_trailer) {
        files_to_delete.push(default_trailer);
    }
    let id_trailer = format!("trailers/{}.mp4", show_id);
    if !files_to_delete.contains(&id_trailer) {
        files_to_delete.push(id_trailer);
    }

    let mut storage_files_deleted = Vec::new();
    let mut storage_delete_errors = Vec::new();

    // 3. Delete from HF storage bucket if requested
    if delete_storage {
        if !folder_prefixes.is_empty() {
            for folder in &folder_prefixes {
                log::emit_line(format!("  [DELETE] Deleting show folder recursively: {}/", folder));
                match delete_from_hf_bucket(&format!("{}/", folder), true).await {
                    Ok(()) => {
                        log::emit_line(format!("  ✓ Deleted folder from bucket: {}/", folder));
                        storage_files_deleted.push(format!("{}/", folder));
                    }
                    Err(e) => {
                        log::emit_line(format!("  ~ Failed to delete folder {}: {}", folder, e));
                        storage_delete_errors.push(format!("{}/: {}", folder, e));
                    }
                }
            }
        } else {
            for file in &files_to_delete {
                log::emit_line(format!("  [DELETE] Deleting episode file: {}", file));
                match delete_from_hf_bucket(file, false).await {
                    Ok(()) => {
                        log::emit_line(format!("  ✓ Deleted from bucket: {}", file));
                        storage_files_deleted.push(file.clone());
                    }
                    Err(e) => {
                        log::emit_line(format!("  ~ Failed to delete {}: {}", file, e));
                        storage_delete_errors.push(format!("{}: {}", file, e));
                    }
                }
            }
        }
    }

    // 4. Prune from overrides
    overrides.shows.remove(&show.id);
    overrides.shows.remove(show_id);
    let _ = overrides.save();

    // 5. Prune from vidmoly entries
    for file in &files_to_delete {
        vidmoly.entries.remove(file);
    }
    vidmoly.updated_at = Some(Utc::now().to_rfc3339());
    let _ = vidmoly.save();

    // 6. Update manifest totals & save
    manifest.total_shows = manifest.shows.len();
    manifest.total_episodes = manifest
        .shows
        .iter()
        .flat_map(|s| s.seasons.iter().flat_map(|sn| sn.episodes.iter()))
        .count();
    manifest.generated_at = Utc::now().to_rfc3339();
    manifest::write_manifest(&manifest, manifest_path)?;

    // 7. Synchronously push to Cloudflare KV & D1
    if let Err(e) = crate::scanner::push_to_kv(&manifest).await {
        log::emit_line(format!("~ KV push skipped: {}", e));
    }
    if let Err(e) = crate::d1::push_manifest_to_d1(&manifest).await {
        log::emit_line(format!("~ D1 manifest push skipped: {}", e));
    }
    if let Err(e) = crate::vidmoly::publish_state(&vidmoly).await {
        log::emit_line(format!("~ Vidmoly publish skipped: {}", e));
    }
    let _ = crate::state_backup::push_state_to_bucket().await;
    let _ = crate::state_backup::git_backup().await;

    log::emit_line(format!("[OK] Successfully removed TV show: {}", title));

    Ok(RemoveResult {
        ok: true,
        id: show.id,
        title,
        item_type: "show".to_string(),
        storage_files_deleted,
        storage_delete_errors,
        remaining_movies: manifest.movies.len(),
        remaining_shows: manifest.shows.len(),
    })
}
