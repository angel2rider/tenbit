import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Movie, MovieVersion, EpisodeVersion } from '../types';

export interface TvShowPlayerContext {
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
  vidmolyEmbedUrl?: string | null;
  streamUrl?: string | null;
  posterUrl?: string | null;
  tvShow?: TvShowPlayerContext | null;
}

export default function WebPlayer({
  movie,
  version,
  onClose,
  vidmolyEmbedUrl,
  streamUrl,
  posterUrl,
  tvShow,
}: WebPlayerProps) {
  const [showEpisodeDrawer, setShowEpisodeDrawer] = useState(false);
  const [isPlaying, setIsPlaying] = useState(true);
  const [controlsVisible, setControlsVisible] = useState(true);
  const videoRef = useRef<HTMLVideoElement>(null);
  const controlsTimeoutRef = useRef<number | null>(null);

  const title = tvShow
    ? `${tvShow.showTitle} - S${String(tvShow.seasonNumber).padStart(2, '0')}E${String(tvShow.episodeNumber).padStart(2, '0')} - ${tvShow.episodeTitle}`
    : movie?.title || 'TenBit Player';

  const embedUrl =
    vidmolyEmbedUrl ??
    (version as any)?.vidmoly?.embed_url ??
    movie?.vidmoly?.embed_url ??
    null;

  const currentStreamUrl = streamUrl || (version ? `/api/dl/${encodeURIComponent(version.stream)}` : null);

  // Auto-hide controls timer
  const handleMouseMove = () => {
    setControlsVisible(true);
    if (controlsTimeoutRef.current) {
      window.clearTimeout(controlsTimeoutRef.current);
    }
    controlsTimeoutRef.current = window.setTimeout(() => {
      if (isPlaying) {
        setControlsVisible(false);
      }
    }, 3000);
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showEpisodeDrawer) {
          setShowEpisodeDrawer(false);
        } else {
          onClose();
        }
      } else if (e.key === ' ' || e.key === 'k') {
        if (videoRef.current) {
          if (videoRef.current.paused) {
            videoRef.current.play();
            setIsPlaying(true);
          } else {
            videoRef.current.pause();
            setIsPlaying(false);
          }
        }
      } else if (e.key === 'n' && tvShow?.onNextEpisode) {
        tvShow.onNextEpisode();
      } else if (e.key === 'p' && tvShow?.onPrevEpisode) {
        tvShow.onPrevEpisode();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, showEpisodeDrawer, tvShow, isPlaying]);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onMouseMove={handleMouseMove}
      className="fixed inset-0 z-[100] bg-black select-none font-sans overflow-hidden"
    >
      <div className="relative w-full h-full flex items-center justify-center bg-black">
        {/* Top Header Bar */}
        <AnimatePresence>
          {controlsVisible && (
            <motion.div
              initial={{ opacity: 0, y: -20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              transition={{ duration: 0.2 }}
              className="absolute top-0 left-0 right-0 z-40 flex justify-between items-center p-6 bg-gradient-to-b from-black/90 via-black/40 to-transparent pointer-events-none"
            >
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
            </motion.div>
          )}
        </AnimatePresence>

        {/* Video Player */}
        {embedUrl ? (
          <iframe
            src={embedUrl}
            className="w-full h-full border-0"
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            title={title}
          />
        ) : currentStreamUrl ? (
          <video
            ref={videoRef}
            src={currentStreamUrl}
            poster={posterUrl || undefined}
            controls
            autoPlay
            playsInline
            preload="auto"
            onEnded={() => {
              if (tvShow?.onNextEpisode) {
                tvShow.onNextEpisode();
              }
            }}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            className="w-full h-full object-contain"
          />
        ) : (
          <div className="text-center px-6">
            <div className="text-6xl mb-4 opacity-30">🎬</div>
            <h3 className="text-xl font-bold text-[#f0ede8] mb-2">Ready to Play</h3>
            <p className="text-sm text-gray-400 max-w-md mx-auto leading-relaxed">
              Playback is starting or please choose an episode to play.
            </p>
          </div>
        )}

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
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
                >
                  ✕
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
    </motion.div>
  );
}
