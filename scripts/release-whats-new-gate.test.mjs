import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    HIGHLIGHTS_PATH, checkWhatsNewEntry, loadHighlights, parseArgs, runWhatsNewGate,
} from './release-whats-new-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A highlights.ts source shaped like the real one, with the given entries. */
function highlightsSource(entries) {
    const body = Object.entries(entries).map(([version, entry]) =>
        `  '${version}': { ar: ${JSON.stringify(entry.ar)}, en: ${JSON.stringify(entry.en)} },`).join('\n');
    return `export interface WhatsNewEntry { ar: readonly string[]; en: readonly string[]; }
export const WHATS_NEW: Readonly<Record<string, WhatsNewEntry>> = {
${body}
};
export function getWhatsNew(version: string | null | undefined, language: string): readonly string[] | null {
  if (!version) return null;
  const entry = Object.prototype.hasOwnProperty.call(WHATS_NEW, version) ? WHATS_NEW[version] : undefined;
  if (!entry) return null;
  const items = language.toLowerCase().startsWith('ar') ? entry.ar : entry.en;
  return items.length > 0 ? items : null;
}
`;
}

const GOOD = { ar: ['زرّ جديد في الإعدادات.'], en: ['A new button in Settings.'] };

/** A scripted spawnSync stand-in for `git show <ref>:<path>`. */
function fakeGit(files) {
    const calls = [];
    const run = (cmd, args) => {
        calls.push({ cmd, args });
        const spec = args.at(-1);
        return Object.hasOwn(files, spec) ? { status: 0, stdout: files[spec] }
            : { status: 128, stdout: '', stderr: `fatal: path '${spec}' does not exist` };
    };
    return { run, calls };
}

function gitFiles(version, entries) {
    return {
        'dddd4444:package.json': JSON.stringify({ version }),
        [`dddd4444:${HIGHLIGHTS_PATH}`]: highlightsSource(entries),
    };
}

const gate = (files, version) => runWhatsNewGate({
    sourceRoot: '/src', ref: 'dddd4444', version, run: fakeGit(files).run, log: () => {} });

test('parseArgs requires --ref and accepts an optional --version', () => {
    assert.deepEqual(parseArgs(['--ref', 'abc', '--version', '2.3.3.10']), { ref: 'abc', version: '2.3.3.10' });
    assert.deepEqual(parseArgs(['--ref', 'abc']), { ref: 'abc', version: '' });
    assert.throws(() => parseArgs([]), /--ref <sha> is required/);
    assert.throws(() => parseArgs(['--bogus', 'x']), /unknown or incomplete flag/);
});

test('loadHighlights evaluates the TypeScript module and exposes its own getWhatsNew', async () => {
    const mod = await loadHighlights(highlightsSource({ '1.0.0.1': GOOD }));
    assert.deepEqual(mod.getWhatsNew('1.0.0.1', 'ar'), GOOD.ar);
    assert.deepEqual(mod.getWhatsNew('1.0.0.1', 'en-US'), GOOD.en);
    assert.equal(mod.getWhatsNew('1.0.0.2', 'en'), null);
});

test('loadHighlights fails closed on a module it cannot evaluate', async () => {
    await assert.rejects(loadHighlights("import { x } from './elsewhere';\nexport const WHATS_NEW = x;\n"),
        /cannot evaluate highlights\.ts/);
    await assert.rejects(loadHighlights('export const OTHER = 1;\n'), /must export WHATS_NEW and getWhatsNew/);
});

test('checkWhatsNewEntry passes a complete bilingual entry', async () => {
    const mod = await loadHighlights(highlightsSource({ '1.0.0.1': GOOD }));
    assert.deepEqual(checkWhatsNewEntry(mod, '1.0.0.1'), []);
});

test('checkWhatsNewEntry names a missing entry', async () => {
    const mod = await loadHighlights(highlightsSource({ '1.0.0.1': GOOD }));
    const problems = checkWhatsNewEntry(mod, '1.0.0.2');
    assert.equal(problems.length, 1);
    assert.match(problems[0], /no entry for 1\.0\.0\.2/);
});

test('checkWhatsNewEntry names an empty or wrong-language side', async () => {
    const mod = await loadHighlights(highlightsSource({
        'a': { ar: [], en: GOOD.en },
        'b': { ar: GOOD.ar, en: [] },
        'c': { ar: ['English only here.'], en: GOOD.en },
        'd': { ar: GOOD.ar, en: ['   '] },
    }));
    assert.match(checkWhatsNewEntry(mod, 'a').join('\n'), /Arabic \(ar\) list is empty/);
    assert.match(checkWhatsNewEntry(mod, 'b').join('\n'), /English \(en\) list is empty/);
    assert.match(checkWhatsNewEntry(mod, 'c').join('\n'), /ar\[0\] has no Arabic text/);
    assert.match(checkWhatsNewEntry(mod, 'd').join('\n'), /en\[0\] has no English text/);
});

test('runWhatsNewGate reads both files at the frozen ref and passes a released version with an entry', async () => {
    const files = gitFiles('1.0.0.1', { '1.0.0.1': GOOD });
    const { run, calls } = fakeGit(files);
    const result = await runWhatsNewGate({ sourceRoot: '/src', ref: 'dddd4444', version: '1.0.0.1', run, log: () => {} });
    assert.deepEqual(result, { version: '1.0.0.1', ar: 1, en: 1 });
    assert.ok(calls.every(c => c.cmd === 'git' && (c.args.includes('show') || c.args.includes('ls-tree'))
        && c.args.some(arg => arg.startsWith('dddd4444'))), 'reads the ref, not the working tree');
    assert.ok(calls.some(c => c.args.at(-1) === `dddd4444:${HIGHLIGHTS_PATH}`));
});

test('runWhatsNewGate defaults the version to package.json at the ref', async () => {
    const result = await gate(gitFiles('1.0.0.1', { '1.0.0.1': GOOD }), '');
    assert.equal(result.version, '1.0.0.1');
});

test('runWhatsNewGate fails with the add-the-entry instruction when the version has none', async () => {
    await assert.rejects(gate(gitFiles('1.0.0.2', { '1.0.0.1': GOOD }), '1.0.0.2'), error => {
        assert.match(error.message, /no entry for 1\.0\.0\.2/);
        assert.match(error.message, /a fragment under docs\/releases\/next\/<ID>\.md/);
        assert.match(error.message, /an entry '1\.0\.0\.2' to src\/components\/version-upgrade\/whatsNew\/highlights\.ts/);
        assert.match(error.message, /no "What's new" dialog/);
        return true;
    });
});

test('runWhatsNewGate refuses a --version that differs from package.json at the ref', async () => {
    await assert.rejects(gate(gitFiles('1.0.0.1', { '1.0.0.1': GOOD, '1.0.0.2': GOOD }), '1.0.0.2'),
        /package\.json at dddd4444 is 1\.0\.0\.1, not the released 1\.0\.0\.2/);
});

test('runWhatsNewGate fails when git cannot read a file at the ref', async () => {
    await assert.rejects(gate({ 'dddd4444:package.json': JSON.stringify({ version: '1.0.0.1' }) }, '1.0.0.1'),
        /git show dddd4444:src\/components\/version-upgrade\/whatsNew\/highlights\.ts/);
});

test('the real highlights.ts evaluates and keeps a released entry valid', async () => {
    const mod = await loadHighlights(readFileSync(path.join(ROOT, HIGHLIGHTS_PATH), 'utf8'));
    assert.deepEqual(checkWhatsNewEntry(mod, '2.3.3.7'), []);
    assert.match(checkWhatsNewEntry(mod, '2.3.3.9').join('\n'), /no entry for 2\.3\.3\.9/);
});
