# Who pays? Live billing probe for multiple credentials (ADR-273 P0, T-2260)

**Status: not run with real accounts.** Only its rehearsal (fake CLIs, fake vendor) has run.

The owner runs it with two real accounts, A and B. Member A takes one real turn per harness on each
credential they may choose, through Nassaj's own admission and environment builders. Each account's
usage meter is read before and after, so the output names the account that paid.

## Before you start

- [ ] Two accounts per harness you test, **A** and **B**. Use them nowhere else during the run: a
      turn elsewhere moves a meter and fails the row.
- [ ] `claude` and `codex` on the `PATH`; about 15 minutes.
- [ ] It spends a little of both plans: normally one turn per row, up to `--max-turns` if the
      meter has not moved yet.

## Run

```bash
bash <repo root>/scripts/probes/multi-credential-billing/run.sh
```

It works from any folder and any terminal, the terminals tab of Nassaj included. It tests `claude`
and `codex` and ends with the verdict in Arabic. For Codex, device-code login must be allowed in the
ChatGPT account's security settings.

It asks for each login in turn. Use a private browser window, so B's login does not reuse A's
session. Add `glm`, `kimi` or `deepseek` to `--harness` to test keys; they are pasted at a hidden
prompt. Other flags: `--harness claude,codex`, `--max-turns 5`, `--refreshes 2`, `--settle 15` (seconds before a meter read).

## Reading the result

| Row | Proves |
|---|---|
| `own login`, `shared by B` | the choice made in the chat is the account that pays |
| `B's token, A's identity removed` | §9 step 4: an extra Claude subscription can run in A's derived dir and bill B, and A's login file does not change |
| `B's token, A's identity kept (M2)` | §9 step 5: whether a leftover `oauthAccount` changes who pays |
| `both logins after renewal N` | §9 step 7: both logins survive renewal while used together |

- `PASS`: exactly the expected account's meter moved.
- `FAIL`: another account paid, both meters moved, or the turn failed. For the two `B's token` rows
  and the renewal rows this stops P4 only.
- `UNPROVEN`: the turn worked and no meter moved. Meters show whole percents; use a larger
  `--max-turns` or accounts on smaller plans.
- Key harnesses run as an engine under Claude, which takes the member's own keys only, so A holds
  both keys (`first key`, `second key`). They have no per-key meter: `PASS` means that key was sent
  and accepted. Confirm the charge on the vendor's usage page.

## Safety

The probe drops every inherited variable except a short list, then makes `HOME` and the database in
a new `/var/tmp/nassaj-billing-probe-*` directory. It never opens a real home or the database Nassaj uses.
It prints no token, key, email or model answer; accounts appear as A and B with an 8-character
fingerprint. On finish, error, Ctrl+C or a closed terminal it logs all accounts out, names any logout
that failed, and deletes the directory. In Nassaj's terminal `claude` is a launcher that runs in the
member's real config dir; the probe calls the real CLI instead. After a hard kill (SIGKILL), delete that directory by hand and end the sessions on the vendor's site.

## Not covered

- §9 step 1: run `scripts/probes/claude-refresh-interop` with `--cli` set to the installed version.
- §9 step 6 (a key in project settings): the refusal is tested in `credentials.delivery.test.ts`;
  which credential the CLI would send with the check bypassed is not measured.
- OpenCode and agy: they offer no choice of credential.

Rehearsal: `node --test scripts/probes/multi-credential-billing/run-probe.test.mjs`
