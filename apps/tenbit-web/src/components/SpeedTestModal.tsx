import { useState, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Link } from 'react-router-dom';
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
  const [profile, setProfile] = useState<SpeedTestResult | null>(() => getStoredSpeedProfile());
  const [testing, setTesting] = useState(false);
  const [payloadSize, setPayloadSize] = useState<'2mb' | '5mb' | '10mb'>('5mb');
  const [progress, setProgress] = useState<SpeedTestProgress>({
    phase: 'idle',
    currentSpeedMbps: 0,
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: 0,
    samples: [],
  });

  useEffect(() => {
    if (isOpen) {
      setProfile(getStoredSpeedProfile());
    }
  }, [isOpen]);

  const handleRunTest = async () => {
    setTesting(true);
    setProgress({
      phase: 'ping',
      currentSpeedMbps: 0,
      percent: 8,
      bytesDownloaded: 0,
      totalBytes: 0,
      samples: [],
    });

    try {
      const res = await runSpeedTest(
        (p) => setProgress(p),
        { size: payloadSize }
      );
      setProfile(res);
      onCompleted?.(res);
    } catch (e) {
      console.error('Speed test failed:', e);
    } finally {
      setTesting(false);
    }
  };

  const speed = testing ? progress.currentSpeedMbps : profile?.downloadSpeedMbps ?? 0;

  // Non-linear normalized percentage (0 to 100) mapped to 200 Mbps scale for UI beauty
  const ringPct = useMemo(() => {
    if (speed <= 0) return 0;
    if (speed <= 25) return (speed / 25) * 35;
    if (speed <= 100) return 35 + ((speed - 25) / 75) * 40;
    return Math.min(100, 75 + ((speed - 100) / 400) * 25);
  }, [speed]);

  // Radius = 64, Circumference = 2 * PI * 64 = 402.12
  const CIRCLE_CIRCUMFERENCE = 402.12;
  const strokeDashoffset = CIRCLE_CIRCUMFERENCE - (CIRCLE_CIRCUMFERENCE * ringPct) / 100;

  const tier = useMemo(() => {
    if (!profile && !testing) return null;
    const mbps = speed;
    if (mbps >= 50) return { label: '4K Ultra HDR Master', color: 'text-emerald-400', glow: '#34d399' };
    if (mbps >= 20) return { label: '4K Cinema Ready', color: 'text-[#e6c86e]', glow: '#d4af37' };
    if (mbps >= 10) return { label: '1080p High Bitrate', color: 'text-sky-400', glow: '#38bdf8' };
    if (mbps >= 4) return { label: '720p HD Stream', color: 'text-amber-400', glow: '#f59e0b' };
    return { label: 'Standard Def', color: 'text-rose-400', glow: '#f43f5e' };
  }, [speed, profile, testing]);

  if (!isOpen) return null;

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-y-auto">
        {/* Deep Backdrop */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/85 transition-all duration-300"
        />

        {/* Floating Solid Onyx Modal with Gold Border */}
        <motion.div
          initial={{ opacity: 0, scale: 0.92, y: 16 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.94, y: 16 }}
          transition={{ type: 'spring', damping: 28, stiffness: 340 }}
          className="relative w-full max-w-lg rounded-[2.25rem] apple-glass-strong p-7 sm:p-9 shadow-2xl z-10 overflow-hidden"
          style={{
            background: '#0e0d0a',
            border: '1px solid rgba(212, 175, 55, 0.28)',
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.9), inset 0 1px 0 rgba(255, 243, 176, 0.12)',
          }}
        >
          {/* Subtle Ambient Gold Refraction Aura */}
          <div
            className="absolute -top-20 left-1/2 -translate-x-1/2 w-64 h-64 rounded-full pointer-events-none opacity-20 blur-3xl transition-all duration-700"
            style={{
              backgroundColor: tier?.glow || '#d4af37',
            }}
          />

          {/* Top Bar: Title & Close Button */}
          <div className="flex items-center justify-between mb-6 relative z-10">
            <div className="flex items-center gap-2.5">
              <span className="h-2 w-2 rounded-full bg-[#d4af37] shadow-[0_0_10px_#d4af37] animate-pulse" />
              <span className="text-xs font-mono font-bold tracking-[0.2em] uppercase text-gold-metallic">
                Network Diagnostics
              </span>
            </div>

            <button
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white/60 hover:bg-white/20 hover:text-white transition-all duration-200 apple-glass-capsule !p-0"
              aria-label="Close modal"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Central Holographic Liquid Ring Speedometer */}
          <div className="relative flex flex-col items-center justify-center my-6">
            <div className="relative w-48 h-48 flex items-center justify-center">
              <svg className="w-48 h-48 -rotate-90" viewBox="0 0 160 160">
                <defs>
                  <linearGradient id="modal-ring-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#38bdf8" />
                    <stop offset="50%" stopColor="#d4af37" />
                    <stop offset="100%" stopColor="#34d399" />
                  </linearGradient>
                  <filter id="ring-glow" x="-20%" y="-20%" width="140%" height="140%">
                    <feGaussianBlur stdDeviation="3" result="glow" />
                    <feMerge>
                      <feMergeNode in="glow" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>
                </defs>

                {/* Base track */}
                <circle
                  cx="80"
                  cy="80"
                  r="64"
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.08)"
                  strokeWidth="8"
                />

                {/* Active Luminous Ring */}
                <circle
                  cx="80"
                  cy="80"
                  r="64"
                  fill="none"
                  stroke="url(#modal-ring-grad)"
                  strokeWidth="8.5"
                  strokeDasharray="402.12"
                  strokeDashoffset={strokeDashoffset}
                  strokeLinecap="round"
                  filter="url(#ring-glow)"
                  className="transition-all duration-300 ease-out"
                />
              </svg>

              {/* Digital Readout */}
              <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                <motion.span
                  key={Math.floor(speed)}
                  initial={{ scale: 0.95 }}
                  animate={{ scale: 1 }}
                  className="font-extrabold text-4xl sm:text-5xl tracking-tight text-white drop-shadow-[0_2px_12px_rgba(255,255,255,0.25)]"
                >
                  {speed.toFixed(1)}
                </motion.span>
                <span className="text-[10px] font-mono font-bold tracking-[0.25em] uppercase text-[#d4af37] mt-0.5">
                  Mbps
                </span>
              </div>
            </div>

            {/* Stream Tier Pill */}
            {tier && (
              <motion.div
                initial={{ opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                className="mt-3 flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/5 border border-white/10"
              >
                <span className={`h-1.5 w-1.5 rounded-full ${tier.color.replace('text-', 'bg-')}`} />
                <span className={`text-[11px] font-mono font-bold tracking-wider uppercase ${tier.color}`}>
                  {tier.label}
                </span>
              </motion.div>
            )}

            {/* Sparkline Waveform */}
            {progress.samples.length > 2 && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="w-full max-w-[220px] h-4 flex items-end gap-0.5 mt-3 bg-black/40 rounded-lg p-0.5 border border-white/5 overflow-hidden"
              >
                {progress.samples.slice(-24).map((s, idx) => {
                  const maxS = Math.max(10, ...progress.samples);
                  const h = Math.min(100, Math.max(10, (s / maxS) * 100));
                  return (
                    <div
                      key={idx}
                      style={{ height: `${h}%` }}
                      className="flex-1 bg-gradient-to-t from-[#d4af37] to-emerald-400 rounded-sm opacity-90"
                    />
                  );
                })}
              </motion.div>
            )}
          </div>

          {/* 4 Apple Liquid Glass Telemetry Micro-Pills */}
          <div className="grid grid-cols-2 gap-2.5 my-6">
            {/* Ping */}
            <div className="apple-glass p-3 rounded-2xl flex flex-col justify-between">
              <span className="text-[10px] font-mono font-semibold uppercase text-white/40 tracking-wider">
                Edge Ping
              </span>
              <span className="text-base font-mono font-bold text-white mt-1">
                {testing ? (progress.pingMs ? `${progress.pingMs} ms` : '—') : profile ? `${profile.pingMs} ms` : '—'}
              </span>
            </div>

            {/* Jitter */}
            <div className="apple-glass p-3 rounded-2xl flex flex-col justify-between">
              <span className="text-[10px] font-mono font-semibold uppercase text-white/40 tracking-wider">
                Jitter
              </span>
              <span className="text-base font-mono font-bold text-white mt-1">
                {testing ? (progress.jitterMs !== undefined ? `${progress.jitterMs} ms` : '—') : profile ? `${profile.jitterMs} ms` : '—'}
              </span>
            </div>

            {/* Hardware Decoder */}
            <div className="apple-glass p-3 rounded-2xl flex flex-col justify-between">
              <span className="text-[10px] font-mono font-semibold uppercase text-white/40 tracking-wider">
                Decoder
              </span>
              <span className="text-xs font-mono font-bold text-emerald-400 truncate mt-1">
                {profile?.device?.hevcSupport?.powerEfficient ? 'HEVC Hardware' : 'HEVC Active'}
              </span>
            </div>

            {/* Buffer Readiness */}
            <div className="apple-glass p-3 rounded-2xl flex flex-col justify-between">
              <span className="text-[10px] font-mono font-semibold uppercase text-white/40 tracking-wider">
                Buffer Start
              </span>
              <span className="text-xs font-mono font-bold text-[#e6c86e] truncate mt-1">
                {profile ? (profile.downloadSpeedMbps >= 25 ? 'Instant (~0.3s)' : '~0.8s') : '—'}
              </span>
            </div>
          </div>

          {/* Action Row & Payload Selector */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              {/* Payload switch */}
              <div className="flex items-center gap-1 bg-black/40 p-1 rounded-xl border border-white/5 text-[11px] font-mono">
                {(['2mb', '5mb', '10mb'] as const).map((sz) => (
                  <button
                    key={sz}
                    onClick={() => setPayloadSize(sz)}
                    disabled={testing}
                    className={`px-2.5 py-1 rounded-lg transition-all ${
                      payloadSize === sz
                        ? 'bg-[#d4af37] text-black font-bold shadow-sm'
                        : 'text-white/50 hover:text-white'
                    }`}
                  >
                    {sz.toUpperCase()}
                  </button>
                ))}
              </div>

              {/* Link to full lab */}
              <Link
                to="/speedtest"
                onClick={onClose}
                className="text-[11px] font-mono text-white/50 hover:text-[#d4af37] transition-colors flex items-center gap-1 px-2"
              >
                <span>Full Lab</span>
                <span>↗</span>
              </Link>
            </div>

            {/* Run Button */}
            <button
              onClick={handleRunTest}
              disabled={testing}
              className="w-full py-3.5 rounded-2xl font-bold text-sm tracking-wide transition-all duration-300 flex items-center justify-center gap-2 disabled:opacity-50"
              style={{
                background: 'linear-gradient(135deg, #fff3b0 0%, #e6ca65 25%, #d4af37 55%, #ffd966 75%, #b38728 88%, #8c6414 100%)',
                color: '#060504',
                boxShadow: '0 8px 24px rgba(212, 175, 55, 0.35), inset 0 1px 1px rgba(255, 255, 255, 0.7)',
              }}
              onMouseEnter={(e) => {
                if (!testing) {
                  e.currentTarget.style.transform = 'translateY(-1px)';
                  e.currentTarget.style.boxShadow = '0 12px 30px rgba(212, 175, 55, 0.5), inset 0 1px 1px rgba(255, 255, 255, 0.8)';
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 8px 24px rgba(212, 175, 55, 0.35), inset 0 1px 1px rgba(255, 255, 255, 0.7)';
              }}
            >
              {testing ? (
                <>
                  <svg className="animate-spin h-4 w-4 text-black" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                  </svg>
                  <span>Benchmarking ({progress.percent}%)…</span>
                </>
              ) : profile ? (
                <>
                  <svg className="w-4 h-4 text-black" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
                  </svg>
                  <span>Re-test Diagnostics</span>
                </>
              ) : (
                <>
                  <svg className="w-4 h-4 text-black" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
                  </svg>
                  <span>Start Diagnostics</span>
                </>
              )}
            </button>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
}
