/**
 * ADR-268 S3: captures the gen-2 event shapes the S3 parser reads, from a real binary. Re-run on
 * every gen-2 pin bump, like capture-fixtures.ts:
 *
 *   systemd-run --user --scope -p MemoryMax=2G \
 *     node --import tsx <this file> <opencode binary> <scratch dir under /var/tmp> <out dir>
 *
 * Scenarios (one scratch tree and one Nassaj-style `serve` each, fake local model):
 *  - reply: reasoning, then a text streamed in three deltas (is it one event per part?);
 *  - provider-500 / provider-401: the model endpoint fails every request (retry events, the
 *    final error, stderr, exit code, how many requests and how long);
 *  - attachment: `--file` with a marker text; what the context hook and the model receive;
 *  - denied-shell: an L1 `shell` deny (the tool part and stderr);
 *  - bad-argv: an unknown `run` flag (stderr and exit code);
 *  - lsp: with `lsp: false`, whether anything language-server-like was installed.
 * Host paths, the server password and the fake endpoint's port are rewritten before writing.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  type Captured, type Scratch, makeScratch, readProbe, runCaptureTurn, scrub, startCaptureServe,
} from './capture-support.js';
import { type FakeProvider, type FakeStep, fakeProviderConfig, startFakeProvider } from './fake-openai-provider.js';

const ATTACHMENT_MARKER = 'ATTACHED-MARKER-7f3a';

type Scenario = {
  name: string;
  script: FakeStep[];
  extraArgs?: (scratch: Scratch) => string[];
  permissions?: object[];
  setup?: (scratch: Scratch) => void;
  timeoutMs?: number;
};

const SCENARIOS: Scenario[] = [
  { name: 'reply', script: [{ reasoning: 'weighing the options', text: 'whole reply text', split: true }] },
  { name: 'provider-500', script: [{ status: 500 }], timeoutMs: 240_000 },
  { name: 'provider-401', script: [{ status: 401 }], timeoutMs: 240_000 },
  {
    name: 'attachment',
    setup: (scratch) => {
      fs.writeFileSync(path.join(scratch.work, 'notes.txt'), `first line\n${ATTACHMENT_MARKER}\n`);
      fs.writeFileSync(path.join(scratch.work, 'a.ts'), 'export const a: number = 1;\n');
    },
    extraArgs: (scratch) => ['--file', path.join(scratch.work, 'notes.txt')],
    script: [{ tool: 'edit', args: { path: 'a.ts', oldString: '= 1', newString: '= 2' } }, { text: 'seen' }],
  },
  {
    name: 'denied-shell',
    permissions: [{ action: 'shell', resource: '*', effect: 'deny' }],
    script: [{ tool: 'shell', args: { command: 'echo should-not-run' } }, { text: 'ok' }],
  },
  { name: 'bad-argv', extraArgs: () => ['--no-such-flag'], script: [{ text: 'never' }] },
];

function inlineConfig(scratch: Scratch, providerUrl: string, permissions: object[] = []): string {
  return JSON.stringify({
    plugins: [scratch.probeDir], ...fakeProviderConfig(providerUrl), lsp: false, formatter: false,
    agents: { build: { permissions: [{ action: '*', resource: '*', effect: 'allow' }, { action: 'execute', resource: '*', effect: 'deny' },
      ...permissions] } },
  });
}

const parseLines = (text: string) => text.split('\n').filter((line) => line.trim()).map((line) => {
  try { return JSON.parse(line); } catch { return { unparsed: line }; }
});

/** Every file name under `dir` (relative), up to `depth` levels. */
function listTree(dir: string, depth = 4, prefix = ''): string[] {
  if (depth < 0 || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(prefix, entry.name);
    return entry.isDirectory() ? [`${rel}/`, ...listTree(path.join(dir, entry.name), depth - 1, rel)] : [rel];
  });
}

async function runScenario(binary: string, root: string, provider: FakeProvider, scenario: Scenario) {
  const scratch = makeScratch(path.join(root, scenario.name));
  scenario.setup?.(scratch);
  provider.setScript(scenario.script);
  const firstRequest = provider.requests.length;
  const env: NodeJS.ProcessEnv = { ...scratch.env, OPENCODE_CONFIG_CONTENT: inlineConfig(scratch, provider.url, scenario.permissions) };
  const serve = await startCaptureServe(binary, scratch, env);
  const started = Date.now();
  let turn: Captured;
  try {
    turn = await runCaptureTurn(binary, scratch, env, serve.url, 'capture turn', scenario.extraArgs?.(scratch) ?? [], scenario.timeoutMs);
  } finally {
    serve.stop();
  }
  const requests = provider.requests.slice(firstRequest).filter((request) => Array.isArray(request.body?.tools));
  const record = {
    code: turn.code,
    seconds: Math.round((Date.now() - started) / 1000),
    modelRequests: requests.length,
    events: parseLines(turn.stdout),
    stderr: turn.stderr,
    ...(scenario.name === 'attachment' ? {
      context: readProbe(scratch).filter((entry) => entry.kind === 'context').at(0)?.messages,
      firstModelUserMessage: requests[0]?.body.messages.find((message: { role?: string }) => message.role === 'user'),
    } : {}),
  };
  return { scratch, password: env.OPENCODE_SERVER_PASSWORD as string, record };
}

function lspRecord(scratches: Scratch[]) {
  const installed = scratches.flatMap((scratch) => [
    ...listTree(path.join(scratch.home, '.cache')), ...listTree(path.join(scratch.home, '.local/share')),
  ].filter((name) => /lsp|language-server|typescript|pyright|gopls|rust-analyzer|node_modules/iu.test(name)));
  return { config: { lsp: false }, editedFile: 'a.ts', languageServerFiles: installed };
}

async function main(): Promise<void> {
  const [binary, scratchRoot, outDir] = process.argv.slice(2);
  if (!binary || !scratchRoot?.startsWith('/var/tmp/') || !outDir) throw new Error('usage: capture-s3-fixtures <binary> </var/tmp/...> <out>');
  const provider = await startFakeProvider();
  const port = new URL(provider.url).port;
  fs.mkdirSync(outDir, { recursive: true });
  const scratches: Scratch[] = [];
  try {
    for (const scenario of SCENARIOS) {
      const { scratch, password, record } = await runScenario(binary, scratchRoot, provider, scenario);
      scratches.push(scratch);
      const text = scrub(JSON.stringify(record, null, 1), scratch.root).split(password).join('<password>')
        .split(`127.0.0.1:${port}`).join('fake-provider');
      fs.writeFileSync(path.join(outDir, `${scenario.name}.json`), `${text}\n`);
    }
    fs.writeFileSync(path.join(outDir, 'lsp.json'), `${JSON.stringify(lspRecord(scratches), null, 1)}\n`);
  } finally {
    await provider.close();
  }
}

await main();
