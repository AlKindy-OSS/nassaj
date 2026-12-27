/** T-2260: a direct turn by A must spend only the account A picked, even when B runs out. */
import assert from 'node:assert/strict';

async function shareWithA(api, token, provider) {
  const response = await fetch(`${api}/api/credentials/p2-${provider}/grantees`, {
    method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ userIds: [1] }),
  });
  assert.equal(response.status, 200, `${provider}: sharing B with A returned ${response.status}`);
}

/** A failed request produces no billable output. Successful turns must show the model's exact usage. */
async function checkUsage(api, token, id, provider, exhausted) {
  const response = await fetch(`${api}/api/providers/costs/session/${id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200, `${provider}: usage lookup returned ${response.status}`);
  const { cost } = await response.json();
  assert.equal(cost.sessionId, id);
  assert.equal(cost.provider, provider);
  const output = cost.perModel.reduce((total, row) => total + row.tokens.output, 0);
  if (!exhausted) assert.ok(cost.available, `${provider}: ${cost.snapshotStatus} usage`);
  const expected = exhausted ? 0 : provider === 'claude' ? 1000 : 3;
  assert.equal(output, expected, `${provider}: reported ${output} output tokens, expected ${expected}`);
  return output;
}

/** Compare the model's own record of the paying account with the application's saved choice. */
async function directTurn({ memberTurn, models, query, say, api }, token, provider, payer, label, exhausted = false) {
  const credentialId = `p${payer}-${provider}`;
  const marker = `DIRECT ${provider} ${label}`;
  const uses = () => query(`SELECT 1 FROM audit_log WHERE action = 'credential_grant_used' AND user_id = 1
    AND json_extract(metadata, '$.provider') = ? AND json_extract(metadata, '$.ownerUserId') = 2`, provider).length;
  const before = uses();
  const id = await memberTurn(token, provider, marker, null, 'default', { credentialId, exhausted });
  const requests = models.log.filter(entry => entry.model === provider && entry.text.includes(marker));
  assert.ok(requests.length, `${marker}: the model received no request`);
  const expected = provider === 'claude' ? `Bearer made-up-token-${payer}` : `Bearer made-up-key-${payer}`;
  assert.ok(requests.every(entry => entry.account === expected), `${marker}: wrong account or fallback`);
  assert.equal(uses() > before, payer === 2, `${marker}: grant use must match A's choice`);
  if (exhausted) {
    assert.ok(requests.every(entry => entry.status === 429), `${marker}: no request may succeed`);
  } else {
    assert.ok(requests.some(entry => !entry.status), `${marker}: the model accepted no request`);
  }
  assert.ok(id, `${marker}: missing session id`);
  const pins = query('SELECT user_id, credential_id FROM session_credential_pins WHERE session_id = ? AND unit = ?', id, provider);
  assert.deepEqual(pins, [{ user_id: 1, credential_id: credentialId }], `${marker}: wrong saved writer or payer`);
  const output = await checkUsage(api, token, id, provider, exhausted);
  say(`PASS ${marker}: writer A, selected ${payer === 1 ? 'A' : 'B'}, ${exhausted ? 'HTTP 429 without fallback' : 'matched'}, output tokens ${output}`);
}

/** Run only inside the smoke test's isolated network with local model endpoints. */
export async function directAccountTrips(kit) {
  const a = await kit.login('relay_owner');
  const b = await kit.login('relay_member');
  for (const provider of ['claude', 'codex']) {
    await shareWithA(kit.api, b, provider);
    await directTurn(kit, a, provider, 1, 'own');
    await directTurn(kit, a, provider, 2, 'shared');
    await directTurn(kit, a, provider, 2, 'exhausted', true);
    await directTurn(kit, a, provider, 1, 'back on own');
  }
}
