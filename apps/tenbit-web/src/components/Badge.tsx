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
  '1080p': { className: 'badge-1080p', icon: '1080p' },
  '1440p': { className: 'badge-1440p', icon: '1440p' },
  '720p': { className: 'badge-720p', icon: '720p' },

  // HDR
  HDR: { className: 'badge-hdr', icon: 'HDR' },
  HDR10: { className: 'badge-hdr', icon: 'HDR10' },
  HDR10Plus: { className: 'badge-hdr', icon: 'HDR10+' },
  'Dolby Vision': { className: 'badge-dv', icon: 'DV' },
  DV: { className: 'badge-dv', icon: 'DV' },

  // Video codecs
  HEVC: { className: 'badge-codec', icon: 'HEVC' },
  H265: { className: 'badge-codec', icon: 'H.265' },
  H264: { className: 'badge-h264', icon: 'H.264' },
  AV1: { className: 'badge-codec', icon: 'AV1' },
  VP9: { className: 'badge-codec', icon: 'VP9' },
  x265: { className: 'badge-codec', icon: 'x265' },

  // Audio
  Atmos: { className: 'badge-atmos', icon: 'Atmos' },
  'Dolby Atmos': { className: 'badge-atmos', icon: 'Atmos' },
  'DTS-HD': { className: 'badge-dts', icon: 'DTS-HD' },
  'DTS-HD MA': { className: 'badge-dts', icon: 'DTS-HD MA' },
  'DTS:X': { className: 'badge-dts', icon: 'DTS:X' },
  TrueHD: { className: 'badge-truehd', icon: 'TrueHD' },
  'Dolby TrueHD': { className: 'badge-truehd', icon: 'TrueHD' },
  EAC3: { className: 'badge-audio', icon: 'E-AC3' },
  AC3: { className: 'badge-audio', icon: 'AC3' },
  DTS: { className: 'badge-dts', icon: 'DTS' },
  AAC: { className: 'badge-aac', icon: 'AAC' },
  FLAC: { className: 'badge-flac', icon: 'FLAC' },
  Opus: { className: 'badge-opus', icon: 'Opus' },
  MP3: { className: 'badge-mp3', icon: 'MP3' },

  // Containers
  matroska: { className: 'badge-container', icon: 'MKV' },
  mkv: { className: 'badge-container', icon: 'MKV' },
  mp4: { className: 'badge-container', icon: 'MP4' },
  webm: { className: 'badge-container', icon: 'WebM' },

  // IMAX
  IMAX: { className: 'badge-imax', icon: 'IMAX' },

  // General
  '10-bit': { className: 'badge-10bit', icon: '10-bit' },
  '10bit': { className: 'badge-10bit', icon: '10-bit' },
  REMUX: { className: 'badge-remux', icon: 'REMUX' },
  'WEB-DL': { className: 'badge-webdl', icon: 'WEB-DL' },
  BluRay: { className: 'badge-10bit', icon: 'BluRay' },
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
    className: 'badge-fallback',
    icon: type,
  };
}

export default function Badge({ type, size = 'md' }: BadgeProps) {
  const style = getBadgeStyle(type);

  return (
    <span className={`badge ${sizeClasses[size]} ${style.className}`}>
      {style.icon}
    </span>
  );
}
