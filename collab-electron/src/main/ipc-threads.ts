import { ipcMain, type BrowserWindow } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as threadsPersistence from "./threads-persistence";

interface IpcContext {
  mainWindow: () => BrowserWindow | null;
  forwardToWebview: (
    target: string,
    channel: string,
    ...args: unknown[]
  ) => void;
}

export function registerThreadsHandlers(_ctx: IpcContext): void {
  ipcMain.handle("threads:load-state", async () =>
    threadsPersistence.loadState(),
  );

  ipcMain.handle(
    "threads:save-state",
    async (_event, state) => threadsPersistence.saveState(state),
  );

  // Ensure a scratchpad note file exists for a given (threadId, paneId).
  // Returns the absolute file path. Used by note panes that default to a
  // thread-local scratchpad when no file is chosen.
  ipcMain.handle(
    "threads:ensure-scratch-note",
    async (
      _event,
      { threadId, paneId }: { threadId: string; paneId: string },
    ) => {
      const dir = threadsPersistence.getThreadsScratchDir(threadId);
      if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true });
      }
      const filePath = join(dir, `${paneId}.md`);
      if (!existsSync(filePath)) {
        await writeFile(filePath, "", "utf-8");
      }
      return filePath;
    },
  );
}
