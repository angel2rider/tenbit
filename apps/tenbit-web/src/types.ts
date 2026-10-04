// Movie types for the web frontend
// These mirror the types from the manifest

export interface VidmolyInfo {
  file_code: string;
  embed_url: string;
  status: 'uploading' | 'processing' | 'ready' | string;
  canplay: boolean;
}

export type ByseInfo = VidmolyInfo;
export type VidaraInfo = VidmolyInfo;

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
  contentRating?: string;
  tmdbPosterUrl?: string;
  tmdbBackdropUrl?: string;
  defaultVersionId?: string;
  badges: string[];
  versions: MovieVersion[];
  vidmoly?: VidmolyInfo | null;
  byse?: ByseInfo | null;
  vidara?: VidaraInfo | null;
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
  vidmoly?: VidmolyInfo | null;
  byse?: ByseInfo | null;
  vidara?: VidaraInfo | null;
}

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
  vttUrl?: string;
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
  contentRating?: string;
  tmdbPosterUrl?: string;
  tmdbBackdropUrl?: string;
  badges: string[];
  trailer?: string;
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
  vidmoly?: VidmolyInfo | null;
  byse?: ByseInfo | null;
  vidara?: VidaraInfo | null;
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
  vidmoly?: VidmolyInfo | null;
  byse?: ByseInfo | null;
  vidara?: VidaraInfo | null;
}
