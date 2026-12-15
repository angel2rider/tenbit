// Thin API client for the tenbit admin server.
// If the server requires a token, we send it as a Bearer header. 401 responses
// bubble up so the UI can show the login screen.

import type {
  AudioTrack,
  CommandSpec,
  LogResponse,
  Movie,
  MovieOverride,
  MovieVersion,
  MoviesResponse,
  StatusResponse,
  SubtitleTrack,
  SyncState,
  TmdbSearchHit,
  TrailersResponse,
  VersionOverride,
  MovieView,
  TvShow,
  TvSeason,
  TvEpisode,
  EpisodeVersion,
  TvShowView,
  ShowOverride,
  VidmolyOverview,
  VidmolySummary,
  VidmolyActionResponse,
  VidmolyBulkUploadResponse,
  VidmolyQuota,
  VidmolyMovie,
  VidmolyVersion,
  VidmolyEpisode,
  VidmolySeason,
  VidmolyShow,
  EncodeEntry,
  EncodeVersion,
  EncodeMovie,
  EncodeEpisode,
  EncodeSeason,
  EncodeShow,
  EncodeOverview,
  EncodeSummary,
  EncodeActionResponse,
  EncodeBulkUploadResponse,
  AnalyzeResult,
  SubtitlesOverview,
  SubtitleStreamItem,
  SubtitleTrackDetail,
  SubtitleStats,
  SubtitleSyncProgress,
  WorkflowRunItem,
  WorkflowJobStep,
  WorkflowJob,
  LiveRunnerProgress,
  IngestProgressResponse,
  RemoteIngestPayload,
  IngestProbeResult,
  SubtitleDispatchPayload,
  CookiesStatusResponse,
  CookiesSaveResponse,
  AcquireMatch,
  AcquireLink,
  AcquireQuality,
  AcquireSearchResponse,
  AcquireResolveResponse,
} from './types';

export type {
  CookiesStatusResponse,
  CookiesSaveResponse,
  AcquireMatch,
  AcquireLink,
  AcquireQuality,
  AcquireSearchResponse,
  AcquireResolveResponse,
  WorkflowRunItem,
  WorkflowJobStep,
  WorkflowJob,
  LiveRunnerProgress,
  IngestProgressResponse,
  RemoteIngestPayload,
  IngestProbeResult,
  SubtitleDispatchPayload,
  AudioTrack,
  CommandSpec,
  LogResponse,
  Movie,
  MovieOverride,
  MovieVersion,
  MoviesResponse,
  StatusResponse,
  SubtitleTrack,
  SyncState,
  TmdbSearchHit,
  TrailersResponse,
  VersionOverride,
  MovieView,
  TvShow,
  TvSeason,
  TvEpisode,
  EpisodeVersion,
  TvShowView,
  ShowOverride,
  VidmolyOverview,
  VidmolySummary,
  VidmolyActionResponse,
  VidmolyBulkUploadResponse,
  VidmolyQuota,
  VidmolyMovie,
  VidmolyVersion,
  VidmolyEpisode,
  VidmolySeason,
  VidmolyShow,
  EncodeEntry,
  EncodeVersion,
  EncodeMovie,
  EncodeEpisode,
  EncodeSeason,
  EncodeShow,
  EncodeOverview,
  EncodeSummary,
  EncodeActionResponse,
  EncodeBulkUploadResponse,
  AnalyzeResult,
  SubtitlesOverview,
  SubtitleStreamItem,
  SubtitleTrackDetail,
  SubtitleStats,
  SubtitleSyncProgress,
};

export interface LogLine {
  seq: number;
  ts: string;
  text: string;
}

const TOKEN_KEY = 'tenbit_admin_token';

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

const GITHUB_TOKEN_KEY = 'tenbit_github_token';

export function getGithubToken(): string {
  return localStorage.getItem(GITHUB_TOKEN_KEY) || '';
}

export function setGithubToken(token: string) {
  localStorage.setItem(GITHUB_TOKEN_KEY, token.trim());
}

export function clearGithubToken() {
  localStorage.removeItem(GITHUB_TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  const token = getToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const ghToken = getGithubToken();
  if (ghToken) {
    headers['x-github-token'] = ghToken;
  }

  // Cache-bust GETs: the admin tunnel sits behind a Cloudflare zone whose
  // cache rules previously served 4h-old JSON (the stale-poster bug). The
  // server now sends `no-store` on every /api response, but an already-
  // cached edge copy can still be served until its TTL expires — a unique
  // query param forces every request to re-hit the origin.
  const bustedPath = options.method && options.method !== 'GET'
    ? path
    : `${path}${path.includes('?') ? '&' : '?'}_ts=${Date.now()}`;
  const res = await fetch(bustedPath, { ...options, headers });
  if (res.status === 401) {
    throw new ApiError(401, 'Unauthorized');
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, message);
  }
  return res.json() as Promise<T>;
}

export const api = {
  status: () => request<StatusResponse>('/api/status'),

  logout: () =>
    request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  logs: (after: number) =>
    request<LogResponse>(`/api/logs?after=${after}`),

  commands: () => request<CommandSpec[]>('/api/commands'),

  /** Run any catalog command, e.g. run('vidmoly sync', { force: true }) or
   *  run('vidmoly upload', { target: 'Interstellar' }). */
  run: (
    commandId: string,
    opts: { force?: boolean; target?: string; file_code?: string; url?: string } = {}
  ) =>
    request<{ started: boolean; command: string }>('/api/run', {
      method: 'POST',
      body: JSON.stringify(runPayload(commandId, opts)),
    }),

  movies: () => request<MoviesResponse>('/api/movies'),

  shows: () => request<{ shows: TvShowView[]; total: number; manifest_generated_at?: string }>('/api/shows'),

  show: (id: string) => request<{ show: TvShowView }>(`/api/shows/${encodeURIComponent(id)}`),

  patchShow: (id: string, patch: Partial<ShowOverride>) =>
    request<{ ok: boolean }>(`/api/shows/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteShowOverride: (id: string) =>
    request<{ ok: boolean }>(`/api/shows/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ deleteStorage: false }),
    }),

  deleteShow: (id: string, deleteStorage = true) =>
    request<{ ok: boolean; title: string; storage_files_deleted: string[] }>(
      `/api/shows/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ deleteStorage }),
      }
    ),

  movie: (id: string) => request<MovieView>(`/api/movies/${encodeMovieId(id)}`),

  patchMovie: (id: string, patch: Partial<MovieOverride>) =>
    request<{ ok: boolean }>(`/api/movies/${encodeMovieId(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteMovieOverride: (id: string) =>
    request<{ ok: boolean }>(`/api/movies/${encodeMovieId(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ deleteStorage: false }),
    }),

  deleteMovie: (id: string, deleteStorage = true) =>
    request<{ ok: boolean; title: string; storage_files_deleted: string[] }>(
      `/api/movies/${encodeMovieId(id)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ deleteStorage }),
      }
    ),

  splitMovie: (id: string) =>
    request<{ ok: boolean }>(`/api/movies/${encodeMovieId(id)}/split`, { method: 'POST' }),

  versionEdit: (id: string, stream: string, edit: { label?: string; hidden?: boolean }) =>
    request<{ ok: boolean }>(`/api/movies/${encodeMovieId(id)}/versions`, {
      method: 'POST',
      body: JSON.stringify({ stream, ...edit }),
    }),

  tmdbSearch: (q: string, year?: number) =>
    request<{ results: TmdbSearchHit[] }>(
      `/api/tmdb/search?q=${encodeURIComponent(q)}${year ? `&year=${year}` : ''}`
    ),

  tmdbSearchTv: (q: string, year?: number) =>
    request<{ results: TmdbSearchHit[] }>(
      `/api/tmdb/search-tv?q=${encodeURIComponent(q)}${year ? `&year=${year}` : ''}`
    ),

  tmdbRematch: (movieId: string, tmdbId: number) =>
    request<{ ok: boolean; message: string }>('/api/tmdb/rematch', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, tmdb_id: tmdbId }),
    }),

  tmdbRematchTv: (showId: string, tmdbId: number) =>
    request<{ ok: boolean; message: string }>('/api/tmdb/rematch-tv', {
      method: 'POST',
      body: JSON.stringify({ show_id: showId, tmdb_id: tmdbId }),
    }),

  trailers: () => request<TrailersResponse>('/api/trailers'),

  /** Rebuild + push the manifest to the live site (no sync needed). */
  publish: () =>
    request<{ ok: boolean; error?: string }>('/api/publish', {
      method: 'POST',
    }),

  assignTrailer: (movieId: string, trailer: string) =>
    request<{ ok: boolean }>('/api/trailers/assign', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, trailer }),
    }),

  assignShowTrailer: (showId: string, trailer: string) =>
    api.patchShow(showId, { trailer }),

  // Vidmoly (legacy provider)
  vidmoly: () => request<VidmolyOverview>('/api/vidmoly'),
  vidmolySummary: () => request<VidmolySummary>('/api/vidmoly/summary'),
  vidmolyUpload: (movieId: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/vidmoly/upload', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, version_stream: versionStream }),
    }),
  vidmolyBulkUpload: (body: { showId?: string; seasonNumber?: number; items?: { movie_id: string; version_stream?: string }[] }) =>
    request<VidmolyBulkUploadResponse>('/api/vidmoly/bulk-upload', {
      method: 'POST',
      body: JSON.stringify({
        show_id: body.showId,
        season_number: body.seasonNumber,
        items: body.items,
      }),
    }),
  vidmolyRefresh: (force = false) =>
    request<VidmolyActionResponse>(
      `/api/vidmoly/refresh${force ? '?force=1' : ''}`,
      { method: 'POST' }
    ),
  vidmolyMarkReady: (movieId?: string) =>
    request<VidmolyActionResponse>('/api/vidmoly/mark-ready', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId ?? '' }),
    }),
  vidmolyLink: (movieId: string, fileCode: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/vidmoly/link', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, file_code: fileCode, version_stream: versionStream }),
    }),
  vidmolyUnlink: (movieId: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/vidmoly/unlink', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, version_stream: versionStream }),
    }),
  vidmolyRemoveFailed: () =>
    request<VidmolyActionResponse>('/api/vidmoly/remove-failed', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Vidara (vidara.to - Multi-Audio Support)
  vidara: () => request<VidmolyOverview>('/api/vidara'),
  vidaraSummary: () => request<VidmolySummary>('/api/vidara/summary'),
  vidaraUpload: (movieId: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/vidara/upload', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, version_stream: versionStream }),
    }),
  vidaraBulkUpload: (body: { showId?: string; seasonNumber?: number; items?: { movie_id: string; version_stream?: string }[] }) =>
    request<VidmolyBulkUploadResponse>('/api/vidara/bulk-upload', {
      method: 'POST',
      body: JSON.stringify({
        show_id: body.showId,
        season_number: body.seasonNumber,
        items: body.items,
      }),
    }),
  vidaraRefresh: (force = false) =>
    request<VidmolyActionResponse>(
      `/api/vidara/refresh${force ? '?force=1' : ''}`,
      { method: 'POST' }
    ),
  vidaraMarkReady: (movieId?: string) =>
    request<VidmolyActionResponse>('/api/vidara/mark-ready', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId ?? '' }),
    }),
  vidaraLink: (movieId: string, fileCode: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/vidara/link', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, file_code: fileCode, version_stream: versionStream }),
    }),
  vidaraUnlink: (movieId: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/vidara/unlink', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, version_stream: versionStream }),
    }),
  vidaraRemoveFailed: () =>
    request<VidmolyActionResponse>('/api/vidara/remove-failed', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Contentst (contentst.to - Multi-Audio Support)
  contentst: () => request<VidmolyOverview>('/api/contentst'),
  contentstSummary: () => request<VidmolySummary>('/api/contentst/summary'),
  contentstUpload: (movieId: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/contentst/upload', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, version_stream: versionStream }),
    }),
  contentstBulkUpload: (body: { showId?: string; seasonNumber?: number; items?: { movie_id: string; version_stream?: string }[] }) =>
    request<VidmolyBulkUploadResponse>('/api/contentst/bulk-upload', {
      method: 'POST',
      body: JSON.stringify({
        show_id: body.showId,
        season_number: body.seasonNumber,
        items: body.items,
      }),
    }),
  contentstRefresh: (force = false) =>
    request<VidmolyActionResponse>(
      `/api/contentst/refresh${force ? '?force=1' : ''}`,
      { method: 'POST' }
    ),
  contentstMarkReady: (movieId?: string) =>
    request<VidmolyActionResponse>('/api/contentst/mark-ready', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId ?? '' }),
    }),
  contentstLink: (movieId: string, fileCode: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/contentst/link', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, file_code: fileCode, version_stream: versionStream }),
    }),
  contentstUnlink: (movieId: string, versionStream?: string) =>
    request<VidmolyActionResponse>('/api/contentst/unlink', {
      method: 'POST',
      body: JSON.stringify({ movie_id: movieId, version_stream: versionStream }),
    }),
  contentstRemoveFailed: () =>
    request<VidmolyActionResponse>('/api/contentst/remove-failed', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /** Guess a video's quality from its filename, size and duration. */
  analyze: (input: {
    filename: string;
    size?: number;
    duration?: number;
    no_ai?: boolean;
  }) =>
    request<AnalyzeResult>('/api/analyze', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Subtitles
  subtitlesOverview: () => request<SubtitlesOverview>('/api/subtitles/overview'),
  subtitlesProgress: () => request<SubtitleSyncProgress>('/api/subtitles/progress'),
  subtitlesSync: (opts?: { limit?: number; stream?: string; force?: boolean }) =>
    request<{ ok: boolean; message: string }>('/api/subtitles/sync', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),

  // GitHub Actions Cloud Automation
  probeIngestUrl: (url: string) =>
    request<IngestProbeResult>('/api/actions/probe-url', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  dispatchIngest: (payload: RemoteIngestPayload) =>
    request<{ ok: boolean; message: string }>('/api/actions/dispatch-ingest', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  // --- Acquire (external source resolver on the VPS) ---
  acquireHealth: () =>
    request<{ ok: boolean; domain?: string; tasks?: number }>('/api/acquire/health'),
  acquireSearch: (q: string) =>
    request<AcquireSearchResponse>(`/api/acquire/search?q=${encodeURIComponent(q)}`),
  acquireResolve: (q: string, quality?: string, index?: number) => {
    const params = new URLSearchParams({ q });
    if (quality) params.set('quality', quality);
    if (index !== undefined && index !== null) params.set('index', String(index));
    return request<AcquireResolveResponse>(`/api/acquire/resolve?${params.toString()}`);
  },
  dispatchSubtitles: (payload: SubtitleDispatchPayload) =>
    request<{ ok: boolean; message: string }>('/api/actions/dispatch-subtitles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getWorkflowRuns: (workflow: string) =>
    request<{ ok: boolean; runs: WorkflowRunItem[]; total_count: number }>(
      `/api/actions/runs?workflow=${encodeURIComponent(workflow)}`
    ),
  getIngestProgress: () =>
    request<IngestProgressResponse>('/api/actions/ingest-progress'),
  getRunJobs: (runId: number) =>
    request<{ ok: boolean; jobs: WorkflowJob[] }>(`/api/actions/runs/${runId}/jobs`),
  cancelWorkflowRun: (runId: number) =>
    request<{ ok: boolean; message: string }>(`/api/actions/runs/${runId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getJobLogs: (jobId: number) =>
    request<{ ok: boolean; logs: string }>(`/api/actions/runs/${jobId}/logs`),

  // YouTube Cookies Management
  getCookiesStatus: () => request<CookiesStatusResponse>('/api/cookies/youtube'),
  saveCookies: (cookies: string) =>
    request<CookiesSaveResponse>('/api/cookies/youtube', {
      method: 'POST',
      body: JSON.stringify({ cookies }),
    }),
};

// Movie ids are file paths (contain slashes) — they ride in the URL as a
// multi-segment wildcard (`/api/movies/{*rest}`), so `/` is preserved while
// everything else is percent-encoded. Encoding is REQUIRED for special
// characters: a raw `#` in the id would start a URL fragment and truncate
// the request (`/api/movies/#Home…` → server sees an empty id → "movie not
// found"). The server decodes the wildcard, so the id round-trips intact.
function encodeMovieId(id: string): string {
  return id
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/** Convert a catalog command id ('vidmoly sync') into the /api/run payload. */
function runPayload(
  commandId: string,
  opts: { force?: boolean; target?: string; file_code?: string; url?: string }
): Record<string, unknown> {
  const parts = commandId.split(' ');
  const payload: Record<string, unknown> = {
    command: parts[0],
    force: !!opts.force,
  };
  if (parts[1]) payload.sub = parts[1];
  if (opts.target) payload.target = opts.target;
  if (opts.file_code) payload.file_code = opts.file_code;
  if (opts.url) payload.url = opts.url;
  return payload;
}

