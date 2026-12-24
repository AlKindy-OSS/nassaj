/**
 * A server with one running Claude, for windows-redaction.test.mjs to kill:
 * `node windows-redaction.server.mjs <windows-claude-process.js> <sdk.mjs>`. Prints Claude's process number.
 */
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

const [processModule, sdk] = process.argv.slice(2).map((file) => pathToFileURL(file).href);
const { spawn } = childProcess;
childProcess.spawn = (...all) => {
  const child = spawn(...all);
  process.stdout.write(String(child.pid));
  return child;
};
syncBuiltinESMExports();

const { windowsClaudeRun } = await import(processModule);
const { query } = await import(sdk);
const claude = windowsClaudeRun();
const messages = query({ prompt: claude.prompt('[[case:server-killed]] go'), options: { settingSources: ['user'], env: process.env,
  permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, pathToClaudeCodeExecutable: process.env.CLAUDE_CLI_PATH,
  spawnClaudeCodeProcess: claude.spawn } });
for await (const { type } of messages) if (type === 'result') break;
