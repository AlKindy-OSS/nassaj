'use strict';

/** Electron entry of the Windows desktop edition (ADR-276 D1): windows only, the logic is in launcher.cjs. */
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { BrowserWindow, Menu, app, ipcMain, net, session, shell } = require('electron');

const { installComponents, missingComponents } = require('./component.cjs');
const { logPath, packagedRuntime, startHost } = require('./host.cjs');
const { createLauncher } = require('./launcher.cjs');
const { APP_BACKGROUND, SECURE_PREFERENCES, denyPermissions, guardNavigation } = require('./window-security.cjs');

const SCREEN_FILE = path.join(__dirname, 'screen', 'index.html');
const SCREEN_URL = pathToFileURL(SCREEN_FILE).href;

let origin = null;
let screenWindow = null;
let appWindow = null;
let currentScreen = null;
let stopped = false;

/** An installed copy runs only what it shipped; a source checkout may name its own server for tests. */
function selectRuntime() {
  const override = app.isPackaged ? null : process.env.NASSAJ_DESKTOP_RUNTIME;
  return override ? JSON.parse(override) : packagedRuntime(process.resourcesPath);
}

function createWindow(options, webPreferences = {}) {
  const window = new BrowserWindow({
    show: false, title: 'Nassaj', backgroundColor: APP_BACKGROUND, ...options,
    webPreferences: { ...webPreferences, ...SECURE_PREFERENCES },
  });
  window.once('ready-to-show', () => window.show());
  return window;
}

function openScreenWindow() {
  screenWindow = createWindow({ width: 620, height: 820, minWidth: 400, minHeight: 480 },
    { preload: path.join(__dirname, 'screen', 'preload.cjs') });
  screenWindow.once('closed', () => { screenWindow = null; });
  void screenWindow.loadFile(SCREEN_FILE);
}

/** Open the next window before closing the others: the application ends with its last window. */
function showScreen(screen) {
  currentScreen = screen;
  origin = null;
  if (screenWindow) screenWindow.webContents.send('launcher:screen', screenState());
  else openScreenWindow();
  for (const window of BrowserWindow.getAllWindows()) if (window !== screenWindow) window.destroy();
}

function openApp(localOrigin) {
  origin = localOrigin;
  appWindow = createWindow({ width: 1280, height: 820, minWidth: 400, minHeight: 480 });
  appWindow.once('closed', () => { appWindow = null; });
  void appWindow.loadURL(origin);
  screenWindow?.destroy();
}

function screenState() {
  const userData = app.getPath('userData');
  const { cwd } = selectRuntime();
  const file = (...parts) => pathToFileURL(path.join(cwd, ...parts)).href;
  return {
    ...currentScreen,
    component: missingComponents(cwd).map(({ name, version, tarballUrl }) => ({ package: `${name} ${version}`, from: new URL(tarballUrl).host })),
    language: app.getLocale().startsWith('ar') ? 'ar' : 'en',
    log: logPath(userData),
    logo: file('dist', 'nassaj-logo-on-dark.svg'),
    fonts: file('node_modules', '@fontsource', 'ibm-plex-sans-arabic', 'files'),
    places: {
      application: userData,
      claude: path.join(os.homedir(), '.claude'),
      members: path.join(os.homedir(), '.nassaj-users'),
      tools: path.join(os.homedir(), '.local', 'share', 'nassaj'),
      key: path.join(os.homedir(), '.nassaj-provider-secrets.key'),
    },
  };
}

/** Only the launcher page itself may call these, never a page of the application. */
function handleScreenActions(launcher) {
  const actions = {
    state: screenState,
    'install-component': () => launcher.installComponent(),
    'create-owner': (owner) => launcher.createOwner({ username: owner?.username, password: owner?.password }),
    'restore-database': () => launcher.restoreDatabase(),
    retry: () => launcher.retry(),
    'show-log': () => shell.showItemInFolder(logPath(app.getPath('userData'))),
  };
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(`launcher:${name}`, (event, value) => {
      if (event.sender !== screenWindow?.webContents || event.senderFrame?.url !== SCREEN_URL) throw new Error('launcher_sender_refused');
      return action(value);
    });
  }
}

function focusWindow() {
  const window = appWindow ?? screenWindow;
  if (window?.isMinimized()) window.restore();
  window?.focus();
}

async function run() {
  const launcher = createLauncher({
    startHost: async (options) => startHost({ ...options, runtime: selectRuntime(), userData: app.getPath('userData') }),
    componentMissing: () => missingComponents(selectRuntime().cwd).length > 0,
    installComponent: ({ signal }) => installComponents(selectRuntime().cwd, { fetch: net.fetch, signal }),
    showScreen, openApp,
  });
  app.on('second-instance', focusWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', (event) => {
    if (stopped) return;
    event.preventDefault();
    // Electron drops a quit requested while it still handles this one, so the second waits a turn.
    void launcher.stop().finally(() => setImmediate(() => {
      stopped = true;
      app.quit();
    }));
  });
  guardNavigation({ app, shell, getOrigin: () => origin });
  await app.whenReady();
  Menu.setApplicationMenu(null);
  denyPermissions({ session: session.defaultSession, getOrigin: () => origin });
  handleScreenActions(launcher);
  await launcher.start();
}

if (app.requestSingleInstanceLock()) void run();
else app.quit();
