/**
 * The Node packages of the Windows runtime (ADR-276 D4): what the compiled server imports, and what
 * those packages need according to the lock file. No list is kept by hand.
 */
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { build } from 'esbuild';

import { platformMatches } from '../scripts/lib/release-generation/production-closure.mjs';

/** The compiled server; its `scripts` and update bundle stand beside it, and what the server needs of them is followed. */
export const SERVER_CODE = ['dist-server/server', 'dist-server/shared'];
/** A development package for licence reasons: without it images are stored without downscaling. */
export const NOT_SHIPPED = 'sharp';
/** The only packages that the staged folder may lack: that one, and the component that the launcher fetches. */
export const ABSENT_BY_NAME = [NOT_SHIPPED, '@anthropic-ai/claude-agent-sdk'];
const CODE = /\.[cm]?js$/;
/** Forms that esbuild leaves alone: a `require` made by `createRequire`, and a lookup without a load. */
const LOOKUP = /\b(?:require|require\.resolve|import\.meta\.resolve)\(\s*(['"])([^'"\n]+)\1\s*\)/g;
const ALONE = 'nassaj-alone-';
const INSIDE_ALONE = new RegExp(`^.*${ALONE}[^/]+/runtime/`);
const EVERY_FILE = 'every-file.js';
const NEVER_RUN = /\.(pdb|map|d\.[cm]?ts)$/i;
/** Only the compiler reads these; the compiled modules lie in `build` and `prebuilds`. */
const C_SOURCES = /^node_modules\/(better-sqlite3|node-pty)\/(deps|src|third_party)\//;
const LICENCE = /(^|\/)(licen[cs]e|copying|notice)[^/]*$/i;

const isPackage = (specifier) => !/^(\.{0,2}\/|node:|#)/.test(specifier) && !builtinModules.includes(specifier);

/** `@scope/name/file.js` and `name/file.js` without the file. */
const packageOf = (specifier) => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

/** The files below `folders` of `runtime` that match, as forward-slash paths. */
function filesOf(runtime, folders, wanted) {
  return folders.flatMap((folder) => fs.readdirSync(path.join(runtime, folder), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && wanted.test(entry.name))
    .map((entry) => path.relative(runtime, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/')).sort();
}

/** The packages that a file looks up without an import that esbuild reads. */
function lookups(runtime, file) {
  const source = fs.readFileSync(path.join(runtime, file), 'utf8');
  return [...source.matchAll(LOOKUP)].map(([, , specifier]) => specifier).filter(isPackage);
}

/** One program that loads every given file, so that shared code is read once. */
function bundle(runtime, files, options) {
  const contents = files.map((file) => `import ${JSON.stringify(`./${file}`)};`).join('\n');
  return build({
    stdin: { contents, resolveDir: runtime, sourcefile: EVERY_FILE }, absWorkingDir: runtime,
    bundle: true, write: false, metafile: true, platform: 'node', format: 'esm', treeShaking: true,
    logLevel: 'silent', logLimit: 0, loader: { '.node': 'empty' }, ...options,
  });
}

/** Every package that the code below `folders` and its own imports name, each with one file that does. */
export async function importedPackages(runtime, folders) {
  const { metafile } = await bundle(runtime, filesOf(runtime, folders, CODE), { packages: 'external' });
  const found = new Map();
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    if (file === EVERY_FILE) continue;
    const loaded = imports.filter((item) => item.external && isPackage(item.path)).map((item) => item.path);
    for (const specifier of [...loaded, ...lookups(runtime, file)]) found.set(packageOf(specifier), file);
  }
  return found;
}

/** The lock entry that a package at `from` gets for `name`: the nearest `node_modules` above it. */
function resolveInLock(packages, from, name) {
  for (let folder = from; ; folder = folder.slice(0, Math.max(folder.lastIndexOf('/node_modules/'), 0))) {
    const candidate = `${folder ? `${folder}/` : ''}node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!folder) return null;
  }
}

function needsOf({ dependencies = {}, optionalDependencies = {}, peerDependencies = {}, peerDependenciesMeta = {} }) {
  const optional = new Set(Object.keys(optionalDependencies));
  const required = [...Object.keys(dependencies), ...Object.keys(peerDependencies).filter((name) => !peerDependenciesMeta[name]?.optional)];
  return [...new Set([...required, ...optional])].map((name) => ({ name, required: !optional.has(name) }));
}

/**
 * The lock paths of `names` and of everything they need on `platform`. An excluded package is followed
 * but not named: the launcher fetches it later, and then it needs its own packages here.
 */
export function runtimePackages({ packages }, names, { isExcluded, platform }) {
  const seen = new Set();
  const visit = (from, { name, required }) => {
    const found = resolveInLock(packages, from, name);
    const fits = found && platformMatches(packages[found], platform);
    if (!fits && required) throw new Error(`${name}, needed by ${from || 'the server'}, is not in the lock file for this platform`);
    if (!fits || seen.has(found)) return;
    seen.add(found);
    for (const need of needsOf(packages[found])) visit(found, need);
  };
  for (const name of names) {
    if (packages[`node_modules/${name}`]?.dev) throw new Error(`${name} is a development package, but the server imports it`);
    visit('', { name, required: true });
  }
  return [...seen].filter((entry) => !isExcluded(entry.slice(entry.lastIndexOf('node_modules/') + 'node_modules/'.length))).sort();
}

/** The given lock paths that have no package on the disk. */
export function missingPackages(runtime, paths) {
  return paths.filter((entry) => !fs.existsSync(path.join(runtime, entry, 'package.json')));
}

/** The imports that esbuild could not follow; any other error is ours. */
function unresolved({ errors }) {
  return errors.map(({ text, location }) => {
    const specifier = /^Could not resolve "(.+)"/.exec(text)?.[1];
    if (!specifier) throw new Error(`${text} (${location?.file})`);
    // The place is named relative to the folder that `withoutParents` made.
    return [specifier, location.file.replace(INSIDE_ALONE, '')];
  });
}

/**
 * Follow every import of the code below `folders`, through the packages to the last file, and name what
 * is not inside `runtime`. A package may try an optional one and go on without it; our own code may do
 * so only with the `allowed` ones.
 */
export async function missingImports(runtime, folders, { allowed = [] } = {}) {
  const describe = ([specifier, file]) => `${specifier} (${file})`;
  const result = await withoutParents(runtime, (alone) => (
    bundle(alone, filesOf(runtime, folders, CODE), { external: allowed, preserveSymlinks: true })
  )).catch((error) => error);
  if (!result.errors) throw result;
  if (result.errors.length) return [...new Set(unresolved(result).map(describe))].sort();
  return [...await importedPackages(runtime, folders)]
    .filter(([name]) => !allowed.includes(name) && !fs.existsSync(path.join(runtime, 'node_modules', name))).map(describe).sort();
}

/** Show `runtime` to `work` under a name with no `node_modules` above it: those of a repository would hide what is missing. */
async function withoutParents(runtime, work) {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), ALONE));
  try {
    fs.symlinkSync(path.resolve(runtime), path.join(folder, 'runtime'), 'junction');
    return await work(path.join(folder, 'runtime'));
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** The `names` that stand as a whole text, alone or before a path, in the code or data below `folders`. */
export function namedPackages(runtime, folders, names) {
  const found = new Map();
  const escaped = names.map((name) => name.replace(/[.\\^$*+?()[\]{}|]/g, '\\$&'));
  const text = new RegExp(`(['"\`])(${escaped.join('|')})(/[^'"\`\\s]*)?\\1`, 'g');
  for (const file of filesOf(runtime, folders, /\.([cm]?js|json)$/)) {
    for (const [, , name] of fs.readFileSync(path.join(runtime, file), 'utf8').matchAll(text)) {
      if (!found.get(name)?.includes(file)) found.set(name, [...found.get(name) ?? [], file]);
    }
  }
  return found;
}

/** Remove every package but `paths`, and from those the files that never run. Licences stay. */
export function keepPackages(runtime, paths) {
  const wanted = new Set(paths);
  const root = path.join(runtime, 'node_modules');
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.relative(runtime, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/');
    const [owner] = /^.*node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(file) ?? [];
    const needed = wanted.has(owner) && !NEVER_RUN.test(file) && (!C_SOURCES.test(file) || LICENCE.test(file));
    if (!needed) fs.rmSync(path.join(runtime, file));
  }
  removeEmptyFolders(root);
}

/** Remove the folders below `folder` that hold no file. */
function removeEmptyFolders(folder) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(folder, entry.name);
    removeEmptyFolders(child);
    if (!fs.readdirSync(child).length) fs.rmdirSync(child);
  }
}
