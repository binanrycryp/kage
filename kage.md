# Kage Bridge

Kage Bridge system that lets web based AI chat (ChatGPT, Claude, DeepSeek) read, write, delete, and inspect files inside a running VS Code workspace through an agent-style tool loop.

## Overview

Browser extensions cannot access the local filesystem directly. This project uses a three-layer architecture to bridge that gap:

1. **Browser Extension** captures AI responses and sends tool requests
2. **Local Bridge** relays messages between browser and VS Code
3. **VS Code Extension** executes file operations and returns results

The AI does not act on its own. It can only call tools that are explicitly registered by the VS Code extension. Every file operation is scoped to the active workspace folder and guarded by path validation.

## Architecture

```
Browser (Chat AI)
    |
    | tool request (HTTP/WebSocket + token)
    v
Local Bridge (Node.js)
    |
    | forward request, await result
    v
VS Code Extension
    |
    | execute tool, return {success, data/error}
    v
Workspace files
```

The flow is a closed agent loop. The AI decides which tool to call, the browser sends the request, VS Code executes it and returns the result, and the AI uses that result to decide the next step.

## Components

### Browser Extension

Injects a content script into supported AI chat pages. Watches the DOM for new code blocks or responses. Exposes a button or automatic trigger to send content to the bridge. Sends tool requests as JSON over HTTP POST or WebSocket to localhost.

### Local Bridge

A small Node.js process listening on `127.0.0.1` only. Validates the auth token. Queues messages if VS Code is not yet connected. Forwards requests to the VS Code extension and returns results to the browser.

### VS Code Extension

Registers a tool registry and runs a local server. Exposes tools to the bridge. Executes each tool against the active workspace and returns a structured result.

## Tool Registry

| Tool | Purpose | Confirmation |
|------|---------|--------------|
| read_file | Read file contents | No |
| list_directory | List files and folders | No |
| search_files | Search by name or content | No |
| get_file_info | File size, modified time | No |
| write_file | Create or overwrite a file | Yes |
| edit_file | Modify a specific region | Yes |
| delete_file | Delete a file | Yes, with trash |

Read operations run automatically. Write and delete operations require user confirmation unless auto-approve is enabled.

## Security

Bind all local servers to `127.0.0.1` only. Never bind to `0.0.0.0`.

Require a random token on every request from the browser. Reject requests without a valid token.

Restrict all file paths to the active workspace folder. Reject any path containing `..` or resolving outside the workspace root.

Delete operations use the system trash when available. Permanent deletion is disabled by default.

Cap the agent loop at a fixed number of iterations to prevent runaway tool calls.

## Agent Loop

The AI receives the user question. It decides whether a tool is needed. If yes, it emits a tool request. The browser forwards the request through the bridge to VS Code. VS Code executes the tool and returns a result. The browser appends the result to the conversation. The AI decides the next step. The loop repeats until the task is complete or the iteration cap is reached.

## Setup

Install the browser extension in Chrome or Edge. Install the VS Code extension from the local package. Start the local bridge process. Copy the generated token into both extensions. Open a workspace folder in VS Code. Open a supported AI chat page in the browser.

## Limitations

The browser extension cannot write files silently. Write and delete operations require confirmation unless auto-approve is enabled.

The AI only sees what the tools return. It does not have implicit knowledge of the workspace structure. The browser extension must request a directory listing or file read before the AI can reason about existing files.

Each AI platform has a different DOM structure. Capture logic must be written per platform.

The bridge must be running as a separate process. It is not part of VS Code and must be started manually or as a background service.

