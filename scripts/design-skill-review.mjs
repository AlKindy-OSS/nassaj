#!/usr/bin/env node
/**
 * Monthly design-skill review (T-2179, ADR-251 stage B). Prints the facts as JSON:
 * current pin vs the newest stable upstream skill release, with `redFlag` and
 * `recommendation` (never | eligible | up_to_date). Reads and fetches only; it never
 * edits the repo. Work files live under /var/tmp and are removed on exit.
 * Usage: node scripts/design-skill-review.mjs [repo-root]
 */
import fs from 'node:fs';
import path from 'node:path';

import { runReview } from './lib/design-skill-review.mjs';
import { createUpstreamSource } from './lib/design-skill-review-source.mjs';

const root = path.resolve(process.argv[2] ?? '.');
const work = fs.mkdtempSync('/var/tmp/nassaj-design-review-');
try {
  const facts = await runReview({ root, source: createUpstreamSource(work), now: Date.now() });
  process.stdout.write(`${JSON.stringify(facts, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`design skill review failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
