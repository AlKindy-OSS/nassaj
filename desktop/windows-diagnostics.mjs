/** What a failed smoke run prints, so one Windows run tells its whole story. Tokens and passwords are removed. */
import fs from 'node:fs';

const MAX_EVENTS = 200;
const REPORT_TAIL = 12_000;
const PAGE_TEXT = 500;
const PAGE_TIMEOUT_MS = 5000;

export function redact(text, secrets = []) {
  const hidden = text
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]')
    .replace(/([?&][\w-]*(?:token|key|code|secret)=)[^&\s"']+/gi, '$1[hidden]')
    .replace(/(Bearer\s+)[^\s"']+/gi, '$1[hidden]');
  return secrets.reduce((result, secret) => result.replaceAll(secret, '[hidden]'), hidden);
}

/** The end of `text`. Secrets go first: a token cut in half no longer looks like one. */
export function printable(text, secrets) {
  return redact(text, secrets).slice(-REPORT_TAIL);
}

/** Runs inside a page. */
const pageState = () => ({
  title: document.title, ready: document.readyState, rootChildren: document.querySelector('#root')?.childElementCount ?? null,
  text: document.body?.innerText.trim(),
});

async function describePage(page, secrets) {
  const late = new Promise((resolve) => { setTimeout(resolve, PAGE_TIMEOUT_MS, { error: 'the page does not answer' }).unref(); });
  const state = page.evaluate(pageState).catch((error) => ({ error: error.message }));
  const { text = '', ...facts } = await Promise.race([state, late]);
  return `window ${page.url()} ${JSON.stringify(facts)}\n${redact(text ?? '', secrets).slice(0, PAGE_TEXT)}`;
}

/** Record what every page of `context` reports from now on; `pages()` adds what is open at that moment. */
export function watchPages(context, secrets) {
  const events = [];
  const started = Date.now();
  const note = (text) => { if (events.length < MAX_EVENTS) events.push(`+${Date.now() - started} ms ${text}`); };
  const watchPage = (page) => {
    page.on('crash', () => note(`page crashed: ${page.url()}`));
    page.on('websocket', (socket) => socket.on('socketerror', (error) => note(`socket error: ${socket.url()} ${error}`)));
  };
  context.pages().forEach(watchPage);
  context.on('page', watchPage);
  context.on('console', (message) => note(`console ${message.type()}: ${message.text()} (${message.location().url})`));
  context.on('weberror', (error) => note(`page error: ${error.error()?.stack ?? error.error()}`));
  context.on('requestfailed', (request) => note(`request failed: ${request.method()} ${request.url()} ${request.failure()?.errorText}`));
  context.on('response', (response) => {
    if (response.status() >= 400) note(`answer ${response.status()}: ${response.request().method()} ${response.url()}`);
  });
  return {
    pages: async () => (await Promise.all(context.pages().map((page) => describePage(page, secrets)))).join('\n') || 'no page is open',
    events: () => events.join('\n') || 'none',
  };
}

export function readLog(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'the file does not exist';
}

/** Run every check even after a failure, print each failure at once, and fail at the end with all of them. */
export function createChecks({ secrets = [], print = console.log } = {}) {
  const failures = [];
  const report = (title, text) => print(`--- ${title}\n${printable(text, secrets)}`);
  return {
    report,
    failed: () => failures.length,
    /** The result of `work`, or undefined when it failed; `describe` adds the state at that moment. */
    async check(name, work, describe) {
      try {
        return await work();
      } catch (error) {
        failures.push(new Error(redact(`${name}: ${error.message}`, secrets)));
        report(`FAILED ${name}`, error.stack ?? String(error));
        if (describe) report('state at that moment', await describe());
        return undefined;
      }
    },
    finish() {
      if (failures.length) throw new AggregateError(failures, failures.map(({ message }) => message).join('\n'));
    },
  };
}
