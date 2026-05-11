/**
 * Threads / split-pane manager.
 *
 * Architectural note: pane hosts live as direct children of the `container`
 * element and are positioned absolutely (in percentages of the container).
 * They are created once per pane and NEVER moved or detached for layout
 * changes — splits, closes, ratio drags, conversions, and thread switches
 * all just update CSS or swap inner content. This is essential because
 * Electron <webview> elements reload when detached from the DOM, and
 * terminal sessions / browser nav state must survive layout edits.
 *
 * Dividers are throwaway DOM nodes rebuilt on each layout pass.
 */

import {
	emptyState,
	splitPane,
	closePane,
	replacePane,
	setRatio,
	listPanes,
	findPane,
	aggregateClaudeState,
	nextFocusAfterClose,
	generatePaneId,
	generateThreadId,
	isSplit,
	paneCount,
} from "./threads-state.js";

const DIVIDER_PX = 4;

function basename(p) {
	const i = p.lastIndexOf("/");
	return i >= 0 ? p.slice(i + 1) : p;
}

/**
 * @param {Object} args
 * @param {HTMLElement} args.container - root container the threads view renders into
 * @param {{terminalTile: {src:string,preload:string}, viewer: {src:string,preload:string}}} args.configs
 * @param {(state: import('./threads-state.js').ThreadsState) => void} args.onSaveDebounced
 * @param {(state: import('./threads-state.js').ThreadsState) => void} args.onSaveImmediate
 * @param {() => void} args.onListChanged
 * @param {(threadId: string|null) => void} [args.onActiveThreadChanged]
 * @param {(threadId: string, paneId: string|null) => void} [args.onActivePaneChanged]
 * @param {(threadId: string, paneId: string) => Promise<string>} args.ensureScratchNotePath
 */
export function createThreadsManager({
	container,
	configs,
	onSaveDebounced,
	onSaveImmediate,
	onListChanged,
	onActiveThreadChanged,
	onActivePaneChanged,
	ensureScratchNotePath,
}) {
	/** @type {import('./threads-state.js').ThreadsState} */
	let state = emptyState();

	/** @type {Map<string, { host: HTMLElement, contentWrap: HTMLElement, header: HTMLElement, threadId: string, kind: string, browserWcReady?: Promise<number>, browserDevtoolsOpen?: boolean }>} */
	const paneEls = new Map();

	/** @type {Map<string, "idle"|"busy"|"waiting">} */
	const claudeStateBySession = new Map();

	let saveTimer = null;
	let activeThreadId = null;
	let focusedPaneId = null;

	// Empty-state element (single instance, reused).
	const emptyEl = document.createElement("div");
	emptyEl.className = "thread-empty";
	emptyEl.style.cssText =
		"position:absolute; inset:0; display:flex; align-items:center; " +
		"justify-content:center; color: var(--muted-foreground); " +
		"font-size: 13px; padding: 24px; text-align:center; pointer-events:none;";
	emptyEl.textContent = "No thread selected. Press Cmd+T to create one.";
	container.appendChild(emptyEl);

	// Dividers layer (throwaway DOM rebuilt on each layout). Sits above
	// pane hosts so its hit targets capture pointer events at the boundary.
	const dividerLayer = document.createElement("div");
	dividerLayer.className = "thread-divider-layer";
	dividerLayer.style.cssText =
		"position:absolute; inset:0; pointer-events:none; z-index: 50;";
	container.appendChild(dividerLayer);

	// Container needs to be a positioning context for absolute children.
	if (getComputedStyle(container).position === "static") {
		container.style.position = "relative";
	}

	function debounced() {
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => onSaveDebounced(state), 500);
	}

	function immediate() {
		clearTimeout(saveTimer);
		onSaveImmediate(state);
	}

	function getActiveThread() {
		if (!activeThreadId) return null;
		return state.threads.find((t) => t.id === activeThreadId) ?? null;
	}

	function getThread(threadId) {
		return state.threads.find((t) => t.id === threadId) ?? null;
	}

	// -- Pane content (webview / browser bar / note) --------------------

	function createTerminalPaneContent(pane, threadId) {
		const wv = document.createElement("webview");
		const cfg = configs.terminalTile;
		const params = new URLSearchParams();
		params.set("tileId", pane.id);
		params.set("threadId", threadId);
		if (pane.ptySessionId) {
			params.set("sessionId", pane.ptySessionId);
			params.set("restored", "1");
		}
		if (pane.worktree) params.set("worktree", pane.worktree);
		const qs = params.toString();
		wv.setAttribute("src", qs ? `${cfg.src}?${qs}` : cfg.src);
		wv.setAttribute("preload", cfg.preload);
		wv.setAttribute(
			"webpreferences", "contextIsolation=yes, sandbox=yes",
		);
		wv.style.cssText = "width:100%; height:100%; border:none;";

		wv.addEventListener("ipc-message", (event) => {
			if (event.channel === "pty-session-id") {
				pane.ptySessionId = event.args[0];
				immediate();
				onListChanged?.();
			}
			if (event.channel === "pty-cwd-changed") {
				const cwd = event.args[1];
				if (cwd) maybeUpdateThreadAutoTitle(threadId, pane.id, cwd);
			}
		});

		return wv;
	}

	// Build a browser pane's header (nav buttons + URL input) and content
	// (the persisted browser webview) together so events on the webview
	// can drive the header. Returns refs the host needs.
	function buildBrowserHostParts(pane) {
		const header = document.createElement("div");
		header.className = "thread-pane-header browser";
		header.style.cssText =
			"display:flex; align-items:center; gap:6px; padding:4px 6px; " +
			"font-size: 11px; color: var(--muted-foreground); " +
			"border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent); " +
			"flex-shrink: 0; -webkit-app-region: no-drag;";

		const navGroup = document.createElement("div");
		navGroup.className = "tile-nav-group";

		const navBack = document.createElement("button");
		navBack.className = "tile-nav-btn";
		navBack.title = "Back";
		navBack.innerHTML = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>`;
		navBack.disabled = true;

		const navForward = document.createElement("button");
		navForward.className = "tile-nav-btn";
		navForward.title = "Forward";
		navForward.innerHTML = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg>`;
		navForward.disabled = true;

		const navReload = document.createElement("button");
		navReload.className = "tile-nav-btn";
		navReload.title = "Reload";
		navReload.innerHTML = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3v4h-4"/><path d="M12.36 10a5 5 0 1 1-.96-5.36L13 7"/></svg>`;

		navGroup.append(navBack, navForward, navReload);

		const urlInput = document.createElement("input");
		urlInput.type = "text";
		urlInput.className = "tile-url-input";
		urlInput.placeholder = "Search or enter URL…";
		urlInput.value = pane.url ?? "";
		if (pane.url) urlInput.readOnly = true;

		urlInput.addEventListener("click", () => {
			if (urlInput.readOnly) {
				urlInput.readOnly = false;
				urlInput.select();
			}
		});
		urlInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				navigate(urlInput.value);
				urlInput.readOnly = true;
				urlInput.blur();
			} else if (e.key === "Escape") {
				urlInput.value = pane.url ?? "";
				urlInput.readOnly = true;
				urlInput.blur();
			}
		});
		urlInput.addEventListener("blur", () => {
			if (!urlInput.readOnly) {
				urlInput.value = pane.url ?? "";
				urlInput.readOnly = true;
			}
		});

		const devtoolsBtn = document.createElement("button");
		devtoolsBtn.className = "tile-nav-btn";
		devtoolsBtn.title = "Toggle DevTools";
		devtoolsBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="4,5 1.5,8 4,11"/><polyline points="12,5 14.5,8 12,11"/><line x1="9.5" y1="3" x2="6.5" y2="13"/></svg>`;
		devtoolsBtn.addEventListener("click", () => void toggleBrowserDevTools(pane.id));

		const actions = buildPaneActions(pane);

		header.append(navGroup, urlInput, devtoolsBtn, actions);
		attachHeaderContextMenu(header, pane);

		// Content: a persistent webview hosted in a positioned wrapper.
		const contentWrap = document.createElement("div");
		contentWrap.className = "thread-pane-content";
		contentWrap.style.cssText =
			"flex:1; min-height:0; position:relative; display:flex;";

		let wv = null;
		function navigate(rawUrl) {
			let url = rawUrl.trim();
			if (!url) return;
			if (!/^https?:\/\//i.test(url)) {
				const isLocal = /^localhost(:|$)/i.test(url) ||
					/^127\.0\.0\.1(:|$)/.test(url);
				url = (isLocal ? "http://" : "https://") + url;
			}
			if (/^(javascript|file|data):/i.test(url)) return;
			pane.url = url;
			urlInput.value = url;
			ensureWebview(url);
			debounced();
		}

		function updateNavState() {
			if (!wv) return;
			navBack.disabled = !wv.canGoBack();
			navForward.disabled = !wv.canGoForward();
		}

		function ensureWebview(url) {
			if (wv) {
				wv.loadURL(url);
				return;
			}
			wv = document.createElement("webview");
			wv.setAttribute("src", url);
			wv.setAttribute("allowpopups", "");
			wv.setAttribute("partition", "persist:browser");
			wv.setAttribute(
				"webpreferences",
				"contextIsolation=yes, sandbox=yes",
			);
			wv.style.cssText =
				"position:absolute; inset:0; width:100%; height:100%; border:none;";
			// Cache the webContentsId once available so devtools toggles
			// (Cmd+Alt+I, header button) can address this pane's webview.
			const browserWcReady = new Promise((resolve) => {
				wv.addEventListener("dom-ready", () => {
					resolve(wv.getWebContentsId());
				}, { once: true });
			});
			queueMicrotask(() => {
				const info = paneEls.get(pane.id);
				if (info) info.browserWcReady = browserWcReady;
			});
			wv.addEventListener("did-navigate", (e) => {
				pane.url = e.url;
				urlInput.value = e.url;
				updateNavState();
				debounced();
			});
			wv.addEventListener("did-navigate-in-page", (e) => {
				if (e.isMainFrame) {
					pane.url = e.url;
					urlInput.value = e.url;
					updateNavState();
					debounced();
				}
			});
			wv.addEventListener("did-stop-loading", updateNavState);
			contentWrap.appendChild(wv);
		}

		navBack.addEventListener("click", () => {
			if (wv?.canGoBack()) wv.goBack();
		});
		navForward.addEventListener("click", () => {
			if (wv?.canGoForward()) wv.goForward();
		});
		navReload.addEventListener("click", () => {
			if (wv?.isLoading()) wv.stop();
			else if (wv) wv.reload();
		});

		if (pane.url) {
			queueMicrotask(() => ensureWebview(pane.url));
		} else {
			queueMicrotask(() => urlInput.focus());
		}

		return { header, contentWrap };
	}

	function createNotePaneContent(pane) {
		const wv = document.createElement("webview");
		const cfg = configs.viewer;
		const filePath = pane.filePath ?? "";
		wv.setAttribute(
			"src",
			`${cfg.src}?tilePath=${encodeURIComponent(filePath)}&tileMode=note`,
		);
		wv.setAttribute("preload", cfg.preload);
		wv.setAttribute(
			"webpreferences", "contextIsolation=yes, sandbox=yes",
		);
		wv.style.cssText = "width:100%; height:100%; border:none;";
		return wv;
	}

	function createPaneContent(pane, threadId) {
		if (pane.kind === "terminal") return createTerminalPaneContent(pane, threadId);
		// Browser content is built together with its header; not used here.
		return createNotePaneContent(pane);
	}

	function paneLabel(pane) {
		if (pane.kind === "terminal") return "Terminal";
		if (pane.kind === "browser") {
			try { return pane.url ? new URL(pane.url).hostname : "Browser"; }
			catch { return "Browser"; }
		}
		if (pane.kind === "note") {
			return pane.filePath ? basename(pane.filePath) : "Note";
		}
		return "Pane";
	}

	function buildPaneActions(pane) {
		const actions = document.createElement("span");
		actions.className = "thread-pane-actions";
		actions.style.cssText = "display:inline-flex; gap:2px; flex-shrink:0;";

		const splitVBtn = makeIconButton(
			"Split right (pick type)", "│",
			() => void pickKindThenSplit("v", pane.id),
		);
		const splitHBtn = makeIconButton(
			"Split down (pick type)", "─",
			() => void pickKindThenSplit("h", pane.id),
		);
		const closeBtn = makeIconButton("Close", "×", () =>
			closeFocusedPane(pane.id),
		);
		closeBtn.style.fontSize = "14px";
		closeBtn.style.lineHeight = "12px";

		actions.append(splitVBtn, splitHBtn, closeBtn);
		return actions;
	}

	function attachHeaderContextMenu(header, pane) {
		header.addEventListener("contextmenu", async (e) => {
			e.preventDefault();
			e.stopPropagation();
			const items = [
				{ id: "split-v", label: "Split Right" },
				{ id: "split-h", label: "Split Down" },
				{ id: "convert-terminal", label: "Convert to Terminal", enabled: pane.kind !== "terminal" },
				{ id: "convert-browser", label: "Convert to Browser", enabled: pane.kind !== "browser" },
				{ id: "convert-note", label: "Convert to Note", enabled: pane.kind !== "note" },
				{ id: "close", label: "Close Pane" },
			];
			const choice = await window.shellApi.showContextMenu(items);
			if (!choice) return;
			if (choice === "split-v") splitFocusedPane("v", pane.id);
			else if (choice === "split-h") splitFocusedPane("h", pane.id);
			else if (choice === "close") closeFocusedPane(pane.id);
			else if (choice === "convert-terminal") void convertPane(pane.id, "terminal");
			else if (choice === "convert-browser") void convertPane(pane.id, "browser");
			else if (choice === "convert-note") void convertPane(pane.id, "note");
		});
	}

	function buildHeader(pane, threadId) {
		const header = document.createElement("div");
		header.className = "thread-pane-header";
		header.style.cssText =
			"display:flex; align-items:center; gap:6px; padding:2px 6px; " +
			"font-size: 11px; color: var(--muted-foreground); " +
			"border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent); " +
			"flex-shrink: 0; -webkit-app-region: no-drag;";

		const title = document.createElement("span");
		title.className = "thread-pane-title";
		title.textContent = paneLabel(pane);
		title.style.cssText =
			"flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;";
		header.appendChild(title);
		header.appendChild(buildPaneActions(pane));
		attachHeaderContextMenu(header, pane);
		void threadId;
		return { header, title };
	}

	function makeIconButton(label, glyph, onClick) {
		const b = document.createElement("button");
		b.type = "button";
		b.title = label;
		b.textContent = glyph;
		b.style.cssText =
			"background:transparent; border:none; color:inherit; cursor:pointer; " +
			"padding:1px 5px; font:inherit; line-height:1; border-radius:3px;";
		b.addEventListener("mouseenter", () => {
			b.style.background = "color-mix(in srgb, currentColor 12%, transparent)";
		});
		b.addEventListener("mouseleave", () => {
			b.style.background = "transparent";
		});
		b.addEventListener("click", (e) => {
			e.stopPropagation();
			onClick();
		});
		return b;
	}

	function ensurePaneHost(pane, threadId) {
		const existing = paneEls.get(pane.id);
		if (existing) return existing;

		const host = document.createElement("div");
		host.className = "thread-pane";
		host.dataset.paneId = pane.id;
		host.dataset.threadId = threadId;
		host.dataset.paneKind = pane.kind;
		host.style.cssText =
			"position:absolute; display:flex; flex-direction:column; " +
			"overflow:hidden; box-sizing:border-box; " +
			"border:1px solid transparent; background: var(--background);";

		let header, contentWrap;
		if (pane.kind === "browser") {
			const parts = buildBrowserHostParts(pane);
			header = parts.header;
			contentWrap = parts.contentWrap;
		} else {
			header = buildHeader(pane, threadId).header;
			contentWrap = document.createElement("div");
			contentWrap.className = "thread-pane-content";
			contentWrap.style.cssText =
				"flex:1; min-height:0; position:relative; display:flex;";
			contentWrap.appendChild(createPaneContent(pane, threadId));
		}

		host.appendChild(header);
		host.appendChild(contentWrap);

		host.addEventListener("mousedown", () => focusPane(pane.id));

		container.appendChild(host);

		const entry = { host, contentWrap, header, threadId, kind: pane.kind };
		paneEls.set(pane.id, entry);
		return entry;
	}

	// -- Layout (absolute positioning from tree) ------------------------

	/** @typedef {{ x:number, y:number, w:number, h:number }} Rect */

	function layoutTree(node, rect, paneRects, dividers, path) {
		if (!isSplit(node)) {
			paneRects.set(node.id, rect);
			return;
		}
		if (node.orientation === "v") {
			// Vertical divider → two columns side-by-side.
			const wA = rect.w * node.ratio;
			const wB = rect.w * (1 - node.ratio);
			layoutTree(node.a, { x: rect.x, y: rect.y, w: wA, h: rect.h }, paneRects, dividers, [...path, "a"]);
			layoutTree(node.b, { x: rect.x + wA, y: rect.y, w: wB, h: rect.h }, paneRects, dividers, [...path, "b"]);
			dividers.push({
				orientation: "v",
				x: rect.x + wA, y: rect.y, w: 0, h: rect.h,
				path,
			});
		} else {
			// Horizontal divider → two rows stacked.
			const hA = rect.h * node.ratio;
			const hB = rect.h * (1 - node.ratio);
			layoutTree(node.a, { x: rect.x, y: rect.y, w: rect.w, h: hA }, paneRects, dividers, [...path, "a"]);
			layoutTree(node.b, { x: rect.x, y: rect.y + hA, w: rect.w, h: hB }, paneRects, dividers, [...path, "b"]);
			dividers.push({
				orientation: "h",
				x: rect.x, y: rect.y + hA, w: rect.w, h: 0,
				path,
			});
		}
	}

	function applyLayout() {
		// Clear dividers.
		dividerLayer.innerHTML = "";

		const t = getActiveThread();
		if (!t) {
			emptyEl.style.display = "flex";
			// Hide all panes.
			for (const [, info] of paneEls) info.host.style.display = "none";
			return;
		}
		emptyEl.style.display = "none";

		/** @type {Map<string, Rect>} */
		const paneRects = new Map();
		/** @type {Array<{orientation:string,x:number,y:number,w:number,h:number,path:Array}>} */
		const dividers = [];
		layoutTree(t.root, { x: 0, y: 0, w: 100, h: 100 }, paneRects, dividers, []);

		// Hide panes that aren't in this thread / aren't placed.
		for (const [paneId, info] of paneEls) {
			if (info.threadId !== t.id || !paneRects.has(paneId)) {
				info.host.style.display = "none";
			}
		}
		// Show + place active panes.
		for (const [paneId, rect] of paneRects) {
			const info = paneEls.get(paneId);
			if (!info) continue;
			info.host.style.display = "flex";
			info.host.style.left = `${rect.x}%`;
			info.host.style.top = `${rect.y}%`;
			info.host.style.width = `${rect.w}%`;
			info.host.style.height = `${rect.h}%`;
		}
		// Build dividers.
		for (const d of dividers) {
			const el = document.createElement("div");
			el.className = "thread-divider";
			const horizontal = d.orientation === "v"; // vertical divider = column split = horizontal cursor
			el.style.cssText =
				"position:absolute; pointer-events:auto; " +
				"background: color-mix(in srgb, currentColor 12%, transparent); " +
				(horizontal
					? `left:${d.x}%; top:${d.y}%; width:0; height:${d.h}%; ` +
						`margin-left:-${DIVIDER_PX / 2}px; padding-left:${DIVIDER_PX}px; ` +
						`cursor: col-resize;`
					: `left:${d.x}%; top:${d.y}%; width:${d.w}%; height:0; ` +
						`margin-top:-${DIVIDER_PX / 2}px; padding-top:${DIVIDER_PX}px; ` +
						`cursor: row-resize;`);
			attachDividerDrag(el, d.path, d.orientation);
			dividerLayer.appendChild(el);
		}

		updateFocusedPaneClasses();
		updatePaneClaudeClasses();
	}

	function attachDividerDrag(el, path, orientation) {
		el.addEventListener("pointerdown", (ev) => {
			ev.preventDefault();
			el.setPointerCapture(ev.pointerId);
			const horizontal = orientation === "v";
			const rect = container.getBoundingClientRect();
			const total = horizontal ? rect.width : rect.height;
			const start = horizontal ? rect.left : rect.top;

			function onMove(e) {
				const cur = horizontal ? e.clientX : e.clientY;
				let frac = (cur - start) / total;
				// frac is the fraction within container; we need to map to
				// the local ratio of the split node at `path`. Compute the
				// node's bounding rect from its parent rect.
				const node = nodeAt(path);
				if (!node) return;
				const localStart = horizontal
					? localXFraction(path) : localYFraction(path);
				const localExtent = horizontal
					? localWidthFraction(path) : localHeightFraction(path);
				let localRatio = (frac - localStart) / localExtent;
				localRatio = Math.max(0.1, Math.min(0.9, localRatio));
				const t = getActiveThread();
				if (!t) return;
				t.root = setRatio(t.root, path, localRatio);
				applyLayout();
			}

			function onUp() {
				try { el.releasePointerCapture(ev.pointerId); } catch {}
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				debounced();
			}

			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
		});
	}

	// Walk the active thread tree to find the node at `path`.
	function nodeAt(path) {
		const t = getActiveThread();
		if (!t) return null;
		let n = t.root;
		for (const step of path) {
			if (!isSplit(n)) return null;
			n = step === "a" ? n.a : n.b;
		}
		return n;
	}

	// Compute the absolute (whole-container) starting fraction for the
	// node at `path`, in either x or y.
	function localFractions(path) {
		const t = getActiveThread();
		if (!t) return { x: 0, y: 0, w: 1, h: 1 };
		let x = 0, y = 0, w = 1, h = 1;
		let n = t.root;
		for (const step of path) {
			if (!isSplit(n)) break;
			if (n.orientation === "v") {
				if (step === "a") {
					w *= n.ratio;
				} else {
					x += w * n.ratio;
					w *= (1 - n.ratio);
				}
			} else {
				if (step === "a") {
					h *= n.ratio;
				} else {
					y += h * n.ratio;
					h *= (1 - n.ratio);
				}
			}
			n = step === "a" ? n.a : n.b;
		}
		return { x, y, w, h };
	}

	function localXFraction(path) { return localFractions(path).x; }
	function localYFraction(path) { return localFractions(path).y; }
	function localWidthFraction(path) { return localFractions(path).w; }
	function localHeightFraction(path) { return localFractions(path).h; }

	// -- Pane lifecycle helpers -----------------------------------------

	function ensureAllPanesForThread(threadId) {
		const t = getThread(threadId);
		if (!t) return;
		for (const p of listPanes(t.root)) {
			ensurePaneHost(p, threadId);
		}
	}

	function disposePaneEl(paneId) {
		const info = paneEls.get(paneId);
		if (!info) return;
		info.host.remove();
		paneEls.delete(paneId);
	}

	function refreshPaneTitle(paneId) {
		const info = paneEls.get(paneId);
		if (!info) return;
		const t = getThread(info.threadId);
		if (!t) return;
		const pane = findPane(t.root, paneId);
		if (!pane) return;
		const titleEl = info.header.querySelector(".thread-pane-title");
		if (titleEl) titleEl.textContent = paneLabel(pane);
	}

	function updateFocusedPaneClasses() {
		for (const [id, info] of paneEls) {
			const focused = id === focusedPaneId;
			info.host.classList.toggle("focused", focused);
			info.host.style.borderColor = focused
				? "var(--primary, #3b82f6)"
				: "transparent";
		}
	}

	function updatePaneClaudeClasses() {
		for (const [id, info] of paneEls) {
			info.host.classList.remove("claude-busy", "claude-waiting", "claude-idle");
			const t = getThread(info.threadId);
			if (!t) continue;
			const pane = findPane(t.root, id);
			if (!pane || pane.kind !== "terminal" || !pane.ptySessionId) continue;
			const cs = claudeStateBySession.get(pane.ptySessionId);
			if (cs) info.host.classList.add(`claude-${cs}`);
		}
	}

	// -- Auto-title -----------------------------------------------------

	function maybeUpdateThreadAutoTitle(threadId, paneId, cwd) {
		const t = getThread(threadId);
		if (!t) return;
		// Only update from the FIRST terminal pane in the thread (depth-first).
		const firstTerm = listPanes(t.root).find(
			(p) => p.kind === "terminal",
		);
		if (!firstTerm || firstTerm.id !== paneId) return;
		const auto = basename(cwd);
		t.autoTitle = auto;
		if (!t.userRenamed) {
			t.title = auto;
			onListChanged?.();
			debounced();
		}
	}

	// -- Focus ----------------------------------------------------------

	function focusPane(paneId) {
		focusedPaneId = paneId;
		const t = getActiveThread();
		if (t) t.activePaneId = paneId;
		updateFocusedPaneClasses();
		debounced();
		if (activeThreadId) onActivePaneChanged?.(activeThreadId, paneId);
	}

	// -- Mutations ------------------------------------------------------

	function newThread() {
		const id = generateThreadId();
		const pane = { id: generatePaneId("terminal"), kind: "terminal" };
		const thread = {
			id,
			title: `Thread ${state.threads.length + 1}`,
			root: pane,
			activePaneId: pane.id,
		};
		state.threads.push(thread);
		state.activeThreadId = id;
		activeThreadId = id;
		focusedPaneId = pane.id;
		ensurePaneHost(pane, id);
		applyLayout();
		onListChanged?.();
		onActiveThreadChanged?.(id);
		immediate();
		return thread;
	}

	/**
	 * Create a new thread that adopts an externally-supplied pane (e.g. a
	 * canvas tile being converted into a thread). The pane's resources
	 * (PTY session, URL, file path) carry over as-is.
	 *
	 * @param {{kind: 'terminal'|'browser'|'note', ptySessionId?: string, url?: string, filePath?: string}} paneInit
	 * @param {{title?: string}} [opts]
	 */
	function createThreadFromPane(paneInit, opts = {}) {
		const id = generateThreadId();
		const pane = {
			id: generatePaneId(paneInit.kind),
			kind: paneInit.kind,
		};
		if (paneInit.ptySessionId) pane.ptySessionId = paneInit.ptySessionId;
		if (paneInit.url) pane.url = paneInit.url;
		if (paneInit.filePath) pane.filePath = paneInit.filePath;
		const thread = {
			id,
			title: opts.title || `Thread ${state.threads.length + 1}`,
			root: pane,
			activePaneId: pane.id,
		};
		if (opts.title) thread.userRenamed = true;
		state.threads.push(thread);
		state.activeThreadId = id;
		activeThreadId = id;
		focusedPaneId = pane.id;
		ensurePaneHost(pane, id);
		applyLayout();
		onListChanged?.();
		onActiveThreadChanged?.(id);
		immediate();
		return thread;
	}

	function closeThread(threadId) {
		const idx = state.threads.findIndex((t) => t.id === threadId);
		if (idx < 0) return;
		const removed = state.threads[idx];
		// Tear down panes belonging to this thread.
		for (const p of listPanes(removed.root)) {
			if (p.kind === "terminal" && p.ptySessionId) {
				window.shellApi.ptyKillSession?.(p.ptySessionId);
			}
			disposePaneEl(p.id);
		}
		state.threads.splice(idx, 1);
		if (activeThreadId === threadId) {
			activeThreadId = state.threads[0]?.id ?? null;
			state.activeThreadId = activeThreadId;
			const newActive = getActiveThread();
			focusedPaneId = newActive?.activePaneId ?? null;
			if (newActive) ensureAllPanesForThread(newActive.id);
			applyLayout();
			onActiveThreadChanged?.(activeThreadId);
		}
		onListChanged?.();
		immediate();
	}

	function setActiveThread(threadId) {
		if (activeThreadId === threadId) return;
		const t = getThread(threadId);
		if (!t) return;
		activeThreadId = threadId;
		state.activeThreadId = threadId;
		focusedPaneId = t.activePaneId ?? listPanes(t.root)[0]?.id ?? null;
		ensureAllPanesForThread(threadId);
		applyLayout();
		onListChanged?.();
		onActiveThreadChanged?.(threadId);
		debounced();
	}

	function renameThread(threadId, title) {
		const t = getThread(threadId);
		if (!t) return;
		t.title = title || t.title;
		t.userRenamed = true;
		onListChanged?.();
		debounced();
	}

	/**
	 * Reorder threads to match the supplied ID order. Unknown IDs are
	 * ignored; missing IDs (rare race) are appended in their existing order.
	 */
	function reorderThreads(orderedIds) {
		if (!Array.isArray(orderedIds) || orderedIds.length === 0) return;
		const byId = new Map(state.threads.map((t) => [t.id, t]));
		const reordered = [];
		const seen = new Set();
		for (const id of orderedIds) {
			const t = byId.get(id);
			if (t && !seen.has(id)) {
				reordered.push(t);
				seen.add(id);
			}
		}
		// Append any threads not mentioned (shouldn't happen, but safe).
		for (const t of state.threads) {
			if (!seen.has(t.id)) reordered.push(t);
		}
		state.threads = reordered;
		onListChanged?.();
		immediate();
	}

	async function splitFocusedPane(orientation, paneIdOverride, kind = "terminal", initialProps = {}) {
		const t = getActiveThread();
		if (!t) return;
		const targetId = paneIdOverride ?? focusedPaneId;
		if (!targetId) return;
		const newPane = { id: generatePaneId(kind), kind };
		if (kind === "browser" && initialProps.url) {
			newPane.url = initialProps.url;
		}
		if (kind === "note") {
			if (initialProps.filePath) {
				newPane.filePath = initialProps.filePath;
			} else {
				try {
					newPane.filePath = await ensureScratchNotePath(t.id, newPane.id);
				} catch (err) {
					console.warn("[threads] ensure scratch failed", err);
				}
			}
		}
		t.root = splitPane(t.root, targetId, orientation, newPane);
		t.activePaneId = newPane.id;
		focusedPaneId = newPane.id;
		ensurePaneHost(newPane, t.id);
		applyLayout();
		onListChanged?.();
		immediate();
	}

	async function pickKindThenSplit(orientation, paneId) {
		const choice = await window.shellApi.showContextMenu([
			{ id: "terminal", label: "Terminal" },
			{ id: "browser", label: "Browser" },
			{ id: "note", label: "Note" },
		]);
		if (!choice) return;
		await splitFocusedPane(orientation, paneId, choice);
	}

	function closeFocusedPane(paneIdOverride) {
		const t = getActiveThread();
		if (!t) return;
		const targetId = paneIdOverride ?? focusedPaneId;
		if (!targetId) return;
		const pane = findPane(t.root, targetId);
		if (pane?.kind === "terminal" && pane.ptySessionId) {
			window.shellApi.ptyKillSession?.(pane.ptySessionId);
		}
		const next = nextFocusAfterClose(t.root, targetId);
		const newRoot = closePane(t.root, targetId);
		disposePaneEl(targetId);
		if (newRoot === null) {
			// last pane in thread: auto-close the thread
			closeThread(t.id);
			return;
		}
		t.root = newRoot;
		t.activePaneId = next ?? listPanes(newRoot)[0]?.id ?? undefined;
		focusedPaneId = t.activePaneId ?? null;
		applyLayout();
		onListChanged?.();
		immediate();
	}

	async function convertPane(paneId, kind) {
		const t = getActiveThread();
		if (!t) return;
		const existing = findPane(t.root, paneId);
		if (!existing) return;
		const info = paneEls.get(paneId);
		if (!info) return;

		if (existing.kind === "terminal" && existing.ptySessionId) {
			window.shellApi.ptyKillSession?.(existing.ptySessionId);
		}
		/** @type {import('./threads-state.js').Pane} */
		const replacement = {
			id: generatePaneId(kind),
			kind,
		};
		if (kind === "note") {
			const filePath = await ensureScratchNotePath(t.id, replacement.id);
			replacement.filePath = filePath;
		}
		t.root = replacePane(t.root, paneId, replacement);
		t.activePaneId = replacement.id;
		focusedPaneId = replacement.id;

		// In-place: reuse the host wrapper, rebuild header + content for the
		// new kind. The host's position/size stays — siblings don't reload.
		info.host.dataset.paneId = replacement.id;
		info.host.dataset.paneKind = kind;
		info.kind = kind;

		// Tear down old content and header.
		info.contentWrap.remove();
		info.header.remove();

		let newHeader, newContentWrap;
		if (kind === "browser") {
			const parts = buildBrowserHostParts(replacement);
			newHeader = parts.header;
			newContentWrap = parts.contentWrap;
		} else {
			newHeader = buildHeader(replacement, t.id).header;
			newContentWrap = document.createElement("div");
			newContentWrap.className = "thread-pane-content";
			newContentWrap.style.cssText =
				"flex:1; min-height:0; position:relative; display:flex;";
			newContentWrap.appendChild(createPaneContent(replacement, t.id));
		}
		info.host.append(newHeader, newContentWrap);
		info.header = newHeader;
		info.contentWrap = newContentWrap;

		// Re-key in the map under the new pane id.
		paneEls.delete(paneId);
		paneEls.set(replacement.id, info);

		updateFocusedPaneClasses();
		onListChanged?.();
		immediate();
	}

	/**
	 * Update thread autoTitle from a worktree branch reported by a terminal
	 * pane (canvas-side this drives `tileManager.renameTile`). Branch wins
	 * over cwd as a more meaningful name.
	 */
	// -- Browser pane devtools (mirrors canvas tile-manager) -----------

	async function openBrowserDevTools(paneId) {
		const info = paneEls.get(paneId);
		if (!info || info.kind !== "browser" || !info.browserWcReady) return false;
		const wcId = await info.browserWcReady;
		if (!wcId) return false;
		const ok = await window.shellApi.openBrowserTileDevTools?.(wcId);
		if (ok) info.browserDevtoolsOpen = true;
		return ok;
	}

	async function closeBrowserDevTools(paneId) {
		const info = paneEls.get(paneId);
		if (!info?.browserWcReady) {
			if (info) info.browserDevtoolsOpen = false;
			return false;
		}
		const wcId = await info.browserWcReady;
		if (wcId) {
			await window.shellApi.closeBrowserTileDevTools?.(wcId);
		}
		info.browserDevtoolsOpen = false;
		return true;
	}

	async function toggleBrowserDevTools(paneId) {
		const info = paneEls.get(paneId);
		if (info?.browserDevtoolsOpen) return closeBrowserDevTools(paneId);
		return openBrowserDevTools(paneId);
	}

	async function findBrowserPaneIdByWebContentsId(wcId) {
		for (const [id, info] of paneEls) {
			if (info.kind !== "browser" || !info.browserWcReady) continue;
			try {
				const cur = await info.browserWcReady;
				if (cur === wcId) return id;
			} catch { /* ignore */ }
		}
		return null;
	}

	async function toggleBrowserDevToolsBySourceWebContentsId(wcId) {
		const id = await findBrowserPaneIdByWebContentsId(wcId);
		if (!id) return null;
		await toggleBrowserDevTools(id);
		return true;
	}

	async function handleBrowserDevToolsClosed(wcId) {
		const id = await findBrowserPaneIdByWebContentsId(wcId);
		if (!id) return;
		const info = paneEls.get(id);
		if (info) info.browserDevtoolsOpen = false;
	}

	// Record (or clear) the worktree a terminal pane was last entered into.
	// Persisted so a fresh terminal can re-run `worktree <name>` after the
	// PTY session is lost (e.g. machine restart). Returns true if a pane matched.
	function setPaneWorktree(paneId, worktree) {
		const name = typeof worktree === "string" ? worktree.trim() : "";
		for (const t of state.threads) {
			const p = findPane(t.root, paneId);
			if (!p || p.kind !== "terminal") continue;
			if (name) p.worktree = name;
			else delete p.worktree;
			immediate();
			return true;
		}
		return false;
	}

	function handleWorktreeBranch(sessionId, branch) {
		if (!branch) return;
		for (const t of state.threads) {
			for (const p of listPanes(t.root)) {
				if (p.kind !== "terminal" || p.ptySessionId !== sessionId) continue;
				// Only the first terminal in the thread drives the thread title.
				const firstTerm = listPanes(t.root).find((x) => x.kind === "terminal");
				if (!firstTerm || firstTerm.id !== p.id) continue;
				t.autoTitle = branch;
				if (!t.userRenamed) {
					t.title = branch;
					onListChanged?.();
					debounced();
				}
				return;
			}
		}
	}

	// -- External signals ----------------------------------------------

	function applyClaudeState(sessionId, claudeState) {
		claudeStateBySession.set(sessionId, claudeState);
		updatePaneClaudeClasses();
		onListChanged?.();
	}

	function getThreadClaudeStates() {
		const out = new Map();
		for (const t of state.threads) {
			out.set(t.id, aggregateClaudeState(t.root, claudeStateBySession));
		}
		return out;
	}

	function getAllThreadEntries() {
		const states = getThreadClaudeStates();
		return state.threads.map((t) => ({
			id: t.id,
			title: t.title,
			paneCount: paneCount(t),
			claudeState: states.get(t.id) ?? "idle",
		}));
	}

	async function loadState(loaded) {
		state = loaded ?? emptyState();
		activeThreadId = state.activeThreadId;
		// Repair note panes whose backing scratchpad file is missing.
		for (const t of state.threads) {
			for (const p of listPanes(t.root)) {
				if (p.kind !== "note") continue;
				try {
					const path = await window.shellApi.threadsEnsureScratchNote(
						t.id, p.id,
					);
					// Always sync filePath to the canonical scratchpad path.
					// If the user renamed via the viewer, the rename listener
					// updates this on next rename; here we just guarantee a
					// readable file exists at pane.filePath.
					if (path && (!p.filePath || !p.filePath.includes(`/threads/${t.id}/`))) {
						p.filePath = path;
					} else if (!p.filePath) {
						p.filePath = path;
					}
				} catch (err) {
					console.warn("[threads] ensure scratch failed", err);
				}
			}
		}
		// Mount panes for all threads up-front (display:none for inactive).
		for (const t of state.threads) {
			for (const p of listPanes(t.root)) {
				ensurePaneHost(p, t.id);
			}
		}
		const t = getActiveThread();
		focusedPaneId = t?.activePaneId ?? listPanes(t?.root ?? { kind: "terminal", id: "" })[0]?.id ?? null;
		applyLayout();
		onListChanged?.();
		onActiveThreadChanged?.(activeThreadId);
	}

	function handleFileRenamed(oldPath, newPath) {
		let changed = false;
		for (const t of state.threads) {
			for (const p of listPanes(t.root)) {
				if (p.kind === "note" && p.filePath === oldPath) {
					p.filePath = newPath;
					changed = true;
					refreshPaneTitle(p.id);
				}
			}
		}
		if (changed) {
			onListChanged?.();
			immediate();
		}
	}

	function getState() { return state; }
	function getActiveThreadId() { return activeThreadId; }
	function destroy() {
		clearTimeout(saveTimer);
		for (const [, info] of paneEls) info.host.remove();
		paneEls.clear();
	}

	// React to container resize so percentage layout stays accurate.
	const ro = new ResizeObserver(() => applyLayout());
	ro.observe(container);

	return {
		loadState,
		getState,
		newThread,
		closeThread,
		setActiveThread,
		getActiveThreadId,
		renameThread,
		splitFocusedPane,
		closeFocusedPane,
		convertPane,
		applyClaudeState,
		getAllThreadEntries,
		focusPane,
		handleFileRenamed,
		handleWorktreeBranch,
		setPaneWorktree,
		createThreadFromPane,
		reorderThreads,
		toggleBrowserDevToolsBySourceWebContentsId,
		handleBrowserDevToolsClosed,
		destroy,
	};
}
