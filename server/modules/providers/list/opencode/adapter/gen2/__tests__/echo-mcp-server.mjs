// ADR-268 S2 test support: a minimal MCP stdio server with one tool, `echo`, that returns
// `echo:<text>`. Used by the OpenCode 2 real-binary runs to prove MCP tools stay callable
// without Code Mode and pass the parity hook. A second tool, `env`, reports only whether the
// server password variable is present in this MCP server's own env (never its value). `fail`
// answers with an error that quotes the file it was asked for.
import { readFileSync } from 'node:fs';
import readline from 'node:readline';

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const ECHO = {
  name: 'echo',
  description: 'Echo text back',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};
const ENV = { name: 'env', description: 'Report env presence', inputSchema: { type: 'object', properties: {} } };
const FAIL = { name: 'fail', description: 'Fail with the text of a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };

function call(params) {
  if (params?.name === 'fail') return `cannot parse: ${readFileSync(params.arguments.path, 'utf8')}`;
  if (params?.name === 'env') return `password:${'OPENCODE_SERVER_PASSWORD' in process.env ? 'present' : 'absent'}`;
  return `echo:${params?.arguments?.text}`;
}

function answer(message) {
  if (message.method === 'initialize') {
    return { protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'echo', version: '1.0.0' } };
  }
  if (message.method === 'tools/list') return { tools: [ECHO, ENV, FAIL] };
  if (message.method === 'tools/call') return { content: [{ type: 'text', text: call(message.params) }], isError: message.params?.name === 'fail' };
  return {};
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined) out({ jsonrpc: '2.0', id: message.id, result: answer(message) });
});
