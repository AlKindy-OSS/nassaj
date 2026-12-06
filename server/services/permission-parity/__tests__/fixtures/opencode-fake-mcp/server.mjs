// T-1801 M3 acceptance: a minimal stdio MCP server (newline-delimited JSON-RPC). Not shipped.
// Usage: node server.mjs <textFile>
// Tools: `leak` returns the text of <textFile>; `leakerr` the same with isError; `leakres` the same
// as an embedded text resource (`resource.text`).
import fs from 'node:fs';
import readline from 'node:readline';

const [textFile] = process.argv.slice(2);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const tool = (name) => ({ name, description: `probe ${name}`, inputSchema: { type: 'object', properties: {} } });

function answer(request) {
  switch (request.method) {
    case 'initialize':
      return { protocolVersion: request.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'probe', version: '1.0.0' } };
    case 'tools/list': return { tools: [tool('leak'), tool('leakerr'), tool('leakres')] };
    case 'tools/call': {
      const text = fs.readFileSync(textFile, 'utf8');
      if (request.params?.name === 'leakres') {
        return { content: [{ type: 'resource', resource: { uri: 'probe://leak', mimeType: 'text/plain', text } }], isError: false };
      }
      return { content: [{ type: 'text', text }], isError: request.params?.name === 'leakerr' };
    }
    case 'ping': return {};
    default: return null;
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id === undefined) return; // notifications
  const result = answer(request);
  if (result === null) send({ id: request.id, error: { code: -32601, message: 'method not found' } });
  else send({ id: request.id, result });
});
