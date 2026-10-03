import { useEffect, useState, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api } from '../api';
import type { CookiesStatusResponse } from '../types';
import { timeAgo } from '../lib/format';
import { ServerIcon, XMarkIcon, ArrowPathIcon, CheckIcon, PlusIcon } from './Icons';

interface CookiesModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

export default function CookiesModal({ isOpen, onClose, onSuccess }: CookiesModalProps) {
  const [cookiesText, setCookiesText] = useState('');
  const [status, setStatus] = useState<CookiesStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const [showGuide, setShowGuide] = useState(false);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getCookiesStatus();
      setStatus(res);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      fetchStatus();
      setFeedback(null);
    }
  }, [isOpen, fetchStatus]);

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        setCookiesText(text);
        setFeedback(null);
      }
    } catch {
      setFeedback({
        text: 'Clipboard access denied by browser. Please paste directly into the box with Cmd+V / Ctrl+V.',
        error: true,
      });
    }
  };

  const handleSave = async () => {
    const trimmed = cookiesText.trim();
    if (!trimmed) {
      setFeedback({ text: 'Please paste your cookies text first.', error: true });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const res = await api.saveCookies(trimmed);
      if (res.ok) {
        setFeedback({
          text: `${res.message}! yt-dlp on the server will automatically use these cookies for all future trailer downloads.`,
        });
        setCookiesText('');
        fetchStatus();
        onSuccess?.();
      } else {
        setFeedback({ text: res.message || 'Failed to save cookies', error: true });
      }
    } catch (err: any) {
      setFeedback({
        text: err?.message || 'Failed to save cookies to server',
        error: true,
      });
    } finally {
      setSaving(false);
    }
  };

  const lineCount = cookiesText
    ? cookiesText.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length
    : 0;

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto">
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className="relative w-full max-w-2xl overflow-hidden rounded-3xl border border-warm-faint bg-surface-500 shadow-2xl my-8"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-warm-faint px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-accent/15 border border-accent/30 text-accent-light">
              <ServerIcon className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-display text-lg text-warm font-semibold">YouTube Cookies (yt-dlp)</h3>
              <p className="text-xs text-warm-subtle">
                Bypass YouTube bot checks and datacenter IP blocks during trailer downloads
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-xl p-2 text-warm-subtle hover:bg-white/5 hover:text-warm transition-colors"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Status Banner */}
          <div className="rounded-2xl border border-warm-faint bg-white/[0.02] p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                Server Status
              </span>
              <button
                onClick={fetchStatus}
                disabled={loading}
                className="flex items-center gap-1 text-xs text-accent-light hover:underline disabled:opacity-50"
              >
                <ArrowPathIcon className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                <span>{loading ? 'Checking…' : 'Refresh'}</span>
              </button>
            </div>

            {status?.present ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-emerald-300 font-medium">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  Cookies Installed
                </span>
                <span className="text-warm/80 font-mono">
                  {status.cookie_count} cookies ({Math.round(status.byte_size / 1024)} KB)
                </span>
                {status.updated_at && (
                  <span className="text-warm-subtle">
                    · Updated {timeAgo(status.updated_at)}
                  </span>
                )}
                {status.path && (
                  <span className="w-full text-warm-subtle font-mono text-[11px] truncate">
                    Path: {status.path}
                  </span>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-2 text-xs text-amber-300">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-medium">
                  No cookies installed
                </span>
                <span className="text-warm-subtle">
                  YouTube may block datacenter IPs with "Sign in to confirm you're not a bot"
                </span>
              </div>
            )}
          </div>

          {/* Quick Guide Toggle */}
          <div className="rounded-xl border border-warm-faint bg-white/[0.01]">
            <button
              type="button"
              onClick={() => setShowGuide(!showGuide)}
              className="w-full flex items-center justify-between px-4 py-2.5 text-xs text-warm-subtle hover:text-warm transition-colors"
            >
              <span className="font-semibold text-accent-light">
                {showGuide ? 'Hide instructions' : 'How to export cookies from your browser'}
              </span>
              <span className="text-[11px] opacity-70">Takes ~30 seconds</span>
            </button>
            <AnimatePresence>
              {showGuide && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  className="px-4 pb-4 text-xs text-warm/80 space-y-2 border-t border-warm-faint/40 pt-3"
                >
                  <ol className="list-decimal list-inside space-y-1.5 leading-relaxed">
                    <li>
                      Install the browser extension{' '}
                      <span className="font-semibold text-warm">"Get cookies.txt LOCALLY"</span> (available on Chrome, Brave, Firefox, Edge).
                    </li>
                    <li>
                      Go to <span className="font-mono text-accent-light">youtube.com</span> while logged into your Google/YouTube account.
                    </li>
                    <li>
                      Click the extension icon in your toolbar and click <span className="font-semibold text-warm">Export</span> (or copy text).
                    </li>
                    <li>
                      Paste the entire Netscape cookie contents into the box below and click <span className="font-semibold text-accent-light">Save Cookies to VPS</span>.
                    </li>
                  </ol>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Input Area */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-semibold text-warm">
                Paste Cookies Content (Netscape format)
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handlePasteClipboard}
                  className="rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent-light hover:bg-accent/20 active:scale-95 transition-all flex items-center gap-1"
                >
                  <PlusIcon className="h-3 w-3" />
                  <span>Paste from Clipboard</span>
                </button>
                {cookiesText && (
                  <button
                    type="button"
                    onClick={() => setCookiesText('')}
                    className="rounded-lg border border-warm-faint px-2 py-1 text-xs text-warm-subtle hover:text-warm transition-colors"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            <textarea
              rows={8}
              className="w-full rounded-2xl border border-warm-faint bg-surface-400 p-3 font-mono text-xs text-warm placeholder-warm-subtle/50 focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent transition-all resize-y"
              placeholder={`# Netscape HTTP Cookie File\n# Paste cookies exported from YouTube here...\n.youtube.com\tTRUE\t/\tTRUE\t1772439200\tLOGIN_INFO\t...\n.youtube.com\tTRUE\t/\tTRUE\t1772439200\tVISITOR_INFO1_LIVE\t...`}
              value={cookiesText}
              onChange={(e) => setCookiesText(e.target.value)}
            />

            <div className="flex items-center justify-between mt-1 text-[11px] text-warm-subtle">
              <span>
                {lineCount > 0
                  ? `Detected ~${lineCount} cookie entries`
                  : 'Empty — paste exported Netscape cookies'}
              </span>
              <span>{cookiesText.length.toLocaleString()} characters</span>
            </div>
          </div>

          {/* Feedback Msg */}
          {feedback && (
            <div
              className={`rounded-2xl border p-4 text-xs font-medium ${
                feedback.error
                  ? 'border-red-400/30 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* Actions */}
          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-warm-faint px-4 py-2 text-sm text-warm-subtle hover:bg-white/5 hover:text-warm transition-colors"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || !cookiesText.trim()}
              className="flex items-center gap-2 rounded-xl bg-accent px-5 py-2 text-sm font-semibold text-surface-900 shadow-md transition-all hover:bg-accent-light active:scale-95 disabled:opacity-50 disabled:pointer-events-none"
            >
              <CheckIcon className="h-4 w-4" />
              <span>{saving ? 'Saving to VPS…' : 'Save Cookies to VPS'}</span>
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  );
}
