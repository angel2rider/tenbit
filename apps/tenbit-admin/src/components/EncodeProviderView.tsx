import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api, ApiError } from '../api';
import type {
  VidmolyMovie,
  VidmolyEpisode,
  VidmolyOverview,
  VidmolyActionResponse,
  VidmolyBulkUploadResponse,
} from '../types';
import { bustArtwork, formatBytes } from '../lib/format';
import { parseHash, updateUrlQueryParam } from '../lib/router';
import { BoltIcon, ArrowPathIcon, ShieldCheckIcon, FilmIcon, TvIcon } from './Icons';

export const MAX_ENCODE_SIZE_BYTES = 15 * 1024 * 1024 * 1024; // 15 GB

export interface EncodeProviderConfig {
  id: 'vidmoly' | 'vidara' | 'contentst';
  name: string;
  host: string;
  tagline: string;
  description: string;
  envKeyName: string;
  accentBadgeColor: string;
  /// Upper bound for one "Upload Next Batch" click. Providers with a daily API
  /// quota derive it from the quota; a provider without one (content.st) still
  /// needs a cap — a single click queued 50 imports and swamped its fetcher.
  maxBatch?: number;
  api: {
    overview: () => Promise<VidmolyOverview>;
    upload: (movieId: string, versionStream?: string) => Promise<VidmolyActionResponse>;
    bulkUpload: (body: {
      showId?: string;
      seasonNumber?: number;
      items?: { movie_id: string; version_stream?: string }[];
    }) => Promise<VidmolyBulkUploadResponse>;
    refresh: (force?: boolean) => Promise<VidmolyActionResponse>;
    markReady: (movieId?: string) => Promise<VidmolyActionResponse>;
    link: (movieId: string, fileCode: string, versionStream?: string) => Promise<VidmolyActionResponse>;
    unlink: (movieId: string, versionStream?: string) => Promise<VidmolyActionResponse>;
    removeFailed: () => Promise<VidmolyActionResponse>;
  };
}

function statusLabel(s?: string): { label: string; cls: string; dot: string } {
  switch (s) {
    case 'ready':
      return {
        label: 'Ready',
        cls: 'border-emerald-400/30 bg-emerald-500/10 text-emerald-300',
        dot: 'bg-emerald-400',
      };
    case 'processing':
      return {
        label: 'Encoding',
        cls: 'border-yellow-400/30 bg-yellow-500/10 text-yellow-300',
        dot: 'bg-yellow-400 animate-pulse',
      };
    case 'uploading':
      return {
        label: 'In Queue / Uploading',
        cls: 'border-cyan-400/30 bg-cyan-500/10 text-cyan-300',
        dot: 'bg-cyan-400 animate-pulse',
      };
    case 'failed':
      return {
        label: 'Failed',
        cls: 'border-red-400/40 bg-red-500/10 text-red-300',
        dot: 'bg-red-400',
      };
    default:
      return {
        label: 'Not linked',
        cls: 'border-warm-faint bg-white/[0.03] text-warm-subtle',
        dot: 'bg-warm-subtle/50',
      };
  }
}

export function EncodeProviderView({ config }: { config: EncodeProviderConfig }) {
  const [overview, setOverview] = useState<VidmolyOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'movies' | 'shows'>(() => {
    const f = parseHash().params.filter;
    if (f === 'movies' || f === 'shows') return f;
    return 'all';
  });

  const handleFilterChange = (nextFilter: 'all' | 'movies' | 'shows') => {
    setFilter(nextFilter);
    updateUrlQueryParam('filter', nextFilter === 'all' ? null : nextFilter);
  };
  const [expandedShows, setExpandedShows] = useState<Record<string, boolean>>({});
  const [expandedMovies, setExpandedMovies] = useState<Record<string, boolean>>({});
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await config.api.overview();
      setOverview(data);
      setError('');
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
      else setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [config.api]);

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
    doAction(() => config.api.upload(id, stream));

  const handleBulkUpload = (showId?: string, seasonNumber?: number) => {
    let targetDesc = 'unuploaded episodes';
    if (showId && seasonNumber) {
      targetDesc = `unuploaded episodes in Season ${seasonNumber}`;
    } else if (showId) {
      targetDesc = `all unuploaded episodes of this series`;
    }

    if (
      !window.confirm(
        `Queue remote uploads for ${targetDesc} to ${config.name}?\n\n` +
        `• Max file size limit: 15 GB (larger episodes are automatically skipped).\n` +
        `• Already uploaded or encoding episodes will be skipped.`
      )
    ) {
      return;
    }

    doAction(async () => {
      const res = await config.api.bulkUpload({ showId, seasonNumber });
      if (res.failed > 0) {
        setError(`Bulk upload queued ${res.queued} items, but ${res.failed} failed.`);
      } else {
        alert(`Bulk upload queued ${res.queued} episode(s) to ${config.name}!`);
      }
      load();
    });
  };

  const handleUploadDailyBatch = () => {
    const quota = overview?.quota;
    const remaining = quota ? (quota.remaining_today ?? 0) : 50;
    if (quota && remaining <= 2 && !quota.stale) {
      alert(
        `Daily API budget is exhausted for today (${quota.used_today}/${quota.limit} used).\n\n` +
        `The next batch of uploads unlocks automatically tomorrow at 00:00 UTC.`
      );
      return;
    }

    const movieCandidates: { id: string; stream: string; title: string; size: number }[] = [];
    const showCandidates: { id: string; stream: string; title: string; size: number }[] = [];
    let skippedOver15GB = 0;

    // Collect unuploaded movies
    for (const m of movies) {
      const versions = m.versions || [];
      const alreadyUploaded = versions.some(
        (v) => v.vidmoly && v.vidmoly.file_code && v.vidmoly.status !== 'failed' && v.vidmoly.status !== 'unlinked'
      );
      if (alreadyUploaded) continue;

      // Find smallest version <= 15 GB
      const eligibleVersions = versions
        .filter((v) => (v.fileSize || m.fileSize || 0) <= MAX_ENCODE_SIZE_BYTES)
        .sort((a, b) => (a.fileSize || 0) - (b.fileSize || 0));

      if (eligibleVersions.length > 0) {
        const picked = eligibleVersions[0];
        movieCandidates.push({
          id: m.id,
          stream: picked.stream,
          title: m.title,
          size: picked.fileSize || m.fileSize || 0,
        });
      } else if (versions.length > 0) {
        skippedOver15GB++;
      }
    }

    // Collect unuploaded TV show episodes
    for (const s of shows) {
      for (const sn of s.seasons) {
        for (const ep of sn.episodes) {
          const isUploaded =
            ep.vidmoly &&
            ep.vidmoly.file_code &&
            ep.vidmoly.status !== 'failed' &&
            ep.vidmoly.status !== 'unlinked';
          if (isUploaded) continue;

          const epVersions = ep.versions || [];
          if (epVersions.length > 0) {
            const eligibleVersions = epVersions
              .filter((v) => (v.fileSize || ep.fileSize || 0) <= MAX_ENCODE_SIZE_BYTES)
              .sort((a, b) => (a.fileSize || 0) - (b.fileSize || 0));
            if (eligibleVersions.length > 0) {
              const picked = eligibleVersions[0];
              showCandidates.push({
                id: ep.id,
                stream: picked.stream,
                title: `${s.title} S${String(sn.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}`,
                size: picked.fileSize || ep.fileSize || 0,
              });
            } else {
              skippedOver15GB++;
            }
          } else {
            const sz = ep.fileSize || 0;
            if (sz <= MAX_ENCODE_SIZE_BYTES) {
              showCandidates.push({
                id: ep.id,
                stream: ep.stream,
                title: `${s.title} S${String(sn.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}`,
                size: sz,
              });
            } else {
              skippedOver15GB++;
            }
          }
        }
      }
    }

    // Prioritize candidates based on the active tab filter
    let candidates: { id: string; stream: string; title: string; size: number }[] = [];
    if (filter === 'shows') {
      candidates = showCandidates.length > 0 ? showCandidates : movieCandidates;
    } else if (filter === 'movies') {
      candidates = movieCandidates.length > 0 ? movieCandidates : showCandidates;
    } else {
      candidates = [...movieCandidates, ...showCandidates];
    }

    if (candidates.length === 0) {
      if (skippedOver15GB > 0) {
        alert(
          `All remaining unuploaded items (${skippedOver15GB}) exceed the 15 GB file size limit and cannot be queued.`
        );
      } else {
        alert('All items in the library are already uploaded or currently processing!');
      }
      return;
    }

    const quotaLimit = remaining > 2 ? remaining - 2 : 50;
    const batchLimit = Math.min(quotaLimit, config.maxBatch ?? quotaLimit);
    const batchSize = Math.min(candidates.length, Math.max(1, batchLimit));
    const toUpload = candidates.slice(0, batchSize);

    const overLimitNote = skippedOver15GB > 0 ? ` (${skippedOver15GB} items excluded due to >15 GB limit)` : '';
    const candidateSummary = `${toUpload.length} item(s) (${toUpload.filter(c => c.title.includes(' S')).length} series episodes, ${toUpload.filter(c => !c.title.includes(' S')).length} movies)`;

    if (
      !window.confirm(
        `Queue batch of ${candidateSummary} to ${config.name}?${overLimitNote}\n\n` +
        `${config.name} (${config.host}) will download files from your worker and encode them for fast CDN streaming.`
      )
    ) {
      return;
    }

    doAction(async () => {
      const res = await config.api.bulkUpload({
        items: toUpload.map((it) => ({ movie_id: it.id, version_stream: it.stream })),
      });
      alert(
        `Batch queued!\n\n` +
        `Successfully queued: ${res.queued}\n` +
        `Failed: ${res.failed}\n` +
        (skippedOver15GB > 0 ? `Files skipped (>15 GB): ${skippedOver15GB}` : '')
      );
      load();
    });
  };

  const handleUnlink = (id: string, stream?: string) =>
    doAction(() => config.api.unlink(id, stream));

  const handleLinkMovie = (movie: VidmolyMovie, stream?: string) => {
    const code = window.prompt(
      `Enter the ${config.name} file code to link "${movie.title}" to:`,
      ''
    );
    if (!code) return;
    doAction(() => config.api.link(movie.id, code.trim(), stream));
  };

  const handleLinkEpisode = (showTitle: string, ep: VidmolyEpisode) => {
    const code = window.prompt(
      `Enter the ${config.name} file code to link "${showTitle} S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}" (${ep.title}) to:`,
      ''
    );
    if (!code) return;
    doAction(() => config.api.link(ep.id, code.trim(), ep.stream));
  };

  const handleRefresh = (force = false) => {
    setRefreshing(true);
    doAction(() => config.api.refresh(force)).finally(() => setRefreshing(false));
  };

  const handleMarkReady = (id?: string) => {
    const label = id ? `"${id}"` : `ALL ${config.name} entries`;
    if (
      !window.confirm(
        `Force-mark ${label} as ready?\n\n` +
        `No API requests are spent — this updates the local cache and publishes to the live player.`
      )
    ) {
      return;
    }
    doAction(() => config.api.markReady(id));
  };

  const handleRemoveFailed = () => {
    if (failedCount === 0) return;
    if (
      !window.confirm(
        `Remove ${failedCount} failed ${config.name} entr${failedCount === 1 ? 'y' : 'ies'}?\n\n` +
        `They will be removed from local tracking so they can be re-queued.`
      )
    ) {
      return;
    }
    doAction(() => config.api.removeFailed());
  };

  const toggleShow = (id: string) => {
    setExpandedShows((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleMovie = (id: string) => {
    setExpandedMovies((prev) => ({ ...prev, [id]: !prev[id] }));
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
    let over15gb = 0;

    for (const m of movies) {
      for (const v of m.versions) {
        const sz = v.fileSize || m.fileSize || 0;
        if (sz > MAX_ENCODE_SIZE_BYTES) {
          over15gb += 1;
        }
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
          const sz = ep.fileSize || 0;
          if (sz > MAX_ENCODE_SIZE_BYTES) {
            over15gb += 1;
          }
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

    return { ready, uploading, processing, failed, none, over15gb };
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
    return (
      <div className="py-16 text-center">
        <div className="inline-block h-6 w-6 animate-spin rounded-full border-2 border-accent border-t-transparent" />
        <p className="mt-3 text-sm text-warm-subtle">Loading {config.name} status…</p>
      </div>
    );
  }

  const totalItems = filteredMovies.length + filteredShows.length;

  return (
    <div>
      {/* Header bar */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h2 className="font-display text-2xl text-warm">{config.name}</h2>
            <span className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${config.accentBadgeColor}`}>
              {config.host}
            </span>
            <span className="rounded-full border border-amber-400/30 bg-amber-500/10 px-2.5 py-0.5 text-[10px] font-semibold text-amber-300">
              Max 15 GB limit
            </span>
          </div>
          <p className="mt-1 text-sm text-warm-subtle">
            {config.description}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            className="input max-w-[220px]"
            placeholder="Search catalog…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            className="btn-primary !bg-accent hover:!bg-accent-light text-black font-semibold flex items-center gap-1.5"
            disabled={busy || refreshing || overview?.configured === false || (!!overview?.quota?.exhausted && !overview.quota.stale)}
            onClick={handleUploadDailyBatch}
            title={
              overview?.configured === false
                ? `${config.envKeyName} is not set on the server`
                : `Queue next batch of uploads <= 15 GB to ${config.name}`
            }
          >
            <BoltIcon className="h-4 w-4" />
            <span>Upload Next Batch</span>
          </button>
          <button
            className="btn-ghost flex items-center gap-1.5"
            disabled={busy || refreshing || (!!overview?.quota?.exhausted && !overview.quota.stale)}
            onClick={() => handleRefresh(false)}
            title="Refresh statuses"
          >
            <ArrowPathIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing}
            onClick={() => handleRefresh(true)}
            title="Force re-check ALL entries"
          >
            Force Re-check
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing || failedCount === 0}
            onClick={handleRemoveFailed}
            title="Remove all failed entries"
          >
            Remove failed{failedCount > 0 ? ` (${failedCount})` : ''}
          </button>
          <button
            className="btn-ghost"
            disabled={busy || refreshing}
            onClick={() => handleMarkReady(undefined)}
          >
            Mark all ready
          </button>
        </div>
      </div>

      {/* 15 GB Limit Advisory Banner */}
      <div className="mb-6 flex items-center gap-3 rounded-2xl border border-amber-400/20 bg-amber-500/5 px-4 py-3 text-xs text-amber-200/90">
        <ShieldCheckIcon className="h-5 w-5 text-amber-400 shrink-0" />
        <div className="flex-1">
          <span className="font-semibold text-amber-300">15 GB File Size Limit Enforced: </span>
          Files exceeding 15 GB are excluded from single and batch uploads to protect encoding workers. Smaller versions are automatically preferred.
        </div>
        {stats.over15gb > 0 && (
          <span className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] font-semibold text-amber-300">
            {stats.over15gb} file{stats.over15gb === 1 ? '' : 's'} &gt;15 GB
          </span>
        )}
      </div>

      {/* Quota Strip if applicable */}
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

      {/* Summary Cards */}
      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Account / Host</p>
          <p className="mt-2 truncate font-display text-lg text-warm">{overview?.account?.login || (overview?.configured ? 'Connected' : 'Not configured')}</p>
          <p className="mt-1 truncate text-xs text-warm-subtle">{overview?.account?.email || (overview?.configured ? `${config.envKeyName} active` : `${config.envKeyName} unset`)}</p>
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.05 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Mirrored source</p>
          <p className="mt-2 font-display text-2xl text-warm">{overview?.account ? formatBytes(overview.account.storage_used) : '—'}</p>
          <p className="mt-1 text-xs text-warm-subtle">{overview?.account?.storage_estimated ? 'computed from library source files' : `reported by ${config.name}`}</p>
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Remaining Storage</p>
          <p className="mt-2 font-display text-2xl text-warm">{overview?.account?.storage_left ? formatBytes(overview.account.storage_left) : 'Unlimited'}</p>
          <p className="mt-1 text-xs text-warm-subtle">{overview?.account?.files ? `${overview.account.files} total files hosted` : 'storage headroom'}</p>
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }} className="card p-5">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">Library slots</p>
          <p className="mt-2 font-display text-2xl text-warm">
            <span className="text-emerald-300" title="Ready">{stats.ready}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-cyan-300" title="In Queue / Uploading">{stats.uploading}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-yellow-300" title="Encoding">{stats.processing}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-red-400" title="Failed">{stats.failed}</span>
            <span className="text-warm-subtle/50"> · </span>
            <span className="text-warm-subtle" title="Unlinked">{stats.none}</span>
          </p>
          <p className="mt-1 text-xs text-warm-subtle">ready · queued / uploading · encoding · failed · unlinked</p>
        </motion.div>
      </div>

      {/* Filter Tabs */}
      <div className="mb-4 flex items-center gap-2 border-b border-warm-faint/40 pb-3">
        <button onClick={() => handleFilterChange('all')} className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === 'all' ? 'bg-accent/15 text-accent-light border border-accent/30' : 'text-warm-subtle hover:text-warm hover:bg-white/[0.04]'}`}>All ({movies.length + shows.length})</button>
        <button onClick={() => handleFilterChange('movies')} className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === 'movies' ? 'bg-accent/15 text-accent-light border border-accent/30' : 'text-warm-subtle hover:text-warm hover:bg-white/[0.04]'}`}>Movies ({movies.length})</button>
        <button onClick={() => handleFilterChange('shows')} className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === 'shows' ? 'bg-accent/15 text-accent-light border border-accent/30' : 'text-warm-subtle hover:text-warm hover:bg-white/[0.04]'}`}>TV Shows ({shows.length})</button>
      </div>

      {error && <p className="mb-4 rounded-2xl border border-red-400/20 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</p>}
      {overview?.configured === false && !error && (
        <p className="mb-4 rounded-2xl border border-yellow-400/20 bg-yellow-500/10 px-4 py-3 text-sm text-yellow-200">
          ⚠ {config.envKeyName} is not set on the server, so uploads cannot be queued.
          Add it to the server's environment (e.g. <code className="font-mono">/opt/tenbit/.env</code>)
          and restart the service.
        </p>
      )}

      {totalItems === 0 ? (
        <p className="py-16 text-center text-warm-subtle">No items match “{query}”.</p>
      ) : (
        <div className="space-y-4">
          {/* TV Shows */}
          {filteredShows.map((s, i) => {
            const isExpanded = expandedShows[s.id] ?? false;
            const allEpisodes = s.seasons.flatMap((sn) => sn.episodes);
            const showReady = allEpisodes.filter((ep) => ep.vidmoly?.status === 'ready' && ep.vidmoly?.canplay).length;
            const showUploading = allEpisodes.filter((ep) => ep.vidmoly?.status === 'uploading').length;
            const showProcessing = allEpisodes.filter((ep) => ep.vidmoly?.status === 'processing').length;
            const showFailed = allEpisodes.filter((ep) => ep.vidmoly?.status === 'failed').length;
            const showUnuploadedEligible = allEpisodes.filter(
              (ep) => (!ep.vidmoly || !ep.vidmoly.file_code || ep.vidmoly.status === 'failed') &&
                      (ep.fileSize || 0) <= MAX_ENCODE_SIZE_BYTES
            ).length;

            return (
              <motion.div
                key={s.id}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3, delay: Math.min(i * 0.02, 0.4) }}
                className="card overflow-hidden border border-accent/20"
              >
                <div className="flex flex-wrap items-center gap-4 p-4">
                  <div className="h-16 w-11 flex-shrink-0 overflow-hidden rounded-lg bg-surface-400">
                    {(s.poster || s.tmdbPosterUrl) ? (
                      <img src={bustArtwork(s.poster || s.tmdbPosterUrl!)} alt={s.title} className="h-full w-full object-cover" />
                    ) : (
                      <div className="flex h-full items-center justify-center text-warm-subtle/50">
                        <TvIcon className="h-5 w-5" />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="rounded-full bg-accent/20 border border-accent/40 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-accent-light">SERIES</span>
                      <p className="truncate font-semibold text-warm text-base">{s.title}</p>
                      {s.firstAirYear > 0 && <span className="text-xs text-warm-subtle">({s.firstAirYear})</span>}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-[10px] text-warm-subtle/70">
                      {s.id} · {s.seasons.length} season{s.seasons.length === 1 ? '' : 's'} · {allEpisodes.length} episode{allEpisodes.length === 1 ? '' : 's'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono text-warm">
                      <span className="text-emerald-300 font-semibold">{showReady}</span>
                      <span className="text-warm-subtle/50">/</span>
                      <span>{allEpisodes.length}</span> ready
                    </span>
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
                      <span className="inline-flex items-center gap-1 rounded-full border border-red-400/30 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                        {showFailed} failed
                      </span>
                    )}
                  </div>
                  <div className="flex flex-shrink-0 items-center gap-2">
                    {showUnuploadedEligible > 0 && (
                      <button
                        className="btn-primary !px-3 !py-1.5 !text-xs font-semibold"
                        onClick={() => handleBulkUpload(s.id)}
                        disabled={busy}
                        title={`Queue remote uploads for ${showUnuploadedEligible} unuploaded episodes <= 15 GB`}
                      >
                        ↑ Upload all ({showUnuploadedEligible})
                      </button>
                    )}
                    <button className="btn-ghost !px-3 !py-1.5 !text-xs" onClick={() => handleMarkReady(s.id)} disabled={busy}>✓ Mark ready</button>
                    <button className="btn-ghost !px-3 !py-1.5 !text-xs font-semibold" onClick={() => toggleShow(s.id)}>
                      {isExpanded ? 'Hide episodes ▴' : 'View episodes ▾'}
                    </button>
                  </div>
                </div>

                <AnimatePresence>
                  {isExpanded && (
                    <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="border-t border-warm-faint/30 bg-surface-500/40 p-4 space-y-4">
                      {s.seasons.map((sn) => {
                        const seasonEligible = sn.episodes.filter(
                          (ep) => (!ep.vidmoly || !ep.vidmoly.file_code || ep.vidmoly.status === 'failed') &&
                                  (ep.fileSize || 0) <= MAX_ENCODE_SIZE_BYTES
                        ).length;

                        return (
                          <div key={sn.seasonNumber} className="space-y-2">
                            <div className="flex items-center justify-between pb-1">
                              <h4 className="text-xs font-bold uppercase tracking-wider text-warm-subtle">
                                Season {sn.seasonNumber} ({sn.episodes.length} episodes)
                              </h4>
                              {seasonEligible > 0 && (
                                <button
                                  className="rounded-lg bg-accent/20 border border-accent/40 text-accent-light px-2.5 py-1 text-xs font-semibold hover:bg-accent/30 transition-colors flex items-center gap-1"
                                  disabled={busy}
                                  onClick={() => handleBulkUpload(s.id, sn.seasonNumber)}
                                  title={`Queue remote uploads for ${seasonEligible} episodes <= 15 GB`}
                                >
                                  ↑ Upload Season {sn.seasonNumber} ({seasonEligible})
                                </button>
                              )}
                            </div>
                            <div className="grid gap-2">
                              {sn.episodes.map((ep) => {
                                const st = statusLabel(ep.vidmoly?.status);
                                const isPlayable = ep.vidmoly?.status === 'ready' && ep.vidmoly?.canplay;
                                const isOverLimit = (ep.fileSize || 0) > MAX_ENCODE_SIZE_BYTES;

                                return (
                                  <div
                                    key={ep.id}
                                    className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors ${
                                      isOverLimit ? 'border-red-400/20 bg-red-950/10' : 'border-warm-faint/20 bg-surface-600/40 hover:border-warm-faint/40'
                                    }`}
                                  >
                                    <div className="min-w-[200px] flex-1">
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-xs font-semibold text-accent-light">
                                          S{String(sn.seasonNumber).padStart(2, '0')}E{String(ep.episodeNumber).padStart(2, '0')}
                                        </span>
                                        <span className="font-medium text-warm text-sm truncate max-w-[300px]">{ep.title}</span>
                                        {ep.resolution && (
                                          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-warm-subtle">
                                            {ep.resolution}
                                          </span>
                                        )}
                                        <span className="text-[10px] font-mono text-warm-subtle/70">
                                          {formatBytes(ep.fileSize)}
                                        </span>
                                        {isOverLimit && (
                                          <span className="rounded-full border border-rose-400/40 bg-rose-500/10 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-rose-300">
                                            &gt; 15GB Excluded
                                          </span>
                                        )}
                                      </div>
                                      <p className="mt-0.5 truncate font-mono text-[9px] text-warm-subtle/50">{ep.stream}</p>
                                    </div>
                                    <div className="flex items-center gap-3">
                                      <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold ${st.cls}`}>
                                        <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                                        {st.label}
                                      </span>
                                      <div className="flex items-center gap-1.5">
                                        <button
                                          className="btn-primary !px-2.5 !py-1 !text-xs disabled:opacity-40"
                                          disabled={busy || isOverLimit}
                                          onClick={() => handleUpload(ep.id, ep.stream)}
                                          title={isOverLimit ? 'File exceeds 15 GB limit' : `Upload episode to ${config.name}`}
                                        >
                                          ↑ Upload
                                        </button>
                                        <button className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleLinkEpisode(s.title, ep)}>Link</button>
                                        {ep.vidmoly && (
                                          <>
                                            <button className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleMarkReady(ep.stream)}>✓ Ready</button>
                                            <button className="rounded-lg border border-red-400/25 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/10" disabled={busy} onClick={() => handleUnlink(s.id, ep.stream)}>Unlink</button>
                                          </>
                                        )}
                                        {isPlayable && (
                                          <a href={ep.vidmoly?.embed_url} target="_blank" rel="noreferrer" className="rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent-light transition-colors hover:bg-accent/20">
                                            ▶ Open
                                          </a>
                                        )}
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

          {/* Movies */}
          {filteredMovies.map((m, i) => {
            const isMovieExpanded = expandedMovies[m.id] ?? false;
            const hasMultipleVersions = m.versions.length > 1;

            // Pick eligible version <= 15 GB (smallest)
            const eligibleVersions = m.versions
              .filter((v) => (v.fileSize || m.fileSize || 0) <= MAX_ENCODE_SIZE_BYTES)
              .sort((a, b) => (a.fileSize || 0) - (b.fileSize || 0));

            const hasEligibleVersion = eligibleVersions.length > 0;
            const primaryVersion = eligibleVersions[0] || m.versions[0];
            const anyPlayable = m.versions.find((v) => v.vidmoly?.canplay);

            return (
              <motion.div
                key={m.id}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3, delay: Math.min(i * 0.02, 0.4) }}
                className="card overflow-hidden"
              >
                <div className="flex items-center gap-4 p-4">
                  <div className="h-16 w-11 flex-shrink-0 overflow-hidden rounded-lg bg-surface-400">
                    {(m.poster || m.tmdbPosterUrl) ? (
                      <img src={bustArtwork(m.poster || m.tmdbPosterUrl!)} alt={m.title} className="h-full w-full object-cover" />
                    ) : (
                      <div className="flex h-full items-center justify-center text-warm-subtle/50">
                        <FilmIcon className="h-5 w-5" />
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate font-semibold text-warm">{m.title}</p>
                      {m.year > 0 && <span className="text-xs text-warm-subtle">({m.year})</span>}
                      {hasMultipleVersions && (
                        <span className="rounded-full bg-white/[0.06] border border-white/10 px-2 py-0.5 text-[9px] font-mono text-warm-subtle">
                          {m.versions.length} versions
                        </span>
                      )}
                    </div>
                    <p className="truncate font-mono text-[10px] text-warm-subtle/70">{m.id}</p>
                  </div>

                  {/* Versions summary column */}
                  <div className="hidden flex-col items-end gap-1.5 md:flex">
                    {m.versions.map((v) => {
                      const st = statusLabel(v.vidmoly?.status);
                      const sz = v.fileSize || m.fileSize || 0;
                      const over = sz > MAX_ENCODE_SIZE_BYTES;
                      return (
                        <div key={v.id} className="flex items-center gap-2">
                          <span className="text-[10px] font-mono text-warm-subtle">
                            {v.label || v.resolution} ({formatBytes(sz)})
                          </span>
                          {over && (
                            <span className="rounded border border-rose-400/30 bg-rose-500/10 px-1.5 py-0.2 text-[9px] font-mono text-rose-300 font-semibold">
                              &gt;15GB
                            </span>
                          )}
                          <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${st.cls}`}>
                            <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                            {st.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  {/* Primary actions */}
                  <div className="flex flex-shrink-0 flex-wrap items-center gap-2">
                    {hasMultipleVersions ? (
                      <button
                        className="btn-ghost !px-3 !py-1.5 !text-xs font-semibold"
                        onClick={() => toggleMovie(m.id)}
                      >
                        {isMovieExpanded ? 'Hide versions ▴' : 'Versions ▾'}
                      </button>
                    ) : null}

                    <button
                      className="btn-primary !px-3 !py-1.5 !text-xs disabled:opacity-40"
                      disabled={busy || !hasEligibleVersion || overview?.configured === false}
                      onClick={() => handleUpload(m.id, primaryVersion?.stream)}
                      title={
                        overview?.configured === false
                          ? `${config.envKeyName} is not set on the server`
                          : !hasEligibleVersion
                          ? 'All versions exceed 15 GB limit'
                          : `Upload ${primaryVersion?.label || 'primary version'} to ${config.name}`
                      }
                    >
                      ↑ Upload
                    </button>

                    {m.versions.some((v) => v.vidmoly) && (
                      <button className="btn-ghost !px-3 !py-1.5 !text-xs" disabled={busy} onClick={() => handleMarkReady(m.id)}>
                        ✓ Ready
                      </button>
                    )}

                    <button className="btn-ghost !px-3 !py-1.5 !text-xs" disabled={busy} onClick={() => handleLinkMovie(m, primaryVersion?.stream)}>
                      Link
                    </button>

                    {m.versions.some((v) => v.vidmoly) && (
                      <button
                        className="rounded-lg border border-red-400/25 px-3 py-1.5 text-xs text-red-300 transition-colors hover:bg-red-500/10"
                        disabled={busy}
                        onClick={() => handleUnlink(m.id, primaryVersion?.stream)}
                      >
                        Unlink
                      </button>
                    )}

                    {anyPlayable && (
                      <a
                        href={anyPlayable.vidmoly?.embed_url}
                        target="_blank"
                        rel="noreferrer"
                        className="rounded-lg border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-accent-light transition-colors hover:bg-accent/20"
                      >
                        ▶ Open
                      </a>
                    )}
                  </div>
                </div>

                {/* Expanded versions list for multi-version movies */}
                <AnimatePresence>
                  {isMovieExpanded && hasMultipleVersions && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      className="border-t border-warm-faint/30 bg-surface-500/40 p-4 space-y-2"
                    >
                      <h4 className="text-[10px] font-bold uppercase tracking-wider text-warm-subtle">
                        Versions for {m.title}
                      </h4>
                      <div className="grid gap-2">
                        {m.versions.map((v) => {
                          const st = statusLabel(v.vidmoly?.status);
                          const sz = v.fileSize || m.fileSize || 0;
                          const isOverLimit = sz > MAX_ENCODE_SIZE_BYTES;
                          const isPlayable = v.vidmoly?.status === 'ready' && v.vidmoly?.canplay;

                          return (
                            <div
                              key={v.id}
                              className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2 transition-colors ${
                                isOverLimit ? 'border-red-400/20 bg-red-950/10' : 'border-warm-faint/20 bg-surface-600/40'
                              }`}
                            >
                              <div className="min-w-[200px] flex-1">
                                <div className="flex items-center gap-2">
                                  <span className="font-semibold text-warm text-xs">{v.label || v.resolution}</span>
                                  <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-warm-subtle">{v.resolution}</span>
                                  <span className="font-mono text-[10px] text-warm-subtle/70">{formatBytes(sz)}</span>
                                  {isOverLimit && (
                                    <span className="rounded-full border border-rose-400/40 bg-rose-500/10 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-rose-300">
                                      &gt; 15GB Excluded
                                    </span>
                                  )}
                                </div>
                                <p className="mt-0.5 truncate font-mono text-[9px] text-warm-subtle/50">{v.stream}</p>
                              </div>

                              <div className="flex items-center gap-2">
                                <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${st.cls}`}>
                                  <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                                  {st.label}
                                </span>
                                <button
                                  className="btn-primary !px-2.5 !py-1 !text-xs disabled:opacity-40"
                                  disabled={busy || isOverLimit || overview?.configured === false}
                                  onClick={() => handleUpload(m.id, v.stream)}
                                  title={
                                    overview?.configured === false
                                      ? `${config.envKeyName} is not set on the server`
                                      : isOverLimit
                                      ? 'File exceeds 15 GB limit'
                                      : `Upload ${v.label} to ${config.name}`
                                  }
                                >
                                  ↑ Upload
                                </button>
                                <button className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleLinkMovie(m, v.stream)}>Link</button>
                                {v.vidmoly && (
                                  <>
                                    <button className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => handleMarkReady(v.stream)}>✓ Ready</button>
                                    <button className="rounded-lg border border-red-400/25 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/10" disabled={busy} onClick={() => handleUnlink(m.id, v.stream)}>Unlink</button>
                                  </>
                                )}
                                {isPlayable && (
                                  <a href={v.vidmoly?.embed_url} target="_blank" rel="noreferrer" className="rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent-light transition-colors hover:bg-accent/20">
                                    ▶ Open
                                  </a>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function VidmolyView() {
  const config: EncodeProviderConfig = {
    id: 'vidmoly',
    name: 'Vidmoly',
    host: 'vidmoly.me',
    tagline: 'Legacy in-browser encodes',
    description: 'The older provider — in-browser encodes fetched from your worker, kept for links that already exist. New encodes go to Vidara.',
    envKeyName: 'VIDMOLY_API_KEY',
    accentBadgeColor: 'bg-amber-500/20 border border-amber-500/40 text-amber-300',
    api: {
      overview: api.vidmoly,
      upload: api.vidmolyUpload,
      bulkUpload: api.vidmolyBulkUpload,
      refresh: api.vidmolyRefresh,
      markReady: api.vidmolyMarkReady,
      link: api.vidmolyLink,
      unlink: api.vidmolyUnlink,
      removeFailed: api.vidmolyRemoveFailed,
    },
  };

  return <EncodeProviderView config={config} />;
}

export function VidaraView() {
  const config: EncodeProviderConfig = {
    id: 'vidara',
    name: 'Vidara',
    host: 'vidara.to',
    tagline: 'Multi-Audio & Clean Streaming',
    description: 'In-browser encodes — Vidara fetches videos from your worker, encodes with multi-audio track support, and embeds cleanly with frame-ancestors *.',
    envKeyName: 'VIDARA_API_KEY',
    accentBadgeColor: 'bg-sky-500/20 border border-sky-500/40 text-sky-300',
    api: {
      overview: api.vidara,
      upload: api.vidaraUpload,
      bulkUpload: api.vidaraBulkUpload,
      refresh: api.vidaraRefresh,
      markReady: api.vidaraMarkReady,
      link: api.vidaraLink,
      unlink: api.vidaraUnlink,
      removeFailed: api.vidaraRemoveFailed,
    },
  };

  return <EncodeProviderView config={config} />;
}

export function ContentstView() {
  const config: EncodeProviderConfig = {
    id: 'contentst',
    name: 'content.st',
    host: 'content.st',
    tagline: '15 GB encodes, fast CDN',
    description: 'In-browser encodes — content.st fetches videos from your worker, transcodes them, and serves a /e/ embed. 15 GB per file, no storage limit.',
    envKeyName: 'CONTENTST_API_KEY',
    accentBadgeColor: 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300',
    api: {
      overview: api.contentst,
      upload: api.contentstUpload,
      bulkUpload: api.contentstBulkUpload,
      refresh: api.contentstRefresh,
      markReady: api.contentstMarkReady,
      link: api.contentstLink,
      unlink: api.contentstUnlink,
      removeFailed: api.contentstRemoveFailed,
    },
  };

  return <EncodeProviderView config={config} />;
}

export default VidaraView;
