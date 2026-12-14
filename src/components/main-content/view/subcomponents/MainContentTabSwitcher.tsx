import { MessageSquare, Terminal, type LucideIcon } from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { Tooltip, PillBar, Pill } from '../../../../shared/view/ui';
import type { AppTab } from '../../../../types/app';

type MainContentTabSwitcherProps = {
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
};

type TabDefinition = {
  id: AppTab;
  labelKey: string;
  icon: LucideIcon;
};

/**
 * Session views only. Project tools (board, git, files) live as icon buttons in
 * the sidebar row beside "New session" (`SidebarProjectSessions`), so the header
 * carries no project tabs and no label/compact mode (T-2207).
 */
const SESSION_TABS: TabDefinition[] = [
  { id: 'chat',  labelKey: 'tabs.chat',  icon: MessageSquare },
  { id: 'shell', labelKey: 'tabs.shell', icon: Terminal },
];

/** Icon-only chat/shell switcher in the main header; the label is the tooltip and accessible name. */
export default function MainContentTabSwitcher({ activeTab, setActiveTab }: MainContentTabSwitcherProps) {
  const { t } = useTranslation();

  return (
    <PillBar className="gap-px rounded-md bg-muted/40 p-0.5">
      {SESSION_TABS.map((tab) => {
        const isActive = tab.id === activeTab;
        const label = t(tab.labelKey);

        return (
          <Tooltip key={tab.id} content={label} position="bottom">
            <Pill
              data-main-content-tab={tab.id}
              aria-label={label}
              isActive={isActive}
              onClick={() => setActiveTab(tab.id)}
              className="h-7 w-7 justify-center p-0"
            >
              <tab.icon className="h-3.5 w-3.5" strokeWidth={isActive ? 2.2 : 1.8} />
            </Pill>
          </Tooltip>
        );
      })}
    </PillBar>
  );
}
