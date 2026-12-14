# Kage setup

Everything needed to get Kage running, from a clean checkout to a working agent loop, plus
the checks and fixes for every failure you are likely to hit.

Two things are always true:

- the **bridge** must be running — it is the only process that holds the token
- at least one **agent** must be connected — either the VS Code extension or the terminal
  agent. The browser talks to the bridge; the bridge talks to the agent; the agent touches
  files.

Pick one path below. Both end in the same place.

| Path | Use when | Agent |
| --- | --- | --- |
| **A. With VS Code** | you want the real editor experience, confirmations in a dialog | `vscode-extension/` |
| **B. Without VS Code** | you are testing, scripting, or just want the loop | `scripts/local-agent.js` |

---

## 0. Prerequisites

| Requirement | Version | Check |
| --- | --- | --- |
| Node.js | 18 or newer | `node -v` |
| npm | bundled with Node | `npm -v` |
| Chrome or Edge | 116 or newer (MV3) | `chrome://version` |
| VS Code | 1.85 or newer (path A only) | `code -v` |

The repository root is referred to as `kage/` below. On Windows, use Git Bash and forward
slashes: `cd /c/PROJECTS/reverse-openapi/kage`.

---

## 1. Start the bridge (both paths)

```bash
cd kage
npm --prefix local-bridge install     # first time only, installs ws
npm start
```

Expected output:

```
  ──────────────────────────────────────────────────────────
  kage bridge · listening on http://127.0.0.1:5731/
  token  aj5WkA_M…nUlw   (local-bridge/.kage/token)
  paste the full token into the VS Code command "Kage: Set Auth Token"
  and into the Kage browser extension popup.
  ──────────────────────────────────────────────────────────
```

- The **full** token is in `local-bridge/.kage/token` (created on first run, mode `0600`).
- The dashboard opens at `http://127.0.0.1:5731/`. Add `--no-open` to skip that, `--quiet`
  to silence the banner, `--port 5732` if 5731 is taken.
- This process must stay running. It does not daemonise itself.

Confirm it is alive:

```bash
curl -s http://127.0.0.1:5731/v1/health
# {"ok":true,"name":"kage-bridge","version":"0.1.0","protocol":1,"agentConnected":false,...}
```

`agentConnected:false` is correct until step 2.

---

## 2A. Agent: the VS Code extension

```bash
cd kage/vscode-extension
npm install          # first time only
npm run compile
```

Two ways to run it:

**Development host (fastest loop).** Open the `kage` folder in VS Code and press **F5**.
A second window opens titled `[Extension Development Host]` with Kage loaded. The bridge
stays in its own terminal.

**Packaged install.**

```bash
cd kage/vscode-extension
npm run package:ext          # writes kage-vscode-0.1.0.vsix
code --install-extension kage-vscode-0.1.0.vsix
```

Then, in the window where you want Kage to act:

1. **Open a folder.** Kage refuses to run without one (`no_workspace`); all paths are
   resolved against it.
2. `Ctrl+Shift+P` → **Kage: Set Auth Token** → paste the full token.
3. `Ctrl+Shift+P` → **Kage: Connect to Bridge**. The status bar switches from
   `$(debug-disconnect) kage` to `$(plug) kage`.
4. Optional: **Kage: Show Panel** for an in-editor view of status and calls;
   **Kage: Open Bridge Dashboard** for the browser view.

Settings (`settings.json`, all optional):

```json
{
  "kage.bridgeUrl": "ws://127.0.0.1:5731",
  "kage.connectOnStartup": true,
  "kage.confirmMutations": true
}
```

The token lives in VS Code's secret storage, not in settings.

Skip to **step 3**.

---

## 2B. Agent: no VS Code

This runs the extension's own tool code (compiled from `vscode-extension/src/tools.ts`) in a
terminal. Path guards, validation and edit rules are identical; only the UI differs.

```bash
cd kage
npm run compile                                   # once — the agent reuses the build
npm run agent -- --root ./your-project
```

Expected:

```
  kage local agent
  root   C:\work\your-project
  bridge 127.0.0.1:5731
  mode   ask before writes
  waiting for tool calls…
```

- `--root` is required and is the only folder the agent can touch.
- Writes, edits and deletes prompt `[y] once / [a] always / [n] deny`.
- Deletes move the file to `<root>/.kage-trash/` instead of the OS recycle bin.
- With no TTY to prompt in, writes are **denied** unless you add `--yes`.
- `--port`, `--token` override the defaults; `--help` lists everything.

Read-only variant, handy for a live dashboard without write risk:

```bash
npm run demo        # serves read_file, list_directory, search_files, get_file_info
```

---

## 3. Browser extension

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. **Load unpacked** → select `kage/browser-extension/`.
4. Click the Kage icon in the toolbar.
5. Paste the token, press **Save**. It tests the connection immediately.

Expected in the popup:

```
bridge      127.0.0.1:5731
vs code     connected
workspace   some-project
```

If `vs code` says `offline`, the bridge is up but no agent is attached — go back to step 2.

Supported pages (the content script is injected only there):

- `chatgpt.com`, `chat.openai.com`
- `claude.ai`
- `chat.deepseek.com`

Popup switches:

| Switch | Default | Meaning |
| --- | --- | --- |
| enabled on chat pages | on | master switch; off refuses every tool call |
| auto-run tool calls | off | on runs a tool block as soon as it appears, without pressing run |

---

## 4. Verify before you trust it

| Check | Command / action | Good result |
| --- | --- | --- |
| bridge alive | `curl -s 127.0.0.1:5731/v1/health` | `"ok":true` |
| agent attached | same URL | `"agentConnected":true` |
| write path | page panel → **test write** | `write_file (test) · ok`, and `.kage-write-test.txt` appears in the folder |
| DOM capture | page panel → **diagnose** | `composer:found · send:found · messages:N · blocks:N` |
| full loop | page panel → **run loop** after a tool block | `loop complete · N tool calls` |
| unit + integration | `npm test` | `51 passed, 0 failed` |

`diagnose` prints one line; it is also echoed to the DevTools console for copying:

```
adapter:claude · composer:found · send:found · messages:12 · last:940ch · blocks:1 · streaming:no · bridge:ok
```

Reading it:

| Field | What it tells you |
| --- | --- |
| `adapter` | which site adapter loaded (`chatgpt`, `claude`, `deepseek`, `mock`) |
| `composer` | can Kage type into the message box |
| `send` | can Kage press send |
| `messages` | how many assistant replies it can see; `0` = the DOM changed |
| `last` | prose characters in the newest reply |
| `blocks` | rendered code blocks in the newest reply; `0` on a reply that has one = capture failure |
| `streaming` | whether the site says a reply is still arriving |
| `bridge` | agent connection state |

---

## 5. Prime the chat

Kage does not inject a hidden system prompt. On each chat page, press the **kage** pill,
then **Prime ai**, then send the message. That inserts the tool contract:

````
You are connected to my VS Code workspace through Kage.

To use a tool, reply with a single fenced block and nothing else:
```kage
{"tool": "read_file", "args": {"path": "src/app.ts"}}
```

Available tools: read_file, list_directory, search_files, get_file_info, write_file, edit_file, delete_file.
Paths are relative to the workspace root. Read before you edit.
I will send the result back as a ```kage_result block, then you decide the next step.
````

Then ask for work, e.g. *"list the folder, read the entry point, and add a comment at the
top of it"*. When the reply contains a `kage` block, press **run loop** (or let auto-run do
it). Each step is one tool call, capped at **24 per session**; **reset** starts a new budget.

---

## 6. Testing without an AI account

The mock pages drive the real content script, the real adapter and the real bridge — only
the AI is scripted.

```bash
# terminal 1
npm start
# terminal 2
npm run agent -- --root ./sandbox --yes
# terminal 3
python -m http.server 8099 --bind 127.0.0.1 --directory browser-extension
```

| Page | What it exercises |
| --- | --- |
| `http://127.0.0.1:8099/test/mock-chat.html?token=<token>` | plain fenced tool blocks, send/submit path |
| `http://127.0.0.1:8099/test/mock-claude.html?token=<token>` | Claude markup: `code-block` header, Copy button, line-number gutter |

On either page: press the **kage** pill, click **run loop**. Expected:
`loop complete · 2 tool calls`.

---

## 7. Troubleshooting

### The bridge

| Symptom | Cause | Fix |
| --- | --- | --- |
| `kage: port 5731 is already in use — is the bridge already running?` | a bridge is already up | use it, or `node local-bridge/server.js --port 5732` and update `kage.bridgeUrl` + the popup URL |
| `curl: connection refused` | not running, or wrong port | `npm start`; check the banner line |
| `EACCES` on the token file | permissions | delete `local-bridge/.kage/` and restart; it regenerates |

### The agent

| Symptom | Cause | Fix |
| --- | --- | --- |
| dashboard says `agent offline` | no agent attached | press F5 in `vscode-extension`, or start `npm run agent` |
| `Kage: bridge did not answer` | bridge down, or `kage.bridgeUrl` wrong | start the bridge; check the URL |
| two VS Code windows | one agent at a time | the newer connection replaces the older (`replaced by another window`) |
| status bar spinner never stops | a tool is waiting on a dialog | answer the dialog; the tool times out after 120 s |

### Authorization

| Symptom | Cause | Fix |
| --- | --- | --- |
| popup: `the bridge rejected this token` | token mismatch | copy `local-bridge/.kage/token` again into the popup |
| API replies `{"error":{"code":"unauthorized"}}` | missing/wrong token | same as above |
| token was rotated | `/v1/token/rotate` was called | re-paste it in the popup and `Kage: Set Auth Token` |

### The loop on the page

| Panel message | Meaning | Fix |
| --- | --- | --- |
| `no kage block in the last … reply — press "prime ai" first` | the model answered in prose | press **Prime ai**, send, then run |
| `timed out waiting for VS Code — check for a confirmation dialog there` | write/delete is waiting for approval and you did not see it | bring VS Code forward; or `Kage: Toggle Auto-Approve` |
| `denied in VS Code` | the dialog was answered with Deny | retry and allow, or enable auto-approve |
| `VS Code is not connected to the bridge` | agent offline | start the agent |
| `the AI used a path outside the open folder` | absolute path, or `..` | tell the model to use workspace-relative paths |
| `loop cap reached — press reset` | 24 calls without finishing | press **reset**, and narrow the request |
| `could not write into the chat box` | composer not found | press **diagnose**; `composer:MISSING` means the site changed |
| `the chat box is still empty after writing` | the site rejected the programmatic insert | press **diagnose** and report it |

### The tools themselves

| Error code | Meaning |
| --- | --- |
| `invalid_args` | arguments failed validation; the message says which field |
| `not_found` | path does not exist, or `edit_file`'s `find` text is absent |
| `path_outside_workspace` | traversal, an outside absolute path, or an escaping symlink |
| `no_workspace` | no folder open in VS Code |
| `unknown_tool` | the model invented a tool name |
| `denied` | the user declined |

### After updating the code

- **Browser**: `chrome://extensions` → Kage card → ⟳ Reload, then refresh the chat tab.
- **VS Code dev host**: `Ctrl+R` in the Extension Development Host, or stop and F5 again.
- **Compiled tools / terminal agent**: `npm run compile` (it also re-syncs `shared/`).
- **Bridge**: restart the process; the dashboard reconnects on its own.

---

## 8. Maintenance

**Change the port**

```bash
node local-bridge/server.js --port 5800
```

then set the popup URL and `kage.bridgeUrl` to `…:5800` and reconnect.

**Rotate the token**

```bash
T=$(cat local-bridge/.kage/token)
curl -X POST http://127.0.0.1:5731/v1/token/rotate -H "x-kage-token: $T"
```

The new token replaces the old one in `local-bridge/.kage/token`; re-pair both clients.

**Reset the loop budget** — panel **reset** button, `Kage: Reset Agent Loop`, or:

```bash
curl -X POST http://127.0.0.1:5731/v1/session/reset \
  -H "content-type: application/json" \
  -H "x-kage-token: $(cat local-bridge/.kage/token)" -d '{}'
```

**Remove everything**

1. `chrome://extensions` → Remove Kage
2. `code --uninstall-extension kage.kage-vscode`
3. delete `local-bridge/.kage/` (token + config) and any `.kage-trash/` folders

---

## 9. Reference

**Files that matter**

```
local-bridge/.kage/token          the auth token (0600, gitignored)
local-bridge/.kage/config.json    bridge config (currently port only)
vscode-extension/out/             compiled extension; the terminal agent loads it
browser-extension/vendor/         generated copies of shared/ (committed)
```

**Ports and limits**

| Thing | Value |
| --- | --- |
| bridge bind | `127.0.0.1:5731` |
| token | 32 random bytes, base64url |
| loop cap | 24 tool calls per session |
| tool timeout | 120 s (includes time spent on a confirmation dialog) |
| `read_file` cap | 512 KB |
| queue while offline | 50 calls |
| result text injected into chat | truncated at 16 000 chars |

**Environment variables**

| Variable | Effect |
| --- | --- |
| `KAGE_PORT` | default bridge port |
| `KAGE_TOKEN` | use this token instead of the stored one |
| `KAGE_NO_OPEN` | `1` = do not open the dashboard on start |

**Commands**

```bash
npm start                          # bridge + dashboard
npm run agent -- --root <dir>      # terminal agent, full tools
npm run demo                       # terminal agent, read-only
npm test                           # 51 checks
npm run compile                    # build the VS Code extension
npm run package:ext                # build a .vsix
npm run sync                       # regenerate vendored shared/ copies
npm run preview:panel              # render the editor panel in a browser
```

**VS Code commands**

`Kage: Connect to Bridge` · `Disconnect` · `Set Auth Token` · `Show Panel` ·
`Toggle Auto-Approve` · `Open Bridge Dashboard` · `Reset Agent Loop`

---

## 10. Before you enable auto-approve

Auto-approve lets the model write, edit and delete files without asking. It is off by
default and prints a warning when enabled. Everything else stays enforced regardless: the
bridge binds to loopback, every request needs the token, every path is resolved inside the
open folder, deletes go to the trash, and the loop is capped at 24 calls.

Leave it off while you are learning what the model does with the tools.
