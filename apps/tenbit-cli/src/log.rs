//! In-memory log bus.
//!
//! The CLI prints rich colored output to stdout for terminal use. The admin
//! server additionally needs a structured, pollable stream of the same events
//! so the web UI can show live progress. This module provides a global ring
//! buffer of log lines, each with a monotonically increasing sequence number.
//!
//! Consumers poll with `lines_after(seq)`; the UI keeps its last-seen seq and
//! asks for anything newer. The buffer is capped so memory stays bounded.

use chrono::Utc;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

/// Maximum number of lines retained in the ring buffer.
const MAX_LINES: usize = 5000;

#[derive(Debug, Clone, serde::Serialize)]
pub struct LogLine {
    pub seq: u64,
    pub ts: String,
    pub text: String,
}

struct LogBus {
    seq: AtomicU64,
    lines: Mutex<VecDeque<LogLine>>,
}

static BUS: OnceLock<LogBus> = OnceLock::new();

fn bus() -> &'static LogBus {
    BUS.get_or_init(|| LogBus {
        seq: AtomicU64::new(0),
        lines: Mutex::new(VecDeque::with_capacity(MAX_LINES)),
    })
}

/// Append a plain-text line to the bus and return its sequence number.
pub fn emit(text: impl Into<String>) -> u64 {
    let seq = bus().seq.fetch_add(1, Ordering::Relaxed) + 1;
    let line = LogLine {
        seq,
        ts: Utc::now().to_rfc3339(),
        text: text.into(),
    };
    let mut lines = bus().lines.lock().unwrap();
    if lines.len() >= MAX_LINES {
        lines.pop_front();
    }
    lines.push_back(line);
    seq
}

/// Return all lines with `seq > after`, plus the next seq to poll from.
pub fn lines_after(after: u64) -> Vec<LogLine> {
    let lines = bus().lines.lock().unwrap();
    lines
        .iter()
        .filter(|l| l.seq > after)
        .cloned()
        .collect()
}

/// Return the highest sequence number currently known.
pub fn latest_seq() -> u64 {
    bus().seq.load(Ordering::Relaxed)
}

/// Clear the buffer (used on server startup so the UI starts fresh).
pub fn reset() {
    let mut lines = bus().lines.lock().unwrap();
    lines.clear();
    bus().seq.store(0, Ordering::Relaxed);
}

/// Emit a line only if it isn't empty (trims trailing whitespace).
pub fn emit_line(text: String) {
    let trimmed = text.trim_end().to_string();
    if !trimmed.is_empty() {
        emit(trimmed);
    }
}
