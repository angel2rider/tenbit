import { motion } from 'framer-motion';

interface BadgeProps {
  type: string;
  size?: 'sm' | 'md' | 'lg';
}

interface BadgeStyle {
  className: string;
  icon: string;
}

const badgeStyles: Record<string, BadgeStyle> = {
  // Resolution
  '4K': { className: 'badge-4k', icon: '4K' },
  '2160p': { className: 'badge-4k', icon: '4K' },
  '1080p': { className: 'bg-blue-500/8 border-blue-500/15 text-blue-300/80', icon: '1080p' },
  '720p': { className: 'bg-cyan-500/8 border-cyan-500/15 text-cyan-300/80', icon: '720p' },

  // HDR
  HDR: { className: 'badge-hdr', icon: 'HDR' },
  HDR10: { className: 'badge-hdr', icon: 'HDR10' },
  HDR10Plus: { className: 'badge-hdr', icon: 'HDR10+' },
  'Dolby Vision': { className: 'badge-dv', icon: 'DV' },
  DV: { className: 'badge-dv', icon: 'DV' },

  // Video codecs
  HEVC: { className: 'badge-codec', icon: 'HEVC' },
  H265: { className: 'badge-codec', icon: 'H.265' },
  H264: { className: 'bg-sky-500/8 border-sky-500/15 text-sky-300/80', icon: 'H.264' },
  AV1: { className: 'badge-codec', icon: 'AV1' },
  VP9: { className: 'badge-codec', icon: 'VP9' },
  x265: { className: 'badge-codec', icon: 'x265' },

  // Audio
  Atmos: { className: 'badge-atmos', icon: 'Atmos' },
  'Dolby Atmos': { className: 'badge-atmos', icon: 'Atmos' },
  'DTS-HD': { className: 'bg-rose-500/8 border-rose-500/15 text-rose-300/80', icon: 'DTS-HD' },
  'DTS-HD MA': { className: 'bg-rose-500/8 border-rose-500/15 text-rose-300/80', icon: 'DTS-HD MA' },
  'DTS:X': { className: 'bg-rose-500/10 border-rose-500/20 text-rose-300', icon: 'DTS:X' },
  TrueHD: { className: 'bg-pink-500/8 border-pink-500/15 text-pink-300/80', icon: 'TrueHD' },
  'Dolby TrueHD': { className: 'bg-pink-500/8 border-pink-500/15 text-pink-300/80', icon: 'TrueHD' },
  EAC3: { className: 'badge-audio', icon: 'E-AC3' },
  AC3: { className: 'badge-audio', icon: 'AC3' },
  DTS: { className: 'bg-orange-500/8 border-orange-500/15 text-orange-300/80', icon: 'DTS' },
  AAC: { className: 'bg-lime-500/8 border-lime-500/15 text-lime-300/80', icon: 'AAC' },
  FLAC: { className: 'bg-green-500/8 border-green-500/15 text-green-300/80', icon: 'FLAC' },
  Opus: { className: 'bg-teal-500/8 border-teal-500/15 text-teal-300/80', icon: 'Opus' },
  MP3: { className: 'bg-yellow-500/8 border-yellow-500/15 text-yellow-300/80', icon: 'MP3' },

  // Containers
  matroska: { className: 'bg-white/5 border-white/10 text-white/50', icon: 'MKV' },
  mkv: { className: 'bg-white/5 border-white/10 text-white/50', icon: 'MKV' },
  mp4: { className: 'bg-white/5 border-white/10 text-white/50', icon: 'MP4' },
  webm: { className: 'bg-white/5 border-white/10 text-white/50', icon: 'WebM' },

  // IMAX
  IMAX: { className: 'badge-imax', icon: 'IMAX' },

  // General
  '10-bit': { className: 'bg-blue-500/8 border-blue-500/15 text-blue-300/70', icon: '10-bit' },
  '10bit': { className: 'bg-blue-500/8 border-blue-500/15 text-blue-300/70', icon: '10-bit' },
  REMUX: { className: 'bg-amber-500/8 border-amber-500/15 text-amber-300/80', icon: 'REMUX' },
  'WEB-DL': { className: 'bg-cyan-500/8 border-cyan-500/15 text-cyan-300/70', icon: 'WEB-DL' },
  BluRay: { className: 'bg-blue-500/8 border-blue-500/15 text-blue-300/70', icon: 'BluRay' },
};

const sizeClasses = {
  sm: 'text-[10px] px-1.5 py-0.5',
  md: 'text-[11px] px-2.5 py-0.5',
  lg: 'text-xs px-3 py-1',
};

function getBadgeStyle(type: string): BadgeStyle {
  if (badgeStyles[type]) return badgeStyles[type];

  const lower = type.toLowerCase();
  for (const [key, val] of Object.entries(badgeStyles)) {
    if (key.toLowerCase() === lower) return val;
  }

  return {
    className: 'bg-white/3 border-white/6 text-white/50',
    icon: type,
  };
}

export default function Badge({ type, size = 'md' }: BadgeProps) {
  const style = getBadgeStyle(type);

  return (
    <motion.span
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.4, ease: [0.165, 0.84, 0.44, 1] }}
      className={`badge ${sizeClasses[size]} ${style.className}`}
    >
      {style.icon}
    </motion.span>
  );
}
