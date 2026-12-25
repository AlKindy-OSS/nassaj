/**
 * Why Enter did not send. The page itself records, from `watchEnter` on, every Enter that reaches it and what the
 * message box knew at that moment, every notice above the box, and a box that was replaced. Reads only; the text of
 * the message is never recorded, only its length.
 */

/** Runs in the page. */
function record() {
  if (window.enterLog) return;
  const log = window.enterLog = [];
  const note = (what, detail) => log.push({ at: Math.round(performance.now()), what, ...detail });
  const box = () => document.querySelector('textarea');
  const name = (element) => element && [element.tagName.toLowerCase(), element.getAttribute('aria-label') ?? element.id].filter(Boolean).join(' ');
  /** What React last gave to the component around the message box. */
  const known = () => {
    const element = box();
    const key = element && Object.keys(element).find((each) => each.startsWith('__reactFiber$'));
    for (let fiber = key && element[key]; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props && typeof props.input === 'string' && 'isLoading' in props) {
        return { loading: props.isLoading, sealed: props.isSubmitSealed, input: props.input.length, error: Boolean(props.sendError), command: Boolean(props.executingCommand), enterSends: props.enterSends };
      }
    }
    return null;
  };
  const facts = () => ({
    active: name(document.activeElement), focus: document.hasFocus(), inBox: box()?.value.length,
    send: [...document.querySelectorAll('form button')].slice(-1).map((button) => `${name(button)}${button.disabled ? ' (disabled)' : ''}`)[0],
    known: known(),
  });
  window.enterFacts = facts;
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    note('enter', { target: name(event.target), trusted: event.isTrusted, composing: event.isComposing, ...facts() });
    setTimeout(() => note('handled', { prevented: event.defaultPrevented, ...facts() }));
  }, true);
  for (const type of ['focus', 'blur']) window.addEventListener(type, () => note(`window ${type}`));
  let last = box();
  let alerts = '';
  let state = '';
  new MutationObserver(() => {
    const now = box();
    if (now !== last) note('another message box');
    last = now;
    const shown = [...document.querySelectorAll('[role="alert"]')].map((element) => element.innerText.trim()).join(' | ');
    if (shown !== alerts) note('notice', { text: shown });
    alerts = shown;
    const { loading, sealed } = known() ?? {};
    const next = JSON.stringify({ empty: !now?.value, loading, sealed });
    if (next !== state) note('state', JSON.parse(next));
    state = next;
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
}

export const watchEnter = (page) => page.evaluate(record);

/** What was recorded, one line for each event, and the state now. */
export const enterLog = (page) => page.evaluate(() => [...(window.enterLog ?? []), { at: Math.round(performance.now()), what: 'now', ...window.enterFacts?.() }]
  .map(({ at, what, ...detail }) => `${at} ${what} ${JSON.stringify(detail)}`).join('\n'));
