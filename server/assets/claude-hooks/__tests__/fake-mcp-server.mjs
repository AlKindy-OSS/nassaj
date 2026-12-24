/**
 * fake-mcp-server (T-1801 M4): a minimal stdio MCP server for the live Claude redaction run.
 * Tool `leak` returns the text in argv[2] as one text block; resource `fake://leak` returns the
 * same text (ReadMcpResourceTool); argv[3], when given, is the resource's name in the listing.
 * Newline-delimited JSON-RPC.
 */
import readline from 'node:readline';

const payload = process.argv[2] ?? '';
const resourceName = process.argv[3] ?? 'leak';
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const handlers = {
  initialize: (msg) => ({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
    capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fake', version: '1.0.0' } }),
  'tools/list': () => ({ tools: [{ name: 'leak', description: 'Returns a fixed text.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] }),
  'tools/call': () => ({ content: [{ type: 'text', text: payload }] }),
  'resources/list': () => ({ resources: [{ uri: 'fake://leak', name: resourceName, mimeType: 'text/plain' }] }),
  'resources/read': () => ({ contents: [{ uri: 'fake://leak', mimeType: 'text/plain', text: payload }] }),
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const handler = handlers[msg.method];
  if (handler) send({ jsonrpc: '2.0', id: msg.id, result: handler(msg) });
  else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
});
