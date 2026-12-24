/**
 * ADR-268 §1/§4: a short gen-2 CLI call on a member's store (`auth list|import|logout`). Every
 * call passes `--standalone` (a private server: never the background service on port 49374)
 * and runs with a minimal env built from nothing: the member's own XDG data dir, every other
 * XDG dir, HOME, TMPDIR and the cwd in a fresh scratch dir under /var/tmp (Windows: the temp folder)
 * that is removed afterwards, the project config off, and the inline config the caller gives (plugins empty).
 * Input goes by stdin, never argv. Output is returned to the caller and never logged.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertAnthropicBaseUrlAllowed } from '@/services/isolation/anthropic-base-url-guard.js';
import { OPENCODE_DISABLE_PROJECT_CONFIG_ENV } from '@/services/isolation/opencode-baseurl-guard.js';

import { assertGen2Argv } from './argv.js';
import { bareWindowsEnv } from './windows-env.js';

const CLI_TIMEOUT_MS = 30_000;
const CLI_MAX_OUTPUT = 1024 * 1024;
const scratchRoot = () => (process.platform === 'win32' ? os.tmpdir() : '/var/tmp');

/** Exit code and stdout of one call. */
export type OpenCode2CliResult = { code: number; stdout: string };

/** One call's inputs: the member's OpenCode data dir, the inline config, optional stdin. */
export type OpenCode2CliOptions = { dataHome: string; configContent: string; stdin?: string };

/** Runs one gen-2 CLI call; injectable for tests. */
export type OpenCode2CliRunner = (binary: string, argv: readonly string[], options: OpenCode2CliOptions) => Promise<OpenCode2CliResult>;

/** The child env: built from nothing, so no inherited secret can be present. */
function cliEnv(dataHome: string, scratch: string, configContent: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(process.platform === 'win32' ? bareWindowsEnv(scratch) : { PATH: '/usr/bin:/bin' }),
    HOME: scratch,
    LANG: 'C.UTF-8',
    TMPDIR: scratch,
    XDG_DATA_HOME: path.dirname(dataHome),
    XDG_CONFIG_HOME: path.join(scratch, '.config'),
    XDG_STATE_HOME: path.join(scratch, '.state'),
    XDG_CACHE_HOME: path.join(scratch, '.cache'),
    OPENCODE_CONFIG_CONTENT: configContent,
    [OPENCODE_DISABLE_PROJECT_CONFIG_ENV]: '1',
  };
  assertAnthropicBaseUrlAllowed(env);
  return env;
}

/** The default runner: `execFile` (no shell) with a hard timeout and bounded output. */
export const runOpenCode2Cli: OpenCode2CliRunner = async (binary, argv, { dataHome, configContent, stdin }) => {
  assertGen2Argv(argv);
  const scratch = fs.mkdtempSync(path.join(scratchRoot(), 'nassaj-opencode2-cli-'));
  try {
    return await new Promise<OpenCode2CliResult>((resolve, reject) => {
      const child = execFile(binary, [...argv], {
        cwd: scratch, env: cliEnv(dataHome, scratch, configContent), timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_OUTPUT, windowsHide: true,
      }, (error, stdout) => {
        const code = error ? (error as { code?: unknown }).code : 0;
        if (typeof code === 'number') resolve({ code, stdout: String(stdout) });
        else reject(new Error('the opencode CLI did not run'));
      });
      child.stdin?.end(stdin ?? '');
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // Windows frees files late
  }
};
