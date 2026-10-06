import { useState, useEffect, useMemo } from 'react';
import { motion } from 'framer-motion';
import {
  runSpeedTest,
  getStoredSpeedProfile,
  type SpeedTestResult,
  type SpeedTestProgress,
} from '../lib/speedtest';
import { CINEMATIC_EASE } from '../lib/motion';

interface SpeedTestEngineProps {
  onCompleted?: (result: SpeedTestResult) => void;
  isModal?: boolean;
  onClose?: () => void;
}

export default function SpeedTestEngine({ onCompleted, isModal: _isModal = false, onClose: _onClose }: SpeedTestEngineProps) {
  const [profile, setProfile] = useState<SpeedTestResult | null>(() => getStoredSpeedProfile());
  const [testing, setTesting] = useState(false);
  const [selectedSize, setSelectedSize] = useState<'2mb' | '5mb' | '10mb'>('5mb');
  const [progress, setProgress] = useState<SpeedTestProgress>({
    phase: 'idle',
    currentSpeedMbps: 0,
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: 0,
    samples: [],
  });

  useEffect(() => {
    const stored = getStoredSpeedProfile();
    setProfile(stored);
  }, []);

  const handleStartTest = async () => {
    setTesting(true);
    setProgress({
      phase: 'ping',
      currentSpeedMbps: 0,
      percent: 5,
      bytesDownloaded: 0,
      totalBytes: 0,
      samples: [],
    });

    try {
      const res = await runSpeedTest(
        (p) => {
          setProgress(p);
        },
        { size: selectedSize }
      );
      setProfile(res);
      onCompleted?.(res);
    } catch (e) {
      console.error('Speed test error:', e);
    } finally {
      setTesting(false);
    }
  };

  const currentSpeed = testing ? progress.currentSpeedMbps : profile?.downloadSpeedMbps ?? 0;

  // Non-linear gauge angle mapping (gives more fidelity to 10-100 Mbps while supporting up to 500+ Mbps)
  // Angle: -120deg to +120deg (240deg total sweep)
  const gaugePercent = useMemo(() => {
    if (currentSpeed <= 0) return 0;
    if (currentSpeed <= 25) return (currentSpeed / 25) * 35; // 0 to 35% for 0-25 Mbps
    if (currentSpeed <= 100) return 35 + ((currentSpeed - 25) / 75) * 40; // 35 to 75% for 25-100 Mbps
    return Math.min(100, 75 + ((currentSpeed - 100) / 400) * 25); // 75 to 100% for 100-500 Mbps
  }, [currentSpeed]);

  // Arc stroke dash calculations for 240 degree circle
  // Radius = 80, Circumference = 2 * PI * 80 = 502.65
  // 240 deg arc length = 502.65 * (240 / 360) = 335.1
  const ARC_LENGTH = 335.1;
  const strokeOffset = ARC_LENGTH - (ARC_LENGTH * (gaugePercent / 100));

  const certificationTier = useMemo(() => {
    if (!profile) return null;
    const mbps = profile.downloadSpeedMbps;
    if (mbps >= 60) {
      return {
        badge: '4K ULTRA HDR MASTER',
        color: 'text-emerald-400',
        bg: 'bg-emerald-500/10 border-emerald-500/30',
        glow: 'rgba(52, 211, 153, 0.25)',
        desc: 'Unthrottled edge bandwidth. Supports 4K HEVC 10-bit Dolby Vision master streams with instant start.',
        bufferRatio: '15.4x Real-time playback speed',
      };
    }
    if (mbps >= 25) {
      return {
        badge: '4K CINEMA READY',
        color: 'text-[#e6c86e]',
        bg: 'bg-[#d4af37]/10 border-[#d4af37]/30',
        glow: 'rgba(212, 175, 55, 0.25)',
        desc: 'Optimal high-bitrate streaming. Seamless 4K HDR and pristine 1080p with zero buffering.',
        bufferRatio: '8.2x Real-time playback speed',
      };
    }
    if (mbps >= 12) {
      return {
        badge: '1080P HIGH BITRATE',
        color: 'text-sky-400',
        bg: 'bg-sky-500/10 border-sky-500/30',
        glow: 'rgba(56, 189, 248, 0.2)',
        desc: 'Pristine 1080p BluRay streaming. Buffer fills ahead of playback effortlessly.',
        bufferRatio: '3.5x Real-time playback speed',
      };
    }
    if (mbps >= 5) {
      return {
        badge: '720P HD STREAMING',
        color: 'text-amber-400',
        bg: 'bg-amber-500/10 border-amber-500/30',
        glow: 'rgba(245, 158, 11, 0.2)',
        desc: 'Standard HD streaming. Browser CDN player (Vidmoly) recommended for instant response.',
        bufferRatio: '1.4x Real-time playback speed',
      };
    }
    return {
      badge: 'SD STREAMING',
      color: 'text-rose-400',
      bg: 'bg-rose-500/10 border-rose-500/30',
      glow: 'rgba(244, 63, 94, 0.2)',
      desc: 'Bandwidth constrained. Use Web Browser Player for automatic adaptive resolution.',
      bufferRatio: '0.8x Real-time playback speed',
    };
  }, [profile]);

  return (
    <div className="w-full relative">
      {/* Top Banner / Header */}
      <div className="text-center mb-8 relative z-10">
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="inline-flex items-center gap-2 rounded-full border border-[#d4af37]/30 bg-[#d4af37]/10 px-3.5 py-1 text-xs font-semibold text-[#e6c86e] mb-3 shadow-[0_0_15px_rgba(212,175,55,0.18)]"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-[#d4af37] animate-pulse" />
          <span className="font-mono tracking-wider uppercase text-[11px] text-gold-metallic">Tenbit CDN Streaming Lab</span>
        </motion.div>

        <h2 className="text-2xl sm:text-4xl font-extrabold tracking-tight text-white mb-2">
          Edge Network & Playback Diagnostics
        </h2>
        <p className="text-xs sm:text-sm text-white/60 max-w-lg mx-auto leading-relaxed">
          Measures real-time Cloudflare CDN throughput, jitter, and verifies device hardware 10-bit HDR decoders.
        </p>
      </div>

      {/* Main Dial & Gauge Container */}
      <div
        className="relative overflow-hidden rounded-3xl border border-[#d4af37]/25 bg-[#0e0d0a] p-6 sm:p-10 shadow-2xl mb-8"
        style={{ boxShadow: '0 24px 60px rgba(0, 0, 0, 0.9), inset 0 1px 0 rgba(255, 243, 176, 0.12)' }}
      >
        {/* Subtle Ambient Radial Lighting */}
        <div
          className="absolute -top-24 left-1/2 -translate-x-1/2 w-96 h-96 rounded-full pointer-events-none opacity-25 blur-3xl transition-opacity duration-700"
          style={{
            background: testing
              ? 'radial-gradient(circle, #d4af37 0%, #10b981 100%)'
              : certificationTier?.glow || 'rgba(212, 175, 55, 0.2)',
          }}
        />

        {/* Phase Step Badges */}
        <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-4 mb-8 text-[11px] font-mono relative z-10">
          <div
            className={`px-3 py-1 rounded-xl border transition-all duration-300 ${
              progress.phase === 'ping'
                ? 'bg-[#d4af37]/20 border-[#d4af37] text-[#e6c86e] shadow-[0_0_12px_rgba(212,175,55,0.3)]'
                : progress.pingMs
                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                : 'bg-white/[0.03] border-white/5 text-white/40'
            }`}
          >
            {progress.pingMs ? (
              <svg className="w-3.5 h-3.5 inline mr-1 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
            ) : '1. '}Latency Probe
          </div>

          <span className="text-white/20">→</span>

          <div
            className={`px-3 py-1 rounded-xl border transition-all duration-300 ${
              progress.phase === 'download'
                ? 'bg-[#d4af37]/20 border-[#d4af37] text-[#e6c86e] shadow-[0_0_12px_rgba(212,175,55,0.3)]'
                : progress.phase === 'done' || profile
                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                : 'bg-white/[0.03] border-white/5 text-white/40'
            }`}
          >
            {progress.phase === 'done' || profile ? (
              <svg className="w-3.5 h-3.5 inline mr-1 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
            ) : '2. '}CDN Throughput
          </div>

          <span className="text-white/20">→</span>

          <div
            className={`px-3 py-1 rounded-xl border transition-all duration-300 ${
              profile
                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                : 'bg-white/[0.03] border-white/5 text-white/40'
            }`}
          >
            {profile ? (
              <svg className="w-3.5 h-3.5 inline mr-1 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
            ) : '3. '}Playback Certification
          </div>
        </div>

        {/* Speedometer Radial Gauge */}
        <div className="relative flex flex-col items-center justify-center my-4">
          <div className="relative w-72 sm:w-84 h-56 flex items-center justify-center">
            <svg className="w-72 sm:w-84 h-56 overflow-visible" viewBox="0 0 200 160">
              <defs>
                <linearGradient id="speed-arc-gradient" x1="0%" y1="100%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#38bdf8" />
                  <stop offset="35%" stopColor="#d4af37" />
                  <stop offset="70%" stopColor="#e6c86e" />
                  <stop offset="100%" stopColor="#34d399" />
                </linearGradient>

                <filter id="gauge-glow" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="3.5" result="glow" />
                  <feMerge>
                    <feMergeNode in="glow" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {/* Background Inactive Track (240 deg arc) */}
              <circle
                cx="100"
                cy="100"
                r="80"
                fill="none"
                stroke="rgba(255, 255, 255, 0.07)"
                strokeWidth="10"
                strokeDasharray="335.1 502.65"
                strokeDashoffset="-83.77"
                strokeLinecap="round"
                transform="rotate(60 100 100)"
              />

              {/* Glowing Active Progress Arc */}
              <circle
                cx="100"
                cy="100"
                r="80"
                fill="none"
                stroke="url(#speed-arc-gradient)"
                strokeWidth="11"
                strokeDasharray="335.1 502.65"
                strokeDashoffset={strokeOffset - 83.77}
                strokeLinecap="round"
                transform="rotate(60 100 100)"
                filter="url(#gauge-glow)"
                className="transition-all duration-300 ease-out"
              />

              {/* Major Scale Tick Marks */}
              {[
                { label: '0', angle: -120 },
                { label: '10', angle: -80 },
                { label: '25', angle: -40 },
                { label: '50', angle: 0 },
                { label: '100', angle: 40 },
                { label: '250', angle: 80 },
                { label: '500+', angle: 120 },
              ].map((tick) => {
                const rad = (tick.angle * Math.PI) / 180;
                const innerR = 64;
                const textR = 52;
                const x1 = 100 + innerR * Math.sin(rad);
                const y1 = 100 - innerR * Math.cos(rad);
                const tx = 100 + textR * Math.sin(rad);
                const ty = 100 - textR * Math.cos(rad);

                return (
                  <g key={tick.label}>
                    <circle cx={x1} cy={y1} r="1.5" fill="rgba(255,255,255,0.3)" />
                    <text
                      x={tx}
                      y={ty + 3}
                      textAnchor="middle"
                      fill="rgba(255, 255, 255, 0.45)"
                      fontSize="7"
                      fontFamily="monospace"
                      fontWeight="bold"
                    >
                      {tick.label}
                    </text>
                  </g>
                );
              })}

              {/* Center Hub */}
              <circle cx="100" cy="100" r="8" fill="#181512" stroke="#d4af37" strokeWidth="2.5" />
              <circle cx="100" cy="100" r="3" fill="#e6c86e" />
            </svg>

            {/* Central Animated Digital Readout */}
            <div className="absolute inset-0 flex flex-col items-center justify-center pt-10 pointer-events-none">
              <motion.div
                key={Math.floor(currentSpeed)}
                initial={{ scale: 0.96 }}
                animate={{ scale: 1 }}
                transition={{ duration: 0.2 }}
                className="flex items-baseline gap-1"
              >
                <span className="font-extrabold text-5xl sm:text-6xl tracking-tight text-white drop-shadow-[0_0_20px_rgba(255,255,255,0.2)]">
                  {currentSpeed.toFixed(1)}
                </span>
              </motion.div>
              <span className="text-xs font-mono font-bold tracking-[0.25em] uppercase text-[#d4af37] mt-1">
                Mbps
              </span>
            </div>
          </div>

          {/* Real-time Waveform / Speed Sparkline during test */}
          {progress.samples.length > 3 && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              className="w-full max-w-sm px-4 pt-2"
            >
              <div className="flex items-center justify-between text-[10px] font-mono text-white/40 mb-1">
                <span>Bitrate Waveform</span>
                <span>Peak: {Math.max(...progress.samples).toFixed(1)} Mbps</span>
              </div>
              <div className="h-8 w-full flex items-end gap-1 bg-black/40 rounded-xl p-1 border border-white/5 overflow-hidden">
                {progress.samples.slice(-28).map((s, idx) => {
                  const maxSample = Math.max(10, ...progress.samples);
                  const hPct = Math.min(100, Math.max(8, (s / maxSample) * 100));
                  return (
                    <motion.div
                      key={idx}
                      initial={{ height: 0 }}
                      animate={{ height: `${hPct}%` }}
                      transition={{ duration: 0.15 }}
                      className="flex-1 bg-gradient-to-t from-[#d4af37] to-emerald-400 rounded-sm opacity-80"
                    />
                  );
                })}
              </div>
            </motion.div>
          )}

          {/* Test Status Indicator */}
          <div className="mt-4 text-center">
            {testing ? (
              <span className="inline-flex items-center gap-2.5 px-4 py-1.5 rounded-full bg-accent/15 border border-[#d4af37]/40 text-xs font-mono font-semibold text-[#e6c86e] shadow-[0_0_16px_rgba(212,175,55,0.25)]">
                <span className="h-2 w-2 rounded-full bg-[#d4af37] animate-ping" />
                {progress.phase === 'ping'
                  ? 'Measuring Edge Latency & Jitter…'
                  : `Downloading CDN Payload (${progress.percent}%)…`}
              </span>
            ) : profile ? (
              <span className="inline-flex items-center gap-2 text-xs font-mono text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-3.5 py-1.5 rounded-full">
                <svg className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                </svg>
                <span>Benchmarked to Cloudflare Edge · Cached locally</span>
              </span>
            ) : (
              <span className="text-xs text-white/50 font-mono">
                Press Start to benchmark edge streaming capability
              </span>
            )}
          </div>
        </div>

        {/* Payload Size Selector & Start Button */}
        <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mt-8 pt-6 border-t border-white/5">
          <div className="flex items-center gap-1 bg-black/50 p-1 rounded-2xl border border-white/5 text-xs font-mono">
            <span className="text-white/40 px-2.5 text-[10px] uppercase font-bold">Payload</span>
            {(['2mb', '5mb', '10mb'] as const).map((sz) => (
              <button
                key={sz}
                onClick={() => setSelectedSize(sz)}
                disabled={testing}
                className={`px-3 py-1.5 rounded-xl transition-all duration-300 ${
                  selectedSize === sz
                    ? 'bg-[#d4af37] text-black font-bold shadow-md shadow-[#d4af37]/30'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                {sz === '2mb' ? '2MB Quick' : sz === '5mb' ? '5MB Std' : '10MB Heavy'}
              </button>
            ))}
          </div>

          <button
            onClick={handleStartTest}
            disabled={testing}
            className="w-full sm:w-auto px-8 py-3.5 rounded-2xl font-bold text-sm tracking-wide transition-all duration-300 shadow-xl flex items-center justify-center gap-2 disabled:opacity-50"
            style={{
              background: 'linear-gradient(135deg, #fff3b0 0%, #e6ca65 25%, #d4af37 55%, #ffd966 75%, #b38728 88%, #8c6414 100%)',
              color: '#060504',
              boxShadow: '0 8px 24px rgba(212, 175, 55, 0.4), inset 0 1px 1px rgba(255, 255, 255, 0.8)',
            }}
            onMouseEnter={(e) => {
              if (!testing) {
                e.currentTarget.style.transform = 'translateY(-2px)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(212, 175, 55, 0.55), inset 0 1px 1px rgba(255, 255, 255, 0.9)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.boxShadow = '0 8px 24px rgba(212, 175, 55, 0.4), inset 0 1px 1px rgba(255, 255, 255, 0.8)';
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
                <span>Re-run Diagnostics</span>
              </>
            ) : (
              <>
                <svg className="w-4 h-4 text-black" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
                </svg>
                <span>Start Speed Diagnostics</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Certification Seal Card (when tested) */}
      {certificationTier && profile && (
        <motion.div
          initial={{ opacity: 0, scale: 0.97 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.5, ease: CINEMATIC_EASE }}
          className={`rounded-3xl border p-6 sm:p-8 mb-8 relative overflow-hidden ${certificationTier.bg}`}
          style={{
            boxShadow: `0 16px 40px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.1), 0 0 30px ${certificationTier.glow}`,
          }}
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 relative z-10">
            <div>
              <span className={`inline-block text-xs font-mono font-extrabold tracking-[0.2em] mb-2 ${certificationTier.color}`}>
                {certificationTier.badge}
              </span>
              <h3 className="text-xl sm:text-2xl font-bold text-white mb-2">
                Certified for Master Bitrate Streaming
              </h3>
              <p className="text-xs sm:text-sm text-white/70 max-w-2xl leading-relaxed">
                {certificationTier.desc}
              </p>
            </div>

            <div className="flex-shrink-0 flex sm:flex-col items-start sm:items-end gap-1 font-mono">
              <span className="text-[10px] text-white/40 uppercase tracking-widest">Ingest Headroom</span>
              <span className={`text-lg sm:text-2xl font-extrabold ${certificationTier.color}`}>
                {certificationTier.bufferRatio}
              </span>
            </div>
          </div>
        </motion.div>
      )}

      {/* Detailed Telemetry & Diagnostics Matrix */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
        {/* Latency card */}
        <div className="rounded-2xl border border-white/10 bg-[#141210]/90 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-mono font-bold tracking-wider uppercase text-white/50">Edge Ping</span>
            <svg className="w-4 h-4 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M8.288 15.038a5.25 5.25 0 017.424 0M5.106 11.856c3.807-3.808 9.98-3.808 13.788 0M1.924 8.674c5.565-5.565 14.587-5.565 20.152 0M12.53 18.22l-.53.53-.53-.53a.75.75 0 011.06 0z" />
            </svg>
          </div>
          <p className="text-2xl font-mono font-bold text-white mb-1">
            {testing ? (progress.pingMs ? `${progress.pingMs} ms` : '—') : profile ? `${profile.pingMs} ms` : '—'}
          </p>
          <p className="text-[11px] text-white/50">
            {profile?.pingMs !== undefined
              ? profile.pingMs < 30
                ? 'Ultra-low edge latency'
                : profile.pingMs < 80
                ? 'Optimal streaming latency'
                : 'Moderate latency'
              : 'Direct CDN round-trip latency'}
          </p>
        </div>

        {/* Jitter card */}
        <div className="rounded-2xl border border-white/10 bg-[#141210]/90 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-mono font-bold tracking-wider uppercase text-white/50">Jitter Stability</span>
            <svg className="w-4 h-4 text-[#d4af37]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
            </svg>
          </div>
          <p className="text-2xl font-mono font-bold text-white mb-1">
            {testing ? (progress.jitterMs !== undefined ? `${progress.jitterMs} ms` : '—') : profile ? `${profile.jitterMs} ms` : '—'}
          </p>
          <p className="text-[11px] text-white/50">
            {profile?.jitterMs !== undefined
              ? profile.jitterMs < 5
                ? 'Rock-solid packet consistency'
                : 'Stable packet stream'
              : 'Packet variance measurement'}
          </p>
        </div>

        {/* Display Resolution & HDR */}
        <div className="rounded-2xl border border-white/10 bg-[#141210]/90 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-mono font-bold tracking-wider uppercase text-white/50">Display Pipeline</span>
            <svg className="w-4 h-4 text-sky-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 20.25h12m-7.5-3v3m3-3v3m-10.125-3h17.25c.621 0 1.125-.504 1.125-1.125V4.875c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125z" />
            </svg>
          </div>
          <p className="text-lg font-mono font-bold text-white mb-1">
            {profile?.device ? profile.device.screenResolution : 'Auto-detected'}
          </p>
          <p className="text-[11px] text-emerald-400 font-medium">
            {profile?.device?.isHdrDisplay ? '10-Bit HDR / Wide Gamut (P3)' : 'SDR 8-Bit Panel'}
          </p>
        </div>

        {/* Hardware HEVC Decoders */}
        <div className="rounded-2xl border border-white/10 bg-[#141210]/90 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-mono font-bold tracking-wider uppercase text-white/50">HEVC Video Decoder</span>
            <svg className="w-4 h-4 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
            </svg>
          </div>
          <p className="text-base font-mono font-bold text-white mb-1">
            {profile?.device?.hevcSupport?.powerEfficient
              ? 'Hardware Accelerated'
              : profile?.device?.hevcSupport?.supported
              ? 'Supported'
              : 'Software Decoder'}
          </p>
          <p className="text-[11px] text-white/50">
            {profile?.device?.hevcSupport?.powerEfficient
              ? 'Zero-CPU battery friendly playback'
              : 'H.265 / Main 10 decoding ready'}
          </p>
        </div>

        {/* AV1 Next-Gen Codec */}
        <div className="rounded-2xl border border-white/10 bg-[#141210]/90 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-mono font-bold tracking-wider uppercase text-white/50">AV1 Next-Gen Pipeline</span>
            <svg className="w-4 h-4 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456zM16.894 20.567L16.5 21.75l-.394-1.183a2.25 2.25 0 00-1.423-1.423L13.5 18.75l1.183-.394a2.25 2.25 0 001.423-1.423l.394-1.183.394 1.183a2.25 2.25 0 001.423 1.423l1.183.394-1.183.394a2.25 2.25 0 00-1.423 1.423z" />
            </svg>
          </div>
          <p className="text-base font-mono font-bold text-white mb-1">
            {profile?.device?.av1Support?.supported ? 'AV1 Hardware Active' : 'Fallback H.264/HEVC'}
          </p>
          <p className="text-[11px] text-white/50">
            Modern high-efficiency compression support
          </p>
        </div>

        {/* Buffer Readiness Score */}
        <div className="rounded-2xl border border-white/10 bg-[#141210]/90 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-mono font-bold tracking-wider uppercase text-white/50">Initial Buffer Estimate</span>
            <svg className="w-4 h-4 text-[#e6be8a]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <p className="text-2xl font-mono font-bold text-[#e6be8a] mb-1">
            {profile ? (profile.downloadSpeedMbps >= 40 ? '< 0.3s' : profile.downloadSpeedMbps >= 15 ? '~0.8s' : '~2.0s') : '—'}
          </p>
          <p className="text-[11px] text-white/50">
            Time to first frame upon pressing play
          </p>
        </div>
      </div>
    </div>
  );
}
