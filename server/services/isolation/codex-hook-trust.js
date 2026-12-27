/**
 * codex-hook-trust — trust for the member's own hooks inside a local run's
 * CODEX_HOME (ADR-227 / T-2107 qa critical 2).
 *
 * Measured on codex-cli 0.166.0: a hook in `$CODEX_HOME/hooks.json` runs only
 * when the home's config.toml trusts it (`[hooks.state."<key>"] trusted_hash`);
 * an untrusted hook is skipped silently, and a `-c` override does not count. The
 * key and the hash are the CLI's own (`hooks/list` of its App Server), so they
 * are read from the CLI, never recomputed, and only for hooks that come from the
 * home's `hooks.json` (the member's nassaj-managed hooks, e.g. the B-95 service
 * gate) — a project's hooks are never trusted here.
 *
 * The App Server runs with no key in its env and the vendor-contacting features
 * and analytics off. The answer is cached in the home, keyed by the hooks.json
 * bytes and the Codex build (T-2261: not its path, which an update in place keeps),
 * so a spawn reads it once per change.
 *
 * B-1790: a cloud chat runs on the member's own CODEX_HOME, whose config.toml
 * nassaj does not own. ensureCodexHomeHookTrust trusts there exactly the hooks in
 * the form sync-harness-homes installs (nassaj-core's dist/codex/hooks.json: the
 * service gate, the live-root guard and, since T-2128, the tmpfs, zero-rule,
 * config-protection and key-path guards, all from one nassaj-core), inside one
 * marked block, leaves every other byte of the file as it was, and asks the CLI
 * itself to confirm the trust (its own TOML parser), or refuses the spawn.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

// The Codex redaction entry's single source: the hook bundle's pin (T-1801 M7, ADR-236 §3c).
// eslint-disable-next-line boundaries/no-unknown
import { NATIVE_REDACT_ENTRIES } from '../model-redaction/claude-hook-bundle-pin.js';

import { CODEX_LOCAL_DISABLED_FEATURES } from './apply-codex-local-engine-env.js';
import { resolveCoreRoot } from './codex-shared-skills.js';
import { FILE_TOO_LARGE, MAX_CONFIG_FILE_BYTES, readRegularFileSync, readRegularTextSync } from './read-regular-file-sync.js';

const TRUST_CACHE = '.nassaj-hook-trust.json';
const CACHE_VERSION = 'v6';
/**
 * The limit of each try at one listing (listHomeHooks), 25 s in all; a turn makes at most two
 * listings (read and confirm). Usually 0.3 s; measured slow when a new home's first Codex start
 * creates its databases on a busy disk, which the second try no longer has to do (B-2114).
 */
const LIST_TRY_LIMITS_MS = [15_000, 10_000];
/** The tag sync-harness-homes ends each nassaj hook command with (any suffix). */
const NASSAJ_TAG = /# nassaj-service-gate(?::[a-z-]+)?$/u;
/**
 * Each guard engine nassaj-core ships to Codex and the tag suffix its hook must carry
 * ('' = the bare service-gate tag). T-2128 added the Claude guards Codex reaches through
 * nassaj-core's payload normaliser (hooks/lib/harness-normalise.js).
 *
 * `:secret-redact` (the model secret redaction, T-1801 M7) is not listed here: its wrapper is
 * not `hooks/<engine>.js` but the bundle's own command (REDACT_ENGINE below).
 */
const NASSAJ_ENGINE_TAGS = new Map([
  ['service-gate', ''],
  ['live-root-guard', ':live-root'],
  ['tmpfs-guard', ':tmpfs'],
  ['zero-rule-guard', ':zero-rule'],
  ['config-protection', ':config-protection'],
  ['key-path-guard', ':key-path'],
  // T-2134: the catch-all (`.*`) that denies any tool outside nassaj-core's recorded catalogs.
  ['harness-catalog-guard', ':catalog'],
]);
/** The one hook event every nassaj Codex guard runs on. */
const NASSAJ_HOOK_EVENT = 'PreToolUse';
/**
 * T-1801 M7: the model secret redaction hook, a PostToolUse entry whose command is the bundle's
 * native-entries.json (pinned in NATIVE_REDACT_ENTRIES, `@NASSAJ_CORE@` rendered per host). It is
 * installed and trusted byte for byte, on PostToolUse and its own matcher only, but it is NOT a
 * required guard: a core that does not ship it is not refused (ADR-236 decision 3), and the
 * session badge reports Codex redaction as unenforced there (readCoreDist `redact`).
 */
const REDACT_ENGINE = 'model-secret-redact';
const REDACT = NATIVE_REDACT_ENTRIES.codex;
const REDACT_HEAD = /^PATH=\/usr\/bin:\/bin; d=(\/[A-Za-z0-9._/-]+)\/hooks\/model-secret-redact; /u;
/** The event and matcher of each hook that is not a PreToolUse guard. */
const OPTIONAL_HOOKS = Object.freeze({ [REDACT_ENGINE]: Object.freeze({ event: REDACT.event, matcher: REDACT.matcher }) });
const eventOf = (engine) => OPTIONAL_HOOKS[engine]?.event ?? NASSAJ_HOOK_EVENT;
const pinnedMatcher = (engine) => NASSAJ_CODEX_HOOK_MATCHERS[engine] ?? OPTIONAL_HOOKS[engine]?.matcher;
/**
 * T-2128 qa round 1 H2: the PreToolUse matcher each guard must run under, pinned by the server
 * (nassaj-core policy/service-gate.json `matchers.codex`, T-2134). A dist or a home that moves
 * a guard to another matcher (or drops one) would let the tool calls it judges run unjudged, so
 * install and trust both require exactly this set with exactly these matchers.
 */
export const NASSAJ_CODEX_HOOK_MATCHERS = Object.freeze({
  'service-gate': 'Bash',
  'live-root-guard': 'Bash|apply_patch',
  'tmpfs-guard': 'Bash',
  'zero-rule-guard': 'Bash|apply_patch',
  'config-protection': 'Bash|apply_patch',
  'key-path-guard': 'Bash|apply_patch|view_image|read_mcp_resource',
  'harness-catalog-guard': '.*',
});
/**
 * The exact trailing tags of the nassaj guard hooks this server knows: the hook handlers
 * codex-home-hooks.js may replace in a member's hooks.json (B-1869: nothing else is ours).
 */
export const NASSAJ_CODEX_HOOK_TAGS = Object.freeze([...[...NASSAJ_ENGINE_TAGS.values()]
  .map((suffix) => `nassaj-service-gate${suffix}`), 'nassaj-service-gate:secret-redact']);
/**
 * What a member is told to do when nassaj's hooks in their Codex home are incomplete: the
 * launch rewrites them (codex-home-hooks.js), and only the operator runs sync-harness-homes.
 */
const RESTORE_FIX = 'start the chat again (nassaj restores its hooks in your Codex home on every launch); '
  + 'if this repeats, ask the server operator.';
/**
 * Lockstep with nassaj-core policy/service-gate.json `deploy.envPassthrough` and
 * `deploy.engineTimeoutSec` (T-2128 qa H1/M6); the dist contract test checks both.
 */
const ENV_PASSTHROUGH = ['NASSAJ_LIVE_ROOT_GUARD', 'NASSAJ_LIVE_ROOT', 'PM2_HOME', 'NASSAJ_TMPFS_GUARD',
  'NASSAJ_TMPFS_GUARD_ENFORCE', 'NASSAJ_ZERO_RULE_ENFORCE', 'NASSAJ_RUNNER_SESSION'];
const ENGINE_TIMEOUT_SEC = 8;
/** The strict wrapper kills an engine that ignored the stop signal after this long; both limits stay below the handler's. */
const ENGINE_KILL_SEC = 2;
/**
 * T-2261 (ADR-275 S6a): what every guard handler this server installs carries. Without
 * `onFailure: "block"` Codex runs the call when the hook crashes or times out; the limit leaves
 * the wrapper time to report its own 8 s one.
 */
export const CODEX_GUARD_ON_FAILURE = Object.freeze({ timeout: 15, onFailure: 'block' });
/** The head of the dist wrapper: the nassaj-core path and the engine name. */
const WRAPPER_HEAD = /^PATH=\/usr\/bin:\/bin; f=(\/[A-Za-z0-9._/-]+)\/hooks\/([a-z-]+)\.js; /u;
const CORE_TOKEN = '@NASSAJ_CORE@';
const BLOCK_START = '# >>> nassaj hook trust (managed by nassaj; do not edit)';
const BLOCK_END = '# <<< nassaj hook trust';
export const CODEX_HOOK_TRUST_CODE = 'CODEX_HOOK_TRUST_FAILED';

/**
 * nassaj-core's Codex wrapper for `engine` under `core`, byte for byte as nassaj-core's
 * scripts/lib/service_gate_config.py native_hook_command renders it (T-2128 qa H1): the
 * engine and both normaliser libs must be readable, node runs under `timeout` and `env -i`,
 * and every engine status other than 0 becomes exit 2 with a stderr reason.
 *
 * `strict` (B-2114) is the form this server installs in member homes whatever form its nassaj-core
 * ships: Codex also runs the call when a hook exits 0 with plain text, so only empty output or a
 * JSON object passes, an empty engine file blocks, and an engine deaf to the stop signal is killed.
 * @param {string} core absolute nassaj-core path
 * @param {string} engine guard engine name (a key of NASSAJ_ENGINE_TAGS)
 * @param {{strict?: boolean}} [form]
 * @returns {string}
 */
export function codexGuardCommand(core, engine, { strict = false } = {}) {
  const keep = ENV_PASSTHROUGH.map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');
  const limit = strict ? `-k ${ENGINE_KILL_SEC} ${ENGINE_TIMEOUT_SEC}` : ENGINE_TIMEOUT_SEC;
  const run = `timeout ${limit} env -i HOME="$HOME" PATH=/usr/bin:/bin ${keep} "$n" "$f" --harness codex`;
  const answer = strict
    ? `o=$(${run}); r=$?; if [ $r = 0 ]; then case "$o" in "") exit 0;; "{"*"}") printf '%s\\n' "$o"; exit 0;; esac; `
      + `echo "${engine}: unreadable answer; blocked fail-closed" >&2; exit 2; fi; `
    : `${run}; r=$?; [ $r = 0 ] && exit 0; `;
  return `PATH=/usr/bin:/bin; f=${core}/hooks/${engine}.js; l=${core}/hooks/lib; n=/usr/bin/node; `
    + `[ -r "$f" ] && ${strict ? '[ -s "$f" ] && ' : ''}[ -r "$l/harness-hook.js" ] && [ -r "$l/harness-normalise.js" ] && [ -x "$n" ] || `
    + `{ echo "${engine}: engine $f, its libs in $l or $n missing${strict ? ' or empty' : ''}; shell call blocked fail-closed" >&2; exit 2; }; `
    + `${answer}[ $r = 2 ] || echo "${engine}: engine failed (exit $r); blocked fail-closed" >&2; `
    + `exit 2 # nassaj-service-gate${NASSAJ_ENGINE_TAGS.get(engine)}`;
}

/**
 * The nassaj-core path and engine of a hook command in the exact dist form, else null.
 * @param {unknown} command
 * @returns {{core: string, engine: string}|null}
 */
function parseNassajHook(command) {
  const redact = REDACT_HEAD.exec(typeof command === 'string' ? command : '');
  if (redact) return command === REDACT.command.replaceAll(CORE_TOKEN, redact[1]) ? { core: redact[1], engine: REDACT_ENGINE } : null;
  const match = WRAPPER_HEAD.exec(typeof command === 'string' ? command : '');
  if (!match) return null;
  const [, core, engine] = match;
  if (!NASSAJ_ENGINE_TAGS.has(engine)) return null;
  const known = [false, true].some((strict) => command === codexGuardCommand(core, engine, { strict }));
  return known ? { core, engine } : null;
}

/**
 * True when `command` is one of nassaj's guard hooks exactly as nassaj installs it.
 * @param {unknown} command
 * @returns {boolean}
 */
export function isNassajCodexHookCommand(command) {
  return parseNassajHook(command) !== null;
}

/**
 * A guard's dist handler as this server installs it (B-2114): the strict wrapper for the same core
 * and engine, blocking on failure. A v2.3.3.4 wrapper keeps its command (trusted byte for byte only).
 * @param {{command: string}} handler
 */
export function blockingGuardHandler(handler) {
  const native = parseNassajHook(handler.command);
  const command = native ? codexGuardCommand(native.core, native.engine, { strict: true }) : handler.command;
  return { ...handler, command, ...CODEX_GUARD_ON_FAILURE };
}

/** realpath of `p`, or its resolved form when it does not exist. */
function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** True for a JSON object (not an array, not null, no foreign prototype). */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Fleet lag (T-2128): matchers a released nassaj-core shipped for a guard before the current pin
 * (2c53fed: config-protection on apply_patch only). Such a guard is installed as the core has it
 * and reported as incomplete; any other matcher is tamper.
 */
const RELEASED_OLDER_MATCHERS = Object.freeze({ 'config-protection': Object.freeze(['apply_patch']) });
/**
 * The wrappers released cores shipped before T-2128 H1 (`f=…; exec "$n" "$f"` and the bare
 * `/usr/bin/node <core>/hooks/<engine>.js`). Recognised as core lag, never installed or trusted.
 */
const LEGACY_WRAPPER = /^(?:PATH=\/usr\/bin:\/bin; )?(?:f=|\/usr\/bin\/node )\/[A-Za-z0-9._/-]+\/hooks\/([a-z-]+)\.js[; ].*--harness codex.* # (nassaj-service-gate(?::[a-z-]+)?)$/su;

/**
 * qa round 2 H: the one pre-H1 wrapper nassaj ever trusted, verbatim from v2.3.3.4
 * (server/services/isolation/codex-hook-trust.js line 42 of that tag). On a node whose core still
 * ships it, it stays installed and trusted (when byte for byte the core's own dist entry), so a
 * lagging node keeps the B-95 service gate it had under v2.3.3.4.
 */
const V2334_WRAPPER = new RegExp('^f=(/[A-Za-z0-9._/-]+)/hooks/(service-gate|live-root-guard)\\.js; n=/usr/bin/node; '
  + '\\[ -r "\\$f" \\] && \\[ -x "\\$n" \\] \\|\\| \\{ echo "(service-gate|live-root-guard): engine \\$f or \\$n missing; '
  + 'shell call blocked fail-closed" >&2; exit 2; \\}; exec "\\$n" "\\$f" --harness codex # nassaj-service-gate(:live-root)?$', 'u');

/** The core and engine of a command in the exact v2.3.3.4 wrapper (consistent engine and tag), else null. */
function parseV2334Hook(command) {
  const match = V2334_WRAPPER.exec(typeof command === 'string' ? command : '');
  if (!match) return null;
  const [, core, engine, echoed, suffix] = match;
  return engine === echoed && (engine === 'live-root-guard') === (suffix === ':live-root') ? { core, engine } : null;
}

/** sha256 hex of a command, for the byte-for-byte comparison with the core's dist. */
const commandSha = (command) => crypto.createHash('sha256').update(String(command)).digest('hex');

/**
 * qa round 2 M: sha256 of every dist/codex/hooks.json nassaj-core released (raw bytes, before
 * `@NASSAJ_CORE@` is rendered). A core whose dist is not the complete pinned set is accepted as
 * fleet lag only when its dist is one of these; anything else is tamper (a downgrade by deleting
 * entries). Extend on every nassaj-core release that changes the Codex dist:
 *   node scripts/codex-released-dists.mjs <nassaj-core checkout>
 * prints the hash of each committed version; add new ones here and the file to
 * __fixtures__/codex-released-dists/ (the trust test checks both against the core history).
 */
const KNOWN_DIST_SHA256 = new Set([
  '272a25b8e2d0baa53c3f1288bf5f4f7b5c667eb530398dd6dd0e789608b724b4', // e80c17d 2026-09-29 service gate, absolute path
  '4d37ce0bc877c0ad0bc9cdaef8dd28f2393443ccba6251215d7c32e8ab4d4fe9', // e949d4b 2026-10-04 service gate, @NASSAJ_CORE@
  '242dd039d58eadba477278fb9a55db836be7cf53b275eebdcbcf3d74bf00b18f', // 1751aa9 2026-10-04 service gate, exec form
  '848c2e5a6a9bb6bbea76c945488105c03acdae807f826df20d79c84cc7739095', // 1dd075c 2026-10-29 + live-root, exec form
  'ffe9670c9f8dfa493f9d93989ab1ab3b8bc7a869c1b74dc4c9aa9eaf283191f4', // 918344f 2026-12-04 5 guards, exec form
  'e9d5f6e10bcd7e49cad87b04c33b3c8f0f1968fbf1dae44c406a7b9025d7bcb5', // 2c53fed 2026-12-04 5 guards, native (HEAD)
  'e35e0038747f1bc31a64212e1375b268858b88e12978007b29e2f5545a474cbf', // owner.patch (T-2128 r2): + key-path
  '72dbfa3bd2e98b6e3d6f89d525517141555be3c2dfc2818e3c8e19d0d9c7e950', // owner-patch-2 (T-2134): all 7
  '9fce8cff6507f28349d5b8a0672fdf7ff3a1ea21bc97e99e14d779920312bfc7', // owner-m7 (T-1801 M7): all 7 + PostToolUse redaction
  '090e8a7a832499d6606584751c7f10dd3496954750ad935619918273d80e8943', // B-2114, the next nassaj-core dist: the same, blocking (strict)
]);
/** Read-only view of the known released dists. */
export const KNOWN_RELEASED_CODEX_DISTS = Object.freeze({ has: (sha) => KNOWN_DIST_SHA256.has(sha) });

/**
 * How a handler command reads: 'native' (the exact dist form, trusted), 'released' (the exact
 * v2.3.3.4 wrapper, trusted only as the core's own dist entry), 'legacy' (another released
 * pre-H1 wrapper for a known guard and its own tag, never trusted), else 'unknown'.
 * @param {unknown} command
 * @returns {{kind: 'native'|'released'|'legacy'|'unknown', engine: string|null}}
 */
function classifyHandler(command) {
  const native = parseNassajHook(command);
  if (native) return { kind: 'native', engine: native.engine };
  const released = parseV2334Hook(command);
  if (released) return { kind: 'released', engine: released.engine };
  const match = LEGACY_WRAPPER.exec(typeof command === 'string' ? command : '');
  const engine = match?.[1];
  if (engine && NASSAJ_ENGINE_TAGS.has(engine) && match[2] === `nassaj-service-gate${NASSAJ_ENGINE_TAGS.get(engine)}`) {
    return { kind: 'legacy', engine };
  }
  return { kind: 'unknown', engine: null };
}

/**
 * Every handler of a hooks object with its event, its group's matcher and how it reads
 * (classifyHandler). Null when `hooks` is not an object of lists.
 * @param {unknown} hooks
 * @returns {Array<{event: string, matcher: unknown, kind: string, engine: string|null}>|null}
 */
function hookPlacements(hooks) {
  if (!isPlainObject(hooks)) return null;
  const placements = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return null;
    for (const group of groups) {
      const handlers = isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : [null];
      for (const handler of handlers) {
        placements.push({ event, matcher: group?.matcher, command: handler?.command, handler, ...classifyHandler(handler?.command) });
      }
    }
  }
  return placements;
}

/** Why a guard is not on `expected` (or, with `older`, a released older matcher), or null. */
function misplacement({ event, matcher, engine }, expected = pinnedMatcher(engine), older = []) {
  const want = eventOf(engine);
  if (event === want && (matcher === expected || older.includes(matcher))) return null;
  return `${engine} runs on ${event} matcher ${JSON.stringify(matcher)}, not ${want} ${JSON.stringify(expected)}`;
}

/** Why Codex would run a call this PreToolUse guard failed on, or null (T-2261). */
function guardGap({ event, engine, handler }) {
  if (event !== NASSAJ_HOOK_EVENT) return null;
  const want = blockingGuardHandler(handler);
  if (['command', 'timeout', 'onFailure'].every((key) => handler[key] === want[key])) return null;
  return `${engine} would not stop a call when it fails`;
}

/** Why a dist is tampered or incoherent (not a released older set), or null. */
function distTamper(placements) {
  if (!placements) return 'it declares no hook list';
  if (placements.some((placement) => placement.kind === 'unknown')) return 'it holds a hook this server does not recognise';
  const wrong = placements.map((placement) => misplacement(placement, undefined, RELEASED_OLDER_MATCHERS[placement.engine] ?? []))
    .find(Boolean);
  if (wrong) return wrong;
  const engines = placements.map((placement) => placement.engine);
  const twice = engines.find((engine, index) => engines.indexOf(engine) !== index);
  return twice ? `${twice} is declared twice` : null;
}

/** `hooks` with only its installable handlers (native, or released for a guard with no native form). */
function installableFragment(hooks, installable) {
  const fragment = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = groups.map((group) => ({ ...group, hooks: group.hooks.filter((h) => installable(h?.command)) }))
      .filter((group) => group.hooks.length > 0);
    if (kept.length > 0) fragment[event] = kept;
  }
  return fragment;
}

/** The view of a core with no Codex dist: accepted only when the core predates it (no harness libs). */
function noDist(core, file) {
  if (fs.existsSync(path.join(core, 'hooks', 'lib', 'harness-hook.js'))) {
    throw new Error(`${file} is missing from a nassaj-core that ships the Codex guard libraries; it is not a known nassaj-core release`);
  }
  return { hooks: {}, matchers: {}, missing: Object.keys(NASSAJ_CODEX_HOOK_MATCHERS), partial: [], released: new Set(), redact: false };
}

const REDACT_TAG = /# nassaj-service-gate:secret-redact$/u;

/** True for the redaction handler exactly as this server pins it (event, matcher and command). */
function isPinnedRedact(event, matcher, command) {
  return event === REDACT.event && matcher === REDACT.matcher && parseNassajHook(command)?.engine === REDACT_ENGINE;
}

/**
 * qa round 1 H3: `hooks` without every `:secret-redact` handler that is not the pinned one (a core
 * newer or older than this server, a changed wrapper or matcher, another event). Such an entry is
 * "optional-unknown": not installed, not trusted, `redact` false (the badge reads unenforced). The
 * redaction hook is not a guard, so a mismatch must never refuse every Codex session as tamper.
 * Anything that is not an object of lists is returned as it is (distTamper judges it).
 */
function withoutUnknownRedact(hooks) {
  if (!isPlainObject(hooks)) return hooks;
  const out = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return hooks;
    out[event] = groups.map((group) => {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) return group;
      const kept = group.hooks.filter((handler) => !REDACT_TAG.test(String(handler?.command ?? ''))
        || isPinnedRedact(event, group.matcher, handler.command));
      return kept.length === group.hooks.length ? group : { ...group, hooks: kept };
    }).filter((group) => !isPlainObject(group) || !Array.isArray(group.hooks) || group.hooks.length > 0);
    if (out[event].length === 0) delete out[event];
  }
  return out;
}

/** The handlers to install: every native one, and a released one for a guard that has no native form. */
function installablePlacements(placements, core) {
  const native = placements.filter((placement) => placement.kind === 'native');
  const nativeEngines = new Set(native.map((placement) => placement.engine));
  const released = placements.filter((placement) => placement.kind === 'released' && !nativeEngines.has(placement.engine)
    && parseV2334Hook(placement.command)?.core === core);
  return { native, released };
}

/**
 * The server's view of its nassaj-core Codex dist (T-2128 qa round 1 H2, fleet lag, qa round 2).
 * A core may lag this server (nodes update nassaj-core on their own schedule). An incomplete
 * dist is accepted as lag only when its raw bytes are a known nassaj-core release
 * (KNOWN_RELEASED_CODEX_DISTS); a missing dist only when the core predates it. Lag installs the
 * native guards the core has, plus its exact v2.3.3.4 wrappers for guards with no native form,
 * and reports `missing` / `partial`. Throws on tamper: an unreadable or non-JSON file, an
 * unrecognised hook or nassaj tag, a matcher no release used, a doubled guard, or an
 * incomplete dist that is not a known release.
 * @param {string} core realpath of nassaj-core
 * @returns {{hooks: Record<string, unknown[]>, matchers: Record<string, string>, missing: string[], partial: string[],
 *   released: Set<string>}} `hooks`: the handlers to install; `matchers`: each installable guard's matcher;
 *   `released`: sha256 of each v2.3.3.4-form command installed (trusted only byte for byte)
 */
export function readCoreDist(core) {
  const file = path.join(core, 'dist', 'codex', 'hooks.json');
  let raw;
  try { raw = readRegularFileSync(file); } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`${file} cannot be read: ${error.message}`);
    return noDist(core, file);
  }
  const hooks = withoutUnknownRedact(JSON.parse(raw.toString('utf8').replaceAll(CORE_TOKEN, core))?.hooks);
  const placements = hookPlacements(hooks);
  const problem = distTamper(placements);
  if (problem) throw new Error(`${file}: ${problem}`);
  const { native, released } = installablePlacements(placements, core);
  const matchers = Object.fromEntries([...native, ...released].map((placement) => [placement.engine, placement.matcher]));
  const nativeMatchers = Object.fromEntries(native.map((placement) => [placement.engine, placement.matcher]));
  const missing = Object.keys(NASSAJ_CODEX_HOOK_MATCHERS).filter((engine) => !Object.hasOwn(nativeMatchers, engine));
  const partial = Object.keys(nativeMatchers).filter((engine) => nativeMatchers[engine] !== pinnedMatcher(engine));
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  if ((missing.length > 0 || partial.length > 0) && !KNOWN_DIST_SHA256.has(sha)) {
    throw new Error(`${file} is not a known nassaj-core release (sha256 ${sha}) and lacks guards`);
  }
  const releasedShas = new Set(released.map((placement) => commandSha(placement.command)));
  const installable = (command) => parseNassajHook(command) !== null || releasedShas.has(commandSha(command));
  return { hooks: installableFragment(hooks, installable), matchers, missing, partial, released: releasedShas,
    redact: Object.hasOwn(nativeMatchers, REDACT_ENGINE) };
}

/**
 * qa round 2 H: an entry in the exact v2.3.3.4 wrapper counts as nassaj's (core and engine set)
 * only when it is, byte for byte, a command the server's core dist installs for a guard that has
 * no native form there. Every other entry is returned as it is.
 * @param {Array<{core: string|null, released?: {core: string, engine: string, sha: string}}>} entries
 * @param {{released: Set<string>, matchers: Record<string, string>}} dist
 */
function promoteReleased(entries, dist, known) {
  return entries.map((entry) => {
    const { released } = entry;
    if (entry.core || !released || !dist.released.has(released.sha) || realOrResolved(released.core) !== known) return entry;
    return Object.hasOwn(dist.matchers, released.engine) ? { ...entry, core: released.core, engine: released.engine } : entry;
  });
}

/**
 * The core's dist for the trust check: tamper becomes the typed refusal (logged).
 * @returns {ReturnType<typeof readCoreDist>}
 */
function coreDistOrRefuse(known, hooksFile) {
  try { return readCoreDist(known); } catch (error) {
    logRefusal(hooksFile, error);
    throw coreMismatch(known, error);
  }
}

/**
 * T-2128 qa round 1 H2: every nassaj guard in a home's hooks.json must sit on the matcher the
 * server installs for it (`expected`, default the pin), or the tools it judges would run
 * unjudged. Throws the typed refusal.
 * @param {string} text the home's hooks.json
 * @param {string} hooksFile its path, for the refusal text
 * @param {Record<string, string>} [expected] engine → matcher the server installed
 * @param {boolean} [requireBlocking] the server installs this home's guards, so each must also
 *   stop the call when it fails (CODEX_GUARD_ON_FAILURE)
 */
export function assertHomeHookPlacement(text, hooksFile, expected = {}, requireBlocking = false) {
  let doc;
  try { doc = JSON.parse(text); } catch {
    throw trustRefusal(`your Codex hooks.json (${hooksFile}) is not valid JSON; delete it or fix it, then retry.`);
  }
  const placements = hookPlacements(doc?.hooks);
  if (!placements) throw trustRefusal(`your Codex hooks.json (${hooksFile}) has no valid "hooks" object; delete it or fix it, then retry.`);
  const wrong = placements.filter((placement) => placement.kind === 'native' || placement.kind === 'released')
    .map((placement) => misplacement(placement, expected[placement.engine] ?? pinnedMatcher(placement.engine))
      ?? (requireBlocking ? guardGap(placement) : null))
    .find(Boolean);
  if (wrong) throw trustRefusal(`${hooksFile}: ${wrong}; ${RESTORE_FIX}`);
}

/**
 * The home's hooks.json text, following a link (a local run's derived home links it), or null
 * when it is absent. A FIFO, a directory or a file over 1 MiB is refused without being read.
 * @param {string} hooksFile
 * @returns {string|null}
 */
function readHomeHooksText(hooksFile) {
  try { return readRegularTextSync(hooksFile, { followLink: true }); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    logRefusal(hooksFile, error);
    const what = error?.code === FILE_TOO_LARGE ? `is larger than ${MAX_CONFIG_FILE_BYTES} bytes` : 'is not a regular file';
    throw trustRefusal(`your Codex hooks.json (${hooksFile}) ${what}; delete it, then retry.`);
  }
}

/**
 * T-2128 qa M5: nassaj's hooks must come from the nassaj-core this server runs with and
 * cover every engine that core's dist/codex/hooks.json declares; a hooks.json with only
 * the service gate would otherwise run without the other guards.
 * @param {Array<{core: string|null, engine?: string}>} entries nassaj-form entries
 * @param {string} hooksFile the home's hooks.json, for the refusal text
 * @param {string|null} coreRoot nassaj-core path known to the server (null = unknown)
 */
export function assertNassajHookSet(entries, hooksFile, coreRoot) {
  const fix = RESTORE_FIX;
  if (!coreRoot) throw trustRefusal('this server cannot locate its nassaj-core; ask the server operator to set it up, then retry.');
  const known = realOrResolved(coreRoot);
  const foreign = entries.find((entry) => realOrResolved(entry.core) !== known);
  if (foreign) throw trustRefusal(`${hooksFile} names nassaj-core ${foreign.core}, not this server's ${known}; ${fix}`);
  const dist = coreDistOrRefuse(known, hooksFile);
  const have = new Set(entries.map((entry) => entry.engine));
  const missing = Object.keys(dist.matchers).filter((engine) => !have.has(engine));
  if (missing.length > 0) throw trustRefusal(`${hooksFile} lacks the nassaj guard(s) ${missing.join(', ')}; ${fix}`);
  return dist;
}

/**
 * T-2136 (T-2128 qa M5): a home with no nassaj guard in the trusted form would run Codex with
 * no guard at all. That is refused when the server's nassaj-core declares installable guards
 * (or ships a tampered dist). The install step (codex-home-hooks.js) runs first, so this only
 * happens on tamper or a failed write. A core that declares none (no dist, or only pre-H1
 * wrappers: fleet lag) or an unknown core lets the launch proceed; the session badge warns.
 * @param {string} hooksFile the home's hooks.json, for the refusal text
 * @param {string|null} coreRoot nassaj-core path known to the server (null = unknown)
 */
export function assertNoGuardsDeclared(hooksFile, coreRoot) {
  if (!coreRoot) return;
  const known = realOrResolved(coreRoot);
  const declared = Object.keys(coreDistOrRefuse(known, hooksFile).matchers);
  if (declared.length === 0) return;
  const what = fs.existsSync(hooksFile) ? 'carries none of nassaj\'s guard hooks' : 'is missing';
  throw trustRefusal(`${hooksFile} ${what}, so Codex would run without the nassaj guard(s) ${declared.join(', ')}; ${RESTORE_FIX}`);
}

/** Codex gave no answer about its hooks: nothing is known, so nothing is trusted and nothing is remembered. */
class CodexListingUnanswered extends Error {
  /** @param {string} detail for the log only; the member reads the message */
  constructor(detail) {
    super('لم يستجب Codex في الوقت المناسب، فلم تبدأ المحادثة. أرسل رسالتك مرة أخرى.'
      + ' / Codex did not respond in time, so the chat did not start. Send your message again.');
    this.code = CODEX_HOOK_TRUST_CODE;
    this.detail = detail;
  }
}

/** True when a trust refusal only means Codex did not answer, so the same message may be sent again. */
export const isCodexListingUnanswered = (error) => error instanceof CodexListingUnanswered;

/** Listings now running, by the files and the build they read: the answer, the chats waiting for it, and its end. */
const runningListings = new Map();

const stoppedWait = () => Object.assign(new Error('Codex run aborted'), { name: 'AbortError' });

/** listHomeHooksOnce, asked a second time only when the CLI gave no answer; an answer, "untrusted" included, is final. */
async function listHomeHooksTwice(input, signal) {
  try { return await listHomeHooksOnce(input, LIST_TRY_LIMITS_MS[0], signal); } catch (error) {
    if (!isCodexListingUnanswered(error) || signal.aborted) throw error;
    console.warn('[Codex] hook listing gave no answer; asking once more', { codexHome: input.codexHome, detail: error.detail });
    return listHomeHooksOnce(input, LIST_TRY_LIMITS_MS[1], signal);
  }
}

/**
 * The hooks of a home. Chats that start at the same time share one listing; `signal` (the member's
 * Stop) ends this chat's wait at once, and the CLI itself only when no other chat waits for it.
 * @param {{ codexBin: string, codexHome: string, cwd: string, spawnImpl?: typeof spawn, codexDigest?: string, signal?: AbortSignal }} input
 * @returns {ReturnType<typeof listHomeHooksOnce>}
 */
function listHomeHooks(input) {
  if (input.signal?.aborted) return Promise.reject(stoppedWait());
  const key = sha256Of(input.codexHome, codexBuild(input), readHomeHooksText(path.join(input.codexHome, 'hooks.json')), readConfig(input.codexHome).text);
  let listing = runningListings.get(key);
  if (!listing) {
    const end = new AbortController();
    listing = { waiting: 0, end, answer: listHomeHooksTwice(input, end.signal) };
    runningListings.set(key, listing);
  }
  return waitForListing(key, listing, input.signal);
}

/** The answer of a running listing, until this chat is stopped. */
async function waitForListing(key, listing, signal) {
  let stop = () => {};
  const stopped = new Promise((_resolve, reject) => { stop = () => reject(stoppedWait()); });
  signal?.addEventListener('abort', stop, { once: true });
  listing.waiting += 1;
  try { return await Promise.race([listing.answer, stopped]); } finally {
    signal?.removeEventListener('abort', stop);
    listing.waiting -= 1;
    // The last one leaves: a new chat starts its own listing, and a CLI still running is ended.
    if (listing.waiting === 0) {
      if (runningListings.get(key) === listing) runningListings.delete(key);
      listing.end.abort();
    }
  }
}

/**
 * Hooks of the home's own hooks.json as the CLI lists them.
 * @param {{ codexBin: string, codexHome: string, cwd: string, spawnImpl?: typeof spawn }} input
 * @param {number} limitMs how long to wait for the answer
 * @param {AbortSignal} signal ends the CLI when nobody waits for the answer any more
 * `core` and `engine` are the nassaj-core path and guard of a hook in the exact form
 * nassaj installs (else null), `tagged` whether the command carries the nassaj tag at
 * all, `trusted` the CLI's own verdict for the home's current config.toml.
 * @returns {Promise<Array<{key: string, hash: string, core: string|null, engine: string|null, tagged: boolean, trusted: boolean}>>}
 */
async function listHomeHooksOnce({ codexBin, codexHome, cwd, spawnImpl = spawn }, limitMs, signal) {
  // Even with analytics off, a signed-in home can trigger experiment and model lookups.
  // Only the short-lived hooks/list process needs these additional overrides.
  const features = [...CODEX_LOCAL_DISABLED_FEATURES, 'statsig_gates', 'api_key_model_discovery']
    .flatMap((name) => ['-c', `features.${name}=false`]);
  const child = spawnImpl(codexBin, [...features, '-c', 'analytics.enabled=false', 'app-server'], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', CODEX_HOME: codexHome },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  return new Promise((resolve, reject) => {
    const giveUp = (error) => { clearTimeout(timer); signal.removeEventListener('abort', stopped); child.kill('SIGKILL'); reject(error); };
    const timer = setTimeout(() => giveUp(new CodexListingUnanswered(`no answer in ${limitMs} ms`)), limitMs);
    const stopped = () => giveUp(stoppedWait());
    signal.addEventListener('abort', stopped, { once: true });
    const done = (fn, value) => { clearTimeout(timer); signal.removeEventListener('abort', stopped); child.kill('SIGTERM'); fn(value); };
    child.on('error', (error) => done(reject, new CodexListingUnanswered(error.message)));
    child.on('exit', (code, signal) => done(reject, new CodexListingUnanswered(`ended without an answer (${signal ?? code})`)));
    child.stdin.on('error', () => { /* a CLI that exited early is reported by 'exit' */ });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
      }
      if (message.id !== 2) return;
      if (message.error) return done(reject, new Error('hooks/list failed'));
      const own = path.join(codexHome, 'hooks.json');
      const hooks = (message.result?.data ?? []).flatMap((entry) => entry.hooks ?? [])
        .filter((hook) => hook.source === 'user' && hook.sourcePath === own && /^sha256:[0-9a-f]{64}$/u.test(hook.currentHash ?? ''));
      const entry = (hook) => {
        const nassaj = parseNassajHook(hook.command);
        const released = nassaj ? null : parseV2334Hook(hook.command);
        return {
          key: hook.key, hash: hook.currentHash, core: nassaj?.core ?? null, engine: nassaj?.engine ?? null,
          tagged: NASSAJ_TAG.test(hook.command ?? ''), trusted: hook.trustStatus === 'trusted',
          ...(released ? { released: { ...released, sha: commandSha(hook.command) } } : {}),
        };
      };
      done(resolve, [...new Map(hooks.map((hook) => [hook.key, entry(hook)])).values()]);
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'nassaj-hook-trust', version: '1' } } });
  });
}

/**
 * Read-only lookup for a side query or terminal. An unknown home must not
 * cause a launch to disable any hook, including an entry with a copied tag.
 * @param {{codexBin:string,codexDigest?:string,codexHome:string,cwd:string,spawnImpl?:typeof spawn}} input
 */
export async function readTrustedHomeRedactor(input) {
  try {
    const file = path.join(input.codexHome, 'hooks.json');
    if (!readHomeHooksText(file)?.includes('# nassaj-service-gate:secret-redact')) return null;
    const entries = await listHomeHooks({ ...input, signal: AbortSignal.timeout(3000) });
    const prefix = `${file}:post_tool_use:`;
    const exact = entries.filter(entry => entry.trusted && entry.engine === REDACT_ENGINE
      && entry.key.startsWith(prefix) && /^\d+:\d+$/u.test(entry.key.slice(prefix.length)));
    return exact.length === 1 ? exact[0] : null;
  } catch { return null; }
}

/** The Codex build a trust answer belongs to: its release digest, else what an in-place update changes. */
function codexBuild({ codexBin, codexDigest }) {
  if (codexDigest) return codexDigest;
  const stat = fs.statSync(codexBin, { bigint: true, throwIfNoEntry: false });
  return stat ? [codexBin, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : codexBin;
}

const sha256Of = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** The trust cache text this process wrote, by file. */
const writtenCaches = new Map();

/**
 * Trust entries for the home's hooks.json; [] when the home has none. Cached by
 * content for this server process (the CLI's trust verdict is not cached). Throws when hooks exist but the
 * CLI cannot list them.
 * @param {{ codexBin: string, codexDigest?: string, codexHome: string, cwd: string, spawnImpl?: typeof spawn }} input
 * @returns {Promise<Array<{key: string, hash: string, core: string|null, tagged: boolean}>>}
 */
export async function readCodexHookTrust(input) {
  const hooksFile = path.join(input.codexHome, 'hooks.json');
  const text = readHomeHooksText(hooksFile);
  if (text === null) return [];
  const fingerprint = sha256Of(CACHE_VERSION, text, codexBuild(input));
  const cacheFile = path.join(input.codexHome, TRUST_CACHE);
  try {
    const stored = readRegularTextSync(cacheFile);
    const cached = JSON.parse(stored);
    // The file lies in the member's home: only what this process wrote there is believed (B-2114).
    if (writtenCaches.get(cacheFile) === stored && cached.fingerprint === fingerprint && Array.isArray(cached.entries)) return cached.entries;
  } catch { /* no cache yet (or not a small regular file: rebuilt below) */ }
  const entries = (await listHomeHooks(input)).map(({ trusted, ...entry }) => entry);
  // Staged + renamed: a FIFO or link planted under the cache name is replaced, never opened.
  const written = `${JSON.stringify({ fingerprint, entries })}\n`;
  try { replaceFile(cacheFile, written, 0o600); } catch (error) {
    logRefusal(cacheFile, error);
    throw trustRefusal(`${cacheFile} could not be written (${error?.code ?? 'error'}); check that your Codex home is writable, then retry.`);
  }
  writtenCaches.set(cacheFile, written);
  return entries;
}

/**
 * readCodexHookTrust for a local run's derived home (T-2128 qa M5): when the home has a
 * nassaj-tagged hook, its nassaj hooks must come from the server's nassaj-core and cover
 * every guard that core declares, or this throws the typed refusal. Member hooks stay listed.
 * @param {{ codexBin: string, codexDigest?: string, codexHome: string, cwd: string, coreRoot?: string|null,
 *   requireBlocking?: boolean, spawnImpl?: typeof spawn, signal?: AbortSignal }} input `requireBlocking`: see
 *   assertHomeHookPlacement; `signal` is the member's Stop
 * @returns {Promise<Array<{key: string, hash: string, core: string|null, tagged: boolean}>>}
 */
export async function readCompleteCodexHookTrust(input) {
  let entries = await readCodexHookTrust(input);
  if (entries.some((entry) => entry.tagged)) {
    const hooksFile = path.join(input.codexHome, 'hooks.json');
    const coreRoot = 'coreRoot' in input ? input.coreRoot : resolveCoreRoot();
    if (coreRoot) entries = promoteReleased(entries, coreDistOrRefuse(realOrResolved(coreRoot), hooksFile), realOrResolved(coreRoot));
    const dist = assertNassajHookSet(entries.filter((entry) => entry.core), hooksFile, coreRoot);
    assertHomeHookPlacement(readHomeHooksText(hooksFile) ?? '', hooksFile, dist.matchers, input.requireBlocking);
  }
  return entries;
}

/**
 * The config.toml body that trusts exactly these hooks and says nothing else.
 * @param {Array<{key: string, hash: string}>} entries
 * @returns {string}
 */
export function hookTrustToml(entries) {
  return entries.map(({ key, hash }) => `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`).join('\n');
}

/** A typed refusal naming what to fix: the spawn does not start. */
function trustRefusal(problem) {
  return Object.assign(new Error(`The Codex service guard could not be enabled for this chat: ${problem}`), {
    code: CODEX_HOOK_TRUST_CODE,
  });
}

/** The key of a `[hooks.state."<key>"]` header line, or null. */
function stateTableKey(line) {
  const match = /^\s*\[\s*hooks\s*\.\s*state\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/u.exec(line);
  if (!match) return null;
  const quoted = match[1];
  return quoted.startsWith('"') ? JSON.parse(quoted) : quoted.slice(1, -1);
}

/** `text` without the managed block and without any table trusting one of `keys`. */
function stripOwnedTrust(text, keys, file) {
  const broken = () => trustRefusal(`${file} has a broken nassaj hook trust block; delete the lines from "${BLOCK_START}" `
    + `to "${BLOCK_END}" and retry.`);
  const kept = [];
  let inBlock = false;
  let inOwnedTable = false;
  for (const line of text.split(/(?<=\n)/u)) {
    const bare = line.replace(/\r?\n$/u, '');
    if (bare === BLOCK_START) { if (inBlock) throw broken(); inBlock = true; continue; }
    if (bare === BLOCK_END) { if (!inBlock) throw broken(); inBlock = false; continue; }
    if (inBlock) continue;
    if (/^\s*\[/u.test(bare)) inOwnedTable = keys.has(stateTableKey(bare));
    if (!inOwnedTable) kept.push(line);
  }
  if (inBlock) throw broken();
  return kept.join('');
}

/**
 * The member's config.toml text with trust for exactly `entries` in one managed
 * block at its end. Every other byte is kept, except a stale table that trusts one
 * of these keys (nassaj's own hooks), which the block replaces. The text is not
 * parsed here: the CLI confirms the result (ensureCodexHomeHookTrust).
 * @param {string} text current config.toml ('' when absent)
 * @param {Array<{key: string, hash: string}>} entries
 * @param {string} [file] the file's path, for the refusal text
 * @returns {string}
 */
export function withHookTrustBlock(text, entries, file = 'config.toml') {
  const kept = stripOwnedTrust(text, new Set(entries.map((entry) => entry.key)), file);
  if (entries.length === 0) return kept;
  const block = `${BLOCK_START}\n${hookTrustToml(entries)}${BLOCK_END}\n`;
  return kept && !kept.endsWith('\n') ? `${kept}\n${block}` : `${kept}${block}`;
}

/** Writes `text` over `file` (a symlink's target) atomically, keeping the mode; null text removes it. */
function replaceFile(file, text, mode) {
  if (text === null) { fs.rmSync(file, { force: true }); return; }
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.nassaj-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(temporary, text, { mode });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** The member's config.toml as written: the real file behind a symlink, its text and mode. */
function readConfig(codexHome) {
  const link = path.join(codexHome, 'config.toml');
  const stat = fs.statSync(link, { throwIfNoEntry: false });
  if (!stat) return { file: link, text: null, mode: 0o600 };
  const file = fs.realpathSync(link);
  try { return { file, text: readRegularTextSync(file), mode: stat.mode & 0o777 }; } catch (error) {
    logRefusal(file, error);
    const what = error?.code === FILE_TOO_LARGE ? `is larger than ${MAX_CONFIG_FILE_BYTES} bytes` : 'is not a regular file';
    throw trustRefusal(`your Codex config.toml (${file}) ${what}; replace it with a regular file, then retry.`);
  }
}

/** The refusal for a nassaj-core whose Codex dist is not the guard set this server pins. */
function coreMismatch(known, cause) {
  return trustRefusal(`the nassaj-core at ${known} does not ship the Codex guard set this server requires `
    + `(${cause instanceof Error ? cause.message : String(cause)}); the server operator must update nassaj-core and nassaj together.`);
}

/** Logs the original cause server-side (paths and messages only, never file contents). */
function logRefusal(file, cause) {
  console.warn('[Codex] service guard trust refused', { file, cause: cause instanceof Error ? cause.message : String(cause) });
}

/** The dist-form nassaj hooks of the home, complete and from the server's nassaj-core, or a refusal. */
async function nassajEntries(input, hooksFile, text) {
  const coreRoot = 'coreRoot' in input ? input.coreRoot : resolveCoreRoot();
  const known = coreRoot ? realOrResolved(coreRoot) : null;
  const dist = known ? coreDistOrRefuse(known, hooksFile) : null;
  assertHomeHookPlacement(text, hooksFile, dist?.matchers ?? {}, input.requireBlocking);
  let all;
  try { all = await readCodexHookTrust(input); } catch (error) {
    if (error?.code === CODEX_HOOK_TRUST_CODE || input.signal?.aborted) throw error;
    logRefusal(hooksFile, error);
    throw trustRefusal(`Codex could not list the hooks in ${hooksFile}; check that it is valid JSON and that the Codex CLI starts, then retry.`);
  }
  if (dist) all = promoteReleased(all, dist, known);
  const forged = all.filter((entry) => entry.tagged && !entry.core);
  if (forged.length > 0) logRefusal(hooksFile, `${forged.length} tagged hook(s) not in the nassaj form were left untrusted`);
  const entries = all.filter((entry) => entry.core);
  if (entries.length === 0) {
    // Only pre-H1 or foreign tagged hooks: the same rule as no tagged hook at all (fleet lag).
    assertNoGuardsDeclared(hooksFile, coreRoot);
    return [];
  }
  if (new Set(entries.map((entry) => entry.core)).size > 1) throw trustRefusal(`${hooksFile} names two nassaj-core paths; ${RESTORE_FIX}`);
  assertNassajHookSet(entries, hooksFile, coreRoot);
  return entries;
}

/** Trust this process wrote that no CLI has confirmed yet, by config file: what was there, and the chats waiting for the answer. */
const unconfirmedWrites = new Map();

/** Asks the CLI whether every entry is trusted now; restores the member file and refuses if not. */
async function confirmOrRestore(input, config, entries, next) {
  // Trust that was already there is the member's file as it is: he may be editing it meanwhile.
  if (next !== (config.text ?? '')) unconfirmedWrites.set(config.file, { ...config, next, waiting: 0 });
  const write = unconfirmedWrites.get(config.file);
  const forget = () => { if (unconfirmedWrites.get(config.file) === write) unconfirmedWrites.delete(config.file); };
  const restore = () => {
    if (!write || unconfirmedWrites.get(config.file) !== write) return;
    forget();
    if (readConfig(input.codexHome).text === write.next) replaceFile(write.file, write.text, write.mode);
  };
  if (write) write.waiting += 1;
  let listed = [];
  try { listed = await listHomeHooks(input).finally(() => { if (write) write.waiting -= 1; }); } catch (error) {
    if (input.signal?.aborted) {
      if (write?.waiting === 0) restore(); // another chat may still be waiting for this very trust
      throw error;
    }
    logRefusal(config.file, error?.detail ?? error);
    if (isCodexListingUnanswered(error)) {
      restore();
      throw error;
    }
  }
  const trusted = new Set(listed.filter((hook) => hook.trusted).map((hook) => `${hook.key}\0${hook.hash}`));
  if (entries.every((entry) => trusted.has(`${entry.key}\0${entry.hash}`))) { forget(); return; }
  restore();
  fs.rmSync(path.join(input.codexHome, TRUST_CACHE), { force: true }); // the next launch reads the trust again
  logRefusal(config.file, 'the CLI did not confirm the trust');
  throw trustRefusal(`Codex did not accept the trust written to ${config.file}; check that it is valid TOML and holds no other `
    + `[hooks.state] entry for ${path.join(input.codexHome, 'hooks.json')}, then retry.`);
}

/** What this process last confirmed for each home (build, hooks.json and config.toml), so a turn asks once per change. */
const confirmedHomes = new Map();

/**
 * B-1790: before a cloud Codex spawn, makes the member home's config.toml trust
 * exactly nassaj's own guard hooks in its hooks.json, so the B-95 service gate and
 * the live-root guard run. Without a nassaj hook the CLI is not run and only a stale
 * managed block is removed. Writes only on change (atomic, mode kept, through a
 * symlink to its target), then the CLI confirms the trust or the file is restored. T-2261: trust
 * already in the file is confirmed too, once per server process and change.
 * T-2128 qa M5: the hooks must come from the server's nassaj-core (`coreRoot`, default
 * resolveCoreRoot()) and cover every guard its dist/codex/hooks.json declares, or the spawn
 * is refused. T-2136: a missing or untagged hooks.json is refused too when that core declares
 * guards (assertNoGuardsDeclared).
 * @param {{ codexBin: string, codexDigest?: string, codexHome: string, cwd: string, coreRoot?: string|null,
 *   requireBlocking?: boolean, spawnImpl?: typeof spawn, signal?: AbortSignal }} input `requireBlocking`: see
 *   assertHomeHookPlacement; `signal` is the member's Stop
 * @returns {Promise<Array<{key: string, hash: string, core: string|null, tagged: boolean}>>} the trusted entries
 */
export async function ensureCodexHomeHookTrust(input) {
  const hooksFile = path.join(input.codexHome, 'hooks.json');
  const text = readHomeHooksText(hooksFile);
  const tagged = text !== null && /# nassaj-service-gate/u.test(text);
  if (!tagged) assertNoGuardsDeclared(hooksFile, 'coreRoot' in input ? input.coreRoot : resolveCoreRoot());
  const entries = tagged ? await nassajEntries(input, hooksFile, text) : [];
  const config = readConfig(input.codexHome);
  const next = withHookTrustBlock(config.text ?? '', entries, config.file);
  if (next !== (config.text ?? '')) {
    try { replaceFile(config.file, next, config.mode); } catch (error) {
      logRefusal(config.file, error);
      throw trustRefusal(`${config.file} could not be written; check its permissions, then retry.`);
    }
  }
  const state = sha256Of(codexBuild(input), text, next);
  if (entries.length > 0 && confirmedHomes.get(input.codexHome) !== state) {
    await confirmOrRestore(input, config, entries, next);
    confirmedHomes.set(input.codexHome, state);
  }
  return entries;
}
