/**
 * Send a message as a user does who writes the next one as soon as the last word of an answer is there. The page may
 * then keep the text, and it says why. Only the reasons below are known, each handled as the page asks; anything else
 * is a failure, with what the page recorded of every Enter.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { enterLog, watchEnter } from './window/test/enter-log.mjs';
import { composer } from './window/test/pages.mjs';
import { until } from './window/test/session.mjs';

const SENT_MS = 2000;
const SETTLE_MS = 15_000;
/** The page takes its hint away after 6 seconds. */
const HINT_MS = 10_000;

const texts = ['ar', 'en'].map((language) => JSON.parse(fs.readFileSync(new URL(`../src/i18n/locales/${language}/chat.json`, import.meta.url), 'utf8')));
const RUNNING = texts.map(({ composer: { replyInProgress } }) => replyInProgress);
const ENDED = texts.map(({ steer: { errors } }) => errors.turn_not_active);
const AS_MESSAGE = new RegExp(`^(${texts.map(({ steer: { errors } }) => errors.sendAsNormalMessage).join('|')})$`);

/** Which reason the page shows: `{name, act}`, where `act` does what the page asks for and returns true when the message is sent then. */
async function reason(page, message) {
  const shown = await page.evaluate(() => document.body.innerText);
  const says = (sentences) => sentences.some((sentence) => shown.includes(sentence));
  if (says(RUNNING)) {
    return { name: 'the page says that the answer still runs', act: async () => {
      // An old hint must not explain the next Enter.
      await until('the end of the hint', async () => !(await page.evaluate(() => document.body.innerText)).match(RUNNING.join('|')), HINT_MS);
      return false;
    } };
  }
  if (says(ENDED)) {
    return { name: 'written as an addition to the answer, which had ended', act: async () => {
      await page.getByRole('button', { name: AS_MESSAGE }).click();
      await until('the message in the box', async () => await composer(page).inputValue() === message, SENT_MS);
      return false;
    } };
  }
  if (await page.locator('.chat-message', { hasText: message }).count()) {
    return { name: 'already in the chat, the page is only slow', act: async () => {
      await until('the empty box', async () => !await composer(page).inputValue(), SETTLE_MS);
      return true;
    } };
  }
  return null;
}

/** Write `message` and send it; returns why more than one Enter was needed, or an empty list. */
export async function send(page, message) {
  const reasons = [];
  await watchEnter(page);
  await composer(page).fill(message);
  try {
    for (const deadline = Date.now() + 2 * SETTLE_MS; ;) {
      await composer(page).press('Enter');
      if (await until('the empty box', async () => !await composer(page).inputValue(), SENT_MS).then(() => true, () => false)) return reasons;
      const found = await reason(page, message);
      assert.ok(found, 'Enter neither sent the message nor said why');
      reasons.push(found.name);
      if (await found.act()) return reasons;
      assert.ok(Date.now() < deadline, `It is still not sent: ${reasons.join('; ')}`);
    }
  } catch (error) {
    throw new Error(`${error.message}\n${await enterLog(page)}`, { cause: error });
  } finally {
    if (reasons.length) console.log(`The page kept a message: ${reasons.join('; ')}`);
  }
}
