#!/usr/bin/env node
// release-whats-new-gate.mjs — B-1906 release gate.
//
// The "What's new" dialog appears after an update only when
// src/components/version-upgrade/whatsNew/highlights.ts has an entry for the
// running version (getWhatsNew returns null otherwise, and the dialog stays hidden).
// 2.3.3.8 and 2.3.3.9 shipped without one, so users saw nothing. This gate fails the
// release unless the frozen ref has a non-empty Arabic and English entry for the
// exact version being released.
//
// The module is evaluated, not pattern-matched: it is transpiled with the
// repository's own TypeScript and imported, and the check calls the module's own
// getWhatsNew, the same function the client uses. A regex would drift from the
// real lookup (quoting, comments, computed keys); evaluation cannot.
//
// T-2213 (ADR-256): the entry for the released version is the highlights.ts entry (if
// any) followed by the "What's new" items of the fragments under docs/releases/next/ at
// the ref (shared/release-note-fragments.js), exactly as the client merges them at build
// time. Fragments count only for the version package.json holds at the ref.
//
// Usage: node scripts/release-whats-new-gate.mjs --ref <sha> [--version <x.y.z.w>]
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { FRAGMENT_DIR, combineWhatsNew, parseFragmentFiles } from '../shared/release-note-fragments.js';

export const HIGHLIGHTS_PATH = 'src/components/version-upgrade/whatsNew/highlights.ts';
const ARABIC = /\p{Script=Arabic}/u;
const LATIN = /\p{Script=Latin}/u;
const LANGUAGES = [
    { key: 'ar', name: 'Arabic', locale: 'ar', script: ARABIC },
    { key: 'en', name: 'English', locale: 'en', script: LATIN },
];

/**
 * Parse CLI flags.
 * @param {string[]} argv
 * @returns {{ref:string, version:string}}
 */
export function parseArgs(argv) {
    const options = { ref: '', version: '' };
    for (let index = 0; index < argv.length; index += 2) {
        const [flag, value] = [argv[index], argv[index + 1]];
        if (flag === '--ref' && value) options.ref = value;
        else if (flag === '--version' && value) options.version = value;
        else throw new Error(`unknown or incomplete flag: ${flag}`);
    }
    if (!options.ref) throw new Error('--ref <sha> is required');
    return options;
}

/**
 * Transpile highlights.ts and import it. Fails closed when it cannot be evaluated
 * on its own or lacks the two exports the client relies on.
 * @param {string} source TypeScript source of highlights.ts
 * @returns {Promise<{WHATS_NEW:object, getWhatsNew:Function}>}
 */
export async function loadHighlights(source) {
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    let mod;
    try {
        mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
    } catch (error) {
        throw new Error(`cannot evaluate highlights.ts on its own (keep it free of imports): ${error.message}`);
    }
    if (!mod.WHATS_NEW || typeof mod.getWhatsNew !== 'function') {
        throw new Error('highlights.ts must export WHATS_NEW and getWhatsNew');
    }
    return mod;
}

/** Problems with one language side of an entry, read through the module's getWhatsNew. */
function languageProblems(mod, version, { key, name, locale, script }) {
    const items = mod.getWhatsNew(version, locale);
    if (!items) return [`the ${name} (${key}) list is empty`];
    return items.flatMap((item, index) => (typeof item === 'string' && script.test(item)
        ? [] : [`${key}[${index}] has no ${name} text`]));
}

/**
 * Every problem with `version`'s entry; empty when it is complete in both languages.
 * @param {{WHATS_NEW:object, getWhatsNew:Function}} mod evaluated highlights module
 * @param {string} version
 * @returns {string[]}
 */
export function checkWhatsNewEntry(mod, version) {
    if (!Object.prototype.hasOwnProperty.call(mod.WHATS_NEW, version)) return [`no entry for ${version}`];
    return LANGUAGES.flatMap(language => languageProblems(mod, version, language));
}

/** Problems with one language list of an entry. */
function itemProblems(items, { key, name, script }) {
    if (!items?.length) return [`the ${name} (${key}) list is empty`];
    return items.flatMap((item, index) => (typeof item === 'string' && script.test(item)
        ? [] : [`${key}[${index}] has no ${name} text`]));
}

/**
 * The "What's new" entry for `version` at `ref` and every problem with it: the
 * highlights.ts entry followed by the fragments' items (fragments only when `version`
 * is package.json's at the ref). `read(file)` returns a file at the ref (throws when
 * absent), `list(dir)` its paths under dir ([] when none).
 * @returns {Promise<{entry:{ar:string[], en:string[]}|null, problems:string[]}>}
 */
export async function whatsNewAt({ read, list, version }) {
    const mod = await loadHighlights(read(HIGHLIGHTS_PATH));
    const base = Object.prototype.hasOwnProperty.call(mod.WHATS_NEW, version) ? mod.WHATS_NEW[version] : null;
    let fragments = { ar: [], en: [] };
    if (packagedVersion(read) === version) {
        const files = Object.fromEntries(list(FRAGMENT_DIR).map(file => [file, read(file)]));
        try {
            fragments = combineWhatsNew(parseFragmentFiles(files));
        } catch (error) {
            return { entry: null, problems: [`a release-note fragment is invalid: ${error.message}`] };
        }
    }
    if (!base && !fragments.ar.length) return { entry: null, problems: [`no entry for ${version}`] };
    const entry = { ar: [...(base?.ar ?? []), ...fragments.ar], en: [...(base?.en ?? []), ...fragments.en] };
    return { entry, problems: LANGUAGES.flatMap(language => itemProblems(entry[language.key], language)) };
}

/** package.json's version at the ref, or null when unreadable (then no fragment counts: stricter). */
function packagedVersion(read) {
    try { return JSON.parse(read('package.json')).version ?? null; } catch { return null; }
}

/** Default runner: synchronous spawn with captured output. */
function spawnRun(cmd, args, opts = {}) {
    return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...opts });
}

function gitShow(run, sourceRoot, ref, file) {
    const result = run('git', ['-C', sourceRoot, 'show', `${ref}:${file}`]);
    if (result?.status === 0) return String(result.stdout);
    const reason = String(result?.stderr || result?.error?.message || '').trim();
    throw new Error(`git show ${ref}:${file} failed (exit ${result?.status ?? 'none'})${reason ? `: ${reason}` : ''}`);
}

/** Paths under `dir` at `ref` (`git ls-tree`); [] when the directory is absent. */
function gitList(run, sourceRoot, ref, dir) {
    const result = run('git', ['-C', sourceRoot, 'ls-tree', '--name-only', ref, `${dir}/`]);
    return result?.status === 0 ? String(result.stdout).split('\n').filter(Boolean) : [];
}

/** The released version: package.json at the ref, which `version` (when given) must equal. */
function releasedVersion(run, sourceRoot, ref, version) {
    const packaged = JSON.parse(gitShow(run, sourceRoot, ref, 'package.json')).version;
    if (version && version !== packaged) {
        throw new Error(`package.json at ${ref} is ${packaged}, not the released ${version}`);
    }
    return packaged;
}

/**
 * Check the "What's new" entry for the released version at `ref`. Throws a
 * releaser-facing error naming every problem; returns the item counts on success.
 * @param {{sourceRoot:string, ref:string, version?:string, run?:Function, log?:Function}} options
 * @returns {Promise<{version:string, ar:number, en:number}>}
 */
export async function runWhatsNewGate({ sourceRoot, ref, version = '', run = spawnRun, log = console.log }) {
    const released = releasedVersion(run, sourceRoot, ref, version);
    const { entry, problems } = await whatsNewAt({ version: released,
        read: file => gitShow(run, sourceRoot, ref, file), list: dir => gitList(run, sourceRoot, ref, dir) });
    if (problems.length) {
        throw new Error(`"What's new" highlights for ${released} at ${ref} are incomplete:\n  `
            + `${problems.join('\n  ')}\n  Without a complete entry users get no "What's new" dialog after `
            + `this update. Fix: add '## ar' and '## en' items to a fragment under ${FRAGMENT_DIR}/<ID>.md `
            + `(or an entry '${released}' to ${HIGHLIGHTS_PATH}) with plain user-facing items in both ar and en `
            + '(cover every user-visible change since the last entry), commit, and release again.');
    }
    const counts = { version: released, ar: entry.ar.length, en: entry.en.length };
    log(`"What's new" highlights for ${released}: ${counts.ar} ar / ${counts.en} en items`);
    return counts;
}

async function main(argv) {
    const { ref, version } = parseArgs(argv);
    const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    await runWhatsNewGate({ sourceRoot, ref, version });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).catch(error => {
        console.error(`"What's new" highlights gate FAILED: ${error.message}`);
        process.exitCode = 1;
    });
}
