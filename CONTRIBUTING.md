# Contributing to Nassaj

Bug reports, fixes, translations and documentation improvements are welcome. By taking part you agree to
follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- Search the [issues](https://github.com/AlKindy-OSS/nassaj/issues) and
  [pull requests](https://github.com/AlKindy-OSS/nassaj/pulls) first.
- For a new feature or a large change, open an issue and agree on the approach before writing code.
- Never report a vulnerability in an issue or pull request. Follow [SECURITY.md](SECURITY.md).

## How a pull request is taken in

Development happens in a private repository. This public repository is an export of it: each commit on
`main` is one release. A pull request here is therefore not merged with the GitHub button.

1. Open the pull request against `main`.
2. Maintainers review it here, and may ask for changes.
3. If it is accepted, a maintainer applies the change in the private repository.
4. The change ships in the next release and appears here as part of that release's commit.

Your own commits will not appear in the public history, because each release is a single commit.

## Set up a development copy

You need Git and Node.js 22 or 24. Fork the repository, then:

```bash
git clone https://github.com/<your-username>/nassaj.git
cd nassaj
npm install --include=dev
cp .env.example .env
chmod 600 .env
npm run dev
```

Set `HOST=127.0.0.1` in `.env` to keep the development server on your own machine. If you already run
Nassaj under the same user account, also set a different `DATABASE_PATH` and `SERVER_PORT`.

Open `http://localhost:5173`. On the first start the terminal prints a user name and a one-time
password for the owner account. Reloading is automatic for the interface; restart the command after a
server change. You need an installed and signed-in agent only to run sessions.

`npm run build` is not part of development. It stops with `node_update_button_required`, because
installed copies are updated from inside the app. Use `npm run dev`.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Starts the server and the interface for development |
| `npm run doctor` | Checks your setup without changing anything |
| `npm run typecheck` | Checks types in the interface and the server |
| `npm run test:src` | Runs the interface unit tests that need no browser environment |
| `npm run test:client -- <file>` | Runs one interface component test |
| `npm run test:server -- <file>` | Runs one server test |
| `npx eslint <file>` | Checks the style of one file |

Before opening a pull request, run `npm run typecheck`, `npm run test:src`, and the tests for the files
you changed. The first two also run on every pull request, on Node.js 22 and 24.

Two commands do not pass in a public copy, even without your changes:

- `npm run lint` reports errors for files that are not in the public repository. Check the files you
  changed with `npx eslint` instead.
- `npm run test:server` without a file name runs tests that depend on the maintainers' environment.

## Project structure

| Path | Contents |
|---|---|
| `src/` | Web interface: React, Vite and Tailwind CSS |
| `src/i18n/locales/` | Interface translations |
| `server/` | Express server, WebSocket and SQLite database |
| `shared/` | Code used by both the interface and the server |
| `docs/team-wiki/` | User guide, shown inside the app |
| `scripts/` | Build, update and maintenance tools |
| `desktop/` | Source of the Windows desktop edition |

## Making a change

- Keep each pull request to one topic.
- Add or update a test for a fix or a feature.
- Put interface text in the translation files, in both Arabic and English.
- Check interface changes in both right-to-left and left-to-right, and attach a screenshot.
- Do not include secrets, personal data or private addresses in code, tests or screenshots.

## Commit messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org/), and a Git hook checks them:

```text
<type>(optional scope): <description>
```

For example, `fix(editor): keep the cursor position after saving`. Common types are `feat`, `fix`, `perf`,
`refactor`, `docs`, `style`, `test`, `build`, `ci` and `chore`. Keep every line within 100 characters.

You do not need to change the version, `CHANGELOG.md` or the release notes; maintainers do that.

## Versioning and releases

Versions have four numbers. A large set of changes raises the second (`2.3.0.0` to `2.4.0.0`), a small
feature the third, and a fix the fourth. The numbers after the raised one return to zero.

For maintainers:
Before building the release, update `CHANGELOG.md` and `docs/team-wiki/00-updates.md`.
Head the wiki entry with the exact four-part release number.
Version preparation fails closed if that wiki entry is missing.

## Licence

By contributing, you agree that your contribution is licensed under [AGPL-3.0-or-later](LICENSE),
including the additional terms under section 7 in that file.
