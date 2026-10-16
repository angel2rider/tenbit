import { useCallback, useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { api, ApiError } from '../api';
import type { TvShowView, TmdbSearchHit, ShowOverride, TrailersResponse } from '../api';
import { bustArtwork, formatBytes, formatDuration, formatResolution } from '../lib/format';
import { parseHash, updateUrlQueryParam } from '../lib/router';
import CookiesModal from './CookiesModal';
import {
  MagnifyingGlassIcon,
  EyeIcon,
  EyeSlashIcon,
  TvIcon,
  FilmIcon,
  StarIcon,
  KeyIcon,
  FolderIcon,
  SpeakerWaveIcon,
  ChatBubbleBottomCenterTextIcon,
  CloudDownloadIcon,
} from './Icons';

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

interface LocalDraft {
  title: string;
  firstAirYear: string;
  tmdbId: string;
  overview: string;
  genres: string;
  rating: string;
  contentRating: string;
  badges: string;
  poster: string;
  backdrop: string;
  trailer: string;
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
  const [selectedSeasonNum, setSelectedSeasonNum] = useState<number>(() => {
    const s = parseInt(parseHash().params.season || '', 10);
    return !isNaN(s) && s > 0 ? s : 1;
  });

  const handleSeasonSelect = (sn: number) => {
    setSelectedSeasonNum(sn);
    updateUrlQueryParam('season', sn > 1 ? String(sn) : null);
  };
  const [overridden, setOverridden] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  const [artVersion, setArtVersion] = useState(Date.now().toString());

  // Trailer state
  const [trailers, setTrailers] = useState<TrailersResponse | null>(null);
  const [trailerUrl, setTrailerUrl] = useState('');
  const [trailerFetching, setTrailerFetching] = useState(false);
  const [trailerFetchMsg, setTrailerFetchMsg] = useState('');
  const [showCookiesModal, setShowCookiesModal] = useState(false);

  // Edit Metadata Modal
  const [editModalOpen, setEditModalOpen] = useState(false);

  // Delete State
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteStorage, setDeleteStorage] = useState(true);
  const [deleting, setDeleting] = useState(false);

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
        contentRating: s.contentRating ?? '',
        badges: (s.badges ?? []).join(', '),
        poster: s.poster ?? '',
        backdrop: s.backdrop ?? '',
        trailer: s.trailer ?? '',
      });
      if (s.seasons && s.seasons.length > 0) {
        const urlSeason = parseInt(parseHash().params.season || '', 10);
        const match = !isNaN(urlSeason) && s.seasons.some((x) => x.seasonNumber === urlSeason);
        setSelectedSeasonNum(match ? urlSeason : s.seasons[0].seasonNumber);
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
    api.trailers().then(setTrailers).catch(() => {});
  }, []);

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
      contentRating: draft.contentRating.trim() || undefined,
      poster: draft.poster.trim() || undefined,
      backdrop: draft.backdrop.trim() || undefined,
      badges: badges.length > 0 ? badges : undefined,
      trailer: draft.trailer.trim() || undefined,
    });
    setEditModalOpen(false);
  };

  const doFetchTrailer = async () => {
    const url = trailerUrl.trim();
    if (!url || !show || trailerFetching) return;
    setTrailerFetching(true);
    setTrailerFetchMsg('Fetching trailer via yt-dlp on the server…');
    try {
      await api.run('trailer fetch', { url, target: show.id });
      setTrailerFetchMsg('✓ Downloaded & uploaded! Publishing to live site…');
      setTrailerUrl('');
      await onSaved();
      await api.publish();
      await load();
      api.trailers().then(setTrailers).catch(() => {});
    } catch (e) {
      setTrailerFetchMsg(e instanceof ApiError ? `Error: ${e.message}` : 'Failed to fetch trailer');
    } finally {
      setTrailerFetching(false);
    }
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
            className="rounded-xl border border-warm-faint bg-surface-300 px-4 py-2 text-xs font-semibold text-warm transition-all hover:bg-surface-400 flex items-center gap-1.5"
          >
            <MagnifyingGlassIcon className="h-3.5 w-3.5" />
            <span>TMDb Rematch</span>
          </button>
          <button
            onClick={() => patch({ hidden: !hidden })}
            className={`rounded-xl border px-4 py-2 text-xs font-semibold transition-all flex items-center gap-1.5 ${
              hidden
                ? 'border-red-400/50 bg-red-500/20 text-red-300'
                : 'border-warm-faint bg-surface-300 text-warm-subtle hover:text-warm'
            }`}
          >
            {hidden ? (
              <>
                <EyeIcon className="h-3.5 w-3.5" />
                <span>Hidden (click to unhide)</span>
              </>
            ) : (
              <>
                <EyeSlashIcon className="h-3.5 w-3.5" />
                <span>Hide from site</span>
              </>
            )}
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
              <div className="flex h-full items-center justify-center text-warm-subtle/40">
                <TvIcon className="h-16 w-16" />
              </div>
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
                  <span className="inline-flex items-center gap-1 text-amber-400">
                    <StarIcon className="h-3.5 w-3.5 fill-amber-400" />
                    <span>{show.rating.toFixed(1)} TMDb</span>
                  </span>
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
              {show.contentRating && (
                <span className="chip !bg-amber-500/15 !text-amber-300 !border-amber-500/30 font-semibold">
                  {show.contentRating}
                </span>
              )}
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

      {/* Trailer */}
      <div className="card p-6">
        <h3 className="mb-1 font-display text-lg text-warm">Trailer</h3>
        <p className="mb-4 text-xs text-warm-subtle">
          Current: <span className="font-mono text-accent-light">{show.trailer ?? 'none'}</span>
          {' · '}Expected name: <span className="font-mono">{show ? `trailers/${slug(show.title)}.mp4` : ''}</span>
        </p>

        {/* Fetch from YouTube — downloads, uploads as trailers/<slug>.mp4, no manual steps */}
        <div className="mb-4 rounded-xl border border-warm-faint bg-white/[0.03] p-4">
          <p className="mb-2 text-xs text-warm/85 flex items-center gap-1.5">
            <CloudDownloadIcon className="h-4 w-4 text-accent-light" />
            <span className="font-semibold text-accent-light">Fetch from YouTube</span> — paste a trailer
            URL and it's downloaded (max 1080p, mp4), uploaded as{' '}
            <span className="font-mono text-accent-light">
              trailers/{show ? slug(show.title) : ''}.mp4
            </span>{' '}
            and the temp file is deleted. No renaming needed.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="input min-w-[220px] flex-1"
              placeholder="https://www.youtube.com/watch?v=…"
              value={trailerUrl}
              onChange={(e) => setTrailerUrl(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doFetchTrailer()}
              disabled={trailerFetching}
            />
            <button
              className="btn-primary flex items-center gap-1.5"
              onClick={doFetchTrailer}
              disabled={trailerFetching || !trailerUrl.trim()}
            >
              <CloudDownloadIcon className="h-4 w-4" />
              <span>{trailerFetching ? 'Fetching…' : 'Fetch'}</span>
            </button>
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-xl border border-warm-faint bg-white/[0.04] px-3 py-2 text-xs font-medium text-warm-subtle hover:bg-white/[0.08] hover:text-warm transition-all"
              onClick={() => setShowCookiesModal(true)}
              title="Update YouTube cookies for yt-dlp trailer downloads"
            >
              <KeyIcon className="h-3.5 w-3.5" />
              <span>Cookies</span>
            </button>
          </div>
          {trailerFetchMsg && (
            <p className="mt-2 text-xs text-accent-light">{trailerFetchMsg}</p>
          )}
        </div>

        {trailers && trailers.available.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {trailers.available.map((t) => (
              <button
                key={t}
                className={`rounded-xl border px-3 py-1.5 text-xs transition-all duration-300 ${
                  t === show.trailer
                    ? 'border-accent/60 bg-accent/15 text-accent-light'
                    : 'border-warm-faint bg-white/[0.03] text-warm hover:bg-white/[0.07]'
                }`}
                onClick={() =>
                  api.assignShowTrailer(showId, t).then(() => {
                    setFlash('Trailer assigned');
                    setTimeout(() => setFlash(''), 1800);
                    load();
                  })
                }
              >
                {t.replace('trailers/', '')}
              </button>
            ))}
          </div>
        )}
        {(!trailers || trailers.available.length === 0) && (
          <p className="text-sm text-warm-subtle">
            No trailer files found in the bucket (needs HF_TOKEN on the server). Upload as{' '}
            <span className="font-mono text-accent-light">
              trailers/{show ? slug(show.title) : ''}.mp4
            </span>
          </p>
        )}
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
                  onClick={() => handleSeasonSelect(sn.seasonNumber)}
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
                      <div className="flex h-full items-center justify-center text-warm-subtle/30">
                        <FilmIcon className="h-8 w-8" />
                      </div>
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
                        <span className="inline-flex items-center gap-1 text-xs text-amber-400">
                          <StarIcon className="h-3 w-3 fill-amber-400" />
                          <span>{ep.rating.toFixed(1)}</span>
                        </span>
                      ) : null}
                    </div>

                    {ep.overview ? (
                      <p className="text-xs leading-relaxed text-warm/80">{ep.overview}</p>
                    ) : null}

                    {/* Stream file info */}
                    <div className="pt-2">
                      <p className="truncate font-mono text-[10px] text-warm-subtle/70 flex items-center gap-1.5">
                        <FolderIcon className="h-3.5 w-3.5 text-warm-subtle" />
                        <span>{ep.stream}</span>
                      </p>
                    </div>

                    {/* Audio & Subtitle summary */}
                    <div className="flex flex-wrap items-center gap-4 pt-1 text-[11px] text-warm-subtle">
                      {ep.audioTracks.length > 0 && (
                        <span className="inline-flex items-center gap-1.5">
                          <SpeakerWaveIcon className="h-3.5 w-3.5 text-warm-subtle" />
                          <span>
                            Audio: <b className="text-warm">{ep.audioTracks.map((a) => `${a.language.toUpperCase()} (${a.codec})`).join(', ')}</b>
                          </span>
                        </span>
                      )}
                      {ep.subtitleTracks.length > 0 && (
                        <span className="inline-flex items-center gap-1.5">
                          <ChatBubbleBottomCenterTextIcon className="h-3.5 w-3.5 text-warm-subtle" />
                          <span>
                            Subs: <b className="text-warm">{ep.subtitleTracks.map((s) => s.language.toUpperCase()).join(', ')}</b>
                          </span>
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

      {/* Danger Zone */}
      <div className="mt-8 rounded-2xl border border-red-500/30 bg-red-950/20 p-6 backdrop-blur">
        <h3 className="font-display text-lg font-bold text-red-400">Danger Zone</h3>
        <p className="mt-1 text-xs text-warm-subtle">
          Permanently delete this TV series from your catalog, Cloudflare databases, and live website.
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-sm font-semibold text-warm">Delete TV Series</p>
            <p className="text-xs text-warm-subtle">Optionally deletes all episode files and folders from Hugging Face storage</p>
          </div>
          <button
            type="button"
            onClick={() => setDeleteModalOpen(true)}
            className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-red-600/30 transition-all hover:bg-red-500"
          >
            Delete Series…
          </button>
        </div>
      </div>

      {/* Delete Confirmation Modal */}
      {deleteModalOpen && show && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="w-full max-w-md rounded-2xl border border-red-500/30 bg-surface-200 p-6 shadow-2xl"
          >
            <div className="flex items-center gap-3 text-red-400">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-red-500/20">
                <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </div>
              <div>
                <h3 className="font-display text-lg font-bold text-warm">Delete TV Series</h3>
                <p className="text-xs text-warm-subtle">{show.title}</p>
              </div>
            </div>

            <p className="mt-4 text-sm leading-relaxed text-warm/80">
              Are you sure you want to delete <span className="font-semibold text-warm">"{show.title}"</span> ({show.seasons.length} seasons)? This will permanently remove all seasons and episodes from Cloudflare D1 SQL, Cloudflare KV, and your live website in real-time.
            </p>

            <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-warm-faint bg-black/40 p-3">
              <input
                type="checkbox"
                checked={deleteStorage}
                onChange={(e) => setDeleteStorage(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded accent-red-500"
              />
              <span className="text-xs leading-tight text-warm-subtle">
                <strong className="text-warm">Also delete media files from Hugging Face storage</strong>
                <br />
                Permanently removes episode files and season folders from bucket <code className="text-accent-light">sacreblue/tenbit-bkp</code>.
              </span>
            </label>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteModalOpen(false)}
                className="btn-secondary text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await api.deleteShow(show.id, deleteStorage);
                    await onSaved();
                    onBack();
                  } catch (e: any) {
                    setError(`Failed to delete: ${e.message}`);
                    setDeleteModalOpen(false);
                  } finally {
                    setDeleting(false);
                  }
                }}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-red-600/30 transition-all hover:bg-red-500 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Permanently Delete'}
              </button>
            </div>
          </motion.div>
        </div>
      )}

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
                    Age Rating (TV / MPA)
                  </label>
                  <input
                    className="input w-full"
                    placeholder="TV-MA, TV-14, PG-13, R, etc."
                    value={draft.contentRating}
                    onChange={(e) => setDraft({ ...draft, contentRating: e.target.value })}
                  />
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {['TV-Y', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'PG-13', 'R'].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setDraft({ ...draft, contentRating: preset })}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                          draft.contentRating === preset
                            ? 'border border-accent/50 bg-accent/30 text-accent-light'
                            : 'border border-warm-faint bg-white/[0.04] text-warm-subtle hover:text-warm'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}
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

                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-warm-subtle">
                    Trailer Path / Filename
                  </label>
                  <input
                    className="input w-full font-mono text-xs"
                    placeholder="trailers/reacher.mp4"
                    value={draft.trailer}
                    onChange={(e) => setDraft({ ...draft, trailer: e.target.value })}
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
                            <div className="flex h-16 w-11 items-center justify-center rounded-lg bg-surface-400 text-warm-subtle/50">
                              <TvIcon className="h-5 w-5" />
                            </div>
                          )}
                          <div>
                            <p className="font-semibold text-warm">
                              {hit.title} {hit.year ? `(${hit.year})` : ''}
                            </p>
                            <p className="text-xs text-warm-subtle flex items-center gap-1">
                              <span>TMDb #{hit.id}</span>
                              {hit.rating ? (
                                <span className="inline-flex items-center gap-0.5 text-amber-400">
                                  <span>·</span>
                                  <StarIcon className="h-3 w-3 fill-amber-400" />
                                  <span>{hit.rating.toFixed(1)}</span>
                                </span>
                              ) : null}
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

      {/* YouTube Cookies Modal for yt-dlp */}
      <CookiesModal
        isOpen={showCookiesModal}
        onClose={() => setShowCookiesModal(false)}
      />
    </div>
  );
}
