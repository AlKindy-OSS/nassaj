/**
 * نوافذ الحصّة لكل مزوّد — من **مصدره الرسمي** لا من تقدير محلّي.
 *
 * جولة توثيق المزوّدات (‏2026-07-30) خلصت إلى أن ثلاثة فقط يُعلنون حصّةً
 * قابلة للقراءة آلياً، والبقية لا تُعلن شيئاً — والصمت عنها صدقٌ لا نقص:
 *
 *  • **claude** — له خدمته القائمة (`claude-usage.service.ts`، نوافذ C/W/S/O).
 *    غير مُدار هنا كي لا يُنسخ منطقٌ يعمل.
 *  • **codex** — ‏`GET https://chatgpt.com/backend-api/wham/usage` بـBearer من
 *    `~/.codex/auth.json`. مُتحقَّق حيّاً: 200 في ~520ms، ويعيد `plan_type`
 *    و`rate_limit.primary_window/secondary_window` بـ`used_percent` و`reset_at`.
 *    ‏(`/backend-api/codex/usage` يرد 403 — ليس هو المسار.) **هذا ينقض ما كان
 *    مسجَّلاً في T-905 من أن حصص كودكس غير متاحة headless.**
 *  • **glm** — ‏`GET https://api.z.ai/api/monitor/usage/quota/limit` بترويسة
 *    `Authorization: <key>` **بلا بادئة Bearer**. مُتحقَّق حيّاً: 200 في ~2ث،
 *    ويعيد `level` (‏lite/pro/max) و`limits[]` بـ`percentage` و`nextResetTime`.
 *    ويوافق توثيق z.ai: دورة 5 ساعات + حدّ أسبوعي + مخصّص شهري لأدوات MCP.
 *
 * ومن لا مصدر له، بالتوثيق لا بالتخمين: ‏deepseek يعلن **رصيداً مالياً** فقط
 * (`/user/balance`) لا حصّة — والمبالغ ممنوعة في السطوح الدائمة (‏ADR-081)؛
 * وcursor لا واجهة
 * استخدام رسمية (المتاح معكوسٌ هندسياً)؛ وopencode-zen لا نقطة رصيد رسمية
 * (طلب ميزة مفتوح)؛ ويُقرأ antigravity الآن بأمر agy usage --json؛ وhermes/Nous Portal
 * لا يوثّق نقطة حصّة (لوحة الويب فقط).
 *
 * **kimi استثناءٌ مُقسَّم**: مسار الاشتراك (‏Kimi Code) له نقطة أصيلة
 * ‏`GET https://api.kimi.com/coding/v1/usages` تعيد نافذة أسبوعية (‏604800ث)
 * ونافذة 5 ساعات (‏18000ث) بـ`percentUsed`/`resetsAt` — وهي مُفعَّلة هنا.
 * ومسار API key (‏`api.moonshot.ai`) لا حصّة له، رصيدٌ مالي فقط
 * ‏(`/v1/users/me/balance`) — ويُعالَج في مسارٍ مستقل (‏T-1137).
 *
 * **قواعد الصدق المفروضة هنا:**
 *  1. أي فشل — شبكة، ‏401 توكن بائت، شكل غير متوقّع — يعيد `null` = «لا نعرف»،
 *     ولا يُصنَع منه صفرٌ ولا نسبة. السطح يصمت.
 *  2. نافذة بلا `usedPercent` رقمي منتهٍ أو بلا `resetsAt` صالح **تُحذَف** لا
 *     تُكمَّل بصفر.
 *  3. الحمولة المُعادة **لا تحمل أي حقل هوية من المزوّد**: ردّ كودكس يحمل `email` و`user_id`
 *     ولا يعبران هذه الطبقة. رصيد الاستخدام الإضافي يمرّ فقط كـ`balance` رقمي
 *     منتهٍ و`unlimited` منطقي، وفقط حين يؤكّد Codex وجود مجمّع رصيد فعلي
 *     (‏`has_credits`)؛ لا يعبر كائن `credits` الخام، ولا يُصنَع صفرٌ لخطة بلا رصيد.
 *  4. المفتاح/التوكن يُقرأ خادمياً من اعتماد الطالب أو المانح الفعلي
 *     (‏`resolveProviderEnv`/مخزن الأسرار) ولا يصل العميل أبداً (‏ADR-014).
 *     يحدّد credentialSource الحساب الشخصي أو معرّف المانح المحلي فقط.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  InProcessReadDescriptor,
  InProcessReadResult,
} from '@/modules/execution-permissions/index.js';
import * as database from '@/modules/database/index.js';
import { codexTokenExpiresAt } from '@/modules/providers/list/codex/codex-login-renewal.js';
import { resolveModelVendor, harnessVendor, type VendorKey } from '@/modules/providers/services/cost/model-vendor.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { resolvedKnob } from '@/services/isolation/resolved-knob.js';
import { resolveSlotKey } from '@/services/isolation/provider-slot-key.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import { AppError } from '@/shared/utils.js';
import { isMemberActor } from '@/services/isolation/credential-actor.js';
import { credentialChoiceOf, resolveCredentialChoice, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { checkedCodexLoginHome, codexSubscriptionTokens, extraHandleKey, isExtraHandle } from '@/services/isolation/credential-extras.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import type {
  ProviderExtraUsageCredits,
  ProviderQuotaWindow,
  ProviderQuotaWindows,
} from '@/shared/types.js';

import { usesCodexDeviceAuth } from '../../../../../shared/harness-capabilities.contract.js';

/**
 * نفس نافذة كاش حصّة كلود (‏180ث): الرقم لا يتحرّك بما يهمّ أسرع من ذلك،
 * والمزوّدون يحدّون النداءات. والشريط العلوي يُركَّب مع كل تحميل صفحة ولكل
 * مشاهد، فبلا كاش تصير الميزة مصدرَ حِمل على حساب المالك عند المزوّد.
 */
const CACHE_TTL_MS = 180_000;

/** سقف زمن الانتظار: مزوّد بطيء لا يجوز أن يُعلّق طلب الواجهة. */
const FETCH_TIMEOUT_MS = 8_000;

/** المزوّدات التي تُدار هنا. claude غائب عمداً — له خدمته القائمة. */
export const QUOTA_WINDOW_PROVIDERS: readonly string[] = Object.freeze(['codex', 'glm', 'kimi', 'antigravity']);

type CacheEntry = { at: number; value: ProviderQuotaWindows | null };

export type ProviderQuotaDeps = {
  /** يُحقَن في الاختبار كي لا يُلمَس قرص الجهاز ولا شبكته. */
  readAgy?: (actor: string | number | null, handle: CredentialHandle) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  /** B-2251: has the Codex CLI renew this member's expired login (the reader's own, or one shared with them). */
  renewCodexLogin?: (loginOwnerId: string | number, credentialId?: string) => Promise<void>;
  /** ADR-273 P5: selected by the server from the live handle, never a client path. */
  codexCredentialId?: string;
  /** Re-check the selected subscription after any asynchronous read or renewal. */
  codexAuthorized?: () => boolean;
  /** التوكن/المفتاح جاهزاً — يتجاوز قراءة القرص والمخزن. */
  credential?: string | null;
  now?: () => Date;
  /**
   * T-1910: the admitted in-process read (runAuthorizedInProcessRead). Each live HTTP read
   * is one GET descriptor and one lease; cache hits and local credential reads need none.
   */
  read?: (descriptor: InProcessReadDescriptor) => Promise<InProcessReadResult>;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<ProviderQuotaWindows | null>>();

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Codex currently returns `credits.balance` as a decimal string or number. Do not use
 * JavaScript's broad number coercion here: it accepts hex/exponent spellings
 * and can round a billing value before it crosses the API contract.
 */
function parseCodexCreditBalance(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return null;
    if (Number.isInteger(value)) return Number.isSafeInteger(value) ? value : null;

    // Codex balances carry at most cent precision. A JSON number can arrive
    // with a float-arithmetic tail (0.30000000000000004) that has nothing to
    // do with the actual billed amount — rounding to cents absorbs that
    // instead of rejecting an otherwise-valid balance as "too many digits".
    const rounded = Math.round(value * 100) / 100;
    return Number.isFinite(rounded) && rounded >= 0 && rounded <= Number.MAX_SAFE_INTEGER
      ? rounded
      : null;
  }

  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return null;

  const [whole, fraction = ''] = value.split('.');
  const significantDigits = `${whole}${fraction}`.replace(/^0+/, '').length;
  const integerValue = BigInt(whole);
  if (integerValue > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  // Integers at the safe ceiling are exact. Decimal values need a stricter
  // cap so the number transported to the client retains display-safe precision.
  if (fraction && significantDigits > 15) return null;

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= Number.MAX_SAFE_INTEGER ? parsed : null;
}

/**
 * Projects Codex's `credits` object onto the shared credit-display rule.
 *
 * Upstream shape (observed in live `wham/usage` and in Codex rollout
 * `rate_limits` events): `{ has_credits: boolean, unlimited: boolean,
 * balance: string | null }`, or `credits: null`. Plans without a credit pool
 * report `has_credits: false` together with `balance: "0"`, so the balance
 * alone cannot tell "no pool" from "empty pool" — `has_credits` can.
 *
 * Returns `undefined` (hide) unless a real pool is confirmed:
 *  - `has_credits: false` → no pool, hidden whatever `balance`/`unlimited` say.
 *  - `has_credits: true`  → `{ balance, unlimited }`; a zero balance is a
 *    confirmed empty pool. `unlimited: true` may carry `balance: null`.
 *  - `has_credits` absent (older shape) → shown only when the value itself is
 *    unambiguous: `unlimited: true` or a positive balance. A bare zero stays
 *    hidden because it may mean "no pool".
 * `credits` is provider-owned and may gain identity/billing fields, so only
 * these two display-safe fields ever cross the contract.
 */
function projectCodexCredits(value: unknown): ProviderExtraUsageCredits | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.unlimited !== 'boolean') return undefined;
  const hasCredits = raw.has_credits;
  if (hasCredits === false) return undefined;
  if (hasCredits !== undefined && hasCredits !== true) return undefined;

  const balance = parseCodexCreditBalance(raw.balance);
  if (raw.unlimited) return { balance, unlimited: true };
  if (balance === null) return undefined;
  if (hasCredits !== true && balance === 0) return undefined;
  return { balance, unlimited: false };
}

/**
 * نافذة صالحة أو `null`. النسبة تُقصَر على [0,100] لأن المزوّد قد يتجاوز 100
 * عند بلوغ الحدّ، والعرض فوق 100% يقرأ خللاً لا امتلاءً؛ والقصّ هنا لا يخفي
 * شيئاً (‏100% = «نَفِدت»، وهو ما نريد قوله بالضبط).
 */
function makeWindow(
  key: string,
  usedPercent: unknown,
  resetsAtMs: unknown,
  windowSeconds?: unknown,
): ProviderQuotaWindow | null {
  if (!isFiniteNumber(usedPercent)) return null;
  if (!isFiniteNumber(resetsAtMs)) return null;

  const resetsAt = new Date(resetsAtMs);
  if (Number.isNaN(resetsAt.getTime())) return null;

  return {
    key,
    usedPercent: Math.max(0, Math.min(100, usedPercent)),
    resetsAt: resetsAt.toISOString(),
    ...(isFiniteNumber(windowSeconds) ? { windowSeconds } : {}),
  };
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  deps: ProviderQuotaDeps,
): Promise<unknown | null> {
  // GET only, by construction: the reader never sends a body and never refreshes a token.
  const descriptor: InProcessReadDescriptor = { url, method: 'GET', headers, deadlineMs: FETCH_TIMEOUT_MS };
  if (deps.read) {
    // The admitted read never throws for network, deadline or status: those come back as a
    // failed result. Anything it throws is a permission refusal (gate, scope or generation
    // fence, untrusted handle) or a settlement failure, and must reach the route (B-1289,
    // ADR-198) instead of being disguised as "no quota source".
    const result = await deps.read(descriptor);
    // ‏401/403 = توكن بائت أو مفتاح بلا صلاحية مراقبة. لا يُصنَع منه رقم.
    if (result.kind !== 'response' || result.status < 200 || result.status >= 300 || !result.body) {
      return null;
    }
    return parseJsonOrNull(result.body);
  }
  try {
    return await fetchJsonDirect(descriptor, deps.fetchImpl ?? fetch);
  } catch {
    // شبكة، مهلة، أو JSON تالف — كلها «لا نعرف».
    return null;
  }
}

/** A corrupt provider body is "unknown", never an error. */
function parseJsonOrNull(text: string): unknown | null {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Unit-test seam only: getWindows refuses to run live without `read` or `fetchImpl`. */
async function fetchJsonDirect(
  descriptor: InProcessReadDescriptor,
  doFetch: typeof fetch,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), descriptor.deadlineMs);
  try {
    const response = await doFetch(descriptor.url, {
      method: descriptor.method, headers: { ...descriptor.headers }, signal: controller.signal,
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (!text) return null;
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// codex — ChatGPT backend
// ---------------------------------------------------------------------------

function codexHome(userId: string | number | null): string {
  // ADR-152 A1 §3.4: no member ⇒ refused by the resolver, never the operator ~/.codex.
  return resolvedKnob(resolveProviderEnv(userId, 'codex', process.env), 'CODEX_HOME');
}

async function readCodexAuth(
  userId: string | number | null,
  credentialId?: string,
): Promise<{ accessToken: string; accountId: string } | null> {
  try {
    const tokens = credentialId
      ? asRecord(codexSubscriptionTokens(checkedCodexLoginHome(userId, credentialId)))
      : asRecord(asRecord(JSON.parse(await readFile(path.join(codexHome(userId), 'auth.json'), 'utf8')))?.tokens);
    const accessToken = tokens?.access_token;
    const accountId = tokens?.account_id;
    if (typeof accessToken !== 'string' || !accessToken) return null;
    return { accessToken, accountId: typeof accountId === 'string' ? accountId : '' };
  } catch {
    return null;
  }
}

/** The login to read with, renewed by the CLI first when it has expired; null when none is valid. */
async function readLiveCodexAuth(userId: string | number | null, deps: ProviderQuotaDeps): ReturnType<typeof readCodexAuth> {
  const expired = (auth: Awaited<ReturnType<typeof readCodexAuth>>) =>
    auth !== null && (codexTokenExpiresAt(auth.accessToken) ?? Infinity) <= (deps.now?.() ?? new Date()).getTime();
  let auth = await readCodexAuth(userId, deps.codexCredentialId);
  if (expired(auth) && deps.renewCodexLogin && userId !== null) {
    await deps.renewCodexLogin(userId, deps.codexCredentialId);
    auth = await readCodexAuth(userId, deps.codexCredentialId);
  }
  return expired(auth) ? null : auth;
}

async function readCodexQuota(
  userId: string | number | null,
  deps: ProviderQuotaDeps,
): Promise<ProviderQuotaWindows | null> {
  const auth = deps.credential
    ? { accessToken: deps.credential, accountId: '' }
    : await readLiveCodexAuth(userId, deps);
  if (!auth || deps.codexAuthorized?.() === false) return null;

  const body = asRecord(
    await fetchJson(
      'https://chatgpt.com/backend-api/wham/usage',
      {
        Authorization: `Bearer ${auth.accessToken}`,
        'chatgpt-account-id': auth.accountId,
        Accept: 'application/json',
      },
      deps,
    ),
  );
  if (!body) return null;

  const extraUsageCredits = projectCodexCredits(body.credits);

  const rateLimit = asRecord(body.rate_limit);

  const windows: ProviderQuotaWindow[] = [];
  // النافذتان بأسمائهما عند المزوّد: الأساسية (أسبوعية على Plus عادةً) والثانوية.
  // لا نسمّيهما «أسبوعي/5 ساعات» في العقد: الطول يأتي في `windowSeconds` من
  // المزوّد نفسه، فتسميةٌ مثبَّتة كانت ستكذب على خطة تُقاس بخلاف ذلك.
  for (const [key, field] of [
    ['primary', 'primary_window'],
    ['secondary', 'secondary_window'],
  ] as const) {
    const raw = asRecord(rateLimit?.[field]);
    if (!raw) continue;
    const resetAtSeconds = raw.reset_at;
    const window = makeWindow(
      key,
      raw.used_percent,
      isFiniteNumber(resetAtSeconds) ? resetAtSeconds * 1000 : null,
      raw.limit_window_seconds,
    );
    if (window) windows.push(window);
  }

  // Credits are independently useful: some Codex responses can include a
  // complete credit balance while omitting an active rate-limit window. Keep
  // that truthful balance visible instead of discarding the whole response.
  if (windows.length === 0 && !extraUsageCredits) return null;

  return {
    provider: 'codex',
    plan: typeof body.plan_type === 'string' ? body.plan_type : null,
    windows,
    ...(extraUsageCredits ? { extraUsageCredits } : {}),
    source: 'chatgpt.com/backend-api/wham/usage',
  };
}

// ---------------------------------------------------------------------------
// glm — z.ai monitor
// ---------------------------------------------------------------------------

/**
 * `unit`/`number` عند z.ai ⇒ طول النافذة بالثواني.
 *
 * الترقيم غير موثَّق رسمياً، لكن الخريطة أدناه **مسنودة بمطابقة التوثيق على
 * الحمولة الحيّة** لا مخمَّنة: ‏devpack/faq يعلن ثلاث نوافذ — «دورة 5 ساعات»
 * و«حدّ أسبوعي يُصفَّر كل 7 أيام» و«مخصّص شهري لأدوات MCP» — والحمولة الحيّة
 * تحمل بالضبط `(unit:3, number:5)` و`(unit:6, number:1)` و`(unit:5, number:1)`،
 * والثالثة هي صفّ `TIME_LIMIT` لأدوات MCP بعينها. فالمطابقة واحدة لواحد.
 *
 * وأي وحدة غير معروفة ⇒ `undefined`: يُعرض حينها أفق التصفير وحده بدل لصق طولٍ
 * مختلق على نافذة لا نعرف مداها.
 */
const GLM_UNIT_SECONDS: Readonly<Record<number, number>> = Object.freeze({
  3: 3_600, // ساعة
  6: 604_800, // أسبوع
  5: 2_592_000, // شهر (30 يوماً — مخصّص أدوات MCP)
});

function glmWindowSeconds(unit: unknown, number: unknown): number | undefined {
  if (!isFiniteNumber(unit) || !isFiniteNumber(number)) return undefined;
  const base = GLM_UNIT_SECONDS[unit];
  if (!base) return undefined;
  const seconds = base * number;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

async function readGlmQuota(
  userId: string | number | null,
  deps: ProviderQuotaDeps,
): Promise<ProviderQuotaWindows | null> {
  // B-1744 (ADR-152 A1): the requesting member's own key or a grantor's, never
  // GLM_API_KEY from the server environment. No key ⇒ "not linked", no call.
  const key = deps.credential
    ?? (isMemberActor(userId) ? resolveSlotKey(userId, 'glm')?.key ?? null : null);
  if (!key) return null;

  const body = asRecord(
    await fetchJson(
      'https://api.z.ai/api/monitor/usage/quota/limit',
      {
        // بلا بادئة Bearer — هكذا يقبله z.ai حرفياً (مُتحقَّق حيّاً؛ التوثيق
        // غير الرسمي يذكرها صراحةً، والبادئة تُنتج رفضاً).
        Authorization: key,
        'Accept-Language': 'en-US,en',
        'Content-Type': 'application/json',
      },
      deps,
    ),
  );
  const data = asRecord(body?.data);
  const limits = Array.isArray(data?.limits) ? data.limits : null;
  if (!limits) return null;

  const windows: ProviderQuotaWindow[] = [];
  let tokenIndex = 0;
  for (const entry of limits) {
    const row = asRecord(entry);
    if (!row) continue;

    // ‏`unit`/`number` ترقيمٌ غير موثَّق رسمياً (المستنتَج: 3=ساعة، 6=أسبوع،
    // 5=شهر) فلا يُبنى عليه تصنيف. نميّز بالنوع المُعلَن فقط: ‏TOKENS_LIMIT
    // نوافذ استهلاك التوكنز (تُرقَّم بترتيب ورودها)، وTIME_LIMIT مخصّص أدوات
    // MCP — ويبقى الطول والموعد من `nextResetTime` الذي يرسله المزوّد.
    const type = typeof row.type === 'string' ? row.type : '';
    const key =
      type === 'TOKENS_LIMIT'
        ? `tokens${(tokenIndex += 1)}`
        : type === 'TIME_LIMIT'
          ? 'tools'
          : '';
    if (!key) continue;

    // طول النافذة يُرسَل حين تُعرَف وحدته: الواجهة تسمّي النافذة بطولها
    // (‏«5س»/«أسبوع»/«شهر») لا بموعد تصفيرها — وقد التبس ذلك على المالك حين
    // كانت الشارة تقول «7س 29%» عن **النافذة الأسبوعية** التي تُصفَّر بعد 7
    // ساعات، فتُقرأ «نافذة 7 ساعات».
    const window = makeWindow(
      key,
      row.percentage,
      row.nextResetTime,
      glmWindowSeconds(row.unit, row.number),
    );
    if (window) windows.push(window);
  }

  if (windows.length === 0) return null;

  return {
    provider: 'glm',
    plan: typeof data?.level === 'string' ? data.level : null,
    windows,
    source: 'api.z.ai/api/monitor/usage/quota/limit',
  };
}

// ---------------------------------------------------------------------------
// kimi — Kimi Code subscription (OAuth)
// ---------------------------------------------------------------------------

/**
 * ‏`~/.nassaj-users/<principal>/.kimi/credentials/kimi-code.json` للعضو (أو لمانح
 * منحته)؛ لا ملفّ المشغّل أبداً (B-1744).
 * نفس قاعدة أدوات الطرف الثالث (‏quota-axi): التوكن صالح فقط إن بقي فيه أكثر
 * من 60 ثانية.
 */
async function readKimiSubscriptionAuth(
  userId: string | number | null,
): Promise<string | null> {
  // B-1744: a caller with no member reads nobody's login — never the operator's ~/.kimi-code.
  if (userId === null || !isMemberActor(userId)) return null;
  const credPath = path.join(userConfigDir(userId, '.kimi'), 'credentials', 'kimi-code.json');
  try {
    const raw = await readFile(credPath, 'utf8');
    const data = asRecord(JSON.parse(raw));
    const accessToken = typeof data?.access_token === 'string' ? data.access_token : '';
    const expiresAt = typeof data?.expires_at === 'number' ? data.expires_at : 0;
    if (!accessToken || !expiresAt) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    return expiresAt - nowSec > 60 ? accessToken : null;
  } catch {
    return null;
  }
}

/**
 * ‏`api.kimi.com/coding/v1/usages` — النافذة الأسبوعية (‏604800ث) ونافذة
 * الـ5 ساعات (‏18000ث) تأتيان بأسمائهما عند المزوّد، ولا نُسمّيهما «أسبوعي/5
 * ساعات» في العقد: الطول يأتي في `windowSeconds` من المزوّد نفسه.
 */
async function readKimiQuota(
  userId: string | number | null,
  deps: ProviderQuotaDeps,
): Promise<ProviderQuotaWindows | null> {
  // لا يُقبل credential مُمرَّر: نقطة الاشتراك تقبل توكن OAuth فقط، ومصدره
  // الوحيد الموثوق هو ملف الاعتمادات نفسه. مفتاح API هنا ليس بديلاً صالحاً.
  const token = await readKimiSubscriptionAuth(userId);
  if (!token) return null;

  const body = asRecord(
    await fetchJson(
      'https://api.kimi.com/coding/v1/usages',
      {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      deps,
    ),
  );
  if (!body) return null;

  const limits = Array.isArray(body.limits) ? body.limits : null;
  if (!limits) return null;

  const windows: ProviderQuotaWindow[] = [];
  for (const entry of limits) {
    const row = asRecord(entry);
    if (!row) continue;

    const windowSeconds = typeof row.window_seconds === 'number' ? row.window_seconds : undefined;
    const key =
      windowSeconds === 604800
        ? 'weekly'
        : windowSeconds === 18000
          ? 'five_hour'
          : `limit${windows.length + 1}`;

    const resetAtSeconds = row.reset_at;
    const window = makeWindow(
      key,
      row.percent_used,
      isFiniteNumber(resetAtSeconds) ? resetAtSeconds * 1000 : null,
      windowSeconds,
    );
    if (window) windows.push(window);
  }

  if (windows.length === 0) return null;

  return {
    provider: 'kimi',
    plan: typeof body.plan === 'string' ? body.plan : null,
    windows,
    source: 'api.kimi.com/coding/v1/usages',
  };
}

// ---------------------------------------------------------------------------
// الخدمة
// ---------------------------------------------------------------------------

/**
 * قارئ لكل **مورّد** لا لكل جسم. السبب مقيس: محور المحرّك (‏ADR-037) يجعل جسم
 * `claude` يعمل على نقطة z.ai، والختم الذي يعرف ذلك يعيش في `localStorage`
 * **لكل متصفّح** ولا يُحفَظ خادمياً (خيارٌ لكل إرسال في claude-sdk فقط). فمالكٌ
 * يفتح نفس الجلسة من جهاز آخر لا ختم عنده ⇒ كان الهيدر يعود لعرض نوافذ
 * Anthropic على استهلاكٍ يُفوتَر على z.ai (بلاغ المالك 2026-07-30 من الجوّال).
 *
 * الدليل المستقلّ عن الجهاز هو **النموذج الفعّال**: في محور المحرّك يكون معرّف
 * النموذج للمحرّك لا للجسم (‏B-235: `claude-model` يحمل `glm-5.2`)، ومصدره
 * خادمي (`/active-model`). فيُحلّ المورّد من النموذج بـ`resolveModelVendor`
 * — **نفس دالّة نظام الكلفة، لا نسخة ثانية تتعفّن.**
 */
type VendorQuotaReader = (userId: string | number | null, deps: ProviderQuotaDeps & { agyHandle?: CredentialHandle }) => Promise<ProviderQuotaWindows | null>;

// A single Gemini weekly pool is unambiguous. Never combine limits across groups.
const readAntigravityQuota: VendorQuotaReader = async (owner, deps) => {
  if (!isMemberActor(owner) || !deps.readAgy) return null;
  if (!deps.agyHandle) return null;
  const raw = await deps.readAgy(deps.agyHandle.actorId, deps.agyHandle);
  if (!raw) return null;
  let body;
  try { body = asRecord(JSON.parse(raw)); } catch { return null; }
  const command = asRecord(body?.command);
  if (body?.status !== 'SUCCESS' || command?.name !== 'usage') return null;
  const groups = asRecord(command.data)?.groups;
  if (!Array.isArray(groups) || groups.length !== 1) return null;
  const buckets = asRecord(groups[0])?.buckets;
  if (!Array.isArray(buckets)) return null;
  const weekly = buckets.map(asRecord).filter(bucket => bucket?.window === 'weekly');
  if (weekly.length !== 1) return null;
  const fraction = weekly[0]?.remaining_fraction;
  const reset = weekly[0]?.reset_time;
  if (!isFiniteNumber(fraction) || fraction < 0 || fraction > 1 || typeof reset !== 'string') return null;
  const ms = Date.parse(reset);
  if (!Number.isFinite(ms) || ms <= (deps.now?.() ?? new Date()).getTime()) return null;
  return {
    provider: 'antigravity', plan: null, source: 'agy usage --json',
    windows: [{ key: 'weekly', usedPercent: Math.round((1 - fraction) * 100),
      resetsAt: new Date(ms).toISOString(), windowSeconds: 604800 }],
  };
};

// Readers receive the resolved owner directly. Never follow that owner's own grants.
// `byKey`: the vendor reports the quota of an API key (ADR-273: an extra credential is one).
// `byHandle`: the reader runs the harness's CLI on the chosen credential, so it reads nothing without a live choice.
const VENDOR_READERS: Partial<Record<VendorKey | 'antigravity', { unit: string; read: VendorQuotaReader; byKey?: true; byHandle?: true }>> = {
  antigravity: { unit: 'gemini', read: readAntigravityQuota, byHandle: true },
  openai: { unit: 'codex', read: readCodexQuota },
  glm: { unit: 'glm', read: readGlmQuota, byKey: true },
  moonshot: { unit: 'kimi', read: readKimiQuota },
};

/**
 * نتيجة الحلّ: مورّدٌ له قارئ، أو `anthropic` (فيتولّى مسار حصّة كلود القائم)،
 * أو `null` (لا مصدر). التمييز بين الأخيرين ضروري في العقد: «هذا استهلاك حساب
 * Claude» جوابٌ يجب أن يميّزه العميل عن «لا نعرف»، وإلا عرض نوافذ Anthropic
 * كملاذٍ عند أي تعذّر — وهو الرقم الخاطئ نفسه الذي جاء البلاغ عنه.
 */
export type QuotaVendorResolution = VendorKey | 'antigravity' | null;

/** Harnesses with a quota of their own, whichever vendor's model runs. */
const OWN_QUOTA = new Map<string, 'antigravity'>([['antigravity', 'antigravity']]);

export function resolveQuotaVendor(provider: string, model?: string | null): QuotaVendorResolution {
  const own = OWN_QUOTA.get(provider);
  if (own) return own;
  const fromModel = model && model.trim() ? resolveModelVendor(model, provider) : 'unknown';
  if (fromModel !== 'unknown') {
    return fromModel;
  }
  // لا نموذج (أو نموذج لا يدلّ): المورّد الطبيعي للجسم. `opencode` حاملٌ بلا
  // مورّد طبيعي فيبقى null — لا يُنسب استهلاكه لأحد بلا سند.
  return harnessVendor(provider);
}

/** The credential unit whose quota a harness and model read, or null (no quota source). */
export function quotaUnitOf(provider: string, model?: string | null): string | null {
  const vendor = resolveQuotaVendor(provider, model);
  return (vendor && VENDOR_READERS[vendor]?.unit) ?? null;
}

type Choice = CredentialHandle | ReturnType<typeof credentialChoiceOf> | null;

/** The handle a `byHandle` reader runs on, or null when there is no choice or the chosen account was lost. */
const liveHandle = (choice: Choice): CredentialHandle | null =>
  (choice && 'actorId' in choice && !choice.selectionLost ? choice : null);

/** Which credential a reading is of, for the client. The id only with ADR-273 on. */
function sourceOfReading(choice: Choice): NonNullable<ProviderQuotaWindows['credentialSource']> {
  const id = choice && 'credentialId' in choice && multiCredentialsEnabled() ? { credentialId: choice.credentialId } : {};
  const ownerUserId = choice?.grantedBy ?? null;
  return ownerUserId === null ? { kind: 'own', ...id } : { kind: 'grant', ownerUserId, ...id };
}

/** The key an extra credential is read with, or the refusal: its vendor reports no quota for a key. */
function extraQuotaKey(choice: Choice, byKey: boolean): string {
  if (!byKey) throw new AppError('An API key has no quota window at this provider.', { code: 'PROVIDER_QUOTA_API_KEY', statusCode: 404 });
  return extraHandleKey(choice as CredentialHandle) ?? '';
}

async function cachedQuota(
  key: string,
  deps: ProviderQuotaDeps,
  userId: string | number | null,
  reader: VendorQuotaReader,
): Promise<ProviderQuotaWindows | null> {
  const cached = cache.get(key);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  if (cached && nowMs - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  if (!deps.read && !deps.fetchImpl) {
    throw new Error('QUOTA_AUTHENTICATED_EFFECT_RUNNER_REQUIRED');
  }

  const liveRead = (): Promise<ProviderQuotaWindows | null> => reader(userId, deps.codexAuthorized ? {
    ...deps, codexAuthorized: () => inFlight.get(key) === promise && deps.codexAuthorized!(),
  } : deps);
  const promise = liveRead()
    .then((value) => {
      // A successful relink invalidates this read, even if another read already took its place.
      if (inFlight.get(key) !== promise) return null;
      const stamped = value
        ? { ...value, observedAt: new Date(nowMs).toISOString() }
        : null;
      // الفشل يُكاش أيضاً (بنفس النافذة): مزوّد بلا مصدر أو توكن بائت لا يجوز
      // أن يُعيد المحاولة مع كل تركيب مكوّن — وهو سطحٌ يُركَّب كثيراً.
      cache.set(key, { at: nowMs, value: stamped });
      return stamped;
    })
    .finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });

  inFlight.set(key, promise);
  return promise;
}

export const providerQuotaService = {
  /** Forget a relinked credential across readers, including all outstanding requests. */
  invalidateCredential(credentialId: string): void {
    const suffix = ',' + JSON.stringify(credentialId) + ']';
    for (const key of cache.keys()) if (key.endsWith(suffix)) cache.delete(key);
    for (const key of inFlight.keys()) if (key.endsWith(suffix)) inFlight.delete(key);
  },

  /**
   * نوافذ الحصّة لهذا المزوّد، أو `null` إن لم يكن له مصدر أو تعذّرت القراءة.
   *
   * `observedAt` يُضاف عند الإرجاع لا داخل القارئ: هو طابع **لحظة القراءة**
   * الفعلية، وهو ما يميّز «رقم لحظته الآن» من «رقم من الكاش» في أي تشخيص لاحق.
   *
   * `credentialId` (ADR-273 §3.8): one credential the route checked the caller may use, instead of
   * the active one. Read-only always.
   */
  async getWindows(
    provider: string,
    userId: string | number | null = null,
    deps: ProviderQuotaDeps = {},
    model?: string | null,
    credentialId: string | null = null,
  ): Promise<ProviderQuotaWindows | null> {
    const vendor = resolveQuotaVendor(provider, model);
    const reader = vendor ? VENDOR_READERS[vendor] : undefined;
    if (!reader) return null;

    // A member can switch accounts during both the TTL and a live read. Scope
    // the cache AND single-flight to the requester, vendor and effective owner.
    const choice = (): Choice => {
      if (!isMemberActor(userId)) return null;
      return credentialId
        ? resolveCredentialChoice({ user: userId, unit: reader.unit, requestedCredentialId: credentialId })
        : credentialChoiceOf(userId, reader.unit);
    };
    const chosen = choice();
    if (reader.byHandle && !liveHandle(chosen)) return null;
    // An unavailable extra must never display the primary's quota in its place.
    if (credentialId && liveHandle(chosen)?.credentialId !== credentialId) return null;
    const credentialSource = sourceOfReading(chosen);
    const ownerUserId = chosen?.grantedBy ?? null;
    const key = JSON.stringify([vendor, userId, ownerUserId, ...(credentialSource.credentialId ? [credentialSource.credentialId] : [])]);
    const extra = isExtraHandle(chosen) ? liveHandle(chosen) : null;
    const readDeps = extra?.kind === 'subscription' && usesCodexDeviceAuth(extra.credentialUnit)
      ? {
        ...deps, credential: null, codexCredentialId: extra.credentialId,
        codexAuthorized: () => liveHandle(choice())?.credentialId === extra.credentialId,
      }
      : extra ? { ...deps, credential: extraQuotaKey(extra, reader.byKey === true) } : deps;
    const quota = await cachedQuota(key, readDeps, ownerUserId ?? userId, async (id, options) => {
      const agyHandle = (reader.byHandle && liveHandle(chosen)) || undefined;
      const value = await reader.read(id, { ...options, agyHandle });
      return value && { ...value, credentialSource };
    });
    // Do not release a former grant's data if it was revoked or switched mid-read.
    const current = choice();
    if (reader.byHandle && !liveHandle(current)) return null;
    return JSON.stringify(sourceOfReading(current)) === JSON.stringify(credentialSource) ? quota : null;
  },

  /** Read only direct owners' Codex credentials, never an owner's own selected grant. */
  async getCodexGrantOptions(requester: number, deps: ProviderQuotaDeps) {
    const grantors = () => database.credentialGrantsDb.activeOwnerIds(requester, 'codex');
    // A share the member declined is listed, but starts nothing in its owner's home.
    const accepted = new Set(database.credentialGrantsDb.listUsableForGrantee(requester, 'codex')
      .map(grant => grant.ownerUserId));
    const options = await Promise.all(grantors().map(async ownerUserId => {
      const key = `codex-grant|${requester}|${ownerUserId}`;
      const quota = await cachedQuota(
        key, accepted.has(ownerUserId) ? deps : { ...deps, renewCodexLogin: undefined }, ownerUserId, readCodexQuota,
      );
      const windows = (quota?.windows ?? []).flatMap(({ windowSeconds, usedPercent }) =>
        isFiniteNumber(windowSeconds) && windowSeconds > 0 ? [{ windowSeconds, usedPercent }] : []);
      return { ownerUserId, windows };
    }));
    const live = new Set(grantors());
    return options.filter(option => live.has(option.ownerUserId));
  },

  /** للاختبارات. */
  __resetCache(): void {
    cache.clear();
    inFlight.clear();
  },
};
