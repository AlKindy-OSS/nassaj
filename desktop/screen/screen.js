'use strict';

const launcher = window.nassajLauncher;
const element = (id) => document.getElementById(id);
let language = null;
let state = null;

/** The application's own interface font, from the files it ships. */
async function loadFonts(folder) {
  const faces = ['arabic', 'latin'].flatMap((script) => ['400', '600'].map((weight) => new FontFace(
    'IBM Plex Sans Arabic', `url("${folder}/ibm-plex-sans-arabic-${script}-${weight}-normal.woff2")`,
    { weight, unicodeRange: script === 'latin' ? 'U+0000-024F, U+2000-206F' : 'U+0600-06FF, U+FB50-FEFF' },
  )));
  for (const face of faces) document.fonts.add(face);
  await Promise.allSettled(faces.map((face) => face.load()));
}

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
  renderList('[data-component]', state.component.flatMap((item) => [[texts.componentPackage, item.package], [texts.componentFrom, item.from]]));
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

function render() {
  const texts = globalThis.launcherTexts[language];
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = texts[node.dataset.text];
  for (const section of document.querySelectorAll('[data-screen]')) section.hidden = section.dataset.screen !== state.name;
  element('language').textContent = texts.otherLanguage;
  element('language').lang = language === 'ar' ? 'en' : 'ar';
  element('log').textContent = state.log;
  element('reason').textContent = texts.reasons[state.code] ?? texts.reasons.other;
  renderList('[data-places]', Object.entries(state.places).map(([name, location]) => [texts.places[name], location]));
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
  void launcher.createOwner({ username: element('username').value, password: element('password').value });
});
element('reveal').addEventListener('change', (event) => { element('password').type = event.target.checked ? 'text' : 'password'; });
element('language').addEventListener('click', () => {
  language = language === 'ar' ? 'en' : 'ar';
  render();
});
element('install-component').addEventListener('click', () => void launcher.installComponent());
element('restore').addEventListener('click', () => void launcher.restoreDatabase());
element('retry').addEventListener('click', () => void launcher.retry());
element('show-log').addEventListener('click', () => void launcher.showLog());

launcher.onScreen(show);
void launcher.state().then(async (first) => {
  element('logo').src = first.logo;
  await loadFonts(first.fonts);
  // A newer page may have arrived while the fonts loaded.
  if (!state) show(first);
});
