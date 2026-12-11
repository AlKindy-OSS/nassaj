#!/usr/bin/env node
/**
 * Release fast check (T-2179): exits 1 when the vendored design skill holds a non-regular file,
 * package runner, a floating tag or a downloader, or lacks LICENSE / NOTICE.md.
 * Usage: node scripts/design-skill-tree-check.mjs [repo-root]
 */
import fs from 'node:fs';
import path from 'node:path';

import { DESIGN_SKILL_REL, listNonRegularFiles, scanDesignSkillTree } from './lib/design-skill-tree.mjs';

const dir = path.join(path.resolve(process.argv[2] ?? '.'), DESIGN_SKILL_REL);
const missing = ['SKILL.md', 'LICENSE', 'NOTICE.md'].filter((name) => !fs.existsSync(path.join(dir, name)));
const hits = fs.existsSync(dir) ? scanDesignSkillTree(dir) : [];
const irregular = fs.existsSync(dir) ? listNonRegularFiles(dir) : [];
for (const name of missing) process.stderr.write(`design skill: missing ${name}\n`);
for (const file of irregular) process.stderr.write(`design skill: ${file} is not a regular file\n`);
for (const { file, token } of hits) process.stderr.write(`design skill: ${file} contains ${token}\n`);
if (missing.length || hits.length || irregular.length) process.exit(1);
process.stdout.write(`design skill tree clean: ${DESIGN_SKILL_REL}\n`);
