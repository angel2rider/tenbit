// ============================================================
// Tenbit Shared Types
// Used by both CLI (manifest generation) and Web (manifest consumption)
// ============================================================

export interface Movie {
  id: string;
  title: string;
  year: number;
  duration: number; // seconds
  resolution: string; // e.g. "3840x2160"
  codec: string; // e.g. "HEVC", "AV1", "H264"
  bitrate: number; // kbps
  fps: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string; // e.g. "mkv", "mp4"
  fileSize: number; // bytes
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];

  // Paths (relative to bucket root)
  stream: string; // e.g. "movies/interstellar/movie.mkv"
  poster?: string; // e.g. "movies/interstellar/poster.jpg"
  backdrop?: string; // e.g. "movies/interstellar/backdrop.jpg"

  // TMDb metadata (optional)
  tmdbId?: number;
  overview?: string;
  genres?: string[];
  rating?: number; // TMDb vote_average
  tmdbPosterUrl?: string; // Original TMDb poster URL (if not downloaded)
  tmdbBackdropUrl?: string; // Original TMDb backdrop URL (if not downloaded)

  // Technical badges
  badges: TechnicalBadge[];

  // Multiple versions support
  versions: MovieVersion[];
}

export interface MovieVersion {
  id: string; // e.g. "1080p", "4k"
  label: string; // e.g. "1080p SDR", "4K HDR"
  stream: string; // path to the file
  resolution: string;
  codec: string;
  bitrate: number;
  hdr: boolean;
  dolbyVision: boolean;
  container: string;
  fileSize: number;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  badges: TechnicalBadge[];
}

export interface AudioTrack {
  index: number;
  codec: string; // e.g. "EAC3", "DTS-HD MA", "TrueHD", "AAC"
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
  vttUrl?: string; // Optional path to extracted VTT subtitle sidecar
}

export type TechnicalBadge =
  | "HDR10"
  | "Dolby Vision"
  | "HEVC"
  | "AV1"
  | "H264"
  | "Atmos"
  | "DTS-HD"
  | "TrueHD"
  | "Lossless"
  | "4K"
  | "1080p"
  | "720p";

export interface TvShow {
  id: string; // unique slug / path e.g. "breaking-bad"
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
  badges: TechnicalBadge[];
  seasons: TvSeason[];
}

export interface TvSeason {
  seasonNumber: number;
  title?: string;
  overview?: string;
  poster?: string;
  tmdbPosterUrl?: string;
  episodes: TvEpisode[];
}

export interface TvEpisode {
  id: string; // unique episode id or path e.g. "breaking-bad-s01e01"
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  overview?: string;
  airDate?: string;
  stillPath?: string;
  tmdbStillUrl?: string;
  rating?: number;
  duration: number; // seconds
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
  badges: TechnicalBadge[];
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
  badges: TechnicalBadge[];
}

export interface Manifest {
  version: number;
  generatedAt: string;
  totalMovies: number;
  totalShows?: number;
  totalEpisodes?: number;
  totalSize: number; // bytes
  movies: Movie[];
  shows?: TvShow[];
}

// ============================================================
// API Types (used by CF Worker)
// ============================================================

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface MovieListResponse {
  movies: Movie[];
  total: number;
}

export interface MovieDetailResponse {
  movie: Movie;
}

export interface TvShowListResponse {
  shows: TvShow[];
  total: number;
}

export interface TvShowDetailResponse {
  show: TvShow;
}

// ============================================================
// HF Hub API Types
// ============================================================

export interface HfRepoResponse {
  id: string;
  modelId: string | null;
  siblings: HfFileEntry[];
  // ... other fields we don't need
}

export interface HfFileEntry {
  rfilename: string;
  size?: number;
  lfs?: {
    size: number;
    sha256: string;
    pointerSize: number;
  };
}

// ============================================================
// TMDb API Types
// ============================================================

export interface TmdbSearchResult {
  id: number;
  title: string;
  original_title: string;
  overview: string;
  release_date: string;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number;
  genre_ids: number[];
}

export interface TmdbMovieDetails {
  id: number;
  title: string;
  original_title: string;
  overview: string;
  release_date: string;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number;
  genres: { id: number; name: string }[];
  runtime: number | null;
  tagline: string;
  status: string;
}

export interface TmdbConfiguration {
  images: {
    base_url: string;
    secure_base_url: string;
    backdrop_sizes: string[];
    poster_sizes: string[];
    still_sizes: string[];
  };
}
