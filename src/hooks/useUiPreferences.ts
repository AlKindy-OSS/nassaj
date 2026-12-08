import { useCallback, useSyncExternalStore } from 'react';

import { onApplyServerPreference, withMirrorSuppressed } from '../preferences/preferencesSync';
import {
  enterBehaviorFromLegacy,
  enterBehaviorToLegacy,
  parseEnterBehavior,
  type EnterBehavior,
} from '../lib/enter-behavior';
import {
  DEFAULT_CODE_HIGHLIGHT_SCOPE,
  parseCodeHighlightScope,
  type CodeHighlightScope,
} from '../syntax/codeHighlightScope';
import { COORDINATION_LEVELS, type CoordinationLevel } from '../../shared/coordinationDirectives';

export type TabsDisplayMode = 'full' | 'compact' | 'minimal' | 'hidden';

const TABS_DISPLAY_MODES: readonly TabsDisplayMode[] = ['full', 'compact', 'minimal', 'hidden'];

/**
 * مفتاح التخزين الافتراضي واسم حدث المزامنة — مُصدَّران كي يقرأهما مشتركون
 * **قراءة فقط** (مثل مخزن نطاق التلوين) دون إنشاء نسخة كاتبة من هذا الخطّاف
 * لكل كتلة شيفرة على الشاشة.
 */
export const UI_PREFERENCES_STORAGE_KEY = 'uiPreferences';
export const UI_PREFERENCES_SYNC_EVENT = 'ui-preferences:sync';

type UiPreferences = {
  autoExpandTools: boolean;
  showRawParameters: boolean;
  showThinking: boolean;
  showToolCalls: boolean;
  /** Hide errored tool cards and error rows in the transcript (default OFF). */
  hideErrors: boolean;
  autoScrollToBottom: boolean;
  /**
   * نيّة المستخدم في سلوك مفتاح Enter: `'auto'` (حسب الجهاز — الافتراض)،
   * `'send'`، `'newline'`. الحلّ محليّ وقت العرض في `src/lib/enter-behavior.ts`
   * ولا يُكتب أبداً.
   */
  enterBehavior: EnterBehavior;
  /**
   * مرآة مشتقّة من `enterBehavior` (‏`'newline'` ⇔ `true`). تبقى مفتاحاً
   * مُزامَناً حقيقياً — لا تُحذف — كي يقرأ عميلٌ على حزمة قديمة قيمةً ذات معنى
   * بدل أن يسقط على الافتراضات ويكتبها فوق كتلة الحساب. التفصيل والبرهان في
   * `enterBehaviorToLegacy`/`enterBehaviorFromLegacy`.
   */
  sendByCtrlEnter: boolean;
  sidebarVisible: boolean;
  // Source of truth for the header tab switcher: full (icons + text),
  // compact (icons only), minimal (tabs hidden, usage indicator visible),
  // or hidden (tab group and usage indicator both not rendered).
  tabsDisplayMode: TabsDisplayMode;
  // Derived mirror of `tabsDisplayMode === 'compact'`. Kept as a real, synced
  // preference so legacy consumers (the appearance "Compact tabs (icons only)"
  // checkbox, HeaderUsageIndicator, MainContentTabSwitcher) keep working with no
  // changes. The reducer reconciles it on every write so the two never drift.
  tabsIconOnly: boolean;
  // Whether to show the search field and archive toggle row in the sidebar.
  // Default: true (visible). Can be hidden via Appearance settings.
  showSidebarSearch: boolean;
  // Whether to show the hardware usage widget (CPU/RAM/DISK/SWAP/tmp) in both
  // the expanded sidebar footer and the collapsed sidebar rail. When false,
  // polling stops entirely. Default: true (visible, unchanged behaviour).
  showHardwareUsage: boolean;
  // How many languages the code highlighter knows: 'core' (10, statically
  // bundled), 'extended' (+10, fetched on demand) or 'full' (~300, fetched on
  // demand). Only 'core' ships in the startup bundle — see src/syntax/.
  codeHighlightScope: CodeHighlightScope;
  /**
   * الوكيل الذي يُفتح عليه تبويب «الوكلاء» في الإعدادات (`''` = لا تفضيل).
   * يُخزَّن معرّفاً خاماً، والتحقّق من أنه ظاهر وغير معطَّل عالمياً يجري وقت
   * العرض في `resolveInitialSettingsAgent` — فمعرّفٌ صار معطَّلاً بعد حفظه
   * يُتجاهَل دون أن يُمحى.
   */
  defaultSettingsAgent: string;
  /**
   * وضع التفويض للمحادثات الجديدة ولأي محادثة بلا اختيار مثبَّت لها.
   * الاختيار المثبَّت لكل محادثة (`coordination_level_${sessionId}`) يبقى الغالب.
   */
  defaultCoordinationLevel: CoordinationLevel;
  /**
   * Legacy, read-only: the "What's new" seen version as 2.3.3.x clients stored
   * it inside this blob (`''` = none). Any whole-blob write could reset it, so
   * the marker now lives in its own synced key; useWhatsNew still reads this one
   * as a "seen" source (src/components/version-upgrade/whatsNew/useWhatsNew.ts).
   */
  whatsNewLastSeenVersion: string;
};

type UiPreferenceKey = keyof UiPreferences;

const parseTabsDisplayMode = (value: unknown, fallback: TabsDisplayMode): TabsDisplayMode => {
  if (typeof value === 'string' && (TABS_DISPLAY_MODES as readonly string[]).includes(value)) {
    return value as TabsDisplayMode;
  }
  return fallback;
};

/** معرّف وكيل بشكلٍ سليم أو `''`؛ العضوية في الشريط تُفحص وقت العرض لا هنا. */
const AGENT_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

const parseAgentId = (value: unknown, fallback: string): string => {
  if (value === '') return '';
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value) ? value : fallback;
};

/** A dotted release version (e.g. `2.3.1.11`) or `''`; anything else keeps the fallback. */
const VERSION_PATTERN = /^[0-9][0-9A-Za-z.+-]{0,31}$/;

const parseVersionString = (value: unknown, fallback: string): string => {
  if (value === '') return '';
  return typeof value === 'string' && VERSION_PATTERN.test(value) ? value : fallback;
};

/** قيمة تالفة أو مجهولة تسقط على الافتراضي (`delegate`) لا على `direct`. */
export const parseCoordinationLevel = (
  value: unknown,
  fallback: CoordinationLevel = 'delegate',
): CoordinationLevel => (
  typeof value === 'string' && (COORDINATION_LEVELS as readonly string[]).includes(value)
    ? value as CoordinationLevel
    : fallback
);

type SetPreferenceAction = {
  type: 'set';
  key: UiPreferenceKey;
  value: unknown;
};

type SetManyPreferencesAction = {
  type: 'set_many';
  value?: Partial<Record<UiPreferenceKey, unknown>>;
};

type ResetPreferencesAction = {
  type: 'reset';
  value?: Partial<UiPreferences>;
};

type UiPreferencesAction =
  | SetPreferenceAction
  | SetManyPreferencesAction
  | ResetPreferencesAction;

const DEFAULTS: UiPreferences = {
  autoExpandTools: false,
  showRawParameters: false,
  showThinking: true,
  showToolCalls: true,
  hideErrors: false,
  autoScrollToBottom: true,
  enterBehavior: 'auto',
  sendByCtrlEnter: false,
  sidebarVisible: true,
  tabsDisplayMode: 'full',
  tabsIconOnly: false,
  showSidebarSearch: true,
  showHardwareUsage: true,
  codeHighlightScope: DEFAULT_CODE_HIGHLIGHT_SCOPE,
  defaultSettingsAgent: '',
  defaultCoordinationLevel: 'delegate',
  whatsNewLastSeenVersion: '',
};

/**
 * Keys whose value is a string (enum or version) rather than a boolean. Kept as one list so
 * the legacy-migration path below cannot silently coerce a new enum key to
 * `false` — which is exactly what would happen under the old boolean-only reduce.
 */
const ENUM_KEYS = new Set<UiPreferenceKey>([
  'tabsDisplayMode',
  'codeHighlightScope',
  'enterBehavior',
  'defaultSettingsAgent',
  'defaultCoordinationLevel',
  'whatsNewLastSeenVersion',
]);

const PREFERENCE_KEYS = Object.keys(DEFAULTS) as UiPreferenceKey[];
const VALID_KEYS = new Set<UiPreferenceKey>(PREFERENCE_KEYS); // prevents unknown keys from being written
const SYNC_EVENT = UI_PREFERENCES_SYNC_EVENT;

type SyncEventDetail = {
  storageKey: string;
  sourceId: string;
  value: Partial<Record<UiPreferenceKey, unknown>>;
};

const parseBoolean = (value: unknown, fallback: boolean): boolean => {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    if (value === 'true') return true;
    if (value === 'false') return false;
  }

  return fallback;
};

/**
 * يرحّل مفتاح التفضيل القديم `hideToolCalls` (إخفاء) إلى `showToolCalls`
 * (إظهار) بعكس الدلالة. تُطبَّع على كل واردٍ خامّ — قيمةٌ مخزَّنة عند الإقلاع،
 * أو حمولةٌ بثّها تبويبٌ/خادمٌ قديم — كي لا تسقط قيمةٌ حدّدها المستخدم صراحةً
 * على الافتراضيّ ويُفقد تفضيله. المفتاح الجديد إن حضر فهو الحاكم.
 */
const migrateHideToolCalls = (record: Record<string, unknown>): Record<string, unknown> => {
  if ('showToolCalls' in record || !('hideToolCalls' in record)) {
    return record;
  }
  const { hideToolCalls: legacy, ...rest } = record;
  return { ...rest, showToolCalls: !parseBoolean(legacy, true) };
};

// Parses an arbitrary stored/incoming value for a single key, respecting its
// type (tabsDisplayMode is a string enum; everything else is boolean).
const parsePreferenceValue = <K extends UiPreferenceKey>(
  key: K,
  value: unknown,
  fallback: UiPreferences[K],
): UiPreferences[K] => {
  if (key === 'tabsDisplayMode') {
    return parseTabsDisplayMode(value, fallback as TabsDisplayMode) as UiPreferences[K];
  }
  if (key === 'codeHighlightScope') {
    return parseCodeHighlightScope(value, fallback as CodeHighlightScope) as UiPreferences[K];
  }
  if (key === 'enterBehavior') {
    return parseEnterBehavior(value, fallback as EnterBehavior) as UiPreferences[K];
  }
  if (key === 'defaultSettingsAgent') {
    return parseAgentId(value, fallback as string) as UiPreferences[K];
  }
  if (key === 'defaultCoordinationLevel') {
    return parseCoordinationLevel(value, fallback as CoordinationLevel) as UiPreferences[K];
  }
  if (key === 'whatsNewLastSeenVersion') {
    return parseVersionString(value, fallback as string) as UiPreferences[K];
  }
  return parseBoolean(value, fallback as boolean) as UiPreferences[K];
};

// Enforces the invariant tabsIconOnly === (tabsDisplayMode === 'compact').
// `lead` indicates which of the two keys the caller just wrote so the other is
// brought in line: writing tabsDisplayMode updates tabsIconOnly; toggling the
// legacy tabsIconOnly checkbox maps true->compact and false->full (never minimal
// or hidden, to preserve the existing two-state checkbox behaviour).
const reconcileTabsMode = (state: UiPreferences, lead: 'mode' | 'iconOnly'): UiPreferences => {
  if (lead === 'iconOnly') {
    // Checkbox: true→compact, false→full. minimal/hidden are unreachable from
    // the checkbox so the mapping stays a clean two-state toggle.
    const nextMode: TabsDisplayMode = state.tabsIconOnly ? 'compact' : 'full';
    return state.tabsDisplayMode === nextMode ? state : { ...state, tabsDisplayMode: nextMode };
  }
  // Mode is authoritative: tabsIconOnly mirrors compact only; full/minimal/hidden
  // all map to iconOnly=false.
  const nextIconOnly = state.tabsDisplayMode === 'compact';
  return state.tabsIconOnly === nextIconOnly ? state : { ...state, tabsIconOnly: nextIconOnly };
};

/**
 * يثبّت الثابتة `sendByCtrlEnter === (enterBehavior === 'newline')`.
 *
 * ‏`lead === 'behavior'` حين كتب المستدعي النيّةَ للتوّ (منتقي الإعدادات، أو
 * حمولةٌ من عميلٍ حديث): المرآة تُحدَّث خلفها.
 * ‏`lead === 'legacy'` حين وردت حمولةٌ بلا `enterBehavior` (عميل قديم، أو قيمة
 * مخزَّنة سابقة لهذه الميزة): النيّة تُشتقّ من المرآة — وهي الخانة التي تحمل
 * الفقد المقبول الموثَّق في `enterBehaviorFromLegacy`.
 *
 * الاتجاهان متوافقان (‏`legacy` ثم `behavior` لا يغيّر شيئاً) فالحلّ مستقرّ.
 */
const reconcileEnterBehavior = (
  state: UiPreferences,
  lead: 'behavior' | 'legacy',
): UiPreferences => {
  if (lead === 'legacy') {
    const nextBehavior = enterBehaviorFromLegacy(state.sendByCtrlEnter);
    return state.enterBehavior === nextBehavior ? state : { ...state, enterBehavior: nextBehavior };
  }
  const nextLegacy = enterBehaviorToLegacy(state.enterBehavior);
  return state.sendByCtrlEnter === nextLegacy ? state : { ...state, sendByCtrlEnter: nextLegacy };
};

const readLegacyPreference = (key: UiPreferenceKey, fallback: boolean): boolean => {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;

    // Supports values written by both JSON.stringify and plain strings.
    const parsed = JSON.parse(raw);
    return parseBoolean(parsed, fallback);
  } catch {
    return fallback;
  }
};

const readInitialPreferences = (storageKey: string): UiPreferences => {
  if (typeof window === 'undefined') {
    return DEFAULTS;
  }

  try {
    const raw = localStorage.getItem(storageKey);

    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const parsedRecord = migrateHideToolCalls(parsed as Record<string, unknown>);

        const next = PREFERENCE_KEYS.reduce((acc, key) => {
          (acc[key] as UiPreferences[typeof key]) = parsePreferenceValue(
            key,
            parsedRecord[key],
            DEFAULTS[key],
          );
          return acc;
        }, { ...DEFAULTS });

        // Stored value predating tabsDisplayMode carries only tabsIconOnly; let it
        // lead so the mode is derived. Otherwise the explicit mode is authoritative.
        const lead = 'tabsDisplayMode' in parsedRecord ? 'mode' : 'iconOnly';
        // قيمة مخزَّنة سابقة لهذه الميزة (أو كتبها عميلٌ قديم) تحمل المرآة
        // وحدها؛ فتُشتقّ منها النيّة. وإلّا فالنيّة الصريحة هي الحاكم.
        const enterLead = 'enterBehavior' in parsedRecord ? 'behavior' : 'legacy';
        return reconcileEnterBehavior(reconcileTabsMode(next, lead), enterLead);
      }
    }
  } catch {
    // Fall back to legacy keys when unified key is missing or invalid.
  }

  const legacy = PREFERENCE_KEYS.reduce((acc, key) => {
    // Enum keys have no legacy standalone localStorage entry; they keep their
    // default instead of being read through the boolean parser.
    if (ENUM_KEYS.has(key)) {
      return acc;
    }
    (acc[key] as boolean) = readLegacyPreference(key, DEFAULTS[key] as boolean);
    return acc;
  }, { ...DEFAULTS });

  // No legacy key for the new mode; derive it from the legacy tabsIconOnly flag.
  // Same for the Enter intent: only the legacy boolean can exist this far back.
  return reconcileEnterBehavior(reconcileTabsMode(legacy, 'iconOnly'), 'legacy');
};

function reducer(state: UiPreferences, action: UiPreferencesAction): UiPreferences {
  switch (action.type) {
    case 'set': {
      const { key, value } = action;
      if (!VALID_KEYS.has(key)) {
        return state;
      }

      const nextValue = parsePreferenceValue(key, value, state[key]);
      if (state[key] === nextValue) {
        return state;
      }

      const nextState = { ...state, [key]: nextValue };
      if (key === 'tabsDisplayMode') {
        return reconcileTabsMode(nextState, 'mode');
      }
      if (key === 'tabsIconOnly') {
        return reconcileTabsMode(nextState, 'iconOnly');
      }
      if (key === 'enterBehavior') {
        return reconcileEnterBehavior(nextState, 'behavior');
      }
      if (key === 'sendByCtrlEnter') {
        // لم يبقَ في الواجهة كاتبٌ مباشر للمرآة، لكنّ المسار يبقى مفتوحاً
        // (اختبارات، مستهلك خارجي) ولا يُترك يكسر الثابتة.
        return reconcileEnterBehavior(nextState, 'legacy');
      }
      return nextState;
    }
    case 'set_many': {
      const updates = migrateHideToolCalls(action.value || {});
      let changed = false;
      const nextState = { ...state };

      for (const key of PREFERENCE_KEYS) {
        if (!(key in updates)) continue;

        const value = updates[key];
        const nextValue = parsePreferenceValue(key, value, state[key]);
        if (nextState[key] !== nextValue) {
          (nextState[key] as UiPreferences[typeof key]) = nextValue;
          changed = true;
        }
      }

      if (!changed) {
        return state;
      }

      // An external payload may carry an explicit mode (authoritative) or only the
      // legacy flag; let the mode lead when present, otherwise the flag.
      const lead = 'tabsDisplayMode' in updates ? 'mode' : 'iconOnly';
      // نفس القاعدة للنيّة: حمولةٌ من عميل قديم تحمل المرآة وحدها فتقودها،
      // وحمولةٌ حديثة تحمل النيّة صراحةً فتقودها هي. لا بدّ من تطبيقه هنا
      // **وفي `readInitialPreferences` معاً** — الأول مسار الحساب وتبويبٍ آخر،
      // والثاني مسار الإقلاع؛ ولو غاب أحدهما لتسرّبت القيمة من ذلك الباب.
      const enterLead = 'enterBehavior' in updates ? 'behavior' : 'legacy';
      return reconcileEnterBehavior(reconcileTabsMode(nextState, lead), enterLead);
    }
    case 'reset':
      return reconcileEnterBehavior(
        reconcileTabsMode({ ...DEFAULTS, ...(action.value || {}) }, 'mode'),
        'behavior',
      );
    default:
      return state;
  }
}

/* ─────────────────────── المخزن المشترك (B-273) ───────────────────────
 *
 * كان لكل مستهلك نسخة `useReducer` خاصة تكتب `localStorage` وتبثّ حالتها عند
 * كل تغيير، فتلتقطها بقية النسخ فتغيّر حالتها فتبثّ بدورها. ضغطة واحدة على
 * زرّ عرض التبويبات كانت تولّد كتابةً لكل مستهلك (ستّ في الشاشة الواحدة)،
 * وصدى `storage` من تبويب ثانٍ — وهو المسار الوحيد بلا حارس — كان يضاعفها
 * عشرات المرّات فيرتجف شريط الرأس تركيباً وتفكيكاً حتى تتصادف النسخ على قيمة
 * واحدة (قياس ميداني: 1510 كتابة و1849 تحوّل DOM في 5.5 ثانية).
 *
 * البديل هنا طبقتان:
 *   1) مخزن وحيد لكل مفتاح تخزين، والمستهلكون يشتركون فيه عبر
 *      `useSyncExternalStore` (نفس نمط `useCodeHighlighter`) → التغيير كتابة
 *      واحدة وتصييرة واحدة مهما كثر المستهلكون.
 *   2) ختم إصدار متزايد (`__v`) ومعرّف كاتب (`__src`) داخل القيمة المخزَّنة:
 *      أي وارد إصداره ليس أحدث من إصدارنا يُهمَل، وأي تبنٍّ لقيمة خارجية لا
 *      يُعيد الكتابة (القيمة أصلاً في `localStorage`) → الصدى يموت عند أول
 *      ارتداد بدل أن يتردّد.
 */

/** حقلا الوسم داخل القيمة المخزَّنة؛ يتجاهلهما قارئ التفضيلات لأنهما ليسا مفتاحين صالحين. */
const VERSION_FIELD = '__v';
const WRITER_FIELD = '__src';

/** معرّف هذا التبويب — يميّز كتاباتنا عن كتابات تبويب آخر على نفس المتصفح. */
const WRITER_ID = `ui-preferences-${Math.random().toString(36).slice(2)}`;

type PreferencesStore = {
  state: UiPreferences;
  /** أعلى إصدار رآه هذا التبويب (كتابةً أو تبنّياً). */
  version: number;
  listeners: Set<() => void>;
  detach: (() => void) | null;
  /** كتابة تطبيع واحدة عند أول اشتراك حين تكون القيمة المخزَّنة قديمة الشكل. */
  normalized: boolean;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => UiPreferences;
};

const stores = new Map<string, PreferencesStore>();

/** يقرأ إصدار القيمة المخزَّنة الآن (0 حين لا وسم أو تعذّرت القراءة). */
const readStoredVersion = (storageKey: string): number => {
  if (typeof window === 'undefined') {
    return 0;
  }
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    const version = parsed?.[VERSION_FIELD];
    return typeof version === 'number' && Number.isFinite(version) ? version : 0;
  } catch {
    return 0;
  }
};

/** يكتب الحالة موسومةً بإصدار أعلى من كل ما رآه هذا التبويب أو ما في التخزين. */
const persist = (storageKey: string, store: PreferencesStore): void => {
  if (typeof window === 'undefined') {
    return;
  }

  store.version = Math.max(readStoredVersion(storageKey), store.version) + 1;

  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        ...store.state,
        [VERSION_FIELD]: store.version,
        [WRITER_FIELD]: WRITER_ID,
      }),
    );
  } catch {
    // تخزين ممتلئ أو محجوب: تبقى الحالة في الذاكرة ويعمل التبويب طبيعياً.
  }

  // مشتركون خارجيون (مثل مخزن نطاق التلوين) يقرأون من التخزين عند هذا الحدث.
  window.dispatchEvent(
    new CustomEvent<SyncEventDetail>(SYNC_EVENT, {
      detail: { storageKey, sourceId: WRITER_ID, value: store.state },
    }),
  );
};

const notify = (store: PreferencesStore): void => {
  for (const listener of store.listeners) listener();
};

/**
 * يتبنّى قيمةً وردت من خارج هذا التبويب (تبويب آخر أو الحساب) **بلا إعادة
 * كتابة** — القيمة أصلاً في `localStorage`. الإصدار الأدنى أو المساوي يُهمَل
 * إلا حين `force` (مسار الحساب: الخادم مرجعٌ ووسمه قد يكون قديماً).
 */
const adoptExternal = (
  storageKey: string,
  store: PreferencesStore,
  raw: unknown,
  options: { force?: boolean } = {},
): void => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return;
  }

  const record = raw as Record<string, unknown>;
  const rawVersion = record[VERSION_FIELD];
  const incomingVersion =
    typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? rawVersion : null;

  if (!options.force && incomingVersion !== null && incomingVersion <= store.version) {
    return; // صدى قديم — هنا كانت تبدأ العاصفة.
  }

  if (incomingVersion !== null) {
    store.version = Math.max(store.version, incomingVersion);
  }

  const next = reducer(store.state, {
    type: 'set_many',
    value: record as Partial<Record<UiPreferenceKey, unknown>>,
  });

  if (next === store.state) {
    return;
  }

  store.state = next;

  // قيمة الحساب تصل بوسم قديم أو بلا وسم؛ نكتبها مرّة واحدة موسومةً كي تتبنّاها
  // بقية التبويبات دون أن يُهملها حارس الإصدار. التبنّي لا يكتب، فالسلسلة تنتهي.
  if (options.force) {
    persist(storageKey, store);
  }

  notify(store);
};

const attach = (storageKey: string, store: PreferencesStore): void => {
  if (typeof window === 'undefined' || store.detach) {
    return;
  }

  const handleStorageChange = (event: StorageEvent) => {
    if (event.key !== storageKey || event.newValue === null) {
      return;
    }
    try {
      adoptExternal(storageKey, store, JSON.parse(event.newValue));
    } catch {
      // قيمة تخزين تالفة — تُهمَل.
    }
  };

  // لم يعد لهذا التبويب كاتب غير هذا المخزن، فحدثنا نحن يُهمَل؛ ويبقى المسار
  // مفتوحاً لأي كاتب خارجي مستقبلاً، محكوماً بحارس الإصدار نفسه.
  const handleSyncEvent = (event: Event) => {
    const detail = (event as CustomEvent<SyncEventDetail>).detail;
    if (!detail || detail.storageKey !== storageKey || detail.sourceId === WRITER_ID) {
      return;
    }
    adoptExternal(storageKey, store, detail.value);
  };

  window.addEventListener('storage', handleStorageChange);
  window.addEventListener(SYNC_EVENT, handleSyncEvent as EventListener);

  // قيمة الحساب بعد تسجيل الدخول (الخادم مرجع) — تُطبَّق حيّاً بلا إعادة تحميل.
  const offApply = onApplyServerPreference(storageKey, (rawValue) => {
    if (rawValue === null) {
      return;
    }
    try {
      adoptExternal(storageKey, store, JSON.parse(rawValue), { force: true });
    } catch {
      // قيمة خادم تالفة — تُهمَل.
    }
  });

  store.detach = () => {
    window.removeEventListener('storage', handleStorageChange);
    window.removeEventListener(SYNC_EVENT, handleSyncEvent as EventListener);
    offApply();
    store.detach = null;
  };
};

const getStore = (storageKey: string): PreferencesStore => {
  const existing = stores.get(storageKey);
  if (existing) {
    return existing;
  }

  const store: PreferencesStore = {
    state: readInitialPreferences(storageKey),
    version: readStoredVersion(storageKey),
    listeners: new Set(),
    detach: null,
    normalized: false,
    subscribe: (listener) => {
      store.listeners.add(listener);
      attach(storageKey, store);

      // ترحيل الشكل القديم (قيمة بلا وسم، أو مفاتيح مفردة قديمة) يُثبَّت مرّة
      // واحدة لكل تبويب حتى يقرأه المشتركون الآخرون.
      //
      // ‏B-567: هذه الكتابة **تثبيت شكل لا قرار مستخدم**، فتُكتم عن مرآة
      // المزامنة. وإلا دخلت `pendingWrites`، فإن عاد GET الترطيب داخل نافذة
      // الـ500ms تخطّى `applyServerPreferences` هذا المفتاح كلَّه بحجّة
      // `hasUnsyncedWrite`، ثم أُفرغ الطابور فدُفعت `DEFAULTS` فوق قيمة
      // الحساب — أي أنّ الدخول من متصفّح جديد كان قد يُصفّر تفضيلات الحساب.
      //
      // والبذر المقصود لا يتأثّر: حساب `{}` يُبذَر من مسار الترطيب نفسه عبر
      // `collectLocalPreferences` الذي يقرأ `localStorage` مباشرةً — وقد
      // كتبنا فيه هنا فعلاً — لا من طابور المرآة.
      if (!store.normalized) {
        store.normalized = true;
        if (typeof window !== 'undefined' && readStoredVersion(storageKey) === 0) {
          withMirrorSuppressed(() => persist(storageKey, store));
        }
      }

      return () => {
        store.listeners.delete(listener);
        if (store.listeners.size === 0) {
          store.detach?.();
        }
      };
    },
    getSnapshot: () => store.state,
  };

  stores.set(storageKey, store);
  return store;
};

/** يطبّق فعلاً على المخزن المشترك: كتابة واحدة وإخطار واحد للمستهلكين جميعاً. */
const dispatchToStore = (storageKey: string, action: UiPreferencesAction): void => {
  const store = getStore(storageKey);
  const next = reducer(store.state, action);
  if (next === store.state) {
    return;
  }

  store.state = next;
  persist(storageKey, store);
  notify(store);
};

/** اختبارات فقط: يُسقط المخزن المشترك ليبدأ الاختبار التالي من حالة نظيفة. */
export function __resetUiPreferencesStoreForTests(): void {
  for (const store of stores.values()) {
    store.detach?.();
  }
  stores.clear();
}

export function useUiPreferences(storageKey = UI_PREFERENCES_STORAGE_KEY) {
  const store = getStore(storageKey);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const dispatch = useCallback(
    (action: UiPreferencesAction) => dispatchToStore(storageKey, action),
    [storageKey],
  );

  const setPreference = useCallback(
    (key: UiPreferenceKey, value: unknown) => dispatchToStore(storageKey, { type: 'set', key, value }),
    [storageKey],
  );

  const setPreferences = useCallback(
    (value: Partial<Record<UiPreferenceKey, unknown>>) =>
      dispatchToStore(storageKey, { type: 'set_many', value }),
    [storageKey],
  );

  const resetPreferences = useCallback(
    (value?: Partial<UiPreferences>) => dispatchToStore(storageKey, { type: 'reset', value }),
    [storageKey],
  );

  return {
    preferences: state,
    setPreference,
    setPreferences,
    resetPreferences,
    dispatch,
  };
}
