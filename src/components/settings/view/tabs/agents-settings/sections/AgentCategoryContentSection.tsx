import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalAuth } from '../../../../../auth/context/AuthContext';
import { notifyClaudeCredentialChanged } from '../../../../../quick-settings-panel/hooks/useClaudeUsageShared';
import { extraKeyInUse } from '../../../../hooks/namedCredentials';
import { agentToGrantProvider, useCredentialGrants } from '../../../../hooks/useCredentialGrants';
import { useNamedCredentials } from '../../../../hooks/useNamedCredentials';
import type { ActiveBodyProvider } from '../../../../../../types/app';
import type { AgentCategoryContentSectionProps } from '../types';
import type { McpProject } from '../../../../../mcp/types';
import { McpServers } from '../../../../../mcp';
import { useHarnessFiles } from '../../../../../harness-files/useHarnessFiles';
import { ProviderSkills } from '../../../../../skills';
import type { SkillsProject } from '../../../../../skills/types';

import { COMING_SOON_SETTINGS_PROVIDERS } from '../visibleAgents';
import { AGENT_CATEGORY_PANEL_ID } from './AgentCategoryTabsSection';
import AccountContent from './content/AccountContent';
import AgentUsageSection from './content/AgentUsageSection';
import AgyConnectionSection from './content/AgyConnectionSection';
import ClaudeConnectionSection from './content/ClaudeConnectionSection';
import ComingSoonContent from './content/ComingSoonContent';
import CredentialGrantsSection from './content/CredentialGrantsSection';
import EnginesContent from './content/EnginesContent';
import InstructionSourcesContent from './content/InstructionSourcesContent';
import HarnessFilesSection from './HarnessFilesSection';
import HarnessVersionSection from './HarnessVersionSection';
import PermissionsContent from './content/PermissionsContent';

export default function AgentCategoryContentSection({
  selectedAgent,
  selectedCategory,
  agentContextById,
  claudePermissions,
  onClaudePermissionsChange,
  codexPermissionMode,
  onCodexPermissionModeChange,
  onRefreshAuthStatus,
  projects,
}: AgentCategoryContentSectionProps) {
  // ADR-203: one harness-files state for the section and the list it scopes.
  const userId = useOptionalAuth()?.user?.id;
  const harnessFiles = useHarnessFiles(selectedCategory === 'skills');
  // Coming-soon providers: no categories, no tabs — show
  // the coming-soon panel in place of the entire category content tree.
  if (COMING_SOON_SETTINGS_PROVIDERS.includes(selectedAgent)) {
    return (
      <div id={AGENT_CATEGORY_PANEL_ID} role="region" tabIndex={-1} className="pt-4">
        <ComingSoonContent agent={selectedAgent} />
      </div>
    );
  }

  return (
    // الحشو من القشرة وحدها (‏`Settings.tsx`): كان يُضاف هنا فوق حشو القشرة
    // المُلغى بهوامش سالبة، فكانت صفحة الوكلاء تُقاس بإيقاعين متراكبين.
    //
    // ‏`tabpanel` بمعرّفٍ حقيقي: شريط التبويبات فوقه كان يعلن `role="tab"` بلا
    // `aria-controls` يشير إلى لوحٍ موجود، فكان العقد ناقصاً على قارئ الشاشة.
    <div
      id={AGENT_CATEGORY_PANEL_ID}
      role="tabpanel"
      tabIndex={-1}
      className="pt-4"
    >
      {/*
        **تبويب الحساب: ثلاثة أقسام في تسلسلٍ واحد وفاصلٍ واحد** (‏T-1700، شكوى
        المالك 2026-09-10: «فيها نوع من الفوضى»).

        الترتيب (2026-10-04): الحالة وإعادة المصادقة ← حدود الاستخدام ← مشاركة
        الاعتماد، لكل وكيل بلا استثناء. وكان القسم الأول
        يُصيَّر خارج أي غلافٍ مشترك ثم يُفتَح للقسمين الباقيين غلافٌ ثانٍ
        بـ`mt-8 space-y-8` — أي فاصلان مصدرُهما اثنان لثلاثة أقسام. الآن غلافٌ
        واحد يملك الفاصل كلَّه، فلا يمكن لفجوةٍ أن تختلف عن أختها.

        والقسم الأول يُختار بحسب الوكيل: الوكلاء العازلون للاعتماد (claude،
        antigravity) يمرّون بغلافهم الذي يدمج ربط الاشتراك لكل مستخدم
        (‏Phase-MU) في البطاقة نفسها ويملك مودال الطرفية.

        ‏`CredentialGrantsSection` (‏T-1675) لا تُصيّر شيئاً لوكيلٍ لا اعتماد له
        يُشارَك (sakana، qwen) فلا تُنتج فجوةً فارغة.
      */}
      {selectedCategory === 'account' && (
        <AccountTab
          key={JSON.stringify([selectedAgent, userId])}
          selectedAgent={selectedAgent}
          agentContextById={agentContextById}
          onRefreshAuthStatus={onRefreshAuthStatus}
        />
      )}

      {/* تحديث أداة الوكيل: تبويبٌ قائم بذاته لكل وكيل، في موضعٍ ثابت آخر الشريط
          (كان قسماً رابعاً مكدَّساً أسفل تبويب الحساب). */}
      {selectedCategory === 'update' && (
        <HarnessVersionSection agent={selectedAgent} />
      )}

      {/*
        **لا مفاتيح في صفحة الوكيل** (‏T-1223، شكوى المالك 2026-08-04: «فيه
        ازدواجية وتكرار بين تبويبات صفحات الوكلاء وصفحة المزوّدين»).

        كان هنا `AgentVendorCredentials`: بطاقةُ الشركة (‏T-1205)، ثم — بعد أن
        انتقل الحقلُ إلى تبويب المورّدين (‏T-1219) — صفٌّ يقول «Anthropic · لا
        مفتاح مخزَّن». والصفُّ نفسُه يُطبع في تبويب المورّدين ومعه الحقل، فصارت
        نفسُ المعلومة في شاشتين — وهو الازدواج بعينه، أقلَّ حجماً لا أقلَّ عدداً.

        والمبدأ الذي يمنع عودته: **المفتاح محورُ الشركة، والصفحة هنا محورُ
        الوكيل**. فما يخصّ الوكيل يبقى (اتصالُه، تسجيلُ دخوله، أذوناتُه،
        محرّكاتُه، تعليماتُه) وما يخصّ الشركة يعيش في شاشة الشركات وحدها.

        و«كيف يعرف المالكُ أن OpenCode ينقصه مفتاح؟» — من تبويب **المحرّكات** في
        صفحته: يقول «ينقصه اعتماد» ويسمّي أين يُدار. جوابٌ واحد في مكانٍ واحد، لا
        اثنان يتنافسان.
      */}

      {/* ADR-093 §2 (T-1195) — «من أين يأخذ هذا الوكيل تعليماته»، **تبويبٌ قائم
          بذاته** (شكوى المالك 2026-08-03). كان مُكدَّساً أسفل بطاقة الحساب بحجّة
          أنه يجيب سؤالها من الجهة الأخرى، فقُرئ ذيلاً للبطاقة لا جواباً مستقلاً،
          والبطاقةُ فوقه تدفعه خارج أول شاشة. `standalone` يجعله يعلن نفسه ولو لم
          يُجب الخادم بقنوات — تبويبٌ فارغ سؤالٌ بلا جواب. */}
      {selectedCategory === 'instructions' && <InstructionSourcesContent agent={selectedAgent} standalone />}

      {selectedCategory === 'permissions' && selectedAgent === 'claude' && (
        <PermissionsContent
          agent="claude"
          skipPermissions={claudePermissions.skipPermissions}
          onSkipPermissionsChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, skipPermissions: value });
          }}
          allowedTools={claudePermissions.allowedTools}
          onAllowedToolsChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, allowedTools: value });
          }}
          disallowedTools={claudePermissions.disallowedTools}
          onDisallowedToolsChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, disallowedTools: value });
          }}
          allowVendorDelegation={claudePermissions.allowVendorDelegation}
          onAllowVendorDelegationChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, allowVendorDelegation: value });
          }}
        />
      )}

      {selectedCategory === 'permissions' && selectedAgent === 'codex' && (
        <PermissionsContent
          agent="codex"
          permissionMode={codexPermissionMode}
          onPermissionModeChange={onCodexPermissionModeChange}
        />
      )}

      {selectedCategory === 'permissions' && selectedAgent === 'antigravity' && (
        <PermissionsContent agent="antigravity" />
      )}

      {/* ADR-073 engine axis, scoped to the open body. Which engines this agent
          can run on, what each one's endpoint is, and — for the ones where a key
          is the remaining barrier — the key entry that used to live in a
          separate top-level tab. */}
      {selectedCategory === 'engines' && (
        <EnginesContent agent={selectedAgent} />
      )}

      {selectedCategory === 'mcp' && (
        // SettingsProject.name is populated from the DB projectId by
        // normalizeProjectForSettings, so we can map it straight through.
        <McpServers
          selectedProvider={selectedAgent}
          currentProjects={projects.map<McpProject>((project) => ({
            projectId: project.name,
            displayName: project.displayName,
            fullPath: project.fullPath,
            path: project.path,
          }))}
        />
      )}

      {selectedCategory === 'skills' && (
        <div className="space-y-8">
          <HarnessFilesSection state={harnessFiles} />
          <ProviderSkills
            selectedProvider={selectedAgent}
            filesMode={harnessFiles.view?.me.effective ?? 'shared'}
            currentProjects={projects.map<SkillsProject>((project) => ({
              projectId: project.name,
              displayName: project.displayName,
              fullPath: project.fullPath,
              path: project.path,
            }))}
          />
        </div>
      )}
    </div>
  );
}

function AccountTab({ selectedAgent, agentContextById, onRefreshAuthStatus }: Pick<
  AgentCategoryContentSectionProps, 'selectedAgent' | 'agentContextById' | 'onRefreshAuthStatus'
>) {
  const user = useOptionalAuth()?.user;
  const provider = agentToGrantProvider(selectedAgent);
  const grants = useCredentialGrants(Boolean(provider && user));
  const named = useNamedCredentials(Boolean(provider && user));
  const extraKey = provider && named.phase === 'on' ? extraKeyInUse(named.overview, provider) : null;
  const [connectionKey, setConnectionKey] = useState(0);
  const selection = provider && grants.overview.selections?.[provider];
  const grant = grants.overview.received.find(row =>
    row.provider === provider && (selection ? !selection.lost && selection.ownerUserId === row.ownerUserId : row.inUse));
  // Claude shares its store with the header. Keep its subscription alive during invalidation.
  const accountKey = selectedAgent === 'claude' ? selectedAgent : connectionKey;

  // Linking the main account changes its row in the list below, and what an open chat may use.
  const refreshNamed = named.refresh;
  const refreshConnection = useCallback(() => {
    onRefreshAuthStatus?.();
    void refreshNamed();
  }, [onRefreshAuthStatus, refreshNamed]);
  const link = agentContextById[selectedAgent]?.authStatus;
  const linkKey = JSON.stringify([link?.authenticated, link?.email, link?.method, link?.ownAccount]);
  const seenLink = useRef(linkKey);
  useEffect(() => {
    if (seenLink.current === linkKey) return;
    seenLink.current = linkKey;
    void refreshNamed();
  }, [linkKey, refreshNamed]);

  function onSelected() {
    if (selectedAgent === 'claude') notifyClaudeCredentialChanged();
    setConnectionKey(key => key + 1);
    onRefreshAuthStatus?.();
  }

  return (
    <div className="space-y-8">
      {selectedAgent === 'claude' ? (
        <ClaudeConnectionSection
          key={connectionKey}
          authStatus={agentContextById.claude.authStatus}
          onLogin={agentContextById.claude.onLogin}
          onRefreshAuthStatus={refreshConnection}
        />
      ) : selectedAgent === 'antigravity' ? (
        <AgyConnectionSection
          key={connectionKey}
          authStatus={agentContextById.antigravity.authStatus}
          onLogin={agentContextById.antigravity.onLogin}
        />
      ) : (
        <AccountContent
          key={connectionKey}
          agent={selectedAgent}
          // `selectedAgent` here never names a retired body (T-1953): the
          // two branches above already peel off claude/antigravity, and
          // `visibleSettingsAgents()` never carries cursor/hermes/qwen/kimi.
          authStatus={agentContextById[selectedAgent as ActiveBodyProvider].authStatus}
          onLogin={agentContextById[selectedAgent as ActiveBodyProvider].onLogin}
          onRefreshAuthStatus={refreshConnection}
        />
      )}

      <AgentUsageSection key={accountKey} agent={selectedAgent} grant={grant}
        extraKeyName={extraKey?.label}
        resolving={grants.loading || named.phase === 'loading'} unavailable={(!!grants.error && !grants.receivedOverview) || named.phase === 'failed'} />

      <CredentialGrantsSection agent={selectedAgent} grants={grants} named={named} onSelected={onSelected} />
    </div>
  );
}
