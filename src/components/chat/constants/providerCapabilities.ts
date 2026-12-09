import {
  COORDINATION_ENFORCEMENT,
  type CoordinationEnforcement,
  type CoordinationLevel,
} from '../../../../shared/coordinationDirectives';
import type { ActiveBodyProvider } from '../../../types/app';
import type { PermissionMode } from '../types/types';

// يُعاد التصدير من مصدره المشترك بدل إعادة تعريفه هنا: نفس الاتحاد يقرؤه الخادم
// والواجهة، فلا يزحف أحدهما عن الآخر.
export type { CoordinationEnforcement, CoordinationLevel };

/**
 * T-904 (روح ADR-047، م0) — واصف قدرات واجهة المُؤلِّف لكل مزوّد. المصدر
 * الوحيد المعتمد لكل "provider === 'x'" التي كانت مبعثرة في ChatComposer.tsx
 * و useChatProviderState.ts. القيم أدناه تُعيد سلوك اليوم حرفياً 1:1 — هذا
 * الملف لا يغيّر أي سلوك بذاته، فقط يجمع الشروط القائمة في مكان واحد.
 *
 * القاعدة الحاكمة (قرار المالك T-904): يُستهلك عبر `displayProvider` (مزوّد
 * الجلسة المفتوحة = selectedSession?.__provider ?? provider العام) لا
 * `provider` العام وحده، فتبقى أدوات جلسة claude ثابتة مهما تغيّر الاختيار
 * العام؛ الاختيار العام يؤثّر فقط على جلسة جديدة (لا selectedSession بعد).
 *
 * نطاق T-904: effort/tokenCounter/command.supportsImages/permissions/quota
 * فقط (ما تستهلكه ChatComposer/useChatProviderState/أشرطة الحصة). تعميم
 * مكافئات هرمز الفعلية (reasoning_effort حقيقي، حصة حيّة…) مؤجَّل لما بعد
 * T-905 — لا تُستنتج هنا قيم "true" غير مثبتة خادمياً اليوم.
 *
 * T-905 يضيف حقلين فقط: effort.modes (مجموعة فرعية اختيارية من هويّات
 * effortModes حين لا يطابق المزوّد مجموعة claude الكاملة) وposture.supported
 * (زر معلومات السقف الفعلي — sandbox/شبكة — بجانب زرّ وضع الأذونات؛ codex
 * فقط اليوم لأنه المزوّد الوحيد ذو سقف قابل للتباين الفعلي بين الأوضاع).
 */

export interface ProviderUiCapabilities {
  /** مطابق للقيمة الممرَّرة — يبقى كما هي حتى لمزوّد غير معروف. */
  id: string;
  /**
   * اسم عرض إنجليزي مختصر (تسمية تقنية، ليس نصاً مترجَماً). يُستهلك عبر
   * getProviderDisplayName المصدَّرة أدناه في أربعة مواضع (T-224 م0):
   * ProviderSelectionEmptyState، وChatInterface×2، وMessageComponent.
   * المزوّدات غير المُدرَجة تعرض اسمها الخام (لا «Claude») عبر safeFallbackCapabilities.
   */
  displayName: string;
  /**
   * منتقي التفكير/الجهد (ThinkingModeSelector + شارة ULTRACODE). `modes`
   * (اختياري) يحصر القائمة على هويّات effortModes بعينها — غيابه يعني القائمة
   * الكاملة (سلوك claude الحالي بلا تغيير). عند supported=false يُتجاهل modes.
   */
  effort: { supported: boolean; modes?: string[] };
  /** عدّاد التوكنز/تعفّن السياق (TokenUsageSummary). */
  tokenCounter: { supported: boolean };
  /** شكل أمر الإرسال ذو الصلة بالمُؤلِّف (تلميح إرفاق الملفات/الصور). */
  command: { supportsImages: boolean };
  /** أوضاع الأذونات المتاحة فعلياً لهذا المزوّد (getPermissionModesForProvider سابقاً). */
  permissions: { modes: PermissionMode[] };
  /**
   * أي سطح حصّة/فوترة يليق بهذا المزوّد في الشريط العلوي والشريط الجانبي المطويّ.
   *
   * - `isClaudeAccount` — هل أشرطة C/W/S/O (استخدام حساب Claude) تطابق مزوّد
   *   هذه الجلسة فعلاً. يبقى كما كان: كل مستهلكيه يعنون به هذا السؤال بعينه.
   * - `surface` — الواصف المُميَّز الذي أضافته المرحلة 2 (شرط A1 من المراجعة
   *   النقدية: مصدرٌ واحد يستهلكه الهيدر والشريط الجانبي معاً، لا شرطٌ مكرَّر في
   *   كلٍّ منهما):
   *     • `claude-windows` — نوافذ استخدام حساب Claude (‏claude وحده).
   *     • `provider-windows` — نوافذ حصّة يعلنها المزوّد نفسه عبر endpoint
   *       رسمي (جولة توثيق 2026-07-30): ‏codex عبر ChatGPT backend، وglm عبر
   *       مراقبة z.ai. وحين يتعذّر المصدر (توكن بائت، شبكة) **يسقط العرض إلى
   *       `cycle`** إن كانت للمزوّد مرساة مُكتشَفة — لا يُختلق رقم ولا يُعرض صفر.
   *     • `cycle` — دورة تجديد الاشتراك (بلا مبلغ أبداً). تُعرض **فقط** حين
   *       يُرسل الخادم صفّاً لهذا المزوّد بمرساة `detected`/`manual`؛ ومرساةٌ
   *       `unknown`/`derived` أو غياب الصفّ ⇒ لا شيء. القرار بيانيّ لا مُثبَّت
   *       في الكود: مزوّدٌ بمفتاح API لا مرساة له فيصمت من تلقاء البيانات.
   *     • `none` — لا سطح: مزوّد لا يظهر في `SUBSCRIPTION_PROVIDERS` خادمياً
   *       (‏sakana) أو مزوّد مجهول ⇒ لا صفّ له أصلاً ولا وعد به.
   *
   * ما لا يوجد هنا عن قصد: أي سطح يعرض **مبلغاً**. المبلغ لاشتراكٍ ثابت «قيمة
   * مكافئة بأسعار API لا مالٌ مفوتَر»، والسطر في هيدر لا يتّسع لهذا التحفّظ ولا
   * لختم `pricesAsOf` — فيُقرأ فاتورةً. المبالغ تبقى في لوحة الاشتراكات حيث
   * يفتح المستخدم القسم طالباً لها.
   */
  quota: {
    isClaudeAccount: boolean;
    surface: 'claude-windows' | 'provider-windows' | 'cycle' | 'none';
  };
  /** زرّ معلومات سقف الـsandbox/الشبكة الفعلي بجانب زرّ وضع الأذونات (T-894/T-905). */
  posture: { supported: boolean };
  /**
   * قناة «/btw» الجانبية (T-849): سؤال جانبي على سياق الجلسة يُنفَّذ خادمياً
   * كاستعلام مفروق (fork) وتُعرض إجابته في overlay — بلا مساس بالبث الجاري ولا
   * بسجل المحادثة. يدعمه Claude وCodex؛ غيرهما false فلا يتفعّل استثناء الإرسال
   * أثناء البث ولا اعتراض التوجيه.
   */
  sideChannel: {
    supported: boolean;
    /** Whether an answered side query can be promoted into a real conversation. */
    supportsFork?: boolean;
  };
  /** Saved reply forks; separate from /btw. Still requires an attested cutoff. */
  messageFork?: { supported: boolean };
  /**
   * T-2159 m3: the composer's subscription switcher (own vs a grantor's Claude
   * subscription, each with its quota). Claude only: the options endpoint and
   * the per-grantor quota exist for Claude alone. Absent = hidden.
   */
  credentialSwitch?: { supported: boolean };
  /**
   * KM-3/GL-8 (ADR-062): هل يملك هذا المزوّد وضعَ «وكيل» محكوماً خادمياً (native
   * CLI لـkimi، حامل OpenCode لـglm) إلى جانب سطح دردشته العادي عديم الأدوات؟ عند
   * supported=true يجوز للمُؤلِّف عرض مبدّل دردشة⇄وكيل، وقيمته «agent» تتدفّق
   * `options.mode==='agent'` إلى seam التوجيه. `flag` (اختياري) اسم علم الأسطول
   * المرئي للعميل (مفتاح import.meta.env بادئته VITE_) الذي يجب أن يكون مسلَّحاً
   * كي يُعرَض السطح — غيابه = يُعرَض دائماً عند الدعم. الخادم يفرض البوّابة نفسها
   * fail-closed مستقلاً، فعلمٌ عميلي بائت لا يفعّل سطحاً معطّلاً أبداً. الافتراض
   * OFF لـglm (المعلَّم بعلم): علمٌ غير مسلَّح ⇒ لا يُعرَض ⇒ سلوك اليوم بلا تغيير.
   */
  agentMode: { supported: boolean; flag?: string };
  /**
   * T-1315: مقود مستوى تنسيق الجلسة في شريط المؤلف.
   *
   * الموجة الثانية (قرار المالك 2026-08-17): المقود يظهر على **كل الأجساد** لا
   * على Claude وحده — لكن الواجهة تقول الحقيقة عن كلٍّ منها بدل أن تُسوّي بينها:
   *
   * - `supported` — هل تصل القيمة إلى محرّك هذا المزوّد أصلاً. `false` يعني لا
   *   مُشعِل تشغيل له على هذا النشر (‏sakana)، فيُخفى المقود لأنه بلا أثر.
   * - `enforcement` — **درجة** الأثر، وهي معروضة للمستخدم في لوحة المقود:
   *     • `mechanical` — المحرّك يمنع فعلاً (حدٌّ مقيسٌ له قارئ مُثبَت) + توجيه نصّي.
   *     • `textual`    — توجيه محقون في المطالبة فحسب؛ الامتثال سلوكي لا مضمون.
   *     • `none`       — لا قناة.
   *
   * الدليل لكل قيمة عند `COORDINATION_ENFORCEMENT` في
   * `shared/coordinationDirectives.ts` — وهو مصدرها الوحيد هنا، فلا ينفرط الواصف
   * عن الخادم. ترقيةٌ بلا دليل هي بعينها الادّعاءُ الذي أسقط الموجة الأولى
   * (‏docs/reviews/codex-t1-t2-critique-2026-08-10.md).
   */
  coordinationLevel: { supported: boolean; enforcement: CoordinationEnforcement };
  /**
   * T-1028 / B-247: هل يدعم هذا المزوّد تبديل النموذج وسط المحادثة عبر
   * `POST /api/providers/<id>/sessions/<sid>/active-model`؟
   * false = يُخفى مبدّل النموذج المدمج في شريط الأدوات. القيم:
   * - antigravity: true — agy يقبل --model فعلاً (مقيس على 1.1.9)، ويحذفه عند
   *   الاستئناف العادي فقط كي لا يتسرّب اختيار محادثة أخرى؛ أما التبديل الصريح
   *   من هذا المبدّل فيُقرأ عبر getChangedActiveModel (agy-cli.js:513-540).
   * - cursor/sakana: false — لا آلية active-model موثَّقة أو المزوّد يدير النموذج بنفسه.
   * - الباقون: true — نقطة النهاية تكتب المفتاح وresolveResumeModel يقرأه.
   */
  modelSwitch: { supported: boolean };
  /**
   * ADR-199: which neutral progress signals (`plan`, `subagent`) this provider's
   * adapter emits, and when. `live` = shown while running; `turn` = within
   * the turn, but only once settled or at turn end;
   * `history` = only after reload; `none` = never. The computed task bar shows
   * only when `plan !== 'none'`; the agent-declared `⏳ N%` line shows for any
   * provider because it is read from the agent's own text.
   */
  progress: ProgressCapability;
}

export type ProgressSignalTiming = 'live' | 'turn' | 'history' | 'none';
export interface ProgressCapability {
  plan: ProgressSignalTiming;
  subagents: ProgressSignalTiming;
}

const PROGRESS_NONE: ProgressCapability = { plan: 'none', subagents: 'none' };

/**
 * ADR-199 Decision 5: every server-registered provider (provider.registry.ts)
 * listed explicitly, including retired bodies that still open old sessions
 * through the fallback descriptor. Upgrade a value only with a real capture.
 * - claude: plan and subagents live (claude-progress.ts, P1).
 * - codex: plan live (todo_list); subagents live but anonymous (P4a).
 * - antigravity: plan and subagents once per turn (task.md, P5).
 * - opencode: plan live (each todowrite part settles at once); subagents
 *   `turn` — `run --format json` emits only settled parts, so a delegation
 *   appears when it finishes (Addendum B, Decisions 16–18).
 * - the rest: none until their adapters are proven.
 */
const PROGRESS_CAPABILITIES: Readonly<Record<string, ProgressCapability>> = Object.freeze({
  claude: { plan: 'live', subagents: 'live' },
  codex: { plan: 'live', subagents: 'live' },
  antigravity: { plan: 'turn', subagents: 'turn' },
  opencode: { plan: 'live', subagents: 'turn' },
  cursor: PROGRESS_NONE,
  deepseek: PROGRESS_NONE,
  glm: PROGRESS_NONE,
  sakana: PROGRESS_NONE,
  dsh: PROGRESS_NONE,
});

/** Progress capability for any provider id; unknown ids get `none`/`none`. */
export function getProgressCapability(id: string): ProgressCapability {
  return Object.prototype.hasOwnProperty.call(PROGRESS_CAPABILITIES, id) ? PROGRESS_CAPABILITIES[id] : PROGRESS_NONE;
}

// المجموعة الافتراضية لأي مزوّد لم يُخصَّص له سلوك أذونات خاص — مطابقة
// حرفياً لفرع else في getPermissionModesForProvider الأصلية.
const DEFAULT_PERMISSION_MODES: PermissionMode[] = [
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
];

/**
 * B-1707 (owner ruling 2026-10-28: every harness gets exactly Claude Code's
 * permissions and restrictions): Claude's mode set, shared by every body that
 * mirrors it so the two lists cannot drift. The server resolves the chosen mode
 * through Claude's own resolver (claude-permission-mode.js) before mapping it.
 */
const CLAUDE_PERMISSION_MODES: PermissionMode[] = [
  'default',
  'auto',
  'acceptEdits',
  'bypassPermissions',
  'plan',
];

/**
 * سقوط آمن لمزوّد غير مُدرَج في PROVIDER_UI_CAPABILITIES (مزوّد مستقبلي، أو
 * قيمة displayProvider نصّية غير متوقّعة إذ النوع في ChatComposer هو
 * `Provider | string`): كل القدرات الحسّاسة false/none، ما عدا الأذونات التي
 * تبقى مجموعة صالحة غير فارغة (['default']) كي لا يتعطّل دوّار الأذونات.
 *
 * `modelSwitch: false` هنا مقصود fail-closed للمزوّدات المجهولة: نقطة نهاية
 * active-model مكتوبة لمزوّد معروف فقط — مزوّد مستقبلي غير مُدرَج قد لا
 * ينفّذها أصلاً، ويُفضَّل إخفاء المبدّل على إظهار سلوك صامت.
 */
function safeFallbackCapabilities(id: string): ProviderUiCapabilities {
  return {
    id,
    displayName: id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Unknown',
    effort: { supported: false },
    tokenCounter: { supported: false },
    command: { supportsImages: false },
    permissions: { modes: ['default'] },
    // fail-closed أيضاً على سطح الحصّة: مزوّد مجهول لا صفّ دورة له خادمياً،
    // فوعدٌ بسطحٍ يُنتج مكوّناً يجلب ولا يعرض شيئاً أبداً.
    quota: { isClaudeAccount: false, surface: 'none' },
    posture: { supported: false },
    sideChannel: { supported: false },
    agentMode: { supported: false },
    // fail-closed: مزوّد مجهول لا مُشعِل له في الموزّع الخادمي، فلا قناة توصل
    // المستوى ولا درجةَ إنفاذٍ تُوعد بها. أضيقُ قيمة ممكنة.
    coordinationLevel: { supported: false, enforcement: 'none' },
    // fail-closed للمزوّد المجهول — انظر تعليق JSDoc أعلاه.
    modelSwitch: { supported: false },
    progress: getProgressCapability(id),
  };
}

// claude محايد حرفياً (بوابة الحياد AC-0.1 من PLAN-v1 §9/م0): القيم أدناه
// تُعيد سلوك اليوم بلا أي انحراف بصري أو سلوكي.
export const PROVIDER_UI_CAPABILITIES: Record<ActiveBodyProvider, ProviderUiCapabilities> = {
  claude: {
    id: 'claude',
    displayName: 'Claude',
    effort: { supported: true },
    tokenCounter: { supported: true },
    command: { supportsImages: true },
    permissions: { modes: CLAUDE_PERMISSION_MODES },
    quota: { isClaudeAccount: true, surface: 'claude-windows' },
    posture: { supported: false },
    // T-849: القناة الجانبية «/btw» — claude وحده يملك آلية الفرك (fork) اليوم.
    sideChannel: { supported: true, supportsFork: true },
    messageFork: { supported: true },
    credentialSwitch: { supported: true },
    // KM-3/GL-8: لا وضع وكيل محكوم لـclaude (سطحه أصلاً كامل الأدوات).
    agentMode: { supported: false },
    // ميكانيكي: CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH مقيس على CLI 2.1.226.
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.claude },
    // T-1028: تبديل النموذج وسط المحادثة — مدعوم (نقطة النهاية active-model تكتب المفتاح).
    modelSwitch: { supported: true },
    progress: getProgressCapability('claude'),
  },
  codex: {
    id: 'codex',
    displayName: 'Codex',
    // T-905: يفعّل ThinkingModeSelector للـcodex بمجموعة فرعية بلا max/ultracode
    // (لا مقابل لهما في ModelReasoningEffort). 'none' يبقى مضمَّناً — يعني حذف
    // الحقل فيُترك للجهد الافتراضي config.toml (medium)، مطابقاً معنى claude.
    effort: { supported: true, modes: ['none', 'low', 'medium', 'high', 'xhigh'] },
    tokenCounter: { supported: true },
    command: { supportsImages: false },
    permissions: { modes: ['default', 'acceptEdits', 'bypassPermissions'] },
    quota: { isClaudeAccount: false, surface: 'provider-windows' },
    // T-894/T-905: زرّ معلومات السقف الفعلي (sandbox/شبكة) بجانب زرّ وضع
    // الأذونات — codex وحده اليوم لأن نصوصه القديمة كانت تُضلِّل (ADR-058/T-884).
    posture: { supported: true },
    // Codex side queries fork the authorized App Server thread server-side.
    sideChannel: { supported: true, supportsFork: false },
    messageFork: { supported: true },
    agentMode: { supported: false },
    // نصّي لا ميكانيكي: `agents.max_depth` مثبَّت على 1 ضابطاً أمنياً (‏Gate 2 /
    // T-886) ولا يتحرّك مع المستوى؛ رفعه ينتظر إذن مالك مستقلاً.
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.codex },
    // T-1028: مدعوم — resolveResumeModel يقرأ المفتاح ويمرّره لـcodex.
    modelSwitch: { supported: true },
    progress: getProgressCapability('codex'),
  },
  opencode: {
    id: 'opencode',
    displayName: 'OpenCode',
    effort: { supported: false },
    tokenCounter: { supported: true },
    command: { supportsImages: false },
    // B-1707: Claude's exact mode set; the composer sends the chosen mode and
    // toolsSettings the way a Claude send does (useChatComposerState).
    permissions: { modes: CLAUDE_PERMISSION_MODES },
    quota: { isClaudeAccount: false, surface: 'cycle' },
    posture: { supported: false },
    sideChannel: { supported: false },
    // KM-3/GL-8: لا مبدّل «دردشة⇄وكيل» هنا لأن opencode وكيلٌ دائماً — لا سطح
    // دردشة عديم أدوات يقابله. وبعد طيّ GLM (قرار المالك 2026-07-26) يُبلَغ GLM
    // من هنا: نموذج `glm/*` داخل نماذج opencode، لا مزوّد مستقل.
    agentMode: { supported: false },
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.opencode },
    // T-1028: مدعوم — المعرِّف المؤهَّل (glm/glm-5.2) يُمرَّر حرفياً (T-1021/6be3c7ab).
    modelSwitch: { supported: true },
    progress: getProgressCapability('opencode'),
  },
  antigravity: {
    id: 'antigravity',
    displayName: 'Antigravity (agy)',
    effort: { supported: false },
    tokenCounter: { supported: false },
    command: { supportsImages: false },
    permissions: { modes: DEFAULT_PERMISSION_MODES },
    quota: { isClaudeAccount: false, surface: 'cycle' },
    posture: { supported: false },
    sideChannel: { supported: false },
    agentMode: { supported: false },
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.antigravity },
    // T-1028: مدعوم — changeActiveModel مُنفَّذ (antigravity-models.provider.ts:72-76).
    // agy يحذف --model عند الاستئناف العادي لكنه يقرأ التغيير الصريح عبر
    // getChangedActiveModel وinline switcher هذا تغييرٌ صريح (agy-cli.js:530-535).
    modelSwitch: { supported: true },
    progress: getProgressCapability('antigravity'),
  },
  deepseek: {
    id: 'deepseek',
    displayName: 'DeepSeek',
    effort: { supported: false },
    tokenCounter: { supported: false },
    command: { supportsImages: false },
    permissions: { modes: DEFAULT_PERMISSION_MODES },
    quota: { isClaudeAccount: false, surface: 'cycle' },
    posture: { supported: false },
    sideChannel: { supported: false },
    agentMode: { supported: false },
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.deepseek },
    // T-1028: مدعوم — نقطة النهاية active-model تكتب المفتاح.
    modelSwitch: { supported: true },
    progress: getProgressCapability('deepseek'),
  },
  glm: {
    id: 'glm',
    displayName: 'GLM',
    effort: { supported: false },
    tokenCounter: { supported: false },
    command: { supportsImages: false },
    permissions: { modes: DEFAULT_PERMISSION_MODES },
    quota: { isClaudeAccount: false, surface: 'provider-windows' },
    posture: { supported: false },
    sideChannel: { supported: false },
    // GL-8 (ADR-062): سطح GLM الوكيل يجري عبر حامل OpenCode المُبوَّب بعلم الأسطول
    // NASSAJ_OPENCODE_CARRIER (افتراضه OFF). لا يُعرَض المبدّل عميلياً إلا حين
    // يُسلَّح `VITE_NASSAJ_OPENCODE_CARRIER`؛ والخادم يفرض العلم نفسه fail-closed.
    //
    // يبقى الواصف كاملاً بعد طيّ GLM (قرار المالك 2026-07-26) لأن الجلسات
    // التاريخية المختومة `glm` ما تزال تُفتح وتُعرض وتُستأنف بوضع الوكيل عبر
    // الحامل؛ الاختيار الجديد لم يعد يمرّ من هنا (OpenCode + نموذج `glm/*`).
    agentMode: { supported: true, flag: 'NASSAJ_OPENCODE_CARRIER' },
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.glm },
    // T-1028: مدعوم للجلسات التاريخية glm — نقطة النهاية active-model تكتب المفتاح.
    modelSwitch: { supported: true },
    progress: getProgressCapability('glm'),
  },
  sakana: {
    id: 'sakana',
    displayName: 'Sakana',
    effort: { supported: false },
    tokenCounter: { supported: false },
    command: { supportsImages: false },
    permissions: { modes: DEFAULT_PERMISSION_MODES },
    // `none` لا `cycle`: ‏sakana مستبعَد من SUBSCRIPTION_PROVIDERS خادمياً
    // (‏subscription-config.service.ts — «مُعرِّف في نوع الاتحاد بلا تنفيذ خلفه»)
    // فلا صفّ دورة له أبداً؛ وعدٌ بسطحٍ هنا كان سيبقى فارغاً بلا سبب مقروء.
    quota: { isClaudeAccount: false, surface: 'none' },
    posture: { supported: false },
    sideChannel: { supported: false },
    agentMode: { supported: false },
    // sakana مزوّد stub: لا فرع له في موزّع الدردشة الخادمي أصلاً (يسقط إلى
    // «no runtime handler»)، فلا قناة يصل عبرها المستوى — يُخفى المقود صدقاً.
    coordinationLevel: { supported: false, enforcement: COORDINATION_ENFORCEMENT.sakana },
    // T-1028: false — sakana مزوّد stub (STUB_API_PROVIDERS في provider.routes.ts:547)،
    // لا تنفيذ حقيقي لـchangeActiveModel؛ تفعيله يُضلِّل بلا تأثير فعلي.
    modelSwitch: { supported: false },
    progress: getProgressCapability('sakana'),
  },
  // T-2086/ADR-224: DeepSeek Harness over ACP. History is the Nassaj-owned
  // transcript the runtime records (dsh has no session/load), read through the
  // server's history-only reader — not dsh's own files.
  dsh: {
    id: 'dsh',
    displayName: 'DeepSeek Harness',
    // dsh offers reasoning_effort off|low|high|max; `none` sends nothing and
    // leaves dsh's own default. medium/xhigh/ultracode have no dsh value.
    effort: { supported: true, modes: ['none', 'low', 'high', 'max'] },
    // No usage frame reaches the client from the ACP runtime yet.
    tokenCounter: { supported: false },
    command: { supportsImages: false },
    // Owner decision 2026-11-07: Claude's exact mode set and default. The server
    // resolves the turn's mode through Claude's own resolver (dsh-permission-
    // parity.js) and refuses, with a named code, a mode dsh cannot enforce.
    permissions: { modes: CLAUDE_PERMISSION_MODES },
    // A DeepSeek API key: no subscription window to show.
    quota: { isClaudeAccount: false, surface: 'none' },
    posture: { supported: false },
    sideChannel: { supported: false },
    agentMode: { supported: false },
    coordinationLevel: { supported: true, enforcement: COORDINATION_ENFORCEMENT.dsh },
    // false: the in-chat switcher posts to /api/providers/dsh/sessions/<sid>/
    // active-model, and the server registers no dsh model facet yet (only the
    // history-only reader). The model is picked in the provider picker and sent
    // with every turn instead.
    modelSwitch: { supported: false },
    progress: getProgressCapability('dsh'),
  },
};

/**
 * القارئ الوحيد المعتمد للواصف. خالصة (بلا I/O ولا حالة داخلية) — مذكِّرها
 * موقع الاستهلاك عبر useMemo عند اللزوم. تقبل أي نص (وليس فقط LLMProvider)
 * لأن `displayProvider`/`provider` في ChatComposer مطبوعان `Provider | string`؛
 * قيمة فارغة/غير معروفة تسقط بأمان (راجع التعليق أعلى safeFallbackCapabilities).
 */
export function getProviderCapabilities(
  provider: string | null | undefined,
): ProviderUiCapabilities {
  const key = provider || 'claude';
  return PROVIDER_UI_CAPABILITIES[key as ActiveBodyProvider] ?? safeFallbackCapabilities(key);
}

/**
 * T-224 (م0) — اسم العرض الكانوني للمزوّد. مصدر الحقيقة الوحيد بديلاً عن:
 *   - getProviderDisplayName المحلية في ProviderSelectionEmptyState.tsx
 *   - الترناريات المكرّرة في ChatInterface.tsx وMessageComponent.tsx
 *
 * مزوّد معروف → displayName من الواصف.
 * مزوّد غير معروف → اسمه الخام (الحرف الأول كبير) لا «Claude».
 * لا يُترجَم: هذه أسماء تقنية ثابتة (Claude API، Hermes، Kimi…).
 */
export function getProviderDisplayName(provider: string | null | undefined): string {
  return getProviderCapabilities(provider).displayName;
}

/**
 * KM-3/GL-8 (ADR-062) — CLIENT-side predicate: هل يُعرَض مبدّل «وضع الوكيل» لهذا
 * المزوّد الآن؟ true فقط حين يدعمه الواصف **و** (إن سُمّي علم أسطول) كان مسلَّحاً
 * في بيئة العميل. الافتراض OFF للمزوّد المعلَّم بعلم (glm): مفتاح `VITE_<flag>`
 * غير مضبوط ⇒ لا يُعرَض السطح ⇒ سلوك اليوم بلا تغيير. هذه بوّابة عرضٍ فقط —
 * الخادم يعيد فرض البوّابة نفسها fail-closed، فعلمٌ عميلي بائت لا يفعّل سطحاً
 * معطّلاً أبداً (kimi: بلا علم ⇒ يُعرَض دائماً عند الدعم).
 *
 * `env` قابل للحقن للاختبار؛ الافتراض `import.meta.env` (كائن يُجسّده Vite بكل
 * متغيّرات `VITE_` وقت التشغيل، فالفهرسة الديناميكية بالمفتاح صالحة).
 */
export function isAgentModeAvailable(
  provider: string | null | undefined,
  env: Record<string, unknown> = import.meta.env as unknown as Record<string, unknown>,
): boolean {
  const { supported, flag } = getProviderCapabilities(provider).agentMode;
  if (!supported) {
    return false;
  }
  if (!flag) {
    return true;
  }
  return env?.[`VITE_${flag}`] === 'true';
}

/**
 * ADR-173 rev.3 decision 8 (v1): can a member continue a conversation another
 * member started on this provider? Mirrors the server's refusal set
 * (SHARED_WRITING_UNSUPPORTED_PROVIDERS); display only — the server decides.
 * `unknown` = the server keeps today's path for it, so the UI says nothing.
 */
const SHARED_WRITING_CREATOR_ONLY: ReadonlySet<string> = new Set(['codex', 'antigravity', 'opencode', 'dsh']);

export function getSharedWritingSupport(
  provider: string | null | undefined,
): 'supported' | 'creator_only' | 'unknown' {
  if (provider === 'claude') return 'supported';
  return provider && SHARED_WRITING_CREATOR_ONLY.has(provider) ? 'creator_only' : 'unknown';
}
