/**
 * One chat turn of the server's own Codex code against a model on this computer:
 *
 *   node codex-turn.mjs <dist-server/server> <root>        CODEX_PATH names the Codex to run
 *
 * Prints the frames of the chat, one JSON per line. No account; everything is written below `root`.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ANSWER = 'the fake model answered';
const [server, root] = process.argv.slice(2).map((name) => path.resolve(name));
const [home, cwd] = ['home', 'project'].map((name) => path.join(root, name));
const load = (file) => import(pathToFileURL(path.join(server, file)).href);

/** OpenAI's Responses protocol with one fixed answer. */
async function startModel() {
  const listener = http.createServer((request, response) => {
    request.resume();
    if (!request.url.endsWith('/responses')) return void response.writeHead(404).end();
    const item = { type: 'message', id: 'm-1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: ANSWER, annotations: [] }] };
    const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [type, data] of [['response.created', { response: { id: 'r-1' } }], ['response.output_item.added', { output_index: 0, item }],
      ['response.output_item.done', { output_index: 0, item }], ['response.completed', { response: { id: 'r-1', usage } }]]) {
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    }
    response.end();
  });
  await new Promise((resolve) => { listener.listen(0, '127.0.0.1', resolve); });
  return listener.address().port;
}

function writeSettings(port) {
  const folder = path.join(home, '.nassaj-users', '1', '.codex');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(folder, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'example-key' }));
  fs.writeFileSync(path.join(folder, 'config.toml'), ['model = "gpt-5.5"', 'model_provider = "fixture"', '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "fixture"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"',
    'requires_openai_auth = false', 'supports_websockets = false', ''].join('\n'));
}

Object.assign(process.env, { HOME: home, USERPROFILE: home, NASSAJ_HARNESS_DATA_HOME: root, WORKSPACES_ROOT: root, DATABASE_PATH: path.join(root, 'auth.db') });
writeSettings(await startModel());
const database = await load('modules/database/index.js');
await database.initializeDatabase();
if (!database.userDb.getUserById(1)) database.userDb.createUser('member-1', 'hash', 'user');
const { queryCodex } = await load('openai-codex.js');
const socket = { userId: 1, ws: { readyState: 1 }, setSessionId() {}, send(frame) { console.log(JSON.stringify(frame)); } };
await queryCodex('hello', { cwd, permissionMode: 'bypassPermissions' }, socket);
process.exit(0);
