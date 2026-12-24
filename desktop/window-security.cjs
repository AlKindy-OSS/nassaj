'use strict';

/** Window rules of ADR-276 D1, on the model of the Electron security checklist. */
const { isLocalTarget } = require('./host.cjs');

const SECURE_PREFERENCES = Object.freeze({
  contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false,
});
const APP_BACKGROUND = '#0f1729'; // The alkindy `--background`, so no white flash before the first paint.

/** Only web pages reach the system browser; `file:` or a Windows settings link never does. */
function openInBrowser(shell, url) {
  if (URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol)) void shell.openExternal(url);
}

/** Bind every page, present and future, to `getOrigin()`; without an origin nothing may navigate. */
function guardNavigation({ app, shell, getOrigin }) {
  const isLocal = (url) => Boolean(getOrigin()) && isLocalTarget(getOrigin(), url);
  app.on('web-contents-created', (_created, contents) => {
    const refuseForeign = (event) => {
      if (isLocal(event.url)) return;
      event.preventDefault();
      openInBrowser(shell, event.url);
    };
    contents.on('will-navigate', refuseForeign);
    contents.on('will-redirect', (event) => { if (event.isMainFrame) refuseForeign(event); });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      // The app writes its own document into a blank window (editor preview); it stays bound to these rules.
      if (isLocal(url) || (getOrigin() && url === 'about:blank')) {
        return { action: 'allow', overrideBrowserWindowOptions: { backgroundColor: APP_BACKGROUND, webPreferences: SECURE_PREFERENCES } };
      }
      openInBrowser(shell, url);
      return { action: 'deny' };
    });
  });
}

/** Deny every permission except writing copied text from the application itself. */
function denyPermissions({ session, getOrigin }) {
  const allowed = (permission, url) => permission === 'clipboard-sanitized-write'
    && Boolean(getOrigin()) && isLocalTarget(getOrigin(), url);
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(allowed(permission, details.requestingUrl));
  });
  session.setPermissionCheckHandler((_contents, permission, requestingOrigin) => allowed(permission, requestingOrigin));
}

module.exports = { APP_BACKGROUND, SECURE_PREFERENCES, denyPermissions, guardNavigation };
