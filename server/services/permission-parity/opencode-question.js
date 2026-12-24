/**
 * opencode-question — OpenCode's `question` tool as Claude's AskUserQuestion (ADR-275 S12): the
 * card input, and the answer in the words OpenCode's own tool gives the model (Claude's words when
 * nothing was answered).
 */

const text = (value) => (typeof value === 'string' ? value : '');

/** One option of a question, in Claude's shape. */
const cardOption = (option) => ({ label: text(option?.label), description: text(option?.description) });

/**
 * The AskUserQuestion input of a `question` call, or null when it is not one question or more,
 * each with a text and a list of options.
 * @param {unknown} args
 */
export function askUserQuestionInput(args) {
  const questions = args && typeof args === 'object' ? args.questions : null;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  if (!questions.every((item) => text(item?.question).trim() && Array.isArray(item.options))) return null;
  return { questions: questions.map((item) => ({ question: item.question, header: text(item.header),
    options: item.options.map(cardOption), multiSelect: item.multiple === true })) };
}

const CANCELLED = 'Tool use was cancelled by the runtime (not by the user). The question can be asked again.';
/** What Claude's own tool tells the model when a question gets no answer (claude-sdk.js canUseTool). */
const NO_ANSWER = Object.freeze({ timeout: 'Permission request timed out', reject: 'User denied tool use', offline: CANCELLED, cancel: CANCELLED });

/** The member's answer to one question: `[answer]`, or `[]` when it was skipped. */
function answerOf(question, answers) {
  const answer = answers && typeof answers === 'object' && Object.hasOwn(answers, question) ? text(answers[question]).trim() : '';
  return answer ? [answer] : [];
}

/**
 * The tool result of a settled question: `{ answers, text }`, or `{ message }` when it failed.
 * @param {{ questions: Array<{ question: string }> }} input the card's input
 * @param {{ how: string, updatedInput?: any }} settled
 * @returns {{ answers?: string[][], text?: string, message?: string }}
 */
export function questionReply(input, { how, updatedInput }) {
  if (how !== 'allow') return { message: NO_ANSWER[how] };
  const answers = input.questions.map(({ question }) => answerOf(question, updatedInput?.answers));
  if (answers.every((answer) => answer.length === 0)) return { answers, text: 'The user did not answer the questions.' };
  const pairs = input.questions.map(({ question }, index) => `"${question}"="${answers[index].join(', ') || 'Unanswered'}"`);
  return { answers, text: `User has answered your questions: ${pairs.join(', ')}. You can now continue with the user's answers in mind.` };
}
