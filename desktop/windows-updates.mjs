/**
 * The updates of an installed Nassaj on a disposable Windows computer (ADR-276 D8: A1 to A4, A6 to A10, A12),
 * from two installers of one package, with the releases, the model and the lost connection on this computer.
 *
 *   node package-installer.mjs <stage> --feed <FEED_ADDRESS>
 *   node package-installer.mjs <stage> --as-older <earlier version> --feed <FEED_ADDRESS>
 *   node windows-updates.mjs [parts, for example running,damaged] [times]     (default: all, once)
 *
 * It exits with 0 only when every check passed, with 1 after a failure and with 2 when something is unproven.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MODEL } from './window/test/fake-model.mjs';
import { Computer } from './windows-updates-computer.mjs';
import { startFeed, startPatientModel } from './windows-updates-network.mjs';
import { createResults, repeat, selectGroups } from './windows-updates-results.mjs';
import { PARTS } from './windows-updates-scenarios.mjs';

/** Run `parts` on `computer` one after the other; a part that cannot begin leaves its checks unproven. Returns the exit code. */
export async function runParts(parts, computer, { secrets, feed, model, print = console.log }) {
  const credentials = { username: 'localtest', password: randomBytes(24).toString('base64url') };
  secrets.push(credentials.password);
  const results = createResults(Object.values(parts).flatMap(({ checks }) => checks), { secrets, print, describe: () => computer.describe() });
  const world = { computer, feed, model, user: { credentials }, secrets };
  for (const [name, { run }] of Object.entries(parts)) {
    const from = Date.now();
    let isClean = true;
    const check = async (...args) => {
      const isPassed = await results.check(...args);
      isClean &&= isPassed;
      return isPassed;
    };
    try {
      await run(world, check);
      if (isClean) computer.finishPart();
    } catch (error) {
      results.breakOff(name, `${error.stack}\n${await computer.describe().catch((reason) => reason.message)}`);
    }
    print(`TIME ${name}: ${Math.round((Date.now() - from) / 1000)} s`);
  }
  await computer.endEverything();
  return results.finish();
}

async function runOnWindows(argument, times = '1') {
  if (process.env.NASSAJ_DISPOSABLE_PROFILE !== '1') throw new Error('Set NASSAJ_DISPOSABLE_PROFILE=1 on a disposable machine');
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');
  const parts = selectGroups(PARTS, argument);
  const secrets = [];
  const computer = new Computer({ installers: path.join(path.dirname(fileURLToPath(import.meta.url)), 'release'), secrets });
  const network = { feed: await startFeed(), model: await startPatientModel(MODEL) };
  return repeat(times, () => runParts(parts, computer, { secrets, ...network }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await runOnWindows(...process.argv.slice(2)));
