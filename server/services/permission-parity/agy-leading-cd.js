/**
 * agy-leading-cd (B-2165): where a shell command that must not run in its starting folder really runs.
 *
 * agy 1.6.3 starts the commands of a guarded sub-agent with `Workspace: share` in the hooks folder, and
 * its run_command takes no working folder. So the command itself must leave first, with a `cd` whose
 * target can be read for certain: anything a shell would expand, join or resolve in another way is refused.
 */
import fs from 'node:fs';
import path from 'node:path';

/** `cd`, one absolute folder (bare, or one whole quoted word, with nothing to expand), then `&&`. */
const LEADING_CD = /^[ \t]*cd[ \t]+(?:--[ \t]+)?(?:(\/[^\s\p{Cc}'"\\$`*?[\]{}()<>|&;~#!]*)|'(\/[^'\p{Cc}]*)'|"(\/[^"\\$`!\p{Cc}]*)")[ \t]*&&/u;
/** Text in which a quote may not be a plain quote, so quoted parts are not told apart. */
const UNSURE_QUOTES = /\\|`|\$['"({]|#|<</u;
/** A single `&` with something after it: the `cd` then ran in the background, and the rest did not follow it (`&>` too, in a plain sh). */
const BACKGROUND = /(?<![&<>|])&(?!&)\s*\S/u;
/** The ways a shell names the folder it came from. */
const WAY_BACK = /OLDPWD|(?:^|[\s=:])~-|\b(?:cd|chdir)(?:\s+-[-\w@]+)*\s+-(?![-\w])/u;

function isFolder(folder) {
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
}

/**
 * The folder everything after the leading `cd` of `command` runs in, or null when that is not certain.
 * It exists: a failed `cd` would leave what follows a later `;` in the starting folder.
 * @param {string} command
 * @returns {string|null}
 */
export function leadingCdFolder(command) {
  const match = LEADING_CD.exec(command);
  const folder = match && (match[1] ?? match[2] ?? match[3]);
  if (!folder || folder.split('/').includes('..') || !isFolder(folder)) return null;
  const rest = command.slice(match[0].length);
  if (BACKGROUND.test(UNSURE_QUOTES.test(rest) ? rest : rest.replace(/'[^']*'|"[^"]*"/gu, ''))) return null;
  return WAY_BACK.test(rest.replace(/[\\'"]/gu, '')) ? null : path.resolve(folder);
}
