import { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import {
  checkPlaybackSuitability,
  getStoredSpeedProfile,
  type SpeedTestResult,
  type PlaybackSuitability,
} from '../lib/speedtest';
import SpeedTestModal from './SpeedTestModal';

interface PlaybackSuitabilityCardProps {
  video: {
    bitrate?: number;
    resolution?: string;
    hdr?: boolean;
    dolbyVision?: boolean;
    codec?: string;
    fileSize?: number;
    duration?: number;
  };
  className?: string;
}

export default function PlaybackSuitabilityCard({ video, className = '' }: PlaybackSuitabilityCardProps) {
  const [profile, setProfile] = useState<SpeedTestResult | null>(() => getStoredSpeedProfile());
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    const p = getStoredSpeedProfile();
    setProfile(p);
  }, []);

  const suitability: PlaybackSuitability = checkPlaybackSuitability(video, profile);

  const getTierStyles = () => {
    switch (suitability.tier) {
      case 'flawless':
        return {
          border: 'border-emerald-500/30',
          bg: 'bg-emerald-500/[0.04]',
          text: 'text-emerald-300',
          badgeBg: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300',
          barColor: 'bg-emerald-400',
          dot: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]',
        };
      case 'good':
        return {
          border: 'border-sky-500/30',
          bg: 'bg-sky-500/[0.04]',
          text: 'text-sky-300',
          badgeBg: 'bg-sky-500/10 border-sky-500/30 text-sky-300',
          barColor: 'bg-sky-400',
          dot: 'bg-sky-400',
        };
      case 'fair':
        return {
          border: 'border-yellow-500/30',
          bg: 'bg-yellow-500/[0.04]',
          text: 'text-yellow-300',
          badgeBg: 'bg-yellow-500/10 border-yellow-500/30 text-yellow-300',
          barColor: 'bg-yellow-400',
          dot: 'bg-yellow-400',
        };
      case 'poor':
        return {
          border: 'border-red-500/30',
          bg: 'bg-red-500/[0.04]',
          text: 'text-red-300',
          badgeBg: 'bg-red-500/10 border-red-500/30 text-red-300',
          barColor: 'bg-red-400',
          dot: 'bg-red-400',
        };
    }
  };

  const style = getTierStyles();

  return (
    <>
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className={`rounded-2xl border ${style.border} ${style.bg} p-4 sm:p-5 transition-all duration-300 ${className}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2.5">
            <span className={`h-2.5 w-2.5 rounded-full ${style.dot}`} />
            <h4 className="text-xs sm:text-sm font-semibold text-warm">
              {profile ? suitability.title : 'Playback Compatibility & Speed'}
            </h4>
            <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${style.badgeBg}`}>
              {profile ? suitability.badgeText : '⚡ Speed Check'}
            </span>
          </div>

          <button
            onClick={() => setModalOpen(true)}
            className="text-[11px] font-semibold text-accent-light hover:text-accent flex items-center gap-1.5 transition-colors"
          >
            {profile ? '⚡ Re-test speed' : '⚡ Test your speed'}
          </button>
        </div>

        <p className="text-xs text-warm-subtle leading-relaxed mb-4">
          {suitability.message}
        </p>

        {/* Speed vs Bitrate Comparison Bar */}
        {profile && (
          <div className="space-y-1.5 mb-4">
            <div className="flex items-center justify-between text-[11px] font-mono text-warm-subtle">
              <span>Required: <strong className="text-warm font-semibold">{suitability.bitrateMbps} Mbps</strong></span>
              <span>Your Speed: <strong className="text-accent-light font-semibold">{suitability.speedMbps} Mbps</strong></span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-black/40 border border-white/5">
              <div
                className={`h-full rounded-full transition-all duration-500 ${style.barColor}`}
                style={{ width: `${Math.min(100, Math.max(10, (suitability.ratio / 2) * 100))}%` }}
              />
            </div>
          </div>
        )}

        {/* Diagnostic Tags */}
        <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/5 text-[10px] font-mono">
          <span className="rounded-lg bg-white/[0.04] border border-white/5 px-2.5 py-1 text-warm-subtle">
            Buffer: ~{suitability.initialBufferSecs}s start
          </span>
          <span className="rounded-lg bg-white/[0.04] border border-white/5 px-2.5 py-1 text-warm-subtle">
            {suitability.displayMatch.label}
          </span>
          {suitability.hdrMatch && (
            <span className={`rounded-lg border px-2.5 py-1 ${suitability.hdrMatch.ok ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300' : 'bg-white/[0.04] border-white/5 text-warm-subtle'}`}>
              {suitability.hdrMatch.label}
            </span>
          )}
          {suitability.codecMatch && (
            <span className="rounded-lg bg-white/[0.04] border border-white/5 px-2.5 py-1 text-warm-subtle">
              {suitability.codecMatch.label}
            </span>
          )}
        </div>
      </motion.div>

      <SpeedTestModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        onCompleted={(res) => setProfile(res)}
      />
    </>
  );
}
