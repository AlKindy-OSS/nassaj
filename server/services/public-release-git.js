import { spawnSync } from 'node:child_process';
import { hardenGitArgs } from '../../shared/git-safety.js';
import { DEFAULT_PUBLIC_RELEASE_REPOSITORY_URL, normalizeGitHubRepositoryIdentity } from './release-source-config.js';

const publicIdentity = normalizeGitHubRepositoryIdentity(DEFAULT_PUBLIC_RELEASE_REPOSITORY_URL).identity;

/** Public Git must not inherit account credentials, netrc, agents or command-line config. */
export function publicReleaseGitEnvironment(env = process.env) {
    const options = {
        'credential.helper': '', 'http.extraHeader': '', 'http.followRedirects': 'false',
        'http.sslVerify': 'true', 'core.hooksPath': '/dev/null', 'fetch.recurseSubmodules': 'false',
    };
    const result = {
        PATH: env.PATH || '/usr/bin:/bin', HOME: '/dev/null', LC_ALL: 'C',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', GIT_ALLOW_PROTOCOL: 'https',
        GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_CONFIG_COUNT: String(Object.keys(options).length),
    };
    Object.entries(options).forEach(([key, value], index) => {
        result[`GIT_CONFIG_KEY_${index}`] = key;
        result[`GIT_CONFIG_VALUE_${index}`] = value;
    });
    return result;
}

function localConfig(appRoot, env, args) {
    // Inspect config.worktree too, excluding our own temporary HTTP and credential flags.
    const isolated = publicReleaseGitEnvironment(env);
    isolated.GIT_CONFIG_COUNT = '0';
    return spawnSync('git', hardenGitArgs(['config', '--includes', ...args]), {
        cwd: appRoot, env: isolated, timeout: 3000, encoding: 'utf8',
    });
}

/** Reject local transport overrides (including URL-scoped credentials) before network access. */
export function publicReleaseGitConfigSafe({ appRoot, env }) {
    const unsafe = '^(url\\..*\\.insteadof|http\\..*|credential\\..*|remote\\..*\\.(proxy|vcs|uploadpack)|core\\.askpass)$';
    return localConfig(appRoot, env, ['--name-only', '--get-regexp', unsafe]).status === 1;
}

/** Confirm one raw, trusted public HTTPS URL before ignoring any SSH policy. */
export function publicReleaseTransport({ appRoot, env, remote, configuredRemoteUrl }) {
    if (normalizeGitHubRepositoryIdentity(configuredRemoteUrl)?.identity !== publicIdentity) return null;
    const raw = localConfig(appRoot, env, ['-z', '--get-all', `remote.${remote}.url`]);
    if (raw.status === 1 || raw.error?.code === 'ENOENT') return null;
    if (raw.status !== 0) return { safe: false };
    const urls = raw.stdout.split('\0').slice(0, -1);
    if (!urls.some(url => url.startsWith('https://'))) return null;
    if (urls.length !== 1 || normalizeGitHubRepositoryIdentity(urls[0])?.identity !== publicIdentity
        || !publicReleaseGitConfigSafe({ appRoot, env })) return { safe: false };
    return { safe: true, url: urls[0], env: publicReleaseGitEnvironment(env) };
}
