import { ipcMain, type BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { registerMethod } from "./json-rpc-server";

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const pending = new Map<string, PendingRequest>();
const REQUEST_TIMEOUT_MS = 10_000;

let shellWindow: BrowserWindow | null = null;

function sendToShell(
  method: string,
  params: unknown,
): Promise<unknown> {
  if (!shellWindow || shellWindow.isDestroyed()) {
    return Promise.reject(new Error("Shell window not available"));
  }
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`threads RPC timed out: ${method}`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(requestId, { resolve, reject, timer });
    shellWindow!.webContents.send("threads:rpc-request", {
      requestId,
      method,
      params,
    });
  });
}

export function registerThreadsRpc(win: BrowserWindow): void {
  shellWindow = win;

  ipcMain.on(
    "threads:rpc-response",
    (_event, response: {
      requestId: string;
      result?: unknown;
      error?: { code: number; message: string };
    }) => {
      const entry = pending.get(response.requestId);
      if (!entry) return;
      pending.delete(response.requestId);
      clearTimeout(entry.timer);
      if (response.error) {
        entry.reject(new Error(response.error.message));
      } else {
        entry.resolve(response.result ?? null);
      }
    },
  );

  registerMethod(
    "threads.list",
    () => sendToShell("list", {}),
    {
      description:
        "List all threads with their pane trees and the active thread id",
      params: {},
    },
  );

  registerMethod(
    "threads.addPane",
    (params) => sendToShell("addPane", params),
    {
      description:
        "Add a new pane to a thread. Splits the thread's currently focused " +
        "pane horizontally (h, top/bottom) or vertically (v, left/right).",
      params: {
        threadId: "ID of the thread to add a pane to",
        kind: "Pane kind: 'terminal' | 'browser' | 'note'",
        orientation: "(optional) 'h' or 'v'. Default 'v' (split right)",
        url: "(optional, browser only) URL to open in the new pane",
        filePath: "(optional, note only) absolute file path",
      },
    },
  );

  registerMethod(
    "threads.closeThread",
    (params) => sendToShell("closeThread", params),
    {
      description: "Close a thread and dispose its panes (PTYs are killed)",
      params: { threadId: "ID of the thread to close" },
    },
  );

  registerMethod(
    "threads.renameThread",
    (params) => sendToShell("renameThread", params),
    {
      description: "Rename a thread (sets userRenamed = true)",
      params: {
        threadId: "ID of the thread to rename",
        title: "New title",
      },
    },
  );

  registerMethod(
    "threads.setPaneStatus",
    (params) => sendToShell("setPaneStatus", params),
    {
      description:
        "Set the Claude status (idle | busy | waiting) for a pane. The " +
        "thread-level status dot reflects the most severe pane status " +
        "(waiting > busy > idle).",
      params: {
        paneId: "ID of the pane (use COLLAB_PANE_ID env to identify self)",
        status: "'idle' | 'busy' | 'waiting'",
      },
    },
  );

  registerMethod(
    "threads.setPaneWorktree",
    (params) => sendToShell("setPaneWorktree", params),
    {
      description:
        "Record the worktree a terminal pane was last entered into (via " +
        "`worktree <name>`). On restart, if the pane's PTY session is gone, " +
        "a fresh terminal re-runs `worktree <name>` to restore it. Pass an " +
        "empty/omitted worktree to clear.",
      params: {
        paneId: "ID of the pane (use COLLAB_PANE_ID env to identify self)",
        worktree: "Worktree name, or empty string to clear",
      },
    },
  );
}
