/** Each account's own usage meter, read from the vendor with that account's throwaway login. */
import fs from 'node:fs';
import path from 'node:path';

export type Meter = Record<string, { used: number, open: boolean }>;

const RETRY_WAIT_MS = 60_000;
const RETRIES = 3;

const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));

async function getJson(url: string, headers: Record<string, string>): Promise<any> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (response.ok) return response.json();
    if (response.status !== 429 || attempt === RETRIES) throw new Error(`usage read answered ${response.status}`);
    await new Promise((resolve) => { setTimeout(resolve, RETRY_WAIT_MS); });
  }
}

export async function claudeMeter(configDir: string): Promise<Meter> {
  const { accessToken } = readJson(path.join(configDir, '.credentials.json')).claudeAiOauth;
  const body = await getJson('https://api.anthropic.com/api/oauth/usage', {
    Authorization: `Bearer ${accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.355',
  });
  return Object.fromEntries(['five_hour', 'seven_day'].flatMap((name) => (body[name]
    ? [[name, { used: Number(body[name].utilization) || 0, open: Boolean(body[name].resets_at) }]] : [])));
}

export async function codexMeter(codexHome: string): Promise<Meter> {
  const { tokens } = readJson(path.join(codexHome, 'auth.json'));
  const body = await getJson('https://chatgpt.com/backend-api/wham/usage', {
    Authorization: `Bearer ${tokens.access_token}`, 'chatgpt-account-id': tokens.account_id, Accept: 'application/json',
  });
  return Object.fromEntries(['primary_window', 'secondary_window'].flatMap((name) => (body.rate_limit?.[name]
    ? [[name, { used: Number(body.rate_limit[name].used_percent) || 0, open: true }]] : [])));
}

/** True when a window's usage rose, or an idle window was opened by a turn. */
export const moved = (before: Meter, after: Meter): boolean => Object.entries(after).some(([name, now]) =>
  now.used > (before[name]?.used ?? 0) || (now.open && before[name]?.open === false));

export const show = (meter: Meter): string => Object.values(meter).map((window) => `${window.used}%`).join('/') || '-';
