/**
 * What stops each harness from updating itself (ADR-275 S5): a version changes only from the
 * update button. Every switch was measured on the vendor's own binary, and none of them blocks the
 * vendor's explicit update command, which the button runs.
 *
 *   - claude    documented by Anthropic.
 *   - opencode  2.6.4 and 2.6.7.
 *   - agy       1.6.1 and 1.6.2: without it one `agy models` replaces the shared binary within a
 *               minute. The value is `true`: 1.6.1 ignores `1`.
 *   - codex     0.179.0: no variable exists, only this config override. Only its interactive screen
 *               updates (`exec`, `app-server` and `login` never do): it offers the update, and it
 *               starts a background server whose copy of Codex updates itself after five minutes and
 *               then hourly. The override on the command line stops both.
 */

/** @type {Readonly<Record<'claude'|'opencode'|'antigravity', Readonly<Record<string, string>>>>} */
export const HARNESS_UPDATER_OFF_ENV = Object.freeze({
  claude: Object.freeze({ DISABLE_AUTOUPDATER: '1' }),
  opencode: Object.freeze({ OPENCODE_DISABLE_AUTOUPDATE: '1' }),
  antigravity: Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
});

/** Every switch at once, for a child that may be any harness (a version probe). */
export const ALL_HARNESS_UPDATERS_OFF_ENV = Object.freeze(
  Object.assign({}, ...Object.values(HARNESS_UPDATER_OFF_ENV)),
);

/** Codex's switch: arguments placed before any subcommand. */
export const CODEX_UPDATER_OFF_ARGS = Object.freeze(['-c', 'check_for_update_on_startup=false']);

/** The same for a `codex` typed in a Nassaj terminal: bash runs this exported function. */
export const CODEX_UPDATER_OFF_BASH_FUNCTION = Object.freeze({
  'BASH_FUNC_codex%%': `() { command codex ${CODEX_UPDATER_OFF_ARGS.join(' ')} "$@"; }`,
});
