import { useEffect, useState, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api } from '../api';
import type {
  IngestProgressResponse,
  WorkflowJob,
  WorkflowJobStep,
  WorkflowRunItem,
} from '../types';
import { timeAgo } from '../lib/format';
import {
  CloudDownloadIcon,
  CheckCircleIcon,
  XCircleIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  PlayIcon,
  BoltIcon,
} from './Icons';

interface IngestProgressViewProps {
  onOpenNewIngest?: () => void;
  compact?: boolean;
}

export default function IngestProgressView({
  onOpenNewIngest,
  compact = false,
}: IngestProgressViewProps) {
  const [data, setData] = useState<IngestProgressResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [elapsed, setElapsed] = useState<number>(0);
  const [showConsole, setShowConsole] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [canceling, setCanceling] = useState(false);
  const [armCancel, setArmCancel] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<number | null>(null);
  const [expandedRunJob, setExpandedRunJob] = useState<WorkflowJob | null>(null);
  const [loadingExpanded, setLoadingExpanded] = useState(false);

  const consoleEndRef = useRef<HTMLDivElement>(null);
  const armCancelTimer = useRef<number | null>(null);

  const fetchProgress = useCallback(async (isInitial = false) => {
    if (isInitial) setLoading(true);
    try {
      const res = await api.getIngestProgress();
      if (res.ok) {
        setData(res);
      }
    } catch {
      /* ignore */
    } finally {
      if (isInitial) setLoading(false);
    }
  }, []);

  // Poll progress: every 2.5s when run is active, every 12s when idle
  useEffect(() => {
    fetchProgress(true);
    const intervalTime = data?.has_active_run ? 2500 : 12000;
    const interval = setInterval(() => {
      fetchProgress(false);
    }, intervalTime);
    return () => clearInterval(interval);
  }, [fetchProgress, data?.has_active_run]);

  // Live timer ticking every second while a run is active
  useEffect(() => {
    const startedAtStr = data?.latest_run?.run_started_at || data?.latest_run?.created_at;
    if (data?.has_active_run && startedAtStr) {
      const startMs = Date.parse(startedAtStr);
      const updateClock = () => {
        const diff = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        setElapsed(diff);
      };
      updateClock();
      const clockInterval = setInterval(updateClock, 1000);
      return () => clearInterval(clockInterval);
    } else if (startedAtStr && data?.latest_run?.updated_at) {
      const diff = Math.max(
        0,
        Math.floor((Date.parse(data.latest_run.updated_at) - Date.parse(startedAtStr)) / 1000)
      );
      setElapsed(diff);
    }
  }, [data?.has_active_run, data?.latest_run?.run_started_at, data?.latest_run?.created_at, data?.latest_run?.updated_at]);

  // Auto-scroll console
  useEffect(() => {
    if (autoScroll && showConsole) {
      consoleEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [data?.live_runner?.recent_logs, autoScroll, showConsole]);

  const handleCancelRun = async () => {
    if (!data?.latest_run?.id) return;
    if (!armCancel) {
      setArmCancel(true);
      if (armCancelTimer.current) window.clearTimeout(armCancelTimer.current);
      armCancelTimer.current = window.setTimeout(() => setArmCancel(false), 4500);
      return;
    }
    setArmCancel(false);
    setCanceling(true);
    setStatusMsg(null);
    try {
      const res = await api.cancelWorkflowRun(data.latest_run.id);
      if (res.ok) {
        setStatusMsg({ text: 'Cancellation request sent to GitHub Actions.' });
        setTimeout(() => fetchProgress(false), 1500);
      } else {
        setStatusMsg({ text: res.message || 'Failed to cancel run', error: true });
      }
    } catch (e: any) {
      setStatusMsg({ text: e.message || 'Error communicating with server', error: true });
    } finally {
      setCanceling(false);
    }
  };

  const handleExpandPastRun = async (run: WorkflowRunItem) => {
    if (expandedRunId === run.id) {
      setExpandedRunId(null);
      setExpandedRunJob(null);
      return;
    }
    setExpandedRunId(run.id);
    setLoadingExpanded(true);
    try {
      const res = await api.getRunJobs(run.id);
      if (res.ok && res.jobs.length > 0) {
        setExpandedRunJob(res.jobs[0]);
      } else {
        setExpandedRunJob(null);
      }
    } catch {
      setExpandedRunJob(null);
    } finally {
      setLoadingExpanded(false);
    }
  };

  const formatSecs = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m < 60) return `${m}m ${s < 10 ? '0' : ''}${s}s`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${remM < 10 ? '0' : ''}${remM}m`;
  };

  const activeRun = data?.latest_run;
  const activeJob = data?.active_job;
  const liveRunner = data?.live_runner;
  const isRunning = data?.has_active_run;
  const steps: WorkflowJobStep[] = activeJob?.steps || [];

  return (
    <div className="space-y-6">
      {/* Top Header / Quick Status */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h3 className="font-display text-base font-semibold text-warm">
              Ingest Pipeline Monitor
            </h3>
            {isRunning ? (
              <span className="flex items-center gap-1.5 rounded-full border border-accent/40 bg-accent/15 px-3 py-0.5 text-[11px] font-semibold text-accent-light shadow-sm shadow-accent/10">
                <span className="h-2 w-2 rounded-full bg-accent animate-ping" />
                <span>Running on Cloud Runner</span>
              </span>
            ) : activeRun?.conclusion === 'success' ? (
              <span className="flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-0.5 text-[11px] font-semibold text-emerald-400">
                <CheckCircleIcon className="h-3.5 w-3.5" />
                <span>Idle · Last Run Succeeded</span>
              </span>
            ) : activeRun?.conclusion === 'failure' ? (
              <span className="flex items-center gap-1.5 rounded-full border border-red-500/30 bg-red-500/10 px-3 py-0.5 text-[11px] font-semibold text-red-400">
                <XCircleIcon className="h-3.5 w-3.5" />
                <span>Idle · Last Run Failed</span>
              </span>
            ) : (
              <span className="text-xs text-warm-subtle">GitHub Actions Automation</span>
            )}
          </div>
          <p className="text-xs text-warm-subtle mt-0.5">
            Real-time pipeline tracking, step status, transfer speed, and live runner logs
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => fetchProgress(true)}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-xl border border-warm-faint bg-white/[0.03] px-3 py-1.5 text-xs text-warm-subtle hover:text-warm hover:border-warm transition-colors"
            title="Refresh status"
          >
            <ArrowPathIcon className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          {onOpenNewIngest && (
            <button
              type="button"
              onClick={onOpenNewIngest}
              className="flex items-center gap-1.5 rounded-xl bg-accent px-4 py-1.5 text-xs font-semibold text-surface-600 hover:bg-accent-light transition-all shadow-md shadow-accent/20 active:scale-95"
            >
              <PlayIcon className="h-3.5 w-3.5" />
              <span>New Ingest</span>
            </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <div
          className={`flex items-center gap-2 rounded-xl border p-3 text-xs ${
            statusMsg.error
              ? 'border-red-400/30 bg-red-500/10 text-red-300'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          {statusMsg.error ? (
            <XCircleIcon className="h-4 w-4 shrink-0 text-red-400" />
          ) : (
            <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-400" />
          )}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {/* Main Active / Latest Run Hero Card */}
      {activeRun ? (
        <div className="overflow-hidden rounded-3xl border border-warm-faint bg-surface-500 shadow-xl">
          {/* Hero Banner Header */}
          <div className="border-b border-warm-faint bg-surface-400/50 p-5 md:p-6">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <div className="space-y-1">
                <div className="flex items-center gap-3">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border ${
                      isRunning
                        ? 'bg-accent/20 border-accent/40 text-accent-light'
                        : activeRun.conclusion === 'success'
                        ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-400'
                        : 'bg-red-500/20 border-red-500/40 text-red-400'
                    }`}
                  >
                    {isRunning ? (
                      <BoltIcon className="h-5 w-5 animate-pulse" />
                    ) : activeRun.conclusion === 'success' ? (
                      <CheckCircleIcon className="h-5 w-5" />
                    ) : (
                      <XCircleIcon className="h-5 w-5" />
                    )}
                  </div>
                  <div>
                    <h4 className="text-sm font-semibold text-warm flex items-center gap-2">
                      <span>{activeRun.display_title || activeRun.name}</span>
                      <span className="rounded-md bg-white/[0.06] border border-white/10 px-2 py-0.5 font-mono text-[10px] text-warm-subtle">
                        #{activeRun.id}
                      </span>
                    </h4>
                    <p className="text-xs text-warm-subtle">
                      Started {timeAgo(activeRun.run_started_at || activeRun.created_at)}
                      {activeRun.actor ? ` by ${activeRun.actor.login}` : ''}
                    </p>
                  </div>
                </div>
              </div>

              {/* Live Timer and Quick Actions */}
              <div className="flex flex-wrap items-center gap-3">
                <div className="rounded-2xl border border-white/[0.06] bg-black/40 px-4 py-2 text-right">
                  <span className="block text-[10px] font-semibold uppercase tracking-wider text-warm-subtle">
                    {isRunning ? 'Elapsed Time' : 'Total Duration'}
                  </span>
                  <span className="font-mono text-sm font-bold text-accent-light">
                    {formatSecs(elapsed)}
                  </span>
                </div>

                {isRunning && (
                  <button
                    type="button"
                    onClick={handleCancelRun}
                    disabled={canceling}
                    className={`rounded-2xl border px-3.5 py-2 text-xs font-semibold transition-all ${
                      armCancel
                        ? 'border-red-500 bg-red-600 text-white animate-pulse shadow-lg shadow-red-600/30'
                        : 'border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20'
                    }`}
                    title="Cancel active execution"
                  >
                    {canceling
                      ? 'Cancelling…'
                      : armCancel
                      ? 'Confirm Cancel?'
                      : 'Cancel Run'}
                  </button>
                )}

                <a
                  href={activeRun.html_url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1.5 rounded-2xl border border-warm-faint bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-warm hover:border-accent/40 hover:text-accent-light transition-colors"
                >
                  <span>GitHub Logs</span>
                  <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" />
                </a>
              </div>
            </div>

            {/* Live Progress Metrics Bar (When runner is actively transferring) */}
            {isRunning && liveRunner && (
              <div className="mt-5 rounded-2xl border border-accent/30 bg-accent/10 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="inline-block h-2 w-2 rounded-full bg-accent animate-ping" />
                    <span className="font-semibold text-accent-light uppercase tracking-wider text-[11px]">
                      {liveRunner.phase || 'Ingesting'}
                    </span>
                    {liveRunner.target_folder && (
                      <span className="font-mono text-[11px] text-warm truncate max-w-xs">
                        → {liveRunner.target_folder}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 font-mono text-xs">
                    {liveRunner.speed && (
                      <span className="text-emerald-400 font-bold">
                        ⚡ {liveRunner.speed}
                      </span>
                    )}
                    {liveRunner.eta && (
                      <span className="text-warm-subtle">
                        ETA: {liveRunner.eta}
                      </span>
                    )}
                  </div>
                </div>

                {/* Progress bar */}
                {liveRunner.percent !== undefined && liveRunner.percent > 0 && (
                  <div className="space-y-1">
                    <div className="h-2 w-full overflow-hidden rounded-full bg-black/40 border border-white/10">
                      <motion.div
                        className="h-full bg-gradient-to-r from-accent to-accent-light"
                        initial={{ width: 0 }}
                        animate={{ width: `${Math.min(100, Math.max(0, liveRunner.percent))}%` }}
                        transition={{ duration: 0.4 }}
                      />
                    </div>
                    <div className="flex justify-between text-[10px] text-warm-subtle font-mono">
                      <span>{liveRunner.detail || liveRunner.current_file || ''}</span>
                      <span>{liveRunner.percent.toFixed(1)}%</span>
                    </div>
                  </div>
                )}

                {/* Quick Info Detail */}
                {liveRunner.detail && (!liveRunner.percent || liveRunner.percent === 0) && (
                  <p className="text-xs font-mono text-warm-subtle truncate">
                    {liveRunner.detail}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Workflow Steps Pipeline Visualizer */}
          <div className="p-5 md:p-6 space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                Execution Pipeline Steps
              </span>
              <span className="text-[11px] font-mono text-warm-subtle">
                {steps.filter((s) => s.status === 'completed').length} / {steps.length || 7} completed
              </span>
            </div>

            {steps.length === 0 ? (
              <div className="flex items-center gap-3 rounded-2xl border border-white/[0.04] bg-white/[0.01] p-4 text-xs text-warm-subtle">
                <span className="h-3 w-3 animate-spin rounded-full border border-accent border-t-transparent" />
                <span>Initializing workflow runner container…</span>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {steps
                  .filter((s) => !s.name.startsWith('Post ') && s.name !== 'Complete job')
                  .map((step, idx) => {
                    const isStepRunning = step.status === 'in_progress';
                    const isStepSuccess = step.conclusion === 'success';
                    const isStepFailed = step.conclusion === 'failure';

                    let durationStr = '';
                    if (step.started_at && step.completed_at) {
                      const durSec = Math.max(
                        0,
                        Math.round((Date.parse(step.completed_at) - Date.parse(step.started_at)) / 1000)
                      );
                      durationStr = `${durSec}s`;
                    } else if (step.started_at && isStepRunning) {
                      durationStr = 'active';
                    }

                    return (
                      <div
                        key={step.number || idx}
                        className={`flex items-center justify-between rounded-xl border p-3 transition-colors ${
                          isStepRunning
                            ? 'border-accent/40 bg-accent/10 shadow-sm shadow-accent/10'
                            : isStepSuccess
                            ? 'border-emerald-500/20 bg-emerald-500/[0.03]'
                            : isStepFailed
                            ? 'border-red-500/30 bg-red-500/[0.05]'
                            : 'border-white/[0.05] bg-black/20 opacity-60'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          {isStepRunning ? (
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" />
                            </span>
                          ) : isStepSuccess ? (
                            <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-400" />
                          ) : isStepFailed ? (
                            <XCircleIcon className="h-4 w-4 shrink-0 text-red-400" />
                          ) : (
                            <span className="h-4 w-4 shrink-0 rounded-full border border-white/20 flex items-center justify-center text-[9px] text-warm-subtle">
                              {idx + 1}
                            </span>
                          )}
                          <span className="text-xs font-medium text-warm truncate">
                            {step.name}
                          </span>
                        </div>

                        {durationStr && (
                          <span
                            className={`shrink-0 font-mono text-[10px] ml-2 ${
                              isStepRunning
                                ? 'text-accent-light font-bold animate-pulse'
                                : 'text-warm-subtle'
                            }`}
                          >
                            {durationStr}
                          </span>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}

            {/* Live Runner Console Output */}
            {liveRunner?.recent_logs && liveRunner.recent_logs.length > 0 && (
              <div className="pt-2">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                      Live Runner Console
                    </span>
                    <span className="rounded-md bg-accent/15 border border-accent/20 px-2 py-0.5 text-[10px] font-mono text-accent-light">
                      live tail
                    </span>
                  </div>
                  <div className="flex items-center gap-4 text-xs text-warm-subtle">
                    <label className="flex items-center gap-1.5 cursor-pointer hover:text-warm">
                      <input
                        type="checkbox"
                        checked={autoScroll}
                        onChange={(e) => setAutoScroll(e.target.checked)}
                        className="rounded border-warm-faint bg-surface-400 text-accent focus:ring-accent"
                      />
                      <span>Auto-scroll</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowConsole(!showConsole)}
                      className="hover:text-warm transition-colors"
                    >
                      {showConsole ? 'Collapse' : 'Expand'}
                    </button>
                  </div>
                </div>

                {showConsole && (
                  <div className="relative rounded-2xl border border-white/10 bg-black/80 p-4 font-mono text-xs max-h-72 overflow-y-auto space-y-1 shadow-inner">
                    {liveRunner.recent_logs.map((line, lIdx) => {
                      let colorClass = 'text-stone-300';
                      if (line.includes('[OK]')) colorClass = 'text-emerald-400';
                      else if (line.includes('[DOWNLOAD]')) colorClass = 'text-cyan-400';
                      else if (line.includes('[UPLOAD]')) colorClass = 'text-purple-300 font-semibold';
                      else if (line.includes('[UNPACK]') || line.includes('[STREAM]'))
                        colorClass = 'text-amber-300';
                      else if (line.includes('[SUB]')) colorClass = 'text-sky-300';
                      else if (line.includes('[WARN]')) colorClass = 'text-yellow-400';
                      else if (line.includes('[ERROR]') || line.includes('[FAIL]'))
                        colorClass = 'text-red-400 font-bold';
                      else if (line.startsWith('=')) colorClass = 'text-accent-light font-bold';

                      return (
                        <div key={lIdx} className={`leading-relaxed break-all ${colorClass}`}>
                          {line}
                        </div>
                      );
                    })}
                    <div ref={consoleEndRef} />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-3xl border border-warm-faint bg-surface-500/40 p-8 text-center space-y-3">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-white/[0.04] text-warm-subtle">
            <CloudDownloadIcon className="h-6 w-6" />
          </div>
          <p className="text-sm font-medium text-warm">No Ingest Pipeline Runs Found</p>
          <p className="text-xs text-warm-subtle max-w-sm mx-auto">
            Dispatch a high-speed remote download via GitHub Actions to watch live streaming extraction and Hugging Face uploads here.
          </p>
          {onOpenNewIngest && (
            <button
              type="button"
              onClick={onOpenNewIngest}
              className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-surface-600 hover:bg-accent-light transition-all shadow-md shadow-accent/20"
            >
              <PlayIcon className="h-3.5 w-3.5" />
              <span>Launch First Ingest</span>
            </button>
          )}
        </div>
      )}

      {/* Recent Runs History Section */}
      {!compact && data?.recent_runs && data.recent_runs.length > 0 && (
        <div className="space-y-3 pt-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-warm-subtle">
              Recent Ingest Runs History
            </span>
            <span className="text-[11px] text-warm-subtle font-mono">
              {data.recent_runs.length} runs recorded
            </span>
          </div>

          <div className="space-y-2">
            {data.recent_runs.map((run) => {
              const isRunActive = run.status === 'in_progress' || run.status === 'queued';
              const isRunSuccess = run.conclusion === 'success';
              const isRunFailed = run.conclusion === 'failure';
              const isExpanded = expandedRunId === run.id;

              return (
                <div
                  key={run.id}
                  className="rounded-2xl border border-warm-faint bg-surface-500/60 overflow-hidden transition-colors hover:border-warm"
                >
                  <div className="flex items-center justify-between p-4">
                    <div className="flex items-center gap-3 min-w-0">
                      {isRunActive ? (
                        <span className="inline-block h-3 w-3 rounded-full bg-accent animate-pulse shrink-0" />
                      ) : isRunSuccess ? (
                        <CheckCircleIcon className="h-5 w-5 text-emerald-400 shrink-0" />
                      ) : isRunFailed ? (
                        <XCircleIcon className="h-5 w-5 text-red-400 shrink-0" />
                      ) : (
                        <span className="text-warm-subtle shrink-0 font-mono text-xs">—</span>
                      )}

                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-warm truncate">
                          {run.display_title || `Run #${run.id}`}
                        </p>
                        <p className="text-[10px] text-warm-subtle font-mono mt-0.5">
                          #{run.id} · {timeAgo(run.created_at)} · {run.status}{' '}
                          {run.conclusion ? `(${run.conclusion})` : ''}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleExpandPastRun(run)}
                        className="rounded-xl border border-warm-faint bg-white/[0.02] px-3 py-1.5 text-xs text-warm-subtle hover:text-warm hover:border-accent/40 transition-colors"
                      >
                        {isExpanded ? 'Hide Steps' : 'View Steps'}
                      </button>
                      <a
                        href={run.html_url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center gap-1 rounded-xl border border-warm-faint bg-white/[0.02] px-3 py-1.5 text-xs text-warm-subtle hover:text-warm hover:border-accent/40 transition-colors"
                      >
                        <span>GitHub</span>
                        <ArrowTopRightOnSquareIcon className="h-3 w-3" />
                      </a>
                    </div>
                  </div>

                  {/* Expanded steps view for past runs */}
                  <AnimatePresence>
                    {isExpanded && (
                      <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={{ opacity: 0, height: 0 }}
                        className="border-t border-warm-faint bg-black/40 p-4 space-y-2"
                      >
                        {loadingExpanded ? (
                          <div className="flex items-center gap-2 text-xs text-warm-subtle py-2">
                            <span className="h-3.5 w-3.5 animate-spin rounded-full border border-accent border-t-transparent" />
                            <span>Fetching step execution details from GitHub…</span>
                          </div>
                        ) : expandedRunJob?.steps ? (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pt-1">
                            {expandedRunJob.steps
                              .filter((s) => !s.name.startsWith('Post ') && s.name !== 'Complete job')
                              .map((step, sIdx) => {
                                const sSuccess = step.conclusion === 'success';
                                const sFailed = step.conclusion === 'failure';

                                let durStr = '';
                                if (step.started_at && step.completed_at) {
                                  const d = Math.max(
                                    0,
                                    Math.round(
                                      (Date.parse(step.completed_at) - Date.parse(step.started_at)) /
                                        1000
                                    )
                                  );
                                  durStr = `${d}s`;
                                }

                                return (
                                  <div
                                    key={sIdx}
                                    className="flex items-center justify-between rounded-xl border border-white/[0.04] bg-white/[0.02] px-3 py-2 text-xs"
                                  >
                                    <div className="flex items-center gap-2 truncate">
                                      {sSuccess ? (
                                        <CheckCircleIcon className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                                      ) : sFailed ? (
                                        <XCircleIcon className="h-3.5 w-3.5 text-red-400 shrink-0" />
                                      ) : (
                                        <span className="h-3.5 w-3.5 rounded-full border border-white/20 shrink-0" />
                                      )}
                                      <span className="truncate text-warm">{step.name}</span>
                                    </div>
                                    {durStr && (
                                      <span className="text-[10px] font-mono text-warm-subtle shrink-0 ml-2">
                                        {durStr}
                                      </span>
                                    )}
                                  </div>
                                );
                              })}
                          </div>
                        ) : (
                          <p className="text-xs text-warm-subtle py-1">
                            No step details available for this run.
                          </p>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
