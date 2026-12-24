/**
 * claude-protected-names — the files Claude Code asks before writing in every mode but bypass,
 * an allow rule included, because a shell, git, an editor or a package manager runs what they
 * say (ADR-275, T-2261). Measured name by name on Claude Code 2.1.355 with Write and touch
 * (__tests__/fixtures/claude-live/unprompted-2.1.355.json); case is ignored, as Claude ignores it.
 */
import path from 'node:path';

/** Protected with everything under them, at any depth. */
const DIRS = new Set(['.claude', '.git', '.vscode', '.idea', '.husky', '.devcontainer', '.cargo', '.yarn', '.mvn', '.lefthook', '.lefthook-local']);
/** Protected folders inside `.config`. */
const CONFIG_DIRS = new Set(['git', 'lefthook', 'lefthook-local']);
/** Protected file names, at any depth. */
const FILES = new Set(['.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_aliases', '.profile', '.zshrc', '.zprofile', '.zshenv',
  '.zlogin', '.zlogout', '.gitconfig', '.gitmodules', '.ripgreprc', '.mcp.json', '.claude.json', '.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml',
  '.pnp.cjs', '.pnp.js', '.pnp.loader.mjs', '.pnp.data.json', '.pnpmfile.cjs', '.pnpmfile.mjs', 'bunfig.toml', '.bunfig.toml', '.bazelrc',
  '.bazeliskrc', '.bazelversion', '.pre-commit-config.yaml', '.pre-commit-config.yml', '.devcontainer.json', 'gradle-wrapper.properties',
  'maven-wrapper.properties']);
const LEFTHOOK = /^\.?lefthook(?:-local)?\.(?:ya?ml|toml|jsonc?)$/u;
/** Wider than Claude's list, for the two commands that run without any question. */
const CREATED = /^(?:\..*|lefthook[\w-]*\.(?:ya?ml|toml|jsonc?)|bunfig\.toml|(?:gradle|maven)-wrapper\.properties)$/u;

const partsOf = (file) => file.toLowerCase().split(path.sep).filter(Boolean);

/** Whether a path (relative to its working dir, or absolute) carries one of Claude's protected names. */
export function isClaudeProtectedName(file) {
  const parts = partsOf(file);
  const name = parts.at(-1) ?? '';
  return FILES.has(name) || LEFTHOOK.test(name)
    || parts.some((part, index) => DIRS.has(part) || (part === '.config' && CONFIG_DIRS.has(parts[index + 1])));
}

/** Whether `touch` or `mkdir` must ask before creating this path: any hidden part, or a protected name. */
export const asksBeforeCreating = (file) => isClaudeProtectedName(file) || partsOf(file).some((part) => CREATED.test(part));
