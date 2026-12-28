// Enter activates a button on keydown. Moving focus to a text field before
// keyup would deliver held-key repeats to the shell or composer.
export function bindEnterRelease(button, owner = () => button, activate = () => button.click()) {
  let pressed, space;
  button.addEventListener("keydown", event => {
    if (event.key === " ") {
      if (!event.repeat) space = { owner: owner() };
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (event.repeat) return;
    const plain = !event.isComposing && event.keyCode !== 229 &&
      !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    pressed = plain ? owner() : null;
  });
  button.addEventListener("blur", () => {
    pressed = null;
    if (space !== undefined) space = null;
  });
  button.addEventListener("keyup", event => {
    if (event.key === " " && space !== undefined) {
      // Space already activates on release. Cancel only a press whose original action changed.
      if (!space || space.owner !== owner()) event.preventDefault();
      space = undefined;
      return;
    }
    if (event.key !== "Enter" || !pressed) return;
    const current = pressed === owner();
    pressed = null;
    event.preventDefault();
    if (current) activate();
  });
}

export function activateOnEnterRelease(button, activate, owner = () => button, capturePointer) {
  let pointerOwner, pointerContext;
  button.addEventListener("pointerdown", event => {
    if (event.isPrimary && event.button === 0) {
      pointerOwner = owner();
      pointerContext = capturePointer && pointerOwner ? capturePointer() : undefined;
    }
  });
  button.addEventListener("pointercancel", () => { pointerOwner = null; pointerContext = undefined; });
  button.onclick = event => {
    const changed = event.detail > 0 && pointerOwner && pointerOwner !== owner();
    const context = event.detail > 0 ? pointerContext : undefined;
    pointerOwner = null;
    pointerContext = undefined;
    if (!changed) {
      if (capturePointer) activate(context);
      else activate();
    }
  };
  bindEnterRelease(button, owner, activate);
}

// A rollback can serve a controller that still expects its controls in the page.
async function loadLegacyTerminal(controller, attempt) {
  const response = await fetch("/", { mode: "same-origin", redirect: "error", cache: "no-store" });
  if (!response.ok) throw new Error("Could not load the terminal controls. Try again.");
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const controls = page.getElementById("workspace-terminal");
  const dialogs = page.querySelectorAll('body > dialog[id^="terminal-"]');
  if (controls?.firstElementChild && dialogs.length) {
    return { ...controller, installTerminalMarkup(panel) {
      panel.replaceChildren(...controls.children);
      panel.parentElement.after(...dialogs);
    } };
  }
  if (controls && !controls.firstElementChild) {
    // The server upgraded again between the controller and document requests.
    const current = await import(`./workspace-terminal.js?retry=${attempt}`);
    if (current.installTerminalMarkup) return current;
  }
  throw new Error("Could not load the terminal controls. Try again.");
}

export function installWorkspaceTerminal(options) {
  const launch = document.getElementById("toggle-workspace-terminal");
  const panel = document.getElementById("workspace-terminal");
  const ownerIds = [];
  let active, loading, styles, visit = 0, retries = 0;
  const initial = {
    show, reset,
    restoreDock() {}, readSessionOutput() {}, showSessionFolders() {}, renameSessionTerminal() {}, chooseSessionPair() {},
    setDraftTarget() {}, setSessionCreationEnabled() {},
    searchTerminals: () => false, canReadSessionOutput: () => false, hasSessionTerminal: () => false,
    sessionBell: () => undefined, sessionFolderNumber: () => undefined, singleTerminalNumber: () => undefined,
    sessionTerminalState: () => undefined, sessionPairKey: () => undefined, sessionTerminalCount: () => 0,
    terminalsByOwner: () => new Map(), catalogOwnerIds: () => ownerIds,
    sessionIdsWithTerminals: ownerIds, sessionIdsWithBells: ownerIds,
  };
  launch.disabled = !options.enabled;
  if (!options.enabled) return initial;

  function loadStyles() {
    return styles ??= fetch("/style.css?panel=terminal", { mode: "same-origin", redirect: "error" })
      .then(async response => {
        if (!response.ok || !/^text\/css(?:;|$)/i.test(response.headers.get("Content-Type") ?? ""))
          throw new Error("Expected a terminal stylesheet.");
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(await response.text());
        document.adoptedStyleSheets.push(sheet);
      })
      .catch(cause => {
        styles = undefined;
        throw new Error("Could not load the terminal styles. Try again.", { cause });
      });
  }
  function reset(settings) {
    visit++;
    active?.reset(settings);
  }
  async function open(opener, args, togglePanel = false) {
    const request = visit;
    const interaction = new AbortController();
    let focus = true;
    const keepFocus = () => { focus = false; };
    for (const event of ["focusin", "pointerdown", "keydown", "input"])
      document.addEventListener(event, keepFocus, { capture: true, signal: interaction.signal });
    const current = args?.threadId || args?.terminalPair ? options.currentVisit() : null;
    try {
      if (!loading) {
        loading = import("./workspace-terminal.js").then(module =>
          module.installTerminalMarkup || panel.firstElementChild ? module : loadLegacyTerminal(module, ++retries));
        for (const href of ["/xterm.js", "/xterm-fit.js"]) {
          if (document.head.querySelector(`link[rel="modulepreload"][href="${href}"]`)) continue;
          const link = document.createElement("link");
          link.rel = "modulepreload";
          link.href = href;
          document.head.append(link);
        }
      }
      const [module] = await Promise.all([loading, loadStyles()]);
      if (visit !== request || (current && !current())) return false;
      if (!active) {
        if (!panel.firstElementChild) module.installTerminalMarkup(panel);
        active = module.installWorkspaceTerminal(options);
        loading = undefined;
        options.onReady(active);
      }
    } catch (error) {
      loading = undefined;
      if (visit === request && (!current || current())) options.onError(error);
      return false;
    } finally {
      interaction.abort();
    }
    if (togglePanel && !panel.hidden) return active.toggle(opener);
    return active.show(opener, { ...args, focus });
  }
  function show(opener, args) {
    if (active) return active.show(opener, args);
    if (!options.enabled || args?.swap) return false;
    return open(opener, args);
  }
  function toggle(opener) {
    if (active) active.toggle(opener);
    else void open(opener, undefined, true);
  }
  window.addEventListener("pagehide", () => reset());
  document.addEventListener(
    "keydown",
    (e) => {
      const backquote = e.code === "Backquote" || e.key === "`" ||
        (e.shiftKey && e.key === "~" && (!e.code || e.code === "Unidentified"));
      const newSplit = e.shiftKey && !panel.hidden && panel.contains(e.target) &&
        (e.code === "Digit5" || ((!e.code || e.code === "Unidentified") && (e.key === "5" || e.key === "%")));
      if (
        (!backquote && !newSplit) || !e.ctrlKey ||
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
      if (newSplit) active.createSplit();
      else if (e.shiftKey) show(document.activeElement, { newShell: true });
      else toggle(document.activeElement);
    },
    true,
  );
  activateOnEnterRelease(launch, () => toggle(launch));
  for (const item of document.querySelectorAll('#thread-actions-menu [aria-controls="workspace-terminal"]')) {
    bindEnterRelease(item);
  }
  return initial;
}
