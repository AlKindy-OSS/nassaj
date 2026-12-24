/**
 * T-1853 — the single static guard over the deleted Gemini CLI provider, for the
 * server AND the client (it replaces src/geminiRemovalGuard.test.ts).
 *
 * Every file under server/, shared/, src/, public/, scripts/ and docs/team-wiki/ (plus
 * .env.example) whose content matches /gemini/i must be
 * listed below with the reason it legitimately keeps the word. The word is NOT
 * the provider in any of them: it is agy's credential unit (~/.gemini), agy's
 * governance file (GEMINI.md), Google's model family (gemini-*), a GEMINI_*
 * secret prefix, a colour theme named after the brand, or the typed refusal
 * for stale requests.
 *
 * Both directions fail:
 *  - a new file mentioning gemini (a leftover or a re-introduction) is unlisted;
 *  - a listed file that no longer mentions gemini is stale — which is exactly
 *    what a wrong grep-and-delete of an agy dependency looks like.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const SCANNED_ROOTS = ['server', 'shared', 'src', 'public', 'scripts', 'docs/team-wiki'];
const SCANNED_FILES = ['.env.example'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.artifacts', 'coverage']);
const PATTERN = /gemini/i;

const AGY_HOME = 'agy keeps its state and credential under ~/.gemini';
const AGY_MODELS = 'agy/Google gemini-* model names';
const AGY_GOVERNANCE = 'agy governance file GEMINI.md';
const THEME = "the 'gemini' colour theme preset, unrelated to the provider";
const CREDENTIAL_UNIT = "'gemini' is agy's credential unit (credential-principal.js)";

// B-2227: these files name the credential, model or plugin directory in specific contexts.
const AGY_MENTIONS = {
  'server/modules/providers/list/antigravity/__tests__/antigravity-catalog-credential.test.ts': /unit: 'gemini'|Gemini 3\.5 Flash \(Medium\)/g,
  'server/modules/providers/services/provider-models.service.ts': /Gemini as its storage unit/g,
  'server/services/model-redaction/agy-redaction-plugin.js': /'\.gemini(?:'|\/config\/)/g,
  'server/services/model-redaction/agy-redaction-plugin.test.js': /'\.gemini\/config\/plugins'/g,
  'server/services/model-redaction/redaction-bundle-deploy.js': /'\.gemini\/config\/plugins\/nassaj-redaction\/hooks\.json'/g,
};

/** Relative path → one-line reason it keeps the word. */
const ALLOWLIST: Readonly<Record<string, string>> = Object.freeze({
  'server/agy-cli.js': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/antigravity-catalog-credential.test.ts': `${CREDENTIAL_UNIT} and ${AGY_MODELS}`,
  'server/modules/providers/services/provider-models.service.ts': CREDENTIAL_UNIT,
  'server/services/model-redaction/agy-redaction-plugin.js': AGY_HOME,
  'server/services/model-redaction/agy-redaction-plugin.test.js': AGY_HOME,
  'server/services/model-redaction/redaction-bundle-deploy.js': AGY_HOME,
  'scripts/diagnostics/session-source-audit.mjs': `${AGY_HOME}; ${CREDENTIAL_UNIT}`,
  'scripts/diagnostics/session-source-audit.test.mjs': `${AGY_HOME}; ${CREDENTIAL_UNIT}`,
  'scripts/repair-agy-orphan-workspaces.mjs': AGY_HOME,
  'scripts/repair-agy-orphan-workspaces.test.mjs': AGY_HOME,
  'server/agy-cli.handover.test.ts': AGY_HOME,
  'server/agy-cli.peer-relay.acceptance.test.ts': AGY_HOME,
  'scripts/smoke/peer-relay-cross-harness.live.mjs': `${AGY_HOME}; a scripted Gemini API stands in for the model`,
  'scripts/smoke/peer-relay-cross-harness/models.mjs': 'the scripted Gemini API the real agy talks to',
  'server/modules/peer-relay/__tests__/agy-transcript.test.fixture.ts': AGY_HOME,
  'server/modules/peer-relay/__tests__/peer-r4-receive.acceptance.test.ts': CREDENTIAL_UNIT,
  'server/modules/providers/list/antigravity/__tests__/agy-peer-relay.real-binary.test.ts': `${AGY_HOME}; a scripted Gemini API stands in for the model`,
  'server/services/isolation/provider-sharing-retired.test.ts': `${AGY_HOME}: the operator agy tree a member must never reach`,
  'server/modules/providers/harness-update/descriptors.ts': AGY_HOME,
  // ADR-215 install cleanup and installer env: protections, not leftovers.
  'server/services/isolation/credential-gate.js': `${AGY_HOME}; ${CREDENTIAL_UNIT}`,
  'server/services/isolation/credential-gate.test.ts': `${AGY_HOME}; ${CREDENTIAL_UNIT}`,
  'server/modules/providers/harness-update/install-cleanup.ts': `cleanup deny-list protects ~/.gemini and the ~/.local/bin/gemini link; ${CREDENTIAL_UNIT}`,
  'server/modules/providers/harness-update/install-cleanup.test.ts': 'asserts the cleanup deny-list refuses ~/.gemini and ~/.local/bin/gemini',
  'server/modules/providers/harness-update/install.agy.test.ts': 'asserts agy install never touches ~/.gemini and never passes GEMINI_API_KEY',
  'server/modules/providers/harness-update/install.service.ts': 'installer env allow-list documents that GEMINI_* keys never reach an installer',
  'server/modules/providers/harness-update/install.service.test.ts': 'iron-rule env test: GEMINI_API_KEY must not reach an installer',
  'server/modules/providers/list/antigravity/agy-brain-dir.js': AGY_HOME,
  'server/modules/providers/list/antigravity/agy-brain-layout.ts': AGY_HOME,
  'server/modules/websocket/services/session-handover.test.ts': AGY_HOME,
  'server/modules/websocket/services/chat-websocket.context-guard.test.ts': `${AGY_MODELS}: an agy session pinned to a gemini model`,
  'server/agy-cli.lifecycle.test.ts': AGY_HOME,
  'server/removed-harness-hidden.acceptance.test.ts': "ADR-229 acceptance: retired 'gemini' rows must stay visible, not hidden",
  'server/agy-cli.model.test.ts': AGY_MODELS,
  'server/agy-cli.session-model.acceptance.test.ts': AGY_MODELS,
  'src/components/chat/utils/modelLevels.test.ts': AGY_MODELS,
  'src/components/chat/view/antigravityThinkingLevel.acceptance.test.tsx': AGY_MODELS,
  'server/agy-cli.registry-integration.test.ts': AGY_HOME,
  'server/agy-cli.stderr-surface.test.ts': 'recorded agy stderr for a Gemini model quota error',
  'server/agy-cli.utf8-chunk.test.ts': AGY_HOME,
  'server/modules/projects/services/codebase-stats.service.ts': 'stats skip .gemini dirs and GEMINI.md files',
  'server/modules/projects/tests/codebase-stats.service.test.ts': 'asserts .gemini is skipped by stats',
  'server/modules/providers/governance-preferences.routes.test.ts': AGY_GOVERNANCE,
  'server/modules/providers/list/antigravity/antigravity-auth.provider.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/antigravity-mcp.provider.ts': 'agy MCP config is .gemini/config/mcp_config.json',
  'server/modules/providers/list/antigravity/antigravity-skills.provider.ts': 'agy skills plugin is read from .gemini/config/plugins/nassaj',
  'server/modules/providers/list/antigravity/antigravity-models-cli.client.ts': AGY_MODELS,
  'server/modules/providers/list/antigravity/antigravity-models.provider.ts': AGY_MODELS,
  'server/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/antigravity-token-reader.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/__fixtures__/agy-progress.real.json': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/agy-failure-reason.test.ts': AGY_MODELS,
  'server/modules/providers/list/antigravity/__tests__/antigravity-auth.isolation.test.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/antigravity-auth.test.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/antigravity-catalog.test.ts': AGY_MODELS,
  'server/modules/providers/list/antigravity/__tests__/antigravity-mcp.provider.test.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/antigravity-models-cli.test.ts': AGY_MODELS,
  'server/modules/providers/list/antigravity/__tests__/antigravity-sync.test.ts': AGY_HOME,
  'server/modules/providers/list/catalog-isolation.test.ts': 'fake agy CLI catalog prints a Google gemini-* model id',
  'server/modules/providers/list/opencode/glm-carrier.integration.test.ts': 'asserts GEMINI_API_KEY is stripped',
  'server/modules/providers/list/opencode/opencode-models.provider.ts': 'OpenCode offers google/gemini-* models',
  'server/modules/providers/provider.routes.governance-link.test.ts': AGY_GOVERNANCE,
  'server/modules/providers/provider.routes.mcp-member-scope.test.ts': 'asserts nothing writes the legacy ~/.gemini/settings.json',
  'server/modules/providers/README.md': 'documents the agy MCP path under .gemini',
  'server/modules/providers/services/antigravity-active-model.service.ts': 'reads agy cli.log under ~/.gemini',
  'server/modules/providers/services/cost/cost-calculator.test.ts': 'prices a Google gemini-* model',
  'server/modules/providers/services/cost/model-pricing.ts': 'Google gemini-* model prices',
  'server/modules/providers/services/cost/model-vendor.test.ts': 'gemini-* models resolve to the google vendor',
  'server/modules/providers/services/cost/model-vendor.ts': 'gemini model prefix maps to the google vendor',
  'server/modules/providers/services/governance-preferences.integration.test.ts': AGY_GOVERNANCE,
  'server/modules/providers/services/mcp-placement.policy.ts': 'cleanup-only port for legacy ~/.gemini/settings.json entries',
  'server/modules/providers/services/mcp.service.ts': 'legacy .gemini/settings.json cleaner and agy MCP path',
  'server/modules/providers/services/provider-governance.service.test.ts': AGY_GOVERNANCE,
  'server/modules/providers/services/provider-governance.service.ts': 'agy gemini-md governance channel',
  'server/modules/providers/services/__tests__/antigravity-active-model.test.ts': AGY_MODELS,
  'server/modules/providers/tests/agy-gemini-unit.regression.test.ts': 'agy regression guard for this deletion',
  'server/modules/providers/tests/mcp.test.ts': 'legacy ~/.gemini/settings.json cleaner contract',
  'server/modules/providers/tests/temp-root-discovery.integration.test.ts':
    'writes an agy transcript fixture under ~/.gemini/antigravity-cli/brain',
  'server/modules/providers/tests/skills.antigravity.test.ts': 'asserts agy skills land under the member .gemini plugin dir',
  'server/modules/providers/tests/skills.private-store.test.ts':
    'asserts the retired gemini body is refused by the private skills routes',
  'server/modules/providers/tests/vendor-key.routes.test.ts':
    'asserts a retired gemini harness id is refused by the vendor-key routes',
  'server/modules/reference-materials/reference-materials.routes.test.ts': 'asserts no gemini entry; agy GEMINI.md channel',
  'server/modules/reference-materials/reference-materials.service.ts': AGY_GOVERNANCE,
  'server/routes/credential-grants.multi-grantor.acceptance.test.ts': "asserts the 'gemini' quota route is gone (404)",
  'server/routes/credential-grants.test.ts': CREDENTIAL_UNIT,
  'server/routes/credential-grants.ts': CREDENTIAL_UNIT,
  'server/routes/share-view.test.js': 'provider-name guard regex asserts no provider names in live-share code',
  'server/services/__fixtures__/b421-poisoned-transcript.jsonl': 'recorded transcript text (fixture data)',
  'server/services/__fixtures__/session-share/README.md': 'documents the agy transcript path under ~/.gemini (fixture data)',
  'server/services/__fixtures__/session-share/antigravity.jsonl': 'recorded agy transcript: ~/.gemini path and a Gemini model setting (fixture data)',
  'server/services/session-share-live-projection.test.ts': 'provider-name guard regex asserts no provider names in live-share code',
  'server/services/session-share-live.fixtures.integration.test.ts': 'places the agy transcript fixture under ~/.gemini',
  'server/services/session-share-snapshot.fixtures.integration.test.ts': 'places the agy transcript fixture under ~/.gemini',
  'server/services/permission-parity/__tests__/fixtures/claude-live/unprompted-2.1.355.json': 'measured Claude answers for touching a .gemini path (fixture data)',
  'scripts/agy-owner-check.mjs': AGY_HOME,
  'scripts/agy-owner-check.test.mjs': AGY_HOME,
  'scripts/lib/agy-guarded-check.mjs': AGY_HOME,
  'scripts/lib/agy-guarded-check.test.mjs': AGY_HOME,
  'server/agy-cli.claude-rules.real-cli.test.ts': AGY_HOME,
  'server/agy-cli.claude-rules.test.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/__tests__/agy-run-policy.test.ts': AGY_HOME,
  'server/modules/providers/list/antigravity/agy-policy-probe.ts': AGY_HOME,
  'server/services/permission-parity/__tests__/agy-claude-tools.test.ts': AGY_HOME,
  'server/services/permission-parity/agy-claude-tools.js': AGY_HOME,
  'server/services/permission-parity/__tests__/agy-member-hooks.test.ts': AGY_HOME,
  'server/services/permission-parity/agy-policy-files.js': AGY_HOME,
  'server/services/isolation/agy-onboarding.service.js': AGY_HOME,
  'server/services/isolation/agy-onboarding.test.ts': AGY_HOME,
  'server/modules/database/credential-registry.migration.test.ts': CREDENTIAL_UNIT,
  'server/modules/database/credential-registry.migration.ts': CREDENTIAL_UNIT,
  'server/modules/providers/services/named-credentials.view.ts': CREDENTIAL_UNIT,
  'server/services/isolation/credential-choice.js': CREDENTIAL_UNIT,
  'server/services/isolation/credential-principal.js': CREDENTIAL_UNIT,
  'server/services/isolation/multi-credentials.p1.acceptance.test.ts': CREDENTIAL_UNIT,
  'server/services/isolation/engine-carrier-survival.isolation.test.ts': 'asserts GEMINI_API_KEY is stripped',
  'server/services/isolation/gemini-governance-material.js': AGY_GOVERNANCE,
  'server/services/isolation/grant-home.js': 'grants link .gemini for the agy unit',
  'server/services/isolation/isolation.e2e.test.ts': CREDENTIAL_UNIT,
  'server/services/isolation/provider-cage-wiring.js': AGY_HOME,
  'server/services/isolation/provider-cage-wiring.test.ts': AGY_HOME,
  'server/services/isolation/provision-agy.test.ts': AGY_HOME,
  'server/services/isolation/provision-permissions.test.ts': 'per-user .gemini dir permissions',
  'server/services/isolation/provision-user-dirs.js': 'provisions per-user .gemini and GEMINI.md for agy',
  'server/services/isolation/resolve-provider-env.js': AGY_HOME,
  'server/services/isolation/sanitize-vendor-agent-env.js': 'strips GEMINI_* secrets from vendor agents',
  'server/services/isolation/sanitize-vendor-agent-env.test.js': 'asserts GEMINI_* handling',
  'server/services/isolation/inherited-credential-strip.test.ts': 'asserts an inherited GEMINI_API_KEY reaches no child (ADR-152 A1)',
  'server/services/isolation/vendor-single-launcher.guard.test.ts': 'asserts GEMINI_API_KEY is stripped',
  'server/services/transcript-parser.js': AGY_MODELS,
  'server/sessionManager.js': 'shared agy/kimi session store keeps the ~/.gemini/sessions path',
  'server/shared/secret-path-guard.test.ts': "asserts agy's ~/.gemini credential dir stays hidden",
  'server/shared/secret-path-guard.ts': "lists agy's ~/.gemini home among harness transcript homes",
  'server/shared/retired-provider-trace.guard.test.ts': 'this guard',
  'shared/retiredProviders.ts': 'the one place the retired id is named, for typed refusals',
  'src/components/chat/hooks/useProviderGovernance.ts': 'agy gemini-md governance mechanism id',
  'src/components/chat/view/ChatInterface.tsx': 'lists gemini among retired bodies never shown as an active provider',
  'src/components/chat/view/subcomponents/InlineModelSwitcher.local.test.tsx': AGY_MODELS,
  'src/components/chat/view/subcomponents/MessageModelBadge.test.tsx': 'badge label for a Google gemini-* model',
  'src/components/provider-auth/providerSelectionEmptyState.antigravityRows.test.tsx': AGY_MODELS,
  'src/components/provider-auth/retiredProviderSurfaces.test.ts':
    "docstring/asserts why gemini's runtime-deleted guard differs from the four body-only retirements (T-1953)",
  'src/components/settings/hooks/useCredentialGrants.ts': CREDENTIAL_UNIT,
  'src/components/settings/view/tabs/agents-settings/governanceToneNeutrality.test.tsx': AGY_GOVERNANCE,
  'src/components/settings/view/tabs/agents-settings/instructionSources.test.tsx': AGY_GOVERNANCE,
  'src/components/settings/view/tabs/ThemePresetPicker.tsx': THEME,
  'src/constants/providerModelFallbacks.ts': 'agy/opencode catalogs list Google gemini-* models',
  'src/i18n/locales/ar/settings.json': 'agy GEMINI.md governance channel text',
  'src/i18n/locales/de/settings.json': THEME,
  'src/i18n/locales/en/settings.json': 'agy GEMINI.md governance channel text',
  'src/i18n/locales/it/settings.json': THEME,
  'src/i18n/locales/ja/settings.json': THEME,
  'src/i18n/locales/ko/settings.json': THEME,
  'src/i18n/locales/ru/settings.json': THEME,
  'src/i18n/locales/tr/settings.json': THEME,
  'src/i18n/locales/zh-CN/settings.json': THEME,
  'src/lib/theme-presets.ts': THEME,
  'scripts/export-public.sh': 'publishes the neutral GEMINI.md that agy reads',
  'scripts/link-content.sh': 'materializes the GEMINI.md agy reads',
  'scripts/link-content.test.mjs': 'asserts GEMINI.md materialization for agy',
  'scripts/governance-write-guard-check.mjs': 'asserts the GEMINI.md governance entrypoint agy reads',
  'docs/team-wiki/00-updates.md': 'historical release note (history stays untouched)',
  '.env.example': 'GEMINI_API_KEY for OpenCode Google models and the GEMINI_* strip namespace',
  'src/lib/themeBoot.test.ts': THEME,
  'src/lib/themePrimaryContrast.test.ts': THEME,
  'src/lib/themeRingContrast.test.ts': THEME,
  'src/lib/themeStatusContrast.test.ts': THEME,
  'src/types/app.ts': 'excludes gemini among retired bodies from the ActiveBodyProvider type',
  // B-1771 test isolation and B-1760 credential strip: protections, not leftovers.
  'scripts/fixtures/provider-leak-parent-env.mjs': `${AGY_HOME}; a parent GEMINI_API_KEY the isolated runner must drop`,
  'scripts/lib/isolated-test-env.mjs': `${AGY_HOME}: the isolated test HOME re-roots it`,
  'scripts/run-isolated-node-tests.provider-leak.test.mjs': `${AGY_HOME}: asserts it resolves into the case home`,
  'server/modules/providers/services/provider-credential-files.ts': `${AGY_HOME} (~/.gemini/antigravity-cli)`,
  'server/modules/providers/services/provider-credential-files.test.ts': `${AGY_HOME} (~/.gemini/antigravity-cli)`,
  'server/services/isolation/provider-credential-env.js': 'GEMINI_API_KEY in the inherited credential env every spawn strips',
  'server/shared/__tests__/real-credential-guard.ts': `${AGY_HOME}: a real credential dotfile tests must never touch`,
  'server/shared/__tests__/real-credential-guard.test.ts': `${AGY_HOME}: asserts ~/.gemini credentials stay untouched`,
  // T-2094 agy over ACP: agy's own home, brain path and ACP auth method ids.
  'scripts/agy-acp-live-check.mjs': `${AGY_HOME}: live check reads the agy OAuth token and brain transcript`,
  'server/agy-cli.acp.acceptance.test.ts': CREDENTIAL_UNIT,
  'server/modules/database/repositories/sessions.adopt-runtime-id.test.ts': CREDENTIAL_UNIT,
  'server/agy-cli.acp.guards.test.ts': `${AGY_HOME}: member-home .gemini fixtures for the ACP guards`,
  // T-1801 M7: agy hook payloads recorded on the wire (home paths, model names, request body).
  'server/assets/claude-hooks/__tests__/fixtures/native-post/README.md': `${AGY_HOME}; ${AGY_MODELS}: documents the recorded agy payloads`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/call_mcp_tool-error.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/call_mcp_tool.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/invoke_subagent-acp.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/invoke_subagent.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/manage_task-acp.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/manage_task.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/read_file.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/read_resource-acp.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/read_resource.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/run_command-async-done.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/run_command-exit3.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/run_command.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/run_workflow-acp.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/run_workflow.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/search_web-acp.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy/search_web.json': `${AGY_HOME}; ${AGY_MODELS}: a recorded agy hook payload`,
  // B-2137: agy 1.6.3 tool results with no secret in them, which the redaction must leave as they are.
  'server/assets/claude-hooks/__tests__/fixtures/native-post/agy-1.6.3-clean-results.json':
    `${AGY_HOME}: the transcript paths agy names in its invoke_subagent and manage_subagents results`,
  // T-1801 M5/M7: the agy redaction plugin lives under the member's ~/.gemini.
  'server/services/model-redaction/native-redact-status.js': `${AGY_HOME}: reads the member's agy plugin hooks file`,
  'server/services/model-redaction/native-redact-status.test.js': `${AGY_HOME}: lays out the member's agy plugin`,
  'server/services/model-redaction/known-value-sources.test.ts': `${AGY_HOME}: an agy OAuth token fixture for known values`,
  'server/modules/providers/list/antigravity/agy-acp-runner.js':
    `${AGY_HOME}; agy ACP auth method ids (oauth-personal, gemini-api-key) and GEMINI_API_KEY`,
  'server/modules/providers/shared/acp/__tests__/fake-acp-agent.mjs':
    `${AGY_HOME}: fake agy ACP agent mirrors its brain path and auth method ids`,
  // B-2130: the member's nassaj plugin for agy lives under ~/.gemini/config.
  'server/services/isolation/agy-member-plugin.js': `${AGY_HOME}: keeps the member's nassaj plugin there current`,
  'server/services/isolation/agy-member-plugin.acceptance.test.ts': `${AGY_HOME}: member-home fixtures for the plugin sync`,
  'server/modules/websocket/services/shell-websocket.pty-isolation.test.ts':
    `${AGY_HOME}: asserts an agy terminal starts with the plugin current`,
  'server/services/isolation/agy-member-plugin.real-cli.test.ts': `${AGY_HOME}: member-home fixtures for the real agy`,
  'scripts/run-agy-real-test.sh': `${AGY_HOME}: hides the real agy homes from the sealed run`,
  // Antigravity weekly quota: 'gemini' names the grantable unit its readings are resolved by.
  'server/modules/providers/list/antigravity/antigravity-usage.client.ts':
    `${CREDENTIAL_UNIT}: \`agy usage\` refuses a handle of any other unit`,
  'server/modules/providers/services/usage/provider-quota.service.ts':
    `${CREDENTIAL_UNIT}: the unit the antigravity quota reader resolves`,
  'server/modules/providers/services/usage/usage-host-credential.b1744.test.ts':
    `${CREDENTIAL_UNIT}: grants and revokes it to prove whose home the quota read uses`,
  'server/modules/providers/tests/provider-quota.routes.test.ts':
    `${AGY_MODELS}; asserts the retired 'gemini' provider id still has no quota`,
  // B-2133: an account switch of the 'gemini' unit replaces Antigravity's model list.
  'server/modules/providers/services/provider-account-switch.service.ts':
    `${CREDENTIAL_UNIT}: maps the unit to the antigravity provider whose list it decides`,
  'server/modules/providers/tests/provider-account-changed.test.ts':
    `${CREDENTIAL_UNIT}: asserts that unit resolves to the antigravity provider`,
  'server/modules/providers/tests/provider-models-explicit-refresh.test.ts':
    `${AGY_HOME}: writes a member's fake agy credential there`,
  'server/routes/credential-grants.model-catalog.acceptance.test.ts':
    `${CREDENTIAL_UNIT}: the grant routes under test are /gemini/use and /gemini/grantees`,
  'server/routes/credentials.picker.acceptance.test.ts':
    `${CREDENTIAL_UNIT}: chooses a default credential of that unit`,
  'src/components/chat/hooks/useChatProviderState.modelCatalog.acceptance.test.ts':
    `${AGY_MODELS} in the served lists; ${CREDENTIAL_UNIT}, announced as the switched account`,
  'src/components/chat/view/subcomponents/InlineModelSwitcher.modelStatus.test.tsx': AGY_MODELS,
  'src/components/provider-auth/modelListStatus.acceptance.test.tsx':
    `${AGY_MODELS} in the shown lists; ${CREDENTIAL_UNIT}, whose grant the test selects`,
  'src/components/provider-auth/providerAccountEvents.ts':
    `${CREDENTIAL_UNIT}: maps the unit to the antigravity provider in the account-changed event`,
  // T-2267: the first boot creates ~/.gemini/sessions (sessionManager.js).
  'scripts/public-installer/finish-install.mjs':
    'a failed install removes the empty ~/.gemini folders the first boot made for the agy/kimi session store',
  // T-2179: vendored upstream tree, pinned by scripts/design-skill-tree-check.mjs; never edit it.
  'server/assets/design-tools/impeccable/reference/hooks.md':
    'vendored upstream design-tool doc (pinned tree) naming the Gemini CLI hook path, not a provider trace',
});

function collectMatchingFiles(): string[] {
  const matches: string[] = [];
  const walk = (relativeDir: string): void => {
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, relativeDir), { withFileTypes: true })) {
      const relative = path.posix.join(relativeDir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(relative);
      } else if (entry.isFile() && PATTERN.test(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8'))) {
        matches.push(relative);
      }
    }
  };
  for (const root of SCANNED_ROOTS) walk(root);
  for (const file of SCANNED_FILES) {
    if (PATTERN.test(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))) matches.push(file);
  }
  return matches.sort();
}

test('every gemini mention in the scanned roots is allowlisted with a reason', () => {
  const unlisted = collectMatchingFiles().filter((file) => !Object.hasOwn(ALLOWLIST, file));
  assert.deepEqual(unlisted, [], 'remove the leftover, or allowlist it with a one-line reason');
});

test('the agy catalog and redaction references stay within the recorded uses', () => {
  for (const [file, allowed] of Object.entries(AGY_MENTIONS)) {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.doesNotMatch(source.replace(allowed, ''), PATTERN, file);
  }
});

test('no allowlist entry is stale (a missing mention may be a wrong agy deletion)', () => {
  const matching = new Set(collectMatchingFiles());
  const stale = Object.keys(ALLOWLIST).filter((file) => !matching.has(file));
  assert.deepEqual(stale, [], 'check the agy dependency was not deleted, then drop the entry');
});

test('every allowlist entry carries a non-empty reason', () => {
  for (const [file, reason] of Object.entries(ALLOWLIST)) {
    assert.ok(reason.trim().length > 0, `${file} needs a reason`);
  }
});
