'use strict';

const VERSION_LIMITS = [Infinity, Infinity, 64, 999];

/** ADR-276 D6: `A.B.C.D` becomes `A.B.(C*1000+D)`, which Windows and the updater can order. */
function desktopVersion(version) {
  const parts = /^\d+(\.\d+){3}$/.test(version) ? version.split('.').map(Number) : [];
  if (!parts.length || parts.some((part, index) => part > VERSION_LIMITS[index])) {
    throw new Error(`The version ${version} has no Windows form`);
  }
  const [major, minor, patch, build] = parts;
  return `${major}.${minor}.${patch * 1000 + build}`;
}

module.exports = { desktopVersion };
