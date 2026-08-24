import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';
import { motion, LayoutGroup } from 'framer-motion';
import {
  fetchMovie,
  fetchSignedStreamUrl,
  getDirectStreamUrl,
  getPosterUrl,
  getBackdropUrl,
  getTmdbBackdropUrl,
  getTmdbPosterUrl,
  getTrailerUrl,
  resolveTrailerUrl,
  slugifyTitle,
} from '../lib/api';
import { formatDuration, formatFileSize, formatBitrate } from '../lib/storage';
import type { Movie, MovieVersion } from '../types';
import Badge from '../components/Badge';
import { FeaturedFilmSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { fadePageVariants, fadeUp, staggerContainer, CINEMATIC_EASE } from '../lib/motion';
import WebPlayer from '../components/WebPlayer';
import PlaybackSuitabilityCard from '../components/PlaybackSuitabilityCard';

function resolutionLabel(res: string | undefined): string {
  if (!res) return '';
  const parts = res.split('x');
  const w = parseInt(parts[0] || '0');
  const h = parseInt(parts[1] || '0');
  // Width-first, matching the CLI: movie aspect ratios make height unreliable
  // (1920x1038 is a 1080p master, 3840x1608 is 4K).
  if (w >= 3840 || h >= 2160) return '4K';
  if (w >= 2560 || h >= 1440) return '1440p';
  if (w >= 1920 || h >= 1080) return '1080p';
  if (w >= 1280 || h >= 720) return '720p';
  return 'SD';
}

interface DisplaySpecs {
  resolution: string;
  resolutionLabel: string;
  codec: string;
  container: string;
  hdr: boolean;
  dolbyVision: boolean;
  bitrate: number;
  fileSize: number;
  audioTracks: Movie['audioTracks'];
  subtitleTracks: Movie['subtitleTracks'];
  badges: string[];
}

function buildSpecs(v: MovieVersion | null | undefined, movie: Movie): DisplaySpecs {
  if (v) {
    return {
      resolution: v.resolution,
      resolutionLabel: resolutionLabel(v.resolution),
      codec: v.codec,
      container: v.container,
      hdr: v.hdr,
      dolbyVision: v.dolbyVision,
      bitrate: v.bitrate,
      fileSize: v.fileSize,
      audioTracks: v.audioTracks,
      subtitleTracks: v.subtitleTracks,
      badges: v.badges,
    };
  }
  return {
    resolution: movie.resolution,
    resolutionLabel: resolutionLabel(movie.resolution),
    codec: movie.codec,
    container: movie.container,
    hdr: movie.hdr,
    dolbyVision: movie.dolbyVision,
    bitrate: movie.bitrate,
    fileSize: movie.fileSize,
    audioTracks: movie.audioTracks,
    subtitleTracks: movie.subtitleTracks,
    badges: movie.badges,
  };
}

// Spec card visual indicator config
function specIndicator(value: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.round((value / max) * 100));
}

// Audio codec icon helper
function audioIcon(codec: string): string {
  const c = codec.toLowerCase();
  if (c.includes('truehd') || c.includes('mlp')) return '🔊';
  if (c.includes('dts') || c.includes('dca')) return '🔉';
  if (c.includes('eac3') || c.includes('ac3')) return '🎵';
  if (c.includes('aac')) return '🎶';
  if (c.includes('opus') || c.includes('vorbis')) return '🎼';
  if (c.includes('flac') || c.includes('pcm')) return '💿';
  if (c.includes('mp3')) return '📻';
  return '🔊';
}

export default function MovieDetail() {
  const { id } = useParams<{ id: string }>();
  const [movie, setMovie] = useState<Movie | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [trailerFailed, setTrailerFailed] = useState(false);
  const [trailerMuted, setTrailerMuted] = useState(true);
  const [trailerLoaded, setTrailerLoaded] = useState(false);
  const [trailerUrl, setTrailerUrl] = useState<string | null>(null);
  const [trailerNonce, setTrailerNonce] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [showWebPlayer, setShowWebPlayer] = useState(false);
  // Signed /api/dl URL for the current movie+version (copy/open/playlist).
  // Falls back to the legacy movie-ID URL when signing is disabled.
  const [signedStreamUrl, setSignedStreamUrl] = useState<string | null>(null);
  const trailerRef = useRef<HTMLVideoElement>(null);
  const userToggledRef = useRef(false);
  const currentTrailerRef = useRef<string | null>(null);
  const currentAuthRef = useRef(false);

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  // Auto-unmute the trailer on the first user gesture anywhere on the page —
  // but never steal the sound button's own click. Browsers only allow unmuted
  // playback after a user gesture, so this is the reliable way to "auto"
  // unmute. A manual toggle always wins (userToggledRef).
  useEffect(() => {
    const autoUnmute = (e: Event) => {
      const target = e.target as Element | null;
      if (target && target.closest && target.closest('[data-sound-toggle]')) return;
      if (userToggledRef.current || showWebPlayer) return;
      setTrailerMuted(false);
    };
    document.addEventListener('click', autoUnmute, { once: true });
    document.addEventListener('touchstart', autoUnmute, { once: true });
    return () => {
      document.removeEventListener('click', autoUnmute);
      document.removeEventListener('touchstart', autoUnmute);
    };
  }, [showWebPlayer]);

  // Playback fallback: if autoplay was blocked, start playback on the first
  // interaction — without touching the sound state (the button is the only
  // control for that).
  useEffect(() => {
    const resume = () => {
      const video = trailerRef.current;
      if (video && video.paused && !showWebPlayer) {
        video.play().catch(() => {});
      }
    };
    document.addEventListener('click', resume, { once: true });
    document.addEventListener('touchstart', resume, { once: true });
    return () => {
      document.removeEventListener('click', resume);
      document.removeEventListener('touchstart', resume);
    };
  }, [showWebPlayer]);

  // Sync the muted property directly on the DOM element (more reliable than
  // the HTML attribute, which only maps to defaultMuted). Also re-applies it
  // whenever the video remounts (trailer change) and resumes playback when the
  // user unmutes — which is always a click, so it's allowed by autoplay rules.
  useEffect(() => {
    const video = trailerRef.current;
    if (!video) return;
    if (showWebPlayer) {
      video.pause();
      video.muted = true;
      return;
    }
    video.muted = trailerMuted;
    if (!trailerMuted && video.paused) {
      video.play().catch(() => {});
    }
  }, [trailerMuted, trailerUrl, trailerNonce, showWebPlayer]);

  // Details pages always use the consistent gold/black archive theme
  useEffect(() => {
    resetTheme();
  }, []);

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    fetchMovie(id)
      .then((m) => {
        setMovie(m);
        if (m.versions && m.versions.length > 0) {
          const first = m.versions[0];
          if (first) setSelectedVersionId(first.id);
        }
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [id]);

  // Resolve the signed stream URL whenever the movie or selected version
  // changes (and on each live refresh, so a renamed/re-matched version's path
  // stays current). While signing is disabled the worker returns the plain
  // URL, so this is a no-op behavior change.
  useEffect(() => {
    if (!movie?.id) return;
    let cancelled = false;
    fetchSignedStreamUrl(movie.id, selectedVersionId).then((url) => {
      if (!cancelled && url) setSignedStreamUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [movie?.id, selectedVersionId, refreshTick]);

  // Live refresh: keep this page in sync with admin edits / syncs while it's
  // open — metadata and trailer changes appear without a manual reload.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    const refresh = () => {
      fetchMovie(id)
        .then((m) => {
          if (cancelled) return;
          setMovie(m);
          setRefreshTick((t) => t + 1);
        })
        .catch(() => {});
    };
    const interval = window.setInterval(refresh, 15_000);
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [id]);

  // Resolve the trailer URL live — the worker checks both the freshest
  // manifest and the live bucket listing, so a just-assigned or just-uploaded
  // trailer appears without a reload. Retries briefly while nothing is found
  // (KV propagation / upload in flight), then gives up until the next refresh.
  useEffect(() => {
    if (!movie) return;
    let cancelled = false;
    let timer: number | null = null;
    let attempts = 0;
    const MAX_ATTEMPTS = 8;
    const RETRY_MS = 4000;

    const attempt = () => {
      if (cancelled) return;
      resolveTrailerUrl(movie)
        .then((result) => {
          if (cancelled) return;
          if (currentTrailerRef.current === result.url) {
            // Same URL as before. If it just became authoritative (the file
            // appeared in the bucket), remount the video so it re-requests.
            // Otherwise keep retrying briefly for a real resolution.
            const becameAuthoritative = result.authoritative && !currentAuthRef.current;
            currentAuthRef.current = result.authoritative;
            if (becameAuthoritative) {
              setTrailerNonce((n) => n + 1);
              setTrailerFailed(false);
              setTrailerLoaded(false);
            } else if (!result.authoritative && attempts < MAX_ATTEMPTS) {
              attempts += 1;
              timer = window.setTimeout(attempt, RETRY_MS);
            }
            return;
          }
          currentTrailerRef.current = result.url;
          currentAuthRef.current = result.authoritative;
          setTrailerUrl(result.url);
          setTrailerNonce((n) => n + 1);
          setTrailerFailed(false);
          setTrailerLoaded(false);
        })
        .catch(() => {
          if (attempts < MAX_ATTEMPTS) {
            attempts += 1;
            timer = window.setTimeout(attempt, RETRY_MS);
          }
        });
    };
    attempt();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [movie?.id, movie?.trailer, refreshTick]);

  useEffect(() => {
    if (trailerRef.current) {
      if (showWebPlayer) {
        trailerRef.current.pause();
        trailerRef.current.muted = true;
      } else if (!trailerFailed) {
        trailerRef.current.muted = trailerMuted;
        trailerRef.current.play().catch(() => {});
      }
    }
  }, [showWebPlayer, trailerFailed, trailerMuted]);

  const selectedVersion: MovieVersion | null = movie && selectedVersionId
    ? movie.versions.find(v => v.id === selectedVersionId) ?? movie.versions[0] ?? null
    : null;

  const isDefaultVersion = (movie && selectedVersionId === movie.versions[0]?.id) || !selectedVersionId;

  // Direct stream URL for desktop players. Signed URL when available (scoped
  // to exactly this file, expires after 24h); legacy movie-ID form (with
  // ?version= for non-default versions) as the fallback.
  const legacyPath = getDirectStreamUrl(movie?.id ?? '');
  const launcherPath = signedStreamUrl
    ?? (!isDefaultVersion && selectedVersionId
      ? `${legacyPath}?version=${encodeURIComponent(selectedVersionId)}`
      : legacyPath);
  const launcherStreamUrl = `${window.location.origin}${launcherPath}`;

  const handleToggleSound = () => {
    // The user explicitly chose — stop auto-unmute from overriding this.
    userToggledRef.current = true;
    const next = !trailerMuted;
    setTrailerMuted(next);
    const video = trailerRef.current;
    if (video) {
      video.muted = next;
      if (!next && video.paused) {
        video.play().catch(() => {});
      }
    }
  };

  const handleCopyStreamUrl = () => {
    navigator.clipboard.writeText(launcherStreamUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Download a tiny playlist file the user opens in VLC/MPV. This is the
  // reliable path when a player doesn't register a deep-link URL scheme
  // (VLC and MPV register none on macOS; VLC only registers vlc:// on Windows).
  const downloadPlaylist = (streamUrl: string) => {
    const title = movie?.title ?? 'stream';
    const blob = new Blob([`#EXTM3U\n#EXTINF:-1,${title}\n${streamUrl}`], { type: 'application/vnd.apple.mpegurl' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `${slugifyTitle(title)}.m3u8`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 500);
  };


  if (loading) {
    return (
      <motion.div
        variants={fadePageVariants}
        initial="initial"
        animate="animate"
        exit="exit"
        className="min-h-screen"
      >
        <FeaturedFilmSkeleton />
      </motion.div>
    );
  }

  if (error || !movie) {
    return (
      <motion.div
        variants={fadePageVariants}
        initial="initial"
        animate="animate"
        exit="exit"
        className="min-h-screen"
      >
      <div className="min-h-[80vh] flex items-center justify-center">
        <div className="text-center">
          <div className="text-6xl mb-4 opacity-20">🎬</div>
          <h2 className="text-2xl font-bold text-[color:var(--theme-text)] mb-2">Not in your archive</h2>
          <p style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)' }}>{error || 'This film is not in your collection.'}</p>
          <Link to="/" className="mt-6 inline-flex items-center gap-2 px-6 py-3 rounded-2xl font-medium transition-all duration-300"
            style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)', color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)' }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 10%, transparent)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)'; }}>
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
            Back to Archive
          </Link>
        </div>
      </div>
      </motion.div>
    );
  }

  const specs = buildSpecs(selectedVersion, movie);
  const backdropUrl = movie.backdrop ? getBackdropUrl(movie.backdrop) : movie.tmdbBackdropUrl ? getTmdbBackdropUrl(movie.tmdbBackdropUrl) : null;
  const posterUrl = movie.poster ? getPosterUrl(movie.poster) : movie.tmdbPosterUrl ? getTmdbPosterUrl(movie.tmdbPosterUrl) : null;

  const uniqueAudioCodecs = specs.audioTracks.map(t => t.codec).filter((c, i, a) => a.indexOf(c) === i);

  // Max bitrate for visual indicators (100 Mbps ceiling)
  const maxBitrateMbps = 100;
  const bitrateMbps = specs.bitrate / 1_000_000;
  const bitratePct = specIndicator(bitrateMbps, maxBitrateMbps);
  // Resolution width for visual indicator
  const resParts = specs.resolution.split('x');
  const resWidth = parseInt(resParts[0] || '0');
  const resPct = specIndicator(resWidth, 7680); // 8K as ceiling

  return (
    <motion.div
      variants={fadePageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      className="min-h-screen"
    >
      {/* === FIXED CINEMATIC TRAILER BACKGROUND — stays put while content scrolls over it === */}
      <div className="fixed inset-0 z-0 overflow-hidden pointer-events-none details-backdrop">
        <div className="absolute inset-0">
          {/* Trailer video with fade-in (shows backdrop poster as placeholder) */}
          {!trailerFailed && !showWebPlayer && (
            <motion.div
              className="w-full h-full"
              initial={{ opacity: 0 }}
              animate={{ opacity: trailerLoaded ? 1 : 0 }}
              transition={{ duration: 1.2, ease: CINEMATIC_EASE }}
            >
              <video
                key={`${trailerUrl ?? getTrailerUrl(movie)}|${trailerNonce}`}
                ref={trailerRef}
                muted={trailerMuted}
                loop
                playsInline
                poster={backdropUrl || undefined}
                className="w-full h-full object-cover"
                onError={() => setTrailerFailed(true)}
                onLoadedData={() => setTrailerLoaded(true)}
                onCanPlay={(e) => {
                  const video = e.currentTarget;
                  if (showWebPlayer) {
                    video.pause();
                    video.muted = true;
                    return;
                  }
                  video.muted = trailerMuted;
                  const attempt = () => {
                    const p = video.play();
                    if (p) {
                      p.catch(() => {
                        video.muted = true;
                        video.play().catch(() => {});
                      });
                    }
                  };
                  attempt();
                }}
              >
                <source src={trailerUrl ?? getTrailerUrl(movie)} type="video/mp4" />
              </video>
            </motion.div>
          )}

          {/* Fallback: backdrop image if trailer unavailable or player active */}
          {(trailerFailed || showWebPlayer || !backdropUrl) && backdropUrl && (
            <motion.img
              initial={{ scale: 1.15 }}
              animate={{ scale: 1 }}
              transition={{ duration: 2.5, ease: CINEMATIC_EASE }}
              src={backdropUrl}
              alt={movie.title}
              className="w-full h-full object-cover"
            />
          )}

          {/* Pure color fallback if no backdrop either */}
          {trailerFailed && !backdropUrl && (
            <div className="w-full h-full" style={{ background: 'linear-gradient(135deg, var(--theme-surface, #161311), var(--theme-bg, #0c0a09))' }} />
          )}
        </div>

        {/* Legibility overlays — bottom fades to solid theme bg so scrolling content stays readable */}
        <div className="absolute inset-0 detail-video-shade" />
        <div className="absolute inset-0 hero-gradient-side" />
        <div className="hero-ambient" />
        {/* Film frame edge effect (light mode gets a warm faint frame via CSS) */}
        <div className="absolute inset-0 details-film-frame" />
      </div>

      {/* Mute/Unmute toggle — cinema-style, floats above the content */}
      {!trailerFailed && !showWebPlayer && (
        <button
          data-sound-toggle
          onClick={handleToggleSound}
          className="fixed bottom-6 right-6 z-40 flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-all duration-300"
            style={{
              backgroundColor: 'rgba(0,0,0,0.4)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)',
              border: '1px solid rgba(255,255,255,0.06)',
              color: 'rgba(255,255,255,0.5)',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'rgba(0,0,0,0.55)'; e.currentTarget.style.color = 'rgba(255,255,255,0.7)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'rgba(0,0,0,0.4)'; e.currentTarget.style.color = 'rgba(255,255,255,0.5)'; }}
          >
            {trailerMuted ? (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
              </svg>
            ) : (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15.536 8.464a5 5 0 010 7.072" />
              </svg>
            )}
            <span className="text-[10px] tracking-wider">{trailerMuted ? 'Sound Off' : 'Sound On'}</span>
          </button>
        )}

      {/* === CONTENT — scrolls over the fixed trailer === */}
      <div className="relative z-10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-20 sm:pt-24">
          {/* Breadcrumb Navigation */}
          <motion.div
            initial={{ opacity: 0, x: -10 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.4 }}
            className="mb-6"
          >
            <Link
              to="/"
              className="inline-flex items-center gap-2 text-xs font-mono uppercase tracking-widest transition-all duration-300 group"
              style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' }}
              onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--theme-accent, #c8945c)')}
              onMouseLeave={(e) =>
                (e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)')
              }
            >
              <svg
                className="w-4 h-4 transition-transform duration-300 group-hover:-translate-x-1"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
              </svg>
              <span>Library</span>
            </Link>
          </motion.div>

          <motion.div
            variants={staggerContainer(0.06, 0.15)}
            initial="initial"
            animate="animate"
            className="flex flex-col md:flex-row gap-8 md:gap-12"
          >
          {/* === POSTER with floating depth === */}
          <motion.div
            variants={fadeUp}
            className="flex-shrink-0 mx-auto md:mx-0"
            whileHover={{ y: -6 }}
            transition={{ duration: 0.4, ease: CINEMATIC_EASE }}
          >
            <div className="relative group">
              <div className="w-48 sm:w-60 md:w-72 aspect-[2/3] rounded-2xl overflow-hidden shadow-2xl will-change-transform"
                style={{
                  boxShadow: '0 20px 60px rgba(0,0,0,0.6), 0 0 0 1px color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent), 0 0 30px rgba(200,148,92,0.05)',
                  transform: 'perspective(1000px) rotateY(0deg)',
                  transition: 'transform 0.5s ease, box-shadow 0.5s ease',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.transform = 'perspective(1000px) rotateY(-2deg)';
                  e.currentTarget.style.boxShadow = '0 25px 80px rgba(0,0,0,0.7), 0 0 0 1px rgba(200,148,92,0.2), 0 0 40px rgba(200,148,92,0.1)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.transform = 'perspective(1000px) rotateY(0deg)';
                  e.currentTarget.style.boxShadow = '0 20px 60px rgba(0,0,0,0.6), 0 0 0 1px color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent), 0 0 30px rgba(200,148,92,0.05)';
                }}
              >
                {posterUrl ? (
                  <img src={posterUrl} alt={movie.title} className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center" style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}>
                    <span className="text-6xl opacity-15">🎬</span>
                  </div>
                )}
                {/* Poster glass reflection */}
                <div className="absolute inset-0 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-500"
                  style={{
                    background: 'radial-gradient(ellipse 120% 80% at 30% 20%, rgba(255,255,255,0.06) 0%, transparent 60%)',
                  }}
                />
              </div>
            </div>
          </motion.div>

          {/* === INFO SECTION === */}
          <motion.div variants={fadeUp} className="flex-1 min-w-0 pt-2">
            {/* Gold label */}
            <motion.div
              initial={{ opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.2, duration: 0.5 }}
              className="flex items-center gap-3 mb-4"
            >
              <div className="w-8 h-[2px] rounded-full" style={{ background: 'linear-gradient(90deg, var(--theme-accent, #c8945c) 0%, transparent 100%)' }} />
              <span className="text-[10px] tracking-[0.25em] uppercase font-medium" style={{ color: 'color-mix(in srgb, var(--theme-accent, #c8945c) 60%, transparent)' }}>
                Film Details
              </span>
            </motion.div>

            {/* Title + Rating */}
            <div className="flex items-start justify-between gap-4 mb-4">
              <motion.h1
                initial={{ opacity: 0, y: 20, letterSpacing: '0.1em' }}
                animate={{ opacity: 1, y: 0, letterSpacing: 'normal' }}
                transition={{ delay: 0.25, duration: 0.9, ease: CINEMATIC_EASE }}
                className="font-serif text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-bold text-[color:var(--theme-text)] tracking-tight leading-[1.06]"
                style={{ textShadow: '0 2px 30px rgba(0,0,0,0.4)' }}
              >
                {movie.title}
              </motion.h1>
              {movie.rating && movie.rating > 0 && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ delay: 0.4, duration: 0.5 }}
                  className="flex-shrink-0 flex items-center gap-1.5 px-3.5 py-2 rounded-xl shadow-lg"
                  style={{ backgroundColor: 'rgba(200, 148, 92, 0.1)', border: '1px solid rgba(200, 148, 92, 0.15)' }}
                >
                  <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24" style={{ color: 'var(--theme-accent, #c8945c)' }}>
                    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                  </svg>
                  <span className="text-sm font-bold" style={{ color: 'var(--theme-accent, #c8945c)' }}>{movie.rating.toFixed(1)}</span>
                </motion.div>
              )}
            </div>

            {/* Meta */}
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.35, duration: 0.6 }}
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 mb-5" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)' }}
            >
              {movie.year > 0 && <span className="font-medium" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)' }}>{movie.year}</span>}
              {movie.duration > 0 && <><span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>/</span><span>{formatDuration(movie.duration)}</span></>}
              {movie.genres && movie.genres.length > 0 && (
                <><span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>/</span>
                  <span className="truncate">{movie.genres.slice(0, 3).join(', ')}</span>
                </>
              )}
            </motion.div>

            {/* === VERSION SELECTOR — premium chips === */}
            {movie.versions.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 15 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.45, duration: 0.6 }}
                className="mb-6"
              >
                <div className="flex items-center gap-2 mb-3">
                  <span className="text-[10px] tracking-[0.15em] uppercase font-medium" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 25%, transparent)' }}>
                    Versions
                  </span>
                  {selectedVersion && (
                    <span className="text-[10px] font-mono ml-auto" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>
                      {movie.versions.findIndex(v => v.id === selectedVersionId) + 1} / {movie.versions.length}
                    </span>
                  )}
                </div>
                <LayoutGroup>
                <div className="flex flex-wrap gap-2.5">
                  {movie.versions.map((version, vi) => {
                    const isActive = selectedVersionId === version.id;
                    return (
                      <motion.button
                        key={version.id}
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ delay: 0.5 + vi * 0.08, duration: 0.4 }}
                        onClick={() => setSelectedVersionId(version.id)}
                        className="group relative flex flex-col items-start gap-1.5 p-4 rounded-2xl border transition-all duration-400 min-w-[180px] overflow-hidden"
                        style={{
                          backgroundColor: isActive ? 'color-mix(in srgb, var(--theme-accent, #c8945c) 8%, transparent)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 1.5%, transparent)',
                          borderColor: isActive ? 'color-mix(in srgb, var(--theme-accent, #c8945c) 30%, transparent)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                          boxShadow: isActive ? '0 4px 20px color-mix(in srgb, var(--theme-accent, #c8945c) 8%, transparent), inset 0 1px 0 rgba(255,255,255,0.03)' : 'none',
                        }}
                        whileHover={!isActive ? { y: -2, backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3.5%, transparent)', borderColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)' } : undefined}
                        whileTap={{ scale: 0.98 }}
                      >
                        {/* Glow indicator for active */}
                        {isActive && (
                          <motion.div
                            layoutId="versionGlow"
                            className="absolute inset-0 pointer-events-none"
                            initial={false}
                            style={{
                              background: 'radial-gradient(ellipse at 50% 0%, color-mix(in srgb, var(--theme-accent, #c8945c) 8%, transparent) 0%, transparent 80%)',
                            }}
                          />
                        )}
                        <div className="flex items-center gap-2 w-full relative z-10">
                          <span className="text-lg font-bold tracking-tight" style={{ color: isActive ? 'var(--theme-text, #f0ede8)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 45%, transparent)' }}>
                            {resolutionLabel(version.resolution)}
                          </span>
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded font-semibold" style={{
                            backgroundColor: version.hdr ? 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 2%, transparent)',
                            color: version.hdr ? 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)',
                          }}>
                            {version.hdr ? (version.dolbyVision ? 'DV' : 'HDR') : 'SDR'}
                          </span>
                          {isActive && (
                            <motion.svg
                              initial={{ scale: 0 }}
                              animate={{ scale: 1 }}
                              className="w-4 h-4 ml-auto relative z-10"
                              viewBox="0 0 24 24" fill="none" stroke="currentColor"
                              style={{ color: 'var(--theme-accent, #c8945c)' }}
                            >
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                            </motion.svg>
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-[10px] font-mono relative z-10" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}>
                          <span>{version.codec.toUpperCase()}</span>
                          <span>•</span>
                          <span>{formatFileSize(version.fileSize)}</span>
                          {version.fps && version.fps > 0 && (
                            <><span>•</span><span>{version.fps.toFixed(1)} fps</span></>
                          )}
                        </div>
                      </motion.button>
                    );
                  })}
                </div>
                </LayoutGroup>
              </motion.div>
            )}

            {/* Badges */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.6, duration: 0.5 }}
              className="flex flex-wrap gap-2 mb-4"
            >
              {specs.badges.filter(b =>
                ['4K', 'Dolby Vision', 'DV', 'HDR', 'HDR10', 'HDR10+', 'Atmos', 'Dolby Atmos',
                  'DTS-HD', 'DTS-HD MA', 'DTS:X', 'TrueHD', 'IMAX', 'REMUX', 'HEVC', 'AV1', 'Lossless', '10-bit', '10bit'].includes(b)
              ).slice(0, 8).map((badge) => (
                <Badge key={badge} type={badge} />
              ))}
            </motion.div>

            {/* Synopsis */}
            {movie.overview && (
              <motion.p
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.65, duration: 0.6 }}
                className="text-base sm:text-lg leading-relaxed mb-5 max-w-2xl" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 35%, transparent)' }}
              >
                {movie.overview}
              </motion.p>
            )}

            {/* Genres */}
            {movie.genres && movie.genres.length > 0 && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.7, duration: 0.5 }}
                className="flex flex-wrap gap-2 mb-6"
              >
                {movie.genres.map((genre) => (
                  <span key={genre} className="px-3 py-1.5 rounded-xl text-xs transition-all duration-400" style={{
                    backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 2.5%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                    color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 35%, transparent)',
                    cursor: 'default',
                  }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.borderColor = 'rgba(200, 148, 92, 0.15)';
                      e.currentTarget.style.color = 'rgba(200, 148, 92, 0.45)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                      e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 35%, transparent)';
                    }}
                  >
                    {genre}
                  </span>
                ))}
              </motion.div>
            )}

            {/* Playback Compatibility & Network Speed Check */}
            <div className="mb-6">
              <PlaybackSuitabilityCard video={specs} />
            </div>

            {/* === PRIMARY ACTIONS — copy URL first, then browser preview,
                then local players (VLC/IINA, then MPV) === */}
            <motion.div
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.75, duration: 0.6 }}
              className="flex flex-col gap-4 mb-10"
            >
              {/* Copy Stream URL — the main action (universal: paste into
                  any player, any device) */}
              <div className="flex flex-wrap gap-3">
                <button
                  onClick={handleCopyStreamUrl}
                  className="group relative inline-flex items-center gap-3 px-8 py-4 font-semibold rounded-2xl overflow-hidden transition-all duration-500"
                  style={{
                    backgroundColor: 'var(--theme-accent, #c8945c)',
                    color: '#0c0a09',
                    boxShadow: '0 4px 20px color-mix(in srgb, var(--theme-accent, #c8945c) 18%, transparent)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent-light, #dbb07c) 100%, white)';
                    e.currentTarget.style.boxShadow = '0 8px 28px color-mix(in srgb, var(--theme-accent, #c8945c) 25%, transparent)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'var(--theme-accent, #c8945c)';
                    e.currentTarget.style.boxShadow = '0 4px 20px color-mix(in srgb, var(--theme-accent, #c8945c) 18%, transparent)';
                  }}
                >
                  <span className="absolute inset-0 bg-gradient-to-r from-transparent via-white/15 to-transparent -translate-x-full group-hover:translate-x-full transition-transform duration-700" />
                  <svg className="w-6 h-6 relative z-10 transition-transform duration-300 group-hover:scale-110" fill="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3" />
                  </svg>
                  <span className="flex flex-col items-start relative z-10">
                    <span className="text-lg font-bold tracking-tight">{copied ? 'Copied!' : 'Copy Stream URL'}</span>
                    <span className="text-[10px] font-semibold uppercase tracking-widest opacity-60">
                      Paste in any player
                    </span>
                  </span>
                </button>
              </div>

              {/* Watch in Browser — the vidmoly 720p encode, a quick preview */}
              <div className="flex flex-wrap gap-3">
                <button
                  onClick={() => setShowWebPlayer(true)}
                  className="group relative inline-flex items-center gap-3 px-6 py-3.5 font-semibold rounded-2xl transition-all duration-300"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                    color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 75%, transparent)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)';
                    e.currentTarget.style.borderColor = 'rgba(200, 148, 92, 0.2)';
                    e.currentTarget.style.color = 'var(--theme-text, #f0ede8)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                    e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)';
                    e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 75%, transparent)';
                  }}
                >
                  <svg className="w-5 h-5 transition-transform duration-300 group-hover:scale-110" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span className="flex flex-col items-start">
                    <span className="font-bold tracking-tight">Watch in Browser</span>
                    <span className="text-[10px] font-medium uppercase tracking-widest opacity-50">
                      {movie.vidmoly?.canplay || selectedVersion?.vidmoly?.canplay ? 'Encoded Preview' : 'Preview'}
                    </span>
                  </span>
                </button>
              </div>

              {/* Desktop players — full quality in VLC / IINA */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] tracking-[0.15em] uppercase font-medium mr-1" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 25%, transparent)' }}>
                  Open In
                </span>

                <a
                  href={`vlc://${launcherStreamUrl}`}
                  title="Open in VLC — the browser will ask to launch the app on first use"
                  className="px-4 py-2 rounded-xl text-sm font-semibold transition-colors duration-200"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                    color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 65%, transparent)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)';
                    e.currentTarget.style.color = 'var(--theme-text, #f0ede8)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                    e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 65%, transparent)';
                  }}
                >
                  VLC
                </a>

                <a
                  href={`iina://weblink?url=${encodeURIComponent(launcherStreamUrl)}`}
                  title="Open in IINA"
                  className="px-4 py-2 rounded-xl text-sm font-semibold transition-colors duration-200"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                    color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 65%, transparent)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)';
                    e.currentTarget.style.color = 'var(--theme-text, #f0ede8)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                    e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 65%, transparent)';
                  }}
                >
                  IINA
                </a>

                <a
                  href={`mpv://${launcherStreamUrl}`}
                  title="Open in MPV — the browser will ask to launch the app on first use"
                  className="px-4 py-2 rounded-xl text-sm font-semibold transition-colors duration-200"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                    color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 65%, transparent)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)';
                    e.currentTarget.style.color = 'var(--theme-text, #f0ede8)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                    e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 65%, transparent)';
                  }}
                >
                  MPV
                </a>

                {/* Playlist — explicit download for players without a deep link */}
                <button
                  onClick={() => downloadPlaylist(launcherStreamUrl)}
                  className="px-3 py-2 rounded-xl text-xs font-semibold transition-colors duration-200 flex items-center gap-1.5"
                  style={{
                    backgroundColor: 'transparent',
                    color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 80%, transparent)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)';
                  }}
                  title="Download a .m3u8 playlist you can open in VLC/MPV"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M12 4v12m0 0l-4-4m4 4l4-4" />
                  </svg>
                  Playlist
                </button>
              </div>
            </motion.div>

            {/* === TECHNICAL SPECIFICATIONS — visual showcase === */}
            <motion.div
              initial={{ opacity: 0, y: 30 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, margin: '-60px' }}
              transition={{ duration: 0.8, ease: CINEMATIC_EASE }}
              className="rounded-2xl p-6 sm:p-8"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 1.5%, transparent)',
                border: '1px solid rgba(200, 148, 92, 0.04)',
                boxShadow: '0 0 60px rgba(200, 148, 92, 0.02)',
              }}
            >
              <h3 className="text-sm font-semibold mb-8 tracking-tight flex items-center gap-3" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)' }}>
                <motion.div
                  className="w-5 h-[2px] rounded-full"
                  style={{ background: 'linear-gradient(90deg, var(--theme-accent, #c8945c) 0%, transparent 100%)' }}
                  initial={{ width: 0 }}
                  whileInView={{ width: 20 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.6 }}
                />
                <span>Technical Specifications</span>
                <div className="h-[1px] flex-1" style={{ background: 'linear-gradient(90deg, rgba(200, 148, 92, 0.06) 0%, transparent 100%)' }} />
                {selectedVersion && movie.versions.length > 1 && (
                  <span className="text-[10px] font-mono font-normal ml-auto" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 12%, transparent)' }}>
                    v{movie.versions.findIndex(x => x.id === selectedVersionId) + 1}/{movie.versions.length}
                  </span>
                )}
              </h3>

              {/* === VISUAL SPEC GRID with indicator bars === */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-8">
                {[
                  {
                    label: 'Resolution',
                    value: specs.resolutionLabel,
                    sub: specs.resolution,
                    pct: resPct,
                    gradient: 'from-indigo-600/30 via-indigo-500/20 to-transparent',
                    barColor: 'from-indigo-500 to-blue-400',
                  },
                  {
                    label: 'Codec',
                    value: specs.codec.toUpperCase(),
                    sub: specs.container.toUpperCase(),
                    pct: specs.codec.toLowerCase().includes('265') || specs.codec.toLowerCase().includes('hev') ? 85 : specs.codec.toLowerCase().includes('av1') ? 90 : 60,
                    gradient: 'from-emerald-600/30 via-emerald-500/20 to-transparent',
                    barColor: 'from-emerald-500 to-green-400',
                  },
                  {
                    label: 'Video',
                    value: specs.dolbyVision ? 'Dolby Vision' : specs.hdr ? 'HDR' : 'SDR',
                    sub: specs.badges.some(b => b === '10-bit' || b === '10bit') ? '10-bit' : specs.codec.toLowerCase().includes('10') ? '10-bit' : '',
                    pct: specs.dolbyVision ? 95 : specs.hdr ? 70 : 30,
                    gradient: 'from-amber-600/30 via-amber-500/20 to-transparent',
                    barColor: specs.dolbyVision ? 'from-rose-500 to-violet-400' : specs.hdr ? 'from-amber-500 to-yellow-400' : 'from-white/10 to-transparent',
                  },
                  {
                    label: 'Bitrate',
                    value: specs.bitrate > 0 ? formatBitrate(specs.bitrate) : '—',
                    sub: formatFileSize(specs.fileSize),
                    pct: bitratePct,
                    gradient: 'from-cyan-600/30 via-cyan-500/20 to-transparent',
                    barColor: 'from-cyan-500 to-teal-400',
                  },
                ].map((spec, i) => (
                  <motion.div
                    key={spec.label}
                    initial={{ opacity: 0, y: 16 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true }}
                    transition={{ delay: i * 0.1, duration: 0.6, ease: CINEMATIC_EASE }}
                    className="relative rounded-2xl overflow-hidden p-5"
                    style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 2%, transparent)', border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 3.5%, transparent)' }}
                  >
                    {/* Gradient background */}
                    <div className={`absolute inset-0 bg-gradient-to-br ${spec.gradient} opacity-50`} />
                    <div className="relative z-10">
                      <div className="text-[10px] font-medium tracking-wider uppercase mb-2" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}>
                        {spec.label}
                      </div>
                      <div className="text-lg font-bold tracking-tight" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 85%, transparent)' }}>
                        {spec.value}
                      </div>
                      {spec.sub && (
                        <div className="text-[11px] font-mono mt-1" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>
                          {spec.sub}
                        </div>
                      )}
                      {/* Visual indicator bar */}
                      <div className="mt-3 h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)' }}>
                        <motion.div
                          initial={{ width: 0 }}
                          whileInView={{ width: `${spec.pct}%` }}
                          viewport={{ once: true }}
                          transition={{ delay: 0.3 + i * 0.1, duration: 0.8, ease: CINEMATIC_EASE }}
                          className={`h-full rounded-full bg-gradient-to-r ${spec.barColor}`}
                        />
                      </div>
                    </div>
                  </motion.div>
                ))}
              </div>

              {/* === AUDIO TRACKS — waveform visualization === */}
              {specs.audioTracks.length > 0 && (
                <div className="mb-8">
                  <h4 className="text-[10px] font-medium tracking-[0.15em] uppercase mb-5 flex items-center gap-2" style={{ color: 'rgba(200, 148, 92, 0.2)' }}>
                    <span>Audio Tracks</span>
                    <span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)' }}>({specs.audioTracks.length})</span>
                    <span className="ml-auto flex gap-1.5">
                      {uniqueAudioCodecs.slice(0, 4).map(c => (
                        <span key={c} className="text-[9px] font-mono px-1.5 py-0.5 rounded" style={{
                          backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 2.5%, transparent)',
                          border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)',
                          color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)',
                        }}>
                          {c.replace(/_.*/, '')}
                        </span>
                      ))}
                    </span>
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {specs.audioTracks.map((track, ti) => (
                      <motion.div
                        key={track.index}
                        initial={{ opacity: 0, x: -10 }}
                        whileInView={{ opacity: 1, x: 0 }}
                        viewport={{ once: true }}
                        transition={{ delay: ti * 0.06, duration: 0.4 }}
                        className="relative flex items-center gap-4 px-4 py-4 rounded-2xl overflow-hidden"
                        style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 1.5%, transparent)', border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}
                      >
                        {/* Left gold accent */}
                        <div className="absolute left-0 top-3 bottom-3 w-0.5 rounded-full"
                          style={{ backgroundColor: track.isDefault ? 'var(--theme-accent, #c8945c)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}
                        />

                        {/* Audio icon */}
                        <span className="text-base flex-shrink-0">{audioIcon(track.codec)}</span>

                        {/* Waveform bars */}
                        <div className="flex-shrink-0 flex items-end gap-[2px] h-8">
                          {Array.from({ length: 12 }).map((_, i) => {
                            const h = 30 + Math.sin(i * 0.8 + ti * 2) * 50 + Math.cos(i * 1.2 + ti) * 15;
                            return (
                              <motion.div
                                key={i}
                                className="w-[3px] rounded-full"
                                style={{
                                  backgroundColor: track.isDefault
                                    ? 'color-mix(in srgb, var(--theme-accent, #c8945c) 50%, transparent)'
                                    : 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)',
                                }}
                                initial={{ height: 2 }}
                                whileInView={{ height: `${h}%` }}
                                viewport={{ once: true }}
                                transition={{ delay: 0.1 + i * 0.05, duration: 0.5, ease: 'easeOut' }}
                              />
                            );
                          })}
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 55%, transparent)' }}>
                              {track.codec.replace(/_.*/, '')}
                            </span>
                            {track.isDefault && (
                              <span className="text-[8px] font-mono px-1.5 py-0.5 rounded" style={{ backgroundColor: 'rgba(200,148,92,0.08)', color: 'rgba(200,148,92,0.4)' }}>
                                Default
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-[10px] font-mono mt-0.5" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 18%, transparent)' }}>
                            <span>{track.language.toUpperCase()}</span>
                            <span>•</span>
                            <span>{track.channels}ch</span>
                            {track.bitrate && <><span>•</span><span>{(track.bitrate / 1000).toFixed(0)}kbps</span></>}
                          </div>
                        </div>

                        {/* Channel label */}
                        <div className="flex-shrink-0 text-[9px] font-mono px-2 py-1 rounded" style={{
                          backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 2%, transparent)',
                          color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 12%, transparent)',
                        }}>
                          {[1, 2, 4, 6, 8].includes(track.channels)
                            ? ({ 2: '2.0', 6: '5.1', 8: '7.1', 4: '4.0', 1: '1.0' } as Record<number, string>)[track.channels]
                            : `${track.channels}ch`}
                        </div>
                      </motion.div>
                    ))}
                  </div>
                </div>
              )}

              {/* === SUBTITLES === */}
              {specs.subtitleTracks.length > 0 && (
                <div>
                  <h4 className="text-[10px] font-medium tracking-[0.15em] uppercase mb-4" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 18%, transparent)' }}>
                    Subtitles <span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)' }}>({specs.subtitleTracks.length})</span>
                  </h4>
                  <div className="flex flex-wrap gap-2">
                    {specs.subtitleTracks.map((track, si) => (
                      <motion.div
                        key={track.index}
                        initial={{ opacity: 0, scale: 0.9 }}
                        whileInView={{ opacity: 1, scale: 1 }}
                        viewport={{ once: true }}
                        transition={{ delay: si * 0.04, duration: 0.3 }}
                        className="flex items-center gap-2 px-3 py-2 rounded-xl"
                        style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 1.5%, transparent)', border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}
                      >
                        <span className="text-xs" style={{ opacity: 0.4 }}>
                          {{'eng': '🇬🇧', 'hin': '🇮🇳', 'tam': '🇮🇳', 'mal': '🇮🇳',
                            'tel': '🇮🇳', 'kan': '🇮🇳', 'spa': '🇪🇸', 'fra': '🇫🇷',
                            'fre': '🇫🇷', 'deu': '🇩🇪', 'ger': '🇩🇪', 'ita': '🇮🇹',
                            'por': '🇵🇹', 'rus': '🇷🇺', 'jpn': '🇯🇵', 'kor': '🇰🇷',
                            'chi': '🇨🇳', 'zho': '🇨🇳', 'ara': '🇦🇪', 'nld': '🇳🇱',
                            'dut': '🇳🇱', 'pol': '🇵🇱', 'swe': '🇸🇪', 'tur': '🇹🇷',
                            'dan': '🇩🇰', 'fin': '🇫🇮', 'nor': '🇳🇴', 'vie': '🇻🇳',
                            'tha': '🇹🇭', 'heb': '🇮🇱', 'ind': '🇮🇩', 'may': '🇲🇾',
                            'msa': '🇲🇾', 'bul': '🇧🇬', 'cze': '🇨🇿', 'ces': '🇨🇿',
                            'gre': '🇬🇷',                            'est': '🇪🇪', 'hun': '🇭🇺',
                            'lav': '🇱🇻', 'lat': '🇱🇻', 'lit': '🇱🇹', 'slo': '🇸🇰',
                            'slk': '🇸🇰', 'slv': '🇸🇮', 'ukr': '🇺🇦', 'ron': '🇷🇴',
                            'rum': '🇷🇴', 'cat': '🇦🇩', 'bos': '🇧🇦', 'hrv': '🇭🇷',
                            'srp': '🇷🇸', 'sqi': '🇦🇱', 'alb': '🇦🇱', 'mkd': '🇲🇰',
                            'isl': '🇮🇸', 'bel': '🇧🇾', 'fas': '🇮🇷',
                            'per': '🇮🇷', 'uzb': '🇺🇿', 'kaz': '🇰🇿', 'mon': '🇲🇳',
                            'nep': '🇳🇵', 'sin': '🇱🇰', 'ben': '🇧🇩',
                            'amh': '🇪🇹', 'swa': '🇰🇪', 'afr': '🇿🇦', 'zul': '🇿🇦',
                            'xho': '🇿🇦', 'wol': '🇸🇳', 'hau': '🇳🇬', 'ibo': '🇳🇬',
                            'yor': '🇳🇬', 'som': '🇸🇴', 'mlt': '🇲🇹', 'gle': '🇮🇪'}[track.language] || '💬'}
                        </span>
                        <div className="flex flex-col">
                          <span className="text-xs font-medium" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 45%, transparent)' }}>{track.language.toUpperCase()}</span>
                          <span className="text-[8px] font-mono" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 12%, transparent)' }}>{track.codec}</span>
                        </div>
                        {track.forced && (
                          <span className="text-[7px] font-bold px-1 py-0.5 rounded" style={{
                            backgroundColor: 'rgba(200, 148, 92, 0.08)',
                            color: 'rgba(200, 148, 92, 0.4)',
                            border: '1px solid rgba(200, 148, 92, 0.08)',
                          }}>FORCED</span>
                        )}
                        {track.isDefault && !track.forced && (
                          <span className="text-[7px] font-bold px-1 py-0.5 rounded" style={{
                            backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)',
                            color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)',
                          }}>DEF</span>
                        )}
                      </motion.div>
                    ))}
                  </div>
                </div>
              )}
            </motion.div>
          </motion.div>
        </motion.div>
        </div>
      </div>

      <div className="h-32" />

      {showWebPlayer && movie && (
        <WebPlayer
          movie={movie}
          version={movie.versions.find(v => v.id === selectedVersionId) || movie.versions.find(v => v.id === movie.defaultVersionId) || null}
          vidmolyEmbedUrl={selectedVersion?.vidmoly?.embed_url ?? movie.vidmoly?.embed_url ?? null}
          onClose={() => setShowWebPlayer(false)}
        />
      )}
    </motion.div>
  );
}
