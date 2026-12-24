/**
 * read-only-command — the shell commands Claude Code runs without a prompt, for the parity
 * engine (ADR-275, T-2261). Measured on Claude Code 2.1.355; a closed list, so anything not
 * reviewed here keeps the engine's own answer (ask).
 *
 * This file reads the command itself instead of trusting bash-command-split.js, which reports
 * what a command surely writes, not that it writes nothing (`find . -delete`, `cat $(touch z)`).
 * A command qualifies only when it is plain words joined by `&&`, `||`, `;` or `|`: no
 * expansion, substitution, redirection, glob, escape, comment, subshell or background part.
 * Every word must then match the form its place allows; one that does not is not reviewed.
 */
import fs from 'node:fs';
import path from 'node:path';

import { gitRepositoryIsPlain } from './git-directory-check.js';

/** Characters that mean something to a shell outside quotes, and inside double quotes. */
const UNQUOTED_SPECIAL = /[$`\\(){}<>*?[\]&|;\n\r]/u;
const DOUBLE_QUOTED_SPECIAL = /[$`\\!\n\r]/u;
/** All a command may hold: printable ASCII, tabs, and the letters and digits of any script. */
const COMMAND_TEXT = /^[\x20-\x7e\t\p{L}\p{M}\p{N}]*$/u;
/** Directories one command may be in; a longer chain is not reviewed. */
const MAX_BASES = 16;
/** Claude does not judge a longer command. */
const MAX_COMMAND = 10_000;
/** A word: even in quotes never a `$`, backtick, brace or backslash before a space, and never `~` or `=` first. */
const WORD = /^(?![~=])(?:[^$`{}\\]|\\(?![\s$`{}]|$))*$/u;

/** The value forms options take. */
const COUNT = /^\d+$/u;
const SIGNED = /^[+-]?\d+$/u;
const TEXT = /^(?!-)/u;
/** The placeholders that make git start the configured gpg program; refused anywhere in a git command. */
const GPG_FORMAT = /%[-+ ]*G/u;

const flags = (letters, valued = {}, long = [], longValued = {}) => ({ letters, valued, long, longValued });
const HEAD = flags('qv', { n: SIGNED, c: SIGNED }, [], { '--lines': SIGNED, '--bytes': SIGNED });

/**
 * Reviewed options of the text readers: letters that may be bundled, letters with a value (alone
 * in their word), long options, long options with a value after `=`.
 */
const READERS = Object.freeze({
  cat: flags('nbAETsv', {}, ['--number']),
  head: HEAD,
  tail: HEAD,
  wc: flags('lwcmL', {}, ['--lines']),
  ls: flags('laAh1RtrSdFispgonX', {}, [], { '--color': TEXT, '--time-style': TEXT }),
  grep: flags('rniEFPGclLovwxqshHIazb', { A: COUNT, B: COUNT, C: COUNT, m: COUNT, e: TEXT }, ['--line-number'],
    { '--include': TEXT, '--exclude': TEXT, '--exclude-dir': TEXT, '--color': TEXT, '--context': COUNT }),
  sed: flags('nE', {}, ['--quiet']),
});
const SED_PRINT = /^\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)*$/u;

const FIND_VALUE = /^(?:[+-]?\d|(?!-))/u;
/** `find` tests: name → number of arguments. No action, no `-follow`, nothing that reads another file. */
const FIND_WORDS = Object.freeze({
  '-name': 1, '-iname': 1, '-path': 1, '-wholename': 1, '-iwholename': 1, '-type': 1, '-maxdepth': 1, '-mindepth': 1, '-size': 1,
  '-mtime': 1, '-mmin': 1, '-ctime': 1, '-cmin': 1, '-atime': 1, '-amin': 1, '-perm': 1, '-user': 1, '-links': 1,
  '-empty': 0, '-not': 0, '!': 0, '-a': 0, '-and': 0, '-o': 0, '-prune': 0, '-print': 0, '-print0': 0, '-xdev': 0, '-false': 0, '-quit': 0,
});

const DIFF_FLAGS = ['--stat', '--shortstat', '--numstat', '--summary', '--name-only', '--name-status', '-p'];
/** Reviewed options of the git readers: exact words, words with a value after `=`, words that take the next one. */
const GIT = Object.freeze({
  status: { exact: ['-s', '--short', '-b', '--branch', '--porcelain', '-v', '--long', '--ignored'], prefix: {}, valued: {} },
  diff: { exact: [...DIFF_FLAGS, '--cached', '--staged', '--no-color', '--word-diff', '--minimal', '--check', '-M', '--no-ext-diff'],
    prefix: { '--diff-filter': TEXT }, valued: {} },
  show: { exact: ['--stat', '--numstat', '--name-only', '--name-status', '--oneline', '-s', '--no-patch', '-p'],
    prefix: { '--format': TEXT, '--pretty': TEXT }, valued: {} },
  log: { exact: ['--oneline', '--stat', '--shortstat', '--numstat', '--graph', '--all', '--branches', '--tags', '--remotes', '--decorate',
    '--no-decorate', '--name-only', '--name-status', '--reverse', '--merges', '--no-merges', '--first-parent', '--follow', '--abbrev-commit',
    '--no-color', '-p', '--patch'],
  prefix: { '--max-count': COUNT, '--skip': COUNT, '--since': TEXT, '--after': TEXT, '--until': TEXT, '--before': TEXT, '--author': TEXT,
    '--grep': TEXT, '--format': TEXT, '--pretty': TEXT, '--date': TEXT },
  valued: { '-n': COUNT, '-S': TEXT, '-G': TEXT } },
});

/** One quoted run starting at `at`: its literal text and the index after it, or null. */
function quotedRun(command, at) {
  const quote = command[at];
  const end = command.indexOf(quote, at + 1);
  if (end < 0) return null;
  const literal = command.slice(at + 1, end);
  return quote === '"' && DOUBLE_QUOTED_SPECIAL.test(literal) ? null : { literal, next: end + 1 };
}

/** The separator at `at` (`&&`, `||`, `;`, `|`), or null. */
function separatorAt(command, at) {
  const two = command.slice(at, at + 2);
  if (two === '&&' || two === '||') return two;
  if (command[at] === '|') return two === '|&' ? null : '|';
  return command[at] === ';' && two !== ';;' ? ';' : null;
}

/** Whether an unquoted character may not be part of a plain word. */
const breaksWord = (char, word, next) => UNQUOTED_SPECIAL.test(char) || (word === null && (char === '#' || char === '~' || char === '='))
  || (char === '=' && next === '~') || (char === '!' && word !== null);

/** The words of every part, or null when the command is not plain words and separators. */
export function plainParts(command) {
  if (typeof command !== 'string' || command.length > MAX_COMMAND || !COMMAND_TEXT.test(command)) return null;
  const parts = [[]];
  let word = null;
  const endWord = () => { if (word !== null) parts.at(-1).push(word); word = null; };
  for (let at = 0; at < command.length;) {
    const char = command[at];
    const separator = separatorAt(command, at);
    if (separator) { endWord(); parts.push([]); at += separator.length; continue; }
    if (char === ' ' || char === '\t') { endWord(); at += 1; continue; }
    if (char === "'" || char === '"') {
      const run = quotedRun(command, at);
      if (!run) return null;
      word = (word ?? '') + run.literal;
      at = run.next;
      continue;
    }
    if (breaksWord(char, word, command[at + 1])) return null;
    word = (word ?? '') + char;
    at += 1;
  }
  endWord();
  if (parts.length > 1 && parts.at(-1).length === 0 && /;\s*$/u.test(command)) parts.pop();
  return parts.every((part) => part.length > 0 && part.every((each) => WORD.test(each))) ? parts : null;
}

/** Whether `word` is `--name=value` with a value of the form that option takes. */
function longValueFits(word, options) {
  const equals = word.indexOf('=');
  const name = word.slice(0, equals);
  return equals > 0 && Object.hasOwn(options, name) && options[name].test(word.slice(equals + 1));
}

/** One reader option word and the one after it: how many words it takes, or 0 when it is not reviewed. */
function optionWords(word, next, spec) {
  if (word.startsWith('--')) return spec.long.includes(word) || longValueFits(word, spec.longValued) ? 1 : 0;
  if (spec === HEAD && /^-\d+$/u.test(word)) return 1;
  const value = Object.hasOwn(spec.valued, word[1]) ? spec.valued[word[1]] : null;
  if (value && word.length === 2) return next !== undefined && value.test(next) ? 2 : 0;
  if (value) return value !== TEXT && value.test(word.slice(2)) ? 1 : 0;
  return [...word.slice(1)].every((letter) => spec.letters.includes(letter)) ? 1 : 0;
}

/** Options and operands of a reader, or null when one option is not reviewed. */
function readerWords(name, words) {
  const spec = READERS[name];
  const options = [];
  const operands = [];
  for (let index = 0; index < words.length;) {
    const word = words[index];
    if (word === '--') return { options, operands: [...operands, ...words.slice(index + 1)] };
    if (!word.startsWith('-') || word === '-') { operands.push(word); index += 1; continue; }
    const taken = optionWords(word, words[index + 1], spec);
    if (taken === 0) return null;
    options.push(word);
    index += taken;
  }
  return { options, operands };
}

const hasLetter = (options, letter) => options.some((word) => !word.startsWith('--') && word.includes(letter));

/** The path operands of a text reader (`.` when it reads the directory it is in), or null. */
function readerPaths(name, words) {
  const read = readerWords(name, words);
  if (!read) return null;
  const { options, operands } = read;
  if (name === 'ls') return operands.length ? operands : ['.'];
  if (name === 'sed') {
    const silent = hasLetter(options, 'n') || options.includes('--quiet');
    return silent && SED_PRINT.test(operands[0] ?? '') && !operands.includes('-') ? operands.slice(1) : null;
  }
  if (name !== 'grep') return operands;
  const files = options.includes('-e') ? operands : operands.slice(1);
  return files.length === 0 && hasLetter(options, 'r') ? ['.'] : files;
}

/** The directories a `find` without any action walks, or null. */
function findPaths(words) {
  let index = 0;
  while (index < words.length && !words[index].startsWith('-') && words[index] !== '!') index += 1;
  const starts = words.slice(0, index);
  if (starts.some((start) => /[*?[]/u.test(start))) return null;
  while (index < words.length) {
    if (!Object.hasOwn(FIND_WORDS, words[index])) return null;
    const valued = FIND_WORDS[words[index]] === 1;
    if (valued && !FIND_VALUE.test(words[index + 1] ?? '-')) return null;
    index += valued ? 2 : 1;
  }
  return starts.length ? starts : ['.'];
}

/** Every operand of a reviewed git reader (a revision is checked as if it were a path), or null. */
function gitPaths([subcommand, ...words]) {
  if (!Object.hasOwn(GIT, subcommand ?? '') || words.some((word) => GPG_FORMAT.test(word))) return null;
  const spec = GIT[subcommand];
  const operands = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === '--') return [...operands, ...words.slice(index + 1)];
    if (!word.startsWith('-')) { operands.push(word); continue; }
    if (Object.hasOwn(spec.valued, word)) {
      index += 1;
      if (!spec.valued[word].test(words[index] ?? '-')) return null;
      continue;
    }
    const reviewed = spec.exact.includes(word) || longValueFits(word, spec.prefix) || (subcommand === 'log' && /^-\d+$/u.test(word));
    if (!reviewed) return null;
  }
  return operands;
}

/** The targets of a plain `touch` or `mkdir`, or null. */
function createdPaths(name, words) {
  if (name === 'touch') return words.length && !words.some((word) => word.startsWith('-')) ? words : null;
  const targets = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === '--') { targets.push(...words.slice(index + 1)); break; }
    if (word === '-m') { index += 1; if (!/^[0-7]{3,4}$/u.test(words[index] ?? '')) return null; continue; }
    if (!word.startsWith('-')) targets.push(word);
    else if (!/^-[pv]+$/u.test(word) && word !== '--parents') return null;
  }
  return targets.length ? targets : null;
}

/** What one part touches: `{ reads }`, `{ writes }` or `{ cd }`, or null when it is not reviewed. */
function partPaths([name, ...words]) {
  if (name === 'cd') return words.length === 1 && !words[0].startsWith('-') && words[0] ? { cd: words[0] } : null;
  if (name === 'pwd') return words.length === 0 ? { reads: [] } : null;
  if (name === 'echo') return { reads: [] };
  const writes = name === 'touch' || name === 'mkdir' ? createdPaths(name, words) : null;
  if (writes) return { writes };
  let reads = null;
  if (Object.hasOwn(READERS, name)) reads = readerPaths(name, words);
  else if (name === 'find') reads = findPaths(words);
  else if (name === 'git') reads = gitPaths(words);
  return reads && { reads };
}

/** The real path of `entry`; the entry itself when nothing is there; null when that cannot be told. */
function realEntry(entry) {
  try { return fs.realpathSync(entry); } catch { /* absent, or a link to nowhere: told apart below */ }
  try { fs.lstatSync(entry); return null; } catch (error) { return error?.code === 'ENOENT' ? entry : null; }
}

/** `file` as the kernel resolves it from `base`: each link is followed before the next `..`. Null when that cannot be told. */
export function kernelPath(base, file) {
  let current = path.isAbsolute(file) ? '/' : realEntry(base);
  for (const part of file.split('/')) {
    if (current === null) return null;
    if (part === '' || part === '.') continue;
    current = part === '..' ? path.dirname(current) : realEntry(path.join(current, part));
  }
  return current;
}

/** Whether a `..` follows a named folder: where that leads depends on links, so Claude asks. */
const climbsBack = (file) => /(?:^|\/)(?!\.{0,2}(?:\/|$))[^/]+\/(?:.*\/)?\.\.(?:\/|$)/u.test(file);

/** Both forms of `file` from every base, or null when one cannot be resolved. */
function formsFrom(bases, file) {
  if (file === '') return null;
  const forms = bases.map((base) => ({ normal: path.resolve(base, file), real: kernelPath(base, file) }));
  return forms.every((form) => form.real !== null) ? forms : null;
}

/** What Claude asks about although every word is reviewed: git, touch or mkdir after a `cd`, or git in an unproven repository. */
const partAsks = (name, touched, bases) => ((name === 'git' || touched.writes !== undefined) && bases.length > 1)
  || (name === 'git' && !gitRepositoryIsPlain(bases[0]));

/**
 * The paths of a command made only of reviewed readers (plus plain `touch` and `mkdir`), or null.
 * After a `cd`, a path is taken from every directory the command may be in. `asks` marks a command
 * whose paths are known, so deny rules see them, but which Claude still asks about.
 * @param {unknown} command
 * @param {{ cwd: string, bashCwd?: string|null }} dirs the session directory, and the call's own
 * @returns {{ reads: Array<{ normal: string, real: string }>, writes: Array<{ normal: string, real: string }>, asks: boolean }|null}
 */
export function reviewedCommandPaths(command, { cwd, bashCwd }) {
  const parts = plainParts(command);
  if (!parts) return null;
  let bases = [...new Set([path.resolve(cwd), path.resolve(bashCwd ?? cwd)])];
  const result = { reads: [], writes: [], asks: parts.filter(([name]) => name === 'cd').length > 1 };
  for (const part of parts) {
    const touched = partPaths(part);
    if (!touched) return null;
    const files = touched.cd === undefined ? touched.writes ?? touched.reads : [touched.cd];
    const forms = files.map((file) => formsFrom(bases, file));
    if (forms.includes(null)) return null;
    result[touched.writes ? 'writes' : 'reads'].push(...forms.flat());
    result.asks ||= files.some(climbsBack) || partAsks(part[0], touched, bases);
    if (touched.cd === undefined) continue;
    result.asks ||= touched.cd.split('/').includes('..');
    bases = [...new Set([...bases, ...forms.flat().map((form) => form.normal)])];
    if (bases.length > MAX_BASES) return null;
  }
  return result;
}
