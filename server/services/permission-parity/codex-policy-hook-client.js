/**
 * codex-policy-hook-client — the process Codex starts before every tool call (ADR-275 S6a/S6b,
 * T-2261). It decides nothing: it sends the hook payload to the turn's policy server
 * (codex-policy-server.js) over NASSAJ_CODEX_POLICY_SOCKET and reports the answer.
 *
 * Answers: the allow token on stdout with exit 0, or a reason on stderr with exit 2. Everything
 * that is not that exact token is a denial (the wrapper in codex-policy-flags.js checks it), so a
 * crash, a missing server or a late answer never lets a tool run. Standalone on purpose: node
 * built-ins only, because it starts once per tool call.
 *
 * argv: <time limit in ms, 0 for none> [json|refuse|go-on]
 *  - `json` (agy, agy-policy-files.js): the answer is agy's own hook JSON on stdout with exit 0: agy
 *    runs the tool on any other exit code.
 *  - `refuse`, `go-on` (Codex's other events, codex-member-hooks.js, S13c): it prints the server's JSON
 *    answer; when there is none, `refuse` blocks the message and `go-on` lets the turn go on.
 */
import net from 'node:net';

const ALLOW_TOKEN = 'nassaj-codex-policy:allow:v1';
const MODE = process.argv[3];
const JSON_ANSWER = MODE === 'json';
const ON_FAILURE = JSON_ANSWER ? undefined : MODE;
const LIMIT_MS = ON_FAILURE ? 0 : Number(process.argv[2]) || 60_000;

function deny(reason) {
  if (JSON_ANSWER) { process.stdout.write(JSON.stringify({ decision: 'deny', reason }), () => process.exit(0)); return; }
  process.stderr.write(`${reason}\n`, () => process.exit(2));
}

/** The whole hook payload from stdin. */
async function readPayload() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** One request line, one answer line. */
function ask(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let answer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ payload })}\n`));
    socket.on('data', (chunk) => {
      answer += chunk;
      if (answer.includes('\n')) { socket.destroy(); resolve(JSON.parse(answer.slice(0, answer.indexOf('\n')))); }
    });
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('closed without an answer')));
  });
}

if (LIMIT_MS) setTimeout(() => deny('Nassaj: the permission check took too long; the call was denied.'), LIMIT_MS);
try {
  const socketPath = process.env.NASSAJ_CODEX_POLICY_SOCKET;
  if (!socketPath) throw new Error('no policy server for this run');
  const answer = await ask(socketPath, await readPayload());
  if (ON_FAILURE) {
    if (!answer?.output) throw new Error(answer?.reason ?? 'no answer');
    process.stdout.write(JSON.stringify(answer.output), () => process.exit(0));
  } else if (answer?.decision === 'allow') process.stdout.write(JSON_ANSWER ? '{"decision":"auto_approve"}' : ALLOW_TOKEN, () => process.exit(0));
  else deny(typeof answer?.reason === 'string' && answer.reason ? answer.reason : 'Nassaj: the call was denied.');
} catch (error) {
  if (ON_FAILURE === 'go-on') { process.stderr.write(`Nassaj: hook not run (${error?.message ?? error})\n`, () => process.exit(1)); }
  else if (ON_FAILURE) deny(`Nassaj: your Claude hooks could not check this message (${error?.message ?? error}); it was not sent.`);
  else deny(`Nassaj: the permission check is unavailable (${error?.message ?? error}); the call was denied.`);
}
