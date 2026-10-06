import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import type { TvShow } from '../types';
import { getPosterUrl, getTmdbPosterUrl } from '../lib/api';
import { CINEMATIC_EASE } from '../lib/motion';
import RatingBadge from './RatingBadge';

interface ShowCardProps {
  show: TvShow;
  index?: number;
  variant?: 'default' | 'compact' | 'landscape';
}

const PREMIUM_BADGES = ['4K', 'Dolby Vision', 'DV', 'HDR', 'HDR10', 'Atmos', 'Dolby Atmos', 'IMAX'];

export default function ShowCard({ show, index = 0, variant = 'default' }: ShowCardProps) {
  const posterUrl = show.poster
    ? getPosterUrl(show.poster)
    : show.tmdbPosterUrl
    ? getTmdbPosterUrl(show.tmdbPosterUrl)
    : null;

  const isLandscape = variant === 'landscape';

  const totalEpisodes = show.seasons?.reduce((acc, s) => acc + (s.episodes?.length || 0), 0) || 0;
  const seasonCount = show.seasons?.length || 1;

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        delay: Math.min(index * 0.03, 0.25),
        duration: 0.5,
        ease: CINEMATIC_EASE,
      }}
      whileTap={{ scale: 0.98 }}
    >
      <Link
        to={`/show/${encodeURIComponent(show.id)}`}
        className="movie-card group block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#d4af37] focus-visible:ring-offset-2 focus-visible:ring-offset-[#060608]"
      >
        {/* Poster wrapper */}
        <div className={isLandscape ? 'relative w-full aspect-[16/9] rounded-2xl overflow-hidden bg-[rgba(240,237,232,0.03)]' : 'poster-wrapper'}>
          {posterUrl ? (
            <img
              src={posterUrl}
              alt={show.title}
              className={isLandscape ? 'w-full h-full object-cover transition-all duration-800 group-hover:scale-105' : 'poster-img'}
              loading="lazy"
              decoding="async"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center" style={{ backgroundColor: 'rgba(240,237,232,0.03)' }}>
              <svg className="w-10 h-10 opacity-20 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="2" y="7" width="20" height="15" rx="2.5" />
                <polyline points="17 2 12 7 7 2" />
              </svg>
            </div>
          )}

          {/* Glass reflection */}
          <div className="card-gloss" />

          {/* TV Tag & Age Rating top-right */}
          <div className="absolute top-2.5 right-2.5 flex items-center gap-1.5 pointer-events-none z-10">
            {show.contentRating && (
              <RatingBadge rating={show.contentRating} size="xs" />
            )}
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10px] font-bold tracking-wider uppercase bg-[#110f0b] text-[#d4af37] border border-[#d4af37]/30 whitespace-nowrap shrink-0 leading-none shadow-[0_2px_8px_rgba(0,0,0,0.5)]">
              SERIES
            </span>
          </div>

          {/* Hover overlay with info */}
          <div className="card-overlay">
            <div
              className="absolute bottom-0 left-0 right-0 p-4"
              style={{
                background: 'linear-gradient(0deg, rgba(12,10,9,0.95) 0%, rgba(12,10,9,0.3) 70%, transparent 100%)',
                borderRadius: '0 0 calc(1rem - 1px) calc(1rem - 1px)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-white/50">
                  <span>{seasonCount} {seasonCount === 1 ? 'Season' : 'Seasons'}</span>
                  <span className="text-white/20">•</span>
                  <span>{totalEpisodes} {totalEpisodes === 1 ? 'Episode' : 'Episodes'}</span>
                </div>
                {/* Rating */}
                {show.rating && show.rating > 0 && (
                  <span
                    className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-xl text-[11px] font-semibold"
                    style={{
                      backgroundColor: '#110f0b',
                      border: '1px solid rgba(212, 175, 55, 0.25)',
                      color: 'var(--theme-accent, #d4af37)',
                    }}
                  >
                    <svg className="w-3 h-3 fill-current drop-shadow-[0_0_4px_rgba(212,175,55,0.5)]" viewBox="0 0 24 24">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    {show.rating.toFixed(1)}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Top badges — premium ones */}
          <div className="absolute top-2.5 left-2.5 max-w-[55%] flex flex-wrap gap-1.5 pointer-events-none">
            {PREMIUM_BADGES.filter((b) => show.badges?.includes(b))
              .slice(0, 3)
              .map((badge) => {
                let className = '';
                if (badge === '4K') className = 'badge-4k';
                else if (badge === 'Dolby Vision' || badge === 'DV') className = 'badge-dv';
                else if (badge === 'HDR' || badge === 'HDR10') className = 'badge-hdr';
                else if (badge === 'Atmos' || badge === 'Dolby Atmos') className = 'badge-atmos';
                else if (badge === 'IMAX') className = 'badge-imax';
                else className = 'badge-4k';
                return (
                  <span key={badge} className={`badge text-[10px] px-1.5 py-0.5 ${className}`}>
                    {badge === 'Dolby Vision' ? 'DV' : badge === 'Dolby Atmos' ? 'Atmos' : badge}
                  </span>
                );
              })}
          </div>
        </div>

        {/* Title & info */}
        <div className="mt-3 px-0.5">
          <h3
            className="text-sm sm:text-base font-semibold leading-snug truncate transition-colors duration-200 text-white/90 group-hover:text-[#d4af37]"
          >
            {show.title}
          </h3>
          <div
            className="flex items-center gap-1.5 sm:gap-2 text-xs mt-1 whitespace-nowrap overflow-hidden text-ellipsis text-white/50 transition-colors duration-200"
          >
            <span className="shrink-0">{show.firstAirYear || ''}</span>
            {show.genres && show.genres.length > 0 && (
              <>
                <span className="opacity-40 shrink-0">•</span>
                <span className="truncate">{show.genres[0]}</span>
              </>
            )}
            <span className="opacity-40 shrink-0">•</span>
            <span className="shrink-0 font-mono text-[11px]">{seasonCount}S • {totalEpisodes}EP</span>
          </div>
        </div>
      </Link>
    </motion.div>
  );
}
