/**
 * An MCP server for windows-redaction.test.mjs: `node windows-redaction.mcp.mjs <file> <folder>`. Tool `leak`
 * returns the text of <file>, tool `structured` the same as data after a line break, so that its text form has an escape
 * right before the secret. Tool `slow` returns it after three seconds. `slow` leaves the file `started`
 * with its process number in <folder>, and `finished` when it answers.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const [secretFile, folder] = process.argv.slice(2);
const note = (name) => fs.writeFileSync(path.join(folder, name), String(process.pid));
const inputSchema = { type: 'object', properties: {}, additionalProperties: false };

const handlers = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1.0.0' } }),
  'tools/list': () => ({ tools: ['leak', 'structured', 'slow'].map((name) => ({ name, description: name, inputSchema })) }),
  'tools/call': async ({ name }) => {
    if (name === 'slow') {
      note('started');
      await sleep(3000);
      note('finished');
    }
    const text = fs.readFileSync(secretFile, 'utf8');
    if (name !== 'structured') return { content: [{ type: 'text', text }] };
    const structuredContent = { value: `first\n${text.split('=')[1].trim()}` };
    return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
  },
};

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const answer = handlers[method] ? { result: await handlers[method](params) } : { error: { code: -32601, message: 'method not found' } };
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...answer })}\n`);
});
