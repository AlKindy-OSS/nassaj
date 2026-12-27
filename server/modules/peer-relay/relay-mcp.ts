/**
 * ADR-280 §3/§4 — the MCP server `nassaj_relay`: the session tools and, since ADR-281, the reminder
 * tools, on nassaj's own `127.0.0.1`
 * listener with a random port. It is never mounted on the public app, so no tunnel or proxy
 * reaches it, and it opens no other nassaj API.
 *
 * Each request is on its own (no MCP session): exact Host, no Origin, a live run's token,
 * that token's rate limit and a bounded body come before any parsing.
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { auditLogDb } from '@/modules/database/index.js';
import { REMINDER_INSTRUCTIONS, REMINDER_TOOLS } from '@/modules/reminders/index.js';

import { admitRelayRunToken, redeemRelayEnrolment, type RelayRunGrant } from './relay-run-token.js';
import {
  listSessions, RELAY_LIST_TOOL, RELAY_SEND_TOOL, reminderTool, sendMessage, type RelayToolResult,
} from './relay-tools.service.js';

export const RELAY_MCP_PATH = '/mcp';
/** Where a harness process exchanges its one-time enrolment secret for its token. */
export const RELAY_ENROL_PATH = '/enrol';
/** Room for an 8 KB message with every character escaped, and nothing near a flood. */
export const RELAY_MCP_BODY_MAX_BYTES = 256 * 1024;

const TOOLS = [
  {
    name: RELAY_LIST_TOOL,
    description: 'List the other nassaj sessions your user can see, on any harness: address, title, project, who started '
      + 'it and its state. Long lists continue with the cursor the last line gives.',
    inputSchema: { type: 'object' as const, additionalProperties: false,
      properties: { cursor: { type: 'string', description: 'Continue a list from this cursor.' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: RELAY_SEND_TOOL,
    description: 'Send a text message to another nassaj session. nassaj adds who it is from. The result says whether the message '
      + `was queued, held or refused; send it once. Use ${RELAY_LIST_TOOL} to find the address.`,
    inputSchema: { type: 'object' as const, additionalProperties: false, required: ['to', 'message'],
      properties: {
        to: { type: 'string', description: 'The session address, for example "nassaj:<id>", or its exact title.' },
        message: { type: 'string', description: 'Plain text, at most 8 KB.' },
        summary: { type: 'string', description: 'A few words for the people watching.' },
      } },
  },
  ...REMINDER_TOOLS,
];

/** The reminder tools, and every tool a harness that reaches the relay over HTTP gets. */
export const REMINDER_TOOL_NAMES: readonly string[] = REMINDER_TOOLS.map(({ name }) => name);
export const RELAY_TOOL_NAMES: readonly string[] = TOOLS.map(({ name }) => name);

const HANDLERS: Record<string, (grant: RelayRunGrant, input: Record<string, unknown>) => RelayToolResult> = {
  [RELAY_LIST_TOOL]: listSessions,
  [RELAY_SEND_TOOL]: sendMessage,
  ...Object.fromEntries(REMINDER_TOOL_NAMES.map((name) => [name, reminderTool(name)])),
};

function logFailure(stage: string, error: unknown): void {
  console.error(JSON.stringify({ level: 'error', msg: 'relay_mcp_failed', component: 'peer-relay', stage,
    error: error instanceof Error ? error.name : 'unknown' }));
}

/** One tool call for the run behind the token. Never throws; a fault is a refusal the model can read. */
async function callTool(grant: RelayRunGrant, name: string, input: Record<string, unknown>, meta: unknown) {
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
  let result: RelayToolResult = { text: 'refused: unknown tool', isError: true };
  try {
    await grant.beforeCall?.();
    const memberTool = grant.memberTools?.find(({ definition }) => definition.name === name);
    if (memberTool) return await memberTool.call(grant.run, input, meta);
    if (handler) result = handler(grant, input);
  } catch (error) {
    logFailure(name, error);
    result = { text: 'relay unavailable: try again later', isError: true };
  }
  return { content: [{ type: 'text' as const, text: result.text }], isError: result.isError };
}

/** Which of the tools a run gets, and what its model is told beside them. */
export type RelayToolSubset = { readonly toolNames: readonly string[]; readonly instructions: string };

const ALL_TOOLS: RelayToolSubset = { toolNames: RELAY_TOOL_NAMES, instructions: REMINDER_INSTRUCTIONS };

/** The relay's MCP server for one run, not connected yet; a tool outside its subset is unknown to it. */
export function relayMcpServer(grant: RelayRunGrant, subset: RelayToolSubset = ALL_TOOLS): Server {
  const { toolNames, instructions } = subset;
  const server = new Server({ name: 'nassaj_relay', version: '1.0.0' }, { capabilities: { tools: {} }, instructions });
  const tools = [
    ...TOOLS.filter(({ name }) => toolNames.includes(name)),
    ...(subset === ALL_TOOLS ? grant.memberTools?.map(({ definition }) => definition) ?? [] : []),
  ];
  server.setRequestHandler(ListToolsRequestSchema, () => {
    grant.onReady?.();
    return { tools };
  });
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => callTool(grant, tools.some(({ name }) => name === params.name) ? params.name : '',
    params.arguments ?? {}, params._meta));
  return server;
}

function refuse(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close', ...headers }).end('{"error":"refused"}');
}

/** The request body, or null when it is larger than the cap (nothing beyond the cap is kept). */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += (chunk as Buffer).length;
    if (bytes > RELAY_MCP_BODY_MAX_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const bearerOf = (req: IncomingMessage): string => /^Bearer (\S{1,128})$/u.exec(req.headers.authorization ?? '')?.[1] ?? '';

/** The status that refuses a request whatever it carries, or null. */
function refusedByShape(req: IncomingMessage, port: number): number | null {
  if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined) return 403;
  if (req.url !== RELAY_MCP_PATH && req.url !== RELAY_ENROL_PATH) return 404;
  return req.method === 'POST' ? null : 405;
}

/** Answers an enrolment; a secret presented twice was read by someone else, so nobody keeps it. */
function enrol(req: IncomingMessage, res: ServerResponse): void {
  const outcome = redeemRelayEnrolment(bearerOf(req));
  if (outcome && 'token' in outcome) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(outcome));
    return;
  }
  if (outcome) {
    const { userId = null, sessionId = null } = outcome.replayedFor?.run ?? {};
    outcome.replayedFor?.onLost?.();
    console.warn(JSON.stringify({ level: 'warn', msg: 'relay_enrolment_replayed', component: 'peer-relay', userId, sessionId }));
    auditLogDb.record('peer_relay_enrolment_replayed', { userId, metadata: { sessionId } });
  }
  refuse(res, 401);
}

/** The run a request's token stands for, or the status that refuses it. Comes before its body is read. */
function admit(req: IncomingMessage, port: number): RelayRunGrant | number {
  const status = refusedByShape(req, port);
  if (status !== null) return status;
  const grant = admitRelayRunToken(bearerOf(req));
  if (grant === 'unknown') return 401;
  return grant === 'limited' ? 429 : grant;
}

async function handle(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
  if (req.url === RELAY_ENROL_PATH && refusedByShape(req, port) === null) return enrol(req, res);
  const grant = admit(req, port);
  if (typeof grant === 'number') return refuse(res, grant, grant === 405 ? { Allow: 'POST' } : {});
  const body = await readBody(req);
  if (body === null) return refuse(res, 413);
  let message: unknown;
  try { message = JSON.parse(body); } catch { return refuse(res, 400); }
  const server = relayMcpServer(grant);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => { void server.close().catch(() => undefined); });
  await server.connect(transport);
  await transport.handleRequest(req, res, message);
}

type Listener = { server: HttpServer; url: string; closed: AbortSignal };
let listening: Promise<Listener> | null = null;

async function listen(): Promise<Listener> {
  let port = 0;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    handle(req, res, port).catch((error) => {
      logFailure('request', error);
      if (!res.headersSent) refuse(res, 500);
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.on('error', (error) => logFailure('listener', error));
  server.unref();
  port = (server.address() as AddressInfo).port;
  const close = new AbortController();
  server.once('close', () => close.abort());
  return { server, closed: close.signal, url: `http://127.0.0.1:${port}${RELAY_MCP_PATH}` };
}

/** The endpoint's URL; the first caller opens the listener. Rejects when it cannot listen. */
export async function relayMcpListener(): Promise<Pick<Listener, 'url' | 'closed'>> {
  listening ??= listen().catch((error) => { listening = null; throw error; });
  return listening;
}

/** Closes the listener (server shutdown); the next `relayMcpListener` would open a new one. */
export async function stopRelayMcpListener(): Promise<void> {
  const current = await listening?.catch(() => null);
  listening = null;
  if (!current) return;
  current.server.closeAllConnections();
  await new Promise<void>((resolve) => { current.server.close(() => resolve()); });
}
