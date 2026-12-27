/**
 * A server with one running OpenCode, for windows-opencode.test.mjs to kill:
 * Forked with <root> <home> <project>. Report only spawn identity over IPC, never credentials or arguments.
 */
import { MODEL, startServer } from './windows-opencode.support.mjs';

const [root, home, cwd] = process.argv.slice(2);
const inline = process.env.OPENCODE_CONFIG_CONTENT;
const { processes, spawnOpenCode } = await startServer({ folder: process.env.NASSAJ_TEST_SERVER, root, home });
process.env.OPENCODE_CONFIG_CONTENT = inline;
const push = processes.push.bind(processes);
processes.push = (entry) => {
  const command = entry.args?.[0];
  if (['run', 'serve'].includes(command)) {
    process.send({ command, pid: entry.child.pid, cwd: entry.cwd, file: entry.file });
  }
  return push(entry);
};
await spawnOpenCode('[[case:server-killed]] go', { cwd, model: MODEL, permissionMode: 'bypassPermissions' },
  { userId: 1, setSessionId() {}, send() {} });
