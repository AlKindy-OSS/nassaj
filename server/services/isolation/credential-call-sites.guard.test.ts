/**
 * credential-call-sites.guard.test.ts — ADR-273 §3.2 static guard (C1), P1 acceptance (3):
 * «الحارس الثابت يفشل عند إضافة موضع تشغيل غير مسجَّل».
 *
 * Parses every server source file with the TypeScript parser and fails when:
 *   (a) a legacy credential decision (`resolveCredentialPrincipal`, `decideUnitPrincipal`) is
 *       called outside the three modules that own the decision;
 *   (b) a file names an env builder (`resolveProviderEnv`, `resolveModelRunEnv`,
 *       `claudeSpawnEnvFor`, `resolveCatalogEnv`, `resolveClaudeModelRunEnvWithGrant`) and is not
 *       in CALL_SITE_REGISTRY with its rule (PIN, OWN, READ, REFUSE, or SEAM for the builders);
 *   (c) `resolveProviderEnv` / `claudeSpawnEnvFor` is called without a `credential` argument
 *       more often than the file's registered own-primary count (`own`), or with `honorGrants`
 *       (ignored by the builders since P1, so it would silently change the tree).
 *
 * A new spawn site therefore fails the build until it is registered with a rule. Pure: no DB,
 * no network. Runner: node:test (scripts/run-isolated-node-tests.mjs).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import ts from 'typescript';

type Rule = 'PIN' | 'OWN' | 'READ' | 'REFUSE' | 'SEAM';
type SiteEntry = { rules: Rule[], own?: number, note?: string };
type SiteScan = { builders: boolean, decisions: number, uncredentialed: number, honorGrants: number };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const SERVER_DIR = path.join(REPO_ROOT, 'server');

const ENV_BUILDERS = new Set([
  'resolveProviderEnv', 'resolveModelRunEnv', 'claudeSpawnEnvFor', 'resolveCatalogEnv',
  'resolveClaudeModelRunEnvWithGrant',
]);
/** Builders that take an explicit `{ credential }`; the others admit through the gate. */
const CREDENTIAL_BUILDERS = new Set(['resolveProviderEnv', 'claudeSpawnEnvFor']);
const DECISIONS = new Set(['resolveCredentialPrincipal', 'decideUnitPrincipal']);
const DECISION_OWNERS = new Set([
  'server/services/isolation/credential-principal.js',
  'server/services/isolation/credential-choice.js',
  'server/services/isolation/credential-gate.js',
]);

const ISO = 'server/services/isolation';
const PROV = 'server/modules/providers/list';
const SVC = 'server/modules/providers/services';

/**
 * Every server file that names an env builder, with its ADR-273 §3.2 rule. `own` = calls of
 * `resolveProviderEnv`/`claudeSpawnEnvFor` that run on the member's own primary (no handle).
 */
export const CALL_SITE_REGISTRY: Record<string, SiteEntry> = {
  [`${ISO}/resolve-provider-env.js`]: { rules: ['SEAM'] },
  [`${ISO}/credential-gate.js`]: { rules: ['SEAM'] },
  [`${ISO}/claude-spawn-env.js`]: { rules: ['SEAM'] },
  [`${ISO}/claude-grant-spawn.js`]: { rules: ['SEAM'] },
  [`${ISO}/resolve-claude-run-profile.js`]: { rules: ['SEAM', 'PIN'] },
  [`${ISO}/codex-local-run.js`]: { rules: ['OWN'], own: 1, note: 'local engine; never on a grant' },
  'server/claude-sdk.js': { rules: ['PIN', 'READ'], note: 'built-in commands probe: READ (P1)' },
  'server/openai-codex.js': { rules: ['PIN'] },
  'server/agy-cli.js': { rules: ['PIN'] },
  'server/opencode-cli.js': { rules: ['PIN', 'OWN'], own: 1, note: 'spawn-vendor branch OWN' },
  'server/services/codex-app-server.js': { rules: ['PIN'] },
  'server/routes/commands.js': { rules: ['READ'] },
  [`${PROV}/antigravity/agy-acp-runner.js`]: { rules: ['PIN'] },
  [`${PROV}/antigravity/antigravity-mcp.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/antigravity/antigravity-models-cli.client.ts`]: { rules: ['READ'] },
  [`${PROV}/antigravity/antigravity-token-reader.ts`]: { rules: ['READ'] },
  [`${PROV}/antigravity/antigravity-usage.client.ts`]: {
    rules: ['READ'], note: '`agy usage` on the caller\'s handle: own home or grant home; none, no run',
  },
  [`${PROV}/claude/claude-auth.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/claude/claude-catalog.client.ts`]: { rules: ['READ'] },
  [`${PROV}/claude/claude-credentials.writer.ts`]: { rules: ['OWN'], own: 1 },
  [`${PROV}/claude/claude-home.ts`]: { rules: ['READ', 'OWN'], own: 1 },
  [`${PROV}/claude/claude-mcp.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/codex/codex-auth.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/codex/codex-credentials.writer.ts`]: { rules: ['OWN'], own: 1 },
  [`${PROV}/codex/codex-home.ts`]: { rules: ['READ', 'OWN'], own: 1 },
  [`${PROV}/codex/codex-mcp.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/codex/codex-models.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/codex/codex-models-refresh.ts`]: { rules: ['OWN'], own: 1 },
  [`${PROV}/codex/codex-login-renewal.ts`]: { rules: ['OWN'], own: 1, note: 'the login the quota reader already resolved: own, or the owner of a live share' },
  [`${PROV}/antigravity/agy-run-policy.ts`]: { rules: ['READ'], note: 'the rules and hooks of the member\'s current Claude choice; no bearer' },
  [`${PROV}/codex/codex-run-policy.ts`]: { rules: ['READ'], note: 'the rules and hooks of the member\'s current Claude choice; no bearer' },
  [`${PROV}/dsh/dsh-launch.js`]: { rules: ['OWN'], own: 1, note: 'own deepseek key (gate ownOnly)' },
  [`${PROV}/dsh/dsh-permission-parity.js`]: { rules: ['READ'] },
  [`${PROV}/opencode/opencode-governance.ts`]: { rules: ['READ'] },
  [`${PROV}/opencode/opencode-home.ts`]: {
    rules: ['READ', 'OWN'], note: 'OWN passes a null credential (honorGrants: false callers)',
  },
  [`${PROV}/opencode/opencode-models.provider.ts`]: { rules: ['READ'] },
  [`${PROV}/opencode/opencode-run-permissions.ts`]: { rules: ['READ'] },
  'server/modules/providers/shared/vendor/vendor-runtime.js': { rules: ['PIN'] },
  [`${SVC}/claude-usage.service.ts`]: { rules: ['OWN'], own: 1 },
  [`${SVC}/harness-credential-inventory.ts`]: { rules: ['OWN'], own: 1 },
  [`${SVC}/session-fork.service.ts`]: { rules: ['READ'] },
  [`${SVC}/usage/provider-quota.service.ts`]: { rules: ['READ', 'OWN'], own: 1 },
  [`${SVC}/cost/billing-anchor.service.ts`]: { rules: ['READ'] },
  'server/modules/turn-supervisor/adapters/claude-sdk-adapter.ts': { rules: ['PIN'] },
  'server/modules/turn-supervisor/adapters/codex-cli-adapter.ts': { rules: ['PIN'] },
  'server/modules/turn-supervisor/adapters/extended-cli-adapter.ts': { rules: ['PIN'] },
  'server/modules/turn-supervisor/hosted-turn-supervisor.service.ts': { rules: ['PIN'] },
  'server/modules/workflow-supervisor/background-env.ts': {
    rules: ['PIN'], note: 'the credential stored at creation (M5, flag on); a legacy task: the default',
  },
  'server/modules/websocket/services/shell-websocket.service.ts': { rules: ['OWN'], own: 1 },
  'server/services/permission-parity/claude-parity-engine.js': { rules: ['READ'] },
  'server/services/standalone-terminals/standalone-terminal-registry.ts': { rules: ['OWN'], own: 1 },
};

/** The callee name of a call, seeing through `(x as T)(…)` and parentheses. */
function calleeName(expression: ts.Expression): string | null {
  let node: ts.Expression = expression;
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
    node = node.expression;
  }
  return ts.isIdentifier(node) ? node.text : null;
}

/** Whether a call's arguments mention `credential` (property or shorthand) or `honorGrants`. */
function argumentsMention(call: ts.CallExpression, name: string): boolean {
  const pattern = new RegExp(`\\b${name}\\b`);
  return call.arguments.some((argument) => pattern.test(argument.getText()));
}

/**
 * Scans one source text: whether it names an env builder, and its decision calls,
 * uncredentialed builder calls and builder calls that pass `honorGrants`.
 */
export function scanSource(fileName: string, text: string): SiteScan {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const scan: SiteScan = { builders: false, decisions: 0, uncredentialed: 0, honorGrants: 0 };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && ENV_BUILDERS.has(node.text)) scan.builders = true;
    if (ts.isCallExpression(node)) countCall(node, scan);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scan;
}

/** Adds one call expression to the scan. */
function countCall(call: ts.CallExpression, scan: SiteScan): void {
  const name = calleeName(call.expression);
  if (!name) return;
  if (DECISIONS.has(name)) scan.decisions += 1;
  if (!CREDENTIAL_BUILDERS.has(name)) return;
  if (!argumentsMention(call, 'credential')) scan.uncredentialed += 1;
  if (argumentsMention(call, 'honorGrants')) scan.honorGrants += 1;
}

/** The violations of one scanned file against the registry. */
export function siteViolations(file: string, scan: SiteScan, registry: Record<string, SiteEntry>): string[] {
  const violations: string[] = [];
  if (scan.decisions > 0 && !DECISION_OWNERS.has(file)) {
    violations.push(`${file}: decides the credential itself (ADR-273 §3.2 (a))`);
  }
  const entry = registry[file];
  if (scan.builders && !entry) violations.push(`${file}: env builder site not registered with a rule (§3.2 (b))`);
  if (!entry) return violations;
  if (scan.uncredentialed !== (entry.own ?? 0)) {
    violations.push(`${file}: ${scan.uncredentialed} env builder call(s) without a credential, `
      + `registered own=${entry.own ?? 0} (§3.2 (c))`);
  }
  if (scan.honorGrants > 0) violations.push(`${file}: passes honorGrants to an env builder (§3.2 (c))`);
  return violations;
}

/** Recursively collects production .js/.ts/.mjs sources under a dir. */
function collectSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', '__tests__', 'tests', 'fixtures'].includes(entry.name)) {
        out.push(...collectSources(full));
      }
    } else if (/\.(js|ts|mjs)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Scans the server tree; returns violations and the registered files no longer seen. */
function scanServerTree(): { violations: string[], stale: string[] } {
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const file of collectSources(SERVER_DIR)) {
    const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
    const scan = scanSource(rel, fs.readFileSync(file, 'utf8'));
    if (scan.builders) seen.add(rel);
    violations.push(...siteViolations(rel, scan, CALL_SITE_REGISTRY));
  }
  return { violations, stale: Object.keys(CALL_SITE_REGISTRY).filter((file) => !seen.has(file)) };
}

describe('ADR-273 §3.2 static guard: every credential call site is registered with its rule', () => {
  it('the server tree has no unregistered, undeciding-rule or uncredentialed env builder site', () => {
    const { violations, stale } = scanServerTree();
    assert.deepEqual(violations, [], `register the site with its rule:\n${violations.join('\n')}`);
    assert.deepEqual(stale, [], 'registry rows for files that no longer build an env');
  });

  it('an extra Anthropic key is injected through one function with two callers (§3.4)', () => {
    const callers = collectSources(SERVER_DIR)
      .filter((file) => /\binjectExtraClaudeKey\(/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join('/')).sort();
    assert.deepEqual(callers, [
      `${PROV}/claude/claude-catalog.client.ts`,
      `${ISO}/claude-credential-env.js`,
      `${ISO}/claude-grant-spawn.js`,
    ]);
  });

  it('an added, unregistered spawn site fails', () => {
    const text = `import { resolveProviderEnv } from './resolve-provider-env.js';
      export const env = (user) => resolveProviderEnv(user, 'claude', process.env, 'agent');`;
    const violations = siteViolations('server/new-launcher.js', scanSource('new-launcher.js', text), CALL_SITE_REGISTRY);
    assert.ok(violations.some((line) => line.includes('not registered')), violations.join('\n'));
  });

  it('a registered PIN site that drops the handle, or passes honorGrants, fails', () => {
    const registry = { 'server/pin.js': { rules: ['PIN'] as Rule[] } };
    const dropped = scanSource('pin.js', 'claudeSpawnEnvFor(user, process.env, { honorGrants: false });');
    const violations = siteViolations('server/pin.js', dropped, registry);
    assert.equal(violations.length, 2, violations.join('\n'));
    const carried = scanSource('pin.js', 'claudeSpawnEnvFor(user, process.env, { credential });');
    assert.deepEqual(siteViolations('server/pin.js', carried, registry), []);
  });

  it('a builder passed as a value is a site too, and a file deciding the credential itself fails', () => {
    const asValue = scanSource('x.ts', 'const resolve = deps.resolveEnv ?? (resolveProviderEnv as R);');
    assert.equal(asValue.builders, true);
    const decides = scanSource('x.js', 'const p = resolveCredentialPrincipal(user, "claude");');
    assert.match(siteViolations('server/x.js', decides, {}).join('\n'), /decides the credential itself/);
  });
});
