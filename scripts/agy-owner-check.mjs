#!/usr/bin/env node
/**
 * agy-owner-check (ADR-232 exit gate, ADR-275 S7, T-2261): the owner's one command for the check
 * that must pass before Antigravity runs under Claude's rules. Made for a Nassaj terminal:
 *
 *   node scripts/agy-owner-check.mjs            prepare, sign in once, check, verdict in Arabic last
 *   node scripts/agy-owner-check.mjs --remove   delete the test account's folder
 *
 * Everything lives in one private folder under /var/tmp; no real agy folder is read or changed,
 * except the agent card copied from the operator's Nassaj plugin. Safe to run again: a signed-in
 * test account is kept until the owner removes it. The evidence and agy's own messages go to
 * files in that folder, not to the screen. An Arabic line carries no Latin word or digit: the terminal
 * draws each line from the left, so a mixed one reads out of order.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import { AGY_TEST_ENV } from './lib/agy-guarded-check.mjs';

const ROOT = path.join('/var/tmp', `nassaj-agy-test-${process.getuid?.() ?? 'user'}`);
const homeOf = (root) => path.join(root, 'home');
const tokenOf = (root) => path.join(homeOf(root), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

/** The folder is ours and not a link; `false` when there is none. @throws for anything else */
function isOurFolder(root) {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error(`المجلد ليس لنا:\n${root}`);
  return true;
}

/** Whether another run uses the folder now; a number left by a killed run may belong to any process. */
function isInUse(root) {
  const lock = path.join(root, 'running');
  const pid = fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : 0;
  if (!pid) return false;
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('agy-owner-check'); } catch { return false; }
}

/** Deletes the test account's folder. @throws when a check is using it or it is not ours */
export function removeTestHome(root) {
  if (!isOurFolder(root)) return;
  if (isInUse(root)) throw new Error('الفحص يعمل الآن في نافذة أخرى');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

/** Makes the private folder and takes it for this run. */
function takeFolder(root) {
  if (!isOurFolder(root)) fs.mkdirSync(root, { mode: 0o700 });
  fs.chmodSync(root, 0o700);
  if (isInUse(root)) throw new Error('الفحص يعمل الآن في نافذة أخرى');
  // A link on the way to the plugin would make the cleanup below delete somebody else's.
  let folder = homeOf(root);
  for (const next of ['.gemini', 'config', 'plugins', '']) { isOurFolder(folder); folder = path.join(folder, next); }
  fs.writeFileSync(path.join(root, 'running'), String(process.pid));
  fs.mkdirSync(homeOf(root), { recursive: true });
  // A run that was killed can leave half a card; the check copies a fresh one.
  fs.rmSync(path.join(homeOf(root), '.gemini', 'config', 'plugins', 'nassaj'), { recursive: true, force: true });
}

/** Runs a child to its end; resolves with its exit code. Ctrl+C reaches the child by itself; other stops are passed on. */
async function runChild(command, args, options) {
  let child;
  const ignore = () => {};
  const pass = () => child?.kill('SIGTERM');
  process.on('SIGINT', ignore).on('SIGTERM', pass).on('SIGHUP', pass);
  try {
    child = spawn(command, args, options);
    child.stdout?.on('data', options.onText);
    return await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  } finally { process.off('SIGINT', ignore).off('SIGTERM', pass).off('SIGHUP', pass); }
}

/** agy's own sign-in, shown as it is: it prints a Google link and waits for the code. */
async function signIn({ root, agy, print }) {
  const env = { HOME: homeOf(root), PATH: process.env.PATH, TERM: process.env.TERM ?? 'xterm-256color', LANG: 'C.UTF-8', ...AGY_TEST_ENV };
  const isSignedIn = async () => fs.existsSync(tokenOf(root)) && await runChild(agy, ['login', '--status'], { env, cwd: root, stdio: 'ignore' }) === 0;
  if (await isSignedIn()) return true;
  print('سجّل الدخول بحساب التجربة، لا بحسابك\nافتح الرابط، ثم انسخ الرمز والصقه هنا\n');
  await runChild(agy, ['login', '--no-browser'], { env, cwd: root, stdio: 'inherit' });
  return isSignedIn();
}

const NO_VERDICT = 'لم يكتمل الفحص، فلا تشغّله\nأعد الأمر نفسه للمحاولة من جديد';

/** The live check. `passed` needs both its exit code and its verdict; without a verdict there is a plain line instead. */
async function runCheck({ root, agy, checkScript, print }) {
  const report = path.join(root, 'last-run.json');
  fs.rmSync(report, { force: true });
  const log = fs.openSync(path.join(root, 'last-run.log'), 'w', 0o600);
  let kept = '';
  try {
    const code = await runChild(process.execPath, [checkScript, '--i-am-using-a-test-account'], {
      env: { ...process.env, AGY_BIN: agy, AGY_ACP_LIVE_HOME: homeOf(root), AGY_ACP_LIVE_REPORT: report },
      // The channel closes when this script dies, even by SIGKILL; the check then ends itself.
      stdio: ['ignore', 'pipe', log, 'ipc'],
      onText: (chunk) => {
        // Progress is shown at once; the verdict waits until everything else is done.
        kept += chunk;
        const progress = /^(?:الخطوة [^\n]*\n)+/u.exec(kept)?.[0];
        if (progress) { print(progress.trimEnd()); kept = kept.slice(progress.length); }
      },
    });
    const verdict = kept.trim();
    const isWhole = /[\u0600-\u06ff]/u.test(verdict.split('\n').at(-1));
    return { passed: code === 0 && isWhole, verdict: isWhole ? verdict : NO_VERDICT };
  } finally { fs.closeSync(log); }
}

/**
 * The whole run.
 * @param {{ root: string, agy: string, checkScript: string, print: (text: string) => void, askRemove: () => Promise<boolean> }} input
 * @returns {Promise<number>} 0 only when the check passed
 */
export async function ownerCheck({ root, agy, checkScript, print, askRemove }) {
  try { takeFolder(root); } catch (error) { print(error.message); return 1; }
  const release = () => fs.rmSync(path.join(root, 'running'), { force: true });
  try {
    if (!await signIn({ root, agy, print })) {
      print('لم يكتمل تسجيل الدخول، فلم يبدأ الفحص\nأعد الأمر نفسه للمحاولة من جديد');
      return 1;
    }
    const remove = await askRemove();
    print('بدأ الفحص، وقد يأخذ عشرين دقيقة\nاترك النافذة مفتوحة\n');
    const { passed, verdict } = await runCheck({ root, agy, checkScript, print });
    release();
    if (passed && remove) { removeTestHome(root); print('حُذف حساب التجربة من هذا الجهاز'); }
    else if (!passed) print(`\nDetails: ${root}`);
    print(`\n${verdict}`);
    return passed ? 0 : 1;
  } catch (error) {
    print(`${error.message}\n\n${NO_VERDICT}`);
    return 1;
  } finally { release(); }
}

/** Asked before the long part, so nothing waits for him at the end. */
async function askRemoveInTerminal() {
  if (!process.stdin.isTTY) return false;
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await input.question('إذا نجح الفحص، هل أحذف حساب التجربة بعده؟\ny = نعم\nEnter = لا\n> ');
    return /^(?:y|yes|نعم)$/iu.test(answer.trim());
  } finally { input.close(); }
}

async function main(args) {
  if (args.includes('--help')) {
    console.log('node scripts/agy-owner-check.mjs [--remove]\n\n  no option   sign in to a test account once, then check\n  --remove    delete the test account from this machine');
    return 0;
  }
  if (args.includes('--remove')) {
    try { removeTestHome(ROOT); } catch (error) { console.log(error.message); return 1; }
    console.log('حُذف حساب التجربة من هذا الجهاز');
    return 0;
  }
  const checkScript = fileURLToPath(new URL('./agy-acp-live-check.mjs', import.meta.url));
  const agy = process.env.AGY_BIN || path.join(os.userInfo().homedir, '.local', 'bin', 'agy');
  if (!fs.existsSync(agy)) { console.log(`البرنامج غير مثبّت\n${agy}`); return 1; }
  return ownerCheck({ root: ROOT, agy, checkScript, print: (text) => console.log(text), askRemove: askRemoveInTerminal });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(error.message); process.exitCode = 1; });
}
