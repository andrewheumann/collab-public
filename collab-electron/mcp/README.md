# Collaborator Threads MCP

A local MCP server that lets agents (running inside a Collaborator thread
terminal pane) inspect and manipulate the host app's threads.

## Tools

- `identify_self` — returns `{ threadId, paneId }` for the current shell
  (read from `COLLAB_THREAD_ID` / `COLLAB_PANE_ID` env vars set by the
  app when it spawned the pane). Returns nulls when run outside a
  thread pane.
- `list_threads` — list all threads with their pane trees + active thread.
- `add_pane` — add a terminal/browser/note pane to a thread by splitting
  its focused pane (`orientation`: `"v"` = right, `"h"` = down).
- `close_thread` — close a thread; kills any PTY sessions in its panes.
- `rename_thread` — rename a thread.

## How it works

The Collaborator app exposes a JSON-RPC server on a Unix socket. The
socket path is written to `~/.collaborator/socket-path` while the app is
running. This MCP server reads that file, opens the socket per request,
and forwards tool calls to the app.

When a thread terminal pane is spawned, the app exports
`COLLAB_THREAD_ID` and `COLLAB_PANE_ID` into the shell's environment.
Any agent launched in that shell (Claude Code, codex, etc.) inherits
the env, and child MCP processes inherit it too — so `identify_self`
"just works" without any handshake.

## Wiring the MCP into Claude Code

Add this to your Claude Code MCP config (`~/.claude/mcp.json`, or run
`/mcp add` in Claude Code):

```json
{
  "mcpServers": {
    "collab-threads": {
      "command": "node",
      "args": [
        "/Users/andrewheumann/Dev/collab-public/collab-electron/mcp/collab-threads-mcp.mjs"
      ]
    }
  }
}
```

Adjust the path if your checkout lives elsewhere. The server speaks
stdio, has zero npm dependencies, and exits cleanly when stdin closes.

## Smoke test (without an MCP client)

```bash
# Start the Collaborator app first (bun run dev or open the .app).
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | node ./mcp/collab-threads-mcp.mjs
```

You should see a JSON response listing the five tools above.
