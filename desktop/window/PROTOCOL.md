# Messages between Nassaj.exe and its launcher

Version 1 · T-2255 S12a · ADR-276 D1, R1, R3–R6, R8. The window (`desktop/window/`) and the launcher
(`desktop/main.cjs`) are written against this file. Both ship in one folder, so they always have the same version.

**Who decides:** the launcher. The window shows what it is told and reports what the user or Windows did.

## Files and start

```
Nassaj.exe
resources\runtime\node.exe            Node; also the working directory of the launcher
resources\launcher\main.cjs           the launcher (the content of desktop/, without the window)
resources\launcher\screen\index.html  the launcher page, with everything it loads below screen\
```

The window starts exactly this, without a console:

    resources\runtime\node.exe --use-system-ca --use-env-proxy resources\launcher\main.cjs

The launcher starts before any WebView2 control and works without one: `notify`, `ask`, `preparing` and `quit` need no page.

Environment: that of the user, with these changes made by the window.

| Variable | Change |
|---|---|
| `NODE_*` except `NODE_EXTRA_CA_CERTS`, `OPENSSL_*`, `WEBVIEW2_*` | removed |
| `NASSAJ_WINDOWS_PROXY` | an inherited one is always removed |
| `HTTPS_PROXY`, `NASSAJ_WINDOWS_PROXY` | both filled with the proxy of Windows, when it has one and the user set none of `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` (names in any case) |
| `NO_PROXY` | only together with these two: `localhost,127.0.0.1,::1` alone, or added to the present value as `,localhost,127.0.0.1,::1` |

`NASSAJ_WINDOWS_PROXY` tells `host.cjs` that the proxy came from the window, so it can keep `HTTPS_PROXY` and the
addition to `NO_PROXY` away from the agents. A proxy that the user set stays exactly as it is, without the marker. In
that case `NO_PROXY` may lack the local addresses, so the launcher must send its own requests to `127.0.0.1` without a proxy.

## Lines

- One JSON object per line, ended by `\n`, UTF-8 without a byte order mark, over standard input (window to launcher) and standard output (launcher to window). A line break inside a text is escaped, as `JSON.stringify` does. At most 1 MB for each line.
- Every message has a string `type`. The names below are the whole set.
- **Standard output belongs to the messages.** The window ignores a line that is not a JSON object with a string `type` and records only that it came, never its text.
- **An unknown `type`, or a known one with a missing or wrong field, is a defect:** the window ends the launcher and shows the error page. The launcher does the same in its direction: it stops as for `window lost`. A refused line is never logged, because it may hold a password. Additional fields are ignored.
- **Standard error** is always read and written to `%LOCALAPPDATA%\Nassaj\window.log`, so a crash of Node leaves its reason. The launcher must never print a password there.

## Window to launcher

| `type` | Fields | When |
|---|---|---|
| `hello` | `protocol`: `1`, `language`: `"ar"` or `"en"` (display language of Windows), `elevated`: `true` after "Run as administrator" while account control is on, otherwise `false` | Always the first line, once |
| `install-component` | none | Button of the launcher page |
| `create-owner` | `username`, `password`: strings | Form of the launcher page; the launcher checks the lengths |
| `restore-database` | none | Button of the launcher page |
| `retry` | none | "Try again" on the error page while the launcher lives |
| `show-log` | none | Button of the error page; the launcher opens the folder |
| `open-update` | none | The offer of a newer version on the error page (`updater.open()`) |
| `answer` | `id`, `choice`: strings | The user answered an `ask` (`choice` is the `id` of a button), or clicked a notification (`choice` is `"open"`) |
| `closing` | `by`: `"user"` or `"windows"` | See "End". `"user"` may come again after an answer that kept Nassaj open |
| `resumed` | none | The computer woke up (`updater.wake()`) |

The launcher acts on a page action only when it fits what it showed last, as `launcher.cjs` does today; otherwise it ignores it.

## Launcher to window

| `type` | Fields | The window |
|---|---|---|
| `screen` | `state`: object with at least `name` (string), and `code` (string) if there is one | Shows the launcher page with this `state`; closes the application's page if it is open |
| `open` | `port`: integer 1–65535 | Closes the launcher page, then shows `http://127.0.0.1:<port>/`. **Nothing changes when this port is already shown** |
| `focus` | none | Brings the window forward |
| `notify` | `id`, `title`, `text`: strings | One Windows notification. A click brings the window forward and sends `answer` with `choice: "open"`. No click, no answer, ever |
| `ask` | `id`, `title`, `text`: strings; `buttons`: 1 to 3 of `{id, label}`; `default` and `cancel`: each the `id` of a button | A question over the window; the window comes forward |
| `preparing` | `reason`: string, or `null` when it is over | While there is a reason, Windows shows it and asks before it shuts down |
| `quit` | none | See "End" |

- Texts come ready in the language of `hello`; the window has only the few of its own that it needs without a launcher.
- **`ask` always gets exactly one `answer`** unless one side ends. Escape, the X of the question, and a `screen` or `open` that replaces the window behind it answer with `cancel`. Enter presses `default`. One question at a time: a second `ask` before the answer is a defect. An information without a choice (`updater.tell`) is an `ask` with one button.
- After `hello` with `elevated: true` the launcher sends one `ask` with one button right after the first `open`: file dialogs may not open with raised rights (B-2246).
- `preparing` is `busy-preparing` of D1.
- A restart of the crashed server: with the launcher page in between (`screen` "starting", then `open`) the user loses the page; with nothing but `open` for the same port, the page stays and connects again by itself (proved as P3). Recommended: send no `screen` while the first automatic restart runs, unless it takes longer than a few seconds.

## The launcher page

The page is a local folder under `https://launcher.nassaj.example/`; it loads its files by relative names (Content-Security-Policy: `'self'`, no `file:`). It replaces `preload.cjs` by:

- to the window: `chrome.webview.postMessage({type: 'ready'})` once it can receive; and the six actions above with the same `type` and fields (`{type: 'create-owner', username, password}`).
- from the window: `chrome.webview.addEventListener('message', ({data}) => …)`, where `data` is `{type: 'screen', state}`. It comes after `ready` with the last state, and again for each new one.

The window passes `state` on without reading more than `name` and `code`. It answers `ready` itself; that message never reaches the launcher. It refuses everything else and every other sender.

`state` holds what `screenState()` gives today (`name`, `code`, `component`, `log`, `places`, `language`), and `offer` for the newer version. `logo` and `fonts` become relative names inside the page.

**When the launcher is gone,** the window sends the page the last `state` it had with `name: "error"` and `code: "desktop_launcher_stopped"`. If there never was one, only `name`, `code` and `language` are there: **the page must show the error page with `component`, `places` and `log` missing**, and needs a sentence for this code. `retry` then stays in the window, which starts a new launcher; the other actions do nothing.

## Order of a start

1. Window: starts the launcher, sends `hello`, shows a native "Starting Nassaj" until a page is ready.
2. Launcher: waits up to 25 seconds for the end of a previous launcher (R4), before it reads or chooses the port. Its own lock must end with its process, however that ends; the proof used a named pipe of the user.
3. Launcher: any number of `screen`, then `open`.

A second start of `Nassaj.exe` never reaches the launcher: it brings the first window forward and ends. After `quit` it is a first start.

## End

| What happens | Window | Launcher |
|---|---|---|
| User closes the window | Sends `closing` `"user"` and **stays as it is** until told. More closing meanwhile sends nothing | Something runs: `ask` "Stay open" / "Close and stop the task". To stay, it does nothing more after the answer. To close: **`quit` first**, then stop the server, install a waiting update, end |
| `quit` | Hides every window at once and ends as soon as the launcher has ended. A start of Nassaj meanwhile is a new, first one: it opens its own window, and its launcher waits for this one (R4) | Sends it for every ordinary end: when closing, before it stops the server; after "Restart now", only once the installer runs, so a failure continues in the open window. Nothing but `preparing` may follow |
| Windows signs out or shuts down | Sends `closing` `"windows"`, waits up to 4 seconds for the launcher to end | Asks nothing, installs nothing; stops the server and ends. `quit` is not needed |
| `Nassaj.exe` disappears | — | Its standard input ends without a `closing`: stop the server, end within 20 seconds, **never install** |
| The launcher ends without `quit` | Shows the error page (`desktop_launcher_stopped`); after a `closing` it ends instead | — |

- After an answer that keeps Nassaj open, the window accepts closing again. The window knows this from the `cancel` button: **for the question about closing, `cancel` must be the button that stays open.** The launcher must answer every `closing` `"user"` with `ask` or `quit` within 10 seconds; after that the window accepts closing again, and the next one sends a new `closing`.
- **The launcher ends itself; the window ends after it.** The window ends the launcher by force only after a defect in its messages.
- Standard input ending *after* `closing` is an ordinary end, not a lost window.
