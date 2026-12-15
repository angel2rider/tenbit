import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { api, setToken, clearToken } from './api';
import type { StatusResponse } from './api';
import Login from './components/Login';
import Dashboard from './components/Dashboard';
import Movies from './components/Movies';
import MovieEditor from './components/MovieEditor';
import ShowEditor from './components/ShowEditor';
import { VidaraView, ContentstView, VidmolyView } from './components/EncodeProviderView';
import Analyze from './components/Analyze';
import Acquire from './components/Acquire';
import SubtitlesView from './components/SubtitlesView';
import RemoteIngestModal from './components/RemoteIngestModal';
import CookiesModal from './components/CookiesModal';
import { FilmIcon, CloudDownloadIcon, KeyIcon } from './components/Icons';
import { formatBytes } from './lib/format';
import { parseHash, buildHash, getSavedRoute, setUrlHash, type View } from './lib/router';

export default function App() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [authed, setAuthed] = useState(false);
  const [checking, setChecking] = useState(true);
  const [showIngestModal, setShowIngestModal] = useState(false);
  const [showCookiesModal, setShowCookiesModal] = useState(false);
  const [hasActiveIngest, setHasActiveIngest] = useState(false);

  // Initialize view and selected IDs directly from URL hash or persistent localStorage
  const [view, setView] = useState<View>(() => {
    const currentHash = typeof window !== 'undefined' ? window.location.hash : '';
    const target = (!currentHash || currentHash === '#' || currentHash === '#/')
      ? (getSavedRoute() || '')
      : currentHash;
    if (target) {
      return parseHash(target).view;
    }
    return 'dashboard';
  });

  const [selectedMovieId, setSelectedMovieId] = useState<string | null>(() => {
    const currentHash = typeof window !== 'undefined' ? window.location.hash : '';
    const target = (!currentHash || currentHash === '#' || currentHash === '#/')
      ? (getSavedRoute() || '')
      : currentHash;
    const { view: v, id } = parseHash(target);
    return v === 'editor' ? id : null;
  });

  const [selectedShowId, setSelectedShowId] = useState<string | null>(() => {
    const currentHash = typeof window !== 'undefined' ? window.location.hash : '';
    const target = (!currentHash || currentHash === '#' || currentHash === '#/')
      ? (getSavedRoute() || '')
      : currentHash;
    const { view: v, id } = parseHash(target);
    return v === 'show-editor' ? id : null;
  });

  const navigateTo = useCallback((newView: View, id?: string | null, params?: Record<string, string>) => {
    const newHash = buildHash(newView, id, params);
    setUrlHash(newHash);
    setView(newView);
    if (newView === 'editor') {
      setSelectedMovieId(id || null);
      setSelectedShowId(null);
    } else if (newView === 'show-editor') {
      setSelectedShowId(id || null);
      setSelectedMovieId(null);
    } else {
      setSelectedMovieId(null);
      setSelectedShowId(null);
    }
  }, []);

  // Listen to browser forward/back buttons and hash changes
  useEffect(() => {
    const handleHashChange = () => {
      const { view: nextView, id } = parseHash();
      setView(nextView);
      if (nextView === 'editor') {
        setSelectedMovieId(id);
        setSelectedShowId(null);
      } else if (nextView === 'show-editor') {
        setSelectedShowId(id);
        setSelectedMovieId(null);
      } else {
        setSelectedMovieId(null);
        setSelectedShowId(null);
      }
    };

    // Ensure the browser URL hash reflects current state on mount
    const currentHash = window.location.hash;
    if (!currentHash || currentHash === '#' || currentHash === '#/') {
      const saved = getSavedRoute();
      if (saved && saved !== '#' && saved !== '#/') {
        setUrlHash(saved, true);
        handleHashChange();
      } else {
        setUrlHash(buildHash(view, selectedMovieId || selectedShowId), true);
      }
    } else {
      setUrlHash(currentHash, true);
    }

    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [view, selectedMovieId, selectedShowId]);

  const refreshStatus = useCallback(async () => {
    try {
      const s = await api.status();
      setStatus(s);
      setAuthed(s.authed);
      if (s.authed) {
        api.getIngestProgress().then((p) => {
          if (p.ok) setHasActiveIngest(p.has_active_run);
        }).catch(() => {});
      }
    } catch {
      // Server unreachable — keep the shell alive with a hint
      setAuthed(true);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    refreshStatus();
    const t = setInterval(refreshStatus, 5000);
    return () => clearInterval(t);
  }, [refreshStatus]);

  const handleLogin = async (t: string) => {
    setToken(t);
    await refreshStatus();
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      /* ignore */
    }
    clearToken();
    setAuthed(false);
  };

  const openMovie = (id: string) => {
    navigateTo('editor', id);
  };

  const openShow = (id: string) => {
    navigateTo('show-editor', id);
  };

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-accent/20 text-accent-light mx-auto animate-pulse">
            <FilmIcon className="h-8 w-8" />
          </div>
          <p className="mt-4 text-sm tracking-widest text-warm-subtle uppercase">Tenbit Admin</p>
        </div>
      </div>
    );
  }

  if (!authed) {
    return (
      <Login
        onLogin={handleLogin}
        googleAuth={status?.google_auth ?? false}
      />
    );
  }

  const isRunning = status?.sync?.running ?? false;

  return (
    <div className="min-h-screen">
      {/* Top nav */}
      <header className="sticky top-0 z-40 border-b border-warm-faint bg-surface-500/70 backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/20 text-accent-light">
              <FilmIcon className="h-5 w-5" />
            </div>
            <div>
              <h1 className="font-display text-lg tracking-wider text-warm">Tenbit Admin</h1>
              <p className="text-[10px] uppercase tracking-widest text-warm-subtle">
                v{status?.version ?? '?'} · {status?.hf_bucket ?? ''}
              </p>
            </div>
          </div>

          <nav className="flex items-center gap-1">
            {([
              ['dashboard', 'Dashboard'],
              ['movies', 'Library'],
              ['acquire', 'Acquire'],
              ['vidara', 'Vidara'],
              ['contentst', 'content.st'],
              ['subtitles', 'Subtitles'],
              ['analyze', 'Analyze'],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                onClick={() => navigateTo(v)}
                className={`rounded-xl px-4 py-2 text-sm font-medium transition-all duration-300 ${
                  view === v
                    ? 'bg-accent/15 text-accent-light'
                    : 'text-warm-subtle hover:bg-white/[0.04] hover:text-warm'
                }`}
              >
                {label}
              </button>
            ))}
            <button
              onClick={() => setShowIngestModal(true)}
              className={`flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold shadow-sm transition-all active:scale-95 ml-1 ${
                hasActiveIngest
                  ? 'border-accent bg-accent/25 text-accent-light shadow-md shadow-accent/20 animate-pulse'
                  : 'border-accent/40 bg-accent/15 text-accent-light hover:bg-accent/25'
              }`}
              title="Remote Media Ingest (GitHub Actions runner)"
            >
              {hasActiveIngest ? (
                <span className="h-2 w-2 rounded-full bg-accent animate-ping" />
              ) : (
                <CloudDownloadIcon className="h-4 w-4" />
              )}
              <span>{hasActiveIngest ? 'Ingest Active' : 'Remote Ingest'}</span>
            </button>
            <button
              onClick={() => setShowCookiesModal(true)}
              className="flex items-center gap-1.5 rounded-xl border border-warm-faint bg-white/[0.04] px-3 py-2 text-sm font-medium text-warm-subtle shadow-sm transition-all hover:bg-white/[0.08] hover:text-warm active:scale-95"
              title="Update YouTube Cookies for yt-dlp trailer downloads"
            >
              <KeyIcon className="h-4 w-4" />
              <span>Cookies</span>
            </button>
            {isRunning && (
              <span className="ml-2 inline-flex items-center gap-2 rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-xs text-accent-light">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                {status?.sync?.command ?? 'running'}
              </span>
            )}
            <button
              onClick={handleLogout}
              className="ml-3 rounded-xl border border-warm-faint px-3 py-1.5 text-xs text-warm-subtle transition-all hover:border-red-400/30 hover:text-red-300"
              title="Log out"
            >
              Exit
            </button>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-6 py-8">
        <AnimatePresence mode="wait">
          <motion.div
            key={view + (selectedMovieId ?? '') + (selectedShowId ?? '')}
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
          >
            {view === 'dashboard' && (
              <Dashboard
                status={status}
                onRefresh={refreshStatus}
                onOpenIngest={() => setShowIngestModal(true)}
              />
            )}
            {view === 'movies' && <Movies onOpen={openMovie} onOpenShow={openShow} />}
            {view === 'vidara' && <VidaraView />}
            {view === 'contentst' && <ContentstView />}
            {view === 'vidmoly' && <VidmolyView />}
            {view === 'subtitles' && <SubtitlesView />}
            {view === 'analyze' && <Analyze />}
            {view === 'acquire' && <Acquire />}
            {view === 'editor' && selectedMovieId && (
              <MovieEditor
                movieId={selectedMovieId}
                onBack={() => navigateTo('movies')}
                onSaved={refreshStatus}
              />
            )}
            {view === 'show-editor' && selectedShowId && (
              <ShowEditor
                showId={selectedShowId}
                onBack={() => navigateTo('movies')}
                onSaved={refreshStatus}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </main>

      {/* Remote Ingest Modal accessible anywhere in the admin panel */}
      <RemoteIngestModal
        isOpen={showIngestModal}
        onClose={() => setShowIngestModal(false)}
        onSuccess={refreshStatus}
      />

      {/* YouTube Cookies Modal for yt-dlp */}
      <CookiesModal
        isOpen={showCookiesModal}
        onClose={() => setShowCookiesModal(false)}
      />

      <footer className="mx-auto max-w-7xl px-6 pb-8 pt-4 text-center">
        <p className="text-[11px] text-warm-subtle">
          {status?.manifest
            ? `${status.manifest.total_movies} movies · ${formatBytes(status.manifest.total_size)} · generated ${new Date(status.manifest.generated_at).toLocaleString()}`
            : 'No manifest yet — run a sync from the Dashboard.'}
          {status?.overrides_count ? ` · ${status.overrides_count} override(s) active` : ''}
        </p>
      </footer>
    </div>
  );
}
