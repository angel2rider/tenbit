#!/usr/bin/env node
/**
 * Entrypoint for the published site (and for a local run: `node scripts/serve-web.mjs`).
 *
 * apps/tenbit-web/server.js serves the built SPA and answers the catalog API from
 * JSON files in DATA_DIR. In a published container those files are not in the
 * image (state/*.json is gitignored), so this pulls the seven files the CLI keeps in
 * the HF bucket — it pushes them there after every sync and every admin publish —
 * starts the server, then keeps pulling on a timer so the published site follows
 * the live catalog without a redeploy.
 *
 * Env:
 *   HF_TOKEN               required — the bucket is private
 *   HF_BUCKET              default "sacreblue/tenbit-bkp"
 *   DATA_DIR               default ".tenbit-web-data" in the repo root
 *   PORT / HOST            passed through to server.js (8080 / 0.0.0.0)
 *   STATE_REFRESH_SECONDS  default 300; 0 keeps the catalog as it was at boot
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_FILES = [
  'manifest.json',
  'overrides.json',
  'vidara.json',
  'contentst.json',
  'webstreams.json',
  'vidmoly.json',
  'subtitles.json',
];

/** Load KEY=VALUE lines from a .env file (the repo's convention — see
 *  server.js and main.rs). An existing environment variable always wins, so a
 *  published container's keys are never overwritten by a stray file. */
async function loadEnvFile(envPath) {
  let content;
  try {
    content = await fs.readFile(envPath, 'utf8');
  } catch {
    return; // no file — the environment is all there is
  }
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const eq = trimmed.indexOf('=');
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

await loadEnvFile(path.join(ROOT, '.env'));
await loadEnvFile(path.join(ROOT, 'apps/tenbit-web/.env'));

const token = (process.env.HF_TOKEN || '').trim();
const bucket = (process.env.HF_BUCKET || 'sacreblue/tenbit-bkp').trim();
const dataDir = path.resolve(process.env.DATA_DIR || path.join(ROOT, '.tenbit-web-data'));
const refreshSeconds = Number(process.env.STATE_REFRESH_SECONDS ?? 300);

/** Pull every state file into DATA_DIR. A file is replaced only when the
 *  download parses as JSON, so a truncated transfer never breaks the server. */
async function pullState() {
  if (!token) {
    console.warn('[state] HF_TOKEN is not set — the bucket is private, so the catalog stays empty.');
    return false;
  }
  await fs.mkdir(dataDir, { recursive: true });

  let pulled = 0;
  for (const name of STATE_FILES) {
    try {
      const url = `https://huggingface.co/buckets/${bucket}/resolve/${name}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        console.warn(`[state] ${name}: HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      JSON.parse(text); // never replace a good file with a broken one
      const tmp = path.join(dataDir, `.${name}.tmp`);
      await fs.writeFile(tmp, text);
      await fs.rename(tmp, path.join(dataDir, name));
      pulled += 1;
    } catch (e) {
      console.warn(`[state] ${name}: ${e.message}`);
    }
  }

  if (pulled > 0) {
    const manifest = await fs.stat(path.join(dataDir, 'manifest.json')).catch(() => null);
    const size = manifest ? ` — manifest ${(manifest.size / 1024 / 1024).toFixed(1)} MB` : '';
    console.log(`[state] ${pulled}/${STATE_FILES.length} files from ${bucket}${size}`);
  }
  return pulled > 0;
}

await pullState();

if (refreshSeconds > 0) {
  setInterval(() => {
    pullState().catch((e) => console.warn(`[state] refresh failed: ${e.message}`));
  }, refreshSeconds * 1000).unref();
}

// server.js reads these when it loads, so they must be set before the import.
process.env.DATA_DIR = dataDir;
process.env.PORT ||= '8080';
process.env.HOST ||= '0.0.0.0';

await import('../apps/tenbit-web/server.js');
