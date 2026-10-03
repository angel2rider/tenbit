import type { ComponentType } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { api, ApiError, LogLine } from '../api';
import type { CommandSpec, StatusResponse, VidmolySummary } from '../api';
import { formatBytes, timeAgo } from '../lib/format';
import { parseHash, updateUrlQueryParam } from '../lib/router';
import {
  CloudDownloadIcon,
  SparklesIcon,
  WrenchIcon,
  HeartPulseIcon,
  FilmIcon,
  BoltIcon,
  ArrowPathIcon,
  SignalIcon,
  PlayIcon,
  ChatBubbleBottomCenterTextIcon,
  CheckCircleIcon,
  XCircleIcon,
  CurrencyDollarIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
} from './Icons';

/**
 * Common tasks mapped to catalog commands. These are the plain-language
 * "what do you want to do?" entries — the user picks the outcome they want
 * instead of the raw CLI command.
 */
interface Scenario {
  id: string;
  icon: ComponentType<{ className?: string }>;
  title: string;
  sub: string;
  command: string;
}

const SCENARIOS: Scenario[] = [
  {
    id: 'remote-ingest',
    icon: CloudDownloadIcon,
    title: 'Remote Video Ingest',
    sub: 'Cloud download direct links & season archives via GitHub Actions',
    command: 'ingest',
  },
  {
    id: 'add',
    icon: SparklesIcon,
    title: 'I added a movie',
    sub: 'Scan the bucket, enrich metadata, update the live site',
    command: 'sync',
  },
  {
    id: 'wrong',
    icon: WrenchIcon,
    title: 'A movie looks wrong',
    sub: 'See the raw technical details of a specific movie',
    command: 'inspect',
  },
  {
    id: 'health',
    icon: HeartPulseIcon,
    title: 'Is everything healthy?',
    sub: 'Verify HF token, bucket, TMDb and ffprobe are working',
    command: 'doctor',
  },
  {
    id: 'broken',
    icon: MagnifyingGlassIcon,
    title: 'Check for problems',
    sub: 'Scan the library for broken entries and missing assets',
    command: 'validate',
  },
  {
    id: 'trailers',
    icon: FilmIcon,
    title: 'Trailer status',
    sub: 'See which movies need a trailer and the exact filename',
    command: 'trailers',
  },
  {
    id: 'fetch-trailer',
    icon: CloudDownloadIcon,
    title: 'Fetch a trailer',
    sub: 'Paste a YouTube URL — download at 1080p & upload automatically',
    command: 'trailer fetch',
  },
  {
    id: 'vidara-status',
    icon: BoltIcon,
    title: 'Vidara encodes',
    sub: 'Multi-audio in-browser encodes on vidara.to (JWPlayer)',
    command: 'vidara status',
  },
  {
    id: 'byse-status',
    icon: FilmIcon,
    title: 'Byse encodes',
    sub: 'Fast CDN in-browser encodes on Byse (bysefujedu.com)',
    command: 'byse status',
  },
  {
    id: 'vidara-sync',
    icon: ArrowPathIcon,
    title: 'Sync Vidara',
    sub: 'Auto-link & refresh encode statuses on Vidara',
    command: 'vidara sync',
  },
  {
    id: 'byse-sync',
    icon: ArrowPathIcon,
    title: 'Sync Byse',
    sub: 'Auto-link & refresh encode statuses on Byse',
    command: 'byse sync',
  },
  {
    id: 'vidara-publish',
    icon: SignalIcon,
    title: 'Publish Vidara',
    sub: 'Push cached Vidara status to live site — zero API calls',
    command: 'vidara publish',
  },
  {
    id: 'byse-publish',
    icon: PlayIcon,
    title: 'Publish Byse',
    sub: 'Push cached Byse status to live site — zero API calls',
    command: 'byse publish',
  },
  {
    id: 'subtitles-status',
    icon: ChatBubbleBottomCenterTextIcon,
    title: 'Subtitle Coverage',
    sub: 'Check multi-language subtitle tracks backed up to HF & Byse',
    command: 'subtitles status',
  },
  {
    id: 'subtitles-sync',
    icon: BoltIcon,
    title: 'Sync Subtitles',
    sub: 'Extract from Vidara, backup to HF bucket, and upload to Byse',
    command: 'subtitles sync',
  },
];

const GROUP_ORDER = ['Library', 'Vidara', 'Byse', 'Subtitles', 'Diagnostics', 'Trailers', 'Vidmoly'];

export default function Dashboard({
  status,
  onRefresh,
  onOpenIngest,
}: {
  status: StatusResponse | null;
  onRefresh: () => Promise<void>;
  onOpenIngest?: () => void;
}) {
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [after, setAfter] = useState(0);
  const [running, setRunning] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishMsg, setPublishMsg] = useState('');
  const [error, setError] = useState('');
  const [force, setForce] = useState(false);
  const [commands, setCommands] = useState<CommandSpec[]>([]);
  const [commandId, setCommandId] = useState('sync');
  const [args, setArgs] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<'tasks' | 'all'>(() => {
    const m = parseHash().params.mode;
    return m === 'all' ? 'all' : 'tasks';
  });

  const handleModeChange = (m: 'tasks' | 'all') => {
    setMode(m);
    disarm();
    updateUrlQueryParam('mode', m === 'tasks' ? null : m);
  };
  const [scenarioId, setScenarioId] = useState<string | null>(null);
  // Arm-to-confirm: destructive commands need a second tap within 5s.
  const [armed, setArmed] = useState(false);
  // One-time "how to use this panel" hint (dismissed → localStorage).
  const [showGuide, setShowGuide] = useState(
    () => localStorage.getItem('tb_admin_guide') !== '1'
  );
  const armedTimer = useRef<number | null>(null);
  const logEndRef = useRef<HTMLDivElement>(null);
  const [byse, setByse] = useState<VidmolySummary | null>(null);
  const [vidara, setVidara] = useState<VidmolySummary | null>(null);

  // Load the command catalog (every CLI command exposed by the server)
  useEffect(() => {
    api.commands().then(setCommands).catch(() => setCommands([]));
  }, []);

  // Vidara & Byse status strips — free to poll (served from local cache)
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      api.vidaraSummary().then((s) => { if (!cancelled) setVidara(s); }).catch(() => {});
      api.byseSummary().then((s) => { if (!cancelled) setByse(s); }).catch(() => {});
    };
    load();
    const t = window.setInterval(load, 30_000);
    return () => { cancelled = true; window.clearInterval(t); };
  }, []);

  useEffect(() => () => { if (armedTimer.current) window.clearTimeout(armedTimer.current); }, []);

  const selected = commands.find((c) => c.id === commandId);

  const grouped = useMemo(() => {
    const map = new Map<string, CommandSpec[]>();
    for (const c of commands) {
      const g = c.group || 'Other';
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(c);
    }
    return map;
  }, [commands]);

  // Known groups first, then any groups added in the future — so new catalog
  // commands always appear (auto-discovery, never silently hidden).
  const visibleGroups = useMemo(() => {
    const known = GROUP_ORDER.filter((g) => grouped.has(g));
    const leftovers = [...grouped.keys()].filter((g) => !GROUP_ORDER.includes(g));
    return [...known, ...leftovers];
  }, [grouped]);

  const appendLogs = useCallback(async (since: number) => {
    try {
      const res = await api.logs(since);
      if (res.lines.length) {
        setLogs((prev) => [...prev, ...res.lines].slice(-2000));
      }
      setAfter(res.next);
      return res.next;
    } catch {
      return since;
    }
  }, []);

  // Initial load of the log tail
  useEffect(() => {
    appendLogs(0);
  }, [appendLogs]);

  // Poll logs every 1.2s
  useEffect(() => {
    const t = setInterval(() => appendLogs(after), 1200);
    return () => clearInterval(t);
  }, [after, appendLogs]);

  // Auto-scroll
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  // Reset the local running flag once the status poll observes completion,
  // so the Run button never stays disabled if a run finishes silently.
  useEffect(() => {
    if (status?.sync?.running === false) setRunning(false);
  }, [status?.sync?.running]);

  /** Push the current manifest + overrides to the live site — no sync. */
  const republish = async () => {
    setPublishing(true);
    setPublishMsg('');
    try {
      await api.publish();
      setPublishMsg('✓ Manifest published — the live site is up to date (no sync needed)');
    } catch (e) {
      setPublishMsg(e instanceof ApiError ? `⚠ Publish failed: ${e.message}` : '⚠ Publish failed');
    } finally {
      setPublishing(false);
      setTimeout(() => setPublishMsg(''), 6000);
    }
  };

  const runCommand = async (
    id: string,
    opts: { force?: boolean; target?: string; file_code?: string; url?: string } = {}
  ) => {
    setError('');
    try {
      await api.run(id, opts);
      setRunning(true);
      // Let the status poll pick up running=true; also refresh soon
      setTimeout(onRefresh, 500);
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    }
  };

  const runSelected = () => {
    const spec = selected;
    if (!spec) return;
    const payload: { force?: boolean; target?: string; file_code?: string; url?: string } = {};
    if (spec.force) payload.force = force;
    for (const a of spec.args) {
      const val = (args[a.key] ?? '').trim();
      if (a.required && !val) {
        setError(`'${a.label}' is required`);
        return;
      }
      if (val) payload[a.key as 'target' | 'file_code' | 'url'] = val;
    }
    runCommand(commandId, payload);
  };

  /** Pick a command (from a scenario or the advanced list). */
  const pickCommand = (id: string, scnId: string | null = null) => {
    setCommandId(id);
    setScenarioId(scnId);
    setArgs({});
    setForce(false);
    setError('');
    disarm();
  };

  const disarm = () => {
    setArmed(false);
    if (armedTimer.current) window.clearTimeout(armedTimer.current);
    armedTimer.current = null;
  };

  const dismissGuide = () => {
    localStorage.setItem('tb_admin_guide', '1');
    setShowGuide(false);
  };

  /** Commands that need an extra confirmation tap. */
  const needsConfirm = (spec?: CommandSpec) =>
    !!spec?.confirm || (spec?.id === 'vidmoly sync' && force);

  const onRunTap = () => {
    if (needsConfirm(selected) && !armed) {
      setArmed(true);
      if (armedTimer.current) window.clearTimeout(armedTimer.current);
      armedTimer.current = window.setTimeout(disarm, 5000);
      return;
    }
    disarm();
    runSelected();
  };

  const clearLogs = () => {
    setLogs([]);
    setAfter(0);
  };

  const isRunning = status?.sync?.running ?? running;
  const manifest = status?.manifest;
  const lastResult = status?.sync?.last_ok;

  return (
    <div className="space-y-6">
      {/* Status cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard
          label="Library"
          value={
            manifest
              ? `${manifest.total_movies} film${manifest.total_movies === 1 ? '' : 's'}${
                  (manifest.total_shows ?? 0) > 0
                    ? ` · ${manifest.total_shows} show${(manifest.total_shows ?? 0) === 1 ? '' : 's'}`
                    : ''
                }`
              : '—'
          }
          sub={
            manifest
              ? `${formatBytes(manifest.total_size)}${
                  (manifest.total_episodes ?? 0) > 0 ? ` · ${manifest.total_episodes} eps` : ''
                }`
              : 'run a sync'
          }
        />
        <StatCard label="Last sync" value={manifest ? timeAgo(manifest.generated_at) : 'never'} sub={manifest ? new Date(manifest.generated_at).toLocaleTimeString() : ''} />
        <StatCard
          label="Environment"
          value={status?.hf_token_set ? 'Connected' : 'Missing'}
          sub={`${status?.hf_bucket ?? ''}${status?.tmdb_configured ? ' · TMDb configured' : ' · TMDb missing'}`}
          tone={status?.hf_token_set ? 'ok' : 'warn'}
        />
        <StatCard
          label="Overrides"
          value={String(status?.overrides_count ?? 0)}
          sub={status?.ffprobe_present ? 'ffprobe ready' : 'ffprobe missing'}
        />
      </div>

      {/* Cloud Automation & Ingest Quick Banner */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-accent/30 bg-accent/5 p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/20 text-accent-light">
            <CloudDownloadIcon className="h-5 w-5" />
          </div>
          <div>
            <h4 className="text-sm font-semibold text-warm">Remote Media Ingest (GitHub Actions)</h4>
            <p className="text-xs text-warm-subtle">
              Download direct movie links or season archive ZIPs with aria2c directly to Hugging Face storage using free cloud runners.
            </p>
          </div>
        </div>
        <button
          onClick={() => onOpenIngest?.()}
          className="flex items-center gap-2 rounded-xl bg-accent px-4 py-2 text-xs font-bold text-stone-950 shadow-md shadow-accent/20 transition-all hover:bg-accent-light active:scale-95 shrink-0"
        >
          <PlayIcon className="h-3.5 w-3.5" />
          <span>Launch Ingest Runner</span>
        </button>
      </div>

      {/* Controls — interactive command runner */}
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="card overflow-hidden"
      >
        {/* Header + mode tabs */}
        <div className="flex flex-wrap items-center gap-3 border-b border-warm-faint px-5 py-4">
          <div>
            <h3 className="font-display text-lg text-warm">Run a command</h3>
            <p className="text-xs text-warm-subtle">
              {mode === 'tasks'
                ? 'Pick what you want to happen — we\'ll choose the right command.'
                : 'Every CLI feature, with plain-language explanations.'}
            </p>
          </div>
          {publishMsg && (
            <span
              className={`rounded-full border px-3 py-1.5 text-xs ${
                publishMsg.startsWith('✓')
                  ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-red-400/30 bg-red-500/10 text-red-300'
              }`}
            >
              {publishMsg}
            </span>
          )}
          <button
            className="btn-ghost shrink-0 flex items-center gap-1.5"
            disabled={publishing}
            onClick={republish}
            title="Push the current manifest + metadata edits to the live site immediately — no sync needed"
          >
            <ArrowPathIcon className={`h-3.5 w-3.5 ${publishing ? 'animate-spin' : ''}`} />
            <span>{publishing ? 'Publishing…' : 'Republish site'}</span>
          </button>
          <div className="ml-auto flex rounded-xl border border-warm-faint bg-black/30 p-1">
            {(['tasks', 'all'] as const).map((m) => (
              <button
                key={m}
                onClick={() => handleModeChange(m)}
                className={`flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-sm font-semibold transition-colors ${
                  mode === m ? 'bg-accent/20 text-accent-light' : 'text-warm-subtle hover:text-warm'
                }`}
              >
                {m === 'tasks' && <SparklesIcon className="h-3.5 w-3.5" />}
                <span>{m === 'tasks' ? 'What do you want to do?' : 'All commands'}</span>
              </button>
            ))}
          </div>
        </div>

        {/* ---------- Vidara status strip ---------- */}
        {vidara && (
          <div className="border-b border-warm-faint bg-sky-950/10 px-5 py-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <span className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-widest text-sky-400">
                <BoltIcon className="h-3.5 w-3.5" />
                <span>Vidara (vidara.to)</span>
              </span>
              <span className="text-xs text-warm">
                <b className="text-emerald-300">{vidara.ready}</b>
                <span className="text-warm-subtle"> ready</span>
              </span>
              {vidara.uploading > 0 && (
                <span className="text-xs text-warm">
                  <b className="text-cyan-300/90">{vidara.uploading}</b>
                  <span className="text-warm-subtle"> uploading</span>
                </span>
              )}
              {vidara.processing > 0 && (
                <span className="text-xs text-warm">
                  <b className="text-yellow-300/90">{vidara.processing}</b>
                  <span className="text-warm-subtle"> processing</span>
                </span>
              )}
              {vidara.failed > 0 && (
                <span className="text-xs text-warm">
                  <b className="text-red-400/90">{vidara.failed}</b>
                  <span className="text-warm-subtle"> failed</span>
                </span>
              )}
              <span className="text-xs text-warm-subtle">
                {vidara.total} slots · {formatBytes(vidara.storage_used || 0)} used · max 15 GB
              </span>
              <button
                onClick={() => {
                  pickCommand('vidara publish', 'vidara-publish');
                  runCommand('vidara publish');
                }}
                className="ml-auto flex items-center gap-1.5 rounded-lg border border-sky-400/30 bg-sky-500/10 px-3 py-1.5 text-xs font-semibold text-sky-300 transition-colors hover:bg-sky-500/20"
                title="Re-push cached Vidara status to live site — zero API calls"
              >
                <SignalIcon className="h-3.5 w-3.5" />
                <span>Republish Vidara</span>
              </button>
            </div>
          </div>
        )}

        {/* ---------- Byse status strip ---------- */}
        {byse && (
          <div className="border-b border-warm-faint bg-emerald-950/10 px-5 py-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <span className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-widest text-emerald-400">
                <FilmIcon className="h-3.5 w-3.5" />
                <span>Byse (bysefujedu.com)</span>
              </span>
              <span className="text-xs text-warm">
                <b className="text-emerald-300">{byse.ready}</b>
                <span className="text-warm-subtle"> ready</span>
              </span>
              {byse.uploading > 0 && (
                <span className="text-xs text-warm">
                  <b className="text-cyan-300/90">{byse.uploading}</b>
                  <span className="text-warm-subtle"> uploading</span>
                </span>
              )}
              {byse.processing > 0 && (
                <span className="text-xs text-warm">
                  <b className="text-yellow-300/90">{byse.processing}</b>
                  <span className="text-warm-subtle"> processing</span>
                </span>
              )}
              {byse.failed > 0 && (
                <span className="text-xs text-warm">
                  <b className="text-red-400/90">{byse.failed}</b>
                  <span className="text-warm-subtle"> failed</span>
                </span>
              )}
              <span className="text-xs text-warm-subtle">
                {byse.total} slots · {formatBytes(byse.storage_used || 0)} used · max 15 GB
              </span>
              {byse.quota_remaining !== undefined && byse.quota_remaining !== null && (
                <span className="text-xs text-warm-subtle">
                  API left today:{' '}
                  <b className={byse.quota_exhausted ? 'text-red-400' : 'text-emerald-300'}>
                    {byse.quota_remaining}
                  </b>
                  {byse.quota_date ? ` (${byse.quota_date})` : ''}
                </span>
              )}
              <button
                onClick={() => {
                  pickCommand('byse publish', 'byse-publish');
                  runCommand('byse publish');
                }}
                className="ml-auto flex items-center gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-500/20"
                title="Re-push cached Byse status to live site — zero API calls"
              >
                <PlayIcon className="h-3.5 w-3.5" />
                <span>Republish Byse</span>
              </button>
            </div>
          </div>
        )}

        {showGuide && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-warm-faint bg-accent/[0.04] px-5 py-2.5 text-[12.5px] text-warm/85">
            <span className="text-[10px] font-bold uppercase tracking-widest text-accent-light">
              How to run anything
            </span>
            <span>
              1<span className="text-accent/70"> ·</span> <b>Pick</b> a task below
            </span>
            <span>
              2<span className="text-accent/70"> ·</span> <b>Review</b> what it does &amp; costs
            </span>
            <span>
              3<span className="text-accent/70"> ·</span> <b>Run</b> &amp; watch the console live
            </span>
            <button
              onClick={dismissGuide}
              className="ml-auto flex items-center gap-1 text-[11px] text-warm-subtle transition-colors hover:text-warm"
            >
              <span>Dismiss</span>
              <XMarkIcon className="h-3 w-3" />
            </button>
          </div>
        )}

        <div className="p-5">
          {commands.length === 0 ? (
            <p className="py-6 text-center text-sm text-warm-subtle">
              Command catalog not loaded — try refreshing.
            </p>
          ) : mode === 'tasks' ? (
            /* ---------- Scenario grid ---------- */
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {SCENARIOS.map((s, i) => {
                const active = scenarioId === s.id && s.command === commandId;
                return (
                  <motion.button
                    key={s.id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.3, delay: Math.min(i * 0.04, 0.3) }}
                    onClick={() => {
                      if (s.id === 'remote-ingest') {
                        onOpenIngest?.();
                        return;
                      }
                      pickCommand(s.command, s.id);
                    }}
                    className={`group rounded-2xl border p-4 text-left transition-all duration-200 ${
                      active
                        ? 'border-accent/60 bg-accent/10 shadow-[0_0_24px_rgba(200,148,92,0.12)]'
                        : 'border-warm-faint bg-white/[0.03] hover:-translate-y-0.5 hover:border-accent/40 hover:bg-white/[0.06]'
                    }`}
                  >
                    <div
                      className={`flex h-9 w-9 items-center justify-center rounded-xl transition-all duration-200 ${
                        active
                          ? 'scale-110 bg-accent/25 text-accent-light'
                          : 'bg-white/[0.05] text-warm group-hover:scale-110 group-hover:text-accent-light'
                      }`}
                    >
                      <s.icon className="h-5 w-5" />
                    </div>
                    <span className={`mt-2.5 block text-sm font-semibold ${active ? 'text-accent-light' : 'text-warm'}`}>
                      {s.title}
                    </span>
                    <span className="mt-1 block text-[11px] leading-snug text-warm-subtle">
                      {s.sub}
                    </span>
                    <span
                      className={`mt-1.5 block font-mono text-[10px] ${
                        active ? 'text-accent/70' : 'text-warm-subtle/50'
                      }`}
                    >
                      ▶ tenbit {s.command}
                    </span>
                  </motion.button>
                );
              })}
            </div>
          ) : (
            /* ---------- All commands, grouped ---------- */
            <div className="grid gap-5 md:grid-cols-2">
              {visibleGroups.map((g) => (
                <div key={g}>
                  <p className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-accent/70">
                    {g}
                  </p>
                  <div className="space-y-1.5">
                    {grouped.get(g)!.map((c) => {
                      const active = c.id === commandId;
                      return (
                        <button
                          key={c.id}
                          onClick={() => pickCommand(c.id)}
                          className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${
                            active
                              ? 'border-accent/50 bg-accent/10'
                              : 'border-warm-faint bg-white/[0.02] hover:border-accent/30 hover:bg-white/[0.05]'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                              active ? 'bg-accent' : 'bg-warm-subtle/40'
                            }`}
                          />
                          <span className="min-w-0">
                            <span className={`block text-sm font-semibold ${active ? 'text-accent-light' : 'text-warm'}`}>
                              {c.label}
                            </span>
                            <span className="block truncate text-[11px] text-warm-subtle">
                              {c.description}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* ---------- Selected command explainer + controls ---------- */}
          {selected && (
            <motion.div
              key={commandId}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25 }}
              className="mt-5 rounded-2xl border border-warm-faint bg-black/25 p-5"
            >
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full border border-accent/30 bg-accent/10 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-widest text-accent-light">
                      {selected.group}
                    </span>
                    <span className="rounded-lg border border-warm-faint bg-white/[0.04] px-2 py-0.5 font-mono text-[10px] text-warm-subtle">
                      ▶ tenbit {selected.id}
                    </span>
                  </div>
                  <h4 className="mt-2 font-display text-xl text-warm">{selected.label}</h4>
                  <p className="mt-1 text-sm text-warm/80">{selected.description}</p>
                </div>

                <div className="w-full rounded-xl border border-accent/20 bg-accent/[0.06] px-4 py-3 text-[13px] leading-relaxed text-warm/90 sm:w-auto sm:max-w-[340px]">
                  <span className="inline-flex items-center gap-1 font-semibold text-accent-light">
                    <CurrencyDollarIcon className="h-4 w-4" />
                    <span>Cost:</span>
                  </span>{' '}
                  {selected.cost}
                </div>
              </div>

              {/* Explainer rows */}
              <div className="mt-4 grid gap-3 md:grid-cols-2">
                <div className="rounded-xl border border-warm-faint bg-white/[0.03] p-4">
                  <p className="text-[10px] font-semibold uppercase tracking-widest text-accent/70">When to use</p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-warm/85">{selected.why}</p>
                </div>
                <div className="rounded-xl border border-warm-faint bg-white/[0.03] p-4">
                  <p className="text-[10px] font-semibold uppercase tracking-widest text-accent/70">What it does</p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-warm/85">{selected.effects}</p>
                </div>
              </div>

              {/* Args + force + run */}
              <div className="mt-4 flex flex-wrap items-end gap-3">
                {selected.args.map((a) => (
                  <div key={a.key} className="min-w-[200px] flex-1 sm:flex-none">
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">
                      {a.label} {a.required && <span className="text-accent">*</span>}
                    </label>
                    <input
                      className="input w-full sm:w-[260px]"
                      placeholder={a.placeholder}
                      value={args[a.key] ?? ''}
                      onChange={(e) => setArgs((p) => ({ ...p, [a.key]: e.target.value }))}
                      onKeyDown={(e) => e.key === 'Enter' && onRunTap()}
                    />
                  </div>
                ))}

                {selected.force && (
                  <label
                    className={`flex cursor-pointer items-center gap-2 pb-2.5 text-sm transition-colors ${
                      force ? 'text-accent-light' : 'text-warm-subtle'
                    }`}
                    title="Bypasses caches/cooldowns and spends more vidmoly API requests"
                  >
                    <input
                      type="checkbox"
                      checked={force}
                      onChange={(e) => { setForce(e.target.checked); disarm(); }}
                      className="h-4 w-4 accent-[#c8945c]"
                    />
                    Force (bypass caches)
                  </label>
                )}

                <button
                  className={`rounded-xl px-5 py-2.5 text-sm font-semibold transition-all ${
                    armed
                      ? 'bg-red-500/90 text-white hover:bg-red-400'
                      : 'bg-accent text-[#1a1209] shadow-[0_4px_20px_rgba(200,148,92,0.25)] hover:bg-accent-light hover:shadow-[0_6px_28px_rgba(200,148,92,0.35)]'
                  } disabled:cursor-not-allowed disabled:opacity-40`}
                  disabled={isRunning}
                  onClick={onRunTap}
                >
                  {isRunning
                    ? 'Running…'
                    : armed
                      ? '⚠ Tap again to confirm'
                      : `▶ Run ${selected.label}`}
                </button>
                {armed && (
                  <span className="pb-2 text-xs text-red-300">
                    {selected.confirm
                      ? 'This is destructive and irreversible — make sure you know what you\'re doing.'
                      : 'Force mode spends vidmoly API requests (50/day).'}{' '}
                    Confirmation expires in 5s.
                  </span>
                )}
              </div>

              {error && (
                <p className="mt-3 rounded-xl border border-red-400/20 bg-red-500/10 px-4 py-2 text-sm text-red-300">
                  {error}
                </p>
              )}
            </motion.div>
          )}
        </div>
      </motion.div>

      {/* Live log console */}
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.05 }}
        className="card overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-warm-faint px-5 py-3">
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 rounded-full ${isRunning ? 'animate-pulse bg-accent' : 'bg-emerald-400/70'}`} />
            <span className="text-xs font-semibold uppercase tracking-widest text-warm-subtle">
              {isRunning
                ? `Live — ${status?.sync?.command ?? 'running'}`
                : lastResult === null || lastResult === undefined
                  ? 'Console'
                  : (
                    <span className="inline-flex items-center gap-1.5">
                      {lastResult ? (
                        <>
                          <CheckCircleIcon className="h-3.5 w-3.5 text-emerald-400" />
                          <span>Last run finished OK</span>
                        </>
                      ) : (
                        <>
                          <XCircleIcon className="h-3.5 w-3.5 text-red-400" />
                          <span>Last run finished with errors</span>
                        </>
                      )}
                    </span>
                  )}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <span className="font-mono text-[11px] text-warm-subtle">{logs.length} lines</span>
            <button className="btn-ghost !px-2.5 !py-1 !text-xs" onClick={clearLogs}>
              Clear
            </button>
          </div>
        </div>
        <div className="h-[420px] overflow-y-auto bg-black/40 p-4 font-mono text-[12.5px] leading-relaxed">
          {logs.length === 0 && (
            <p className="text-warm-subtle italic">Waiting for output…</p>
          )}
          {logs.map((l) => (
            <div key={l.seq} className="flex gap-3 py-px">
              <span className="shrink-0 text-warm-subtle/60">{l.seq}</span>
              <span className="shrink-0 text-accent/50">{l.ts.slice(11, 19)}</span>
              <span
                className={
                  l.text.startsWith('✗') || l.text.startsWith('[ERROR]') || l.text.startsWith('[FAIL]')
                    ? 'text-red-300'
                    : l.text.startsWith('✓') || l.text.startsWith('[OK]') || l.text.startsWith('[SUCCESS]')
                      ? 'text-emerald-300'
                      : l.text.startsWith('~') || l.text.startsWith('⚠') || l.text.startsWith('[WARN]')
                        ? 'text-yellow-300/80'
                        : 'text-warm/85'
                }
              >
                {l.text}
              </span>
            </div>
          ))}
          <div ref={logEndRef} />
        </div>
      </motion.div>
    </div>
  );
}

function StatCard({
  label,
  value,
  sub,
  tone = 'ok',
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: 'ok' | 'warn';
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="card p-5"
    >
      <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">{label}</p>
      <p className={`mt-2 font-display text-2xl ${tone === 'warn' ? 'text-yellow-300/90' : 'text-warm'}`}>
        {value}
      </p>
      {sub && <p className="mt-1 truncate text-xs text-warm-subtle">{sub}</p>}
    </motion.div>
  );
}
