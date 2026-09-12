import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api, ApiError } from '../api';
import type { VidmolyMovie, VidmolyEpisode, VidmolyOverview } from '../types';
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
  const [filter, setFilter] = useState<'all' | 'movies' | 'shows'>('all');
  const [expandedShows, setExpandedShows] = useState<Record<string, boolean>>({});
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

  const handleUpload = (id: string, stream?: string) =>
    doAction(() => api.vidmolyUpload(id, stream));

  const handleBulkUpload = (showId?: string, seasonNumber?: number) => {
    let targetDesc = 'unuploaded episodes';
    if (showId && seasonNumber) {
      targetDesc = `unuploaded episodes in Season ${seasonNumber}`;
    } else if (showId) {
      targetDesc = `all unuploaded episodes of this series`;
    }
    if (
      !window.confirm(
        `Queue remote uploads for ${targetDesc} to Vidmoly?\n\nAlready uploaded or encoding episodes will be skipped. Each new upload uses 1 request from your daily API budget.`
      )
    )
      return;
    doAction(async () => {
      const res = await api.vidmolyBulkUpload({ showId, seasonNumber });
      if (res.failed > 0) {
        setError(`Bulk upload queued ${res.queued} items, but ${res.failed} failed.`);
      }
    });
  };

  const handleUnlink = (id: string, stream?: string) =>
    doAction(() => api.vidmolyUnlink(id, stream));

  const handleLinkMovie = (movie: VidmolyMovie, stream?: string) => {
    const code = window.prompt(
      `Enter the vidmoly file code to link "${movie.title}" to:`,
      ''
    );
    if (!code) return;
    doAction(() => api.vidmolyLink(movie.id, code.trim(), stream));
  };

  const handleLinkEpisode = (showTitle: string, ep: VidmolyEpisode) => {
    const code = window.prompt(
      `Enter the vidmoly file code to link "${showTitle} S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}" (${ep.title}) to:`,
      ''
    );
    if (!code) return;
    doAction(() => api.vidmolyLink(ep.id, code.trim(), ep.stream));
  };

  const handleRefresh = (force = false) => {
    setRefreshing(true);
    doAction(() => api.vidmolyRefresh(force)).finally(() => setRefreshing(false));
  };

  const handleMarkReady = (id?: string) => {
    const label = id ? `"${id}"` : 'ALL movies & TV shows';
    if (!window.confirm(`Force-mark ${label} vidmoly entries as ready?\n\nNo API requests are spent — it only flips the local status so the site's "Watch in Browser" button appears.`)) return;
    doAction(() => api.vidmolyMarkReady(id));
  };

  const handleRemoveFailed = () => {
    if (failedCount === 0) return;
    if (!window.confirm(`Remove ${failedCount} failed vidmoly entr${failedCount === 1 ? 'y' : 'ies'}?\n\nThey never materialized on vidmoly (phantom uploads). No API requests are spent — you can re-upload anytime.`)) return;
    doAction(() => api.vidmolyRemoveFailed());
  };

  const toggleShow = (id: string) => {
    setExpandedShows((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const movies = overview?.movies ?? [];
  const shows = overview?.shows ?? [];

  const filteredMovies = useMemo(() => {
    if (filter === 'shows') return [];
    const q = query.trim().toLowerCase();
    if (!q) return movies;
    return movies.filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.versions.some((v) => v.stream.toLowerCase().includes(q))
    );
  }, [movies, query, filter]);

  const filteredShows = useMemo(() => {
    if (filter === 'movies') return [];
    const q = query.trim().toLowerCase();
    if (!q) return shows;
    return shows.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.seasons.some((sn) =>
          sn.episodes.some(
            (ep) =>
              ep.title.toLowerCase().includes(q) ||
              ep.stream.toLowerCase().includes(q)
          )
        )
    );
  }, [shows, query, filter]);

  const stats = useMemo(() => {
    let ready = 0;
    let uploading = 0;
    let processing = 0;
    let failed = 0;
    let none = 0;

    for (const m of movies) {
      for (const v of m.versions) {
        const e = v.vidmoly;
        if (!e || !e.file_code) none += 1;
        else if (e.status === 'ready' && e.canplay) ready += 1;
        else if (e.status === 'failed') failed += 1;
        else if (e.status === 'uploading') uploading += 1;
        else if (e.status === 'processing') processing += 1;
        else none += 1;
      }
    }

    for (const s of shows) {
      for (const sn of s.seasons) {
        for (const ep of sn.episodes) {
          const e = ep.vidmoly;
          if (!e || !e.file_code) none += 1;
          else if (e.status === 'ready' && e.canplay) ready += 1;
          else if (e.status === 'failed') failed += 1;
          else if (e.status === 'uploading') uploading += 1;
          else if (e.status === 'processing') processing += 1;
          else none += 1;
        }
      }
    }

    return { ready, uploading, processing, failed, none };
  }, [movies, shows]);

  const failedCount = useMemo(() => {
    let count = 0;
    for (const m of movies) {
      count += m.versions.filter((v) => v.vidmoly?.status === 'failed').length;
    }
    for (const s of shows) {
      for (const sn of s.seasons) {
        count += sn.episodes.filter((ep) => ep.vidmoly?.status === 'failed').length;
      }
    }
    return count;
  }, [movies, shows]);

  if (loading) {
    return <p className="py-16 text-center text-warm-subtle">Loading vidmoly status…</p>;
  }

  const totalItems = filteredMovies.length + filteredShows.length;

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <div>
          <h2 className="font-display text-2xl text-warm">Vidmoly</h2>
          <p className="text-sm text-warm-subtle">
            In-browser encodes — vidmoly fetches videos from your worker, encodes them, and
            the site plays them in a fast CDN player.
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <input
            className="input max-w-[220px]"
            placeholder="Search catalog…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            className="btn-ghost"
            disabled={busy || refreshing || (!!overview?.quota?.exhausted && !overview.quota.stale)}
            onClick={() => handleRefresh(false)}
            title="Refresh statuses (budget-aware)"
          >
            {refreshing ? 'Refreshing…' : '⟳ Refresh'}
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing}
            onClick={() => handleRefresh(true)}
            title="Force re-check ALL entries"
          >
            ⟳ Force
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing || failedCount === 0}
            onClick={handleRemoveFailed}
            title="Remove all failed entries"
          >
            ✗ Remove failed{failedCount > 0 ? ` (${failedCount})` : ''}
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing}
            onClick={() => handleMarkReady(undefined)}
          >
            ✓ Mark all ready
          </button>
        </div>
      </div>

      {overview?.quota && (
        <div className={`mb-6 flex flex-wrap items-center gap-4 rounded-2xl border px-4 py-3 ${overview.quota.exhausted && !overview.quota.stale ? 'border-red-400/25 bg-red-500/10' : overview.quota.stale ? 'border-sky-400/25 bg-sky-500/10' : overview.quota.remaining_today <= 10 ? 'border-yellow-400/25 bg-yellow-500/10' : 'border-emerald-400/20 bg-emerald-500/5'}`}>
          <div className="min-w-[180px] flex-1">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Daily API budget</p>
            <div className="mt-1 flex items-center gap-2">
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-black/40">
                <div className={`h-full rounded-full ${overview.quota.exhausted && !overview.quota.stale ? 'bg-red-400' : overview.quota.stale ? 'bg-sky-400' : overview.quota.remaining_today <= 10 ? 'bg-yellow-400' : 'bg-emerald-400'}`} style={{ width: `${Math.min(100, (overview.quota.used_today / Math.max(1, overview.quota.limit)) * 100)}%` }} />
              </div>
              <span className="whitespace-nowrap font-mono text-xs text-warm">{overview.quota.stale ? `reading from ${overview.quota.date}` : `${overview.quota.used_today}/${overview.quota.limit} used · ${overview.quota.remaining_today} left`}</span>
            </div>
          </div>
          {overview.quota.stale ? <p className="text-xs text-sky-200">The recorded reading is from {overview.quota.date} — press ⟳ Refresh to re-sync.</p> : overview.quota.exhausted ? <p className="text-xs text-red-300">Budget exhausted — refresh/upload are paused.</p> : overview.quota.remaining_today <= 10 ? <p className="text-xs text-yellow-200">Low budget — syncs/uploads limited.</p> : <p className="text-xs text-emerald-200">Healthy.</p>}
        </div>
      )}

      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Account</p>
          <p className="mt-2 truncate font-display text-lg text-warm">{overview?.account?.login || (overview?.configured ? 'Connected' : 'Not configured')}</p>
          <p className="mt-1 truncate text-xs text-warm-subtle">{overview?.account?.email || (overview?.configured ? 'API key active' : 'VIDMOLY_API_KEY unset')}</p>
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.05 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Mirrored source</p>
          <p className="mt-2 font-display text-2xl text-warm">{overview?.account ? formatBytes(overview.account.storage_used) : '—'}</p>
          <p className="mt-1 text-xs text-warm-subtle">{overview?.account?.storage_estimated ? 'computed from library source files' : 'reported by vidmoly'}</p>
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Remaining</p>
          <p className="mt-2 font-display text-2xl text-warm">{overview?.account ? formatBytes(overview.account.storage_left) : '—'}</p>
          <p className="mt-1 text-xs text-warm-subtle">{overview?.account?.files ? `${overview.account.files} total files on host` : 'storage headroom'}</p>
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Library slots</p>
          <p className="mt-2 font-display text-2xl text-warm">
            <span className="text-emerald-300" title="Ready">{stats.ready}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-cyan-300" title="Uploading">{stats.uploading}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-yellow-300" title="Encoding">{stats.processing}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-red-400" title="Failed">{stats.failed}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-warm-subtle" title="Unlinked">{stats.none}</span>
          </p>
          <p className="mt-1 text-xs text-warm-subtle">ready · uploading · encoding · failed · unlinked</p>
        </motion.div>
      </div>

      <div className="mb-4 flex items-center gap-2 border-b border-warm-faint/40 pb-3">
        <button onClick={() => setFilter('all')} className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === 'all' ? 'bg-accent/15 text-accent-light border border-accent/30' : 'text-warm-subtle hover:text-warm hover:bg-white/[0.04]'}`}>All ({movies.length + shows.length})</button>
        <button onClick={() => setFilter('movies')} className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === 'movies' ? 'bg-accent/15 text-accent-light border border-accent/30' : 'text-warm-subtle hover:text-warm hover:bg-white/[0.04]'}`}>Movies ({movies.length})</button>
        <button onClick={() => setFilter('shows')} className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === 'shows' ? 'bg-accent/15 text-accent-light border border-accent/30' : 'text-warm-subtle hover:text-warm hover:bg-white/[0.04]'}`}>TV Shows ({shows.length})</button>
      </div>

      {error && <p className="mb-4 rounded-2xl border border-red-400/20 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</p>}
      {overview?.configured === false && !error && <p className="mb-4 rounded-2xl border border-yellow-400/20 bg-yellow-500/10 px-4 py-3 text-sm text-yellow-200">⚠ VIDMOLY_API_KEY is not set on the server.</p>}
      {overview?.configured === true && overview?.account === null && !error && <p className="mb-4 rounded-2xl border border-warm-faint bg-white/[0.04] px-4 py-3 text-sm text-warm-subtle">ℹ️ Account info isn't fetched yet — run <code className="font-mono">tenbit vidmoly sync</code>.</p>}

      {totalItems === 0 ? <p className="py-16 text-center text-warm-subtle">No items match “{query}”.</p> : (
        <div className="space-y-4">
          {filteredShows.map((s, i) => {
            const isExpanded = expandedShows[s.id] ?? false;
            const allEpisodes = s.seasons.flatMap((sn) => sn.episodes);
            const showReady = allEpisodes.filter((ep) => ep.vidmoly?.status === 'ready' && ep.vidmoly?.canplay).length;
            const showUploading = allEpisodes.filter((ep) => ep.vidmoly?.status === 'uploading').length;
            const showProcessing = allEpisodes.filter((ep) => ep.vidmoly?.status === 'processing').length;
            const showFailed = allEpisodes.filter((ep) => ep.vidmoly?.status === 'failed').length;
            const showUnuploaded = allEpisodes.filter((ep) => !ep.vidmoly || !ep.vidmoly.file_code || ep.vidmoly.status === 'failed').length;
            return (
              <motion.div key={s.id} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, delay: Math.min(i * 0.02, 0.4) }} className="card overflow-hidden border border-accent/20">
                <div className="flex flex-wrap items-center gap-4 p-4">
                  <div className="h-16 w-11 flex-shrink-0 overflow-hidden rounded-lg bg-surface-400">
                    {(s.poster || s.tmdbPosterUrl) ? <img src={bustArtwork(s.poster || s.tmdbPosterUrl!)} alt={s.title} className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center text-lg">📺</div>}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="rounded-full bg-accent/20 border border-accent/40 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-accent-light">SERIES</span>
                      <p className="truncate font-semibold text-warm text-base">{s.title}</p>
                      {s.firstAirYear > 0 && <span className="text-xs text-warm-subtle">({s.firstAirYear})</span>}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-[10px] text-warm-subtle/70">{s.id} · {s.seasons.length} season{s.seasons.length === 1 ? '' : 's'} · {allEpisodes.length} episode{allEpisodes.length === 1 ? '' : 's'}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono text-warm"><span className="text-emerald-300 font-semibold">{showReady}</span><span className="text-warm-subtle/50">/</span><span>{allEpisodes.length}</span> ready</span>
                    {showUploading > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-semibold text-cyan-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-pulse" />{showUploading} uploading
                      </span>
                    )}
                    {showProcessing > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-yellow-400/30 bg-yellow-500/10 px-2 py-0.5 text-[10px] font-semibold text-yellow-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-yellow-400 animate-pulse" />{showProcessing} encoding
                      </span>
                    )}
                    {showFailed > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-red-400/30 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-300">{showFailed} failed</span>
                    )}
                  </div>
                  <div className="flex flex-shrink-0 items-center gap-2">
                    {showUnuploaded > 0 && (
                      <button
                        className="btn-primary !px-3 !py-1.5 !text-xs font-semibold"
                        onClick={() => handleBulkUpload(s.id)}
                        disabled={busy}
                        title="Queue remote uploads for unuploaded episodes of this show"
                      >
                        ↑ Upload all ({showUnuploaded})
                      </button>
                    )}
                    <button className="btn-ghost !px-3 !py-1.5 !text-xs" onClick={() => handleMarkReady(s.id)} disabled={busy}>✓ Mark all ready</button>
                    <button className="btn-ghost !px-3 !py-1.5 !text-xs font-semibold" onClick={() => toggleShow(s.id)}>{isExpanded ? 'Hide episodes ▴' : 'View episodes ▾'}</button>
                  </div>
                </div>
                <AnimatePresence>
                  {isExpanded && (
                    <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="border-t border-warm-faint/30 bg-surface-500/40 p-4 space-y-4">
                      {s.seasons.map((sn) => {
                        const seasonUnuploaded = sn.episodes.filter((ep) => !ep.vidmoly || !ep.vidmoly.file_code || ep.vidmoly.status === 'failed').length;
                        return (
                        <div key={sn.seasonNumber} className="space-y-2">
                          <div className="flex items-center justify-between pb-1">
                            <h4 className="text-xs font-bold uppercase tracking-wider text-warm-subtle">Season {sn.seasonNumber} ({sn.episodes.length} episodes)</h4>
                            {seasonUnuploaded > 0 && (
                              <button
                                className="rounded-lg bg-accent/20 border border-accent/40 text-accent-light px-2.5 py-1 text-xs font-semibold hover:bg-accent/30 transition-colors flex items-center gap-1"
                                disabled={busy}
                                onClick={() => handleBulkUpload(s.id, sn.seasonNumber)}
                                title={`Queue remote uploads for unuploaded episodes in Season ${sn.seasonNumber}`}
                              >
                                ↑ Upload Season {sn.seasonNumber} ({seasonUnuploaded})
                              </button>
                            )}
                          </div>
                          <div className="grid gap-2">
                            {sn.episodes.map((ep) => {
                              const st = statusLabel(ep.vidmoly?.status);
                              const isPlayable = ep.vidmoly?.status === 'ready' && ep.vidmoly?.canplay;
                              return (
                                <div key={ep.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warm-faint/20 bg-surface-600/40 px-3.5 py-2.5 hover:border-warm-faint/40 transition-colors">
                                  <div className="min-w-[200px] flex-1">
                                    <div className="flex items-center gap-2">
                                      <span className="font-mono text-xs font-semibold text-accent-light">S{String(sn.seasonNumber).padStart(2, '0')}E{String(ep.episodeNumber).padStart(2, '0')}</span>
                                      <span className="font-medium text-warm text-sm truncate max-w-[300px]">{ep.title}</span>
                                      {ep.resolution && <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-warm-subtle">{ep.resolution}</span>}
                                      <span className="text-[10px] font-mono text-warm-subtle/70">{formatBytes(ep.fileSize)}</span>
                                    </div>
                                    <p className="mt-0.5 truncate font-mono text-[9px] text-warm-subtle/50">{ep.stream}</p>
                                  </div>
                                  <div className="flex items-center gap-3">
                                    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold ${st.cls}`}><span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />{st.label}</span>
                                    <div className="flex items-center gap-1.5">
                                      <button className="btn-primary !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleUpload(ep.id, ep.stream)}>↑ Upload</button>
                                      <button className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleLinkEpisode(s.title, ep)}>Link</button>
                                      {ep.vidmoly && (
                                        <>
                                          <button className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleMarkReady(ep.stream)}>✓ Ready</button>
                                          <button className="rounded-lg border border-red-400/25 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/10" disabled={busy} onClick={() => handleUnlink(s.id, ep.stream)}>Unlink</button>
                                        </>
                                      )}
                                      {isPlayable && <a href={ep.vidmoly?.embed_url} target="_blank" rel="noreferrer" className="rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent-light transition-colors hover:bg-accent/20">▶ Open</a>}
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            );
          })}
          {filteredMovies.map((m, i) => (
            <motion.div key={m.id} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, delay: Math.min(i * 0.02, 0.4) }} className="card overflow-hidden">
              <div className="flex items-center gap-4 p-4">
                <div className="h-16 w-11 flex-shrink-0 overflow-hidden rounded-lg bg-surface-400">
                  {(m.poster || m.tmdbPosterUrl) ? <img src={bustArtwork(m.poster || m.tmdbPosterUrl!)} alt={m.title} className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center text-lg">🎬</div>}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate font-semibold text-warm">{m.title}</p>
                    {m.year > 0 && <span className="text-xs text-warm-subtle">({m.year})</span>}
                  </div>
                  <p className="truncate font-mono text-[10px] text-warm-subtle/70">{m.id}</p>
                </div>
                <div className="hidden flex-col items-end gap-1.5 md:flex">
                  {m.versions.map((v) => {
                    const st = statusLabel(v.vidmoly?.status);
                    return (
                      <div key={v.id} className="flex items-center gap-2"><span className="text-[10px] font-mono text-warm-subtle">{v.label}</span><span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${st.cls}`}><span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />{st.label}</span></div>
                    );
                  })}
                </div>
                <div className="flex flex-shrink-0 flex-wrap items-center gap-2">
                  <button className="btn-primary !px-3 !py-1.5 !text-xs" disabled={busy} onClick={() => handleUpload(m.id)}>↑ Upload</button>
                  {m.versions.some((v) => v.vidmoly) && <button className="btn-ghost !px-3 !py-1.5 !text-xs" disabled={busy} onClick={() => handleMarkReady(m.id)}>✓ Ready</button>}
                  <button className="btn-ghost !px-3 !py-1.5 !text-xs" disabled={busy} onClick={() => handleLinkMovie(m)}>Link</button>
                  {m.versions.some((v) => v.vidmoly) && <button className="rounded-lg border border-red-400/25 px-3 py-1.5 text-xs text-red-300 transition-colors hover:bg-red-500/10" disabled={busy} onClick={() => handleUnlink(m.id)}>Unlink</button>}
                  {m.versions.find((v) => v.vidmoly?.canplay) && <a href={m.versions.find((v) => v.vidmoly?.canplay)?.vidmoly?.embed_url} target="_blank" rel="noreferrer" className="rounded-lg border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-accent-light transition-colors hover:bg-accent/20">▶ Open</a>}
                </div>
              </div>
            </motion.div>
          ))}
        </div>
      )}
    </div>
  );
}
