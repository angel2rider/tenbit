import { useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';

export interface ServerChoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (source: 'vidara' | 'byse') => void;
  title?: string;
  hasVidara?: boolean;
  hasByse?: boolean;
  activeSource?: 'vidara' | 'byse' | null;
}

export default function ServerChoiceModal({
  isOpen,
  onClose,
  onSelect,
  title,
  hasVidara = true,
  hasByse = true,
  activeSource = null,
}: ServerChoiceModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[100002] flex items-center justify-center p-4 sm:p-6 overflow-y-auto">
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/85"
          />

          {/* Dialog Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 15 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 15 }}
            transition={{ type: 'spring', duration: 0.35, bounce: 0.1 }}
            className="relative w-full max-w-2xl bg-[#0e0d0a] border border-[#d4af37]/30 rounded-3xl p-6 sm:p-8 shadow-2xl z-10 my-auto text-left"
            style={{
              boxShadow: '0 24px 60px rgba(0, 0, 0, 0.9), inset 0 1px 0 rgba(255, 243, 176, 0.12)',
            }}
          >
            {/* Background luxury gradient glow */}
            <div className="absolute -top-24 -left-24 w-72 h-72 bg-[#d4af37]/10 rounded-full blur-3xl pointer-events-none" />
            <div className="absolute -bottom-24 -right-24 w-72 h-72 bg-[#d4af37]/10 rounded-full blur-3xl pointer-events-none" />

            {/* Header */}
            <div className="flex items-start justify-between pb-5 border-b border-white/10 relative z-10">
              <div>
                <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-[#d4af37]/15 border border-[#d4af37]/30 text-[#d4af37] text-[11px] font-mono font-semibold tracking-wider uppercase mb-2">
                  <span>Streaming Mirror Options</span>
                </div>
                <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
                  Choose Streaming Server
                </h3>
                {title && (
                  <p className="text-xs sm:text-sm text-[#f0ede8]/70 mt-1 truncate max-w-md">
                    {title}
                  </p>
                )}
              </div>
              <button
                onClick={onClose}
                aria-label="Close"
                className="p-2 rounded-xl bg-white/5 hover:bg-white/15 text-white/60 hover:text-white transition-colors"
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <p className="text-xs sm:text-sm text-[#f0ede8]/80 mt-4 mb-5 relative z-10 leading-relaxed">
              This preview is available on two distinct hosting providers. Please select the server that best fits your playback preferences:
            </p>

            {/* Server Cards Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 relative z-10">
              {/* Card 1: Vidara */}
              {hasVidara && (
                <div
                  onClick={() => onSelect('vidara')}
                  className={`group cursor-pointer flex flex-col justify-between rounded-2xl p-5 border transition-all duration-200 relative overflow-hidden ${
                    activeSource === 'vidara'
                      ? 'bg-[#d4af37]/15 border-[#d4af37] ring-1 ring-[#d4af37]/50 shadow-lg'
                      : 'bg-white/[0.03] hover:bg-white/[0.07] border-white/10 hover:border-[#d4af37]/50'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-3">
                      <span className="text-[10px] font-mono uppercase tracking-widest px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 font-bold border border-amber-500/30">
                        Server 1
                      </span>
                      {activeSource === 'vidara' && (
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[#d4af37]">
                          Currently Playing
                        </span>
                      )}
                    </div>

                    <h4 className="text-lg font-bold text-white group-hover:text-[#d4af37] transition-colors">
                      Vidara
                    </h4>
                    <p className="text-xs text-white/50 mb-4 font-medium">
                      Multi-Audio & Subtitles
                    </p>

                    <div className="space-y-2.5 text-xs">
                      <div className="flex items-start gap-2 text-[#f0ede8]/90">
                        <svg className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                        </svg>
                        <span>
                          <strong className="text-white">Subtitles included:</strong> Built-in multi-language subtitles
                        </span>
                      </div>
                      <div className="flex items-start gap-2 text-[#f0ede8]/90">
                        <svg className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                        </svg>
                        <span>
                          <strong className="text-white">Multiple audio tracks:</strong> Switchable dual / original audio
                        </span>
                      </div>
                      <div className="flex items-start gap-2 text-amber-300/90">
                        <svg className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                        </svg>
                        <span>
                          <strong className="text-amber-200">Ads & redirects:</strong> Host contains third-party popups
                        </span>
                      </div>
                      <div className="flex items-start gap-2 text-amber-300/90">
                        <svg className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                        </svg>
                        <span>
                          <strong className="text-amber-200">Slower speed:</strong> May buffer during high traffic
                        </span>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect('vidara');
                    }}
                    className={`mt-6 w-full py-2.5 px-4 rounded-xl text-xs font-bold tracking-wide uppercase transition-all duration-200 ${
                      activeSource === 'vidara'
                        ? 'bg-[#d4af37] text-black shadow-md font-bold'
                        : 'bg-white/10 group-hover:bg-[#d4af37] text-white group-hover:text-black font-semibold'
                    }`}
                  >
                    Play with Vidara
                  </button>
                </div>
              )}

              {/* Card 2: Byse */}
              {hasByse && (
                <div
                  onClick={() => onSelect('byse')}
                  className={`group cursor-pointer flex flex-col justify-between rounded-2xl p-5 border transition-all duration-200 relative overflow-hidden ${
                    activeSource === 'byse'
                      ? 'bg-[#d4af37]/15 border-[#d4af37] ring-1 ring-[#d4af37]/50 shadow-lg'
                      : 'bg-white/[0.03] hover:bg-white/[0.07] border-white/10 hover:border-[#d4af37]/50'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-3">
                      <span className="text-[10px] font-mono uppercase tracking-widest px-2.5 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 font-bold border border-cyan-500/30">
                        Server 2
                      </span>
                      {activeSource === 'byse' && (
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[#d4af37]">
                          Currently Playing
                        </span>
                      )}
                    </div>

                    <h4 className="text-lg font-bold text-white group-hover:text-[#d4af37] transition-colors">
                      Byse
                    </h4>
                    <p className="text-xs text-white/50 mb-4 font-medium">
                      Fast CDN & Zero Ads
                    </p>

                    <div className="space-y-2.5 text-xs">
                      <div className="flex items-start gap-2 text-[#f0ede8]/90">
                        <svg className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                        </svg>
                        <span>
                          <strong className="text-white">Zero ads or redirects:</strong> Clean, uninterrupted player
                        </span>
                      </div>
                      <div className="flex items-start gap-2 text-[#f0ede8]/90">
                        <svg className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                        </svg>
                        <span>
                          <strong className="text-white">Better performance:</strong> Faster CDN peering & instant playback
                        </span>
                      </div>
                      <div className="flex items-start gap-2 text-[#f0ede8]/90">
                        <svg className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                        </svg>
                        <span>
                          <strong className="text-white">Upload subtitles:</strong> Supports loading custom .srt / .vtt
                        </span>
                      </div>
                      <div className="flex items-start gap-2 text-white/60">
                        <span className="text-white/40 font-bold text-sm leading-none mt-0.5">•</span>
                        <span>
                          <strong className="text-white/80">No built-in subtitles:</strong> Relies on subtitle upload
                        </span>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect('byse');
                    }}
                    className={`mt-6 w-full py-2.5 px-4 rounded-xl text-xs font-bold tracking-wide uppercase transition-all duration-200 ${
                      activeSource === 'byse'
                        ? 'bg-[#d4af37] text-black shadow-md font-bold'
                        : 'bg-white/10 group-hover:bg-[#d4af37] text-white group-hover:text-black font-semibold'
                    }`}
                  >
                    Play with Byse
                  </button>
                </div>
              )}
            </div>

            {/* Footer note */}
            <div className="mt-5 pt-4 border-t border-white/10 flex items-center justify-between text-[11px] text-white/50 relative z-10">
              <span className="inline-flex items-center gap-1.5">
                <svg className="w-3.5 h-3.5 text-[#d4af37] flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
                </svg>
                <span>You can switch servers anytime in the player's top bar.</span>
              </span>
              <button
                onClick={onClose}
                className="text-white/60 hover:text-white transition-colors underline underline-offset-2"
              >
                Cancel
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
