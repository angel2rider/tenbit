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

/// Pull the latest shared state from the bucket into the current directory.
/// Best-effort and non-destructive.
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
                if let Err(e) = std::fs::write(name, &bytes) {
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
