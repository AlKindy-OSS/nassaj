/** T-2255: the name check itself: it accepts a server that refuses every name and catches one that does not. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertSecretNamesRefused } from './windows-name-check.mjs';

const SHORT = { '.env': 'ENV~1', '.git': 'GIT~1' };
const HOME = '/srv/Someone';

/** What a correct server answers for one requested name. */
function answerFor(name) {
  if (name === 'notes.txt') return 200;
  if (['.env', '.ENV', 'ENV~1'].includes(name)) return 428;
  return 403;
}

function startServer(t, answers = {}) {
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const url = new URL(request.url, 'http://127.0.0.1');
    const reply = (status, value) => { response.writeHead(status); response.end(JSON.stringify(value)); };
    if (url.pathname === '/api/auth/login') return reply(200, { token: 'fixture' });
    if (url.pathname.endsWith('/create-project')) {
      const allowed = path.basename(body.path).startsWith('name check ') || answers.projects?.(body.path);
      return allowed ? reply(200, { project: { projectId: 'p' } }) : reply(403, {});
    }
    const name = url.searchParams.get('filePath') ?? body.filePath;
    const status = answers[`${request.method} ${name}`] ?? answerFor(name);
    return reply(status, status === 200 ? { content: 'windows-name-check' } : {});
  });
  t.after(() => server.close());
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });
}

async function check(t, answers) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'name-check-'));
  const userData = path.join(parent, 'data');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const origin = await startServer(t, answers);
  return assertSecretNamesRefused({ origin, owner: { username: 'u', password: 'p' }, userData, home: HOME, shortName: (file) => SHORT[path.basename(file)] });
}

test('a server that refuses every name passes', (t) => check(t));

for (const [what, answers] of Object.entries({
  'a secret served by its short name': { 'GET ENV~1': 200 },
  'a secret not recognised in another case': { 'GET .ENV': 404 },
  'a secret served as a stream': { 'GET .env::$DATA': 200 },
  'a save into the Git folder by its short name': { 'PUT GIT~1\\config': 200 },
  'the data folder accepted as a project': { projects: (folder) => path.basename(folder) === 'data' },
  'the log folder accepted as a project': { projects: (folder) => path.basename(folder) === 'logs' },
  'the home folder accepted as a project': { projects: (folder) => folder === HOME.toUpperCase() },
})) test(`${what} fails the check`, (t) => assert.rejects(check(t, answers), assert.AssertionError));
