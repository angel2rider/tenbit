import React, { useRef, useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Movie, MovieVersion, SubtitleTrack, AudioTrack } from '../types';
import { fetchProgress, saveProgressRemote } from '../lib/api';

interface WebPlayerProps {
  movie: Movie;
  version: MovieVersion | null;
  streamUrl: string;
  posterUrl: string | null;
  onClose: () => void;
  /** Optional vidmoly CDN embed URL — when present, the player defaults to it. */
  vidmolyEmbedUrl?: string | null;
}

export default function WebPlayer({ movie, version, streamUrl, posterUrl, onClose, vidmolyEmbedUrl }: WebPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Core Playback State
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [playbackRate, setPlaybackRate] = useState(1);

  // Menus & Popups State
  const [activeMenu, setActiveMenu] = useState<'subtitles' | 'audio' | 'speed' | 'shortcuts' | null>(null);

  // Tracks State
  const targetMovie = version || movie;
  const subtitleTracks: SubtitleTrack[] = targetMovie.subtitleTracks || [];
  const audioTracks: AudioTrack[] = targetMovie.audioTracks || [];

  const [selectedSubIndex, setSelectedSubIndex] = useState<number | 'off'>('off');
  const [selectedAudioIndex, setSelectedAudioIndex] = useState<number>(0);

  // Scrub Hover State
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState<number>(0);

  // Flash Feedback Action (e.g. +10s / -10s / play / pause)
  const [flashAction, setFlashAction] = useState<string | null>(null);
  const flashTimeout = useRef<number | null>(null);

  const hideControlsTimeout = useRef<number | null>(null);

  const triggerFlash = (label: string) => {
    setFlashAction(label);
    if (flashTimeout.current !== null) window.clearTimeout(flashTimeout.current);
    flashTimeout.current = window.setTimeout(() => setFlashAction(null), 600);
  };

  const resetHideControls = () => {
    setShowControls(true);
    if (hideControlsTimeout.current !== null) {
      window.clearTimeout(hideControlsTimeout.current);
    }
    if (isPlaying && !activeMenu) {
      hideControlsTimeout.current = window.setTimeout(() => {
        setShowControls(false);
      }, 3500);
    }
  };

  useEffect(() => {
    const handleMouseMove = () => resetHideControls();
    document.addEventListener('mousemove', handleMouseMove);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      if (hideControlsTimeout.current !== null) window.clearTimeout(hideControlsTimeout.current);
    };
  }, [isPlaying, activeMenu]);

  // Load progress from D1 (source of truth) with localStorage as a fast
  // fallback — playback resumes across devices at the same spot.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    const apply = (time: number) => {
      if (!cancelled && video && time > 0 && (video.duration === 0 || time < video.duration)) {
        video.currentTime = time;
      }
    };
    const local = localStorage.getItem(`tenbit_progress_${movie.id}`);
    if (local) apply(parseFloat(local));
    fetchProgress()
      .then((entries) => {
        const entry = entries.find((e) => e.movieId === movie.id);
        if (entry && entry.position > 0) apply(entry.position);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [movie.id, streamUrl]);

  const saveProgress = (time: number) => {
    // Local cache first (instant), then persist to D1 so other devices resume.
    localStorage.setItem(`tenbit_progress_${movie.id}`, time.toString());
    saveProgressRemote(movie.id, {
      versionId: version?.id || undefined,
      position: time,
      duration: videoRef.current?.duration || 0,
    });
  };

  // Playback Engine & Vidmoly Integration
  // The selected version may have its own vidmoly encode; fall back to the
  // movie-level entry (primary version's encode).
  const effectiveVidmolyEmbedUrl =
    vidmolyEmbedUrl ??
    version?.vidmoly?.embed_url ??
    movie.vidmoly?.embed_url ??
    null;
  const [playbackEngine, setPlaybackEngine] = useState<'vidmoly' | 'huggingface'>(effectiveVidmolyEmbedUrl ? 'vidmoly' : 'huggingface');

  // Native Media Engine Support
  const [supportsNativeAudioTracks, setSupportsNativeAudioTracks] = useState<boolean>(true);

  // Sync Subtitle Track Selection with HTML5 TextTracks
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const syncSubtitles = () => {
      const tracks = video.textTracks;
      if (!tracks || tracks.length === 0) return;
      for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i];
        if (!track) continue;
        if (selectedSubIndex === 'off') {
          track.mode = 'disabled';
        } else {
          track.mode = i === selectedSubIndex ? 'showing' : 'disabled';
        }
      }
    };

    syncSubtitles();
    video.addEventListener('loadedmetadata', syncSubtitles);
    const textTracks = video.textTracks;
    if (textTracks) {
      textTracks.addEventListener?.('change', syncSubtitles);
      textTracks.addEventListener?.('addtrack', syncSubtitles);
    }

    return () => {
      video.removeEventListener('loadedmetadata', syncSubtitles);
      if (textTracks) {
        textTracks.removeEventListener?.('change', syncSubtitles);
        textTracks.removeEventListener?.('addtrack', syncSubtitles);
      }
    };
  }, [selectedSubIndex, streamUrl]);

  // Sync Audio Track Selection (for engines supporting video.audioTracks)
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const domAudioTracks = (video as any).audioTracks;
    const hasSupport = !!domAudioTracks;
    setSupportsNativeAudioTracks(hasSupport);

    const syncAudio = () => {
      const tracks = (video as any).audioTracks;
      if (tracks && tracks.length > 0) {
        for (let i = 0; i < tracks.length; i++) {
          const track = tracks[i];
          if (!track) continue;
          track.enabled = i === selectedAudioIndex;
        }
      }
    };

    syncAudio();
    video.addEventListener('loadedmetadata', syncAudio);
    if (domAudioTracks) {
      domAudioTracks.addEventListener?.('change', syncAudio);
      domAudioTracks.addEventListener?.('addtrack', syncAudio);
    }

    return () => {
      video.removeEventListener('loadedmetadata', syncAudio);
      if (domAudioTracks) {
        domAudioTracks.removeEventListener?.('change', syncAudio);
        domAudioTracks.removeEventListener?.('addtrack', syncAudio);
      }
    };
  }, [selectedAudioIndex, streamUrl]);

  const togglePlay = () => {
    if (videoRef.current) {
      if (videoRef.current.paused) {
        videoRef.current.play().then(() => {
          setIsPlaying(true);
          triggerFlash('Play');
        }).catch(() => {});
      } else {
        videoRef.current.pause();
        setIsPlaying(false);
        triggerFlash('Pause');
      }
    }
  };

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen();
    } else {
      document.exitFullscreen();
    }
  };

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      const time = videoRef.current.currentTime;
      const dur = videoRef.current.duration || 1;
      setCurrentTime(time);
      setProgress((time / dur) * 100);

      // Buffer update
      if (videoRef.current.buffered.length > 0) {
        const bufEnd = videoRef.current.buffered.end(videoRef.current.buffered.length - 1);
        setBuffered((bufEnd / dur) * 100);
      }

      if (Math.floor(time) % 5 === 0) {
        saveProgress(time);
      }
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const pct = parseFloat(e.target.value);
    if (videoRef.current) {
      const newTime = (pct / 100) * (videoRef.current.duration || 1);
      videoRef.current.currentTime = newTime;
      setProgress(pct);
    }
  };

  const skipTime = (seconds: number) => {
    if (videoRef.current) {
      videoRef.current.currentTime += seconds;
      triggerFlash(seconds > 0 ? `+${seconds}s` : `${seconds}s`);
    }
  };

  const formatTime = (seconds: number) => {
    if (isNaN(seconds) || seconds < 0) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) {
      return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  // Keyboard Navigation & Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (activeMenu) {
          setActiveMenu(null);
        } else if (document.fullscreenElement) {
          document.exitFullscreen();
        } else {
          onClose();
        }
      } else if (e.key === ' ' || e.key === 'k') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'f') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === 'm') {
        e.preventDefault();
        if (videoRef.current) {
          videoRef.current.muted = !videoRef.current.muted;
          setIsMuted(videoRef.current.muted);
          triggerFlash(videoRef.current.muted ? 'Muted' : 'Unmuted');
        }
      } else if (e.key === 'c') {
        e.preventDefault();
        setSelectedSubIndex((prev) => (prev === 'off' ? 0 : 'off'));
        triggerFlash(selectedSubIndex === 'off' ? 'Subtitles On' : 'Subtitles Off');
      } else if (e.key === 'ArrowRight') {
        skipTime(10);
      } else if (e.key === 'ArrowLeft') {
        skipTime(-10);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (videoRef.current) {
          const v = Math.min(1, videoRef.current.volume + 0.1);
          videoRef.current.volume = v;
          setVolume(v);
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (videoRef.current) {
          const v = Math.max(0, videoRef.current.volume - 0.1);
          videoRef.current.volume = v;
          setVolume(v);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, activeMenu, selectedSubIndex]);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[100] bg-black select-none font-sans overflow-hidden"
    >
      <div
        ref={containerRef}
        className="relative w-full h-full flex items-center justify-center bg-black group"
        onClick={() => {
          if (activeMenu) setActiveMenu(null);
        }}
      >
        {playbackEngine === 'vidmoly' && effectiveVidmolyEmbedUrl ? (
          <iframe
            src={effectiveVidmolyEmbedUrl}
            className="w-full h-full border-0 z-10 relative"
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            title={movie.title}
          />
        ) : (
          <video
            ref={videoRef}
            src={streamUrl}
            poster={posterUrl || undefined}
            autoPlay
            preload="auto"
            playsInline
            className="w-full h-full object-contain"
            onPlay={() => { setIsPlaying(true); resetHideControls(); }}
            onPause={() => { setIsPlaying(false); setShowControls(true); }}
            onTimeUpdate={handleTimeUpdate}
            onLoadedMetadata={() => {
              if (videoRef.current) setDuration(videoRef.current.duration);
            }}
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            crossOrigin="anonymous"
          >
            {subtitleTracks
              .filter((track) => !!track.vttUrl)
              .map((track, idx) => {
                const src = track.vttUrl!.startsWith('http')
                  ? track.vttUrl!
                  : track.vttUrl!.startsWith('/')
                  ? track.vttUrl!
                  : `/api/dl/${track.vttUrl!}`;
                return (
                  <track
                    key={idx}
                    kind={track.forced ? 'subtitles' : 'captions'}
                    src={src}
                    srcLang={track.language || 'en'}
                    label={`${(track.language || 'en').toUpperCase()} ${track.codec} ${track.forced ? '(Forced)' : ''}`}
                    default={track.isDefault}
                  />
                );
              })}
          </video>
        )}

        {/* Action Flash Ripple in Center */}
        <AnimatePresence>
          {flashAction && (
            <motion.div
              initial={{ opacity: 0, scale: 0.7 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 1.2 }}
              className="absolute pointer-events-none z-30 flex items-center justify-center px-6 py-3 rounded-2xl"
              style={{
                backgroundColor: 'rgba(12, 10, 9, 0.75)',
                backdropFilter: 'blur(16px)',
                border: '1px solid rgba(200, 148, 92, 0.3)',
                color: '#c8945c',
                boxShadow: '0 10px 40px rgba(0,0,0,0.8)',
              }}
            >
              <span className="text-xl font-bold tracking-wider">{flashAction}</span>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Controls Overlay */}
        <div
          className={`absolute inset-0 pointer-events-none transition-opacity duration-300 flex flex-col justify-between z-20 ${
            showControls ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {/* Top Header Bar */}
          <div className="w-full bg-gradient-to-b from-black/90 via-black/40 to-transparent p-6 flex justify-between items-center pointer-events-auto z-30">
            <button
              onClick={onClose}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 hover:scale-105"
              style={{
                backgroundColor: 'rgba(255,255,255,0.08)',
                backdropFilter: 'blur(12px)',
                border: '1px solid rgba(255,255,255,0.12)',
                color: '#f0ede8',
              }}
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
              </svg>
              <span>Back</span>
            </button>

            {/* Movie Title & Engine Selector */}
            <div className="flex flex-col items-center gap-1.5">
              <h2 className="text-lg sm:text-xl font-bold text-[#f0ede8] tracking-tight" style={{ textShadow: '0 2px 10px rgba(0,0,0,0.8)' }}>
                {movie.title}
              </h2>

              <div className="flex items-center gap-1.5 p-1 rounded-xl bg-white/10 border border-white/10 text-xs">
                <button
                  onClick={(e) => { e.stopPropagation(); setPlaybackEngine('vidmoly'); }}
                  disabled={!effectiveVidmolyEmbedUrl}
                  className={`px-3 py-1 rounded-lg font-semibold transition-all flex items-center gap-1 ${
                    playbackEngine === 'vidmoly' ? 'bg-[#c8945c] text-black shadow-md' : 'text-gray-300 hover:text-white disabled:opacity-40'
                  }`}
                  title={effectiveVidmolyEmbedUrl ? 'Vidmoly Web Engine (Fast Cloud CDN)' : 'Vidmoly stream unavailable'}
                >
                  <span>⚡ Vidmoly CDN</span>
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); setPlaybackEngine('huggingface'); }}
                  className={`px-3 py-1 rounded-lg font-semibold transition-all flex items-center gap-1 ${
                    playbackEngine === 'huggingface' ? 'bg-[#c8945c] text-black shadow-md' : 'text-gray-300 hover:text-white'
                  }`}
                  title="Hugging Face Engine (Direct Stream / 4K REMUX)"
                >
                  <span>📦 Hugging Face</span>
                </button>
              </div>
            </div>

            {/* Shortcuts Guide Button */}
            <button
              onClick={(e) => {
                e.stopPropagation();
                setActiveMenu((m) => (m === 'shortcuts' ? null : 'shortcuts'));
              }}
              className="p-2.5 rounded-xl transition-all duration-200 hover:scale-105"
              style={{
                backgroundColor: activeMenu === 'shortcuts' ? 'rgba(200, 148, 92, 0.25)' : 'rgba(255,255,255,0.08)',
                backdropFilter: 'blur(12px)',
                border: '1px solid rgba(255,255,255,0.12)',
                color: activeMenu === 'shortcuts' ? '#c8945c' : '#f0ede8',
              }}
              title="Keyboard Shortcuts"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </button>
          </div>

          {/* Bottom Controls Area — show only when Hugging Face direct engine is selected */}
          {playbackEngine === 'huggingface' && (
          <div className="w-full bg-gradient-to-t from-black/95 via-black/70 to-transparent p-6 pointer-events-auto flex flex-col gap-4">

            {/* Timeline Scrubber Container */}
            <div className="relative w-full group/scrub">
              {/* Floating Hover Time Badge */}
              {hoverTime !== null && (
                <div
                  className="absolute -top-10 -translate-x-1/2 px-2.5 py-1 rounded-md text-xs font-mono font-bold pointer-events-none shadow-xl"
                  style={{
                    left: `${hoverX}%`,
                    backgroundColor: 'rgba(12, 10, 9, 0.9)',
                    border: '1px solid rgba(200, 148, 92, 0.3)',
                    color: '#c8945c',
                  }}
                >
                  {formatTime(hoverTime)}
                </div>
              )}

              <div className="flex items-center gap-3">
                <span className="text-xs font-mono text-gray-300 w-12 text-right">{formatTime(currentTime)}</span>

                <div
                  className="relative flex-1 h-3 flex items-center cursor-pointer"
                  onMouseMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    setHoverTime(pct * duration);
                    setHoverX(pct * 100);
                  }}
                  onMouseLeave={() => setHoverTime(null)}
                >
                  {/* Base Track */}
                  <div className="absolute inset-0 h-1.5 my-auto bg-white/20 rounded-full overflow-hidden">
                    {/* Buffer Bar */}
                    <div
                      className="h-full bg-white/30 transition-all duration-300"
                      style={{ width: `${buffered}%` }}
                    />
                  </div>

                  {/* Range Input Overlay */}
                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="0.1"
                    value={progress || 0}
                    onChange={handleSeek}
                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                  />

                  {/* Active Progress Fill */}
                  <div
                    className="absolute h-1.5 my-auto rounded-full pointer-events-none"
                    style={{
                      width: `${progress}%`,
                      backgroundColor: 'var(--theme-accent, #c8945c)',
                    }}
                  />

                  {/* Scrubber Knob */}
                  <div
                    className="absolute w-4 h-4 rounded-full -translate-x-1/2 opacity-0 group-hover/scrub:opacity-100 transition-opacity duration-200 pointer-events-none shadow-md"
                    style={{
                      left: `${progress}%`,
                      backgroundColor: '#f0ede8',
                      boxShadow: '0 0 10px rgba(200,148,92,0.8)',
                    }}
                  />
                </div>

                <span className="text-xs font-mono text-gray-300 w-12">{formatTime(duration)}</span>
              </div>
            </div>

            {/* Bottom Control Bar */}
            <div className="flex justify-between items-center text-[#f0ede8] mt-1">

              {/* Left Group: Play/Pause, Skip -10s/+10s, Volume */}
              <div className="flex items-center gap-4">
                {/* Play / Pause */}
                <button
                  onClick={togglePlay}
                  className="p-2.5 rounded-full hover:bg-white/10 transition-all duration-200 hover:scale-110 active:scale-95"
                >
                  {isPlaying ? (
                    <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 9v6m4-6v6" />
                    </svg>
                  ) : (
                    <svg className="w-8 h-8 ml-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                    </svg>
                  )}
                </button>

                {/* Rewind 10s */}
                <button
                  onClick={() => skipTime(-10)}
                  className="p-2 rounded-full hover:bg-white/10 text-gray-300 hover:text-white transition-all"
                  title="Rewind 10s"
                >
                  <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12.066 11.2a1 1 0 000 1.6l5.334 4A1 1 0 0019 16V8a1 1 0 00-1.6-.8l-5.334 4zM4.066 11.2a1 1 0 000 1.6l5.334 4A1 1 0 0011 16V8a1 1 0 00-1.6-.8l-5.334 4z" />
                  </svg>
                </button>

                {/* Forward 10s */}
                <button
                  onClick={() => skipTime(10)}
                  className="p-2 rounded-full hover:bg-white/10 text-gray-300 hover:text-white transition-all"
                  title="Forward 10s"
                >
                  <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.934 12.8a1 1 0 000-1.6l-5.334-4A1 1 0 005 8v8a1 1 0 001.6.8l5.334-4zM19.934 12.8a1 1 0 000-1.6l-5.334-4A1 1 0 0013 8v8a1 1 0 001.6.8l5.334-4z" />
                  </svg>
                </button>

                {/* Volume Controller */}
                <div className="flex items-center gap-2 group/vol relative ml-2">
                  <button
                    onClick={() => {
                      if (videoRef.current) {
                        videoRef.current.muted = !videoRef.current.muted;
                        setIsMuted(videoRef.current.muted);
                      }
                    }}
                    className="p-2 rounded-full hover:bg-white/10 text-gray-300 hover:text-white transition-all"
                  >
                    {isMuted || volume === 0 ? (
                      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
                      </svg>
                    ) : (
                      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                      </svg>
                    )}
                  </button>

                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={isMuted ? 0 : volume}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (videoRef.current) {
                        videoRef.current.volume = v;
                        videoRef.current.muted = v === 0;
                        setVolume(v);
                        setIsMuted(v === 0);
                      }
                    }}
                    className="w-0 overflow-hidden group-hover/vol:w-20 transition-all duration-300 h-1.5 bg-gray-600 rounded-lg appearance-none cursor-pointer"
                    style={{ accentColor: 'var(--theme-accent, #c8945c)' }}
                  />
                </div>
              </div>

              {/* Right Group: Subtitles, Audio, Speed, PiP, Fullscreen */}
              <div className="flex items-center gap-3 relative">

                {/* Subtitles Button & Menu */}
                <div className="relative">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMenu((m) => (m === 'subtitles' ? null : 'subtitles'));
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all duration-200 flex items-center gap-1.5 ${
                      selectedSubIndex !== 'off' ? 'bg-[#c8945c] text-black shadow-lg shadow-[#c8945c]/20' : 'bg-white/10 hover:bg-white/20 text-white'
                    }`}
                  >
                    <span>CC</span>
                    {subtitleTracks.length > 0 && (
                      <span className="text-[10px] opacity-75">({subtitleTracks.length})</span>
                    )}
                  </button>

                  {activeMenu === 'subtitles' && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-12 right-0 w-64 p-3 rounded-2xl shadow-2xl flex flex-col gap-2 z-50 border"
                      style={{
                        backgroundColor: 'rgba(18, 15, 13, 0.95)',
                        backdropFilter: 'blur(20px)',
                        borderColor: 'rgba(200, 148, 92, 0.2)',
                      }}
                    >
                      <div className="text-xs font-semibold text-[#c8945c] tracking-wider uppercase px-2 mb-1 flex justify-between items-center">
                        <span>Subtitles</span>
                        <span className="text-[10px] text-gray-400">{subtitleTracks.length} available</span>
                      </div>

                      <button
                        onClick={() => { setSelectedSubIndex('off'); setActiveMenu(null); }}
                        className={`w-full text-left px-3 py-2 rounded-xl text-xs flex justify-between items-center transition-colors ${
                          selectedSubIndex === 'off' ? 'bg-[#c8945c]/20 text-[#c8945c] font-bold' : 'hover:bg-white/5 text-gray-300'
                        }`}
                      >
                        <span>Off</span>
                        {selectedSubIndex === 'off' && <span>✓</span>}
                      </button>

                      {subtitleTracks.map((track, i) => (
                        <button
                          key={i}
                          onClick={() => { setSelectedSubIndex(i); setActiveMenu(null); }}
                          className={`w-full text-left px-3 py-2 rounded-xl text-xs flex justify-between items-center transition-colors ${
                            selectedSubIndex === i ? 'bg-[#c8945c]/20 text-[#c8945c] font-bold' : 'hover:bg-white/5 text-gray-300'
                          }`}
                        >
                          <div className="flex flex-col">
                            <span className="capitalize">{track.language || `Track ${i + 1}`}</span>
                            <span className="text-[9px] text-gray-400 font-mono">{track.codec} {track.forced ? '· Forced' : ''}</span>
                          </div>
                          {selectedSubIndex === i && <span>✓</span>}
                        </button>
                      ))}

                      {subtitleTracks.length === 0 && (
                        <div className="text-xs text-gray-500 italic px-2 py-1">No embedded VTT subtitles found</div>
                      )}
                    </div>
                  )}
                </div>

                {/* Audio Track Button & Menu */}
                <div className="relative">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMenu((m) => (m === 'audio' ? null : 'audio'));
                    }}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-white/10 hover:bg-white/20 text-white flex items-center gap-1.5 transition-all"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 .895-2 3-2 3 .895 3 2zm12 0c0 1.105-1.343 2-3 2s-3-.895-3-2 .895-2 3-2 3 .895 3 2zM9 10l12-3" />
                    </svg>
                    <span>Audio</span>
                    {audioTracks.length > 0 && <span className="text-[10px] opacity-75">({audioTracks.length})</span>}
                  </button>

                  {activeMenu === 'audio' && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-12 right-0 w-64 p-3 rounded-2xl shadow-2xl flex flex-col gap-2 z-50 border"
                      style={{
                        backgroundColor: 'rgba(18, 15, 13, 0.95)',
                        backdropFilter: 'blur(20px)',
                        borderColor: 'rgba(200, 148, 92, 0.2)',
                      }}
                    >
                      <div className="text-xs font-semibold text-[#c8945c] tracking-wider uppercase px-2 mb-1 flex justify-between items-center">
                        <span>Audio Tracks</span>
                        <span className="text-[10px] text-gray-400">{audioTracks.length} detected</span>
                      </div>

                      {audioTracks.map((track, i) => (
                        <button
                          key={i}
                          onClick={() => { setSelectedAudioIndex(i); setActiveMenu(null); }}
                          className={`w-full text-left px-3 py-2 rounded-xl text-xs flex justify-between items-center transition-colors ${
                            selectedAudioIndex === i ? 'bg-[#c8945c]/20 text-[#c8945c] font-bold' : 'hover:bg-white/5 text-gray-300'
                          }`}
                        >
                          <div className="flex flex-col">
                            <span className="uppercase font-semibold">{track.language} ({track.channels === 6 ? '5.1ch' : track.channels === 8 ? '7.1ch' : 'Stereo'})</span>
                            <span className="text-[9px] text-gray-400 font-mono">{track.codec} {track.isDefault ? '· Default' : ''}</span>
                          </div>
                          {selectedAudioIndex === i && <span>✓</span>}
                        </button>
                      ))}

                      {!supportsNativeAudioTracks && audioTracks.length > 1 && (
                        <div className="text-[10px] text-amber-300/80 bg-amber-500/10 p-2 rounded-xl border border-amber-500/20 mt-1">
                          ℹ️ Chrome standard video engine defaults to the primary audio track for raw MKV files. For full multi-audio track switching, open in Safari, IINA, or VLC.
                        </div>
                      )}

                      {audioTracks.length === 0 && (
                        <div className="text-xs text-gray-500 italic px-2 py-1">Primary audio stream</div>
                      )}
                    </div>
                  )}
                </div>

                {/* Playback Speed Selector */}
                <div className="relative">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMenu((m) => (m === 'speed' ? null : 'speed'));
                    }}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white/10 hover:bg-white/20 text-white transition-all"
                  >
                    {playbackRate}x
                  </button>

                  {activeMenu === 'speed' && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-12 right-0 w-32 p-2 rounded-xl shadow-2xl flex flex-col gap-1 z-50 border"
                      style={{
                        backgroundColor: 'rgba(18, 15, 13, 0.95)',
                        backdropFilter: 'blur(20px)',
                        borderColor: 'rgba(200, 148, 92, 0.2)',
                      }}
                    >
                      {[0.5, 0.75, 1.0, 1.25, 1.5, 2.0].map((rate) => (
                        <button
                          key={rate}
                          onClick={() => {
                            setPlaybackRate(rate);
                            if (videoRef.current) videoRef.current.playbackRate = rate;
                            setActiveMenu(null);
                          }}
                          className={`w-full text-center py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                            playbackRate === rate ? 'bg-[#c8945c] text-black' : 'hover:bg-white/10 text-gray-300'
                          }`}
                        >
                          {rate}x
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Picture in Picture */}
                {document.pictureInPictureEnabled && (
                  <button
                    onClick={() => {
                      if (document.pictureInPictureElement) {
                        document.exitPictureInPicture();
                      } else if (videoRef.current) {
                        videoRef.current.requestPictureInPicture();
                      }
                    }}
                    className="p-2 rounded-lg hover:bg-white/10 text-gray-300 hover:text-white transition-all"
                    title="Picture in Picture"
                  >
                    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                    </svg>
                  </button>
                )}

                {/* Fullscreen */}
                <button
                  onClick={toggleFullscreen}
                  className="p-2 rounded-lg hover:bg-white/10 text-gray-300 hover:text-white transition-all"
                  title="Fullscreen"
                >
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    {isFullscreen ? (
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
                    ) : (
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
                    )}
                  </svg>
                </button>
              </div>

            </div>
          </div>
          )}
        </div>

        {/* Shortcuts Helper Modal */}
        <AnimatePresence>
          {activeMenu === 'shortcuts' && (
            <motion.div
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9 }}
              onClick={(e) => e.stopPropagation()}
              className="absolute z-50 p-6 rounded-3xl max-w-md w-full shadow-2xl border"
              style={{
                backgroundColor: 'rgba(18, 15, 13, 0.95)',
                backdropFilter: 'blur(24px)',
                borderColor: 'rgba(200, 148, 92, 0.25)',
              }}
            >
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-lg font-bold text-[#f0ede8] flex items-center gap-2">
                  <span>⌨️</span> Keyboard Shortcuts
                </h3>
                <button
                  onClick={() => setActiveMenu(null)}
                  className="text-gray-400 hover:text-white text-lg font-bold"
                >
                  ✕
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                {[
                  { key: 'Space / K', desc: 'Play / Pause' },
                  { key: 'F', desc: 'Toggle Fullscreen' },
                  { key: 'M', desc: 'Mute / Unmute' },
                  { key: 'C', desc: 'Toggle Subtitles' },
                  { key: '← / →', desc: 'Seek -10s / +10s' },
                  { key: '↑ / ↓', desc: 'Volume Up / Down' },
                  { key: 'Esc', desc: 'Exit Player' },
                ].map((item, i) => (
                  <div key={i} className="flex justify-between items-center p-2 rounded-xl bg-white/5 border border-white/5">
                    <span className="font-mono font-bold text-[#c8945c] px-1.5 py-0.5 rounded bg-black/40 border border-[#c8945c]/20">
                      {item.key}
                    </span>
                    <span className="text-gray-300">{item.desc}</span>
                  </div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

      </div>
    </motion.div>
  );
}
