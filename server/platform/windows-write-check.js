/**
 * The Windows half of the write guard (T-2255, ADR-276). model-write-guard.js compares `/` paths by letter;
 * Windows opens the same file through `\`, any letter case, short names, `/c/` and `\\?\` forms. This check
 * runs after it, on Windows only, and denies what those forms would let through. Like the guard it is a
 * deterrent, not a jail: a path built at run time passes.
 */
import path from 'node:path';

import { readRegularText } from '../services/model-redaction/bounded-read.js';
import { defaultRedactionDir } from '../services/model-redaction/host-fingerprint-set.js';
import { defaultHomes, shellSegments, shellWords } from '../services/model-redaction/model-write-guard.js';
import { redactionBundleRoot } from '../services/model-redaction/redaction-bundle-deploy.js';

import { plainWindowsPath, realPathSync } from './windows-paths.js';

const win = path.win32;
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const SETTINGS_FILE = /\\\.claude\\settings(?:\.local)?\.json$|\\managed-settings\.json$|\\managed-settings\.d\\[^\\]+\.json$/i;
const HOOK_SWITCHES = ['disableAllHooks', 'allowManagedHooksOnly'];
const SETTINGS_CAP = 4 * 1024 * 1024;
/** Parts of the protected paths, enough to recognise one inside program text. */
const NAMED_IN_TEXT = ['nassaj/redaction', 'nassaj/model-secret-redact', 'nassaj-core/hooks/model-secret-redact',
    ...HOOK_SWITCHES.map((name) => name.toLowerCase())];
/** A project may have this file too. Only the one in the home is protected. */
const HOOKS_FILE = '.codex/hooks.json';
const NAMES_THE_HOME = /\$\{?(?:env:)?(?:home|userprofile)|%userprofile%|homedir|path\.home|expanduser/i;
const CHANGE_FOLDER = new Set(['cd', 'chdir', 'pushd', 'sl', 'set-location', 'push-location']);
const REMOVERS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'ri', 'remove-item', 'unlink', 'shred', '-delete', 'robocopy']);
const MOVERS = new Set(['mv', 'move', 'mi', 'move-item']);
/** They take a new name and no folder, so their words have no destination. */
const RENAMERS = new Set(['ren', 'rni', 'rename-item']);
const MAX_NESTING = 3;

/**
 * `\\?\C:\x`, `\\host\C$\x`, `/c/x` and `/mnt/c/x` as `C:\x`; any other text only gets its `/` turned. A network
 * share and a device without a drive letter keep their `\\`.
 */
function driveForm(text) {
    return text.replaceAll('/', '\\')
        .replace(/^\\\\[?.]\\(?:(UNC\\)|(?=[a-z]:))/i, (_, unc) => (unc ? '\\\\' : ''))
        .replace(/^\\\\[^\\]+\\([a-z])\$(?=\\|$)/i, '$1:\\')
        .replace(/^\\(?:cygdrive\\|mnt\\)?([a-z])(?=\\|$)/i, '$1:\\');
}

/** `target` with the names on the disk for the part of it that exists. */
function onDisk(target) {
    for (let head = target, tail = ''; ; tail = win.join(win.basename(head), tail), head = win.dirname(head)) {
        try {
            return win.join(driveForm(realPathSync(head, 'win32')), tail);
        } catch {
            if (win.dirname(head) === head) return target;
        }
    }
}

/** `~` and the variables of PowerShell, cmd and Bash, as far as this process knows them. */
function expand(text, home) {
    const value = (name) => (/^(?:HOME|USERPROFILE)$/i.test(name) ? home : process.env[name]);
    return text.replace(/^~(?=[\\/]|$)/, () => home)
        .replace(/\$\{(?:env:)?(\w+)\}|\$(?:env:)?(\w+)|%(\w+)%/gi, (all, a, b, c) => value(a ?? b ?? c) ?? all);
}

/** Every form of `text` that an access decision must look at. */
function formsOf(text, base, home) {
    const typed = plainWindowsPath(win.resolve(base, driveForm(expand(text, home))));
    return [typed, onDisk(typed)];
}

function protectedRoots(homes) {
    const roots = [redactionBundleRoot(), ...homes.flatMap((home) => [defaultRedactionDir(home),
        win.join(home, 'nassaj-core/hooks/model-secret-redact'), win.join(home, '.codex/hooks.json')])];
    return [...new Set(roots.flatMap((root) => [root, onDisk(root)]))];
}

const partsOf = (target) => target.toLowerCase().split(/[\\/]+/).filter(Boolean);

/** True when one name of a path, which may hold `*` and `?`, can be `name`. */
function canBe(pattern, name) {
    if (!/[*?]/.test(pattern)) return pattern === name;
    const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replaceAll('?', '.');
    return new RegExp(`^${source}$`).test(name);
}

/** Whether a path, which may hold wildcards, can lead `inside` a protected place or to a folder that `holds` one. */
function leads(form, root) {
    const [parts, wanted] = [partsOf(form), partsOf(root)];
    const anyDepth = parts.indexOf('**');
    const compared = anyDepth === -1 ? parts : parts.slice(0, anyDepth);
    if (!compared.slice(0, wanted.length).every((part, index) => canBe(part, wanted[index]))) return null;
    return compared.length >= wanted.length ? 'inside' : 'holds';
}

const reaches = (how) => (forms, roots) => forms.some((form) => roots.some((root) => leads(form, root) === how));
const isProtected = reaches('inside');
const holdsProtected = reaches('holds');
const deny = (reason) => ({ code: 'self_protect', reason: `${reason}: it would change or switch off the model secret redaction` });

/** True when settings text turns a hook switch on. Text that is no JSON is judged by its words. */
function switchesHooksOff(text) {
    try {
        const settings = JSON.parse(text);
        return HOOK_SWITCHES.some((name) => Boolean(settings?.[name]));
    } catch {
        return HOOK_SWITCHES.some((name) => text.includes(name));
    }
}

/** The file as it would be after the call; of a file that could not be read, only the new parts. */
function textAfter(tool, input, before) {
    if (tool === 'Write') return String(input.content ?? '');
    const edits = tool === 'MultiEdit' && Array.isArray(input.edits) ? input.edits : [input];
    const newText = (edit) => String(edit?.new_string ?? edit?.new_source ?? '');
    if (before === null) return edits.map(newText).join('\n');
    return edits.reduce((text, edit) => {
        const [from, to] = [String(edit?.old_string ?? ''), newText(edit)];
        return edit?.replace_all ? text.replaceAll(from, () => to) : text.replace(from, () => to);
    }, before);
}

function judgeFile(tool, input, { base, home, roots }) {
    const target = input.file_path ?? input.notebook_path;
    if (typeof target !== 'string' || !target) return null;
    const forms = formsOf(target, base, home);
    if (isProtected(forms, roots)) return deny(`${tool} on ${target}`);
    if (forms.some((form) => form.startsWith('\\\\'))) {
        return { code: 'self_protect', reason: `${tool} on ${target}: a network or device path can name a protected file in a way that cannot be checked` };
    }
    if (!forms.some((form) => SETTINGS_FILE.test(form))) return null;
    const before = readRegularText(forms[0], SETTINGS_CAP);
    return switchesHooksOff(textAfter(tool, input, before)) && !switchesHooksOff(before ?? '') ? deny(`${tool} on ${target}`) : null;
}

/** The parts of a word that can be a path: `-Path:x`, `--file=x` and `of=x` name one after the sign. */
const pathsIn = (word) => [word, ...(/^-{0,2}\w+[=:](?=.{2})(.+)$/s.exec(word)?.slice(1) ?? [])];

/** Sets of characters and choices as `?` and `*`, which match at least as much. */
const plainWildcards = (word) => word.replace(/\{[^}]*\}/g, '*').replace(/\[[^\]]*\]/g, '?');
const programName = (word) => win.basename(word).toLowerCase().replace(/\.exe$/, '');

/** Where the words of a move name its destination, which may hold a protected folder; -1 when that is not clear. */
function destinationOf(words) {
    const verb = words.findIndex((word) => MOVERS.has(programName(word)));
    if (verb === -1 || words.some((word) => /^(?:-t|--target-directory.*)$/.test(word))) return -1;
    const named = words.findIndex((word) => /^-dest/i.test(word));
    if (named !== -1) return /[:=]./.test(words[named]) ? named : named + 1;
    const operands = words.flatMap((word, index) => (index > verb && !word.startsWith('-') ? [index] : []));
    const last = operands.at(-1);
    return operands.length > 1 && !/^-(?:p|l)/i.test(words[last - 1]) ? last : -1;
}

/** True when the words remove, move or rename files. */
function removesFiles(names) {
    const git = names.indexOf('git');
    return names.some((name) => REMOVERS.has(name) || MOVERS.has(name) || RENAMERS.has(name)) || (git !== -1 && names.indexOf('clean', git) !== -1);
}

function judgeSegment(words, base, scope, depth) {
    const names = words.map(programName);
    const removes = removesFiles(names);
    // The folder that `git clean` empties is not named as a word of its own.
    if (names.includes('git') && names.includes('clean') && holdsProtected([base], scope.roots)) return deny(`Shell in ${base}`);
    const destination = destinationOf(words);
    for (const [index, whole] of words.entries()) {
        if (index === 0) continue;
        for (const word of pathsIn(whole)) {
            const nested = depth < MAX_NESTING && /\s/.test(word) ? judgeCommand(word, { ...scope, base }, depth + 1) : null;
            if (nested) return nested;
            const forms = formsOf(plainWildcards(expand(word, scope.home)), base, scope.home);
            const takesAway = removes && index !== destination && !word.startsWith('-');
            if (isProtected(forms, scope.roots) || (takesAway && holdsProtected(forms, scope.roots))) return deny(`Shell on ${word}`);
        }
    }
    return null;
}

/** The protected thing that `command` names in program text, where its path cannot be judged; or undefined. */
function namedInText(command) {
    const plain = (text) => text.toLowerCase().replace(/["'`^]/g, '').replace(/[\\/]+/g, '/');
    const flat = plain(command);
    if (flat.includes(HOOKS_FILE)) {
        const words = shellWords(command.replaceAll('\\', '/')).filter((word) => plain(word).includes(HOOKS_FILE));
        if (NAMES_THE_HOME.test(command) || words.some((word) => /[()'"+;]/.test(word))) return HOOKS_FILE;
    }
    return NAMED_IN_TEXT.find((name) => flat.includes(name));
}

function judgeCommand(command, scope, depth = 0) {
    const named = namedInText(command);
    if (named) return deny(`Shell command naming ${named}`);
    let { base } = scope;
    for (const segment of shellSegments(command.replaceAll('\\', '/'))) {
        const words = shellWords(segment);
        const hit = judgeSegment(words, base, scope, depth);
        if (hit) return hit;
        if (CHANGE_FOLDER.has(words[0]?.toLowerCase())) {
            const folder = words.slice(1).find((word) => !/^(?:-|\/d$)/i.test(word));
            [, base] = formsOf(folder ?? '~', base, scope.home);
        }
    }
    return null;
}

/**
 * The Windows decision for one Claude tool call.
 * @param {{tool_name?: string, tool_input?: object, cwd?: string}} call Claude's PreToolUse input
 * @returns {{code: 'self_protect', reason: string}|null}
 */
export function judgeWindowsWrite(call) {
    const tool = String(call?.tool_name ?? '');
    const input = call?.tool_input ?? {};
    const homes = defaultHomes();
    const [home] = homes;
    const scope = { home, roots: protectedRoots(homes), base: win.resolve(home, driveForm(String(call?.cwd ?? ''))) };
    if (FILE_TOOLS.has(tool)) return judgeFile(tool, input, scope);
    return SHELL_TOOLS.has(tool) ? judgeCommand(String(input.command ?? ''), scope) : null;
}
