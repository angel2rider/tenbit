import { useState } from 'react';
import { api, ApiError } from '../api';
import type { AnalyzeResult } from '../api';
import { MagnifyingGlassIcon } from './Icons';

/**
 * Analyze — paste a video filename (+ optional size/duration) and get a
 * quality guess: resolution, codec, HDR, audio, source, estimated bitrate
 * and an overall quality grade. Rule-based by default; when GEMINI_API_KEY
 * is set on the server, an AI pass refines ambiguous cases.
 */

// Accept "8.5 GB", "2.1GiB", "950 MB", "3.22" (bare number = GB), etc.
// Returns bytes.
function parseSize(input: string): number | null {
  const s = input.trim().toLowerCase().replace(/,/g, '');
  if (!s) return null;
  const m = s.match(/^([\d.]+)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!isFinite(n) || n < 0) return null;
  // Bare numbers are almost always gigabytes for movie files ("3.22" → 3.22 GB),
  // not bytes — treat them as GB so "3.22" doesn't become 3 bytes.
  const unit = m[2] || 'gb';
  const mult: Record<string, number> = {
    b: 1,
    kb: 1e3,
    kib: 1024,
    mb: 1e6,
    mib: 1024 ** 2,
    gb: 1e9,
    gib: 1024 ** 3,
    tb: 1e12,
    tib: 1024 ** 4,
  };
  return Math.round(n * mult[unit]);
}

// Accept "2:31:04", "151m", "2h 31m", "9054" (seconds), "2.5h".
function parseDuration(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  const hms = s.match(/^(\d+):(\d+):(\d+)$/);
  if (hms) return (+hms[1]) * 3600 + (+hms[2]) * 60 + (+hms[3]);
  const hm = s.match(/^(\d+):(\d+)$/);
  if (hm) return (+hm[1]) * 60 + (+hm[2]);
  const hmText = s.match(/^(?:(\d+)h)?\s*(?:(\d+)m)?$/);
  if (hmText) return (+(hmText[1] || 0)) * 3600 + (+(hmText[2] || 0)) * 60;
  const secs = s.match(/^(\d+(?:\.\d+)?)s?$/);
  if (secs) return Math.round(+secs[1]);
  return null;
}

function badgeClass(b: string): string {
  const res = /^(\d{3,4}p|4k)$/i;
  if (res.test(b)) return 'border-accent/40 bg-accent/15 text-accent-light';
  if (['HDR', 'HDR10', 'HDR10+', 'DV', '10-bit', '12-bit'].includes(b))
    return 'border-purple-400/30 bg-purple-500/15 text-purple-200';
  if (['Atmos', 'TrueHD Atmos', 'TrueHD', 'DTS-HD MA', 'DTS-HD', 'DTS', 'DDP', 'EAC3'].includes(b))
    return 'border-sky-400/30 bg-sky-500/15 text-sky-200';
  if (['HEVC', 'AV1', 'H.264', 'x265'].includes(b))
    return 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200';
  return 'border-warm-faint bg-white/[0.06] text-warm/80';
}

const GRADE_STYLE: Record<string, { color: string; label: string }> = {
  Reference: { color: 'bg-amber-400', label: 'text-amber-300' },
  Premium: { color: 'bg-emerald-400', label: 'text-emerald-300' },
  High: { color: 'bg-sky-400', label: 'text-sky-300' },
  Good: { color: 'bg-teal-400', label: 'text-teal-300' },
  Fair: { color: 'bg-orange-400', label: 'text-orange-300' },
  Low: { color: 'bg-red-400', label: 'text-red-300' },
};

function SpecRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-warm-faint/40 py-2 last:border-0">
      <span className="text-[10px] uppercase tracking-widest text-warm-subtle">{label}</span>
      <span className="text-right font-mono text-xs text-warm">{value || '—'}</span>
    </div>
  );
}

export default function Analyze() {
  const [filename, setFilename] = useState('');
  const [sizeInput, setSizeInput] = useState('');
  const [durationInput, setDurationInput] = useState('');
  const [useAi, setUseAi] = useState(true);
  const [result, setResult] = useState<AnalyzeResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canRun = filename.trim().length > 0 && !loading;

  const run = async () => {
    if (!canRun) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.analyze({
        filename: filename.trim(),
        size: parseSize(sizeInput) ?? undefined,
        duration: parseDuration(durationInput) ?? undefined,
        no_ai: !useAi,
      });
      setResult(res);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const grade = result ? GRADE_STYLE[result.quality_grade] ?? GRADE_STYLE.Fair : null;

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Input panel */}
      <div className="rounded-2xl border border-warm-faint bg-surface-500/60 p-6 backdrop-blur-xl">
        <h2 className="font-display text-xl text-warm">Filename Analyzer</h2>
        <p className="mt-1 text-sm text-warm-subtle">
          Paste a release filename — the analyzer guesses its quality from the
          name, size and duration. Handy before deciding whether a download is
          worth it.
        </p>

        <label className="mt-6 block text-xs uppercase tracking-widest text-warm-subtle">
          Filename
        </label>
        <textarea
          value={filename}
          onChange={(e) => setFilename(e.target.value)}
          rows={3}
          spellCheck={false}
          placeholder="Movie.Name.2024.2160p.HDR10.HEVC.TrueHD.Atmos.7.1-BluRay.mkv"
          className="mt-2 w-full resize-none rounded-xl border border-warm-faint bg-black/30 px-4 py-3 font-mono text-xs text-warm placeholder:text-warm-subtle/50 focus:border-accent/50 focus:outline-none"
        />

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-xs uppercase tracking-widest text-warm-subtle">
              Size <span className="normal-case opacity-60">(optional)</span>
            </label>
            <input
              value={sizeInput}
              onChange={(e) => setSizeInput(e.target.value)}
              placeholder="e.g. 3.22 GB (bare numbers = GB)"
              className="mt-2 w-full rounded-xl border border-warm-faint bg-black/30 px-4 py-2.5 text-sm text-warm placeholder:text-warm-subtle/50 focus:border-accent/50 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-xs uppercase tracking-widest text-warm-subtle">
              Duration <span className="normal-case opacity-60">(optional)</span>
            </label>
            <input
              value={durationInput}
              onChange={(e) => setDurationInput(e.target.value)}
              placeholder="e.g. 2:31:04"
              className="mt-2 w-full rounded-xl border border-warm-faint bg-black/30 px-4 py-2.5 text-sm text-warm placeholder:text-warm-subtle/50 focus:border-accent/50 focus:outline-none"
            />
          </div>
        </div>

        <label className="mt-4 flex cursor-pointer items-center gap-2.5 text-sm text-warm/80">
          <input
            type="checkbox"
            checked={useAi}
            onChange={(e) => setUseAi(e.target.checked)}
            className="h-4 w-4 accent-amber-500"
          />
          Use Gemini AI pass (falls back to rules if no key configured)
        </label>

        <button
          onClick={run}
          disabled={!canRun}
          className="mt-6 w-full rounded-xl border border-accent/40 bg-accent/15 px-4 py-3 text-sm font-semibold text-accent-light transition-all hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {loading ? 'Analyzing…' : 'Analyze'}
        </button>

        {error && (
          <p className="mt-4 rounded-xl border border-red-400/20 bg-red-500/[0.06] px-4 py-2.5 text-xs text-red-300">
            {error}
          </p>
        )}
      </div>

      {/* Result panel */}
      <div className="rounded-2xl border border-warm-faint bg-surface-500/60 p-6 backdrop-blur-xl">
        {!result && !loading && (
          <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/[0.04] text-warm-subtle/50">
              <MagnifyingGlassIcon className="h-6 w-6" />
            </div>
            <p className="mt-3 text-sm text-warm-subtle">
              Results will appear here.
            </p>
          </div>
        )}

        {loading && (
          <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
            <p className="mt-3 text-sm text-warm-subtle">Analyzing…</p>
          </div>
        )}

        {result && grade && (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              {result.badges.map((b) => (
                <span
                  key={b}
                  className={`rounded-lg border px-2.5 py-1 text-[10px] font-bold tracking-wide ${badgeClass(b)}`}
                >
                  {b}
                </span>
              ))}
            </div>

            <h3 className="mt-4 font-display text-xl text-warm">
              {result.title}
              {result.year ? <span className="text-warm-subtle"> ({result.year})</span> : null}
            </h3>
            <p className="mt-0.5 truncate font-mono text-[10px] text-warm-subtle/60" title={result.filename}>
              {result.filename}
            </p>

            {/* Quality meter */}
            <div className="mt-5 rounded-xl border border-warm-faint bg-black/25 p-4">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase tracking-widest text-warm-subtle">
                  Quality grade
                </span>
                <span className={`text-sm font-bold ${grade.label}`}>
                  {result.quality_grade}
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/[0.06]">
                <div
                  className={`h-full rounded-full ${grade.color} transition-all duration-700`}
                  style={{ width: `${Math.max(4, Math.min(100, result.quality_score))}%` }}
                />
              </div>
              <div className="mt-2 flex items-center justify-between text-[10px] text-warm-subtle">
                <span>
                  {result.ai_used ? 'AI-assisted' : 'Rule-based'} ·{' '}
                  {Math.round(result.confidence * 100)}% confidence
                </span>
                {result.bitrate_label && <span>{result.bitrate_label}</span>}
              </div>
            </div>

            <div className="mt-5">
              <SpecRow label="Resolution" value={result.width ? `${result.width}×${result.height}` : result.resolution} />
              <SpecRow label="Codec" value={result.codec} />
              <SpecRow label="HDR" value={result.hdr} />
              <SpecRow label="Bit depth" value={result.bit_depth ? `${result.bit_depth}-bit` : '—'} />
              <SpecRow label="Audio" value={result.audio} />
              <SpecRow label="Source" value={result.source} />
              <SpecRow label="Container" value={result.container} />
              <SpecRow label="Size" value={result.size_label || '—'} />
              <SpecRow label="Duration" value={result.duration_secs ? `${result.duration_secs}s` : '—'} />
              <SpecRow label="Est. bitrate" value={result.bitrate_label || '—'} />
            </div>

            {result.ai_notes && (
              <p className="mt-4 rounded-xl border border-purple-400/20 bg-purple-500/[0.06] px-4 py-2.5 text-xs text-purple-200/90">
                {result.ai_notes}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
