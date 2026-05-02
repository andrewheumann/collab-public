#!/usr/bin/env node
/**
 * MCP server exposing Collaborator thread/pane controls to AI agents.
 *
 * Talks to the running Collaborator app via its JSON-RPC Unix socket
 * (path discovered from ~/.collaborator/socket-path).
 *
 * Tools:
 *   - identify_self     — return COLLAB_THREAD_ID / COLLAB_PANE_ID env
 *   - list_threads      — list all threads with their pane trees
 *   - add_pane          — add a pane (terminal/browser/note) to a thread
 *   - close_thread      — close a thread
 *   - rename_thread     — rename a thread
 *
 * Zero-dependency: implements the minimal MCP stdio protocol directly.
 */

import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";

const COLLAB_DIR = join(homedir(), ".collaborator");
const SOCKET_FILE = join(COLLAB_DIR, "socket-path");

// -- JSON-RPC client → Collaborator -----------------------------------

function readSocketPath() {
  try {
    return readFileSync(SOCKET_FILE, "utf-8").trim();
  } catch {
    throw new Error("Collaborator is not running (no socket-path file)");
  }
}

function callCollab(method, params = {}) {
  return new Promise((resolve, reject) => {
    const socketPath = readSocketPath();
    const payload =
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n";
    const sock = createConnection(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Collaborator RPC timeout"));
    }, 10_000);
    sock.on("connect", () => sock.write(payload));
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      clearTimeout(timer);
      sock.destroy();
      let resp;
      try {
        resp = JSON.parse(buf.slice(0, nl));
      } catch (e) {
        reject(new Error("Invalid response from Collaborator"));
        return;
      }
      if (resp.error) reject(new Error(resp.error.message ?? "RPC error"));
      else resolve(resp.result);
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// -- Tool implementations ---------------------------------------------

const TOOLS = {
  identify_self: {
    description:
      "Return the Collaborator thread and pane IDs for the current shell. " +
      "Reads COLLAB_THREAD_ID / COLLAB_PANE_ID env vars set by the app when " +
      "the terminal pane was spawned. Returns nulls if not running inside a " +
      "thread terminal pane.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({
      threadId: process.env.COLLAB_THREAD_ID ?? null,
      paneId: process.env.COLLAB_PANE_ID ?? process.env.COLLAB_TILE_ID ?? null,
    }),
  },

  list_threads: {
    description: "List all threads with their pane trees and the active thread id.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => callCollab("threads.list"),
  },

  add_pane: {
    description:
      "Add a new pane to a thread. The pane is created by splitting the " +
      "thread's currently focused pane in the given orientation.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread to add a pane to" },
        kind: {
          type: "string",
          enum: ["terminal", "browser", "note"],
          description: "Pane kind",
        },
        orientation: {
          type: "string",
          enum: ["h", "v"],
          description: "'v' = split right (default); 'h' = split down",
        },
        url: {
          type: "string",
          description: "Browser URL to open (browser kind only)",
        },
        filePath: {
          type: "string",
          description: "Note file path (note kind only)",
        },
      },
      required: ["threadId", "kind"],
      additionalProperties: false,
    },
    handler: async (args) => callCollab("threads.addPane", args),
  },

  close_thread: {
    description: "Close a thread. Kills any PTY sessions in its panes.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread to close" },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
    handler: async (args) => callCollab("threads.closeThread", args),
  },

  rename_thread: {
    description: "Rename a thread (sets userRenamed = true).",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread to rename" },
        title: { type: "string", description: "New title" },
      },
      required: ["threadId", "title"],
      additionalProperties: false,
    },
    handler: async (args) => callCollab("threads.renameThread", args),
  },

  set_status: {
    description:
      "Set this pane's status indicator: 'busy' (working), 'waiting' " +
      "(needs user input), or 'idle'. The thread sidebar dot reflects the " +
      "most severe status across all panes (waiting > busy > idle). " +
      "Defaults paneId to the current shell's COLLAB_PANE_ID env when " +
      "omitted.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["idle", "busy", "waiting"],
          description: "New status",
        },
        paneId: {
          type: "string",
          description:
            "(optional) Pane ID to set status on. Defaults to this shell's " +
            "COLLAB_PANE_ID env var.",
        },
      },
      required: ["status"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const paneId =
        args.paneId ??
        process.env.COLLAB_PANE_ID ??
        process.env.COLLAB_TILE_ID;
      if (!paneId) {
        throw new Error(
          "no paneId given and COLLAB_PANE_ID env not set " +
          "(this tool must run inside a Collaborator thread terminal pane, " +
          "or you must pass paneId explicitly)",
        );
      }
      return callCollab("threads.setPaneStatus", { paneId, status: args.status });
    },
  },
};

// -- Minimal MCP stdio server -----------------------------------------

const SERVER_INFO = {
  name: "collab-threads",
  version: "0.1.0",
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function ok(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handle(req) {
  const { id, method, params } = req;
  try {
    if (method === "initialize") {
      ok(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === "notifications/initialized") {
      // No response for notifications.
      return;
    }
    if (method === "tools/list") {
      ok(id, {
        tools: Object.entries(TOOLS).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;
    }
    if (method === "tools/call") {
      const { name, arguments: args } = params ?? {};
      const tool = TOOLS[name];
      if (!tool) { fail(id, -32601, `unknown tool: ${name}`); return; }
      const result = await tool.handler(args ?? {});
      ok(id, {
        content: [
          { type: "text", text: JSON.stringify(result, null, 2) },
        ],
      });
      return;
    }
    if (method === "ping") { ok(id, {}); return; }
    fail(id, -32601, `unsupported method: ${method}`);
  } catch (err) {
    fail(id, -32603, err?.message || String(err));
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch {
    fail(null, -32700, "parse error");
    return;
  }
  // Notifications (no id) still need to be processed.
  void handle(req);
});
rl.on("close", () => process.exit(0));
