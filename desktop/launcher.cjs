'use strict';

/**
 * What the user sees while the local server starts, refuses, runs or crashes (ADR-276 D1).
 * Electron stays outside: `showScreen` shows a launcher page, `openApp` loads the application.
 */
const SCREEN_OF_REFUSAL = {
  desktop_owner_required: { name: 'setup' },
  desktop_owner_name_short: { name: 'setup', code: 'desktop_owner_name_short' },
  desktop_owner_password_short: { name: 'setup', code: 'desktop_owner_password_short' },
  desktop_database_newer_schema: { name: 'rollback' },
};

/** One launch of the application: at most one running server and one automatic restart. */
function createLauncher({ startHost, componentMissing, installComponent, showScreen, openApp }) {
  let screen = null;
  let host = null;
  let starting = null;
  let closing = null;
  let restarted = false;

  function show(next) {
    screen = next.name;
    showScreen(next);
  }

  function onServerExit() {
    host = null;
    if (closing) return;
    if (restarted) show({ name: 'error', code: 'desktop_server_stopped' });
    else {
      restarted = true;
      void start();
    }
  }

  async function run(options) {
    const cancel = new AbortController();
    starting = cancel;
    try {
      if (componentMissing()) {
        show({ name: 'component' });
        return;
      }
      show({ name: 'starting' });
      host = await startHost({ ...options, signal: cancel.signal });
      if (closing) return;
      screen = null;
      openApp(host.origin);
      void host.exited.then(onServerExit);
    } catch (error) {
      if (!closing) show(SCREEN_OF_REFUSAL[error.message] ?? { name: 'error', code: error.message });
    } finally {
      starting = null;
    }
  }

  async function download() {
    starting = new AbortController();
    show({ name: 'downloading' });
    try {
      await installComponent({ signal: starting.signal });
    } catch (error) {
      if (!closing) show({ name: 'component', code: error.message });
      return;
    } finally {
      starting = null;
    }
    if (!closing) await run();
  }

  let current = Promise.resolve();
  function start(options = {}) {
    current = run(options);
    return current;
  }

  /** A page action counts only while its own page is shown. */
  const from = (name, action) => async (value) => { if (screen === name) await action(value); };

  async function stop() {
    starting?.abort();
    await current;
    await host?.stop();
  }

  return {
    start,
    installComponent: from('component', () => (current = download())),
    createOwner: from('setup', (owner) => start({ owner })),
    restoreDatabase: from('rollback', () => start({ restore: true })),
    retry: from('error', () => {
      restarted = false;
      return start();
    }),
    /** Idempotent: every close path of the window waits for the same stop. */
    stop: () => (closing ??= Promise.resolve().then(stop)),
  };
}

module.exports = { createLauncher };
