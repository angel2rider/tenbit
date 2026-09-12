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

  const getTierMeta = () => {
    switch (suitability.tier) {
      case 'flawless':
        return {
          glow: 'rgba(52, 211, 153, 0.25)',
          dotBg: 'bg-emerald-400',
          dotShadow: '0 0 10px rgba(52, 211, 153, 0.9)',
          text: 'text-emerald-300',
          pillText: '100% Smooth',
        };
      case 'good':
        return {
          glow: 'rgba(200, 148, 92, 0.25)',
          dotBg: 'bg-[#c8945c]',
          dotShadow: '0 0 10px rgba(200, 148, 92, 0.9)',
          text: 'text-[#e6be8a]',
          pillText: 'Smooth',
        };
      case 'fair':
        return {
          glow: 'rgba(245, 158, 11, 0.25)',
          dotBg: 'bg-amber-400',
          dotShadow: '0 0 10px rgba(245, 158, 11, 0.9)',
          text: 'text-amber-300',
          pillText: 'May Buffer',
        };
      case 'poor':
        return {
          glow: 'rgba(239, 68, 68, 0.25)',
          dotBg: 'bg-rose-400',
          dotShadow: '0 0 10px rgba(239, 68, 68, 0.9)',
          text: 'text-rose-300',
          pillText: 'Slow CDN',
        };
    }
  };

  const meta = getTierMeta();

  return (
    <>
      <motion.button
        whileHover={{ scale: 1.03 }}
        whileTap={{ scale: 0.97 }}
        onClick={() => setModalOpen(true)}
        className={`apple-glass-capsule group cursor-pointer text-left ${className}`}
        title={
          profile
            ? `${suitability.title} · ${suitability.speedMbps} Mbps Edge connection vs ${suitability.bitrateMbps} Mbps video stream. Click for full diagnostics.`
            : 'Click to test edge network streaming speed'
        }
      >
        {/* Glowing Indicator Dot */}
        <span className="relative flex items-center justify-center">
          <span className={`h-2 w-2 rounded-full ${meta.dotBg}`} style={{ boxShadow: meta.dotShadow }} />
          <span className={`absolute h-3 w-3 rounded-full ${meta.dotBg} opacity-30 animate-ping`} />
        </span>

        {/* Status Text */}
        <span className="text-[11px] font-mono font-bold tracking-tight text-white/90 flex items-center gap-1.5">
          <span>{profile ? meta.pillText : '⚡ Test Speed'}</span>
          {profile && (
            <>
              <span className="text-white/20">•</span>
              <span className="text-[10px] font-mono text-[#c8945c] font-semibold">{suitability.speedMbps} Mbps</span>
            </>
          )}
        </span>

        {/* Hover Arrow */}
        <span className="text-[9px] font-mono text-white/40 group-hover:text-[#c8945c] transition-colors ml-0.5">
          ↗
        </span>
      </motion.button>

      <SpeedTestModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        onCompleted={(res) => setProfile(res)}
      />
    </>
  );
}
