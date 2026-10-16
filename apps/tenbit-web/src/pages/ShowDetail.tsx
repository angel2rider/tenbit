import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';
import { motion, AnimatePresence, LayoutGroup } from 'framer-motion';
import {
  fetchShow,
  fetchSignedEpisodeStreamUrl,
  getDirectEpisodeStreamUrl,
  getPosterUrl,
  getBackdropUrl,
  getTmdbBackdropUrl,
  getTmdbPosterUrl,
  getTrailerUrl,
  resolveTrailerUrl,
} from '../lib/api';
import { formatDuration, formatFileSize, copyToClipboard } from '../lib/storage';
import type { TvShow, TvEpisode } from '../types';
import Badge from '../components/Badge';
import { FeaturedFilmSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { fadePageVariants, fadeUp, staggerContainer, CINEMATIC_EASE } from '../lib/motion';
import WebPlayer from '../components/WebPlayer';
import ServerChoiceModal from '../components/ServerChoiceModal';
import PlaybackSuitabilityCard from '../components/PlaybackSuitabilityCard';
import RatingBadge from '../components/RatingBadge';
import GoldButton from '../components/GoldButton';

export default function ShowDetail() {
  const { id } = useParams<{ id: string }>();
  const [show, setShow] = useState<TvShow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedSeasonNumber, setSelectedSeasonNumber] = useState<number>(1);
  const [activeEpisode, setActiveEpisode] = useState<TvEpisode | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [showWebPlayer, setShowWebPlayer] = useState(false);
  const [webPlayerSource, setWebPlayerSource] = useState<'vidara' | 'byse' | null>(null);
  const [showServerChoiceModal, setShowServerChoiceModal] = useState(false);
  const [signedStreamUrl, setSignedStreamUrl] = useState<string | null>(null);
  const [copiedEpId, setCopiedEpId] = useState<string | null>(null);

  // Trailer states
  const [trailerFailed, setTrailerFailed] = useState(false);
  const [trailerMuted, setTrailerMuted] = useState(true);
  const [trailerLoaded, setTrailerLoaded] = useState(false);
  const [trailerUrl, setTrailerUrl] = useState<string | null>(null);
  const [trailerNonce, setTrailerNonce] = useState(0);
  const trailerRef = useRef<HTMLVideoElement>(null);
  const userToggledRef = useRef(false);
  const currentTrailerRef = useRef<string | null>(null);
  const currentAuthRef = useRef(false);

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [id]);

  // Auto-unmute trailer on first user interaction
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

  // Playback resume fallback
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

  // Sync muted property directly on DOM element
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

  useEffect(() => {
    resetTheme();
    if (!id) return;
    setLoading(true);
    fetchShow(id)
      .then((fetchedShow) => {
        setShow(fetchedShow);
        if (fetchedShow.seasons && fetchedShow.seasons.length > 0 && fetchedShow.seasons[0]) {
          setSelectedSeasonNumber(fetchedShow.seasons[0].seasonNumber);
        }
        setError(null);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [id]);

  // Live trailer resolution
  useEffect(() => {
    if (!show) return;
    let cancelled = false;
    let timer: number | null = null;
    let attempts = 0;
    const MAX_ATTEMPTS = 8;
    const RETRY_MS = 4000;

    const attempt = () => {
      if (cancelled) return;
      resolveTrailerUrl(show)
        .then((result) => {
          if (cancelled) return;
          if (currentTrailerRef.current === result.url) {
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
  }, [show?.id, show?.trailer]);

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

  // When active episode changes, resolve signed stream URL
  useEffect(() => {
    if (!activeEpisode) {
      setSignedStreamUrl(null);
      return;
    }
    fetchSignedEpisodeStreamUrl(activeEpisode.id, selectedVersionId).then((url) => {
      setSignedStreamUrl(url || getDirectEpisodeStreamUrl(activeEpisode.stream));
    });
  }, [activeEpisode, selectedVersionId]);

  if (loading) {
    return <FeaturedFilmSkeleton />;
  }

  if (error || !show) {
    return (
      <div className="min-h-[80vh] flex items-center justify-center">
        <div className="text-center">
          <div className="flex justify-center mb-4">
            <div className="w-16 h-16 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center">
              <svg className="w-8 h-8 text-[#d4af37]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}>
                <rect x="2" y="7" width="20" height="15" rx="2" ry="2" />
                <polyline points="17 2 12 7 7 2" />
              </svg>
            </div>
          </div>
          <h2 className="text-2xl font-bold text-[color:var(--theme-text)] mb-2">
            TV Show Not Found
          </h2>
          <p style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' }}>
            {error || `Show '${id}' could not be loaded.`}
          </p>
          <Link
            to="/"
            className="inline-block mt-6 px-6 py-3 rounded-2xl font-medium transition-all duration-300 hover:scale-105"
            style={{ backgroundColor: 'rgba(212, 175, 55, 0.15)', color: '#d4af37', border: '1px solid rgba(212, 175, 55, 0.3)' }}
          >
            Back to Library
          </Link>
        </div>
      </div>
    );
  }

  const selectedSeason = show.seasons.find((s) => s.seasonNumber === selectedSeasonNumber) || show.seasons[0];
  const episodes = selectedSeason?.episodes || [];

  const backdropUrl = show.backdrop
    ? getBackdropUrl(show.backdrop)
    : show.tmdbBackdropUrl
    ? getTmdbBackdropUrl(show.tmdbBackdropUrl)
    : null;

  const posterUrl = show.poster
    ? getPosterUrl(show.poster)
    : show.tmdbPosterUrl
    ? getTmdbPosterUrl(show.tmdbPosterUrl)
    : null;

  const handlePlayEpisode = (ep: TvEpisode, verId?: string) => {
    const targetVerId = verId || (ep.versions?.[0]?.id ?? null);
    const ver = targetVerId ? ep.versions?.find((v) => v.id === targetVerId) : ep.versions?.[0];
    const byseEmbed = ver?.byse?.embed_url ?? ver?.vidmoly?.embed_url ?? ep.byse?.embed_url ?? ep.vidmoly?.embed_url ?? null;
    const vidaraEmbed = ver?.vidara?.embed_url ?? ep.vidara?.embed_url ?? null;

    setActiveEpisode(ep);
    setSelectedVersionId(targetVerId);

    if (byseEmbed && vidaraEmbed) {
      setShowServerChoiceModal(true);
    } else if (vidaraEmbed) {
      setWebPlayerSource('vidara');
      setShowWebPlayer(true);
    } else if (byseEmbed) {
      setWebPlayerSource('byse');
      setShowWebPlayer(true);
    } else {
      setWebPlayerSource(null);
      setShowWebPlayer(true);
    }
  };

  const handleNextEpisode = () => {
    if (!activeEpisode) return;
    const currentIndex = episodes.findIndex((e) => e.id === activeEpisode.id);
    if (currentIndex >= 0 && currentIndex < episodes.length - 1) {
      const nextEp = episodes[currentIndex + 1];
      if (nextEp) {
        setActiveEpisode(nextEp);
        setSelectedVersionId(nextEp.versions?.[0]?.id ?? null);
      }
    } else {
      // Check next season
      const currentSeasonIndex = show.seasons.findIndex((s) => s.seasonNumber === selectedSeasonNumber);
      if (currentSeasonIndex >= 0 && currentSeasonIndex < show.seasons.length - 1) {
        const nextSeason = show.seasons[currentSeasonIndex + 1];
        if (nextSeason) {
          setSelectedSeasonNumber(nextSeason.seasonNumber);
          if (nextSeason.episodes.length > 0 && nextSeason.episodes[0]) {
            const nextEp = nextSeason.episodes[0];
            setActiveEpisode(nextEp);
            setSelectedVersionId(nextEp.versions?.[0]?.id ?? null);
          }
        }
      }
    }
  };

  const handlePrevEpisode = () => {
    if (!activeEpisode) return;
    const currentIndex = episodes.findIndex((e) => e.id === activeEpisode.id);
    if (currentIndex > 0) {
      const prevEp = episodes[currentIndex - 1];
      if (prevEp) {
        setActiveEpisode(prevEp);
        setSelectedVersionId(prevEp.versions?.[0]?.id ?? null);
      }
    }
  };

  const handleCopyLink = (ep: TvEpisode) => {
    const vStream = selectedVersionId && ep.versions?.find((v) => v.id === selectedVersionId)?.stream;
    fetchSignedEpisodeStreamUrl(ep.id, selectedVersionId).then(async (url) => {
      const target = url || getDirectEpisodeStreamUrl(vStream || ep.stream);
      const fullUrl = target.startsWith('http') ? target : `${window.location.origin}${target}`;
      const ok = await copyToClipboard(fullUrl);
      if (ok) {
        setCopiedEpId(ep.id);
        setTimeout(() => setCopiedEpId(null), 2000);
      }
    });
  };

  const handleVlcPlaylist = (ep: TvEpisode) => {
    const vStream = selectedVersionId && ep.versions?.find((v) => v.id === selectedVersionId)?.stream;
    fetchSignedEpisodeStreamUrl(ep.id, selectedVersionId).then((url) => {
      const target = url || getDirectEpisodeStreamUrl(vStream || ep.stream);
      const fullUrl = target.startsWith('http') ? target : `${window.location.origin}${target}`;
      const m3uContent = `#EXTM3U\n#EXTINF:-1,${show.title} - S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')} - ${ep.title}\n${fullUrl}\n`;
      const blob = new Blob([m3uContent], { type: 'application/x-mpegurl' });
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `${show.title}-S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}.m3u`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(dlUrl);
    });
  };

  const handleToggleSound = () => {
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

  return (
    <motion.div
      variants={fadePageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      className="min-h-screen text-[#f0ede8]"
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
                key={`${trailerUrl ?? getTrailerUrl(show)}|${trailerNonce}`}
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
                <source src={trailerUrl ?? getTrailerUrl(show)} type="video/mp4" />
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
              alt={show.title}
              className="w-full h-full object-cover"
            />
          )}

          {/* Pure color fallback if no backdrop either */}
          {trailerFailed && !backdropUrl && (
            <div
              className="w-full h-full"
              style={{ background: 'linear-gradient(135deg, var(--theme-surface, #161311), var(--theme-bg, #0c0a09))' }}
            />
          )}
        </div>

        {/* Legibility overlays — bottom fades to solid theme bg so scrolling content stays readable */}
        <div className="absolute inset-0 detail-video-shade" />
        <div className="absolute inset-0 hero-gradient-side" />
        <div className="hero-ambient" />
        {/* Film frame edge effect */}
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
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'rgba(0,0,0,0.55)';
            e.currentTarget.style.color = 'rgba(255,255,255,0.7)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'rgba(0,0,0,0.4)';
            e.currentTarget.style.color = 'rgba(255,255,255,0.5)';
          }}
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
          {/* Series Header Section */}
          <motion.div
            variants={staggerContainer(0.06, 0.15)}
            initial="initial"
            animate="animate"
            className="flex flex-col md:flex-row gap-8 md:gap-12 mb-12"
          >
            {/* Poster Thumbnail with organic golden halo & depth */}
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
                    <img src={posterUrl} alt={show.title} className="w-full h-full object-cover" />
                  ) : (
                    <div
                      className="w-full h-full flex items-center justify-center"
                      style={{ backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)' }}
                    >
                      <svg className="w-16 h-16 opacity-20 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                        <rect x="2" y="7" width="20" height="15" rx="2.5" />
                        <polyline points="17 2 12 7 7 2" />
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

            {/* Title & Metadata */}
            <motion.div variants={fadeUp} className="flex-1 min-w-0 pt-2">
              <motion.div
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.2, duration: 0.5 }}
                className="flex items-center gap-3 mb-4"
              >
                <div className="w-8 h-[2px] rounded-full" style={{ background: 'linear-gradient(90deg, var(--theme-accent, #d4af37) 0%, transparent 100%)' }} />
                <span className="text-[10px] tracking-[0.25em] uppercase font-medium text-gold-metallic">
                  TV Series
                </span>
              </motion.div>

              <h1 className="text-3xl sm:text-5xl lg:text-6xl font-extrabold tracking-tight text-white mb-4 drop-shadow-md">
                {show.title}
              </h1>

              <div className="flex flex-wrap items-center gap-2 mb-4">
                <span className="px-2.5 py-1 rounded-lg text-xs font-bold tracking-wider uppercase bg-[#d4af37] text-black shadow-lg shadow-[#d4af37]/25">
                  TV SERIES
                </span>
                {show.firstAirYear > 0 && (
                  <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-[#110f0b] text-white/80 border border-white/10">
                    {show.firstAirYear}
                  </span>
                )}
                {show.contentRating && (
                  <RatingBadge rating={show.contentRating} size="md" />
                )}
                {show.rating && show.rating > 0 && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-[#110f0b] text-[#d4af37] border border-[#d4af37]/35">
                    <svg className="w-3.5 h-3.5 fill-current drop-shadow-[0_0_3px_rgba(212,175,55,0.5)]" viewBox="0 0 24 24">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    <span className="text-gold-metallic">{show.rating.toFixed(1)}</span>
                  </span>
                )}
                {show.seasons && (
                  <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-[#110f0b] text-white/70 border border-white/10">
                    {show.seasons.length} {show.seasons.length === 1 ? 'Season' : 'Seasons'}
                  </span>
                )}
                {episodes.length > 0 && <PlaybackSuitabilityCard video={episodes[0]!} />}
              </div>

              {show.genres && show.genres.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 mb-4">
                  {show.genres.map((g) => (
                    <span key={g} className="text-xs font-medium text-white/60 bg-white/5 px-2.5 py-1 rounded-md border border-white/5">
                      {g}
                    </span>
                  ))}
                </div>
              )}

              {show.overview && (
                <p className="text-sm sm:text-base text-white/70 max-w-3xl leading-relaxed">
                  {show.overview}
                </p>
              )}

              {/* Badges */}
              {show.badges && show.badges.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-5">
                  {show.badges.map((b) => (
                    <Badge key={b} type={b} />
                  ))}
                </div>
              )}
            </motion.div>
          </motion.div>

          {/* Main Content Area: Seasons & Episodes */}
          <div className="pb-16">

        {/* Season Selector Tabs with Sliding Apple Glass Indicator */}
        <LayoutGroup id="show-seasons">
          <div className="flex items-center gap-1.5 overflow-x-auto p-1.5 rounded-2xl apple-glass mb-8 scrollbar-none relative">
            {show.seasons.map((season) => {
              const isActive = selectedSeasonNumber === season.seasonNumber;
              return (
                <button
                  key={season.seasonNumber}
                  onClick={() => setSelectedSeasonNumber(season.seasonNumber)}
                  className={`relative px-5 py-2.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors duration-300 z-10 ${
                    isActive ? 'text-[#f7f5f0] font-bold drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]' : 'text-white/70 hover:text-white'
                  }`}
                >
                  {isActive && (
                    <motion.div
                      layoutId="activeSeasonTab"
                      className="absolute inset-0 rounded-xl gold-pill-active"
                      style={{ zIndex: -1 }}
                      transition={{ type: 'spring', damping: 26, stiffness: 360 }}
                    />
                  )}
                  {season.title || `Season ${season.seasonNumber}`} ({season.episodes?.length || 0})
                </button>
              );
            })}
          </div>
        </LayoutGroup>

        {/* Episodes List with Smooth Season Transition */}
        <AnimatePresence mode="wait">
          <motion.div
            key={selectedSeasonNumber}
            variants={staggerContainer(0.04, 0.05)}
            initial="initial"
            animate="animate"
            exit={{ opacity: 0, y: -6, transition: { duration: 0.15 } }}
            className="space-y-4"
          >
            {episodes.map((ep) => {
              const stillUrl = ep.stillPath
                ? getTmdbBackdropUrl(ep.stillPath)
                : ep.tmdbStillUrl
                ? getTmdbBackdropUrl(ep.tmdbStillUrl)
                : backdropUrl;

              return (
                <motion.div
                  key={ep.id}
                  variants={fadeUp}
                  className="group relative rounded-2xl apple-glass-row p-4 sm:p-5 transition-all duration-300"
                >
                <div className="flex flex-col sm:flex-row items-start sm:items-center gap-5">
                  {/* Episode Thumbnail */}
                  <div
                    onClick={() => handlePlayEpisode(ep)}
                    className="relative w-full sm:w-56 aspect-video rounded-xl overflow-hidden bg-black/50 flex-shrink-0 cursor-pointer group/thumb border border-white/10"
                  >
                    {stillUrl ? (
                      <img
                        src={stillUrl}
                        alt={ep.title}
                        className="w-full h-full object-cover transition-transform duration-500 group-hover/thumb:scale-105"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-white/20">
                        <svg className="w-8 h-8 opacity-25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                          <rect x="2" y="2" width="20" height="20" rx="2" />
                          <line x1="7" y1="2" x2="7" y2="22" />
                          <line x1="17" y1="2" x2="17" y2="22" />
                          <line x1="2" y1="12" x2="22" y2="12" />
                        </svg>
                      </div>
                    )}
                    <div className="absolute inset-0 bg-black/30 group-hover/thumb:bg-black/10 transition-colors flex items-center justify-center">
                      <div className="w-12 h-12 rounded-full bg-[#d4af37] text-black flex items-center justify-center shadow-[0_4px_16px_rgba(212,175,55,0.4)] transform group-hover/thumb:scale-110 transition-transform">
                        <svg className="w-6 h-6 ml-0.5" fill="currentColor" viewBox="0 0 24 24">
                          <path d="M8 5v14l11-7z" />
                        </svg>
                      </div>
                    </div>
                    {ep.duration > 0 && (
                      <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-md apple-glass-capsule text-[10px] font-mono text-white/90 !p-0.5 !px-2">
                        {formatDuration(ep.duration)}
                      </div>
                    )}
                  </div>

                  {/* Episode Details */}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1.5">
                      <span className="text-xs font-mono font-bold text-[#d4af37]">
                        EPISODE {ep.episodeNumber}
                      </span>
                      {ep.airDate && (
                        <span className="text-xs text-white/40 font-mono">
                          • {ep.airDate}
                        </span>
                      )}
                      {ep.rating && ep.rating > 0 && (
                        <span className="inline-flex items-center gap-1 text-xs text-[#d4af37] font-medium ml-1">
                          <svg className="w-3 h-3 fill-current drop-shadow-[0_0_3px_rgba(212,175,55,0.5)]" viewBox="0 0 24 24">
                            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                          </svg>
                          <span className="text-gold-metallic">{ep.rating.toFixed(1)}</span>
                        </span>
                      )}
                    </div>

                    <h3 className="text-lg font-bold text-white group-hover:text-[#d4af37] transition-colors truncate">
                      {ep.title}
                    </h3>

                    {ep.overview && (
                      <p className="text-xs sm:text-sm text-white/60 mt-1.5 line-clamp-2 leading-relaxed">
                        {ep.overview}
                      </p>
                    )}

                    {/* Tech Badges & Specs */}
                    <div className="flex flex-wrap items-center gap-2 mt-3 text-xs text-white/40">
                      <span className="font-mono">{ep.resolution || '1080p'}</span>
                      <span>•</span>
                      <span className="font-mono uppercase">{ep.codec || 'HEVC'}</span>
                      {ep.fileSize > 0 && (
                        <>
                          <span>•</span>
                          <span className="font-mono">{formatFileSize(ep.fileSize)}</span>
                        </>
                      )}
                      {ep.badges && ep.badges.map((b) => (
                        <span key={b} className="apple-glass-capsule text-[10px] font-bold text-[#d4af37] !p-0.5 !px-2">
                          {b}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Actions (Watch + External Players) */}
                  <div className="flex sm:flex-col items-center sm:items-end gap-2 w-full sm:w-auto pt-3 sm:pt-0 border-t sm:border-t-0 border-white/5">
                    <GoldButton
                      onClick={() => handlePlayEpisode(ep)}
                      size="sm"
                      className="flex-1 sm:flex-none rounded-xl"
                      innerClassName="px-4 py-2"
                    >
                      <svg className="w-3.5 h-3.5 relative z-10 text-[#dea42b]" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                      <span className="relative z-10 text-xs font-bold text-[#f7f5f0]">Watch Episode</span>
                    </GoldButton>

                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => {
                          const hasEmbed = Boolean(ep.vidara?.embed_url || ep.byse?.embed_url || ep.vidmoly?.embed_url || ep.versions?.some(v => v.vidara?.embed_url || v.byse?.embed_url));
                          if (hasEmbed) {
                            handlePlayEpisode(ep, selectedVersionId ?? undefined);
                            return;
                          }
                          handleVlcPlaylist(ep);
                        }}
                        title="Open in VLC"
                        className="apple-glass-capsule text-xs font-mono text-white/70"
                      >
                        VLC
                      </button>
                      <button
                        onClick={() => {
                          const vStream = selectedVersionId && ep.versions?.find((v) => v.id === selectedVersionId)?.stream;
                          const hasEmbed = Boolean(ep.vidara?.embed_url || ep.byse?.embed_url || ep.vidmoly?.embed_url || ep.versions?.some(v => v.vidara?.embed_url || v.byse?.embed_url));
                          if (hasEmbed) {
                            handlePlayEpisode(ep, selectedVersionId ?? undefined);
                            return;
                          }
                          fetchSignedEpisodeStreamUrl(ep.id, selectedVersionId).then((url) => {
                            const target = url || getDirectEpisodeStreamUrl(vStream || ep.stream);
                            const fullUrl = target.startsWith('http') ? target : `${window.location.origin}${target}`;
                            window.location.href = `iina://weblink?url=${encodeURIComponent(fullUrl)}`;
                          });
                        }}
                        title="Open in IINA"
                        className="apple-glass-capsule text-xs font-mono text-white/70"
                      >
                        IINA
                      </button>
                      <button
                        onClick={() => handleCopyLink(ep)}
                        title="Copy Stream URL"
                        className="apple-glass-capsule text-xs font-mono text-white/70 !px-2.5"
                      >
                        {copiedEpId === ep.id ? (
                          <svg className="w-3.5 h-3.5 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                          </svg>
                        ) : (
                          <svg className="w-3.5 h-3.5 text-white/60" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                          </svg>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </motion.div>
            );
          })}
          </motion.div>
        </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Web Player Modal with TV Show Queue Support */}
      {showWebPlayer && activeEpisode && (
        <WebPlayer
          streamUrl={signedStreamUrl}
          byseEmbedUrl={
            (selectedVersionId
              ? activeEpisode.versions?.find((v) => v.id === selectedVersionId)?.byse?.embed_url ??
                activeEpisode.versions?.find((v) => v.id === selectedVersionId)?.vidmoly?.embed_url
              : null) ??
            activeEpisode.byse?.embed_url ??
            activeEpisode.vidmoly?.embed_url ??
            null
          }
          vidaraEmbedUrl={
            (selectedVersionId
              ? activeEpisode.versions?.find((v) => v.id === selectedVersionId)?.vidara?.embed_url
              : null) ??
            activeEpisode.vidara?.embed_url ??
            null
          }
          version={{
            id: activeEpisode.id,
            label: `${show.title} S${activeEpisode.seasonNumber}E${activeEpisode.episodeNumber}`,
            stream: activeEpisode.stream,
            resolution: activeEpisode.resolution,
            codec: activeEpisode.codec,
            bitrate: activeEpisode.bitrate,
            fps: activeEpisode.fps,
            hdr: activeEpisode.hdr,
            dolbyVision: activeEpisode.dolbyVision,
            container: activeEpisode.container,
            fileSize: activeEpisode.fileSize,
            audioTracks: activeEpisode.audioTracks,
            subtitleTracks: activeEpisode.subtitleTracks,
            badges: activeEpisode.badges,
            vidmoly: activeEpisode.vidmoly,
            byse: activeEpisode.byse,
            vidara: activeEpisode.vidara,
          }}
          posterUrl={backdropUrl || undefined}
          tvShow={{
            showId: show.id,
            showTitle: show.title,
            seasonNumber: activeEpisode.seasonNumber,
            episodeNumber: activeEpisode.episodeNumber,
            episodeTitle: activeEpisode.title,
            episodes: episodes.map((e) => ({
              id: e.id,
              seasonNumber: e.seasonNumber,
              episodeNumber: e.episodeNumber,
              title: e.title,
            })),
            onSelectEpisode: (epId) => {
              const target = episodes.find((e) => e.id === epId);
              if (target) {
                setActiveEpisode(target);
                setSelectedVersionId(target.versions?.[0]?.id ?? null);
              }
            },
            onNextEpisode: handleNextEpisode,
            onPrevEpisode: handlePrevEpisode,
          }}
          initialSource={webPlayerSource}
          onClose={() => {
            setShowWebPlayer(false);
            setWebPlayerSource(null);
          }}
        />
      )}

      {showServerChoiceModal && activeEpisode && show && (
        <ServerChoiceModal
          isOpen={showServerChoiceModal}
          onClose={() => setShowServerChoiceModal(false)}
          onSelect={(source) => {
            setShowServerChoiceModal(false);
            setWebPlayerSource(source);
            setShowWebPlayer(true);
          }}
          title={`${show.title} - S${activeEpisode.seasonNumber}E${activeEpisode.episodeNumber}: ${activeEpisode.title}`}
          hasVidara={Boolean(
            (selectedVersionId ? activeEpisode.versions?.find((v) => v.id === selectedVersionId)?.vidara?.embed_url : null) ??
            activeEpisode.vidara?.embed_url
          )}
          hasByse={Boolean(
            (selectedVersionId ? activeEpisode.versions?.find((v) => v.id === selectedVersionId)?.byse?.embed_url ?? activeEpisode.versions?.find((v) => v.id === selectedVersionId)?.vidmoly?.embed_url : null) ??
            activeEpisode.byse?.embed_url ?? activeEpisode.vidmoly?.embed_url
          )}
          activeSource={webPlayerSource}
        />
      )}
    </motion.div>
  );
}
