import { ReactNode, useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import SearchBar from './SearchBar';
import SpeedTestModal from './SpeedTestModal';
import { getTheme as getStoredTheme, setTheme as storeTheme } from '../lib/storage';
import { getStoredSpeedProfile, type SpeedTestResult } from '../lib/speedtest';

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

  return (
    <div className="min-h-screen" style={{ backgroundColor: 'var(--theme-bg, #0c0a09)' }}>
      {/* Navigation — disappears into background, only visible when needed */}
      <motion.header
        initial={{ y: 0 }}
        animate={{
          y: scrolled ? -100 : 0,
          opacity: scrolled ? 0 : 1,
        }}
        transition={{ duration: 0.6, ease: [0.165, 0.84, 0.44, 1] }}
        className="fixed top-0 left-0 right-0 z-50"
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16 sm:h-20">
            {/* TENBIT wordmark */}
            <Link
              to="/"
              className="text-[11px] font-bold tracking-[0.35em] uppercase transition-all duration-400"
              style={{ color: 'rgba(200, 148, 92, 0.5)' }}
              onMouseEnter={(e) => e.currentTarget.style.color = 'rgba(200, 148, 92, 0.7)'}
              onMouseLeave={(e) => e.currentTarget.style.color = 'rgba(200, 148, 92, 0.5)'}
            >
              Tenbit
            </Link>

            {/* Right side — glassmorphism controls */}
            <div className="flex items-center gap-3">
              {/* Glassmorphism Search Button */}
              <button
                onClick={() => setSearchOpen(true)}
                className="relative flex items-center gap-2.5 px-4 h-9 rounded-xl transition-all duration-400 group"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)',
                  WebkitBackdropFilter: 'blur(16px)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 10%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-accent, #c8945c) 70%, transparent)';
                  e.currentTarget.style.boxShadow = '0 4px 20px color-mix(in srgb, var(--theme-accent, #c8945c) 8%, transparent), inset 0 1px 0 color-mix(in srgb, var(--theme-accent, #c8945c) 10%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)';
                  e.currentTarget.style.boxShadow = 'none';
                }}
                aria-label="Search"
              >
                <svg className="w-[15px] h-[15px] transition-transform duration-300 group-hover:scale-105" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <span className="text-[10px] font-medium tracking-wider hidden sm:inline">Search</span>
                <kbd className="text-[8px] font-mono px-1.5 py-0.5 rounded hidden sm:inline" style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 5%, transparent)',
                  color: 'inherit',
                  opacity: 0.5,
                }}>⌘K</kbd>
              </button>

              {/* Speed Test Diagnostic Trigger */}
              <button
                onClick={() => setSpeedModalOpen(true)}
                className="relative flex items-center gap-1.5 px-3 h-9 rounded-xl transition-all duration-400 group"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)',
                  WebkitBackdropFilter: 'blur(16px)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 10%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-accent, #c8945c) 70%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)';
                }}
                title={speedProfile ? `Edge Speed: ${speedProfile.downloadSpeedMbps} Mbps · Click to re-test` : 'Test playback performance & speed'}
                aria-label="Speed test & playback diagnostics"
              >
                <span className="text-xs">⚡</span>
                <span className="text-[10px] font-mono font-semibold hidden sm:inline">
                  {speedProfile ? `${speedProfile.downloadSpeedMbps}M` : 'Speed'}
                </span>
              </button>

              {/* Theme Toggle */}
              <button
                onClick={toggleTheme}
                className="relative flex items-center justify-center w-9 h-9 rounded-xl transition-all duration-400"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)',
                  WebkitBackdropFilter: 'blur(16px)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 10%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-accent, #c8945c) 70%, transparent)';
                  e.currentTarget.style.boxShadow = '0 4px 20px color-mix(in srgb, var(--theme-accent, #c8945c) 8%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)';
                  e.currentTarget.style.boxShadow = 'none';
                }}
                aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              >
                {theme === 'dark' ? (
                  <svg className="w-[15px] h-[15px]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />
                  </svg>
                ) : (
                  <svg className="w-[15px] h-[15px]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21.752 15.002A9.718 9.718 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z" />
                  </svg>
                )}
              </button>
            </div>
          </div>
        </div>
      </motion.header>

      {/* Hidden anchor nav that stays visible — minimal */}
      <div
        className="fixed top-0 left-0 right-0 z-40 pointer-events-none"
        style={{
          opacity: scrolled ? 1 : 0,
          transition: 'opacity 0.6s ease',
        }}
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16 sm:h-20">
            <Link
              to="/"
              className="text-[11px] font-bold tracking-[0.35em] uppercase pointer-events-auto transition-all duration-400"
              style={{ color: 'rgba(200, 148, 92, 0.4)' }}
              onMouseEnter={(e) => e.currentTarget.style.color = 'rgba(200, 148, 92, 0.6)'}
              onMouseLeave={(e) => e.currentTarget.style.color = 'rgba(200, 148, 92, 0.4)'}
            >
              Tenbit
            </Link>
            <div className="flex items-center gap-3">
              {/* Glassmorphism Search */}
              <button
                onClick={() => setSearchOpen(true)}
                className="flex items-center justify-center w-9 h-9 rounded-xl pointer-events-auto transition-all duration-400 group"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)',
                  WebkitBackdropFilter: 'blur(16px)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 10%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-accent, #c8945c) 70%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)';
                }}
                aria-label="Search"
              >
                <svg className="w-[15px] h-[15px]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </button>

              {/* Theme Toggle — persistent, reachable while scrolled */}
              <button
                onClick={toggleTheme}
                className="flex items-center justify-center w-9 h-9 rounded-xl pointer-events-auto transition-all duration-400"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)',
                  color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)',
                  WebkitBackdropFilter: 'blur(16px)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 10%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-accent, #c8945c) 20%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-accent, #c8945c) 70%, transparent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 4%, transparent)';
                  e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 6%, transparent)';
                  e.currentTarget.style.color = 'color-mix(in srgb, var(--theme-text, #f0ede8) 40%, transparent)';
                }}
                aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              >
                {theme === 'dark' ? (
                  <svg className="w-[15px] h-[15px]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />
                  </svg>
                ) : (
                  <svg className="w-[15px] h-[15px]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21.752 15.002A9.718 9.718 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z" />
                  </svg>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Search overlay */}
      <AnimatePresence>
        {searchOpen && <SearchBar onClose={() => setSearchOpen(false)} />}
      </AnimatePresence>

      {/* Main content */}
      <main className="relative z-10">{children}</main>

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
