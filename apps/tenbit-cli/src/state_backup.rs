//! Shared-state redundancy for the non-file parts of the catalog.
//!
//! The live site (D1, KV, the Worker) is *derived* — it is rebuilt by
//! `tenbit sync` from three small JSON files:
//!
//!   - `manifest.json`  — the catalog definition (movies + versions + tracks)
//!   - `overrides.json` — every manual correction (title, TMDb id, badges,
//!                        hidden, version edits, trailer assignments, ...)
//!   - `vidmoly.json`   — the stream-path → vidmoly file-code mapping
//!
//! This module keeps those three files in three places so losing any one of
//! them loses nothing:
//!
//!   1. Local disk (the working directory of whichever machine synced last)
//!   2. The HF bucket — `pull_state_from_bucket` before a sync, and
//!      `push_state_to_bucket` after a sync/publish, make the bucket the
//!      shared home. This also fixes split-brain: a machine that hasn't
//!      synced in a while pulls the freshest overrides before applying its
//!      own, so it can never silently overwrite newer edits from the other
//!      machine.
//!   3. Private git — `git_backup` commits the three files into
//!      `$TENBIT_GIT_BACKUP_DIR/state/` after every sync/publish, giving
//!      versioned history that is independent of HF and Cloudflare.
//!
//! Everything here is best-effort: a failure is logged and never fails the
//! sync or the admin mutation that triggered it.

use anyhow::{Context, Result};
use colored::Colorize;
use std::io::Write;
use std::path::Path;
use std::process::Stdio;

use crate::hf::HfClient;

/// The three state files that define the catalog. Kept in lockstep.
pub const STATE_FILES: [&str; 7] = [
    "manifest.json",
    "overrides.json",
    "vidmoly.json",
    "vidara.json",
    "contentst.json",
    "webstreams.json",
    "subtitles.json",
];

fn bucket() -> String {
    std::env::var("HF_BUCKET").unwrap_or_else(|_| "sacreblue/tenbit-bkp".to_string())
}

/// Recursively fill gaps in `base` from `incoming` without overwriting any
/// value already present in `base`. Used for overrides.json, where there is
/// no per-entry timestamp: local edits win on conflict, but entries or fields
/// that only exist in the bucket copy are still adopted.
fn fill_missing(base: &mut serde_json::Value, incoming: &serde_json::Value) {
    match (base, incoming) {
        (serde_json::Value::Object(base_map), serde_json::Value::Object(in_map)) => {
            for (key, in_val) in in_map {
                match base_map.get_mut(key) {
                    Some(base_val) => fill_missing(base_val, in_val),
                    None => {
                        base_map.insert(key.clone(), in_val.clone());
                    }
                }
            }
        }
        _ => {}
    }
}

/// Timestamp string from a state JSON object (empty when absent).
fn state_stamp(value: &serde_json::Value) -> &str {
    value
        .get("updated_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

/// Merge an existing local state file with the bucket copy.
///
/// Returns the merged content to write, or `None` when either side is not
/// valid JSON (leaving the local file untouched is always safer than
/// clobbering it with something unparseable).
///
/// - `overrides.json`: field-level union, local values win conflicts.
/// - state files with an `updated_at` stamp: the newer side wins as the base,
///   then entries missing from the other side are filled in from it, so
///   provider entries created locally but not yet uploaded survive a pull.
fn merge_state_json(name: &str, local: &str, remote: &str) -> Option<String> {
    let local_val: serde_json::Value = serde_json::from_str(local).ok()?;
    let remote_val: serde_json::Value = serde_json::from_str(remote).ok()?;

    let merged = if name == "overrides.json" {
        let mut out = local_val.clone();
        fill_missing(&mut out, &remote_val);
        out
    } else {
        let local_stamp = state_stamp(&local_val);
        let remote_stamp = state_stamp(&remote_val);
        if remote_stamp > local_stamp {
            let mut out = remote_val.clone();
            fill_missing_maps(&mut out, &local_val);
            out
        } else {
            let mut out = local_val.clone();
            fill_missing_maps(&mut out, &remote_val);
            out
        }
    };

    serde_json::to_string_pretty(&merged).ok()
}

/// Merge map-valued sections (`entries`, `streams`) by adding keys missing
/// from `base`, plus fill top-level missing fields.
fn fill_missing_maps(base: &mut serde_json::Value, incoming: &serde_json::Value) {
    const MAP_KEYS: [&str; 2] = ["entries", "streams"];
    let Some(base_obj) = base.as_object_mut() else {
        return;
    };
    let Some(in_obj) = incoming.as_object() else {
        return;
    };
    for key in MAP_KEYS {
        if let (Some(serde_json::Value::Object(base_map)), Some(serde_json::Value::Object(in_map))) =
            (base_obj.get_mut(key), in_obj.get(key))
        {
            for (k, v) in in_map {
                base_map.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
    }
    // Carry over missing top-level fields from the older side too.
    let mut cloned_base = base_obj.clone();
    for (k, v) in in_obj {
        cloned_base.entry(k.clone()).or_insert_with(|| v.clone());
    }
    *base_obj = cloned_base;
}

/// Pull the latest shared state from the bucket into the current directory.
/// Best-effort and non-destructive: local files are merged with the bucket
/// copies rather than blindly overwritten.
pub async fn pull_state_from_bucket() -> Result<()> {
    let token = match std::env::var("HF_TOKEN") {
        Ok(t) => t,
        Err(_) => return Ok(()), // no token -> nothing to pull (e.g. tests)
    };
    let bucket = bucket();
    let client = match HfClient::new(&token, &bucket) {
        Ok(c) => c,
        Err(e) => {
            println!(
                "    ~ State pull skipped ({})",
                e.to_string().bright_black()
            );
            return Ok(());
        }
    };

    let mut pulled = 0usize;
    for name in &STATE_FILES[1..] {
        match client.download_bytes(name).await {
            Ok(Some(bytes)) => {
                let remote = String::from_utf8_lossy(&bytes);
                let existing = std::fs::read_to_string(name).ok();
                let to_write = match existing.as_deref() {
                    Some(local) if local == remote => continue,
                    Some(local) => match merge_state_json(name, local, &remote) {
                        Some(merged) => {
                            if merged == local {
                                continue;
                            }
                            merged
                        }
                        None => {
                            println!(
                                "    ~ Kept local {} (could not merge unparseable state)",
                                name.bright_yellow()
                            );
                            continue;
                        }
                    },
                    None => remote.to_string(),
                };
                if let Err(e) = std::fs::write(name, &to_write) {
                    println!(
                        "    ~ Failed to write local {}: {}",
                        name.bright_yellow(),
                        e.to_string().bright_black()
                    );
                } else {
                    pulled += 1;
                }
            }
            Ok(None) => {} // file doesn't exist in bucket yet — fine
            Err(e) => {
                println!(
                    "    ~ Could not pull {} from bucket: {}",
                    name.bright_yellow(),
                    e.to_string().bright_black()
                );
            }
        }
    }
    if pulled > 0 {
        println!(
            "    {} Pulled {} shared state file(s) from bucket",
            "✓".bright_green(),
            pulled.to_string().bright_white()
        );
    }
    Ok(())
}

/// Push state files from the current directory into the bucket.
/// Best-effort: failures are logged, never fatal.
pub async fn push_state_to_bucket() -> Result<()> {
    let bucket = bucket();
    let mut pushed = 0usize;
    for name in STATE_FILES {
        if !Path::new(name).exists() {
            continue;
        }
        let dest = format!("hf://buckets/{}/{}", bucket, name);
        let mut cmd = tokio::process::Command::new("hf");
        cmd.args(["buckets", "cp", name, &dest]);
        if let Ok(token) = std::env::var("HF_TOKEN") {
            if !token.trim().is_empty() {
                cmd.args(["--token", token.trim()]);
            }
        }
        let status = cmd
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .context("Failed to run `hf` — is the Hugging Face CLI installed?")?;
        if !status.success() {
            println!(
                "    ~ State upload skipped for {} (`hf buckets cp` exited {})",
                name.bright_yellow(),
                status.to_string().bright_black()
            );
        } else {
            pushed += 1;
        }
    }
    if pushed > 0 {
        println!(
            "    {} Pushed {} state file(s) to bucket",
            "✓".bright_green(),
            pushed.to_string().bright_white()
        );
    }
    Ok(())
}

/// Commit the three state files into `$TENBIT_GIT_BACKUP_DIR/state/` and push
/// to the remote — the third, HF-independent copy with full history. Enabled
/// only when `TENBIT_GIT_BACKUP_DIR` is set (run-mac.sh sets it to the repo
/// root on the Mac). Best-effort: "nothing to commit" is a no-op, a failed
/// push (e.g. offline) leaves the commit local and is logged, never fatal.
pub async fn git_backup() -> Result<()> {
    let dir = match std::env::var("TENBIT_GIT_BACKUP_DIR") {
        Ok(d) if !d.is_empty() => d,
        _ => return Ok(()), // not configured — skip silently
    };

    let state_dir = Path::new(&dir).join("state");
    std::fs::create_dir_all(&state_dir)
        .with_context(|| format!("Failed to create {}", state_dir.display()))?;

    // Copy whatever state files exist locally.
    let mut copied = 0usize;
    for name in STATE_FILES {
        if Path::new(name).exists() {
            let src = std::fs::read(name)
                .with_context(|| format!("Failed to read {name} for git backup"))?;
            let dst = state_dir.join(name);
            let mut f = std::fs::File::create(&dst)
                .with_context(|| format!("Failed to create {}", dst.display()))?;
            f.write_all(&src)
                .with_context(|| format!("Failed to write {}", dst.display()))?;
            copied += 1;
        }
    }
    if copied == 0 {
        return Ok(());
    }

    let timestamp = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S UTC").to_string();
    let msg = format!("state backup: {}", timestamp);

    // Rebase onto the latest remote so commits from other machines (the Mac
    // and the VPS both back up to this repo) don't make the push fail as
    // non-fast-forward. Best-effort — a failure just means the commit lands
    // on a stale base and the push (also best-effort) is logged below.
    let pull = tokio::process::Command::new("git")
        .args(["-C", &dir, "pull", "--rebase", "--autostash", "--quiet"])
        .output()
        .await;
    if let Ok(p) = pull {
        if !p.status.success() {
            println!(
                "    ~ git pull --rebase failed ({}); will still try to commit",
                String::from_utf8_lossy(&p.stderr).trim()
            );
        }
    }

    // `git add` + `git commit`; "nothing to commit" is fine.
    let add = tokio::process::Command::new("git")
        .args(["-C", &dir, "add", "state/"])
        .output()
        .await
        .context("Failed to run `git add` — is git installed?")?;
    if !add.status.success() {
        println!(
            "    ~ Git backup skipped: `git add` failed ({})",
            String::from_utf8_lossy(&add.stderr).trim()
        );
        return Ok(());
    }

    let commit = tokio::process::Command::new("git")
        .args(["-C", &dir, "commit", "-m", &msg])
        .output()
        .await
        .context("Failed to run `git commit`")?;
    if !commit.status.success() {
        // "nothing to commit" is the normal no-op when state is unchanged
        // (a machine that already backed up identical files). It can land on
        // stdout or stderr depending on git version, so check both.
        let out = format!(
            "{}{}",
            String::from_utf8_lossy(&commit.stdout),
            String::from_utf8_lossy(&commit.stderr)
        );
        if out.contains("nothing to commit") {
            return Ok(());
        }
        println!(
            "    ~ Git backup skipped: `git commit` failed ({})",
            out.trim()
        );
        return Ok(());
    }

    // Push best-effort — a failure (offline, remote ahead) keeps the commit
    // local, which is still a valid backup copy.
    let push = tokio::process::Command::new("git")
        .args(["-C", &dir, "push"])
        .output()
        .await;
    match push {
        Ok(p) if p.status.success() => {
            println!("    ✓ State backed up to git ({})", msg.bright_black());
        }
        Ok(p) => {
            println!(
                "    ~ State committed locally but push failed: {}",
                String::from_utf8_lossy(&p.stderr).trim()
            );
        }
        Err(e) => {
            println!("    ~ State committed locally but push failed: {}", e);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::merge_state_json;

    #[test]
    fn overrides_merge_keeps_local_and_adds_remote_only_entries() {
        let local = r#"{
            "version": 1,
            "movies": {
                "movies/Kaithi (2019)/Kaithi.mkv": { "title": "Kaithi", "tmdbId": 587030 }
            },
            "shows": {}
        }"#;
        let remote = r#"{
            "version": 1,
            "movies": {
                "movies/Kaithi (2019)/Kaithi.mkv": { "title": "Stale", "trailer": "trailers/kaithi.mp4" },
                "movies/Nobody (2021)/Nobody.mkv": { "title": "Nobody", "tmdbId": 615457 }
            },
            "shows": { "breaking-bad": { "title": "Breaking Bad" } }
        }"#;
        let merged = merge_state_json("overrides.json", local, remote).unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        let kaithi = &v["movies"]["movies/Kaithi (2019)/Kaithi.mkv"];
        assert_eq!(kaithi["title"], "Kaithi");
        assert_eq!(kaithi["tmdbId"], 587030);
        assert_eq!(kaithi["trailer"], "trailers/kaithi.mp4");
        assert_eq!(v["movies"]["movies/Nobody (2021)/Nobody.mkv"]["tmdbId"], 615457);
        assert_eq!(v["shows"]["breaking-bad"]["title"], "Breaking Bad");
    }

    #[test]
    fn newer_state_wins_but_older_entries_are_kept() {
        let local = r#"{
            "updated_at": "2026-12-15T10:00:00Z",
            "entries": {
                "a": { "status": "ready" },
                "local-only": { "status": "ready" }
            }
        }"#;
        let remote = r#"{
            "updated_at": "2026-12-15T09:00:00Z",
            "entries": {
                "a": { "status": "uploading" },
                "remote-only": { "status": "ready" }
            }
        }"#;
        let merged = merge_state_json("webstreams.json", local, remote).unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(v["updated_at"], "2026-12-15T10:00:00Z");
        assert_eq!(v["entries"]["a"]["status"], "ready");
        assert_eq!(v["entries"]["local-only"]["status"], "ready");
        assert_eq!(v["entries"]["remote-only"]["status"], "ready");
    }
}
