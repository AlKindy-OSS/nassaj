import { COORDINATION_TAG } from './coordinationDirectives.js';
import { DESIGN_SKILL_TAG } from './designSkillGuidance.js';
import { DOCUMENT_SHARING_TAG, QUICK_REPLY_TAG } from './documentSharingInstructions.js';
import { PUBLIC_PAGE_TAG } from './publicPageGuidance.js';

/**
 * Every wrapper tag Nassaj puts into an outbound prompt. History readers strip
 * from this list, so a new injected block must be added here (B-2131; guarded by
 * server/modules/providers/list/antigravity/__tests__/injected-tags.test.ts).
 */
export const NASSAJ_INJECTED_PROMPT_TAGS: readonly string[] = [
  DOCUMENT_SHARING_TAG,
  PUBLIC_PAGE_TAG,
  DESIGN_SKILL_TAG,
  QUICK_REPLY_TAG,
  COORDINATION_TAG,
];
