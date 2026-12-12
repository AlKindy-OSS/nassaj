// test-file-report.mjs — the per-file report lines the node test runners print
// (scripts/run-isolated-node-tests.mjs for test:server/test:src, and
// scripts/run-script-tests.mjs for test:scripts), and the one parser that reads
// them back. The release gate retries only the failing FILES of a suite when this
// report is complete, and the whole suite otherwise (T-2182). Every line starts a
// line of stdout, so it cannot be mistaken for test output in the middle of a line.

/** At most this many entries are printed per residue or worktree line. */
export const REPORT_ENTRY_LIMIT = 20;

const HEADER = /^## test:(server|src|scripts):(\d+)\/(\d+):(.+?)[ \t]*$/;
const EXIT = /^## test file (.+?) exited (\S+)[ \t]*$/;
const RESIDUE = /^## test file (.+?) left residue in the shared scratch: (\[.*\])[ \t]*$/;
const WORKTREE = /^## test file (.+?) changed the worktree: (\[.*\])[ \t]*$/;
const SUMMARY = /^## test run summary: files=(\d+) failed=(\d+) other=(\d+)[ \t]*$/;
// A file name the gate may hand back to `npm run <suite> -- <file>`: no option
// lookalike, no parent segment, nothing a shell would interpret.
const SAFE_TEST_PATH = /^[A-Za-z0-9_/][A-Za-z0-9._@+/-]*$/;

/** `## test:<scope>:<index>/<total>:<file>`, the section header before a file runs. */
export function fileHeader(scope, index, total, file) {
    return `## test:${scope}:${index}/${total}:${file}`;
}

/** `## test file <file> exited <status>` (B-1436), one per file. */
export function fileExitLine(file, status) {
    return `## test file ${file} exited ${status}`;
}

/** The file left `entries` in the run's shared scratch root: it FAILS. */
export function fileResidueLine(file, entries) {
    const shown = JSON.stringify(entries.slice(0, REPORT_ENTRY_LIMIT));
    return `## test file ${file} left residue in the shared scratch: ${shown}`;
}

/**
 * New `git status --porcelain` entries seen after the file. Diagnostic only: suites
 * run in parallel in one worktree, so the gate decides after every suite has ended.
 */
export function worktreeChangeLine(file, entries) {
    const shown = JSON.stringify(entries.slice(0, REPORT_ENTRY_LIMIT));
    return `## test file ${file} changed the worktree: ${shown}`;
}

/** The last line of a run; `other` counts failures that belong to no file (a crash-artifact check). */
export function runSummaryLine({ files, failed, other }) {
    return `## test run summary: files=${files} failed=${failed} other=${other}`;
}

/** Parse a JSON array of strings, or [] when the line was cut or tampered with. */
function parseEntries(text) {
    try {
        const value = JSON.parse(text);
        return Array.isArray(value) && value.every(entry => typeof entry === 'string') ? value : [];
    } catch {
        return [];
    }
}

/**
 * Collect every report line of a run's combined output.
 * @param {string} output stdout and stderr of one runner invocation
 */
export function readFileReport(output) {
    const report = { headers: [], exits: new Map(), residue: [], worktree: [], summaries: [] };
    for (const line of (output || '').split('\n')) {
        let match;
        if ((match = HEADER.exec(line))) {
            report.headers.push({ index: Number(match[2]), total: Number(match[3]), file: match[4] });
        } else if ((match = EXIT.exec(line))) {
            report.exits.set(match[1], [...(report.exits.get(match[1]) ?? []), match[2]]);
        } else if ((match = RESIDUE.exec(line))) {
            if (!report.residue.includes(match[1])) report.residue.push(match[1]);
        } else if ((match = WORKTREE.exec(line))) {
            report.worktree.push({ file: match[1], entries: parseEntries(match[2]) });
        } else if ((match = SUMMARY.exec(line))) {
            report.summaries.push({ files: Number(match[1]), failed: Number(match[2]), other: Number(match[3]) });
        }
    }
    return report;
}

/** One summary with no file-less failure, and exactly one header and exit per file, in order. */
function isCompleteReport({ headers, exits, summaries }) {
    if (summaries.length !== 1 || summaries[0].other !== 0) return false;
    const { files } = summaries[0];
    if (headers.length !== files || exits.size !== files) return false;
    return headers.every((header, position) => header.index === position + 1 && header.total === files
        && exits.get(header.file)?.length === 1);
}

/**
 * The files that failed in a run (non-zero exit or residue), in run order — or null
 * when the report is incomplete, disagrees with its summary, names an unsafe path,
 * or carries a failure outside any file. Null means "retry the whole suite".
 * @param {string} output combined output of one runner invocation
 * @returns {string[]|null}
 */
export function failingFilesFromReport(output) {
    const report = readFileReport(output);
    if (!isCompleteReport(report)) return null;
    const failing = report.headers.map(header => header.file)
        .filter(file => report.exits.get(file)[0] !== '0' || report.residue.includes(file));
    if (failing.length === 0 || failing.length !== report.summaries[0].failed) return null;
    const safe = failing.every(file => SAFE_TEST_PATH.test(file) && !file.split('/').includes('..'));
    return safe ? failing : null;
}

/** The files a run reported as leaving residue in its shared scratch root. */
export function residueFilesFromReport(output) {
    return readFileReport(output).residue;
}

/** Every `changed the worktree` line of a run, as { file, entries }. */
export function worktreeChangesFromReport(output) {
    return readFileReport(output).worktree;
}

/** True when the run reported `file` exiting 0 exactly once and leaving no residue. */
export function confirmsFilePassed(output, file) {
    const report = readFileReport(output);
    const exits = report.exits.get(file) ?? [];
    return exits.length === 1 && exits[0] === '0' && !report.residue.includes(file);
}
