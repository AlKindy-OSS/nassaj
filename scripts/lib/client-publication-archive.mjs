/** Shared immutable archive contract for development publication and full-update capsules. */
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_ASSET_MANIFEST, readClientPublicationFile, validateClientAssetManifest } from './client-publication-artifacts.mjs';
const MAX_ASSETS = 1024 ** 3;
export const CLIENT_PUBLICATION_RESERVE_BYTES = 16 * 1024 ** 3;

function mkdirReal(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(directory) !== directory || !fs.lstatSync(directory).isDirectory()) throw new Error('client_publication_parent_unsafe');
}

function syncDirectory(directory) {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

const ARCHIVE_GENERATIONS = '.nassaj-local-preview/client-assets/generations';
const HEX64 = /^[a-f0-9]{64}$/;

/** The (sha256, size) pairs a generation's manifest lists, or null when it is missing or not readable as one. */
function manifestAssets(generation) {
    let manifest;
    try {
        manifest = JSON.parse(readClientPublicationFile(path.join(generation, CLIENT_ASSET_MANIFEST), 16 * 1024 ** 2));
    } catch { return null; } // unreadable: the caller over-counts by lstat sizes (ADR-257 §4)
    if (!Array.isArray(manifest?.entries)) return null;
    const assets = manifest.entries.map((entry) => [`${entry?.sha256}:${entry?.size}`, entry?.size]);
    return manifest.entries.every((entry) => HEX64.test(entry?.sha256 ?? '') && Number.isSafeInteger(entry.size) && entry.size >= 0)
        ? assets : null;
}

/** Over-counting fallback: every non-directory below `target` by its lstat size, keyed by path so never deduplicated. */
function lstatAssets(target, key) {
    const assets = [], pending = [[target, key]];
    while (pending.length) {
        const [current, name] = pending.pop(), stat = fs.lstatSync(current);
        if (!stat.isDirectory()) { assets.push([`lstat:${name}`, stat.size]); continue; }
        for (const child of fs.readdirSync(current)) pending.push([path.join(current, child), `${name}/${child}`]);
    }
    return assets;
}

/** Unique retained asset bytes, read from manifests; no retained asset file is opened (ADR-257 §4, S3′). */
function retainedAssetBytes(archive) {
    if (!fs.existsSync(archive)) return 0;
    const unique = new Map();
    for (const entry of fs.readdirSync(archive)) {
        const generation = path.join(archive, entry);
        const listed = fs.lstatSync(generation).isDirectory() ? manifestAssets(generation) : null;
        for (const [key, size] of listed ?? lstatAssets(generation, entry)) unique.set(key, size);
    }
    return [...unique.values()].reduce((sum, value) => sum + value, 0);
}

/**
 * Account for retained generations, incoming assets and disk reserve without deleting any generation.
 * Resource accounting only: integrity is the static handler's, which hashes every asset it serves.
 * `options.statfs` replaces `fs.statfsSync` (tests).
 */
export function assertClientPublicationCapacity(root, incomingBytes = 0, options = {}) {
    const reserveBytes = options.reserveBytes ?? CLIENT_PUBLICATION_RESERVE_BYTES;
    if (!Number.isSafeInteger(reserveBytes) || reserveBytes < 2 * 1024 ** 3) throw new Error('client_publication_reserve_invalid');
    if (!Number.isSafeInteger(incomingBytes) || incomingBytes < 0 || incomingBytes > MAX_ASSETS) throw new Error('client_publication_capacity_exceeded');
    const bytes = retainedAssetBytes(path.join(root, ARCHIVE_GENERATIONS));
    const disk = (options.statfs ?? fs.statfsSync)(root);
    if (bytes + incomingBytes > MAX_ASSETS || disk.bavail * disk.bsize < reserveBytes + 3 * incomingBytes) throw new Error('client_publication_capacity_exceeded');
    return { uniqueAssetBytes: bytes, incomingBytes, reserveBytes };
}

/** Prepare a separate serving archive; sealed source generations are never appended to or stripped. */
export function prepareClientPublicationAssets(root, candidate, expected, verifyClosure, options = {}) {
    const verified = validateClientAssetManifest(candidate, expected, verifyClosure);
    const parent = path.join(root, ARCHIVE_GENERATIONS), destination = path.join(parent, verified.manifest.generationId);
    mkdirReal(parent);
    if (fs.existsSync(destination)) {
        validateClientAssetManifest(destination, expected, verifyClosure);
        return destination;
    }
    assertClientPublicationCapacity(root, verified.totalBytes, options);
    const staging = path.join(parent, `.${verified.manifest.generationId}-${process.pid}`);
    if (fs.existsSync(staging)) throw new Error('client_publication_asset_preparation_unresolved');
    fs.cpSync(candidate, staging, { recursive: true, dereference: false, errorOnExist: true, force: false });
    validateClientAssetManifest(staging, expected, verifyClosure);
    for (const entry of [...verified.entries, { path: 'CLIENT_ASSET_MANIFEST.json' }]) {
        const fd = fs.openSync(path.join(staging, entry.path), 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    syncDirectory(staging); fs.renameSync(staging, destination); syncDirectory(parent);
    return destination;
}
