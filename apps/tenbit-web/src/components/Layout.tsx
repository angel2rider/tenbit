import { ReactNode, lazy, Suspense, useState, useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';

// Overlays are only mounted on interaction — defer their code to keep the
// initial JS bundle focused on the library page.
const SearchBar = lazy(() => import('./SearchBar'));
const SpeedTestModal = lazy(() => import('./SpeedTestModal'));
import { getTheme as getStoredTheme, setTheme as storeTheme } from '../lib/storage';
import { getStoredSpeedProfile, type SpeedTestResult } from '../lib/speedtest';
import { useSmoothScroll } from '../lib/smooth-scroll';

interface LayoutProps {
  children: ReactNode;
}

export default function Layout({ children }: LayoutProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [speedModalOpen, setSpeedModalOpen] = useState(false);
  const [speedProfile, setSpeedProfile] = useState<SpeedTestResult | null>(() => getStoredSpeedProfile());
  const [scrolled, setScrolled] = useState(false);
  const [theme, setThemeState] = useState<'dark' | 'light'>(() => getStoredTheme());
  const location = useLocation();
  const { scrollTo } = useSmoothScroll();

  const progressRef = useRef<HTMLDivElement | null>(null);
  // Sync theme to document attribute + mobile browser chrome color.
  // The crossfade itself is pure CSS: the @property-registered palette
  // variables in index.css transition on <html>, so no class juggling here.
  useEffect(() => {
    const root = document.documentElement;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (theme === 'light') {
      root.setAttribute('data-theme', 'light');
      meta?.setAttribute('content', '#f3ecd9');
    } else {
      root.removeAttribute('data-theme');
      meta?.setAttribute('content', '#0c0a09');
    }
  }, [theme]);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setThemeState(next);
    storeTheme(next);
  };

  useEffect(() => {
    setSearchOpen(false);
  }, [location]);

  useEffect(() => {
    let ticking = false;
    const handleScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        setScrolled(window.scrollY > 60);
        const max = document.documentElement.scrollHeight - window.innerHeight;
        const progress = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
        if (progressRef.current) {
          progressRef.current.style.transform = `scaleX(${progress})`;
        }
        ticking = false;
      });
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.key === '/' || (e.key === 'k' && (e.metaKey || e.ctrlKey))) && !searchOpen) {
        e.preventDefault();
        setSearchOpen(true);
      }
      if (e.key === 'Escape') setSearchOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [searchOpen]);

  const isDetailPage = location.pathname.startsWith('/movie/') || location.pathname.startsWith('/show/');

  return (
    <div className="min-h-screen" style={{ backgroundColor: 'var(--theme-bg, #0c0a09)' }}>
      {/* Unified Floating Glassmorphic Navbar */}
      <header
        className={`fixed top-0 left-0 right-0 z-50 transition-all duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          scrolled
            ? 'h-16 border-b'
            : 'h-16 sm:h-20 border-b border-transparent'
        }`}
        style={{
          background: scrolled
            ? '#080706'
            : 'transparent',
          borderBottomColor: scrolled ? 'rgba(212, 175, 55, 0.22)' : 'transparent',
          boxShadow: scrolled
            ? 'inset 0 1px 0 0 rgba(255, 243, 176, 0.12), 0 12px 36px rgba(0, 0, 0, 0.85)'
            : 'none',
        }}
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-full">
          <div className="flex items-center justify-between h-full">
            {/* Left Brand / Breadcrumb */}
            <div className="flex items-center gap-4">
              <Link
                to="/"
                className="group flex items-center gap-2 text-[11px] font-bold tracking-[0.35em] uppercase transition-all duration-300 text-gold-metallic"
              >
                <span className="h-2 w-2 rounded-full bg-[#d4af37] shadow-[0_0_10px_#d4af37] transition-transform duration-300 group-hover:scale-125" />
                <span className="group-hover:tracking-[0.4em] transition-all duration-300">Tenbit</span>
              </Link>

              {isDetailPage && (
                <div className="hidden sm:flex items-center gap-2 text-xs font-mono">
                  <span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}>/</span>
                  <Link
                    to="/"
                    className="apple-glass-capsule text-[11px] uppercase tracking-wider transition-all duration-300 hover:scale-105"
                  >
                    <span>←</span>
                    <span>Library</span>
                  </Link>
                </div>
              )}
            </div>

            {/* Right Controls */}
            <div className="flex items-center gap-2 sm:gap-2.5">
              {/* Search Button */}
              <button
                onClick={() => setSearchOpen(true)}
                className="apple-glass-capsule text-white/80 transition-all duration-300 group"
                aria-label="Search"
              >
                <svg className="w-3.5 h-3.5 transition-transform duration-300 group-hover:scale-110" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <span className="text-[11px] font-medium tracking-wider hidden sm:inline">Search</span>
                <kbd className="text-[9px] font-mono px-1.5 py-0.2 rounded hidden sm:inline bg-white/10 opacity-70">⌘K</kbd>
              </button>

              {/* Speed Diagnostic Trigger */}
              <button
                onClick={() => setSpeedModalOpen(true)}
                className="apple-glass-capsule text-white/80 transition-all duration-300 group flex items-center gap-1.5"
                title={speedProfile ? `Edge Speed: ${speedProfile.downloadSpeedMbps} Mbps · Click to test` : 'Test playback performance & speed'}
                aria-label="Speed test & playback diagnostics"
              >
                <svg className="w-3.5 h-3.5 text-[#d4af37]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                <span className="text-[11px] font-mono font-semibold hidden sm:inline">
                  {speedProfile ? `${Math.round(speedProfile.downloadSpeedMbps)}M` : 'Diagnostics'}
                </span>
              </button>

              {/* Theme Toggle */}
              <button
                onClick={toggleTheme}
                className="apple-glass-capsule !px-2.5 !py-2 text-white/80 transition-all duration-300 flex items-center justify-center"
                aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              >
                {theme === 'dark' ? (
                  <svg className="w-3.5 h-3.5 text-[#d4af37]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
                  </svg>
                ) : (
                  <svg className="w-3.5 h-3.5 text-[#d4af37]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
                  </svg>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Dynamic Scroll Progress Indicator (CSS transform, no JS animation lib) */}
        <div
          ref={progressRef}
          className="scroll-progress absolute bottom-0 left-0 right-0 h-[2px] origin-left z-50 pointer-events-none"
          style={{
            background: 'var(--gold-metallic-gradient, linear-gradient(90deg, #8c6414 0%, #d4af37 40%, #fff3b0 70%, #d4af37 100%))',
            boxShadow: '0 0 10px rgba(212, 175, 55, 0.8), 0 0 20px rgba(212, 175, 55, 0.4)',
            opacity: scrolled ? 1 : 0,
          }}
        />
      </header>

      {/* Search overlay */}
      {searchOpen && (
        <Suspense fallback={null}>
          <SearchBar onClose={() => setSearchOpen(false)} />
        </Suspense>
      )}

      {/* Main content */}
      <main className="relative">{children}</main>

      {/* Floating Back-To-Top Button */}
      {scrolled && (
        <button
          type="button"
          onClick={() => scrollTo(0, { duration: 1.2 })}
          className="back-to-top fixed bottom-6 right-6 z-40 px-3.5 py-2.5 rounded-2xl flex items-center gap-2 shadow-2xl group transition-all duration-300"
          style={{
            backgroundColor: '#0e0d0a',
            border: '1px solid rgba(212, 175, 55, 0.3)',
            boxShadow: '0 10px 30px rgba(0,0,0,0.8), inset 0 1px 0 rgba(255, 243, 176, 0.15), 0 0 15px rgba(212,175,55,0.12)',
            color: 'var(--theme-accent, #d4af37)',
          }}
          aria-label="Scroll to top"
        >
          <svg className="w-4 h-4 transition-transform duration-300 group-hover:-translate-y-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 10l7-7m0 0l7 7m-7-7v18" />
          </svg>
          <span className="text-xs font-bold tracking-wider hidden sm:inline">Top</span>
        </button>
      )}

      {/* Footer — minimal, elegant */}
      <footer className="relative z-10 mt-40">
        <div className="section-divider mx-auto max-w-7xl" />
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-20 sm:py-24">
          <div className="flex flex-col items-center gap-6">
            <div className="flex items-center gap-4">
              <span className="text-[10px] tracking-[0.35em] uppercase font-bold text-gold-metallic">
                Tenbit
              </span>
              <span className="w-1 h-1 rounded-full bg-[#d4af37]/40" />
              <span className="text-[10px] tracking-wider" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)' }}>
                Personal cinema archive
              </span>
            </div>
            <div className="flex items-center gap-3" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)' }}>
              <span className="text-[9px] uppercase tracking-wider" style={{ color: 'rgba(212, 175, 55, 0.8)' }}>Curated with care</span>
              <span className="w-px h-3" style={{ background: 'rgba(212, 175, 55, 0.1)' }} />
              <Link
                to="/speedtest"
                className="text-[10px] uppercase font-mono tracking-wider transition-colors hover:text-[#d4af37] inline-flex items-center gap-1.5"
                style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)' }}
              >
                <svg className="w-3 h-3 text-[#d4af37]/80" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                <span>Speed Test</span>
              </Link>
              <span className="w-px h-3" style={{ background: 'rgba(212, 175, 55, 0.1)' }} />
              <span className="text-[9px] uppercase tracking-wider" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)' }}>v1.0</span>
            </div>
          </div>
        </div>
      </footer>

      {speedModalOpen && (
        <Suspense fallback={null}>
          <SpeedTestModal
            isOpen={speedModalOpen}
            onClose={() => setSpeedModalOpen(false)}
            onCompleted={(res) => setSpeedProfile(res)}
          />
        </Suspense>
      )}
    </div>
  );
}
