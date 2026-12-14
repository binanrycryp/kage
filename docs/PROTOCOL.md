# Kage protocol

Version `1`. The shapes below are the contract between the three layers; everything is
plain JSON over loopback.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/` , `/styles.css`, `/app.js`, `/fonts/*` | no | Dashboard assets. The HTML is served with the token inlined. |
| `GET` | `/v1/health` | no | Liveness probe for the popup. No secrets in the answer. |
| `GET` | `/v1/status` | yes | Agent status, counters, loop sessions. |
| `GET` | `/v1/log?since=<id>` | yes | Activity entries newer than `id`. |
| `POST` | `/v1/tool` | yes | Run one tool call. |
| `POST` | `/v1/session/reset` | yes | Clear the iteration counter (all sessions or one). |
| `POST` | `/v1/token/rotate` | yes | Replace the token (requires re-pairing). |
| `WS` | `/v1/agent?token=…` | yes | VS Code extension. One connection at a time. |
| `WS` | `/v1/events?token=…` | yes | Dashboard and any read-only observer. |

Auth accepts `x-kage-token: <token>`, `Authorization: Bearer <token>` or `?token=` on the
WebSocket upgrade. Comparison is constant time. Origins other than `127.0.0.1`, `localhost`
and extension schemes are refused with `403`.

## Envelope

Every HTTP body and every tool result uses the same shape:

```json
{
  "success": true,
  "data": { "...": "tool-specific" },
  "error": null,
  "meta": { "durationMs": 12 }
}
```

```json
{
  "success": false,
  "data": null,
  "error": { "code": "path_outside_workspace", "message": "path is outside the workspace: ../x" },
  "meta": null
}
```

### Error codes

| Code | Meaning |
| --- | --- |
| `unauthorized` | Missing or wrong token, or a blocked origin |
| `bad_request` | Malformed body or frame |
| `unknown_tool` | Name not in the registry |
| `invalid_args` | Arguments failed validation (includes the reason) |
| `path_outside_workspace` | Traversal, absolute path outside root, or escaping symlink |
| `no_workspace` | No folder open in VS Code |
| `agent_offline` | VS Code is not connected to the bridge |
| `timeout` | No tool result within 120 s (covers a human reading the confirmation dialog) |
| `iteration_cap` | Session reached the loop limit (24) |
| `denied` | The user declined the confirmation |
| `not_found` | Path does not exist |

## Tool calls (HTTP)

```http
POST /v1/tool
x-kage-token: <token>
content-type: application/json

{ "tool": "read_file", "args": { "path": "src/app.ts" }, "sessionId": "optional" }
```

`sessionId` groups calls for the loop cap. Omit it and the bridge uses `default`.

## Agent socket frames

Bridge → extension:

```json
{ "type": "hello_ack", "protocol": 1, "serverTime": 1730000000000 }
{ "type": "tool_request", "id": "uuid", "tool": "read_file", "args": { "path": "a.ts" }, "sessionId": "s1", "iteration": 1 }
{ "type": "ping", "ts": 1730000000000 }
```

Extension → bridge:

```json
{ "type": "hello", "info": { "workspace": "C:/work/app", "workspaceName": "app", "autoApprove": false, "version": "0.1.0" } }
{ "type": "tool_result", "id": "uuid", "result": { "success": true, "data": {}, "error": null } }
{ "type": "pong", "ts": 1730000000000 }
```

The extension sends `hello` after connecting and again whenever auto-approve changes, so the
bridge's status stays accurate.

## Event socket frames

On connect the bridge sends one `snapshot`:

```json
{
  "type": "snapshot",
  "payload": {
    "agent": { "connected": true, "workspace": "C:/work/app", "workspaceName": "app", "autoApprove": false, "version": "0.1.0", "connectedAt": 0, "queued": 0 },
    "stats": { "calls": 3, "failures": 0, "since": 0, "pending": 0 },
    "sessions": [{ "id": "s1", "calls": 3, "startedAt": 0, "cap": 24 }],
    "log": [ { "id": 2, "ts": 0, "type": "tool_start", "callId": "uuid", "tool": "read_file", "summary": "a.ts" } ],
    "protocol": 1,
    "version": "0.1.0",
    "uptimeMs": 1234
  }
}
```

Then live frames: `tool_start`, `tool_end`, `agent_status`, `log`, each
`{type, payload, ts}`.

Every log entry carries two identifiers:

- `id` — the monotonic sequence number of the entry, used for `/v1/log?since=<id>`
- `callId` — the tool call UUID, shared by the matching `tool_start` and `tool_end`

Clients join the pair on `callId` and resume on `id`.

Clients may send `{"type":"ping"}` and receive `{"type":"pong"}`.

## Chat format (browser ↔ AI)

The model is asked to answer with exactly one fenced block:

````
```kage
{"tool": "list_directory", "args": {"path": ".", "depth": 2}}
```
````

`args` may also arrive as a JSON string. `{"name": …}` and `{"function": …}` are accepted
as aliases for `tool`, and `arguments`/`parameters` for `args`, so slightly different
tool-call habits still work.

Before parsing, Kage pulls the `<pre><code>` blocks out of the last assistant message and
strips renderer chrome (language label, Copy button, line-number gutter, zero-width
characters). A rendered block has no fence markers, so the JSON body is parsed directly;
fenced text in the message body is the fallback. See
`browser-extension/src/adapters/claude.js` for the DOM-aware version.

Kage replies with the result and a nudge to continue:

````
```kage_result
{"success": true, "data": {"count": 3, "entries": []}}
```

Continue with the next tool call, or answer the user if you are done. Use one ```kage block per step.
````

Results are truncated at 16 000 characters before they are pasted into the chat; the model
is told to narrow its next read if that happens. The browser extension ignores
`kage_result` blocks when looking for the next call, so the loop cannot feed itself.
