/**
 * Pure tree operations for the threads / split-pane view.
 *
 * @typedef {'terminal' | 'note' | 'browser'} PaneKind
 *
 * @typedef {Object} Pane
 * @property {string} id
 * @property {PaneKind} kind
 * @property {string} [ptySessionId] - terminal only
 * @property {string} [worktree]     - terminal only; name of the worktree this pane was last entered into via `worktree <name>`, used to re-enter it after the PTY session is lost (e.g. machine restart)
 * @property {string} [filePath]     - note only
 * @property {string} [url]          - browser only
 *
 * @typedef {Object} SplitNode
 * @property {'split'} kind
 * @property {'h' | 'v'} orientation - 'v' = vertical divider (left/right); 'h' = horizontal divider (top/bottom)
 * @property {number} ratio - first child fraction in [0.1, 0.9]
 * @property {Node} a
 * @property {Node} b
 *
 * @typedef {SplitNode | Pane} Node
 *
 * @typedef {Object} Thread
 * @property {string} id
 * @property {string} title
 * @property {Node} root
 * @property {string} [activePaneId]
 *
 * @typedef {Object} ThreadsState
 * @property {1} version
 * @property {Thread[]} threads
 * @property {string | null} activeThreadId
 */

/** @returns {ThreadsState} */
export function emptyState() {
	return { version: 1, threads: [], activeThreadId: null };
}

let paneCounter = 0;
let threadCounter = 0;

/** @param {PaneKind} kind */
export function generatePaneId(kind) {
	paneCounter++;
	return `pane-${kind}-${Date.now()}-${paneCounter}`;
}

export function generateThreadId() {
	threadCounter++;
	return `thread-${Date.now()}-${threadCounter}`;
}

/**
 * @param {Node} node
 * @returns {node is SplitNode}
 */
export function isSplit(node) {
	return node && node.kind === "split";
}

/**
 * @param {Node} node
 * @returns {node is Pane}
 */
export function isPane(node) {
	return node && node.kind !== "split";
}

/**
 * Walks the tree and returns all panes in left-to-right, depth-first order.
 * @param {Node} root
 * @returns {Pane[]}
 */
export function listPanes(root) {
	/** @type {Pane[]} */
	const out = [];
	function walk(/** @type {Node} */ n) {
		if (!n) return;
		if (isSplit(n)) {
			walk(n.a);
			walk(n.b);
		} else {
			out.push(n);
		}
	}
	walk(root);
	return out;
}

/**
 * @param {Node} root
 * @param {string} paneId
 * @returns {Pane | null}
 */
export function findPane(root, paneId) {
	for (const p of listPanes(root)) {
		if (p.id === paneId) return p;
	}
	return null;
}

/**
 * Returns the parent split of the pane with the given id and which side
 * the pane sits on. Returns null when the pane is the root.
 * @param {Node} root
 * @param {string} paneId
 * @returns {{ parent: SplitNode, side: 'a' | 'b' } | null}
 */
export function findParent(root, paneId) {
	if (!isSplit(root)) return null;
	function walk(/** @type {SplitNode} */ split) {
		if (isPane(split.a) && split.a.id === paneId) {
			return { parent: split, side: /** @type {'a'} */ ("a") };
		}
		if (isPane(split.b) && split.b.id === paneId) {
			return { parent: split, side: /** @type {'b'} */ ("b") };
		}
		if (isSplit(split.a)) {
			const r = walk(/** @type {SplitNode} */ (split.a));
			if (r) return r;
		}
		if (isSplit(split.b)) {
			const r = walk(/** @type {SplitNode} */ (split.b));
			if (r) return r;
		}
		return null;
	}
	return walk(/** @type {SplitNode} */ (root));
}

/**
 * Splits the pane with `paneId` by inserting a new pane beside it.
 * Returns a new root tree (does not mutate input). The original pane stays
 * on side "a" (top/left) and the new pane goes to side "b" (bottom/right).
 *
 * @param {Node} root
 * @param {string} paneId - the focused pane that gets split
 * @param {'h' | 'v'} orientation
 * @param {Pane} newPane
 * @returns {Node} new root
 */
export function splitPane(root, paneId, orientation, newPane) {
	function replace(/** @type {Node} */ n) {
		if (isPane(n) && n.id === paneId) {
			/** @type {SplitNode} */
			const split = {
				kind: "split",
				orientation,
				ratio: 0.5,
				a: n,
				b: newPane,
			};
			return split;
		}
		if (isSplit(n)) {
			return {
				...n,
				a: replace(n.a),
				b: replace(n.b),
			};
		}
		return n;
	}
	return replace(root);
}

/**
 * Removes the pane and collapses its parent split (the sibling takes the
 * parent's position). Returns the new root, or null if the removed pane was
 * the only one in the tree.
 *
 * @param {Node} root
 * @param {string} paneId
 * @returns {Node | null}
 */
export function closePane(root, paneId) {
	if (isPane(root)) {
		return root.id === paneId ? null : root;
	}
	function walk(/** @type {Node} */ n) {
		if (isPane(n)) return n;
		const split = /** @type {SplitNode} */ (n);
		if (isPane(split.a) && split.a.id === paneId) return split.b;
		if (isPane(split.b) && split.b.id === paneId) return split.a;
		const newA = walk(split.a);
		const newB = walk(split.b);
		if (newA === split.a && newB === split.b) return split;
		return { ...split, a: newA, b: newB };
	}
	return walk(root);
}

/**
 * Replaces the pane with `paneId` with `replacement` (used for kind conversion).
 * @param {Node} root
 * @param {string} paneId
 * @param {Pane} replacement
 * @returns {Node}
 */
export function replacePane(root, paneId, replacement) {
	function walk(/** @type {Node} */ n) {
		if (isPane(n)) return n.id === paneId ? replacement : n;
		const split = /** @type {SplitNode} */ (n);
		const a = walk(split.a);
		const b = walk(split.b);
		if (a === split.a && b === split.b) return split;
		return { ...split, a, b };
	}
	return walk(root);
}

/**
 * Updates the ratio on the split node identified by tree path.
 * Path is an array of 'a' | 'b' steps from root to the target split.
 * @param {Node} root
 * @param {Array<'a' | 'b'>} path
 * @param {number} ratio
 * @returns {Node}
 */
export function setRatio(root, path, ratio) {
	const clamped = Math.max(0.1, Math.min(0.9, ratio));
	function walk(/** @type {Node} */ n, /** @type {number} */ i) {
		if (!isSplit(n)) return n;
		if (i >= path.length) return { ...n, ratio: clamped };
		const step = path[i];
		const child = step === "a" ? n.a : n.b;
		const updated = walk(child, i + 1);
		if (updated === child) return n;
		return { ...n, [step]: updated };
	}
	return walk(root, 0);
}

/**
 * Aggregates Claude state across all terminal panes in the tree.
 * Returns "waiting" if any terminal is waiting, else "busy" if any is busy,
 * else "idle".
 *
 * @param {Node} root
 * @param {Map<string, 'idle' | 'waiting' | 'busy'> | Record<string, string>} stateBySession
 * @returns {'idle' | 'waiting' | 'busy'}
 */
export function aggregateClaudeState(root, stateBySession) {
	const get = (/** @type {string} */ id) => {
		if (stateBySession instanceof Map) return stateBySession.get(id);
		return /** @type {Record<string, string>} */ (stateBySession)[id];
	};
	let hasBusy = false;
	for (const pane of listPanes(root)) {
		if (pane.kind !== "terminal" || !pane.ptySessionId) continue;
		const s = get(pane.ptySessionId);
		if (s === "waiting") return "waiting";
		if (s === "busy") hasBusy = true;
	}
	return hasBusy ? "busy" : "idle";
}

/**
 * Picks a sensible "next focused pane" after closing the given pane: the
 * sibling on the closed pane's parent split, or the first pane in the tree
 * if no parent.
 *
 * @param {Node} rootBeforeClose
 * @param {string} closedPaneId
 * @returns {string | null}
 */
export function nextFocusAfterClose(rootBeforeClose, closedPaneId) {
	const parent = findParent(rootBeforeClose, closedPaneId);
	if (parent) {
		const sibling = parent.side === "a" ? parent.parent.b : parent.parent.a;
		const firstPane = listPanes(sibling)[0];
		if (firstPane) return firstPane.id;
	}
	return null;
}

/** @param {Thread} thread */
export function paneCount(thread) {
	return listPanes(thread.root).length;
}
