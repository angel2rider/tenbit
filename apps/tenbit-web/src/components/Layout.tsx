import { ReactNode, useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AnimatePresence, motion, useScroll, useSpring } from 'framer-motion';
import SearchBar from './SearchBar';
import SpeedTestModal from './SpeedTestModal';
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

  const { scrollYProgress } = useScroll();
  const scaleX = useSpring(scrollYProgress, {
    stiffness: 140,
    damping: 30,
    restDelta: 0.001,
  });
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
    const handleScroll = () => {
      setScrolled(window.scrollY > 60);
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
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
            ? 'h-16 border-b shadow-2xl shadow-black/30'
            : 'h-16 sm:h-20 border-b border-transparent'
        }`}
        style={{
          backgroundColor: scrolled
            ? 'color-mix(in srgb, var(--theme-bg, #0c0a09) 82%, transparent)'
            : 'transparent',
          backdropFilter: scrolled ? 'blur(24px) saturate(160%)' : 'none',
          WebkitBackdropFilter: scrolled ? 'blur(24px) saturate(160%)' : 'none',
          borderColor: scrolled
            ? 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)'
            : 'transparent',
        }}
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-full">
          <div className="flex items-center justify-between h-full">
            {/* Left Brand / Breadcrumb */}
            <div className="flex items-center gap-4">
              <Link
                to="/"
                className="group flex items-center gap-2 text-[11px] font-bold tracking-[0.35em] uppercase transition-all duration-300"
                style={{ color: 'var(--theme-accent, #c8945c)' }}
              >
                <span className="h-2 w-2 rounded-full bg-current shadow-[0_0_8px_currentColor] transition-transform duration-300 group-hover:scale-125" />
                <span className="group-hover:tracking-[0.4em] transition-all duration-300">Tenbit</span>
              </Link>

              {isDetailPage && (
                <div className="hidden sm:flex items-center gap-2 text-xs font-mono">
                  <span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}>/</span>
                  <Link
                    to="/"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] uppercase tracking-wider transition-all duration-300 hover:scale-105"
                    style={{
                      backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                      color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.color = 'var(--theme-accent, #c8945c)';
                      e.currentTarget.style.borderColor = 'rgba(200, 148, 92, 0.3)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)';
                      e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)';
                    }}
                  >
                    <span>←</span>
                    <span>Library</span>
                  </Link>
                </div>
              )}
            </div>

            {/* Right Controls */}
            <div className="flex items-center gap-2.5 sm:gap-3">
              {/* Search Button */}
              <button
                onClick={() => setSearchOpen(true)}
                className="relative flex items-center gap-2 px-3 sm:px-3.5 h-9 rounded-xl transition-all duration-300 group"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 12%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 25%, transparent)';
                  e.currentTarget.style.color = 'var(--theme-accent, #c8945c)';
                  e.currentTarget.style.boxShadow = '0 4px 16px color-mix(in srgb, var(--theme-accent, #c8945c) 12%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)';
                  e.currentTarget.style.boxShadow = 'none';
                }}
                aria-label="Search"
              >
                <svg className="w-3.5 h-3.5 transition-transform duration-300 group-hover:scale-110" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <span className="text-[11px] font-medium tracking-wider hidden sm:inline">Search</span>
                <kbd className="text-[9px] font-mono px-1.5 py-0.5 rounded hidden sm:inline" style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 5%, transparent)',
                  opacity: 0.6,
                }}>⌘K</kbd>
              </button>

              {/* Speed Diagnostic Trigger */}
              <button
                onClick={() => setSpeedModalOpen(true)}
                className="relative flex items-center gap-1.5 px-3 h-9 rounded-xl transition-all duration-300 group"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 12%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 25%, transparent)';
                  e.currentTarget.style.color = 'var(--theme-accent, #c8945c)';
                  e.currentTarget.style.boxShadow = '0 4px 16px color-mix(in srgb, var(--theme-accent, #c8945c) 12%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)';
                  e.currentTarget.style.boxShadow = 'none';
                }}
                title={speedProfile ? `Edge Speed: ${speedProfile.downloadSpeedMbps} Mbps · Click to test` : 'Test playback performance & speed'}
                aria-label="Speed test & playback diagnostics"
              >
                <span className="text-xs">⚡</span>
                <span className="text-[11px] font-mono font-semibold hidden sm:inline">
                  {speedProfile ? `${Math.round(speedProfile.downloadSpeedMbps)}M` : 'Speed'}
                </span>
              </button>

              {/* Theme Toggle */}
              <button
                onClick={toggleTheme}
                className="relative flex items-center justify-center w-9 h-9 rounded-xl transition-all duration-300"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 12%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 25%, transparent)';
                  e.currentTarget.style.color = 'var(--theme-accent, #c8945c)';
                  e.currentTarget.style.boxShadow = '0 4px 16px color-mix(in srgb, var(--theme-accent, #c8945c) 12%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 7%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 60%, transparent)';
                  e.currentTarget.style.boxShadow = 'none';
                }}
                aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              >
                {theme === 'dark' ? (
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />
                  </svg>
                ) : (
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21.752 15.002A9.718 9.718 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z" />
                  </svg>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Dynamic Scroll Progress Indicator (Modern Web Guidance) */}
        <motion.div
          className="absolute bottom-0 left-0 right-0 h-[2px] origin-left z-50 pointer-events-none"
          style={{
            scaleX,
            background: 'linear-gradient(90deg, #c8945c 0%, #dbb07c 50%, #f0ede8 100%)',
            boxShadow: '0 0 10px rgba(200, 148, 92, 0.8), 0 0 20px rgba(200, 148, 92, 0.4)',
            opacity: scrolled ? 1 : 0,
            transition: 'opacity 0.3s ease',
          }}
        />
      </header>

      {/* Search overlay */}
      <AnimatePresence>
        {searchOpen && <SearchBar onClose={() => setSearchOpen(false)} />}
      </AnimatePresence>

      {/* Main content */}
      <main className="relative z-10">{children}</main>

      {/* Floating Back-To-Top Button */}
      <AnimatePresence>
        {scrolled && (
          <motion.button
            initial={{ opacity: 0, y: 20, scale: 0.8 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.8 }}
            whileHover={{ scale: 1.08, y: -2 }}
            whileTap={{ scale: 0.94 }}
            onClick={() => scrollTo(0, { duration: 1.2 })}
            className="fixed bottom-6 right-6 z-40 px-3.5 py-2.5 rounded-2xl flex items-center gap-2 shadow-2xl backdrop-blur-xl group transition-all duration-300"
            style={{
              backgroundColor: 'rgba(18, 15, 13, 0.85)',
              border: '1px solid rgba(200, 148, 92, 0.25)',
              boxShadow: '0 10px 30px rgba(0,0,0,0.6), 0 0 20px rgba(200,148,92,0.15)',
              color: 'var(--theme-accent, #c8945c)',
            }}
            aria-label="Scroll to top"
          >
            <svg className="w-4 h-4 transition-transform duration-300 group-hover:-translate-y-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 10l7-7m0 0l7 7m-7-7v18" />
            </svg>
            <span className="text-xs font-bold tracking-wider hidden sm:inline">Top</span>
          </motion.button>
        )}
      </AnimatePresence>

      {/* Footer — minimal, elegant */}
      <footer className="relative z-10 mt-40">
        <div className="section-divider mx-auto max-w-7xl" />
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-20 sm:py-24">
          <div className="flex flex-col items-center gap-6">
            <div className="flex items-center gap-4">
              <span className="text-[10px] tracking-[0.35em] uppercase font-bold" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>
                Tenbit
              </span>
              <span style={{ color: 'rgba(200, 148, 92, 0.08)' }}>✦</span>
              <span className="text-[10px] tracking-wider" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 12%, transparent)' }}>
                Personal cinema archive
              </span>
            </div>
            <div className="flex items-center gap-3" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)' }}>
              <span className="text-[9px] uppercase tracking-wider" style={{ color: 'rgba(200, 148, 92, 0.15)' }}>Curated with care</span>
              <span className="w-px h-3" style={{ background: 'rgba(200, 148, 92, 0.06)' }} />
              <span className="text-[9px] uppercase tracking-wider" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)' }}>v1.0</span>
            </div>
          </div>
        </div>
      </footer>

      <SpeedTestModal
        isOpen={speedModalOpen}
        onClose={() => setSpeedModalOpen(false)}
        onCompleted={(res) => setSpeedProfile(res)}
      />
    </div>
  );
}
