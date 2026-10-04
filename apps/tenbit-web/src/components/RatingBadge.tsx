interface RatingBadgeProps {
  rating?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const RATING_DESCRIPTIONS: Record<string, string> = {
  G: 'General Audiences — All ages admitted',
  PG: 'Parental Guidance Suggested — Some material may not be suitable for children',
  'PG-13': 'Parents Strongly Cautioned — Some material may be inappropriate for children under 13',
  R: 'Restricted — Under 17 requires accompanying parent or adult guardian',
  'NC-17': 'Adults Only — No one 17 and under admitted',
  'TV-Y': 'All Children — Appropriate for all ages',
  'TV-Y7': 'Directed to Older Children — Recommended for ages 7 and up',
  'TV-G': 'General Audience — Suitable for all ages',
  'TV-PG': 'Parental Guidance Suggested — May contain material unsuitable for younger children',
  'TV-14': 'Parents Strongly Cautioned — Intended for children 14 and older',
  'TV-MA': 'Mature Audience Only — For viewers 17 and older',
  NR: 'Not Rated',
  UNRATED: 'Unrated',
};

function getRatingConfig(rawRating: string) {
  const norm = rawRating.trim().toUpperCase();

  // 1. Descriptions
  const description =
    RATING_DESCRIPTIONS[norm] ||
    RATING_DESCRIPTIONS[norm.replace(/\s+/g, '')] ||
    `Content Rating: ${rawRating}`;

  // 2. Color styling
  if (norm === 'G' || norm === 'TV-G' || norm === 'TV-Y') {
    return {
      label: norm,
      description,
      style: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.08)]',
    };
  }

  if (norm === 'PG' || norm === 'TV-PG' || norm === 'TV-Y7') {
    return {
      label: norm,
      description,
      style: 'bg-sky-500/10 border-sky-400/30 text-sky-200 shadow-[0_0_12px_rgba(56,189,248,0.08)]',
    };
  }

  if (norm === 'PG-13' || norm === 'PG13' || norm === 'TV-14' || norm === 'TV14') {
    const label = norm.includes('14') ? 'TV-14' : 'PG-13';
    return {
      label,
      description,
      style: 'bg-amber-500/10 border-amber-400/35 text-amber-200 shadow-[0_0_12px_rgba(245,158,11,0.08)]',
    };
  }

  if (norm === 'R' || norm === 'TV-MA' || norm === 'TVMA') {
    const label = norm.includes('MA') ? 'TV-MA' : 'R';
    return {
      label,
      description,
      style: 'bg-rose-500/10 border-rose-500/40 text-rose-300 shadow-[0_0_12px_rgba(244,63,94,0.08)]',
    };
  }

  if (norm === 'NC-17' || norm === 'NC17') {
    return {
      label: 'NC-17',
      description,
      style: 'bg-red-500/15 border-red-500/50 text-red-200 shadow-[0_0_14px_rgba(239,68,68,0.12)]',
    };
  }

  // Fallback for custom or international ratings
  return {
    label: rawRating.trim(),
    description,
    style: 'bg-white/5 border-white/20 text-white/75',
  };
}

const sizeClasses = {
  xs: 'text-[9px] px-1.5 py-[2px] rounded border font-mono font-bold tracking-wider leading-none',
  sm: 'text-[10px] px-1.5 py-0.5 rounded border font-mono font-bold tracking-wider leading-none',
  md: 'text-[11px] px-2 py-0.5 rounded-md border font-mono font-bold tracking-wider leading-none',
  lg: 'text-xs px-2.5 py-1 rounded-md border font-mono font-bold tracking-wider leading-none',
};

export default function RatingBadge({ rating, size = 'sm', className = '' }: RatingBadgeProps) {
  if (!rating || !rating.trim()) return null;

  const { label, description, style } = getRatingConfig(rating);

  return (
    <span
      title={description}
      className={`inline-flex items-center justify-center uppercase select-none transition-colors backdrop-blur-sm cursor-help whitespace-nowrap shrink-0 leading-none ${sizeClasses[size]} ${style} ${className}`}
    >
      {label}
    </span>
  );
}
