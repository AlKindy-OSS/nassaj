/** Check the frozen tree with the installed updater's allowlist, bundler and closure verifiers. */
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const candidate = realpathSync(process.cwd());
const installed = realpathSync(process.argv[2]);
if (candidate === installed) throw new Error('The installed updater and candidate need distinct roots.');

const installedTool = file => import(pathToFileURL(path.join(installed, 'scripts', file)));
const { bundleOidControlCapsule, OID_CONTROL_COMPAT_ENTRY } = await installedTool('lib/oid-control-bundle.mjs');
const { verifyOidCapsuleModuleClosure, verifyOidLauncherModuleClosure } = await installedTool('server-build-atomic.mjs');
const bundle = bundleOidControlCapsule(candidate, verifyOidCapsuleModuleClosure);
if (!bundle.sources?.length) throw new Error('OID capsule source missing from candidate.');
if (!bundle.bytes.equals(readFileSync(path.join(candidate, OID_CONTROL_COMPAT_ENTRY)))) {
    throw new Error('Committed OID compatibility capsule is stale for the installed updater.');
}
verifyOidLauncherModuleClosure(readFileSync(path.join(candidate, 'scripts/preview-oid-capsule-launcher.mjs')));
console.log(`Installed updater verified the candidate capsule (${bundle.sources.length} sources, ${bundle.bytes.length} bytes).`);
