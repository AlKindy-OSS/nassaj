/**
 * Where OpenCode, Codex and dsh are on Windows (T-2255, ADR-276 W3). npm installs a `.cmd` launcher, which only a
 * shell can start. So the program behind it is returned: the `.exe`, or for dsh the JavaScript file that Node runs.
 * It is found by the fixed layout of the vendor's npm package next to the launcher; the launcher is never run or read.
 *
 * Order: the operator's override, then what the operator's terminal reaches (PATH), then the folders of npm and of
 * the vendor's installer, for a server that was started with a short PATH.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { win32 } = path;
const LAUNCHER_EXTENSIONS = new Set(['.cmd', '.bat', '.ps1', '']);
const CODEX_BUILDS = {
    x64: ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
    arm64: ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
};

function codexPackageFiles(arch) {
    if (!Object.hasOwn(CODEX_BUILDS, arch)) return [];
    const [build, target] = CODEX_BUILDS[arch];
    const program = win32.join('@openai', build, 'vendor', target, 'bin', 'codex.exe');
    return [win32.join('node_modules', '@openai', 'codex', 'node_modules', program), win32.join('node_modules', program)];
}

/** `packageFiles`: the program below the folder of the npm launcher. `installed`: the vendor's own installer. */
const PROGRAMS = {
    opencode: {
        extension: '.exe',
        packageFiles: () => ['node_modules\\@opencode\\cli\\bin\\opencode.exe'],
        installed: ({ home }) => home && win32.join(home, '.opencode', 'bin', 'opencode.exe'),
    },
    codex: {
        extension: '.exe',
        packageFiles: codexPackageFiles,
        installed: ({ env }) => env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
    },
    dsh: { extension: '.js', packageFiles: () => ['node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'], installed: () => null },
};

/** A file; an `.exe` must also start as a Windows program does. npm leaves a text file there when its setup did not run. */
export function isProgramFile(file) {
    let handle;
    try {
        if (!fs.statSync(file).isFile()) return false;
        if (win32.extname(file).toLowerCase() !== '.exe') return true;
        handle = fs.openSync(file, 'r');
        const start = Buffer.alloc(2);
        fs.readSync(handle, start, 0, 2, 0);
        return start.toString('latin1') === 'MZ';
    } catch {
        return false;
    } finally {
        if (handle !== undefined) fs.closeSync(handle);
    }
}

function pathFolders(env) {
    const key = Object.keys(env).find((name) => name.toLowerCase() === 'path');
    const folders = String(env[key] ?? '').split(';').map((folder) => folder.trim().replace(/^"(.*)"$/, '$1'));
    if (env.APPDATA) folders.push(win32.join(env.APPDATA, 'npm'));
    // Anything else means the folder or the drive the server happens to run in, or a network share.
    return folders.filter((folder) => /^[a-z]:[\\/]/i.test(folder));
}

/** The program an override names: itself, or what its npm launcher stands for. */
function fromOverride(override, { extension, packageFiles }, { arch, isProgram }) {
    if (!win32.isAbsolute(override) || !isProgram(override)) return null;
    const given = win32.extname(override).toLowerCase();
    if (given === extension) return override;
    if (!LAUNCHER_EXTENSIONS.has(given)) return null;
    return packageFiles(arch).map((file) => win32.join(win32.dirname(override), file)).find(isProgram) ?? null;
}

/**
 * The full path of `id` (`opencode`, `codex` or `dsh`), or null. With an override only that is considered, so a
 * wrong one fails instead of quietly starting another copy.
 */
export function findWindowsProgram(id, {
    override = '', env = process.env, home = os.homedir(), arch = process.arch, isProgram = isProgramFile,
} = {}) {
    const program = PROGRAMS[id];
    if (override) return fromOverride(override, program, { arch, isProgram });
    const names = [...(program.extension === '.exe' ? [`${id}.exe`] : []), ...program.packageFiles(arch)];
    for (const folder of pathFolders(env)) {
        const found = names.map((name) => win32.join(folder, name)).find(isProgram);
        if (found) return found;
    }
    const installed = program.installed({ env, home });
    return installed && isProgram(installed) ? installed : null;
}
