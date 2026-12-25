'use strict';

/**
 * What the user sees while the local server starts, refuses, runs, crashes or makes room for an
 * update (ADR-276 D1, D8). The window stays outside: `showScreen` shows a launcher page, `openApp`
 * loads the application.
 */
const SCREEN_OF_REFUSAL = {
  desktop_owner_required: { name: 'setup' },
  desktop_owner_name_short: { name: 'setup', code: 'desktop_owner_name_short' },
  desktop_owner_password_short: { name: 'setup', code: 'desktop_owner_password_short' },
  desktop_database_newer_schema: { name: 'rollback' },
};
const COMPONENT_RETRY_MS = 15_000;
/** The open page connects again by itself, so a restart this short happens without a launcher page. */
const QUIET_RESTART_MS = 4000;

/**
 * The Claude component (component.cjs) before the first start: asked for once, then put back or
 * fetched again without a question. `begin` starts the server when nothing is missing.
 */
function createComponentStep({ missing, agreed, agree, install, show, begin, retryMs = COMPONENT_RETRY_MS }) {
  let retry = null;
  let running = null;
  let closed = false;

  function onFailure(error) {
    if (closed) return;
    show({ name: 'component', code: error.message });
    // The user has agreed already, so only the connection is missing.
    if (agreed() && error.message === 'desktop_component_unreachable') retry = setTimeout(() => { running = fetchAndBegin(); }, retryMs);
  }

  const cancel = new AbortController();
  async function fetchAndBegin() {
    clearTimeout(retry);
    try {
      await install({ signal: cancel.signal, onDownload: () => { if (!closed) show({ name: 'downloading' }); } });
    } catch (error) {
      onFailure(error);
      return;
    }
    if (!closed) await begin();
  }

  return {
    async start(options) {
      if (!missing()) return begin(options);
      if (!agreed()) return show({ name: 'component' });
      show({ name: 'starting' });
      return fetchAndBegin();
    },
    async accept() {
      agree();
      show({ name: 'downloading' });
      await fetchAndBegin();
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      cancel.abort();
      await running;
    },
  };
}

/** One launch of the application: at most one running server and one automatic restart. */
class Launcher {
  #effects;
  #component;
  #screen = null;
  #host = null;
  #starting = null;
  #closing = null;
  #restarted = false;
  /** The server is being stopped on purpose, so its end is not a crash. */
  #updating = false;
  #current = Promise.resolve();

  constructor({ componentMissing, componentAgreed, agreeToComponent, installComponent, retryMs, quietMs = QUIET_RESTART_MS, ...effects }) {
    this.#effects = { ...effects, quietMs };
    this.#component = createComponentStep({
      missing: componentMissing, agreed: componentAgreed, agree: agreeToComponent, install: installComponent, retryMs,
      show: (screen) => this.#show(screen), begin: (options) => this.#launch(options),
    });
  }

  start(options = {}) {
    this.#current = this.#component.start(options);
    return this.#current;
  }

  async installComponent() {
    if (this.#screen === 'component') await (this.#current = this.#component.accept());
  }

  async createOwner(owner) {
    if (this.#screen === 'setup') await this.start({ owner });
  }

  async restoreDatabase() {
    if (this.#screen === 'rollback') await this.start({ restore: true });
  }

  async retry() {
    if (this.#screen !== 'error') return;
    this.#restarted = false;
    await this.start();
  }

  /** What closing or updating would cut now: `{busy, terminals}`; without a server, nothing. */
  async activity() {
    return this.#host ? this.#host.activity() : { busy: false, terminals: 0 };
  }

  /** True when the window may close: nothing runs, or `ask` says that the task may be stopped. */
  async mayClose(ask) {
    const { busy } = await this.activity();
    return !busy || ask();
  }

  /**
   * End the server for an update: 'stopped', 'busy' when it runs something or still starts (and
   * then stays), or 'forced' when it did not end cleanly.
   */
  async stopForUpdate() {
    if (this.#starting) return 'busy';
    this.#updating = true;
    const outcome = this.#host ? await this.#host.stopIfIdle() : 'stopped';
    if (outcome !== 'busy') return outcome;
    this.#updating = false;
    if (!this.#host) this.#onServerExit(); // It crashed during the question, which `#updating` had hidden.
    return outcome;
  }

  /** Start this version again if a stop for an update ended it and the update was not installed. */
  async resume() {
    if (!this.#updating || this.#closing) return;
    this.#updating = false;
    this.#restarted = false;
    await this.start({ quiet: true });
  }

  /** Idempotent: every close path of the window waits for the same stop. `first` runs before it. */
  stop(first = async () => {}) {
    this.#closing ??= Promise.resolve().then(first).catch(() => {}).then(() => this.#stopNow());
    return this.#closing;
  }

  async #stopNow() {
    this.#starting?.abort();
    await this.#component.close();
    await this.#current;
    await this.#host?.stop();
  }

  #show(screen) {
    this.#screen = screen.name;
    this.#effects.showScreen(screen);
  }

  #onServerExit() {
    this.#host = null;
    if (this.#closing || this.#updating) return;
    if (this.#restarted) this.#show({ name: 'error', code: 'desktop_server_stopped' });
    else {
      this.#restarted = true;
      void this.start({ quiet: true });
    }
  }

  async #launch({ quiet = false, ...options } = {}) {
    this.#starting = new AbortController();
    const show = (name) => {
      clearTimeout(announcing);
      if (!this.#closing) this.#show({ name });
    };
    const announcing = quiet ? setTimeout(show, this.#effects.quietMs, 'starting') : null;
    try {
      if (!quiet) show('starting');
      const onPreparing = () => show('preparing');
      this.#host = await this.#effects.startHost({ ...options, signal: this.#starting.signal, onPreparing });
      if (this.#closing) return;
      this.#screen = null;
      this.#effects.openApp(this.#host.origin);
      void this.#host.exited.then(() => this.#onServerExit());
    } catch (error) {
      if (!this.#closing) this.#show(SCREEN_OF_REFUSAL[error.message] ?? { name: 'error', code: error.message });
    } finally {
      clearTimeout(announcing);
      this.#starting = null;
    }
  }
}

/**
 * `effects`: `startHost(options)` of host.cjs, `showScreen({name, code})`, `openApp(origin)`, and for the
 * Claude component `componentMissing`, `componentAgreed`, `agreeToComponent` and `installComponent`.
 */
const createLauncher = (effects) => new Launcher(effects);

module.exports = { createLauncher };
