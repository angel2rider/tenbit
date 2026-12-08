use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

/// Probe result from ffprobe
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeResult {
    pub format: FormatInfo,
    pub streams: Vec<StreamInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormatInfo {
    pub filename: Option<String>,
    pub format_name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_string_or_number")]
    pub duration: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_string_or_number")]
    pub size: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_string_or_number")]
    pub bit_rate: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_string_or_number")]
    pub nb_streams: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamInfo {
    pub index: u32,
    pub codec_name: Option<String>,
    pub codec_long_name: Option<String>,
    pub codec_type: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub r_frame_rate: Option<String>,
    #[serde(default, deserialize_with = "deserialize_string_or_number")]
    pub bit_rate: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_string_or_number")]
    pub channels: Option<u32>,
    pub channel_layout: Option<String>,
    #[serde(default)]
    pub disposition: Option<Disposition>,
    pub tags: Option<std::collections::HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Disposition {
    #[serde(default)]
    pub default: Option<u32>,
    #[serde(default)]
    pub forced: Option<u32>,
    #[serde(default)]
    pub hearing_impaired: Option<u32>,
}

/// Probe a remote CDN URL using ffprobe.
/// The CDN URL is self-signed (from the 302 redirect) — no auth headers needed.
/// ffprobe uses HTTP range requests to fetch only the header/index bytes (first ~2MB)
/// without downloading the entire video file.
pub async fn probe_url(url: &str) -> Result<ProbeResult> {
    let output = tokio::process::Command::new("ffprobe")
        .args([
            "-v", "error",
            "-print_format", "json",
            "-show_format",
            "-show_streams",
            "-probesize", "2097152",   // 2MB — enough for MKV/MP4 headers
            "-analyzeduration", "2000000", // 2 seconds of analysis
            url,
        ])
        .output()
        .await
        .context("Failed to run ffprobe. Is ffmpeg installed?")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("ffprobe failed for {}: {}", url, stderr);
    }

    let json = String::from_utf8(output.stdout)
        .context("Failed to read ffprobe output")?;

    let result: ProbeResult =
        serde_json::from_str(&json).context("Failed to parse ffprobe JSON")?;

    Ok(result)
}

/// Extract technical badges from probe result
/// Width-first resolution tier, shared by the version badge and the version
/// label so the two can never disagree. Width is the primary indicator: a
/// 3840-wide 2.39:1 crop is 4K even though its height is 1608, and a 1920-wide
/// 1.85:1 master (1920x1038) is 1080p, NOT 720p. `None` below 720p (no
/// resolution badge — the card shows nothing rather than a wrong guess).
pub fn resolution_tier(width: u32, height: u32) -> Option<&'static str> {
    if width >= 3840 || height >= 2160 {
        Some("4K")
    } else if width >= 2560 || height >= 1440 {
        Some("1440p")
    } else if width >= 1920 || height >= 1080 {
        Some("1080p")
    } else if width >= 1280 || height >= 720 {
        Some("720p")
    } else {
        None
    }
}

pub fn extract_badges(probe: &ProbeResult) -> Vec<String> {
    let mut badges = Vec::new();

    // Resolution badges
    if let Some(video) = probe.streams.iter().find(|s| s.codec_type == "video") {
        if let (Some(w), Some(h)) = (video.width, video.height) {
            if let Some(tier) = resolution_tier(w, h) {
                badges.push(tier.to_string());
            }
        }

        // Codec badges
        if let Some(codec) = &video.codec_name {
            match codec.as_str() {
                "hevc" | "h265" => badges.push("HEVC".to_string()),
                "av1" => badges.push("AV1".to_string()),
                "h264" => badges.push("H264".to_string()),
                _ => {}
            }
        }

        // HDR detection from tags
        if let Some(tags) = &video.tags {
            let is_hdr = tags.get("color_transfer")
                .map(|s| s.as_str() == "smpte2084" || s.as_str() == "arib-std-b67")
                .unwrap_or(false);
            if is_hdr {
                badges.push("HDR10".to_string());
            }
            // Dolby Vision detection
            if tags.values().any(|v| v.to_lowercase().contains("dolby")) {
                badges.push("Dolby Vision".to_string());
            }
        }
    }

    // Audio badges
    for stream in &probe.streams {
        if stream.codec_type == "audio" {
            if let Some(codec) = &stream.codec_name {
                match codec.as_str() {
                    "eac3" => {
                        if let Some(tags) = &stream.tags {
                            if tags.values().any(|v| {
                                v.to_lowercase().contains("atmos")
                            }) {
                                badges.push("Atmos".to_string());
                            }
                        }
                    }
                    "dts" => {
                        badges.push("DTS".to_string());
                        if let Some(tags) = &stream.tags {
                            if tags.values().any(|v| {
                                let l = v.to_lowercase();
                                l.contains("hd") || l.contains("master")
                            }) {
                                badges.push("DTS-HD".to_string());
                            }
                        }
                    }
                    "truehd" => badges.push("TrueHD".to_string()),
                    _ => {}
                }
            }
        }
    }

    badges.sort();
    badges.dedup();
    badges
}

/// Check if a probe result has Dolby Vision
pub fn has_dolby_vision(probe: &ProbeResult) -> bool {
    for stream in &probe.streams {
        if stream.codec_type == "video" {
            if let Some(tags) = &stream.tags {
                if tags.values().any(|v| {
                    let l = v.to_lowercase();
                    l.contains("dolby vision") || l.contains("dvhe")
                }) {
                    return true;
                }
            }
            if let Some(codec) = &stream.codec_name {
                if codec.to_lowercase().contains("dvh") || stream.codec_long_name.as_deref().is_some_and(|n| n.to_lowercase().contains("dolby")) {
                    return true;
                }
            }
        }
    }
    false
}

/// Get video stream info
pub fn get_video_stream(probe: &ProbeResult) -> Option<&StreamInfo> {
    probe.streams.iter().find(|s| s.codec_type == "video")
}

/// Get audio streams
pub fn get_audio_streams(probe: &ProbeResult) -> Vec<&StreamInfo> {
    probe.streams
        .iter()
        .filter(|s| s.codec_type == "audio")
        .collect()
}

/// Get subtitle streams
pub fn get_subtitle_streams(probe: &ProbeResult) -> Vec<&StreamInfo> {
    probe.streams
        .iter()
        .filter(|s| s.codec_type == "subtitle")
        .collect()
}

/// Parse frame rate from string like "24000/1001"
pub fn parse_frame_rate(rate_str: &str) -> f64 {
    if let Some((num, den)) = rate_str.split_once('/') {
        if let (Ok(n), Ok(d)) = (num.parse::<f64>(), den.parse::<f64>()) {
            if d > 0.0 {
                return n / d;
            }
        }
    }
    rate_str.parse::<f64>().unwrap_or(0.0)
}

fn deserialize_string_or_number<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
{
    use serde::de;

    let value = serde_json::Value::deserialize(deserializer)?;
    match value {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::String(s) => {
            if s.is_empty() {
                Ok(None)
            } else {
                s.parse::<T>().map(Some).map_err(de::Error::custom)
            }
        }
        serde_json::Value::Number(n) => {
            if let Some(v) = n.as_f64() {
                let s = v.to_string();
                s.parse::<T>().map(Some).map_err(de::Error::custom)
            } else if let Some(v) = n.as_u64() {
                let s = v.to_string();
                s.parse::<T>().map(Some).map_err(de::Error::custom)
            } else if let Some(v) = n.as_i64() {
                let s = v.to_string();
                s.parse::<T>().map(Some).map_err(de::Error::custom)
            } else {
                Ok(None)
            }
        }
        _ => Ok(None),
    }
}


#[cfg(test)]
mod tests {
    use super::resolution_tier;

    #[test]
    fn resolution_tier_is_width_first() {
        // A 1920-wide 1.85:1 master is 1080p — NOT 720p (height 1038).
        assert_eq!(resolution_tier(1920, 1038), Some("1080p"));
        // A 3840-wide 2.39:1 crop is 4K even though its height is 1608.
        assert_eq!(resolution_tier(3840, 1608), Some("4K"));
        assert_eq!(resolution_tier(2560, 1440), Some("1440p"));
        assert_eq!(resolution_tier(1280, 536), Some("720p"));
        assert_eq!(resolution_tier(720, 480), None);
    }
}
