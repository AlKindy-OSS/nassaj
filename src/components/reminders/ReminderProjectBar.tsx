import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';

import type { Project } from '../../types/app';

type Props = {
  projects: Project[];
  projectId: string;
  /** The reminder's own project is gone or not visible; another one is open instead. */
  projectMissing: boolean;
  onSwitch: (projectId: string) => void;
};

/** ADR-281 §6: the one line above the model picker of a chat opened from a reminder. */
export default function ReminderProjectBar({ projects, projectId, projectMissing, onSwitch }: Props) {
  const { t } = useTranslation('common');
  const selectId = useId();
  return (
    <div data-reminder-project-bar className="mx-auto w-full max-w-md px-4 pt-3">
      <div className="flex items-center gap-2 text-sm">
        <Clock className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <label htmlFor={selectId} className="shrink-0 text-muted-foreground">{t('reminders.projectLabel')}</label>
        <select
          id={selectId}
          value={projectId}
          onChange={(event) => onSwitch(event.target.value)}
          className="min-w-0 flex-1 touch-manipulation truncate rounded-md border border-input bg-background px-3 py-2 pe-8 text-sm text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
        >
          {projects.map((project) => (
            <option key={project.projectId} value={project.projectId}>{project.displayName || project.fullPath}</option>
          ))}
        </select>
      </div>
      {projectMissing && <p role="status" className="mt-1.5 text-xs text-muted-foreground">{t('reminders.projectMissing')}</p>}
    </div>
  );
}
