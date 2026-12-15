import { useState } from 'react';
import { api, ApiError } from '../api';
import type {
  AcquireSearchResponse,
  AcquireResolveResponse,
  AcquireMatch,
  AcquireLink,
} from '../api';
import { formatBytes } from '../lib/format';
import {
  MagnifyingGlassIcon,
  CloudDownloadIcon,
  ServerIcon,
  ArrowPathIcon,
  CheckCircleIcon,
  XCircleIcon,
  ExclamationTriangleIcon,
} from './Icons';

/**
 * Acquire -- search an external source (HDHub4u via the VPS resolver),
 * resolve a title to verified direct links, then send the chosen link into
 * the existing Remote Ingest pipeline (runner -> HF bucket -> VPS sync).
 */

const QUALITIES = ['Auto', '4K', '1080p', '720p', '480p'];

function scoreClass(score: number): string {
  if (score >= 0.85) return 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200';
  if (score >= 0.55) return 'border-accent/40 bg-accent/15 text-accent-light';
  return 'border-warm-faint bg-white/[0.06] text-warm-subtle';
}

/** Best-effort "movies/Title (Year)" from a site match title like
 *  "Fighter (2024) WEB-DL [Hindi DD5.1] 1080p ...". */
function suggestFolder(match: AcquireMatch | undefined, title?: string | null): string {
  const raw = (match?.title || title || '').trim();
  if (!raw) return 'movies';
  const m = raw.match(/^(.*?)\s*\((\d{4})\)/);
  if (m && m[1].trim()) return `movies/${m[1].trim()} (${m[2]})`;
  const cleaned = raw
    .replace(/\b(1080p|720p|480p|2160p|4K|WEB-DL|WEBRip|BluRay|HDRip|HDTV|x264|x265|HEVC|AAC|DDP\d?(\.\d)?|DD\d?(\.\d)?|ESub|ESubs|Hindi|Dual Audio)\b.*/i, '')
    .trim();
  return `movies/${cleaned || raw}`;
}

export default function Acquire() {
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchRes, setSearchRes] = useState<AcquireSearchResponse | null>(null);
  const [selected, setSelected] = useState<AcquireMatch | null>(null);
  const [quality, setQuality] = useState('Auto');
  const [resolving, setResolving] = useState(false);
  const [resolveRes, setResolveRes] = useState<AcquireResolveResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [chosenLink, setChosenLink] = useState<AcquireLink | null>(null);
  const [targetFolder, setTargetFolder] = useState('');
  const [folderTouched, setFolderTouched] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchMsg, setDispatchMsg] = useState<{ text: string; error?: boolean } | null>(null);

  const search = async () => {
    const q = query.trim();
    if (!q || searching) return;
    setSearching(true);
    setError(null);
    setSearchRes(null);
    setSelected(null);
    setResolveRes(null);
    setChosenLink(null);
    try {
      const res = await api.acquireSearch(q);
      if (res.error) {
        setError(res.error);
      } else {
        setSearchRes(res);
        const first = res.matches?.[0] ?? null;
        setSelected(first);
        if (!folderTouched) setTargetFolder(suggestFolder(first ?? undefined));
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setSearching(false);
    }
  };

  const resolve = async (match: AcquireMatch | null = selected) => {
    if (!match || resolving) return;
    setResolving(true);
    setError(null);
    setResolveRes(null);
    setChosenLink(null);
    setDispatchMsg(null);
    try {
      const res = await api.acquireResolve(
        match.url || match.title,
        quality === 'Auto' ? undefined : quality
      );
      setResolveRes(res);
      if (res.error) setError(res.error);
      if (!folderTouched) {
        setTargetFolder(suggestFolder(res.match ?? match ?? undefined, res.title));
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setResolving(false);
    }
  };

  const sendToIngest = async () => {
    if (!chosenLink || dispatching) return;
    setDispatching(true);
    setDispatchMsg(null);
    try {
      const res = await api.dispatchIngest({
        url: chosenLink.url,
        target_folder: targetFolder.trim() || suggestFolder(selected ?? undefined),
        extract_archives: false,
        resync_vps: true,
      });
      setDispatchMsg({ text: res.message || 'Remote ingest dispatched.' });
    } catch (e) {
      setDispatchMsg({ text: e instanceof ApiError ? e.message : String(e), error: true });
    } finally {
      setDispatching(false);
    }
  };

  const qualities = resolveRes?.qualities ?? [];

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Search / matches */}
      <div className="rounded-2xl border border-warm-faint bg-surface-500/60 p-6 backdrop-blur-xl">
        <h2 className="font-display text-xl text-warm">Acquire</h2>
        <p className="mt-1 text-sm text-warm-subtle">
          Find a title on an external source, resolve its direct links, and send
          one straight into the ingest pipeline.
        </p>

        <div className="mt-6 flex gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()}
            placeholder="Movie name, IMDb id (tt...) or page URL"
            className="min-w-0 flex-1 rounded-xl border border-warm-faint bg-black/30 px-4 py-2.5 text-sm text-warm placeholder:text-warm-subtle/50 focus:border-accent/50 focus:outline-none"
          />
          <button
            onClick={search}
            disabled={!query.trim() || searching}
            className="flex items-center gap-2 rounded-xl border border-accent/40 bg-accent/15 px-4 py-2.5 text-sm font-semibold text-accent-light transition-all hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {searching ? (
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-accent-light/30 border-t-accent-light" />
            ) : (
              <MagnifyingGlassIcon className="h-4 w-4" />
            )}
            Search
          </button>
        </div>

        {searchRes?.imdb && (
          <p className="mt-3 text-xs text-warm-subtle">
            IMDb: <span className="text-warm">{searchRes.imdb.title}</span>
            {searchRes.imdb.year ? ` (${searchRes.imdb.year})` : ''}
            {searchRes.domain ? <span className="ml-2 opacity-60">· {searchRes.domain}</span> : null}
          </p>
        )}

        {searchRes && (searchRes.matches?.length ?? 0) === 0 && (
          <p className="mt-6 rounded-xl border border-warm-faint bg-black/20 px-4 py-3 text-sm text-warm-subtle">
            No matches on the source. Try a shorter title or an IMDb id.
          </p>
        )}

        <div className="mt-4 space-y-2">
          {(searchRes?.matches ?? []).map((m) => (
            <button
              key={m.url + m.title}
              onClick={() => {
                setSelected(m);
                if (!folderTouched) setTargetFolder(suggestFolder(m));
              }}
              className={`flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition-all ${
                selected?.url === m.url
                  ? 'border-accent/50 bg-accent/10'
                  : 'border-warm-faint bg-black/20 hover:bg-white/[0.04]'
              }`}
            >
              <span className={`shrink-0 rounded-lg border px-2 py-0.5 font-mono text-[10px] font-bold ${scoreClass(m.score)}`}>
                {m.score.toFixed(2)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-warm">{m.title}</span>
                <span className="block truncate font-mono text-[10px] text-warm-subtle/60">{m.url}</span>
              </span>
            </button>
          ))}
        </div>

        {selected && (
          <div className="mt-5 flex items-center gap-2 border-t border-warm-faint/50 pt-5">
            <select
              value={quality}
              onChange={(e) => setQuality(e.target.value)}
              className="rounded-xl border border-warm-faint bg-black/30 px-3 py-2.5 text-sm text-warm focus:border-accent/50 focus:outline-none"
            >
              {QUALITIES.map((q) => (
                <option key={q} value={q}>{q === 'Auto' ? 'Best quality' : q}</option>
              ))}
            </select>
            <button
              onClick={() => resolve()}
              disabled={resolving}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-accent/40 bg-accent/15 px-4 py-2.5 text-sm font-semibold text-accent-light transition-all hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {resolving ? (
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-accent-light/30 border-t-accent-light" />
              ) : (
                <ArrowPathIcon className="h-4 w-4" />
              )}
              {resolving ? 'Resolving…' : 'Resolve links'}
            </button>
          </div>
        )}

        {error && (
          <p className="mt-4 flex items-start gap-2 rounded-xl border border-red-400/20 bg-red-500/[0.06] px-4 py-2.5 text-xs text-red-300">
            <ExclamationTriangleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {error}
          </p>
        )}
      </div>

      {/* Resolved qualities / links */}
      <div className="rounded-2xl border border-warm-faint bg-surface-500/60 p-6 backdrop-blur-xl">
        {!resolveRes && !resolving && (
          <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/[0.04] text-warm-subtle/50">
              <ServerIcon className="h-6 w-6" />
            </div>
            <p className="mt-3 text-sm text-warm-subtle">
              Pick a match and resolve to see qualities and mirrors.
            </p>
          </div>
        )}

        {resolving && (
          <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
            <p className="mt-3 text-sm text-warm-subtle">Walking the chain…</p>
          </div>
        )}

        {resolveRes && !resolving && (
          <div>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="truncate font-display text-lg text-warm">
                  {resolveRes.title || resolveRes.match?.title || resolveRes.query}
                </h3>
                {resolveRes.fallback && (
                  <p className="mt-0.5 text-[11px] uppercase tracking-widest text-amber-300/80">
                    via {resolveRes.fallback}
                  </p>
                )}
              </div>
              {resolveRes.domain && (
                <span className="shrink-0 rounded-lg border border-warm-faint bg-white/[0.04] px-2 py-1 font-mono text-[10px] text-warm-subtle">
                  {resolveRes.domain}
                </span>
              )}
            </div>

            {qualities.length === 0 && !resolveRes.error && (
              <p className="mt-6 rounded-xl border border-warm-faint bg-black/20 px-4 py-3 text-sm text-warm-subtle">
                No usable links resolved for this title.
              </p>
            )}

            <div className="mt-4 space-y-3">
              {qualities.map((ql, qi) => (
                <div key={`${ql.label}-${qi}`} className="rounded-xl border border-warm-faint bg-black/20 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-lg border border-accent/40 bg-accent/15 px-2 py-0.5 text-[10px] font-bold text-accent-light">
                      {ql.label || 'unknown'}
                    </span>
                    <span className="text-[11px] text-warm-subtle">{ql.server}</span>
                    {ql.size_bytes ? (
                      <span className="text-[11px] text-warm-subtle">· {formatBytes(ql.size_bytes)}</span>
                    ) : null}
                    <span className="ml-auto font-mono text-[10px] text-warm-subtle/60">{ql.resolved_via}</span>
                  </div>

                  {ql.links.length === 0 && (
                    <p className="mt-2 text-xs text-warm-subtle/70">No mirrors.</p>
                  )}

                  <div className="mt-2 space-y-1.5">
                    {ql.links.map((l) => (
                      <div
                        key={l.url}
                        className={`flex items-center gap-2 rounded-lg border px-3 py-2 ${
                          chosenLink?.url === l.url
                            ? 'border-accent/50 bg-accent/10'
                            : 'border-warm-faint/60 bg-white/[0.02]'
                        }`}
                      >
                        <span className="shrink-0 text-[11px] font-semibold text-warm">{l.name}</span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-warm-subtle/60" title={l.url}>
                          {l.url}
                        </span>
                        <button
                          onClick={() => {
                            setChosenLink(l);
                            setDispatchMsg(null);
                            if (!folderTouched) {
                              setTargetFolder(suggestFolder(resolveRes.match ?? selected ?? undefined, resolveRes.title));
                            }
                          }}
                          className={`shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-all ${
                            chosenLink?.url === l.url
                              ? 'border-accent bg-accent/25 text-accent-light'
                              : 'border-warm-faint text-warm-subtle hover:bg-white/[0.06] hover:text-warm'
                          }`}
                        >
                          {chosenLink?.url === l.url ? 'Selected' : 'Use'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {chosenLink && (
              <div className="mt-5 rounded-xl border border-accent/30 bg-accent/[0.06] p-4">
                <label className="block text-[10px] uppercase tracking-widest text-warm-subtle">
                  Target folder in the bucket
                </label>
                <input
                  value={targetFolder}
                  onChange={(e) => {
                    setTargetFolder(e.target.value);
                    setFolderTouched(true);
                  }}
                  placeholder="movies/Title (Year)"
                  className="mt-2 w-full rounded-xl border border-warm-faint bg-black/30 px-4 py-2.5 font-mono text-xs text-warm placeholder:text-warm-subtle/50 focus:border-accent/50 focus:outline-none"
                />
                <button
                  onClick={sendToIngest}
                  disabled={dispatching || !targetFolder.trim()}
                  className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl border border-accent/40 bg-accent/20 px-4 py-3 text-sm font-semibold text-accent-light transition-all hover:bg-accent/30 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {dispatching ? (
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-accent-light/30 border-t-accent-light" />
                  ) : (
                    <CloudDownloadIcon className="h-4 w-4" />
                  )}
                  {dispatching ? 'Dispatching…' : 'Send to Remote Ingest'}
                </button>

                {dispatchMsg && (
                  <p
                    className={`mt-3 flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${
                      dispatchMsg.error
                        ? 'border border-red-400/20 bg-red-500/[0.06] text-red-300'
                        : 'border border-emerald-400/20 bg-emerald-500/[0.06] text-emerald-300'
                    }`}
                  >
                    {dispatchMsg.error ? (
                      <XCircleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <CheckCircleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    )}
                    {dispatchMsg.text}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}