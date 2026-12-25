/** The window around the real server (P1 to P4 of ADR-276 D9). The test starts and restarts the server in the place of the launcher. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { installComponents } from '../../component.cjs';
import { packagedRuntime, startHost } from '../../host.cjs';

import { prepareAccount } from './account.mjs';
import { answerFileDialog, getClipboard, setClipboard } from './desktop.mjs';
import { startFakeModel } from './fake-model.mjs';
import { assertGrew, chat, chooseModel, closeNotices, composer, isSignedIn, openTerminal, pasteWithControlV, signIn, watchErrors, watchSockets } from './pages.mjs';
import { until } from './session.mjs';

/** The status of a request that names this Host. */
const statusWithHost = (origin, host) => new Promise((resolve, reject) => {
  http.get(`${origin}/health`, { headers: { Host: host } }, (response) => { response.resume(); resolve(response.statusCode); }).once('error', reject);
});

export async function checkServer({ check, folder, secrets, session, restart }) {
  const resources = path.join(folder, 'resources');
  const credentials = { username: 'localtest', password: randomBytes(24).toString('base64url') };
  secrets.push(credentials.password);
  const project = path.join(os.homedir(), 'proof مشروع');
  const userData = path.join(process.env.APPDATA, 'Nassaj');
  fs.mkdirSync(project, { recursive: true });
  await installComponents(path.join(resources, 'runtime'), { fetch });
  const model = await startFakeModel();
  const start = (more) => startHost({ runtime: packagedRuntime(resources), userData, ...more });
  let host = await start({ owner: credentials });
  await prepareAccount({ origin: host.origin, credentials, project, model });
  const open = async () => {
    session().launcher.send({ type: 'open', port: Number(new URL(host.origin).port) });
    return session().program.page(host.origin);
  };
  let page = await open();
  let answers = 0;
  const ask = async () => {
    answers += 1;
    const seen = await chat(page, `سؤال ${answers}`, answers);
    assertGrew(seen);
    return seen.join(' ');
  };

  await check('server: page and chat', async () => {
    await signIn(page, credentials);
    const { errors } = watchErrors(page);
    await page.reload();
    assert.ok(await isSignedIn(page), 'signed out by a reload');
    await closeNotices(page);
    await chooseModel(page);
    const grown = await ask();
    assert.deepEqual(errors, []);
    return `signed in, chat page without errors, answer ${grown}`;
  });
  await check('server: signed in after a power cut', async () => {
    const { origin } = host;
    await restart(); // Ends the server as well.
    host = await start();
    assert.equal(host.origin, origin, 'another port');
    page = await open();
    assert.ok(await isSignedIn(page), 'asks for the password');
    return `every process ended by force; signed in again at ${origin}`;
  });
  await check('server: connection survives a restart', async () => {
    const stranger = await statusWithHost(host.origin, `localhost:${new URL(host.origin).port}`);
    assert.ok(stranger >= 400, `another Host got ${stranger}`);
    await closeNotices(page);
    const sockets = watchSockets(page);
    await page.reload();
    await closeNotices(page);
    await until('the socket', () => sockets.some(({ path: name, open: isOpen }) => name === '/ws' && isOpen));
    await chooseModel(page).catch(() => {}); // Kept from before in most cases.
    const before = await ask();
    const count = sockets.length;
    await host.stop();
    host = await start();
    session().launcher.send({ type: 'open', port: Number(new URL(host.origin).port) });
    await until('a new socket', () => sockets.slice(count).some(({ path: name, open: isOpen, frames }) => name === '/ws' && isOpen && frames), 120_000);
    return `Host check ${stranger}; answer ${before}; the same page connected again after a restart, answer ${await ask()}`;
  });
  await check('server: Arabic, attachment, terminal', async () => {
    await page.goto(new URL('/', page.url()).href);
    await composer(page).waitFor();
    await closeNotices(page);
    const sentence = 'السلام عليكم، هذه تجربة كتابة ١٢٣';
    await composer(page).click();
    await page.keyboard.type(sentence, { delay: 15 });
    assert.equal(await composer(page).inputValue(), sentence);
    await composer(page).fill('');
    const file = path.join(project, 'مرفق.txt');
    fs.writeFileSync(file, 'proof');
    await page.getByRole('button', { name: /إرفاق ملفات|Attach/ }).first().click({ noWaitAfter: true });
    await answerFileDialog(session().program.pid, file);
    await page.getByText('مرفق.txt').first().waitFor({ timeout: 15_000 });
    const { terminal, expect } = await openTerminal(page);
    await terminal.click();
    await page.keyboard.type('cd C:\\Windows; dir win.ini', { delay: 20 });
    await page.keyboard.press('Enter');
    await expect(/win\.ini[\s\S]*PS C:\\Windows>/);
    await setClipboard('echo "pasted-$(40+2)"');
    await page.keyboard.press('Shift+Insert');
    await expect(/echo "pasted/);
    await page.keyboard.press('Enter');
    await expect(/pasted-42/);
    const { x, y } = await page.locator('.xterm-rows > div', { hasText: /^pasted-42/ }).first().boundingBox();
    await page.mouse.dblclick(x + 10, y + 5);
    await page.keyboard.press('Control+c');
    await until('the copied text', async () => /^pasted|^42/.test(await getClipboard()), 10_000);
    return 'typed Arabic, attached a file with an Arabic name, typed, pasted and copied in the terminal';
  });
  // Through the paste event (S12b): the window lets no page read the clipboard.
  await check('server: Ctrl+V in the terminal', async () => {
    await setClipboard('echo control-v');
    assert.ok(!await pasteWithControlV(page), 'the page says that it could not paste');
    return 'Ctrl+V pastes';
  });
  await host.stop();
  model.close();
}
