// ============================================================
// Local Storage Utilities
// Stores theme, continue watching, favorites & playback preferences
// ============================================================

const KEYS = {
  THEME: 'tenbit_theme',
  CONTINUE_WATCHING: 'tenbit_continue_watching',
  FAVORITES: 'tenbit_favorites',
  PREFERRED_SERVER: 'tenbit_preferred_server',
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
  try {
    localStorage.setItem(KEYS.THEME, theme);
  } catch {}
}

// ============================================================
// Continue Watching & Playback Progress
// ============================================================

export interface ContinueWatchingItem {
  id: string;
  type: 'movie' | 'show';
  title: string;
  poster?: string | null;
  backdrop?: string | null;
  currentTime: number; // in seconds
  duration: number; // in seconds
  percentage: number; // 0-100
  updatedAt: number;
  episodeId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeTitle?: string;
  detailUrl: string;
}

export function getContinueWatchingList(): ContinueWatchingItem[] {
  try {
    const raw = localStorage.getItem(KEYS.CONTINUE_WATCHING);
    if (!raw) return [];
    const list: ContinueWatchingItem[] = JSON.parse(raw);
    return Array.isArray(list) ? list.sort((a, b) => b.updatedAt - a.updatedAt) : [];
  } catch {
    return [];
  }
}

export function savePlaybackProgress(item: Omit<ContinueWatchingItem, 'updatedAt' | 'percentage'> & { percentage?: number }): void {
  try {
    const list = getContinueWatchingList();
    const duration = Math.max(item.duration, 1);
    const percentage = Math.min(100, Math.max(0, Math.round((item.currentTime / duration) * 100)));

    // If watched more than 95%, remove from continue watching
    if (percentage >= 95 || item.currentTime < 5) {
      if (percentage >= 95) {
        removeContinueWatching(item.id, item.episodeId);
      }
      return;
    }

    const keyId = item.episodeId ? `${item.id}_${item.episodeId}` : item.id;
    const filtered = list.filter((existing) => {
      const existingKey = existing.episodeId ? `${existing.id}_${existing.episodeId}` : existing.id;
      return existingKey !== keyId;
    });

    const newItem: ContinueWatchingItem = {
      ...item,
      percentage,
      updatedAt: Date.now(),
    };

    // Keep up to 20 recent items
    const updated = [newItem, ...filtered].slice(0, 20);
    localStorage.setItem(KEYS.CONTINUE_WATCHING, JSON.stringify(updated));
  } catch {}
}

export function getPlaybackProgress(id: string, episodeId?: string): ContinueWatchingItem | null {
  try {
    const list = getContinueWatchingList();
    const keyId = episodeId ? `${id}_${episodeId}` : id;
    const found = list.find((item) => {
      const existingKey = item.episodeId ? `${item.id}_${item.episodeId}` : item.id;
      return existingKey === keyId;
    });
    return found || null;
  } catch {
    return null;
  }
}

export function removeContinueWatching(id: string, episodeId?: string): void {
  try {
    const list = getContinueWatchingList();
    const keyId = episodeId ? `${id}_${episodeId}` : id;
    const filtered = list.filter((item) => {
      const existingKey = item.episodeId ? `${item.id}_${item.episodeId}` : item.id;
      return existingKey !== keyId;
    });
    localStorage.setItem(KEYS.CONTINUE_WATCHING, JSON.stringify(filtered));
  } catch {}
}

// ============================================================
// Favorites & Watchlist
// ============================================================

export function getFavorites(): string[] {
  try {
    const raw = localStorage.getItem(KEYS.FAVORITES);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function isFavorite(id: string): boolean {
  return getFavorites().includes(id);
}

export function toggleFavorite(id: string): boolean {
  try {
    const favorites = getFavorites();
    const exists = favorites.includes(id);
    const updated = exists ? favorites.filter((favId) => favId !== id) : [...favorites, id];
    localStorage.setItem(KEYS.FAVORITES, JSON.stringify(updated));
    return !exists;
  } catch {
    return false;
  }
}

// ============================================================
// Preferred Streaming Server
// ============================================================

export function getPreferredServer(): 'vidara' | 'vidmoly' | null {
  try {
    return (localStorage.getItem(KEYS.PREFERRED_SERVER) as 'vidara' | 'vidmoly') || null;
  } catch {
    return null;
  }
}

export function setPreferredServer(server: 'vidara' | 'vidmoly'): void {
  try {
    localStorage.setItem(KEYS.PREFERRED_SERVER, server);
  } catch {}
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

/**
 * Universal clipboard copy supporting both modern secure contexts (HTTPS/localhost)
 * and non-secure contexts (plain HTTP IP addresses like http://140.245.223.105).
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  // 1. Modern Clipboard API in secure contexts
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea fallback
    }
  }

  // 2. Fallback for plain HTTP / IP address contexts
  try {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.top = '0';
    textArea.style.left = '0';
    textArea.style.width = '2em';
    textArea.style.height = '2em';
    textArea.style.padding = '0';
    textArea.style.border = 'none';
    textArea.style.outline = 'none';
    textArea.style.boxShadow = 'none';
    textArea.style.background = 'transparent';
    textArea.setAttribute('readonly', '');
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    const successful = document.execCommand('copy');
    document.body.removeChild(textArea);
    return successful;
  } catch (err) {
    console.error('[COPY] Clipboard copy failed:', err);
    return false;
  }
}



