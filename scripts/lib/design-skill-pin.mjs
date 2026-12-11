/**
 * T-2179 / ADR-251: the design-skill pin (server/assets/design-tools/pin.json).
 * `skillTag` and `engineVersion` must agree with the vendored NOTICE.md and the exact
 * optionalDependencies in package.json; `reviewedAt` is the last monthly review
 * decision (a bump or a deferral), which the release preflight ages.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DESIGN_SKILL_PIN_REL = 'server/assets/design-tools/pin.json';
export const DESIGN_SKILL_MAX_AGE_DAYS = 35;
const ENGINES = ['@impeccable/cli-linux-x64', '@impeccable/cli-linux-arm64'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Read the pin and cross-check it; throws `design skill pin mismatch: …` on any disagreement.
 * @param {string} root repo root
 * @returns {{skillTag: string, engineVersion: string, pinnedAt: string, reviewedAt: string}}
 */
export function readDesignSkillPin(root) {
  const pin = JSON.parse(fs.readFileSync(path.join(root, DESIGN_SKILL_PIN_REL), 'utf8'));
  const { skillTag, engineVersion, pinnedAt, reviewedAt } = pin;
  if (!/^skill-v\d+\.\d+\.\d+$/.test(skillTag) || !/^\d+\.\d+\.\d+$/.test(engineVersion)
    || !DATE.test(pinnedAt) || !DATE.test(reviewedAt)) throw new Error('design skill pin is malformed');
  const notice = fs.readFileSync(path.join(root, 'server/assets/design-tools/impeccable/NOTICE.md'), 'utf8');
  if (!notice.includes(`Tag: \`${skillTag}\``)) throw new Error(`design skill pin mismatch: NOTICE.md is not ${skillTag}`);
  const optional = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).optionalDependencies ?? {};
  const drift = ENGINES.filter(name => optional[name] !== engineVersion);
  if (drift.length) throw new Error(`design skill pin mismatch: package.json ${drift.join(', ')} is not ${engineVersion}`);
  return { skillTag, engineVersion, pinnedAt, reviewedAt };
}

/**
 * Whole days since the last review decision.
 * @param {{reviewedAt: string}} pin
 * @param {number} now epoch ms
 */
export function designSkillPinAgeDays(pin, now) {
  return Math.floor((now - Date.parse(`${pin.reviewedAt}T00:00:00Z`)) / DAY_MS);
}

/**
 * The preflight warning line, or null while the pin is fresh.
 * @param {{reviewedAt: string}} pin
 * @param {number} now epoch ms
 * @returns {string|null}
 */
export function designSkillPinWarning(pin, now) {
  const age = designSkillPinAgeDays(pin, now);
  if (age <= DESIGN_SKILL_MAX_AGE_DAYS) return null;
  return `WARNING: design skill pin ${pin.skillTag} was last reviewed ${age} days ago`
    + ` (over ${DESIGN_SKILL_MAX_AGE_DAYS}); run the monthly design-skill review`;
}
