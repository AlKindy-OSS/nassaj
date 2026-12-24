/**
 * A server with one running OpenCode, for windows-opencode.test.mjs to kill:
 * `node windows-opencode.server.mjs <root> <home> <project>`. Prints the process number of each OpenCode it starts.
 */
import { MODEL, startServer } from './windows-opencode.support.mjs';

const [root, home, cwd] = process.argv.slice(2);
const inline = process.env.OPENCODE_CONFIG_CONTENT;
const { processes, spawnOpenCode } = await startServer({ folder: process.env.NASSAJ_TEST_SERVER, root, home });
process.env.OPENCODE_CONFIG_CONTENT = inline;
const push = processes.push.bind(processes);
processes.push = (entry) => {
  if (['run', 'serve'].includes(entry.args?.[0])) process.stdout.write(`opencode ${entry.child.pid}\n`);
  return push(entry);
};
await spawnOpenCode('[[case:server-killed]] go', { cwd, model: MODEL, permissionMode: 'bypassPermissions' },
  { userId: 1, setSessionId() {}, send() {} });
