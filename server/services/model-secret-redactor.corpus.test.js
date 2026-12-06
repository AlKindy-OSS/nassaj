/**
 * False-positive corpus gate for the model redaction profile (T-1801, design r2 §1).
 *
 * Runs redactForModel with source=code over every git-tracked text blob of a
 * repo at a pinned ref. Gate: 0 hits outside the reviewed allow-list, and no
 * stale allow-list entry. A second pass reads tracked env-shaped files
 * (`.env*`, `ecosystem*`) with source=env-file and expects 0 hits. Blobs over
 * 1 MiB and binary blobs (a NUL byte) are skipped. Hit values are never
 * printed: only repo, path, rule and count.
 *
 * Coverage: CI runs the nassaj-dev gate (this checkout, at HEAD). The nassaj-core
 * gate is local only: it runs when NASSAJ_TEST_CORE_CORPUS_DIR names a readable
 * checkout (ref NASSAJ_TEST_CORE_CORPUS_REF, default HEAD) and is skipped otherwise.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MODEL_SOURCES, redactForModel } from './model-secret-redactor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const ALLOW_LIST = JSON.parse(readFileSync(path.join(HERE, 'model-redactor.corpus-allowlist.json'), 'utf8'));
const MAX_BLOB_BYTES = 1024 * 1024;
const GIT_BUFFER = 512 * 1024 * 1024;
const NO_KNOWN_VALUES = new Set();

/** Text blobs ≤1 MiB at `ref` of `root`: [{path, text}]. */
function readTrackedTextBlobs(root, ref) {
  const listing = execFileSync('git', ['-C', root, 'ls-tree', '-r', '-l', '-z', ref], { maxBuffer: GIT_BUFFER });
  const entries = listing.toString('utf8').split('\0').filter(Boolean).map((line) => {
    const [meta, file] = line.split('\t');
    const [, type, oid, size] = meta.trim().split(/\s+/);
    return { type, oid, size: Number(size), file };
  }).filter((e) => e.type === 'blob' && e.size <= MAX_BLOB_BYTES);
  const batch = spawnSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: entries.map((e) => e.oid).join('\n') + '\n', maxBuffer: GIT_BUFFER,
  });
  assert.equal(batch.status, 0, `git cat-file failed in ${root}`);
  return parseBatch(batch.stdout, entries);
}

/** Splits `git cat-file --batch` output into texts, dropping binary blobs. */
function parseBatch(buffer, entries) {
  const blobs = [];
  let at = 0;
  for (const entry of entries) {
    const headerEnd = buffer.indexOf(10, at);
    const size = Number(buffer.subarray(at, headerEnd).toString('utf8').split(' ')[2]);
    const body = buffer.subarray(headerEnd + 1, headerEnd + 1 + size);
    at = headerEnd + 1 + size + 1;
    if (!body.includes(0)) blobs.push({ path: entry.file, text: body.toString('utf8') });
  }
  return blobs;
}

const ENV_SHAPED_FILE = /(?:^|\/)(?:\.env[^/]*|ecosystem[^/]*)$/;

/** Runs the profile over one repo; returns {counts: Map<key, n>, envHits: string[], bytes, ms, envFiles}. */
function scanRepo(repo, root, ref) {
  const result = { counts: new Map(), envHits: [], bytes: 0, ms: 0, envFiles: 0 };
  for (const blob of readTrackedTextBlobs(root, ref)) {
    result.bytes += Buffer.byteLength(blob.text);
    const started = process.hrtime.bigint();
    // An empty known set still runs the tokenizer, so the timing matches the live path.
    const { hits } = redactForModel(blob.text, { source: MODEL_SOURCES.CODE, knownFingerprints: NO_KNOWN_VALUES });
    result.ms += Number(process.hrtime.bigint() - started) / 1e6;
    for (const hit of hits) {
      const key = `${repo}:${blob.path}:${hit.rule}`;
      result.counts.set(key, (result.counts.get(key) ?? 0) + 1);
    }
    if (!ENV_SHAPED_FILE.test(blob.path)) continue;
    result.envFiles += 1;
    const env = redactForModel(blob.text, { source: MODEL_SOURCES.ENV_FILE, knownFingerprints: NO_KNOWN_VALUES });
    for (const hit of env.hits) result.envHits.push(`${repo}:${blob.path}:${hit.rule}`);
  }
  return result;
}

/** Compares hit counts with the allow-list for one repo; returns human-readable violations. */
function allowListViolations(counts, repo) {
  const allowed = new Map(ALLOW_LIST.entries
    .filter((e) => e.repo === repo)
    .map((e) => [`${e.repo}:${e.path}:${e.rule}`, e.count]));
  const violations = [];
  for (const [key, n] of counts) {
    if (n > (allowed.get(key) ?? 0)) violations.push(`unreviewed hit ×${n}: ${key}`);
  }
  for (const [key, n] of allowed) {
    if (!counts.has(key)) violations.push(`stale allow-list entry (×${n} expected, 0 found): ${key}`);
  }
  return violations;
}

/** Scans one repo and asserts both gates, reporting size and throughput. */
function assertRepoGate(t, repo, root, ref) {
  const result = scanRepo(repo, root, ref);
  const mib = result.bytes / (1024 * 1024);
  t.diagnostic(`${repo}@${ref}: ${mib.toFixed(1)} MiB in ${result.ms.toFixed(0)} ms `
    + `(${(mib / (result.ms / 1000)).toFixed(1)} MiB/s); ${result.envFiles} env-shaped files`);
  assert.deepEqual(allowListViolations(result.counts, repo), []);
  assert.deepEqual(result.envHits, [], 'tracked env-shaped files must carry no secret-shaped value');
}

test('model profile corpus gate: nassaj-dev at HEAD (runs in CI)', (t) => {
  assertRepoGate(t, 'nassaj-dev', REPO_ROOT, 'HEAD');
});

test('model profile corpus gate: nassaj-core (local only, not run in CI)', (t) => {
  const coreDir = process.env.NASSAJ_TEST_CORE_CORPUS_DIR;
  if (!coreDir || !existsSync(path.join(coreDir, '.git'))) {
    t.skip('nassaj-core gate is local: set NASSAJ_TEST_CORE_CORPUS_DIR to a readable checkout');
    return;
  }
  assertRepoGate(t, 'nassaj-core', coreDir, process.env.NASSAJ_TEST_CORE_CORPUS_REF || 'HEAD');
});
