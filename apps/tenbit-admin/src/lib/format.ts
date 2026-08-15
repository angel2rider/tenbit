export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function formatDuration(seconds: number): string {
  if (!seconds) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function formatResolution(res: string): string {
  if (!res) return '—';
  const [w, h] = res.split('x');
  if (w && h) {
    const nw = parseInt(w, 10);
    if (nw >= 3840) return '4K';
    if (nw >= 1920) return '1080p';
    if (nw >= 1280) return '720p';
  }
  return res;
}

/**
 * Cache-bust an artwork URL with the manifest's generated_at so a re-match or
 * metadata edit is reflected instantly instead of the browser reusing the
 * TMDb/worker-cached image (TMDb's CDN caches posters for ~1 year). Both the
 * admin and the public frontend key off the same timestamp, keeping them in
 * perfect sync.
 */
export function bustArtwork(url: string | undefined | null, version?: string): string {
  if (!url) return '';
  const v = version || Date.now().toString();
  return `${url}${url.includes('?') ? '&' : '?'}v=${v}`;
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return 'never';
  const then = new Date(iso).getTime();
  const diff = Date.now() - then;
  if (diff < 60_000) return 'just now';
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
