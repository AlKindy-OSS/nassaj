import path from 'node:path';

import { listPinnedDirectory, openPinned, type PinnedHandle } from '@/modules/providers/shared/pinned-fd.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import { isMemberActor } from '@/services/isolation/credential-actor.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import type { ProviderSkill, ProviderSkillListOptions, ProviderSkillScanBudget, ProviderSkillSource } from '@/shared/types.js';
import { DEFAULT_PROVIDER_SKILL_READ_BYTES, readProviderSkillMarkdownDefinitionFromContent } from '@/shared/utils.js';

const MAX_ENTRIES = 512;
const SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const via = (parent: PinnedHandle, child: string) => `/proc/self/fd/${parent.handle.fd}/${child}`;

/** Walk only server-defined components and validated single folder names. */
async function inDirectory<T>(
  parent: PinnedHandle, names: string[], visit: (directory: PinnedHandle) => Promise<T>,
): Promise<T> {
  const [name, ...rest] = names;
  if (!name) return visit(parent);
  const child = await openPinned(path.join(parent.realpath, name), 'directory', { via: via(parent, name) });
  try {
    return await inDirectory(child, rest, visit);
  } finally {
    await child.handle.close();
  }
}

type Scan = ProviderSkillListOptions & { readBudget: ProviderSkillScanBudget };

function stopped({ signal, scanLimits }: ProviderSkillListOptions) {
  if (signal?.aborted) return true;
  if (!scanLimits || Date.now() < scanLimits.deadline) return false;
  scanLimits.onIncomplete?.('deadline');
  return true;
}

async function readChild(parent: PinnedHandle, name: string, scan: Scan) {
  const { readBudget: budget, scanLimits } = scan;
  const file = await openPinned(path.join(parent.realpath, name), 'file', { via: via(parent, name), singleLink: true });
  try {
    const size = Number(file.stat.size);
    if (stopped(scan)) return null;
    const max = Math.min(budget.maxBytes, scanLimits?.maxBytes ?? Infinity, DEFAULT_PROVIDER_SKILL_READ_BYTES);
    if (!Number.isSafeInteger(max) || !Number.isSafeInteger(budget.bytesRead)
        || budget.bytesRead < 0 || size > max - budget.bytesRead) {
      scanLimits?.onIncomplete?.('bytes');
      return null;
    }
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await file.handle.read(bytes, 0, size, 0);
    budget.bytesRead += bytesRead;
    const after = await file.handle.stat({ bigint: true });
    if (bytesRead !== size || after.ctimeNs !== file.stat.ctimeNs || after.nlink !== 1n) return null;
    return bytes.toString('utf8');
  } finally {
    await file.handle.close();
  }
}

async function scanSkills(root: PinnedHandle, options: Scan) {
  const skills: ProviderSkill[] = [];
  const limits = options.scanLimits;
  const limit = Math.min(limits?.maxEntries ?? MAX_ENTRIES, MAX_ENTRIES);
  const names = await listPinnedDirectory(root.handle, limit + 1);
  if (names.length > limit) limits?.onIncomplete?.('count');
  for (const name of names.slice(0, limit).sort()) {
    if (stopped(options)) break;
    if (!SKILL_NAME.test(name)) continue;
    try {
      const body = await inDirectory(root, [name], dir => readChild(dir, 'SKILL.md', options));
      if (body === null) continue;
      // agy plugin list omits documents without an explicit frontmatter name.
      const definition = readProviderSkillMarkdownDefinitionFromContent(body, '');
      if (!SKILL_NAME.test(definition.name)) continue;
      const skill: ProviderSkill = {
        provider: 'antigravity', name: definition.name, description: definition.description,
        command: '', scope: 'plugin', pluginName: 'nassaj', readOnly: true,
        sourcePath: path.join(root.realpath, name, 'SKILL.md'),
      };
      options.pinnedContent?.set(skill, body);
      skills.push(skill);
    } catch {
      limits?.onIncomplete?.('unreadable');
    }
  }
  return skills;
}

/** Inventory of this member's installed agy plugin. Grants may use a different runtime HOME. */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super('antigravity');
  }

  /** Keep managed writes unsupported and the generic path-reopening slash scanner unused. */
  protected async getSkillSources(): Promise<ProviderSkillSource[]> {
    return [];
  }

  /** Resolve the member tree without provisioning it or materializing a grant home during GET. */
  override async listSkills(options: ProviderSkillListOptions = {}): Promise<ProviderSkill[]> {
    const { userId, scanLimits } = options;
    if (!isMemberActor(userId) || stopped(options)) return [];
    if (scanLimits && scanLimits.maxDepth < 1) {
      scanLimits.onIncomplete?.('depth');
      return [];
    }
    const budget = options.readBudget ?? {
      maxBytes: scanLimits?.maxBytes ?? DEFAULT_PROVIDER_SKILL_READ_BYTES, bytesRead: 0,
    };
    const scan = { ...options, readBudget: budget };
    const home = userConfigDir(Number(userId));
    const users = await openPinned(path.dirname(home), 'directory').catch(() => null);
    if (!users) return [];
    try {
      const plugin = [path.basename(home), '.gemini', 'config', 'plugins', 'nassaj'];
      return await inDirectory(users, plugin, async (dir) => {
        const body = await readChild(dir, 'plugin.json', scan);
        if (!body) return [];
        const manifest = JSON.parse(body);
        if (manifest?.name !== 'nassaj' || !Array.isArray(manifest.components)
            || !manifest.components.includes('skills')) return [];
        return inDirectory(dir, ['skills'], root => scanSkills(root, scan));
      });
    } catch {
      return [];
    } finally {
      await users.handle.close();
    }
  }
}
