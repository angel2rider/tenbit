import { useEffect, useState, useCallback, useRef } from 'react';
import { motion } from 'framer-motion';
import { api, getGithubToken, setGithubToken, clearGithubToken } from '../api';
import type { WorkflowRunItem, IngestProbeResult } from '../types';
import { timeAgo } from '../lib/format';
import {
  CloudDownloadIcon,
  FilmIcon,
  TvIcon,
  BoltIcon,
  CheckCircleIcon,
  XCircleIcon,
  XMarkIcon,
  PlusIcon,
  TrashIcon,
  KeyIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  PlayIcon,
  FolderIcon,
} from './Icons';
import IngestProgressView from './IngestProgressView';

interface IngestLinkItem {
  id: string;
  url: string;
  probing: boolean;
  probedFilename: string;
  fileSize: string;
  customFilename: string;
  seasonNumber: number;
  isArchive: boolean;
  probeError?: string;
}

interface RemoteIngestModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultFolder?: string;
  onSuccess?: () => void;
}

export default function RemoteIngestModal({
  isOpen,
  onClose,
  defaultFolder = '',
  onSuccess,
}: RemoteIngestModalProps) {
  // Determine initial tab from defaultFolder
  const initialTab = defaultFolder.toLowerCase().includes('shows') ? 'shows' : 'movies';
  const [activeTab, setActiveTab] = useState<'movies' | 'shows'>(initialTab);
  const [modalMode, setModalMode] = useState<'form' | 'monitor'>('form');

  // --- Movie State ---
  const [movieTitle, setMovieTitle] = useState('');
  const [movieYear, setMovieYear] = useState('');
  const [movieVersion, setMovieVersion] = useState('');
  const [movieTargetOverride, setMovieTargetOverride] = useState('');
  const [movieLinks, setMovieLinks] = useState<IngestLinkItem[]>([
    {
      id: 'movie-1',
      url: '',
      probing: false,
      probedFilename: '',
      fileSize: '',
      customFilename: '',
      seasonNumber: 1,
      isArchive: false,
    },
  ]);

  // --- TV Show State ---
  const [showTitle, setShowTitle] = useState('');
  const [extractArchives, setExtractArchives] = useState(true);
  const [showLinks, setShowLinks] = useState<IngestLinkItem[]>([
    {
      id: 'show-1',
      url: '',
      probing: false,
      probedFilename: '',
      fileSize: '',
      customFilename: '',
      seasonNumber: 1,
      isArchive: true,
    },
  ]);

  // --- Common Options ---
  const [resyncVps, setResyncVps] = useState(true);
  const [runnerType, setRunnerType] = useState<'ubuntu-22.04' | 'macos-latest'>('ubuntu-22.04');
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; error?: boolean } | null>(null);

  // GitHub token state
  const [ghToken, setGhToken] = useState(getGithubToken());
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [tempToken, setTempToken] = useState('');

  // Recent workflow runs
  const [runs, setRuns] = useState<WorkflowRunItem[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);

  // Debounce timers ref
  const debounceTimers = useRef<Record<string, any>>({});

  const fetchRuns = useCallback(async () => {
    setLoadingRuns(true);
    try {
      const res = await api.getWorkflowRuns('remote-ingest.yml');
      if (res.ok && res.runs) {
        setRuns(res.runs);
      }
    } catch {
      /* ignore */
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      fetchRuns();
      const interval = setInterval(fetchRuns, 6000);
      return () => clearInterval(interval);
    }
  }, [isOpen, fetchRuns]);

  // Sync defaultFolder if provided
  useEffect(() => {
    if (defaultFolder) {
      if (defaultFolder.toLowerCase().includes('shows')) {
        setActiveTab('shows');
        const clean = defaultFolder.replace(/^shows\/?/i, '').replace(/\/Season.*$/i, '');
        if (clean) setShowTitle(clean);
      } else {
        setActiveTab('movies');
        setMovieTargetOverride(defaultFolder);
      }
    }
  }, [defaultFolder]);

  // Computed Movie target folder
  const computedMovieTarget = movieTargetOverride.trim()
    ? movieTargetOverride.trim()
    : movieTitle.trim()
    ? `movies/${movieTitle.trim()}${movieYear.trim() ? ` (${movieYear.trim()})` : ''}`
    : 'movies/';

  // --- Remote URL Probing ---
  const executeProbe = useCallback(
    async (tab: 'movies' | 'shows', cardId: string, urlToProbe: string) => {
      const trimmed = urlToProbe.trim();
      if (!trimmed || (!trimmed.startsWith('http://') && !trimmed.startsWith('https://'))) {
        return;
      }

      const updateLinks = tab === 'movies' ? setMovieLinks : setShowLinks;

      updateLinks((prev) =>
        prev.map((item) => (item.id === cardId ? { ...item, probing: true, probeError: undefined } : item))
      );

      try {
        const res: IngestProbeResult = await api.probeIngestUrl(trimmed);

        updateLinks((prev) =>
          prev.map((item) => {
            if (item.id !== cardId) return item;

            const newCustom =
              !item.customFilename || item.customFilename === item.probedFilename
                ? res.filename || item.customFilename
                : item.customFilename;

            return {
              ...item,
              probing: false,
              probedFilename: res.filename || '',
              fileSize: res.formatted_size || '',
              customFilename: newCustom,
              seasonNumber: res.season ?? item.seasonNumber,
              isArchive: res.is_archive,
              probeError: res.ok ? undefined : res.error,
            };
          })
        );

        // Autofill title & year if empty
        if (tab === 'movies') {
          if (res.clean_title) {
            setMovieTitle((curr) => (curr ? curr : res.clean_title || ''));
          }
          if (res.year) {
            setMovieYear((curr) => (curr ? curr : String(res.year)));
          }
        } else {
          if (res.clean_title) {
            setShowTitle((curr) => (curr ? curr : res.clean_title || ''));
          }
        }
      } catch (err: any) {
        updateLinks((prev) =>
          prev.map((item) =>
            item.id === cardId
              ? {
                  ...item,
                  probing: false,
                  probeError: err?.message || 'Failed to probe remote headers',
                }
              : item
          )
        );
      }
    },
    []
  );

  const scheduleProbe = (tab: 'movies' | 'shows', cardId: string, urlVal: string) => {
    if (debounceTimers.current[cardId]) {
      clearTimeout(debounceTimers.current[cardId]);
    }
    debounceTimers.current[cardId] = setTimeout(() => {
      executeProbe(tab, cardId, urlVal);
    }, 700);
  };

  // Handle URL change with auto-split support
  const handleUrlChange = (
    tab: 'movies' | 'shows',
    cardId: string,
    rawVal: string
  ) => {
    // Check if user pasted multi-line content
    const lines = rawVal
      .replace(/,/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const isCurrentTabMovies = tab === 'movies';
    const currentLinks = isCurrentTabMovies ? movieLinks : showLinks;
    const setTargetLinks = isCurrentTabMovies ? setMovieLinks : setShowLinks;

    if (lines.length > 1) {
      // Split into multiple link items
      const existingIdx = currentLinks.findIndex((c) => c.id === cardId);
      const startSeason = existingIdx >= 0 ? currentLinks[existingIdx].seasonNumber : 1;

      const newItems: IngestLinkItem[] = lines.map((lineUrl, idx) => {
        const id = `${tab}-${Date.now()}-${idx}`;
        return {
          id,
          url: lineUrl,
          probing: true,
          probedFilename: '',
          fileSize: '',
          customFilename: '',
          seasonNumber: startSeason + idx,
          isArchive: isCurrentTabMovies ? false : true,
        };
      });

      // Replace or insert items
      const updated = [...currentLinks];
      if (existingIdx >= 0) {
        updated.splice(existingIdx, 1, ...newItems);
      } else {
        updated.push(...newItems);
      }
      setTargetLinks(updated);

      // Trigger probe for all pasted items
      newItems.forEach((item) => {
        executeProbe(tab, item.id, item.url);
      });
      return;
    }

    // Single line update
    setTargetLinks((prev) =>
      prev.map((item) => (item.id === cardId ? { ...item, url: rawVal } : item))
    );

    scheduleProbe(tab, cardId, rawVal);
  };

  const handleAddLink = (tab: 'movies' | 'shows') => {
    const isMovies = tab === 'movies';
    const links = isMovies ? movieLinks : showLinks;
    const nextSeason = links.length + 1;
    const newItem: IngestLinkItem = {
      id: `${tab}-${Date.now()}`,
      url: '',
      probing: false,
      probedFilename: '',
      fileSize: '',
      customFilename: '',
      seasonNumber: nextSeason,
      isArchive: !isMovies,
    };
    if (isMovies) {
      setMovieLinks([...movieLinks, newItem]);
    } else {
      setShowLinks([...showLinks, newItem]);
    }
  };

  const handleRemoveLink = (tab: 'movies' | 'shows', cardId: string) => {
    const isMovies = tab === 'movies';
    const links = isMovies ? movieLinks : showLinks;
    if (links.length <= 1) {
      // Reset first card instead of removing
      const reset = [{ ...links[0], url: '', probedFilename: '', fileSize: '', customFilename: '', probeError: undefined }];
      if (isMovies) setMovieLinks(reset);
      else setShowLinks(reset);
      return;
    }
    const filtered = links.filter((l) => l.id !== cardId);
    if (isMovies) setMovieLinks(filtered);
    else setShowLinks(filtered);
  };

  const handleSaveToken = () => {
    if (tempToken.trim()) {
      setGithubToken(tempToken.trim());
      setGhToken(tempToken.trim());
      setShowTokenInput(false);
      fetchRuns();
    }
  };

  const handleClearToken = () => {
    clearGithubToken();
    setGhToken('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);

    const activeLinks = activeTab === 'movies' ? movieLinks : showLinks;
    const validLinks = activeLinks.filter((l) => l.url.trim().length > 0);

    if (validLinks.length === 0) {
      setStatusMsg({ text: 'Please enter at least one direct download link', error: true });
      return;
    }

    let dispatchUrlPayload = '';
    let targetFolderPayload = '';
    let customFilenamePayload: string | undefined = undefined;

    if (activeTab === 'movies') {
      targetFolderPayload = computedMovieTarget.trim().replace(/^\/+|\/+$/g, '');
      if (!targetFolderPayload || targetFolderPayload === 'movies') {
        setStatusMsg({ text: 'Please enter a valid movie title or target folder', error: true });
        return;
      }

      if (validLinks.length === 1) {
        dispatchUrlPayload = validLinks[0].url.trim();
        customFilenamePayload = validLinks[0].customFilename.trim() || undefined;
      } else {
        // Multi-link movie files (e.g. editions, parts)
        dispatchUrlPayload = validLinks
          .map((l) => {
            const customPart = l.customFilename.trim() ? ` | ${l.customFilename.trim()}` : '';
            return `${l.url.trim()} -> ${targetFolderPayload}${customPart}`;
          })
          .join('\n');
      }
    } else {
      // TV Shows tab
      const cleanShowRoot = showTitle.trim() || 'Show';
      targetFolderPayload = `shows/${cleanShowRoot}`;

      dispatchUrlPayload = validLinks
        .map((l) => {
          const sNum = l.seasonNumber || 1;
          const sFormatted = sNum < 10 ? `0${sNum}` : `${sNum}`;
          const seasonFolder = `shows/${cleanShowRoot}/Season ${sFormatted}`;
          const customPart = l.customFilename.trim() ? ` | ${l.customFilename.trim()}` : '';
          return `${l.url.trim()} -> ${seasonFolder}${customPart}`;
        })
        .join('\n');
    }

    setLoading(true);

    try {
      const res = await api.dispatchIngest({
        url: dispatchUrlPayload,
        target_folder: targetFolderPayload,
        custom_filename: customFilenamePayload,
        extract_archives: activeTab === 'shows' ? extractArchives : true,
        resync_vps: resyncVps,
        runner_type: runnerType,
      });

      if (res.ok) {
        setStatusMsg({ text: 'Ingest runner dispatched on GitHub Actions. Tracking execution progress live.' });
        setModalMode('monitor');
        if (activeTab === 'movies') {
          setMovieLinks([
            {
              id: `movie-${Date.now()}`,
              url: '',
              probing: false,
              probedFilename: '',
              fileSize: '',
              customFilename: '',
              seasonNumber: 1,
              isArchive: false,
            },
          ]);
        } else {
          setShowLinks([
            {
              id: `show-${Date.now()}`,
              url: '',
              probing: false,
              probedFilename: '',
              fileSize: '',
              customFilename: '',
              seasonNumber: 1,
              isArchive: true,
            },
          ]);
        }
        onSuccess?.();
        setTimeout(fetchRuns, 2000);
      } else {
        setStatusMsg({ text: res.message || 'Failed to dispatch ingest runner', error: true });
      }
    } catch (err: any) {
      if (err.message && err.message.includes('GITHUB_TOKEN')) {
        setShowTokenInput(true);
      }
      setStatusMsg({ text: err.message || 'Error communicating with server', error: true });
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md overflow-y-auto">
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96 }}
        className="relative w-full max-w-3xl overflow-hidden rounded-3xl border border-warm-faint bg-surface-500 shadow-2xl my-6"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-warm-faint px-6 py-4 bg-surface-400/40">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-accent/15 border border-accent/30 text-accent-light">
              <CloudDownloadIcon className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-display text-base font-semibold text-warm">Remote Media Ingest</h3>
              <p className="text-xs text-warm-subtle">
                High-speed aria2c download, single-pass subtitle extraction, and direct Hugging Face upload
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-xl p-2 text-warm-subtle hover:bg-white/5 hover:text-warm transition-colors"
            title="Close"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 space-y-6 max-h-[82vh] overflow-y-auto">
          {/* Status Message */}
          {statusMsg && (
            <div
              className={`flex items-center gap-2.5 rounded-2xl border p-4 text-xs font-medium ${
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

          {/* GitHub Token Config Bar */}
          {showTokenInput ? (
            <div className="rounded-2xl border border-accent/40 bg-accent/10 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-accent-light">
                  <KeyIcon className="h-3.5 w-3.5" />
                  GitHub Personal Access Token
                </span>
                <button
                  onClick={() => setShowTokenInput(false)}
                  className="text-xs text-warm-subtle hover:text-warm"
                >
                  Cancel
                </button>
              </div>
              <p className="text-xs text-warm-subtle">
                Required for GitHub Actions dispatch with <code>workflow</code> permission.
              </p>
              <div className="flex gap-2">
                <input
                  type="password"
                  placeholder="ghp_..."
                  value={tempToken}
                  onChange={(e) => setTempToken(e.target.value)}
                  className="input text-xs flex-1 font-mono"
                />
                <button
                  type="button"
                  onClick={handleSaveToken}
                  className="rounded-xl bg-accent px-4 py-1.5 text-xs font-semibold text-surface-600 hover:bg-accent-light"
                >
                  Save Token
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between rounded-xl border border-white/[0.04] bg-white/[0.02] px-4 py-2 text-[11px] text-warm-subtle">
              <div className="flex items-center gap-2">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
                <span>GitHub Actions Runner: Connected</span>
              </div>
              <div className="flex items-center gap-3">
                {ghToken && (
                  <button
                    type="button"
                    onClick={handleClearToken}
                    className="text-red-400 hover:text-red-300 transition-colors"
                  >
                    Clear Token
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setTempToken(ghToken);
                    setShowTokenInput(true);
                  }}
                  className="hover:text-warm transition-colors font-medium text-accent-light"
                >
                  {ghToken ? 'Update Token' : 'Configure Custom Token'}
                </button>
              </div>
            </div>
          )}

          {/* Main Mode Tabs (Dispatch Ingest vs Live Progress Monitor) */}
          <div className="flex rounded-2xl border border-warm-faint bg-black/40 p-1">
            <button
              type="button"
              onClick={() => setModalMode('form')}
              className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold transition-all ${
                modalMode === 'form'
                  ? 'bg-surface-400 text-warm shadow-md border border-warm-faint'
                  : 'text-warm-subtle hover:text-warm hover:bg-white/[0.03]'
              }`}
            >
              <CloudDownloadIcon className="h-4 w-4" />
              <span>Launch Ingest Runner</span>
            </button>
            <button
              type="button"
              onClick={() => setModalMode('monitor')}
              className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold transition-all ${
                modalMode === 'monitor'
                  ? 'bg-surface-400 text-warm shadow-md border border-warm-faint'
                  : 'text-warm-subtle hover:text-warm hover:bg-white/[0.03]'
              }`}
            >
              <BoltIcon className="h-4 w-4" />
              <span>Live Pipeline Monitor</span>
              {runs.some((r) => r.status === 'in_progress' || r.status === 'queued') && (
                <span className="h-2 w-2 rounded-full bg-accent animate-ping" />
              )}
            </button>
          </div>

          {modalMode === 'monitor' ? (
            <IngestProgressView onOpenNewIngest={() => setModalMode('form')} />
          ) : (
            <>
              {/* Navigation Tabs (Movies vs TV Shows) */}
              <div className="flex rounded-2xl border border-warm-faint bg-black/40 p-1">
                <button
                  type="button"
                  onClick={() => setActiveTab('movies')}
                  className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold transition-all ${
                    activeTab === 'movies'
                      ? 'bg-surface-400 text-warm shadow-md border border-warm-faint'
                      : 'text-warm-subtle hover:text-warm hover:bg-white/[0.03]'
                  }`}
                >
                  <FilmIcon className="h-4 w-4" />
                  <span>Movies</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('shows')}
                  className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold transition-all ${
                    activeTab === 'shows'
                      ? 'bg-surface-400 text-warm shadow-md border border-warm-faint'
                      : 'text-warm-subtle hover:text-warm hover:bg-white/[0.03]'
                  }`}
                >
                  <TvIcon className="h-4 w-4" />
                  <span>TV Shows</span>
                </button>
              </div>

          <form onSubmit={handleSubmit} className="space-y-6">
            {/* ================= MOVIES TAB ================= */}
            {activeTab === 'movies' && (
              <div className="space-y-5">
                {/* Movie Metadata Controls */}
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                  <div className="md:col-span-2">
                    <label className="label">Movie Title</label>
                    <input
                      type="text"
                      placeholder="e.g. Gladiator II"
                      value={movieTitle}
                      onChange={(e) => setMovieTitle(e.target.value)}
                      className="input text-xs"
                    />
                  </div>
                  <div>
                    <label className="label">Year</label>
                    <input
                      type="text"
                      placeholder="e.g. 2024"
                      value={movieYear}
                      onChange={(e) => setMovieYear(e.target.value)}
                      className="input text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="label">Version Tag</label>
                    <input
                      type="text"
                      placeholder="e.g. 1080p SDR"
                      value={movieVersion}
                      onChange={(e) => setMovieVersion(e.target.value)}
                      className="input text-xs"
                    />
                  </div>
                </div>

                {/* Target Folder Preview */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="label mb-0">Hugging Face Bucket Target Folder</label>
                    <span className="text-[10px] text-warm-subtle font-mono">
                      auto-computed
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="flex items-center gap-2 flex-1 rounded-xl border border-warm-faint bg-black/40 px-3.5 py-2 text-xs font-mono text-accent-light">
                      <FolderIcon className="h-4 w-4 text-warm-subtle shrink-0" />
                      <span className="truncate">{computedMovieTarget}</span>
                    </div>
                  </div>
                </div>

                {/* Movie Link Cards */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="label mb-0">Direct Download Link(s)</label>
                    <span className="text-[10px] text-warm-subtle">
                      Paste a URL or multiple lines to split
                    </span>
                  </div>

                  <div className="space-y-3">
                    {movieLinks.map((card, idx) => (
                      <div
                        key={card.id}
                        className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-4 space-y-3 transition-colors hover:border-warm-faint"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-warm-subtle uppercase tracking-wider">
                            Link #{idx + 1}
                          </span>
                          <div className="flex items-center gap-2">
                            {card.probing && (
                              <span className="flex items-center gap-1.5 text-[10px] text-accent-light">
                                <span className="h-2 w-2 animate-spin rounded-full border border-accent border-t-transparent" />
                                Probing remote headers…
                              </span>
                            )}
                            {card.fileSize && (
                              <span className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] font-mono text-emerald-400">
                                {card.fileSize}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRemoveLink('movies', card.id)}
                              className="rounded-lg p-1 text-warm-subtle hover:bg-white/10 hover:text-red-400 transition-colors"
                              title="Remove link"
                            >
                              <TrashIcon className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {/* URL Input */}
                        <div>
                          <input
                            type="url"
                            required
                            placeholder="https://example.com/movie.1080p.mkv"
                            value={card.url}
                            onChange={(e) => handleUrlChange('movies', card.id, e.target.value)}
                            className="input text-xs font-mono"
                          />
                        </div>

                        {/* Probe Result & Custom Filename Fields */}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-[10px] font-semibold text-warm-subtle uppercase">
                                Probed Remote Filename
                              </span>
                            </div>
                            <div className="rounded-xl border border-white/[0.06] bg-black/40 px-3 py-2 text-xs font-mono text-warm-subtle truncate select-all">
                              {card.probedFilename || (card.probing ? 'Probing…' : 'Awaiting URL…')}
                            </div>
                          </div>

                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-[10px] font-semibold text-warm uppercase">
                                Filename Override
                              </span>
                              <span className="text-[9px] text-warm-subtle">
                                (optional override)
                              </span>
                            </div>
                            <input
                              type="text"
                              placeholder="e.g. Gladiator.II.2024.mkv"
                              value={card.customFilename}
                              onChange={(e) => {
                                const val = e.target.value;
                                setMovieLinks((prev) =>
                                  prev.map((c) => (c.id === card.id ? { ...c, customFilename: val } : c))
                                );
                              }}
                              className="input text-xs font-mono"
                            />
                          </div>
                        </div>

                        {card.probeError && (
                          <p className="text-[10px] text-red-400 font-mono">
                            {card.probeError}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleAddLink('movies')}
                    className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-dashed border-white/10 py-2.5 text-xs text-warm-subtle hover:border-accent/40 hover:text-warm transition-colors"
                  >
                    <PlusIcon className="h-3.5 w-3.5" />
                    <span>Add Another Movie Link / Edition</span>
                  </button>
                </div>
              </div>
            )}

            {/* ================= TV SHOWS TAB ================= */}
            {activeTab === 'shows' && (
              <div className="space-y-5">
                {/* Show Title & Root Settings */}
                <div>
                  <label className="label">Show Title</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Loki or The Boys"
                    value={showTitle}
                    onChange={(e) => setShowTitle(e.target.value)}
                    className="input text-xs"
                  />
                </div>

                {/* Batch Mode Explanatory Notice */}
                <div className="rounded-2xl border border-accent/25 bg-accent/5 p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-accent-light">
                      <BoltIcon className="h-4 w-4" />
                      Multi-Season Ingest Schedule (1 Runner Run)
                    </span>
                    <span className="text-[10px] bg-accent/20 text-accent-light rounded-md px-2 py-0.5 font-mono">
                      {showLinks.length} season{showLinks.length > 1 ? 's' : ''} queued
                    </span>
                  </div>
                  <p className="text-xs text-warm-subtle leading-relaxed">
                    All seasons stream-unzip and upload sequentially in 1 single runner execution,
                    keeping runner disk usage under 5 GB and saving GitHub compute minutes.
                  </p>
                </div>

                {/* Show Season Link Cards */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="label mb-0">Season Archive Links</label>
                    <span className="text-[10px] text-warm-subtle">
                      Paste 1 link or multiple season URLs (one per line)
                    </span>
                  </div>

                  <div className="space-y-3">
                    {showLinks.map((card) => {
                      const seasonNumFormatted =
                        card.seasonNumber < 10 ? `0${card.seasonNumber}` : `${card.seasonNumber}`;
                      const showTargetPreview = `shows/${showTitle.trim() || 'Show'}/Season ${seasonNumFormatted}`;

                      return (
                        <div
                          key={card.id}
                          className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-4 space-y-3 transition-colors hover:border-warm-faint"
                        >
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="rounded-md bg-accent/20 text-accent-light font-mono text-[10px] font-bold px-2 py-0.5">
                                Season {seasonNumFormatted}
                              </span>
                              <span className="text-[11px] text-warm-subtle font-mono truncate max-w-[200px]">
                                {showTargetPreview}
                              </span>
                            </div>

                            <div className="flex items-center gap-2">
                              {card.probing && (
                                <span className="flex items-center gap-1.5 text-[10px] text-accent-light">
                                  <span className="h-2 w-2 animate-spin rounded-full border border-accent border-t-transparent" />
                                  Probing…
                                </span>
                              )}
                              {card.fileSize && (
                                <span className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] font-mono text-emerald-400">
                                  {card.fileSize}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => handleRemoveLink('shows', card.id)}
                                className="rounded-lg p-1 text-warm-subtle hover:bg-white/10 hover:text-red-400 transition-colors"
                                title="Remove season link"
                              >
                                <TrashIcon className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          {/* URL Input */}
                          <div>
                            <input
                              type="url"
                              required
                              placeholder="https://example.com/Show.S01.720p.zip"
                              value={card.url}
                              onChange={(e) => handleUrlChange('shows', card.id, e.target.value)}
                              className="input text-xs font-mono"
                            />
                          </div>

                          {/* Card Controls: Season Selector & Filename Details */}
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
                            <div>
                              <span className="text-[10px] font-semibold text-warm-subtle uppercase block mb-1">
                                Season Number
                              </span>
                              <input
                                type="number"
                                min={1}
                                max={99}
                                value={card.seasonNumber}
                                onChange={(e) => {
                                  const val = parseInt(e.target.value, 10) || 1;
                                  setShowLinks((prev) =>
                                    prev.map((c) => (c.id === card.id ? { ...c, seasonNumber: val } : c))
                                  );
                                }}
                                className="input text-xs font-mono"
                              />
                            </div>

                            <div className="md:col-span-2">
                              <span className="text-[10px] font-semibold text-warm-subtle uppercase block mb-1">
                                Probed Remote Archive Name
                              </span>
                              <div className="rounded-xl border border-white/[0.06] bg-black/40 px-3 py-2 text-xs font-mono text-warm-subtle truncate select-all">
                                {card.probedFilename || (card.probing ? 'Probing headers…' : 'Awaiting URL…')}
                              </div>
                            </div>
                          </div>

                          {card.probeError && (
                            <p className="text-[10px] text-red-400 font-mono">
                              {card.probeError}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleAddLink('shows')}
                    className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-dashed border-white/10 py-2.5 text-xs text-warm-subtle hover:border-accent/40 hover:text-warm transition-colors"
                  >
                    <PlusIcon className="h-3.5 w-3.5" />
                    <span>Add Another Season Link</span>
                  </button>
                </div>
              </div>
            )}

            {/* Runner Compute & Bandwidth Selector */}
            <div className="pt-2 border-t border-warm-faint space-y-2">
              <label className="text-[11px] font-semibold text-warm-subtle uppercase tracking-wider block">
                Runner Compute & Bandwidth Environment
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setRunnerType('ubuntu-22.04')}
                  className={`flex flex-col text-left p-3 rounded-xl border transition-all ${
                    runnerType === 'ubuntu-22.04'
                      ? 'border-emerald-500/50 bg-emerald-500/10 text-warm'
                      : 'border-white/[0.08] bg-white/[0.02] text-warm-subtle hover:border-white/20'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-semibold text-warm flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-emerald-400" />
                      Ubuntu 22.04 (Standard)
                    </span>
                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-mono font-medium text-emerald-300">
                      1x Quota (Free)
                    </span>
                  </div>
                  <p className="text-[10px] text-warm-subtle leading-tight">
                    1.73 Gbps bandwidth (206 MB/s). Ideal for shows & multi-season batches without depleting monthly minutes.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setRunnerType('macos-latest')}
                  className={`flex flex-col text-left p-3 rounded-xl border transition-all ${
                    runnerType === 'macos-latest'
                      ? 'border-accent/60 bg-accent/10 text-warm shadow-sm shadow-accent/10'
                      : 'border-white/[0.08] bg-white/[0.02] text-warm-subtle hover:border-white/20'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-semibold text-warm flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-accent" />
                      macOS Apple Silicon (Turbo)
                    </span>
                    <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-mono font-medium text-amber-300">
                      10x Quota
                    </span>
                  </div>
                  <p className="text-[10px] text-warm-subtle leading-tight">
                    2.05 Gbps peak bandwidth, 95 GB NVMe cache (2.6 GB/s disk). Recommended for urgent single files.
                  </p>
                </button>
              </div>
            </div>

            {/* Checkbox Options */}
            <div className="flex flex-wrap items-center gap-6 pt-2 border-t border-warm-faint">
              {activeTab === 'shows' && (
                <label className="flex items-center gap-2 cursor-pointer text-xs text-warm">
                  <input
                    type="checkbox"
                    checked={extractArchives}
                    onChange={(e) => setExtractArchives(e.target.checked)}
                    className="rounded border-warm-faint bg-surface-400 text-accent focus:ring-accent"
                  />
                  <span>Extract archive files (.zip, .rar, .7z)</span>
                </label>
              )}

              <label className="flex items-center gap-2 cursor-pointer text-xs text-warm">
                <input
                  type="checkbox"
                  checked={resyncVps}
                  onChange={(e) => setResyncVps(e.target.checked)}
                  className="rounded border-warm-faint bg-surface-400 text-accent focus:ring-accent"
                />
                <span>Incremental catalog sync on VPS after upload</span>
              </label>
            </div>

            {/* Submit Action */}
            <div className="pt-2">
              <button
                type="submit"
                disabled={loading}
                className="w-full flex items-center justify-center gap-2 rounded-2xl bg-accent px-6 py-3.5 font-semibold text-surface-600 transition-all duration-300 hover:bg-accent-light disabled:opacity-50 shadow-lg shadow-accent/20"
              >
                {loading ? (
                  <>
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-surface-600/30 border-t-surface-600" />
                    <span>Dispatching Runner…</span>
                  </>
                ) : activeTab === 'shows' && showLinks.length > 1 ? (
                  <>
                    <PlayIcon className="h-4 w-4" />
                    <span>Launch Batch Ingest Runner ({showLinks.length} Seasons in 1 Run)</span>
                  </>
                ) : (
                  <>
                    <PlayIcon className="h-4 w-4" />
                    <span>Launch Ingest Runner</span>
                  </>
                )}
              </button>
            </div>
          </form>

          {/* Recent Ingest Runs Widget */}
          <div className="border-t border-warm-faint pt-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                Recent Ingest Runs
              </span>
              <button
                type="button"
                onClick={fetchRuns}
                disabled={loadingRuns}
                className="flex items-center gap-1.5 text-xs text-warm-subtle hover:text-warm transition-colors"
              >
                <ArrowPathIcon className={`h-3.5 w-3.5 ${loadingRuns ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            {runs.length === 0 ? (
              <p className="text-xs text-warm-subtle py-2">No recent runs recorded.</p>
            ) : (
              <div className="space-y-2">
                {runs.slice(0, 4).map((r) => {
                  const isRunning = r.status === 'in_progress' || r.status === 'queued';
                  const isSuccess = r.conclusion === 'success';
                  const isFailed = r.conclusion === 'failure';

                  return (
                    <div
                      key={r.id}
                      className="flex items-center justify-between rounded-xl border border-warm-faint bg-black/30 p-3 text-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        {isRunning ? (
                          <span className="inline-block h-2.5 w-2.5 rounded-full bg-accent animate-pulse" />
                        ) : isSuccess ? (
                          <CheckCircleIcon className="h-4 w-4 text-emerald-400" />
                        ) : isFailed ? (
                          <XCircleIcon className="h-4 w-4 text-red-400" />
                        ) : (
                          <span className="text-warm-subtle">—</span>
                        )}
                        <div>
                          <p className="font-medium text-warm">
                            {r.display_title || `Run #${r.id}`}
                          </p>
                          <p className="text-[10px] text-warm-subtle">
                            {timeAgo(r.created_at)} · {r.status} {r.conclusion ? `(${r.conclusion})` : ''}
                          </p>
                        </div>
                      </div>

                      <a
                        href={r.html_url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center gap-1 rounded-lg border border-warm-faint bg-white/[0.03] px-2.5 py-1 text-[11px] text-warm hover:border-accent/40 transition-colors"
                      >
                        <span>Logs</span>
                        <ArrowTopRightOnSquareIcon className="h-3 w-3" />
                      </a>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
            </>
          )}
        </div>
      </motion.div>
    </div>
  );
}
