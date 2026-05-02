import { Plus, Stack } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";

type ClaudeState = "idle" | "waiting" | "busy";

interface ThreadEntry {
  id: string;
  title: string;
  paneCount: number;
  claudeState: ClaudeState | null;
}

function isThreadEntry(value: unknown): value is ThreadEntry {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.title === "string" &&
    typeof e.paneCount === "number"
  );
}

function ThreadEntryRow({
  entry,
  focused,
  isRenaming,
  renameValue,
  dragging,
  dropPosition,
  onClick,
  onContextMenu,
  onRenameChange,
  onRenameConfirm,
  onRenameCancel,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: {
  entry: ThreadEntry;
  focused: boolean;
  isRenaming: boolean;
  renameValue: string;
  dragging: boolean;
  dropPosition: "above" | "below" | null;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onRenameChange: (value: string) => void;
  onRenameConfirm: () => void;
  onRenameCancel: () => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isRenaming) {
      inputRef.current?.select();
    }
  }, [isRenaming]);

  const className = [
    "thread-entry",
    focused ? "focused" : "",
    dragging ? "dragging" : "",
    dropPosition === "above" ? "drop-above" : "",
    dropPosition === "below" ? "drop-below" : "",
  ].filter(Boolean).join(" ");

  return (
    <div
      className={className}
      onClick={onClick}
      onContextMenu={onContextMenu}
      draggable={!isRenaming}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <div className="thread-icon">
        <Stack size={14} weight="regular" style={{ color: "#7aab6e" }} />
      </div>
      {entry.claudeState && entry.claudeState !== "idle" && (
        <div
          className={`thread-claude-dot claude-${entry.claudeState}`}
          title={
            entry.claudeState === "waiting"
              ? "Waiting for input"
              : "Running"
          }
        />
      )}
      {isRenaming ? (
        <input
          ref={inputRef}
          className="thread-rename-input"
          value={renameValue}
          onChange={(e) => onRenameChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onRenameConfirm();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onRenameCancel();
            }
          }}
          onBlur={onRenameConfirm}
          onClick={(e) => e.stopPropagation()}
        />
      ) : (
        <>
          <div className="thread-title">{entry.title}</div>
          <div className="thread-pane-count">
            {entry.paneCount}
          </div>
        </>
      )}
    </div>
  );
}

function App() {
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<
    { id: string; position: "above" | "below" } | null
  >(null);

  useEffect(() => {
    const cleanup = window.api.onThreadsListMessage(
      (channel: string, ...args: unknown[]) => {
        if (channel === "threads-list:init") {
          const threads = Array.isArray(args[0])
            ? args[0].filter(isThreadEntry)
            : [];
          setEntries(threads);
        } else if (channel === "threads-list:add") {
          const t = args[0];
          if (!isThreadEntry(t)) return;
          setEntries((prev) => [
            ...prev.filter((e) => e.id !== t.id),
            t,
          ]);
        } else if (channel === "threads-list:remove") {
          const id = args[0] as string;
          setEntries((prev) => prev.filter((e) => e.id !== id));
        } else if (channel === "threads-list:update") {
          const t = args[0];
          if (!isThreadEntry(t)) return;
          setEntries((prev) =>
            prev.map((e) => (e.id === t.id ? t : e)),
          );
        } else if (channel === "threads-list:focus") {
          setFocusedId(args[0] as string | null);
        }
      },
    );

    return () => {
      cleanup();
    };
  }, []);

  const handleClick = useCallback((id: string) => {
    setFocusedId(id);
    window.api.sendToHost("threads-list:focus-thread", id);
  }, []);

  const handleNewThread = useCallback(() => {
    window.api.sendToHost("threads-list:new-thread");
  }, []);

  const handleContextMenu = useCallback(
    async (id: string, e: React.MouseEvent) => {
      e.preventDefault();
      const selected = await window.api.showContextMenu([
        { id: "rename", label: "Rename" },
        { id: "close", label: "Close Thread" },
      ]);
      if (selected === "rename") {
        const entry = entries.find((en) => en.id === id);
        if (entry) {
          setRenameValue(entry.title);
          setRenamingId(id);
        }
      } else if (selected === "close") {
        window.api.sendToHost("threads-list:close-thread", id);
      }
    },
    [entries],
  );

  const commitRename = useCallback(
    (id: string) => {
      const trimmed = renameValue.trim();
      window.api.sendToHost("threads-list:rename-thread", id, trimmed);
      setRenamingId(null);
      setRenameValue("");
    },
    [renameValue],
  );

  const cancelRename = useCallback(() => {
    setRenamingId(null);
    setRenameValue("");
  }, []);

  const handleDragStart = useCallback(
    (id: string, e: React.DragEvent) => {
      setDraggingId(id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
    },
    [],
  );

  const handleDragOver = useCallback(
    (id: string, e: React.DragEvent) => {
      if (!draggingId || draggingId === id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const above = e.clientY < rect.top + rect.height / 2;
      setDropTarget({ id, position: above ? "above" : "below" });
    },
    [draggingId],
  );

  const handleDragLeave = useCallback(() => {
    // Only clear if pointer truly leaves; the dragover on a sibling will
    // overwrite this state immediately, so it's safe to clear lazily.
  }, []);

  const handleDrop = useCallback(
    (id: string, e: React.DragEvent) => {
      e.preventDefault();
      const sourceId = draggingId ?? e.dataTransfer.getData("text/plain");
      if (!sourceId || sourceId === id) {
        setDraggingId(null);
        setDropTarget(null);
        return;
      }
      const ids = entries.map((x) => x.id);
      const from = ids.indexOf(sourceId);
      let to = ids.indexOf(id);
      if (from < 0 || to < 0) return;
      if (dropTarget?.position === "below") to += 1;
      // Adjust for removal of source before insertion when source is above target.
      if (from < to) to -= 1;
      ids.splice(from, 1);
      ids.splice(to, 0, sourceId);
      setEntries(
        ids.map((tid) => entries.find((x) => x.id === tid)!).filter(Boolean),
      );
      window.api.sendToHost("threads-list:reorder-threads", ids);
      setDraggingId(null);
      setDropTarget(null);
    },
    [draggingId, entries, dropTarget],
  );

  const handleDragEnd = useCallback(() => {
    setDraggingId(null);
    setDropTarget(null);
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (renamingId) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if (entries.length === 0) return;
      e.preventDefault();
      const dir = e.key === "ArrowUp" ? -1 : 1;
      const currentIdx = entries.findIndex((entry) => entry.id === focusedId);
      const nextIdx =
        currentIdx < 0
          ? 0
          : (currentIdx + dir + entries.length) % entries.length;
      const next = entries[nextIdx];
      if (next) handleClick(next.id);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [entries, focusedId, handleClick, renamingId]);

  return (
    <div className="threads-list">
      <div className="threads-toolbar">
        <span>Threads</span>
        <button
          type="button"
          onClick={handleNewThread}
          title="New thread (Cmd+T)"
        >
          <Plus size={12} weight="bold" /> New
        </button>
      </div>
      {entries.map((entry) => (
        <ThreadEntryRow
          key={entry.id}
          entry={entry}
          focused={entry.id === focusedId}
          isRenaming={entry.id === renamingId}
          renameValue={entry.id === renamingId ? renameValue : ""}
          dragging={entry.id === draggingId}
          dropPosition={
            dropTarget?.id === entry.id ? dropTarget.position : null
          }
          onClick={() => handleClick(entry.id)}
          onContextMenu={(e) => handleContextMenu(entry.id, e)}
          onRenameChange={setRenameValue}
          onRenameConfirm={() => commitRename(entry.id)}
          onRenameCancel={cancelRename}
          onDragStart={(e) => handleDragStart(entry.id, e)}
          onDragOver={(e) => handleDragOver(entry.id, e)}
          onDragLeave={handleDragLeave}
          onDrop={(e) => handleDrop(entry.id, e)}
          onDragEnd={handleDragEnd}
        />
      ))}
      {entries.length === 0 && (
        <div className="threads-empty">
          No threads
          <div className="threads-empty-hint">
            Press Cmd+T to create one
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
