/** Named results of a Windows run: every announced check ends as pass, fail or unproven, and only passes are green. */
import fs from 'node:fs';

import { printable } from './windows-diagnostics.mjs';

/** Exit codes of a run that is not green; see `verdict`. */
export const EXIT = Object.freeze({ fail: 1, unproven: 2 });
const EVIDENCE = 300;

/** Thrown by a check that could not be made: its subject was neither shown right nor wrong. */
export class Unproven extends Error {}

/** Do one round `times` times; the exit code of the last bad round, or 0. Without a round nothing was proven, so that is an error. */
export async function repeat(times, round) {
  if (!/^[1-9]\d*$/.test(String(times))) throw new Error(`The number of rounds is a whole number of at least 1, not "${times}"`);
  let code = 0;
  for (let left = Number(times); left > 0; left -= 1) code = await round() || code;
  return code;
}

/** The parts of `groups` that `argument` names ("a,b"), all of them without one, in their own order. */
export function selectGroups(groups, argument) {
  if (!argument) return groups;
  const names = argument.split(',');
  const unknown = names.filter((name) => !Object.hasOwn(groups, name));
  if (unknown.length) throw new Error(`Unknown part: ${unknown.join(', ')}. There are: ${Object.keys(groups).join(', ')}`);
  return Object.fromEntries(Object.entries(groups).filter(([name]) => names.includes(name)));
}

/**
 * Results of the checks in `names`, all of which are announced before the first one runs. `check` runs one and
 * returns true when it passed; its `work` returns the evidence. What never ran is unproven at the end.
 */
export function createResults(names, { secrets = [], describe = async () => '', print = console.log, summary = process.env.GITHUB_STEP_SUMMARY } = {}) {
  const results = new Map(names.map((name) => [name, { state: 'unproven', detail: 'not reached' }]));
  let brokeOff = false;
  const clean = (detail) => printable(String(detail ?? ''), secrets);
  const firstLine = (detail) => clean(detail).split('\n')[0].slice(0, EVIDENCE);

  function record(name, state, detail) {
    results.set(name, { state, detail });
    print(`${state.toUpperCase()} ${name}: ${clean(detail)}`);
    return state === 'pass';
  }

  return {
    async check(name, work) {
      if (!results.has(name)) throw new Error(`The check "${name}" was not announced`);
      print(`--- ${new Date().toISOString().slice(11, 19)} ${name}`);
      try {
        return record(name, 'pass', await work());
      } catch (error) {
        record(name, error instanceof Unproven ? 'unproven' : 'fail', error instanceof Unproven ? error.message : error.stack ?? error);
        print(clean(await describe().catch((reason) => `no description: ${reason.message}`)));
        return false;
      }
    },
    /** Something went wrong outside the checks: those that did not run stay unproven, and the run is not green. */
    breakOff(what, detail) {
      brokeOff = true;
      print(`BROKE OFF ${what}: ${clean(detail)}`);
    },
    /** Print the list and return the exit code: 0 only when every check passed. */
    finish() {
      if (!results.size) throw new Error('No check was announced');
      const all = [...results].map(([name, { state, detail }]) => ({ name, state, detail: firstLine(detail) }));
      const lines = ['| Check | Result | Evidence |', '|---|---|---|',
        ...all.map(({ name, state, detail }) => `| ${name} | ${state === 'pass' ? state : `**${state.toUpperCase()}**`} | ${detail.replaceAll('|', '/')} |`)];
      print(lines.join('\n'));
      if (summary) fs.appendFileSync(summary, `${lines.join('\n')}\n\n`);
      const not = (wanted) => all.filter(({ state }) => state === wanted).map(({ name }) => name);
      for (const state of ['fail', 'unproven']) if (not(state).length) print(`::error::${state}: ${not(state).join('; ')}`);
      if (not('fail').length) return EXIT.fail;
      return brokeOff || not('unproven').length ? EXIT.unproven : 0;
    },
  };
}
