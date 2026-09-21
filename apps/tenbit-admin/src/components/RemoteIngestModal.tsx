import { useEffect, useState, useCallback, useMemo } from 'react';
import { motion } from 'framer-motion';
import { api, getGithubToken, setGithubToken, clearGithubToken } from '../api';
import type { WorkflowRunItem } from '../types';
import { timeAgo } from '../lib/format';

interface ParsedIngestItem {
  url: string;
  cleanName: string;
  target: string;
  seasonNum?: number;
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
  const [url, setUrl] = useState('');
  const [targetFolder, setTargetFolder] = useState(defaultFolder);
  const [customFilename, setCustomFilename] = useState('');
  const [extractArchives, setExtractArchives] = useState(true);
  const [resyncVps, setResyncVps] = useState(true);

  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; error?: boolean } | null>(null);

  // GitHub token state
  const [ghToken, setGhToken] = useState(getGithubToken());
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [tempToken, setTempToken] = useState('');

  // Recent workflow runs
  const [runs, setRuns] = useState<WorkflowRunItem[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);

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

  const parsedItems: ParsedIngestItem[] = useMemo(() => {
    const lines = url
      .replace(/,/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    if (lines.length === 0) return [];

    const baseTarget = targetFolder.trim().replace(/^\/+|\/+$/g, '');
    const showRoot = baseTarget.replace(/\/Season\s+\d+$/i, '');
    const isShow = showRoot.toLowerCase().includes('show') || baseTarget.includes('/Season') || lines.length > 1;

    return lines.map((line, idx) => {
      let customTarget: string | undefined;
      let actualUrl = line;

      if (line.includes('->')) {
        const parts = line.split('->');
        actualUrl = parts[0].trim();
        customTarget = parts[1].trim().replace(/^\/+|\/+$/g, '');
      } else if (line.includes(' | ')) {
        const parts = line.split(' | ');
        actualUrl = parts[0].trim();
        customTarget = parts[1].trim().replace(/^\/+|\/+$/g, '');
      }

      let cleanName = '';
      try {
        const u = new URL(actualUrl);
        const segments = u.pathname.split('/');
        cleanName = decodeURIComponent(segments[segments.length - 1] || '');
      } catch {
        cleanName = actualUrl.split('/').pop() || actualUrl;
      }

      let target = baseTarget;
      let seasonNum: number | undefined;

      if (customTarget) {
        target = customTarget;
      } else if (isShow) {
        const seasonMatch = cleanName.match(/(?:[._\s-]|^)(?:s|season)[._\s]*(\d+)/i);
        if (seasonMatch) {
          seasonNum = parseInt(seasonMatch[1], 10);
          target = `${showRoot}/Season ${seasonNum < 10 ? '0' + seasonNum : seasonNum}`;
        } else {
          const baseMatch = baseTarget.match(/Season\s+(\d+)$/i);
          const startNum = baseMatch ? parseInt(baseMatch[1], 10) : 1;
          const assigned = startNum + idx;
          seasonNum = assigned;
          target = `${showRoot}/Season ${assigned < 10 ? '0' + assigned : assigned}`;
        }
      } else if (lines.length > 1 && baseTarget === 'movies') {
        const cleanStem = cleanName.replace(/\.(mkv|mp4|zip|rar|7z|avi)$/i, '');
        target = `movies/${cleanStem}`;
      }

      return {
        url: actualUrl,
        cleanName: cleanName || `File ${idx + 1}`,
        target: target || 'hf-root',
        seasonNum,
      };
    });
  }, [url, targetFolder]);

  // Try to automatically suggest a target folder when the user pastes URLs
  const handleUrlChange = (newUrl: string) => {
    setUrl(newUrl);
    if (!targetFolder && newUrl.trim()) {
      try {
        const firstLine = newUrl.split('\n').map(l => l.trim()).find(l => l.length > 0) || '';
        const cleanFirst = firstLine.split('->')[0].trim();
        const u = new URL(cleanFirst);
        const parts = u.pathname.split('/');
        const last = decodeURIComponent(parts[parts.length - 1] || '');
        if (last) {
          const cleanStem = last.replace(/\.(zip|rar|7z|tar|gz|mkv|mp4|avi)$/i, '');
          const seasonMatch = cleanStem.match(/(.*?)[._\s]+(?:s|season)[._\s]*(\d+)/i);
          const linesCount = newUrl.split('\n').filter(l => l.trim()).length;
          if (seasonMatch) {
            const showTitle = seasonMatch[1].replace(/[._]/g, ' ').trim();
            const sNum = parseInt(seasonMatch[2], 10);
            if (linesCount > 1) {
              setTargetFolder(`shows/${showTitle}`);
            } else {
              setTargetFolder(`shows/${showTitle}/Season ${sNum < 10 ? '0' + sNum : sNum}`);
            }
          } else {
            const movieTitle = cleanStem.replace(/[._]/g, ' ').trim();
            setTargetFolder(`movies/${movieTitle}`);
          }
        }
      } catch {
        /* invalid url */
      }
    }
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
    if (!url.trim()) {
      setStatusMsg({ text: 'Please enter a direct download URL', error: true });
      return;
    }
    if (!targetFolder.trim()) {
      setStatusMsg({ text: 'Please enter a target folder in the HF bucket', error: true });
      return;
    }

    setLoading(true);
    setStatusMsg(null);

    try {
      const res = await api.dispatchIngest({
        url: url.trim(),
        target_folder: targetFolder.trim(),
        custom_filename: customFilename.trim() || undefined,
        extract_archives: extractArchives,
        resync_vps: resyncVps,
      });

      if (res.ok) {
        setStatusMsg({ text: '✓ Ingest runner dispatched on GitHub Actions! Tracking live progress below.' });
        setUrl('');
        onSuccess?.();
        // Refresh runs after a short delay
        setTimeout(fetchRuns, 2000);
      } else {
        setStatusMsg({ text: res.message || 'Failed to dispatch runner', error: true });
      }
    } catch (err: any) {
      if (err.message && err.message.includes('GITHUB_TOKEN')) {
        setShowTokenInput(true);
      }
      setStatusMsg({ text: err.message || 'Error dispatching runner', error: true });
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto">
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className="relative w-full max-w-2xl overflow-hidden rounded-3xl border border-warm-faint bg-surface-500 shadow-2xl my-8"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-warm-faint px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="text-2xl">📥</span>
            <div>
              <h3 className="font-display text-lg text-warm font-semibold">Remote Media Ingest</h3>
              <p className="text-xs text-warm-subtle">
                Offload media downloads & zip extractions to GitHub Runners (45 GB SSD, 16 parallel connections)
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-xl p-2 text-warm-subtle hover:bg-white/5 hover:text-warm transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-6 max-h-[80vh] overflow-y-auto">
          {statusMsg && (
            <div
              className={`rounded-2xl border p-4 text-sm font-medium ${
                statusMsg.error
                  ? 'border-red-400/30 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              {statusMsg.text}
            </div>
          )}

          {/* Optional GitHub Token Box */}
          {showTokenInput ? (
            <div className="rounded-2xl border border-accent/40 bg-accent/10 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-accent-light">
                  🔑 GitHub Personal Access Token
                </span>
                <button
                  onClick={() => setShowTokenInput(false)}
                  className="text-xs text-warm-subtle hover:text-warm"
                >
                  Cancel
                </button>
              </div>
              <p className="text-xs text-warm-subtle">
                A token with <code>workflow</code> permission is required to trigger runners.
              </p>
              <div className="flex gap-2">
                <input
                  type="password"
                  placeholder="ghp_..."
                  value={tempToken}
                  onChange={(e) => setTempToken(e.target.value)}
                  className="input text-xs flex-1"
                />
                <button
                  type="button"
                  onClick={handleSaveToken}
                  className="rounded-xl bg-accent px-4 py-1.5 text-xs font-semibold text-white hover:bg-accent-light"
                >
                  Save Token
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between text-[11px] text-warm-subtle px-1">
              <span>
                GitHub Actions Runner:{' '}
                <span className="text-emerald-400 font-medium">Connected</span>
              </span>
              <div className="flex items-center gap-3">
                {ghToken && (
                  <button
                    type="button"
                    onClick={handleClearToken}
                    className="text-red-400 hover:text-red-300 underline"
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
                  className="hover:text-warm underline"
                >
                  {ghToken ? 'Update Token' : 'Configure Custom Token'}
                </button>
              </div>
            </div>
          )}

          {/* Ingest Form */}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-warm">
                  Direct Download URL(s) <span className="text-accent">*</span>
                </label>
                {parsedItems.length > 1 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-[10px] font-bold text-accent-light">
                    ⚡ Batch Mode ({parsedItems.length} seasons detected)
                  </span>
                )}
              </div>
              <textarea
                required
                rows={parsedItems.length > 1 ? Math.min(parsedItems.length + 1, 6) : 3}
                placeholder={"https://example.com/Show.S01.zip\nhttps://example.com/Show.S02.zip\nhttps://example.com/Show.S03.zip\n(paste 1 link or multiple season links, one per line)"}
                value={url}
                onChange={(e) => handleUrlChange(e.target.value)}
                className="input text-sm w-full font-mono text-xs leading-relaxed resize-y"
              />
              <p className="mt-1 text-[11px] text-warm-subtle">
                {parsedItems.length > 1 ? (
                  <span>
                    ⚡ All <strong>{parsedItems.length} seasons</strong> will download, stream-unzip, and upload sequentially in <strong>1 single runner run</strong>, saving runner minutes and keeping SSD storage under 5 GB!
                  </span>
                ) : (
                  <span>
                    Paste a direct movie URL or season archive (.zip, .rar, .7z). You can paste multiple links (one per line) to process an entire show in one run.
                  </span>
                )}
              </p>
            </div>

            {/* Multi-Season Ingest Schedule Preview */}
            {parsedItems.length > 1 && (
              <div className="rounded-2xl border border-accent/30 bg-black/40 p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs font-semibold text-accent-light">
                  <span className="flex items-center gap-1.5">
                    <span>📋</span>
                    <span>Multi-Season Ingest Schedule (1 Runner Execution)</span>
                  </span>
                  <span className="text-[10px] bg-accent/20 rounded-md px-2 py-0.5">
                    {parsedItems.length} seasons
                  </span>
                </div>
                <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                  {parsedItems.map((item, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between text-[11px] rounded-xl border border-white/[0.05] bg-white/[0.02] px-3 py-1.5"
                    >
                      <div className="flex items-center gap-2 truncate max-w-[280px]">
                        <span className="text-accent-light font-mono font-bold text-[10px]">
                          #{idx + 1}
                        </span>
                        <span className="truncate font-mono text-warm font-medium">
                          {item.cleanName}
                        </span>
                      </div>
                      <span className="text-accent-light shrink-0 font-mono text-[10px] bg-white/[0.04] px-2 py-0.5 rounded">
                        ➔ {item.target}
                      </span>
                    </div>
                  ))}
                </div>
                <p className="text-[10px] text-warm-subtle leading-tight pt-1">
                  💡 Real-time unzipping progress, MB/s decompression speed, and ETAs will be streamed live in the GitHub Actions runner log.
                </p>
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-warm">
                  Target Folder in Hugging Face Bucket <span className="text-accent">*</span>
                </label>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => setTargetFolder('movies/')}
                    className="text-[10px] rounded bg-white/5 px-2 py-0.5 text-warm-subtle hover:text-warm"
                  >
                    + movies/
                  </button>
                  <button
                    type="button"
                    onClick={() => setTargetFolder('shows/')}
                    className="text-[10px] rounded bg-white/5 px-2 py-0.5 text-warm-subtle hover:text-warm"
                  >
                    + shows/
                  </button>
                </div>
              </div>
              <input
                type="text"
                required
                placeholder="e.g. movies/Gladiator II (2024) or shows/Loki or shows/Loki/Season 01"
                value={targetFolder}
                onChange={(e) => setTargetFolder(e.target.value)}
                className="input text-sm w-full font-mono text-xs"
              />
            </div>

            {parsedItems.length <= 1 && (
              <div>
                <label className="block text-xs font-medium text-warm mb-1.5">
                  Custom Filename Override <span className="text-warm-subtle">(Optional)</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. Inception.2010.1080p.mkv (leave blank to auto-detect)"
                  value={customFilename}
                  onChange={(e) => setCustomFilename(e.target.value)}
                  className="input text-sm w-full text-xs font-mono"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-6 pt-1">
              <label className="flex items-center gap-2 cursor-pointer text-xs text-warm">
                <input
                  type="checkbox"
                  checked={extractArchives}
                  onChange={(e) => setExtractArchives(e.target.checked)}
                  className="rounded border-warm-faint bg-surface-400 text-accent focus:ring-accent"
                />
                <span>Extract archive files (.zip, .rar, .7z)</span>
              </label>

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

            <div className="pt-3">
              <button
                type="submit"
                disabled={loading}
                className="w-full flex items-center justify-center gap-2 rounded-2xl bg-accent px-6 py-3 font-semibold text-white transition-all duration-300 hover:bg-accent-light disabled:opacity-50 shadow-lg shadow-accent/20"
              >
                {loading ? (
                  <>
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-white" />
                    Dispatching Runner…
                  </>
                ) : parsedItems.length > 1 ? (
                  <>
                    <span>🚀</span>
                    Launch Batch Ingest Runner ({parsedItems.length} Seasons in 1 Run)
                  </>
                ) : (
                  <>
                    <span>🚀</span>
                    Launch Ingest Runner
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
                className="text-xs text-warm-subtle hover:text-warm"
              >
                {loadingRuns ? 'Refreshing…' : '↻ Refresh'}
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
                      className="flex items-center justify-between rounded-xl border border-warm-faint bg-black/20 p-3 text-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="text-base">
                          {isRunning ? (
                            <span className="inline-block h-2.5 w-2.5 rounded-full bg-accent animate-pulse" />
                          ) : isSuccess ? (
                            '✓'
                          ) : isFailed ? (
                            '✗'
                          ) : (
                            '—'
                          )}
                        </span>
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
                        className="rounded-lg border border-warm-faint bg-white/[0.03] px-2.5 py-1 text-[11px] text-warm hover:border-accent/40 transition-colors"
                      >
                        Logs ↗
                      </a>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </motion.div>
    </div>
  );
}
