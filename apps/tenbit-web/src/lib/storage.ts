// ============================================================
// Local Storage Utilities
// Stores theme preferences
// ============================================================

const KEYS = {
  THEME: 'tenbit_theme',
} as const;

// ============================================================
// Theme
// ============================================================

export type Theme = 'dark' | 'light';

export function getTheme(): Theme {
  try {
    return (localStorage.getItem(KEYS.THEME) as Theme) || 'dark';
  } catch {
    return 'dark';
  }
}

export function setTheme(theme: Theme): void {
  localStorage.setItem(KEYS.THEME, theme);
}

// ============================================================
// Helpers
// ============================================================

export function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m ${secs}s`;
}

export function formatFileSize(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${gb.toFixed(1)} GB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

/**
 * Format bitrate from bits-per-second to human-readable string.
 * ffprobe returns bit_rate in bps.
 */
export function formatBitrate(bps: number): string {
  if (bps <= 0) return '';
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(2)} Gbps`;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(0)} kbps`;
  return `${bps} bps`;
}


