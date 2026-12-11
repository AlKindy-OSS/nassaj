#!/usr/bin/env node
/**
 * Move the design-skill pin (T-2179, ADR-251 stage B), one local commit, never a push.
 *   node scripts/design-skill-bump.mjs <version>   re-vendor skill-v<version> after a clean review
 *   node scripts/design-skill-bump.mjs --defer     record "defer a month" (reviewedAt only)
 * Refuses on any review red flag or when the git index already has staged changes.
 * Work files live under /var/tmp and are removed on exit. Run from the repo root.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { bumpDesignSkill, deferDesignSkillReview } from './lib/design-skill-bump.mjs';
import { createUpstreamSource } from './lib/design-skill-review-source.mjs';

const [arg] = process.argv.slice(2);
const root = process.cwd();
const work = fs.mkdtempSync('/var/tmp/nassaj-design-bump-');
/** Lockfile only, dev and optional deps kept, no scripts; temp and cache under /var/tmp. */
const updateLock = async (repoRoot) => execFileSync('npm', ['install', '--package-lock-only', '--include=dev',
  '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: repoRoot, stdio: 'inherit',
  env: { ...process.env, TMPDIR: work, npm_config_cache: path.join(work, 'npm-cache'), NODE_ENV: 'development' } });
try {
  if (arg === '--defer') await deferDesignSkillReview({ root, now: Date.now() });
  else if (/^(?:skill-v)?\d+\.\d+\.\d+$/.test(arg ?? '')) {
    await bumpDesignSkill({ root, source: createUpstreamSource(work), version: arg, now: Date.now(), updateLock });
  } else throw new Error('usage: design-skill-bump.mjs <version> | --defer');
  process.stdout.write('design skill: committed locally (not pushed)\n');
} catch (error) {
  process.stderr.write(`design skill bump: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
