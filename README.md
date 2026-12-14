<p align="center">
  <a href="https://mengleap.pkay.fun">
    <picture>
      <source srcset=".github/logo.png" media="(prefers-color-scheme: dark)">
      <source srcset=".github/logo.png" media="(prefers-color-scheme: light)">
      <img src=".github/logo.png" alt="Kage" width="120">
    </picture>
  </a>
</p>

<p align="center">K A G E</p>
  </a>
</p>


Kage connects ChatGPT, Claude or DeepSeek to the folder you have open in VS Code. The AI
asks for a tool call in its reply, Kage runs it in the editor, and the result goes back
into the conversation. Nothing leaves your machine: the bridge binds to `127.0.0.1` and
every request carries a random token.

```
Browser (chat AI)
    │  tool call in a ```kage block
    ▼
Browser extension  ──HTTP + token──▶  Local bridge  ──WebSocket──▶  VS Code extension
                                      127.0.0.1:5731                workspace folder
    ▲                                                                     │
    └──────────────── result as a ```kage_result block ◀─────────────────┘
```

## Why three pieces

A browser page cannot touch the filesystem, and VS Code cannot read a chat tab. Each layer
does the one thing it is allowed to do:

| Layer | Job |
| --- | --- |
| **Browser extension** (MV3) | Capture assistant replies, parse tool calls, drive the chat input, show the loop panel |
| **Local bridge** (Node) | Hold the token, validate arguments, count loop iterations, queue calls, serve the dashboard |
| **VS Code extension** (TypeScript) | Resolve paths inside the workspace, ask for confirmation, execute the tool, return `{success, data, error}` |

The AI never gets a shell. It gets seven named file operations and nothing else.

## Quick start

For a step-by-step walkthrough with checks and fixes for every failure, see
[set-up.md](set-up.md). The short version follows.

```bash
# 1. bridge
cd local-bridge
npm install
node server.js            # prints the token and opens http://127.0.0.1:5731/
```

```bash
# 2. VS Code extension
cd vscode-extension
npm install
npm run compile
# then F5 from that folder, or `vsce package` and install the .vsix
# command palette → "Kage: Set Auth Token" → paste the token
```

```bash
# 3. browser extension
# chrome://extensions → developer mode → load unpacked → browser-extension/
# open the Kage popup → paste the same token → save
```

Open a folder in VS Code, open a supported chat, and press the **kage** pill in the corner
of the page. **Prime ai** inserts the protocol prompt; then ask for something like *"read
src/app.ts and tell me what it does"*.

No VS Code handy? `npm run demo` starts a read-only stand-in agent so you can watch the
bridge and the dashboard work.

## Test without VS Code

You do not need the editor to exercise the whole system. Two stand-ins both speak the
agent protocol, so the bridge, the dashboard and the browser extension cannot tell the
difference.

```bash
npm run compile                                   # once: the agent reuses the extension's tools
npm start                                         # terminal 1: bridge + dashboard
npm run agent -- --root ./some-project            # terminal 2: real tools, terminal prompts
```

`npm run agent` loads the compiled `vscode-extension/out/tools.js`, so path guards,
argument validation and edit-ambiguity rules are the production ones. Only the UI is
swapped:

- confirmations become `[y] once / [a] always / [n] deny` prompts in the terminal
- `delete_file` moves the file to `<root>/.kage-trash/` instead of the OS recycle bin
- without a terminal to ask in, writes and deletes are denied unless you pass `--yes`

The read-only variant is `npm run demo`, which serves only `read_file`, `list_directory`,
`search_files` and `get_file_info` and never touches a file.

To drive the browser side end to end without a real AI site, serve the extension folder and
open the mock chat — it answers with two tool calls and a final message:

```bash
python -m http.server 8099 --bind 127.0.0.1 --directory browser-extension
# http://127.0.0.1:8099/test/mock-chat.html?token=<token>
# press the kage pill, then "run loop"
```

The mock page talks to the real bridge with the real token, and its `chrome.*` stub routes
through the real content script, so a broken loop shows up here first.

`test/mock-claude.html` is the same idea with Claude's actual markup: `.font-claude-message`
replies, a `code-block` with a language chip and a Copy button, and one block rendered with
a line-number gutter. It loads the real `adapters/claude.js`, so it is the closest check of
the DOM reading short of a live account.

## Tools

| Tool | Purpose | Confirmation |
| --- | --- | --- |
| `read_file` | Read contents, optional line range, byte cap | no |
| `list_directory` | List files and folders to depth 1–5 | no |
| `search_files` | Match names or file contents | no |
| `get_file_info` | Size, timestamps, type | no |
| `write_file` | Create or overwrite a file | **yes** |
| `edit_file` | Replace an exact region (one or all) | **yes** |
| `delete_file` | Move to the system trash | **yes** |

Confirmation is a modal in VS Code: *Allow once*, *Always allow*, *Deny*. *Always allow*
turns on auto-approve, which is off by default and shows a warning when enabled.

## The AI contract

The model answers with one fenced block:

````
```kage
{"tool": "read_file", "args": {"path": "src/app.ts"}}
```
````

Kage reads the answer's rendered **code blocks**, not its raw text: `<pre><code>` nodes are
pulled out of the last assistant message, the language chip, Copy button and line-number
gutter are stripped, and the JSON is parsed from what is left. Fenced text in the message
body is the fallback for editors that do not render code blocks.

Kage replies with the result and the loop continues:

````
```kage_result
{"success": true, "data": {"path": "src/app.ts", "content": "…"}}
```
````

The bridge validates the tool name and the arguments before anything reaches the editor, so
a malformed or invented tool is rejected with `unknown_tool` / `invalid_args`. Full details
in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Security model

- Servers bind to `127.0.0.1` only. `0.0.0.0` is never used.
- A random 32-byte token is required on every API call and on both WebSocket upgrades.
  It is stored in `local-bridge/.kage/token` (mode `0600`) and VS Code's secret storage.
- Every path is resolved against the workspace root. `..`, absolute paths outside the
  workspace, null bytes and symlinks that escape the root are rejected before a file is
  touched (`shared/paths.js`).
- Deletions use the OS trash through VS Code's file system API. Permanent deletion is not
  implemented, and the `permanent` argument is ignored.
- The agent loop is capped at 24 tool calls per session in the bridge and again in the
  browser extension. `Kage: Reset Agent Loop` starts a new budget.
- Responses always use one envelope: `{success, data, error, meta}`.

## Repository layout

```
shared/               protocol + path guard (single source of truth)
local-bridge/         Node server, queue, ring-buffer log, dashboard in public/
vscode-extension/     TypeScript extension: tools, confirmations, status panel
browser-extension/    MV3 worker, content script, per-site adapters, popup
scripts/              sync-shared.js (vendors shared code), fake-agent.js (demo)
test/run.js           51 checks: path guard, protocol, tools, bridge wire
docs/PROTOCOL.md      frames, envelopes, error codes
```

`shared/` is copied into each extension by `scripts/sync-shared.js` because browsers and
vsce packages cannot load files from outside their own folder. Edit `shared/`, then run
`npm run sync` (the extension build does it for you).

## Commands

```bash
npm start                         # bridge
npm test                          # full test suite
npm run demo                      # read-only fake agent, for the dashboard
npm run compile                   # build the VS Code extension
npm run package:ext               # produce a .vsix
npm run preview:panel             # render the editor panel HTML in a browser
```

There is also a scripted chat harness for the content script: serve the folder
(`python -m http.server 8099 --bind 127.0.0.1 --directory browser-extension`), open
`http://127.0.0.1:8099/test/mock-chat.html?token=<token>` with the bridge and `npm run demo`
running, then press the kage pill and **run loop**. The mock chat answers with two tool calls
and a final message, so you can watch the whole loop without touching a real AI site.

Bridge flags: `--port 5731`, `--quiet`, `--no-open`. Environment: `KAGE_PORT`, `KAGE_TOKEN`,
`KAGE_NO_OPEN`.

VS Code commands: `Kage: Connect to Bridge`, `Disconnect`, `Set Auth Token`, `Show Panel`,
`Toggle Auto-Approve`, `Open Bridge Dashboard`, `Reset Agent Loop`.

## Interface

The dashboard and the editor panel share one visual language: ink-black surfaces, hairline
borders, and **Open Mono at weight 300**. Hierarchy comes from size, tracking and colour —
never from heavier weights. Component structure follows the patterns from
[21st.dev](https://21st.dev/community) (sidebar shell, stat row, split panel + rail,
segmented filters, command palette, status pills); the layouts, copy and styling here are
Kage's own.

## Known limits

- Each AI platform has its own DOM. Adapters are in `browser-extension/src/adapters/` and
  will need selector updates when a site changes its markup.
- The AI only knows what the tools return. It must list or read before it can reason about
  files.
- One agent connection at a time: a second VS Code window replaces the first.
- The bridge is a separate process and must be running.

## Coffee fund

```bash
Solana : 4buPWPRvpMKXcn1TFzsZUutK1jvHEZuoAH7jgpT4xKMu

Ethereum : 0x6ee335be826b12db0c2ae8601fa166795a91f488

BNB Chain : 0x6ee335be826b12db0c2ae8601fa166795a91f488

# Thanks for buying me a coffee!
```
