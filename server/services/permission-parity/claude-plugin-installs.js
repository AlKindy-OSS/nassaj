/**
 * claude-plugin-installs — where Claude reads each enabled plugin from (ADR-275, T-2261),
 * measured on Claude Code 2.1.355: a plugin of a local marketplace runs from the marketplace
 * folder itself, whatever installed_plugins.json says or lacks; a downloaded one runs from its
 * installed copy, or from Claude's download cache when the registry does not list it; hooks written in the marketplace entry count for both. A plugin with neither
 * is skipped, as Claude skips it. What cannot be read, or lies outside the marketplace, throws:
 * a hook of the member's must never be lost in silence.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCAL_SOURCES = ['directory', 'file'];
/** Plugin sources Claude downloads; until it has, nothing of the plugin runs. */
const REMOTE_SOURCES = ['github', 'url', 'git', 'git-subdir', 'npm', 'pip'];
const MANIFEST = path.join('.claude-plugin', 'marketplace.json');

/** A marketplace, plugin or version name that is one plain folder name. */
const FOLDER_NAME = /^\w[\w.+-]*$/u;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Parsed JSON at `file`, undefined when absent; throws when unreadable or malformed. */
export function readJsonIfPresent(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(text);
}

const pluginsDir = (env) => path.join(env?.CLAUDE_CONFIG_DIR || path.join(env?.HOME || os.homedir(), '.claude'), 'plugins');

/** Whether `file` is `root` or under it. */
const staysIn = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);

/** One of the lists Claude keeps under `plugins/`, `{}` when there is no file; throws when it is not an object. */
function pluginList(env, name) {
  const list = readJsonIfPresent(path.join(pluginsDir(env), name));
  if (list === undefined) return {};
  if (!isObject(list)) throw new Error(`${name} is malformed`);
  return list;
}

/** The stat of `file`, or null when nothing is there; throws when that cannot be told. */
function statIfPresent(file) {
  try {
    return fs.statSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** The marketplace folder at `location` (a folder, or the manifest file inside one), or null when it is gone. */
function marketplaceFolder(location) {
  if (typeof location !== 'string') return null;
  if (!path.isAbsolute(location)) throw new Error('a marketplace folder is not a full path');
  const stat = statIfPresent(location);
  if (!stat) return null;
  if (stat.isDirectory()) return location;
  const dir = path.dirname(location);
  return path.basename(dir) === '.claude-plugin' ? path.dirname(dir) : dir;
}

/** Marketplace `name` as Claude knows it: its folder and whether that is its local source; null when it has none. */
function findMarketplace(name, sources, env) {
  const known = pluginList(env, 'known_marketplaces.json');
  const candidates = [];
  if (Object.hasOwn(known, name)) {
    if (!isObject(known[name])) throw new Error(`marketplace ${name} is recorded in an unknown form`);
    candidates.push({ at: known[name].installLocation, source: known[name].source });
  }
  for (const { status, settings } of sources) {
    const extra = status === 'ok' && isObject(settings?.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {};
    if (Object.hasOwn(extra, name)) {
      const source = extra[name]?.source;
      if (LOCAL_SOURCES.includes(source?.source)) candidates.push({ at: source.path, source });
    }
  }
  for (const { at, source } of candidates) {
    const folder = marketplaceFolder(at);
    if (folder) return { folder, local: LOCAL_SOURCES.includes(source?.source) };
  }
  return null;
}

/** The marketplace's own entry for a plugin, with the manifest it stands in; null when it lists none. */
function marketplaceEntry(folder, plugin) {
  const manifest = readJsonIfPresent(path.join(folder, MANIFEST));
  if (manifest === undefined) return null;
  if (!isObject(manifest) || !Array.isArray(manifest.plugins)) throw new Error('a marketplace manifest is malformed');
  const entry = manifest.plugins.find((each) => each?.name === plugin);
  return entry ? { entry, pluginRoot: manifest.metadata?.pluginRoot } : null;
}

/** The plugin's folder inside the marketplace, or null when it is gone or remote; throws when a local path leads outside. */
function folderInMarketplace(folder, { entry, pluginRoot }, id) {
  const { source } = entry;
  if (REMOTE_SOURCES.includes(source?.source)) return null;
  const bare = typeof source === 'string' && /^[\w-][\w.-]*$/u.test(source);
  const relative = bare && typeof pluginRoot === 'string' ? path.join(pluginRoot, source) : source;
  if (typeof relative !== 'string' || (!bare && !relative.startsWith('./')) || (bare && typeof pluginRoot !== 'string')) {
    throw new Error(`plugin ${id} is not a local folder of its marketplace`);
  }
  const target = path.resolve(folder, relative);
  if (!staysIn(path.resolve(folder), target)) throw new Error(`plugin ${id} leads out of its marketplace`);
  if (!statIfPresent(target)) return null;
  if (!staysIn(fs.realpathSync(folder), fs.realpathSync(target))) throw new Error(`plugin ${id} leads out of its marketplace`);
  return target;
}

/** The installed copies of a plugin that are on disk. */
function installedCopies(installed, id) {
  if (!Object.hasOwn(installed, id)) return [];
  if (!Array.isArray(installed[id])) throw new Error(`plugin ${id} is registered in an unknown form`);
  return installed[id].map((install) => install?.installPath)
    .filter((installPath) => typeof installPath === 'string' && statIfPresent(installPath) !== null);
}

/** The downloaded copies of a remote plugin the registry does not list: the version its entry names, else every one. */
function cachedCopies(env, marketplace, plugin, { version }) {
  const cache = path.join(pluginsDir(env), 'cache');
  const named = version === undefined ? [marketplace, plugin] : [marketplace, plugin, version];
  if (!named.every((name) => typeof name === 'string' && FOLDER_NAME.test(name))) {
    throw new Error(`plugin ${plugin}@${marketplace} has a name that is not a folder name`);
  }
  const folder = path.join(cache, ...named);
  if (!statIfPresent(folder)) return [];
  const copies = version === undefined ? fs.readdirSync(folder).map((name) => path.join(folder, name)) : [folder];
  const root = fs.realpathSync(cache);
  if (!copies.every((copy) => staysIn(root, fs.realpathSync(copy)))) throw new Error(`plugin ${plugin}@${marketplace} leads out of the cache`);
  return copies.filter((copy) => fs.statSync(copy).isDirectory());
}

/** The folders and entry hooks of one enabled plugin. */
function locatePlugin(id, installed, sources, env) {
  const at = id.lastIndexOf('@');
  const copies = installedCopies(installed, id);
  const [plugin, marketplace] = [id.slice(0, at), id.slice(at + 1)];
  const market = at > 0 ? findMarketplace(marketplace, sources, env) : null;
  const listed = market && marketplaceEntry(market.folder, plugin);
  let folders = copies;
  if (listed && (market.local || copies.length === 0)) {
    const own = folderInMarketplace(market.folder, listed, id);
    if (own) folders = [own];
    const unlisted = !Object.hasOwn(installed, id) || installed[id].length === 0;
    if (unlisted && REMOTE_SOURCES.includes(listed.entry.source?.source)) folders = cachedCopies(env, marketplace, plugin, listed.entry);
  }
  // A path here names a file the plugin folder is read for anyway; only written-out hooks are new.
  const entryHooks = isObject(listed?.entry.hooks) ? [listed.entry.hooks] : [];
  return folders.map((installPath) => ({ id, installPath, entryHooks }));
}

/**
 * Where every plugin in `ids` is read from.
 * @param {Iterable<string>} ids `plugin@marketplace`
 * @param {Array<{ status: string, settings?: any }>} sources Claude's loaded settings
 * @param {NodeJS.ProcessEnv} env
 * @returns {Array<{ id: string, installPath: string, entryHooks: object[] }>}
 */
export function locatePlugins(ids, sources, env) {
  const registry = pluginList(env, 'installed_plugins.json');
  const installed = registry.plugins ?? {};
  if (!isObject(installed)) throw new Error('installed_plugins.json is malformed');
  return [...ids].flatMap((id) => locatePlugin(id, installed, sources, env));
}
