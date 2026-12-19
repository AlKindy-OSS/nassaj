/**
 * استخراج الاستهلاك من مزوّد يحفظه في **قاعدة SQLite** لا في JSONL (‏opencode).
 *
 * هذه الطبقة توأم `usage-extractors.ts` شكلاً ومسؤوليةً: تُخرج نفس
 * `SessionUsage` بنفس عدّادات `TokenTotals`، ويتولّى `cost-calculator` تسعيرها.
 * لا سعر واحد هنا ولا معادلة — الفصل نفسه المقصود في ADR-078.
 *
 * كل قاعدة أدناه **مقيسة على قاعدة هذا الجهاز الحيّة** (2026-07-28)، لا
 * مفترَضة من توثيق:
 *
 *  • **القراءة للقراءة فقط.** هذه قاعدة تطبيق آخر قد يكتب فيها الآن.
 *    كل فتح هنا `{ readonly: true, fileMustExist: true }`، وكل اتصال يُغلق في
 *    `finally`. قفلٌ منّا على قاعدة حيّة يُعطِّل جلسة جارية لغيرنا.
 *
 *  • **‏`cost` الجاهز لدى opencode لا يُصدَّق.** الصفّ الحقيقي
 *    `ses_synthetic_059f6304…` يحمل `cost = 0` بينما توكنزه ‏43,803 مدخلاً و163,776
 *    قراءةً من المخبّأ. الأخذ به يطبع «0.00$» على محادثة كاملة — وهو بالضبط
 *    الرقم المُلفَّق الذي يمنعه ADR-078. القاعدة: **نُسعِّر التوكنز بجدولنا
 *    دائماً**، ونموذجٌ خارج الجدول يُدرَج في `unpricedModels` لا يُصفَّر. وميزة
 *    ثانية للقاعدة: كل مبلغ في نسّاج يبقى منسوباً لـ`PRICES_AS_OF` واحد، فلا
 *    يختلط سعر جدولنا بسعر مزوّد بتاريخ مجهول.
 *
 *  • **‏opencode حامل (carrier)**: عمود `model` نصٌّ JSON
 *    (`{"id":"glm-5.2","providerID":"glm"}`) يسمّي **النموذج الأصلي** لا
 *    «opencode». فالكلفة تُنسب إليه، والاسم المعروض `<providerID>/<id>` —
 *    و`normalizeModelId` يُسقط البادئة عند المطابقة، فيُسعَّر `glm/glm-5.2`
 *    بسعر `glm-5.2` ويظهر `opencode/big-pickle` غير مُسعَّر باسمه كاملاً.
 *
 *  • **‏`reasoning` لدى opencode بندٌ مستقلّ عن `output`** — لا جزء منه:
 *    رسالة حقيقية فيها `output:128` و`reasoning:553`، والتفكير أكبر من
 *    المخرجات فيستحيل أن يكون داخلها؛ و`total` يساوي مجموع البنود الخمسة في
 *    كل رسالة مقيسة. ⇒ المخرجات المُحاسَبة = `output + reasoning`.
 *
 *  • **‏`input` لا يشمل المخبّأ** (بخلاف كودكس): صفّ حقيقي فيه
 *    `input = 5008` و`cache_read = 6784`، والمدخلات أصغر من القراءة فيستحيل
 *    أن تكون شاملةً لها. ⇒ لا طرح هنا، بخلاف `extractCodexSessionUsage`.
 *
 *  • **النسبة الزمنية**: ‏opencode يحفظ **رسالةً رسالةً** بطابع لكل واحدة ⇒
 *    نافذة الدورة تُرشَّح بطابع الرسالة تماماً كما في كلود.
 */

import { stat } from 'node:fs/promises';

import { resolveOpenCodeDatabasePathForUser } from '@/modules/providers/list/opencode/opencode-home.js';
import {
  type OpenCodeStoreHandle,
  type OpenCodeStoreOpening,
  openOpenCodeStore,
} from '@/modules/providers/list/opencode/opencode-store.js';

import { emptyTotals, type ModelUsage, type SessionUsage, type UsageWindow } from './usage-extractors.js';

// ---------------------------------------------------------------------------
// العقد
// ---------------------------------------------------------------------------

/** نتيجة محادثة واحدة: إمّا قياس، وإمّا سببٌ مكتوب لغيابه. لا حالة ثالثة. */
export type DbSessionUsageOutcome =
  | { available: true; usage: SessionUsage }
  | { available: false; reason: string };

/** نتيجة مسح دورة: كل المحادثات المساهمة داخل النافذة، أو سبب الغياب. */
export type DbCycleUsageOutcome =
  | { available: true; sessions: SessionUsage[] }
  | { available: false; reason: string };

/** بصمة قاعدة على القرص — مفتاح إبطال الكاش لدى المستدعي. */
export type DatabaseSignature = { newestMs: number; size: number };

const missingDatabaseReason = (provider: string, databasePath: string): string =>
  `No ${provider} usage database was found at ${databasePath}, so cost cannot be measured.`;

// ---------------------------------------------------------------------------
// مسارات القواعد (نفس سابقة العزل لكل مستخدم)
// ---------------------------------------------------------------------------

/**
 * قاعدة opencode لهذا المستخدم. تمرّ عبر `resolveOpenCodeDatabasePathForUser`
 * لا باشتقاق مسار جديد: هي نفسها التي يستعملها المُزامِن والمراقب، فلا يقرأ
 * حاسب الكلفة قاعدةً غير التي فُهرست منها المحادثات (عطب B-152 حرفياً).
 */
export function resolveOpenCodeCostDatabasePath(userId: string | number | null): string {
  return resolveOpenCodeDatabasePathForUser(userId);
}

/**
 * بصمة قاعدة SQLite = أحدث تعديل ومجموع أحجام (الملف + `-wal` + `-shm`).
 * ملفّا WAL ليسا زينةً هنا: opencode يكتب في WAL دقائق طويلة قبل أن يمسّ
 * `opencode.db` نفسه، فبصمة الملف وحده تُجمّد الرقم على قيمة قديمة.
 */
export async function databaseSignature(databasePath: string): Promise<DatabaseSignature | null> {
  let newestMs = 0;
  let size = 0;
  let found = false;

  for (const candidate of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) {
        continue;
      }
      if (candidate === databasePath) {
        found = true;
      }
      newestMs = Math.max(newestMs, info.mtimeMs);
      size += info.size;
    } catch {
      // ‏-wal/-shm يغيبان حين لا كاتب — غيابهما حالة طبيعية لا خطأ.
    }
  }

  return found ? { newestMs, size } : null;
}

// ---------------------------------------------------------------------------
// فتح للقراءة فقط
// ---------------------------------------------------------------------------

/** سبب الغياب حين رحّلت نسخةٌ أحدث من OpenCode المثبّت القاعدةَ (ADR-268 §5). */
const STORE_AHEAD_REASON =
  'This OpenCode database was migrated by a newer OpenCode than the one installed, so its cost cannot be measured.';

/**
 * يفتح القاعدة **للقراءة فقط ودون إنشاء** بقارئ جيلها (ADR-268 §5: بعد الترحيل
 * تُقرأ جداول الجيل الثاني وحدها، والقديمة مجمّدة لا تُقرأ). القاعدة الغائبة أو
 * التالفة تعود `null` لا استثناءً: نافذة الكلفة جزء من شاشة المحادثة، ولا يجوز
 * أن يُسقطها غياب أداة خارجية. ويضمن الإغلاق مهما خرج الاستعلام.
 */
function withReadOnlyStore<T>(
  databasePath: string,
  run: (store: OpenCodeStoreHandle) => T,
): T | { refused: true } | null {
  let opened: OpenCodeStoreOpening;
  try {
    opened = openOpenCodeStore(databasePath);
  } catch {
    return null;
  }
  if (!opened.ok) {
    return { refused: true };
  }
  try {
    return run(opened.store);
  } catch {
    return null;
  } finally {
    opened.store.db.close();
  }
}

/** نتيجة المحاولة: القياس، أو سبب الرفض، أو سبب غياب القاعدة. */
function outcomeOf<T extends { available: boolean }>(
  outcome: T | { refused: true } | null,
  databasePath: string,
): T | { available: false; reason: string } {
  if (outcome === null) {
    return { available: false, reason: missingDatabaseReason('OpenCode', databasePath) };
  }
  return 'refused' in outcome ? { available: false, reason: STORE_AHEAD_REASON } : outcome;
}

const withinWindow = (timestampMs: number, window?: UsageWindow): boolean => {
  if (!Number.isFinite(timestampMs)) {
    // صفّ بلا طابع صالح لا يُنسب إلى نافذة بعينها (لا يُحشر في الشهر الجاري).
    return !window || (window.since === undefined && window.until === undefined);
  }
  if (window?.since !== undefined && timestampMs < window.since) {
    return false;
  }
  return !(window?.until !== undefined && timestampMs >= window.until);
};

const readNumber = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

// ---------------------------------------------------------------------------
// opencode
// ---------------------------------------------------------------------------

type OpenCodeSessionRow = { id: string; parent_id: string | null; model: string | null; time_updated: number };
type OpenCodeMessageRow = { session_id: string; time_created: number; data: string };

/**
 * اسم النموذج كما يُعرض ويُسعَّر: `<providerID>/<modelID>` حين يُعرف الحامل.
 * البادئة ليست حشواً — هي التي تُظهر أن `big-pickle` نموذج opencode نفسه لا
 * نموذجٌ نسي أحدهم تسعيره؛ و`normalizeModelId` يُسقطها قبل المطابقة فلا تمنع
 * تسعير `glm/glm-5.2`.
 */
const openCodeModelLabel = (providerId: unknown, modelId: unknown): string => {
  const model = typeof modelId === 'string' ? modelId.trim() : '';
  if (!model) {
    return '';
  }
  const provider = typeof providerId === 'string' ? providerId.trim() : '';
  return provider ? `${provider}/${model}` : model;
};

/** نموذج الجلسة الافتراضي: عمود `model` نصُّ JSON لا اسمٌ مجرّد. */
function openCodeSessionModel(raw: string | null): string {
  if (!raw) {
    return '';
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? openCodeModelLabel(parsed.providerID, parsed.id) : '';
  } catch {
    return '';
  }
}

/**
 * يجمع رسائل مجموعة جلسات (الأمّ وأبناؤها) في `SessionUsage` واحد.
 * التجميع لكل نموذج لا لكل جلسة: محادثة واحدة قد تبدّل النموذج في منتصفها،
 * ونسبتها كلّها إلى نموذج الجلسة الأخير تُسعّر أدوارها القديمة بسعر خاطئ.
 */
function accumulateOpenCodeMessages(
  { db, relations }: OpenCodeStoreHandle,
  sessionIds: string[],
  rootId: string,
  fallbackModel: string,
  window?: UsageWindow,
): SessionUsage {
  const byModel = new Map<string, ModelUsage>();
  let subagentRequests = 0;

  const statement = db.prepare<[string], OpenCodeMessageRow>(
    `SELECT session_id, time_created, data FROM ${relations.messages} AS m WHERE session_id = ?`,
  );

  for (const sessionId of sessionIds) {
    for (const row of statement.all(sessionId)) {
      if (!withinWindow(readNumber(row.time_created), window)) {
        continue;
      }

      let message: unknown;
      try {
        message = JSON.parse(row.data);
      } catch {
        continue; // صفّ تالف لا يُسقط المحادثة كلّها.
      }
      if (!isRecord(message) || message.role !== 'assistant') {
        continue;
      }

      const tokens = isRecord(message.tokens) ? message.tokens : null;
      if (!tokens) {
        continue; // رسالة بلا عدّاد (دور لم يكتمل) — لا تُحتسب ولا تُلفَّق.
      }

      const cache = isRecord(tokens.cache) ? tokens.cache : null;
      const input = readNumber(tokens.input);
      // ‏reasoning بندٌ مستقلّ لدى opencode (مقيس) ⇒ يُحاسَب مخرجاتٍ.
      const output = readNumber(tokens.output) + readNumber(tokens.reasoning);
      const cacheRead = readNumber(cache?.read);
      const cacheWrite = readNumber(cache?.write);
      if (input + output + cacheRead + cacheWrite === 0) {
        continue; // رسالة بعدّادات صفرية لا تُعدّ طلباً ولا تصنع نموذجاً وهمياً.
      }

      const model = openCodeModelLabel(message.providerID, message.modelID) || fallbackModel;
      if (!model) {
        continue; // بلا اسم نموذج لا تسعير ممكن ولا اسم يُعرض «غير مُسعَّر».
      }

      const current = byModel.get(model) ?? { model, totals: emptyTotals(), requests: 0 };
      current.totals.input += input;
      current.totals.output += output;
      // لا تقسيم 5د/ساعة في بيانات opencode ⇒ الكل على 5 دقائق، وهو الافتراضي
      // الرسمي لعمر المخبّأ (نفس قاعدة مُستخرِج كلود عند غياب التفصيل).
      current.totals.cacheWrite5m += cacheWrite;
      current.totals.cacheRead += cacheRead;
      current.requests += 1;
      byModel.set(model, current);

      if (row.session_id !== rootId) {
        subagentRequests += 1;
      }
    }
  }

  return {
    provider: 'opencode',
    perModel: [...byModel.values()],
    subagentRequests,
    workDurationMs: null,
    skipped: { synthetic: 0, duplicates: 0 },
  };
}

/**
 * أبناء الجلسة تنازلياً. جلسات الوكلاء الفرعيين لدى opencode صفوف مستقلّة
 * يربطها `parent_id`، فإغفالها يُسقط عملهم من الفاتورة كما يُسقطه إغفال مجلّد
 * `subagents/` لدى كلود.
 */
function collectOpenCodeSessionTree({ db, relations }: OpenCodeStoreHandle, rootId: string): string[] {
  const children = db.prepare<[string], { id: string }>(`SELECT id FROM ${relations.sessions} AS s WHERE parent_id = ?`);
  const collected = [rootId];
  const seen = new Set([rootId]);

  for (let index = 0; index < collected.length; index += 1) {
    for (const child of children.all(collected[index])) {
      if (!seen.has(child.id)) {
        seen.add(child.id);
        collected.push(child.id);
      }
    }
  }

  return collected;
}

/** استهلاك محادثة opencode واحدة (ومعها وكلاؤها الفرعيون). */
export function extractOpenCodeSessionUsage(
  databasePath: string,
  sessionId: string,
  window?: UsageWindow,
): DbSessionUsageOutcome {
  const outcome = withReadOnlyStore(databasePath, (store): DbSessionUsageOutcome => {
    const row = store.db
      .prepare<[string], OpenCodeSessionRow>(
        `SELECT id, parent_id, model, time_updated FROM ${store.relations.sessions} AS s WHERE id = ?`,
      )
      .get(sessionId);

    if (!row) {
      return {
        available: false,
        reason: 'This conversation is no longer in the OpenCode database, so its cost cannot be measured.',
      };
    }

    const tree = collectOpenCodeSessionTree(store, row.id);
    return {
      available: true,
      usage: accumulateOpenCodeMessages(store, tree, row.id, openCodeSessionModel(row.model), window),
    };
  });

  return outcomeOf(outcome, databasePath);
}

/**
 * كل محادثات opencode المساهمة داخل النافذة.
 *
 * المسح يبدأ من الجلسات الجذرية وحدها (`parent_id IS NULL`) لأن الأبناء
 * يُحتسبون تحت آبائهم — عدّهم مرّتين يضاعف فاتورة الوكلاء. والجلسة التي لم
 * تُلمَس منذ بداية الدورة (`time_updated < since`) لا تُفتح رسائلها أصلاً:
 * لا رسالة فيها يمكن أن تحمل طابعاً داخل النافذة، وهي نفس قفزة `stat` في
 * مسار كلود.
 *
 * ويشمل المسح محادثات أُنشئت خارج نسّاج (‏TUI) ما دامت في نفس القاعدة —
 * وهذا صواب لا تسامح: مجموع الدورة مجموع ما استُهلك على ذلك الاعتماد.
 */
export function collectOpenCodeCycleUsage(databasePath: string, window: UsageWindow): DbCycleUsageOutcome {
  const outcome = withReadOnlyStore(databasePath, (store): DbCycleUsageOutcome => {
    const roots = store.db
      .prepare<[], OpenCodeSessionRow>(
        `SELECT id, parent_id, model, time_updated FROM ${store.relations.sessions} AS s WHERE parent_id IS NULL`,
      )
      .all();

    const sessions: SessionUsage[] = [];
    for (const root of roots) {
      if (window.since !== undefined && readNumber(root.time_updated) < window.since) {
        continue;
      }
      const tree = collectOpenCodeSessionTree(store, root.id);
      const usage = accumulateOpenCodeMessages(store, tree, root.id, openCodeSessionModel(root.model), window);
      if (usage.perModel.length > 0) {
        sessions.push(usage);
      }
    }

    return { available: true, sessions };
  });

  return outcomeOf(outcome, databasePath);
}
