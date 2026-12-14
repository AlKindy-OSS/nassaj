import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { invocationIdentity, isSkillName, skillHash } from './skill-observation-parser.js';
import { canScan, type ScanBudget, type SkillScanState, type SkillSource } from './skill-observation-scan.js';

const CARD_READ_LIMIT = 64 * 1024;
const MAX_CARD_SKILLS = 32;

/** A card name usable as one path segment: no separators, no dot-only names, bounded length. */
export const isSafeAgentType = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && !value.includes('..');

/**
 * Skill names of a card's one-line flow list `skills: [a, "b"]` inside its
 * leading `---` frontmatter. Block lists and anything else yield nothing;
 * names failing the shared skill-name rule are dropped.
 */
export function parseCardSkills(text: string): string[] {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  const list = frontmatter && /^skills:[ \t]*\[([^\]\r\n]*)\][ \t]*$/m.exec(frontmatter)?.[1];
  if (!list) return [];
  const names = list.split(',').map((item) => item.trim().replace(/^(['"])(.*)\1$/, '$2')).filter(isSkillName);
  return [...new Set(names)].slice(0, MAX_CARD_SKILLS);
}

/**
 * The `skills:` of `<configHome>/agents/<agentType>.md`, or [] when the type is
 * unsafe or the card is missing, unreadable or not a regular file. Follows the
 * symlinks Claude Code itself follows (live homes link `agents` to a shared
 * catalog); only the frontmatter prefix is read and only validated names leave.
 */
async function readCardSkills(configHome: string, agentType: unknown, budget: ScanBudget): Promise<string[]> {
  if (!isSafeAgentType(agentType) || !canScan(budget)) return [];
  budget.operations += 4;
  try {
    const card = await realpath(path.join(configHome, 'agents', `${agentType}.md`));
    if (!card.endsWith('.md')) return [];
    const handle = await open(card, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) return [];
      const buffer = Buffer.alloc(Math.min(CARD_READ_LIMIT, Math.max(0, 8 * 1024 * 1024 - budget.bytes)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      budget.bytes += bytesRead;
      return canScan(budget) ? parseCardSkills(buffer.toString('utf8', 0, bytesRead)) : [];
    } finally { await handle.close(); }
  } catch { return []; }
}

/** Record one preloaded skill of `source`; false when the observation cap is reached. */
function recordPreloaded(state: SkillScanState, source: SkillSource, name: string): boolean {
  // Same identity a Skill call of this name in this source would get, so both group together.
  const identity = invocationIdentity(state.provider, name,
    (value) => state.invocationDefinitions.get(value) ?? null, `${state.owner}:${source.identity}`);
  const id = skillHash('event', state.provider, state.owner, source.identity, 'preloaded', identity.key);
  if (state.observations.has(id)) return true;
  if (state.observations.size >= 1000) { state.reasons.add('memory_limit'); return false; }
  state.observations.set(id, {
    id, provider: state.provider, sourceSessionId: skillHash('source', state.provider, state.owner, source.identity),
    rootSessionId: skillHash('root', state.provider, state.owner, state.sessionId), turnId: null,
    actorId: skillHash('actor', state.provider, state.owner, source.identity),
    actorKind: source.actorKind, actorToolCallId: source.actorToolCallId,
    skillKey: identity.key, skillName: identity.name, evidence: 'read', outcome: 'succeeded',
    occurredAt: source.startedAt, source: 'transcript', attribution: 'exact', origin: 'preloaded',
  });
  return true;
}

/**
 * Adds the card-preloaded skills of every valid Claude subagent source not yet
 * looked up. A missing or malformed card adds nothing and changes no coverage.
 */
export async function addPreloadedSkills(state: SkillScanState, budget: ScanBudget): Promise<void> {
  for (const source of state.sources.values()) {
    if (source.actorKind !== 'subagent' || source.preloadChecked || !source.valid) continue;
    if (!canScan(budget)) return;
    const skills = await readCardSkills(state.configHome, source.agentType, budget);
    if (!canScan(budget)) return;
    source.preloadChecked = true;
    for (const name of skills) if (!recordPreloaded(state, source, name)) return;
  }
}
