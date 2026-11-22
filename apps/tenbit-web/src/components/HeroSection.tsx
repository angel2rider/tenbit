import { Link } from 'react-router-dom';
import type { CompactMovie, CompactShow } from '../types';
import { getBackdropUrl, getTmdbBackdropUrl } from '../lib/api';
import { formatDuration, formatBitrate, formatFileSize } from '../lib/storage';
import Badge from './Badge';
import RatingBadge from './RatingBadge';
import { GoldButton } from './GoldButton';

export type FeaturedItem =
  | { type: 'movie'; data: CompactMovie }
  | { type: 'show'; data: CompactShow };

interface HeroSectionProps {
  item: FeaturedItem;
  direction?: number;
  priority?: boolean;
}

const getHeroBg = (item: FeaturedItem): string | null => {
  const d = item.data;
  if (d.backdrop) return getBackdropUrl(d.backdrop);
  if (d.tmdbBackdropUrl) return getTmdbBackdropUrl(d.tmdbBackdropUrl);
  return null;
};

/**
 * Above-the-fold hero. Deliberately plain DOM + CSS animations: framer-motion
 * made the LCP text start at opacity 0 and wait for a JS-driven transition,
 * which cost seconds on mobile. Motion is reserved for lazy detail pages.
 */
export default function HeroSection({ item, direction = 0, priority = true }: HeroSectionProps) {
  const isMovie = item.type === 'movie';
  const movie = isMovie ? (item.data as CompactMovie) : null;
  const show = !isMovie ? (item.data as CompactShow) : null;
  const data = item.data;

  const bgUrl = getHeroBg(item);
  const detailLink = isMovie
    ? `/movie/${encodeURIComponent(movie!.id)}`
    : `/show/${encodeURIComponent(show!.id)}`;

  const seasonCount = show?.seasonCount ?? 0;
  const totalEpisodes = show?.episodeCount ?? 0;

  return (
    <div className="relative h-[64vh] sm:h-[70vh] min-h-[500px] max-h-[720px] w-full overflow-hidden select-none bg-[#0c0a09]">
      {/* Cinematic backdrop layer */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        {bgUrl ? (
          <img
            key={bgUrl}
            src={bgUrl}
            alt=""
            aria-hidden="true"
            className="hero-bg-img absolute inset-0 w-full h-full object-cover"
            decoding="async"
            fetchPriority={priority ? 'high' : 'auto'}
          />
        ) : (
          <div
            className="w-full h-full"
            style={{
              background:
                'linear-gradient(135deg, var(--theme-surface, #161311), var(--theme-bg, #0c0a09))',
            }}
          />
        )}
      </div>

      {/* Overlays */}
      <div className="hero-gradient pointer-events-none" />
      <div className="hero-gradient-side pointer-events-none" />
      <div className="hero-ambient pointer-events-none" />

      {/* Bottom fade */}
      <div
        className="absolute bottom-0 left-0 right-0 h-40 pointer-events-none z-[5]"
        style={{
          background:
            'linear-gradient(180deg, transparent 0%, var(--theme-bg, #0c0a09) 100%)',
        }}
      />

      {/* Content Layer */}
      <div className="absolute bottom-0 left-0 right-0 pb-10 sm:pb-16 z-10">
        <div className="max-w-7xl mx-auto px-5 sm:px-16 lg:px-20">
          <div
            key={data.id}
            className={`hero-content ${direction > 0 ? 'hero-content-next' : 'hero-content-prev'} max-w-3xl`}
          >
            {/* Featured label */}
            <div className="flex items-center gap-3 mb-3">
              <div
                className="w-8 h-[2px] rounded-full"
                style={{
                  background:
                    'linear-gradient(90deg, var(--theme-accent, #d4af37) 0%, transparent 100%)',
                }}
              />
              <span className="text-[11px] tracking-[0.3em] uppercase font-bold text-gold-metallic">
                {isMovie ? 'Featured Film' : 'Featured Series'}
              </span>
            </div>

            {/* Title */}
            <h1
              className="font-sans text-3xl sm:text-5xl md:text-6xl lg:text-7xl font-black text-white mb-3 text-balance leading-[1.05] tracking-[-0.03em]"
              style={{ textShadow: '0 4px 50px rgba(0,0,0,0.85)' }}
            >
              {data.title}
            </h1>

            {/* Meta row */}
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 mb-4 text-sm">
              {isMovie && movie!.year > 0 && (
                <span className="font-semibold tracking-wider text-white/90 shrink-0">
                  {movie!.year}
                </span>
              )}
              {!isMovie && show!.firstAirYear && (
                <span className="font-semibold tracking-wider text-white/90 shrink-0">
                  {show!.firstAirYear}
                </span>
              )}

              {isMovie && movie!.duration > 0 && (
                <>
                  <span className="shrink-0" style={{ color: 'rgba(212, 175, 55, 0.5)' }}>/</span>
                  <span className="text-white/80 font-medium shrink-0">
                    {formatDuration(movie!.duration)}
                  </span>
                </>
              )}

              {!isMovie && (
                <>
                  <span className="shrink-0" style={{ color: 'rgba(212, 175, 55, 0.5)' }}>/</span>
                  <span className="text-white/80 font-medium shrink-0">
                    {seasonCount} {seasonCount === 1 ? 'Season' : 'Seasons'}
                    {totalEpisodes > 0 && ` • ${totalEpisodes} Episodes`}
                  </span>
                </>
              )}

              {data.rating && data.rating > 0 && (
                <>
                  <span className="shrink-0" style={{ color: 'rgba(212, 175, 55, 0.5)' }}>/</span>
                  <span className="flex items-center gap-1.5 font-bold text-[#d4af37] shrink-0">
                    <svg className="w-4 h-4 fill-current drop-shadow-[0_0_6px_rgba(212,175,55,0.6)]" viewBox="0 0 24 24">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    <span className="text-gold-metallic">{data.rating.toFixed(1)}</span>
                  </span>
                </>
              )}

              {data.contentRating && (
                <>
                  <span className="shrink-0" style={{ color: 'rgba(212, 175, 55, 0.5)' }}>/</span>
                  <RatingBadge rating={data.contentRating} size="sm" className="shrink-0" />
                </>
              )}

              {isMovie && movie!.resolution && (
                <>
                  <span className="shrink-0" style={{ color: 'rgba(212, 175, 55, 0.5)' }}>/</span>
                  <span className="font-mono text-xs text-white/70 shrink-0">
                    {movie!.resolution}
                  </span>
                </>
              )}
            </div>

            {/* Badges */}
            {data.badges && data.badges.length > 0 && (
              <div className="flex flex-wrap gap-2 mb-4">
                {data.badges
                  .filter((b) =>
                    [
                      '4K', 'Dolby Vision', 'DV', 'HDR', 'HDR10', 'Atmos',
                      'Dolby Atmos', 'IMAX', 'REMUX', 'HEVC',
                    ].includes(b)
                  )
                  .slice(0, 5)
                  .map((badge) => (
                    <Badge key={badge} type={badge} />
                  ))}
              </div>
            )}

            {/* Synopsis */}
            {data.overview && (
              <p className="text-sm sm:text-base leading-relaxed mb-5 line-clamp-2 max-w-xl text-white/85">
                {data.overview}
              </p>
            )}

            {/* Actions */}
            <div className="flex flex-wrap gap-3 sm:gap-4">
              <GoldButton
                as="link"
                to={detailLink}
                size="md"
                className="rounded-2xl"
                innerClassName="px-6 sm:px-8 py-3.5 sm:py-4"
              >
                <svg
                  className="w-5 h-5 relative z-10 transition-transform duration-300 group-hover:scale-110 text-[#dea42b] drop-shadow-[0_0_8px_rgba(222,164,43,0.5)]"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span className="relative z-10 text-xs font-extrabold uppercase tracking-[0.14em] text-[#f7f5f0] drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                  {isMovie ? 'Watch Movie' : 'Watch Series'}
                </span>
              </GoldButton>

              <Link to={detailLink} className="apple-glass-btn group !px-6 !py-3.5 !rounded-2xl">
                <svg
                  className="w-4 h-4 transition-transform duration-200 group-hover:scale-110 text-[#d4af37]"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0114 0z" />
                </svg>
                <span className="text-xs font-bold uppercase tracking-widest">
                  {isMovie ? 'Technical Specs' : 'Browse Episodes'}
                </span>
              </Link>
            </div>

            {/* Tech footer */}
            {isMovie && movie && (
              <div
                className="flex flex-wrap items-center gap-x-3.5 gap-y-1 mt-4 sm:mt-5 text-xs font-mono"
                style={{
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)',
                }}
              >
                {movie.codec && <span>{movie.codec.toUpperCase()}</span>}
                {movie.bitrate > 0 && (
                  <>
                    <span style={{ color: 'rgba(212, 175, 55, 0.4)' }}>/</span>
                    <span>{formatBitrate(movie.bitrate)}</span>
                  </>
                )}
                {movie.fileSize > 0 && (
                  <>
                    <span style={{ color: 'rgba(212, 175, 55, 0.4)' }}>/</span>
                    <span>{formatFileSize(movie.fileSize)}</span>
                  </>
                )}
                {(movie.versionCount ?? 1) > 1 && (
                  <>
                    <span style={{ color: 'rgba(212, 175, 55, 0.4)' }}>/</span>
                    <span
                      style={{
                        color: 'color-mix(in srgb, var(--theme-accent, #d4af37) 80%, transparent)',
                      }}
                    >
                      {movie.versionCount} versions
                    </span>
                  </>
                )}
                {movie.container && (
                  <>
                    <span style={{ color: 'rgba(212, 175, 55, 0.4)' }}>/</span>
                    <span>{movie.container.toUpperCase()}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
