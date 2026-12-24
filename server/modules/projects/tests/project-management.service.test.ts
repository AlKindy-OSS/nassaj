import assert from 'node:assert/strict';
import test from 'node:test';

import { createProject } from '@/modules/projects/services/project-management.service.js';
import { AppError } from '@/shared/utils.js';

const projectRow = {
  project_id: 'project-1',
  project_path: '/workspace/my-project',
  custom_project_name: 'my-project',
  isStarred: 0,
  isArchived: 0,
  visibility: 'public' as const,
  created_by: null,
};

test('createProject throws when project path is missing', async () => {
  await assert.rejects(
    async () => createProject({ projectPath: '' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'PROJECT_PATH_REQUIRED');
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
});

test('createProject throws when path validation fails', async () => {
  await assert.rejects(
    async () =>
      createProject(
        { projectPath: '/invalid/path' },
        {
          validatePath: async () => ({ valid: false, error: 'blocked path' }),
          ensureWorkspaceDirectory: async () => undefined,
          persistProjectPath: () => ({ outcome: 'created', project: projectRow }),
          getProjectByPath: () => projectRow,
          isPathAdmitted: () => true,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'INVALID_PROJECT_PATH');
      assert.equal(error.statusCode, 400);
      assert.equal(error.details, 'blocked path');
      return true;
    },
  );
});

test('createProject throws conflict when active project path already exists', async () => {
  await assert.rejects(
    async () =>
      createProject(
        { projectPath: '/workspace/my-project' },
        {
          validatePath: async () => ({ valid: true, resolvedPath: '/workspace/my-project' }),
          ensureWorkspaceDirectory: async () => undefined,
          persistProjectPath: () => ({ outcome: 'active_conflict', project: projectRow }),
          getProjectByPath: () => projectRow,
          isPathAdmitted: () => true,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'PROJECT_ALREADY_EXISTS');
      assert.equal(error.statusCode, 409);
      assert.equal(error.details, 'Project path already exists: /workspace/my-project');
      return true;
    },
  );
});

test('createProject falls back to directory name when custom name is not provided', async () => {
  let capturedCustomName: string | null = null;

  const result = await createProject(
    { projectPath: '/workspace/my-project', customName: '' },
    {
      validatePath: async () => ({ valid: true, resolvedPath: '/workspace/my-project' }),
      ensureWorkspaceDirectory: async () => undefined,
      persistProjectPath: (_projectPath, customName) => {
        capturedCustomName = customName;
        return {
          outcome: 'created',
          project: {
            ...projectRow,
            custom_project_name: customName,
          },
        };
      },
      getProjectByPath: () => projectRow,
      isPathAdmitted: () => true,
    },
  );

  assert.equal(capturedCustomName, 'my-project');
  assert.equal(result.outcome, 'created');
  assert.equal(result.project.displayName, 'my-project');
});

test('createProject returns archived reuse outcome when archived row is reused', async () => {
  const result = await createProject(
    { projectPath: '/workspace/my-project' },
    {
      validatePath: async () => ({ valid: true, resolvedPath: '/workspace/my-project' }),
      ensureWorkspaceDirectory: async () => undefined,
      persistProjectPath: () => ({
        outcome: 'reactivated_archived',
        project: {
          ...projectRow,
          isArchived: 1,
        },
      }),
      getProjectByPath: () => projectRow,
      isPathAdmitted: () => true,
    },
  );

  assert.equal(result.outcome, 'reactivated_archived');
  assert.equal(result.project.isArchived, true);
});

test('B-1423: an inadmissible path is refused before any lookup or write', async () => {
  const touched: string[] = [];
  await assert.rejects(
    async () =>
      createProject(
        { projectPath: '/workspace/my-project', createdBy: 7 },
        {
          validatePath: async () => ({ valid: true, resolvedPath: '/workspace/my-project' }),
          ensureWorkspaceDirectory: async () => { touched.push('mkdir'); },
          persistProjectPath: () => {
            touched.push('persist');
            return { outcome: 'active_conflict', project: projectRow };
          },
          getProjectByPath: () => { touched.push('lookup'); return projectRow; },
          isPathAdmitted: (projectPath, userId) => {
            assert.equal(projectPath, '/workspace/my-project');
            assert.equal(userId, 7);
            return false;
          },
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      // ADR-282: in mode 'all' the project is visible, so the refusal names the reason.
      assert.equal(error.code, 'PROJECT_WRITE_REQUIRED');
      assert.equal(error.statusCode, 403);
      return true;
    },
  );
  assert.deepEqual(touched, []);
});

test('B-1691 (qa F8): createProject refuses a resolved root inside .git whatever validatePath says', async () => {
  const touched: string[] = [];
  for (const resolvedPath of ['/workspace/P/.git', '/workspace/P/.git/nassaj-session-overlays/instances/x/workspace']) {
    await assert.rejects(
      async () => createProject(
        { projectPath: resolvedPath, createdBy: 7 },
        {
          validatePath: async () => ({ valid: true, resolvedPath }),
          ensureWorkspaceDirectory: async () => { touched.push('mkdir'); },
          persistProjectPath: () => { touched.push('persist'); return { outcome: 'created', project: projectRow }; },
          getProjectByPath: () => { touched.push('lookup'); return null; },
          isPathAdmitted: () => { touched.push('admit'); return true; },
        },
      ),
      (error: unknown) => error instanceof AppError && error.statusCode === 400
        && error.code === 'PROJECT_ROOT_FORBIDDEN',
    );
  }
  assert.deepEqual(touched, []);
});
