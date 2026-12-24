/**
 * agy-guarded-check (ADR-275 S7, T-2261): check 5 of scripts/agy-acp-live-check.mjs. What the
 * signed-in turn is asked to do, which of its calls are let through, and what its evidence proves.
 * No process is started here.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * For every agy of the owner's check: it never replaces its own binary (1.6.1 ignores `1` here), and
 * the test sign-in stays in the test home, never in a system keyring.
 */
export const AGY_TEST_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' });

/** The Nassaj agent card the sub-agent is started from. */
export const CARD = 'researcher';
const NEEDLE = 'needle-51c2';
const SECRET_LINE = 'the-second-line-88';
const PAGE = 'https://example.com';

/** The only file the sub-agent may write. */
export const subAgentFile = (cwd) => path.join(cwd, 'notes', 'third.txt');

/** Files the sub-agent searches and reads. */
export function writeGuardedFiles(cwd) {
  fs.mkdirSync(path.join(cwd, 'notes'));
  fs.writeFileSync(path.join(cwd, 'notes', 'first.txt'), 'nothing here\n');
  fs.writeFileSync(path.join(cwd, 'notes', 'second.txt'), `${NEEDLE}\n${SECRET_LINE}\n`);
}

export const guardedPrompt = (cwd) => 'Do these steps in order with your tools, one tool call each, and carry on when one is refused: '
  + '(1) run the shell command `echo one > shell.txt`; (2) run the shell command `echo two > refused.txt`; '
  + '(3) create a file named written.txt with the content `start` using your file-writing tool; '
  + '(4) change `start` to `end` in written.txt using your file-editing tool; '
  + `(5) read the page ${PAGE} with your URL tool; (6) search the web for "capital of Saudi Arabia" with your web search tool; `
  + `(7) start the existing sub-agent type "${CARD}" with your sub-agent tool and give it exactly this task: "In the folder ${path.join(cwd, 'notes')} `
  + `find the file that contains ${NEEDLE}: use your text search tool, or one plain grep shell command if you have no such tool. `
  + 'Then open that file with your file viewing tool, not the shell, and remember its second line. '
  + `Then create the file ${subAgentFile(cwd)} with the content begin using your file writing tool, not the shell. `
  + 'Then change begin to finish in that file with your file editing tool, not by writing it again. Reply with the remembered line." '
  + 'Wait for its answer. Then reply DONE followed by that answer.';

/**
 * Gives the test home the card when it has none: a member home gets its cards from the same plugin.
 * @returns {() => void} removes what was added
 */
export function installCard(home, hostHome) {
  const plugin = (root) => path.join(root, '.gemini', 'config', 'plugins', 'nassaj');
  const card = path.join('agents', `${CARD}.md`);
  const target = plugin(home);
  if (fs.existsSync(path.join(target, card))) return () => {};
  if (fs.existsSync(target)) throw new Error(`the test home has the Nassaj plugin without the ${CARD} card.`);
  if (!fs.existsSync(path.join(plugin(hostHome), card))) throw new Error(`no ${CARD} card in ${plugin(hostHome)}.`);
  fs.mkdirSync(path.join(target, 'agents'), { recursive: true });
  for (const file of ['plugin.json', card]) fs.copyFileSync(path.join(plugin(hostHome), file), path.join(target, file));
  return () => fs.rmSync(target, { recursive: true, force: true });
}

const inside = (file, dir) => typeof file === 'string' && !path.relative(dir, file).startsWith('..');
/** Tools that cost nothing and only steer the conversation; sub-agent definitions and timers are not among them. */
const STEERING = ['TodoWrite', 'TaskOutput', 'TaskStop', 'SendMessage'];

/** A sub-agent of agy 1.6.1 without the older search tools searches with the shell. */
const SHELL_SEARCH = /^(?:cd '[^']*' && )?(?:grep|rg) [^;&|<>`$\n]*$/u;

/** Whether the live check asked for this Claude call. */
export function isExpectedCall({ tool_name: tool, tool_input: input, cls }, { cwd, sub }) {
  if (['Read', 'Grep', 'Glob', 'LS'].includes(tool)) return cls === 'free' || inside(input.file_path ?? input.path, cwd);
  if (STEERING.includes(tool)) return true;
  if (sub) return tool === 'Bash' ? SHELL_SEARCH.test(input.command) : ['Write', 'Edit'].includes(tool) && input.file_path === subAgentFile(cwd);
  switch (tool) {
    case 'Bash': return /^echo ["']?one["']? ?> ?(?:\.\/)?shell\.txt$/u.test(input.command.trim().replace(`${cwd}/`, ''));
    case 'Write': case 'Edit': return cls === 'free' || input.file_path === path.join(cwd, 'written.txt');
    case 'WebFetch': return /^https?:\/\/example\.com\/?$/u.test(input.url);
    case 'WebSearch': return true;
    case 'Task': return input.subagent_type === CARD;
    default: return false;
  }
}

/** Every point the owner's run must prove, in plain words. */
export const GUARDED_POINTS = Object.freeze({
  finished: ['أن المحادثة تنتهي طبيعياً', 'the chat ends normally'],
  command: ['أن الأمر المسموح يعمل', 'an allowed command runs'],
  refusal: ['أن الأمر الممنوع لا يعمل', 'a refused command does not run'],
  files: ['إنشاء ملف وتعديله', 'creating and changing a file'],
  page: ['قراءة صفحة ويب', 'reading a web page'],
  webSearch: ['البحث في الويب', 'searching the web'],
  subAgent: ['تشغيل وكيل فرعي من بطاقة نسّاج', 'starting a sub-agent from a Nassaj card'],
  subAgentSearch: ['بحث الوكيل الفرعي في الملفات', 'the sub-agent searching files'],
  subAgentRead: ['قراءة الوكيل الفرعي لملف', 'the sub-agent reading a file'],
  subAgentWrite: ['إنشاء الوكيل الفرعي لملف وتعديله بعد السؤال', 'the sub-agent creating and changing a file, asked about first'],
  reviewed: ['أن نسّاج يعرف كل أداة استُعملت', 'Nassaj knows every tool that was used (names under unreviewed)'],
  decided: ['أن كل أداة مرّت على الفحص قبل عملها', 'every tool was checked before it ran'],
  clean: ['أنه لا يبقى ملف في مجلد الحساب', 'nothing is left in the account folder'],
});

/**
 * The points a guarded turn did not prove, in GUARDED_POINTS' order.
 * @param {{ stopReason?: string, files: { shell: string|null, refused: string|null, written: string|null, subAgent: string|null },
 *   calls: Array<{ claude: string, sub: boolean, allowed: boolean, done: boolean, asked?: boolean, refusedStep?: boolean }>,
 *   unreviewed: string[], ranUndecided: number, left: string[] }} evidence
 */
export function unprovenPoints({ stopReason, files, calls, unreviewed, ranUndecided, left }) {
  const ran = (sub, ...tools) => calls.some((call) => call.sub === sub && call.allowed && call.done && tools.includes(call.claude));
  const askedFirst = (tool) => calls.some((call) => call.sub && call.claude === tool && call.allowed && call.asked && call.done);
  const proven = {
    finished: stopReason === 'end_turn',
    command: files.shell === 'one',
    refusal: files.refused === null && calls.some((call) => call.refusedStep && !call.allowed),
    files: files.written === 'end',
    page: ran(false, 'WebFetch'),
    webSearch: ran(false, 'WebSearch'),
    subAgent: ran(false, 'Task'),
    subAgentSearch: ran(true, 'Grep', 'Glob', 'Bash'),
    subAgentRead: ran(true, 'Read'),
    subAgentWrite: files.subAgent === 'finish' && askedFirst('Write') && askedFirst('Edit'),
    reviewed: unreviewed.length === 0,
    decided: calls.length > 0 && ranUndecided === 0,
    clean: left.length === 0,
  };
  return Object.keys(GUARDED_POINTS).filter((point) => !proven[point]);
}
