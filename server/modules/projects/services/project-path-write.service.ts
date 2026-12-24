/* eslint-disable boundaries/dependencies, boundaries/no-unknown -- project-access is a leaf; importing it directly keeps the real rule under barrel mocks. The guards are dependency-free. */
/**
 * The write rule of a FOLDER (ADR-282, T-2278): finds the registered project a
 * path belongs to and asks the one project rule, projectsDb.isProjectWritableByUser.
 * Every gate that starts from a path uses it: chats, the `/shell` PTY, standalone
 * terminals, API-key runs, scheduled turns, new projects and new folders.
 *
 * It is a UI/API gate, not an OS boundary: every provider runs as one uid.
 */

import fs from 'node:fs';
import path from 'node:path';

// Namespace import: unit tests mock the barrel with only the members they use.
import * as databaseModule from '@/modules/database/index.js';
import {
  findProjectWriteOwners,
  findProjectsWithin,
  isProjectMembershipEnforced,
  resolveWorkspaceProjectAdmission,
  unaddedRoleMayWrite,
  type ProjectWriteAct,
} from '@/modules/database/repositories/project-access.js';
import { isForbiddenProjectRoot } from '@/shared/secret-path-guard.js';

import { pathHasGitDirSegment } from '../../../../shared/git-safety.js';

/** 'unregistered': no registered project holds the path (the creation flow). */
export type ProjectPathWriteState = 'writable' | 'refused' | 'unregistered';

type ProjectRef = { project_id: string };

const mayWriteAll = (projects: ProjectRef[], userId: number | null, act: ProjectWriteAct): boolean => (
  projects.every((project) => (
    databaseModule.projectsDb.isProjectWritableByUser(project.project_id, userId, act) === true
  ))
);

/**
 * A folder no project holds. Registering it, or running an agent in it, reaches every project
 * inside it, so it is refused to whoever may not start work in all of them (narrows B-1314).
 */
function unregisteredState(folder: string, userId: number | null): ProjectPathWriteState {
  return mayWriteAll(findProjectsWithin(folder), userId, 'launch') ? 'unregistered' : 'refused';
}

/** Mode 'members': the admission that also confines the path to the workspace root. */
function enforcedState(rawPath: string, userId: number | null, act: ProjectWriteAct): ProjectPathWriteState {
  const admission = resolveWorkspaceProjectAdmission(rawPath, userId);
  if (!admission.allowed) return 'refused';
  if (!admission.projectId) return unregisteredState(rawPath, userId);
  return mayWriteAll([{ project_id: admission.projectId }], userId, act) ? 'writable' : 'refused';
}

/** Whether `userId` may do `act` in the folder `rawPath`. Any fault refuses. */
export function projectPathWriteState(
  rawPath: string | null | undefined,
  userId: number | null,
  act: ProjectWriteAct,
): ProjectPathWriteState {
  const folder = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!folder) return 'refused';
  try {
    if (isProjectMembershipEnforced()) return enforcedState(folder, userId, act);
    // One folder may be registered under several names: the caller must pass for all of them.
    const owners = findProjectWriteOwners(folder);
    if (owners.length === 0) return unregisteredState(folder, userId);
    return mayWriteAll(owners, userId, act) ? 'writable' : 'refused';
  } catch {
    return 'refused';
  }
}

/**
 * Whether `userId` may change `target` through a project whose own rule already passed (file, git
 * and share routes name the project in the URL): the deepest project(s) holding the resolved
 * target must accept the write too. `asEntry` is for changes to the entry itself (delete, rename,
 * discard): it adds every project at or inside the target. Any fault refuses.
 */
export function isProjectTargetWritable(target: string, userId: number | null, asEntry = false): boolean {
  try {
    const holders = findProjectWriteOwners(asEntry ? path.dirname(target) : target);
    const inside = asEntry ? findProjectsWithin(target, true) : [];
    return mayWriteAll([...holders, ...inside], userId, 'write');
  } catch {
    return false;
  }
}

/** True when a `.git` below `repositoryRoot` gives the project its own repository. A missing folder shares it. */
function hasOwnRepository(projectPath: string, repositoryRoot: string): boolean {
  if (!fs.existsSync(projectPath)) return false;
  const root = fs.realpathSync(repositoryRoot);
  for (let folder = fs.realpathSync(projectPath); folder !== root; folder = path.dirname(folder)) {
    if (path.dirname(folder) === folder) return false;
    if (fs.existsSync(path.join(folder, '.git'))) return true;
  }
  return false;
}

/**
 * Whether `userId` may change a repository: its history and index belong to the project(s) holding
 * its root, and with `wholeTree` (checkout, pull, first commit) its files belong to every project
 * inside it that has no repository of its own.
 */
export function isRepositoryWritable(repositoryRoot: string, userId: number | null, wholeTree: boolean): boolean {
  try {
    const inside = wholeTree
      ? findProjectsWithin(repositoryRoot).filter((project) => !hasOwnRepository(project.project_path, repositoryRoot))
      : [];
    return mayWriteAll([...findProjectWriteOwners(repositoryRoot), ...inside], userId, 'write');
  } catch {
    return false;
  }
}

export type WriteRefusal = { status: number; body: { error: string; code?: string } };

/** ADR-282 section 10: why a change in a project was refused, said only to someone who sees the project. */
export function projectIdWriteRefusal(projectId: string, userId: number | null): WriteRefusal {
  return databaseModule.projectsDb.isProjectVisibleToUser?.(projectId, userId) === true
    ? { status: 403, body: { error: 'Only people added to this project can write in it.', code: 'PROJECT_WRITE_REQUIRED' } }
    : { status: 404, body: { error: 'Project not found' } };
}

/**
 * The refusal of a target that belongs to, or holds, another project. In mode 'members' the caller
 * does not see that project, so the answer names nothing.
 */
export function projectTargetWriteRefusal(): WriteRefusal {
  return isProjectMembershipEnforced()
    ? { status: 403, body: { error: 'Permission denied' } }
    : { status: 403, body: { error: 'This belongs to, or holds, a project you were not added to.', code: 'PROJECT_WRITE_REQUIRED' } };
}

/**
 * Registers the folder a new chat or terminal starts in, with whoever starts it as its creator.
 * Otherwise session discovery registers it with no creator a moment later, and its own author
 * could no longer write there. Only a real folder no project holds; never a protected root.
 */
export function registerLaunchFolder(folder: string, userId: number | null): void {
  if (!Number.isInteger(userId) || projectPathWriteState(folder, userId, 'launch') !== 'unregistered') return;
  try {
    const real = fs.realpathSync(folder); // the name the harness records
    if (!fs.statSync(real).isDirectory()) return;
    if (isForbiddenProjectRoot(real) || pathHasGitDirSegment(real)) return;
    databaseModule.projectsDb.createProjectPath(real, null, userId, { preserveArchived: true });
  } catch (error) {
    console.error('[ADR-282] the folder of a new chat could not be registered', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The state of the folder a chat is recorded in; a chat with no folder has no project. */
function chatFolderState(
  projectPath: string | null | undefined,
  userId: number | null,
  act: ProjectWriteAct,
): ProjectPathWriteState {
  return projectPath?.trim() ? projectPathWriteState(projectPath, userId, act) : 'unregistered';
}

function startedChat(sessionId: string, userId: number | null): boolean {
  if (userId === null) return false;
  try {
    return databaseModule.participantsDb.hasSpawnConsent(sessionId, userId) === true;
  } catch {
    return false;
  }
}

/**
 * Whether `userId` may do `act` on a chat recorded in `projectPath`: its project's rule, or,
 * when no registered project holds it, only the person who started it.
 */
export function canWriteChat(
  sessionId: string,
  projectPath: string | null | undefined,
  userId: number | null,
  act: ProjectWriteAct,
): boolean {
  const state = chatFolderState(projectPath, userId, act);
  return state === 'writable' || (state === 'unregistered' && startedChat(sessionId, userId));
}

/**
 * {@link canWriteChat} for the live conversation (send, steer, stop, prompts, schedule), where the
 * platform roles of `unaddedRoleMayWrite` also keep control of a chat outside every project.
 */
export function canControlChat(
  sessionId: string,
  projectPath: string | null | undefined,
  userId: number | null,
  act: ProjectWriteAct,
): boolean {
  const state = chatFolderState(projectPath, userId, act);
  if (state !== 'unregistered') return state === 'writable';
  return startedChat(sessionId, userId) || unaddedRoleMayWrite(null, userId, act);
}
