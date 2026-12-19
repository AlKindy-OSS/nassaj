import { HARNESS_DISPLAY_ORDER } from '../../../../../../shared/harnessOrder';
import { filterDisabledProviders } from '../../../../../../shared/disabledProviders';
import { isHarnessOffered, resolveNewWorkHarness } from '../../../../../stores/harnessAvailabilityStore';
import type { AgentProvider } from '../../../types/types';

/**
 * الأجساد التي يعرضها شريط الوكلاء في الإعدادات — **مصدرٌ واحد** (T-1205).
 *
 * كانت هذه القائمة حرفيةً داخل `AgentsSettingsTab`، فلمّا صار وصول المالك إلى
 * اعتماد كل شركة يمرّ من صفحة وكيلٍ ظاهر (بعد حذف تبويب «المورّدون») احتاج
 * الحارس الآلي أن يسأل نفس السؤال الذي يسأله الشريط. نسخةٌ ثانية من القائمة
 * كانت ستجعل الحارس يحرس شيئاً غير المعروض.
 *
 * Globally disabled providers (T-864) are dropped from the settings agent bar
 * (Account/Permissions/MCP); the full list stays for upstream sync.
 *
 * `sakana` is hidden here by owner's decision (T-1173) and NOT via
 * disabledProviders: it is a union-only placeholder with no backend of its own —
 * the auth refresher already skips it (provider-auth/types.ts), so a tile for it
 * could only ever say "not connected". Kept in the union and in the AGENT_NAMES
 * map so nothing that still references the id breaks.
 *
 * Order: `shared/harnessOrder.ts`, the one harness order for every screen
 * (owner T-1760 2026-09-12, made app-wide 2026-12-19). glm stays hidden at the end.
 *
 * cursor/qwen/hermes/kimi are retired BODIES (T-1953) and are gone from this
 * order permanently, not merely disabled — `visibleSettingsAgents()` must
 * never show them again even after they eventually leave DISABLED_PROVIDERS
 * too (finding H6).
 */
export const SETTINGS_AGENT_ORDER: readonly AgentProvider[] = Object.freeze(
  [...HARNESS_DISPLAY_ORDER] as AgentProvider[],
);

/**
 * Providers that appear in the settings strip as "coming soon" tiles — they are
 * globally disabled (spawn-blocked, no backend wiring) but the owner wants them
 * visible so users know they are planned. Selecting one shows a coming-soon panel
 * instead of the normal Account/Permissions/etc. category content, and no status
 * dot is rendered on their tile.
 *
 * They keep their place in `SETTINGS_AGENT_ORDER` like any other tile. `glm`
 * stays hidden entirely (folded into OpenCode carrier, ADR-062).
 *
 * T-1760: added 2026-09-12. The mechanism stays available for future planned
 * bodies; the active DeepSeek Harness (`dsh`) is not a coming-soon provider.
 */
export const COMING_SOON_SETTINGS_PROVIDERS: readonly AgentProvider[] = Object.freeze(
  [] as AgentProvider[],
);

/** الشريط كما يُصيَّر فعلاً: الترتيب أعلاه بعد إسقاط المعطَّل عالمياً، مع إبقاء
 *  مزوّدات «قريباً» في مواضعها من الترتيب رغم تعطيلها. */
export function visibleSettingsAgents(): AgentProvider[] {
  const active = new Set(filterDisabledProviders([...SETTINGS_AGENT_ORDER]));
  return SETTINGS_AGENT_ORDER.filter(
    (provider) => active.has(provider) || COMING_SOON_SETTINGS_PROVIDERS.includes(provider),
  );
}

/**
 * ADR-258 M1: the bar as the owner's switch leaves it — `visibleSettingsAgents()`
 * minus every harness turned off on this node. `visibleSettingsAgents()` itself
 * stays static: the vendor and key guards (T-1205) must not move with the switch.
 */
export function availableSettingsAgents(enabled?: readonly string[]): AgentProvider[] {
  return visibleSettingsAgents().filter((agent) => isHarnessOffered(agent, enabled));
}

/**
 * أول وكيل يُعرض: الرابط العميق (`?settingsAgent=`) يغلب ما دام وكيله لم يُطفئه
 * المالك، وإلّا وكيل الخادم الافتراضي من المُحلِّل الواحد (ADR-258 D7، T-2236)
 * — لا تفضيلَ لكل عضو ولا وكيلَ ثابتاً.
 */
export function resolveInitialSettingsAgent(deepLinkAgent: AgentProvider | undefined): AgentProvider {
  if (deepLinkAgent && isHarnessOffered(deepLinkAgent)) return deepLinkAgent;
  return resolveNewWorkHarness() as AgentProvider;
}
