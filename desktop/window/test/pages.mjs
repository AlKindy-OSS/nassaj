/** What the user does on Nassaj's own pages. Works in any browser, so it is rehearsed on Linux before a Windows run. */
import assert from 'node:assert/strict';

import { MODEL } from './fake-model.mjs';

/** The labels exist in Arabic and in English; the language follows the computer. */
const MODEL_BUTTON = /^(تبديل النموذج|Switch model)/;
const DIALOG = '.fixed.inset-0[class*="z-[10040]"]';
const TERMINALS = /^(الطرفيات|Terminals)$/;
const ANSWER_MS = 90_000;

export const composer = (page) => page.locator('textarea').first();
const text = (page) => page.evaluate(() => document.body.innerText);

/** Notices of a first sign-in, in whatever order they come. */
export async function closeNotices(page) {
  const dialog = page.locator(DIALOG).first();
  while (await dialog.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
    const button = dialog.getByRole('button').last();
    await button.click();
    await button.waitFor({ state: 'detached', timeout: 15_000 });
  }
}

export async function signIn(page, { username, password }) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('button[type="submit"]').click();
  await composer(page).waitFor({ timeout: 60_000 });
  await closeNotices(page);
}

/** True when the page opens without asking for the password. */
export async function isSignedIn(page) {
  const password = page.locator('#password');
  await page.getByRole('button', { name: TERMINALS }).or(password).first().waitFor({ timeout: 60_000 });
  return !await password.isVisible();
}

export async function chooseModel(page) {
  await page.getByRole('button', { name: MODEL_BUTTON }).click();
  await page.getByText(MODEL).first().click();
  await page.keyboard.press('Escape');
}

/** Send `message` and watch the answer grow; returns how many words were seen at each look. */
export async function chat(page, message, number) {
  await composer(page).fill(message);
  await composer(page).press('Enter');
  const seen = [];
  for (const deadline = Date.now() + ANSWER_MS; Date.now() < deadline;) {
    const shown = await text(page);
    seen.push(new Set(shown.match(new RegExp(`word${number}-\\d+`, 'g'))).size);
    if (shown.includes(`end${number}`)) return seen;
    await page.waitForTimeout(400);
  }
  throw new Error(`No complete answer ${number}; most words seen: ${Math.max(...seen)}; the page says: ${(await text(page)).slice(-300)}`);
}

/** The answer came in pieces, not at once at the end. */
export function assertGrew(seen) {
  const steps = new Set(seen.filter(Boolean));
  assert.ok(steps.size >= 3, `The answer did not grow step by step: ${seen.join(' ')}`);
}

/**
 * Errors of the page from now on. A refused request (4xx) is a line of the browser about an answer of the
 * server, the same in every browser, so it is kept apart.
 */
export function watchErrors(page) {
  const errors = [];
  const refusals = [];
  page.on('pageerror', (error) => errors.push(error.stack ?? String(error)));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const refused = /^Failed to load resource: the server responded with a status of 4\d\d/.test(message.text());
    (refused ? refusals : errors).push(`${message.text()} ${message.location().url}`);
  });
  return { errors, refusals };
}

/** Every WebSocket of the page from now on, newest last. */
export function watchSockets(page) {
  const sockets = [];
  page.on('websocket', (socket) => {
    const entry = { path: new URL(socket.url()).pathname, open: true, frames: 0 };
    socket.on('close', () => { entry.open = false; });
    socket.on('framereceived', () => { entry.frames += 1; });
    sockets.push(entry);
  });
  return sockets;
}

const NEW_TERMINAL = /^(طرفية جديدة|New terminal)$/;
const PASTE_REFUSED = /تعذّر اللصق|Could not paste/;

export async function openTerminal(page) {
  await page.getByRole('button', { name: TERMINALS }).first().click();
  await page.getByRole('button', { name: NEW_TERMINAL }).first().click();
  const terminal = page.locator('.xterm').first();
  await terminal.waitFor({ timeout: 30_000 });
  const read = () => page.locator('.xterm-rows').first().innerText();
  const expect = (pattern) => expectText(page, read, pattern);
  await expect(/[$>#]\s*$/); // What is typed before the first prompt is lost.
  return { terminal, expect };
}

async function expectText(page, read, pattern) {
  let last = '';
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await page.waitForTimeout(300)) {
    last = (await read()).replaceAll('\u00a0', ' ');
    if (pattern.test(last)) return last;
  }
  throw new Error(`The terminal does not show ${pattern}: ${last.slice(-600)}`);
}

/** The keys of the terminal paste through the asynchronous clipboard; true when the page says that it was refused. */
export async function pasteWithControlV(page) {
  await page.keyboard.press('Control+v');
  const notice = page.getByText(PASTE_REFUSED).first();
  const refused = await notice.waitFor({ timeout: 5000 }).then(() => true, () => false);
  if (refused) await page.keyboard.press('Escape');
  return refused;
}
