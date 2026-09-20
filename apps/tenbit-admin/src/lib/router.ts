export type View = 'dashboard' | 'movies' | 'vidara' | 'byse' | 'vidmoly' | 'analyze' | 'subtitles' | 'editor' | 'show-editor';

export interface RouteInfo {
  view: View;
  id: string | null;
  params: Record<string, string>;
}

const STORAGE_KEY = 'tenbit_admin_last_route';

/**
 * Parse the current window.location.hash or a provided hash string into RouteInfo.
 * Supports hashes like:
 * - `#/byse` or `#byse`
 * - `#/byse?filter=shows`
 * - `#/vidara?filter=movies`
 * - `#/movies?tab=shows`
 * - `#/dashboard?mode=all`
 * - `#/editor/Drishyam.2`
 * - `#/show-editor/BreakingBad?season=2`
 */
export function parseHash(hashStr?: string): RouteInfo {
  const raw = hashStr ?? (typeof window !== 'undefined' ? window.location.hash : '');
  const hash = raw.replace(/^#\/?/, '');
  const [pathPart, queryPart] = hash.split('?');
  const params: Record<string, string> = {};

  if (queryPart) {
    const qp = new URLSearchParams(queryPart);
    qp.forEach((val, key) => {
      params[key] = val;
    });
  }

  const segments = (pathPart || '').split('/').filter(Boolean);
  const rawView = segments[0]?.toLowerCase();

  let view: View = 'dashboard';
  let id: string | null = null;

  if (rawView === 'editor' || rawView === 'movie') {
    view = 'editor';
    id = segments[1] ? decodeURIComponent(segments[1]) : (params.id || null);
  } else if (rawView === 'show-editor' || rawView === 'show') {
    view = 'show-editor';
    id = segments[1] ? decodeURIComponent(segments[1]) : (params.id || null);
  } else if (['dashboard', 'movies', 'vidara', 'byse', 'vidmoly', 'analyze', 'subtitles'].includes(rawView)) {
    view = (rawView === 'vidmoly' ? 'byse' : rawView) as View;
  }

  return { view, id, params };
}

/**
 * Build a canonical hash string from view, id, and optional query parameters.
 */
export function buildHash(view: View, id?: string | null, params?: Record<string, string>): string {
  let path: string = view;
  if (view === 'editor' && id) {
    path = `editor/${encodeURIComponent(id)}`;
  } else if (view === 'show-editor' && id) {
    path = `show-editor/${encodeURIComponent(id)}`;
  }

  const cleanParams = { ...(params || {}) };
  delete cleanParams.id;

  const qp = new URLSearchParams();
  Object.entries(cleanParams).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') {
      qp.set(k, v);
    }
  });

  const qs = qp.toString();
  return `#/${path}${qs ? `?${qs}` : ''}`;
}

export function saveCurrentRoute(hash: string) {
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, hash);
    } catch {
      /* ignore */
    }
  }
}

export function getSavedRoute(): string | null {
  if (typeof window !== 'undefined') {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }
  return null;
}

export function setUrlHash(hash: string, replace = false) {
  if (typeof window === 'undefined') return;
  saveCurrentRoute(hash);
  if (window.location.hash === hash) return;
  if (replace) {
    window.history.replaceState(null, '', hash);
  } else {
    window.location.hash = hash;
  }
}

/**
 * Update or delete a query parameter on the current hash without reloading.
 */
export function updateUrlQueryParam(key: string, value: string | null | undefined) {
  if (typeof window === 'undefined') return;
  const current = parseHash();
  const newParams = { ...current.params };
  if (value === null || value === undefined || value === '' || value === 'all' || value === 'tasks') {
    delete newParams[key];
  } else {
    newParams[key] = value;
  }
  const newHash = buildHash(current.view, current.id, newParams);
  setUrlHash(newHash, true);
}
