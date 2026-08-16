import { motion } from 'framer-motion';
import type { Movie, MovieVersion } from '../types';

interface WebPlayerProps {
  movie: Movie;
  version: MovieVersion | null;
  onClose: () => void;
  /** Optional vidmoly CDN embed URL — the ONLY in-browser playback engine.
   *  Direct streaming of the master files is intentionally not offered in the
   *  browser (they don't play properly anyway); full quality is VLC/IINA via
   *  the copied stream URL. */
  vidmolyEmbedUrl?: string | null;
}

export default function WebPlayer({ movie, version, onClose, vidmolyEmbedUrl }: WebPlayerProps) {
  // The selected version may have its own vidmoly encode; fall back to the
  // movie-level entry (primary version's encode).
  const embedUrl =
    vidmolyEmbedUrl ??
    version?.vidmoly?.embed_url ??
    movie.vidmoly?.embed_url ??
    null;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[100] bg-black select-none font-sans overflow-hidden"
    >
      <div className="relative w-full h-full flex items-center justify-center bg-black">
        {/* Top Header Bar */}
        <div className="absolute top-0 left-0 right-0 z-30 flex justify-between items-center p-6 bg-gradient-to-b from-black/90 via-black/40 to-transparent pointer-events-none">
          <button
            onClick={onClose}
            className="pointer-events-auto flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 hover:scale-105"
            style={{
              backgroundColor: 'rgba(255,255,255,0.08)',
              backdropFilter: 'blur(12px)',
              border: '1px solid rgba(255,255,255,0.12)',
              color: '#f0ede8',
            }}
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
            <span>Back</span>
          </button>

          <h2
            className="text-lg sm:text-xl font-bold text-[#f0ede8] tracking-tight text-center"
            style={{ textShadow: '0 2px 10px rgba(0,0,0,0.8)' }}
          >
            {movie.title}
          </h2>

          {/* spacer to keep the title centered */}
          <div className="w-20" />
        </div>

        {embedUrl ? (
          <iframe
            src={embedUrl}
            className="w-full h-full border-0"
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            title={movie.title}
          />
        ) : (
          <div className="text-center px-6">
            <div className="text-6xl mb-4 opacity-30">🎬</div>
            <h3 className="text-xl font-bold text-[#f0ede8] mb-2">No browser preview yet</h3>
            <p className="text-sm text-gray-400 max-w-md mx-auto leading-relaxed">
              This film hasn't been encoded on vidmoly yet (or hasn't been uploaded there).
              Copy the stream URL and open it in VLC or IINA for the full-quality file.
            </p>
            <button
              onClick={onClose}
              className="mt-6 px-6 py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 hover:scale-105"
              style={{
                backgroundColor: 'rgba(200, 148, 92, 0.15)',
                border: '1px solid rgba(200, 148, 92, 0.25)',
                color: '#c8945c',
              }}
            >
              Back to Film
            </button>
          </div>
        )}
      </div>
    </motion.div>
  );
}
