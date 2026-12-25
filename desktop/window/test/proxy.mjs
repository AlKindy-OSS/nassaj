/** The proxy setting of Windows for this user, for as long as `work` runs. */
import { powershell } from './session.mjs';

const KEY = "$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';";

export async function withProxySetting(address, work) {
  await powershell(`${KEY} Set-ItemProperty $key ProxyServer $env:TEST_PROXY; Set-ItemProperty $key ProxyEnable 1`, { TEST_PROXY: address });
  try {
    return await work();
  } finally {
    await powershell(`${KEY} Set-ItemProperty $key ProxyEnable 0; Remove-ItemProperty $key ProxyServer`);
  }
}
