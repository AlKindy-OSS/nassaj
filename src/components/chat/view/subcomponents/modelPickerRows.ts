/**
 * modelPickerRows.ts — one row per RUNNABLE COMBINATION, with its engine named
 * on the row (B-245, owner decision 2026-07-28).
 *
 * ADR-073 describes a run as `{ body, engine, model }`. The picker used to show
 * only the body axis, with the engine axis bolted on as two extra groups after
 * every body — so "Claude engine on GLM" was the ninth of nine groups, below the
 * fold, and the owner reported it missing while the settings screen said it was
 * present. Both readings were true.
 *
 * Worse, the same engine surfaced under several names. Five rows read "GLM" for
 * three different runs: opencode's paid Zen route (`opencode/glm-5.2`), our
 * governed carrier through opencode (`glm/glm-5.2`), and the Claude body pointed
 * at z.ai (`glm-5.2` under the engine group). Only a parenthesis told them
 * apart — and that parenthesis exists solely because B-219 had to stop two of
 * them rendering identically.
 *
 * The fix is not more disambiguation, it is stating the second axis outright:
 * every row carries a sentence naming the endpoint that will answer it and what
 * it costs the operator. Rows stay grouped by BODY because the body is what
 * actually differs for the user — its tools, permissions and sessions — while
 * the engine only changes who generates the tokens.
 *
 * Pure and DOM-free so the row set is unit-tested without cmdk or React.
 */

import type { AccountsInUse } from '../../../credential-switch/useAccountsInUse';
import {
  ELIGIBLE_ENGINE_PROVIDERS,
  engineProviderHost,
  engineProviderLabel,
  type EligibleEngineProviderId,
} from '../../../../../shared/engineProviders';
import { engineKeySlot, type EngineAxisId } from '../../../../../shared/bodyEngineMatrix';
import type { LOCAL_ENGINE } from '../../../../../shared/localEngine';
import { vendorForSlot } from '../../../../../shared/vendors';
import type { LLMProvider, ProviderModelOption, ProviderModelsDefinition } from '../../../../types/app';
import { getProviderCapabilities } from '../../constants/providerCapabilities';
import { foldLevels, levelsOf } from '../../utils/modelLevels';

/** One selectable line in the picker. */
export type PickerRow = {
  /** Stable react key. Unique across the whole picker. */
  key: string;
  /** The model id that goes on the wire for this body. */
  model: string;
  levelKeywords?: string[];
  label: string;
  /** The catalog's own description line, if any. */
  description?: string;
  /**
   * i18n key + interpolation for the sentence naming the engine. Kept as data
   * rather than a rendered string so the component owns translation.
   */
  engine: { key: string; vars: Record<string, string> };
  /**
   * The engine to pin when this row is picked, or null for the body's own
   * engine. Only ever set on Claude rows — ADR-073 §4 forbids launching another
   * body on a custom engine before that body's config guard exists.
   * `local` (ADR-227) marks a row of the member's own local model server; it is
   * never an eligible vendor engine.
   */
  engineProvider: EligibleEngineProviderId | typeof LOCAL_ENGINE | null;
  /** No key stored: selecting opens settings instead of choosing a model. */
  locked: boolean;
  /**
   * أين يُدخَل مفتاح هذا الصفّ فعلاً — على الصفوف المقفولة وحدها (B-413).
   *
   * الصفّ المقفول يَعِد بحقلٍ عند الضغط، فالوجهة جزءٌ من الوعد لا تفصيلُ عرض.
   */
  credentialDestination?: CredentialDestination;
  /**
   * وضع الاتصال المكتشَف لهذا المزوّد: مفتاح API، اشتراك OAuth، أو الاثنان.
   * يُعرض بجانب اسم النموذج كشارة توضيحية.
   */
  authMode?: 'api_key' | 'subscription_oauth' | 'both' | null;
};

/**
 * أين تُدخَل قيمةُ اعتمادٍ ينقص — **الشركةُ تُسمّى، والمنزل واحد** (‏B-413 ثم
 * T-1219).
 *
 * العطل الذي أوجب هذه الدالّة: الصفّ المقفول تحت مجموعة Claude كان يرسل
 * `{ agent: 'claude', category: 'account' }`، أي **الجسم** الذي يظهر الصفّ تحته.
 * فمن ضغط «أضف مفتاح GLM» هبط على صفحةٍ لا حقلَ فيها لـZ.AI ولا رسالةَ تقول أين
 * ذهب. والاعتماد ليس ملكَ الجسم الذي يصرفه أصلاً: هو ملكُ **شركته**.
 *
 * وT-1219 أنهى نصف السؤال: لم يعد للشركة «منزلٌ» يُحسب — كلُّ حقلٍ في تبويب
 * «المورّدون والاعتمادات» وحده. فبقي من هذا النوع ما يُفيد فعلاً: **أيّ شركة**،
 * وهو ما يتحقّق به الحارس أن الوجهة المُعلَنة تحمل حقلها بالفعل. وحقلُ `agent`
 * سقط لأنه كان يحمل جواباً صار ثابتاً — وحقلٌ ثابتٌ في نوع هو دعوةٌ إلى أن يقرأه
 * سطحٌ ثالث ويخالفه.
 */
export type CredentialDestination = {
  /** الشركة المالكة للمفتاح — بها يتحقّق الحارس أن الوجهة تحمل حقلها فعلاً. */
  companyId: string;
};

/** الوجهة لموضع اعتمادٍ بعينه، أو `null` حين لا موضع لهذا المفتاح أصلاً. */
export function destinationForSlot(
  slot: { provider: string; target?: string } | null,
): CredentialDestination | null {
  if (!slot) return null;
  const vendor = vendorForSlot(slot.provider, slot.target);
  if (!vendor) return null;
  return { companyId: vendor.companyId };
}

/** الوجهة لزوج (جسم × محرّك) — نفس مسار لوح المحرّكات: الموضع ثم الشركة ثم منزلها. */
export function engineCredentialDestination(
  body: string,
  engine: string,
): CredentialDestination | null {
  return destinationForSlot(engineKeySlot(body, engine as EngineAxisId));
}

/**
 * الوجهة لمجموعةِ جسمٍ مقفولة (زرّ «أضف مفتاح <المزوّد>» فوق صفوف المجموعة):
 * موضعُ الجسم نفسه هو `{provider: body}`، وشركتُه هي التي تُسأل عن منزلها. فمجموعة
 * `glm` المقفولة — لو ظهرت — تقود إلى حساب OpenCode لا إلى صفحةٍ بلا بلاطة.
 */
export function bodyCredentialDestination(body: string): CredentialDestination | null {
  // dsh (T-2086) spends the member's DeepSeek key — the server's credential
  // gate checks provider 'deepseek' — so its locked group leads to that slot.
  return destinationForSlot({ provider: body === 'dsh' ? 'deepseek' : body });
}

/**
 * Upstream provider prefixes inside opencode's own catalog (`provider/slug`).
 * `glm` is OUR governed carrier block in opencode.json, so it resolves to the
 * z.ai host and the operator's own key; `opencode` is Zen, which bills against a
 * balance (`opencode/glm-5.2` answers 401 "No payment method" without one —
 * measured, and the reason B-219 had to qualify the labels at all).
 */
const OPENCODE_UPSTREAM = {
  glm: { key: 'yourKey', vars: () => ({ host: engineProviderHost('glm') ?? 'z.ai' }) },
  opencode: { key: 'zen', vars: () => ({}) },
  /**
   * `qwen-plan/*` — the Alibaba Coding Plan key routed through the OpenCode
   * carrier (owner decision 2026-09-28, replacing the standalone Qwen body's
   * own login). Same shape as `glm`: the operator's own key, named by host.
   */
  'qwen-plan': { key: 'yourKey', vars: () => ({ host: 'Alibaba Cloud' }) },
} as const;

/** The engine sentence for a body's own, native engine. */
const NATIVE_ENGINE: Partial<Record<LLMProvider, { key: string; vars: Record<string, string> }>> = {
  claude: { key: 'subscription', vars: { engine: 'Anthropic' } },
  codex: { key: 'subscription', vars: { engine: 'OpenAI' } },
  antigravity: { key: 'subscription', vars: { engine: 'Antigravity' } },
  dsh: { key: 'apiKey', vars: { engine: 'DeepSeek' } },
};

/**
 * Vendor spellings OpenCode accepts as aliases of a canonical id (S8): the guarded
 * spawn path maps them all to one vendor, so the picker lists the canonical one only.
 */
const NON_CANONICAL_UPSTREAMS: ReadonlySet<string> = new Set(['moonshotai', 'moonshotai-cn', 'moonshot-cn']);

/** The key-status slot that links each unified OpenCode upstream (ADR-200 S8). */
const UPSTREAM_KEY_STATUS: Readonly<Record<string, string>> = {
  moonshot: 'kimi',
  deepseek: 'deepseek',
  glm: 'glm',
};

export type RowsOptions = {
  /**
   * ADR-200 S9, unified key mode: list only cells that are supported AND linked
   * for the caller. A vendor without a key is absent from the picker, not
   * greyed; the engines page is the one place that says it needs a key.
   */
  hideUnlinked?: boolean;
  /** ADR-273: the account each body runs on, where the server names one. */
  accounts?: AccountsInUse;
  /**
   * T-2274: the model in use. Given, a body whose level is part of the model id lists each model
   * once, on this level. Left out (favourites), every id keeps its own row.
   */
  foldFor?: string;
};

/** Whether an OpenCode option belongs in the list: canonical id, and linked when asked. */
function opencodeOptionListed(
  option: ProviderModelOption,
  keyStatuses: Partial<Record<string, boolean>>,
  hideUnlinked: boolean,
): boolean {
  const { upstream } = splitOpenCodeId(option.value);
  const lower = upstream.toLowerCase();
  const aliasOfCanonical = NON_CANONICAL_UPSTREAMS.has(lower) || (lower in UPSTREAM_KEY_STATUS && upstream !== lower);
  if (aliasOfCanonical) return false;
  const keyed = UPSTREAM_KEY_STATUS[upstream];
  return !(hideUnlinked && keyed && !keyStatuses[keyed]);
}

const splitOpenCodeId = (id: string): { upstream: string; slug: string } => {
  const at = id.indexOf('/');
  return at < 0 ? { upstream: '', slug: id } : { upstream: id.slice(0, at), slug: id.slice(at + 1) };
};

/** The engine descriptor for one model id under one body, on the account in use when it is known. */
function engineFor(body: LLMProvider, modelId: string, account?: AccountsInUse[string]): PickerRow['engine'] {
  if (body === 'opencode') {
    const { upstream } = splitOpenCodeId(modelId);
    if (/^nassaj_local_[a-f0-9]{32}$/.test(upstream)) {
      return { key: 'local', vars: {} };
    }
    const known = OPENCODE_UPSTREAM[upstream as keyof typeof OPENCODE_UPSTREAM];
    if (known) {
      return { key: known.key, vars: known.vars() };
    }
    // An upstream we have not characterised: name it and claim nothing else.
    return { key: 'upstream', vars: { engine: upstream || 'opencode' } };
  }

  const native = NATIVE_ENGINE[body];
  if (native?.key === 'subscription' && account?.kind === 'api_key') return { ...native, key: 'apiKey' };
  // «Your subscription» is not said of one another member shares.
  if (native?.key === 'subscription' && account?.isShared) return { ...native, key: 'upstream' };
  return native ?? { key: 'upstream', vars: { engine: body } };
}

/**
 * Rows for one body.
 *
 * For the Claude body the engine axis is folded in HERE rather than appended as
 * a separate group: its own models first, then one block per eligible engine
 * (ADR-073 `ELIGIBLE_ENGINE_PROVIDERS`) — the engine's models when a key is
 * stored, or a single locked row pointing at settings when it is not.
 *
 * @param body the group being rendered.
 * @param catalog per-provider model catalogs (live or embedded fallback).
 * @param keyStatuses which engines have a stored key.
 */
export function rowsForBody(
  body: LLMProvider,
  catalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>,
  keyStatuses: Partial<Record<string, boolean>>,
  authModes?: Partial<Record<string, 'api_key' | 'subscription_oauth' | 'both' | null>>,
  options: RowsOptions = {},
): PickerRow[] {
  /**
   * `qwen-plan/*` options are dropped client-side when no Alibaba Coding Plan
   * key is stored (owner decision 2026-09-28). The server is expected to filter
   * its own catalog answer the same way; this is defense in depth, not the only
   * gate — the same pattern as the `glm` needsKey row below for the Claude body.
   */
  const ownUnfiltered: ProviderModelOption[] = catalog[body]?.OPTIONS ?? [];
  const qwenFiltered = body === 'opencode' && !keyStatuses.qwen
    ? ownUnfiltered.filter((option) => splitOpenCodeId(option.value).upstream !== 'qwen-plan')
    : ownUnfiltered;
  const own = body === 'opencode'
    ? qwenFiltered.filter((option) => opencodeOptionListed(option, keyStatuses, options.hideUnlinked === true))
    : qwenFiltered;
  const listed = options.foldFor !== undefined && getProviderCapabilities(body).effort.fromModel
    ? foldLevels(own, options.foldFor)
    : own;
  const bodyAuthMode = authModes?.[body];
  const rows: PickerRow[] = listed.map((option) => ({
    key: `${body}:${option.value}`,
    model: option.value,
    ...(listed !== own && { levelKeywords: levelsOf(own, option.value).map(({ level }) => level) }),
    label: option.label,
    description: option.description === 'local' ? undefined : option.description,
    engine: engineFor(body, option.value, options.accounts?.[body]),
    engineProvider: null,
    locked: false,
    authMode: bodyAuthMode ?? undefined,
  }));

  if (body !== 'claude') {
    return rows;
  }

  for (const engine of ELIGIBLE_ENGINE_PROVIDERS) {
    const name = engineProviderLabel(engine);
    const host = engineProviderHost(engine) ?? name;

    if (!keyStatuses[engine]) {
      if (options.hideUnlinked) continue;
      rows.push({
        key: `claude:engine:${engine}:locked`,
        model: '',
        label: name,
        engine: { key: 'needsKey', vars: { engine: name, host } },
        engineProvider: engine,
        locked: true,
        // ‏B-413 — الوجهة تُحمَل على الصفّ لا تُستنتج عند الضغط: هذا الصفّ نفسه هو
        // ما يَعِد بحقلٍ، فالوعد والوجهة يُولدان معاً أو يكذب أحدهما على الآخر.
        credentialDestination: engineCredentialDestination(body, engine) ?? undefined,
      });
      continue;
    }

    for (const option of catalog[engine]?.OPTIONS ?? []) {
      rows.push({
        key: `claude:engine:${engine}:${option.value}`,
        model: option.value,
    ...(listed !== own && { levelKeywords: levelsOf(own, option.value).map(({ level }) => level) }),
        label: option.label,
        description: option.description,
        engine: { key: 'yourKey', vars: { host } },
        engineProvider: engine,
        locked: false,
      });
    }
  }

  return rows;
}
