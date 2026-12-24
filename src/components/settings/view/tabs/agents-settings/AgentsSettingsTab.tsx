import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ActiveBodyProvider } from '../../../../../types/app';
import { useLocalModelsFeature } from '../../../hooks/useLocalModelsFeature';
import type { AgentCategory, AgentProvider } from '../../../types/types';
import SettingsSection from '../../SettingsSection';
import LocalModelsSettingsTab from '../local-models/LocalModelsSettingsTab';

import type { AgentContext, AgentsSettingsTabProps } from './types';
import AgentCategoryContentSection from './sections/AgentCategoryContentSection';
import AgentCategoryTabsSection from './sections/AgentCategoryTabsSection';
import DelegationModeSection from './sections/content/DelegationModeSection';
import AgentSelectorSection from './sections/AgentSelectorSection';
import { visibleCategoriesFor } from './agentCategories';
import { normalizeHarnessProvider } from '../../../../../hooks/harnessVersionMapping';
import { useHarnessUpdateAvailability } from '../../../../../hooks/useHarnessUpdateAvailability';
import {
  isHarnessSwitchedOff,
  resolveNewWorkHarness,
  useHarnessAvailabilitySnapshot,
} from '../../../../../stores/harnessAvailabilityStore';
import { availableSettingsAgents, resolveInitialSettingsAgent } from './visibleAgents';

export default function AgentsSettingsTab({
  providerAuthStatus,
  onProviderLogin,
  onRefreshAuthStatus,
  claudePermissions,
  onClaudePermissionsChange,
  codexPermissionMode,
  onCodexPermissionModeChange,
  projects,
  initialAgent,
  initialCategory,
  initialLocalModels,
  onDestinationChange,
  onLocalModelsSelect,
}: AgentsSettingsTabProps) {
  const { t } = useTranslation('settings');
  // B-256: honour deep-link destination from ProviderSelectionEmptyState CTA.
  // T-1205 — الرابط العميق صار يحمل **وكيلاً** بعد أن كان يحمل تبويب
  // «المورّدين». ولا يُصفّى بقائمة الشريط عمداً: مزوّدٌ معطَّل عالمياً (‏`glm`)
  // بلا بلاطة في الشريط تبقى صفحته قابلة للفتح بالرابط، وفيها اعتماد Z.AI —
  // وحجبُه كان سيحوّل زرّ «أضِف مفتاحاً» في منتقي النماذج إلى طريق مسدود.
  //
  // بلا رابط عميق يُفتح التبويب على وكيل الخادم الافتراضي («الوكيل الافتراضي
  // للمحادثات الجديدة»)، وعليه علامة «الافتراضي» (المالك 2026-12-19، T-2236).
  // ADR-258 M1: الشريط سطحُ اختيار وكيل، فيقرأ مفتاح المالك ويُسقط ما أطفأه.
  const availability = useHarnessAvailabilitySnapshot();
  const [selectedAgent, setSelectedAgent] = useState<AgentProvider>(
    () => resolveInitialSettingsAgent(initialAgent),
  );
  const defaultAgent = resolveNewWorkHarness() as AgentProvider;
  const [selectedCategory, setSelectedCategory] = useState<AgentCategory>(initialCategory ?? 'account');
  // بطاقة «النماذج المحلية» منفصلة عن selectedAgent: اختيارها يُخفي الفئات
  // ويعرض LocalModelsSettingsTab بدلاً من لوح الوكيل.
  const [localModelsSelected, setLocalModelsSelected] = useState<boolean>(Boolean(initialLocalModels));
  const appliedInitialDestinationRef = useRef<string | null>(null);
  // M4: true once the member clicked an agent here (or a link named one); until
  // then the tab follows the server default, which may arrive after it opened.
  const agentChosenRef = useRef<boolean>(Boolean(initialAgent));

  // ‏B-414 — الحساب انتقل إلى `agentCategories.ts`: الفئة تظهر ⟺ لها لوحٌ يُصيَّر،
  // والحارس الآلي يسأل نفس الدالّة. كان هنا نسخةٌ يدوية تضع «الأذونات» لكل وكيل
  // بلا استثناء بينما اللوح يقبل خمسة معرّفات، وفئةَ «الإعداد» لثلاثة مزوّدين لا
  // بلاطةَ لأيٍّ منهم في الشريط.
  const visibleCategories = useMemo<AgentCategory[]>(
    () => visibleCategoriesFor(selectedAgent),
    [selectedAgent],
  );

  // Keep the selected category in sync when the visible set changes (e.g.
  // switching from a provider with a skills tab to one without).
  useEffect(() => {
    if (!visibleCategories.includes(selectedCategory)) {
      const category = visibleCategories[0] ?? 'account';
      setSelectedCategory(category);
      // A category may be syntactically valid yet unavailable to this agent
      // (for example `permissions` on Kimi). Canonicalize the shared URL.
      //
      // B-1133 guard: only call onDestinationChange when the category
      // actually changes. For coming-soon providers (visibleCategories=[]) the
      // fallback is always 'account', which equals selectedCategory after the
      // first canonicalization. Calling it on every render would create an
      // infinite loop: the unmemoised handleAgentDestinationChange in
      // Settings.tsx produces a new function reference on every re-render,
      // which re-triggers this effect, which calls it again — preventing the
      // user from switching back to any other agent.
      if (category !== selectedCategory) {
        onDestinationChange?.(selectedAgent, category, { replace: true });
      }
    }
  }, [onDestinationChange, selectedAgent, selectedCategory, visibleCategories]);

  // A shared URL may be opened while this modal is already mounted (for
  // example after following an in-app account link). Keep the visible panels
  // aligned with that explicit destination.
  useEffect(() => {
    if (!initialAgent && !initialCategory && initialLocalModels === undefined) return;
    const destinationKey = `${initialAgent ?? ''}:${initialCategory ?? ''}:${initialLocalModels ? 'lm' : ''}`;
    if (appliedInitialDestinationRef.current === destinationKey) return;
    appliedInitialDestinationRef.current = destinationKey;
    if (initialLocalModels) {
      setLocalModelsSelected(true);
      return;
    }
    setLocalModelsSelected(false);
    // ADR-258 A14: a link to a harness the owner turned off lands on the list.
    const agent = resolveInitialSettingsAgent(initialAgent ?? selectedAgent);
    const categories = visibleCategoriesFor(agent);
    const requested = initialCategory ?? selectedCategory;
    const category = categories.includes(requested) ? requested : categories[0] ?? 'account';
    setSelectedAgent(agent);
    setSelectedCategory(category);
    if (requested !== category || (initialAgent && agent !== initialAgent)) onDestinationChange?.(agent, category, { replace: true });
  }, [initialAgent, initialCategory, initialLocalModels, onDestinationChange, selectedAgent, selectedCategory]);

  const selectAgent = (agent: AgentProvider) => {
    agentChosenRef.current = true;
    setLocalModelsSelected(false);
    setSelectedAgent(agent);
    const category = visibleCategoriesFor(agent).includes(selectedCategory)
      ? selectedCategory
      : visibleCategoriesFor(agent)[0] ?? 'account';
    setSelectedCategory(category);
    onDestinationChange?.(agent, category);
  };

  const selectCategory = (category: AgentCategory) => {
    setSelectedCategory(category);
    onDestinationChange?.(selectedAgent, category);
  };

  const selectLocalModels = () => {
    setLocalModelsSelected(true);
    onLocalModelsSelect?.();
  };

  // القائمة ومبرّرات ترتيبها انتقلت إلى `visibleAgents.ts` (T-1205): الحارس
  // الآلي الذي يمنع «شركة يتيمة» بعد حذف تبويب المورّدين يسأل نفس المصدر.
  const visibleAgents = useMemo<AgentProvider[]>(
    () => availableSettingsAgents(availability.enabled),
    [availability.enabled],
  );

  // M4: the live server default answered after this tab opened; follow it.
  useEffect(() => {
    if (agentChosenRef.current || initialAgent || localModelsSelected || selectedAgent === defaultAgent) return;
    const categories = visibleCategoriesFor(defaultAgent);
    setSelectedAgent(defaultAgent);
    setSelectedCategory(categories.includes(selectedCategory) ? selectedCategory : categories[0] ?? 'account');
  }, [defaultAgent, initialAgent, localModelsSelected, selectedAgent, selectedCategory]);

  // ADR-258 A14: the owner turned the open agent off while this tab is open.
  useEffect(() => {
    if (localModelsSelected || !isHarnessSwitchedOff(selectedAgent, availability.enabled)) return;
    const agent = resolveNewWorkHarness() as AgentProvider;
    const category = visibleCategoriesFor(agent)[0] ?? 'account';
    setSelectedAgent(agent);
    setSelectedCategory(category);
    onDestinationChange?.(agent, category, { replace: true });
  }, [availability.enabled, localModelsSelected, onDestinationChange, selectedAgent]);
  // Only a known "off" hides the tile; an explicit link still opens the panel.
  const localModelsOff = useLocalModelsFeature().feature?.enabled === false;
  // Re-read when leaving the update tab so a finished update clears its dot.
  const updateAvailableIds = useHarnessUpdateAvailability(selectedCategory === 'update');

  // T-1953: keyed by ActiveBodyProvider — cursor/hermes/qwen/kimi are retired
  // bodies, gone from `visibleAgents` (visibleSettingsAgents) permanently, so
  // this map never needs to answer for them.
  const agentContextById = useMemo<Record<ActiveBodyProvider, AgentContext>>(() => ({
    claude: {
      authStatus: providerAuthStatus.claude,
      onLogin: () => onProviderLogin('claude'),
    },
    codex: {
      authStatus: providerAuthStatus.codex,
      onLogin: () => onProviderLogin('codex'),
    },
    // `onLogin` is wired but `AccountContent` for antigravity does not surface
    // a login button — agy uses Google OAuth from its CLI and the panel only
    // shows status plus instructions to run `agy -p hello`.
    antigravity: {
      authStatus: providerAuthStatus.antigravity,
      onLogin: () => onProviderLogin('antigravity'),
    },
    opencode: {
      authStatus: providerAuthStatus.opencode,
      onLogin: () => onProviderLogin('opencode'),
    },
    // deepseek/glm have no CLI: their `onLogin` never reaches a CTA because
    // AccountContent lists them as pure-API providers.
    deepseek: {
      authStatus: providerAuthStatus.deepseek,
      onLogin: () => onProviderLogin('deepseek'),
    },
    glm: {
      authStatus: providerAuthStatus.glm,
      onLogin: () => onProviderLogin('glm'),
    },
    sakana: {
      authStatus: providerAuthStatus.sakana,
      onLogin: () => onProviderLogin('sakana'),
    },
    // dsh (T-2086): its account is the DeepSeek key slot, so it reports that status.
    dsh: {
      authStatus: providerAuthStatus.dsh,
      onLogin: () => onProviderLogin('dsh'),
    },
  }), [
    onProviderLogin,
    providerAuthStatus.claude,
    providerAuthStatus.codex,
    providerAuthStatus.antigravity,
    providerAuthStatus.opencode,
    providerAuthStatus.deepseek,
    providerAuthStatus.glm,
    providerAuthStatus.sakana,
    providerAuthStatus.dsh,
  ]);

  return (
    // T-1173 — one column again. The side-by-side layout put a second vertical
    // nav strip beside the settings sidebar and took 176 px out of the content,
    // which is what pushed the category tabs into a horizontal scroll.
    // ‏B-398/م4 — كان هذا التبويب وحده يهرب من قشرة الإعدادات بهوامش سالبة
    // (`-mx-4 -mb-4 -mt-2`) تُثبِّت قيم القشرة في ابنها، ثم يعيد الحشو، ويفتح
    // سكرولاً ثانياً داخل سكرول القشرة مع `min-h-[500px]` — فيبقى ~450px فراغاً
    // ميتاً أسفل اللوح حين يقصر المحتوى. الآن يعيش داخل حشو القشرة كبقيّته،
    // وسكرول واحد للصفحة كلها.
    <div className="flex min-w-0 flex-col">
      {/* عنوان الصفحة — التبويب الوحيد الذي كان بلا عنوانٍ أعلى إطلاقاً، فكان
          شريط الفئات (Account/Engines/…) يبدو أعلى ما في الشاشة بلا شيء يقول
          ما الذي يحتويه. `level="page"` يضعه فوق عناوين الأقسام داخل كل لوح. */}
      <div className="flex-shrink-0 pb-3">
        <SettingsSection
          level="page"
          // الأيقونة دلالية لا زخرفية: هذا التبويب عن **الوكلاء** — الأجساد
          // التي يُطلقها نسّاج — فالرمز جسمٌ لا ترسٌ ولا مفتاح.
          icon={Bot}
          title={t('mainTabs.agents')}
          description={t('agents.pageDescription')}
        >
          <div className="pb-5"><DelegationModeSection /></div>
          <AgentSelectorSection
            agents={visibleAgents}
            selectedAgent={selectedAgent}
            onSelectAgent={selectAgent}
            agentContextById={agentContextById}
            updateAvailableIds={updateAvailableIds}
            localModelsSelected={localModelsSelected}
            localModelsLabel={localModelsOff ? undefined : t('mainTabs.localModels')}
            onSelectLocalModels={selectLocalModels}
            defaultAgent={defaultAgent}
            defaultLabel={t('harnessAvailability.isDefault')}
          />
        </SettingsSection>
      </div>

      {localModelsSelected ? (
        /* بطاقة «النماذج المحلية» محدَّدة: أظهر لوحها مباشرة دون تبويبات الفئة. */
        <LocalModelsSettingsTab
          onOpenSharing={() => {
            selectAgent('opencode');
          }}
        />
      ) : (
        <div className="flex min-w-0 flex-col">
          <AgentCategoryTabsSection
            categories={visibleCategories}
            selectedCategory={selectedCategory}
            onSelectCategory={selectCategory}
            selectedAgent={selectedAgent}
            updateAvailable={updateAvailableIds.has(normalizeHarnessProvider(selectedAgent))}
          />

          {/* T-1219 — لا `onOpenCredentials` بعد اليوم: لوحُ المحرّكات كان يقفز
              إلى حساب الوكيل المالك للمفتاح، ولم يعد للمفتاح حسابٌ يُقفز إليه —
              منزلُه تبويب «المورّدون والاعتمادات»، وتبديلُ تبويبٍ رئيسي ليس ملكَ
              هذه الشاشة. فاللوح يسمّي المكان نصّاً بلا زرٍّ لا يصل. */}
          <AgentCategoryContentSection
            selectedAgent={selectedAgent}
            selectedCategory={selectedCategory}
            agentContextById={agentContextById}
            onRefreshAuthStatus={() => onRefreshAuthStatus(selectedAgent as ActiveBodyProvider)}
            claudePermissions={claudePermissions}
            onClaudePermissionsChange={onClaudePermissionsChange}
            codexPermissionMode={codexPermissionMode}
            onCodexPermissionModeChange={onCodexPermissionModeChange}
            projects={projects}
          />
        </div>
      )}
    </div>
  );
}
