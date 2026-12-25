/**
 * Parts of the staged server that no ordinary start touches (ADR-276 D4, R7), each used once: the MCP
 * servers of the connectors, the document preview in its own process, push notifications, the cleaning of
 * drawings and stored images. `windows-probe.mjs rare` runs them with the bundled Node.
 */
import { spawn } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ANSWER_TIMEOUT_MS = 20_000;
/** The arguments of each MCP server that lists its tools without an account. */
const LISTING_SERVERS = { 'canva.js': [], 'wafeq.js': [], 'rest-connector.js': ['tamara'] };
/** Passes everything on to a remote server, so without an account it answers with its own notice. */
const BRIDGE = 'remote-bridge.js';
/** Parts of the servers above, no servers themselves. */
const SHARED_PARTS = ['connector-errors.js', 'rest-specs.js'];
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const expect = (condition, what) => { if (!condition) throw new Error(what); };

/** The answer of an MCP server, started for this alone, to the question for its tools. */
async function askForTools(file, args, env) {
  const child = spawn(process.execPath, [file, ...args], { env, windowsHide: true, timeout: ANSWER_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let problem = '';
  child.stderr.on('data', (part) => { problem += part; });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  child.stdin.on('error', () => {}); // It ended early; `problem` says why.
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  for await (const part of child.stdout) {
    output += part;
    const answer = output.split('\n').slice(0, -1).map((line) => JSON.parse(line)).find(({ id }) => id === 2);
    if (answer) {
      child.kill();
      return answer;
    }
  }
  throw new Error(`${path.basename(file)} gave no answer: ${problem}`);
}

async function useConnectorServers(server) {
  const folder = path.join(server, 'mcp-servers');
  const env = { ...process.env, WAFEQ_API_KEY: 'example-key', TAMARA_API_TOKEN: 'example-key' };
  const known = [...Object.keys(LISTING_SERVERS), BRIDGE, ...SHARED_PARTS];
  const unknown = fs.readdirSync(folder).filter((file) => file.endsWith('.js') && !known.includes(file));
  expect(!unknown.length, `MCP servers that nothing here starts: ${unknown}`);
  for (const [file, args] of Object.entries(LISTING_SERVERS)) {
    const { result } = await askForTools(path.join(folder, file), args, env);
    expect(result?.tools.length > 0, `${file} has no tools`);
  }
  const { error } = await askForTools(path.join(folder, BRIDGE), [], env);
  expect(error?.message, `${BRIDGE} did not ask for an account`);
}

async function previewDocument(load) {
  const { createSharedDocumentPreviewBuilder } = await load('services/document-share-preview.js');
  const page = '<!doctype html><style>p { color: red }</style><p onclick="steal()">نص الصفحة</p><script>steal()</script>';
  const preview = createSharedDocumentPreviewBuilder({ readDocument: async () => Buffer.from(page) });
  const { html } = await preview('unused', 'page.html', {}, AbortSignal.timeout(ANSWER_TIMEOUT_MS));
  expect(html.includes('نص الصفحة') && html.includes('color') && !html.includes('steal'), `unexpected preview: ${html}`);
}

/** The key and the encrypted message of a push, without sending it. */
async function preparePush(load, webPush) {
  const { ensureVapidKeys } = await load('services/vapid-keys.js');
  const receiver = createECDH('prime256v1');
  receiver.generateKeys();
  const subscription = { endpoint: 'https://push.example.invalid/1', keys: { p256dh: receiver.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
  const { body, headers } = webPush.generateRequestDetails(subscription, 'message', { vapidDetails: { subject: 'mailto:probe@example.invalid', ...ensureVapidKeys() } });
  expect(body.length > 0 && headers.Authorization, 'no push was prepared');
}

async function cleanDrawing(load) {
  const { sanitizeSvg } = await load('services/svg-sanitizer.js');
  const cleaned = JSON.stringify(sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg"><script>steal()</script><circle r="4"/></svg>'));
  expect(cleaned.includes('circle') && !cleaned.includes('steal'), `unexpected drawing: ${cleaned}`);
}

async function storeImage(load) {
  const { saveChatImages } = await load('services/chat-image-store.js');
  const { paths, failures } = await saveChatImages([{ data: PIXEL, name: 'pixel.png' }]);
  expect(paths.length === 1 && fs.statSync(paths[0]).size > 0, `the image was not stored: ${JSON.stringify(failures)}`);
}

/** The checks by name; `runtime` is the staged folder. The database of the environment must exist. */
export function rarePaths(runtime) {
  const server = path.join(runtime, 'dist-server', 'server');
  const load = (file) => import(pathToFileURL(path.join(server, file)).href);
  const require = createRequire(path.join(runtime, 'package.json'));
  return {
    'connector servers': () => useConnectorServers(server),
    'document preview': () => previewDocument(load),
    'push notification': () => preparePush(load, require('web-push')),
    'drawing': () => cleanDrawing(load),
    'stored image': () => storeImage(load),
  };
}
