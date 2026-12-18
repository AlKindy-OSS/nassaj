/** Test-only lookup of an installed PM2 package; never used to choose a production supervisor. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PM2_PACKAGE_ENV = 'NASSAJ_TEST_PM2_PACKAGE';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The global npm module root (`npm root -g`), or null when npm is missing or fails. */
export function npmGlobalRoot() {
    const result = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 15000 });
    const value = result.status === 0 ? result.stdout.trim() : '';
    return path.isAbsolute(value) ? value : null;
}

function isPm2Package(directory) {
    try {
        return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).name === 'pm2'
            && fs.existsSync(path.join(directory, 'bin/pm2')) && fs.existsSync(path.join(directory, 'lib'));
    } catch {
        return false;
    }
}

/**
 * Resolve the PM2 package directory in a fixed order: the NASSAJ_TEST_PM2_PACKAGE env var,
 * then `<npm root -g>/pm2`, then the repo's pinned node_modules/pm2. Returns the real path,
 * or null when none is a PM2 package. A set env var that is not one is an error, not a fallback.
 */
export function resolvePm2Package({ env = process.env, globalRoot = npmGlobalRoot, repoRoot = REPO_ROOT } = {}) {
    const explicit = env[PM2_PACKAGE_ENV];
    if (explicit) {
        if (!path.isAbsolute(explicit) || !isPm2Package(explicit)) throw new Error(`${PM2_PACKAGE_ENV} is not a PM2 package: ${explicit}`);
        return fs.realpathSync(explicit);
    }
    const global = globalRoot();
    const found = [global && path.join(global, 'pm2'), path.join(repoRoot, 'node_modules/pm2')]
        .find(directory => directory && isPm2Package(directory));
    return found ? fs.realpathSync(found) : null;
}
