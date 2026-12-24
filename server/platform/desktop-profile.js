/**
 * The `desktop` runtime profile (ADR-276 D2): one server on the user's own machine, started by the
 * Nassaj launcher. It is on only when all five activation conditions hold. The build-time constant
 * alone selects it; an environment variable can only refuse it. Builtins only, no side effect.
 */
import fs from 'node:fs';
import path from 'node:path';

// eslint-disable-next-line boundaries/no-unknown -- builtins-only build constant outside feature modules.
import { PROFILE_ID } from '../bootstrap-release-profile.js';

export const DESKTOP_HOST = '127.0.0.1';
const DESKTOP_DRAIN_TIMEOUT_MS = 30_000;
const MANAGED_ROOT_ENTRIES = ['.git', 'runtime-generation.json', 'RELEASE_ASSET_MANIFEST.json'];
const UPDATE_VARIABLES = ['NASSAJ_DEPLOY_ROOT', 'NASSAJ_UPDATE_CONTROL_ROOT', 'NASSAJ_UPDATE_CAPABILITY_FILE',
    'NASSAJ_UPDATE_MODE'];

let activeProfile = null;

/** Condition 1: true only in a tree emitted by the desktop stager. */
export function isDesktopBuild() {
    return PROFILE_ID === 'desktop';
}

/** Conditions 2 and 4, checked before `.env` can add anything: launcher variable and app root. */
export function assertDesktopLaunch({ projectPath, env }) {
    if (env.NASSAJ_DESKTOP !== '1') throw new Error('desktop_launcher_required');
    const managed = MANAGED_ROOT_ENTRIES.some((name) => (
        fs.lstatSync(path.join(projectPath, name), { throwIfNoEntry: false })));
    if (managed) throw new Error('desktop_app_root_managed');
}

/** Conditions 3 and 5, checked on the environment the application will really use. */
export function assertDesktopEnvironment(env) {
    if (env.HOST !== DESKTOP_HOST) throw new Error('desktop_host_not_loopback');
    if (env.VITE_IS_PLATFORM === 'true') throw new Error('desktop_platform_mode_refused');
    if (UPDATE_VARIABLES.some((name) => env[name] !== undefined)) throw new Error('desktop_update_environment_refused');
}

/** Turn the profile on for this process; `dataLock` stays referenced so it is held until exit. */
export function activateDesktopProfile({ dataLock }) {
    activeProfile = { dataLock, identitySha256: null };
}

/** True once every activation condition held and the data directory is locked. */
export function desktopProfileActive() {
    return activeProfile !== null;
}

/** For the one substitution point: a desktop build never runs on a profile that did not activate. */
export function requireDesktopProfile(env = process.env) {
    if (!activeProfile) throw new Error('desktop_profile_not_activated');
    assertDesktopEnvironment(env);
}

/** `configuredMs` 0 means no deadline on a server; a desktop stop always ends. */
export function boundDesktopDrain(configuredMs) {
    return activeProfile && configuredMs === 0 ? DESKTOP_DRAIN_TIMEOUT_MS : configuredMs;
}

/** Record the digest of the launcher's per-launch value for /health. */
export function setDesktopIdentity(sha256) {
    activeProfile.identitySha256 = sha256;
}

/** /health fields of the desktop profile; empty everywhere else. */
export function desktopHealthFields() {
    return activeProfile ? { desktopIdentitySha256: activeProfile.identitySha256 } : {};
}

/** Exact Host check for HTTP requests and WebSocket upgrades (DNS rebinding). */
export function isDesktopHostAccepted(request, port) {
    return !activeProfile || request.headers.host === `${DESKTOP_HOST}:${port}`;
}

/** Express guard: refuse a request that does not name this exact local origin. */
export function desktopHostMiddleware(port) {
    return (req, res, next) => {
        if (isDesktopHostAccepted(req, port)) return next();
        return res.status(403).json({ code: 'desktop_host_refused' });
    };
}

/** Express guard: the launcher alone starts and stops this server, so nothing can be queued for PM2. */
export function refuseDesktopServiceAction(req, res, next) {
    if (req.method === 'GET') return next();
    return res.status(409).json({ success: false, code: 'platform_feature_unsupported', capability: 'service-manager' });
}

/** Express handler for every server update route: the installer updates the desktop edition. */
export function refuseDesktopUpdate(_req, res) {
    return res.status(409).json({ success: false, code: 'desktop_update_managed' });
}
