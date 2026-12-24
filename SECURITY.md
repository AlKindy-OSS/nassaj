# Security policy

## Supported versions

Only the [latest release](https://github.com/AlKindy-OSS/nassaj/releases/latest) receives security fixes.
Update to it before reporting, and check whether the problem is still there.

## Reporting a vulnerability

Use GitHub's private reporting:
[report a vulnerability](https://github.com/AlKindy-OSS/nassaj/security/advisories/new). You need a GitHub
account. The report is visible only to you and the maintainers.

Do not open a public issue, pull request or discussion about it.

Please include:

- the Nassaj version, from **Settings → About**;
- what an attacker can do, and what access they need first (none, a member account, an admin account);
- the steps to reproduce it, or a small example;
- relevant settings, such as a reverse proxy, single sign-on or `NASSAJ_SECURITY_POSTURE`.

Test only on a server you own. Remove passwords, keys, tokens and other people's data from the report.

## What to know first

Agents run commands and read files under the account that runs Nassaj. A member who can run an agent can
therefore reach what that account can reach. This is how Nassaj works, not a vulnerability by itself.
Getting access without an account, or going beyond your role through a Nassaj screen or API, is one.

If the problem is in an agent program such as Claude Code or Codex, report it to its vendor.
