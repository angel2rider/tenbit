import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import type { Movie } from '../types';
import { getPosterUrl, getTmdbPosterUrl } from '../lib/api';
import { formatFileSize, formatDuration } from '../lib/storage';
import { CINEMATIC_EASE } from '../lib/motion';
import RatingBadge from './RatingBadge';

interface MovieCardProps {
  movie: Movie;
  index?: number;
  variant?: 'default' | 'compact' | 'landscape';
}

const PREMIUM_BADGES = ['4K', 'Dolby Vision', 'DV', 'HDR', 'HDR10', 'Atmos', 'Dolby Atmos', 'IMAX', 'REMUX'];

export default function MovieCard({ movie, index = 0, variant = 'default' }: MovieCardProps) {
  const posterUrl = movie.poster
    ? getPosterUrl(movie.poster)
    : movie.tmdbPosterUrl
    ? getTmdbPosterUrl(movie.tmdbPosterUrl)
    : null;

  const isLandscape = variant === 'landscape';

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
      <Link to={`/movie/${encodeURIComponent(movie.id)}`} className="movie-card group block">
        {/* Poster wrapper */}
        <div className={isLandscape ? 'relative w-full aspect-[16/9] rounded-2xl overflow-hidden bg-[rgba(240,237,232,0.03)]' : 'poster-wrapper'}>
          {posterUrl ? (
            <img
              src={posterUrl}
              alt={movie.title}
              className={isLandscape ? 'w-full h-full object-cover transition-all duration-800 group-hover:scale-105' : 'poster-img'}
              loading="lazy"
              decoding="async"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center" style={{ backgroundColor: 'rgba(240,237,232,0.03)' }}>
              <svg className="w-10 h-10 opacity-20 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="2" y="2" width="20" height="20" rx="2.5" />
                <line x1="7" y1="2" x2="7" y2="22" />
                <line x1="17" y1="2" x2="17" y2="22" />
                <line x1="2" y1="12" x2="22" y2="12" />
                <line x1="2" y1="7" x2="7" y2="7" />
                <line x1="2" y1="17" x2="7" y2="17" />
                <line x1="17" y1="17" x2="22" y2="17" />
                <line x1="17" y1="7" x2="22" y2="7" />
              </svg>
            </div>
          )}

          {/* Glass reflection */}
          <div className="card-gloss" />

          {/* Hover overlay with info */}
          <div className="card-overlay">
            <div className="absolute bottom-0 left-0 right-0 p-4" style={{
              background: 'linear-gradient(0deg, rgba(12,10,9,0.95) 0%, rgba(12,10,9,0.3) 70%, transparent 100%)',
              borderRadius: '0 0 calc(1rem - 1px) calc(1rem - 1px)',
            }}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono" style={{ color: 'rgba(240,237,232,0.4)' }}>
                  <span>{movie.resolution}</span>
                  <span style={{ color: 'rgba(240,237,232,0.15)' }}>•</span>
                  <span>{movie.codec.toUpperCase()}</span>
                  {movie.duration > 0 && (
                    <>
                      <span style={{ color: 'rgba(240,237,232,0.15)' }}>•</span>
                      <span>{formatDuration(movie.duration)}</span>
                    </>
                  )}
                  {/* Show Atmos audio channel info */}
                  {(() => {
                    const atmos = movie.audioTracks.find(t =>
                      t.codec.toLowerCase().includes('eac3') || t.codec.toLowerCase().includes('truehd')
                    );
                    if (atmos && movie.badges.some(b => b === 'Atmos' || b === 'Dolby Atmos')) {
                      const chLabel = ({2: '2.0', 6: '5.1', 8: '7.1', 4: '4.0', 1: '1.0'} as Record<number, string>)[atmos.channels] || `${atmos.channels}ch`;
                      return (
                        <>
                          <span style={{ color: 'rgba(200,148,92,0.15)' }}>•</span>
                          <span style={{ color: 'rgba(200,148,92,0.4)' }}>Atmos {chLabel}</span>
                        </>
                      );
                    }
                    return null;
                  })()}
                </div>
                {/* Rating */}
                {movie.rating && movie.rating > 0 && (
                  <span className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-xl text-[11px] font-semibold" style={{
                    backgroundColor: 'rgba(12,10,9,0.5)',
                    backdropFilter: 'blur(8px)',
                    color: 'var(--theme-accent, #c8945c)',
                  }}>
                    <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    {movie.rating.toFixed(1)}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Top-right Age Rating badge */}
          {movie.contentRating && (
            <div className="absolute top-2.5 right-2.5 pointer-events-none z-10">
              <RatingBadge rating={movie.contentRating} size="xs" />
            </div>
          )}

          {/* Top badges — only premium ones */}
          <div className="absolute top-2.5 left-2.5 max-w-[60%] flex flex-wrap gap-1.5 pointer-events-none">
            {PREMIUM_BADGES.filter(b => movie.badges.includes(b)).slice(0, 3).map((badge) => {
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
        <div className="mt-3.5 px-0.5">
          <h3 className="text-sm sm:text-base font-semibold leading-snug truncate transition-all duration-400 group-hover:tracking-wide"
            style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 80%, transparent)' }}
            onMouseEnter={(e) => e.currentTarget.style.color = 'rgba(200, 148, 92, 0.85)'}
            onMouseLeave={(e) => e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 80%, transparent)'}
          >
            {movie.title}
          </h3>
          <div className="flex items-center gap-1.5 sm:gap-2 text-xs mt-1.5 whitespace-nowrap overflow-hidden text-ellipsis transition-all duration-400"
            style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 30%, transparent)' }}
            onMouseEnter={(e) => e.currentTarget.style.color = 'rgba(200, 148, 92, 0.3)'}
            onMouseLeave={(e) => e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 30%, transparent)'}
          >
            <span className="shrink-0">{movie.year}</span>
            {movie.genres && movie.genres.length > 0 && (
              <>
                <span className="shrink-0" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 10%, transparent)' }}>•</span>
                <span className="truncate">{movie.genres[0]}</span>
              </>
            )}
            <span className="shrink-0" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 10%, transparent)' }}>•</span>
            <span className="font-mono shrink-0">{formatFileSize(movie.fileSize)}</span>
          </div>
        </div>
      </Link>
    </motion.div>
  );
}
