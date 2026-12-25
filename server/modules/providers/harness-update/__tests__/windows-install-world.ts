/**
 * An install job on a simulated Windows (T-2255 H1): a release bucket, the vendor's program and PowerShell are
 * stand-ins; the job, its checks and its files are the real ones. HOME must already be a sandbox.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

import { HarnessBinaryUnresolvedError } from '@/shared/harness-binaries.js';
// eslint-disable-next-line boundaries/no-unknown -- shared Windows simulation of the platform tests.
import { onSimulatedWindows } from '@/platform/__tests__/simulated-windows.js';

import type { InstallableHarnessId } from '../../../../../shared/harness-install.contract.js';
import { _resetInstallSlot, _setInstallTestDeps, startHarnessInstall, type InstallDeps } from '../install.service.js';
import { _resetHarnessLeases } from '../lease.js';
import type { RunCommandOptions } from '../run-command.js';
import { getHarnessUpdateJob, type RunResult } from '../update-jobs.js';

export const VERSION = '2.1.358';
const BASE = 'https://downloads.claude.ai/claude-code-releases';
/** What the vendor publishes; `MZ` is how every Windows program starts. */
export const PROGRAM = Buffer.from('MZ fake claude');

/** Self-signed certificates made for this test; only the subject counts. */
export const CERTIFICATES = {
  anthropic: 'MIIDYTCCAkmgAwIBAgIUdMPKl6j5Ti3GhcuI18WBBKq4Hz8wDQYJKoZIhvcNAQELBQAwPzELMAkGA1UEBhMCVVMxFzAVBgNVBAoMDkFudGhyb3BpYywgUEJD'
    + 'MRcwFQYDVQQDDA5BbnRocm9waWMsIFBCQzAgFw0yNjEyMjUxMDQxNDNaGA8yMTI2MTIwMTEwNDE0M1owPzELMAkGA1UEBhMCVVMxFzAVBgNVBAoMDkFudGhy'
    + 'b3BpYywgUEJDMRcwFQYDVQQDDA5BbnRocm9waWMsIFBCQzCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAMLixUBFDl5C6UGG41NDcBDUCTO3qdBK'
    + 'xff7os+SEYENpm/1omti+ojFGYmADLfEUdfHBMBnILVs4Zve6M6UmGlcitmh267cYGKp6oEbrH5Wfm3enB0+yUDSIP/XuqBwe45diE870PUv8XbUraIIclSG'
    + 'wXDLgiNYlqtLn8r4WfoSpr+78U/xUmzgmJmI3AhA5EL993J5+Ar8hGkCrsYSSiEDa3JTKT+UIdMw3nKB9UA43GkqtHJZ7NnTV5eRT6LYq+WeEpEk7uSxR8Qe'
    + 'AKMi2DHM+JpPG+Q4miQ9D7MoUimzcWJ2hRKfj0lzaMOi4fuKr8vEhmEaL8ufajlNgL6UQxMCAwEAAaNTMFEwHQYDVR0OBBYEFKrl4TBzIl5+FlJl1aQWO2jF'
    + 'rTaLMB8GA1UdIwQYMBaAFKrl4TBzIl5+FlJl1aQWO2jFrTaLMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAJ4K7XTkNZRYCsTwr7if41ZP'
    + 'OeW6YcKW5iZ8UVSeUJrfChkERJbJPglIgiwT1mQJfOi14pLdhgacG9ggSm/JtO2m6jmmRWcvl5AqaWCoG0b3Y9j+/48Vu4ZNxyafms1skQD6V2JvkCRrjW5h'
    + '+lfGHd79MUhaRnmUpGHlrf1ohG5vcnxzO53PbJLBinK6V1yE5Fm74v84Sa1llX0D6U9GPwc2gR9AGaxxA2U0p62/j3Hr7cy4gXkRGfTOaLcYtli+knVsKm6l'
    + 'lFxmruld5VGKsvh5RcV9yhVw/GHoqfHiNKqUqPW/CLgiKNzyuDzElL3PCTYdcDd+ALXHnLju/vNc0C8=',
  otherCompany: 'MIIDXTCCAkWgAwIBAgIUHcxOxtG/lgbQj/4XKfAzQSEMGXowDQYJKoZIhvcNAQELBQAwPTELMAkGA1UEBhMCVVMxFTATBgNVBAoMDFNvbWVvbmUgRWxzZTEX'
    + 'MBUGA1UEAwwOQW50aHJvcGljLCBQQkMwIBcNMjYxMjI1MTA0MTQzWhgPMjEyNjEyMDExMDQxNDNaMD0xCzAJBgNVBAYTAlVTMRUwEwYDVQQKDAxTb21lb25l'
    + 'IEVsc2UxFzAVBgNVBAMMDkFudGhyb3BpYywgUEJDMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAs3Lg2k80FxvUSG7nKbpOQUWZxf1ezANnKCM/'
    + 'esv7388L7f2SDBrUkmv+fa/w2dIHrD5hFbzqyT1fktZg/A3UImQ/I0DucZvLX8tMafQta2uFV+p6RK6c5LBS2fBddwV1BDWGTYyDUX6jQl63O887qduZhQVp'
    + 'O+8NEmiwM8UDM/1NBUkw85Ck/k4u5C5Uvy19zVgrG/T+4+/1gP75iBLWbKzhN3l0ci9594Sr7NUh79Xuw+0mM9goJDmQDwK1gDFgNQVTbWAZIiJciwMUxsMa'
    + 'oLrCtyzCC9Mqv1DYGt30fBL8q8f3dUcXzxiXOkfvbxKFGAcOdPT64zqWhHgZdvn3awIDAQABo1MwUTAdBgNVHQ4EFgQUtqrqvoF4RBnx9+z1tqpL7jwAj+gw'
    + 'HwYDVR0jBBgwFoAUtqrqvoF4RBnx9+z1tqpL7jwAj+gwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAfqSOoZVTqRNCcsmR9b1EpW8HkVKu'
    + 'rDhNLTahE2W+D33XO/JF0QhSV2mg/xaykQNqVDi7je1I10jH1JeCykEeXY4s5sGGNQCKbsv6kSqhSwaR/yiSj1BpDqECJYQ1H55cUn4D8ZOP5xspKy26tUZO'
    + 'MRB3nkeqxNmVCZ+siGzhx18d7glUzA7sMrjYBFxZp+HOtWs/Ck34shuKYDP23EsOoG6/146hDcEyV5bnCr/7iDR0vdbFEHeysud1FWf0+YxzYJ83TBZXtHPR'
    + '4D2j80pGYtOKwStWjwevtfKeJd+Loas5sFkQqqPSEWgYuoZMEzCw7I6G0jwND3I1mc20HnyVPA==',
  twoCompanies: 'MIIDjzCCAnegAwIBAgIUWOnINQtxw0/X5FU17lBMMqKcOuIwDQYJKoZIhvcNAQELBQAwVjELMAkGA1UEBhMCVVMxFzAVBgNVBAoMDkFudGhyb3BpYywgUEJD'
    + 'MRUwEwYDVQQKDAxTb21lb25lIEVsc2UxFzAVBgNVBAMMDkFudGhyb3BpYywgUEJDMCAXDTI2MTIyNTEwNDE0M1oYDzIxMjYxMjAxMTA0MTQzWjBWMQswCQYD'
    + 'VQQGEwJVUzEXMBUGA1UECgwOQW50aHJvcGljLCBQQkMxFTATBgNVBAoMDFNvbWVvbmUgRWxzZTEXMBUGA1UEAwwOQW50aHJvcGljLCBQQkMwggEiMA0GCSqG'
    + 'SIb3DQEBAQUAA4IBDwAwggEKAoIBAQCeMarxnjMTXg2kVuPSsos44HbPObSL4/bqe/yUhV3jHxrMlNcO5Tj473eMCFjpPij9WI7lBDXMBNc9Z4K2BbyQ3wKg'
    + 'ThphuGM2f3wAH6vCgC3LyGyUZECuMVsTrJNOcNF3tK3KDF70869Pz+/bh7zfGu3pJGPfjwKhys6RH5k0QUqHGaENf38PQm94wWoZ4b5P0luYmnpXZ3w2K+NY'
    + 'dHTPuKDte38AA64uNkxI7XAKNi+FkN0lgsEgQK6dCy8fDk/X8hRiKyAk9XNjTAdY+VPFBVWRh/zDm0YP0WhlO+w91Bgujzo6hH7Vr65Zc2hXoZkyVJqsyvIy'
    + 'I4cJqRDtgkr5AgMBAAGjUzBRMB0GA1UdDgQWBBSMZmxuWcWpWyLcmkva6skR9jGBaDAfBgNVHSMEGDAWgBSMZmxuWcWpWyLcmkva6skR9jGBaDAPBgNVHRMB'
    + 'Af8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQAZM4rD18ROiZ+kM4tjNBoJ2VEO/qaTrmI5Or7HqPBCK7g39rEwZ/t3Zy9B5SCTK+AeWcvQ6sAi4dDu4jeE'
    + 'bpYlQCYWat2CULUHd6St9do0QT6N46CfI/6AwzJEUHZ2DTKQtmllxI2IQNBmilWnPN2c7+LHDQI8qSRS0OJ4pplqhO0r4ryEXX4OKoysFJ4T9JpFrnKAMgqr'
    + 'VFzMu0v1z0svGTemuk5rDW1xEFWB95fhI5KKPqhCBIwd4LV3socov62fXhyXINunrMdNJ5g8OZrYCdM3yYxT+Cti4m/sYVd8RIn0UhOqY3ksMRYV3gMiwyQE'
    + 'NGwJUxe3JienXPrXXA7K',
  hiddenInName: 'MIIDgTCCAmmgAwIBAgIURK0k1MxHLJ2Iuu90rBTCRtN7auUwDQYJKoZIhvcNAQELBQAwTzELMAkGA1UEBhMCVVMxJzAlBgNVBAoMHlNvbWVvbmUgRWxzZSwg'
    + 'Tz1BbnRocm9waWMsIFBCQzEXMBUGA1UEAwwOQW50aHJvcGljLCBQQkMwIBcNMjYxMjI1MTA0MTQzWhgPMjEyNjEyMDExMDQxNDNaME8xCzAJBgNVBAYTAlVT'
    + 'MScwJQYDVQQKDB5Tb21lb25lIEVsc2UsIE89QW50aHJvcGljLCBQQkMxFzAVBgNVBAMMDkFudGhyb3BpYywgUEJDMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A'
    + 'MIIBCgKCAQEAziz+WOWJJ1UQC9QrlRl95rEgz3Tjm7XA62BvfkCRXWZAwsriG4a+mxqw+bEpgIMZCW9YYj9ysMLPrakzKp+4/A8YHqLbjb5Eh8NVLS59prf7'
    + 'NbcWsKA7psSLW665lCZddBbVsHE/ElZ3skbPmYBKAcClfmjCCaDpVpkkbVzBNeQmngD+rEXFHNsMCS/plr/nkLeemTkLTBLwNuoSyf8/vvNIiLzFarihyTy9'
    + 'lTMdFEuj8uXbaIC9BZSZfi9kA8nD1dMsnHPBHMtUcoHaaQzwq2841fOTzlJz78c/btUwPRe9CThBqQ6iHBmogcw6pSAGJnb/3IOGazHe3uGS+otjEQIDAQAB'
    + 'o1MwUTAdBgNVHQ4EFgQU/1I5ydeDWHsnpVsQCLvNChChUi0wHwYDVR0jBBgwFoAU/1I5ydeDWHsnpVsQCLvNChChUi0wDwYDVR0TAQH/BAUwAwEB/zANBgkq'
    + 'hkiG9w0BAQsFAAOCAQEArYBqR3QYemzed9ApuNiSXmgvSlfDVvA11elbpXM/Wrb6qqAZRXPK2/vRdEqS11Q356Ieq9fAO2Ej928B2/bKYxhOeIMLorIgVzCY'
    + '1z5VnlGsHmCr4MQ91nptA8jIBl23JccH9pH6sVNQAQy8ECvcObuLmvVATb/JeHSpGk17Ns2WOxheAA8xj4gjyK/xyvjQAyNq16yiC9+ivuqS/ZBJYyh53ODe'
    + 'qdpVY10Q7pwLajkQNHKvsEyPFykKkWPJ5wL1UgLus32Kfg6NHVIdGUPSWg2m5VU1dgi41N5nXozY0xbBTFlwruvRFEfRJi3qdb3DdYYrAVlMBSGKLj2yMgyn'
    + 'qg==',
};

export const home = os.homedir();
export const workFolder = path.join(home, 'Nassaj', 'data', 'harness-install');
export const claudeExe = path.join(home, '.local', 'bin', 'claude.exe');
export const opencodeExe = path.join(home, '.opencode', 'bin', 'opencode.exe');

export const ended = (over: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, quiesced: true, ...over });
export const signedBy = (certificate: string, status = 'Valid', type = 'Authenticode') =>
  ended({ stdout: `${status}\r\n${type}\r\n${certificate}\r\n` });

export type Run = { cmd: string; args: string[]; opts: RunCommandOptions };

/** What happened during a job, and what the stand-ins answer; a test replaces single answers. */
export interface WindowsWorld {
  runs: Run[];
  fetched: string[];
  audits: { action: string; metadata: Record<string, unknown> }[];
  signature: () => RunResult;
  install: (run: Run) => RunResult;
  version: (program: string) => RunResult;
  deps: Partial<InstallDeps>;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const body = (data: Buffer | string) => {
  const bytes = Buffer.from(data);
  return new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } });
};

/** The vendor's bucket for Windows; `served` is what the program address really answers. */
export function bucket(world: WindowsWorld, { version = VERSION, served = PROGRAM }: { version?: string; served?: Buffer } = {}): typeof fetch {
  const manifest = { version, platforms: { 'win32-x64': { binary: 'claude.exe', checksum: sha256(PROGRAM), size: PROGRAM.length } } };
  const routes: Record<string, () => Response> = {
    '/latest': () => body(`${version}\n`),
    [`/${version}/manifest.json`]: () => body(JSON.stringify(manifest)),
    [`/${version}/win32-x64/claude.exe`]: () => body(served),
  };
  return (async (input: string | URL | Request) => {
    const url = String(input);
    world.fetched.push(url);
    const route = routes[url.replace(BASE, '')];
    if (!route) throw new Error(`unexpected address ${url}`);
    return route();
  }) as typeof fetch;
}

/** The vendor's `install <v>`: the program copies itself to its place. */
export function placeItself({ cmd }: Run): RunResult {
  fs.mkdirSync(path.dirname(claudeExe), { recursive: true });
  fs.copyFileSync(cmd, claudeExe);
  return ended({ stdout: `Installed to ${claudeExe}\n` });
}

/** What the launches find: the programs at their places, or for Claude the bare name when nothing is there. */
function resolveBinary(id: InstallableHarnessId): string {
  if (id === 'claude') return fs.existsSync(claudeExe) ? claudeExe : 'claude';
  if (fs.existsSync(opencodeExe) && fs.readFileSync(opencodeExe, 'latin1').startsWith('MZ')) return opencodeExe;
  throw new HarnessBinaryUnresolvedError(id, 'not-installed', 'missing');
}

function runCommand(world: WindowsWorld): InstallDeps['runCommand'] {
  return async (cmd, args, opts) => {
    const run = { cmd, args, opts };
    world.runs.push(run);
    if (cmd.endsWith('powershell.exe')) return world.signature();
    return args[0] === 'install' ? world.install(run) : world.version(cmd);
  };
}

export const ENVIRONMENT = {
  SystemRoot: 'D:\\Windows', SYSTEMDRIVE: 'D:', Path: 'C:\\npm', TEMP: 'D:\\T', APPDATA: 'D:\\A', LOCALAPPDATA: 'D:\\L',
  PSModulePath: 'D:\\evil', JWT_SECRET: 'secret', ANTHROPIC_API_KEY: 'secret', NODE_OPTIONS: '--import evil',
};

/** A computer with nothing installed, on which every stand-in answers as the vendor does. */
export function makeWindowsWorld(): WindowsWorld {
  for (const name of ['.local', '.opencode', 'Nassaj']) fs.rmSync(path.join(home, name), { recursive: true, force: true });
  _resetInstallSlot();
  _resetHarnessLeases();
  const world: WindowsWorld = {
    runs: [], fetched: [], audits: [], deps: {},
    signature: () => signedBy(CERTIFICATES.anthropic),
    install: placeItself,
    version: () => ended({ stdout: `${VERSION} (Claude Code)\n` }),
  };
  world.deps = {
    home: () => home, isPlatform: () => false, serverEnv: () => ENVIRONMENT, stagingParent: workFolder, resolveBinary,
    audit: (action, metadata) => { world.audits.push({ action, metadata }); },
    fetchImpl: bucket(world), freeBytes: () => 10 * 1024 ** 3, runCommand: runCommand(world), acquireWriterLease: null,
  };
  return world;
}

/** Runs `work` on the simulated Windows, where Node reports owner 0 for every file. */
export const onWindowsComputer = <T>(work: () => T | Promise<T>): Promise<T> => onSimulatedWindows(() => {
  const { lstatSync } = fs;
  // `onSimulatedWindows` puts the original back.
  fs.lstatSync = ((...args: Parameters<typeof lstatSync>) => {
    const stat = lstatSync(...args);
    return stat && Object.assign(stat, { uid: 0 });
  }) as typeof lstatSync;
  syncBuiltinESMExports();
  return work();
});

/** One press on "Install", followed to its end on the simulated Windows. */
export async function install(world: WindowsWorld, id: InstallableHarnessId = 'claude') {
  _setInstallTestDeps(world.deps);
  return onWindowsComputer(async () => {
    const { jobId, done } = startHarnessInstall(id, { userId: 1 });
    await done;
    return getHarnessUpdateJob(jobId)!;
  });
}

/** The work folders of jobs that are still there. */
export const workLeft = (): string[] => (fs.existsSync(workFolder) ? fs.readdirSync(workFolder) : []);
