import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as crypto from "node:crypto";
import { COLLAB_DIR } from "./paths";

const STATE_DIR = COLLAB_DIR;
const STATE_FILE = join(STATE_DIR, "threads-state.json");

type PaneKind = "terminal" | "note" | "browser";

interface Pane {
  id: string;
  kind: PaneKind;
  ptySessionId?: string;
  filePath?: string;
  url?: string;
}

interface SplitNode {
  kind: "split";
  orientation: "h" | "v";
  ratio: number;
  a: SplitNode | Pane;
  b: SplitNode | Pane;
}

type Node = SplitNode | Pane;

interface Thread {
  id: string;
  title: string;
  root: Node;
  activePaneId?: string;
}

interface ThreadsState {
  version: 1;
  threads: Thread[];
  activeThreadId: string | null;
}

export async function loadState(): Promise<ThreadsState | null> {
  try {
    const raw = await readFile(STATE_FILE, "utf-8");
    const state = JSON.parse(raw) as ThreadsState;
    if (state.version !== 1) return null;
    if (!Array.isArray(state.threads)) return null;
    return state;
  } catch {
    return null;
  }
}

export async function saveState(state: ThreadsState): Promise<void> {
  if (!existsSync(STATE_DIR)) {
    await mkdir(STATE_DIR, { recursive: true });
  }
  const tmp = join(
    tmpdir(),
    `threads-state-${crypto.randomUUID()}.json`,
  );
  const json = JSON.stringify(state, null, 2);
  await writeFile(tmp, json, "utf-8");
  await rename(tmp, STATE_FILE);
}

/**
 * Returns the directory used for thread-scoped scratchpad files (notes).
 * Each thread's notes live in `<COLLAB_DIR>/threads/<threadId>/`.
 */
export function getThreadsScratchDir(threadId: string): string {
  return join(STATE_DIR, "threads", threadId);
}
