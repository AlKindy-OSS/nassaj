# Claude refresh-lock interop probe (B-1915, ADR-248 Decision 3)

A live probe. It runs the real Claude CLI binary and Nassaj's refresher
(`server/modules/providers/services/claude-credential-refresher.ts`) at the same time on
one throwaway `CLAUDE_CONFIG_DIR`, against a stub token endpoint. It proves, for one
CLI version, the condition ADR-248 sets on `claude-refresh-lock-proven-versions.json`:
"interop is proven per CLI version by a live probe against a stub token endpoint".

It uses no real token, account or network endpoint.

## Run

From the repo root:

```bash
node_modules/.bin/tsx --tsconfig server/tsconfig.json \
  scripts/probes/claude-refresh-interop/run-probe.ts --cli 2.1.325 --n 20
```

Flags:

- `--cli <x.y.z>`: the version under `~/.local/share/claude/versions/`.
- `--scenarios solo,a,a2,b,c,d1,d2`: which scenarios to run.
- `--n 20`: how many times scenario c runs.
- `--keep`: keep the sandbox.

The probe prints one JSON line per scenario run and then a summary. It exits 0 only
when every scenario passes. A full run takes about 4 minutes. Scenarios d1 and d2 each
wait 62 s for a lock to go stale.

## How it is wired

- **Sandbox.** The probe makes `/var/tmp/nassaj-refresh-probe-*` and removes it at the
  end. Each run gets its own `cfg/` (the `CLAUDE_CONFIG_DIR`), `home/` (`HOME`) and
  `work/` (cwd). Using a separate cwd means no orphan session is created in the project.
  The probe's database is a fresh SQLite file inside the sandbox.
- **Credential.** A fake `claudeAiOauth` record that expires in 4 minutes. The CLI
  refreshes when less than 5 minutes are left.
- **Routing.** The CLI gets `HTTPS_PROXY` plus `NODE_EXTRA_CA_CERTS`, both documented in
  the Claude Code network-config docs. `CLAUDE_CODE_CUSTOM_OAUTH_URL` cannot be used
  because it is allowlisted. The proxy is `stub-proxy.mjs`. It terminates TLS for
  `platform.claude.com` and `api.anthropic.com` with a throwaway CA. It answers 403 to
  every other host and never forwards anything. The CLI's debug log confirms the CA
  loaded: `CA certs: Appended extra certificates from NODE_EXTRA_CA_CERTS`.
- **Token endpoint.** `POST /v1/oauth/token` implements refresh-token rotation. Each
  refresh token works once. A reused or unknown token gets `400 invalid_grant`. A request
  whose client died before the answer is not rotated. Nassaj's `exchange` posts to the
  same book over plain HTTP at `/nassaj/token`.
- **Inference.** `api.anthropic.com/v1/messages` answers 400, so `claude -p` exits right
  after it refreshes. The bearer the CLI sent is recorded, which shows the token it ended
  up using.
- **The CLI.** It runs as `-p 'say ok' --max-turns 1 --debug-file …` with a clean
  environment: PATH, HOME, CLAUDE_CONFIG_DIR, the proxy and CA, and the telemetry-off
  flags. Managed hooks resolve under the sandbox `HOME` and fail harmlessly.
- **No version gate (ADR-269 G3).** The refresher's capability probe reads the binary
  under `--cli`. The probe here proves what that check cannot read from a bytecode build:
  the lock timings and the behaviour under contention. Its result is diagnostics only.
- **Log contents.** The log records token ids only, such as `rt4` and `at3`. The final
  file state is shown as ids plus a 12-character sha256 fingerprint.

## Scenarios and pass criteria

| id | setup | passes when |
|---|---|---|
| solo | CLI alone | the stub sees the CLI's refresh, the file holds the newest live RT, and the CLI used the new AT (routing works) |
| a | Nassaj holds both locks with a 3 s exchange; the CLI starts inside the hold | one exchange (Nassaj's), no `invalid_grant`, file not cleared, file holds the newest live RT |
| a2 | same, but the hold is 20 s, longer than the CLI's ~7.5 s of lock retries | same; also records what the CLI does when it gives up (informational) |
| b | the CLI holds the locks with a 5 s exchange; Nassaj starts during it | one exchange (the CLI's); Nassaj waits, re-reads and returns `adopted` with the CLI's RT |
| c ×N | Nassaj's start is staggered from 400 ms before the CLI spawn to 300 ms after its refresh moment; both exchanges take 0–800 ms | no `invalid_grant`, file not cleared, file holds the newest live RT, no sidecar, Nassaj `refreshed` or `adopted` |
| d1 | a Nassaj lock holder is SIGKILLed; wait until the lock is over 60 s old; start the CLI | the CLI takes the stale lock and refreshes (one exchange, file holds the newest live RT) |
| d2 | the CLI is SIGKILLed mid-exchange (its locks and owner record stay) | Nassaj respects the dead lock while it is under 60 s old (`lock_timeout`); over 60 s it takes the lock and refreshes. A new CLI started during that hold (with the dead CLI's owner record still on disk) does not take over: it makes no exchange and uses Nassaj's AT |

## Recorded runs

On 2026-12-09, against `claude-refresh-lock.ts` and `claude-credential-refresher.ts` as
of 1449cfa61, every scenario passed on both versions tested:

| CLI | solo | a | a2 | b | c | d1 | d2 |
|---|---|---|---|---|---|---|---|
| 2.1.325 | PASS | PASS | PASS | PASS | 20/20 | PASS | PASS |
| 2.1.322 | PASS | PASS | PASS | PASS | 20/20 | PASS | PASS |

On 2026-12-19 (ADR-269 G3), CLI 2.1.353 (bytecode build): solo, a, a2, b, c 10/10, d1 and d2
PASS; no `invalid_grant`, no reused refresh token; the CLI held `cur`, `legacy` and `owner`.
A file watch of its refresh also showed a new `.storage-write.lock` around the credential write.

Across all of these runs the stub saw no reused refresh token and returned
`invalid_grant` zero times. Every run of c had exactly one exchange. In runs where
Nassaj started first it refreshed, and the CLI adopted its tokens. In runs where Nassaj
started later it adopted the CLI's tokens.

Observed behaviour, recorded for information:

- In a2, a lock held longer than the CLI's retries makes the CLI give up after about
  7.5 s without exchanging. It then uses the access token it already holds.
- In d2, a SIGKILLed CLI leaves `.oauth_refresh.lock.owner` behind, and Nassaj does not
  remove it. A later CLI does not take over a lock that Nassaj holds next to that record.
