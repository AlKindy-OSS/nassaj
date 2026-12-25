/** Everything a user of Nassaj did before the proof begins: an account, a project and a model on this computer. */
import { MODEL } from './fake-model.mjs';

/** The headers every call needs, signed in as `credentials`. */
export async function signedIn(origin, credentials) {
  const call = async (method, url, body, token) => {
    const response = await fetch(origin + url, { method, signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
    if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${(await response.text()).slice(0, 300)}`);
    return response.json();
  };
  const { token } = await call('POST', '/api/auth/login', credentials);
  return (method, url, body) => call(method, url, body, token);
}

export async function prepareAccount({ origin, credentials, project, model }) {
  const call = await signedIn(origin, credentials);
  await call('POST', '/api/user/git-config', { gitName: 'Local Test', gitEmail: 'local@example.com' });
  await call('POST', '/api/user/complete-onboarding', {});
  await call('POST', '/api/projects/create-project', { path: project });
  const { revision } = await call('GET', '/api/harness-availability');
  await call('PUT', '/api/harness-availability', { disabled: [], defaultHarness: 'claude', confirmDefault: true, revision });
  if (!model) return;
  await call('PUT', '/api/providers/local/settings', { enabled: true, consentVersion: '1' });
  await call('PUT', '/api/providers/local/settings/body', { body: 'claude', enabled: true });
  const { data } = await call('POST', '/api/providers/local/servers',
    { name: 'Proof', baseUrl: model.url, runtime: 'other', models: [{ id: MODEL, contextWindow: 200_000 }] });
  await call('POST', `/api/providers/local/servers/${data.id}/test`);
}
