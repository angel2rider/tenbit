// ============================================================
// Tenbit Network & Playback Diagnostics Engine
// Measures real-time CDN throughput, ping, and evaluates
// device decoding & display capabilities for video playback.
// ============================================================

export interface DeviceCapabilities {
  screenResolution: string;
  screenWidth: number;
  screenHeight: number;
  devicePixelRatio: number;
  is4kDisplay: boolean;
  isHdrDisplay: boolean;
  hevcSupport: { supported: boolean; smooth?: boolean; powerEfficient?: boolean };
  avcSupport: { supported: boolean; smooth?: boolean; powerEfficient?: boolean };
  av1Support: { supported: boolean; smooth?: boolean; powerEfficient?: boolean };
}

export type SpeedRating = '4k_ultra' | '1080p_high' | '1080p' | '720p' | 'sd_slow';

export interface SpeedTestResult {
  downloadSpeedMbps: number;
  pingMs: number;
  jitterMs: number;
  testedAt: number; // timestamp in ms
  device: DeviceCapabilities;
  rating: SpeedRating;
}

export interface SpeedTestProgress {
  phase: 'idle' | 'ping' | 'download' | 'analyzing' | 'done';
  currentSpeedMbps: number;
  percent: number;
  pingMs?: number;
  jitterMs?: number;
  bytesDownloaded: number;
  totalBytes: number;
  samples: number[];
}

export type SuitabilityTier = 'flawless' | 'good' | 'fair' | 'poor';

export interface PlaybackSuitability {
  tier: SuitabilityTier;
  badgeText: string;
  title: string;
  message: string;
  speedMbps: number;
  bitrateMbps: number;
  requiredSpeedMbps: number;
  ratio: number;
  initialBufferSecs: number;
  displayMatch: {
    label: string;
    ok: boolean;
  };
  hdrMatch?: {
    label: string;
    ok: boolean;
  };
  codecMatch?: {
    label: string;
    ok: boolean;
    hardwareAccelerated?: boolean;
  };
  isTested: boolean;
}

const STORAGE_KEY = 'tenbit_speedtest_profile';
const PROFILE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * Detect screen display specs, HDR support, and hardware video decoders.
 */
export async function detectDeviceCapabilities(): Promise<DeviceCapabilities> {
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(window.screen.width * dpr);
  const height = Math.round(window.screen.height * dpr);
  const is4k = width >= 3840 || height >= 2160;

  // Modern HDR detection via CSS Media Queries
  const isHdr =
    (typeof window !== 'undefined' &&
      (window.matchMedia?.('(dynamic-range: high)')?.matches ||
        window.matchMedia?.('(video-dynamic-range: high)')?.matches)) ||
    false;

  // MediaCapabilities probing
  const checkCodec = async (contentType: string) => {
    if (typeof navigator !== 'undefined' && navigator.mediaCapabilities?.decodingInfo) {
      try {
        const info = await navigator.mediaCapabilities.decodingInfo({
          type: 'file',
          video: {
            contentType,
            width: is4k ? 3840 : 1920,
            height: is4k ? 2160 : 1080,
            bitrate: is4k ? 20_000_000 : 8_000_000,
            framerate: 24,
          },
        });
        return {
          supported: info.supported,
          smooth: info.smooth,
          powerEfficient: info.powerEfficient,
        };
      } catch {
        // Fallback
      }
    }
    const video = document.createElement('video');
    const canPlay = video.canPlayType(contentType);
    return {
      supported: canPlay === 'probably' || canPlay === 'maybe',
    };
  };

  const [hevcSupport, avcSupport, av1Support] = await Promise.all([
    checkCodec('video/mp4; codecs="hvc1.1.6.L150.90"'),
    checkCodec('video/mp4; codecs="avc1.640028"'),
    checkCodec('video/mp4; codecs="av01.0.08M.08"'),
  ]);

  return {
    screenResolution: `${width}×${height}`,
    screenWidth: width,
    screenHeight: height,
    devicePixelRatio: dpr,
    is4kDisplay: is4k,
    isHdrDisplay: isHdr,
    hevcSupport,
    avcSupport,
    av1Support,
  };
}

/**
 * Get stored speed profile from localStorage.
 */
export function getStoredSpeedProfile(): SpeedTestResult | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const profile: SpeedTestResult = JSON.parse(raw);
    if (Date.now() - profile.testedAt > PROFILE_TTL_MS) {
      return null;
    }
    return profile;
  } catch {
    return null;
  }
}

/**
 * Save speed profile to localStorage and cookie.
 */
export function saveSpeedProfile(result: SpeedTestResult): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(result));
    document.cookie = `tenbit_speed_mbps=${Math.round(result.downloadSpeedMbps)}; path=/; max-age=7200; SameSite=Lax`;
  } catch {
    /* ignore */
  }
}

/**
 * Classify connection speed into a capability tier.
 */
export function getSpeedRating(mbps: number): SpeedRating {
  if (mbps >= 45) return '4k_ultra';
  if (mbps >= 25) return '1080p_high';
  if (mbps >= 12) return '1080p';
  if (mbps >= 5) return '720p';
  return 'sd_slow';
}

/**
 * Run a full speed test against the server that hosts the site (the VPS
 * Node server, or FreeMilk) — media itself streams from the HF CDN.
 * Measures latency (ping), jitter, and real sustained download Mbps.
 */
export async function runSpeedTest(
  onProgress?: (progress: SpeedTestProgress) => void,
  options?: { size?: '2mb' | '5mb' | '10mb' }
): Promise<SpeedTestResult> {
  const device = await detectDeviceCapabilities();
  const sizeChoice = options?.size || '5mb';

  // Phase 1: Measure Ping & Jitter
  onProgress?.({
    phase: 'ping',
    currentSpeedMbps: 0,
    percent: 5,
    bytesDownloaded: 0,
    totalBytes: 0,
    samples: [],
  });

  const pings: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    try {
      await fetch(`/api/speedtest?size=probe&t=${Date.now()}_${i}`, {
        cache: 'no-store',
      });
      const latency = performance.now() - start;
      pings.push(latency);
    } catch {
      pings.push(45); // fallback
    }
  }

  const avgPing = Math.round(pings.reduce((a, b) => a + b, 0) / pings.length);
  const p0 = pings[0] ?? 0;
  const p1 = pings[1] ?? p0;
  const p2 = pings[2];
  const jitter = Math.round(
    pings.length > 1
      ? Math.abs(p1 - p0) / 2 + (p2 !== undefined ? Math.abs(p2 - p1) / 2 : 0)
      : 0
  );

  const totalBytesEstimated = sizeChoice === '10mb' ? 10 * 1024 * 1024 : sizeChoice === '2mb' ? 2 * 1024 * 1024 : 5 * 1024 * 1024;

  onProgress?.({
    phase: 'download',
    currentSpeedMbps: 0,
    percent: 15,
    pingMs: avgPing,
    jitterMs: jitter,
    bytesDownloaded: 0,
    totalBytes: totalBytesEstimated,
    samples: [],
  });

  // Phase 2: Stream Download
  const testUrl = `/api/speedtest?size=${sizeChoice}&t=${Date.now()}`;
  const response = await fetch(testUrl, { cache: 'no-store' });
  if (!response.body) {
    throw new Error('ReadableStream not supported');
  }

  const totalExpected = parseInt(response.headers.get('Content-Length') || String(totalBytesEstimated), 10);
  const reader = response.body.getReader();

  let bytesReceived = 0;
  const startTime = performance.now();
  let lastReportTime = startTime;
  let measuredMbps = 0;

  // Samples for smoothing and visual graph
  const speedSamples: number[] = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    bytesReceived += value.byteLength;
    const now = performance.now();
    const elapsedSec = (now - startTime) / 1000;

    // Discard initial TCP warmup for instant Mbps calculation
    if (elapsedSec > 0.08) {
      const instantMbps = (bytesReceived * 8) / (elapsedSec * 1_000_000);
      speedSamples.push(Number(instantMbps.toFixed(1)));
      measuredMbps = instantMbps;
    }

    if (now - lastReportTime > 60) {
      lastReportTime = now;
      const pct = Math.min(95, 15 + Math.round((bytesReceived / totalExpected) * 80));
      onProgress?.({
        phase: 'download',
        currentSpeedMbps: Number(measuredMbps.toFixed(1)),
        percent: pct,
        pingMs: avgPing,
        jitterMs: jitter,
        bytesDownloaded: bytesReceived,
        totalBytes: totalExpected,
        samples: [...speedSamples],
      });
    }
  }

  const totalElapsedSec = (performance.now() - startTime) / 1000;
  let finalSpeedMbps = (bytesReceived * 8) / (totalElapsedSec * 1_000_000);

  // If connection is ultra-fast, take smooth average of peak samples
  if (totalElapsedSec < 0.4 && speedSamples.length > 0) {
    const topSamples = speedSamples.slice(Math.floor(speedSamples.length * 0.4));
    if (topSamples.length > 0) {
      finalSpeedMbps = Math.max(finalSpeedMbps, topSamples.reduce((a, b) => a + b, 0) / topSamples.length);
    }
  }

  finalSpeedMbps = Math.max(0.5, Number(finalSpeedMbps.toFixed(1)));

  onProgress?.({
    phase: 'done',
    currentSpeedMbps: finalSpeedMbps,
    percent: 100,
    pingMs: avgPing,
    jitterMs: jitter,
    bytesDownloaded: bytesReceived,
    totalBytes: totalExpected,
    samples: [...speedSamples, finalSpeedMbps],
  });

  const rating = getSpeedRating(finalSpeedMbps);

  const result: SpeedTestResult = {
    downloadSpeedMbps: finalSpeedMbps,
    pingMs: avgPing,
    jitterMs: jitter,
    testedAt: Date.now(),
    device,
    rating,
  };

  saveSpeedProfile(result);
  return result;
}

/**
 * Check if a specific video will play well with the user's connection & device.
 */
export function checkPlaybackSuitability(
  video: {
    bitrate?: number;
    resolution?: string;
    hdr?: boolean;
    dolbyVision?: boolean;
    codec?: string;
    fileSize?: number;
    duration?: number;
  },
  profile?: SpeedTestResult | null
): PlaybackSuitability {
  // If no bitrate is recorded on video, calculate from fileSize / duration or fallback to 15 Mbps
  let bitrateBps = video.bitrate || 0;
  if (bitrateBps <= 0 && video.fileSize && video.duration && video.duration > 0) {
    bitrateBps = (video.fileSize * 8) / video.duration;
  }
  if (bitrateBps <= 0) {
    const res = (video.resolution || '').toLowerCase();
    if (res.includes('3840') || res.includes('2160') || res.includes('4k')) {
      bitrateBps = 20_000_000;
    } else {
      bitrateBps = 7_000_000;
    }
  }

  const bitrateMbps = Number((bitrateBps / 1_000_000).toFixed(1));
  const requiredSpeedMbps = Number((bitrateMbps * 1.25).toFixed(1));

  // If no speed test is available, use estimated baseline or fallback
  const isTested = !!profile;
  const userSpeedMbps = profile ? profile.downloadSpeedMbps : 25; // estimated 25 Mbps baseline if untested
  const ratio = userSpeedMbps / bitrateMbps;

  // Initial buffer calculation (estimate buffer time to start video without stalls)
  const initialBufferSecs = Number(
    Math.max(0.2, Math.min(8.0, (bitrateBps * 3) / ((userSpeedMbps * 1_000_000) / 8) / 8)).toFixed(1)
  );

  let tier: SuitabilityTier = 'flawless';
  let badgeText = 'Flawless 4K';
  let title = 'Great connection for this video';
  let message = `Your ${userSpeedMbps} Mbps connection can effortlessly stream this ${bitrateMbps} Mbps video with instant start and zero buffering.`;

  if (ratio >= 1.45) {
    tier = 'flawless';
    badgeText = '100% Smooth';
    title = 'Flawless Streaming';
    message = `Your connection (${userSpeedMbps} Mbps) is ${Math.round(ratio * 100)}% of the required bitrate (${bitrateMbps} Mbps). Plays instantly with 0 buffering.`;
  } else if (ratio >= 1.05) {
    tier = 'good';
    badgeText = 'Smooth Playback';
    title = 'Good Connection';
    message = `Your connection (${userSpeedMbps} Mbps) exceeds the video bitrate (${bitrateMbps} Mbps). Smooth playback expected after ~${initialBufferSecs}s initial buffer.`;
  } else if (ratio >= 0.75) {
    tier = 'fair';
    badgeText = 'May Buffer';
    title = 'Moderate Connection';
    message = `Your speed (${userSpeedMbps} Mbps) is close to the stream bitrate (${bitrateMbps} Mbps). Brief buffering may occur during action scenes. Consider a 1080p version or CDN Player.`;
  } else {
    tier = 'poor';
    badgeText = 'Buffering Expected';
    title = 'Connection Too Slow';
    message = `Your speed (${userSpeedMbps} Mbps) is lower than the required ${requiredSpeedMbps} Mbps. Stream may stutter. Switch to a lower quality version or use the Browser Player (Vidmoly CDN).`;
  }

  // Display match check
  const isVideo4k =
    (video.resolution || '').includes('3840') ||
    (video.resolution || '').includes('2160') ||
    bitrateMbps >= 18;
  const isDevice4k = profile?.device?.is4kDisplay ?? false;

  let displayLabel = 'HD Display';
  let displayOk = true;
  if (isVideo4k) {
    if (isDevice4k) {
      displayLabel = 'Native 4K Display detected';
      displayOk = true;
    } else {
      displayLabel = '4K Super-sampled down to 1080p Display';
      displayOk = true;
    }
  } else {
    displayLabel = 'Fits display resolution perfectly';
    displayOk = true;
  }

  const suitability: PlaybackSuitability = {
    tier,
    badgeText,
    title,
    message,
    speedMbps: userSpeedMbps,
    bitrateMbps,
    requiredSpeedMbps,
    ratio,
    initialBufferSecs,
    displayMatch: {
      label: displayLabel,
      ok: displayOk,
    },
    isTested,
  };

  if (video.hdr || video.dolbyVision) {
    const isDeviceHdr = profile?.device?.isHdrDisplay ?? false;
    suitability.hdrMatch = {
      label: isDeviceHdr ? 'HDR Display active (10-bit Color)' : 'SDR Display (Tone-mapped)',
      ok: isDeviceHdr,
    };
  }

  if (video.codec && profile?.device) {
    const isHevc = video.codec.toLowerCase().includes('hevc') || video.codec.toLowerCase().includes('h265');
    if (isHevc) {
      const sup = profile.device.hevcSupport;
      suitability.codecMatch = {
        label: sup.powerEfficient
          ? 'Hardware HEVC Decoder (Power Efficient)'
          : sup.supported
          ? 'HEVC Decoder supported'
          : 'HEVC software decoding',
        ok: sup.supported,
        hardwareAccelerated: sup.powerEfficient,
      };
    }
  }

  return suitability;
}
