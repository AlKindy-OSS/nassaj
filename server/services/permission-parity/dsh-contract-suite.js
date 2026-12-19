/**
 * dsh-contract-suite — the static parts of the dsh integration contract (T-2091, ADR-225):
 * the security rows a composed dsh profile must still carry (measured: an unknown layer id is
 * ignored silently, so a renamed row would drop its protection without any error), the
 * test layer used by the offline contract run. ADR-269 G4: no engines.dsh range pre-check; the
 * staged contract run and the live capability rollback judge a candidate on what it does.
 */

/** Rows whose presence and state carry Nassaj's protection (llm origin, uploads, accounts, self-prompts, preset). */
export const DSH_SECURITY_ROWS = Object.freeze(['llm-deepseek', 'session-log-deepseek', 'plugin-package-inventory-deepseek',
  'session-telemetry-otel', 'plugin-manager', 'tool-plugin-manager', 'deepseek-account', 'llm-deepseek-account', 'llm-pi-ai',
  'goal-round-driver', 'tool-jobs', 'permission', 'ptc-runtime']);

/** The state each security row must have in the composed tree (a semantic --dump-config check). */
export const DSH_SECURITY_EXPECTATIONS = Object.freeze({
  'llm-deepseek': { config: { baseURL: 'https://api.deepseek.com/anthropic' } },
  'session-log-deepseek': { disabled: true },
  'plugin-package-inventory-deepseek': { disabled: true },
  'session-telemetry-otel': { disabled: true },
  'plugin-manager': { disabled: true },
  'tool-plugin-manager': { disabled: true },
  'deepseek-account': { disabled: true },
  'llm-deepseek-account': { disabled: true },
  'llm-pi-ai': { disabled: true },
  'goal-round-driver': { disabled: true },
  // T-1801 M3: no job output inline in a completion notice (it bypasses tools/post-execute).
  'tool-jobs': { config: { completionDelivery: 'quiet', inlineOutputBytes: '0' } },
  permission: { config: { defaultPreset: 'danger-full-access' } },
  'ptc-runtime': { disabled: true },
  'sandbox-policy': { config: { mode: 'danger-full-access' } },
  approval: { config: { policy: 'never' } },
  'nassaj-policy': {},
});

/**
 * T-2108: the expectations of a LOCAL turn's composed tree: the LLM row on the turn's
 * loopback corrector, the DeepSeek web rows off, every other row as above.
 * @param {string} baseURL the corrector origin
 * @returns {Record<string, {disabled?: boolean, config?: Record<string, string>}>}
 */
export function dshLocalSecurityExpectations(baseURL) {
  return {
    ...DSH_SECURITY_EXPECTATIONS,
    'llm-deepseek': { config: { baseURL, apiKeyEnv: 'NASSAJ_DSH_LOCAL_TOKEN' } },
    'web-search-deepseek': { disabled: true },
    'web-deepseek-api': { disabled: true },
  };
}

const unquote = (value) => value.trim().replace(/^'(.*)'$/s, '$1').replace(/^"(.*)"$/s, '$1');

/**
 * The rows of `dsh … --dump-config` (top-level `- id:` entries; `disabled`, `name` and
 * one-line `config` scalars).
 * @param {string} text
 * @returns {{ rows: Array<{ id: string, name?: string, disabled?: boolean, config: Record<string, string> }> }}
 */
export function parseDumpConfig(text) {
  const rows = [];
  let row = null;
  let inConfig = false;
  for (const line of String(text).split('\n')) {
    const start = /^- id: (.+)$/.exec(line);
    if (start) { row = { id: unquote(start[1]), config: {} }; rows.push(row); inConfig = false; continue; }
    if (!row) continue;
    const top = /^ {2}([A-Za-z]+):(.*)$/.exec(line);
    if (top) {
      inConfig = top[1] === 'config';
      if (top[1] === 'disabled') row.disabled = top[2].trim() === 'true';
      if (top[1] === 'name') row.name = unquote(top[2]);
      continue;
    }
    const nested = inConfig ? /^ {4}([A-Za-z]+): (.+)$/.exec(line) : null;
    if (nested) row.config[nested[1]] = unquote(nested[2]);
  }
  return { rows };
}

/** The security row ids missing from a composed tree. */
export function checkSecurityRows(dump) {
  const ids = new Set((dump?.rows ?? []).map((row) => row.id));
  return DSH_SECURITY_ROWS.filter((id) => !ids.has(id));
}

/** Every security row whose state differs from `expectations` (`id.key`), missing rows included. */
export function checkSecurityRowsSemantic(dump, expectations = DSH_SECURITY_EXPECTATIONS) {
  const byId = new Map((dump?.rows ?? []).map((row) => [row.id, row]));
  const problems = [];
  for (const [id, expected] of Object.entries(expectations)) {
    const row = byId.get(id);
    if (!row) { problems.push(`${id}: missing`); continue; }
    if (expected.disabled === true && row.disabled !== true) problems.push(`${id}.disabled`);
    for (const [key, value] of Object.entries(expected.config ?? {})) if (row.config?.[key] !== value) problems.push(`${id}.config.${key}`);
  }
  return problems;
}

/** Top-level rows of a patch layer text, by id (insert blocks keyed `insert:<ids>`). */
function layerRows(text) {
  const rows = new Map();
  let key = null;
  for (const line of text.split('\n')) {
    const id = /^- id: (.+)$/.exec(line);
    if (id) key = id[1].trim();
    else if (/^- insert:/.test(line)) key = `insert:${rows.size}`;
    else if (/^\S/.test(line) && !line.startsWith('#')) key = null;
    if (key) rows.set(key, `${rows.get(key) ?? ''}${line}\n`);
  }
  return rows;
}

/**
 * The offline-contract test layer: the pinned production layer with ONLY the llm-deepseek
 * row's baseURL pointed at the local fake LLM. changedRows is computed, not asserted here.
 * @param {string} production the pinned server/governance/dsh-nassaj-layer.yml text
 * @param {string} origin e.g. http://127.0.0.1:47000/anthropic
 */
export function buildDshTestLayer(production, origin) {
  const text = production.replace('baseURL: https://api.deepseek.com/anthropic', `baseURL: ${origin}`);
  const before = layerRows(production);
  const after = layerRows(text);
  const changedRows = [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
  return { text: `# T-2091 TEST LAYER — offline contract suite only; refused by prepareDshLaunch (pin).\n${text}`, changedRows };
}
