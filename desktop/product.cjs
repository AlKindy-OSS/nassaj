'use strict';

const path = require('node:path');

// What Windows, the installer and the launcher must name the same way.

/** Groups the windows and the shortcuts under one taskbar button; changing it orphans installed copies. */
const APP_ID = 'tech.alkindy.nassaj';

/** Where installed copies look for a newer version: the releases below this address. */
const UPDATE_ADDRESS = 'https://github.com/AlKindy-OSS/nassaj';
/** The updater and the download page look for this name (ADR-276 D8), so a test build has it too. */
const INSTALLER_NAME = 'Nassaj-Setup-x64.exe';
/**
 * What the file properties of the installer say (its copyright line, kept as plain UTF-16). The release takes only an
 * installer that says it is the published build, so one that opens a debugging port can never be published.
 */
const BUILD_MARK = {
  user: 'Copyright (c) Nassaj Contributors. Published build.',
  test: 'Copyright (c) Nassaj Contributors. TEST BUILD with an open debugging port, never publish it.',
};
/** Published beside the installer: its version, size and SHA-512. */
const FEED_FILE = 'nassaj-windows.json';
/** The largest installer that a launcher downloads. */
const DOWNLOAD_LIMIT = 200_000_000;
/** Beside Nassaj.exe only in an installed copy; the name comes from electron-builder. */
const UNINSTALLER_NAME = 'Uninstall Nassaj.exe';
/** In the data folder: the user opened Nassaj during an update, so installer.nsh opens it afterwards. */
const OPEN_AFTER_UPDATE = 'open-after-update';
/**
 * Below %LOCALAPPDATA%: where the launcher keeps downloaded installers and electron-builder a copy of the last
 * one. It derives this name from the package name; the uninstaller removes the folder.
 */
const UPDATER_CACHE = 'nassaj-desktop-updater';

/**
 * Every place outside the installation folder where data of the user stays, for the first page, the
 * uninstall text of installer.nsh and the tests. `roaming` and `local` are %APPDATA% and %LOCALAPPDATA%.
 */
const dataPlaces = ({ home, roaming, local }) => ({
  application: path.join(roaming, 'Nassaj'),
  browser: path.join(local, 'Nassaj'),
  claude: path.join(home, '.claude'),
  members: path.join(home, '.nassaj-users'),
  tools: path.join(home, '.local', 'share', 'nassaj'),
  key: path.join(home, '.nassaj-provider-secrets.key'),
});

module.exports = {
  APP_ID, BUILD_MARK, DOWNLOAD_LIMIT, FEED_FILE, INSTALLER_NAME, OPEN_AFTER_UPDATE, UNINSTALLER_NAME, UPDATE_ADDRESS, UPDATER_CACHE, dataPlaces,
};
