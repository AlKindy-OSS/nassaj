/**
 * candidate-redaction-check (T-2273): a downloaded release tests its own secret hiding on this
 * machine before the update installs it: its own bundle, the Node it would pick, its own self-test,
 * with a new key and an empty list, all inside a throwaway folder.
 *
 * CONTRACT: the INSTALLED release runs this file of the NEW one (services/candidate-redaction-preflight.js):
 *   node <candidate>/server/server/services/model-redaction/candidate-redaction-check.js <bundle source> <throwaway folder>
 * and reads the last line of its output, `{"problems": string[], "outcome": string|null}`. Moving the file
 * or changing that line stops every enforcing server from updating.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildHostSetDocument, defaultRedactionDir, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from './host-fingerprint-set.js';
import { ensureRedactionBundle } from './redaction-bundle-deploy.js';
import { runRedactionSelfTest } from './redaction-self-test.js';

/** A machine too busy to finish leaked nothing: the running server treats it the same way. */
const NOT_A_FAILURE = new Set(['masked', 'deadline']);

/**
 * @param {{sourceDir: string, home: string, env: NodeJS.ProcessEnv, selfTest?: typeof runRedactionSelfTest,
 *   logger?: {warn: (line: string) => void}}} input `home` an empty folder the caller removes; `env.HOME` is it
 * @returns {Promise<{problems: string[], outcome: string|null}>} [] when this release hides secrets here
 */
export async function checkCandidateRedaction({ sourceDir, home, env, selfTest = runRedactionSelfTest, logger = console }) {
  const bundle = ensureRedactionBundle({ root: path.join(home, 'bundle'), sourceDir, logger });
  if (!bundle.verified) return { problems: [bundle.problem], outcome: null };
  const dir = defaultRedactionDir(home);
  writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir) }));
  writeProvisionedMarker(dir);
  const launch = { command: bundle.entries.find(({ event }) => event === 'PostToolUse').hook.command, env, cwd: home, userId: null };
  let outcome = await selfTest(launch);
  if (outcome !== 'masked') outcome = await selfTest(launch);
  return { problems: NOT_A_FAILURE.has(outcome) ? [] : [`self_test:${outcome}`], outcome };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [sourceDir, home] = process.argv.slice(2);
  process.stdout.write(`${JSON.stringify(await checkCandidateRedaction({ sourceDir, home, env: process.env }))}\n`);
}
