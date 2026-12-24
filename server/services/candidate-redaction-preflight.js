/**
 * candidate-redaction-preflight (T-2273, ADR-236): before an update installs the new version, that
 * version proves on this machine that it hides secrets from Claude. Without this, a server that
 * refuses to start Claude when the check is broken could be updated into one where Claude never starts.
 *
 * It runs in the update job, once the new version is built (or a prepared build is adopted): the
 * read-only checks before the download (scripts/lib/update-preflight-checks.mjs) have no new version
 * to test. The INSTALLED release runs it, so it applies to updates started from the first release
 * that has it.
 */
import fs from 'node:fs';
import path from 'node:path';

const SCRIPT = path.join('server', 'server', 'services', 'model-redaction', 'candidate-redaction-check.js');
const BUNDLE_SOURCE = path.join('source', 'server', 'assets', 'claude-hooks', 'model-secret-redact');
const CODE_RE = /^[a-z_]{1,60}(?::[a-z_]{1,60})?$/;
/** The new version's check is missing, crashed, or answered something else. */
const UNUSABLE = 'check_unusable';

/** The problem codes in the check's last output line. */
function problemsIn({ code, stdout }) {
    try {
        const { problems } = JSON.parse(stdout.trim().split('\n').at(-1));
        return code === 0 && Array.isArray(problems) && problems.every((problem) => CODE_RE.test(problem)) ? problems : [UNUSABLE];
    } catch {
        return [UNUSABLE];
    }
}

/** Removes the throwaway folder. One that stays holds only made-up data, so it never decides the check. */
function removeThrowaway(home, onOutput) {
    try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
        onOutput?.(`secret hiding: the check's temporary folder could not be removed (${error?.code ?? 'unknown'})\n`);
    }
}

/** Runs the new version's own check in a throwaway folder: no path of the running server reaches it. */
async function testCandidate(candidateRoot, run, onOutput) {
    const home = path.join(candidateRoot, 'redaction-check');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    try {
        return problemsIn(await run(process.execPath, [path.join(candidateRoot, SCRIPT), path.join(candidateRoot, BUNDLE_SOURCE), home], {
            cwd: home,
            env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, NASSAJ_HARNESS_DATA_HOME: home, DATABASE_PATH: path.join(home, 'db.sqlite') },
        }));
    } finally {
        removeThrowaway(home, onOutput);
    }
}

/**
 * Refuses the new version when it does not hide secrets here and this server enforces that.
 * With the owner's switch off nothing is tested; a server that does not enforce yet only reports.
 * @param {{policy: () => Promise<{enabled: boolean, armed: boolean}>, candidateRoot: string,
 *   run: (command: string, args: string[], options: object) => Promise<{code: number|null, stdout: string}>,
 *   onOutput?: (line: string) => void, createError: (code: string, message: string, status: number, details: object) => Error}} input
 * @throws {Error} code `candidate_redaction_failed`, status 409, details with the problem codes
 */
export async function assertCandidateRedaction({ policy, candidateRoot, run, onOutput, createError }) {
    const { enabled, armed } = await policy();
    if (!enabled) {
        onOutput?.('secret hiding: switched off by the owner; the new version is not tested\n');
        return;
    }
    const problems = await testCandidate(candidateRoot, run, onOutput);
    if (problems.length === 0) {
        onOutput?.('secret hiding: the new version passed\n');
        return;
    }
    onOutput?.(`secret hiding: the new version does not hide secrets here (${problems.join(', ')})\n`);
    if (!armed) {
        onOutput?.('secret hiding: not enforced on this server yet; the update continues\n');
        return;
    }
    throw createError('candidate_redaction_failed',
        `The new version does not hide secrets from Claude on this server (${problems.join(', ')}), so Claude would not start after the update. `
        + 'The running version was not changed.', 409, { problems });
}
