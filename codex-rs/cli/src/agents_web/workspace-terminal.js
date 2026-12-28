import { activateOnEnterRelease, bindEnterRelease } from "./terminal-panel.js";
import { MAX_TERMINAL_FILE_REFERENCE_LENGTH, resolveLocalLink, terminalFileAt, terminalFileReference, terminalReportedDirectory } from "./diff.js";
import { downloadTextFile, exactTerminalNumber, installDialogMenu, isCompositionKey, lineStartOffsets, literalSearchRanges, lowerBound, matchingLineRanges, placeContextMenu, scrollByPage } from "./navigation.js";

// xterm generates per-instance palette and cell rules. Constructed stylesheets
// let it apply those rules under the console's existing content security policy.
class TerminalStylesheet extends HTMLElement {
  #sheet = new CSSStyleSheet();
  #root;
  #css;
  set textContent(css) {
    if (this.#css === css) return;
    this.#sheet.replaceSync(css);
    this.#css = css;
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
if (!customElements.get("xterm-stylesheet")) customElements.define("xterm-stylesheet", TerminalStylesheet);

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

function terminalLineText(line, next) {
  if (!next?.isWrapped) return line.translateToString(true);
  let end = line.length;
  // A wide glyph that wraps from the last column leaves one padding cell.
  if (next.getCell(0).getWidth() === 2) {
    const last = line.getCell(end - 1);
    if (last.getWidth() === 1 && !last.getChars()) end--;
  }
  return line.translateToString(false, 0, end);
}

function logicalPosition(buffer, row, column) {
  let line = buffer.getLine(row);
  let offset = line.translateToString(false, 0, column).length;
  while (row > 0 && line.isWrapped) {
    const previous = buffer.getLine(--row);
    offset += terminalLineText(previous, line).length;
    line = previous;
  }
  return { row, offset };
}

function folderAt(session, { row, offset }) {
  if (session.term.buffer.active.type !== "normal") return null;
  const reports = session.directoryReports;
  for (let i = reports.length - 1; i >= 0; i--) {
    const { marker, locations } = reports[i];
    if (marker.line > row || marker.isDisposed) continue;
    const report = marker.line < row ? locations.at(-1) : locations.findLast(item => item.offset <= offset);
    if (report) return report.folder;
  }
  return null;
}

function trackTerminalDirectories(session, changed) {
  const { term } = session;
  const reports = session.directoryReports = [];
  term.parser.registerOscHandler(7, value => {
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return false;
    const cursor = buffer.baseY + buffer.cursorY;
    // Keep the offset in the logical line when xterm reflows it at another width.
    const { row, offset } = logicalPosition(buffer, cursor, buffer.cursorX);
    const folder = terminalReportedDirectory(value, session.fileHost);
    // The live folder follows report order even when a program rewrites an older buffer row.
    if ((session.reportedFolder ?? null) !== folder) {
      session.reportedFolder = folder;
      changed(session);
    }
    const last = reports.at(-1);
    const index = !last || last.marker.line < row ? reports.length : reports.findIndex(r => r.marker.line >= row);
    let report = reports[index];
    if (report?.marker.line !== row) {
      const marker = term.registerMarker(row - cursor);
      if (!marker) return false;
      report = { marker, locations: [] };
      reports.splice(index, 0, report);
      marker.onDispose(() => {
        const position = reports.indexOf(report);
        if (position >= 0) reports.splice(position, 1);
      });
    }
    const locations = report.locations;
    const next = locations.findIndex(location => location.offset >= offset);
    if (next < 0) locations.push({ offset, folder });
    else if (locations[next].offset === offset) locations[next].folder = folder;
    else locations.splice(next, 0, { offset, folder });
    return false;
  });
}

function trackTerminalCommands(session) {
  const { term } = session;
  const commands = session.commands = new Set();
  let active, last;
  function mark(buffer) {
    const cursor = buffer.baseY + buffer.cursorY;
    const { row, offset } = logicalPosition(buffer, cursor, buffer.cursorX);
    return { marker: term.registerMarker(row - cursor), offset };
  }
  term.parser.registerOscHandler(133, value => {
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return false;
    const [code, status] = value.split(";", 2);
    if (code === "B") {
      active?.start.marker.dispose();
      // A shell's prompt end, pre-execution and completion delimit its command and output.
      active = { start: mark(buffer) };
      if (last && last.start.marker.line === active.start.marker.line &&
          last.start.offset >= active.start.offset) last.start.marker.dispose();
      commands.add(active);
      const command = last = active;
      command.start.marker.onDispose(() => {
        commands.delete(command);
        command.output?.marker.dispose();
        command.end?.marker.dispose();
        if (active === command) active = undefined;
        if (last === command) last = undefined;
      });
    } else if (code === "C" && active && !active.output) {
      active.output = mark(buffer);
    } else if ((code === "D" || code === "A") && active) {
      if (active.output) {
        active.end = mark(buffer);
        if (code === "D" && /^[0-9]+$/.test(status) && Number.isSafeInteger(Number(status)))
          active.exitCode = Number(status);
      } else active.start.marker.dispose();
      active = undefined;
    }
    return false;
  });
}

function terminalOutputSnapshot(session, bellRow) {
  const { term } = session;
  // A full-screen terminal program can temporarily cover a marked line in normal scrollback.
  const buffer = bellRow >= 0 ? term.buffer.normal : term.buffer.active;
  const selection = bellRow === undefined ? term.getSelectionPosition() : null;
  const cursorLine = buffer.baseY + buffer.cursorY;
  const parts = [];
  const folders = [], commands = [], reportedRows = new Map(), commandOffsets = new Map();
  if (buffer.type === "normal") {
    for (const { marker, locations } of session.directoryReports ?? [])
      if (!marker.isDisposed) reportedRows.set(marker.line, locations);
    for (const command of session.commands) {
      for (const point of [command.start, command.output, command.end]) {
        if (point && !point.marker.isDisposed) commandOffsets.set(point.marker.line, {});
      }
    }
  }
  let length = 0, used = 0, viewport = 0, start, end, logicalStart = 0, lineReports;
  let bellStart, bellEnd;
  function finishReports() {
    if (!lineReports) return;
    for (const location of lineReports)
      folders.push({ offset: Math.min(length, logicalStart + location.offset), folder: location.folder });
    lineReports = undefined;
  }
  // xterm reports columns in cells. Textarea positions count UTF-16 code units.
  const textOffset = (line, text, x) => Math.min(text.length, line.translateToString(false, 0, x).length);
  let next = buffer.getLine(0), commandLine;
  for (let y = 0; y < buffer.length; y++) {
    const line = next;
    next = buffer.getLine(y + 1);
    if (y && !line.isWrapped) {
      finishReports();
      parts.push("\n");
      length++;
      logicalStart = length;
    }
    const text = terminalLineText(line, next);
    if (!y || !line.isWrapped || commandOffsets.has(y)) {
      commandLine = commandOffsets.get(y);
      if (commandLine) commandLine.start = length;
    }
    if (reportedRows.has(y)) lineReports = reportedRows.get(y);
    if (y === buffer.viewportY) viewport = length;
    if (selection?.start.y === y) start = length + textOffset(line, text, selection.start.x);
    if (selection?.end.y === y) end = length + textOffset(line, text, selection.end.x);
    parts.push(text);
    length += text.length;
    if (commandLine) commandLine.end = length;
    if (y === bellRow) bellStart = logicalStart;
    if (logicalStart === bellStart) bellEnd = length;
    if (text || y <= cursorLine) used = length;
  }
  finishReports();
  const text = parts.join("").slice(0, used);
  const position = point => {
    const line = commandOffsets.get(point.marker.line);
    return line ? Math.min(line.start + point.offset, line.end) : NaN;
  };
  if (buffer.type === "normal") {
    for (const command of session.commands) {
      if (!command.output) continue;
      const start = position(command.start), output = position(command.output);
      let end = command.end ? position(command.end) : used;
      if (!(start < output && output <= end && end <= used)) continue;
      // The prompt at the start of the next line owns the separating newline.
      if (text[end - 1] === "\n") end--;
      const label = text.slice(start, output).trim().replace(/\s+/g, " ");
      if (label) commands.push({ start, end, label, exitCode: command.exitCode });
    }
  }
  if (bellRow !== undefined)
    return { text, start: Math.min(bellStart ?? used, used), end: Math.min(bellEnd ?? used, used), folders, commands };
  // A rectangular terminal selection can skip cells between its endpoints.
  if (start !== undefined && end > start && end <= used &&
      text.slice(start, end).replaceAll("\u00a0", " ") === term.getSelection().replaceAll("\r\n", "\n"))
    return { text, start, end, folders, commands };
  const caret = buffer.viewportY === buffer.baseY ? used : Math.min(viewport, used);
  return { text, start: caret, end: caret, folders, commands };
}

function installTerminalActions(panel, currentSession, placeControls) {
  const slot = document.getElementById("terminal-controls-slot");
  const group = slot.firstElementChild, tabs = document.getElementById("terminal-tabs");
  const trigger = document.getElementById("terminal-actions"), popover = document.getElementById("terminal-actions-popover");
  let owner, scrollLeft, visit = 0, pointer;

  function fit() {
    const box = trigger.getBoundingClientRect();
    placeContextMenu(popover, { x: box.right, y: box.bottom + 4, endAligned: true });
  }
  function update() {
    if (owner) {
      if (panel.hidden || currentSession() !== owner) close();
      else fit();
      return;
    }
    // Measure the space the controls would have with the disclosure removed.
    const inToolbar = trigger.parentElement === slot.parentElement;
    const gap = parseFloat(getComputedStyle(slot.parentElement).columnGap) || 0;
    const available = slot.clientWidth + (inToolbar && !trigger.hidden ? trigger.offsetWidth + gap : 0);
    const needed = !panel.hidden && (!inToolbar || (slot.getClientRects().length && group.scrollWidth > available + 1));
    if (!needed && document.activeElement === trigger && !panel.hidden) tabs.focus({ preventScroll: true });
    trigger.hidden = !needed;
  }
  function close(restore = false) {
    if (!owner) return;
    owner = undefined;
    if (popover.matches(":popover-open")) popover.hidePopover();
    slot.append(group);
    trigger.setAttribute("aria-expanded", "false");
    placeControls();
    group.scrollLeft = scrollLeft;
    if (restore) (trigger.hidden ? tabs : trigger).focus({ preventScroll: true });
  }
  function open() {
    if (owner) return close(true);
    if (trigger.hidden || !currentSession()) return;
    owner = currentSession();
    visit++;
    scrollLeft = group.scrollLeft;
    // Reuse the live controls, including their shell-specific press and release handlers.
    popover.append(group);
    popover.showPopover();
    trigger.setAttribute("aria-expanded", "true");
    placeControls();
    tabs.focus({ preventScroll: true });
  }
  activateOnEnterRelease(trigger, open, currentSession);
  activateOnEnterRelease(document.getElementById("terminal-actions-close"), () => close(true), () => owner);
  group.addEventListener("pointerdown", event => {
    if (event.isPrimary && event.button === 0)
      pointer = { target: event.target.closest("button, select"), visit: owner ? visit : 0 };
  }, true);
  group.addEventListener("click", event => {
    const pressed = pointer;
    pointer = undefined;
    if ((event.detail || event.pointerType) && pressed &&
        (pressed.visit !== (owner ? visit : 0) || pressed.target !== event.target.closest("button, select"))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  popover.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented && !isCompositionKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  });
  function outside(event) {
    if (owner && !trigger.contains(event.target) && !popover.contains(event.target) &&
        !document.querySelector("dialog[open]")) close();
  }
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("focusin", outside);
  popover.addEventListener("focusout", ({ target, relatedTarget }) => {
    if (relatedTarget || !(target.disabled || target.hidden)) return;
    queueMicrotask(() => {
      if (owner && document.activeElement === document.body && !document.querySelector("dialog[open]"))
        tabs.focus({ preventScroll: true });
    });
  });
  popover.addEventListener("toggle", () => { if (owner && !popover.matches(":popover-open")) close(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) close(); });
  let resizeFrame;
  const resize = new ResizeObserver(() => {
    // Showing the overflow button changes the observed slot's width.
    resizeFrame ??= requestAnimationFrame(() => {
      resizeFrame = undefined;
      update();
    });
  });
  resize.observe(slot);
  for (const control of group.children) resize.observe(control);
  window.visualViewport?.addEventListener("resize", update);
  window.visualViewport?.addEventListener("scroll", () => { if (owner) fit(); });
  return { get open() { return Boolean(owner); }, update, close };
}

function terminalPairKey(owned) {
  return owned.length > 1 ? owned.map(session => session.number).join(",") : undefined;
}

function setSwitcherChildren(parent, children) {
  if (parent.childElementCount !== children.length ||
      children.some((child, index) => parent.children[index] !== child))
    parent.replaceChildren(...children);
}

function installTerminalSwitcher(sessions, tabs, currentSession, showTerminal, readTerminal) {
  const trigger = document.getElementById("terminal-switch"), dialog = document.getElementById("terminal-switch-dialog");
  const query = document.getElementById("terminal-switch-query"), list = document.getElementById("terminal-switch-results");
  const empty = document.getElementById("terminal-switch-empty");
  const title = document.getElementById("terminal-switch-title");
  const showMode = document.getElementById("terminal-switch-show-mode"), readMode = document.getElementById("terminal-switch-read-mode");
  const stateButton = document.getElementById("terminal-switch-state"), stateLabel = stateButton.querySelector("bdi");
  const stateMenu = document.getElementById("terminal-switch-states");
  const choices = [...stateMenu.querySelectorAll("[data-state]")];
  let view, pressed, escapePress, composing = false;
  const closeStates = installDialogMenu(stateButton, stateMenu, {
    activate: activateOnEnterRelease, owner: () => view,
    first: () => stateMenu.querySelector('[aria-checked="true"]'),
  });

  function setState(choice) {
    view.state = choice.dataset.state;
    stateLabel.textContent = choice.textContent;
    for (const item of choices) item.setAttribute("aria-checked", String(item === choice));
  }
  for (const choice of choices) {
    const owner = () => !stateMenu.hidden && view;
    activateOnEnterRelease(choice, () => {
      if (!owner()) return;
      setState(choice);
      closeStates(true);
      update(true);
    }, owner);
  }

  function close(restore = false) {
    if (!view) return;
    const { opener, previousFocus } = view;
    closeStates();
    view = pressed = escapePress = undefined;
    composing = false;
    if (dialog.open) dialog.close();
    query.value = "";
    query.removeAttribute("aria-activedescendant");
    list.replaceChildren();
    empty.hidden = true;
    if (restore && !document.querySelector("dialog[open]") &&
        (document.activeElement === document.body || document.activeElement === previousFocus || dialog.contains(document.activeElement))) {
      const target = [opener, tabs, document.getElementById("toggle-workspace-terminal"), document.getElementById("message")]
        .find(element => element?.isConnected && !element.closest("[inert]") && element.getClientRects().length);
      target?.focus({ preventScroll: true });
    }
  }
  function choose(session, read = view?.read) {
    if (!view || !session || sessions.get(session.number) !== session || !view.matches.includes(session)) return;
    if (read) {
      if (!session.term) return;
      const visit = view, text = query.value;
      const caret = [query.selectionStart, query.selectionEnd, query.selectionDirection];
      highlight(session, true);
      query.focus({ preventScroll: true });
      readTerminal(session, {
        parentDialog: dialog,
        returnFocus() {
          if (view !== visit || !dialog.open) return;
          if (query.value === text) query.setSelectionRange(...caret);
          return query;
        },
        closeParent() { if (view === visit) close(); },
      });
      return;
    }
    const { opener } = view;
    close();
    showTerminal(session, opener);
  }
  function highlight(session, reveal) {
    if (view.selected && view.selected !== session) view.rows.get(view.selected)?.setAttribute("aria-selected", "false");
    view.selected = session;
    const row = view.rows.get(session);
    if (!row) {
      view.target = undefined;
      query.removeAttribute("aria-activedescendant");
      return;
    }
    if (view.target?.session !== session || view.target.criteria !== view.criteria)
      view.target = { session, criteria: view.criteria };
    if (row.getAttribute("aria-selected") !== "true") row.setAttribute("aria-selected", "true");
    if (query.getAttribute("aria-activedescendant") !== row.id) query.setAttribute("aria-activedescendant", row.id);
    if (reveal) row.scrollIntoView({ block: "nearest" });
  }
  function rowFor(session, name, program) {
    let row = view.rows.get(session);
    if (!row) {
      row = document.createElement("button");
      row.type = "button";
      row.tabIndex = -1;
      row.id = "terminal-switch-option-" + session.number;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      const detail = document.createElement("small"), programPart = document.createElement("span");
      programPart.append(" · Program ", document.createElement("bdi"));
      detail.append(document.createElement("span"), programPart);
      row.append(document.createElement("bdi"), detail);
      const visit = view;
      const current = () => view === visit && row.isConnected && view.matches.includes(session) && view.criteria;
      activateOnEnterRelease(row, () => { if (current()) choose(session); }, current);
      view.rows.set(session, row);
    }
    const details = ["Terminal " + session.number, session.threadId ? "Session terminal" : "Standalone"];
    details.push(session.finished ? "Closed" : session.ready ? "Running" : "Starting");
    if (session === currentSession()) details.push("Current");
    const secondary = details.join(" · ");
    if (row.firstElementChild.textContent !== name) row.firstElementChild.textContent = name;
    const detail = row.lastElementChild, programPart = detail.lastElementChild;
    if (detail.firstElementChild.textContent !== secondary) detail.firstElementChild.textContent = secondary;
    const separateProgram = program !== name ? program : "";
    if (programPart.lastElementChild.textContent !== separateProgram) programPart.lastElementChild.textContent = separateProgram;
    programPart.hidden = !separateProgram;
    return row;
  }
  function update(reveal = false) {
    trigger.hidden = sessions.size < 2;
    if (!view) return;
    if (!sessions.size) return close(true);
    const needle = query.value.trim().normalize("NFC").toLowerCase(), number = exactTerminalNumber(needle);
    if (view.criteria?.query !== query.value || view.criteria.read !== view.read || view.criteria.state !== view.state)
      view.criteria = { query: query.value, read: view.read, state: view.state };
    const matches = [], rows = [];
    for (const option of tabs.options) {
      const session = sessions.get(Number(option.value));
      if (!session || (view.read && !session.term)) continue;
      if ((view.state === "closed" && !session.finished) || (view.state === "running" && !session.ready)) continue;
      const name = session.customName || session.reportedTitle || session.directoryName || session.shell || "Terminal";
      const program = session.reportedTitle || session.shell || "";
      if (number !== null ? session.number !== number :
          ![name, program, "Terminal " + session.number].some(value => value.normalize("NFC").toLowerCase().includes(needle))) continue;
      matches.push(session);
      rows.push(rowFor(session, name, program));
    }
    const present = new Set(matches);
    for (const session of view.rows.keys()) if (!present.has(session)) view.rows.delete(session);
    view.matches = matches;
    setSwitcherChildren(list, rows);
    let selected = view.selected;
    if (!present.has(selected)) selected = present.has(currentSession()) ? currentSession() : matches[0];
    highlight(selected, reveal || selected !== view.selected);
    empty.hidden = matches.length > 0;
    if (!matches.length) empty.textContent = view.state === "all"
      ? (view.read ? "No matching terminal output" : "No matching terminals")
      : "No matching " + view.state + " terminals";
  }
  function setMode(read) {
    view.read = read;
    title.textContent = read ? "Read terminal output" : "Switch terminal";
    showMode.setAttribute("aria-pressed", String(!read));
    readMode.setAttribute("aria-pressed", String(read));
  }
  function open(opener, initial = "", read = false) {
    if (view) return true;
    if (!sessions.size || document.querySelector("dialog[open]")) return false;
    view = { opener, previousFocus: document.activeElement, rows: new Map(), matches: [], selected: currentSession() };
    setMode(read);
    setState(choices[0]);
    query.value = initial;
    dialog.showModal();
    update(true);
    query.focus({ preventScroll: true });
    return true;
  }
  query.oninput = () => { if (view) update(true); };
  query.addEventListener("compositionstart", () => { composing = true; pressed = escapePress = undefined; });
  query.addEventListener("compositionend", () => { composing = false; if (view) update(true); });
  query.onblur = () => { pressed = undefined; };
  query.onkeydown = event => {
    if (!view || composing || isCompositionKey(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) pressed = { choice: view.target, read: view.read || event.shiftKey };
      return;
    }
    if (event.shiftKey || !view.matches.length || !["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key)) return;
    event.preventDefault();
    const index = view.matches.indexOf(view.selected);
    const step = event.key.endsWith("Down") ? 1 : -1;
    const next = event.key.startsWith("Page") ? scrollByPage(list, index, step, i => list.children[i]) : index + step;
    highlight(view.matches[Math.max(0, Math.min(view.matches.length - 1, next))], true);
  };
  query.onkeyup = event => {
    if (event.key !== "Enter") return;
    const press = pressed;
    pressed = undefined;
    if (!press?.choice || composing || isCompositionKey(event) || view?.target !== press.choice) return;
    event.preventDefault();
    choose(press.choice.session, press.read);
  };
  for (const button of [showMode, readMode]) {
    activateOnEnterRelease(button, () => {
      if (!view) return;
      setMode(button === readMode);
      update(true);
      query.focus({ preventScroll: true });
    }, () => view);
  }
  activateOnEnterRelease(trigger, () => open(trigger), currentSession);
  activateOnEnterRelease(document.getElementById("terminal-switch-close"), () => dialog.close(), () => view);
  dialog.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.key !== "Escape" || composing || isCompositionKey(event) ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) escapePress = { view, origin: event.target };
  });
  dialog.addEventListener("keyup", event => {
    if (event.key !== "Escape" || !escapePress) return;
    const current = escapePress.view === view && escapePress.origin === event.target;
    escapePress = undefined;
    event.preventDefault();
    event.stopPropagation();
    if (current && !composing && !isCompositionKey(event)) close(true);
  });
  dialog.addEventListener("focusout", event => { if (escapePress?.origin === event.target) escapePress = undefined; });
  dialog.oncancel = event => { if (composing || escapePress || closeStates(true)) event.preventDefault(); };
  dialog.onclose = () => { if (!dialog.open) close(true); };
  return { open, update, close };
}

function installSessionTerminalPair(ownedTerminals, preferredPair, showPair) {
  const dialog = document.getElementById("terminal-pair-dialog"), owner = document.getElementById("terminal-pair-owner");
  const fields = [document.getElementById("terminal-pair-first"), document.getElementById("terminal-pair-second")];
  const apply = document.getElementById("terminal-pair-apply"), swap = document.getElementById("terminal-pair-swap");
  const status = document.getElementById("terminal-pair-status");
  let view;
  function close(restore = false) {
    if (!view) return;
    const { returnFocus } = view.options;
    view = undefined;
    if (dialog.open) dialog.close();
    owner.textContent = "";
    status.textContent = "";
    status.hidden = true;
    for (const field of fields) field.replaceChildren();
    apply.disabled = swap.disabled = true;
    if (restore && !document.querySelector("dialog[open]") &&
        (document.activeElement === document.body || dialog.contains(document.activeElement)))
      returnFocus?.()?.focus({ preventScroll: true });
  }
  function update(id) {
    if (!view || view.id !== id) return;
    const owned = ownedTerminals(id);
    if (owned.length < 2) return close(true);
    const focused = document.activeElement;
    view.slots = view.slots.map(session => owned.includes(session) ? session : undefined);
    fields.forEach((field, index) => {
      const existing = new Map(Array.from(field.options, option => [option.value, option]));
      existing.delete("");
      for (const session of owned) {
        const value = String(session.number);
        let option = existing.get(value);
        if (!option) {
          option = new Option("", value);
          option.dir = "auto";
          field.add(option);
        }
        existing.delete(value);
        const suffix = (session.finished ? " (closed)" : "") + (session.catalogLabel.bellId ? " · Bell" : "");
        const label = `Terminal ${value}${suffix} · ${session.catalogLabel.name}`;
        if (option.textContent !== label) option.textContent = label;
        const unavailable = session === view.slots[1 - index];
        if (option.disabled !== unavailable) option.disabled = unavailable;
      }
      for (const missing of existing.values()) missing.remove();
      const selection = String(view.slots[index]?.number ?? "");
      if (field.value !== selection) field.value = selection;
    });
    const [first, second] = view.slots;
    if (!first || !second || first === second) view.target = undefined;
    else if (!view.target || view.target.first !== first || view.target.second !== second) view.target = { first, second };
    apply.disabled = swap.disabled = !view.target;
    let message = "";
    if (!view.target) {
      message = !first && !second ? "Choose terminals for both panes."
        : `Choose another terminal for the ${first ? "second" : "first"} pane.`;
    }
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
    if (!view.target && (focused === apply || focused === swap))
      fields[first ? 1 : 0].focus({ preventScroll: true });
  }
  function open(id, key, options) {
    if (view || dialog.open) return;
    const owned = ownedTerminals(id);
    if (!key || key !== terminalPairKey(owned)) return;
    const slots = preferredPair(owned);
    if (owned.length === 2) return showPair(slots, options);
    view = { id, slots, options };
    owner.textContent = options.ownerTitle;
    for (const field of fields) {
      const empty = new Option("Choose a terminal", "");
      empty.disabled = true;
      field.add(empty);
    }
    update(id);
    dialog.showModal();
    fields[0].focus({ preventScroll: true });
  }
  fields.forEach((field, index) => {
    field.onchange = () => {
      if (!view) return;
      const chosen = ownedTerminals(view.id).find(session => String(session.number) === field.value);
      if (chosen && chosen !== view.slots[1 - index]) view.slots[index] = chosen;
      update(view.id);
    };
  });
  activateOnEnterRelease(swap, () => {
    if (view?.target) {
      view.slots = [view.target.second, view.target.first];
      update(view.id);
    }
  }, () => view?.target);
  activateOnEnterRelease(apply, () => {
    if (!view?.target) return;
    const { first, second } = view.target, { options, id } = view;
    const owned = ownedTerminals(id);
    if (!owned.includes(first) || !owned.includes(second)) return update(id);
    close();
    showPair([first, second], options);
  }, () => view?.target);
  activateOnEnterRelease(document.getElementById("terminal-pair-cancel"), () => dialog.close(), () => view);
  dialog.onclose = () => { if (!dialog.open) close(true); };
  return { open, update, close };
}

function installTerminalFolders(button, currentSession, copyText, newSessionInFolder) {
  const dialog = document.getElementById("terminal-folders-dialog");
  const name = document.getElementById("terminal-folder-name"), owner = document.getElementById("terminal-folder-owner");
  const closeButton = document.getElementById("terminal-folders-close");
  const unavailable = document.getElementById("terminal-folder-unavailable");
  const fields = [...dialog.querySelectorAll("[data-folder-kind]")].map(group => ({
    kind: group.dataset.folderKind, group, label: group.querySelector("dt"),
    value: group.querySelector("bdi"), button: group.querySelector("[data-copy-folder]"),
    create: group.querySelector("[data-new-session-folder]"),
  }));
  let view, canCreate = false;
  function update(session) {
    if (!view || view.session !== session) return;
    name.textContent = session.caption.textContent;
    const same = session.reportedFolder && session.reportedFolder === session.cwd;
    const focused = document.activeElement;
    for (const field of fields) {
      const reported = field.kind === "reported";
      const path = reported ? session.reportedFolder : !same && session.cwd;
      field.label.textContent = reported ? (same ? "Reported and starting folder" : "Last reported folder") : "Starting folder";
      if (field.action?.path !== path || field.action?.view !== view) field.action = path ? { path, view } : null;
      if (field.value.textContent !== (path || "")) field.value.textContent = path || "";
      field.group.hidden = !path;
      field.create.hidden = !newSessionInFolder;
      field.create.disabled = !canCreate;
    }
    unavailable.hidden = fields.some(field => field.action);
    if (fields.some(field => (field.button === focused || field.create === focused) && field.group.hidden) ||
        fields.some(field => field.create === focused && field.create.disabled))
      (fields.find(field => field.action)?.button ?? closeButton).focus({ preventScroll: true });
  }
  function close(session, restore = false) {
    if (!view || (session && view.session !== session)) return;
    const returnFocus = view.returnFocus;
    view = undefined;
    if (dialog.open) dialog.close();
    name.textContent = owner.textContent = "";
    for (const field of fields) {
      field.action = null;
      field.value.textContent = "";
      field.group.hidden = true;
    }
    if (restore && returnFocus && !document.querySelector("dialog[open]") &&
        (document.activeElement === document.body || dialog.contains(document.activeElement)))
      returnFocus()?.focus({ preventScroll: true });
  }
  function open(session, { ownerTitle, returnFocus } = {}) {
    if (dialog.open || (!session?.reportedFolder && !session?.cwd)) return;
    view = { session, returnFocus };
    owner.textContent = ownerTitle ?? "";
    owner.parentElement.hidden = !ownerTitle;
    update(session);
    dialog.showModal();
    (fields.find(field => field.action)?.button ?? closeButton).focus({ preventScroll: true });
  }
  for (const field of fields) {
    activateOnEnterRelease(field.button, () => {
      const action = field.action;
      if (dialog.open && action) void copyText(action.path, "Terminal folder copied", "Copy terminal folder", false,
        () => dialog.open && field.action === action);
    }, () => field.action);
    const createTarget = () => canCreate && dialog.open && field.action;
    activateOnEnterRelease(field.create, () => {
      const action = createTarget();
      if (!action) return;
      newSessionInFolder(action.path, created => {
        if (view !== action.view) return;
        if (created) close();
        else if (dialog.open && !document.querySelector("dialog[open]:not(#terminal-folders-dialog)")) {
          const target = canCreate && field.action === action && !field.group.hidden
            ? field.create : fields.find(item => item.action)?.button ?? closeButton;
          target.focus({ preventScroll: true });
        }
      });
    }, createTarget);
  }
  function setCreationEnabled(enabled) {
    const next = Boolean(enabled && newSessionInFolder);
    if (next === canCreate) return;
    canCreate = next;
    if (view) update(view.session);
  }
  activateOnEnterRelease(button, () => open(currentSession()), currentSession);
  closeButton.onclick = () => dialog.close();
  dialog.onclose = () => { if (!dialog.open) close(undefined, true); };
  return { open, update, close, setCreationEnabled };
}

function installTerminalFileOpener(openFile) {
  const fileDialog = document.getElementById("terminal-file-dialog");
  const fileLocation = document.getElementById("terminal-file-location"), folder = document.getElementById("terminal-file-folder");
  const folderLabel = document.getElementById("terminal-file-folder-label"), fileSubmit = document.getElementById("terminal-file-open");
  let pending;
  function close(session) {
    if (session && pending?.session !== session) return;
    pending = undefined;
    folder.value = fileLocation.textContent = "";
    if (fileDialog.open) fileDialog.close();
  }
  function relativeTarget() {
    if (!pending || !pending.current()) return null;
    const base = resolveLocalLink(folder.value.trim(), null, { literal: true });
    if (!base) return null;
    if (pending.relative?.base !== base.path) {
      const path = resolveLocalLink(pending.file.target.path, base.path, { literal: true });
      if (!path) return null;
      pending.relative = { base: base.path, target: { ...pending.file.target, path: path.path } };
    }
    return pending.relative;
  }
  function show(file, { session, reported, current, chosen, remember }) {
    const absolute = resolveLocalLink(file.target.path, null, { literal: true });
    if (absolute) {
      openFile({ ...file.target, path: absolute.path });
      return;
    }
    pending = { file, session, current, remember };
    folder.value = chosen ?? reported ?? session.cwd ?? "";
    folderLabel.textContent = chosen ? "Folder previously used for this selection" : reported
      ? "Last folder reported before this output" : "Folder (terminal starting directory)";
    fileLocation.textContent = file.text;
    fileSubmit.disabled = !relativeTarget();
    fileDialog.showModal();
    folder.focus({ preventScroll: true });
  }
  folder.oninput = () => {
    folderLabel.textContent = "Folder";
    fileSubmit.disabled = !relativeTarget();
  };
  function openRelativeFile() {
    const action = relativeTarget();
    if (!action) return;
    pending.remember?.(action.base);
    close();
    openFile(action.target);
  }
  activateOnEnterRelease(fileSubmit, openRelativeFile, relativeTarget);
  fileDialog.querySelector("form").onsubmit = event => {
    event.preventDefault();
    openRelativeFile();
  };
  document.getElementById("terminal-file-cancel").onclick = () => close();
  fileDialog.onclose = () => { if (!fileDialog.open) close(); };
  return { show, close };
}

function installFindOption(button, owner, refresh) {
  activateOnEnterRelease(button, () => {
    if (!owner()) return;
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    refresh();
  }, owner);
}

function installOutputFind(dialog, field, { current, prepare, reveal, changed, matchesChanged }) {
  const byId = id => document.getElementById(id);
  const toggle = byId("terminal-output-find-toggle"), form = byId("terminal-output-find");
  const query = byId("terminal-output-query"), count = byId("terminal-output-find-count");
  const previous = byId("terminal-output-prev"), next = byId("terminal-output-next");
  const matchCase = byId("terminal-output-find-case"), wholeWords = byId("terminal-output-find-words");
  const perLine = byId("terminal-output-find-per-line");
  const result = byId("terminal-output-result"), before = byId("terminal-output-before");
  const word = byId("terminal-output-word"), after = byId("terminal-output-after");
  let search;
  function clearExcerpt() {
    before.textContent = word.textContent = after.textContent = "";
  }
  function matchCount() {
    const n = search.offsets.length;
    if (search.perLine) return n === 1 ? "1 line" : n + " lines";
    return n === 1 ? "1 match" : n + " matches";
  }
  function selectMatch(index) {
    const { text, offsets, ends, lines } = search, start = offsets[index], end = ends[index];
    const matched = text.slice(start, end);
    const line = lowerBound(lines, start + 1) - 1;
    const lineStart = lines[line], lineEnd = (lines[line + 1] ?? text.length + 1) - 1;
    search.match = { index, start, end };
    count.textContent = (index + 1) + " of " + (search.perLine ? matchCount() : offsets.length) + " · Line " + (line + 1);
    // A textarea's selection is invisible while the search input has focus.
    const prefix = text.slice(Math.max(lineStart, start - 96), start).replace(/^[\uDC00-\uDFFF]/u, "");
    const suffix = text.slice(end, Math.min(lineEnd, end + 96)).replace(/[\uD800-\uDBFF]$/u, "");
    before.textContent = (start - lineStart > 96 ? "…" : "") + prefix;
    word.textContent = matched;
    after.textContent = suffix + (lineEnd - end > 96 ? "…" : "");
    // Keep the two reading positions when comparing adjacent matches.
    const last = search.position?.start === start ? search.position : search.previous;
    const style = getComputedStyle(field);
    if (last?.start === start && field.clientWidth === last.width && field.clientHeight === last.height &&
        field.scrollHeight === last.scrollHeight && style.font === last.font && style.lineHeight === last.lineHeight) {
      field.setSelectionRange(start, end);
      field.scrollTop = last.top;
    } else {
      reveal(text, start, end);
      search.previous = search.position;
      search.position = {
        start, top: field.scrollTop, width: field.clientWidth, height: field.clientHeight,
        scrollHeight: field.scrollHeight, font: style.font, lineHeight: style.lineHeight,
      };
    }
    changed();
  }
  function searchText() {
    if (!search || search.composing) return;
    search.perLine = perLine.getAttribute("aria-pressed") === "true";
    const anchor = search.perLine
      ? search.lines[lowerBound(search.lines, field.selectionStart + 1) - 1]
      : field.selectionStart;
    const { starts: offsets, ends } = literalSearchRanges(search.text, query.value, {
      caseSensitive: matchCase.getAttribute("aria-pressed") === "true",
      wholeWords: wholeWords.getAttribute("aria-pressed") === "true",
    }, search.perLine ? search.lines : undefined);
    search.ends = ends;
    search.offsets = offsets;
    search.match = null;
    matchesChanged(offsets);
    previous.disabled = next.disabled = !offsets.length;
    result.hidden = !query.value;
    if (offsets.length) {
      const index = lowerBound(offsets, anchor);
      selectMatch(index === offsets.length ? 0 : index);
    } else {
      count.textContent = query.value ? (search.perLine ? "No matching lines" : "No matches") : "";
      clearExcerpt();
      const { start, end, direction, top, left } = search.original;
      field.setSelectionRange(start, end, direction);
      field.scrollTop = top;
      field.scrollLeft = left;
      changed();
    }
  }
  function step(delta) {
    if (!search?.offsets.length || search.composing) return;
    const { offsets, match } = search;
    let index;
    if (match && field.selectionStart === match.start && field.selectionEnd === match.end)
      index = (match.index + delta + offsets.length) % offsets.length;
    else if (delta > 0) {
      index = lowerBound(offsets, field.selectionEnd);
      if (index === offsets.length) index = 0;
    } else {
      index = lowerBound(offsets, field.selectionStart) - 1;
      if (index < 0) index = offsets.length - 1;
    }
    selectMatch(index);
  }
  function selectionChanged() {
    const match = search?.match;
    if (match && (field.selectionStart !== match.start || field.selectionEnd !== match.end)) {
      search.match = null;
      count.textContent = matchCount();
      clearExcerpt();
    }
  }
  function close(focus = false) {
    if (!search) return false;
    search = undefined;
    form.hidden = result.hidden = true;
    matchCase.setAttribute("aria-pressed", "false");
    wholeWords.setAttribute("aria-pressed", "false");
    perLine.setAttribute("aria-pressed", "false");
    previous.disabled = next.disabled = true;
    query.value = count.textContent = "";
    clearExcerpt();
    toggle.setAttribute("aria-expanded", "false");
    matchesChanged(null);
    if (focus && dialog.open) field.focus({ preventScroll: true });
    return true;
  }
  function open() {
    if (!dialog.open || !current() || !field.value) return;
    if (!search) prepare();
    if (!search || (document.activeElement === field && !search.match && field.selectionStart !== field.selectionEnd)) {
      const text = field.value, start = field.selectionStart, end = field.selectionEnd;
      const original = { start, end, direction: field.selectionDirection, top: field.scrollTop, left: field.scrollLeft };
      const selected = text.slice(start, end);
      search = { text, original, lines: current().lines, offsets: [], match: null };
      query.value = selected.includes("\n") ? "" : selected;
      form.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      searchText();
    }
    query.focus({ preventScroll: true });
    query.select();
  }
  activateOnEnterRelease(toggle, () => search ? close(true) : open(), () => search ?? current());
  for (const option of [matchCase, wholeWords, perLine])
    installFindOption(option, () => search?.composing ? null : search, searchText);
  const owner = () => search?.match ?? search?.offsets;
  activateOnEnterRelease(previous, () => step(-1), owner);
  activateOnEnterRelease(next, () => step(1), owner);
  query.oninput = searchText;
  query.addEventListener("compositionstart", () => { if (search) search.composing = true; });
  query.addEventListener("compositionend", () => { if (search) { search.composing = false; searchText(); } });
  form.onsubmit = event => { event.preventDefault(); step(1); };
  dialog.addEventListener("keydown", event => {
    if (event.defaultPrevented || isCompositionKey(event) || search?.composing || event.altKey) return;
    if (event.ctrlKey !== event.metaKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) open();
    } else if (!event.ctrlKey && !event.metaKey) {
      if (event.key === "Escape" && (search || event.repeat)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close(true);
      } else if (search && (event.key === "F3" || (event.target === query && event.key === "Enter"))) {
        event.preventDefault();
        event.stopPropagation();
        step(event.shiftKey ? -1 : 1);
      }
    }
  });
  return { close, selectionChanged, toggle };
}

function installOutputReader(readButton, { currentSession, currentDraft, copyText, addToDraft, files }) {
  const outputDialog = document.getElementById("terminal-output-dialog");
  const outputName = document.getElementById("terminal-output-name");
  const outputField = document.getElementById("terminal-output-text");
  const outputCopy = document.getElementById("terminal-output-copy");
  const commandSelect = document.getElementById("terminal-output-command");
  const outputRange = document.getElementById("terminal-output-range");
  const outputHint = document.getElementById("terminal-output-hint");
  const numbers = document.getElementById("terminal-output-numbers"), from = document.getElementById("terminal-output-from");
  const through = document.getElementById("terminal-output-through"), go = document.getElementById("terminal-output-go");
  const bounds = document.getElementById("terminal-output-bounds");
  const draftButton = document.getElementById("terminal-output-add-draft");
  const draftName = draftButton.querySelector("bdi"), draftId = draftButton.querySelector("small");
  const draftError = document.getElementById("terminal-output-draft-error");
  const fileButton = document.getElementById("terminal-output-file");
  const download = document.getElementById("terminal-output-download");
  const menu = document.getElementById("terminal-output-download-menu");
  const allOutput = document.getElementById("terminal-download-all");
  const selection = document.getElementById("terminal-download-selection");
  const matchingLines = document.getElementById("terminal-download-matches");
  let reading, matchOffsets;
  const find = installOutputFind(outputDialog, outputField, {
    current: () => reading, reveal: positionOutput, changed: updateOutputCopy,
    prepare: () => { if (reading.range) setLineSelectionMode(false, true); },
    matchesChanged(offsets) {
      matchOffsets = offsets?.length ? offsets : null;
      if (!matchOffsets && document.activeElement === matchingLines) allOutput.focus({ preventScroll: true });
      matchingLines.hidden = !matchOffsets;
    },
  });
  function selectedFile() {
    const start = outputField.selectionStart, end = outputField.selectionEnd;
    if (!reading || !files || !outputDialog.open || reading.range || start === end ||
        end - start > MAX_TERMINAL_FILE_REFERENCE_LENGTH) return null;
    if (reading.file?.start !== start || reading.file.end !== end) {
      const selection = outputField.value.slice(start, end), text = selection.trim();
      reading.file = { start, end, text, offset: start + selection.indexOf(text), target: terminalFileReference(text) };
    }
    return reading.file.target ? reading.file : null;
  }
  activateOnEnterRelease(fileButton, () => {
    const file = selectedFile();
    if (!file) return;
    files.show(file, {
      session: reading.session,
      reported: reading.folders.findLast(report => report.offset <= file.offset)?.folder,
      current: () => selectedFile() === file,
      chosen: reading.folderChoices?.get(file.offset),
      remember: base => (reading.folderChoices ??= new Map()).set(file.offset, base),
    });
  }, selectedFile);
  function draftAction() {
    const target = currentDraft();
    const start = outputField.selectionStart, end = outputField.selectionEnd;
    if (!reading || !outputDialog.open || !target || !addToDraft || reading.range || start === end) return null;
    const previous = reading.draftAction;
    if (previous?.target !== target || previous.start !== start || previous.end !== end)
      reading.draftAction = { target, start, end };
    return reading.draftAction;
  }
  function updateDraft() {
    const target = reading && addToDraft && currentDraft();
    const focused = document.activeElement === draftButton;
    draftButton.hidden = !target;
    const name = target?.name ?? "";
    const duplicate = name && name === reading?.ownerTitle && reading.session.threadId !== target.id;
    const tail = duplicate ? target.id.slice(-8) : "";
    if (draftName.textContent !== name || draftId.textContent !== tail) {
      draftName.textContent = name;
      draftId.textContent = tail;
      draftId.hidden = !tail;
      if (name) draftButton.title = "Add selected output to the draft for " + name + (duplicate ? " (" + target.id + ")" : "");
      else draftButton.removeAttribute("title");
    }
    const action = draftAction();
    draftButton.disabled = !action;
    if (!draftError.hidden && reading?.failedAction !== action) {
      draftError.hidden = true;
      draftError.textContent = "";
    }
    if (focused && !action && outputDialog.open) outputField.focus({ preventScroll: true });
  }
  const closeDownloads = installDialogMenu(download, menu, {
    activate: activateOnEnterRelease, owner: () => reading, first: () => allOutput,
  });
  function downloadOwner() { return !menu.hidden && outputDialog.open && reading; }
  function selectedDownload() {
    const action = downloadOwner() && copyAction();
    return action && action.start !== action.end ? action : null;
  }
  function matchingDownload() {
    return downloadOwner() && matchOffsets;
  }
  function saveOutput(text, suffix = "") {
    const name = "terminal-" + reading.session.number + suffix + ".txt";
    downloadTextFile(text, name, "text/plain;charset=utf-8");
    closeDownloads(true);
  }
  activateOnEnterRelease(allOutput, () => {
    if (downloadOwner()) saveOutput(outputField.value);
  }, downloadOwner);
  activateOnEnterRelease(selection, () => {
    const action = selectedDownload();
    if (action) saveOutput(outputField.value.slice(action.start, action.end), "-selection");
  }, selectedDownload);
  activateOnEnterRelease(matchingLines, () => {
    const offsets = matchingDownload();
    if (!offsets) return;
    const text = outputField.value, parts = [];
    for (const [start, end] of matchingLineRanges(text, offsets))
      parts.push(text.slice(start, end));
    saveOutput(parts.join(""), "-matching-lines");
  }, matchingDownload);
  function updateOutputCopy() {
    find.selectionChanged();
    const command = reading?.commands[commandSelect.value];
    if (command && (outputField.selectionStart !== command.start || outputField.selectionEnd !== command.end))
      commandSelect.selectedIndex = 0;
    const selected = Boolean(reading?.range) || outputField.selectionStart !== outputField.selectionEnd;
    selection.disabled = !reading || Boolean(reading.range) || !selected;
    if (!menu.hidden && selection.disabled && document.activeElement === selection) allOutput.focus({ preventScroll: true });
    outputCopy.toggleAttribute("data-selection", selected);
    outputCopy.setAttribute("aria-label", selected ? "Copy selection" : "Copy all");
    outputCopy.disabled = !outputField.value || Boolean(reading?.range);
    updateDraft();
    fileButton.hidden = !selectedFile();
  }
  function setLineSelectionMode(selecting, restore = false) {
    if (selecting) {
      find.close();
      reading.range = {
        start: outputField.selectionStart, end: outputField.selectionEnd,
        direction: outputField.selectionDirection, top: outputField.scrollTop, left: outputField.scrollLeft,
      };
    } else {
      const saved = reading.range;
      if (restore && saved) {
        outputField.setSelectionRange(saved.start, saved.end, saved.direction);
        outputField.scrollTop = saved.top;
        outputField.scrollLeft = saved.left;
      }
      reading.range = undefined;
    }
    outputRange.setAttribute("aria-pressed", String(selecting));
    outputHint.hidden = !selecting;
    if (selecting) updateLineHint();
    else outputHint.textContent = "";
    numbers.hidden = !selecting;
    from.value = through.value = "";
    from.removeAttribute("aria-invalid");
    through.removeAttribute("aria-invalid");
    go.disabled = true;
    if (selecting) {
      from.max = through.max = String(reading.lines.length);
      bounds.textContent = "Lines 1–" + reading.lines.length;
    } else bounds.textContent = "";
    updateOutputCopy();
  }
  function numberedLine(input) {
    const value = input.valueAsNumber;
    const valid = /^\d+$/.test(input.value) && Number.isSafeInteger(value) && value >= 1 && value <= reading.lines.length;
    if (!valid && (input.value || input.validity.badInput)) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    return valid ? value : null;
  }
  function updateNumbers(event) {
    const range = reading?.range;
    if (!range) return;
    const first = numberedLine(from), end = numberedLine(through);
    const last = through.value || through.validity.badInput ? end : first;
    if (first && last) {
      if (range.numbered?.first !== first || range.numbered.last !== last) range.numbered = { first, last };
    } else range.numbered = null;
    go.disabled = !range.numbered;
    if (event?.target === from) {
      range.firstLine = first;
      updateLineHint(first);
    }
  }
  function updateLineHint(first) {
    outputHint.textContent = first ? "Choose the last line, or use the arrow keys and press Enter."
      : "Choose the first line, or use the arrow keys and press Enter.";
  }
  function selectOutputLines(first, last, reveal) {
    const text = outputField.value, lines = reading.lines;
    let start = lines[Math.min(first, last) - 1];
    let end = (lines[Math.max(first, last)] ?? text.length + 1) - 1;
    // A blank line consists of its newline. The last blank line follows one.
    if (start === end) {
      if (end < text.length) end++;
      else if (start) start--;
    }
    const direction = last < first ? "backward" : "forward";
    if (reveal) positionOutput(text, start, end, direction);
    else outputField.setSelectionRange(start, end, direction);
    setLineSelectionMode(false);
    outputField.focus({ preventScroll: true });
  }
  function goToNumberedLines() {
    const action = reading?.range?.numbered;
    if (action) selectOutputLines(action.first, action.last, true);
  }
  numbers.oninput = updateNumbers;
  activateOnEnterRelease(go, goToNumberedLines, () => reading?.range?.numbered);
  // A stale press rejected by the button must not submit the newly edited range.
  go.addEventListener("click", event => event.preventDefault());
  numbers.onsubmit = event => { event.preventDefault(); goToNumberedLines(); };
  outputDialog.addEventListener("keydown", event => {
    if (!reading || !outputField.value || event.ctrlKey === event.metaKey || event.altKey || event.shiftKey ||
        isCompositionKey(event) || event.key.toLowerCase() !== "g") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (!reading.range) setLineSelectionMode(true);
    from.focus({ preventScroll: true });
    from.select();
  });
  function chooseOutputLine() {
    const range = reading?.range;
    if (!range) return;
    const caret = outputField.selectionStart;
    const line = lowerBound(reading.lines, caret + 1);
    if (!range.firstLine) {
      range.firstLine = line;
      from.value = String(line);
      updateNumbers();
      updateLineHint(line);
      return;
    }
    selectOutputLines(range.firstLine, line, false);
  }
  function closeOutput(restoreFocus = false) {
    const returnFocus = reading?.returnFocus, parentDialog = reading?.parentDialog, searchFocus = reading?.searchFocus;
    closeDownloads();
    find.close();
    if (reading?.range) setLineSelectionMode(false);
    if (reading) files?.close(reading.session);
    reading = undefined;
    commandSelect.replaceChildren();
    outputField.value = "";
    outputName.textContent = "";
    outputName.removeAttribute("title");
    if (outputDialog.open) outputDialog.close();
    updateDraft();
    // A catalog refresh can remove the row that opened the native dialog.
    const focused = document.activeElement;
    const canRestore = parentDialog?.open
      ? focused === document.body || parentDialog.contains(focused)
      : !document.querySelector("dialog[open]") && (focused === document.body || outputDialog.contains(focused));
    if (restoreFocus && returnFocus && canRestore) returnFocus()?.focus({ preventScroll: true });
    if (restoreFocus && searchFocus && document.activeElement === searchFocus.field && searchFocus.field.value === searchFocus.value)
      searchFocus.field.setSelectionRange(...searchFocus.selection);
  }
  function positionOutput(text, start, end, direction) {
    let top = 0;
    if (start > 0 && start < text.length) {
      const bounds = outputField.createValueRange?.(start, start).getBoundingClientRect();
      if (bounds?.height) {
        const bottom = bounds.bottom - outputField.getBoundingClientRect().top + outputField.scrollTop;
        if (bottom > outputField.clientHeight) top = bottom - outputField.clientHeight / 2;
      } else {
        // Measure the soft-wrapped prefix when the field cannot report its caret bounds.
        outputField.value = text.slice(0, start);
        if (outputField.scrollHeight > outputField.clientHeight) top = outputField.scrollHeight - outputField.clientHeight / 2;
        outputField.value = text;
      }
    }
    outputField.setSelectionRange(start, end, direction);
    outputField.scrollTop = start === text.length ? outputField.scrollHeight : top;
  }
  function readOutput(session, { ownerTitle, returnFocus, bellRow, parentDialog, closeParent } = {}) {
    if (!session?.term || outputDialog.open) return;
    const { text, start, end, folders, commands } = terminalOutputSnapshot(session, bellRow);
    const lines = lineStartOffsets(text);
    const field = document.activeElement;
    const searchFocus = field instanceof HTMLInputElement && field.type === "search"
      ? { field, value: field.value, selection: [field.selectionStart, field.selectionEnd, field.selectionDirection] } : null;
    reading = { session, returnFocus, ownerTitle, folders, commands, lines, parentDialog, closeParent, searchFocus };
    commandSelect.hidden = !commands.length;
    if (commands.length) {
      const failed = document.createElement("optgroup");
      failed.label = "Failed commands";
      const others = document.createDocumentFragment();
      for (const [index, { label, exitCode }] of commands.entries()) {
        const group = exitCode > 0 ? failed : others;
        const status = exitCode === undefined ? "No exit status" : `Exit ${exitCode}`;
        group.append(new Option(`${status} · ${label}`, String(index)));
      }
      commandSelect.replaceChildren(new Option("Select command…", ""));
      if (failed.childElementCount) commandSelect.append(failed);
      commandSelect.append(others);
    }
    setLineSelectionMode(false);
    outputRange.disabled = !text;
    find.toggle.disabled = !text;
    outputName.textContent = session.caption.textContent;
    if (ownerTitle) {
      const owner = document.createElement("bdi");
      owner.textContent = ownerTitle;
      outputName.append(" · ", owner);
      outputName.title = outputName.textContent;
    }
    outputField.value = text;
    outputDialog.showModal();
    outputField.focus({ preventScroll: true });
    positionOutput(text, start, end);
    updateOutputCopy();
    return true;
  }
  activateOnEnterRelease(readButton, () => readOutput(currentSession()), currentSession);
  commandSelect.onchange = () => {
    const command = reading?.commands[commandSelect.value];
    if (!command) return;
    find.close();
    if (reading.range) setLineSelectionMode(false);
    positionOutput(outputField.value, command.start, command.end, "forward");
    outputField.focus({ preventScroll: true });
    updateOutputCopy();
  };
  activateOnEnterRelease(draftButton, () => {
    const action = draftAction();
    if (!action) return;
    const owner = reading;
    addToDraft(action.target.id, outputField.value.slice(action.start, action.end), {
      beforeFocus: () => { closeOutput(); owner.closeParent?.(); },
      onError(error) {
        if (reading !== owner || !outputDialog.open) return;
        reading.failedAction = action;
        draftError.textContent = error.message || String(error);
        draftError.hidden = false;
      },
    });
  }, draftAction);
  activateOnEnterRelease(document.getElementById("terminal-output-close"), () => closeOutput(true), () => reading);
  activateOnEnterRelease(outputRange, () => {
    if (!reading) return;
    setLineSelectionMode(!reading.range, true);
    outputField.focus({ preventScroll: true });
  }, () => reading);
  outputField.addEventListener("click", chooseOutputLine);
  outputField.addEventListener("keydown", event => {
    if (!reading?.range || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (!event.repeat) chooseOutputLine();
      return;
    }
    // Read-only fields can scroll on arrow keys without moving the native caret.
    const text = outputField.value, caret = outputField.selectionStart;
    let next;
    if (event.key === "Home" || (event.metaKey && event.key === "ArrowUp")) next = 0;
    else if (event.key === "End" || (event.metaKey && event.key === "ArrowDown")) next = text.length;
    else if (event.key === "ArrowUp") {
      const previous = text.lastIndexOf("\n", Math.max(0, caret - 1));
      next = previous > 0 ? text.lastIndexOf("\n", previous - 1) + 1 : 0;
    } else if (event.key === "ArrowDown") {
      const newline = text.indexOf("\n", caret);
      next = newline < 0 ? text.length : newline + 1;
    } else return;
    event.preventDefault();
    positionOutput(text, next, next);
  });
  outputDialog.addEventListener("cancel", event => {
    if (!menu.hidden) { event.preventDefault(); closeDownloads(true); return; }
    if (find.close(true)) { event.preventDefault(); return; }
    if (!reading?.range) return;
    event.preventDefault();
    setLineSelectionMode(false, true);
    outputField.focus({ preventScroll: true });
  });
  outputDialog.onclose = () => { if (!outputDialog.open) closeOutput(true); };
  outputField.onselect = updateOutputCopy;
  document.addEventListener("selectionchange", () => { if (outputDialog.open) updateOutputCopy(); });
  function copyAction() {
    if (!reading || reading.range || !outputDialog.open || !outputField.value) return null;
    const start = outputField.selectionStart, end = outputField.selectionEnd;
    if (reading.copyAction?.start !== start || reading.copyAction.end !== end) reading.copyAction = { start, end };
    return reading.copyAction;
  }
  activateOnEnterRelease(outputCopy, () => {
    const action = copyAction();
    if (!action) return;
    const { start, end } = action;
    const selected = start !== end;
    const text = selected ? outputField.value.slice(start, end) : outputField.value;
    if (text) void copyText(text, selected ? "Terminal selection copied" : "Terminal output copied",
      "Copy terminal output", true, () => copyAction() === action);
  }, copyAction);
  return {
    open: readOutput,
    updateDraft,
    close(session) {
      if (reading && (!session || reading.session === session)) closeOutput();
      else files?.close(session);
    },
  };
}

export function installTerminalMarkup(panel) {
  panel.insertAdjacentHTML("beforeend", `
    <div id="terminal-divider" role="separator" tabindex="0" aria-orientation="horizontal"
      aria-label="Terminal panel height" aria-controls="workspace-terminal"
      aria-keyshortcuts="Enter" title="Drag or use the arrow keys to resize. Press Enter to maximize. Double-click to reset."></div>
    <div class="terminal-toolbar">
      <div id="terminal-controls-slot">
        <div class="terminal-shell-controls">
          <h2 id="workspace-terminal-title">Terminal</h2>
          <select id="terminal-tabs" aria-label="Active terminal" aria-keyshortcuts="F2"></select>
          <button id="terminal-switch" type="button" aria-label="Search terminals" title="Search terminals"
            aria-haspopup="dialog" aria-controls="terminal-switch-dialog" hidden>
            <svg class="icon" aria-hidden="true"><use href="#search"/></svg><span>Search</span>
          </button>
          <button id="terminal-open-session" type="button" aria-label="Open session for this terminal"
            title="Open this terminal’s saved conversation" aria-controls="conversation" hidden>
            <svg class="icon" aria-hidden="true"><use href="#side-chat-icon"/></svg><span>Open session</span>
          </button>
          <button id="terminal-rename" type="button" aria-label="Rename terminal" title="Rename terminal (F2 in the switcher)"
            aria-haspopup="dialog" aria-controls="terminal-name-dialog">
            <svg class="icon" aria-hidden="true"><use href="#edit-name"/></svg>
          </button>
          <button id="terminal-folders" type="button" aria-label="Show terminal folders" aria-haspopup="dialog"
            aria-controls="terminal-folders-dialog" aria-describedby="terminal-folder-source terminal-directory" hidden>
            <svg class="icon" aria-hidden="true"><use href="#folder"/></svg>
            <span id="terminal-folder-source">Starting folder</span>
            <span class="terminal-folder-path" dir="rtl"><bdi id="terminal-directory" dir="auto"></bdi></span>
          </button>
          <button id="terminal-copy" type="button" aria-label="Copy terminal selection"
            title="Copy terminal selection (Ctrl+Shift+C)" aria-keyshortcuts="Control+Shift+C" hidden>
            <svg class="icon" aria-hidden="true"><use href="#copy-id"/></svg>
          </button>
          <button id="terminal-paste" type="button" aria-label="Paste into terminal"
            title="Paste clipboard text into this terminal" disabled>Paste</button>
          <button id="terminal-find-toggle" type="button" aria-label="Find in terminal"
            title="Find in terminal (Ctrl+Shift+F or ⌘F)" aria-keyshortcuts="Control+Shift+F Meta+F"
            aria-expanded="false" aria-controls="terminal-find" disabled>
            <svg class="icon" aria-hidden="true"><use href="#search"/></svg>
          </button>
          <button id="terminal-read-output" type="button" aria-label="Read terminal output"
            aria-haspopup="dialog" aria-controls="terminal-output-dialog" title="Read and copy terminal output" disabled>Read output</button>
          <button id="terminal-open-file" type="button" aria-label="Open selected terminal file"
            aria-haspopup="dialog" title="Open the selected file location" hidden>Open file</button>
          <button id="terminal-next-bell" type="button" aria-label="Show next terminal bell"
            aria-controls="terminal-screens" aria-describedby="terminal-bell-status" hidden>Next bell</button>
          <button id="terminal-new" type="button" aria-label="New terminal" title="New terminal (Ctrl+Shift+&#96;)"
            aria-keyshortcuts="Control+Shift+&#96;">+</button>
          <button id="terminal-split" type="button" aria-label="Split terminal view" title="Show two terminals"
            aria-pressed="false" aria-controls="terminal-screens">Split</button>
          <button id="terminal-split-new" type="button" aria-label="New split terminal" aria-controls="terminal-screens"
            aria-keyshortcuts="Control+Shift+5" title="Start a fresh shell beside this terminal (Ctrl+Shift+5)">New split</button>
          <button id="terminal-swap" type="button" aria-label="Swap terminal panes" aria-controls="terminal-screens"
            title="Swap terminal panes" hidden>Swap panes</button>
          <button id="terminal-kill" type="button" aria-label="Close terminal" title="Close terminal">
            <svg class="icon" aria-hidden="true"><use href="#remove-view"/></svg>
          </button>
        </div>
      </div>
      <button id="terminal-actions" type="button" aria-label="Terminal actions" title="Terminal actions"
        aria-haspopup="dialog" aria-controls="terminal-actions-popover" aria-expanded="false" hidden>
        <svg class="icon" aria-hidden="true"><use href="#options"/></svg>
      </button>
      <button id="terminal-add-draft" type="button" aria-label="Add terminal selection to draft"
        title="Add terminal selection to draft" hidden>
        <svg class="icon" aria-hidden="true"><use href="#return-to-draft"/></svg><span>Add to draft</span>
      </button>
      <button id="terminal-maximize" type="button" aria-label="Maximize terminal panel" title="Maximize terminal panel" aria-controls="workspace-terminal">
        <svg class="icon" aria-hidden="true"><use href="#maximize-panel"/></svg>
      </button>
      <button id="terminal-hide" type="button" aria-label="Hide terminal panel" title="Hide terminal panel (Ctrl+&#96;)">
        <svg class="icon" aria-hidden="true"><use href="#chevron"/></svg>
      </button>
    </div>
    <div id="terminal-actions-popover" popover="manual" role="dialog" aria-labelledby="terminal-actions-title">
      <div class="terminal-actions-heading">
        <h2 id="terminal-actions-title">Terminal actions</h2>
        <button type="button" id="terminal-actions-close" aria-label="Close terminal actions" title="Close">×</button>
      </div>
    </div>
    <form id="terminal-find" role="search" aria-label="Find in terminal" hidden>
      <input id="terminal-find-query" type="search" aria-label="Find terminal output"
        placeholder="Find in terminal" autocomplete="off" spellcheck="false"/>
      <output id="terminal-find-count" aria-live="polite"></output>
      <div id="terminal-find-actions" role="group" aria-label="Terminal search actions">
        <button id="terminal-find-prev" type="button" aria-label="Previous match" title="Previous match (Shift+Enter)">
          <svg class="icon" aria-hidden="true"><use href="#arrow-up"/></svg>
        </button>
        <button id="terminal-find-next" type="submit" aria-label="Next match" title="Next match (Enter)">
          <svg class="icon" aria-hidden="true"><use href="#arrow-down"/></svg>
        </button>
        <button id="terminal-find-case" type="button" aria-label="Match case" aria-pressed="false"
          title="Match case" disabled>Aa</button>
      </div>
      <button id="terminal-find-close" type="button" aria-label="Close terminal search" title="Close terminal search (Esc)">
        ×
      </button>
    </form>
    <div id="terminal-result">
      <p id="terminal-status" role="status" aria-live="polite" tabindex="-1"></p>
      <button id="terminal-relaunch" type="button" class="secondary" aria-label="Relaunch terminal"
        title="Start a fresh shell and keep the closed terminal’s output" hidden>
        <svg class="icon" aria-hidden="true"><use href="#sync"/></svg><span>Relaunch</span>
      </button>
    </div>
    <template id="terminal-latest-control">
      <button type="button" class="terminal-latest" title="Jump to latest output" hidden>
        <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M5 20h14"/></svg><span>Latest</span>
      </button>
    </template>
    <div id="terminal-screens">
      <div id="terminal-pane-divider" role="separator" tabindex="0" aria-label="Terminal pane size"
        aria-orientation="vertical" aria-keyshortcuts="Enter"
        title="Drag or use the arrow keys to resize. Press Enter to swap panes. Double-click for equal panes." hidden></div>
    </div>
    <div id="terminal-touch-keys" role="group" aria-label="Terminal keys">
      <button type="button" data-key="escape">Esc</button>
      <button type="button" data-key="tab">Tab</button>
      <button type="button" id="terminal-control-key" data-key="control" aria-label="Control modifier" aria-pressed="false">Ctrl</button>
      <button type="button" data-key="interrupt" aria-label="Interrupt command">Ctrl+C</button>
      <button type="button" data-key="up" aria-label="Up arrow">↑</button>
      <button type="button" data-key="down" aria-label="Down arrow">↓</button>
      <button type="button" data-key="left" aria-label="Left arrow">←</button>
      <button type="button" data-key="right" aria-label="Right arrow">→</button>
    </div>
  `);
  panel.parentElement.insertAdjacentHTML("afterend", `
    <dialog id="terminal-paste-dialog" aria-labelledby="terminal-paste-title">
      <form>
        <h2 id="terminal-paste-title">Paste into terminal</h2>
        <label for="terminal-paste-text">Text for <bdi id="terminal-paste-target"></bdi></label>
        <textarea id="terminal-paste-text" class="answer-field" rows="4" placeholder="Paste text here"
          autocapitalize="off" spellcheck="false"></textarea>
        <div class="actions">
          <button id="terminal-paste-cancel" type="button" class="secondary">Cancel</button>
          <button id="terminal-paste-submit" type="submit" class="primary" disabled>Paste</button>
        </div>
      </form>
    </dialog>
    <dialog id="terminal-output-dialog" aria-labelledby="terminal-output-title">
      <div class="terminal-output-heading">
        <h2 id="terminal-output-title">Terminal output</h2>
        <button id="terminal-output-file" type="button" class="secondary" aria-haspopup="dialog"
          aria-controls="file-preview terminal-file-dialog" hidden>Open file</button>
        <button id="terminal-output-find-toggle" type="button" class="secondary" aria-label="Find in terminal output"
          aria-expanded="false" aria-controls="terminal-output-find" aria-keyshortcuts="Control+f Meta+f"
          title="Find in terminal output (Ctrl+F or ⌘F)">Find</button>
        <div class="terminal-output-download">
          <button id="terminal-output-download" type="button" class="secondary" aria-label="Download terminal output"
            aria-haspopup="menu" aria-expanded="false" aria-controls="terminal-output-download-menu" title="Download terminal output">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
            <span>Download</span>
          </button>
          <div id="terminal-output-download-menu" class="context-menu" popover="manual" role="menu" aria-label="Download terminal output" hidden>
            <button type="button" role="menuitem" tabindex="-1" id="terminal-download-all">All output</button>
            <button type="button" role="menuitem" tabindex="-1" id="terminal-download-selection" disabled>Selection</button>
            <button type="button" role="menuitem" tabindex="-1" id="terminal-download-matches" hidden>Matching lines</button>
          </div>
        </div>
      </div>
      <form id="terminal-output-find" role="search" aria-label="Search terminal output" hidden>
        <div class="terminal-output-search-controls">
          <input id="terminal-output-query" class="answer-field" type="search" aria-label="Find text in terminal output"
            aria-describedby="terminal-output-find-count" placeholder="Find in output" autocomplete="off" spellcheck="false"/>
          <button id="terminal-output-find-case" class="secondary" type="button" aria-label="Match case"
            aria-pressed="false" title="Match case">Aa</button>
          <button id="terminal-output-find-words" class="secondary" type="button" aria-pressed="false">Whole words</button>
          <button id="terminal-output-find-per-line" class="secondary" type="button" aria-pressed="false"
            aria-label="One match per line" title="One match per line">Per line</button>
          <button id="terminal-output-prev" class="secondary" type="button" aria-label="Previous output match"
            title="Previous match (Shift+Enter)" disabled><svg class="icon" aria-hidden="true"><use href="#arrow-up"/></svg></button>
          <button id="terminal-output-next" class="secondary" type="button" aria-label="Next output match"
            title="Next match (Enter)" disabled><svg class="icon" aria-hidden="true"><use href="#arrow-down"/></svg></button>
        </div>
        <div id="terminal-output-result" hidden>
          <output id="terminal-output-find-count" for="terminal-output-query" aria-live="polite" aria-atomic="true"></output>
          <span class="terminal-output-excerpt">
            <span class="terminal-output-prefix" dir="rtl"><bdi id="terminal-output-before"></bdi></span><mark id="terminal-output-word" dir="auto"></mark><bdi id="terminal-output-after"></bdi>
          </span>
        </div>
      </form>
      <label for="terminal-output-text">Output from <bdi id="terminal-output-name"></bdi></label>
      <select id="terminal-output-command" aria-label="Select command and output" hidden></select>
      <textarea id="terminal-output-text" class="answer-field" aria-describedby="terminal-output-hint"
        readonly autofocus spellcheck="false"></textarea>
      <p id="terminal-output-hint" role="status" hidden></p>
      <form id="terminal-output-numbers" aria-label="Select numbered output lines" hidden>
        <label>From<input id="terminal-output-from" class="answer-field" type="number" inputmode="numeric"
          min="1" step="1" aria-label="From line number" aria-describedby="terminal-output-bounds" required/></label>
        <label>Through<input id="terminal-output-through" class="answer-field" type="number" inputmode="numeric"
          min="1" step="1" aria-label="Through line number (optional)" aria-describedby="terminal-output-bounds" placeholder="Optional"/></label>
        <button id="terminal-output-go" class="secondary" type="submit" disabled>Go</button>
        <span id="terminal-output-bounds"></span>
      </form>
      <p id="terminal-output-draft-error" class="dialog-error" role="alert" hidden></p>
      <div class="actions">
        <button id="terminal-output-range" type="button" class="secondary" aria-pressed="false" aria-label="Select lines"
          aria-keyshortcuts="Control+g Meta+g" aria-controls="terminal-output-numbers"
          title="Select lines by position or number (Ctrl+G or ⌘G)"><span class="terminal-output-wide-label">Select </span>lines</button>
        <button id="terminal-output-copy" type="button" class="primary"><span>Copy all</span><span>Copy<span class="terminal-output-wide-label"> selection</span></span></button>
        <button id="terminal-output-add-draft" type="button" class="secondary" aria-controls="message" hidden disabled>
          <span>Add to draft</span><span><bdi></bdi><small hidden></small></span>
        </button>
        <button id="terminal-output-close" type="button" class="secondary">Close</button>
      </div>
    </dialog>
    <dialog id="terminal-file-dialog" aria-labelledby="terminal-file-title">
      <form>
        <h2 id="terminal-file-title">Open relative file</h2>
        <p><bdi id="terminal-file-location"></bdi></p>
        <label id="terminal-file-folder-label" for="terminal-file-folder">Folder</label>
        <input id="terminal-file-folder" class="answer-field" type="text" autocomplete="off" autocapitalize="off"
          spellcheck="false" dir="auto" autofocus>
        <div class="actions">
          <button id="terminal-file-cancel" type="button" class="secondary">Cancel</button>
          <button id="terminal-file-open" type="button" class="primary">Open file</button>
        </div>
      </form>
    </dialog>
    <dialog id="terminal-folders-dialog" aria-labelledby="terminal-folders-title">
      <h2 id="terminal-folders-title">Terminal folders</h2>
      <p class="terminal-folder-heading"><bdi id="terminal-folder-name"></bdi><span hidden> · <bdi id="terminal-folder-owner"></bdi></span></p>
      <dl>
        <div data-folder-kind="reported" hidden>
          <dt>Last reported folder</dt>
          <dd><bdi dir="auto"></bdi>
            <span class="terminal-folder-actions">
              <button type="button" class="secondary" data-copy-folder aria-label="Copy reported folder">Copy</button>
              <button type="button" class="secondary" data-new-session-folder aria-label="New session in reported folder" aria-haspopup="dialog" aria-controls="dialog" hidden>New session…</button>
            </span>
          </dd>
        </div>
        <div data-folder-kind="starting" hidden>
          <dt>Starting folder</dt>
          <dd><bdi dir="auto"></bdi>
            <span class="terminal-folder-actions">
              <button type="button" class="secondary" data-copy-folder aria-label="Copy starting folder">Copy</button>
              <button type="button" class="secondary" data-new-session-folder aria-label="New session in starting folder" aria-haspopup="dialog" aria-controls="dialog" hidden>New session…</button>
            </span>
          </dd>
        </div>
      </dl>
      <p id="terminal-folder-unavailable" hidden>Folder unavailable</p>
      <div class="actions"><button type="button" class="secondary" id="terminal-folders-close">Close</button></div>
    </dialog>
    <dialog id="terminal-switch-dialog" aria-labelledby="terminal-switch-title">
      <div class="terminal-switch-heading">
        <h2 id="terminal-switch-title">Switch terminal</h2>
        <button type="button" id="terminal-switch-close" aria-label="Close terminal switcher" title="Close">×</button>
      </div>
      <div class="terminal-switch-controls">
        <div class="terminal-switch-modes" role="group" aria-label="Result action">
          <button type="button" id="terminal-switch-show-mode" aria-pressed="true" title="Choose a terminal to focus">Switch</button>
          <button type="button" id="terminal-switch-read-mode" aria-pressed="false"
            title="Choose a terminal to read. Shift+Enter reads the highlighted result.">Read output</button>
        </div>
        <div class="terminal-switch-state">
          <button id="terminal-switch-state" type="button" class="secondary" aria-haspopup="menu"
            aria-expanded="false" aria-controls="terminal-switch-states">
            <span class="sr-only">Terminal state, </span><bdi>All states</bdi><svg class="icon" aria-hidden="true"><use href="#chevron"/></svg>
          </button>
          <div id="terminal-switch-states" class="context-menu" popover="manual" role="menu" aria-label="Terminal state" hidden>
            <button type="button" role="menuitemradio" tabindex="-1" data-state="all" aria-checked="true">All states</button>
            <button type="button" role="menuitemradio" tabindex="-1" data-state="running" aria-checked="false">Running</button>
            <button type="button" role="menuitemradio" tabindex="-1" data-state="closed" aria-checked="false">Closed</button>
          </div>
        </div>
      </div>
      <input id="terminal-switch-query" type="search" role="combobox" class="answer-field" autocomplete="off"
        spellcheck="false" aria-label="Search terminals" aria-autocomplete="list" aria-expanded="true" aria-keyshortcuts="Shift+Enter"
        aria-controls="terminal-switch-results" placeholder="Name, program, or #number" />
      <div id="terminal-switch-results" role="listbox" aria-label="Matching terminals"></div>
      <p id="terminal-switch-empty" role="status" hidden>No matching terminals</p>
    </dialog>
    <dialog id="terminal-pair-dialog" aria-labelledby="terminal-pair-title" aria-describedby="terminal-pair-owner">
      <h2 id="terminal-pair-title">Choose terminals for a split</h2>
      <p><bdi id="terminal-pair-owner"></bdi></p>
      <label>First pane<select id="terminal-pair-first" class="answer-field"></select></label>
      <label>Second pane<select id="terminal-pair-second" class="answer-field"></select></label>
      <p id="terminal-pair-status" role="status" hidden></p>
      <div class="actions">
        <button type="button" class="secondary" id="terminal-pair-swap" disabled>Swap choices</button>
        <button type="button" class="secondary" id="terminal-pair-cancel">Cancel</button>
        <button type="button" class="primary" id="terminal-pair-apply" aria-controls="terminal-screens" disabled>Show split</button>
      </div>
    </dialog>
    <dialog id="terminal-name-dialog" aria-labelledby="terminal-name-title">
      <form>
        <h2 id="terminal-name-title">Rename terminal</h2>
        <div id="terminal-name-context">
          <span id="terminal-name-number"></span>
          <bdi id="terminal-name-target"></bdi>
          <bdi id="terminal-name-owner" hidden></bdi>
        </div>
        <label for="terminal-name">Name</label>
        <input id="terminal-name" class="answer-field" type="text" dir="auto" maxlength="80" autocomplete="off"
          aria-describedby="terminal-name-context terminal-name-hint" autofocus />
        <p id="terminal-name-hint">Leave empty to use the program title or the terminal’s default name.</p>
        <div class="actions">
          <button id="terminal-name-cancel" type="button" class="secondary">Cancel</button>
          <button type="submit" class="primary">Save</button>
        </div>
      </form>
    </dialog>
  `);
}

export function installWorkspaceTerminal({ connect, prepareSession, beforeOpen, captureReturnFocus, copyText, addToDraft, openFile, openSession, newSessionInFolder, onSessionStateChange }) {
  const byId = (id) => document.getElementById(id);
  const panel = byId("workspace-terminal"),
    launch = byId("toggle-workspace-terminal");
  const screens = byId("terminal-screens"),
    tabs = byId("terminal-tabs"),
    divider = byId("terminal-divider");
  const directory = byId("terminal-directory"), folderButton = byId("terminal-folders"), folderKind = byId("terminal-folder-source"),
    status = byId("terminal-status");
  const relaunchButton = byId("terminal-relaunch");
  const sessionButton = byId("terminal-open-session");
  const pasteButton = byId("terminal-paste"), touchKeys = byId("terminal-touch-keys");
  const pasteDialog = byId("terminal-paste-dialog"), pasteField = byId("terminal-paste-text");
  const pasteSubmit = byId("terminal-paste-submit");
  const copyButton = byId("terminal-copy");
  const readButton = byId("terminal-read-output");
  const fileButton = byId("terminal-open-file");
  const bellButton = byId("terminal-next-bell"), bellStatus = byId("terminal-bell-status");
  const launchTitle = launch.title;
  const draftButton = byId("terminal-add-draft");
  const compactDock = matchMedia("(max-width: 559px), (pointer: coarse) and (max-height: 480px)");
  let draftTarget = null;
  const dock = byId("terminal-dock"), maximizeButton = byId("terminal-maximize");
  const splitButton = byId("terminal-split"), paneDivider = byId("terminal-pane-divider");
  const swapButton = byId("terminal-swap");
  const stacked = matchMedia("(max-width: 559px)");
  const shortTouch = matchMedia("(pointer: coarse) and (max-height: 480px)");
  const nameDialog = byId("terminal-name-dialog"),
    nameInput = byId("terminal-name"), nameNumber = byId("terminal-name-number"),
    nameTarget = byId("terminal-name-target"), nameOwner = byId("terminal-name-owner");
  const findBar = byId("terminal-find"),
    findActions = byId("terminal-find-actions"),
    findButton = byId("terminal-find-toggle"),
    findQuery = byId("terminal-find-query"),
    findCount = byId("terminal-find-count"),
    findPrev = byId("terminal-find-prev"),
    findNext = byId("terminal-find-next"),
    findCase = byId("terminal-find-case"),
    findClose = byId("terminal-find-close");
  const sessions = new Map();
  const bells = new Map();
  let bellSequence = 0;
  const sessionStates = new Map();
  let sessionIdsWithTerminals = [], sessionIdsWithBells = [], prioritizedOwners;
  let active,
    sessionLookup,
    pendingPaste,
    panes,
    collapsedPanes,
    paneShares = { columns: 50, rows: 50 },
    paneDrag,
    renaming,
    returnFocusTarget,
    restoreOnHide,
    sequence = 0,
    selectionOrder = 0,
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
  const files = openFile && installTerminalFileOpener(openFile);
  const folders = installTerminalFolders(folderButton, () => active, copyText, newSessionInFolder);
  const actions = installTerminalActions(panel, () => active, placeSessionControls);
  const pairChooser = installSessionTerminalPair(ownedTerminals, preferredOwnerPair, (chosen, options) => {
    if (chosen.some(session => !session.catalogLabel || sessions.get(session.number) !== session)) return;
    const opener = options.returnFocus?.() ?? options.opener;
    show(opener, {
      terminalPair: chosen.map(session => ({ threadId: session.threadId, terminalMatch: session.catalogLabel })),
      returnFocus: options.returnFocus,
    });
  });
  const outputReader = installOutputReader(readButton, {
    currentSession: () => active, currentDraft: () => draftTarget, copyText, addToDraft, files,
  });
  const switcher = installTerminalSwitcher(sessions, tabs, () => active,
    (session, opener) => show(opener, { pickedTerminal: session }), outputReader.open);
  const splitOptions = document.createElement("optgroup");
  const otherOptions = document.createElement("optgroup");
  otherOptions.label = "Other terminals";

  // A console command or selector can move focus while its key is still down.
  // Let xterm repeat keys that were pressed in the focused shell.
  const pressedKeys = new Set();
  const clearPressedKeys = () => pressedKeys.clear();
  window.addEventListener("blur", clearPressedKeys);
  function acceptTerminalKey(event) {
    const key = event.code && event.code !== "Unidentified"
      ? event.code : `${event.location}:${event.key}`;
    if (event.type === "keyup") pressedKeys.delete(key);
    if (event.type !== "keydown") return true;
    if (!event.repeat) {
      pressedKeys.add(key);
      return true;
    }
    if (pressedKeys.has(key) || event.isComposing || event.keyCode === 229) return true;
    event.preventDefault();
    return false;
  }

  function labelSession(session) {
    const name = session.customName || session.reportedTitle || session.directoryName;
    const title = name
      ? `${name} · ${session.number}`
      : `${session.number} · ${session.shell || "Terminal"}`;
    let label = session.finished ? `${title} (closed)` : title;
    if (bells.has(session.number)) label += " · Bell";
    if (session.option.textContent !== label) session.option.textContent = label;
    if (session.caption.textContent !== label) {
      session.caption.textContent = label;
      session.latest.setAttribute("aria-label", "Jump to latest output in " + label);
    }
    if (session === active) tabs.title = label;
    if (session.threadId) {
      const readable = Boolean(session.term), program = session.reportedTitle || "";
      const hasFolder = Boolean(session.cwd || session.reportedFolder);
      const numberOffset = name ? name.length + " · ".length : 0;
      const previous = session.catalogLabel;
      if (!previous || previous.label !== label || previous.numberOffset !== numberOffset || previous.program !== program ||
          previous.readable !== readable || previous.hasFolder !== hasFolder) {
        session.catalogLabel = {
          number: session.number, numberOffset, name: name || session.shell || "Terminal", label, program, readable, hasFolder,
          bellId: bells.get(session.number)?.id,
        };
        onSessionStateChange?.(Boolean(previous?.hasFolder) !== hasFolder ? "folders" : "labels");
      }
    }
    updateRenameTarget(session);
    folders.update(session);
    switcher.update();
    if (session.threadId && sessions.has(session.number)) pairChooser.update(session.threadId);
    if (nextBell()?.number === session.number) bellButton.title = "Show " + label;
  }
  function nextBell(threadId) {
    for (const bell of bells.values()) {
      if (threadId === undefined || bell.threadId === threadId) return bell;
    }
  }
  function bellRow(bell) {
    return bell.marker && !bell.marker.isDisposed ? bell.marker.line : -1;
  }
  function watchingRow(session, row) {
    if (session !== active || panel.hidden || document.hidden || !document.hasFocus() ||
        !session.host.contains(document.activeElement)) return false;
    const buffer = session.term.buffer.active;
    if (row < 0) row = buffer.baseY + buffer.cursorY;
    return row >= buffer.viewportY && row < buffer.viewportY + session.term.rows;
  }
  function updateBells(session) {
    labelSession(session);
    const next = nextBell(), count = bells.size;
    const description = count === 1 ? "1 terminal has an unread bell" : count + " terminals have unread bells";
    bellStatus.textContent = count ? description : "";
    launch.toggleAttribute("data-bell", Boolean(next));
    launch.title = count ? launchTitle + " · " + description : launchTitle;
    const focused = document.activeElement === bellButton;
    bellButton.hidden = !next;
    if (next) bellButton.title = "Show " + sessions.get(next.number).option.textContent;
    else {
      bellButton.removeAttribute("title");
      if (focused) {
        const fallback = panel.hidden ? byId("thread-actions") : findBar.hidden ? tabs : findQuery;
        if (!fallback.disabled && fallback.getClientRects().length) fallback.focus({ preventScroll: true });
      }
    }
    placeBellButton();
    const owner = session.threadId;
    if (owner) {
      const pending = Boolean(nextBell(owner));
      if (pending !== sessionIdsWithBells.includes(owner))
        sessionIdsWithBells = pending ? [...sessionIdsWithBells, owner] : sessionIdsWithBells.filter(id => id !== owner);
      onSessionStateChange?.();
    }
  }
  function clearBell(session) {
    const bell = bells.get(session.number);
    if (!bell) return;
    bells.delete(session.number);
    bell.marker?.dispose();
    updateBells(session);
  }
  function acknowledgeVisibleBell() {
    const bell = active && bells.get(active.number);
    if (!bell || active.term.buffer.active.type !== bell.bufferType) return;
    const row = bellRow(bell);
    if ((row >= 0 || bell.bufferType === "alternate") && watchingRow(active, row)) clearBell(active);
  }
  function ring(session) {
    if (!sessions.has(session.number) || bells.has(session.number) || watchingRow(session, -1)) return;
    const term = session.term, buffer = term.buffer.active, cursor = buffer.baseY + buffer.cursorY;
    // Keep the first unread bell attached to its logical line through scrollback and reflow.
    const marker = buffer.type === "normal" ? term.registerMarker(logicalPosition(buffer, cursor, 0).row - cursor) : undefined;
    bells.set(session.number, { id: ++bellSequence, number: session.number, threadId: session.threadId, bufferType: buffer.type, marker });
    updateBells(session);
  }
  activateOnEnterRelease(bellButton, () => {
    const bell = nextBell();
    if (bell) show(bellButton, { bellId: bell.id, returnFocus: panel.hidden ? byId("thread-actions") : undefined });
  }, () => nextBell()?.id);
  const acknowledgeAfterFocus = () => { if (bells.size) queueMicrotask(acknowledgeVisibleBell); };
  panel.addEventListener("focusin", acknowledgeAfterFocus);
  window.addEventListener("focus", acknowledgeAfterFocus);
  document.addEventListener("visibilitychange", acknowledgeVisibleBell);
  function updateRenameTarget(session) {
    if (renaming?.session !== session) return;
    nameInput.placeholder = session.reportedTitle || session.directoryName || session.shell || "Terminal";
    nameNumber.textContent = "Terminal " + session.number + (session.finished ? " (closed)" : "");
    nameTarget.textContent = session.customName || nameInput.placeholder;
    nameTarget.title = nameTarget.textContent;
  }
  function rename(session, { ownerTitle, returnFocus } = {}) {
    if (!session || nameDialog.open || sessions.get(session.number) !== session) return;
    renaming = { session, returnFocus };
    nameInput.value = session.customName || "";
    nameOwner.textContent = ownerTitle ?? "";
    nameOwner.hidden = !ownerTitle;
    updateRenameTarget(session);
    nameDialog.showModal();
    nameInput.focus({ preventScroll: true });
    nameInput.select();
  }
  function closeRename(restore = true) {
    if (!renaming) return;
    const { returnFocus } = renaming;
    const ownedFocus = nameDialog.contains(document.activeElement) || document.activeElement === document.body;
    renaming = undefined;
    if (nameDialog.open) nameDialog.close();
    nameInput.value = nameNumber.textContent = nameTarget.textContent = nameOwner.textContent = "";
    nameTarget.removeAttribute("title");
    nameInput.removeAttribute("placeholder");
    nameOwner.hidden = true;
    if (restore && returnFocus && ownedFocus && !document.querySelector("dialog[open]"))
      returnFocus()?.focus({ preventScroll: true });
  }
  function renameAction() {
    const edit = renaming;
    if (!edit || edit.composing || !nameDialog.open || sessions.get(edit.session.number) !== edit.session) return null;
    const name = terminalName(nameInput.value);
    if (edit.action?.name !== name) edit.action = { session: edit.session, name };
    return edit.action;
  }
  function saveRename() {
    const action = renameAction();
    if (!action) return;
    action.session.customName = action.name;
    labelSession(action.session);
    closeRename();
  }
  activateOnEnterRelease(byId("terminal-rename"), () => rename(active), () => active);
  tabs.addEventListener("keydown", (event) => {
    if (event.key !== "F2" || isCompositionKey(event) || event.ctrlKey ||
        event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) rename(active);
  });
  nameInput.addEventListener("compositionstart", () => { if (renaming) renaming.composing = true; });
  nameInput.addEventListener("compositionend", () => { if (renaming) renaming.composing = false; });
  // The matching button or row may acquire focus as soon as the edited name is saved.
  nameInput.onkeydown = event => {
    if (event.key !== "Enter" || !renaming || renaming.composing || isCompositionKey(event)) return;
    event.preventDefault();
    if (!event.repeat)
      renaming.enter = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ? null : renameAction();
  };
  nameInput.onkeyup = event => {
    if (event.key !== "Enter" || !renaming) return;
    const pressed = renaming.enter;
    renaming.enter = null;
    if (pressed && pressed === renameAction() && !isCompositionKey(event)) {
      event.preventDefault();
      saveRename();
    }
  };
  nameInput.onblur = () => { if (renaming) renaming.enter = null; };
  const nameForm = nameDialog.querySelector("form"), saveName = nameForm.querySelector('[type="submit"]');
  activateOnEnterRelease(saveName, saveRename, renameAction);
  saveName.addEventListener("click", event => event.preventDefault());
  nameForm.onsubmit = event => { event.preventDefault(); saveRename(); };
  activateOnEnterRelease(byId("terminal-name-cancel"), () => closeRename(), () => renaming);
  nameDialog.oncancel = event => {
    event.preventDefault();
    if (!renaming?.composing) closeRename();
  };
  nameDialog.onclose = () => { if (!nameDialog.open) closeRename(); };

  let fileSelection;
  function selectedTerminalFile() {
    const term = active?.term, selection = files && !panel.hidden && term?.getSelectionPosition();
    const value = selection && term.getSelection();
    if (!value || value.length > MAX_TERMINAL_FILE_REFERENCE_LENGTH || value.includes("\n")) {
      fileSelection = null;
      return null;
    }
    const { start, end } = selection;
    const previous = fileSelection;
    if (previous?.session === active && previous.value === value &&
        previous.x === start.x && previous.y === start.y && previous.endX === end.x && previous.endY === end.y)
      return previous.target ? previous : null;
    const text = value.trim(), target = terminalFileReference(value);
    fileSelection = { session: active, value, text, target, x: start.x, y: start.y, endX: end.x, endY: end.y };
    return target ? fileSelection : null;
  }
  activateOnEnterRelease(fileButton, () => {
    const file = selectedTerminalFile();
    if (!file) return;
    const session = file.session, position = logicalPosition(session.term.buffer.active, file.y, file.x);
    position.offset += file.value.indexOf(file.text);
    files.show(file, {
      session, reported: folderAt(session, position), chosen: file.chosen,
      current: () => sessions.has(session.number) && !session.host.hidden && !panel.hidden,
      remember: base => { file.chosen = base; },
    });
  }, selectedTerminalFile);
  function updateSelectionActions() {
    const selected = Boolean(active?.term?.hasSelection());
    copyButton.hidden = !selected;
    const fileFocused = document.activeElement === fileButton;
    fileButton.hidden = !selectedTerminalFile();
    if (fileFocused && fileButton.hidden && !panel.hidden) (findBar.hidden ? tabs : findQuery).focus({ preventScroll: true });
    const focused = document.activeElement === draftButton;
    draftButton.hidden = !selected || !draftTarget || !addToDraft || panel.hidden;
    if (draftButton.hidden) {
      if (focused && !panel.hidden) (findBar.hidden ? tabs : findQuery).focus({ preventScroll: true });
      return;
    }
    // A docked phone can use its entire toolbar for Find. Keep the action with
    // the draft there, and with shell controls when the panel fills the window.
    const besideDraft = compactDock.matches && !panel.hasAttribute("data-maximized");
    if (besideDraft) {
      const actions = byId("draft-edit-actions");
      if (draftButton.parentElement === actions) return;
      actions.append(draftButton);
    } else {
      const controls = copyButton.parentElement;
      if (controls.nextElementSibling === draftButton) return;
      controls.after(draftButton);
    }
    draftButton.querySelector("span").textContent = besideDraft ? "Add terminal selection" : "Add to draft";
    if (focused) draftButton.focus({ preventScroll: true });
  }
  function setDraftTarget(id, name = "") {
    if (id === (draftTarget?.id ?? null) && (!id || draftTarget.name === name)) return;
    draftTarget = id ? { id, name } : null;
    updateSelectionActions();
    outputReader.updateDraft();
  }
  const draftOwner = () => draftTarget && active ? draftTarget.id + "/" + active.number : null;
  activateOnEnterRelease(draftButton, () => {
    if (!draftTarget || panel.hidden) return;
    const text = active?.term?.getSelection();
    if (text) addToDraft(draftTarget.id, text);
  }, draftOwner);
  compactDock.addEventListener("change", updateSelectionActions);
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
  const touchPointer = matchMedia("(pointer: coarse)");
  function placePasteButton() {
    const previous = touchPointer.matches && !actions.open ? touchKeys.querySelector('[data-key="escape"]') : copyButton;
    placeAfter(pasteButton, previous);
  }
  placePasteButton();
  touchPointer.addEventListener("change", placePasteButton);
  function clearPasteModifier(session) {
    if (!session.control) return;
    session.control = false;
    if (session === active) updateHeader();
  }
  function pasteInto(session, text) {
    if (session !== active || !session?.ready || panel.hidden) return;
    clearPasteModifier(session);
    if (text) session.term.paste(text);
    else status.textContent = "The clipboard has no text.";
    session.term.focus();
  }
  function cancelPaste() {
    if (!pendingPaste) return;
    pendingPaste.read.abort();
    pendingPaste = undefined;
    pasteButton.removeAttribute("aria-busy");
    pasteField.value = "";
    pasteSubmit.disabled = true;
    byId("terminal-paste-target").textContent = "";
    if (pasteDialog.open) pasteDialog.close();
  }
  async function pasteClipboard() {
    const session = active;
    if (!session?.ready || panel.hidden || pendingPaste) return;
    const request = pendingPaste = { session, read: new AbortController() };
    const options = { capture: true, signal: request.read.signal };
    // Clipboard access may wait for the browser. New input or navigation
    // cancels delivery even if the user later comes back to the same shell.
    const leave = event => { if (!pasteButton.contains(event.target)) cancelPaste(); };
    for (const type of ["pointerdown", "keydown", "input", "paste", "focusin"])
      document.addEventListener(type, leave, options);
    document.addEventListener("visibilitychange", () => { if (document.hidden) cancelPaste(); }, options);
    pasteButton.setAttribute("aria-busy", "true");
    status.textContent = session.status;
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      if (pendingPaste !== request) return;
      request.read.abort();
      pasteButton.removeAttribute("aria-busy");
      byId("terminal-paste-target").textContent = session.option.textContent;
      pasteDialog.showModal();
      pasteField.focus();
      return;
    }
    if (pendingPaste !== request) return;
    cancelPaste();
    pasteInto(session, text);
  }
  activateOnEnterRelease(pasteButton, () => void pasteClipboard(), () => active);
  byId("terminal-paste-cancel").onclick = cancelPaste;
  pasteField.oninput = () => { pasteSubmit.disabled = !pasteField.value; };
  bindEnterRelease(pasteSubmit, () => pendingPaste);
  pasteDialog.querySelector("form").onsubmit = event => {
    event.preventDefault();
    if (!pasteDialog.open || !pendingPaste) return;
    const { session } = pendingPaste, text = pasteField.value;
    cancelPaste();
    if (text) pasteInto(session, text);
  };
  pasteDialog.onclose = () => {
    // A close event from an earlier dialog can arrive during a new clipboard read.
    if (!pasteDialog.open && pendingPaste?.read.signal.aborted) cancelPaste();
  };
  function placeLatest(session) {
    const control = session.latest;
    const focused = document.activeElement === control;
    if (!panes && session === active) {
      if (!findBar.hidden && !maximizeButton.getClientRects().length) {
        if (control.parentElement === findActions) return;
        findActions.append(control);
      } else {
        if (control.nextElementSibling === maximizeButton) return;
        maximizeButton.before(control);
      }
    } else {
      if (control.parentElement === session.caption.parentElement) return;
      session.caption.after(control);
    }
    if (focused && !panel.hidden && !session.host.hidden && !control.hidden) control.focus({ preventScroll: true });
  }
  function updateLatest(session) {
    if (sessions.get(session.number) !== session) return;
    const buffer = session.term?.buffer.active;
    const hidden = buffer?.type !== "normal" || buffer.viewportY >= buffer.baseY;
    if (session.latest.hidden === hidden) return;
    const focused = document.activeElement === session.latest;
    session.latest.hidden = hidden;
    if (hidden && focused && !panel.hidden && !session.host.hidden) {
      // An output reset can remove the control while a navigation key is held.
      const target = session === active && !findBar.hidden ? findQuery : tabs;
      target.focus({ preventScroll: true });
    }
  }
  function jumpToLatest(session) {
    if (!session || sessions.get(session.number) !== session || panel.hidden || session.host.hidden ||
        session.term?.buffer.active.type !== "normal") return;
    const focused = document.activeElement === session.latest;
    session.term.scrollToBottom();
    updateLatest(session);
    if (focused && session !== active) session.caption.focus({ preventScroll: true });
    else if (focused && findBar.hidden) session.term.focus();
  }
  function placeAfter(control, previous) {
    if (control.previousElementSibling === previous) return;
    const focused = document.activeElement === control;
    previous.after(control);
    if (focused) control.focus({ preventScroll: true });
  }
  function placeBellButton() {
    if (bellButton.hidden) return;
    // Keep the bell reachable beside the conversation or the visible terminal controls.
    const findOnly = !panel.hidden && !findBar.hidden && !maximizeButton.getClientRects().length;
    const compact = !panel.hidden && shortTouch.matches && stacked.matches && !relaunchButton.hidden;
    const label = findOnly || compact ? "Bell" : "Next bell";
    if (bellButton.textContent !== label) bellButton.textContent = label;
    if (panel.hidden) placeAfter(bellButton, byId("thread-actions").parentElement);
    else placeAfter(bellButton, actions.open ? fileButton : findOnly ? folderButton : maximizeButton);
  }
  function placeSessionControls() {
    if (panel.hidden) return;
    const shortFind = !findBar.hidden && !maximizeButton.getClientRects().length;
    const findOnly = shortFind && !actions.open;
    const trigger = byId("terminal-actions"), slot = byId("terminal-controls-slot");
    placeAfter(trigger, shortFind ? findActions : slot);
    if (!relaunchButton.hidden) {
      let previous = status;
      // A separate touch-height row would cover shell output in a short dock.
      if (actions.open) previous = byId("terminal-split-new");
      else if (shortTouch.matches && (stacked.matches || !findBar.hidden))
        previous = findOnly ? trigger : maximizeButton;
      placeAfter(relaunchButton, previous);
    }
    if (!sessionButton.hidden) {
      let previous = tabs;
      if (findOnly) previous = findNext;
      placeAfter(sessionButton, previous);
    }
    if (!findOnly) placeAfter(readButton, findButton);
    else if (readButton.parentElement !== findActions) placeAfter(readButton, findActions.lastElementChild);
    if (findOnly) placeAfter(folderButton, relaunchButton.hidden ? trigger : relaunchButton);
    else if (compactDock.matches && !actions.open) placeAfter(folderButton, trigger);
    else placeAfter(folderButton, byId("terminal-rename"));
    placeAfter(fileButton, readButton);
    placePasteButton();
    placeBellButton();
    actions.update();
  }
  panel.addEventListener("focusout", ({ target, relatedTarget }) => {
    const movingLatest = !panes && target === active?.latest;
    if ((target !== sessionButton && target !== relaunchButton && target !== readButton && target !== fileButton && target !== bellButton && target !== folderButton && !movingLatest) || relatedTarget ||
        panel.hidden || target.hidden || target.getClientRects().length) return;
    // A media query can hide the focused toolbar before the resize handler
    // moves its controls into Find.
    const owner = active;
    queueMicrotask(() => {
      if (owner !== active || panel.hidden || target.hidden || document.activeElement !== document.body) return;
      if (movingLatest) placeLatest(owner);
      else placeSessionControls();
      if (target.getClientRects().length) target.focus({ preventScroll: true });
    });
  });
  function cancelSessionLookup() {
    if (!sessionLookup) return;
    sessionLookup.abort();
    sessionLookup = null;
    sessionButton.removeAttribute("aria-busy");
    sessionButton.querySelector("span").textContent = "Open session";
  }
  async function openTerminalSession() {
    const session = active;
    if (!session?.threadId || !openSession || panel.hidden || sessionLookup) return;
    const lookup = sessionLookup = new AbortController();
    const current = () => !lookup.signal.aborted;
    // A delayed lookup must not take focus after the user resumes typing or
    // chooses another control.
    const leave = event => {
      if (!sessionButton.contains(event.target)) cancelSessionLookup();
    };
    for (const type of ["pointerdown", "keydown", "input"])
      document.addEventListener(type, leave, { capture: true, signal: lookup.signal });
    sessionButton.setAttribute("aria-busy", "true");
    sessionButton.querySelector("span").textContent = "Opening…";
    status.textContent = session.status;
    try {
      await openSession(session.threadId, current);
    } catch (error) {
      if (current()) {
        const message = error.message || "Could not open the session.";
        status.textContent = [session.status, message].filter(Boolean).join(" ");
      }
    } finally {
      if (current()) cancelSessionLookup();
    }
  }
  function updateDirectory() {
    const path = active?.reportedFolder || active?.cwd || "";
    const kind = active?.reportedFolder ? "Reported folder" : "Starting folder";
    directory.textContent = path;
    folderKind.textContent = kind;
    folderButton.hidden = !path;
    folderButton.title = directory.title = path ? kind + "\n" + path : "";
  }
  function folderChanged(session) {
    if (session === active) updateDirectory();
    if (session.threadId && !session.cwd) labelSession(session);
    else folders.update(session);
  }
  function updateHeader() {
    updateDirectory();
    status.textContent = active?.status ?? "";
    relaunchButton.hidden = !active?.finished;
    sessionButton.hidden = !active?.threadId || !openSession;
    placeSessionControls();
    findButton.disabled = !active?.term;
    readButton.disabled = !active?.term;
    updateSelectionActions();
    pasteButton.disabled = !active?.ready;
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
  function revealSelectedRow(term) {
    const row = term.getSelectionPosition()?.start.y;
    const top = term.buffer.active.viewportY;
    if (row !== undefined && (row < top || row >= top + term.rows)) {
      term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)));
    }
  }
  function isFindSelection(session, text) {
    if (session !== active || !search || !findQuery.value) return false;
    return findCase.getAttribute("aria-pressed") === "true" ? text === findQuery.value
      : text.toLowerCase() === findQuery.value.toLowerCase();
  }
  function fitAroundSelection(session, { start, end }) {
    const term = session.term,
      buffer = term.buffer.active;
    const proposed = session.fit.proposeDimensions();
    if (proposed?.cols === term.cols && proposed.rows === term.rows) return;
    const text = term.getSelection();
    const isSearchMatch = isFindSelection(session, text);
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
    updateSelectionActions();
    if (!isSearchMatch || !wasVisible) term.scrollToLine(resizedViewport);
    else revealSelectedRow(term);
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
  function fitSession(session) {
    if (!session?.fit) return;
    const term = session.term;
    const selection = term.getSelectionPosition();
    if (selection) fitAroundSelection(session, selection);
    else fitKeepingViewport(session);
    updateLatest(session);
    const { cols, rows } = term;
    if (session.ready && (cols !== session.cols || rows !== session.rows)) {
      session.cols = cols;
      session.rows = rows;
      send(session, {
        id: ++session.request,
        method: "web/terminal/resize",
        params: { cols, rows },
      });
    }
  }
  function fit() {
    if (panel.hidden || revealFrame !== undefined) return;
    if (panes) panes.forEach(fitSession);
    else fitSession(active);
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
    if (!session.term && !panes?.some(pane => pane.term)) return;
    // xterm resumes its hidden renderer after layout. Resizing sooner can leave
    // scrollback at its old viewport height until the next manual resize.
    revealFrame = requestAnimationFrame(() => {
      revealFrame = requestAnimationFrame(() => {
        revealFrame = undefined;
        fit();
      });
    });
  }
  new ResizeObserver(() => {
    if (panes) sizePanes();
    else scheduleFit();
  }).observe(screens);
  function sessionAt(target) {
    if (!panes) return active;
    const container = target?.closest?.(".terminal-screen");
    return panes.find(pane => pane.host === container);
  }
  function fileAtPointer(event) {
    if (!files || event.ctrlKey === event.metaKey || event.altKey || event.shiftKey ||
        event.target.closest?.(".scrollbar")) return null;
    const screen = event.target.closest?.(".xterm-screen");
    // An explicit hyperlink emitted by the terminal owns its label and activation.
    if (!screen || screen.classList.contains("xterm-cursor-pointer")) return null;
    const session = sessionAt(screen);
    const term = session?.term;
    if (!term || term.buffer.active.type !== "normal" || term.modes.mouseTrackingMode !== "none" ||
        session.host.querySelector(".composition-view.active")) return null;
    const bounds = screen.getBoundingClientRect(), buffer = term.buffer.active;
    const y = Math.floor((event.clientY - bounds.top) * term.rows / bounds.height);
    let x = Math.floor((event.clientX - bounds.left) * term.cols / bounds.width);
    if (x < 0 || y < 0 || x >= term.cols || y >= term.rows) return null;
    const row = y + buffer.viewportY, line = buffer.getLine(row);
    if (!line) return null;
    if (x > 0 && line.getCell(x)?.getWidth() === 0) x--;
    if (line.translateToString(true, x).length === 0) return null;
    const position = logicalPosition(buffer, row, x);
    let text = "";
    for (let i = position.row; i < buffer.length; i++) {
      const part = buffer.getLine(i);
      if (i !== position.row && !part.isWrapped) break;
      text += terminalLineText(part, buffer.getLine(i + 1));
      if (text.length > MAX_TERMINAL_FILE_REFERENCE_LENGTH) return null;
    }
    const file = terminalFileAt(text, position.offset);
    if (!file) return null;
    const reported = folderAt(session, { row: position.row, offset: file.start });
    return { file, session, screen, row: position.row, reported };
  }
  let pressedFile, hoveredScreen;
  function showFilePointer(screen) {
    if (hoveredScreen === screen) return;
    hoveredScreen?.removeAttribute("data-file-pointer");
    hoveredScreen = screen;
    hoveredScreen?.setAttribute("data-file-pointer", "");
  }
  screens.addEventListener("pointermove", event => {
    if (pressedFile && !withinTapDistance(pressedFile, event.clientX, event.clientY)) pressedFile.moved = true;
    if (event.pointerType === "mouse") showFilePointer(fileAtPointer(event)?.screen);
  }, { passive: true });
  screens.addEventListener("pointerleave", () => {
    if (pressedFile) pressedFile.moved = true;
    showFilePointer();
  });
  window.addEventListener("keyup", event => { if (!event.ctrlKey && !event.metaKey) showFilePointer(); });
  window.addEventListener("blur", () => { pressedFile = undefined; showFilePointer(); });
  screens.addEventListener("pointerdown", event => {
    pressedFile = undefined;
    if (event.pointerType !== "mouse" || event.button !== 0 || !event.isPrimary) return;
    const hit = fileAtPointer(event);
    if (!hit) return;
    pressedFile = { ...hit, x: event.clientX, y: event.clientY };
    // Keep the current selection, focused shell and split when opening another pane's path.
    event.preventDefault();
  }, true);
  screens.addEventListener("pointercancel", () => { pressedFile = undefined; });
  screens.addEventListener("click", event => {
    const pressed = pressedFile;
    pressedFile = undefined;
    if (!pressed || event.button !== 0 || !event.detail) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    showFilePointer();
    const hit = fileAtPointer(event);
    if (pressed.moved || !hit || !withinTapDistance(pressed, event.clientX, event.clientY) || hit.session !== pressed.session ||
        hit.row !== pressed.row || hit.file.start !== pressed.file.start || hit.file.text !== pressed.file.text ||
        hit.reported !== pressed.reported) return;
    const { file, session, reported } = hit;
    files.show(file, { session, reported, current: () => sessions.has(session.number) && !session.host.hidden && !panel.hidden });
  }, true);
  function canScrollHistory(session) {
    const term = session?.term;
    if (
      !term ||
      term.buffer.active.type !== "normal" ||
      !term.buffer.active.baseY ||
      term.modes.mouseTrackingMode !== "none"
    ) return false;
    if (term.hasSelection() && !isFindSelection(session, term.getSelection())) return false;
    const selected = document.getSelection();
    return !selected || selected.isCollapsed ||
      (!session.host.contains(selected.anchorNode) && !session.host.contains(selected.focusNode));
  }
  screens.addEventListener("touchstart", (event) => {
    scrollGesture = undefined;
    if (
      event.defaultPrevented || event.touches.length !== 1 ||
      event.target.closest?.(".scrollbar")
    ) return;
    const point = event.touches[0];
    const session = sessionAt(document.elementFromPoint(point.clientX, point.clientY));
    if (!canScrollHistory(session)) return;
    // Touch hit testing can retarget a swipe to the container while Find is focused.
    const bounds = session.host.querySelector(".xterm-screen").getBoundingClientRect();
    if (
      point.clientX < bounds.left || point.clientX >= bounds.right ||
      point.clientY < bounds.top || point.clientY >= bounds.bottom
    ) return;
    scrollGesture = {
      id: point.identifier,
      session,
      startX: point.clientX,
      lastY: point.clientY,
      rowHeight: bounds.height / session.term.rows,
      scrolling: false,
    };
  }, { passive: true });
  screens.addEventListener("touchmove", (event) => {
    const gesture = scrollGesture;
    if (!gesture) return;
    const point = event.touches[0];
    if (
      event.touches.length !== 1 || point.identifier !== gesture.id ||
      !event.cancelable || event.defaultPrevented || gesture.session.host.hidden || !canScrollHistory(gesture.session)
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
    const buffer = gesture.session.term.buffer.active;
    if ((dy > 0 && buffer.viewportY === 0) || (dy < 0 && buffer.viewportY === buffer.baseY)) {
      gesture.lastY = point.clientY;
      return;
    }
    event.preventDefault();
    const lines = Math.trunc(-dy / gesture.rowHeight);
    if (lines) {
      // Carry the unused fraction of a row into the next move.
      gesture.lastY -= lines * gesture.rowHeight;
      gesture.session.term.scrollLines(lines);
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
  function atCursor(term, screen, point) {
    const buffer = term.buffer.active;
    const bounds = screen.getBoundingClientRect();
    const row = Math.floor((point.y - bounds.top) * term.rows / bounds.height);
    const cursorLine = buffer.baseY + buffer.cursorY;
    if (row !== cursorLine - buffer.viewportY) return false;
    const column = Math.floor((point.x - bounds.left) * term.cols / bounds.width);
    const cursor = Math.min(buffer.cursorX, term.cols - 1);
    const width = buffer.getLine(cursorLine)?.getCell(cursor)?.getWidth() || 1;
    return column >= cursor && column < cursor + width;
  }
  const selectionEvents = { capture: true, passive: true };
  screens.addEventListener("focusin", event => {
    if (event.target.closest(".terminal-latest")) return;
    const session = sessionAt(event.target);
    if (session && session !== active && event.target !== session.caption) select(session, false);
  });
  screens.addEventListener("click", event => {
    if (!panes || event.button !== 0 || event.target.closest(".terminal-latest")) return;
    // Touch browsers can retarget a click to a control in the neighboring pane.
    const tap = selectionContact;
    const session = tap?.released && event.isTrusted && event.timeStamp - tap.time <= 600 && panes.includes(tap.session)
      ? tap.session : sessionAt(event.target);
    if (session && (session !== active || event.target === session.caption)) select(session);
  }, true);
  document.addEventListener("pointerdown", (event) => {
    if (!screens.contains(event.target) || event.pointerType !== "touch" || !event.isPrimary) return resetTouchSelection();
    selectionContact = {
      id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp,
      session: sessionAt(document.elementFromPoint(event.clientX, event.clientY)),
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
      event.button !== 0 || event.detail < 1 || event.detail > 3 || event.timeStamp - tap.time > 600 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || term.modes.mouseTrackingMode !== "none" ||
      event.target.closest?.(".scrollbar") || active.host.querySelector(".composition-view.active")
    ) return;
    const screen = document.elementFromPoint(tap.x, tap.y)?.closest(".xterm-screen");
    // After a resize the helper textarea can still overlap output on the previous row.
    if (!screen || !active.host.contains(screen) || atCursor(term, screen, tap)) return;
    const repeated = prior?.session === active && withinTapDistance(prior, tap.x, tap.y) &&
      (event.detail > 1 || tap.time - prior.time <= 450);
    const count = repeated ? Math.max(prior.count + 1, event.detail) : 1;
    if (count < 3) previousTap = { ...tap, count };
    if (count === 1 || (event.detail === count && event.target !== term.textarea && screen.contains(event.target))) return;
    // Some touch browsers send only single clicks or retarget them to the input.
    // Let xterm select the word or wrapped line at the original cell.
    event.preventDefault();
    const click = {
      bubbles: true, cancelable: true, composed: true, view: window, detail: count, button: 0,
      clientX: tap.x, clientY: tap.y,
    };
    screen.dispatchEvent(new MouseEvent("mousedown", { ...click, buttons: 1 }));
    screen.dispatchEvent(new MouseEvent("mouseup", { ...click, buttons: 0 }));
  }, true);
  // Shell shortcuts belong to the terminal while its input has focus.
  screens.addEventListener("keydown", (event) => {
    resetTouchSelection();
    event.stopPropagation();
  });
  function searchOutput(direction = 0) {
    if (!search) return;
    const options = {
      decorations: searchDecorations,
      incremental: direction === 0,
      caseSensitive: findCase.getAttribute("aria-pressed") === "true",
    };
    const found = direction < 0
      ? search.findPrevious(findQuery.value, options)
      : search.findNext(findQuery.value, options);
    // Opening Find can resize the buffer before the scrollbar has caught up.
    if (found) revealSelectedRow(active.term);
    updateSelectionActions();
  }
  function closeFind(focus = false) {
    if (findBar.hidden) return;
    findBar.hidden = true;
    placeSessionControls();
    if (active) placeLatest(active);
    findButton.setAttribute("aria-expanded", "false");
    findCase.setAttribute("aria-pressed", "false");
    findCase.disabled = true;
    search?.dispose();
    search = null;
    matchIndex = -1;
    matchCount = 0;
    if (findQuery.value) active?.term?.clearSelection();
    findQuery.value = findCount.textContent = "";
    if (focus) {
      // Finish the resize before a new drag selection starts on the exposed rows.
      fit();
      active?.term?.focus();
    }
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
    placeSessionControls();
    placeLatest(session);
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
      findCase.disabled = false;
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
        findCase.disabled = findPrev.disabled = findNext.disabled = true;
        findCount.textContent = "Search unavailable";
      }
    }
  }
  activateOnEnterRelease(findButton, () => {
    if (findBar.hidden) void openFind();
    else closeFind(true);
  }, () => active);
  installFindOption(findCase, () => search, () => {
    // The same query needs a fresh set of highlights after its matching mode changes.
    search.clearDecorations();
    searchOutput();
  });
  findQuery.oninput = () => searchOutput();
  findPrev.onclick = () => searchOutput(-1);
  findBar.onsubmit = (event) => {
    event.preventDefault();
    searchOutput(1);
  };
  activateOnEnterRelease(findClose, () => closeFind(true), () => active);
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
      } else if (key === "c" && event.ctrlKey && event.target.closest?.(".terminal-emulator") && copySelection()) {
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

  function updateSwitcher() {
    const pair = panes ?? collapsedPanes;
    if (!pair) {
      if (splitOptions.parentElement === tabs)
        tabs.replaceChildren(...Array.from(sessions.values(), session => session.option));
      return;
    }
    const label = panes ? "Split panes" : "Saved split";
    if (splitOptions.label !== label) splitOptions.label = label;
    const others = Array.from(sessions.values()).filter(session => !pair.includes(session));
    setSwitcherChildren(splitOptions, pair.map(session => session.option));
    setSwitcherChildren(otherOptions, others.map(session => session.option));
    setSwitcherChildren(tabs, others.length ? [splitOptions, otherOptions] : [splitOptions]);
  }
  function layoutPanes() {
    const layoutChanged = screens.hasAttribute("data-split") !== Boolean(panes);
    updateSwitcher();
    switcher.update();
    for (const entry of sessions.values()) {
      const slot = panes?.indexOf(entry) ?? -1;
      entry.host.hidden = panes ? slot < 0 : entry !== active;
      if (slot < 0) delete entry.host.dataset.pane;
      else entry.host.dataset.pane = slot === 0 ? "first" : "second";
      entry.host.toggleAttribute("data-active", entry === active);
      entry.caption.setAttribute("aria-pressed", String(entry === active));
      placeLatest(entry);
    }
    screens.toggleAttribute("data-split", Boolean(panes));
    paneDivider.hidden = !panes;
    swapButton.hidden = !panes && !collapsedPanes;
    const swapLabel = panes ? "Swap terminal panes" : "Swap saved split panes";
    if (swapButton.title !== swapLabel) {
      swapButton.setAttribute("aria-label", swapLabel);
      swapButton.title = swapLabel;
      swapButton.textContent = panes ? "Swap panes" : swapLabel;
    }
    splitButton.setAttribute("aria-pressed", String(Boolean(panes)));
    if (panes) splitButton.title = "Show the focused terminal alone";
    else if (collapsedPanes) splitButton.title = "Restore both terminal panes";
    else splitButton.title = sessions.size === 1 ? "Open a second shell in a split view" : "Show two terminals";
    if (panes) {
      paneDivider.setAttribute("aria-controls", panes.map(pane => pane.host.id).join(" "));
      sizePanes();
    } else {
      paneDivider.removeAttribute("aria-controls");
      paneDrag = undefined;
    }
    if (layoutChanged && !panel.hidden) sizePanel();
  }
  function select(session, focus = true, replacePane = active) {
    if (scrollGesture?.session !== session) scrollGesture = undefined;
    if (selectionContact?.session !== session) selectionContact = undefined;
    if (previousTap?.session !== session) previousTap = undefined;
    if (active !== session) {
      cancelPaste();
      if (active) outputReader.close(active);
      cancelSessionLookup();
      closeFind();
      session.lastSelected = ++selectionOrder;
    }
    // A collapsed pair still remembers both slots.
    const pair = panes ?? collapsedPanes;
    if (pair && !pair.includes(session)) pair[pair.indexOf(replacePane)] = session;
    active = session;
    layoutPanes();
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
    if (pendingPaste?.session === session) cancelPaste();
    session.finished = true;
    session.ready = false;
    session.queue.length = 0;
    session.writes.clear();
    session.status = message;
    if (session.term) session.term.options.disableStdin = true;
    labelSession(session);
    updateSessionState(session.threadId);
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
    if (session.threadId) onSessionStateChange?.("labels");
    folders.close(session);
    clearBell(session);
    outputReader.close(session);
    updateSessionState(session.threadId);
    pairChooser.update(session.threadId);
    const pair = panes ?? collapsedPanes;
    const partner = pair?.includes(session) ? pair.find(pane => pane !== session) : null;
    if (partner) {
      panes = undefined;
      collapsedPanes = undefined;
    }
    if (renaming?.session === session) closeRename();
    if (active === session) closeFind();
    session.socket?.close();
    session.term?.dispose();
    session.queue.length = 0;
    session.latest.remove();
    session.host.remove();
    session.option.remove();
    switcher.update();
    if (active === session) {
      active = null;
      const last = partner ?? [...sessions.values()].at(-1);
      if (last) select(last);
      else hide();
    } else if (partner && active) select(active, false);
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
      session.fileHost = frame.result.fileHost;
      if (session.threadId && session.cwd) {
        session.directoryName = terminalName(session.cwd.split("/").filter(Boolean).at(-1) || "/");
        onSessionStateChange?.();
      }
      session.ready = true;
      labelSession(session);
      session.status = "";
      flush(session);
      if (session === active) updateHeader();
      if (!session.host.hidden) fit();
    } else if (session.writes.delete(frame.id)) {
      flush(session);
    } else if (frame.method === "web/terminal/output") {
      const data = frame.params.data;
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      session.term.write(bytes, () => {
        updateLatest(session);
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
      reset({ restoreFocus: false });
    }
  }
  function addSession(threadId, name = "") {
    const number = ++sequence;
    const host = document.createElement("div");
    host.className = "terminal-screen";
    host.id = "terminal-pane-" + number;
    const caption = document.createElement("button"), surface = document.createElement("div");
    caption.type = "button";
    caption.className = "terminal-pane-name";
    caption.dir = "auto";
    caption.id = host.id + "-name";
    surface.className = "terminal-emulator";
    surface.id = host.id + "-output";
    const heading = document.createElement("div");
    heading.className = "terminal-pane-heading";
    const latest = byId("terminal-latest-control").content.firstElementChild.cloneNode(true);
    latest.setAttribute("aria-controls", surface.id);
    heading.append(caption, latest);
    host.setAttribute("role", "group");
    host.setAttribute("aria-labelledby", caption.id);
    host.append(heading, surface);
    const option = new Option(`${number} · Terminal`, String(number));
    const session = {
      number,
      threadId,
      lastSelected: ++selectionOrder,
      customName: terminalName(name),
      host,
      caption,
      latest,
      option,
      request: 1,
      queue: [],
      writes: new Set(),
      status: "Starting terminal…",
    };
    // Reading another pane's output leaves typing and Find with their current owner.
    latest.onpointerdown = event => {
      if (event.isPrimary && event.button === 0) event.preventDefault();
    };
    bindEnterRelease(caption, () => panes?.includes(session) && session);
    activateOnEnterRelease(latest, () => jumpToLatest(session));
    sessions.set(number, session);
    screens.append(host);
    tabs.add(option);
    labelSession(session);
    updateSessionState(threadId);
    void connectSession(session, surface);
    return session;
  }
  function create(splitWith, threadId = splitWith?.threadId, name = "", focus = true) {
    const session = addSession(threadId, name);
    if (splitWith) {
      const pair = panes ?? collapsedPanes;
      panes = pair?.[1] === splitWith ? [session, splitWith] : [splitWith, session];
      collapsedPanes = undefined;
    }
    select(session, focus);
    return session;
  }
  function createSplit(focus = true) {
    const anchor = active ?? addSession();
    create(anchor, anchor.threadId, "", focus);
  }
  async function connectSession(session, surface) {
    const { number, threadId } = session;
    try {
      const socket = (session.socket = connect());
      socket.onclose = () => {
        if (sessions.has(number) && !session.finished) end(session, "Terminal disconnected.");
      };
      modules ??= Promise.all([
        import("./xterm.js"),
        import("./xterm-fit.js"),
      ]).catch((error) => {
        modules = null;
        throw error;
      });
      const [[{ Terminal }, { FitAddon }], ticket] = await Promise.all([
        modules, threadId ? prepareSession?.(threadId) : null,
      ]);
      if (!sessions.has(number) || session.finished) return;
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
      trackTerminalDirectories(session, folderChanged);
      trackTerminalCommands(session);
      // Find briefly clears and restores its match during a live refresh. Read
      // the completed selection before hiding or moving a focused action.
      term.onSelectionChange(() => queueMicrotask(updateSelectionActions));
      term.onScroll(() => {
        updateLatest(session);
        if (session === active && bells.has(session.number)) queueMicrotask(acknowledgeVisibleBell);
      });
      term.onBell(() => ring(session));
      term.onTitleChange((title) => {
        const name = terminalName(title);
        if (session.reportedTitle === name) return;
        session.reportedTitle = name;
        labelSession(session);
      });
      term.open(surface);
      labelSession(session);
      if (threadId) onSessionStateChange?.();
      surface.addEventListener("paste", () => clearPasteModifier(session), true);
      term.attachCustomKeyEventHandler(acceptTerminalKey);
      term.textarea.addEventListener("focus", clearPressedKeys);
      if (!session.host.hidden && !panel.hidden) {
        if (session === active) updateHeader();
        fit();
        if (session === active && document.activeElement === status) term.focus();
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
      const open = () => {
        session.cols = term.cols;
        session.rows = term.rows;
        send(session, {
          id: 1,
          method: "web/terminal/open",
          params: { rows: term.rows, cols: term.cols, ...(threadId && { threadId }), ...(ticket && { sessionTicket: ticket }) },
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
      if (socket.readyState === WebSocket.OPEN) open();
      else socket.onopen = open;
    } catch (error) {
      session.socket?.close();
      if (sessions.has(number) && !session.finished)
        end(session, error.message || "Could not open the terminal.");
    }
  }

  function outsideTerminal(element) {
    return element && element !== document.body && element !== launch && !panel.contains(element);
  }
  function workspaceControl(element) {
    return outsideTerminal(element) && !element.closest('dialog, [role="menu"], [popover]');
  }
  const focusTargetFor = element => captureReturnFocus?.(element) ?? element;
  document.addEventListener("focusin", ({ target }) => {
    if (!panel.hidden && workspaceControl(target)) returnFocusTarget = focusTargetFor(target);
  });
  function hide() {
    if (panel.hidden) return;
    actions.close();
    if (active) outputReader.close(active);
    cancelPaste();
    cancelSessionLookup();
    scrollGesture = undefined;
    resetTouchSelection();
    if (renaming && !renaming.returnFocus) closeRename(false);
    closeFind();
    restoreDock();
    // Restore the list before the expanding viewport clamps its scroll position.
    restoreOnHide?.();
    restoreOnHide = undefined;
    panel.hidden = true;
    placeBellButton();
    updateSelectionActions();
    launch.setAttribute("aria-expanded", "false");
    const focused = document.activeElement;
    const saved = returnFocusTarget;
    returnFocusTarget = undefined;
    if (outsideTerminal(focused) && focused.getClientRects().length) return;
    const previous = typeof saved === "function" ? saved() : saved;
    const target =
      previous?.isConnected &&
      previous !== document.body &&
      !previous.matches(":disabled") && !previous.closest("[inert]") &&
      previous.getClientRects().length
        ? previous
        : launch.getClientRects().length
          ? launch
          : byId("message");
    target.focus({ preventScroll: true });
  }
  function sessionTerminal(threadId, { withOutput = false, withFolder = false } = {}) {
    if (!threadId) return;
    let running, closed;
    for (const session of sessions.values()) {
      if (session.threadId !== threadId || (withOutput && !session.term) ||
          (withFolder && !session.reportedFolder && !session.cwd)) continue;
      if (session.finished) {
        if (!closed || session.lastSelected > closed.lastSelected) closed = session;
      } else if (!running || session.lastSelected > running.lastSelected) running = session;
    }
    return running ?? closed;
  }
  function catalogOwnerIds(ringing, number) {
    const ids = ringing ? sessionIdsWithBells : sessionIdsWithTerminals;
    const owner = sessions.get(number)?.threadId;
    if (!owner || (ringing && !bells.has(number)) || ids.indexOf(owner) <= 0) return ids;
    // Look up a missing exact owner on the first page without discarding the rest of the scope.
    if (prioritizedOwners?.ids !== ids || prioritizedOwners.owner !== owner)
      prioritizedOwners = { ids, owner, ordered: [owner, ...ids.filter(id => id !== owner)] };
    return prioritizedOwners.ordered;
  }
  function terminalsByOwner(ringingOnly) {
    const owners = new Map();
    for (const session of sessions.values()) {
      const item = session.catalogLabel;
      if (!item || (ringingOnly && item.bellId === undefined)) continue;
      const matches = owners.get(session.threadId);
      if (matches) matches.push(item);
      else owners.set(session.threadId, [item]);
    }
    return owners;
  }
  function exactTerminal(threadId, item) {
    const session = sessions.get(item.number);
    return session?.threadId === threadId && session?.catalogLabel === item ? session : undefined;
  }
  function ownedTerminals(id) {
    return id ? [...sessions.values()].filter(session => session.threadId === id) : [];
  }
  function preferredOwnerPair(owned) {
    const pair = panes ?? collapsedPanes;
    const left = pair && owned.includes(pair[0]) ? pair[0] : undefined;
    const right = pair && owned.includes(pair[1]) ? pair[1] : undefined;
    if (right) return [left ?? owned.find(session => session !== right), right];
    const first = left ?? (owned.includes(active) ? active : owned[0]);
    return [first, owned.find(session => session !== first)];
  }
  function updateSessionState(threadId) {
    if (!threadId) return;
    let count = 0, running = false;
    for (const session of sessions.values()) {
      if (session.threadId !== threadId) continue;
      count++;
      if (!session.finished) running = true;
    }
    const state = count ? (running ? "open" : "closed") : undefined;
    const previous = sessionStates.get(threadId);
    if ((previous?.count ?? 0) === count && previous?.state === state) return;
    if (count) sessionStates.set(threadId, { state, count });
    else sessionStates.delete(threadId);
    if (!previous || !count) sessionIdsWithTerminals = [...sessionStates.keys()];
    onSessionStateChange?.();
  }
  function show(
    opener = document.activeElement,
    { newShell = false, threadId, existingFor, bellId, terminalMatch, terminalPair, pickedTerminal, split = false, newSplit = false, swap = false, single = false, maximize = false, latest = false, focus = true, returnFocus } = {},
  ) {
    if (pickedTerminal && sessions.get(pickedTerminal.number) !== pickedTerminal) return;
    if (swap && !panes && !collapsedPanes) return false;
    const bell = bellId === undefined ? null : terminalMatch ? bells.get(terminalMatch.number) : nextBell(existingFor);
    if (bellId !== undefined && bell?.id !== bellId) return;
    const existing = terminalMatch ? exactTerminal(existingFor, terminalMatch)
      : bell ? sessions.get(bell.number) : existingFor && sessionTerminal(existingFor);
    if (existingFor !== undefined && !existing) return;
    const retained = terminalPair?.map(slot => slot.terminalMatch ? exactTerminal(slot.threadId, slot.terminalMatch)
      : slot.reuse ? sessionTerminal(slot.threadId) : null);
    if (terminalPair?.some((slot, i) => (slot.reuse || slot.terminalMatch) && !retained[i])) return;
    if (panel.hidden || workspaceControl(opener)) returnFocusTarget = returnFocus ?? focusTargetFor(opener);
    if (panel.hidden) restoreOnHide = beforeOpen?.();
    panel.hidden = false;
    launch.setAttribute("aria-expanded", "true");
    if (maximize && !panel.hasAttribute("data-maximized")) setMaximized(true);
    else sizePanel();
    if (pickedTerminal) {
      const keepFind = pickedTerminal === active && !findBar.hidden;
      select(pickedTerminal, !keepFind);
      if (keepFind) findQuery.focus({ preventScroll: true });
      return;
    }
    if (swap) return swapPanes(true);
    if (existing) {
      const pair = panes ?? collapsedPanes;
      const owner = existing.threadId;
      const matchingPane = !owner || active?.threadId === owner
        ? active
        : pair?.find(pane => pane.threadId === owner);
      select(existing, true, matchingPane);
      if (bell) {
        const row = existing.term.buffer.active.type === "normal" ? bellRow(bell) : -1;
        if (row < 0) existing.term.scrollToBottom();
        else existing.term.scrollToLine(row);
        clearBell(existing);
      }
      return;
    }
    if (terminalPair) {
      // Assign both slots before selecting one. Keeping the active terminal
      // selected preserves its Find match when its companion changes.
      collapsedPanes = undefined;
      panes = terminalPair.map((slot, i) => retained[i] ?? addSession(slot.threadId, slot.name));
      const exactPair = terminalPair.every(slot => slot.terminalMatch);
      const first = exactPair ? panes.find(session => !session.finished) ?? panes[0] : panes[0];
      const next = panes.includes(active) ? active : first;
      const keepFind = exactPair && next === active && !findBar.hidden;
      select(next, focus && !keepFind);
      if (focus && keepFind) findQuery.focus({ preventScroll: true });
      return;
    }
    if (newSplit) {
      createSplit(focus);
      return;
    }
    if (single && panes) {
      collapsedPanes = panes;
      panes = undefined;
    }
    if (newShell || threadId || !active) void create(undefined, threadId, "", focus);
    else select(active, focus);
    if (split) showPair(focus);
    if (latest) jumpToLatest(active);
  }
  function toggle(opener) {
    if (panel.hidden) show(opener);
    else hide();
  }
  function reset({ restoreFocus = true } = {}) {
    prioritizedOwners = undefined;
    switcher.close();
    pairChooser.close();
    actions.close();
    closeRename(false);
    folders.close();
    if (!restoreFocus) returnFocusTarget = undefined;
    outputReader.close();
    hide();
    active = null;
    panes = undefined;
    collapsedPanes = undefined;
    paneShares = { columns: 50, rows: 50 };
    for (const session of sessions.values()) remove(session);
    layoutPanes();
    updateHeader();
  }
  function sizePanel(height) {
    const available = document.body.clientHeight;
    const max = Math.floor(available * 0.75),
      min = Math.min(150, max);
    if (height !== undefined) {
      dock.style.setProperty(
        "--terminal-height",
        `${Math.round(Math.max(min, Math.min(max, height)))}px`,
      );
    }
    divider.setAttribute("aria-valuemin", String(min));
    divider.setAttribute("aria-valuemax", String(max));
    divider.setAttribute(
      "aria-valuenow",
      String(Math.round(dock.getBoundingClientRect().height)),
    );
    if (active && !panes && !findBar.hidden) placeLatest(active);
    placeSessionControls();
    scheduleFit();
  }
  function setMaximized(maximized) {
    const hadButtonFocus = document.activeElement === maximizeButton;
    drag = null;
    panel.toggleAttribute("data-maximized", maximized);
    updateSelectionActions();
    divider.hidden = maximized;
    const action = maximized ? "Restore terminal panel" : "Maximize terminal panel";
    maximizeButton.title = action;
    maximizeButton.setAttribute("aria-label", action);
    maximizeButton.querySelector("use").setAttribute("href", maximized ? "#restore-panel" : "#maximize-panel");
    sizePanel();
    if (hadButtonFocus && !maximizeButton.getClientRects().length && !findBar.hidden)
      findQuery.focus({ preventScroll: true });
  }
  function restoreDock() {
    if (panel.hasAttribute("data-maximized")) setMaximized(false);
  }
  maximizeButton.onclick = () => setMaximized(!panel.hasAttribute("data-maximized"));
  maximizeButton.onkeydown = event => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
  };
  function paneExtent() {
    return stacked.matches ? screens.clientHeight - paneDivider.offsetHeight : screens.clientWidth - paneDivider.offsetWidth;
  }
  function sizePanes(preferred) {
    if (!panes || panel.hidden) return;
    const vertical = !stacked.matches;
    if (paneDrag && paneDrag.stacked !== stacked.matches) paneDrag = undefined;
    const extent = paneExtent();
    if (extent <= 0) return;
    const minPixels = vertical ? 96 : panes[0].caption.offsetHeight + 40;
    const minimum = Math.min(50, Math.ceil(100 * minPixels / extent));
    const clamp = value => Math.max(minimum, Math.min(100 - minimum, Math.round(value)));
    const axis = vertical ? "columns" : "rows";
    if (preferred !== undefined) paneShares[axis] = clamp(preferred);
    const percent = clamp(paneShares[axis]);
    screens.style.setProperty("--pane-first", percent + "fr");
    screens.style.setProperty("--pane-second", (100 - percent) + "fr");
    paneDivider.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
    paneDivider.setAttribute("aria-valuemin", String(minimum));
    paneDivider.setAttribute("aria-valuemax", String(100 - minimum));
    paneDivider.setAttribute("aria-valuenow", String(percent));
    paneDivider.setAttribute("aria-valuetext", percent + "% for the first terminal");
    scheduleFit();
  }
  stacked.addEventListener("change", () => sizePanes());
  paneDivider.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary || paneDrag || !panes) return;
    event.preventDefault();
    paneDivider.focus({ preventScroll: true });
    paneDivider.setPointerCapture(event.pointerId);
    paneDrag = { id: event.pointerId, stacked: stacked.matches, x: event.clientX, y: event.clientY,
      share: Number(paneDivider.getAttribute("aria-valuenow")) };
  };
  paneDivider.onpointermove = event => {
    if (paneDrag?.id !== event.pointerId || paneDrag.stacked !== stacked.matches) return;
    const extent = paneExtent();
    const delta = stacked.matches ? event.clientY - paneDrag.y : event.clientX - paneDrag.x;
    if (extent > 0) sizePanes(paneDrag.share + 100 * delta / extent);
  };
  paneDivider.onpointercancel = paneDivider.onlostpointercapture = () => { paneDrag = undefined; };
  paneDivider.ondblclick = () => sizePanes(50);
  paneDivider.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const value = Number(paneDivider.getAttribute("aria-valuenow"));
    const next = { Home: 0, End: 100,
      [stacked.matches ? "ArrowUp" : "ArrowLeft"]: value - 5,
      [stacked.matches ? "ArrowDown" : "ArrowRight"]: value + 5 }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      sizePanes(next);
    }
  };
  function swapTarget() {
    const pair = panes ?? collapsedPanes;
    return pair && `${panes ? "open" : "saved"}-${pair[0].number}-${pair[1].number}`;
  }
  function swapPanes(focus = false) {
    const pair = panes ?? collapsedPanes;
    if (!pair) return false;
    const swapped = [pair[1], pair[0]];
    if (panes) panes = swapped;
    else collapsedPanes = swapped;
    paneDrag = undefined;
    // Keep each terminal's preferred width and height when it moves to the other slot.
    paneShares = { columns: 100 - paneShares.columns, rows: 100 - paneShares.rows };
    if (actions.open) actions.close(true);
    select(active, focus && findBar.hidden);
    if (focus && !findBar.hidden) findQuery.focus({ preventScroll: true });
    return true;
  }
  swapButton.onpointerdown = event => {
    if (event.isPrimary && event.button === 0) event.preventDefault();
  };
  activateOnEnterRelease(swapButton, () => swapPanes(), swapTarget);
  bindEnterRelease(paneDivider, swapTarget, () => swapPanes());
  function showPair(focus = true) {
    if (!active || panes) return;
    if (collapsedPanes) {
      panes = collapsedPanes;
      collapsedPanes = undefined;
      select(active, focus);
      return;
    }
    const others = [...sessions.values()].reverse().filter(session => session !== active);
    const other = others.find(session => !session.finished) ?? others[0];
    if (other) {
      panes = [active, other];
      select(other, focus);
    } else void create(active, active.threadId, "", focus);
  }
  activateOnEnterRelease(splitButton, () => {
    if (panes) show(document.activeElement, { single: true });
    else showPair();
  }, () => active);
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
    dock.style.removeProperty("--terminal-height");
    sizePanel();
  };
  divider.onkeydown = (e) => {
    if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) {
        setMaximized(true);
        maximizeButton.focus({ preventScroll: true });
      }
      return;
    }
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
  tabs.onchange = () => {
    const next = sessions.get(Number(tabs.value));
    if (next) select(next);
  };
  activateOnEnterRelease(byId("terminal-new"), () => void create());
  activateOnEnterRelease(byId("terminal-split-new"), createSplit, () => active);
  activateOnEnterRelease(sessionButton, () => void openTerminalSession(), () => active);
  activateOnEnterRelease(relaunchButton, () => {
    if (active?.finished && !panel.hidden) create(undefined, active.threadId, active.customName);
  }, () => active);
  activateOnEnterRelease(byId("terminal-hide"), hide);
  activateOnEnterRelease(byId("terminal-kill"), () => {
    if (active) remove(active);
  }, () => active);
  for (const button of touchKeys.querySelectorAll("button[data-key]")) bindEnterRelease(button, () => active);
  touchKeys.onclick = (e) => {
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
  return {
    show, toggle, createSplit, reset, restoreDock, setDraftTarget, setSessionCreationEnabled: folders.setCreationEnabled, terminalsByOwner, catalogOwnerIds, searchTerminals: switcher.open,
    sessionPairKey: id => terminalPairKey(ownedTerminals(id)), chooseSessionPair: pairChooser.open,
    canReadSessionOutput: id => Boolean(sessionTerminal(id, { withOutput: true })),
    readSessionOutput(id, options) {
      if (options?.bellId === undefined) {
        const session = options?.terminalMatch ? exactTerminal(id, options.terminalMatch) : sessionTerminal(id, { withOutput: true });
        outputReader.open(session, options);
        return;
      }
      const bell = options.terminalMatch ? bells.get(options.terminalMatch.number) : nextBell(id);
      if (bell?.id !== options.bellId) return;
      const session = options.terminalMatch ? exactTerminal(id, options.terminalMatch) : sessions.get(bell.number);
      if (outputReader.open(session, { ...options, bellRow: bellRow(bell) })) clearBell(session);
    },
    sessionBell: id => nextBell(id)?.id,
    sessionFolderNumber: id => sessionTerminal(id, { withFolder: true })?.number,
    showSessionFolders(id, number, options) {
      const session = options?.terminalMatch ? exactTerminal(id, options.terminalMatch) : sessionTerminal(id, { withFolder: true });
      if (session && session.number === number) folders.open(session, options);
    },
    singleTerminalNumber: id => sessionStates.get(id)?.count === 1 ? sessionTerminal(id)?.number : undefined,
    renameSessionTerminal(id, options) {
      const session = options.terminalMatch ? exactTerminal(id, options.terminalMatch)
        : sessionStates.get(id)?.count === 1 ? sessions.get(options.number) : undefined;
      if (session && session.threadId === id) rename(session, options);
    },
    hasSessionTerminal: id => sessionStates.has(id),
    sessionTerminalState: id => sessionStates.get(id)?.state,
    sessionTerminalCount: id => sessionStates.get(id)?.count ?? 0,
    get sessionIdsWithTerminals() { return sessionIdsWithTerminals; },
    get sessionIdsWithBells() { return sessionIdsWithBells; },
  };
}
