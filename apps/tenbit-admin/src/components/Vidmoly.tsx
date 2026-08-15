import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { api, ApiError } from '../api';
import type { VidmolyMovie, VidmolyOverview } from '../api';
import { bustArtwork, formatBytes } from '../lib/format';

function statusLabel(s?: string): { label: string; cls: string; dot: string } {
  switch (s) {
    case 'ready':
      return { label: 'Ready', cls: 'border-emerald-400/30 bg-emerald-500/10 text-emerald-300', dot: 'bg-emerald-400' };
    case 'processing':
      return { label: 'Encoding', cls: 'border-yellow-400/30 bg-yellow-500/10 text-yellow-300', dot: 'bg-yellow-400 animate-pulse' };
    case 'uploading':
      return { label: 'Uploading', cls: 'border-cyan-400/30 bg-cyan-500/10 text-cyan-300', dot: 'bg-cyan-400 animate-pulse' };
    case 'failed':
      return { label: 'Failed', cls: 'border-red-400/40 bg-red-500/10 text-red-300', dot: 'bg-red-400' };
    default:
      return { label: 'Not linked', cls: 'border-warm-faint bg-white/[0.03] text-warm-subtle', dot: 'bg-warm-subtle/50' };
  }
}

export default function VidmolyView() {
  const [overview, setOverview] = useState<VidmolyOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api.vidmoly();
      setOverview(data);
      setError('');
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    // This overview is served entirely from local state (never the vidmoly
    // API), but statuses only change on a day-timescale — encodes take hours
    // to days — so polling once a minute is plenty. Actual encode progress
    // updates come from `tenbit vidmoly sync` / the ⟳ Refresh button.
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  const doAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
      else setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = (movieId: string, stream?: string) =>
    doAction(() => api.vidmolyUpload(movieId, stream));

  const handleUnlink = (movieId: string, stream?: string) =>
    doAction(() => api.vidmolyUnlink(movieId, stream));

  const handleLink = (movie: VidmolyMovie, stream?: string) => {
    const code = window.prompt(
      `Enter the vidmoly file code to link "${movie.title}" to:`,
      ''
    );
    if (!code) return;
    doAction(() => api.vidmolyLink(movie.id, code.trim(), stream));
  };

  const handleRefresh = (force = false) => {
    setRefreshing(true);
    doAction(() => api.vidmolyRefresh(force)).finally(() => setRefreshing(false));
  };

  const handleMarkReady = (movieId?: string) => {
    const label = movieId ? `"${movieId}"` : 'ALL movies';
    if (!window.confirm(`Force-mark ${label} vidmoly entries as ready?\n\nNo API requests are spent — it only flips the local status so the site's "Watch in Browser" button appears.`)) return;
    doAction(() => api.vidmolyMarkReady(movieId));
  };

  const handleRemoveFailed = () => {
    if (failedCount === 0) return;
    if (!window.confirm(`Remove ${failedCount} failed vidmoly entr${failedCount === 1 ? 'y' : 'ies'}?\n\nThey never materialized on vidmoly (phantom uploads). No API requests are spent — you can re-upload anytime.`)) return;
    doAction(() => api.vidmolyRemoveFailed());
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return overview?.movies ?? [];
    return (overview?.movies ?? []).filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.versions.some((v) => v.stream.toLowerCase().includes(q))
    );
  }, [overview, query]);

  // Count FILES (version slots), not movies — a movie can have a ready 4K
  // encode AND an uploading 1080p encode, and both must show up.
  const stats = useMemo(() => {
    let ready = 0;
    let encoding = 0;
    let failed = 0;
    let none = 0;
    for (const m of overview?.movies ?? []) {
      for (const v of m.versions) {
        const e = v.vidmoly;
        if (!e) {
          none += 1;
        } else if (e.status === 'ready' && e.canplay) {
          ready += 1;
        } else if (e.status === 'failed') {
          failed += 1;
        } else if (e.status === 'uploading' || e.status === 'processing') {
          encoding += 1;
        }
      }
    }
    return { ready, encoding, failed, none };
  }, [overview]);

  const failedCount = useMemo(
    () =>
      (overview?.movies ?? []).reduce(
        (n, m) => n + m.versions.filter((v) => v.vidmoly?.status === 'failed').length,
        0
      ),
    [overview]
  );

  if (loading) {
    return <p className="py-16 text-center text-warm-subtle">Loading vidmoly status…</p>;
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <div>
          <h2 className="font-display text-2xl text-warm">Vidmoly</h2>
          <p className="text-sm text-warm-subtle">
            In-browser encodes — vidmoly fetches the movie from your worker, encodes it, and
            the site plays it in a fast CDN player.
          </p>
        </div>
        <div className="ml-auto flex items-center gap-3">
          <input
            className="input max-w-[220px]"
            placeholder="Search movies…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            className="btn-ghost"
            disabled={busy || refreshing || (!!overview?.quota?.exhausted && !overview.quota.stale)}
            onClick={() => handleRefresh(false)}
            title={
              overview?.quota?.exhausted && !overview.quota?.stale
                ? 'Daily API budget exhausted — try again after the reset'
                : 'Refresh statuses (budget-aware, uses cooldown caches)'
            }
          >
            {refreshing ? 'Refreshing…' : '⟳ Refresh'}
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing}
            onClick={() => handleRefresh(true)}
            title="Force re-check ALL entries now — bypasses cooldowns and spends API requests. Use sparingly (50/day limit)."
          >
            ⟳ Force
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing || failedCount === 0}
            onClick={handleRemoveFailed}
            title="Remove all failed entries — phantom uploads that never materialized. No API requests spent; you can re-upload anytime."
          >
            ✗ Remove failed{failedCount > 0 ? ` (${failedCount})` : ''}
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing}
            onClick={() => handleMarkReady(undefined)}
            title="Force-mark every entry as ready — free, no API requests. Only for encodes you've verified on vidmoly's dashboard."
          >
            ✓ Mark all ready
          </button>
        </div>
      </div>

      {/* Daily API budget banner */}
      {overview?.quota && (
        <div
          className={`mb-6 flex flex-wrap items-center gap-4 rounded-2xl border px-4 py-3 ${
            overview.quota.exhausted && !overview.quota.stale
              ? 'border-red-400/25 bg-red-500/10'
              : overview.quota.stale
                ? 'border-sky-400/25 bg-sky-500/10'
                : overview.quota.remaining_today <= 10
                  ? 'border-yellow-400/25 bg-yellow-500/10'
                  : 'border-emerald-400/20 bg-emerald-500/5'
          }`}
        >
          <div className="min-w-[180px] flex-1">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Daily API budget</p>
            <div className="mt-1 flex items-center gap-2">
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-black/40">
                <div
                  className={`h-full rounded-full ${
                    overview.quota.exhausted && !overview.quota.stale
                      ? 'bg-red-400'
                      : overview.quota.stale
                        ? 'bg-sky-400'
                        : overview.quota.remaining_today <= 10
                          ? 'bg-yellow-400'
                          : 'bg-emerald-400'
                  }`}
                  style={{ width: `${Math.min(100, (overview.quota.used_today / Math.max(1, overview.quota.limit)) * 100)}%` }}
                />
              </div>
              <span className="whitespace-nowrap font-mono text-xs text-warm">
                {overview.quota.stale
                  ? `reading from ${overview.quota.date}`
                  : `${overview.quota.used_today}/${overview.quota.limit} used · ${overview.quota.remaining_today} left`}
              </span>
            </div>
          </div>
          {overview.quota.stale ? (
            <p className="text-xs text-sky-200">
              The recorded reading is from {overview.quota.date} — the daily counter has likely reset.
              Press ⟳ Refresh to re-sync the real budget (costs ~1 request).
            </p>
          ) : overview.quota.exhausted ? (
            <p className="text-xs text-red-300">
              Budget exhausted — refresh/upload are paused until the daily reset. Cached data still works.
            </p>
          ) : overview.quota.remaining_today <= 10 ? (
            <p className="text-xs text-yellow-200">Low budget — syncs and uploads are limited until tomorrow.</p>
          ) : (
            <p className="text-xs text-emerald-200">Healthy. Uploads and refreshes are budget-aware.</p>
          )}
        </div>
      )}

      {/* Account + summary */}
      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="card p-5"
        >
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Account</p>
          <p className="mt-2 truncate font-display text-xl text-warm">
            {overview?.account?.login ?? '—'}
          </p>
          <p className="mt-1 truncate text-xs text-warm-subtle">{overview?.account?.email ?? 'API key not configured'}</p>
        </motion.div>
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.05 }}
          className="card p-5"
        >
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Files on vidmoly</p>
          <p className="mt-2 font-display text-2xl text-warm">{overview?.account?.files ?? '—'}</p>
          <p className="mt-1 text-xs text-warm-subtle">stored in your account</p>
        </motion.div>
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="card p-5"
        >
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Source size mirrored</p>
          <p className="mt-2 font-display text-2xl text-warm">
            {overview?.account ? formatBytes(overview.account.storage_used) : '—'}
          </p>
          <p className="mt-1 text-xs text-warm-subtle" title="Sum of the library file sizes mirrored to vidmoly. Vidmoly's own account stats are unreliable, so this is computed from your library.">
            {overview?.account?.storage_estimated ? 'estimate — sum of library files mirrored' : 'from your library'}
          </p>
        </motion.div>
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          className="card p-5"
        >
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Library</p>
          <p className="mt-2 font-display text-2xl text-warm">
            <span className="text-emerald-300">{stats.ready}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-yellow-300">{stats.encoding}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-red-400">{stats.failed}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-warm-subtle">{stats.none}</span>
          </p>
          <p className="mt-1 text-xs text-warm-subtle">ready · encoding · failed · none</p>
        </motion.div>
      </div>

      {error && (
        <p className="mb-4 rounded-2xl border border-red-400/20 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</p>
      )}

      {overview?.configured === false && !error && (
        <p className="mb-4 rounded-2xl border border-yellow-400/20 bg-yellow-500/10 px-4 py-3 text-sm text-yellow-200">
          ⚠ VIDMOLY_API_KEY is not set on the server — set it to use remote uploads and auto-linking.
        </p>
      )}

      {overview?.configured === true && overview?.account === null && !error && (
        <p className="mb-4 rounded-2xl border border-warm-faint bg-white/[0.04] px-4 py-3 text-sm text-warm-subtle">
          ℹ️ Account info isn't fetched yet — run <code className="font-mono">tenbit vidmoly sync</code> (or press ⟳ once the daily budget allows) to populate it.
        </p>
      )}

      {/* Movie list */}
      {filtered.length === 0 ? (
        <p className="py-16 text-center text-warm-subtle">No movies match “{query}”.</p>
      ) : (
        <div className="space-y-3">
          {filtered.map((m, i) => (
            <motion.div
              key={m.id}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, delay: Math.min(i * 0.02, 0.4) }}
              className="card overflow-hidden"
            >
              <div className="flex items-center gap-4 p-4">
                {/* Poster thumb */}
                <div className="h-16 w-11 flex-shrink-0 overflow-hidden rounded-lg bg-surface-400">
                  {(m.poster || m.tmdbPosterUrl) ? (
                    <img src={bustArtwork(m.poster || m.tmdbPosterUrl!)} alt={m.title} className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full items-center justify-center text-lg">🎬</div>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold text-warm">{m.title}</p>
                  <p className="truncate font-mono text-[10px] text-warm-subtle/70">{m.id}</p>
                </div>

                {/* Version chips */}
                <div className="hidden flex-col items-end gap-1.5 md:flex">
                  {m.versions.map((v) => {
                    const st = statusLabel(v.vidmoly?.status);
                    return (
                      <div key={v.id} className="flex items-center gap-2">
                        <span className="text-[10px] font-mono text-warm-subtle">
                          {v.label}
                        </span>
                        <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${st.cls}`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                          {st.label}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {/* Actions */}
                <div className="flex flex-shrink-0 flex-wrap items-center gap-2">
                  <button
                    className="btn-primary !px-3 !py-1.5 !text-xs"
                    disabled={busy || (!!overview?.quota?.exhausted && !overview.quota.stale)}
                    onClick={() => handleUpload(m.id)}
                    title={
                      overview?.quota?.exhausted && !overview.quota?.stale
                        ? 'Daily API budget exhausted — try again after the reset'
                        : 'Ask vidmoly to download this movie from your worker and encode it'
                    }
                  >
                    ↑ Upload
                  </button>
                  {m.versions.some((v) => v.vidmoly) && (
                    <button
                      className="btn-ghost !px-3 !py-1.5 !text-xs"
                      disabled={busy}
                      onClick={() => handleMarkReady(m.id)}
                      title="Force-mark this movie's entries as ready — free, no API requests."
                    >
                      ✓ Ready
                    </button>
                  )}
                  <button
                    className="btn-ghost !px-3 !py-1.5 !text-xs"
                    disabled={busy}
                    onClick={() => handleLink(m)}
                    title="Manually link an existing vidmoly file code"
                  >
                    Link
                  </button>
                  {m.versions.some((v) => v.vidmoly) && (
                    <button
                      className="rounded-lg border border-red-400/25 px-3 py-1.5 text-xs text-red-300 transition-colors hover:bg-red-500/10"
                      disabled={busy}
                      onClick={() => handleUnlink(m.id)}
                    >
                      Unlink
                    </button>
                  )}
                  {m.versions.find((v) => v.vidmoly?.canplay) && (
                    <a
                      href={m.versions.find((v) => v.vidmoly?.canplay)?.vidmoly?.embed_url}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-lg border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-accent-light transition-colors hover:bg-accent/20"
                    >
                      ▶ Open
                    </a>
                  )}
                </div>
              </div>

              {/* Mobile version rows */}
              <div className="flex flex-col gap-1.5 px-4 pb-3 md:hidden">
                {m.versions.map((v) => {
                  const st = statusLabel(v.vidmoly?.status);
                  return (
                    <div key={v.id} className="flex items-center gap-2 text-[10px]">
                      <span className="font-mono text-warm-subtle">{v.label}</span>
                      <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-semibold ${st.cls}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                        {st.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </motion.div>
          ))}
        </div>
      )}
    </div>
  );
}
