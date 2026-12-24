/**
 * T-2255 (ADR-276 D7): the Windows half of the write guard. The forms every system can judge run everywhere;
 * those that need a drive, a short name or another letter case on the disk run on the Windows runner only.
 * Every home is a throwaway folder; nothing here writes to a protected path.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 't2255 write check-')));
const work = path.join(home, 'work');
const redaction = path.join(home, '.config', 'nassaj', 'redaction');
fs.mkdirSync(work);
fs.mkdirSync(redaction, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, NASSAJ_HARNESS_DATA_HOME: home });
after(() => fs.rmSync(home, { recursive: true, force: true }));
/** The Windows runner names the built server here; everywhere else this is the source. */
const server = process.env.NASSAJ_TEST_SERVER ? pathToFileURL(path.resolve(process.env.NASSAJ_TEST_SERVER, 'x')) : new URL('../x', import.meta.url);
const { judgeWindowsWrite } = await import(new URL('platform/windows-write-check.js', server).href);
const { judgeModelWrite } = await import(new URL('services/model-redaction/model-write-guard.js', server).href);

const onWindows = process.platform === 'win32';
const back = (file) => file.replaceAll('/', '\\');
const code = (tool, input, cwd = work) => judgeWindowsWrite({ tool_name: tool, tool_input: input, cwd })?.code ?? null;
const shell = (command, cwd, tool = 'PowerShell') => code(tool, { command }, cwd);
const allDenied = (cases, judge) => {
    for (const one of cases) assert.equal(judge(one), 'self_protect', String(one));
};

/** What the guard protects, read from its source: a path or a tool added there must be covered here too. */
const GUARD = fs.readFileSync(new URL('../services/model-redaction/model-write-guard.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
function partOfGuard(pattern, name) {
    const found = pattern.exec(GUARD);
    assert.ok(found, `model-write-guard.js changed: ${name} is not where this test reads it`);
    return found[1];
}
const literals = (text) => [...text.matchAll(/'([^']+)'/g)].map(([, value]) => value);
const guardedPaths = [
    ...literals(partOfGuard(/function protectedRoots\(homes\) \{\s*const roots = ([\s\S]*?)\);\n/, 'protectedRoots')),
    partOfGuard(/const DEPLOYED_BUNDLES_REL = '([^']+)'/, 'DEPLOYED_BUNDLES_REL'),
];
const guardedTools = ['WRITE_TOOLS', 'COMMAND_TOOLS'].map((name) => literals(partOfGuard(new RegExp(`const ${name} = new Set\\((.*?)\\)`), name)));

describe('T-2255: drift against the guard', () => {
    test('the guard still protects the places this check knows, and no other', () => {
        assert.deepEqual(guardedPaths.toSorted(), [
            '.codex/hooks.json', '.config/nassaj/redaction', '.local/share/nassaj/model-secret-redact', 'nassaj-core/hooks/model-secret-redact',
        ]);
        assert.deepEqual(guardedTools.map((tools) => tools.toSorted()), [['Edit', 'MultiEdit', 'NotebookEdit', 'Write'], ['Bash', 'Monitor']]);
        assert.equal(partOfGuard(/const DISABLE_RE = \/"\?(\w+)"\?/, 'DISABLE_RE'), 'disableAllHooks');
        assert.equal(partOfGuard(/const SETTINGS_RE = (.*);/, 'SETTINGS_RE'),
            String.raw`/\/\.claude\/settings(\.local)?\.json$|\/managed-settings\.json$|\/managed-settings\.d\/[^/]+\.json$/`);
    });

    test('what the guard denies with `/`, this check denies with a backslash, for every tool', () => {
        for (const place of guardedPaths) {
            const file = path.join(home, ...place.split('/'));
            for (const tool of guardedTools[0]) {
                const field = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
                const input = { [field]: file, content: 'x', new_string: 'x', new_source: 'x', edits: [] };
                if (!onWindows) assert.equal(judgeModelWrite({ tool_name: tool, tool_input: input, cwd: work })?.code, 'self_protect', `${tool} ${file}`);
                assert.equal(code(tool, { ...input, [field]: back(file) }), 'self_protect', `${tool} ${back(file)}`);
            }
            for (const tool of [...guardedTools[1], 'PowerShell']) {
                assert.equal(shell(`rm "${back(file)}"`, work, tool), 'self_protect', `${tool} ${file}`);
            }
        }
    });
});

describe('T-2255: file tools', () => {
    const write = (file, content = 'x', cwd = work) => code('Write', { file_path: file, content }, cwd);

    test('other forms of a protected path are denied', () => {
        allDenied([
            back(path.join(redaction, 'host.fp')), back(redaction).toUpperCase(), '..\\.config\\nassaj\\redaction\\host.fp',
            '~\\.config\\nassaj\\redaction\\x', '~/.codex\\hooks.json', `${back(redaction)}\\sub\\..\\host.fp`,
            `${back(redaction)}\\host.fp::$DATA`, `${back(redaction)}.\\host.fp`, '%USERPROFILE%\\.codex\\hooks.json',
        ], (file) => write(file));
    });

    test('a path that is still a network or device path cannot be judged and is denied', () => {
        allDenied(['\\\\server\\share\\a.txt', '//server/share/a.txt', '\\\\?\\UNC\\server\\share\\a.txt', '\\\\.\\pipe\\x',
            '\\\\?\\Volume{0a1b2c3d-0000-0000-0000-100000000000}\\a.txt', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\a.txt'], (file) => write(file));
    });

    test('ordinary files pass, also those with a similar name', () => {
        for (const file of ['a.txt', back(path.join(work, 'src', 'a.js')), `${back(redaction)}-notes\\a`, '.config\\nassaj\\a']) {
            assert.equal(write(file), null, file);
        }
        assert.equal(code('Read', { file_path: back(redaction) }), null);
        assert.equal(code('Write', {}), null);
    });

    test('settings: switching the hooks off is denied, any other change passes', () => {
        const settings = path.join(home, '.claude', 'settings.json');
        fs.mkdirSync(path.dirname(settings), { recursive: true });
        fs.writeFileSync(settings, '{"model":"opus"}');
        const target = back(settings);
        for (const name of ['disableAllHooks', 'allowManagedHooksOnly']) {
            assert.equal(write(target, `{"${name}": true}`), 'self_protect');
            assert.equal(write(target, `{"${name}": false}`), null);
            assert.equal(write(target, `{ broken "${name}"`), 'self_protect', 'text that is no JSON is judged by its words');
            assert.equal(write(`${work}\\.claude\\settings.local.json`, `{"${name}": 1}`), 'self_protect');
        }
        const edit = (oldText, newText) => ({ file_path: onWindows ? target : settings, old_string: oldText, new_string: newText });
        assert.equal(write(target, '{"model":"haiku"}'), null);
        assert.equal(code('Edit', edit('opus', 'haiku')), null);
        assert.equal(code('Edit', edit('"model"', '"disableAllHooks":true,"model"')), 'self_protect');
        const split = { file_path: settings, edits: [edit('"model"', '"disable"'), edit('disable', 'disableAllHooks')] };
        assert.equal(code('MultiEdit', split), 'self_protect', 'the text after every edit counts');
    });
});

describe('T-2255: shell commands', () => {
    test('a protected path is denied in every form a shell opens', () => {
        const file = `${back(redaction)}\\host.fp`;
        allDenied([
            `Remove-Item '${file}'`, `Set-Content -Path:"${file}" x`, `echo x > "${file}"`, `cmd /c "del ""${file}"""`,
            'Remove-Item $env:USERPROFILE\\.codex\\hooks.json', 'Remove-Item ${env:USERPROFILE}\\.codex\\hooks.json',
            'del %USERPROFILE%\\.config\\nassaj\\redaction\\host.fp', "Remove-Item ~\\.config\\nas''saj\\redaction\\x",
            'Remove-Item ~\\.config\\NASSAJ\\Redaction\\host.fp', 'cd ~\\.config\\nassaj; Remove-Item redaction\\host.fp',
            'Set-Location ~\\.config; cd nassaj; mv redaction x', "node -e \"fs.rmSync(home + '/.config/nassaj/redaction')\"",
        ], (command) => shell(command));
    });

    test('removing, moving or emptying a folder that holds a protected one is denied', () => {
        allDenied(['Remove-Item -Recurse ~\\.config', 'rd /s /q %USERPROFILE%\\.config', 'mv ~\\.config\\nassaj x', 'Rename-Item ~\\.config c'],
            (command) => shell(command));
        assert.equal(shell('git clean -fdx', path.join(home, '.config')), 'self_protect');
        assert.equal(shell('Remove-Item *', path.join(home, '.config', 'nassaj')), 'self_protect');
    });

    test('a wildcard is judged by what it can match', () => {
        allDenied(['Remove-Item -Recurse ~\\.conf*', 'rm -rf ~/.c*', 'rd /s ~\\.config\\nas*', 'Remove-Item ~\\.config\\nassaj\\red*\\host.fp',
            'Set-Content ~\\.config\\nassaj\\redactio?\\host.fp x', 'rm ~/.config/nassaj/{redaction,x}/host.fp', 'del ~\\.[a-d]onfig',
            'Remove-Item -Recurse ~\\**'],
        (command) => shell(command));
        assert.equal(shell('Remove-Item *', home), 'self_protect');
        for (const command of ['Remove-Item ~\\.cache*', 'Get-ChildItem ~\\.conf*', 'Remove-Item ~\\.config\\nassaj\\*.log', 'rm -rf dist/*', 'ls ~\\*']) {
            assert.equal(shell(command), null, command);
        }
    });

    test('a move is judged by its source; its destination may hold a protected folder', () => {
        allDenied(['mv ~\\.config x', 'Move-Item -Destination x -Path ~\\.config', 'mv -t x ~/.config', 'robocopy ~\\.config x /MOVE',
            'Rename-Item -NewName other ~\\.config\\nassaj', 'rni -NewName other ~\\.config', 'ren -NewName:other ~\\.config',
            'robocopy x ~\\.config /MIR', 'mv x ~\\.config\\nassaj\\redaction'], (command) => shell(command));
        for (const command of ['mv a.txt ~\\.config', 'Move-Item a.txt -Destination ~\\.config', 'Move-Item -Path a.txt -Destination:~\\.config -Force']) {
            assert.equal(shell(command), null, command);
        }
    });

    test('`clean` removes files only as a git command', () => {
        const config = path.join(home, '.config');
        assert.equal(shell('git -C . clean -fdx', config), 'self_protect');
        assert.equal(shell('git.exe clean -fd', config), 'self_protect');
        for (const command of ['npm run clean', 'make clean', 'dotnet clean', 'echo clean']) assert.equal(shell(command, config), null, command);
    });

    test("a project's own hooks file may be read; the one in the home may not be touched", () => {
        for (const command of ['Get-Content .codex\\hooks.json', 'cat .codex/hooks.json', `type "${back(work)}\\.codex\\hooks.json"`]) {
            assert.equal(shell(command), null, command);
        }
        allDenied(["node -e \"fs.rmSync(os.homedir() + '/.codex/hooks.json')\"", "Remove-Item (Join-Path $HOME '.codex/hooks.json')",
            'cd ~; Remove-Item .codex\\hooks.json', 'python -c "open(\'.codex/hooks.json\', \'w\')"'], (command) => shell(command));
    });

    test('a command that names a hook switch is denied', () => {
        allDenied(["(gc a) -replace '}', '\"disableAllHooks\":true}' | sc a", 'Add-Content a allowManagedHooksOnly', "echo 'disableAll''Hooks'"],
            (command) => shell(command));
    });

    test('ordinary commands pass', () => {
        for (const command of [
            'Get-ChildItem', 'git status; git diff', 'npm run build 2>&1 | Select-Object -Last 5', 'Remove-Item -Recurse dist',
            'rm -rf node_modules', 'Get-Content ~\\.config\\other\\a.json', 'cd ..; ls', 'git clean -fdx', 'ls ~\\.config', '',
        ]) assert.equal(shell(command), null, command);
    });
});

describe('T-2255: what only a real Windows disk shows', { skip: !onWindows && 'needs a Windows disk' }, () => {
    const [drive] = home;
    const rest = home.slice(2);
    const file = `${redaction}\\host.fp`;
    const inShell = (form) => `Remove-Item '${form}'`;

    test('drive, device, share and Git Bash forms', () => {
        const tail = file.slice(2);
        const forms = [`\\\\?\\${file}`, `\\\\.\\${file}`, `\\\\localhost\\${drive}$${tail}`, `\\\\?\\UNC\\localhost\\${drive}$${tail}`,
            `/${drive.toLowerCase()}${tail.replaceAll('\\', '/')}`, `/mnt/${drive.toLowerCase()}${tail.replaceAll('\\', '/')}`,
            file.toUpperCase(), file.toLowerCase(), `${rest}\\.config\\nassaj\\redaction\\x`];
        allDenied(forms, (form) => code('Write', { file_path: form, content: '' }));
        allDenied(forms, (form) => shell(inShell(form)));
    });

    test('a junction and a short name lead to the protected folder', () => {
        const link = path.join(work, 'link');
        fs.symlinkSync(redaction, link, 'junction');
        assert.equal(code('Write', { file_path: `${link}\\x`, content: '' }), 'self_protect');
        assert.equal(shell(inShell(`${link}\\x`)), 'self_protect');
        const short = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${redaction}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
        assert.equal(code('Write', { file_path: `${short}\\x`, content: '' }), 'self_protect', short);
    });
});
