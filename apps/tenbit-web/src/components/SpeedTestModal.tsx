import { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  runSpeedTest,
  getStoredSpeedProfile,
  type SpeedTestResult,
  type SpeedTestProgress,
} from '../lib/speedtest';

interface SpeedTestModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCompleted?: (result: SpeedTestResult) => void;
}

export default function SpeedTestModal({ isOpen, onClose, onCompleted }: SpeedTestModalProps) {
  const [profile, setProfile] = useState<SpeedTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [progress, setProgress] = useState<SpeedTestProgress>({
    phase: 'idle',
    currentSpeedMbps: 0,
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: 0,
  });

  useEffect(() => {
    if (isOpen) {
      const stored = getStoredSpeedProfile();
      setProfile(stored);
    }
  }, [isOpen]);

  const handleStartTest = async () => {
    setTesting(true);
    try {
      const res = await runSpeedTest((p) => {
        setProgress(p);
      });
      setProfile(res);
      onCompleted?.(res);
    } catch (e) {
      console.error('Speed test failed:', e);
    } finally {
      setTesting(false);
    }
  };

  if (!isOpen) return null;

  const currentSpeed = testing ? progress.currentSpeedMbps : profile?.downloadSpeedMbps ?? 0;
  // Calculate gauge angle from 0 to 180 degrees (scaled up to 100 Mbps)
  const gaugePercent = Math.min(100, (currentSpeed / 80) * 100);

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-y-auto">
        {/* Backdrop */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={testing ? undefined : onClose}
          className="fixed inset-0 bg-black/80 backdrop-blur-md"
        />

        {/* Modal Window */}
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 20 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: 20 }}
          transition={{ type: 'spring', damping: 25, stiffness: 300 }}
          className="relative w-full max-w-lg overflow-hidden rounded-3xl border border-white/10 bg-[#141210] p-6 sm:p-8 shadow-2xl z-10"
        >
          {/* Close button */}
          {!testing && (
            <button
              onClick={onClose}
              className="absolute right-5 top-5 flex h-8 w-8 items-center justify-center rounded-full bg-white/5 text-warm-subtle hover:bg-white/10 hover:text-warm transition-colors"
              aria-label="Close"
            >
              ✕
            </button>
          )}

          {/* Header */}
          <div className="text-center mb-6">
            <div className="inline-flex items-center gap-2 rounded-full border border-accent/30 bg-accent/10 px-3 py-1 text-xs font-semibold text-accent-light mb-2">
              <span>⚡ Edge Network Speedtest</span>
            </div>
            <h3 className="font-display text-2xl text-warm">Streaming Performance</h3>
            <p className="text-xs text-warm-subtle mt-1 max-w-sm mx-auto">
              Measures real-time CDN throughput to calculate optimal video bitrates and buffer health.
            </p>
          </div>

          {/* Speedometer Gauge Visual */}
          <div className="relative flex flex-col items-center justify-center py-4 my-2">
            <div className="relative w-48 h-28 flex items-end justify-center">
              {/* Semi-circle background arc */}
              <svg className="w-48 h-28 overflow-visible" viewBox="0 0 100 55">
                <path
                  d="M 10 50 A 40 40 0 0 1 90 50"
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.08)"
                  strokeWidth="8"
                  strokeLinecap="round"
                />
                <path
                  d="M 10 50 A 40 40 0 0 1 90 50"
                  fill="none"
                  stroke="url(#speed-gradient)"
                  strokeWidth="8"
                  strokeLinecap="round"
                  strokeDasharray="125.6"
                  strokeDashoffset={125.6 - (125.6 * (gaugePercent / 100))}
                  className="transition-all duration-300 ease-out"
                />
                <defs>
                  <linearGradient id="speed-gradient" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#38bdf8" />
                    <stop offset="50%" stopColor="#c8945c" />
                    <stop offset="100%" stopColor="#34d399" />
                  </linearGradient>
                </defs>
              </svg>

              {/* Central Speed Value */}
              <div className="absolute bottom-0 flex flex-col items-center">
                <span className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-warm">
                  {currentSpeed.toFixed(1)}
                </span>
                <span className="text-[11px] font-mono uppercase tracking-widest text-warm-subtle mt-0.5">
                  Mbps
                </span>
              </div>
            </div>

            {/* Test Status Subtitle */}
            <div className="mt-3 text-center">
              {testing ? (
                <span className="inline-flex items-center gap-2 text-xs font-medium text-accent-light animate-pulse">
                  <span className="h-2 w-2 rounded-full bg-accent animate-ping" />
                  {progress.phase === 'ping'
                    ? 'Measuring latency & jitter…'
                    : `Streaming CDN chunk (${progress.percent}%)…`}
                </span>
              ) : profile ? (
                <span className="text-xs text-emerald-300 font-medium">
                  ✓ Measured to Cloudflare Edge · Stored in local cache
                </span>
              ) : (
                <span className="text-xs text-warm-subtle">
                  Ready to test connection speed
                </span>
              )}
            </div>
          </div>

          {/* Diagnostics Metrics Grid */}
          <div className="grid grid-cols-3 gap-3 my-6">
            <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-3 text-center">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-warm-subtle">Latency</span>
              <p className="mt-1 font-mono text-base font-bold text-warm">
                {testing ? (progress.pingMs ? `${progress.pingMs} ms` : '—') : profile ? `${profile.pingMs} ms` : '—'}
              </p>
            </div>
            <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-3 text-center">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-warm-subtle">Jitter</span>
              <p className="mt-1 font-mono text-base font-bold text-warm">
                {testing ? (progress.jitterMs !== undefined ? `${progress.jitterMs} ms` : '—') : profile ? `${profile.jitterMs} ms` : '—'}
              </p>
            </div>
            <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-3 text-center">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-warm-subtle">Max Playback</span>
              <p className="mt-1 font-mono text-base font-bold text-accent-light">
                {profile?.rating === '4k_ultra'
                  ? '4K Ultra HDR'
                  : profile?.rating === '1080p_high'
                  ? '1080p High'
                  : profile?.rating === '1080p'
                  ? '1080p'
                  : profile?.rating === '720p'
                  ? '720p HD'
                  : profile ? 'SD' : '—'}
              </p>
            </div>
          </div>

          {/* Device Hardware & Display Capabilities */}
          {profile?.device && (
            <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-3.5 mb-6 space-y-2 text-xs">
              <div className="flex items-center justify-between text-warm-subtle">
                <span>Display Resolution</span>
                <span className="font-mono text-warm font-medium">{profile.device.screenResolution} ({profile.device.devicePixelRatio}x)</span>
              </div>
              <div className="flex items-center justify-between text-warm-subtle">
                <span>HDR High Dynamic Range</span>
                <span className={`font-medium ${profile.device.isHdrDisplay ? 'text-emerald-300' : 'text-warm-subtle'}`}>
                  {profile.device.isHdrDisplay ? '✓ 10-bit HDR Display' : 'SDR Display'}
                </span>
              </div>
              <div className="flex items-center justify-between text-warm-subtle">
                <span>Hardware HEVC Decoder</span>
                <span className={`font-medium ${profile.device.hevcSupport.supported ? 'text-emerald-300' : 'text-warm-subtle'}`}>
                  {profile.device.hevcSupport.powerEfficient ? '✓ Hardware Accelerated' : profile.device.hevcSupport.supported ? '✓ Supported' : 'Software Fallback'}
                </span>
              </div>
            </div>
          )}

          {/* Action Button */}
          <div className="flex gap-3">
            <button
              onClick={handleStartTest}
              disabled={testing}
              className="btn-primary w-full !py-3.5 !text-sm font-semibold shadow-lg shadow-accent/20 flex items-center justify-center gap-2"
            >
              {testing ? (
                <>
                  <svg className="animate-spin h-4 w-4 text-white" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                  </svg>
                  Testing Speed ({progress.percent}%)…
                </>
              ) : profile ? (
                '⚡ Re-run Speed Test'
              ) : (
                '⚡ Start Speed Test'
              )}
            </button>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
}
