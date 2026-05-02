import { describe, test, expect } from "bun:test";
import {
  emptyState,
  splitPane,
  closePane,
  replacePane,
  setRatio,
  findPane,
  findParent,
  listPanes,
  aggregateClaudeState,
  nextFocusAfterClose,
  paneCount,
  isSplit,
  isPane,
} from "./threads-state.js";

// Helpers to keep tests terse. Pane IDs are stable strings so we can assert
// tree shape without depending on the runtime ID generator.

function pane(id: string, extra: Record<string, unknown> = {}) {
  return { id, kind: "terminal", ...extra } as any;
}

function browserPane(id: string, url: string) {
  return { id, kind: "browser", url } as any;
}

// -- emptyState --

describe("emptyState", () => {
  test("returns a fresh empty state", () => {
    const s = emptyState();
    expect(s.version).toBe(1);
    expect(s.threads).toEqual([]);
    expect(s.activeThreadId).toBeNull();
  });
});

// -- splitPane --

describe("splitPane", () => {
  test("splitting a single-pane root produces a split with the original on side a", () => {
    const root = pane("p1");
    const newPane = pane("p2");
    const next = splitPane(root, "p1", "v", newPane) as any;
    expect(isSplit(next)).toBe(true);
    expect(next.orientation).toBe("v");
    expect(next.ratio).toBe(0.5);
    expect(next.a.id).toBe("p1");
    expect(next.b.id).toBe("p2");
  });

  test("splitting a nested pane only mutates that subtree", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: pane("p2"),
    } as any;
    const next = splitPane(root, "p2", "h", pane("p3")) as any;
    expect(next.a.id).toBe("p1");
    expect(isSplit(next.b)).toBe(true);
    expect(next.b.orientation).toBe("h");
    expect(next.b.a.id).toBe("p2");
    expect(next.b.b.id).toBe("p3");
  });

  test("does not mutate the input tree", () => {
    const root = pane("p1");
    splitPane(root, "p1", "v", pane("p2"));
    expect(isPane(root)).toBe(true);
  });

  test("no-op when paneId is not found", () => {
    const root = pane("p1");
    const next = splitPane(root, "missing", "v", pane("p2"));
    expect(next).toBe(root);
  });
});

// -- closePane --

describe("closePane", () => {
  test("closing the only pane returns null", () => {
    const root = pane("p1");
    expect(closePane(root, "p1")).toBeNull();
  });

  test("closing a leaf collapses the split to its sibling", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: pane("p2"),
    } as any;
    const next = closePane(root, "p1") as any;
    expect(isPane(next)).toBe(true);
    expect(next.id).toBe("p2");
  });

  test("collapses nested split correctly", () => {
    const inner = {
      kind: "split",
      orientation: "h",
      ratio: 0.5,
      a: pane("p2"),
      b: pane("p3"),
    } as any;
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: inner,
    } as any;
    const next = closePane(root, "p3") as any;
    expect(next.b.id).toBe("p2");
    expect(next.a.id).toBe("p1");
  });

  test("returns same root when paneId is not found", () => {
    const root = pane("p1");
    expect(closePane(root, "missing")).toBe(root);
  });
});

// -- replacePane --

describe("replacePane", () => {
  test("replaces a pane preserving tree structure", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: pane("p2"),
    } as any;
    const replacement = browserPane("p2-new", "https://example.com");
    const next = replacePane(root, "p2", replacement) as any;
    expect(next.a.id).toBe("p1");
    expect(next.b.id).toBe("p2-new");
    expect(next.b.kind).toBe("browser");
    expect(next.b.url).toBe("https://example.com");
  });

  test("replacing root single pane works", () => {
    const root = pane("p1");
    const replacement = browserPane("p1-new", "https://x");
    const next = replacePane(root, "p1", replacement) as any;
    expect(next.id).toBe("p1-new");
  });
});

// -- setRatio --

describe("setRatio", () => {
  test("clamps ratio to [0.1, 0.9]", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: pane("p2"),
    } as any;
    expect((setRatio(root, [], 0.0) as any).ratio).toBe(0.1);
    expect((setRatio(root, [], 1.0) as any).ratio).toBe(0.9);
    expect((setRatio(root, [], 0.7) as any).ratio).toBe(0.7);
  });

  test("updates a nested split via path", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: {
        kind: "split",
        orientation: "h",
        ratio: 0.5,
        a: pane("p2"),
        b: pane("p3"),
      },
    } as any;
    const next = setRatio(root, ["b"], 0.3) as any;
    expect(next.ratio).toBe(0.5);
    expect(next.b.ratio).toBe(0.3);
  });
});

// -- findPane / findParent / listPanes --

describe("findPane / findParent / listPanes", () => {
  const tree = {
    kind: "split",
    orientation: "v",
    ratio: 0.5,
    a: pane("p1"),
    b: {
      kind: "split",
      orientation: "h",
      ratio: 0.5,
      a: pane("p2"),
      b: pane("p3"),
    },
  } as any;

  test("listPanes returns left-to-right depth-first", () => {
    expect(listPanes(tree).map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
  });

  test("findPane locates by id", () => {
    expect(findPane(tree, "p2")?.id).toBe("p2");
    expect(findPane(tree, "missing")).toBeNull();
  });

  test("findParent returns the enclosing split and side", () => {
    const fp = findParent(tree, "p3");
    expect(fp).not.toBeNull();
    expect(fp!.side).toBe("b");
    expect(fp!.parent.orientation).toBe("h");
  });

  test("findParent returns null for root pane", () => {
    expect(findParent(pane("only"), "only")).toBeNull();
  });
});

// -- aggregateClaudeState --

describe("aggregateClaudeState", () => {
  test("returns idle when no terminals are busy", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1", { ptySessionId: "s1" }),
      b: pane("p2", { ptySessionId: "s2" }),
    } as any;
    const states = new Map<string, "idle" | "busy" | "waiting">([
      ["s1", "idle"],
      ["s2", "idle"],
    ]);
    expect(aggregateClaudeState(root, states)).toBe("idle");
  });

  test("returns busy when any terminal is busy", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1", { ptySessionId: "s1" }),
      b: pane("p2", { ptySessionId: "s2" }),
    } as any;
    const states = new Map([
      ["s1", "idle"],
      ["s2", "busy"],
    ]);
    expect(aggregateClaudeState(root, states as any)).toBe("busy");
  });

  test("waiting wins over busy", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1", { ptySessionId: "s1" }),
      b: pane("p2", { ptySessionId: "s2" }),
    } as any;
    const states = new Map([
      ["s1", "busy"],
      ["s2", "waiting"],
    ]);
    expect(aggregateClaudeState(root, states as any)).toBe("waiting");
  });

  test("ignores non-terminal panes", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: browserPane("p1", "https://x"),
      b: pane("p2", { ptySessionId: "s2" }),
    } as any;
    const states = new Map([["s2", "idle"]]);
    expect(aggregateClaudeState(root, states as any)).toBe("idle");
  });

  test("ignores terminal panes without a sessionId", () => {
    const root = pane("p1") as any;
    expect(aggregateClaudeState(root, new Map())).toBe("idle");
  });
});

// -- nextFocusAfterClose --

describe("nextFocusAfterClose", () => {
  test("returns the sibling pane after closing a leaf", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: pane("p2"),
    } as any;
    expect(nextFocusAfterClose(root, "p1")).toBe("p2");
  });

  test("returns the first leaf of the sibling subtree", () => {
    const root = {
      kind: "split",
      orientation: "v",
      ratio: 0.5,
      a: pane("p1"),
      b: {
        kind: "split",
        orientation: "h",
        ratio: 0.5,
        a: pane("p2"),
        b: pane("p3"),
      },
    } as any;
    expect(nextFocusAfterClose(root, "p1")).toBe("p2");
  });

  test("returns null when closing the only pane", () => {
    expect(nextFocusAfterClose(pane("p1"), "p1")).toBeNull();
  });
});

// -- paneCount --

describe("paneCount", () => {
  test("counts panes in a thread", () => {
    const thread = {
      id: "t1",
      title: "Thread 1",
      root: {
        kind: "split",
        orientation: "v",
        ratio: 0.5,
        a: pane("p1"),
        b: pane("p2"),
      },
    } as any;
    expect(paneCount(thread)).toBe(2);
  });

  test("returns 1 for a single-pane thread", () => {
    const thread = { id: "t1", title: "T", root: pane("p1") } as any;
    expect(paneCount(thread)).toBe(1);
  });
});
