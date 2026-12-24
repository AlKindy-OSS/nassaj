import { mock } from 'node:test';

type MockedProject = { project_id: string; project_path?: string | null };

/**
 * For suites that replace the database barrel: answers "which registered project holds this
 * folder" (ADR-282) from `lookup`, so it agrees with the suite's own mocked `projectsDb`.
 * Everything else in the module stays real. Call it before importing the code under test.
 */
export async function mockProjectFolders(
  lookup: (folder: string) => MockedProject | null | undefined,
): Promise<void> {
  // The barrel is already mocked. Only the real repository can supply the unchanged exports.
  // eslint-disable-next-line boundaries/dependencies
  const real = await import('@/modules/database/repositories/project-access.js');
  mock.module('@/modules/database/repositories/project-access.js', {
    namedExports: {
      ...real,
      findProjectWriteOwners: (folder: string) => {
        const project = lookup(folder);
        return project ? [{ project_path: folder, ...project }] : [];
      },
      findProjectsWithin: () => [],
    },
  });
}
