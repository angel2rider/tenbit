import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api, ApiError, getGithubToken, setGithubToken, clearGithubToken } from '../api';
import type { SubtitlesOverview, SubtitleSyncProgress, WorkflowRunItem } from '../types';
import { formatBytes, timeAgo } from '../lib/format';
import {
  ArrowPathIcon,
  CloudDownloadIcon,
  LinkIcon,
  BoltIcon,
  XMarkIcon,
  CheckIcon,
  KeyIcon,
  ServerIcon,
  CheckCircleIcon,
  ChatBubbleBottomCenterTextIcon,
  ArrowTopRightOnSquareIcon,
} from './Icons';

export default function SubtitlesView() {
  const [overview, setOverview] = useState<SubtitlesOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'with-subs' | 'missing' | 'byse-synced'>('all');
  const [mediaFilter, setMediaFilter] = useState<'all' | 'movie' | 'show'>('all');
  const [expandedStream, setExpandedStream] = useState<string | null>(null);

  // Bulk sync controls state
  const [showBulkModal, setShowBulkModal] = useState(false);
  const [executorMode, setExecutorMode] = useState<'cloud' | 'local'>('cloud');
  const [syncLimit, setSyncLimit] = useState<number | 'all'>(20);
  const [syncFilter, setSyncFilter] = useState('');
  const [syncForce, setSyncForce] = useState(false);
  const [isEnrichOnly, setIsEnrichOnly] = useState(false);
  const [isSubmittingSync, setIsSubmittingSync] = useState(false);

  // Cloud workflow runs state
  const [showRunsModal, setShowRunsModal] = useState(false);
  const [cloudRuns, setCloudRuns] = useState<WorkflowRunItem[]>([]);
  const [loadingCloudRuns, setLoadingCloudRuns] = useState(false);
  const [dispatchSuccessMsg, setDispatchSuccessMsg] = useState<string | null>(null);

  // GitHub token state (for cloud runs modal)
  const [ghToken, setGhToken] = useState(getGithubToken());
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [tempToken, setTempToken] = useState('');

  // Stream-specific sync busy state
  const [streamSyncing, setStreamSyncing] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    try {
      const data = await api.subtitlesOverview();
      setOverview(data);
      setError('');
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
      else setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  // Poll overview and live progress
  useEffect(() => {
    load();
    const interval = setInterval(async () => {
      // If sync is running, poll more frequently
      if (overview?.progress?.running) {
        try {
          const prog = await api.subtitlesProgress();
          setOverview((prev) => (prev ? { ...prev, progress: prog } : null));
          if (!prog.running) {
            // Finished! Reload full overview
            load();
          }
        } catch {
          /* ignore */
        }
      } else {
        load();
      }
    }, overview?.progress?.running ? 2500 : 15000);

    return () => clearInterval(interval);
  }, [load, overview?.progress?.running]);

  const fetchCloudRuns = useCallback(async () => {
    setLoadingCloudRuns(true);
    try {
      const res = await api.getWorkflowRuns('subtitles-sync.yml');
      if (res.ok && res.runs) {
        setCloudRuns(res.runs);
      }
    } catch {
      /* ignore */
    } finally {
      setLoadingCloudRuns(false);
    }
  }, []);

  // Poll cloud workflow runs periodically
  useEffect(() => {
    fetchCloudRuns();
    const hasActiveRun = cloudRuns.some((r) => r.status === 'in_progress' || r.status === 'queued');
    const interval = setInterval(fetchCloudRuns, hasActiveRun || showRunsModal ? 5000 : 20000);
    return () => clearInterval(interval);
  }, [fetchCloudRuns, cloudRuns, showRunsModal]);

  const activeCloudRun = useMemo(() => {
    return cloudRuns.find((r) => r.status === 'in_progress' || r.status === 'queued');
  }, [cloudRuns]);

  const handleSaveToken = () => {
    if (tempToken.trim()) {
      setGithubToken(tempToken.trim());
      setGhToken(tempToken.trim());
      setShowTokenInput(false);
      fetchCloudRuns();
    }
  };

  const handleClearToken = () => {
    clearGithubToken();
    setGhToken('');
  };

  const handleStartSync = async (opts: {
    limit?: number;
    stream?: string;
    force?: boolean;
    enrich_only?: boolean;
  }) => {
    setIsSubmittingSync(true);
    try {
      if (executorMode === 'cloud') {
        const res = await api.dispatchSubtitles({
          limit: opts.limit,
          stream: opts.stream,
          force: opts.force,
          enrich_only: opts.enrich_only ?? isEnrichOnly,
        });
        if (res.ok) {
          setDispatchSuccessMsg(
            opts.enrich_only || isEnrichOnly
              ? 'Byse embed URL enrichment dispatched to GitHub Actions!'
              : 'Subtitle sync workflow dispatched to GitHub Actions cloud runner!'
          );
          setShowBulkModal(false);
          fetchCloudRuns();
          setTimeout(() => setDispatchSuccessMsg(null), 8000);
        } else {
          setError(res.message || 'Failed to dispatch cloud subtitle workflow');
        }
      } else {
        await api.subtitlesSync(opts);
        setShowBulkModal(false);
        // Immediately refresh progress
        const prog = await api.subtitlesProgress();
        setOverview((prev) => (prev ? { ...prev, progress: prog } : null));
      }
    } catch (e: any) {
      if (e instanceof ApiError) setError(e.message);
      else setError(String(e));
    } finally {
      setIsSubmittingSync(false);
    }
  };

  const handleSyncSingleStream = async (stream: string, useCloud = false) => {
    setStreamSyncing((prev) => ({ ...prev, [stream]: true }));
    try {
      if (useCloud) {
        const res = await api.dispatchSubtitles({ stream, limit: 1, force: true });
        if (res.ok) {
          setDispatchSuccessMsg(`Cloud subtitle sync dispatched for stream "${stream}"`);
          fetchCloudRuns();
          setTimeout(() => setDispatchSuccessMsg(null), 8000);
        } else {
          alert(`Failed to dispatch cloud sync: ${res.message}`);
        }
      } else {
        await api.subtitlesSync({ stream, limit: 1, force: true });
        const prog = await api.subtitlesProgress();
        setOverview((prev) => (prev ? { ...prev, progress: prog } : null));
      }
    } catch (e: any) {
      if (e instanceof ApiError) alert(`Failed to trigger subtitle sync: ${e.message}`);
      else alert(`Error: ${e}`);
    } finally {
      setStreamSyncing((prev) => ({ ...prev, [stream]: false }));
    }
  };

  const streams = overview?.streams ?? [];
  const stats = overview?.stats;
  const progress: SubtitleSyncProgress | undefined = overview?.progress;

  const filteredStreams = useMemo(() => {
    let list = streams;
    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.stream.toLowerCase().includes(q) ||
          s.languages.some((l) => l.toLowerCase().includes(q))
      );
    }

    if (mediaFilter !== 'all') {
      list = list.filter((s) => s.media_type === mediaFilter);
    }

    if (filter === 'with-subs') {
      list = list.filter((s) => s.tracks_count > 0);
    } else if (filter === 'missing') {
      list = list.filter((s) => s.tracks_count === 0 && s.vidara_file_code && s.vidara_ready !== false);
    } else if (filter === 'byse-synced') {
      list = list.filter((s) => s.byse_tracks_count > 0);
    }

    return list;
  }, [streams, query, filter, mediaFilter]);

  if (loading) {
    return (
      <div className="py-16 text-center">
        <div className="inline-block h-6 w-6 animate-spin rounded-full border-2 border-accent border-t-transparent" />
        <p className="mt-3 text-sm text-warm-subtle">Loading subtitle coverage & status…</p>
      </div>
    );
  }

  const coveragePercent = stats && stats.total_streams_probed > 0
    ? Math.round((stats.streams_with_subtitles / stats.total_streams_probed) * 100)
    : 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-accent/15 border border-accent/30 text-accent-light">
              <ChatBubbleBottomCenterTextIcon className="h-5 w-5" />
            </div>
            <h1 className="font-display text-2xl font-bold tracking-wide text-warm">
              Subtitles & Redundancy
            </h1>
            <span className="rounded-full border border-accent/40 bg-accent/10 px-2.5 py-0.5 text-xs font-semibold text-accent-light">
              HF Bucket + Byse
            </span>
          </div>
          <p className="mt-1 text-xs text-warm-subtle">
            Extract multi-language WebVTT tracks from Vidara, store redundantly in Hugging Face bucket, and sync directly into Byse.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => load()}
            className="flex items-center gap-1.5 rounded-xl border border-warm-faint bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-warm transition-all hover:bg-white/[0.07]"
            title="Refresh overview"
          >
            <ArrowPathIcon className="h-3.5 w-3.5" /> Refresh
          </button>

          <button
            onClick={() => {
              fetchCloudRuns();
              setShowRunsModal(true);
            }}
            className="flex items-center gap-1.5 rounded-xl border border-warm-faint bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-warm transition-all hover:bg-white/[0.07]"
            title="View recent GitHub Actions workflow runs for subtitle sync"
          >
            <CloudDownloadIcon className="h-3.5 w-3.5" /> Cloud Runs
            {activeCloudRun && (
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
              </span>
            )}
          </button>

          <button
            onClick={async () => {
              if (
                window.confirm(
                  'Enrich all Byse video embed URLs with subtitle query parameters (?c1_file=...)? This updates Cloudflare KV & D1 immediately.'
                )
              ) {
                try {
                  setIsSubmittingSync(true);
                  const res = await api.dispatchSubtitles({ enrich_only: true });
                  if (res.ok) {
                    setDispatchSuccessMsg('Byse URL enrichment workflow dispatched on GitHub Actions!');
                    fetchCloudRuns();
                    setTimeout(() => setDispatchSuccessMsg(null), 8000);
                  } else {
                    setError(res.message || 'Failed to dispatch URL enrichment');
                  }
                } catch (e: any) {
                  setError(e.message || String(e));
                } finally {
                  setIsSubmittingSync(false);
                }
              }
            }}
            disabled={isSubmittingSync}
            className="flex items-center gap-1.5 rounded-xl border border-yellow-500/30 bg-yellow-500/10 px-3 py-1.5 text-xs font-semibold text-yellow-300 hover:bg-yellow-500/20 transition-all disabled:opacity-50"
            title="Update all Byse embed URLs with subtitles parameters in Cloudflare KV & D1"
          >
            <LinkIcon className="h-3.5 w-3.5" /> Enrich Byse URLs
          </button>

          <button
            onClick={() => setShowBulkModal(true)}
            disabled={progress?.running}
            className={`flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition-all shadow-sm ${
              progress?.running
                ? 'cursor-not-allowed border border-warm-faint bg-white/[0.05] text-warm-subtle'
                : 'border border-accent/40 bg-accent/20 text-accent-light hover:bg-accent/30'
            }`}
          >
            <BoltIcon className="h-3.5 w-3.5" /> Bulk Sync Subtitles
          </button>
        </div>
      </div>

      {dispatchSuccessMsg && (
        <div className="flex items-center justify-between rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs font-semibold text-emerald-300">
          <div className="flex items-center gap-2">
            <CheckCircleIcon className="h-4 w-4" />
            <span>{dispatchSuccessMsg}</span>
          </div>
          <button
            onClick={() => setDispatchSuccessMsg(null)}
            className="rounded-lg p-1 text-emerald-300/70 hover:text-emerald-300 hover:bg-emerald-500/20"
          >
            <XMarkIcon className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Active GitHub Actions Runner Banner */}
      {activeCloudRun && (
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-2xl border border-accent/50 bg-accent/10 p-4 backdrop-blur-md shadow-lg"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <span className="relative flex h-3 w-3">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-75" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-accent" />
              </span>
              <div>
                <p className="text-xs font-semibold text-accent-light">
                  GitHub Actions Cloud Subtitle Runner Active (Run #{activeCloudRun.run_number})
                </p>
                <p className="text-[11px] text-warm/80">
                  Status: <span className="font-mono capitalize font-bold text-accent-light">{activeCloudRun.status}</span> · Triggered via {activeCloudRun.event} {timeAgo(activeCloudRun.created_at)}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <a
                href={activeCloudRun.html_url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded-xl border border-accent/40 bg-accent/20 px-3 py-1.5 text-xs font-semibold text-accent-light hover:bg-accent/30"
              >
                <span>View Live Logs</span>
                <ArrowTopRightOnSquareIcon className="h-3 w-3" />
              </a>
              <button
                onClick={() => {
                  fetchCloudRuns();
                  setShowRunsModal(true);
                }}
                className="rounded-xl border border-warm-faint bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-warm hover:bg-white/[0.08]"
              >
                All Runs
              </button>
            </div>
          </div>
        </motion.div>
      )}

      {error && (
        <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-200">
          <p className="font-semibold">Error loading subtitles:</p>
          <p className="mt-0.5">{error}</p>
        </div>
      )}

      {/* Live Syncing Progress Banner */}
      {progress && progress.running && (
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-2xl border border-accent/50 bg-accent/10 p-4 backdrop-blur-md shadow-lg"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <span className="relative flex h-3 w-3">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-75" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-accent" />
              </span>
              <div>
                <p className="text-xs font-semibold text-accent-light">
                  Subtitle Sync In Progress…
                </p>
                <p className="text-[11px] text-warm/80">
                  {progress.message || 'Processing streams…'}
                </p>
              </div>
            </div>

            <div className="text-right text-xs text-warm-subtle">
              <span className="font-mono font-bold text-accent-light">
                {progress.current} / {progress.total}
              </span>{' '}
              streams
              <span className="mx-2 text-warm-faint">|</span>
              <span className="text-emerald-400 font-semibold">{progress.synced_tracks} HF tracks</span>
              <span className="mx-1 text-warm-faint">·</span>
              <span className="text-yellow-400 font-semibold">{progress.byse_tracks} Byse tracks</span>
            </div>
          </div>

          {/* Progress Bar */}
          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-surface-400">
            <motion.div
              className="h-full bg-gradient-to-r from-accent to-accent-light"
              initial={{ width: 0 }}
              animate={{
                width: progress.total > 0 ? `${Math.min(100, (progress.current / progress.total) * 100)}%` : '0%',
              }}
              transition={{ duration: 0.3 }}
            />
          </div>
        </motion.div>
      )}

      {/* Stats Cards */}
      {stats && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-2xl border border-warm-faint bg-surface-500/40 p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-warm-subtle">
              Catalog Coverage
            </p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold text-warm">
                {stats.streams_with_subtitles}
              </span>
              <span className="text-xs text-warm-subtle">
                / {stats.total_streams_probed} streams
              </span>
            </div>
            <p className="mt-1 text-[11px] text-accent-light">
              {coveragePercent}% of probed videos
            </p>
          </div>

          <div className="rounded-2xl border border-warm-faint bg-surface-500/40 p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-warm-subtle">
              Hugging Face Tracks
            </p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold text-emerald-400">
                {stats.total_hf_tracks}
              </span>
              <span className="text-xs text-warm-subtle">tracks</span>
            </div>
            <p className="mt-1 text-[11px] text-warm-subtle">
              {formatBytes(stats.total_bytes)} storage in bucket
            </p>
          </div>

          <div className="rounded-2xl border border-warm-faint bg-surface-500/40 p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-warm-subtle">
              Byse Native Subtitles
            </p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold text-yellow-400">
                {stats.total_byse_tracks}
              </span>
              <span className="text-xs text-warm-subtle">tracks</span>
            </div>
            <p className="mt-1 text-[11px] text-warm-subtle">
              Directly linked to Byse player
            </p>
          </div>

          <div className="rounded-2xl border border-warm-faint bg-surface-500/40 p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-warm-subtle">
              Top Languages
            </p>
            <div className="mt-2 flex flex-wrap gap-1">
              {stats.top_languages.slice(0, 4).map((lang) => (
                <span
                  key={lang.language}
                  className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10px] font-medium text-warm"
                >
                  <span>{lang.language}</span>
                  <span className="font-mono text-accent-light">({lang.count})</span>
                </span>
              ))}
              {stats.top_languages.length === 0 && (
                <span className="text-[11px] text-warm-subtle">None yet</span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Filter and Search Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          {/* Media Type Filter */}
          <div className="flex items-center gap-1 border-r border-warm-faint/60 pr-2">
            {([
              ['all', 'All Media'],
              ['movie', 'Movies'],
              ['show', 'Shows'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setMediaFilter(k)}
                className={`rounded-xl px-2.5 py-1 text-xs font-medium transition-all ${
                  mediaFilter === k
                    ? 'border border-accent/40 bg-accent/20 text-accent-light'
                    : 'text-warm-subtle hover:bg-white/[0.04] hover:text-warm'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Subtitle Coverage Status Filter */}
          <div className="flex flex-wrap items-center gap-1.5">
            {([
              ['all', 'All Status'],
              ['with-subs', 'With Subtitles'],
              ['missing', 'Missing Subtitles'],
              ['byse-synced', 'Synced to Byse'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setFilter(k)}
                className={`rounded-xl px-3 py-1.5 text-xs font-medium transition-all ${
                  filter === k
                    ? 'border border-accent/40 bg-accent/20 text-accent-light'
                    : 'border border-warm-faint bg-white/[0.02] text-warm-subtle hover:bg-white/[0.05] hover:text-warm'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="relative">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search movie, episode, or language…"
            className="w-full sm:w-72 rounded-xl border border-warm-faint bg-surface-500/70 px-3.5 py-1.5 text-xs text-warm placeholder-warm-subtle/50 outline-none focus:border-accent"
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-warm-subtle hover:text-warm"
            >
              <XMarkIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Streams Table */}
      <div className="overflow-hidden rounded-2xl border border-warm-faint bg-surface-500/40 shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-warm-faint bg-surface-500/60 text-[11px] uppercase tracking-wider text-warm-subtle">
              <tr>
                <th className="px-4 py-3">Title / Media</th>
                <th className="px-4 py-3">Providers</th>
                <th className="px-4 py-3">Subtitle Coverage</th>
                <th className="px-4 py-3">Redundancy Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-warm-faint/50">
              {filteredStreams.map((item) => {
                const isExpanded = expandedStream === item.stream;
                const isSyncing = streamSyncing[item.stream] || (progress?.running && progress.current_stream === item.stream);

                return (
                  <tr
                    key={item.stream}
                    className="group transition-colors hover:bg-white/[0.02]"
                  >
                    <td className="px-4 py-3">
                      <div className="flex items-start gap-2.5">
                        <span
                          className={`mt-0.5 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider ${
                            item.media_type === 'movie'
                              ? 'bg-purple-500/15 text-purple-300 border border-purple-500/30'
                              : 'bg-blue-500/15 text-blue-300 border border-blue-500/30'
                          }`}
                        >
                          {item.media_type}
                        </span>
                        <div>
                          <p className="font-semibold text-warm group-hover:text-accent-light transition-colors">
                            {item.title}
                          </p>
                          <p className="font-mono text-[10px] text-warm-subtle truncate max-w-sm" title={item.stream}>
                            {item.stream}
                          </p>
                        </div>
                      </div>
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] text-warm-subtle">Vidara:</span>
                          {item.vidara_file_code ? (
                            <span className="font-mono text-[10px] text-emerald-400">
                              {item.vidara_file_code} {item.vidara_ready === false ? '(enc)' : ''}
                            </span>
                          ) : (
                            <span className="text-[10px] text-warm-subtle/50">not uploaded</span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] text-warm-subtle">Byse:</span>
                          {item.byse_file_code ? (
                            <span className="font-mono text-[10px] text-yellow-400">
                              {item.byse_file_code} {item.byse_ready ? '(ready)' : '(enc)'}
                            </span>
                          ) : (
                            <span className="text-[10px] text-warm-subtle/50">not uploaded</span>
                          )}
                        </div>
                      </div>
                    </td>

                    <td className="px-4 py-3">
                      <div>
                        {item.tracks_count > 0 ? (
                           <div className="flex flex-wrap gap-1 max-w-xs">
                            {item.languages.slice(0, 5).map((l, i) => (
                              <span
                                key={i}
                                className="rounded bg-accent/15 border border-accent/30 px-1.5 py-0.5 text-[9px] font-medium text-accent-light"
                              >
                                {l}
                              </span>
                            ))}
                            {item.languages.length > 5 && (
                              <span className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[9px] text-warm-subtle">
                                +{item.languages.length - 5}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-[11px] text-warm-subtle/50">
                            {item.vidara_file_code ? 'Not probed yet' : 'Waiting for Vidara encode'}
                          </span>
                        )}
                        <p className="mt-0.5 text-[10px] text-warm-subtle">
                          {item.tracks_count} track(s) · {item.byse_tracks_count} in Byse
                        </p>
                      </div>
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium border ${
                            item.tracks_count > 0
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                              : 'border-warm-faint bg-white/[0.02] text-warm-subtle/50'
                          }`}
                        >
                          {item.tracks_count > 0 ? (
                            <CheckIcon className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <span className="h-1.5 w-1.5 rounded-full bg-warm-subtle/40" />
                          )}
                          <span>HF Bucket</span>
                        </span>

                        <span
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium border ${
                            item.byse_tracks_count > 0
                              ? 'border-yellow-500/30 bg-yellow-500/10 text-yellow-300'
                              : 'border-warm-faint bg-white/[0.02] text-warm-subtle/50'
                          }`}
                        >
                          {item.byse_tracks_count > 0 ? (
                            <CheckIcon className="h-3 w-3 text-yellow-400" />
                          ) : (
                            <span className="h-1.5 w-1.5 rounded-full bg-warm-subtle/40" />
                          )}
                          <span>Byse Player</span>
                        </span>
                      </div>
                    </td>

                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="flex items-center justify-end gap-2">
                        {item.tracks_count > 0 && (
                          <button
                            onClick={() => setExpandedStream(isExpanded ? null : item.stream)}
                            className="rounded-lg border border-warm-faint bg-white/[0.03] px-2.5 py-1 text-[11px] font-medium text-warm hover:bg-white/[0.08]"
                          >
                            {isExpanded ? 'Hide' : 'Details'}
                          </button>
                        )}

                        <button
                          onClick={() => handleSyncSingleStream(item.stream, true)}
                          disabled={isSyncing || !item.vidara_file_code}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-all ${
                            isSyncing
                              ? 'bg-accent/20 text-accent-light animate-pulse cursor-wait'
                              : item.vidara_file_code
                              ? 'border border-accent/40 bg-accent/15 text-accent-light hover:bg-accent/25'
                              : 'border border-warm-faint text-warm-subtle/40 cursor-not-allowed'
                          }`}
                          title={item.vidara_file_code ? 'Sync subtitles via GitHub Actions cloud runner' : 'Cannot sync: no Vidara encode'}
                        >
                          {isSyncing ? 'Syncing…' : 'Sync'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}

              {filteredStreams.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-12 text-center text-warm-subtle text-xs">
                    No streams found matching your search.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Expanded Tracks Modal / Drawer */}
      <AnimatePresence>
        {expandedStream && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="w-full max-w-2xl rounded-2xl border border-warm-faint bg-surface-500 p-6 shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-warm-faint pb-3">
                <h3 className="font-display text-lg font-bold text-warm">
                  Subtitle Tracks Detail
                </h3>
                <button
                  onClick={() => setExpandedStream(null)}
                  className="rounded-lg p-1 text-warm-subtle hover:bg-white/[0.05] hover:text-warm"
                >
                  <XMarkIcon className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 max-h-96 overflow-y-auto space-y-2">
                {overview?.streams
                  .find((s) => s.stream === expandedStream)
                  ?.tracks.map((track, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between rounded-xl border border-warm-faint/60 bg-surface-400/40 p-3 text-xs"
                    >
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-warm">
                            {track.language_raw}
                          </span>
                          <span className="rounded bg-accent/15 px-1.5 py-0.2 text-[10px] text-accent-light">
                            {track.language_clean}
                          </span>
                          <span className="text-[11px] text-warm-subtle">
                            ({(track.file_size / 1024).toFixed(1)} KB)
                          </span>
                        </div>
                        <p className="mt-1 font-mono text-[10px] text-warm-subtle truncate max-w-md">
                          HF: {track.hf_path}
                        </p>
                      </div>

                      <div className="text-right">
                        <span
                          className={`inline-block rounded px-2 py-0.5 text-[10px] font-semibold ${
                            track.byse_uploaded
                              ? 'bg-yellow-500/15 text-yellow-300 border border-yellow-500/30'
                              : 'bg-white/[0.03] text-warm-subtle border border-warm-faint'
                          }`}
                        >
                          {track.byse_uploaded ? 'Synced to Byse' : 'HF Bucket Only'}
                        </span>
                        <p className="mt-1 text-[10px] text-warm-subtle">
                          {timeAgo(track.synced_at)}
                        </p>
                      </div>
                    </div>
                  ))}
              </div>

              <div className="mt-5 flex justify-end">
                <button
                  onClick={() => setExpandedStream(null)}
                  className="rounded-xl border border-warm-faint bg-white/[0.04] px-4 py-2 text-xs font-medium text-warm hover:bg-white/[0.08]"
                >
                  Close
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bulk Sync Modal */}
      <AnimatePresence>
        {showBulkModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="w-full max-w-md rounded-2xl border border-warm-faint bg-surface-500 p-6 shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-warm-faint pb-3">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent/20 text-accent-light">
                    <BoltIcon className="h-4 w-4" />
                  </div>
                  <h3 className="font-display text-lg font-bold text-warm">
                    Bulk Subtitle Sync
                  </h3>
                </div>
                <button
                  onClick={() => setShowBulkModal(false)}
                  className="rounded-lg p-1 text-warm-subtle hover:bg-white/[0.05] hover:text-warm"
                >
                  <XMarkIcon className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 space-y-4 text-xs text-warm">
                <p className="text-warm-subtle text-[11px]">
                  Extract WebVTT multi-language subtitles from Vidara videos, store them in the Hugging Face bucket, and upload to Byse so players display multi-language subtitles with zero manual work.
                </p>

                {/* Execution Engine Selector */}
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-warm-subtle mb-1.5">
                    Execution Engine
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setExecutorMode('cloud')}
                      className={`flex flex-col items-start p-2.5 rounded-xl border text-left transition-all ${
                        executorMode === 'cloud'
                          ? 'border-accent bg-accent/15 text-warm ring-1 ring-accent'
                          : 'border-warm-faint bg-white/[0.02] text-warm-subtle hover:bg-white/[0.05]'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-semibold text-xs text-accent-light">
                        <CloudDownloadIcon className="h-4 w-4" />
                        <span>GitHub Runner (Cloud)</span>
                      </div>
                      <p className="mt-1 text-[10px] text-warm-subtle leading-tight">
                        Zero VPS load. Ephemeral 4-core runner with high bandwidth.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => setExecutorMode('local')}
                      className={`flex flex-col items-start p-2.5 rounded-xl border text-left transition-all ${
                        executorMode === 'local'
                          ? 'border-accent bg-accent/15 text-warm ring-1 ring-accent'
                          : 'border-warm-faint bg-white/[0.02] text-warm-subtle hover:bg-white/[0.05]'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-semibold text-xs text-warm">
                        <ServerIcon className="h-4 w-4" />
                        <span>Local Oracle VPS</span>
                      </div>
                      <p className="mt-1 text-[10px] text-warm-subtle leading-tight">
                        Runs on local background worker thread on the VPS.
                      </p>
                    </button>
                  </div>
                </div>

                {/* Sync Mode Toggle (when Cloud is chosen) */}
                {executorMode === 'cloud' && (
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider text-warm-subtle mb-1.5">
                      Sync Mode
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setIsEnrichOnly(false)}
                        className={`rounded-xl py-2 px-3 text-center text-xs font-semibold transition-all border ${
                          !isEnrichOnly
                            ? 'border-accent/40 bg-accent/20 text-accent-light'
                            : 'border-warm-faint bg-white/[0.03] text-warm-subtle hover:bg-white/[0.06] hover:text-warm'
                        }`}
                      >
                        Extract & Sync All
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsEnrichOnly(true)}
                        className={`rounded-xl py-2 px-3 text-center text-xs font-semibold transition-all border ${
                          isEnrichOnly
                            ? 'border-yellow-500/40 bg-yellow-500/20 text-yellow-300'
                            : 'border-warm-faint bg-white/[0.03] text-warm-subtle hover:bg-white/[0.06] hover:text-warm'
                        }`}
                      >
                        Enrich Embed URLs Only
                      </button>
                    </div>
                  </div>
                )}

                {/* Batch Size Selection */}
                {!isEnrichOnly && (
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider text-warm-subtle mb-1.5">
                      Batch Size
                    </label>
                    <div className="grid grid-cols-4 gap-2">
                      {([5, 20, 50, 'all'] as const).map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => setSyncLimit(opt)}
                          className={`rounded-xl py-2 text-center text-xs font-semibold transition-all border ${
                            syncLimit === opt
                              ? 'border-accent/40 bg-accent/20 text-accent-light'
                              : 'border-warm-faint bg-white/[0.03] text-warm-subtle hover:bg-white/[0.06] hover:text-warm'
                          }`}
                        >
                          {opt === 'all' ? 'All Videos' : `${opt} Videos`}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Filter Input */}
                {!isEnrichOnly && (
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider text-warm-subtle mb-1.5">
                      Filter Title or Stream (Optional)
                    </label>
                    <input
                      type="text"
                      value={syncFilter}
                      onChange={(e) => setSyncFilter(e.target.value)}
                      placeholder="e.g. Loki, The Boys, or leave empty for all"
                      className="w-full rounded-xl border border-warm-faint bg-surface-400/50 px-3 py-2 text-xs text-warm placeholder-warm-subtle/50 outline-none focus:border-accent"
                    />
                  </div>
                )}

                {/* Force Re-sync */}
                {!isEnrichOnly && (
                  <div className="flex items-center gap-2 pt-1">
                    <input
                      type="checkbox"
                      id="force-sync"
                      checked={syncForce}
                      onChange={(e) => setSyncForce(e.target.checked)}
                      className="h-4 w-4 rounded border-warm-faint bg-surface-400 accent-accent"
                    />
                    <label htmlFor="force-sync" className="text-xs text-warm-subtle cursor-pointer select-none">
                      Force re-extract & re-sync (even if already synced)
                    </label>
                  </div>
                )}
              </div>

              <div className="mt-6 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowBulkModal(false)}
                  className="rounded-xl border border-warm-faint bg-white/[0.03] px-4 py-2 text-xs font-medium text-warm hover:bg-white/[0.08]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSubmittingSync}
                  onClick={() =>
                    handleStartSync({
                      limit: syncLimit === 'all' ? undefined : syncLimit,
                      stream: syncFilter.trim() || undefined,
                      force: syncForce,
                      enrich_only: isEnrichOnly,
                    })
                  }
                  className="rounded-xl border border-accent/40 bg-accent/20 px-5 py-2 text-xs font-bold text-accent-light hover:bg-accent/30 disabled:opacity-50"
                >
                  {isSubmittingSync
                    ? 'Launching…'
                    : executorMode === 'cloud'
                    ? isEnrichOnly
                      ? 'Enrich URLs (Cloud)'
                      : 'Launch Cloud Runner'
                    : 'Start Local Sync'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Cloud Runs Modal */}
      <AnimatePresence>
        {showRunsModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="w-full max-w-2xl rounded-2xl border border-warm-faint bg-surface-500 p-6 shadow-2xl max-h-[85vh] flex flex-col"
            >
              <div className="flex items-center justify-between border-b border-warm-faint pb-3">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent/20 text-accent-light">
                    <CloudDownloadIcon className="h-4 w-4" />
                  </div>
                  <div>
                    <h3 className="font-display text-lg font-bold text-warm">
                      GitHub Actions Subtitle Runs
                    </h3>
                    <p className="text-[11px] text-warm-subtle">
                      Recent executions of subtitles-sync.yml workflow on GitHub cloud runners
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={fetchCloudRuns}
                    disabled={loadingCloudRuns}
                    className="rounded-lg p-1.5 text-xs text-warm-subtle hover:bg-white/[0.05] hover:text-warm"
                    title="Refresh runs"
                  >
                    <ArrowPathIcon className={`h-4 w-4 ${loadingCloudRuns ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    onClick={() => setShowRunsModal(false)}
                    className="rounded-lg p-1 text-warm-subtle hover:bg-white/[0.05] hover:text-warm"
                  >
                    <XMarkIcon className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* GitHub Token Config Banner */}
              <div className="mt-3 flex items-center justify-between rounded-xl border border-warm-faint bg-black/30 p-2.5 text-xs">
                <div className="flex items-center gap-2 text-warm-subtle">
                  <KeyIcon className="h-4 w-4 text-warm-subtle" />
                  <span>
                    {ghToken
                      ? 'Custom GITHUB_TOKEN configured in browser localStorage.'
                      : 'Using GITHUB_TOKEN from VPS /opt/tenbit/.env.'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowTokenInput(!showTokenInput)}
                  className="text-[11px] font-semibold text-accent-light hover:underline"
                >
                  {showTokenInput ? 'Close' : ghToken ? 'Change' : 'Set Token'}
                </button>
              </div>

              {showTokenInput && (
                <div className="mt-2 flex items-center gap-2 rounded-xl border border-warm-faint bg-black/40 p-2.5">
                  <input
                    type="password"
                    placeholder="ghp_..."
                    value={tempToken}
                    onChange={(e) => setTempToken(e.target.value)}
                    className="flex-1 rounded-lg border border-warm-faint bg-surface-400/50 px-2.5 py-1 text-xs text-warm placeholder-warm-subtle/50 outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleSaveToken}
                    className="rounded-lg bg-accent/20 px-3 py-1 text-xs font-semibold text-accent-light hover:bg-accent/30"
                  >
                    Save
                  </button>
                  {ghToken && (
                    <button
                      type="button"
                      onClick={handleClearToken}
                      className="rounded-lg bg-red-500/20 px-2.5 py-1 text-xs font-semibold text-red-300 hover:bg-red-500/30"
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}

              {/* Runs Table / List */}
              <div className="mt-4 flex-1 overflow-y-auto space-y-2 pr-1">
                {cloudRuns.length === 0 ? (
                  <p className="py-8 text-center text-xs text-warm-subtle">
                    {loadingCloudRuns
                      ? 'Loading recent workflow runs…'
                      : 'No recent subtitle sync workflow runs found.'}
                  </p>
                ) : (
                  cloudRuns.map((run) => (
                    <div
                      key={run.id}
                      className="flex items-center justify-between rounded-xl border border-warm-faint bg-white/[0.02] p-3 text-xs hover:bg-white/[0.04] transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        {/* Status Icon */}
                        {run.status === 'completed' && run.conclusion === 'success' && (
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400 font-bold text-xs">
                            <CheckIcon className="h-3.5 w-3.5" />
                          </span>
                        )}
                        {run.status === 'completed' && run.conclusion === 'failure' && (
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-red-500/20 text-red-400 font-bold text-xs">
                            <XMarkIcon className="h-3.5 w-3.5" />
                          </span>
                        )}
                        {(run.status === 'in_progress' || run.status === 'queued') && (
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent/20 text-accent-light">
                            <span className="h-2 w-2 rounded-full bg-accent-light animate-pulse" />
                          </span>
                        )}
                        {run.status === 'completed' &&
                          run.conclusion !== 'success' &&
                          run.conclusion !== 'failure' && (
                            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-white/10 text-warm-subtle font-bold text-xs">
                              -
                            </span>
                          )}

                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-warm">
                              Run #{run.run_number}
                            </span>
                            <span className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-warm-subtle font-mono">
                              {run.event}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[11px] text-warm-subtle">
                            Triggered {timeAgo(run.created_at)} by{' '}
                            <span className="text-warm/80 font-medium">
                              {run.actor?.login || 'scheduler'}
                            </span>
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold capitalize ${
                            run.conclusion === 'success'
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                              : run.conclusion === 'failure'
                              ? 'bg-red-500/15 text-red-300 border border-red-500/30'
                              : run.status === 'in_progress'
                              ? 'bg-accent/20 text-accent-light border border-accent/40 animate-pulse'
                              : 'bg-yellow-500/15 text-yellow-300 border border-yellow-500/30'
                          }`}
                        >
                          {run.conclusion || run.status}
                        </span>

                        <a
                          href={run.html_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-1.5 rounded-lg border border-warm-faint bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-warm hover:bg-white/[0.08]"
                        >
                          <span>Logs</span>
                          <ArrowTopRightOnSquareIcon className="h-3 w-3" />
                        </a>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="mt-4 flex items-center justify-between border-t border-warm-faint pt-3">
                <button
                  type="button"
                  onClick={() => {
                    setShowRunsModal(false);
                    setShowBulkModal(true);
                  }}
                  className="flex items-center gap-1.5 rounded-xl border border-accent/40 bg-accent/20 px-3.5 py-1.5 text-xs font-semibold text-accent-light hover:bg-accent/30"
                >
                  <BoltIcon className="h-3.5 w-3.5" />
                  <span>Dispatch New Sync</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowRunsModal(false)}
                  className="rounded-xl border border-warm-faint bg-white/[0.03] px-4 py-1.5 text-xs font-medium text-warm hover:bg-white/[0.08]"
                >
                  Close
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
