import { Link } from 'react-router-dom';
import { motion, useScroll, useTransform } from 'framer-motion';
import type { Movie } from '../types';
import { getBackdropUrl, getTmdbBackdropUrl } from '../lib/api';
import { formatDuration, formatBitrate, formatFileSize } from '../lib/storage';
import Badge from './Badge';
import { CINEMATIC_EASE } from '../lib/motion';

interface HeroSectionProps {
  movie: Movie;
}

const heroBg = (movie: Movie) =>
  movie.backdrop
    ? getBackdropUrl(movie.backdrop)
    : movie.tmdbBackdropUrl
    ? getTmdbBackdropUrl(movie.tmdbBackdropUrl)
    : null;

export default function HeroSection({ movie }: HeroSectionProps) {
  const bgUrl = heroBg(movie);

  const { scrollY } = useScroll();
  const bgY = useTransform(scrollY, [0, 600], [0, 160]);
  const bgOpacity = useTransform(scrollY, [0, 600], [1, 0.4]);
  const contentY = useTransform(scrollY, [0, 600], [0, -50]);
  const contentOpacity = useTransform(scrollY, [0, 480], [1, 0]);

  return (
    <div className="relative h-[85vh] sm:h-[92vh] min-h-[650px] overflow-hidden">
      {/* Cinematic backdrop with slow zoom and parallax scroll */}
      {bgUrl ? (
        <motion.div
          className="absolute inset-0 will-change-transform"
          style={{ y: bgY, opacity: bgOpacity }}
          initial={{ scale: 1.08 }}
          animate={{ scale: 1 }}
          transition={{ duration: 3, ease: CINEMATIC_EASE }}
        >
          <img
            src={bgUrl}
            alt={movie.title}
            className="w-full h-full object-cover"
          />
        </motion.div>
      ) : (
        <div className="absolute inset-0" style={{ background: 'linear-gradient(135deg, var(--theme-surface, #161311), var(--theme-bg, #0c0a09))' }} />
      )}

      {/* Overlays */}
      <div className="hero-gradient" />
      <div className="hero-gradient-side" />
      <div className="hero-ambient" />

      {/* Bottom fade */}
      <div
        className="absolute bottom-0 left-0 right-0 h-40 pointer-events-none"
        style={{
          background: 'linear-gradient(180deg, transparent 0%, var(--theme-bg, #0c0a09) 100%)',
        }}
      />

      {/* Content */}
      <motion.div
        className="absolute bottom-0 left-0 right-0 pb-16 sm:pb-24 z-10 will-change-transform"
        style={{ y: contentY, opacity: contentOpacity }}
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <motion.div
            initial={{ opacity: 0, y: 60 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3, duration: 1, ease: CINEMATIC_EASE }}
            className="max-w-3xl"
          >
            {/* Featured label */}
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.35, duration: 0.7 }}
              className="flex items-center gap-3 mb-5"
            >
              <div className="w-8 h-[2px] rounded-full" style={{ background: 'linear-gradient(90deg, var(--theme-accent, #c8945c) 0%, transparent 100%)' }} />
              <span
                className="text-[10px] tracking-[0.3em] uppercase font-semibold"
                style={{ color: 'color-mix(in srgb, var(--theme-accent, #c8945c) 60%, transparent)' }}
              >
                Featured Film
              </span>
            </motion.div>

            {/* Title — Playfair Display serif */}
            <motion.h1
              initial={{ opacity: 0, y: 40 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.45, duration: 0.9 }}
              className="font-serif text-5xl sm:text-6xl md:text-7xl lg:text-8xl font-bold text-[color:var(--theme-text)] mb-5 text-balance leading-[1.04] tracking-tight"
              style={{ textShadow: '0 2px 40px rgba(0,0,0,0.5)' }}
            >
              {movie.title}
            </motion.h1>

            {/* Meta row */}
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.55, duration: 0.7 }}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-5"
            >
              {movie.year > 0 && (
                <span className="text-base font-medium" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 75%, transparent)' }}>{movie.year}</span>
              )}
              {movie.duration > 0 && (
                <>
                  <span style={{ color: 'rgba(200, 148, 92, 0.15)' }}>/</span>
                  <span className="text-base" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' }}>{formatDuration(movie.duration)}</span>
                </>
              )}
              {movie.rating && movie.rating > 0 && (
                <>
                  <span style={{ color: 'rgba(200, 148, 92, 0.15)' }}>/</span>
                  <span className="flex items-center gap-1.5 text-base">
                    <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24" style={{ color: 'var(--theme-accent, #c8945c)' }}>
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    <span className="font-semibold" style={{ color: 'var(--theme-accent, #c8945c)' }}>{movie.rating.toFixed(1)}</span>
                  </span>
                </>
              )}
              {movie.resolution && (
                <>
                  <span style={{ color: 'rgba(200, 148, 92, 0.15)' }}>/</span>
                  <span className="font-mono text-sm" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)' }}>{movie.resolution}</span>
                </>
              )}
            </motion.div>

            {/* Badges — minimal, only premium ones */}
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.65, duration: 0.6 }}
              className="flex flex-wrap gap-2 mb-5"
            >
              {movie.badges.filter(b => ['4K', 'Dolby Vision', 'DV', 'HDR', 'HDR10', 'Atmos', 'Dolby Atmos', 'IMAX', 'REMUX'].includes(b)).slice(0, 5).map((badge) => (
                <Badge key={badge} type={badge} />
              ))}
            </motion.div>

            {/* Synopsis */}
            {movie.overview && (
              <motion.p
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.75, duration: 0.6 }}
                className="text-base leading-relaxed mb-7 line-clamp-3 max-w-xl"
                style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 35%, transparent)' }}
              >
                {movie.overview}
              </motion.p>
            )}

            {/* Actions */}
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.85, duration: 0.6 }}
              className="flex flex-wrap gap-4"
            >
              <Link
                to={`/movie/${encodeURIComponent(movie.id)}`}
                className="group relative inline-flex items-center gap-3 px-8 py-4 font-semibold rounded-2xl overflow-hidden transition-all duration-500"
                style={{
                  backgroundColor: 'var(--theme-accent, #c8945c)',
                  color: '#0c0a09',
                  boxShadow: '0 8px 32px color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent-light, #dbb07c) 100%, white)';
                  e.currentTarget.style.boxShadow = '0 12px 40px color-mix(in srgb, var(--theme-accent, #c8945c) 30%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'var(--theme-accent, #c8945c)';
                  e.currentTarget.style.boxShadow = '0 8px 32px color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)';
                }}
              >
                <span className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent -translate-x-full group-hover:translate-x-full transition-transform duration-700" />
                <svg className="w-5 h-5 relative z-10 transition-transform duration-300 group-hover:scale-110" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span className="relative z-10">View Details</span>
              </Link>

              <Link
                to={`/movie/${encodeURIComponent(movie.id)}`}
                className="group inline-flex items-center gap-3 px-7 py-4 font-medium rounded-2xl transition-all duration-500"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)',
                  backdropFilter: 'blur(20px)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.06)';
                  e.currentTarget.style.borderColor = 'rgba(200, 148, 92, 0.15)';
                  e.currentTarget.style.color = 'rgba(200, 148, 92, 0.7)';
                  e.currentTarget.style.boxShadow = '0 4px 16px rgba(200, 148, 92, 0.08)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)';
                  e.currentTarget.style.boxShadow = 'none';
                }}
              >
                <svg className="w-4 h-4 transition-transform duration-300 group-hover:scale-110" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span>Technical Specs</span>
              </Link>
            </motion.div>

            {/* Tech footer — subtle */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 1.1, duration: 0.7 }}
              className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-10 text-xs font-mono"
              style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}
            >
              {movie.codec && <span>{movie.codec.toUpperCase()}</span>}
              {movie.bitrate > 0 && <><span style={{ color: 'rgba(200, 148, 92, 0.08)' }}>/</span><span>{formatBitrate(movie.bitrate)}</span></>}
              {movie.fileSize > 0 && <><span style={{ color: 'rgba(200, 148, 92, 0.08)' }}>/</span><span>{formatFileSize(movie.fileSize)}</span></>}
              {movie.versions && movie.versions.length > 1 && (
                <><span style={{ color: 'rgba(200, 148, 92, 0.08)' }}>/</span><span style={{ color: 'color-mix(in srgb, var(--theme-accent, #c8945c) 50%, transparent)' }}>{movie.versions.length} versions</span></>
              )}
              {movie.container && <><span style={{ color: 'rgba(200, 148, 92, 0.08)' }}>/</span><span>{movie.container.toUpperCase()}</span></>}
            </motion.div>
          </motion.div>
        </div>
      </motion.div>
    </div>
  );
}
