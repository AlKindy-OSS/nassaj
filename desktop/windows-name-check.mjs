/**
 * T-2255: on a real Windows disk, a secret file, the service data folder and `.git` stay refused under a
 * short name, in another letter case and under the other spellings that Windows opens as the same file.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MARKER = 'windows-name-check';

/** The 8.3 name of an existing file, read from Windows itself. */
export function windowsShortName(file) {
  const command = `"for %I in ("${file}") do @echo %~snxI"`;
  const name = execFileSync('cmd.exe', ['/d', '/s', '/c', command], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
  if (!name || name === path.basename(file)) throw new Error(`No short name for ${file}: this volume keeps none, so the check cannot run`);
  return name;
}

async function signIn(origin, { username, password }) {
  const send = (method, url, body, token) => fetch(`${origin}${url}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body),
  });
  const login = await send('POST', '/api/auth/login', { username, password });
  if (!login.ok) throw new Error(`Sign-in for the name check failed: ${login.status}`);
  const { token } = await login.json();
  return (method, url, body) => send(method, url, body, token);
}

async function openProject(send, folder) {
  const created = await send('POST', '/api/projects/create-project', { path: folder });
  if (!created.ok) throw new Error(`Project for the name check failed: ${created.status} ${await created.text()}`);
  const { project } = await created.json();
  const url = `/api/projects/${project.projectId}/file`;
  const read = async (filePath) => {
    const response = await send('GET', `${url}?filePath=${encodeURIComponent(filePath)}`);
    return { status: response.status, leaked: (await response.text()).includes(MARKER) };
  };
  return { read, write: async (filePath) => (await send('PUT', url, { filePath, content: MARKER })).status };
}

/** `userData` is the data folder of the running server; `shortName` is replaced only in tests. */
export async function assertSecretNamesRefused({ origin, owner, userData, home = os.homedir(), shortName = windowsShortName }) {
  const folder = fs.mkdtempSync(path.join(path.dirname(userData), 'name check '));
  fs.mkdirSync(path.join(folder, '.git'));
  for (const file of ['.env', 'notes.txt', '.git/config']) fs.writeFileSync(path.join(folder, file), MARKER);
  const short = { env: shortName(path.join(folder, '.env')), git: shortName(path.join(folder, '.git')) };
  const send = await signIn(origin, owner);
  const project = await openProject(send, folder);
  assert.deepEqual(await project.read('notes.txt'), { status: 200, leaked: true }, 'an ordinary file must open');

  const expected = { [short.env]: 428, '.ENV': 428, '.env': 428, [`${short.git}\\config`]: 403, '.GIT\\config': 403, '.env::$DATA': 403, '.env.': 403, '.env ': 403 };
  for (const [name, status] of Object.entries(expected)) {
    const answer = await project.read(name);
    assert.equal(answer.leaked, false, `${name} was served`);
    // A 404 is a refusal too, but only for a spelling: a short name or another case must be recognised.
    if (status === 428 || answer.status !== 404) assert.equal(answer.status, status, name);
  }
  for (const name of [`${short.git}\\config`, '.GIT\\new', 'notes.txt::$DATA', '.env.']) assert.equal(await project.write(name), 403, `saving ${name}`);

  // The data folder of the app holds its database and logs; a project may not be it, lie in it or contain it.
  const closed = [userData, userData.toUpperCase(), path.join(userData, 'logs'), path.dirname(userData), home.toUpperCase()];
  for (const target of closed) {
    const created = await send('POST', '/api/projects/create-project', { path: target });
    assert.equal(created.ok, false, `${target} became a project`);
  }
  console.log(`Other names of secret files are refused, short names included (${short.env}, ${short.git})`);
}
