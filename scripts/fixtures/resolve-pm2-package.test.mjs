import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PM2_PACKAGE_ENV, resolvePm2Package } from './resolve-pm2-package.mjs';

function sandbox(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pm2-resolve-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const pm2 = (directory, name = 'pm2') => {
        fs.mkdirSync(path.join(directory, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(directory, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'bin/pm2'), '');
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name }));
        return directory;
    };
    return { root, pm2 };
}

test('pm2 lookup prefers the env var over npm root -g and the repo dependency', t => {
    const { root, pm2 } = sandbox(t);
    const explicit = pm2(path.join(root, 'explicit'));
    pm2(path.join(root, 'global/pm2')); pm2(path.join(root, 'repo/node_modules/pm2'));
    assert.equal(resolvePm2Package({ env: { [PM2_PACKAGE_ENV]: explicit }, globalRoot: () => path.join(root, 'global'), repoRoot: path.join(root, 'repo') }), explicit);
});

test('pm2 lookup uses npm root -g before the repo dependency when the env var is unset', t => {
    const { root, pm2 } = sandbox(t);
    const global = pm2(path.join(root, 'global/pm2')); pm2(path.join(root, 'repo/node_modules/pm2'));
    assert.equal(resolvePm2Package({ env: {}, globalRoot: () => path.join(root, 'global'), repoRoot: path.join(root, 'repo') }), global);
});

test('pm2 lookup falls back to the repo dependency when npm root -g is missing or has no pm2', t => {
    const { root, pm2 } = sandbox(t);
    const repo = pm2(path.join(root, 'repo/node_modules/pm2'));
    pm2(path.join(root, 'global/pm2'), 'not-pm2');
    for (const globalRoot of [() => null, () => path.join(root, 'global'), () => path.join(root, 'absent')]) {
        assert.equal(resolvePm2Package({ env: {}, globalRoot, repoRoot: path.join(root, 'repo') }), repo);
    }
});

test('pm2 lookup returns null when no candidate is a pm2 package', t => {
    const { root } = sandbox(t);
    assert.equal(resolvePm2Package({ env: {}, globalRoot: () => null, repoRoot: path.join(root, 'repo') }), null);
});

test('pm2 lookup refuses an env var that is relative or not a pm2 package instead of falling back', t => {
    const { root, pm2 } = sandbox(t);
    pm2(path.join(root, 'repo/node_modules/pm2'));
    const other = pm2(path.join(root, 'other'), 'left-pad');
    for (const value of ['relative/pm2', other, path.join(root, 'missing')]) {
        assert.throws(() => resolvePm2Package({ env: { [PM2_PACKAGE_ENV]: value }, globalRoot: () => null, repoRoot: path.join(root, 'repo') }),
            new RegExp(PM2_PACKAGE_ENV));
    }
});
