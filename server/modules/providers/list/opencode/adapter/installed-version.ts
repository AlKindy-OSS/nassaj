/** ADR-269: only on-disk identity and observed behavior affect admission. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import type { OpenCode2SelfTestResult } from './gen2/self-test.js';

type Probe = (binary: string) => Promise<OpenCode2SelfTestResult>;
const observed = new Map<string, { key: string; result: OpenCode2SelfTestResult }>();
const changed = { verdict: 'failed', check: 'identity' } as const;

/** Follow installer links and detect replacement, including a rewrite of the same size. */
export function openCodeFileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return stat.isFile() ? [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('|') : null;
  } catch {
    return null;
  }
}

let lastDigest: { key: string; digest: Promise<string> } | undefined;
async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const running = new Map<string, Promise<OpenCode2SelfTestResult>>();

/** Cache only completed observations. Recheck identity before sharing a verdict with any waiter. */
async function observe(file: string, key: string, digest: string, probe: Probe): Promise<OpenCode2SelfTestResult> {
  let result: OpenCode2SelfTestResult;
  try { result = await probe(file); } catch { return changed; }
  if (openCodeFileIdentity(file) !== key) return changed;
  if (result.verdict !== 'not_run') observed.set(digest, { key, result });
  return result;
}

/** A failed digest stays blocked across paths. Never share in-flight observations across different files. */
export async function probeBinary(file: string, probe: Probe, fresh = false): Promise<OpenCode2SelfTestResult> {
  const key = openCodeFileIdentity(file);
  if (!key) return changed;
  if (lastDigest?.key !== key) lastDigest = { key, digest: sha256(file) };
  const digest = await lastDigest.digest.catch(() => {
    if (lastDigest?.key === key) lastDigest = undefined;
    return null;
  });
  if (!digest || openCodeFileIdentity(file) !== key) return changed;
  while (running.has(digest)) await running.get(digest);
  if (openCodeFileIdentity(file) !== key) return changed;
  const prior = observed.get(digest);
  if (prior?.result.verdict === 'failed' || (prior && !fresh && prior.key === key)) return prior.result;
  const check = observe(file, key, digest, probe);
  running.set(digest, check);
  try { return await check; }
  finally { if (running.get(digest) === check) running.delete(digest); }
}
