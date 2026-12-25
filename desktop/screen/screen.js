'use strict';

/** Nassaj.exe is on the other side (window/PROTOCOL.md); it takes only this page's own actions. */
const host = window.chrome.webview;
const act = (type, fields) => host.postMessage({ type, ...fields });
const element = (id) => document.getElementById(id);
let language = null;
let state = null;

/** Fill a list with `[label, value]` pairs; values are names and paths, so they read left to right. */
function renderList(selector, pairs) {
  document.querySelector(selector).replaceChildren(...pairs.flatMap(([label, text]) => {
    const term = document.createElement('dt');
    term.textContent = label;
    const value = document.createElement('bdi');
    value.dir = 'ltr';
    value.textContent = text;
    const detail = document.createElement('dd');
    detail.append(value);
    return [term, detail];
  }));
}

function renderComponent(texts) {
  renderList('[data-component]', (state.component ?? []).flatMap((item) => [[texts.componentPackage, item.package], [texts.componentFrom, item.from]]));
  element('component-problem').textContent = state.name === 'component' && state.code ? texts.reasons[state.code] ?? texts.reasons.other : '';
  element('install-component').textContent = state.code ? texts.retry : texts.componentInstall;
}

function showProblem(field, text) {
  element(`${field}-error`).textContent = text;
  element(field).setAttribute('aria-invalid', String(Boolean(text)));
}

function renderProblems(texts) {
  showProblem('username', state.code === 'desktop_owner_name_short' ? texts.nameProblem : '');
  showProblem('password', state.code === 'desktop_owner_password_short' ? texts.passwordProblem : '');
}

/** After the launcher itself ended, the log and the offer are unknown and have nobody to open them. */
function renderError(texts) {
  const isAlone = state.code === 'desktop_launcher_stopped';
  element('reason').textContent = texts.reasons[state.code] ?? texts.reasons.other;
  element('log').textContent = state.log ?? '';
  element('log-place').hidden = !state.log;
  element('show-log').hidden = isAlone || !state.log;
  const offer = isAlone ? null : state.offer;
  element('offer').hidden = !offer;
  if (!offer) return;
  element('offer-text').textContent = (offer.manual ? texts.offerManual : texts.offerReady).replace('{version}', offer.version);
  element('open-update').textContent = offer.manual ? texts.offerDownload : texts.offerInstall;
}

function render() {
  const texts = globalThis.launcherTexts[language];
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = texts[node.dataset.text];
  for (const section of document.querySelectorAll('[data-screen]')) section.hidden = section.dataset.screen !== state.name;
  element('language').textContent = texts.otherLanguage;
  element('language').lang = language === 'ar' ? 'en' : 'ar';
  renderError(texts);
  renderList('[data-places]', Object.entries(state.places ?? {}).map(([name, location]) => [texts.places[name], location]));
  renderComponent(texts);
  renderProblems(texts);
  document.querySelector('main').hidden = false;
}

function show(next) {
  const arrived = state?.name !== next.name;
  state = next;
  language ??= next.language;
  render();
  if (state.name !== 'setup') return;
  if (state.code) element(state.code === 'desktop_owner_name_short' ? 'username' : 'password').focus();
  else if (arrived) element('username').focus();
}

element('setup').addEventListener('submit', (event) => {
  event.preventDefault();
  act('create-owner', { username: element('username').value, password: element('password').value });
});
element('reveal').addEventListener('change', (event) => { element('password').type = event.target.checked ? 'text' : 'password'; });
element('language').addEventListener('click', () => {
  language = language === 'ar' ? 'en' : 'ar';
  render();
});
element('install-component').addEventListener('click', () => act('install-component'));
element('restore').addEventListener('click', () => act('restore-database'));
for (const name of ['retry', 'show-log', 'open-update']) element(name).addEventListener('click', () => act(name));

host.addEventListener('message', ({ data }) => { if (data?.type === 'screen') show(data.state); });
act('ready');
