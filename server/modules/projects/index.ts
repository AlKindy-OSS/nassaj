export {
  generateDisplayName,
  getProjectsWithSessions,
} from './services/projects-with-sessions-fetch.service.js';
export { updateProjectDisplayName } from './services/project-management.service.js';
export { deleteOrArchiveProject } from './services/project-delete.service.js';
export {
  assertProjectVisible,
  coerceUserId,
  isProjectVisible,
} from './services/project-visibility-guard.service.js';
export { addMember, removeMember } from './services/project-visibility-management.service.js';
export type { ProjectAccessLostEvent } from './services/project-access-events.js';
