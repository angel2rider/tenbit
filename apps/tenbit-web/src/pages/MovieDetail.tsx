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
import { formatDuration, formatFileSize, formatBitrate, copyToClipboard } from '../lib/storage';
import type { Movie, MovieVersion } from '../types';
import Badge from '../components/Badge';
import { FeaturedFilmSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { fadePageVariants, fadeUp, staggerContainer, CINEMATIC_EASE } from '../lib/motion';
import WebPlayer from '../components/WebPlayer';
import ServerChoiceModal from '../components/ServerChoiceModal';
import PlaybackSuitabilityCard from '../components/PlaybackSuitabilityCard';
import RatingBadge from '../components/RatingBadge';
import GoldButton from '../components/GoldButton';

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
  const [webPlayerSource, setWebPlayerSource] = useState<'vidara' | 'byse' | null>(null);
  const [showServerChoiceModal, setShowServerChoiceModal] = useState(false);
  // Signed /api/dl URLs keyed by version ID (copy/open/playlist).
  const [signedStreamUrls, setSignedStreamUrls] = useState<Record<string, string>>({});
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

  // Resolve the signed stream URL whenever the movie or selected version changes
  useEffect(() => {
    if (!movie) return;
    const version = (selectedVersionId && movie.versions?.find((v) => v.id === selectedVersionId))
      || (movie.versions && movie.versions[0])
      || null;
    const vId = version?.id || 'default';
    const vStream = version?.stream || movie.stream;
    if (signedStreamUrls[vId]) return;

    let cancelled = false;
    fetchSignedStreamUrl(movie.id, version?.id, vStream).then((url) => {
      if (!cancelled && url) {
        setSignedStreamUrls((prev) => ({ ...prev, [vId]: url }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [movie, selectedVersionId, refreshTick]);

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
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 60_000);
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

  const currentVersionKey = selectedVersion?.id || 'default';
  const currentSignedUrl = signedStreamUrls[currentVersionKey] || null;

  // Direct stream URL for desktop players. Signed URL when available (scoped
  // to exactly this file, expires after 24h); direct stream path as fallback.
  const streamTarget = selectedVersion?.stream || movie?.stream || '';
  const fallbackPath = streamTarget
    ? `/api/dl/${encodeURIComponent(streamTarget)}`
    : getDirectStreamUrl(movie?.id ?? '');
  const launcherPath = currentSignedUrl ?? fallbackPath;
  const launcherStreamUrl = `${window.location.origin}${launcherPath}`;

  const resolveCurrentStreamUrl = async (): Promise<string> => {
    const version = selectedVersion ?? (movie?.versions && movie.versions[0]);
    const vId = version?.id || 'default';
    const vStream = version?.stream || movie?.stream;
    let url = signedStreamUrls[vId];
    if (!url && movie) {
      const fetched = await fetchSignedStreamUrl(movie.id, version?.id, vStream);
      if (fetched) {
        url = fetched;
        setSignedStreamUrls((prev) => ({ ...prev, [vId]: fetched }));
      }
    }
    const target = url || (vStream ? `/api/dl/${encodeURIComponent(vStream)}` : getDirectStreamUrl(movie?.id ?? ''));
    return target.startsWith('http') ? target : `${window.location.origin}${target}`;
  };

  const handleLaunchPlayer = async (scheme: 'vlc' | 'iina' | 'mpv') => {
    const currentVer = selectedVersion || (movie?.versions && movie.versions[0]) || null;
    const hasEmbed = Boolean(currentVer?.vidara?.embed_url || currentVer?.byse?.embed_url || movie?.vidara?.embed_url || movie?.byse?.embed_url);

    // If stream is hosted on Vidara/Byse web mirrors, open directly in the luxury web player
    // to prevent desktop players like IINA/VLC from failing on protected web streams
    if (hasEmbed) {
      if ((currentVer?.vidara?.embed_url || movie?.vidara?.embed_url) && (currentVer?.byse?.embed_url || movie?.byse?.embed_url)) {
        setShowServerChoiceModal(true);
      } else {
        setWebPlayerSource((currentVer?.vidara?.embed_url || movie?.vidara?.embed_url) ? 'vidara' : 'byse');
        setShowWebPlayer(true);
      }
      return;
    }

    const fullUrl = await resolveCurrentStreamUrl();
    if (scheme === 'iina') {
      window.location.href = `iina://weblink?url=${encodeURIComponent(fullUrl)}`;
    } else {
      window.location.href = `${scheme}://${fullUrl}`;
    }
  };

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

  const handleCopyStreamUrl = async () => {
    const fullUrl = await resolveCurrentStreamUrl();
    const ok = await copyToClipboard(fullUrl);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  // Download a tiny playlist file the user opens in VLC/MPV.
  const downloadPlaylist = async () => {
    const fullUrl = await resolveCurrentStreamUrl();
    const title = selectedVersion ? `${movie?.title ?? 'stream'} (${selectedVersion.label})` : (movie?.title ?? 'stream');
    const blob = new Blob([`#EXTM3U\n#EXTINF:-1,${title}\n${fullUrl}`], { type: 'application/vnd.apple.mpegurl' });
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
          <div className="w-16 h-16 mx-auto mb-4 rounded-2xl flex items-center justify-center border border-amber-500/20 bg-amber-500/10 text-amber-300">
            <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
            </svg>
          </div>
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
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-24 sm:pt-32">
          <motion.div
            variants={staggerContainer(0.06, 0.15)}
            initial="initial"
            animate="animate"
            className="flex flex-col md:flex-row gap-8 md:gap-12"
          >
          {/* === POSTER with organic golden halo & depth === */}
          <motion.div
            variants={fadeUp}
            className="flex-shrink-0 mx-auto md:mx-0"
            whileHover={{ y: -6 }}
            transition={{ duration: 0.4, ease: CINEMATIC_EASE }}
          >
            <div className="relative group poster-halo-wrapper">
              {/* Natural Organic Golden Halo Emitters (Asymmetrical ambient + warm core) */}
              <div className="poster-halo-ambient" aria-hidden="true" />
              <div className="poster-halo-core" aria-hidden="true" />

              <div
                className="w-48 sm:w-60 md:w-72 aspect-[2/3] poster-luxury-frame will-change-transform"
                style={{
                  transform: 'perspective(1000px) rotateY(0deg)',
                  transition: 'transform 0.5s ease',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.transform = 'perspective(1000px) rotateY(-2deg)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.transform = 'perspective(1000px) rotateY(0deg)';
                }}
              >
                {posterUrl ? (
                  <img src={posterUrl} alt={movie.title} className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center" style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}>
                    <svg className="w-16 h-16 opacity-20" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3.375 19.5h17.25m-17.25 0a1.125 1.125 0 01-1.125-1.125M3.375 19.5h16.5m-16.5-1.125V5.625M19.5 19.5V5.625M3.375 5.625A1.125 1.125 0 014.5 4.5h15a1.125 1.125 0 011.125 1.125m-16.125 0h16.125M3.375 9.75h17.25M3.375 14.25h17.25M6.75 4.5v5.25m0 4.5v5.25m5.25-15v5.25m0 4.5v5.25m5.25-15v5.25m0 4.5v5.25" />
                    </svg>
                  </div>
                )}
                {/* Poster glass reflection */}
                <div
                  className="absolute inset-0 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-500"
                  style={{
                    background: 'radial-gradient(ellipse 120% 80% at 30% 20%, rgba(255,255,255,0.08) 0%, transparent 60%)',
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
              <div className="w-8 h-[2px] rounded-full" style={{ background: 'linear-gradient(90deg, var(--theme-accent, #d4af37) 0%, transparent 100%)' }} />
              <span className="text-[10px] tracking-[0.25em] uppercase font-medium text-gold-metallic">
                Film Details
              </span>
            </motion.div>

            {/* Title + Rating */}
            <div className="flex items-start justify-between gap-4 mb-4">
              <motion.h1
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.25, duration: 0.8, ease: CINEMATIC_EASE }}
                className="font-sans text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-black text-white tracking-tight leading-[1.04]"
                style={{ textShadow: '0 4px 40px rgba(0,0,0,0.8)' }}
              >
                {movie.title}
              </motion.h1>
              {movie.rating && movie.rating > 0 && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ delay: 0.4, duration: 0.5 }}
                  className="flex-shrink-0 flex items-center gap-1.5 px-3.5 py-2 rounded-2xl shadow-xl"
                  style={{
                    background: '#110f0b',
                    border: '1px solid rgba(212, 175, 55, 0.35)',
                    boxShadow: 'inset 0 1px 0 rgba(255, 243, 176, 0.15), 0 10px 25px rgba(0, 0, 0, 0.7)',
                  }}
                >
                  <svg className="w-4 h-4 text-[#d4af37] drop-shadow-[0_0_4px_rgba(212,175,55,0.5)]" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                  </svg>
                  <span className="text-sm font-black text-gold-metallic">{movie.rating.toFixed(1)}</span>
                </motion.div>
              )}
            </div>

            {/* Meta */}
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.35, duration: 0.6 }}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-5" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)' }}
            >
              {movie.year > 0 && <span className="font-medium" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)' }}>{movie.year}</span>}
              {movie.duration > 0 && <><span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>/</span><span>{formatDuration(movie.duration)}</span></>}
              {movie.contentRating && (
                <>
                  <span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>/</span>
                  <RatingBadge rating={movie.contentRating} size="md" />
                </>
              )}
              {movie.genres && movie.genres.length > 0 && (
                <><span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>/</span>
                  <span className="truncate">{movie.genres.slice(0, 3).join(', ')}</span>
                </>
              )}
              <PlaybackSuitabilityCard video={specs} />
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
                        className={`group relative flex flex-col items-start gap-1.5 p-4 rounded-2xl min-w-[180px] overflow-hidden transition-all duration-300 ${
                          isActive ? 'apple-glass-strong !border-[#d4af37]/60' : 'apple-glass hover:!border-white/30'
                        }`}
                        style={{
                          boxShadow: isActive ? '0 12px 30px rgba(212, 175, 55, 0.25), inset 0 1.5px 1px rgba(255,243,176,0.2)' : undefined,
                        }}
                        whileHover={{ y: -2 }}
                        whileTap={{ scale: 0.98 }}
                      >
                        {/* Glow indicator for active */}
                        {isActive && (
                          <motion.div
                            layoutId="versionGlow"
                            className="absolute inset-0 pointer-events-none"
                            initial={false}
                            style={{
                              background: 'radial-gradient(ellipse at 50% 0%, rgba(212, 175, 55, 0.2) 0%, transparent 80%)',
                            }}
                          />
                        )}
                        <div className="flex items-center gap-2 w-full relative z-10">
                          <span className="text-lg font-bold tracking-tight" style={{ color: isActive ? '#ffffff' : 'rgba(255, 255, 255, 0.65)' }}>
                            {resolutionLabel(version.resolution)}
                          </span>
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded font-semibold apple-glass-capsule !p-0.5 !px-1.5" style={{
                            color: version.hdr ? '#e6c86e' : 'rgba(255, 255, 255, 0.5)',
                          }}>
                            {version.hdr ? (version.dolbyVision ? 'DV' : 'HDR') : 'SDR'}
                          </span>
                          {isActive && (
                            <motion.svg
                              initial={{ scale: 0 }}
                              animate={{ scale: 1 }}
                              className="w-4 h-4 ml-auto relative z-10 text-[#d4af37]"
                              viewBox="0 0 24 24" fill="none" stroke="currentColor"
                            >
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                            </motion.svg>
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-[10px] font-mono relative z-10 text-white/40">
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
                className="text-base sm:text-lg leading-relaxed mb-5 max-w-2xl text-white/70"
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
                  <span key={genre} className="apple-glass-capsule text-xs text-white/60">
                    {genre}
                  </span>
                ))}
              </motion.div>
            )}

            {/* === PRIMARY ACTIONS — copy URL first, then browser preview,
                then local players (VLC/IINA, then MPV) === */}
            <motion.div
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.75, duration: 0.6 }}
              className="flex flex-col gap-4 mb-10"
            >
              {/* Primary Actions: Watch Movie & Copy Link */}
              {(() => {
                const currentVer = selectedVersion || (movie.versions && movie.versions[0]) || null;
                const byseEmbed = currentVer?.byse?.embed_url ?? currentVer?.vidmoly?.embed_url ?? movie.byse?.embed_url ?? movie.vidmoly?.embed_url ?? null;
                const vidaraEmbed = currentVer?.vidara?.embed_url ?? movie.vidara?.embed_url ?? null;
                const hasByse = Boolean(byseEmbed);
                const hasVidara = Boolean(vidaraEmbed);

                const handleWatchClick = () => {
                  if (hasVidara && hasByse) {
                    setShowServerChoiceModal(true);
                  } else if (hasVidara) {
                    setWebPlayerSource('vidara');
                    setShowWebPlayer(true);
                  } else if (hasByse) {
                    setWebPlayerSource('byse');
                    setShowWebPlayer(true);
                  } else {
                    setWebPlayerSource(null);
                    setShowWebPlayer(true);
                  }
                };

                return (
                  <div className="flex flex-wrap items-center gap-3">
                    <GoldButton
                      onClick={handleWatchClick}
                      className="rounded-2xl"
                      innerClassName="px-7 sm:px-8 py-3.5 sm:py-4"
                    >
                      <svg className="w-5 sm:w-6 h-5 sm:h-6 relative z-10 transition-transform duration-300 group-hover:scale-110 text-[#dea42b] drop-shadow-[0_0_8px_rgba(222,164,43,0.5)]" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                      <span className="flex flex-col items-start relative z-10">
                        <span className="text-base sm:text-lg font-bold tracking-tight text-[#f7f5f0] drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                          Watch Movie
                        </span>
                        <span className="text-[10px] font-semibold uppercase tracking-widest text-[#dea42b]/80">
                          {hasVidara && hasByse
                            ? 'Vidara & Byse Mirrors'
                            : (hasVidara ? 'Vidara 4K/1080p' : 'Instant Player')}
                        </span>
                      </span>
                    </GoldButton>

                    <button
                      onClick={handleCopyStreamUrl}
                      className="apple-glass-btn group !px-6 !py-3.5 !rounded-2xl flex items-center gap-2.5 cursor-pointer transition-all"
                    >
                      {copied ? (
                        <>
                          <svg className="w-5 h-5 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                          </svg>
                          <span className="font-bold tracking-tight text-emerald-400">Copied!</span>
                        </>
                      ) : (
                        <>
                          <svg className="w-5 h-5 text-[#d4af37] transition-transform duration-300 group-hover:scale-110" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3" />
                          </svg>
                          <span className="font-bold tracking-tight text-white">Copy Link</span>
                        </>
                      )}
                    </button>

                    {hasVidara && hasByse && (
                      <div className="hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/[0.04] border border-white/10 text-[11px] text-[#f0ede8]/70 font-mono">
                        <span className="inline-flex items-center gap-1.5 text-amber-300 font-semibold">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                          Vidara
                        </span>
                        <span className="text-white/30">•</span>
                        <span className="inline-flex items-center gap-1.5 text-cyan-300 font-semibold">
                          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400"></span>
                          Byse
                        </span>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Desktop players — full quality in VLC / IINA / MPV */}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-[10px] tracking-[0.15em] uppercase font-bold text-white/35 mr-1 font-mono">
                  Open In
                </span>

                <a
                  href={`vlc://${launcherStreamUrl}`}
                  onClick={(e) => {
                    e.preventDefault();
                    handleLaunchPlayer('vlc');
                  }}
                  title="Open in VLC — the browser will ask to launch the app on first use"
                  className="apple-glass-capsule text-xs font-semibold text-white/80 cursor-pointer"
                >
                  VLC
                </a>

                <a
                  href={`iina://weblink?url=${encodeURIComponent(launcherStreamUrl)}`}
                  onClick={(e) => {
                    e.preventDefault();
                    handleLaunchPlayer('iina');
                  }}
                  title="Open in IINA"
                  className="apple-glass-capsule text-xs font-semibold text-white/80 cursor-pointer"
                >
                  IINA
                </a>

                <a
                  href={`mpv://${launcherStreamUrl}`}
                  onClick={(e) => {
                    e.preventDefault();
                    handleLaunchPlayer('mpv');
                  }}
                  title="Open in MPV — the browser will ask to launch the app on first use"
                  className="apple-glass-capsule text-xs font-semibold text-white/80 cursor-pointer"
                >
                  MPV
                </a>

                {/* Playlist — explicit download for players without a deep link */}
                <button
                  onClick={() => downloadPlaylist()}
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
                border: '1px solid rgba(212, 175, 55, 0.12)',
                boxShadow: '0 0 60px rgba(0, 0, 0, 0.4), inset 0 1px 1px rgba(254, 240, 199, 0.05)',
              }}
            >
              <h3 className="text-sm font-semibold mb-8 tracking-tight flex items-center gap-3" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)' }}>
                <motion.div
                  className="w-5 h-[2px] rounded-full"
                  style={{ background: 'linear-gradient(90deg, var(--theme-accent, #d4af37) 0%, transparent 100%)' }}
                  initial={{ width: 0 }}
                  whileInView={{ width: 20 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.6 }}
                />
                <span className="text-gold-metallic">Technical Specifications</span>
                <div className="h-[1px] flex-1" style={{ background: 'linear-gradient(90deg, rgba(212, 175, 55, 0.15) 0%, transparent 100%)' }} />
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
                  <h4 className="text-[10px] font-medium tracking-[0.15em] uppercase mb-5 flex items-center gap-2" style={{ color: 'rgba(212, 175, 55, 0.35)' }}>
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
                          style={{ backgroundColor: track.isDefault ? 'var(--theme-accent, #d4af37)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}
                        />

                        {/* Audio icon */}
                        <div className="flex-shrink-0 w-7 h-7 rounded-lg flex items-center justify-center" style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)' }}>
                          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} style={{ color: track.isDefault ? 'var(--theme-accent, #d4af37)' : 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)' }}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.757 3.63 8.25 4.51 8.25H6.75z" />
                          </svg>
                        </div>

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
                                    ? 'color-mix(in srgb, var(--theme-accent, #d4af37) 50%, transparent)'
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
                              <span className="text-[8px] font-mono px-1.5 py-0.5 rounded" style={{ backgroundColor: 'rgba(212,175,55,0.12)', color: 'rgba(212,175,55,0.75)' }}>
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
                        <div className="w-6 h-6 rounded-md flex items-center justify-center flex-shrink-0" style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)' }}>
                          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 45%, transparent)' }}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M7.5 8.25h9m-9 3H12m-4.5 3h9M3.75 6A2.25 2.25 0 016 3.75h12A2.25 2.25 0 0120.25 6v12A2.25 2.25 0 0118 20.25H6A2.25 2.25 0 013.75 18V6z" />
                          </svg>
                        </div>
                        <div className="flex flex-col">
                          <span className="text-xs font-medium" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 45%, transparent)' }}>{track.language.toUpperCase()}</span>
                          <span className="text-[8px] font-mono" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 12%, transparent)' }}>{track.codec}</span>
                        </div>
                        {track.forced && (
                          <span className="text-[7px] font-bold px-1 py-0.5 rounded" style={{
                            backgroundColor: 'rgba(212, 175, 55, 0.12)',
                            color: 'rgba(212, 175, 55, 0.85)',
                            border: '1px solid rgba(212, 175, 55, 0.2)',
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
          byseEmbedUrl={selectedVersion?.byse?.embed_url ?? selectedVersion?.vidmoly?.embed_url ?? movie.byse?.embed_url ?? movie.vidmoly?.embed_url ?? null}
          vidaraEmbedUrl={selectedVersion?.vidara?.embed_url ?? movie.vidara?.embed_url ?? null}
          streamUrl={currentSignedUrl}
          posterUrl={backdropUrl || undefined}
          initialSource={webPlayerSource}
          onClose={() => {
            setShowWebPlayer(false);
            setWebPlayerSource(null);
          }}
        />
      )}

      {movie && (
        <ServerChoiceModal
          isOpen={showServerChoiceModal}
          onClose={() => setShowServerChoiceModal(false)}
          onSelect={(source) => {
            setShowServerChoiceModal(false);
            setWebPlayerSource(source);
            setShowWebPlayer(true);
          }}
          title={`${movie.title} (${(selectedVersion || movie.versions?.[0])?.resolution || movie.resolution})`}
          hasVidara={Boolean(selectedVersion?.vidara?.embed_url ?? movie.vidara?.embed_url)}
          hasByse={Boolean(selectedVersion?.byse?.embed_url ?? selectedVersion?.vidmoly?.embed_url ?? movie.byse?.embed_url ?? movie.vidmoly?.embed_url)}
          activeSource={webPlayerSource}
        />
      )}
    </motion.div>
  );
}
