# Recorded Codex / agy PostToolUse payloads (T-1801 M7)

Real stdin payloads of a PostToolUse command hook, recorded 2026-12-04 from **codex-cli 0.169.0** and
**agy 1.5.24** against a local mock model server (scripted tool calls, fake key, sealed network
namespace, throwaway homes under `/var/tmp/t1801-m7/spike`). No real credential was used. The only
edit: the fake token is replaced by the placeholder `${FAKE_SECRET}`, which the tests fill at run time
(no secret-shaped literal in the repository). For the public export, the Codex `session_id`/`turn_id`
values were replaced by repeated synthetic uuids of the same shape (v7), and the throwaway home dir in
`transcript_path` was renamed `codex-home`; no test reads these fields. Do not hand-edit another field;
record again instead (and apply the same two scrubs).

| File | Native call |
|---|---|
| `codex/bash.json` | `exec_command` `cat fixture.env` (exit 0); `tool_response` is the bare output string |
| `codex/bash-exit3.json` | same with `exit 3`; the hook gets no exit code |
| `codex/mcp-tool.json` | MCP tool `leak` of server `spike`: `tool_response` = `{content: [{type, text}]}` |
| `codex/read-mcp-resource.json` | `read_mcp_resource`: `tool_response` is a JSON **string** |
| `agy/run_command.json` | `run_command` (exit 0): `result` = `Command exited with code 0.\n\nCommand output:\n…` |
| `agy/run_command-exit3.json` | same with exit 3 |
| `agy/run_command-async-done.json` | `run_command` with `WaitMsBeforeAsync: 500`: the hook fires once, on completion |
| `agy/read_file.json` | `read_file` |
| `agy/call_mcp_tool.json` | `call_mcp_tool` |
| `agy/call_mcp_tool-error.json` | MCP `isError`: `result` empty, `error` set (not replaceable) |

| `codex/mcp-structured.json` | MCP tool whose result has `structuredContent` (qa round 1 M5) |

| `agy/read_resource[-acp].json` | MCP `read_resource`: `result` is a compact JSON array string `[{uri, text: {text, mimeType}}]` |
| `agy/manage_task[-acp].json` | `manage_task {Action: list}`: plain text (`No background tasks are currently running.`) |
| `agy/run_workflow[-acp].json` | `run_workflow` (Python): `Workflow "d" completed.\nOutput:\n<stdout>` |
| `agy/search_web[-acp].json` | `search_web` (mock search model): `The search for "x" returned the following summary:\n…` |
| `agy/invoke_subagent[-acp].json` | `invoke_subagent`: `Created the following subagent:\n{conversationId, logAbsoluteUri, …}` (the subagent's own answer comes later as model text, not a tool result) |

qa round 2 (same method, `-p` and ACP): every tool in the agy matcher returns `result` as a **string**
and `overwrite_result` replaced each one on the wire. A JSON-array result (read_resource) is scanned
string by string after decoding.

## qa round 1 measurements (same method, 2026-12-04)

- **Large output (H1).** `cat` of a 2 MiB file with the fake token at the start, middle and end.
  Codex hands the hook an already truncated output (10,748 bytes of stdin: head and tail, the
  middle "bytes omitted"); agy too (`run_command` 10,240 chars, `read_file` the first 800 lines,
  46,319 chars); the full output stays in a file on disk the model is pointed to. A hook answer
  of 2 MiB: Codex truncates it to its own budget and saves the full answer under
  `$TMPDIR/hook_outputs/` (no raw value on the wire); **agy ignores an answer of 1,048,576
  bytes or more** (raw on the wire), accepts 1,000,000. The engine therefore withholds an answer
  over 512 KiB (`oversize`) and an output over 4 MiB without scanning it.
- **MCP `structuredContent` (M5).** Codex 0.169.0 sends `JSON.stringify(structuredContent)` to the
  model **instead of** the text content. The engine redacts every string (keys too) and answers
  with that JSON.
- **agy tools outside the matcher (L2).** `write_file` → `Created file.`; `edit_file` → `Made 1
  replacement in <path> …`; `list_resources` → metadata only (uri, name, mimeType). None carries
  file content. Superseded: the matcher is `.*` since B-2137.

## `agy-1.6.3-clean-results.json` (B-2137, 2026-12-23)

`[tool, result]` as a `.*` PostToolUse hook of **agy 1.6.3** received them (`-p`; the ACP run gave the
same shapes), API key mode, same sealed method: one ordinary call per declared tool. Edit: the throwaway
paths were shortened. `send_message` and `generate_image` are absent because their calls failed.
- `result` is a string for every tool; on a failed call it is `""` and `error` is set.
- The matcher must match the whole tool name (`file` fires for none of `read_file`, `write_file` …), and
  `(?!write_file$).*` fires for no tool at all, without a message.
- `view_file`, `grep_search`, `find_by_name`, `list_dir`, `read_url_content` and nine more names answer
  `unknown tool`, also in a sub-agent whose card lists the first five: that catalog needs an account.

## What the model received (wire verdicts, same runs)

Codex 0.169.0 (Responses API body of the next request):
- `{"decision":"block","reason":R}` → `function_call_output.output` = R for Bash exit 0 and exit 3, the
  MCP tool and `read_mcp_resource`. Raw 0.
- `hookSpecificOutput.updatedToolOutput` → ignored, raw on the wire. `additionalContext` → appended, raw kept.
- No PostToolUse at all for: MCP `isError` (raw on the wire), a command still running at
  `yield_time_ms` (raw first chunk on the wire), `write_stdin` (S0 X-6). So Codex is **best-effort**.

agy 1.5.24 (Gemini `streamGenerateContent` body), identical on `agy -p` and over ACP
(`agy acp`, session/new + session/prompt):
- `{"overwrite_result":R}` → `functionResponse.response.output` = R for run_command (exit 0 and 3),
  read_file and call_mcp_tool; for an async run_command the completion `<SYSTEM_MESSAGE>` carries R.
- Not replaceable: a tool error (`response.error` keeps the raw text, S0 A-9c); and **new in this
  run**: the first answer of a run_command that goes to the background includes `Log output:` with the
  output so far, and no hook fires for it, so a command that prints a secret before
  `WaitMsBeforeAsync` and keeps running reaches the model raw. So agy is **best-effort** too.
