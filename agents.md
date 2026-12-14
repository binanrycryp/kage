# AGENTS.md

Guidance for AI agents working on Kage

## Project

Kage AI to VSCode Bridge. A self-built system that lets web based AI chat (ChatGPT, Claude, DeepSeek) read, write, delete, and inspect files inside a running VS Code workspace through an agent-style tool loop

## Architecture

Three layers. Browser Extension captures AI responses and sends tool requests. Local Bridge relays messages between browser and VS Code. VS Code Extension executes file operations and returns results. The flow is a closed agent loop. AI decides which tool to call, browser sends the request, VS Code executes and returns result, AI decides next step.

## Tech Stack

- Browser Extension: Chrome/Edge Manifest V3, JavaScript
- Local Bridge: Node.js, WebSocket or HTTP
- VS Code Extension: TypeScript, VS Code API

## Commands

Install bridge dependencies: `cd local-bridge && npm install`

Start bridge: `node local-bridge/server.js`

Build VS Code extension: `cd vscode-extension && npm run compile`

Package VS Code extension: `cd vscode-extension && vsce package`

Load browser extension: open `chrome://extensions`, enable developer mode, load unpacked `browser-extension/`

## Conventions

- Bind all local servers to `127.0.0.1` only. Never `0.0.0.0`.
- Require auth token on every browser-to-bridge request.
- Restrict all file paths to active workspace folder. Reject `..` and paths resolving outside workspace root.
- Delete operations use system trash. Permanent deletion disabled by default.
- Write and delete tools require user confirmation unless auto-approve is enabled.
- Cap agent loop at fixed iterations. Do not allow unbounded tool calls.
- All tool responses use `{success, data, error}` shape.
- Tool names use snake_case: `read_file`, `write_file`, `delete_file`, `list_directory`, `search_files`, `get_file_info`, `edit_file`.

## Tool Registry

| Tool | Purpose | Confirmation |
|------|---------|--------------|
| read_file | Read file contents | No |
| list_directory | List files and folders | No |
| search_files | Search by name or content | No |
| get_file_info | File size, modified time | No |
| write_file | Create or overwrite file | Yes |
| edit_file | Modify specific region | Yes |
| delete_file | Delete file | Yes, with trash |

## Agent Loop Rules

1. AI receives user question.
2. AI decides whether a tool is needed.
3. If yes, AI emits tool request with name and arguments.
4. Browser forwards request through bridge to VS Code.
5. VS Code executes tool and returns result.
6. Browser appends result to conversation.
7. AI decides next step.
8. Loop repeats until task complete or iteration cap reached.

## Security Rules

- Never bind servers to `0.0.0.0`.
- Never accept requests without valid token.
- Never allow path traversal outside workspace root.
- Never permanently delete files by default.
- Never skip confirmation for write or delete unless auto-approve is explicitly enabled.
- Never allow unbounded agent loop iterations.

## Known Constraints

- Browser extension cannot access filesystem directly. All file operations go through VS Code extension.
- AI has no implicit knowledge of workspace. Browser must request directory listing or file read before AI can reason about existing files.
- Each AI platform has different DOM structure. Capture logic must be written per platform.
- Bridge runs as separate process. Must be started manually or as background service.
