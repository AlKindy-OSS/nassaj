/**
 * provider-cage — unified bubblewrap (bwrap) sandbox for local provider spawns.
 *
 * Ultracode workshop decision (2026-07-14): every provider that runs a local
 * child CLI is isolated through ONE bwrap cage baked into nassaj's own code, so
 * the same hardening ships across the fleet instead of being reinvented per
 * provider. This module is the pure seam that decides WHETHER to cage and BUILDS
 * the caged `{ cmd, args }`. It is intentionally standalone: Phase 1 wires it to
 * no live spawn path (that follows a per-provider spike once resolve-provider-env
 * stabilizes).
 *
 * Cage shape (unprivileged, no root — verified on disk 2026-07-14; extended
 * 2026-07-15 with write re-binds + credential file-masks, T-898):
 *   bwrap --unshare-user --unshare-pid --unshare-ipc \
 *         --ro-bind / / --dev /dev --proc /proc \
 *         --tmpfs /run --tmpfs /tmp \
 *         --bind <cwd> <cwd> --bind <writePath> <writePath>… \
 *         --bind <pinned> <pinned>… \
 *         --tmpfs <hidePath>… \
 *         --tmpfs <usersRoot> --bind <usersRoot>/<userId> <usersRoot>/<userId> \
 *         --tmpfs <hideLast> --ro-bind <keep> <keep>… \
 *         --ro-bind /dev/null <maskFile>… \
 *         --remount-ro <hideLast>… \
 *         -- <cmd> <args...>
 * <cwd> and <writePath> come before every hide (B-2186): a later mount wins, so a chat
 * or terminal opened on the home folder does not bring back ~/.ssh or other members'
 * folders. <cwd> `/` replaces the first --ro-bind.
 * <pinned> are the folders between those and a hidden place, bound onto themselves:
 * a mount point cannot be renamed ("Device or resource busy"), so a chat cannot move
 * a hidden place to a path where the next launch would not hide it. They stay
 * writable; moving a file across one is a copy (rename(2) gives EXDEV).
 * <hidePath> are extra owner-secret DIRECTORIES blanked with an empty tmpfs
 * (e.g. ~/.ssh — the fleet key); computed by the wiring layer, passed in.
 * <writePath> are shared stores the launching provider must keep WRITING to
 * (e.g. ~/.claude/projects — the by-design-shared transcript store, ADR-023 —
 * and the ~/.npm / ~/.cache toolchain caches MCP needs): under a plain
 * `--ro-bind / /` those writes EROFS-fail silently (GAP 2, spike 2026-07-14),
 * so each is re-bound read-write. Computed per provider by the wiring layer.
 * <maskFile> are single credential FILES blanked by binding host /dev/null on
 * top (GAP 1: `--ro-bind / /` leaves every operator credential in the shared
 * $HOME readable; tmpfs cannot mount over a FILE — verified 2026-07-14 — so a
 * file needs the /dev/null bind). Masks are mounted LAST so no later bind
 * (user rebind, cwd, writePaths) can ever re-expose a masked credential.
 * <hideLast> are directories that stay hidden even when the project contains them
 * (B-2161: the folder of the configured database), read-only so that a write there
 * fails instead of vanishing; <keep> are the entries of it a chat still needs.
 * Effect: another user's ~/.nassaj-users tree is hidden (tmpfs over the root,
 * only the caller's own dir re-bound rw), host runtime sockets like
 * /run/docker.sock disappear (tmpfs /run), /proc/<pid>/root is sealed by the new
 * user+pid namespace, while the child still boots normally (whole FS read-only).
 *
 * Scope: caging is opt-in behind NASSAJ_PROVIDER_CAGE=true and applies to the
 * local-CLI providers (claude/agy/opencode). Two exemption
 * classes never get wrapped — see CAGE_EXEMPT_PROVIDERS.
 *
 * Per-mode caging (SL-6 / ADR-062, 2026-07-22): glm lives in
 * HTTP_HOSTED_PROVIDERS because its CHAT surface is a toolless HTTP client with
 * no child to sandbox — so it stays exempt in chat mode. But its AGENT surface
 * spawns a REAL local CLI (via the OpenCode carrier) that MUST be caged. (The kimi
 * native agent body that once shared this path was removed, ADR-229.) The exempt-by-name test is therefore
 * replaced by exempt-by-(name AND mode): the chat/agent distinction is drawn HERE,
 * by an EXPLICIT `mode` threaded through the launch seam, never by provider name
 * alone (a name-only switch would silently un-cage the agent path — the KG-9
 * hazard). See cageEnabled + CAGEABLE_AGENT_PROVIDERS. An omitted/`'chat'` mode is
 * byte-identical to the pre-SL-6 behaviour (kimi/glm/deepseek exempt).
 *
 * @typedef {'claude'|'codex'|'agy'|'opencode'|'kimi'|'deepseek'|'glm'} ProviderName
 * @typedef {'chat'|'agent'|''|undefined|null} ProviderMode
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);

/**
 * Hosted third-party providers reached purely over HTTP. The local nassaj
 * process only holds a `fetch`-based client for these (see
 * modules/providers/shared/vendor/vendor-runtime.js) — there is NO child CLI to
 * sandbox. Mirrors resolve-provider-env.js's "hosted third-party HTTP APIs".
 * @type {readonly string[]}
 */
export const HTTP_HOSTED_PROVIDERS = Object.freeze(['kimi', 'deepseek', 'glm']);

/**
 * Providers exempt from the unified cage:
 *  - `codex` already self-cages via config-injection (its own bwrap). Wrapping it
 *    again would nest bubblewrap inside bubblewrap — a fragile double sandbox — so
 *    it is left to cage itself.
 *  - the HTTP_HOSTED_PROVIDERS have no local process to wrap.
 * Everything else, when the flag is on, IS caged (secure default: cage-by-default,
 * exempt-by-explicit-list).
 * @type {ReadonlySet<string>}
 */
export const CAGE_EXEMPT_PROVIDERS = Object.freeze(
  new Set(['codex', ...HTTP_HOSTED_PROVIDERS]),
);

/**
 * HTTP-hosted vendors that ALSO ship a local AGENT CLI which must be caged when
 * run in agent mode — the ONLY providers whose exemption is mode-dependent:
 *  - `glm` : run through the OpenCode carrier (ADR-062, OCC-2). Included so that a
 *    launcher that identifies the carrier run as `glm` is caged too; the carrier's
 *    real binary is opencode (already caged), so in practice glm-agent reaches the
 *    cage as `opencode` — this entry makes the seam correct-by-construction either
 *    way.
 * `kimi` and `deepseek` are deliberately absent: they have no agent CLI, so they
 * stay exempt in every mode (chat-only HTTP clients).
 * @type {ReadonlySet<string>}
 */
export const CAGEABLE_AGENT_PROVIDERS = Object.freeze(new Set(['glm']));

/** @param {unknown} provider @returns {string} */
function normalizeProvider(provider) {
  return String(provider ?? '')
    .trim()
    .toLowerCase();
}

/** @param {unknown} mode @returns {string} */
function normalizeMode(mode) {
  return String(mode ?? '')
    .trim()
    .toLowerCase();
}

/**
 * True only when the operator opted in (NASSAJ_PROVIDER_CAGE=true) AND the
 * provider has a local child to sandbox for this run.
 *
 * The chat/agent split is drawn HERE and ONLY here, by the explicit `mode`
 * (SL-6): an HTTP-hosted vendor with an agent CLI (CAGEABLE_AGENT_PROVIDERS) is
 * caged when `mode === 'agent'`; otherwise the static CAGE_EXEMPT_PROVIDERS list
 * governs (codex self-cages; the HTTP-hosted vendors have no chat-mode child).
 * An omitted/unrecognized/`'chat'` mode preserves the pre-SL-6 behaviour exactly
 * (kimi/glm/deepseek exempt), so every existing caller stays byte-identical.
 * An empty/unset provider is never cageable.
 *
 * @param {ProviderName|string} provider
 * @param {ProviderMode|string} [mode] launch mode; only 'agent' un-exempts a
 *        CAGEABLE_AGENT_PROVIDERS vendor. Case-insensitive; default is chat.
 * @returns {boolean}
 */
export function cageEnabled(provider, mode) {
  if (process.env.NASSAJ_PROVIDER_CAGE !== 'true') return false;
  const name = normalizeProvider(provider);
  if (name === '') return false;
  // Agent mode un-exempts the vendors that spawn a real local agent CLI. This is
  // the sole place the distinction is made, and it is made by explicit mode —
  // never by the provider name alone (KG-9): a name-only switch on `glm` would
  // silently leave the agent path un-caged.
  if (normalizeMode(mode) === 'agent' && CAGEABLE_AGENT_PROVIDERS.has(name)) {
    return true;
  }
  return !CAGE_EXEMPT_PROVIDERS.has(name);
}

// --- bwrap resolution -------------------------------------------------------

/** @param {string} candidate @returns {boolean} */
function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * npm publishes the Codex binary via arch-specific optional deps named
 * `@openai/codex-<os>-<arch>`, and the bwrap "built for Codex" is vendored
 * inside them. e.g. linux/x64 → `codex-linux-x64`.
 * @returns {string}
 */
function platformPackageBaseName() {
  return `codex-${process.platform}-${process.arch}`;
}

/**
 * Given a platform-package root, find `vendor/<triple>/codex-resources/bwrap`.
 * The arch triple is globbed (readdir) so this stays correct on any target.
 * @param {string} rootDir
 * @returns {string|null}
 */
function bwrapUnderPlatformRoot(rootDir) {
  const vendorDir = path.join(rootDir, 'vendor');
  let triples;
  try {
    triples = fs.readdirSync(vendorDir);
  } catch {
    return null;
  }
  for (const triple of triples) {
    const candidate = path.join(vendorDir, triple, 'codex-resources', 'bwrap');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** @param {string} spec @returns {string|null} package root dir or null */
function tryResolvePackageRoot(spec) {
  try {
    return path.dirname(require.resolve(spec));
  } catch {
    return null;
  }
}

/**
 * Absolute fallbacks for the global npm layout used across the fleet (nested
 * platform package under the global @openai/codex install).
 * @type {readonly string[]}
 */
const KNOWN_BWRAP_PATHS = Object.freeze([
  '/usr/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap',
]);

/**
 * Yields executable bwrap paths bundled with @openai/codex, best-first.
 *
 * T-1872: this is the cage's sandbox tool, NOT a Codex harness copy. Codex
 * launches run the machine release (server/shared/codex-executable.js); the
 * cage deliberately stays on the bundled @openai/codex-<platform> package so a
 * harness update never swaps the isolation binary. Rationale: the T-1872 ADR
 * (machine Codex CLI for all harnesses; written in part 2).
 */
function* bundledBwrapCandidates() {
  const base = platformPackageBaseName();

  // (a) Resolve the arch-specific platform package directly (hoisted layout,
  //     as npm installs it locally: node_modules/@openai/codex-linux-x64).
  const direct = tryResolvePackageRoot(`@openai/${base}/package.json`);
  if (direct) {
    const b = bwrapUnderPlatformRoot(direct);
    if (b) yield b;
  }

  // (b) Resolve via @openai/codex, then probe both the hoisted-sibling and the
  //     nested (npm-global) layouts of the platform package.
  const codexRoot = tryResolvePackageRoot('@openai/codex/package.json');
  if (codexRoot) {
    const siblingRoot = path.resolve(codexRoot, '..', base);
    const nestedRoot = path.join(codexRoot, 'node_modules', '@openai', base);
    for (const root of [siblingRoot, nestedRoot]) {
      const b = bwrapUnderPlatformRoot(root);
      if (b) yield b;
    }
  }

  // (c) Known absolute fallbacks.
  for (const abs of KNOWN_BWRAP_PATHS) {
    if (isExecutableFile(abs)) yield abs;
  }
}

/** @returns {string|null} first executable bwrap on PATH, else null */
function systemBwrapOnPath() {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, 'bwrap');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve an executable bwrap. Preference order:
 *   1. the bwrap bundled with @openai/codex (built for Codex, works unprivileged)
 *   2. a system `bwrap` on PATH
 *   3. null
 * Null makes buildCagedLaunch fail SAFE (run the provider unwrapped) rather than
 * fail open or crash — there is simply no cage available to apply.
 * @returns {string|null}
 */
export function resolveBwrapPath() {
  for (const candidate of bundledBwrapCandidates()) return candidate;
  return systemBwrapOnPath();
}

/**
 * Boot check (T-1872 qa I6): the cage's tool is the bwrap bundled with the
 * repo-pinned @openai/codex-<platform> package. A missing copy is reported
 * loudly at boot instead of surfacing only as a per-spawn warning, and even
 * when a system bwrap would stand in (it is not the reviewed tool).
 * @param {{ candidates?: () => Iterable<string>, report?: (entry: object) => void }} [seams]
 * @returns {string|null} the bundled bwrap path, or null after reporting
 */
export function checkBundledCageBwrap({ candidates = bundledBwrapCandidates, report = console.error } = {}) {
  for (const candidate of candidates()) return candidate;
  report({
    event: 'provider_cage_bwrap_missing', severity: 'error',
    package: `@openai/${platformPackageBaseName()}`, cageEnabled: process.env.NASSAJ_PROVIDER_CAGE === 'true',
    message: 'The bundled cage bwrap is missing; reinstall dependencies before enabling the provider cage.',
  });
  return null;
}

// --- caged launch builder ---------------------------------------------------

/** Fresh user / pid / ipc namespaces (unprivileged userns). */
const NAMESPACE_ARGS = Object.freeze(['--unshare-user', '--unshare-pid', '--unshare-ipc']);

/** The virtual mounts that every cage lays over the host file system. */
const VIRTUAL_MOUNTS = Object.freeze([
  '--dev',
  '/dev',
  '--proc',
  '/proc',
  // Empty /run hides host runtime sockets (e.g. /run/docker.sock).
  '--tmpfs',
  '/run',
  // Isolated scratch space.
  '--tmpfs',
  '/tmp',
]);

/**
 * The host file system, read-only, with the folders this launch may write to on top. Everything that
 * hides comes after these, so no writable folder can bring a hidden place back.
 *
 * The whole disk as the working folder is writable from the start: a bind of `/` later would undo
 * the virtual mounts.
 * @param {string|undefined} cwd
 * @param {string[]} writePaths see buildCagedLaunch
 * @param {string[]} hidden every place the launch hides; the folders above them are pinned.
 * @returns {string[]}
 */
function hostMounts(cwd, writePaths, hidden) {
  const writable = [cwd, ...writePaths].filter(Boolean);
  const pinned = foldersBetween(writable, hidden);
  return [
    cwd === '/' ? '--bind' : '--ro-bind', '/', '/',
    ...VIRTUAL_MOUNTS,
    ...[...writable.filter((dir) => dir !== '/'), ...pinned].flatMap((dir) => ['--bind', dir, dir]),
  ];
}

/**
 * The folders strictly between a `writable` folder and the `hidden` places below it, outer ones first.
 * @param {string[]} writable @param {string[]} hidden
 * @returns {string[]}
 */
function foldersBetween(writable, hidden) {
  /** @type {Set<string>} */
  const between = new Set();
  for (const top of writable) {
    for (const target of hidden) {
      if (!target.startsWith(top === '/' ? top : `${top}/`)) continue;
      for (let dir = path.dirname(target); dir.length > top.length; dir = path.dirname(dir)) between.add(dir);
    }
  }
  return [...between].sort((a, b) => a.length - b.length);
}

/**
 * The fixed hides, and this member's own folder back over them.
 * @param {{ userId?: string|number|null, usersRoot?: string, hidePaths: string[] }} spec
 *        see buildCagedLaunch
 * @returns {string[]}
 */
function isolationMounts({ userId, usersRoot, hidePaths }) {
  /** @type {string[]} */
  const bwrapArgs = [];
  // Blank out extra owner-secret directories (e.g. ~/.ssh — the fleet SSH key)
  // with an empty tmpfs. MUST precede the per-user rebind below: if a hidden
  // dir ever contained the rebind target, the later --bind re-exposes it on
  // top; the reverse order would mask the user's own dir.
  for (const p of hidePaths) {
    if (p) bwrapArgs.push('--tmpfs', p);
  }

  // Hide the entire per-user root, then re-expose ONLY this user's dir (rw) so a
  // caged provider can never read another user's sessions/credentials.
  if (usersRoot) {
    bwrapArgs.push('--tmpfs', usersRoot);
    const uid = userId === undefined || userId === null ? '' : String(userId);
    if (uid !== '') {
      const userDir = path.join(usersRoot, uid);
      bwrapArgs.push('--bind', userDir, userDir);
    }
  }
  return bwrapArgs;
}

/**
 * The hides that must win over every mount above.
 * @param {{ hideLast: Array<{ path: string, keep: Array<{ path: string, link?: string, writable?: boolean }> }>,
 *           maskFiles: string[] }} spec see buildCagedLaunch
 * @returns {string[]}
 */
function finalHides({ hideLast, maskFiles }) {
  /** @type {string[]} */
  const bwrapArgs = [];
  // After every bind above, so that none of them can bring the directory back (B-2161).
  for (const { path: dir, keep } of hideLast) {
    bwrapArgs.push('--tmpfs', dir);
    for (const { path: p, link, writable } of keep) {
      if (link) bwrapArgs.push('--symlink', link, p);
      else bwrapArgs.push(writable ? '--bind' : '--ro-bind', p, p);
    }
  }

  // Mask single credential FILES with a read-only bind of host /dev/null
  // (tmpfs only mounts over directories — pointing it at a file aborts bwrap
  // boot, verified 2026-07-14). Mounted LAST, deliberately: no later mount
  // exists to re-expose a masked credential — not the per-user rebind, not a
  // cwd that happens to contain one (e.g. a project rooted at $HOME), not a
  // writePaths grant.
  for (const f of maskFiles) {
    if (f) bwrapArgs.push('--ro-bind', '/dev/null', f);
  }

  // Only now: a mask above may still need its mount point inside such a directory.
  for (const { path: dir } of hideLast) bwrapArgs.push('--remount-ro', dir);
  return bwrapArgs;
}

/**
 * Build the concrete `{ cmd, args }` to spawn for a provider run.
 *
 *  - cage disabled OR provider exempt → passthrough `{ cmd, args }` unchanged.
 *  - cage enabled but no bwrap found  → passthrough + a warning ON EVERY SPAWN
 *    (FAIL-SAFE, never fail-open: a missing sandbox must not silently drop
 *    isolation AND must not block the spawn; we run unwrapped and shout each
 *    time — a dropped isolation layer is individually security-relevant, so it
 *    is deliberately NOT deduplicated).
 *  - cage enabled and bwrap available → wrap cmd/args in bwrap with the unified
 *    flags, hiding other users' trees and host sockets.
 *
 * Pure (no filesystem side effects) apart from the injectable bwrap lookup; the
 * caller is responsible for having provisioned `<usersRoot>/<userId>` and `cwd`
 * (bwrap --bind requires the source to exist), exactly like provisionUserDirs.
 *
 * @param {{ userId?: string|number|null, provider: ProviderName|string,
 *           mode?: ProviderMode|string,
 *           cmd: string, args?: string[], cwd?: string, usersRoot?: string,
 *           hidePaths?: string[], writePaths?: string[], maskFiles?: string[],
 *           hideLast?: Array<{ path: string, keep: Array<{ path: string, link?: string, writable?: boolean }> }> }} spec
 *           mode: launch mode (SL-6). Passed straight to cageEnabled so an
 *           HTTP-hosted vendor's AGENT run is caged while its chat run is not;
 *           omitted/'chat' is the pre-SL-6 behaviour.
 *           hidePaths: extra owner-secret DIRECTORIES to blank with an empty
 *           tmpfs (e.g. ~/.ssh); computed by the caller.
 *           writePaths: shared stores/caches re-bound READ-WRITE so the
 *           launching provider keeps persisting (transcripts, MCP caches);
 *           computed per provider by the caller (must exist — bwrap --bind
 *           fails on a missing source).
 *           maskFiles: single credential FILES blanked with a read-only bind
 *           of host /dev/null, mounted LAST so nothing re-exposes them;
 *           computed per provider/user by the caller (must exist — bwrap
 *           cannot create a mount point inside the read-only root).
 *           hideLast: directories replaced by an empty read-only one AFTER the
 *           project bind, with their `keep` entries put back: read-only, as a
 *           link (`link`), or read-write (`writable`, the project itself).
 * @param {{ resolveBwrapPath?: () => (string|null) }} [deps] injectable seam (tests)
 * @returns {{ cmd: string, args: string[] }}
 */
export function buildCagedLaunch(
  { userId, provider, mode, cmd, args = [], cwd, usersRoot, hidePaths = [], writePaths = [], maskFiles = [],
    hideLast = [] },
  deps = {},
) {
  const passthrough = { cmd, args };
  if (!cageEnabled(provider, mode)) return passthrough;

  const resolve = deps.resolveBwrapPath || resolveBwrapPath;
  const bwrap = resolve();
  if (!bwrap) {
    // Warn on EVERY spawn (no memo): a dropped isolation layer must never fall
    // silent — each unwrapped launch is individually security-relevant.
    console.warn(
      '[provider-cage] NASSAJ_PROVIDER_CAGE=true but no bwrap found; running ' +
        'provider UNWRAPPED (fail-safe passthrough)',
      { provider: normalizeProvider(provider) },
    );
    return passthrough;
  }

  const hidden = [...hidePaths, usersRoot, ...hideLast.map((entry) => entry.path), ...maskFiles].filter(Boolean);
  // Defense in depth (T-898 forgery closure): a masked credential listed in writePaths is never
  // bound read-write. cageMountPlan already guarantees this, and the masks mount last anyway.
  const stores = writePaths.filter((p) => !maskFiles.includes(p));
  const bwrapArgs = [
    ...NAMESPACE_ARGS,
    ...hostMounts(cwd, stores, hidden),
    ...isolationMounts({ userId, usersRoot, hidePaths }),
    ...finalHides({ hideLast, maskFiles }),
  ];
  bwrapArgs.push('--', cmd, ...args);
  return { cmd: bwrap, args: bwrapArgs };
}
