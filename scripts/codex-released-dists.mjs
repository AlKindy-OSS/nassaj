#!/usr/bin/env node
/**
 * codex-released-dists (T-2128 qa round 2 M): lists the sha256 of every committed version of
 * nassaj-core's dist/codex/hooks.json, and whether the server already knows it
 * (KNOWN_RELEASED_CODEX_DISTS in server/services/isolation/codex-hook-trust.js).
 *
 * Usage: node scripts/codex-released-dists.mjs <nassaj-core checkout>
 * Exit 1 when a version is unknown: add its hash (with the commit and date) to KNOWN_DIST_SHA256
 * and its bytes to server/services/isolation/__fixtures__/codex-released-dists/ before the release.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

import { KNOWN_RELEASED_CODEX_DISTS } from '../server/services/isolation/codex-hook-trust.js';

const core = process.argv[2];
if (!core) {
  process.stderr.write('usage: node scripts/codex-released-dists.mjs <nassaj-core checkout>\n');
  process.exit(64);
}
const git = (...args) => execFileSync('git', ['-C', core, ...args], { maxBuffer: 8 * 1024 * 1024 });
const commits = git('log', '--format=%h %cs', '--', 'dist/codex/hooks.json').toString().split('\n').filter(Boolean);
let unknown = 0;
for (const line of commits) {
  const [commit, date] = line.split(' ');
  const sha = crypto.createHash('sha256').update(git('show', `${commit}:dist/codex/hooks.json`)).digest('hex');
  const known = KNOWN_RELEASED_CODEX_DISTS.has(sha);
  if (!known) unknown += 1;
  process.stdout.write(`${known ? 'known  ' : 'UNKNOWN'} ${sha} ${commit} ${date}\n`);
}
process.exit(unknown > 0 ? 1 : 0);
