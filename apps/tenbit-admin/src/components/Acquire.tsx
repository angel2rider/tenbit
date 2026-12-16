import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type {
  AcquireSearchResponse,
  AcquireResolveResponse,
  AcquireMatch,
  AcquireLink,
  AcquireQuality,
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
  TrashIcon,
} from './Icons';

/**
 * Acquire -- search an external source (HDHub4u via the VPS resolver),
 * resolve a title to verified direct links, and send one or MANY of them
 * into a single Remote Ingest run.
 *
 * The ingest workflow accepts one URL per line with a per-line mapping
 * (`URL -> target_folder`), so the batch is dispatched as one run and every
 * movie still lands in its own bucket folder.
 */

const QUALITIES = ['Auto', '4K', '1080p', '720p', '480p'];

interface BatchItem {
  url: string;
  label: string;
  folder: string;
}

interface CatalogEntry {
  title: string;
  year?: number;
  kind: 'Movie' | 'Series';
  hidden: boolean;
}

/** "Prey (2022) BluRay [Hindi...] 1080p" -> { title: "Prey", year: 2022 } */
function parseTitleYear(raw: string): { title: string; year?: number } {
  const m = (raw || '').match(/^(.*?)\s*\((\d{4})\)/);
  if (m) return { title: m[1].trim(), year: Number(m[2]) };
  return { title: (raw || '').trim().replace(/\s*\[.*$/, ''), year: undefined };
}

/** Loose comparison key: lowercase alphanumerics only, single spaces. */
function normTitle(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The catalog entry for a title, when we already own it. A shared title with
 *  a different known year is a different film, so it does not count. */
function catalogEntryFor(
  catalog: CatalogEntry[] | null,
  title: string | undefined,
  year?: number
): CatalogEntry | null {
  if (!catalog || !title) return null;
  const n = normTitle(title);
  if (!n) return null;
  const hits = catalog.filter((c) => normTitle(c.title) === n);
  if (!hits.length) return null;
  if (year) {
    return hits.find((c) => c.year === year) ?? hits.find((c) => !c.year) ?? null;
  }
  return hits[0];
}

function LibraryBadge({ entry }: { entry: CatalogEntry | null }) {
  if (!entry) return null;
  return (
    <span
      className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${
        entry.hidden
          ? 'bg-amber-500/15 text-amber-300'
          : 'bg-emerald-500/15 text-emerald-300'
      }`}
      title={entry.hidden ? 'Already in the catalog, but hidden' : 'Already in the catalog'}
    >
      {entry.hidden ? 'Hidden' : 'In library'} · {entry.kind}
    </span>
  );
}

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

/** Host hint shown next to a mirror: the chain cannot promise any of these,
 *  but Range-capable direct hosts are the ones that ingest cleanly. */
function mirrorHint(url: string): { text: string; tone: 'good' | 'warn' | 'meh' } {
  const u = url.toLowerCase();
  if (u.includes('r2.cloudflarestorage.com') || u.includes('r2.dev'))
    return { text: 'R2 direct', tone: 'good' };
  if (u.includes('workers.dev')) return { text: 'direct', tone: 'good' };
  if (u.includes('googleusercontent.com'))
    return { text: 'single stream · quota-limited', tone: 'warn' };
  if (u.includes('transfer.it') || u.includes('snvhost'))
    return { text: 'landing page, not a file', tone: 'warn' };
  if (u.includes('pixeldrain')) return { text: 'third-party', tone: 'meh' };
  return { text: 'mirror', tone: 'meh' };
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

  const [batch, setBatch] = useState<BatchItem[]>([]);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchMsg, setDispatchMsg] = useState<{ text: string; error?: boolean } | null>(null);

  // The catalog, fetched once, so search results can be checked against what
  // is already in the library (null while loading / when the panel is offline).
  const [catalog, setCatalog] = useState<CatalogEntry[] | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      const entries: CatalogEntry[] = [];
      const [mv, sv] = await Promise.allSettled([api.movies(), api.shows()]);
      if (mv.status === 'fulfilled') {
        for (const m of mv.value.movies) {
          entries.push({ title: m.title, year: m.year || undefined, kind: 'Movie', hidden: m.hidden });
        }
      }
      if (sv.status === 'fulfilled') {
        for (const s of sv.value.shows) {
          entries.push({ title: s.title, year: s.firstAirYear || undefined, kind: 'Series', hidden: s.hidden });
        }
      }
      if (alive) setCatalog(entries);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const batchHas = useMemo(() => new Set(batch.map((b) => b.url)), [batch]);

  const search = async () => {
    const q = query.trim();
    if (!q || searching) return;
    setSearching(true);
    setError(null);
    setSearchRes(null);
    setSelected(null);
    setResolveRes(null);
    try {
      const res = await api.acquireSearch(q);
      if (res.error) {
        setError(res.error);
      } else {
        setSearchRes(res);
        setSelected(res.matches?.[0] ?? null);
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
    setDispatchMsg(null);
    try {
      const res = await api.acquireResolve(
        match.url || match.title,
        quality === 'Auto' ? undefined : quality
      );
      setResolveRes(res);
      if (res.error) setError(res.error);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setResolving(false);
    }
  };

  const addToBatch = (link: AcquireLink, ql: AcquireQuality | undefined) => {
    if (batchHas.has(link.url)) return;
    const base = suggestFolder(resolveRes?.match ?? selected ?? undefined, resolveRes?.title);
    const label = [resolveRes?.title || selected?.title || 'Untitled', ql?.label]
      .filter(Boolean)
      .join(' · ');
    setBatch((prev) => [...prev, { url: link.url, label, folder: base }]);
    setDispatchMsg(null);
  };

  const removeFromBatch = (url: string) => {
    setBatch((prev) => prev.filter((b) => b.url !== url));
  };

  const setBatchFolder = (url: string, folder: string) => {
    setBatch((prev) => prev.map((b) => (b.url === url ? { ...b, folder } : b)));
  };

  const sendBatch = async () => {
    if (!batch.length || dispatching) return;
    const incomplete = batch.find((b) => !b.folder.trim());
    if (incomplete) {
      setDispatchMsg({ text: 'Every queued movie needs a target folder.', error: true });
      return;
    }
    setDispatching(true);
    setDispatchMsg(null);
    try {
      // One line per movie, each with its own destination:
      //   URL -> movies/Title (Year)
      // parse_ingest_items() in the runner script honours the per-line mapping,
      // so a single run ingests every movie into its own folder.
      const urlLines = batch.map((b) => `${b.url} -> ${b.folder.trim()}`).join('\n');
      const res = await api.dispatchIngest({
        url: urlLines,
        target_folder: 'movies',
        extract_archives: false,
        resync_vps: true,
      });
      setDispatchMsg({ text: res.message || `Dispatched ${batch.length} movie(s) to Remote Ingest.` });
      setBatch([]);
    } catch (e) {
      setDispatchMsg({ text: e instanceof ApiError ? e.message : String(e), error: true });
    } finally {
      setDispatching(false);
    }
  };

  const qualities = resolveRes?.qualities ?? [];

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Search / matches */}
        <div className="rounded-2xl border border-warm-faint bg-surface-500/60 p-6 backdrop-blur-xl">
          <h2 className="font-display text-xl text-warm">Acquire</h2>
          <p className="mt-1 text-sm text-warm-subtle">
            Find titles on an external source, resolve their direct links, and
            queue one or many into a single ingest run.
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
                onClick={() => setSelected(m)}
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
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm text-warm">{m.title}</span>
                    {(() => {
                      const { title, year } = parseTitleYear(m.title);
                      return <LibraryBadge entry={catalogEntryFor(catalog, title, year)} />;
                    })()}
                  </span>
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
                  <div className="flex items-center gap-2">
                    <h3 className="truncate font-display text-lg text-warm">
                      {resolveRes.title || resolveRes.match?.title || resolveRes.query}
                    </h3>
                    {(() => {
                      const raw = resolveRes.match?.title || resolveRes.title || '';
                      const { title, year } = parseTitleYear(raw);
                      return <LibraryBadge entry={catalogEntryFor(catalog, title, year)} />;
                    })()}
                  </div>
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
                      {ql.links.map((l) => {
                        const added = batchHas.has(l.url);
                        const hint = mirrorHint(l.url);
                        return (
                          <div
                            key={l.url}
                            className={`flex items-center gap-2 rounded-lg border px-3 py-2 ${
                              added
                                ? 'border-accent/50 bg-accent/10'
                                : 'border-warm-faint/60 bg-white/[0.02]'
                            }`}
                          >
                            <span className="shrink-0 text-[11px] font-semibold text-warm">{l.name}</span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${
                                hint.tone === 'good'
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : hint.tone === 'warn'
                                    ? 'bg-amber-500/15 text-amber-300'
                                    : 'bg-white/[0.06] text-warm-subtle'
                              }`}
                            >
                              {hint.text}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-warm-subtle/60" title={l.url}>
                              {l.url}
                            </span>
                            <button
                              onClick={() => addToBatch(l, ql)}
                              disabled={added}
                              className={`shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                added
                                  ? 'border-accent bg-accent/25 text-accent-light'
                                  : 'border-warm-faint text-warm-subtle hover:bg-white/[0.06] hover:text-warm'
                              }`}
                            >
                              {added ? 'Queued' : '+ Queue'}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Batch */}
      {(batch.length > 0 || dispatchMsg) && (
        <div className="rounded-2xl border border-accent/30 bg-accent/[0.06] p-6 backdrop-blur-xl">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-display text-lg text-warm">
              Ingest batch
              <span className="ml-2 rounded-lg border border-accent/40 bg-accent/15 px-2 py-0.5 text-xs font-bold text-accent-light">
                {batch.length}
              </span>
            </h3>
            <button
              onClick={sendBatch}
              disabled={dispatching || batch.length === 0}
              className="flex items-center gap-2 rounded-xl border border-accent/40 bg-accent/20 px-4 py-2.5 text-sm font-semibold text-accent-light transition-all hover:bg-accent/30 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {dispatching ? (
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-accent-light/30 border-t-accent-light" />
              ) : (
                <CloudDownloadIcon className="h-4 w-4" />
              )}
              {dispatching ? 'Dispatching…' : `Send ${batch.length || ''} to Remote Ingest`}
            </button>
          </div>
          <p className="mt-1 text-xs text-warm-subtle">
            One workflow run ingests every queued movie into its own folder.
          </p>

          <div className="mt-4 space-y-2">
            {batch.map((b, i) => (
              <div key={b.url} className="flex flex-wrap items-center gap-3 rounded-xl border border-warm-faint bg-black/20 px-4 py-3">
                <span className="w-6 shrink-0 text-center font-mono text-xs text-warm-subtle">{i + 1}</span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-warm">{b.label}</p>
                  <p className="truncate font-mono text-[10px] text-warm-subtle/60" title={b.url}>{b.url}</p>
                </div>
                <input
                  value={b.folder}
                  onChange={(e) => setBatchFolder(b.url, e.target.value)}
                  placeholder="movies/Title (Year)"
                  className="w-full max-w-xs rounded-lg border border-warm-faint bg-black/30 px-3 py-1.5 font-mono text-xs text-warm focus:border-accent/50 focus:outline-none"
                />
                <button
                  onClick={() => removeFromBatch(b.url)}
                  className="shrink-0 rounded-lg border border-warm-faint p-2 text-warm-subtle transition-all hover:border-red-400/30 hover:text-red-300"
                  title="Remove from batch"
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>

          {dispatchMsg && (
            <p
              className={`mt-4 flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${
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
  );
}