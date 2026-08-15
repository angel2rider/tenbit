// ============================================================
// Local Storage Utilities
// Stores favorites and theme preferences
// ============================================================

const KEYS = {
  FAVORITES: 'tenbit_favorites',
  THEME: 'tenbit_theme',
} as const;

// ============================================================
// Favorites
// ============================================================

export function getFavorites(): string[] {
  try {
    const data = localStorage.getItem(KEYS.FAVORITES);
    return data ? JSON.parse(data) : [];
  } catch {
    return [];
  }
}

export function toggleFavorite(movieId: string): boolean {
  const favorites = getFavorites();
  const index = favorites.indexOf(movieId);

  if (index >= 0) {
    favorites.splice(index, 1);
    localStorage.setItem(KEYS.FAVORITES, JSON.stringify(favorites));
    return false;
  } else {
    favorites.push(movieId);
    localStorage.setItem(KEYS.FAVORITES, JSON.stringify(favorites));
    return true;
  }
}

export function isFavorite(movieId: string): boolean {
  return getFavorites().includes(movieId);
}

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


