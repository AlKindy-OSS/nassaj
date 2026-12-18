/** ADR-265 S2: the PM2 peer-credential Python reader takes its paths from the release host profile. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import { releaseHostProfile } from './lib/release-host-profile.mjs';
import { capturePm2PeerCredentialReader, verifyPinnedPm2PeerCredentials } from './lib/pm2-existing-transport.mjs';

const root = path.resolve(import.meta.dirname, '..');
const DEBIAN_LITERALS = /python3\.13|python313/;
let captured = null;
const reader = () => (captured ||= capturePm2PeerCredentialReader());

test('captured reader names the discovered Python, stdlib and search path', () => {
    const python = releaseHostProfile().python;
    assert.equal(reader().path, python.path);
    assert.deepEqual(reader().runtime.searchPath, [...python.searchPath]);
    assert.ok(reader().runtime.maps.includes(python.path));
    if (releaseHostProfile().key === 'debian-x86_64') assert.equal(reader().path, '/usr/bin/python3.13');
});

test('fedora: the maps inventory carries libpython3.15', { skip: releaseHostProfile().key !== 'fedora-x86_64' && 'not fedora' }, () => {
    assert.equal(reader().path, '/usr/bin/python3.15');
    assert.ok(reader().runtime.maps.some(file => /\/libpython3\.15\.so(\.[0-9.]+)?$/.test(file)), reader().runtime.maps.join('\n'));
    assert.ok(reader().runtime.files.some(file => /\/libpython3\.15\.so/.test(file.path) && /^[a-f0-9]{64}$/.test(file.sha256)));
});

test('a reader whose path differs from discovery fails peer_credentials_reader', async () => {
    const deadline = performance.now() + 5000;
    const other = { ...reader(), path: '/usr/bin/python3' };
    await assert.rejects(verifyPinnedPm2PeerCredentials({ peerCredentialReader: other }, null, deadline),
        /pm2_observation_unknown:peer_credentials_reader$/);
    // The discovered reader passes the reader check and stops only at the absent socket.
    await assert.rejects(verifyPinnedPm2PeerCredentials({ peerCredentialReader: reader() }, { destroyed: true }, deadline),
        /pm2_observation_unknown:connection_closed$/);
});

test('no Debian Python literal remains in the transport, the lab probe or the compiled capsule', () => {
    for (const file of ['scripts/lib/pm2-existing-transport.mjs', 'scripts/update-lab/service-owner-probe.mjs',
        'scripts/oid-control-capsule.source.mjs', 'scripts/oid-control-capsule.mjs']) {
        assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), DEBIAN_LITERALS, file);
    }
});

test('the lab probe checks the profile Python through its packaged capsule', () => {
    const probe = fs.readFileSync(path.join(root, 'scripts/update-lab/service-owner-probe.mjs'), 'utf8');
    assert.match(probe, /releaseHostProfile\(\)\.python\.path/);
    assert.match(fs.readFileSync(path.join(root, 'scripts/oid-control-capsule.mjs'), 'utf8'), /export\s*\{[^}]*\breleaseHostProfile\b/);
});
