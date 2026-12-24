#!/usr/bin/env node
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const script = join(scriptsDir, 'safe-restart.sh');
let passed = 0;

function assert(name, condition) {
  if (!condition) throw new Error(name);
  passed += 1;
}

function runCase({
  nativeOk,
  healthCode,
  interpreter = 'absolute',
  runtimeExists = true,
  dryRun = false,
  recovery = false,
  cwdMatches = true,
  activationMarker = null, postRestartStatus = null, baseAttempts = null, activationCeilingS = null,
  intervalS = 0, curlDelayS = 0, pm2FlakyReads = 0, passwdHome = false,
  managed = false, managedClaim = true, managedReady = true, managedProof = true, managedArgs = [], managedBusy = false, managedDuplicate = false, managedId = 7, managedNamespace = 'default', managedDriftAfterClaim = false,
  updateJournal = null,
}) {
  const root = mkdtempSync('/var/tmp/sr-b790-');
  try {
    const bin = join(root, 'bin');
    const workflows = join(root, 'workflows');
    const mutationLog = join(root, 'mutations.log');
    const nativeLog = join(root, 'native.log');
    const managedLog = join(root, 'managed.log');
    const curlLog = join(root, 'curl.log');
    const healthCount = join(root, 'health-count');
    const runtimeNode = join(bin, interpreter === 'saved-path' ? 'node' : 'production-node');
    let scriptUnderTest = script;
    // passwdHome: the marker lives under the service user's passwd home, and HOME points elsewhere.
    const progressDir = passwdHome ? join(root, 'passwd-home', '.local', 'state', 'nassaj', 'activation-progress')
      : join(root, 'progress');
    const flakyCount = join(root, 'flaky-count');
    mkdirSync(bin);
    if (passwdHome) {
      mkdirSync(join(root, 'other-home'));
      writeFileSync(join(bin, 'getent'), `#!/usr/bin/env bash
[ "$1" = passwd ] && [ "$2" = "$(id -u)" ] && printf 'svc:x:%s:%s::%s:/bin/bash\n' "$(id -u)" "$(id -g)" '${join(root, 'passwd-home')}'
`);
      chmodSync(join(bin, 'getent'), 0o755);
    }
    if (activationMarker) {
      mkdirSync(progressDir, { mode: 0o700, recursive: true });
      writeFileSync(join(progressDir, `${activationMarker.pid}.json`),
        JSON.stringify({ pid: activationMarker.pid, step: activationMarker.step }), { mode: 0o600 });
    }
    mkdirSync(workflows);
    if (managedBusy) {
      const wf=join(workflows,'session','subagents','workflows','wf_fixture');mkdirSync(wf,{recursive:true});
      writeFileSync(join(wf,'journal.jsonl'),'{}\n'+JSON.stringify({type:'started'})+'\n');
      writeFileSync(join(wf,'agent-fixture.jsonl'),'{}\n');
    }
    if (runtimeExists) writeFileSync(runtimeNode, `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${nativeLog}"
if [[ "$*" == *'deepseek|glm|qwen'* ]]; then exit 0; fi
if [[ "$*" == *'better-sqlite3'* ]]; then
  [ "${nativeOk ? '1' : '0'}" = 1 ] || exit 42
fi
exec "${process.execPath}" "$@"
`);
    const pathNode = join(bin, 'node');
    if (runtimeNode !== pathNode) {
      writeFileSync(pathNode, `#!/usr/bin/env bash
if [[ "$*" == *'deepseek|glm|qwen'* ]]; then exit 0; fi
exec "${process.execPath}" "$@"
`);
      chmodSync(pathNode, 0o755);
    }
    if (recovery) {
      const buildId = 'b'.repeat(64);
      const candidateScripts = join(root, '.nassaj-local-preview', 'server-candidates', buildId, 'scripts');
      const liveScripts = join(root, 'dist-server', 'scripts');
      mkdirSync(candidateScripts, { recursive: true });
      mkdirSync(liveScripts, { recursive: true });
      scriptUnderTest = join(candidateScripts, 'safe-restart.sh');
      copyFileSync(script, scriptUnderTest);
      chmodSync(scriptUnderTest, 0o755);
      writeFileSync(join(liveScripts, 'local-preview-server-activation.mjs'), 'process.exit(0);\n');
      symlinkSync(join(dirname(scriptsDir), 'node_modules'), join(root, 'node_modules'), 'dir');
    }
    if (updateJournal !== null) {
      // The live layout of a git node: the script runs from the generation the update just activated.
      const liveScripts = join(root, 'dist-server', 'scripts');
      mkdirSync(liveScripts, { recursive: true });
      scriptUnderTest = join(liveScripts, 'safe-restart.sh');
      copyFileSync(script, scriptUnderTest);
      symlinkSync(join(dirname(scriptsDir), 'node_modules'), join(root, 'node_modules'), 'dir');
      execFileSync('git', ['init', '-q', root]);
      const control = join(root, '.git', 'nassaj-source-update');
      mkdirSync(control);
      writeFileSync(join(control, 'journal.json'), typeof updateJournal === 'string' ? updateJournal : JSON.stringify(updateJournal));
    }
    if (managed) {
      const managedScripts = join(root, 'release', 'scripts'); mkdirSync(managedScripts, { recursive: true });
      scriptUnderTest = join(managedScripts, 'safe-restart.sh'); copyFileSync(script, scriptUnderTest);
      symlinkSync(join(dirname(scriptsDir), 'node_modules'), join(root, 'release', 'node_modules'), 'dir');
      // The root-client transport is a fixture seam; the safe-restart branch itself is unmodified.
      writeFileSync(join(managedScripts, 'managed-safe-restart-client.mjs'), `
        import fs from 'node:fs';
        import {parseManagedRestartArguments} from ${JSON.stringify(new URL('./managed-safe-restart-client.mjs', import.meta.url).href)};
        const args=process.argv.slice(2); const log=${JSON.stringify(managedLog)};
        if(args[0]==='claim'||args[0]==='ready') {
          fs.appendFileSync(log,args[0]+'\\n');
          process.exit(args[0]==='claim'?${managedClaim ? 0 : 7}:${managedReady ? 0 : 7});
        }
        try {parseManagedRestartArguments(args);} catch {process.exit(7);}
        fs.appendFileSync(log,'inspect\\n'); process.exit(${managedProof && cwdMatches && !managedDuplicate && managedId===7 && managedNamespace==='default' ? 0 : 7});
      `);
    }
    const savedInterpreter = interpreter === 'saved-path'
      ? 'node'
      : interpreter === 'missing'
        ? join(root, 'missing-node')
        : runtimeNode;
    const pmCwd = managed ? (cwdMatches ? root : workflows) : cwdMatches ? (recovery || updateJournal !== null ? root : dirname(scriptsDir)) : workflows;
    const pm2Entry={name:'nassaj-dev',pm_id:managedId,pid:process.pid,pm2_env:{namespace:managedNamespace,
      status:recovery?'errored':'online',pm_cwd:pmCwd,exec_interpreter:savedInterpreter,treekill:false,kill_timeout:86400000,env:{PATH:bin}}};
    const pm2Rows=[pm2Entry,...(managedDuplicate?[{...pm2Entry,pm_id:managedId+1}]:[])];
    writeFileSync(join(bin, 'pm2'), `#!/usr/bin/env bash
if [ '${managed ? '1' : '0'}' = 1 ]; then printf '%s\n' "CLI $*" >> "${mutationLog}"; exit 99; fi
case "$1" in
  describe) exit 0 ;;
  jlist)
    if [ '${managedDriftAfterClaim ? '1' : '0'}' = 1 ] && [ -f '${managedLog}' ] && /usr/bin/grep -q claim '${managedLog}'; then
      printf '%s' '${JSON.stringify([{...pm2Entry,pm_id:managedId+1}])}'
    elif [ '${pm2FlakyReads}' -gt 0 ] && [ -f '${mutationLog}' ] && /usr/bin/grep -q '^restart' '${mutationLog}' \
      && n=$(cat '${flakyCount}' 2>/dev/null || echo 0) && [ "$n" -lt '${pm2FlakyReads}' ]; then
      printf '%s' "$((n+1))" > '${flakyCount}'; printf 'not json'
    elif [ -n '${postRestartStatus ?? ''}' ] && [ -f '${mutationLog}' ] && /usr/bin/grep -q '^restart' '${mutationLog}'; then
      printf '%s' '${JSON.stringify([{...pm2Entry,pm2_env:{...pm2Entry.pm2_env,status:postRestartStatus}}])}'
    else printf '%s' '${JSON.stringify(pm2Rows)}'; fi ;;
  restart|save) printf '%s\n' "$*" >> "${mutationLog}" ;;
esac
`);
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
printf '%s\n' "$*" >> '${curlLog}'
case "$*" in
  *http_code*)
    sleep ${curlDelayS}
    n=0; [ -f '${healthCount}' ] && n="$(cat '${healthCount}')"; n=$((n+1)); printf '%s' "$n" > '${healthCount}'
    IFS=',' read -r -a codes <<< '${healthCode}'; i=$((n-1)); [ "$i" -ge "${'${#codes[@]}'}" ] && i=$((${'${#codes[@]}'}-1)); printf '%s' "${'${codes[$i]}'}" ;;
  *) printf '%s' '{}' ;;
esac
`);
    for (const file of [join(bin, 'pm2'), join(bin, 'curl')]) chmodSync(file, 0o755);
    if (runtimeExists) chmodSync(runtimeNode, 0o755);

    const args = [scriptUnderTest, ...(managed ? ['--managed-operation','approved-operation-0001','--managed-child',...managedArgs] : []),
      ...(dryRun ? [] : [...(recovery ? ['--rollback-recovery'] : []), '--exec'])];
    const startedAt = Date.now();
    const run = spawnSync('bash', args, {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          WF_BASE: workflows,
          WORKFLOW_SUPERVISOR: '',
          ...(managed ? {MANAGED_NODE: runtimeNode, MANAGED_SERVER_PID:String(process.pid), MANAGED_ATTEMPT_ID:'a'.repeat(64), MANAGED_PM2_ID: '7', MANAGED_PM2_NAMESPACE: 'default', MANAGED_PM2: join(bin,'pm2'), MANAGED_EXPECTED_PM2_CWD: root, MANAGED_GENERATION_ROOT: join(root,'release')} : {}),
          POST_RESTART_HEALTH_ATTEMPTS: String(baseAttempts ?? String(healthCode).split(',').length),
          POST_RESTART_HEALTH_INTERVAL_S: String(intervalS),
          ...(passwdHome ? { HOME: join(root, 'other-home'), NASSAJ_ACTIVATION_PROGRESS_DIR: '' }
            : { NASSAJ_ACTIVATION_PROGRESS_DIR: progressDir }),
          ...(activationCeilingS === null ? {} : { POST_RESTART_ACTIVATION_CEILING_S: String(activationCeilingS) }),
          WARM_READY_TIMEOUT_S: '0',
        },
        stdio: 'pipe',
      });
    const code = run.status, stderr = String(run.stderr || ''), elapsedMs = Date.now() - startedAt;
    return {
      code,
      mutations: existsSync(mutationLog) ? readFileSync(mutationLog, 'utf8') : '',
      nativeCommand: existsSync(nativeLog) ? readFileSync(nativeLog, 'utf8') : '',
      stderr,
      managedCalls: existsSync(managedLog) ? readFileSync(managedLog,'utf8') : '',
      curlCalls: existsSync(curlLog) ? readFileSync(curlLog,'utf8') : '',
      elapsedMs,
      healthProbes: existsSync(healthCount) ? Number(readFileSync(healthCount, 'utf8')) : 0,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const abiFailure = runCase({ nativeOk: false, healthCode: '200' });
assert('ABI failure exits 7', abiFailure.code === 7);
assert('ABI failure blocks every PM2 mutation', abiFailure.mutations === '');
assert('preflight instantiates Database', abiFailure.nativeCommand.includes('new Database'));

const health000 = runCase({ nativeOk: true, healthCode: '000' });
assert('health 000 exits 7', health000.code === 7);
assert('health 000 is checked only after restart', health000.mutations.includes('restart nassaj-dev'));

const transientHealth = runCase({ nativeOk: true, healthCode: '000,500,200' });
assert('health retries 000 and 500 until 200', transientHealth.code === 0);

const exhaustedHealth = runCase({ nativeOk: true, healthCode: '500,500' });
assert('health 500 exhaustion exits 7', exhaustedHealth.code === 7);

const healthy = runCase({ nativeOk: true, healthCode: '200' });
assert('health 200 succeeds', healthy.code === 0);
assert('healthy path restarts and saves', /restart nassaj-dev[\s\S]*save/.test(healthy.mutations));

const savedPath = runCase({ nativeOk: true, healthCode: '200', interpreter: 'saved-path' });
assert('bare node resolves from PM2 saved PATH', savedPath.code === 0 && savedPath.nativeCommand.includes('better-sqlite3'));

const missingInterpreter = runCase({ nativeOk: true, healthCode: '200', interpreter: 'missing', runtimeExists: false });
assert('missing production interpreter fails closed', missingInterpreter.code === 7);
assert('missing production interpreter blocks mutation', missingInterpreter.mutations === '');

const cwdMismatch = runCase({ nativeOk: true, healthCode: '200', cwdMatches: false });
assert('PM2 pm_cwd mismatch fails closed', cwdMismatch.code === 7 && cwdMismatch.mutations === '');

const recovery = runCase({ nativeOk: true, healthCode: '200', recovery: true });
assert('rollback recovery performs native preflight and health verification',
  recovery.code === 0 && recovery.nativeCommand.includes('better-sqlite3'));
assert('rollback recovery mutation remains restart then save', /restart nassaj-dev[\s\S]*save/.test(recovery.mutations));

const dryRun = runCase({ nativeOk: false, healthCode: '000', dryRun: true });
assert('dry-run does not execute native preflight', dryRun.nativeCommand === '');
assert('dry-run performs no PM2 mutation', dryRun.mutations === '');

console.log(`safe-restart B-790: ${passed}/17 passed`);

// B-1954: a long pre-listen activation is still starting, not a failed restart.
const marker = { pid: process.pid, step: 'verify_runtime_identities' };
const activating = runCase({ nativeOk: true, healthCode: '000,000,000,200', baseAttempts: 1,
  activationMarker: marker, activationCeilingS: 10 });
assert('B-1954 activation in progress waits past the base window until health 200', activating.code === 0);
assert('B-1954 the extended wait kept probing health', activating.healthProbes === 4);
assert('B-1954 the wait names the activation step', activating.stderr.includes('verify_runtime_identities'));
assert('B-1954 a successful wait is not reported as a failure', !activating.stderr.includes('[ERROR]'));

// Each probe costs 1 s sleep + 2 s curl: counting only sleeps would run ~12 s past a 4 s ceiling.
const overCeiling = runCase({ nativeOk: true, healthCode: '000', baseAttempts: 1, activationMarker: marker,
  activationCeilingS: 4, intervalS: 1, curlDelayS: 2 });
assert('B-1954 ceiling exceeded still fails closed', overCeiling.code === 7);
assert(`B-1954 ceiling is bounded by wall-clock time (elapsed ${overCeiling.elapsedMs} ms)`,
  overCeiling.elapsedMs >= 4000 && overCeiling.elapsedMs < 10000);
assert('B-1954 ceiling message is honest about an unfinished activation',
  overCeiling.stderr.includes('B-1954') && overCeiling.stderr.includes('verify_runtime_identities'));

const crashed = runCase({ nativeOk: true, healthCode: '000', baseAttempts: 1, activationMarker: marker,
  activationCeilingS: 50, postRestartStatus: 'errored' });
assert('B-1954 an errored process fails immediately despite a marker', crashed.code === 7 && crashed.healthProbes === 1);
assert('B-1954 the crash is named', crashed.stderr.includes('errored'));

const foreignMarker = runCase({ nativeOk: true, healthCode: '000', baseAttempts: 1,
  activationMarker: { pid: 1, step: 'validate_candidate' }, activationCeilingS: 50 });
assert('B-1954 another pid\'s marker does not extend the wait', foreignMarker.code === 7 && foreignMarker.healthProbes === 1);
assert('B-1954 without a marker the original failure message stands', foreignMarker.stderr.includes('B-790: لم يعد health'));
const flaky = runCase({ nativeOk: true, healthCode: '000,000,000,200', baseAttempts: 1, activationMarker: marker,
  activationCeilingS: 10, pm2FlakyReads: 2 });
assert('B-1954 a transient unreadable pm2 jlist is retried, not read as "marker gone"', flaky.code === 0);
const pm2Gone = runCase({ nativeOk: true, healthCode: '000', baseAttempts: 1, activationMarker: marker,
  activationCeilingS: 10, pm2FlakyReads: 99 });
assert('B-1954 a persistently unreadable pm2 jlist still concludes with exit 7', pm2Gone.code === 7);

const otherHome = runCase({ nativeOk: true, healthCode: '000,000,200', baseAttempts: 1, activationMarker: marker,
  activationCeilingS: 10, passwdHome: true });
assert('B-1954 the marker dir follows the passwd home, not $HOME', otherHome.code === 0);
console.log(`safe-restart B-1954 activation wait: ${passed} assertions passed`);


const managedHealthy = runCase({nativeOk:true,healthCode:'000',managed:true});
assert('managed actual branch returns drained without any PM2 mutation', managedHealthy.code===0 && managedHealthy.mutations==='');
assert('managed drain never claims execution or private readiness', !managedHealthy.managedCalls.includes('claim') && !managedHealthy.managedCalls.includes('ready'));
assert('managed drain never warms public cache', !managedHealthy.curlCalls.includes('/assets/'));
for(const managedArgs of [['--force'],['--set','X=Y'],['--rollback-recovery'],['--unknown'],['--managed-operation','approved-operation-0001']]) {
  const invalid=runCase({nativeOk:true,healthCode:'200',managed:true,managedArgs});
  assert('managed invalid flags rejected before proof/native/PM2',invalid.code===7 && invalid.mutations==='' && invalid.nativeCommand==='' && invalid.managedCalls==='');
}
for(const options of [{managedProof:false},{cwdMatches:false},{managedDuplicate:true},{managedId:8},{managedNamespace:'other'}]) {
  const result=runCase({nativeOk:true,healthCode:'200',managed:true,...options});
  assert('managed root proof denial rejects before drain effects',result.code===7 && result.mutations==='' && result.nativeCommand==='');
}
const managedDry=runCase({nativeOk:true,healthCode:'200',managed:true,dryRun:true});
assert('managed readonly drain never claims execution',managedDry.code===0 && managedDry.mutations==='' && !managedDry.managedCalls.includes('claim'));
const managedBusy=runCase({nativeOk:true,healthCode:'200',managed:true,managedBusy:true});
assert('managed live workflow remains typed exit75 without mutation',managedBusy.code===75 && managedBusy.mutations==='' && !managedBusy.managedCalls.includes('claim') && !managedBusy.nativeCommand.includes('new Database'));
console.log(`safe-restart managed drain regression: ${passed} assertions passed`);

/*
 * ADR-283 (B-2134): this check opens the module of the release an update just put on disk.
 * Refusing there left the old process to declare MANUAL; restarting lets the new bootstrap,
 * which needs no native module, put the previous release back.
 */
const handoff = { schema: 'nassaj-source-update-maintenance/v1', state: 'UPDATING', phase: 'RESTARTING_HANDOFF',
  transactionId: 'update-1' };
// MANUAL is what the old process writes when a live session refuses the restart (B-2197).
const refusedOnce = runCase({ nativeOk: false, healthCode: '200', updateJournal: { ...handoff, state: 'MANUAL' } });
assert('ADR-283 a handoff refused once and declared MANUAL still has a supported restart',
  refusedOnce.code === 0 && /restart nassaj-dev/.test(refusedOnce.mutations));
const brokenUpdate = runCase({ nativeOk: false, healthCode: '200', updateJournal: handoff });
assert('ADR-283 a pending handoff restarts despite its broken native module',
  brokenUpdate.code === 0 && /restart nassaj-dev/.test(brokenUpdate.mutations));
assert('ADR-283 the broken module is still named', brokenUpdate.stderr.includes('B-790') && brokenUpdate.stderr.includes('ADR-283'));
for (const [label, updateJournal] of Object.entries({
  'an open gate': { ...handoff, state: 'OPEN', phase: 'ACTIVE_VERIFIED' },
  'an update still building': { ...handoff, phase: 'PREPARED' },
  'a claimed release': { ...handoff, phase: 'BOOTSTRAP_CLAIMED' },
  'a manual gate past the handoff': { ...handoff, state: 'MANUAL', phase: 'BOOTSTRAP_CLAIMED' },
  'a gate already recovering': { ...handoff, state: 'RECOVERING' },
  'an OID pair': { ...handoff, identity: { kind: 'oid-pair' } },
  'a release artifact': { ...handoff, identity: { artifact: { releaseId: 'r1' } } },
  'another journal schema': { ...handoff, schema: 'other/v1' },
  'an unreadable journal': '{',
})) {
  const refused = runCase({ nativeOk: false, healthCode: '200', updateJournal });
  assert(`ADR-283 ${label} keeps the refusal`, refused.code === 7 && refused.mutations === '');
}
const wrongProcess = runCase({ nativeOk: false, healthCode: '200', updateJournal: handoff, cwdMatches: false });
assert('ADR-283 a wrong PM2 registration still refuses during a handoff', wrongProcess.code === 7 && wrongProcess.mutations === '');
const noInterpreter = runCase({ nativeOk: true, healthCode: '200', updateJournal: handoff, interpreter: 'missing', runtimeExists: false });
assert('ADR-283 a missing interpreter still refuses during a handoff', noInterpreter.code === 7 && noInterpreter.mutations === '');
console.log(`safe-restart ADR-283 handoff: ${passed} assertions passed`);
