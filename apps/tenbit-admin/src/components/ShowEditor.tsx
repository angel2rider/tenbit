import { useCallback, useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api, ApiError } from '../api';
import type { TvShowView, TmdbSearchHit, ShowOverride } from '../api';
import { bustArtwork, formatBytes, formatDuration, formatResolution } from '../lib/format';

interface LocalDraft {
  title: string;
  firstAirYear: string;
  tmdbId: string;
  overview: string;
  genres: string;
  rating: string;
  badges: string;
  poster: string;
  backdrop: string;
}

export default function ShowEditor({
  showId,
  onBack,
  onSaved,
}: {
  showId: string;
  onBack: () => void;
  onSaved: () => Promise<void>;
}) {
  const [show, setShow] = useState<TvShowView | null>(null);
  const [draft, setDraft] = useState<LocalDraft | null>(null);
  const [selectedSeasonNum, setSelectedSeasonNum] = useState<number>(1);
  const [overridden, setOverridden] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  const [artVersion, setArtVersion] = useState(Date.now().toString());

  // Edit Metadata Modal
  const [editModalOpen, setEditModalOpen] = useState(false);

  // TMDb rematch state
  const [rematchModalOpen, setRematchModalOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchYear, setSearchYear] = useState('');
  const [searchResults, setSearchResults] = useState<TmdbSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.show(showId);
      const s = res.show;
      setShow(s);
      setOverridden(s.overridden);
      setHidden(s.hidden);
      setDraft({
        title: s.title,
        firstAirYear: s.firstAirYear > 0 ? String(s.firstAirYear) : '',
        tmdbId: s.tmdbId ? String(s.tmdbId) : '',
        overview: s.overview ?? '',
        genres: (s.genres ?? []).join(', '),
        rating: s.rating ? String(s.rating) : '',
        badges: (s.badges ?? []).join(', '),
        poster: s.poster ?? '',
        backdrop: s.backdrop ?? '',
      });
      if (s.seasons && s.seasons.length > 0) {
        setSelectedSeasonNum(s.seasons[0].seasonNumber);
      }
      setArtVersion(Date.now().toString());
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
      else setError('Failed to load TV show');
    } finally {
      setLoading(false);
    }
  }, [showId]);

  useEffect(() => {
    load();
  }, [load]);

  const patch = async (p: Partial<ShowOverride>) => {
    try {
      await api.patchShow(showId, p);
      setOverridden(true);
      setFlash('✓ Saved — updating live site…');
      setTimeout(() => setFlash(''), 3000);
      await onSaved();
      try {
        await api.publish();
        setFlash('✓ Published to live site — no sync needed');
      } catch (e) {
        setFlash(e instanceof ApiError ? `⚠ Saved, but publish failed: ${e.message}` : '⚠ Saved, but publish failed');
      }
      setTimeout(() => setFlash(''), 4000);
      await load();
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    }
  };

  const deleteOverride = async () => {
    if (!confirm('Revert all manual edits for this show? Auto-detected metadata will be restored.')) return;
    try {
      await api.deleteShowOverride(showId);
      setOverridden(false);
      setFlash('✓ Override deleted');
      setTimeout(() => setFlash(''), 3000);
      await onSaved();
      await api.publish();
      await load();
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    }
  };

  const handleSaveDraft = async () => {
    if (!draft) return;
    const genres = draft.genres
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const badges = draft.badges
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const year = draft.firstAirYear ? parseInt(draft.firstAirYear, 10) : undefined;
    const tmdbId = draft.tmdbId ? parseInt(draft.tmdbId, 10) : undefined;
    const rating = draft.rating ? parseFloat(draft.rating) : undefined;

    await patch({
      title: draft.title.trim() || undefined,
      firstAirYear: Number.isFinite(year) ? year : undefined,
      tmdbId: Number.isFinite(tmdbId) ? tmdbId : undefined,
      overview: draft.overview.trim() || undefined,
      genres: genres.length > 0 ? genres : undefined,
      rating: Number.isFinite(rating) ? rating : undefined,
      poster: draft.poster.trim() || undefined,
      backdrop: draft.backdrop.trim() || undefined,
      badges: badges.length > 0 ? badges : undefined,
    });
    setEditModalOpen(false);
  };

  const doSearch = async () => {
    if (!searchQ.trim()) return;
    setSearching(true);
    try {
      const res = await api.tmdbSearchTv(searchQ.trim(), searchYear ? parseInt(searchYear, 10) : undefined);
      setSearchResults(res.results);
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    } finally {
      setSearching(false);
    }
  };

  const doRematch = async (tmdbId: number) => {
    try {
      setSearching(true);
      const res = await api.tmdbRematchTv(showId, tmdbId);
      setFlash(`✓ ${res.message}`);
      setRematchModalOpen(false);
      setSearchResults([]);
      await onSaved();
      await load();
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    } finally {
      setSearching(false);
    }
  };

  if (loading) {
    return <p className="py-16 text-center text-warm-subtle">Loading show details…</p>;
  }

  if (error || !show) {
    return (
      <div className="space-y-4">
        <button onClick={onBack} className="btn-ghost">
          ← Back to library
        </button>
        <p className="rounded-2xl border border-red-400/20 bg-red-500/10 p-6 text-red-300">
          {error || 'Show not found'}
        </p>
      </div>
    );
  }

  const selectedSeason = show.seasons.find((s) => s.seasonNumber === selectedSeasonNum) || show.seasons[0];
  const totalEpisodes = show.seasons.reduce((acc, sn) => acc + (sn.episodes || []).length, 0);

  return (
    <div className="space-y-8">
      {/* Top action bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <button onClick={onBack} className="btn-ghost flex items-center gap-2">
          <span>←</span> Back to library
        </button>
        <div className="flex flex-wrap items-center gap-3">
          {flash && (
            <span className="rounded-full border border-emerald-400/30 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-300">
              {flash}
            </span>
          )}
          <button
            onClick={() => setEditModalOpen(true)}
            className="rounded-xl border border-accent/40 bg-accent/10 px-4 py-2 text-xs font-semibold text-accent-light transition-all hover:bg-accent/20"
          >
            ✎ Edit metadata
          </button>
          <button
            onClick={() => {
              setSearchQ(show.title);
              setSearchYear(show.firstAirYear > 0 ? String(show.firstAirYear) : '');
              setRematchModalOpen(true);
            }}
            className="rounded-xl border border-warm-faint bg-surface-300 px-4 py-2 text-xs font-semibold text-warm transition-all hover:bg-surface-400"
          >
            🔍 TMDb Rematch
          </button>
          <button
            onClick={() => patch({ hidden: !hidden })}
            className={`rounded-xl border px-4 py-2 text-xs font-semibold transition-all ${
              hidden
                ? 'border-red-400/50 bg-red-500/20 text-red-300'
                : 'border-warm-faint bg-surface-300 text-warm-subtle hover:text-warm'
            }`}
          >
            {hidden ? '👁 Hidden (click to unhide)' : 'Hide from site'}
          </button>
          {overridden && (
            <button
              onClick={deleteOverride}
              className="rounded-xl border border-red-400/30 px-3 py-2 text-xs text-red-300 transition-all hover:bg-red-500/10"
              title="Delete all manual overrides for this show"
            >
              Revert edits
            </button>
          )}
        </div>
      </div>

      {/* Hero card */}
      <div className="relative overflow-hidden rounded-3xl border border-warm-faint bg-surface-300">
        {/* Backdrop image */}
        {show.backdrop || show.tmdbBackdropUrl ? (
          <div className="absolute inset-0 z-0">
            <img
              src={bustArtwork(show.backdrop || show.tmdbBackdropUrl, artVersion)}
              alt=""
              className="h-full w-full object-cover opacity-20 filter blur-sm"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-surface-300 via-surface-300/80 to-transparent" />
          </div>
        ) : null}

        <div className="relative z-10 flex flex-col gap-6 p-6 sm:flex-row sm:p-8">
          {/* Poster */}
          <div className="aspect-[2/3] w-36 shrink-0 overflow-hidden rounded-2xl border border-warm-faint bg-surface-400 shadow-2xl sm:w-48">
            {show.poster || show.tmdbPosterUrl ? (
              <img
                src={bustArtwork(show.poster || show.tmdbPosterUrl, artVersion)}
                alt={show.title}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full items-center justify-center text-4xl">📺</div>
            )}
          </div>

          {/* Metadata */}
          <div className="flex-1 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="font-display text-3xl text-warm">{show.title}</h1>
              {overridden && (
                <span className="rounded-full border border-accent/50 bg-black/60 px-2.5 py-0.5 text-xs font-bold text-accent-light">
                  ✎ manual edits active
                </span>
              )}
              {hidden && (
                <span className="rounded-full border border-red-400/50 bg-black/60 px-2.5 py-0.5 text-xs font-bold text-red-300">
                  hidden
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-sm text-warm-subtle">
              {show.firstAirYear > 0 && <span>First aired {show.firstAirYear}</span>}
              <span>•</span>
              <span className="text-accent-light font-semibold">{show.seasons.length} Seasons</span>
              <span>•</span>
              <span>{totalEpisodes} Episodes</span>
              {show.rating ? (
                <>
                  <span>•</span>
                  <span className="text-yellow-400">⭐ {show.rating.toFixed(1)} TMDb</span>
                </>
              ) : null}
              {show.tmdbId ? (
                <>
                  <span>•</span>
                  <a
                    href={`https://www.themoviedb.org/tv/${show.tmdbId}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono text-xs text-accent-light/80 hover:underline"
                  >
                    TMDb #{show.tmdbId} ↗
                  </a>
                </>
              ) : null}
            </div>

            {/* Badges & Genres */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="chip !bg-purple-500/15 !text-purple-300 !border-purple-500/30">
                TV Series
              </span>
              {show.badges.map((b) => (
                <span key={b} className="chip">
                  {b}
                </span>
              ))}
              {(show.genres || []).map((g) => (
                <span key={g} className="chip !bg-white/5 !text-warm/80">
                  {g}
                </span>
              ))}
            </div>

            {/* Overview */}
            {show.overview ? (
              <p className="max-w-3xl pt-2 text-sm leading-relaxed text-warm/90">{show.overview}</p>
            ) : (
              <p className="pt-2 text-sm italic text-warm-subtle">No overview available.</p>
            )}
          </div>
        </div>
      </div>

      {/* Season Tabs */}
      <div className="space-y-4">
        <div className="flex items-center justify-between border-b border-warm-faint pb-3">
          <div className="flex flex-wrap items-center gap-2">
            {show.seasons.map((sn) => {
              const active = sn.seasonNumber === selectedSeasonNum;
              return (
                <button
                  key={sn.seasonNumber}
                  onClick={() => setSelectedSeasonNum(sn.seasonNumber)}
                  className={`rounded-xl px-4 py-2 text-sm font-semibold transition-all ${
                    active
                      ? 'bg-accent text-black shadow-lg shadow-accent/20'
                      : 'border border-warm-faint bg-surface-300 text-warm-subtle hover:bg-surface-400 hover:text-warm'
                  }`}
                >
                  Season {sn.seasonNumber} ({sn.episodes.length} eps)
                </button>
              );
            })}
          </div>
          <span className="text-xs font-mono text-warm-subtle">
            {selectedSeason?.episodes?.length || 0} episodes in Season {selectedSeasonNum}
          </span>
        </div>

        {/* Season Episodes List */}
        {selectedSeason && selectedSeason.episodes.length > 0 ? (
          <div className="grid gap-4">
            {selectedSeason.episodes.map((ep) => (
              <div
                key={ep.id}
                className="overflow-hidden rounded-2xl border border-warm-faint bg-surface-300 p-5 transition-all hover:border-warm-faint/80"
              >
                <div className="flex flex-col gap-5 sm:flex-row">
                  {/* Still thumbnail */}
                  <div className="relative aspect-[16/9] w-full shrink-0 overflow-hidden rounded-xl border border-warm-faint bg-surface-400 sm:w-56">
                    {ep.stillPath || ep.tmdbStillUrl ? (
                      <img
                        src={ep.tmdbStillUrl || ep.stillPath}
                        alt={ep.title}
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center text-2xl opacity-20">🎬</div>
                    )}
                    <span className="absolute bottom-2 left-2 rounded-md bg-black/80 px-2 py-0.5 font-mono text-[10px] font-bold text-accent-light">
                      E{String(ep.episodeNumber).padStart(2, '0')}
                    </span>
                    {ep.duration > 0 && (
                      <span className="absolute bottom-2 right-2 rounded-md bg-black/80 px-2 py-0.5 font-mono text-[10px] text-white/80">
                        {formatDuration(ep.duration)}
                      </span>
                    )}
                  </div>

                  {/* Episode Details */}
                  <div className="flex-1 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-display text-lg text-warm">
                        {ep.episodeNumber}. {ep.title}
                      </h3>
                      {ep.airDate && (
                        <span className="text-xs font-mono text-warm-subtle">
                          Aired {ep.airDate}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="chip !text-[9px] !bg-accent/15 !text-accent-light">
                        {formatResolution(ep.resolution)}
                      </span>
                      <span className="chip !text-[9px]">{ep.codec.toUpperCase()}</span>
                      {ep.hdr && <span className="chip !text-[9px] !bg-amber-500/10 !text-amber-300">HDR</span>}
                      {ep.dolbyVision && (
                        <span className="chip !text-[9px] !bg-amber-500/10 !text-amber-300">Dolby Vision</span>
                      )}
                      {ep.fileSize > 0 && (
                        <span className="chip !text-[9px] !bg-white/5 !text-warm/70">
                          {formatBytes(ep.fileSize)}
                        </span>
                      )}
                      {ep.rating ? (
                        <span className="text-xs text-yellow-400">⭐ {ep.rating.toFixed(1)}</span>
                      ) : null}
                    </div>

                    {ep.overview ? (
                      <p className="text-xs leading-relaxed text-warm/80">{ep.overview}</p>
                    ) : null}

                    {/* Stream file info */}
                    <div className="pt-2">
                      <p className="truncate font-mono text-[10px] text-warm-subtle/70">
                        📁 {ep.stream}
                      </p>
                    </div>

                    {/* Audio & Subtitle summary */}
                    <div className="flex flex-wrap items-center gap-4 pt-1 text-[11px] text-warm-subtle">
                      {ep.audioTracks.length > 0 && (
                        <span>
                          🔊 Audio:{' '}
                          <b className="text-warm">
                            {ep.audioTracks.map((a) => `${a.language.toUpperCase()} (${a.codec})`).join(', ')}
                          </b>
                        </span>
                      )}
                      {ep.subtitleTracks.length > 0 && (
                        <span>
                          💬 Subs:{' '}
                          <b className="text-warm">
                            {ep.subtitleTracks.map((s) => s.language.toUpperCase()).join(', ')}
                          </b>
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-8 text-center text-sm text-warm-subtle">No episodes in this season.</p>
        )}
      </div>

      {/* Edit Metadata Modal */}
      <AnimatePresence>
        {editModalOpen && draft && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-md"
            onClick={() => setEditModalOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.95, y: 10 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.95, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-warm-faint bg-surface-200 p-6 shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-warm-faint pb-4">
                <h3 className="font-display text-xl text-warm">Edit TV Show Metadata</h3>
                <button onClick={() => setEditModalOpen(false)} className="text-warm-subtle hover:text-warm">
                  ✕
                </button>
              </div>

              <div className="space-y-4 pt-4">
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Title
                  </label>
                  <input
                    className="input w-full"
                    value={draft.title}
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  />
                </div>

                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                      First Air Year
                    </label>
                    <input
                      className="input w-full"
                      value={draft.firstAirYear}
                      onChange={(e) => setDraft({ ...draft, firstAirYear: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                      TMDb ID
                    </label>
                    <input
                      className="input w-full"
                      value={draft.tmdbId}
                      onChange={(e) => setDraft({ ...draft, tmdbId: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                      Rating (0-10)
                    </label>
                    <input
                      className="input w-full"
                      value={draft.rating}
                      onChange={(e) => setDraft({ ...draft, rating: e.target.value })}
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Overview
                  </label>
                  <textarea
                    rows={4}
                    className="input w-full"
                    value={draft.overview}
                    onChange={(e) => setDraft({ ...draft, overview: e.target.value })}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Genres (comma-separated)
                  </label>
                  <input
                    className="input w-full"
                    value={draft.genres}
                    onChange={(e) => setDraft({ ...draft, genres: e.target.value })}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Badges (comma-separated)
                  </label>
                  <input
                    className="input w-full"
                    value={draft.badges}
                    onChange={(e) => setDraft({ ...draft, badges: e.target.value })}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Poster URL
                  </label>
                  <input
                    className="input w-full"
                    value={draft.poster}
                    onChange={(e) => setDraft({ ...draft, poster: e.target.value })}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Backdrop URL
                  </label>
                  <input
                    className="input w-full"
                    value={draft.backdrop}
                    onChange={(e) => setDraft({ ...draft, backdrop: e.target.value })}
                  />
                </div>

                <div className="flex justify-end gap-3 pt-4 border-t border-warm-faint">
                  <button onClick={() => setEditModalOpen(false)} className="btn-ghost">
                    Cancel
                  </button>
                  <button onClick={handleSaveDraft} className="btn-primary">
                    Save Changes
                  </button>
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* TMDb Rematch Modal */}
      <AnimatePresence>
        {rematchModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-md"
            onClick={() => setRematchModalOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.95, y: 10 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.95, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-warm-faint bg-surface-200 p-6 shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-warm-faint pb-4">
                <h3 className="font-display text-xl text-warm">Search TMDb for TV Series</h3>
                <button onClick={() => setRematchModalOpen(false)} className="text-warm-subtle hover:text-warm">
                  ✕
                </button>
              </div>

              <div className="space-y-4 pt-4">
                <div className="flex gap-3">
                  <input
                    className="input flex-1"
                    placeholder="TV series title or TMDb ID (e.g. 108978)…"
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && doSearch()}
                  />
                  <input
                    className="input w-24"
                    placeholder="Year"
                    value={searchYear}
                    onChange={(e) => setSearchYear(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && doSearch()}
                  />
                  <button onClick={doSearch} disabled={searching} className="btn-primary">
                    {searching ? 'Searching…' : 'Search'}
                  </button>
                </div>

                {searchResults.length > 0 && (
                  <div className="grid gap-3 pt-2">
                    {searchResults.map((hit) => (
                      <div
                        key={hit.id}
                        className="flex items-center justify-between gap-4 rounded-2xl border border-warm-faint bg-surface-300 p-4 transition-colors hover:border-accent/40"
                      >
                        <div className="flex items-center gap-3">
                          {hit.poster ? (
                            <img src={hit.poster} alt="" className="h-16 w-11 rounded-lg object-cover" />
                          ) : (
                            <div className="flex h-16 w-11 items-center justify-center rounded-lg bg-surface-400">
                              📺
                            </div>
                          )}
                          <div>
                            <p className="font-semibold text-warm">
                              {hit.title} {hit.year ? `(${hit.year})` : ''}
                            </p>
                            <p className="text-xs text-warm-subtle">
                              TMDb #{hit.id} {hit.rating ? `· ⭐ ${hit.rating.toFixed(1)}` : ''}
                            </p>
                            {hit.overview && (
                              <p className="mt-1 line-clamp-2 max-w-md text-xs text-warm/70">
                                {hit.overview}
                              </p>
                            )}
                          </div>
                        </div>

                        <button
                          onClick={() => doRematch(hit.id)}
                          className="btn-ghost shrink-0 !border-accent/40 !bg-accent/10 !text-accent-light hover:!bg-accent/20"
                        >
                          Match this show
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
