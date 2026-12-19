/**
 * ADR-268 S2: re-captures the OpenCode 2 fixtures from a real binary (no hand-written sample
 * may back a gen-2 parser or reader test). Re-run on every gen-2 pin bump:
 *
 *   systemd-run --user --scope -p MemoryMax=2G \
 *     node --import tsx <this file> <opencode binary> <scratch dir under /var/tmp> <out dir>
 *
 * Hermetic: HOME, XDG_* and TMPDIR point into the scratch dir, the model is a local fake
 * endpoint and the only MCP server is the local echo server. Paths are rewritten to
 * `/scratch` before writing, so no host path lands in the repo.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  CAPTURE_HERE, type Scratch, makeScratch, readProbe, runCaptureTurn, scrub, startCaptureServe, versionOf,
} from './capture-support.js';
import { type FakeStep, fakeProviderConfig, startFakeProvider } from './fake-openai-provider.js';

function inlineConfig(scratch: Scratch, providerUrl: string): string {
  return JSON.stringify({
    plugins: [scratch.probeDir], ...fakeProviderConfig(providerUrl), lsp: false, formatter: false,
    mcp: { servers: { echo: { type: 'local', command: [process.execPath, path.join(CAPTURE_HERE, 'echo-mcp-server.mjs')] } } },
    agents: { build: { permissions: [{ action: '*', resource: '*', effect: 'allow' }, { action: 'execute', resource: '*', effect: 'deny' }] } },
  });
}

const SCRIPT: FakeStep[] = [
  { tool: 'shell', args: { command: 'echo captured-output' } },
  { tool: 'read', args: { path: 'missing-file.txt' } },
  { tool: 'echo_echo', args: { text: 'hi' } },
  { tool: 'subagent', args: { agent: 'general', description: 'probe', prompt: 'subagent task' } },
  { for: 'subagent task', tool: 'shell', args: { command: 'echo from-subagent' } },
  { for: 'subagent task', text: 'subagent done' },
  { text: 'all done' },
];

/** Starts serve, forces the plugin load, runs one turn, stops serve; returns run stdout. */
async function captureTurn(binary: string, scratch: Scratch, providerUrl: string): Promise<{ events: string; location: string }> {
  const env: NodeJS.ProcessEnv = { ...scratch.env, OPENCODE_CONFIG_CONTENT: inlineConfig(scratch, providerUrl) };
  const serve = await startCaptureServe(binary, scratch, env);
  try {
    return { events: (await runCaptureTurn(binary, scratch, env, serve.url, 'capture turn')).stdout, location: serve.location };
  } finally {
    serve.stop();
  }
}

function writeFixtures(outDir: string, scratch: Scratch, captured: { events: string; location: string; version: string; tools: unknown }): void {
  const probe = readProbe(scratch);
  const pick = (kind: string) => probe.filter((entry) => entry.kind === kind);
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(outDir, name),
    typeof value === 'string' ? value : `${JSON.stringify(value, null, 1)}\n`);
  fs.mkdirSync(outDir, { recursive: true });
  write('version.txt', captured.version);
  write('location.json', JSON.parse(scrub(captured.location, scratch.root)));
  write('run-events.jsonl', scrub(captured.events, scratch.root));
  write('hook-inputs.json', probe.filter((entry) => ['before', 'after', 'shell'].includes(entry.kind)));
  write('context-last.json', pick('context').at(-1));
  write('agents.json', pick('agents')[0]?.agents);
  write('tool-ids.json', pick('tools')[0]?.tools);
  write('tool-catalog.json', captured.tools);
}

async function main(): Promise<void> {
  const [binary, scratchRoot, outDir] = process.argv.slice(2);
  if (!binary || !scratchRoot?.startsWith('/var/tmp/') || !outDir) throw new Error('usage: capture-fixtures <binary> </var/tmp/...> <out>');
  const scratch = makeScratch(scratchRoot);
  const provider = await startFakeProvider(SCRIPT);
  try {
    const version = await versionOf(binary, scratch.env);
    const turn = await captureTurn(binary, scratch, provider.url);
    const withTools = provider.requests.find((request) => Array.isArray(request.body?.tools));
    const tools = Object.fromEntries((withTools?.body.tools ?? []).map((tool: any) => [tool.function.name, tool.function.parameters]));
    writeFixtures(outDir, scratch, { ...turn, version, tools });
  } finally {
    await provider.close();
  }
}

await main();
