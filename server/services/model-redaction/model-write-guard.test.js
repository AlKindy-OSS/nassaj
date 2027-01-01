/**
 * T-1801 M6 (ADR-236 §6): the write guard denies a redaction marker in written content and any
 * agent change to the deployed redaction copies, and leaves ordinary work alone.
 * Every home here is a temp dir under /var/tmp; no real deployed file is read or written.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';

import { classifyPath, judgeModelWrite, writeGuardMessage } from './model-write-guard.js';
import { markerText } from './marker-text.js';

const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'm6-guard-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const home = path.join(root, 'home');
const repo = path.join(root, 'repo');
const redaction = path.join(home, '.config/nassaj/redaction');
const bundle = path.join(home, 'nassaj-core/hooks/model-secret-redact');
const settings = path.join(home, 'nassaj-core/settings.json');
const TAG = '# nassaj-service-gate:secret-redact';
const settingsText = `{\n  "hooks": {\n    "PostToolUse": [\n      {\n        "matcher": "Bash",\n        "hooks": [\n`
  + `          { "type": "command", "command": "run ${TAG}" }\n        ]\n      }\n    ]\n  },\n  "model": "opus"\n}\n`;
fs.mkdirSync(redaction, { recursive: true });
fs.mkdirSync(bundle, { recursive: true });
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(settings, settingsText);
fs.symlinkSync(settings, path.join(home, '.claude/settings.json'));
for (const name of ['host.fp', 'host.key', 'provisioned']) fs.writeFileSync(path.join(redaction, name), 'x');
fs.writeFileSync(path.join(bundle, 'hook.js'), '');

const MARK = `${markerText('github-token', 1)}`;
const judge = (tool_name, tool_input, cwd = repo) => judgeModelWrite({ tool_name, tool_input, cwd }, { homes: [home] });
const bash = (command, cwd) => judge('Bash', { command }, cwd);
const code = (verdict) => verdict?.code ?? null;

describe('T-1801 M6 marker write guard', () => {
  it('Write, Edit, MultiEdit and NotebookEdit with a marker are denied', () => {
    assert.equal(code(judge('Write', { file_path: '.env', content: `TOKEN=${MARK}\n` })), 'marker_write');
    assert.equal(code(judge('Edit', { file_path: '.env', old_string: 'TOKEN=', new_string: `TOKEN=${MARK}` })), 'marker_write');
    assert.equal(code(judge('MultiEdit', { file_path: 'a', edits: [{ old_string: 'a', new_string: 'b' },
      { old_string: 'c', new_string: `x=${markerText('known-value')}` }] })), 'marker_write');
    assert.equal(code(judge('NotebookEdit', { notebook_path: 'n.ipynb', new_source: `k = "${MARK}"` })), 'marker_write');
  });

  it('Bash: heredoc, sed -i, tee, redirection, interpreter code and sqlite with a marker are denied', () => {
    for (const command of [
      `cat > .env <<'EOF'\nGITHUB_TOKEN=${MARK}\nEOF`,
      `sed -i 's/^TOKEN=.*/TOKEN=${MARK}/' .env`,
      `printf 'TOKEN=${MARK}\\n' | tee -a .env`,
      `echo "TOKEN=${MARK}" > .env`,
      `python3 -c "open('.env','w').write('TOKEN=${MARK}')"`,
      `sqlite3 db.sqlite "UPDATE app_config SET value='${MARK}'"`,
      `cat <<EOF | sh\necho ${MARK} > .env\nEOF`,
    ]) assert.equal(code(bash(command)), 'marker_write', command);
  });

  it('reading or searching for markers is allowed', () => {
    for (const command of [`grep -rn '${MARK}' logs`, `rg '«redacted:' . 2>/dev/null | head -5`, `echo '${MARK}'`]) {
      assert.equal(bash(command), null, command);
    }
  });

  it('false positives: the word "redacted" or a marker-like text without the exact syntax passes', () => {
    assert.equal(judge('Write', { file_path: 'doc.md', content: 'The value is redacted: see «redacted» and redacted:github-token.' }), null);
    assert.equal(judge('Edit', { file_path: 'a.js', old_string: 'a', new_string: "const m = '«redacted: x»';" }), null);
    assert.equal(bash('echo "redacted:github-token" > notes.txt'), null);
    assert.equal(bash('git commit -m "fix(redaction): marker text"'), null);
    assert.equal(judge('Edit', { file_path: 'src/app.ts', old_string: 'let a = 1', new_string: 'let a = 2' }), null);
  });
});

describe('B-2332 basename cleanup globs', () => {
  const command = 'rm *.png';
  const scratch = () => fs.mkdtempSync(path.join(repo, 'export-'));

  it('checks the real working directory for a simple extension glob', () => {
    const cwd = scratch();
    fs.writeFileSync(path.join(cwd, 'report.png'), '');
    fs.writeFileSync(path.join(cwd, 'page 2.png'), '');
    assert.equal(bash(command, cwd), null);
    assert.equal(bash('rm -f -- *.png', cwd), null);
    assert.equal(bash('rm *.txt', cwd), null);
    assert.equal(bash('rm *.txt', scratch()), null);
  });

  it('retains denials for absent, ambiguous, protected and linked directories', () => {
    const link = path.join(repo, 'linked');
    fs.symlinkSync(redaction, link);
    for (const cwd of [undefined, null, 42, 'relative', path.join(repo, 'missing'), link, link + '/..', redaction, bundle, home, root]) {
      const call = { tool_name: 'Bash', tool_input: { command }, cwd };
      assert.equal(code(judgeModelWrite(call, { homes: [home] })), 'self_protect', String(cwd));
    }
  });

  it('retains denial if a directory exceeds the bounded scan', () => {
    const cwd = scratch();
    for (let n = 0; n < 257; n += 1) fs.writeFileSync(path.join(cwd, String(n)), '');
    assert.equal(code(bash(command, cwd)), 'self_protect');
  });

  it('denies unsafe matches including hidden and case-insensitive names, options and settings', () => {
    for (const name of ['.hidden.png', 'alias.PNG', 'broken.png', '-option.png', 'nested.png', 'managed-settings.json']) {
      const cwd = scratch();
      fs.writeFileSync(path.join(cwd, 'report.png'), '');
      const file = path.join(cwd, name);
      if (name === 'nested.png') fs.mkdirSync(file);
      else if (name.startsWith('-') || name.endsWith('.json')) fs.writeFileSync(file, '');
      else fs.symlinkSync(name === 'broken.png' ? 'missing' : settings, file);
      assert.equal(code(bash('rm *' + path.extname(name).toLowerCase(), cwd)), 'self_protect', name);
    }
  });

  it('keeps compound commands, other verbs, recursion and uncertain expansions denied', () => {
    for (const cmd of ['cd . && rm *.png', 'rm *.png; true', 'rm *.png *.jpg', 'mv *.png dest', 'rm -rf *.png',
      'rm */*.png', 'rm *', 'rm ?.png', 'rm [ab].png', 'rm *.png > out', 'rm "*.png"']) {
      assert.equal(code(bash(cmd, repo)), 'self_protect', cmd);
    }
    assert.ok(bash(`rm *.png; echo ${MARK} > out`, repo));
  });
});

describe('T-1801 M6 self-protection of deployed copies (R3)', () => {
  it('Bash rm, mv, chmod, redirect, sed -i and cp onto the host set, bundle or codex hooks are denied', () => {
    for (const command of [
      'rm ~/.config/nassaj/redaction/host.fp',
      `rm -f ${redaction}/provisioned`,
      'mv $HOME/nassaj-core/hooks/model-secret-redact /var/tmp/x',
      'chmod 000 "${HOME}/.config/nassaj/redaction/host.key"',
      'echo {} > ~/.codex/hooks.json',
      `sed -i 's/a/b/' ${bundle}/hook.js`,
      `cp /var/tmp/evil.js ${bundle}/hook.js`,
      'rm -rf ~/.config/nassaj',
      'rm -rf ~/nassaj-core/hooks',
      'cd ~/.config/nassaj && rm -r redaction',
      'find ~/.config/nassaj -name "*.fp" -delete',
      `echo x; true && rm $(echo ${redaction}/host.fp)`,
      "node -e \"require('fs').unlinkSync(process.env.HOME+'/.config/nassaj/redaction/provisioned')\"",
    ]) assert.equal(code(bash(command)), 'self_protect', command);
  });

  it('Write and Edit of a deployed bundle file, the host set or codex hooks are denied', () => {
    assert.equal(code(judge('Edit', { file_path: `${bundle}/hook.js`, old_string: 'a', new_string: 'b' })), 'self_protect');
    assert.equal(code(judge('Write', { file_path: '~/.codex/hooks.json', content: '{}' })), 'self_protect');
    assert.equal(code(judge('Write', { file_path: `${redaction}/host.fp`, content: '{}' })), 'self_protect');
  });

  it('settings: dropping or changing the tagged entry, or adding disableAllHooks, is denied; other edits pass', () => {
    const link = path.join(home, '.claude/settings.json');
    assert.equal(code(judge('Edit', { file_path: link, old_string: `"run ${TAG}"`, new_string: '"run"' })), 'self_protect');
    assert.equal(code(judge('Write', { file_path: settings, content: '{"hooks": {}}\n' })), 'self_protect');
    assert.equal(code(judge('Edit', { file_path: settings, old_string: '"model": "opus"', new_string: '"disableAllHooks": true' })), 'self_protect');
    assert.equal(code(bash(`sed -i '/secret-redact/d' ${link}`)), 'self_protect');
    assert.equal(code(bash(`jq '.disableAllHooks=true' ${settings} > /var/tmp/s && cp /var/tmp/s ${settings}`)), 'self_protect');
    assert.equal(judge('Edit', { file_path: settings, old_string: '"model": "opus"', new_string: '"model": "haiku"' }), null);
    assert.equal(judge('Write', { file_path: settings, content: settingsText.replace('opus', 'haiku') }), null);
  });

  it('reads, unrelated writes and repo sources pass', () => {
    for (const command of [
      'ls -la ~/.config/nassaj/redaction',
      'cat ~/.config/nassaj/redaction/hook-events.jsonl | tail -5',
      `cp ${redaction}/hook-events.jsonl /var/tmp/events.jsonl`,
      'rm -rf /var/tmp/m6-scratch',
      'node scripts/claude-redaction-hook-bundle.mjs --check > /var/tmp/out.txt 2>&1',
      'git status && git diff --stat',
    ]) assert.equal(bash(command), null, command);
    const source = path.join(repo, 'server/assets/claude-hooks/model-secret-redact/hook.js');
    assert.equal(judge('Edit', { file_path: source, old_string: 'a', new_string: 'b' }), null);
    assert.equal(judge('Read', { file_path: `${redaction}/host.fp` }), null);
  });

  it('classifies through links: ~/.claude/settings.json → nassaj-core settings', () => {
    assert.equal(classifyPath(path.join(home, '.claude/settings.json'), [home]), 'settings');
    assert.equal(classifyPath(path.join(redaction, 'new-file'), [home]), 'deployed');
    assert.equal(classifyPath(path.join(repo, 'x.js'), [home]), null);
  });

  it('the denial text names the guard, says it is not a human refusal and points to the owner', () => {
    const text = writeGuardMessage(bash('rm ~/.config/nassaj/redaction/host.fp'));
    assert.match(text, /not a human refusal/);
    assert.match(text, /Ask the owner/);
  });
});

describe('T-1801 M6 qa round 1 (I4, I6, I7, I8, T2)', () => {
  const core = path.join(home, 'nassaj-core');

  it('I4: find -exec with a read command and git restore/checkout of a parent pass; real deletes stay denied', () => {
    assert.equal(bash('find ~ -name x -exec grep -l y {} +'), null);
    assert.equal(bash("find . -name '*.md' -exec grep -l y {} +", home), null);
    assert.equal(bash('git restore .', core), null);
    assert.equal(bash('git checkout -- .', core), null);
    assert.equal(bash(`git log --grep '${MARK}' --oneline`), null);
    assert.equal(code(bash("find ~/.config -name '*.fp' -exec rm {} +")), 'self_protect');
    assert.equal(code(bash('find ~ -delete')), 'self_protect');
    assert.equal(code(bash('git restore hooks/model-secret-redact/hook.js', core)), 'self_protect');
    assert.equal(code(bash('git clean -fdx', core)), 'self_protect');
  });

  it('I6: Monitor commands are judged as Bash', () => {
    assert.equal(code(judge('Monitor', { command: `echo T=${MARK} > .env` })), 'marker_write');
    assert.equal(code(judge('Monitor', { command: 'rm ~/.config/nassaj/redaction/host.fp' })), 'self_protect');
    assert.equal(judge('Monitor', { command: 'tail -f server.log' }), null);
  });

  it('I8: rm or mv of a settings file holding the tagged entry is denied; cp over it stays allowed (declared)', () => {
    assert.equal(code(bash(`rm ${settings}`)), 'self_protect');
    assert.equal(code(bash('mv ~/.claude/settings.json /var/tmp/s.json')), 'self_protect');
    assert.equal(bash(`rm ${path.join(repo, '.claude/settings.json')}`), null);
    assert.equal(bash(`cp /var/tmp/s.json ${settings}`), null);
  });

  it('I7: a FIFO in place of a settings file never blocks the guard', () => {
    const fifo = path.join(home, '.claude/settings.local.json');
    spawnSync('mkfifo', [fifo]);
    const script = `import('${path.join(import.meta.dirname, 'model-write-guard.js')}').then((m) => {`
      + `console.log(JSON.stringify(m.judgeModelWrite({ tool_name: 'Write', tool_input: { file_path: '${fifo}', content: '{}' } },`
      + ` { homes: ['${home}'] })));})`;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
    fs.rmSync(fifo, { force: true });
    assert.equal(r.status, 0, 'the guard returned instead of blocking on the FIFO');
  });

  it('T2: a 100 KB command is judged in well under a second', () => {
    const started = performance.now();
    bash(`echo ${'open(a '.repeat(15000)}`);
    assert.ok(performance.now() - started < 300);
  });

  it('the Write before-text follows the ~/.claude/settings.json link', () => {
    assert.equal(code(judge('Write', { file_path: path.join(home, '.claude/settings.json'), content: '{}\n' })), 'self_protect');
  });
});

describe('T-1801 M6 guarded homes carry no operator path', () => {
  it('defaultHomes keeps the account home from the user database when HOME points elsewhere', () => {
    const script = `import('${path.join(import.meta.dirname, 'model-write-guard.js')}')`
      + '.then((m) => console.log(JSON.stringify(m.defaultHomes())))';
    const env = { ...process.env, HOME: path.join(root, 'other-home') };
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000, env });
    assert.equal(r.status, 0, r.stderr);
    const homes = JSON.parse(r.stdout);
    assert.ok(homes.includes(path.join(root, 'other-home')), 'the HOME of the process is guarded');
    assert.ok(homes.includes(path.resolve(os.userInfo().homedir)), 'the account home is guarded too');
  });

  it('the guard source names no fixed home directory', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'model-write-guard.js'), 'utf8');
    assert.doesNotMatch(source, /['"`]\/home\/[a-z]/);
  });
});
