import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MODEL_SOURCES, ModelRedactionError, modelMarker, redactForModel,
} from './model-secret-redactor.js';
import { markerText } from './model-redaction/marker-text.js';

// Every fake credential is assembled at runtime from a deterministic alphabet walk,
// so no real-looking token or key marker exists as a literal in the tree.
const ALNUM = 'aB3cD5eF7gH9iJ2k' + 'L4mN6oP8qR1sT0uV' + 'wXyZ';
const fake = (length, offset = 0) => Array.from({ length }, (_, i) => ALNUM[(i * 7 + offset) % ALNUM.length]).join('');
const HEX = (length) => Array.from({ length }, (_, i) => '0123456789abcdef'[(i * 5 + 3) % 16]).join('');
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

const TOKENS = [
  ['github-token', ['gh', 'p_'].join('') + fake(36)],
  ['github-token', ['gh', 'o_'].join('') + fake(36, 1)],
  ['github-token', ['gh', 's_'].join('') + fake(36, 2)],
  ['github-pat', ['github', '_pat_'].join('') + fake(82, 3)],
  ['anthropic-key', ['sk', '-ant-'].join('') + `api03-${fake(40, 4)}`],
  ['aws-access-key', ['AK', 'IA'].join('') + 'Q7XK2M4N6P8R0T3V'],
  ['slack-token', ['xo', 'xb-'].join('') + `1234567890-${fake(24, 5)}`],
];
const GHP = TOKENS[0][1];
const JWT = [b64url({ alg: 'HS256', typ: 'JWT' }), b64url({ sub: 'u1', iat: 1 }), fake(43, 6)].join('.');
const PEM_KEY = ['-----BEGIN ', 'PRIVATE KEY-----\n', `${fake(64, 7)}\n${fake(64, 8)}\n`, '-----END ', 'PRIVATE KEY-----'].join('');
const KNOWN = fake(32, 9);

const M = (rule) => modelMarker(rule);
const code = (text, extra = {}) => redactForModel(text, { source: MODEL_SOURCES.CODE, ...extra });
const env = (text, source = MODEL_SOURCES.ENV_FILE) => redactForModel(text, { source });

test('marker carries only the rule id, no fingerprint bits', () => {
  assert.equal(M('jwt'), `${markerText('jwt')}`);
});

test('every vendor prefix is redacted in any source, the surrounding text kept', () => {
  for (const [rule, token] of TOKENS) {
    const out = code(`value: ${token} end`);
    assert.equal(out.text, `value: ${M(rule)} end`, rule);
    assert.deepEqual(out.hits, [{ rule, start: 7, end: 7 + token.length }], rule);
  }
});

test('KEY=<prefixed token> keeps the name, masks the token', () => {
  assert.equal(code(`GH_TOKEN=${GHP}`).text, `GH_TOKEN=${M('github-token')}`);
});

test('PEM private key blocks are redacted whole', () => {
  assert.equal(code(`before\n${PEM_KEY}\nafter`).text, `before\n${M('pem-private-key')}\nafter`);
});

test('JWT with a valid JSON header is redacted; eyJ junk is not', () => {
  assert.equal(code(`Authorization: Bearer ${JWT}`).text, `Authorization: Bearer ${M('jwt')}`);
  const junk = ['eyJ', fake(20, 1), '.', fake(20, 2), '.', fake(20, 3)].join('');
  assert.equal(code(junk).hits.length, 0);
});

test('known values: user:pass@host and Bearer are caught through the tokenizer', () => {
  const known = new Set([KNOWN]);
  const url = `postgres://admin:${KNOWN}@db.internal:5432/app`;
  assert.equal(code(url, { knownFingerprints: known }).text, `postgres://admin:${M('known-value')}@db.internal:5432/app`);
  assert.equal(code(`Bearer ${KNOWN}`, { knownFingerprints: known }).text, `Bearer ${M('known-value')}`);
  assert.equal(code(`X=${KNOWN}`, { knownFingerprints: (v) => v === KNOWN }).text, `X=${M('known-value')}`);
});

test('known values containing / and = are matched whole, not only by split parts', () => {
  const b64 = `${fake(20, 2)}/${fake(10, 3)}+${fake(6, 4)}==`;
  assert.equal(code(`SECRET_B64=${b64}`, { knownFingerprints: new Set([b64]) }).text, `SECRET_B64=${M('known-value')}`);
});

test('env-file assignment under a secret name is redacted; in code it is not', () => {
  const line = `JWT_SECRET=${HEX(64)}\nPORT=3000`;
  assert.equal(env(line).text, `JWT_SECRET=${M('assignment')}\nPORT=3000`);
  assert.equal(code(line).hits.length, 0);
  assert.equal(env(`export DB_PASSWORD="${fake(20)}"`).text, `export DB_PASSWORD="${M('assignment')}"`);
});

test('printenv, pm2 env and docker inspect shapes are env-shaped', () => {
  const v = fake(24, 1);
  assert.equal(env(`API_KEY=${v}`, MODEL_SOURCES.ENV_OUTPUT).text, `API_KEY=${M('assignment')}`);
  assert.equal(env(`API_KEY: ${v}`, MODEL_SOURCES.ENV_OUTPUT).text, `API_KEY: ${M('assignment')}`);
  assert.equal(env(`  "API_KEY=${v}",`, MODEL_SOURCES.ENV_OUTPUT).text, `  "API_KEY=${M('assignment')}",`);
});

test('sqlite / psql config tables and key|value rows (R6)', () => {
  const v = HEX(64);
  const T = MODEL_SOURCES.CONFIG_TABLE;
  assert.equal(env(`jwt_secret|${v}`, T).text, `jwt_secret|${M('assignment')}`);
  assert.equal(env(` jwt_secret | ${v} | 2026-12-04`, T).text, ` jwt_secret | ${M('assignment')} | 2026-12-04`);
  assert.equal(env(`jwt_secret,${v}`, MODEL_SOURCES.KV_ROWS).text, `jwt_secret,${M('assignment')}`);
  assert.equal(env(`key   | jwt_secret\nvalue | ${v}`, T).text, `key   | jwt_secret\nvalue | ${M('assignment')}`);
  assert.equal(env(`site_name|${fake(20)}`, T).hits.length, 0);
});

test('reviewer negatives: 0 hits in code and in env-shaped sources', () => {
  const samples = [
    'const password = req.body.password;',
    'const token = jwt.sign(payload, secret);',
    'sort_key=created_at',
    '"primary_key": "account_id"',
    'const secret = await readSecret(path);',
    `commit ${HEX(40)}`,
    'id 3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b',
  ];
  for (const sample of samples) {
    for (const source of Object.values(MODEL_SOURCES)) {
      assert.deepEqual(redactForModel(sample, { source }).hits, [], `${source}: ${sample}`);
    }
  }
});

test('env-shaped values that are not secret-shaped stay visible', () => {
  for (const line of [
    'SECRET_KEY_BASE=${RAILS_SECRET_FROM_VAULT}', 'API_TOKEN=<your-api-token-here>', 'TLS_KEY=/etc/ssl/private/server.pem',
    'GH_TOKEN=short', 'AUTH_TOKEN=process.env.UPSTREAM_TOKEN', 'PASSWORD_MIN_LENGTH=1234567890123456789',
    'token_endpoint: https://auth.example.com/oauth/token', 'secrets: ReadonlyArray<unknown>',
    'api_key: Omit<CredentialRow,', 'apiKey={formState.selectedApiKey}',
  ]) assert.deepEqual(env(line).hits, [], line);
});

test('placeholder tokens made of one repeated char are not redacted', () => {
  assert.equal(code(['gh', 'p_'].join('') + 'x'.repeat(36)).hits.length, 0);
});

test('fail closed: bad input and matcher errors throw a typed error, never partial text', () => {
  const codeOf = (fn) => { try { fn(); return null; } catch (e) { assert.ok(e instanceof ModelRedactionError); return e.code; } };
  assert.equal(codeOf(() => redactForModel(42, { source: 'code' })), 'invalid_input');
  assert.equal(codeOf(() => redactForModel('x', {})), 'invalid_source');
  assert.equal(codeOf(() => redactForModel('x', { source: 'nope' })), 'invalid_source');
  assert.equal(codeOf(() => redactForModel('x', { source: 'code', knownFingerprints: 7 })), 'invalid_matcher');
  const boom = () => { throw new Error('matcher down'); };
  assert.equal(codeOf(() => code(`token ${fake(30)}`, { knownFingerprints: boom })), 'detector_error');
  assert.equal(codeOf(() => redactForModel('a'.repeat(32), { source: 'code', maxLength: 16 })), 'oversize');
});

test('linear time: 4 MiB adversarial input in every source under 2 s', () => {
  const chunks = ['eyJ'.repeat(1000), 'A'.repeat(70000), '-----BEGIN '.repeat(50), 'jwt_secret|'.repeat(200),
    'KEY='.repeat(500), `${['gh', 'p_'].join('')}${'a'.repeat(5000)} `, ':@/='.repeat(4000)];
  let text = '';
  while (text.length < 4 * 1024 * 1024) text += chunks.join('\n');
  for (const source of Object.values(MODEL_SOURCES)) {
    const started = process.hrtime.bigint();
    redactForModel(text, { source, knownFingerprints: new Set([KNOWN]) });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2000, `${source}: ${ms} ms`);
  }
});

// ── qa-critic round 1 (T-1801 M1) ──────────────────────────────────────────

/** Best-of-3 wall time in ms after one warm-up run. */
function bestMs(fn) {
  fn();
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const started = process.hrtime.bigint();
    fn();
    best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
  }
  return best;
}
const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

const SCALING_INPUTS = [
  ['C1 colon run', MODEL_SOURCES.CODE, (n) => `${':'.repeat(n)}a`],
  ['C1 dot run', MODEL_SOURCES.CODE, (n) => `${'.'.repeat(n)}a`],
  ['C2 semicolon value', MODEL_SOURCES.ENV_FILE, (n) => fill(`API_KEY=${';'.repeat(8190)}x\n`, n)],
  ['C2 one long value', MODEL_SOURCES.ENV_FILE, (n) => `API_KEY=${';'.repeat(n)}x`],
  ['rejected value chain', MODEL_SOURCES.ENV_FILE, (n) => fill('key=(', n)],
  ['token value chain', MODEL_SOURCES.ENV_FILE, (n) => fill('token=(a', n)],
  ['json pair chain', MODEL_SOURCES.CONFIG_TABLE, (n) => fill('"key": "jwt_secret", "value": "', n)],
  ['table cells', MODEL_SOURCES.CONFIG_TABLE, (n) => fill('jwt_secret│', n)],
  ['column spaces', MODEL_SOURCES.KV_ROWS, (n) => fill('jwt_secret  ', n)],
];

test('linear time on crafted inputs: 1 MiB costs at most ~8x 256 KiB and stays under 1 s', () => {
  const options = { knownFingerprints: new Set([KNOWN]) };
  for (const [name, source, make] of SCALING_INPUTS) {
    const small = make(256 * 1024);
    const large = make(1024 * 1024);
    const smallMs = bestMs(() => redactForModel(small, { ...options, source }));
    const largeMs = bestMs(() => redactForModel(large, { ...options, source }));
    assert.ok(largeMs < 1000, `${name}: 1 MiB took ${largeMs.toFixed(0)} ms`);
    assert.ok(largeMs <= 8 * Math.max(smallMs, 5), `${name}: ${smallMs.toFixed(1)} -> ${largeMs.toFixed(1)} ms`);
  }
});

test('I1: a value longer than any internal bound is redacted to the end of its word', () => {
  const long = fake(20000, 3);
  assert.equal(env(`API_KEY=${long} next`).text, `API_KEY=${M('assignment')} next`);
  assert.equal(env(`jwt_secret|${long}`, MODEL_SOURCES.CONFIG_TABLE).text, `jwt_secret|${M('assignment')}`);
});

test('I2: a matcher that answers anything but a boolean is refused', () => {
  for (const answer of [1, 'yes', Promise.resolve(true), undefined]) {
    assert.throws(() => code(`token ${fake(30)}`, { knownFingerprints: () => answer }),
      (e) => e instanceof ModelRedactionError && e.code === 'invalid_matcher', String(answer));
  }
});

test('I3: sqlite line/box/column/json, mysql \\G and JSON pairs are config-table shapes', () => {
  const v = HEX(64);
  const T = (text) => env(text, MODEL_SOURCES.CONFIG_TABLE).text;
  assert.equal(T(`  key = jwt_secret\nvalue = ${v}`), `  key = jwt_secret\nvalue = ${M('assignment')}`);
  assert.equal(T(`  key: jwt_secret\nvalue: ${v}`), `  key: jwt_secret\nvalue: ${M('assignment')}`);
  assert.equal(T(`│ jwt_secret │ ${v} │`), `│ jwt_secret │ ${M('assignment')} │`);
  assert.equal(T(`key         value\njwt_secret  ${v}`), `key         value\njwt_secret  ${M('assignment')}`);
  assert.equal(T(`[{"key":"jwt_secret","value":"${v}"}]`), `[{"key":"jwt_secret","value":"${M('assignment')}"}]`);
  assert.equal(T(`{\n  "name": "api_token",\n  "value": "${v}"\n}`), `{\n  "name": "api_token",\n  "value": "${M('assignment')}"\n}`);
  assert.equal(T(`{"value": "${v}", "key": "jwt_secret"}`), `{"value": "${M('assignment')}", "key": "jwt_secret"}`);
  assert.deepEqual(env(`{"key":"site_title","value":"${v}"}`, MODEL_SOURCES.CONFIG_TABLE).hits, []);
});

test('I4: a bare `key` label never makes the setting name a secret', () => {
  for (const text of ['key   | smtp_relay_host_2\nvalue | smtp.example.com', '  key = smtp_relay_host_2',
    'key: smtp_relay_host_2', `key|${fake(24)}`]) {
    assert.deepEqual(env(text, MODEL_SOURCES.CONFIG_TABLE).hits, [], text);
  }
});

test('T1/T2/T3: dotted tokens, base64 paths, optional chaining and --flag= values', () => {
  const dotted = `${fake(24, 1)}.${fake(6, 2)}.${fake(27, 3)}`;
  assert.equal(env(`DISCORD_TOKEN=${dotted}`).text, `DISCORD_TOKEN=${M('assignment')}`);
  const slashB64 = `/${fake(30, 4)}/${fake(12, 5)}`;
  assert.equal(env(`SECRET_B64=${slashB64}`).text, `SECRET_B64=${M('assignment')}`);
  for (const line of ['api_token: config?.vendor?.apiToken', 'TLS_KEY=secrets/prod/server-key.pem',
    'TLS_KEY=/etc/ssl/private/server']) assert.deepEqual(env(line).hits, [], line);
  const pw = fake(24, 6);
  assert.equal(env(`"Args": ["--password=${pw}"]`, MODEL_SOURCES.ENV_OUTPUT).text,
    `"Args": ["--password=${M('assignment')}"]`);
});

test('I6: knownSpans hook adds caller-found spans (substring search) and is validated', () => {
  const text = `cmd -p${KNOWN} done`;
  const at = text.indexOf(KNOWN);
  const span = { start: at, end: at + KNOWN.length };
  const expected = `cmd -p${M('known-value')} done`;
  assert.equal(code(text, { knownSpans: () => [span] }).text, expected);
  assert.equal(code(text, { knownSpans: { findAll: () => [span] } }).text, expected);
  for (const bad of [[{ start: 5, end: 5 }], [{ start: -1, end: 3 }], [{ start: 0, end: 999 }], [{ start: 1.5, end: 3 }], 7]) {
    assert.throws(() => code(text, { knownSpans: () => bad }),
      (e) => e instanceof ModelRedactionError && e.code === 'invalid_matcher', JSON.stringify(bad));
  }
  assert.throws(() => code(text, { knownSpans: 7 }), (e) => e.code === 'invalid_matcher');
});
