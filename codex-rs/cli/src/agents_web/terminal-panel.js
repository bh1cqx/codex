// xterm generates per-instance palette and cell rules. Constructed stylesheets
// let it apply those rules under the console's existing content security policy.
class TerminalStylesheet extends HTMLElement {
  #sheet = new CSSStyleSheet();
  #root;
  set textContent(css) {
    this.#sheet.replaceSync(css);
  }
  connectedCallback() {
    this.#root = this.getRootNode();
    this.#root.adoptedStyleSheets = [
      ...this.#root.adoptedStyleSheets,
      this.#sheet,
    ];
  }
  disconnectedCallback() {
    this.#root.adoptedStyleSheets = this.#root.adoptedStyleSheets.filter(
      (sheet) => sheet !== this.#sheet,
    );
  }
}
customElements.define("xterm-stylesheet", TerminalStylesheet);

const encoder = new TextEncoder();
const controlKeys = { escape: "\x1b", tab: "\t", interrupt: "\x03" };
const arrows = { up: "A", down: "B", left: "D", right: "C" };
const highlightLimit = 1000;
const searchDecorations = {
  matchBorder: "var(--muted)",
  activeMatchBorder: "var(--accent)",
  matchOverviewRuler: "#8a8a8a",
  activeMatchColorOverviewRuler: "#5489ce",
};

function terminalName(value) {
  const line = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
  return line.match(/^.{0,80}/u)[0].trimEnd();
}

export function installWorkspaceTerminal({ enabled, connect, beforeOpen, copyText }) {
  const byId = (id) => document.getElementById(id);
  const panel = byId("workspace-terminal"),
    launch = byId("toggle-workspace-terminal");
  const screens = byId("terminal-screens"),
    tabs = byId("terminal-tabs"),
    divider = byId("terminal-divider");
  const directory = byId("terminal-directory"),
    status = byId("terminal-status");
  const copyButton = byId("terminal-copy");
  const nameDialog = byId("terminal-name-dialog"),
    nameInput = byId("terminal-name");
  const findBar = byId("terminal-find"),
    findButton = byId("terminal-find-toggle"),
    findQuery = byId("terminal-find-query"),
    findCount = byId("terminal-find-count"),
    findPrev = byId("terminal-find-prev"),
    findNext = byId("terminal-find-next");
  const sessions = new Map();
  let active,
    renaming,
    previousFocus,
    restoreOnHide,
    sequence = 0,
    modules,
    searchModule,
    search,
    matchIndex = -1,
    matchCount = 0,
    resizeFrame,
    revealFrame,
    scrollGesture,
    selectionContact,
    previousTap,
    drag;
  launch.disabled = !enabled;
  if (!enabled) return { show() {}, reset() {} };

  function labelSession(session) {
    const name = session.customName || session.reportedTitle;
    const title = name
      ? `${name} · ${session.number}`
      : `${session.number} · ${session.shell || "Terminal"}`;
    const label = session.finished ? `${title} (closed)` : title;
    if (session.option.textContent !== label) session.option.textContent = label;
    if (session === active) tabs.title = label;
  }
  function rename() {
    if (!active || nameDialog.open) return;
    renaming = active;
    nameInput.value = active.customName || "";
    nameInput.placeholder = active.reportedTitle || active.shell || "Terminal";
    nameDialog.showModal();
    nameInput.select();
  }
  byId("terminal-rename").onclick = rename;
  tabs.addEventListener("keydown", (event) => {
    if (event.key !== "F2" || event.isComposing || event.ctrlKey ||
        event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    rename();
  });
  nameDialog.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    if (renaming && sessions.get(renaming.number) === renaming) {
      renaming.customName = terminalName(nameInput.value);
      labelSession(renaming);
    }
    nameDialog.close();
  };
  byId("terminal-name-cancel").onclick = () => nameDialog.close();
  nameDialog.onclose = () => {
    if (!nameDialog.open) renaming = null;
  };

  function updateCopyButton() {
    copyButton.hidden = !active?.term?.hasSelection();
  }
  function copySelection() {
    const session = active;
    const text = session?.term?.getSelection();
    if (!text) return false;
    void copyText(
      text,
      "Terminal selection copied",
      "Copy the selected terminal output",
      /[\r\n]/.test(text),
      () => active === session && !panel.hidden,
    );
    return true;
  }
  copyButton.onclick = copySelection;
  function updateHeader() {
    directory.textContent = active?.cwd ?? "";
    directory.title = active?.cwd ? `Starting directory: ${active.cwd}` : "";
    status.textContent = active?.status ?? "";
    findButton.disabled = !active?.term;
    updateCopyButton();
    const touchKeys = byId("terminal-touch-keys");
    touchKeys.inert = !active?.ready;
    touchKeys.hidden = Boolean(active?.finished);
    byId("terminal-control-key").setAttribute(
      "aria-pressed",
      String(Boolean(active?.control)),
    );
  }
  function send(session, message) {
    if (session.socket?.readyState !== WebSocket.OPEN) return false;
    session.socket.send(JSON.stringify(message));
    return true;
  }
  function fitAroundSelection(session, { start, end }) {
    const term = session.term,
      buffer = term.buffer.active;
    const proposed = session.fit.proposeDimensions();
    if (proposed?.cols === term.cols && proposed.rows === term.rows) return;
    const text = term.getSelection();
    const isSearchMatch = search && text.toLowerCase() === findQuery.value.toLowerCase();
    const priorCols = term.cols,
      priorRows = term.rows;
    const wasVisible =
      end.y >= buffer.viewportY && start.y < buffer.viewportY + priorRows;
    const marker = term.registerMarker(start.y - buffer.baseY - buffer.cursorY);
    if (isSearchMatch) session.fit.fit();
    else fitKeepingViewport(session);
    const startRow = marker?.line ?? start.y;
    marker?.dispose();
    const { cols, rows } = term;
    if (cols === priorCols && rows === priorRows) return;
    const resizedViewport = buffer.viewportY;
    if (
      cols === priorCols &&
      startRow >= 0 &&
      startRow + end.y - start.y < buffer.length
    ) {
      // xterm clears its selection on a vertical resize, even when the cells stay put.
      term.select(
        start.x,
        startRow,
        (end.y - start.y) * cols + end.x - start.x,
      );
      // A rectangular selection can cover different cells when restored as a range.
      if (!isSearchMatch && term.getSelection() !== text) term.clearSelection();
    } else if (isSearchMatch) {
      // Wrapped lines can move when columns change. Restore the match in search order.
      const priorIndex = matchIndex;
      if (startRow >= 0 && startRow < buffer.length)
        term.select(Math.min(start.x, cols - 1), startRow, 1);
      else term.clearSelection();
      search.clearDecorations();
      searchOutput();
      if (priorIndex >= 0 && priorIndex < matchCount && matchIndex >= 0) {
        let steps = priorIndex - matchIndex;
        if (matchCount < highlightLimit && Math.abs(steps) > matchCount / 2)
          steps -= Math.sign(steps) * matchCount;
        for (let i = 0; i < Math.abs(steps); i++)
          searchOutput(Math.sign(steps));
      }
    }
    const row = term.getSelectionPosition()?.start.y;
    updateCopyButton();
    if (!isSearchMatch || !wasVisible) term.scrollToLine(resizedViewport);
    else if (
      row !== undefined &&
      (row < buffer.viewportY || row >= buffer.viewportY + rows)
    )
      term.scrollToLine(Math.max(0, row - Math.floor(rows / 2)));
  }
  function fitKeepingViewport(session) {
    const term = session.term;
    const buffer = term.buffer.active;
    const marker =
      buffer.viewportY < buffer.baseY
        ? term.registerMarker(buffer.viewportY - buffer.baseY - buffer.cursorY)
        : null;
    session.fit.fit();
    if (!marker) return;
    const top = Math.min(marker.line, buffer.baseY);
    marker.dispose();
    // Resizing can move the buffer's top row while the scrollbar still holds its
    // old position. The first scroll can reconcile those positions before the
    // next reaches the marker.
    for (let pass = 0; pass < 2 && top >= 0 && buffer.viewportY !== top; pass++) {
      term.scrollToLine(top);
    }
  }
  function fit() {
    if (panel.hidden || !active?.fit || revealFrame !== undefined) return;
    const term = active.term;
    const selection = term.getSelectionPosition();
    if (selection) fitAroundSelection(active, selection);
    else fitKeepingViewport(active);
    const { cols, rows } = term;
    if (active.ready && (cols !== active.cols || rows !== active.rows)) {
      active.cols = cols;
      active.rows = rows;
      send(active, {
        id: ++active.request,
        method: "web/terminal/resize",
        params: { cols, rows },
      });
    }
  }
  function scheduleFit() {
    if (revealFrame !== undefined) return;
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(fit);
  }
  function fitAfterReveal(session) {
    cancelAnimationFrame(resizeFrame);
    cancelAnimationFrame(revealFrame);
    revealFrame = undefined;
    if (!session.term) return; // A new terminal is fitted when it opens.
    // xterm resumes its hidden renderer after layout. Resizing sooner can leave
    // scrollback at its old viewport height until the next manual resize.
    revealFrame = requestAnimationFrame(() => {
      revealFrame = requestAnimationFrame(() => {
        revealFrame = undefined;
        fit();
      });
    });
  }
  new ResizeObserver(scheduleFit).observe(screens);
  function canScrollHistory(session) {
    const term = session?.term;
    if (
      !term ||
      term.buffer.active.type !== "normal" ||
      !term.buffer.active.baseY ||
      term.modes.mouseTrackingMode !== "none"
    ) return false;
    if (
      term.hasSelection() &&
      (!search || term.getSelection().toLowerCase() !== findQuery.value.toLowerCase())
    ) return false;
    const selected = document.getSelection();
    return !selected || selected.isCollapsed ||
      (!session.host.contains(selected.anchorNode) && !session.host.contains(selected.focusNode));
  }
  screens.addEventListener("touchstart", (event) => {
    scrollGesture = undefined;
    if (
      event.defaultPrevented || event.touches.length !== 1 ||
      event.target.closest?.(".scrollbar") || !canScrollHistory(active)
    ) return;
    const point = event.touches[0];
    // Touch hit testing can retarget a swipe to the container while Find is focused.
    const bounds = active.host.querySelector(".xterm-screen").getBoundingClientRect();
    if (
      point.clientX < bounds.left || point.clientX >= bounds.right ||
      point.clientY < bounds.top || point.clientY >= bounds.bottom
    ) return;
    scrollGesture = {
      id: point.identifier,
      startX: point.clientX,
      lastY: point.clientY,
      rowHeight: bounds.height / active.term.rows,
      scrolling: false,
    };
  }, { passive: true });
  screens.addEventListener("touchmove", (event) => {
    const gesture = scrollGesture;
    if (!gesture) return;
    const point = event.touches[0];
    if (
      event.touches.length !== 1 || point.identifier !== gesture.id ||
      !event.cancelable || event.defaultPrevented || !canScrollHistory(active)
    ) {
      scrollGesture = undefined;
      return;
    }
    const dy = point.clientY - gesture.lastY;
    if (!gesture.scrolling) {
      const dx = Math.abs(point.clientX - gesture.startX);
      if (Math.max(dx, Math.abs(dy)) < 8) return;
      if (dx >= Math.abs(dy)) {
        scrollGesture = undefined;
        return;
      }
      gesture.scrolling = true;
    }
    const buffer = active.term.buffer.active;
    if ((dy > 0 && buffer.viewportY === 0) || (dy < 0 && buffer.viewportY === buffer.baseY)) {
      gesture.lastY = point.clientY;
      return;
    }
    event.preventDefault();
    const lines = Math.trunc(-dy / gesture.rowHeight);
    if (lines) {
      // Carry the unused fraction of a row into the next move.
      gesture.lastY -= lines * gesture.rowHeight;
      active.term.scrollLines(lines);
    }
  }, { passive: false });
  const endScrollGesture = () => { scrollGesture = undefined; };
  screens.addEventListener("touchend", endScrollGesture, { passive: true });
  screens.addEventListener("touchcancel", endScrollGesture, { passive: true });
  function resetTouchSelection() {
    selectionContact = undefined;
    previousTap = undefined;
  }
  function withinTapDistance(tap, x, y) {
    return Math.hypot(x - tap.x, y - tap.y) <= 8;
  }
  const selectionEvents = { capture: true, passive: true };
  screens.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || !event.isPrimary) return resetTouchSelection();
    selectionContact = {
      id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp, session: active,
    };
  }, selectionEvents);
  screens.addEventListener("pointermove", (event) => {
    const contact = selectionContact;
    if (contact && contact.id === event.pointerId && !withinTapDistance(contact, event.clientX, event.clientY))
      resetTouchSelection();
  }, selectionEvents);
  screens.addEventListener("pointercancel", resetTouchSelection, selectionEvents);
  screens.addEventListener("pointerup", (event) => {
    const contact = selectionContact;
    if (!contact || contact.id !== event.pointerId || event.timeStamp - contact.time > 500 ||
        !withinTapDistance(contact, event.clientX, event.clientY)) return resetTouchSelection();
    selectionContact = { x: event.clientX, y: event.clientY, time: event.timeStamp, session: contact.session, released: true };
  }, selectionEvents);
  screens.addEventListener("click", (event) => {
    const tap = selectionContact, prior = previousTap;
    resetTouchSelection();
    const term = active?.term;
    if (
      !tap?.released || tap.session !== active || !term || !event.isTrusted || event.defaultPrevented ||
      event.button !== 0 || event.detail < 1 || event.detail > 2 || event.timeStamp - tap.time > 600 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || term.modes.mouseTrackingMode !== "none" ||
      event.target.closest?.(".scrollbar") || active.host.querySelector(".composition-view.active")
    ) return;
    const input = term.textarea.getBoundingClientRect();
    if (tap.x >= input.left && tap.x < input.right && tap.y >= input.top && tap.y < input.bottom) return;
    const screen = document.elementFromPoint(tap.x, tap.y)?.closest(".xterm-screen");
    if (!screen || !active.host.contains(screen)) return;
    const nativeDouble = event.detail === 2;
    if (nativeDouble && event.target !== term.textarea && screen.contains(event.target)) return;
    if (!prior || prior.session !== active || !withinTapDistance(prior, tap.x, tap.y) ||
        (!nativeDouble && tap.time - prior.time > 450)) {
      previousTap = tap;
      return;
    }
    // Some touch browsers send two single clicks or move both mouse clicks to
    // the input. Use xterm's word boundaries at the original cell.
    event.preventDefault();
    const click = {
      bubbles: true, cancelable: true, composed: true, view: window, detail: 2, button: 0,
      clientX: tap.x, clientY: tap.y,
    };
    screen.dispatchEvent(new MouseEvent("mousedown", { ...click, buttons: 1 }));
    screen.dispatchEvent(new MouseEvent("mouseup", { ...click, buttons: 0 }));
  }, true);
  // Shell shortcuts belong to the terminal while its input has focus.
  screens.addEventListener("keydown", (event) => event.stopPropagation());
  function searchOutput(direction = 0) {
    if (!search) return;
    const options = {
      decorations: searchDecorations,
      incremental: direction === 0,
    };
    if (direction < 0) search.findPrevious(findQuery.value, options);
    else search.findNext(findQuery.value, options);
    updateCopyButton();
  }
  function closeFind(focus = false) {
    if (findBar.hidden) return;
    findBar.hidden = true;
    findButton.setAttribute("aria-expanded", "false");
    search?.dispose();
    search = null;
    matchIndex = -1;
    matchCount = 0;
    if (findQuery.value) active?.term?.clearSelection();
    findQuery.value = findCount.textContent = "";
    if (focus) active?.term?.focus();
  }
  async function openFind() {
    const session = active;
    if (!session?.term) return;
    if (!findBar.hidden) {
      findQuery.focus();
      findQuery.select();
      return;
    }
    const selected = session.term.getSelection();
    findQuery.value = /[\r\n]/.test(selected) ? "" : selected;
    findBar.hidden = false;
    findButton.setAttribute("aria-expanded", "true");
    findPrev.disabled = findNext.disabled = true;
    // Fit the reduced viewport before scrolling to the first result.
    fit();
    findQuery.focus();
    findQuery.select();
    try {
      searchModule ??= import("./xterm-search.js").catch((error) => {
        searchModule = null;
        throw error;
      });
      const { SearchAddon } = await searchModule;
      if (active !== session || findBar.hidden || search) return;
      const addon = new SearchAddon({ highlightLimit });
      session.term.loadAddon(addon);
      search = addon;
      search.onDidChangeResults(({ resultIndex, resultCount }) => {
        matchIndex = resultIndex;
        matchCount = resultCount;
        findPrev.disabled = findNext.disabled = !resultCount;
        const total =
          resultCount === highlightLimit
            ? resultCount + "+"
            : String(resultCount);
        if (!findQuery.value) findCount.textContent = "";
        else if (!resultCount) findCount.textContent = "No matches";
        else if (resultIndex >= 0)
          findCount.textContent = `${resultIndex + 1} of ${total}`;
        else
          findCount.textContent =
            total + (resultCount === 1 ? " match" : " matches");
      });
      searchOutput();
    } catch {
      if (active === session && !findBar.hidden) {
        search?.dispose();
        search = null;
        findPrev.disabled = findNext.disabled = true;
        findCount.textContent = "Search unavailable";
      }
    }
  }
  findButton.onclick = () => {
    if (findBar.hidden) void openFind();
    else closeFind(true);
  };
  findQuery.oninput = () => searchOutput();
  findPrev.onclick = () => searchOutput(-1);
  findBar.onsubmit = (event) => {
    event.preventDefault();
    searchOutput(1);
  };
  byId("terminal-find-close").onclick = () => closeFind(true);
  findBar.onkeydown = (event) => {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeFind(true);
    } else if (event.target === findQuery && event.key === "Enter") {
      event.preventDefault();
      searchOutput(event.shiftKey ? -1 : 1);
    }
  };
  panel.addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return;
      const shortcut =
        (event.ctrlKey && event.shiftKey && !event.metaKey) ||
        (event.metaKey && !event.ctrlKey && !event.shiftKey);
      if (!shortcut || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "f") {
        event.preventDefault();
        event.stopPropagation();
        void openFind();
      } else if (key === "c" && event.ctrlKey && screens.contains(event.target) && copySelection()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  function theme() {
    const colors = getComputedStyle(screens);
    return {
      background: colors.backgroundColor,
      foreground: colors.color,
      cursor: colors.color,
      selectionBackground: "#5489ce70",
    };
  }
  function updateTheme() {
    for (const session of sessions.values()) {
      if (session.term) session.term.options.theme = theme();
    }
    scheduleFit();
  }
  new MutationObserver(updateTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-color-scheme", "data-palette"],
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener(
    "change",
    updateTheme,
  );

  function select(session, focus = true) {
    scrollGesture = undefined;
    resetTouchSelection();
    if (active !== session) closeFind();
    active = session;
    for (const entry of sessions.values()) entry.host.hidden = entry !== active;
    tabs.value = String(session.number);
    tabs.title = session.option.textContent;
    updateHeader();
    fitAfterReveal(session);
    if (focus && !panel.hidden) {
      if (session.term) session.term.focus();
      else status.focus({ preventScroll: true });
    }
  }
  function end(session, message) {
    session.finished = true;
    session.ready = false;
    session.queue.length = 0;
    session.writes.clear();
    session.status = message;
    if (session.term) session.term.options.disableStdin = true;
    labelSession(session);
    if (active === session) updateHeader();
  }
  function flush(session) {
    // The daemon keeps writes in order. A small window avoids a network round trip per key.
    while (session.ready && session.writes.size < 8 && session.queue.length) {
      const first = session.queue[0];
      const chunk = first.subarray(0, 8192);
      if (chunk.length === first.length) session.queue.shift();
      else session.queue[0] = first.subarray(chunk.length);
      const id = ++session.request;
      session.writes.add(id);
      send(session, {
        id,
        method: "web/terminal/write",
        params: { data: btoa(String.fromCharCode(...chunk)) },
      });
    }
  }
  function input(session, bytes) {
    if (session.finished || !bytes.length) return;
    session.queue.push(bytes);
    flush(session);
  }
  function remove(session) {
    if (!sessions.delete(session.number)) return;
    if (renaming === session && nameDialog.open) nameDialog.close();
    if (active === session) closeFind();
    session.socket?.close();
    session.term?.dispose();
    session.queue.length = 0;
    session.host.remove();
    session.option.remove();
    if (active === session) {
      active = null;
      const last = [...sessions.values()].at(-1);
      if (last) select(last);
      else hide();
    }
  }
  function message(session, text) {
    if (!sessions.has(session.number) || session.finished) return;
    const frame = JSON.parse(text);
    if (frame.error) {
      end(session, frame.error.message || "The terminal request failed.");
      session.socket.close();
    } else if (frame.id === 1) {
      session.shell = terminalName(frame.result.shell ?? "");
      session.cwd = frame.result.cwd;
      labelSession(session);
      session.ready = true;
      session.status = "";
      flush(session);
      if (session === active) {
        updateHeader();
        fit();
      }
    } else if (session.writes.delete(frame.id)) {
      flush(session);
    } else if (frame.method === "web/terminal/output") {
      const data = frame.params.data;
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      session.term.write(bytes, () => {
        send(session, {
          method: "web/terminal/ack",
          params: { bytes: data.length },
        });
      });
    } else if (frame.method === "web/terminal/exit") {
      const code = frame.params.exitCode;
      end(
        session,
        frame.params.message ||
          (Number.isInteger(code)
            ? `Shell exited with code ${code}.`
            : "Shell exited."),
      );
    } else if (frame.method === "web/terminal/accountChanged") {
      reset();
    }
  }
  async function create() {
    const number = ++sequence;
    const host = document.createElement("div");
    host.className = "terminal-screen";
    const option = new Option(`${number} · Terminal`, String(number));
    const session = {
      number,
      host,
      option,
      request: 1,
      queue: [],
      writes: new Set(),
      status: "Starting terminal…",
    };
    sessions.set(number, session);
    screens.append(host);
    tabs.add(option);
    select(session);
    try {
      modules ??= Promise.all([
        import("./xterm.js"),
        import("./xterm-fit.js"),
      ]).catch((error) => {
        modules = null;
        throw error;
      });
      const [{ Terminal }, { FitAddon }] = await modules;
      if (!sessions.has(number)) return;
      const term = (session.term = new Terminal({
        // The pinned search addon uses xterm's decoration API to highlight scrollback matches.
        allowProposedApi: true,
        cursorBlink: true,
        scrollback: 5000,
        fontFamily: getComputedStyle(screens).fontFamily,
        fontSize: 14,
        minimumContrastRatio: 4.5,
        theme: theme(),
      }));
      session.fit = new FitAddon();
      term.loadAddon(session.fit);
      term.onSelectionChange(updateCopyButton);
      term.onTitleChange((title) => {
        session.reportedTitle = terminalName(title);
        if (!session.customName) labelSession(session);
      });
      term.open(host);
      if (session === active && !panel.hidden) {
        updateHeader();
        fit();
        if (document.activeElement === status) term.focus();
      }
      term.onData((text) => {
        if (session.control) {
          session.control = false;
          if (session === active) updateHeader();
          const key = text.toUpperCase();
          if (key.length === 1 && key >= "@" && key <= "_")
            text = String.fromCharCode(key.charCodeAt(0) - 64);
          else if (key === " ") text = "\x00";
          else if (key === "?") text = "\x7f";
        }
        input(session, encoder.encode(text));
      });
      term.onBinary((text) =>
        input(
          session,
          Uint8Array.from(text, (char) => char.charCodeAt(0)),
        ),
      );
      const socket = (session.socket = connect());
      socket.onopen = () => {
        session.cols = term.cols;
        session.rows = term.rows;
        send(session, {
          id: 1,
          method: "web/terminal/open",
          params: { rows: term.rows, cols: term.cols },
        });
      };
      socket.onmessage = (event) => {
        try {
          message(session, event.data);
        } catch {
          end(session, "The terminal received an unreadable response.");
          socket.close();
        }
      };
      socket.onclose = () => {
        if (!sessions.has(number) || session.finished) return;
        end(
          session,
          "Terminal disconnected. Open a new terminal to start another shell.",
        );
      };
    } catch (error) {
      if (sessions.has(number))
        end(session, error.message || "Could not open the terminal.");
    }
  }

  function hide() {
    if (panel.hidden) return;
    scrollGesture = undefined;
    resetTouchSelection();
    if (nameDialog.open) nameDialog.close();
    closeFind();
    panel.hidden = true;
    restoreOnHide?.();
    restoreOnHide = undefined;
    launch.setAttribute("aria-expanded", "false");
    const target =
      previousFocus?.isConnected &&
      previousFocus !== document.body &&
      previousFocus.getClientRects().length
        ? previousFocus
        : launch.getClientRects().length
          ? launch
          : byId("message");
    target.focus({ preventScroll: true });
  }
  function show(opener = document.activeElement, { newShell = false } = {}) {
    if (!enabled) return;
    if (panel.hidden) {
      previousFocus = opener;
      restoreOnHide = beforeOpen?.();
    }
    panel.hidden = false;
    launch.setAttribute("aria-expanded", "true");
    sizePanel();
    if (newShell || !active) void create();
    else select(active);
  }
  function toggle(opener) {
    if (panel.hidden) show(opener);
    else hide();
  }
  function reset() {
    hide();
    active = null;
    for (const session of sessions.values()) remove(session);
    updateHeader();
  }
  function sizePanel(height) {
    const available = document.body.clientHeight;
    const max = Math.floor(available * 0.75),
      min = Math.min(150, max);
    if (height !== undefined) {
      panel.style.setProperty(
        "--terminal-height",
        `${Math.round(Math.max(min, Math.min(max, height)))}px`,
      );
    }
    divider.setAttribute("aria-valuemin", String(min));
    divider.setAttribute("aria-valuemax", String(max));
    divider.setAttribute(
      "aria-valuenow",
      String(Math.round(panel.getBoundingClientRect().height)),
    );
    scheduleFit();
  }
  divider.onpointerdown = (e) => {
    if (e.button !== 0 || drag) return;
    e.preventDefault();
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(e.pointerId);
    drag = {
      pointer: e.pointerId,
      y: e.clientY,
      height: panel.getBoundingClientRect().height,
    };
  };
  divider.onpointermove = (e) => {
    if (drag?.pointer === e.pointerId)
      sizePanel(drag.height + drag.y - e.clientY);
  };
  divider.onlostpointercapture = (e) => {
    if (drag?.pointer === e.pointerId) drag = null;
  };
  divider.ondblclick = () => {
    panel.style.removeProperty("--terminal-height");
    sizePanel();
  };
  divider.onkeydown = (e) => {
    const height = panel.getBoundingClientRect().height;
    const next = {
      ArrowUp: height + 28,
      ArrowDown: height - 28,
      Home: 0,
      End: document.body.clientHeight,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    sizePanel(next);
  };
  window.addEventListener("resize", () => {
    if (!panel.hidden) sizePanel();
  });
  window.addEventListener("pagehide", reset);
  document.addEventListener(
    "keydown",
    (e) => {
      const backquote = e.code === "Backquote" || e.key === "`" ||
        (e.shiftKey && e.key === "~" && (!e.code || e.code === "Unidentified"));
      if (
        !backquote || !e.ctrlKey ||
        e.isComposing || e.keyCode === 229 || e.key === "Dead" ||
        e.defaultPrevented ||
        e.altKey ||
        e.metaKey ||
        e.getModifierState("AltGraph") ||
        document.querySelector("dialog[open]")
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (e.shiftKey) show(document.activeElement, { newShell: true });
      else toggle(document.activeElement);
    },
    true,
  );
  launch.onclick = () => toggle(launch);
  tabs.onchange = () => {
    const next = sessions.get(Number(tabs.value));
    if (next) select(next);
  };
  byId("terminal-new").onclick = () => void create();
  byId("terminal-hide").onclick = hide;
  byId("terminal-kill").onclick = () => {
    if (active) remove(active);
  };
  byId("terminal-touch-keys").onclick = (e) => {
    const key = e.target.closest("button")?.dataset.key;
    if (!active?.ready || !key) return;
    if (key === "control") {
      active.control = !active.control;
      updateHeader();
    } else if (Object.hasOwn(arrows, key)) {
      const prefix = active.term.modes.applicationCursorKeysMode
        ? "\x1bO"
        : "\x1b[";
      input(active, encoder.encode(prefix + arrows[key]));
    } else if (Object.hasOwn(controlKeys, key)) {
      input(active, encoder.encode(controlKeys[key]));
    }
    active.term.focus();
  };
  return { show, reset };
}
