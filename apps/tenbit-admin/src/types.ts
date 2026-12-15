// Types for the admin UI — mirror the CLI manifest + overrides + API shapes.

export interface AudioTrack {
  index: number;
  codec: string;
  language: string;
  channels: number;
  bitrate?: number;
  isDefault: boolean;
}

export interface SubtitleTrack {
  index: number;
  language: string;
  codec: string;
  isDefault: boolean;
  forced: boolean;
}

export interface MovieVersion {
  id: string;
  label: string;
  stream: string;
  resolution: string;
  codec: string;
  bitrate: number;
  fps?: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string;
  fileSize: number;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  badges: string[];
}

export interface Movie {
  id: string;
  title: string;
  year: number;
  duration: number;
  resolution: string;
  codec: string;
  bitrate: number;
  fps: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string;
  fileSize: number;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  stream: string;
  trailer?: string;
  poster?: string;
  backdrop?: string;
  tmdbId?: number;
  overview?: string;
  genres?: string[];
  rating?: number;
  tmdbPosterUrl?: string;
  tmdbBackdropUrl?: string;
  contentRating?: string;
  badges: string[];
  versions: MovieVersion[];
}

export interface VersionOverride {
  label?: string;
  hidden?: boolean;
}

export interface MovieOverride {
  title?: string;
  year?: number;
  tmdbId?: number;
  overview?: string;
  genres?: string[];
  rating?: number;
  poster?: string;
  backdrop?: string;
  badges?: string[];
  trailer?: string;
  contentRating?: string;
  hidden?: boolean;
  noMerge?: boolean;
  versions?: Record<string, VersionOverride>;
}

export interface ShowOverride {
  title?: string;
  firstAirYear?: number;
  tmdbId?: number;
  overview?: string;
  genres?: string[];
  rating?: number;
  poster?: string;
  backdrop?: string;
  badges?: string[];
  trailer?: string;
  contentRating?: string;
  hidden?: boolean;
}

export interface MovieView {
  // flattened Movie
  id: string;
  title: string;
  year: number;
  duration: number;
  resolution: string;
  codec: string;
  bitrate: number;
  fps: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string;
  fileSize: number;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  stream: string;
  trailer?: string;
  poster?: string;
  backdrop?: string;
  tmdbId?: number;
  overview?: string;
  genres?: string[];
  rating?: number;
  tmdbPosterUrl?: string;
  tmdbBackdropUrl?: string;
  contentRating?: string;
  badges: string[];
  versions: MovieVersion[];
  overridden: boolean;
  hidden: boolean;
  /** Whether this movie is flagged no-merge (split) via the override. */
  noMerge?: boolean;
}

export interface MoviesResponse {
  movies: MovieView[];
  manifest_generated_at?: string;
}

export interface LogLine {
  seq: number;
  ts: string;
  text: string;
}

export interface CommandArgSpec {
  key: string;
  label: string;
  placeholder: string;
  required?: boolean;
}

export interface CommandSpec {
  id: string;
  label: string;
  description: string;
  group: string;
  why: string;
  effects: string;
  cost: string;
  force?: boolean;
  confirm?: boolean;
  args: CommandArgSpec[];
}

export interface LogResponse {
  lines: LogLine[];
  next: number;
}

export interface SyncState {
  running: boolean;
  command?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  last_ok?: boolean | null;
}

export interface StatusResponse {
  version: string;
  auth_required: boolean;
  google_auth: boolean;
  authed: boolean;
  hf_token_set?: boolean;
  hf_bucket?: string;
  tmdb_configured?: boolean;
  ffprobe_present?: boolean;
  ui_built: boolean;
  manifest?: {
    generated_at: string;
    total_movies: number;
    total_shows?: number;
    total_episodes?: number;
    total_size: number;
  } | null;
  sync?: SyncState;
  overrides_count?: number;
}

export interface TmdbSearchHit {
  id: number;
  title: string;
  year?: number | null;
  overview: string;
  poster?: string | null;
  rating?: number | null;
}

export interface TrailerStatus {
  id: string;
  title: string;
  current?: string | null;
  expected: string;
}

export interface TrailersResponse {
  movies: TrailerStatus[];
  available: string[];
  overrides: Record<string, string | null>;
}

export interface VidmolyEntry {
  file_code: string;
  embed_url: string;
  status: 'uploading' | 'processing' | 'ready' | 'failed' | string;
  canplay: boolean;
}

export interface VidmolyVersion {
  id: string;
  label: string;
  resolution: string;
  stream: string;
  fileSize?: number;
  vidmoly?: VidmolyEntry | null;
}

export interface VidmolyMovie {
  id: string;
  title: string;
  year: number;
  fileSize?: number;
  poster?: string | null;
  backdrop?: string | null;
  tmdbPosterUrl?: string | null;
  tmdbBackdropUrl?: string | null;
  versions: VidmolyVersion[];
}

export type EncodeEntry = VidmolyEntry;
export type EncodeVersion = VidmolyVersion;
export type EncodeMovie = VidmolyMovie;
export type EncodeEpisode = VidmolyEpisode;
export type EncodeSeason = VidmolySeason;
export type EncodeShow = VidmolyShow;
export type EncodeOverview = VidmolyOverview;
export type EncodeSummary = VidmolySummary;
export type EncodeActionResponse = VidmolyActionResponse;
export type EncodeBulkUploadResponse = VidmolyBulkUploadResponse;

export interface VidmolyAccount {
  login: string;
  email: string;
  storage_used: number;
  storage_left: number;
  files: number;
  /** True when storage_used is our own estimate from library source sizes. */
  storage_estimated?: boolean;
}

export interface VidmolyQuota {
  limit: number;
  used_today: number;
  remaining_today: number;
  date: string;
  exhausted: boolean;
  /** True when the recorded reading is from a previous day — vidmoly only
   *  reports real counters in 429 responses, so between daily resets the
   *  numbers can be stale. When stale, `exhausted` is meaningless. */
  stale?: boolean;
}

export interface VidmolyEpisode {
  id: string;
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  stream: string;
  resolution: string;
  fileSize: number;
  vidmoly?: VidmolyEntry | null;
  versions: VidmolyVersion[];
}

export interface VidmolySeason {
  seasonNumber: number;
  episodes: VidmolyEpisode[];
}

export interface VidmolyShow {
  id: string;
  title: string;
  firstAirYear: number;
  poster?: string | null;
  backdrop?: string | null;
  tmdbPosterUrl?: string | null;
  tmdbBackdropUrl?: string | null;
  seasons: VidmolySeason[];
}

export interface VidmolyOverview {
  account: VidmolyAccount | null;
  movies: VidmolyMovie[];
  shows?: VidmolyShow[];
  updated_at?: string | null;
  quota?: VidmolyQuota | null;
  configured: boolean;
}

export interface VidmolySummary {
  configured: boolean;
  total: number;
  ready: number;
  uploading: number;
  processing: number;
  failed: number;
  storage_used: number;
  storage_left: number;
  quota_remaining: number;
  quota_date: string;
  quota_exhausted: boolean;
  updated_at?: string | null;
}

export interface VidmolyActionResponse {
  ok: boolean;
  movieId?: string;
  stream?: string;
  file_code?: string;
  removed?: boolean;
  linked?: number;
  became_ready?: number;
  pruned?: number;
  marked_failed?: number;
  error?: string;
}

export interface VidmolyBulkUploadResponse {
  ok: boolean;
  queued: number;
  failed: number;
  total: number;
  message?: string;
  error?: string;
  results?: Array<{
    title: string;
    stream: string;
    file_code?: string;
    error?: string;
    status: string;
  }>;
}

export interface AnalyzeResult {
  filename: string;
  title: string;
  year?: number | null;
  resolution: string;
  width: number;
  height: number;
  codec: string;
  hdr: string;
  bit_depth?: number | null;
  audio: string;
  audio_channels?: number | null;
  source: string;
  container: string;
  size_bytes?: number | null;
  size_label?: string | null;
  duration_secs?: number | null;
  bitrate_mbps?: number | null;
  bitrate_label?: string | null;
  quality_grade: string;
  quality_score: number;
  badges: string[];
  confidence: number;
  ai_used: boolean;
  ai_notes?: string | null;
}

export interface TvEpisode {
  id: string;
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  overview?: string;
  airDate?: string;
  stillPath?: string;
  tmdbStillUrl?: string;
  rating?: number;
  duration: number;
  resolution: string;
  codec: string;
  bitrate: number;
  fps: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string;
  fileSize: number;
  stream: string;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  badges: string[];
  versions: EpisodeVersion[];
}

export interface EpisodeVersion {
  id: string;
  label: string;
  stream: string;
  resolution: string;
  codec: string;
  bitrate: number;
  fps?: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string;
  fileSize: number;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  badges: string[];
}

export interface TvSeason {
  seasonNumber: number;
  title?: string;
  overview?: string;
  poster?: string;
  tmdbPosterUrl?: string;
  episodes: TvEpisode[];
}

export interface TvShow {
  id: string;
  title: string;
  firstAirYear: number;
  overview?: string;
  poster?: string;
  backdrop?: string;
  tmdbId?: number;
  genres?: string[];
  rating?: number;
  tmdbPosterUrl?: string;
  tmdbBackdropUrl?: string;
  contentRating?: string;
  badges: string[];
  trailer?: string;
  seasons: TvSeason[];
}

export interface TvShowView {
  id: string;
  title: string;
  firstAirYear: number;
  overview?: string;
  poster?: string;
  backdrop?: string;
  tmdbId?: number;
  genres?: string[];
  rating?: number;
  tmdbPosterUrl?: string;
  tmdbBackdropUrl?: string;
  contentRating?: string;
  badges: string[];
  trailer?: string;
  seasons: TvSeason[];
  overridden: boolean;
  hidden: boolean;
}

export interface SubtitleTrackDetail {
  language_raw: string;
  language_clean: string;
  hf_path: string;
  vidara_url: string;
  file_size: number;
  synced_at: string;
}

export interface SubtitleLanguageStat {
  language: string;
  count: number;
}

export interface SubtitleStats {
  total_streams_probed: number;
  streams_with_subtitles: number;
  total_hf_tracks: number;
  total_bytes: number;
  last_updated?: string;
  top_languages: SubtitleLanguageStat[];
}

export interface SubtitleStreamItem {
  stream: string;
  title: string;
  media_type: 'movie' | 'show';
  resolution: string;
  file_size: number;
  vidara_file_code?: string;
  vidara_ready?: boolean;
  tracks_count: number;
  languages: string[];
  tracks: SubtitleTrackDetail[];
  updated_at?: string;
}

export interface SubtitleSyncProgress {
  running: boolean;
  current: number;
  total: number;
  current_stream?: string;
  message: string;
  error?: string;
  started_at?: string;
  finished_at?: string;
  synced_tracks: number;
}

export interface SubtitlesOverview {
  stats: SubtitleStats;
  streams: SubtitleStreamItem[];
  progress: SubtitleSyncProgress;
}

export interface WorkflowRunItem {
  id: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion: 'success' | 'failure' | 'cancelled' | null | string;
  html_url: string;
  created_at: string;
  updated_at: string;
  run_started_at?: string;
  display_title?: string;
  run_number?: number;
  event?: string;
  actor?: { login: string };
}

export interface RemoteIngestPayload {
  url: string;
  target_folder: string;
  custom_filename?: string;
  extract_archives?: boolean;
  resync_vps?: boolean;
  runner_type?: string;
}

// --- Acquire (external source resolver) -----------------------------------

export interface AcquireImdbInfo {
  title: string;
  year?: number;
  [key: string]: unknown;
}

export interface AcquireMatch {
  title: string;
  url: string;
  score: number;
}

export interface AcquireLink {
  name: string;
  url: string;
}

export interface AcquireQuality {
  label: string;
  server: string;
  resolved_via: string;
  size_bytes?: number | null;
  links: AcquireLink[];
  best?: AcquireLink | null;
}

export interface AcquireSearchResponse {
  query: string;
  imdb?: AcquireImdbInfo | null;
  domain?: string;
  matches: AcquireMatch[];
  error?: string;
}

export interface AcquireResolveResponse {
  query: string;
  quality?: string | null;
  resolved_at?: number;
  domain?: string;
  imdb?: AcquireImdbInfo | null;
  matches?: AcquireMatch[];
  match?: AcquireMatch;
  title?: string;
  url?: string;
  fallback?: string;
  qualities?: AcquireQuality[];
  error?: string;
}

export interface IngestProbeResult {
  ok: boolean;
  url: string;
  filename: string;
  file_size?: number;
  formatted_size?: string;
  content_type?: string;
  clean_title?: string;
  year?: number;
  season?: number;
  episode?: number;
  is_archive: boolean;
  suggested_folder?: string;
  error?: string;
}

export interface SubtitleDispatchPayload {
  stream?: string;
  limit?: number;
  force?: boolean;
}

export interface CookiesStatusResponse {
  present: boolean;
  path: string | null;
  cookie_count: number;
  byte_size: number;
  updated_at: string | null;
}

export interface CookiesSaveResponse {
  ok: boolean;
  message: string;
  path: string;
  cookie_count: number;
  byte_size: number;
  updated_at: string;
}

export interface WorkflowJobStep {
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion: 'success' | 'failure' | 'skipped' | 'cancelled' | null | string;
  number: number;
  started_at: string | null;
  completed_at: string | null;
}

export interface WorkflowJob {
  id: number;
  run_id: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion: 'success' | 'failure' | 'cancelled' | null | string;
  started_at: string | null;
  completed_at: string | null;
  steps: WorkflowJobStep[];
  runner_name?: string;
  html_url?: string;
}

export interface LiveRunnerProgress {
  active: boolean;
  phase: 'starting' | 'downloading' | 'unpacking' | 'extracting' | 'uploading' | 'extracting_subtitles' | 'ingesting' | 'completed' | 'failed' | string;
  item_idx: number;
  total_items: number;
  target_folder?: string;
  current_file?: string;
  file_idx?: number;
  total_files?: number;
  percent?: number;
  speed?: string;
  eta?: string;
  detail?: string;
  recent_logs?: string[];
  updated_at?: string;
}

export interface IngestProgressResponse {
  ok: boolean;
  has_active_run: boolean;
  latest_run: WorkflowRunItem | null;
  active_job: WorkflowJob | null;
  live_runner: LiveRunnerProgress | null;
  recent_runs: WorkflowRunItem[];
  github_configured: boolean;
}

