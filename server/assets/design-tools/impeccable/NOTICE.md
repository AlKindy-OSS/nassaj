# NOTICE

This folder is a vendored copy of the Impeccable design skill, distributed with
Nassaj under the Apache License, Version 2.0 (see `LICENSE` in this folder).

- Source: https://github.com/pbakaus/impeccable
- Tag: `skill-v4.13.22` (commit 0e1a11e3f501388468b5d9949534f95a45dbb554)
- Files: the `.claude/skills/impeccable/` folder of the tag's release asset
  `universal.zip` (sha256 d63f7aa169d6f7f8840e5f503cc1bc63a4e9a993350e4e84638437f8f869c586),
  copied byte-exact except the files listed below. `LICENSE` is the tag's root `LICENSE`.
- Engine: the detector engine is not in this folder. It is the npm package
  `@impeccable/cli-linux-x64` or `@impeccable/cli-linux-arm64`, pinned to the exact
  version in `scripts/VERSION` (0.1.57), whose binaries match `scripts/engine-checksums.txt`.

## Modified by Nassaj

- `scripts/impeccable`: replaced. Upstream's launcher could download an engine. This one
  runs only the pinned engine from Nassaj's `node_modules`, offline, with a minimal env and
  an empty per-run `HOME`. It refuses the verbs that sign in, install, update or rewrite harness
  settings, every `hooks` verb except `hooks ignore-value` (which writes only the project's
  own `.impeccable/config.json`), and `doctor --fix`.
- `scripts/impeccable.cmd`: replaced by a stub. Nassaj does not run on Windows.
- `reference/routing.md`, `reference/doctor.md`, `reference/hooks.md`, `reference/new-work.md`,
  `reference/new-work-world.md`: one passage each that pointed at a package runner, a download
  or the network, reworded for the pinned offline copy.
- `NOTICE.md`: this file, added.

## Upstream NOTICE.md (verbatim, from the tag)

# Third-Party Notices

This project includes content derived from third-party work, used under the terms of its original license.

## Platform Design Skills

The `skill/reference/ios.md` and `skill/reference/android.md` platform reference files are distilled from ehmo's `platform-design-skills` (Apple Human Interface Guidelines and Material Design 3 rules), rewritten in Impeccable's voice.

**Original work:** https://github.com/ehmo/platform-design-skills
**Original license:** MIT
**Author:** ehmo

## Fonts in the browser extension

The browser extension ships three fonts under `extension/fonts/`, each with its licence text beside it.

**Albert Sans** (`albertsans.ttf`)
**Original work:** https://github.com/usted/Albert-Sans
**Original license:** SIL Open Font License 1.1 (`albertsans-OFL.txt`)
**Copyright:** 2021 The Albert Sans Project Authors

**Alumni Sans** (`alumnisans.ttf`)
**Original work:** https://github.com/googlefonts/alumni
**Original license:** SIL Open Font License 1.1 (`alumnisans-OFL.txt`)
**Copyright:** 2015 The Alumni Sans Project Authors

**JetBrains Mono** (`jetbrainsmono.ttf`)
**Original work:** https://github.com/JetBrains/JetBrainsMono
**Original license:** SIL Open Font License 1.1 (`jetbrainsmono-OFL.txt`)
**Copyright:** 2020 The JetBrains Mono Project Authors

## Consent rules in the browser extension

The browser extension's journeys answer cookie and consent banners with DuckDuckGo's autoconsent: its engine and rule set, unmodified, ship in `extension/walks/consent-rules.js` behind a small bridge of our own.

**Original work:** https://github.com/duckduckgo/autoconsent (its `dist/autoconsent.playwright.js` and `rules/compact-rules.json`, at the version named on the first line of `consent-rules.js`)
**Original license:** Mozilla Public License 2.0, https://mozilla.org/MPL/2.0/ (the whole of `consent-rules.js`, our bridge included; the rest of this repository is Apache-2.0)
**Copyright:** DuckDuckGo, Inc.
