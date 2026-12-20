import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const marker = 'DUMMY_PRIVATE_VALUE_2248';
const connectors = [
  ['canva', 'canva_list_designs', 'CANVA'],
  ['wafeq', 'wafeq_get_organization', 'WAFEQ'],
  ['rest-connector', 'tamara_get_order', 'TAMARA'],
] as const;

for (const [script, tool, platform] of connectors) {
  test(`${script} keeps private error details out of MCP and stderr`, { timeout: 20000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'connector-errors-'));
    const file = join(dir, 'grant.json');
    writeFileSync(file, JSON.stringify({ access_token: 'fake', expires_at: Date.now() + 600000 }));
    let status = 500;
    const api = createServer((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 201 ? '{"ok":true}' : marker);
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const base = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
    const child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, script + '.ts'), 'tamara'], {
      env: {
        PATH: process.env.PATH, TMPDIR: tmpdir(), TSX_DISABLE_CACHE: '1',
        NASSAJ_GRANT_FILE: file, TAMARA_API_TOKEN: 'fake', WAFEQ_API_KEY: 'fake',
        [platform + '_API_BASE']: base, NASSAJ_OAUTH_CANVA_CLIENT_ID: 'test',
      },
    });
    t.after(() => { child.kill(); api.close(); rmSync(dir, { recursive: true, force: true }); });
    const lines = createInterface({ input: child.stdout });
    let output = '';
    child.stderr.on('data', data => { output += data; });
    child.stdout.on('data', data => { output += data; });
    const call = async (id: number, name: string) => {
      const params = { name, arguments: { order_id: marker } };
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }) + '\n');
      const [line] = await once(lines, 'line');
      const reply = JSON.parse(line);
      assert.equal(reply.id, id);
      assert.ok(!output.includes(marker), 'private error reached stdio');
      return reply.result;
    };
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    for (status of [500, 404, 429, 401, 200]) {
      const result = await call(0, tool);
      assert.equal(result.isError, true);
      if (status !== 200) assert.match(result.content[0].text, new RegExp(String(status)));
    }
    assert.equal((await call(1, marker)).isError, true);
    status = 201;
    assert.deepEqual(JSON.parse((await call(2, tool)).content[0].text), { ok: true });
    if (script === 'canva') {
      status = 400;
      writeFileSync(file, JSON.stringify({ expires_at: 1, refresh_token: 'fake', token_url: base + '/token' }));
      assert.match((await call(3, tool)).content[0].text, /أعد الربط/);
    }
  });
}
