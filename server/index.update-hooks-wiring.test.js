/**
 * B-2283 — server/index.js hands the activation route the prestager's yield. index.js starts the
 * server when it is imported, so the test evaluates the real source text of that one hook.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SOURCE = fs.readFileSync(path.join(import.meta.dirname, 'index.js'), 'utf8');

test('an activation asks the running prestager to yield; a node without one has no hook', async () => {
    const hooks = /^setUpdateRouteHooks\(\{\n[\s\S]*?\n\}\);$/mu.exec(SOURCE)?.[0] ?? '';
    const source = /^ {4}yieldPrestage: (.+),$/mu.exec(hooks)?.[1];
    assert.ok(source, 'index.js passes yieldPrestage to setUpdateRouteHooks');
    const hookFor = new Function('updatePrestager', `return (${source});`);
    assert.equal(await hookFor({ yieldToActivation: async () => 'yielded' })(), 'yielded');
    assert.equal(hookFor(null), null);
});
