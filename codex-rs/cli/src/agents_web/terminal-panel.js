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

export function installWorkspaceTerminal({ enabled, connect }) {
  const byId = (id) => document.getElementById(id);
  const panel = byId("workspace-terminal"),
    launch = byId("toggle-workspace-terminal");
  const screens = byId("terminal-screens"),
    tabs = byId("terminal-tabs"),
    divider = byId("terminal-divider");
  const directory = byId("terminal-directory"),
    status = byId("terminal-status");
  const sessions = new Map();
  let active,
    previousFocus,
    sequence = 0,
    modules,
    resizeFrame,
    drag;
  launch.disabled = !enabled;
  if (!enabled) return { show() {}, reset() {} };

  function updateHeader() {
    directory.textContent = active?.cwd ?? "";
    directory.title = active?.cwd ? `Starting directory: ${active.cwd}` : "";
    status.textContent = active?.status ?? "";
    byId("terminal-touch-keys").inert = !active?.ready;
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
  function fit() {
    if (panel.hidden || !active?.fit) return;
    active.fit.fit();
    const { cols, rows } = active.term;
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
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(fit);
  }
  new ResizeObserver(scheduleFit).observe(screens);
  // Shell shortcuts belong to the terminal while its input has focus.
  screens.addEventListener("keydown", (event) => event.stopPropagation());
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
    active = session;
    for (const entry of sessions.values()) entry.host.hidden = entry !== active;
    tabs.value = String(session.number);
    updateHeader();
    fit();
    scheduleFit();
    if (focus && !panel.hidden) session.term?.focus();
  }
  function end(session, message) {
    session.finished = true;
    session.ready = false;
    session.queue.length = 0;
    session.writes.clear();
    session.status = message;
    if (session.term) session.term.options.disableStdin = true;
    session.option.textContent = `${session.number} · ${session.shell ?? "Terminal"} (closed)`;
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
      session.shell = frame.result.shell;
      session.cwd = frame.result.cwd;
      session.option.textContent = `${session.number} · ${session.shell}`;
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
        cursorBlink: true,
        scrollback: 5000,
        fontFamily: getComputedStyle(screens).fontFamily,
        fontSize: 14,
        minimumContrastRatio: 4.5,
        theme: theme(),
      }));
      session.fit = new FitAddon();
      term.loadAddon(session.fit);
      term.open(host);
      if (session === active && !panel.hidden) {
        fit();
        term.focus();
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
    panel.hidden = true;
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
  function show(opener = document.activeElement) {
    if (!enabled) return;
    if (panel.hidden) previousFocus = opener;
    panel.hidden = false;
    launch.setAttribute("aria-expanded", "true");
    sizePanel();
    if (active) select(active);
    else void create();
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
      if (
        !enabled ||
        e.isComposing ||
        e.defaultPrevented ||
        e.altKey ||
        e.metaKey ||
        e.shiftKey ||
        !e.ctrlKey ||
        (e.code !== "Backquote" && e.key !== "`") ||
        document.querySelector("dialog[open]")
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) toggle(document.activeElement);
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
