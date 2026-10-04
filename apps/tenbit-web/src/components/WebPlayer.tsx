import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import type { Movie, MovieVersion, EpisodeVersion } from '../types';
import ServerChoiceModal from './ServerChoiceModal';
import { savePlaybackProgress, getPlaybackProgress, formatDuration } from '../lib/storage';

export interface TvShowPlayerContext {
  showId?: string;
  showTitle: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeTitle: string;
  episodes: Array<{
    id: string;
    seasonNumber: number;
    episodeNumber: number;
    title: string;
  }>;
  onSelectEpisode: (episodeId: string) => void;
  onNextEpisode?: () => void;
  onPrevEpisode?: () => void;
}

interface WebPlayerProps {
  movie?: Movie;
  version?: MovieVersion | EpisodeVersion | null;
  onClose: () => void;
  byseEmbedUrl?: string | null;
  vidaraEmbedUrl?: string | null;
  vidmolyEmbedUrl?: string | null;
  streamUrl?: string | null;
  posterUrl?: string | null;
  tvShow?: TvShowPlayerContext | null;
  initialSource?: 'vidara' | 'byse' | null;
}

export default function WebPlayer({
  movie,
  version,
  onClose,
  byseEmbedUrl,
  vidaraEmbedUrl,
  vidmolyEmbedUrl,
  streamUrl,
  posterUrl,
  tvShow,
  initialSource = null,
}: WebPlayerProps) {
  const [showEpisodeDrawer, setShowEpisodeDrawer] = useState(false);
  const [isPlaying, setIsPlaying] = useState(true);
  const [selectedSource, setSelectedSource] = useState<'vidara' | 'byse' | null>(initialSource ?? null);
  const [showServerModal, setShowServerModal] = useState(false);
  const [resumeToast, setResumeToast] = useState<string | null>(null);
  const [hasRestoredProgress, setHasRestoredProgress] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastSaveTimeRef = useRef(0);

  const title = tvShow
    ? `${tvShow.showTitle} - S${String(tvShow.seasonNumber).padStart(2, '0')}E${String(tvShow.episodeNumber).padStart(2, '0')} - ${tvShow.episodeTitle}`
    : movie?.title || 'TenBit Player';

  const rawByseUrl =
    byseEmbedUrl ??
    vidmolyEmbedUrl ??
    (version as any)?.byse?.embed_url ??
    (version as any)?.vidmoly?.embed_url ??
    movie?.byse?.embed_url ??
    movie?.vidmoly?.embed_url ??
    null;

  const byseUrl = rawByseUrl?.replace(/^https?:\/\/byse\.sx\/e\//i, 'https://bysefujedu.com/e/') || null;

  const vidaraUrl =
    vidaraEmbedUrl ??
    (version as any)?.vidara?.embed_url ??
    movie?.vidara?.embed_url ??
    null;

  const sources: Array<{ id: 'vidara' | 'byse'; label: string; url: string }> = [];
  if (vidaraUrl) {
    sources.push({ id: 'vidara', label: 'Server 1 (Vidara)', url: vidaraUrl });
  }
  if (byseUrl) {
    sources.push({ id: 'byse', label: sources.length === 0 ? 'Server 1 (Byse)' : 'Server 2 (Byse)', url: byseUrl });
  }

  // If initialSource updates from props, sync state
  useEffect(() => {
    if (initialSource) {
      setSelectedSource(initialSource);
    }
  }, [initialSource]);

  // When sources exist:
  // - If user has explicitly chosen a source, use it
  // - If only 1 source exists, default to it
  // - If multiple sources exist and user has not chosen, keep null so modal shows
  const activeSource = (selectedSource && sources.some((s) => s.id === selectedSource))
    ? selectedSource
    : (sources.length === 1 ? sources[0]?.id ?? null : null);

  const activeEmbedUrl = sources.find((s) => s.id === activeSource)?.url ?? null;

  const currentStreamUrl = streamUrl || (version ? `/api/dl/${encodeURIComponent(version.stream)}` : null);

  const isModalOpen = showServerModal || (sources.length > 1 && !activeSource);

  const handleModalClose = () => {
    setShowServerModal(false);
    if (!activeSource && sources.length > 1) {
      onClose();
    }
  };

  const handleModalSelect = (source: 'vidara' | 'byse') => {
    setSelectedSource(source);
    setShowServerModal(false);
  };

  const saveProgress = useCallback((currentTime: number, duration: number) => {
    if (currentTime < 5 || duration <= 0) return;
    const now = Date.now();
    if (now - lastSaveTimeRef.current < 4000) return;
    lastSaveTimeRef.current = now;

    const contentId = tvShow?.showId || movie?.id || '';
    if (!contentId) return;

    const currentEp = tvShow?.episodes.find(
      (e) => e.seasonNumber === tvShow.seasonNumber && e.episodeNumber === tvShow.episodeNumber
    );

    savePlaybackProgress({
      id: contentId,
      type: tvShow ? 'show' : 'movie',
      title: tvShow ? tvShow.showTitle : (movie?.title || 'Unknown'),
      poster: posterUrl,
      currentTime,
      duration,
      seasonNumber: tvShow?.seasonNumber,
      episodeNumber: tvShow?.episodeNumber,
      episodeTitle: tvShow?.episodeTitle,
      episodeId: currentEp?.id,
      detailUrl: tvShow
        ? `/show/${encodeURIComponent(contentId)}?season=${tvShow.seasonNumber}&episode=${tvShow.episodeNumber}`
        : `/movie/${encodeURIComponent(contentId)}`,
    });
  }, [tvShow, movie, posterUrl]);

  // Listen to iframe playback progress
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!event.data) return;
      if (
        event.data.type === 'byse-progress' ||
        event.data.event === 'timeupdate' ||
        event.data.type === 'progress'
      ) {
        const currentTime = Number(event.data.currentTime || event.data.progress || event.data.time || 0);
        const duration = Number(event.data.duration || 0);
        if (currentTime > 5 && duration > 0) {
          saveProgress(currentTime, duration);
        }
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [saveProgress]);

  // Handle native video loaded metadata to restore position
  const handleLoadedMetadata = () => {
    if (!videoRef.current || hasRestoredProgress) return;
    const contentId = tvShow?.showId || movie?.id || '';
    const currentEp = tvShow?.episodes.find(
      (e) => e.seasonNumber === tvShow.seasonNumber && e.episodeNumber === tvShow.episodeNumber
    );
    const saved = getPlaybackProgress(contentId, currentEp?.id);
    if (saved && saved.currentTime > 10 && saved.currentTime < videoRef.current.duration - 60) {
      videoRef.current.currentTime = saved.currentTime;
      setResumeToast(`Resumed from ${formatDuration(saved.currentTime)}`);
      setHasRestoredProgress(true);
      setTimeout(() => setResumeToast(null), 3500);
    }
  };

  const handleTimeUpdate = () => {
    if (!videoRef.current) return;
    saveProgress(videoRef.current.currentTime, videoRef.current.duration);
  };

  // Lock body scroll while player is active
  useEffect(() => {
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isModalOpen) {
          handleModalClose();
        } else if (showEpisodeDrawer) {
          setShowEpisodeDrawer(false);
        } else {
          onClose();
        }
      } else if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
        if (videoRef.current) {
          e.preventDefault();
          if (videoRef.current.paused) {
            videoRef.current.play();
            setIsPlaying(true);
          } else {
            videoRef.current.pause();
            setIsPlaying(false);
          }
        }
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen?.().catch(() => {});
        } else {
          document.exitFullscreen?.().catch(() => {});
        }
      } else if (e.key === 'm' || e.key === 'M') {
        if (videoRef.current) {
          e.preventDefault();
          videoRef.current.muted = !videoRef.current.muted;
        }
      } else if (e.key === 'ArrowRight') {
        if (videoRef.current) {
          e.preventDefault();
          videoRef.current.currentTime = Math.min(
            videoRef.current.duration,
            videoRef.current.currentTime + 10
          );
        }
      } else if (e.key === 'ArrowLeft') {
        if (videoRef.current) {
          e.preventDefault();
          videoRef.current.currentTime = Math.max(
            0,
            videoRef.current.currentTime - 10
          );
        }
      } else if (e.key === 'n' && tvShow?.onNextEpisode) {
        tvShow.onNextEpisode();
      } else if (e.key === 'p' && tvShow?.onPrevEpisode) {
        tvShow.onPrevEpisode();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, showEpisodeDrawer, tvShow, isPlaying, isModalOpen, activeSource, sources.length]);

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[99999] bg-black select-none font-sans overflow-hidden"
    >
      <div className="relative w-full h-full flex items-center justify-center bg-black">
        {/* Ambient poster blur background */}
        {posterUrl && (
          <div
            className="absolute inset-0 bg-cover bg-center filter blur-3xl opacity-25 pointer-events-none scale-110"
            style={{ backgroundImage: `url(${posterUrl})` }}
          />
        )}

        {/* Persistent Top Header Bar */}
        <div className="absolute top-0 left-0 right-0 z-40 flex justify-between items-center p-4 sm:p-6 bg-gradient-to-b from-black/95 via-black/60 to-transparent pointer-events-none">
          <div className="flex items-center gap-3 pointer-events-auto">
            <button
              onClick={onClose}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 hover:scale-105 bg-white/10 hover:bg-white/20 backdrop-blur-xl border border-white/10 text-[#f0ede8]"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
              </svg>
              <span>Back</span>
            </button>

            {tvShow && (
              <button
                onClick={() => setShowEpisodeDrawer(!showEpisodeDrawer)}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 hover:scale-105 backdrop-blur-xl border ${
                  showEpisodeDrawer
                    ? 'bg-[#c8945c] text-black border-[#c8945c]'
                    : 'bg-white/10 hover:bg-white/20 text-[#f0ede8] border-white/10'
                }`}
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 10h16M4 14h16M4 18h16" />
                </svg>
                <span>Episodes</span>
              </button>
            )}

            {sources.length > 1 && (
              <div className="flex items-center bg-black/60 backdrop-blur-xl border border-white/15 rounded-xl p-1 gap-1">
                {sources.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => setSelectedSource(s.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                      activeSource === s.id
                        ? 'bg-[#c8945c] text-black shadow-md font-bold'
                        : 'text-[#f0ede8]/70 hover:text-[#f0ede8] hover:bg-white/10'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${activeSource === s.id ? 'bg-black' : (s.id === 'vidara' ? 'bg-amber-400' : 'bg-cyan-400')}`} />
                    <span>{s.id === 'vidara' ? 'Server 1 (Vidara)' : 'Server 2 (Byse)'}</span>
                  </button>
                ))}
                <button
                  onClick={() => setShowServerModal(true)}
                  title="Compare Servers"
                  className="px-2 py-1.5 rounded-lg text-xs text-white/50 hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span className="hidden md:inline">Compare</span>
                </button>
              </div>
            )}
          </div>

          <div className="text-center max-w-xl truncate px-4 pointer-events-auto">
            <h2
              className="text-base sm:text-lg font-bold text-[#f0ede8] tracking-tight truncate drop-shadow"
            >
              {title}
            </h2>
            {version?.resolution && (
              <span className="text-xs font-mono text-[#c8945c] tracking-wider">
                {version.resolution} • {version.codec?.toUpperCase() || 'HEVC'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 pointer-events-auto">
            {tvShow?.onPrevEpisode && (
              <button
                onClick={tvShow.onPrevEpisode}
                title="Previous Episode (P)"
                className="p-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white backdrop-blur-xl border border-white/10 transition-all hover:scale-105"
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
              </button>
            )}
            {tvShow?.onNextEpisode && (
              <button
                onClick={tvShow.onNextEpisode}
                title="Next Episode (N)"
                className="p-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white backdrop-blur-xl border border-white/10 transition-all hover:scale-105"
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* Resume Position Toast */}
        <AnimatePresence>
          {resumeToast && (
            <motion.div
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -20, scale: 0.95 }}
              className="absolute top-20 z-50 px-4 py-2 rounded-2xl bg-black/85 backdrop-blur-md border border-[#c8945c]/50 text-[#c8945c] text-xs font-semibold shadow-2xl flex items-center gap-2 pointer-events-none"
            >
              <div className="w-2 h-2 rounded-full bg-[#c8945c] animate-pulse" />
              <span>{resumeToast}</span>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Video Player */}
        {activeEmbedUrl ? (
          <iframe
            key={activeEmbedUrl}
            src={activeEmbedUrl}
            className="w-full h-full border-0 relative z-10"
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            title={title}
          />
        ) : currentStreamUrl && sources.length === 0 ? (
          <video
            ref={videoRef}
            src={currentStreamUrl}
            poster={posterUrl || undefined}
            controls
            autoPlay
            playsInline
            preload="auto"
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onEnded={() => {
              if (tvShow?.onNextEpisode) {
                tvShow.onNextEpisode();
              }
            }}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            className="w-full h-full object-contain relative z-10"
          />
        ) : (
          <div className="text-center px-6 relative z-10">
            <div className="w-16 h-16 mx-auto mb-4 rounded-2xl flex items-center justify-center border border-white/10 bg-white/[0.03] text-[#c8945c]">
              <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.348a1.125 1.125 0 010 1.971l-11.54 6.347a1.125 1.125 0 01-1.667-.985V5.653z" />
              </svg>
            </div>
            <h3 className="text-xl font-bold text-[#f0ede8] mb-2">Select Streaming Server</h3>
            <p className="text-sm text-gray-400 max-w-md mx-auto leading-relaxed mb-6">
              Choose Server 1 (Vidara) or Server 2 (Byse) to begin playback.
            </p>
            {sources.length > 1 && (
              <button
                onClick={() => setShowServerModal(true)}
                className="px-6 py-3 rounded-2xl bg-[#c8945c] text-black font-bold text-sm hover:scale-105 transition-all shadow-lg"
              >
                Choose Server
              </button>
            )}
          </div>
        )}

        {/* Server Choice Modal */}
        <ServerChoiceModal
          isOpen={isModalOpen}
          onClose={handleModalClose}
          onSelect={handleModalSelect}
          title={title}
          hasVidara={Boolean(vidaraUrl)}
          hasByse={Boolean(byseUrl)}
          activeSource={activeSource}
        />

        {/* Episode Sidebar Drawer */}
        <AnimatePresence>
          {showEpisodeDrawer && tvShow && (
            <motion.div
              initial={{ opacity: 0, x: 300 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 300 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
              className="absolute top-0 right-0 bottom-0 w-80 sm:w-96 bg-[#0c0a09]/95 backdrop-blur-2xl border-l border-white/10 z-50 flex flex-col shadow-2xl"
            >
              <div className="flex items-center justify-between p-5 border-b border-white/10">
                <div>
                  <h3 className="font-bold text-white text-base">Episodes</h3>
                  <p className="text-xs text-[#c8945c]">
                    Season {tvShow.seasonNumber}
                  </p>
                </div>
                <button
                  onClick={() => setShowEpisodeDrawer(false)}
                  aria-label="Close episodes"
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white transition-colors"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
                {tvShow.episodes.map((ep) => {
                  const isCurrent =
                    ep.seasonNumber === tvShow.seasonNumber &&
                    ep.episodeNumber === tvShow.episodeNumber;

                  return (
                    <button
                      key={ep.id}
                      onClick={() => {
                        tvShow.onSelectEpisode(ep.id);
                        setShowEpisodeDrawer(false);
                      }}
                      className={`w-full text-left p-3 rounded-xl transition-all flex items-center justify-between ${
                        isCurrent
                          ? 'bg-[#c8945c] text-black font-semibold shadow-md'
                          : 'bg-white/[0.03] hover:bg-white/10 text-white/80'
                      }`}
                    >
                      <div className="min-w-0 flex-1 pr-3">
                        <span className={`text-[11px] font-mono block ${isCurrent ? 'text-black/70' : 'text-[#c8945c]'}`}>
                          EPISODE {ep.episodeNumber}
                        </span>
                        <span className="text-sm truncate block mt-0.5">
                          {ep.title}
                        </span>
                      </div>
                      {isCurrent && (
                        <span className="text-xs font-bold px-2 py-0.5 rounded-md bg-black/20 text-black">
                          PLAYING
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>,
    document.body
  );
}
