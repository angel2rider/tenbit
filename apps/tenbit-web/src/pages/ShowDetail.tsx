import { useState, useEffect, useLayoutEffect } from 'react';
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
} from '../lib/api';
import { formatDuration, formatFileSize } from '../lib/storage';
import type { TvShow, TvEpisode } from '../types';
import Badge from '../components/Badge';
import { FeaturedFilmSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { fadePageVariants, fadeUp, staggerContainer, CINEMATIC_EASE } from '../lib/motion';
import WebPlayer from '../components/WebPlayer';
import PlaybackSuitabilityCard from '../components/PlaybackSuitabilityCard';

export default function ShowDetail() {
  const { id } = useParams<{ id: string }>();
  const [show, setShow] = useState<TvShow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedSeasonNumber, setSelectedSeasonNumber] = useState<number>(1);
  const [activeEpisode, setActiveEpisode] = useState<TvEpisode | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [showWebPlayer, setShowWebPlayer] = useState(false);
  const [signedStreamUrl, setSignedStreamUrl] = useState<string | null>(null);
  const [copiedEpId, setCopiedEpId] = useState<string | null>(null);

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [id]);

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
          <div className="text-6xl mb-4 opacity-30">📺</div>
          <h2 className="text-2xl font-bold text-[color:var(--theme-text)] mb-2">
            TV Show Not Found
          </h2>
          <p style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' }}>
            {error || `Show '${id}' could not be loaded.`}
          </p>
          <Link
            to="/"
            className="inline-block mt-6 px-6 py-3 rounded-2xl font-medium transition-all duration-300 hover:scale-105"
            style={{ backgroundColor: 'rgba(200, 148, 92, 0.15)', color: '#c8945c' }}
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
    setActiveEpisode(ep);
    setSelectedVersionId(verId || (ep.versions?.[0]?.id ?? null));
    setShowWebPlayer(true);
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
    fetchSignedEpisodeStreamUrl(ep.id).then((url) => {
      const target = url || getDirectEpisodeStreamUrl(ep.stream);
      const fullUrl = target.startsWith('http') ? target : `${window.location.origin}${target}`;
      navigator.clipboard.writeText(fullUrl);
      setCopiedEpId(ep.id);
      setTimeout(() => setCopiedEpId(null), 2000);
    });
  };

  const handleVlcPlaylist = (ep: TvEpisode) => {
    fetchSignedEpisodeStreamUrl(ep.id).then((url) => {
      const target = url || getDirectEpisodeStreamUrl(ep.stream);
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

  return (
    <motion.div
      variants={fadePageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      className="min-h-screen text-[#f0ede8]"
    >
      {/* Hero Backdrop Section */}
      <section className="relative min-h-[55vh] lg:min-h-[65vh] flex items-end pb-12 overflow-hidden">
        {backdropUrl && (
          <div className="absolute inset-0 z-0">
            <img
              src={backdropUrl}
              alt={show.title}
              className="w-full h-full object-cover object-center brightness-60 contrast-110"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#0c0a09] via-[#0c0a09]/70 to-transparent" />
            <div className="absolute inset-0 bg-gradient-to-r from-[#0c0a09] via-transparent to-[#0c0a09]/60" />
          </div>
        )}

        <div className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 w-full pt-28">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-xs font-mono uppercase tracking-widest text-white/50 hover:text-[#c8945c] transition-colors mb-6"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
            Library
          </Link>

          <div className="flex flex-col md:flex-row gap-8 items-start">
            {/* Poster Thumbnail */}
            {posterUrl && (
              <div className="hidden md:block flex-shrink-0 w-48 rounded-2xl overflow-hidden shadow-2xl shadow-black/80 border border-white/10">
                <img src={posterUrl} alt={show.title} className="w-full h-full object-cover aspect-[2/3]" />
              </div>
            )}

            {/* Title & Metadata */}
            <div className="flex-1">
              <div className="flex flex-wrap items-center gap-2 mb-3">
                <span className="px-2.5 py-1 rounded-lg text-xs font-bold tracking-wider uppercase bg-[#c8945c] text-black shadow-lg shadow-[#c8945c]/20">
                  TV SERIES
                </span>
                {show.firstAirYear > 0 && (
                  <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-white/10 backdrop-blur-md text-white/80 border border-white/10">
                    {show.firstAirYear}
                  </span>
                )}
                {show.rating && show.rating > 0 && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-white/10 backdrop-blur-md text-[#c8945c] border border-[#c8945c]/30">
                    <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    {show.rating.toFixed(1)}
                  </span>
                )}
                {show.seasons && (
                  <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-white/10 backdrop-blur-md text-white/70 border border-white/10">
                    {show.seasons.length} {show.seasons.length === 1 ? 'Season' : 'Seasons'}
                  </span>
                )}
              </div>

              <h1 className="text-3xl sm:text-5xl lg:text-6xl font-extrabold tracking-tight text-white mb-4 drop-shadow-md">
                {show.title}
              </h1>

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
                <p className="text-sm sm:text-base text-white/70 max-w-3xl leading-relaxed line-clamp-3 md:line-clamp-4">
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
            </div>
          </div>
        </div>
      </section>

      {/* Main Content Area: Seasons & Episodes */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
        {/* Playback Compatibility & Network Speed Check */}
        {episodes.length > 0 && (
          <div className="mb-8">
            <PlaybackSuitabilityCard video={episodes[0]!} />
          </div>
        )}

        {/* Season Selector Tabs with Sliding Indicator */}
        <LayoutGroup id="show-seasons">
          <div className="flex items-center gap-2 overflow-x-auto pb-4 mb-8 border-b border-white/10 scrollbar-none relative">
            {show.seasons.map((season) => {
              const isActive = selectedSeasonNumber === season.seasonNumber;
              return (
                <button
                  key={season.seasonNumber}
                  onClick={() => setSelectedSeasonNumber(season.seasonNumber)}
                  className={`relative px-5 py-2.5 rounded-2xl text-sm font-semibold whitespace-nowrap transition-colors duration-300 z-10 ${
                    isActive ? 'text-black font-bold' : 'text-white/70 hover:text-white'
                  }`}
                >
                  {isActive && (
                    <motion.div
                      layoutId="activeSeasonTab"
                      className="absolute inset-0 bg-[#c8945c] rounded-2xl shadow-lg shadow-[#c8945c]/25"
                      style={{ zIndex: -1 }}
                      transition={{ type: 'spring', damping: 25, stiffness: 350 }}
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
                  className="group relative rounded-2xl bg-white/[0.03] hover:bg-white/[0.06] border border-white/5 hover:border-white/15 p-4 sm:p-5 transition-all duration-300 backdrop-blur-md"
                >
                <div className="flex flex-col sm:flex-row items-start sm:items-center gap-5">
                  {/* Episode Thumbnail */}
                  <div
                    onClick={() => handlePlayEpisode(ep)}
                    className="relative w-full sm:w-56 aspect-video rounded-xl overflow-hidden bg-black/40 flex-shrink-0 cursor-pointer group/thumb"
                  >
                    {stillUrl ? (
                      <img
                        src={stillUrl}
                        alt={ep.title}
                        className="w-full h-full object-cover transition-transform duration-500 group-hover/thumb:scale-105"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-white/20 text-3xl">
                        🎬
                      </div>
                    )}
                    <div className="absolute inset-0 bg-black/30 group-hover/thumb:bg-black/10 transition-colors flex items-center justify-center">
                      <div className="w-12 h-12 rounded-full bg-[#c8945c]/90 text-black flex items-center justify-center shadow-lg transform group-hover/thumb:scale-110 transition-transform">
                        <svg className="w-6 h-6 ml-0.5" fill="currentColor" viewBox="0 0 24 24">
                          <path d="M8 5v14l11-7z" />
                        </svg>
                      </div>
                    </div>
                    {ep.duration > 0 && (
                      <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-md bg-black/80 text-[10px] font-mono text-white/80 backdrop-blur-sm">
                        {formatDuration(ep.duration)}
                      </div>
                    )}
                  </div>

                  {/* Episode Details */}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1.5">
                      <span className="text-xs font-mono font-bold text-[#c8945c]">
                        EPISODE {ep.episodeNumber}
                      </span>
                      {ep.airDate && (
                        <span className="text-xs text-white/40 font-mono">
                          • {ep.airDate}
                        </span>
                      )}
                      {ep.rating && ep.rating > 0 && (
                        <span className="inline-flex items-center gap-1 text-xs text-[#c8945c] font-medium ml-1">
                          ★ {ep.rating.toFixed(1)}
                        </span>
                      )}
                    </div>

                    <h3 className="text-lg font-bold text-white group-hover:text-[#c8945c] transition-colors truncate">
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
                        <span key={b} className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#c8945c]/10 text-[#c8945c] border border-[#c8945c]/20">
                          {b}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Actions (Watch + External Players) */}
                  <div className="flex sm:flex-col items-center sm:items-end gap-2 w-full sm:w-auto pt-3 sm:pt-0 border-t sm:border-t-0 border-white/5">
                    <button
                      onClick={() => handlePlayEpisode(ep)}
                      className="flex-1 sm:flex-none px-4 py-2 rounded-xl text-xs font-bold bg-[#c8945c] text-black hover:bg-[#d6a56e] transition-all duration-300 shadow-md flex items-center justify-center gap-1.5"
                    >
                      <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                      Watch
                    </button>

                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => handleVlcPlaylist(ep)}
                        title="Open in VLC"
                        className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white text-xs font-mono transition-colors border border-white/5"
                      >
                        VLC
                      </button>
                      <button
                        onClick={() => {
                          fetchSignedEpisodeStreamUrl(ep.id).then((url) => {
                            const target = url || getDirectEpisodeStreamUrl(ep.stream);
                            const fullUrl = target.startsWith('http') ? target : `${window.location.origin}${target}`;
                            window.location.href = `iina://weblink?url=${encodeURIComponent(fullUrl)}`;
                          });
                        }}
                        title="Open in IINA"
                        className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white text-xs font-mono transition-colors border border-white/5"
                      >
                        IINA
                      </button>
                      <button
                        onClick={() => handleCopyLink(ep)}
                        title="Copy Stream URL"
                        className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white text-xs transition-colors border border-white/5"
                      >
                        {copiedEpId === ep.id ? '✓' : '🔗'}
                      </button>
                    </div>
                  </div>
                </div>
              </motion.div>
            );
          })}
          </motion.div>
        </AnimatePresence>
      </section>

      {/* Web Player Modal with TV Show Queue Support */}
      {showWebPlayer && activeEpisode && signedStreamUrl && (
        <WebPlayer
          streamUrl={signedStreamUrl}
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
          }}
          posterUrl={backdropUrl || undefined}
          tvShow={{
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
          onClose={() => setShowWebPlayer(false)}
        />
      )}
    </motion.div>
  );
}
