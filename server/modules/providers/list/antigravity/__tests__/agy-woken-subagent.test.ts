/** B-2165: which agents a message may wake: only those whose hooks are this run's. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';

import { agyCliHome, agyHooksFolder, createAgyPolicyFolder } from '@/services/permission-parity/agy-policy-files.js';

import { isCheckedAgyRecipient } from '../agy-woken-subagent.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-woken-'));
const run = createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 });
after(() => { run.remove(); fs.rmSync(home, { recursive: true, force: true }); });

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [ROOT, KID, PARENT] = [id(0), id(1), id(2)];
const recordFile = (parent: string, kid = KID) => path.join(agyCliHome(home), 'brain', parent, '.system_generated', 'subagents', `${kid}.json`);
function record(folders: string[] | string, parent = ROOT) {
  fs.mkdirSync(path.dirname(recordFile(parent)), { recursive: true });
  fs.writeFileSync(recordFile(parent), typeof folders === 'string' ? folders : JSON.stringify({ conversationId: KID, workspaceUris: folders.map((dir) => pathToFileURL(dir).href) }));
}
const woken = (recipient: unknown) => isCheckedAgyRecipient(home, ROOT, recipient);
const checked = () => woken(KID);
const hooksOf = (dir: string) => path.join(dir, '.agents', 'hooks.json');

test('the run\'s own conversation, and a sub-agent that has the hooks folder, whoever created it', async () => {
  assert.equal(await woken(ROOT), true);
  record(['/work', agyHooksFolder(home)]);
  assert.equal(await checked(), true);
  fs.rmSync(recordFile(ROOT));
  record([agyHooksFolder(home)], PARENT);
  assert.equal(await checked(), true, 'a sub-agent of a sub-agent');
});

test('no record, no hooks folder, a folder of an older run, an unreadable record and a strange id are refused', async () => {
  record([agyHooksFolder(home)], PARENT);
  for (const folders of [['/work'], [], [path.join(agyCliHome(home), 'nassaj-policy-1-0123abcd', 'hooks')], '{broken', '{}', '{"workspaceUris":[1]}']) {
    record(folders);
    assert.equal(await checked(), false, `${JSON.stringify(folders)}, although another record has it`);
  }
  fs.rmSync(recordFile(ROOT));
  fs.symlinkSync('/etc/hostname', recordFile(ROOT));
  assert.equal(await checked(), false, 'a link');
  fs.rmSync(recordFile(ROOT));
  for (const recipient of [id(9), 'parent', '../x', '', undefined, 5]) assert.equal(await woken(recipient), false, String(recipient));
});

test('agy\'s copy of the folder counts while it holds the same hooks', async () => {
  const copy = path.join(agyCliHome(home), 'worktrees', 'w', 'subagent-r-self-1-nassaj-policy-hooks');
  fs.rmSync(path.join(agyCliHome(home), 'brain'), { recursive: true, force: true });
  record([copy]);
  assert.equal(await checked(), false, 'the copy is gone');
  fs.cpSync(agyHooksFolder(home), copy, { recursive: true });
  assert.equal(await checked(), true);
  const later = createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 });
  assert.equal(await checked(), true, 'also at a later turn, whose hooks have other names');
  later.remove();
  const hooks = JSON.parse(fs.readFileSync(hooksOf(copy), 'utf8'));
  Object.values<any>(hooks)[0].enabled = false;
  fs.writeFileSync(hooksOf(copy), JSON.stringify(hooks));
  assert.equal(await checked(), false, 'changed');
  const elsewhere = path.join(home, 'project');
  fs.cpSync(agyHooksFolder(home), elsewhere, { recursive: true });
  record([elsewhere]);
  assert.equal(await checked(), false, 'a folder of another name');
});
