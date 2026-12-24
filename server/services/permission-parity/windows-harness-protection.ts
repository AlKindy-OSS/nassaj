/**
 * windows-harness-protection (T-2255, ADR-276 W4): how secrets stay hidden from the model of a harness whose tool
 * results reach this server over the policy channel, on Windows, and the check before such a harness starts.
 *
 * `harnessRedactOutput` is what the parity broker calls for every result and every text of the history. Elsewhere
 * it is `serverRedactOutput` alone. Windows adds three things:
 *  - paths with `\` and the PowerShell commands are named so that the source hints know them;
 *  - a text with JSON escapes is read once more without them, where a secret with a quote or a line break shows;
 *  - a set of known values that is not there withholds the result. Elsewhere that only warns.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { auditLogDb } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown
import { judgeWindowsWrite } from '@/platform/windows-write-check.js';
// eslint-disable-next-line boundaries/no-unknown
import { defaultRedactionDir } from '@/services/model-redaction/host-fingerprint-set.js';
// eslint-disable-next-line boundaries/no-unknown
import { getModelRedactionStatus } from '@/services/model-redaction/known-value-runtime.js';
// eslint-disable-next-line boundaries/no-unknown
import { MARKER_RE } from '@/services/model-redaction/model-write-guard.js';

import { memberHookEvents } from './member-hook-events.js';
import { serverRedactOutput } from './server-tool-output-redactor.js';
import { REDACTION_WARNINGS, WITHHELD_CODES } from './tool-output-redaction.js';

type Call = { tool?: string; args?: unknown; run?: string };
type Redacted = Awaited<ReturnType<typeof serverRedactOutput>>;
type Redact = (texts: string[], call: Call) => Promise<Redacted>;

export const HARNESS_REDACTION_UNAVAILABLE = 'opencode_redaction_unavailable';
export const HARNESS_HOOKS_UNSUPPORTED = 'opencode_member_hooks_unsupported';

const ESCAPE = /\\(?:(["\\/bfnrt])|u([0-9a-f]{4}))/gi;
const ESCAPED: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
/** JSON inside JSON is escaped once more. */
const MAX_ESCAPE_DEPTH = 3;
const SHELL_TOOLS = new Set(['bash', 'shell']);

const withoutEscapes = (text: string) => text.replace(ESCAPE, (_, sign: string | undefined, code: string | undefined) =>
  (code ? String.fromCharCode(Number.parseInt(code, 16)) : ESCAPED[(sign as string).toLowerCase()] ?? sign as string));

/** The call in the words the source hints know. It only tells them what kind of text the output is. */
function asKnownCall(call: Call): Call {
  const args = call.args && typeof call.args === 'object' ? Object.entries(call.args) : [];
  const named = Object.fromEntries(args.map(([key, value]) => [key, typeof value === 'string' ? value.replaceAll('\\', '/') : value]));
  if (!SHELL_TOOLS.has(String(call.tool))) return { ...call, args: named };
  const listsEnvironment = typeof named.command === 'string' && /\benv:/i.test(named.command);
  return { ...call, tool: 'bash', args: listsEnvironment ? { ...named, command: `printenv; ${named.command}` } : named };
}

/** `texts`, already redacted, looked at once more without their escapes. A text in which that finds something loses them. */
async function redactEscaped(redact: Redact, texts: string[], call: Call, depth = MAX_ESCAPE_DEPTH): Promise<Pick<Redacted, 'texts' | 'withheld'>> {
  const plain = texts.map(withoutEscapes);
  if (depth === 0 || plain.every((text, index) => text === texts[index])) return { texts, withheld: null };
  const found = await redact(plain, call);
  if (found.warning === REDACTION_WARNINGS.unprovisioned) return { texts: null, withheld: WITHHELD_CODES.knownSet };
  if (!found.texts) return found;
  const deeper = await redactEscaped(redact, found.texts, call, depth - 1);
  if (!deeper.texts) return deeper;
  const last = deeper.texts;
  return { texts: texts.map((text, index) => (last[index] === plain[index] ? text : last[index])), withheld: null };
}

/** The Windows form of `redact`. */
export function windowsRedaction(redact: Redact): Redact {
  return async (texts, call) => {
    const known = asKnownCall(call);
    const first = await redact(texts, known);
    if (first.warning === REDACTION_WARNINGS.unprovisioned) return { ...first, texts: null, withheld: WITHHELD_CODES.knownSet };
    return first.texts ? { ...first, ...await redactEscaped(redact, first.texts, known) } : first;
  };
}

/** `redactOutput` for the parity broker of a harness that starts on Windows too. */
export const harnessRedactOutput: Redact = (texts, call) =>
  (process.platform === 'win32' ? windowsRedaction(serverRedactOutput) : serverRedactOutput)(texts, call);

type Options = { redact?: Redact; status?: typeof getModelRedactionStatus };

/** Whether a fresh made-up token comes back masked. A busy computer can miss the deadline once, so that is tried again. */
async function masksToken(redact: Redact): Promise<boolean> {
  for (let tries = 0; tries < 2; tries += 1) {
    const token = `ghp_${randomBytes(18).toString('hex')}`;
    const { texts, withheld } = await redact([token], { tool: 'bash', args: { command: 'self-test' }, run: 'self-test' });
    if (texts) return MARKER_RE.test(texts[0]) && !texts[0].includes(token);
    if (withheld !== WITHHELD_CODES.deadline && withheld !== WITHHELD_CODES.busy) return false;
  }
  return false;
}

/** Why secrets would not be hidden; empty when they are, or when the owner switched that off. */
export async function harnessRedactionProblems({ redact = harnessRedactOutput, status = getModelRedactionStatus }: Options = {}): Promise<string[]> {
  const { enabled, provisioned, updatedAt } = status();
  if (enabled === false) return [];
  const problems = [];
  if (!provisioned || (updatedAt ?? null) === null) problems.push('known_set_unavailable');
  if (!await masksToken(redact)) problems.push('self_test:masking');
  const target = path.join(defaultRedactionDir(), 'self-test');
  if (!judgeWindowsWrite({ tool_name: 'Write', tool_input: { file_path: target, content: '' } })) problems.push('self_test:write_check');
  return problems;
}

/**
 * Before every start of OpenCode on Windows; does nothing elsewhere. There is no warning instead of a refusal.
 * @throws an error with code HARNESS_REDACTION_UNAVAILABLE
 */
export async function assertHarnessHidesSecrets({ userId, sessionId }: { userId?: number | null; sessionId?: string | null }, options: Options = {}): Promise<void> {
  if (process.platform !== 'win32') return;
  const problems = await harnessRedactionProblems(options).catch(() => ['self_test:failed']);
  if (problems.length === 0) return;
  console.warn('[model-redaction]', JSON.stringify({ event: 'harness_start_refused', harness: 'opencode', userId, sessionId, problems }));
  auditLogDb?.record('model_redaction_start_refused', { userId: userId ?? undefined, metadata: { harness: 'opencode', problems, sessionId } });
  throw Object.assign(new Error(
    `OpenCode was not started and nothing was sent: the check that hides secrets from the model does not work on this computer (${problems.join(', ')}). `
    + 'Restart Nassaj, then send again. '
    + 'لم يبدأ OpenCode ولم يُرسَل شيء: فحص إخفاء الأسرار عن النموذج لا يعمل على هذا الجهاز. أعد تشغيل نسّاج ثم أعد الإرسال.'),
  { code: HARNESS_REDACTION_UNAVAILABLE, problems });
}

/**
 * The member's hooks run in `/bin/sh`, which Windows does not have, and a hook that cannot run decides nothing.
 * So a chat on Windows is refused when a hook of his could have stopped something.
 * @throws an error with code HARNESS_HOOKS_UNSUPPORTED
 */
export function assertNoDecidingHooks(hooks: { watches: (event: string) => boolean } | undefined): void {
  if (process.platform !== 'win32' || !hooks) return;
  const events = [...memberHookEvents(hooks).deciding, ...(hooks.watches('PermissionRequest') ? ['PermissionRequest'] : [])];
  if (events.length === 0) return;
  throw Object.assign(new Error(`OpenCode was not started and nothing was sent: on Windows Nassaj cannot run your own Claude hooks (${events.join(', ')}). `
    + 'Remove them from your Claude settings, or use Claude for this chat. '
    + `لم يبدأ OpenCode ولم يُرسَل شيء: لا يستطيع نسّاج على ويندوز تشغيل خطّافاتك في Claude ‏(${events.join('، ')}). `
    + 'احذفها من إعدادات Claude، أو استخدم Claude لهذه المحادثة.'), { code: HARNESS_HOOKS_UNSUPPORTED, events });
}
