/** T-2255 W3: the program behind an npm launcher is found without a shell. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { findWindowsProgram } from './windows-programs.js';

const NPM = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const LOCAL = 'C:\\Users\\me\\AppData\\Local';
const CODEX = '@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
const PACKAGED = {
    opencode: `${NPM}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
    codex: `${NPM}\\node_modules\\@openai\\codex\\node_modules\\${CODEX}`,
    dsh: `${NPM}\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js`,
};

function find(id, files, options = {}) {
    const present = new Set(files);
    return findWindowsProgram(id, { env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: LOCAL }, home: 'C:\\Users\\me', arch: 'x64',
        isProgram: (file) => present.has(file), ...options });
}

for (const [id, program] of Object.entries(PACKAGED)) {
    test(`${id} from npm: the program, never the .cmd file`, () => {
        const launcher = `${NPM}\\${id}.cmd`;
        assert.equal(find(id, [launcher, program]), program);
        assert.equal(find(id, [launcher, program], { override: launcher }), program);
        assert.equal(find(id, [program], { override: program }), program);
        assert.equal(find(id, [launcher]), null);
        assert.equal(find(id, [launcher], { override: launcher }), null);
        assert.equal(find(id, []), null);
    });
}

test('the terminal\'s own copy on PATH comes first; relative and quoted entries are handled', () => {
    const env = { Path: '.;tools;"C:\\my tools";D:\\other', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' };
    const files = ['C:\\my tools\\opencode.exe', 'D:\\other\\opencode.exe', PACKAGED.opencode, 'tools\\opencode.exe', 'opencode.exe'];
    assert.equal(find('opencode', files, { env }), 'C:\\my tools\\opencode.exe');
    assert.equal(find('opencode', files.slice(2), { env }), PACKAGED.opencode);
});

test('PATH entries on no drive or on a network share are refused', () => {
    for (const folder of ['\\tools', '/tools', '\\\\server\\share', '//server/share', '\\\\?\\C:\\tools', 'C:', 'C:tools']) {
        const program = path.win32.join(folder, 'opencode.exe');
        assert.equal(findWindowsProgram('opencode', { env: { PATH: folder }, home: '', isProgram: (file) => file === program }), null, folder);
    }
    assert.equal(find('opencode', ['c:\\tools\\opencode.exe'], { env: { PATH: 'c:/tools' } }), 'c:\\tools\\opencode.exe');
});

test('the folders of the vendors\' own installers', () => {
    const codex = `${LOCAL}\\Programs\\OpenAI\\Codex\\bin\\codex.exe`;
    const opencode = 'C:\\Users\\me\\.opencode\\bin\\opencode.exe';
    assert.equal(find('codex', [codex]), codex);
    assert.equal(find('opencode', [opencode]), opencode);
});

test('Codex: the other npm layout and the other processor', () => {
    const flat = `${NPM}\\node_modules\\${CODEX}`;
    const arm = PACKAGED.codex.replace('win32-x64', 'win32-arm64').replace('x86_64', 'aarch64');
    assert.equal(find('codex', [flat]), flat);
    assert.equal(find('codex', [arm, PACKAGED.codex], { arch: 'arm64' }), arm);
    assert.equal(find('codex', [PACKAGED.codex], { arch: 'ia32' }), null);
});

test('a wrong override fails and starts no other copy', () => {
    const files = [PACKAGED.opencode, PACKAGED.dsh, 'opencode.exe', 'C:\\x\\opencode.js', 'C:\\x\\dsh.exe'];
    for (const override of ['opencode.exe', 'C:\\x\\missing.exe', 'C:\\x\\opencode.js']) assert.equal(find('opencode', files, { override }), null, override);
    assert.equal(find('dsh', files, { override: 'C:\\x\\dsh.exe' }), null);
});

test('an .exe must be a Windows program: the text file npm leaves without its setup step is refused', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'programs-'));
    const file = path.join(folder, 'opencode.exe');
    try {
        const check = () => findWindowsProgram('opencode', { override: file }) !== null;
        fs.writeFileSync(file, 'echo "postinstall script was not run"');
        assert.equal(check(), false);
        fs.writeFileSync(file, 'MZ and the rest');
        assert.equal(check(), true);
        fs.rmSync(file);
        fs.mkdirSync(file);
        assert.equal(check(), false);
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
});

test('a program found behind a real npm launcher starts without a shell', { skip: process.platform !== 'win32' && 'needs Windows' }, () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'npm folder '));
    const program = path.join(folder, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    try {
        fs.mkdirSync(path.dirname(program), { recursive: true });
        fs.copyFileSync(process.execPath, program);
        fs.writeFileSync(path.join(folder, 'opencode.cmd'), '@echo the shell ran\r\n');
        const found = findWindowsProgram('opencode', { env: { PATH: folder } });
        assert.equal(found, program);
        const argument = 'a & echo injected "%PATH%"';
        const run = spawnSync(found, ['-p', 'process.argv[1]', argument], { encoding: 'utf8', shell: false });
        assert.equal(run.stdout.trim(), argument);
    } finally {
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
});
