import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { api, setToken, clearToken } from './api';
import type { StatusResponse } from './api';
import Login from './components/Login';
import Dashboard from './components/Dashboard';
import Movies from './components/Movies';
import MovieEditor from './components/MovieEditor';
import ShowEditor from './components/ShowEditor';
import VidmolyView from './components/Vidmoly';
import Analyze from './components/Analyze';
import { formatBytes } from './lib/format';

type View = 'dashboard' | 'movies' | 'vidmoly' | 'analyze' | 'editor' | 'show-editor';

export default function App() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [authed, setAuthed] = useState(false);
  const [checking, setChecking] = useState(true);
  const [view, setView] = useState<View>('dashboard');
  const [selectedMovieId, setSelectedMovieId] = useState<string | null>(null);
  const [selectedShowId, setSelectedShowId] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const s = await api.status();
      setStatus(s);
      setAuthed(s.authed);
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
    setSelectedMovieId(id);
    setView('editor');
  };

  const openShow = (id: string) => {
    setSelectedShowId(id);
    setView('show-editor');
  };

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-center">
          <div className="animate-slow-pulse text-4xl">🎬</div>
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
            <span className="text-xl">🎛️</span>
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
              ['analyze', 'Analyze'],
              ['vidmoly', 'Vidmoly'],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={`rounded-xl px-4 py-2 text-sm font-medium transition-all duration-300 ${
                  view === v
                    ? 'bg-accent/15 text-accent-light'
                    : 'text-warm-subtle hover:bg-white/[0.04] hover:text-warm'
                }`}
              >
                {label}
              </button>
            ))}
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
            {view === 'dashboard' && <Dashboard status={status} onRefresh={refreshStatus} />}
            {view === 'movies' && <Movies onOpen={openMovie} onOpenShow={openShow} />}
            {view === 'analyze' && <Analyze />}
            {view === 'vidmoly' && <VidmolyView />}
            {view === 'editor' && selectedMovieId && (
              <MovieEditor
                movieId={selectedMovieId}
                onBack={() => setView('movies')}
                onSaved={refreshStatus}
              />
            )}
            {view === 'show-editor' && selectedShowId && (
              <ShowEditor
                showId={selectedShowId}
                onBack={() => setView('movies')}
                onSaved={refreshStatus}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </main>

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
