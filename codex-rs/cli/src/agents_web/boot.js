const ccxBoot = (() => {
  const themeKey = "codex-web-theme";
  const palettes = new Set([
    "github", "aurora", "ember", "lagoon", "velvet", "github-dimmed", "github-contrast",
    "catppuccin", "nord", "solarized", "tokyo-night", "codex", "bright", "classic",
  ]);
  const validTheme = (palette, scheme) => palettes.has(palette) && ["system", "light", "dark"].includes(scheme);
  let cachedTheme;
  function rememberTheme({ palette, colorScheme }) {
    const value = palette + "/" + colorScheme;
    if (value === cachedTheme) return;
    cachedTheme = value;
    try { localStorage.setItem(themeKey, value); } catch {}
  }
  try {
    cachedTheme = localStorage.getItem(themeKey);
    const [palette, scheme, extra] = cachedTheme?.split("/") ?? [];
    if (extra === undefined && validTheme(palette, scheme)) {
      document.documentElement.dataset.palette = palette;
      document.documentElement.dataset.colorScheme = scheme;
    }
  } catch {}
  const fontCacheKey = "codex-web-font-families";
  let cachedFonts = null;
  const FONT_ROLES = ["prompt", "reply", "other"];
  const MIN_FONT_SIZE = 11;
  const MAX_FONT_SIZE = 24;
  const validFontSize = size => Number.isInteger(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE;
  function paintFonts(families, draft) {
    const style = document.documentElement.style;
    for (const role of ["general", "title", "list", "session", "code"]) {
      const family = draft && Object.hasOwn(draft, role) ? draft[role] : families?.[role];
      const value = typeof family === "string" && /^(system|inter|verdana|georgia|palatino|mono)$/.test(family)
        ? `var(--font-${family})` : "";
      const key = `--${role}-font-family`;
      if (style.getPropertyValue(key) !== value) style.setProperty(key, value);
    }
  }
  function paintTextSizes(preferences, draft) {
    const style = document.documentElement.style;
    let otherChanged = false;
    for (const device of ["desktop", "mobile"]) {
      const key = device + "FontSizes", overrides = draft?.[key];
      for (const role of FONT_ROLES) {
        const size = overrides && Object.hasOwn(overrides, role) ? overrides[role] : preferences?.[key]?.[role];
        const property = `--${device}-${role}-font-size`;
        const value = validFontSize(size) ? `${size}px` : "";
        if (style.getPropertyValue(property) !== value) {
          style.setProperty(property, value);
          if (role === "other") otherChanged = true;
        }
      }
    }
    return otherChanged;
  }
  function applyFonts(preferences, draft) {
    paintFonts(preferences.fontFamilies, draft?.fontFamilies);
    const otherChanged = paintTextSizes(preferences, draft);
    // Keep family keys at the top level for tabs with an older boot script.
    const saved = { ...preferences.fontFamilies };
    for (const key of ["desktopFontSizes", "mobileFontSizes"])
      if (preferences[key] && Object.keys(preferences[key]).length) saved[key] = preferences[key];
    const serialized = Object.keys(saved).length ? JSON.stringify(saved) : null;
    if (serialized !== cachedFonts) {
      cachedFonts = serialized;
      try {
        if (serialized) localStorage.setItem(fontCacheKey, serialized);
        else localStorage.removeItem(fontCacheKey);
      } catch {}
    }
    return otherChanged;
  }
  try {
    cachedFonts = localStorage.getItem(fontCacheKey);
    if (cachedFonts) {
      const saved = JSON.parse(cachedFonts);
      paintFonts(saved);
      paintTextSizes(saved);
    }
  } catch {}
  let earlyPreferences, preferenceLoad, preferenceRetries = 0;
  const preferenceButtons = "#preferences, #session-preferences";
  function watchControlIntent(selector, warm) {
    let hovered, timer;
    function check(button) {
      if (!document.hidden && !navigator.connection?.saveData && !button.disabled &&
          !button.closest('[hidden], [inert], [aria-disabled="true"]') && button.getClientRects().length)
        warm(button);
    }
    function focus(event) {
      const button = event.target;
      if (button.matches?.(selector) && button.matches(":focus-visible")) check(button);
    }
    function clearHover() {
      if (!hovered) return;
      clearTimeout(timer);
      hovered.removeEventListener("pointermove", moved);
      hovered.removeEventListener("pointerleave", clearHover);
      hovered = null;
    }
    function moved() {
      const button = hovered;
      timer = setTimeout(() => {
        clearHover();
        if (button.matches(":hover")) check(button);
      }, 120);
    }
    function over(event) {
      if (!(event.pointerType === "mouse" || event.pointerType === "pen") || event.buttons) return;
      const button = event.target.closest?.(selector);
      if (!button || button.contains(event.relatedTarget)) return;
      clearHover();
      hovered = button;
      // A menu can appear under a stationary pointer.
      button.addEventListener("pointermove", moved, { once: true });
      button.addEventListener("pointerleave", clearHover, { once: true });
    }
    window.addEventListener("focusin", focus);
    window.addEventListener("pointerover", over);
    return () => {
      clearHover();
      window.removeEventListener("focusin", focus);
      window.removeEventListener("pointerover", over);
    };
  }
  const stopPreferenceIntent = watchControlIntent(preferenceButtons, () => { loadPreferencesEditor().catch(() => {}); });
  function loadPreferencesEditor() {
    stopPreferenceIntent();
    if (!preferenceLoad) {
      const read = preferenceRetries ? import(`/preferences.js?retry=${preferenceRetries}`) : import("/preferences.js");
      preferenceLoad = read.catch(error => {
        preferenceLoad = null;
        preferenceRetries++;
        throw error;
      });
    }
    return preferenceLoad;
  }
  function preferencesLoading() {
    const node = document.getElementById("dialog");
    if (!node) return;
    const message = document.createElement("p");
    message.id = "preferences-loading";
    message.setAttribute("role", "status");
    message.textContent = "Loading preferences…";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "secondary";
    cancel.textContent = "Cancel";
    cancel.onclick = () => node.close();
    document.getElementById("dialog-title").textContent = "Preferences";
    document.getElementById("dialog-body").replaceChildren(message);
    document.getElementById("dialog-actions").replaceChildren(cancel);
    if (!node.open) node.showModal();
    cancel.focus({ preventScroll: true });
    return message;
  }
  function openEarlyPreferences(event) {
    if (!event.target.closest?.("#preferences")) return;
    earlyPreferences = preferencesLoading();
    if (earlyPreferences) loadPreferencesEditor().catch(() => {});
  }
  window.addEventListener("click", openEarlyPreferences);
  const sessionIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  function route() {
    const params = new URLSearchParams(location.search);
    const view = params.get("view");
    const sessionWindow = ["session", "file", "diff"].includes(view);
    const thread = params.get("thread");
    const singleThreadId = sessionWindow && sessionIdPattern.test(thread ?? "") ? thread.toLowerCase() : null;
    return { params, view, sessionWindow, singleThreadId, sessionIdPattern, thread };
  }
  const initialRoute = route();
  window.addEventListener("keydown", event => {
    if (event.key !== "/" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.ctrlKey || event.metaKey || event.altKey || initialRoute.sessionWindow ||
        event.target.closest?.("input, textarea, select, [contenteditable=true], dialog") ||
        document.querySelector("dialog[open]") || !document.getElementById("catalog")?.offsetWidth) return;
    const search = document.getElementById("query");
    if (search) {
      event.preventDefault();
      search.focus();
    }
  });
  const { params, view, thread } = initialRoute;
  const fileWindowStyles = view === "file" && new Promise(resolve => {
    const watch = new AbortController();
    const settled = event => {
      if (event.target.id !== "file-window-style") return;
      watch.abort();
      resolve(event.type === "load");
    };
    for (const type of ["load", "error"])
      document.addEventListener(type, settled, { capture: true, signal: watch.signal });
  });
  const fragmentToken = () => new URLSearchParams(location.hash.slice(1)).get("token");
  function readToken(fragment) {
    if (fragment !== null) return fragment;
    try {
      return sessionStorage.getItem("codex-web-token");
    } catch {
      return null;
    }
  }
  function rememberToken(fragment) {
    if (fragment !== null) {
      try { sessionStorage.setItem("codex-web-token", fragment); } catch {}
      history.replaceState(history.state, "", location.pathname + location.search);
    }
  }
  function canConnect(token) {
    const { view, sessionWindow, singleThreadId } = location.search === initialSearch ? initialRoute : route();
    return (!sessionWindow || view === "file" || singleThreadId !== null) && /^[a-zA-Z0-9_-]+$/.test(token || "");
  }
  const url = new URL("/rpc", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const maxRpcBytes = 128 * 1024 * 1024;
  const catalogGzip = url.protocol === "wss:" && typeof DecompressionStream === "function";
  const startupProtocol = "codex-web-startup-v1";
  const connect = (token, route) => new WebSocket(url, [
    "codex-web", `codex-token.${token}`, "codex-rpc-chunks-v1",
    ...(route ? [startupProtocol, `codex-route.${route}`, "codex-binary-prompt-files", ...(catalogGzip ? ["codex-catalog-gzip"] : [])] : []),
  ]);

  async function inflateCatalog(result) {
    const { decodedBytes: size, webCatalogGzip: encoded } = result;
    if (typeof encoded !== "string" || !Number.isSafeInteger(size) || size < 1 || size >= maxRpcBytes || encoded.length >= size)
      throw Error("Invalid compressed catalog size.");
    const compressed = Uint8Array.fromBase64
      ? Uint8Array.fromBase64(encoded)
      : Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const stream = new Response(compressed).body.pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader(), bytes = new Uint8Array(size);
    let offset = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > size) throw Error("Invalid expanded catalog size.");
        bytes.set(value, offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel();
    }
    if (offset !== size) throw Error("Incomplete compressed catalog.");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  function orderedCatalogSocket(peer) {
    peer.binaryType = "arraybuffer";
    const chunkSize = 64 * 1024;
    let parts = [], remaining = 0;
    peer.addEventListener("close", () => { parts = []; remaining = 0; }, { once: true });
    peer.addEventListener("message", event => {
      if (!remaining && typeof event.data === "string") return;
      event.stopImmediatePropagation();
      if (peer.readyState !== WebSocket.OPEN) return;
      try {
        const data = event.data;
        if (!(data instanceof ArrayBuffer)) throw Error();
        if (!remaining) {
          if (data.byteLength !== 4) throw Error();
          remaining = new DataView(data).getUint32(0);
          if (remaining <= chunkSize || remaining > maxRpcBytes) throw Error();
        } else {
          if (data.byteLength !== Math.min(chunkSize, remaining)) throw Error();
          parts.push(new Uint8Array(data));
          remaining -= data.byteLength;
          if (!remaining) {
            const decoder = new TextDecoder("utf-8", { fatal: true });
            const text = parts.map(part => decoder.decode(part, { stream: true })).join("") + decoder.decode();
            parts = [];
            peer.dispatchEvent(new MessageEvent("message", { data: text, origin: event.origin }));
          }
        }
      } catch {
        parts = [];
        remaining = 0;
        peer.close(4000, "Invalid chunked message");
      }
    });
    if (!catalogGzip) return peer;
    // Preserve socket order across asynchronous inflation and the boot-to-app handoff.
    let tail, queuedBytes = 0;
    const delivered = new WeakSet();
    peer.addEventListener("message", event => {
      if (delivered.has(event)) return;
      const text = event.data;
      const packed = typeof text === "string" && /"result":\{"(?:decodedBytes|webCatalogGzip)":/.test(text.slice(0, 256));
      if (!packed && !tail) return;
      event.stopImmediatePropagation();
      queuedBytes += text.length;
      if (queuedBytes > maxRpcBytes) return peer.close();
      const deliver = async () => {
        if (peer.readyState !== WebSocket.OPEN) return;
        let data = text, catalogMessage;
        if (packed) {
          const message = JSON.parse(text);
          if (message.id != null && !message.method && message.result?.webCatalogGzip) {
            const { result, ...envelope } = message;
            const header = JSON.stringify(envelope).slice(0, -1) + ',"result":';
            if (result.decodedBytes + new TextEncoder().encode(header).length + 1 > maxRpcBytes) throw Error("Catalog reply too large.");
            const page = await inflateCatalog(result);
            message.result = JSON.parse(page);
            catalogMessage = message;
            data = header + page + "}";
          }
        }
        if (peer.readyState !== WebSocket.OPEN) return;
        const next = new MessageEvent("message", { data, origin: event.origin });
        if (catalogMessage) next.catalogMessage = catalogMessage;
        delivered.add(next);
        peer.dispatchEvent(next);
      };
      const pending = tail = (tail ?? Promise.resolve()).then(deliver).catch(() => peer.close());
      pending.then(() => {
        queuedBytes -= text.length;
        if (tail === pending) tail = undefined;
      });
    });
    return peer;
  }

  function readReceipt(value) {
    const position = value?.firstUnread;
    if (
      typeof value?.revision === "string" &&
      value.revision &&
      (position === null ||
        position?.type === "threadStart" ||
        (position?.type === "turn" &&
          typeof position.turnId === "string" &&
          position.turnId))
    )
      return value;
  }
  function knownStatus(status) {
    return ["notLoaded", "idle", "systemError"].includes(status?.type) ||
      (status?.type === "active" && Array.isArray(status.activeFlags));
  }
  function reportedStatus(status, approval, input, working) {
    const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : null;
    if (approval || flags?.includes("waitingOnApproval")) return ["approval", "Approval"];
    if (input || flags?.includes("waitingOnUserInput")) return ["input", "Needs input"];
    if (working || status?.type === "active") return ["working", working || "Working"];
    switch (status?.type) {
      case "idle": return ["idle", "Idle"];
      case "notLoaded": return ["saved", "Saved"];
      case "systemError": return ["error", "Error"];
      default: return ["unknown", "Unknown"];
    }
  }
  function catalogNeedsInput(thread) {
    return thread?.canAcceptDirectInput !== false && thread?.hasPendingAsyncQuestion;
  }
  const handshake = {
    readReceipt,
    id: "web-boot-init",
    openingId: "web-boot-opening",
    resumeId: "web-boot-resume",
    locateId: "web-boot-locate",
    turnPageId: "web-boot-turn",
    applyCatalogStatus({ method, id, params }, replayed = false) {
      if (method !== "thread/status/changed" || id !== undefined ||
          typeof params?.threadId !== "string" || !sessionIdPattern.test(params.threadId) || !knownStatus(params.status)) return false;
      if (!replayed) {
        if (pending || catalogPeer) (openingStatuses ??= new Map()).set(params.threadId, params.status);
        const entry = openingCatalogRows?.get(params.threadId);
        if (entry) paintOpeningStatus(entry, params.status);
        for (const [parent, chats] of earlySides) {
          const index = chats.findIndex(chat => chat.id === params.threadId);
          if (index < 0) continue;
          const chat = chats[index], active = params.status.type === "active", idle = params.status.type === "idle";
          if (chat.active !== active || (chat.idle === true) !== idle) {
            const updatedAt = active !== chat.active ? Math.max(chat.updatedAt, Math.floor(Date.now() / 1000)) : chat.updatedAt;
            earlySides.set(parent, rankedSides(chats.with(index, { ...chat, active, idle, updatedAt })));
          }
          break;
        }
        if ((recentRows || pinnedRows) && refreshCatalog) queueCatalogRefresh();
      }
      return true;
    },
    catalogNotice({ method, id, params }) {
      if (typeof method !== "string") return method != null;
      if (method === "thread/readState/changed" && id === undefined &&
          typeof params?.threadId === "string" && sessionIdPattern.test(params.threadId) && readReceipt(params.readState))
        return false;
      return method.startsWith("account/") || method.startsWith("thread/") || method.startsWith("turn/");
    },
    params: {
      ...(catalogGzip && { webCatalogGzip: true }),
      clientInfo: { name: "codex_agents_web", version: "1" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true },
      webCatalogMessageExcerpts: true,
      webCatalogItemPage: true,
      webItemTypes: true,
      webUserSearchEdits: true,
      webRingingTerminalViews: true,
      webArchiveOccurrences: true,
      webCatalogOccurrenceSearch: true,
      webArchivePreview: true,
      webTurnLocation: true,
      webSideLinkOpen: true,
      webSideOpeningReply: true,
      webSideResume: true,
      webQueuePreview: true,
      webModelSummary: true,
      webBinaryPromptFiles: true,
      webSavedOpening: true,
      webDaemonDrain: true,
      webModelLaunchDefaults: true,
      webIdleRestart: true,
    },
    get showingCatalog() { return Boolean(catalogPeer); },
    clearCatalog,
    clearRecentSides,
    takeFrames(peer) {
      if (peer !== pending) return;
      if (createVisit?.peer === peer) createVisit.adopted = true;
      const saved = frames && { frames, opening, catalog: recheckCatalog ? null : catalog, boundedCatalog, resume, locating, turnCursor, sideLink };
      if (saved && !recheckCatalog && sameVisit()) saved.recentSides = earlySideReads;
      if (catalog && openingCatalogRows && sameVisit()) {
        catalogPeer = peer;
        syncOpeningSelection?.();
      }
      // The application takes over the verified preview on its first render.
      stopBuffering(previewShown && sameVisit());
      return saved;
    },
    startupProtocol,
    catalogPages,
  };
  const initialToken = readToken(fragmentToken());
  let pending, frames, opening, catalog, resume, receivedResume = false, canResume = false, canOpenAndResume = false, frameSize = 0;
  const ordinaryCatalog = [...params.keys()].every(key => key === "open");
  const parentLink = (view === null || view === "session") &&
    !params.has("linked") && !params.has("diff") && !params.has("file") &&
    params.getAll("thread").length === 1 && sessionIdPattern.test(thread ?? "") && thread.toLowerCase();
  let direct = !params.has("side") && parentLink;
  const child = params.get("side");
  const sideRoute = parentLink && params.getAll("side").length === 1 && params.getAll("view").length <= 1 &&
    sessionIdPattern.test(child ?? "") && child.toLowerCase() !== parentLink;
  let sideLink, sideOpeningReply = false;
  const initialSearch = location.search;
  let openingSearch = initialSearch;
  const wantsPreview = !params.has("focusTurn");
  const turn = params.get("focusTurn");
  const linkedTurn = direct && params.getAll("view").length <= 1 && params.getAll("focusTurn").length === 1 &&
    turn?.trim() && /^[^\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]{1,512}$/u.test(turn) ? turn : null;
  let canLocate = false, confirmed = false, locating, canReadTurn = false, turnCursor;
  let previewEvents, refreshCatalog, previewShown = false, openingTitle;
  function catalogPages() {
    const sectionId = document.querySelector('meta[name="codex-pinned-section"]').content;
    const scope = { sourceKinds: ["interactive", "exec", "appServer", "subAgent"],
      cursor: null, modelProviders: [], currentAccountOnly: true, useStateDbOnly: true };
    return [
      { ...scope, limit: 26, sortKey: "recency_at", sortDirection: "desc" },
      { ...scope, limit: 100, sortKey: "section_position", sortDirection: "asc", sectionId },
    ].map((params, i) => ({ id: "web-boot-catalog-" + i, method: "thread/list", params }));
  }
  let createVisit, openingCreate;
  function newSessionForm() {
    const parts = document.getElementById("create-session-form").content.cloneNode(true);
    const [body, cancel, submit] = parts.children;
    cancel.onclick = () => document.getElementById("dialog").close();
    return { body, field: body.querySelector("input"), cancel, submit };
  }
  function releaseOpeningCreate(adopt = false) {
    if (!openingCreate) return;
    const { form, watch } = openingCreate;
    openingCreate = undefined;
    watch.abort();
    if (adopt) return form;
    const modal = document.getElementById("dialog");
    if (form.body.isConnected && modal.open) modal.close();
  }
  function stopCreateOffer() {
    createVisit = undefined;
    const button = document.getElementById("new-session");
    if (button?.onclick === openEarlyCreate) {
      button.onclick = null;
      button.disabled = true;
    }
    releaseOpeningCreate();
  }
  function openEarlyCreate() {
    const visit = createVisit, modal = document.getElementById("dialog");
    const sameCatalog = () => location.search === initialSearch && sameVisit();
    if (!visit || visit.peer.readyState >= WebSocket.CLOSING || !sameCatalog() || modal.open) return;
    releaseOpeningCreate();
    const form = newSessionForm(), watch = new AbortController();
    const current = () => createVisit === visit && form.body.isConnected && modal.open &&
      visit.peer.readyState < WebSocket.CLOSING && sameCatalog();
    openingCreate = { form, watch, current };
    const options = { signal: watch.signal };
    form.field.addEventListener("input", () => { form.edited = true; }, { ...options, once: true });
    modal.addEventListener("close", () => { if (!modal.open) releaseOpeningCreate(); }, options);
    const check = () => { if (!sameCatalog()) stopCreateOffer(); };
    window.navigation?.addEventListener("currententrychange", check, options);
    for (const event of ["popstate", "hashchange", "storage"]) window.addEventListener(event, check, options);
    document.getElementById("dialog-title").textContent = "New session";
    document.getElementById("dialog-body").replaceChildren(form.body);
    document.getElementById("dialog-actions").replaceChildren(form.cancel, form.submit);
    document.getElementById("dialog-form").onsubmit = event => event.preventDefault();
    modal.showModal();
    form.field.focus({ preventScroll: true });
  }
  function offerNewSession(peer) {
    if (!ordinaryCatalog || !sameVisit()) return;
    const visit = createVisit = { peer };
    const enable = () => {
      const button = document.getElementById("new-session");
      if (button && createVisit === visit && sameVisit() && location.search === initialSearch) {
        button.onclick = openEarlyCreate;
        button.disabled = false;
      }
    };
    if (document.getElementById("new-session")) enable();
    else document.addEventListener("readystatechange", enable, { once: true });
    peer.addEventListener("close", () => { if (createVisit === visit) stopCreateOffer(); }, { once: true });
  }
  function sameVisit() {
    return location.search === openingSearch && readToken(fragmentToken()) === initialToken;
  }
  function paintOpeningHeading() {
    document.getElementById("conversation-title").textContent = (previewShown && confirmed && openingTitle) || "Conversation";
  }
  function hidePreview() {
    if (!previewShown) return;
    const preview = document.getElementById("opening-message");
    preview.textContent = "";
    preview.hidden = true;
    document.getElementById("conversation-empty").hidden = true;
    document.getElementById("conversation").hidden = true;
    document.getElementById("workspace").classList.remove("reading");
    previewShown = false;
    paintOpeningHeading();
  }
  function clearPreview() {
    hidePreview();
    previewEvents?.abort();
    previewEvents = refreshCatalog = composingQuery = undefined;
  }
  function watchOpening(readyId, show, hide) {
    previewEvents = new AbortController();
    const { signal } = previewEvents;
    function update() {
      if (!sameVisit() || (pending ?? catalogPeer)?.readyState !== WebSocket.OPEN) return discard();
      if (document.hidden) hide();
      else if (pending || catalogPeer) show();
    }
    if (document.readyState === "loading" && !document.getElementById(readyId)) {
      const observer = new MutationObserver(() => {
        if (document.getElementById(readyId)) {
          observer.disconnect();
          update();
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    }
    document.addEventListener("visibilitychange", update, { signal });
    window.navigation.addEventListener("currententrychange", update, { signal });
    window.addEventListener("storage", update, { signal });
    pending.addEventListener("close", discard, { signal });
    update();
    return update;
  }
  function watchPreview(message, side = false) {
    watchOpening("opening-message", () => {
      if (previewShown) return;
      const preview = document.getElementById("opening-message");
      if (!preview) return;
      const label = document.getElementById("conversation-empty");
      label.textContent = (message ? "Latest saved reply · " : "") +
        (side ? "Opening side conversation…" : "Opening conversation…");
      label.hidden = false;
      preview.textContent = message;
      preview.hidden = !message;
      document.getElementById("workspace").classList.add("reading");
      document.getElementById("conversation").hidden = false;
      previewShown = true;
      paintOpeningHeading();
    }, hidePreview);
  }
  function openSavedSession(resumeHere, started = false) {
    opening = direct;
    if (resumeHere) {
      if (!sameVisit()) return discard();
      resume = direct;
      if (window.navigation) watchPreview("");
    }
    if (started) return;
    pending.send(JSON.stringify({ id: handshake.openingId, method: "web/session/opening",
      params: { threadId: direct, preview: wantsPreview, ...(resumeHere && { resumeId: handshake.resumeId }) } }));
  }
  let recentRows, pinnedRows, pinOrderComplete = false, catalogFocus, titleGraphemes, catalogFrame, openingQuery;
  let composingQuery;
  function queueCatalogRefresh() {
    if (catalogFrame) return;
    catalogFrame = requestAnimationFrame(() => {
      catalogFrame = 0;
      if ((catalog || catalogPeer) && !direct) refreshCatalog?.();
    });
  }
  let pendingCatalogPages, boundedCatalog = false;
  let rowPress, openCatalogRow, syncOpeningSelection;
  function clearRowPress() {
    rowPress?.abort();
    rowPress = null;
  }
  function pressRow(event, button) {
    const keyboard = event.type === "keydown";
    if (keyboard && event.key !== " ") return;
    if (keyboard && event.repeat) {
      if (rowPress) event.preventDefault();
      return;
    }
    clearRowPress();
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        (!keyboard && (!event.isPrimary || event.button !== 0))) return;
    const press = rowPress = new AbortController();
    const options = { capture: true, signal: press.signal };
    const rect = !keyboard && button.getBoundingClientRect(), pointer = event.pointerId, catalogSocket = pending ?? catalogPeer;
    const id = button.dataset.threadId;
    const cancel = () => { if (rowPress === press) clearRowPress(); };
    document.addEventListener("pointerdown", cancel, options);
    document.addEventListener("pointercancel", cancel, options);
    document.addEventListener("visibilitychange", cancel, options);
    document.addEventListener(keyboard ? "wheel" : "scroll", cancel, options);
    document.addEventListener("input", cancel, options);
    window.navigation?.addEventListener("currententrychange", () => { if (!sameVisit()) cancel(); }, options);
    window.addEventListener("blur", cancel, { signal: press.signal });
    catalogSocket.addEventListener("close", cancel, options);
    if (keyboard) {
      event.preventDefault();
      document.addEventListener("keydown", next => { if (!next.repeat || next.key !== " ") cancel(); }, options);
    }
    const finish = up => {
      if (keyboard ? up.key !== " " : up.pointerId !== pointer) return;
      cancel();
      if (up.metaKey || up.ctrlKey || up.shiftKey || up.altKey || document.hidden || !sameVisit() ||
          catalogSocket.readyState !== WebSocket.OPEN) return;
      if (keyboard) {
        if (up.target.dataset?.threadId !== id || !up.target.matches("#session-list .session-row")) return;
        up.preventDefault();
      } else if (up.button !== 0 || !document.getElementById("session-list").contains(up.target) ||
          up.clientX < rect.left || up.clientX >= rect.right || up.clientY < rect.top || up.clientY >= rect.bottom ||
          (button.closest("[data-boot-rows]") &&
           button.contains(up.pointerType === "touch" ? document.elementFromPoint(up.clientX, up.clientY) : up.target)))
        return;
      const early = (catalog || catalogPeer) && document.querySelector(`#session-list[data-boot-rows] [data-thread-id="${CSS.escape(id)}"]`);
      if (!keyboard) {
        // A release across the handoff can also deliver a native click.
        const follow = new AbortController();
        const options = { capture: true, signal: follow.signal };
        window.addEventListener("pointerdown", () => follow.abort(), options);
        window.addEventListener("pagehide", () => follow.abort(), options);
        window.addEventListener("click", click => {
          if (!click.isTrusted || !click.detail) return;
          follow.abort();
          click.preventDefault();
          click.stopImmediatePropagation();
        }, options);
      }
      if (early) early.click();
      else openCatalogRow?.(id);
    };
    document.addEventListener(keyboard ? "keyup" : "pointerup", finish, options);
  }
  const catalogLabelLength = 240;
  const fileReferencePrefix = "Attached file ";
  const quotedFilePath = /"(?:[^"\\]|\\.)*"/y;
  function promptFileReference(text) {
    if (typeof text !== "string" || !text.startsWith(fileReferencePrefix + '"') || !text.endsWith('"')) return null;
    try {
      const path = JSON.parse(text.slice(fileReferencePrefix.length));
      if (typeof path !== "string" || !/^(?:\/|[a-z]:[/\\]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path)) return null;
      const stored = path.startsWith("/")
        ? /\/attachments\/prompt-[0-9a-f]{64}\/([^/\\\p{Cc}]+)$/u.exec(path)
        : /[/\\]attachments[/\\]prompt-[0-9a-f]{64}[/\\]([^/\\\p{Cc}]+)$/u.exec(path);
      const name = stored?.[1];
      if (name?.trim() && name !== "." && name !== ".." && name.length <= 255 &&
          (name.length * 3 <= 255 || new TextEncoder().encode(name).length <= 255))
        return { path, name };
    } catch {}
    return null;
  }
  function promptPreviewLabel(text) {
    if (!text.startsWith(fileReferencePrefix + '"')) return text;
    const names = [];
    let start = 0;
    while (text.startsWith(fileReferencePrefix + '"', start)) {
      quotedFilePath.lastIndex = start + fileReferencePrefix.length;
      if (!quotedFilePath.test(text)) return text;
      const end = quotedFilePath.lastIndex;
      const file = promptFileReference(text.slice(start, end));
      if (!file) return text;
      names.push(file.name);
      start = end;
    }
    return start === text.length ? names.join(", ") : text;
  }
  function labelPrefix(text, limit) {
    if (text.length <= limit) return text;
    let end = limit;
    const head = text.slice(0, end + 2);
    if (/[^\x20-\x7e]/u.test(head.slice(end - 1, end + 1))) {
      if (typeof Intl.Segmenter === "function") {
        titleGraphemes ??= new Intl.Segmenter();
        end = titleGraphemes.segment(head).containing(end).index;
      } else {
        // Keep common combining sequences, joined emoji and flag pairs together.
        const clusters = /\r\n|\p{Regional_Indicator}{2}|[\s\S](?:[\p{Mark}\p{Grapheme_Extend}\p{Emoji_Modifier}]|\u200d[\s\S])*/gu;
        end = 0;
        for (const cluster of head.matchAll(clusters)) {
          const next = cluster.index + cluster[0].length;
          if (next > limit) break;
          end = next;
        }
      }
    }
    return head.slice(0, end);
  }
  function catalogLabel(text) {
    return text.length <= catalogLabelLength ? text : labelPrefix(text, catalogLabelLength - 1).trimEnd() + "…";
  }
  function excerptBounds(source, start, end) {
    const { text } = source;
    const touchesCluster = (offset) =>
      offset > 0 &&
      offset < text.length &&
      /[^\x20-\x7E]/.test(text.slice(offset - 1, offset + 1));
    if (touchesCluster(start) || touchesCluster(end)) {
      if (typeof Intl.Segmenter !== "function") {
        while (touchesCluster(start)) start--;
        while (touchesCluster(end)) end++;
      } else {
        titleGraphemes ??= new Intl.Segmenter();
        const clusters = source.clusters ??= titleGraphemes.segment(text);
        if (start) start = clusters.containing(start).index;
        if (end < text.length) {
          const last = clusters.containing(end - 1);
          end = last.index + last.segment.length;
        }
      }
    }
    return [start, end];
  }

  function recordedGitBranch(gitInfo) {
    const branch = gitInfo?.branch;
    if (typeof branch === "string" && branch.trim() && branch !== "HEAD") return branch;
  }
  function openingMatchParts(text, match, excerpt = true) {
    const found = match && match.exec(text);
    if (!found) return null;
    const index = found.index, after = index + found[0].length;
    return matchSlice(text, index, after, excerpt ? Math.max(0, index - 6) : 0,
      excerpt ? Math.min(text.length, after + 120) : text.length).parts;
  }
  function matchSlice(text, index, after, start, end) {
    [start, end] = excerptBounds({ text }, start, end);
    return { start, parts: [(start ? "…" : "") + text.slice(start, index),
      text.slice(index, after), text.slice(after, end)] };
  }
  function renderCatalogMatch(parent, text, parts) {
    if (!parts) {
      if (parent.firstElementChild || parent.textContent !== text) parent.textContent = text;
      return false;
    }
    const mark = parent.firstElementChild;
    if (mark?.tagName === "MARK" && parent.childNodes.length === 3 &&
        parent.firstChild.nodeType === Node.TEXT_NODE && parent.lastChild.nodeType === Node.TEXT_NODE) {
      if (parent.firstChild.data !== parts[0]) parent.firstChild.data = parts[0];
      if (mark.textContent !== parts[1]) mark.textContent = parts[1];
      if (parent.lastChild.data !== parts[2]) parent.lastChild.data = parts[2];
    } else {
      parent.replaceChildren();
      appendSearchMatch(parent, parts);
    }
    return true;
  }
  function appendSearchMatch(node, [before, match, after]) {
    const mark = document.createElement("mark");
    mark.textContent = match;
    node.append(before, mark, after);
  }
  function setCatalogTitleHover(entry, label) {
    const target = label ?? entry.hoveredTitle;
    entry.hoveredTitle = label;
    const search = entry.catalogSearch ?? entry.openingTitle;
    if (target && search && search.fullTitle !== search.title)
      target.title = label ? search.fullTitle : search.title;
  }
  function catalogTitlePointer(event) {
    if (event.pointerType === "touch") return;
    const label = event.target.closest(".row-title");
    if (!label || label.contains(event.relatedTarget)) return;
    setCatalogTitleHover(label.closest(".session-entry"), event.type === "pointerover" ? label : null);
  }
  function watchCatalogTitles(list) {
    list.addEventListener("pointerover", catalogTitlePointer);
    list.addEventListener("pointerout", catalogTitlePointer);
  }
  let openingCatalogRows, openingStatuses, catalogPeer, recheckCatalog = false;
  let earlySideLinks = false, earlySideRead, earlySideReads = [], earlySideSerial = 0;
  const earlySideOwners = new Set(), earlySides = new Map();
  function readOpeningSides(owners) {
    if (!earlySideLinks || !pending || !catalog || direct || sideLink || earlySideRead) return;
    const threadIds = [...owners].filter(id => !earlySideOwners.has(id));
    if (!threadIds.length) return;
    for (const id of threadIds) earlySideOwners.add(id);
    const read = { id: "web-boot-sides-" + ++earlySideSerial, method: "web/sideConversation/recent", params: { threadIds } };
    earlySideReads.push(read);
    earlySideRead = read;
    pending.send(JSON.stringify(read));
  }
  function receiveOpeningSides(msg) {
    if (!earlySideRead || msg.id !== earlySideRead.id || msg.method !== undefined) return;
    const current = earlySideReads.includes(earlySideRead);
    const owners = new Set(earlySideRead.params.threadIds);
    earlySideRead = undefined;
    if (!catalog || direct || sideLink) return;
    if (!current) return refreshCatalog?.();
    if (!Array.isArray(msg.result?.chats)) {
      if (msg.error?.code === -32601) earlySideLinks = false;
      return;
    }
    const seen = new Set();
    for (const chat of sidePageChats(msg.result)) {
      if (!chat || !owners.has(chat.parentId) || typeof chat.id !== "string" || !sessionIdPattern.test(chat.id) ||
          chat.id !== chat.id.toLowerCase() || chat.id === chat.parentId || seen.has(chat.id) || chat.storage !== "attached" ||
          typeof chat.active !== "boolean" || !Number.isSafeInteger(chat.updatedAt) || Math.abs(chat.updatedAt) > 8640000000000 ||
          (chat.name != null && typeof chat.name !== "string") ||
          typeof chat.preview !== "string") continue;
      seen.add(chat.id);
      const latest = openingStatuses?.get(chat.id);
      if (!earlySides.has(chat.parentId)) earlySides.set(chat.parentId, []);
      earlySides.get(chat.parentId).push(latest ? { ...chat, active: latest.type === "active", idle: latest.type === "idle" } : chat);
    }
    for (const id of owners) {
      const chats = earlySides.get(id);
      if (chats) earlySides.set(id, rankedSides(chats));
    }
    refreshCatalog?.();
  }
  function rankedSides(chats) {
    const cutoff = Math.floor(Date.now() / 1000) - 86400;
    return chats.filter(chat => chat.active || chat.idle === true || chat.updatedAt >= cutoff)
      .sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
      .filter((chat, i) => chat.active || chat.idle === true || i < 3);
  }
  const sideGroups = new WeakMap();
  function catalogSides(chats, filter) {
    if (!chats?.length) return;
    const cutoff = Math.floor(Date.now() / 1000) - 86400;
    let group = sideGroups.get(chats);
    if (!group || group.expires < cutoff) {
      const recent = [], working = [], idle = [];
      let expires = Infinity;
      for (const chat of chats) {
        if (chat.active) working.push(chat);
        else if (chat.idle === true) idle.push(chat);
        if (chat.active || (recent.length < 3 && chat.updatedAt >= cutoff)) {
          recent.push(chat);
          if (!chat.active) expires = Math.min(expires, chat.updatedAt);
        }
      }
      group = { recent, working, idle, expires };
      sideGroups.set(chats, group);
    }
    return filter === "working" ? group.working : filter === "idle" ? group.idle : group.recent;
  }
  function sidePageChats(result) {
    return Array.isArray(result.idleChats) ? result.chats.concat(result.idleChats.filter(chat => chat?.idle === true && chat.active === false)) : result.chats;
  }
  function clearOpeningSides() {
    earlySideLinks = false;
    earlySideRead = undefined;
    earlySideReads = [];
    earlySideOwners.clear();
    earlySides.clear();
  }
  function invalidateOpeningSides(parent) {
    if (!earlySideOwners.has(parent)) return;
    earlySideReads = earlySideReads.filter(read => {
      if (!read.params.threadIds.includes(parent)) return true;
      for (const id of read.params.threadIds) {
        earlySideOwners.delete(id);
        earlySides.delete(id);
      }
      return false;
    });
    queueCatalogRefresh();
  }
  function openSideLink(parent, child, newTab = false) {
    if (!catalogSides(earlySides.get(parent), openingFilter)?.some(chat => chat.id === child) || document.hidden ||
        !sameVisit() || (pending ?? catalogPeer)?.readyState !== WebSocket.OPEN) return;
    if (newTab) return openCatalogTab(parent, child);
    if (catalogPeer) return openCatalogRow?.(parent, true, undefined, child);
    if (!catalog || sideLink) return;
    hideCatalog();
    clearPreview();
    catalog = null;
    const url = new URL(location.href);
    rememberToken(fragmentToken());
    url.searchParams.set("thread", parent);
    url.searchParams.set("side", child);
    openingSearch = url.search;
    history.pushState({}, "", url);
    sideLink = { id: "web-boot-side", method: "web/catalog/linkedSide",
      params: { threadId: parent, sideThreadId: child, forOpen: true, ...(sideOpeningReply && { preview: true }) } };
    pending.send(JSON.stringify(sideLink));
  }
  function openCatalogTab(parent, child) {
    const url = new URL(location.href);
    url.search = new URLSearchParams({ thread: parent, ...(child && { side: child }), view: "session" });
    url.hash = url.protocol === "http:" && initialToken ? new URLSearchParams({ token: initialToken }) : "";
    window.open(url.href, "_blank", "noopener,noreferrer");
  }
  function paintSideBadge(badge, chat) {
    const status = chat?.active === true ? "working" : chat?.idle === true ? "idle" : null;
    badge.hidden = !status;
    if (status && badge.dataset.status !== status) {
      badge.dataset.status = status;
      badge.textContent = status === "working" ? "Active" : "Idle";
    }
  }
  function paintOpeningSides(entry, parent, chats, match) {
    if (!chats?.length) {
      entry.openingSides?.remove();
      entry.openingSides = undefined;
      return;
    }
    const list = entry.openingSides ??= document.createElement("ul");
    if (!list.parentNode) {
      list.className = "catalog-side-chats";
      list.setAttribute("aria-label", "Recent side chats for " + entry.openingTitle.fullTitle);
      entry.append(list);
    }
    paintSideLinks(list, parent, earlySides.get(parent), chats, match, openSideLink);
  }
  function paintSideLinks(list, parent, siblings, chats, match, activate) {
    const previous = new Map(Array.from(list.children, li => [li.firstElementChild.dataset.sideId, li]));
    let next = list.firstElementChild;
    for (const chat of chats) {
      const found = previous.get(chat.id);
      const li = found ?? document.getElementById("opening-catalog-side").content.firstElementChild.cloneNode(true);
      const button = li.firstElementChild;
      const label = recentSideTitle(chat, siblings);
      if (button.title !== label || button.openingMatch !== match) {
        button.title = label;
        button.openingMatch = match;
        renderCatalogMatch(button.querySelector("bdi"), label, openingMatchParts(label, match, label.length > catalogLabelLength));
      }
      paintSideBadge(button.lastElementChild, chat);
      if (!found) {
        button.dataset.sideId = chat.id;
        const open = event => {
          if (event.defaultPrevented || !button.isConnected || button.closest("[hidden], [inert]")) return;
          event.preventDefault();
          activate(parent, chat.id, event.button === 1 || event.ctrlKey || event.metaKey);
        };
        button.onclick = open;
        button.onauxclick = event => { if (event.button === 1) open(event); };
        button.onkeydown = event => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing &&
              event.keyCode !== 229 && !event.repeat && !event.altKey && !event.shiftKey) open(event);
        };
      }
      previous.delete(chat.id);
      if (li === next) next = next.nextElementSibling;
      else if (found && list.moveBefore) list.moveBefore(li, next);
      else list.insertBefore(li, next);
    }
    for (const li of previous.values()) li.remove();
  }
  function paintPreviewSides(parent, siblings, chats, activate) {
    const region = document.getElementById("catalog-preview-sides"), list = region.lastElementChild;
    list.openSide = activate;
    if (list.parentThread === parent && list.chats === chats && list.siblings === siblings) return;
    const focused = list.contains(document.activeElement) && document.activeElement;
    if (list.parentThread !== parent) list.replaceChildren();
    list.parentThread = parent;
    list.siblings = siblings;
    list.chats = chats;
    region.hidden = !chats?.length;
    paintSideLinks(list, parent, siblings, chats ?? [], null, (id, child, tab) => list.openSide?.(id, child, tab));
    if (focused && (!focused.isConnected || document.activeElement !== focused) && region.closest("dialog").open)
      (focused.isConnected ? focused : document.getElementById("catalog-preview-close")).focus({ preventScroll: true });
  }
  function sideTitle(chat, fallback = "Side conversation") {
    return chat?.name?.trim() || promptPreviewLabel(chat?.preview?.trim() || "").split("\n", 1)[0] || fallback;
  }
  const recentSideTitles = new WeakMap(), sideChooserTitles = new WeakMap();
  function sideLabels(chats, chooser = false) {
    const cache = chooser ? sideChooserTitles : recentSideTitles;
    let labels = cache.get(chats);
    if (!labels) {
      labels = new Map();
      const names = new Set(), repeated = new Set(), tails = new Set(), shared = new Set();
      for (const chat of chats) {
        const title = sideTitle(chat, chooser ? "Side conversation" : "");
        const key = title.toLocaleLowerCase(), tail = chat.id.slice(-8);
        if (names.has(key)) repeated.add(key);
        if (tails.has(tail)) shared.add(tail);
        names.add(key);
        tails.add(tail);
        labels.set(chat.id, { title, key, tail });
      }
      for (const [id, label] of labels) {
        if (!label.title || repeated.has(label.key))
          label.identity = shared.has(label.tail) ? id : label.tail;
      }
      cache.set(chats, labels);
    }
    return labels;
  }
  function recentSideTitle(chat, siblings) {
    const { title, identity } = sideLabels(siblings).get(chat.id);
    return identity ? `${title || "Side chat"} · ${identity}` : title;
  }
  const emptyOpeningCounts = { all: 0, working: 0, attention: 0, idle: 0, saved: 0 };
  let openingFilter = "all", openingFilterBar, adoptedFilter;
  function updateOpeningActivity(counts) {
    for (const button of document.querySelectorAll("#session-activity [data-scope]")) {
      if (counts) {
        const count = button.querySelector(".count"), value = String(counts[button.dataset.scope] ?? "…");
        if (count.textContent !== value) count.textContent = value;
      }
      button.disabled = Boolean(openingFilterBar && !adoptedFilter);
    }
  }
  function clearOpeningCounts(reset = true) {
    if (!openingFilterBar) return;
    if (reset) {
      updateOpeningFilters(emptyOpeningCounts, "all");
    }
    openingFilterBar.removeAttribute("aria-describedby");
    delete openingFilterBar.dataset.openingCounts;
    openingFilterBar = undefined;
    updateOpeningActivity();
  }
  function updateOpeningFilters(counts, active) {
    for (const button of openingFilterBar.querySelectorAll("button[data-filter]")) {
      const key = button.dataset.filter;
      if (!Object.hasOwn(emptyOpeningCounts, key)) continue;
      const count = button.querySelector(".count"), value = String(counts[key] ?? "…");
      if (count.textContent !== value) count.textContent = value;
      const pressed = String(key === active);
      if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
    }
    updateOpeningActivity(counts);
  }
  function clearCatalog() {
    endOpeningDetails();
    if (catalogPeer) hideCatalog();
    else openingCatalogRows?.clear();
  }
  function clearRecentSides() {
    if (!earlySides.size && !earlySideRead) return;
    clearOpeningSides();
    if (catalogPeer) refreshCatalog?.();
  }
  function appendOpeningExcerpt(snippet, excerpt) {
    snippet.append(document.getElementById("opening-catalog-excerpt").content.cloneNode(true));
    snippet.querySelector(".user bdi").dataset.excerpt = excerpt;
    snippet.classList.add("opening-excerpt", "paired-preview");
  }
  function hideCatalog(restoreFocus = false) {
    endOpeningDetails();
    if (catalogPeer) {
      catalogPeer = undefined;
      releaseOpeningPages();
      clearPreview();
    }
    if (!restoreFocus) openingCatalogRows = undefined;
    clearOpeningCounts();
    const list = document.getElementById("session-list");
    if (!list?.hasAttribute("data-boot-rows")) return;
    const focused = list.contains(document.activeElement);
    catalogFocus = restoreFocus && focused ? { id: document.activeElement.dataset.threadId } : null;
    list.replaceChildren();
    list.removeAttribute("data-boot-rows");
    syncOpeningSelection?.();
    const empty = document.getElementById("list-empty");
    empty.textContent = "Loading sessions…";
    empty.hidden = false;
    if (focused) document.getElementById("catalog-title").focus({ preventScroll: true });
  }
  function paintOpeningStatus(entry, status, match = entry.openingTitle?.match) {
    const row = entry.querySelector(".session-row");
    const pill = row.lastElementChild;
    const [key, label] = reportedStatus(knownStatus(status) ? status : null, false, entry.openingNeedsInput);
    if (pill.dataset.status === key && pill.statusMatch === match) return;
    pill.dataset.status = key;
    renderCatalogMatch(pill, label, openingMatchParts(label, match, false));
    pill.statusLabel = label;
    pill.statusMatch = match;
    if (key === "approval" || key === "input") row.dataset.attention = key;
    else delete row.dataset.attention;
    if (openingDetails?.row === row) openingDetails.paint?.();
  }
  function paintPreviewPosition(index, count) {
    const position = document.getElementById("catalog-preview-position"), label = (index + 1) + " of " + count;
    if (position.textContent !== label) position.textContent = label;
    for (const [id, atEnd] of [["prev", index <= 0], ["next", index >= count - 1]]) {
      const button = document.getElementById("catalog-preview-" + id);
      if (button.getAttribute("aria-disabled") !== String(atEnd)) {
        button.setAttribute("aria-disabled", String(atEnd));
        button.tabIndex = atEnd ? -1 : 0;
      }
    }
  }
  let openingDetails, openingDetailsChanged;
  function endOpeningDetails(adopt = false, restore = false) {
    const view = openingDetails;
    if (!view) return;
    openingDetails = undefined;
    view.watch.abort();
    const panel = document.getElementById("catalog-preview");
    if (panel?.hasAttribute("data-opening")) {
      delete panel.dataset.opening;
      const excerpt = document.getElementById("catalog-preview-opening-excerpt");
      excerpt.hidden = true;
      excerpt.lastElementChild.textContent = "";
      const directory = document.getElementById("catalog-preview-directory");
      directory.disabled = false;
      if (!adopt) {
        paintPreviewSides();
        document.getElementById("catalog-preview-tab").hidden = true;
        if (panel.open) panel.close();
        for (const key of ["title", "directory", "badge", "status", "position"])
          document.getElementById("catalog-preview-" + key).replaceChildren();
        directory.parentElement.hidden = true;
      }
    }
    if (adopt) return view;
    if (restore && !document.querySelector("dialog[open]")) {
      const row = view.row.isConnected ? view.row : document.getElementById("session-entry-" + view.id)?.querySelector(".session-row");
      (view.id === view.origin && view.trigger.isConnected && view.trigger.getClientRects().length
        ? view.trigger : row)?.focus({ preventScroll: true });
    }
  }
  function showOpeningDetails(entry, trigger) {
    const peer = catalogPeer ?? pending;
    let row = entry.querySelector(".session-row");
    const current = () => !document.hidden && sameVisit() && !direct && peer?.readyState === WebSocket.OPEN &&
      openingCatalogRows?.get(row.dataset.threadId) === entry && entry.closest("#session-list[data-boot-rows]");
    if (!current() || document.querySelector("dialog[open]")) return;
    endOpeningDetails();
    const watch = new AbortController(), options = { signal: watch.signal };
    const view = openingDetails = { id: row.dataset.threadId, origin: row.dataset.threadId, row, trigger, watch };
    const dismiss = () => endOpeningDetails();
    peer.addEventListener("close", dismiss, options);
    window.addEventListener("pagehide", dismiss, options);
    function show() {
      const panel = document.getElementById("catalog-preview");
      if (!panel || !current() || document.querySelector("dialog[open]")) return dismiss();
      panel.dataset.opening = "";
      const part = key => document.getElementById("catalog-preview-" + key);
      const directory = part("directory"), excerpt = part("opening-excerpt");
      const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
      const previous = part("prev"), next = part("next");
      view.ids = Array.from(entry.parentElement.querySelectorAll(".session-row[data-thread-id]"), button => button.dataset.threadId);
      const visibleIds = () => view.ids.filter(id => openingCatalogRows?.get(id)?.isConnected);
      const openChat = (parent, child, tab) => {
        if (openingDetails !== view || view.id !== parent || !panel.open || !current() ||
            !catalogSides(earlySides.get(parent), openingFilter)?.some(chat => chat.id === child)) return;
        if (!tab) endOpeningDetails();
        openSideLink(parent, child, tab);
      };
      view.paint = () => {
        const thread = entry.openingThread;
        if (!thread) return;
        text(part("title"), entry.openingTitle.fullTitle);
        const siblings = earlySides.get(view.id);
        paintPreviewSides(view.id, siblings, catalogSides(siblings, openingFilter), openChat);
        text(directory, thread.cwd || "");
        directory.parentElement.hidden = !directory.textContent;
        const badge = row.querySelector(".pill"), host = part("badge");
        if (!badge?.dataset.status || badge.dataset.status === "unknown") host.replaceChildren();
        else if (!host.firstElementChild?.isEqualNode(badge)) host.replaceChildren(badge.cloneNode(true));
        const preview = typeof thread.preview === "string" ? promptPreviewLabel(thread.preview.trim()) : "";
        text(excerpt.lastElementChild, preview !== entry.openingTitle.fullTitle ? catalogLabel(preview) : "");
        excerpt.hidden = !excerpt.lastElementChild.textContent;
        const ids = visibleIds(), index = ids.indexOf(view.id);
        paintPreviewPosition(index, ids.length);
        panel.toggleAttribute("data-paging", ids.length > 1);
      };
      const step = direction => {
        if (openingDetails !== view || !panel.open || !current()) return;
        const ids = visibleIds(), id = ids[ids.indexOf(view.id) + direction];
        const target = openingCatalogRows.get(id);
        if (!target?.openingThread || !target.isConnected) return;
        entry = target;
        row = entry.querySelector(".session-row");
        view.row = row;
        view.id = id;
        view.pressed = null;
        view.paint();
        panel.querySelector(".catalog-preview-body").scrollTop = 0;
      };
      for (const [control, direction] of [[previous, -1], [next, 1]]) {
        control.addEventListener("click", event => {
          event.stopImmediatePropagation();
          step(direction);
        }, { ...options, capture: true });
      }
      panel.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey ||
            event.metaKey || event.shiftKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        step(event.key === "ArrowLeft" ? -1 : 1);
      }, { ...options, capture: true });
      view.paint();
      directory.disabled = true;
      const open = part("open"), tab = part("tab");
      tab.hidden = false;
      const activate = event => {
        if (event.defaultPrevented || (event.type === "auxclick" && event.button !== 1)) return;
        const selected = openingDetails === view && panel.open && (!event.detail || view.pressed === event.currentTarget);
        const active = current();
        // The list can hand off before the next frame adopts this dialog.
        if (selected && !active && !document.hidden && sameVisit() && peer.readyState === WebSocket.OPEN &&
            !document.getElementById("session-list").hasAttribute("data-boot-rows") && openingDetailsChanged?.(view)) return;
        event.stopImmediatePropagation();
        if (!selected || !active) return;
        view.pressed = null;
        if (event.type === "keydown" || event.currentTarget === tab || event.button === 1 || event.ctrlKey || event.metaKey) {
          event.preventDefault();
          openCatalogTab(view.id);
        } else {
          endOpeningDetails();
          row.click();
        }
      };
      for (const button of [open, tab]) {
        button.addEventListener("pointerdown", () => { view.pressed = button; }, options);
        button.addEventListener("pointercancel", () => { view.pressed = null; }, options);
        button.addEventListener("keydown", event => {
          if ((event.key !== "Enter" && event.key !== " ") || event.isComposing || event.keyCode === 229) return;
          if (event.repeat) event.preventDefault();
          else {
            view.pressed = button;
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) activate(event);
          }
        }, options);
        for (const type of ["click", "auxclick"]) button.addEventListener(type, activate, { ...options, capture: true });
      }
      view.selecting = () => {
        const range = window.getSelection();
        return range && !range.isCollapsed && (panel.contains(range.anchorNode) || panel.contains(range.focusNode));
      };
      document.addEventListener("selectionchange", () => {
        if (!view.selecting()) openingDetailsChanged?.();
      }, options);
      part("status").textContent = "Loading session details…";
      part("status").hidden = false;
      const close = event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        endOpeningDetails(false, true);
      };
      part("close").addEventListener("click", close, { ...options, capture: true });
      panel.addEventListener("cancel", close, { ...options, capture: true });
      panel.addEventListener("close", () => { if (!panel.open && openingDetails === view) dismiss(); }, options);
      panel.showModal();
      part("close").focus({ preventScroll: true });
    }
    if (document.readyState === "loading" && !document.getElementById("catalog-preview-next")) {
      const cancel = event => { if (!view.paint && (event.type === "pointerdown" || event.key === "Escape")) dismiss(); };
      window.addEventListener("pointerdown", cancel, options);
      window.addEventListener("keydown", cancel, options);
      document.addEventListener("readystatechange", show, { ...options, once: true });
    } else show();
    return true;
  }
  function openingRowTemplate() {
    const entry = document.getElementById("catalog-session-row").content.firstElementChild.cloneNode(true);
    const button = entry.querySelector(".session-row");
    entry.firstElementChild.append(document.getElementById("opening-preview-control").content.cloneNode(true));
    button.removeAttribute("aria-haspopup");
    button.removeAttribute("aria-controls");
    button.removeAttribute("aria-expanded");
    button.dataset.queryResult = "";
    button.querySelector(".row-time").textContent = "\u00a0";
    const status = document.createElement("span");
    status.className = "pill";
    button.append(status);
    appendOpeningExcerpt(button.querySelector(".snippet"), "");
    return entry;
  }
  let openingRow;
  function catalogEntry(list, id) {
    openingRow ??= openingRowTemplate();
    const entry = openingRow.cloneNode(true);
    const button = entry.querySelector(".session-row");
    button.dataset.threadId = id;
    const preview = entry.querySelector(".opening-row-preview");
    const title = entry.querySelector(".row-title > bdi");
    title.id = "opening-title-" + id;
    preview.setAttribute("aria-describedby", title.id);
    preview.onpointerdown = event => { if (event.button === 0) preview.focus({ preventScroll: true }); };
    preview.onclick = () => showOpeningDetails(entry, preview);
    button.setAttribute("aria-keyshortcuts", "P");
    button.onpointerdown = event => pressRow(event, button);
    button.onkeydown = event => {
      if (event.key === "p" && !event.repeat && !event.defaultPrevented && !event.isComposing &&
          event.keyCode !== 229 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
          document.activeElement === button && showOpeningDetails(entry, button)) event.preventDefault();
      else pressRow(event, button);
    };
    button.onauxclick = event => {
      if (event.button !== 1 || event.defaultPrevented || !button.isConnected ||
          button.closest("[data-boot-rows]") !== list) return;
      event.preventDefault();
      if (document.hidden || !sameVisit() || (catalogPeer ?? pending)?.readyState !== WebSocket.OPEN) return;
      openCatalogTab(id);
    };
    button.onclick = event => {
      if (!button.isConnected || button.closest("[data-boot-rows]") !== list) return;
      if (catalogPeer) {
        if (catalogPeer.readyState === WebSocket.OPEN && sameVisit() && !document.hidden) openCatalogRow?.(id, true, event);
        return;
      }
      if (!catalog || !sameVisit() || document.hidden || pending?.readyState !== WebSocket.OPEN) return discard();
      hideCatalog();
      clearPreview();
      const url = new URL(location.href);
      rememberToken(fragmentToken());
      url.searchParams.set("thread", id);
      openingSearch = url.search;
      history.pushState({}, "", url);
      if (!canResume) return discard();
      direct = id.toLowerCase();
      openingTitle = catalogLabel(entry.openingTitle.fullTitle);
      try {
        openSavedSession(canOpenAndResume);
      } catch { discard(); }
    };
    return entry;
  }
  function initialRecentRows(page) {
    const recency = row => {
      const seconds = row?.recencyAt ?? row?.updatedAt;
      return Number.isSafeInteger(seconds) && Math.abs(seconds) <= 8_640_000_000_000 ? seconds : -Infinity;
    };
    // Another page can add a higher UUID within the last whole second.
    const boundary = page.nextCursor == null ? null : recency(page.data.at(-1));
    if (boundary === -Infinity) return [];
    return page.data
      .filter(row => typeof row?.id === "string" && (boundary === null || recency(row) > boundary))
      .sort((a, b) => recency(b) - recency(a) || b.id.localeCompare(a.id));
  }
  function watchCatalog() {
    if (!window.navigation || !catalog) return;
    const type = performance.getEntriesByType("navigation")[0]?.type;
    const activation = window.navigation.activation;
    try {
      if (type === "reload") {
        // The previous document recorded an ordinary first page at the top of this entry.
        if (activation?.navigationType !== "reload" || !activation.from?.id ||
            JSON.parse(sessionStorage.getItem("codex-web-catalog-view"))?.openingEntry !== activation.from.id) return;
      } else if (type !== "navigate" || (activation?.navigationType === "replace" &&
                 sessionStorage.getItem("codex-web-catalog-view"))) return;
    } catch { if (type === "reload") return; }
    const pinnedSection = catalog[1].params.sectionId;
    const searchLabels = new WeakMap();
    function labelsFor(row) {
      let labels = searchLabels.get(row);
      if (!labels) {
        const preview = typeof row.preview === "string" ? row.preview.trim() : "";
        const prompt = promptPreviewLabel(preview);
        const title = row.name || prompt || row.agentNickname || "Untitled session";
        labels = { title, prompt, branch: recordedGitBranch(row.gitInfo), excerpt: prompt !== preview && prompt === title ? "" : catalogLabel(prompt) };
        searchLabels.set(row, labels);
      }
      return labels;
    }
    let match;
    const refresh = watchOpening("session-list", () => {
      const list = document.getElementById("session-list");
      if (!list || (list.childElementCount && !list.hasAttribute("data-boot-rows"))) return;
      if (document.getElementById("grouping").value !== "recent") return hideCatalog();
      const query = (composingQuery ?? document.getElementById("query").value).trim();
      if (openingQuery !== query) {
        openingQuery = query;
        match = query && new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
      }
      const focused = list.contains(document.activeElement) ? document.activeElement : null;
      const existing = new Map(Array.from(list.children, entry => [entry.openingKey, entry]));
      const seen = new Set(), pins = [], recent = [];
      const displayedSides = new Map();
      const contextMatches = match ? new Map() : null;
      const counts = { ...emptyOpeningCounts };
      for (const [page, group] of [[pinnedRows, pins], [recentRows, recent]]) {
        for (const row of page ?? []) {
          if (seen.size === 25) break;
          if (!row || typeof row.id !== "string" || !sessionIdPattern.test(row.id) ||
              seen.has(row.id) || row.ephemeral || row.archived || row.attachedToThreadId ||
              row.threadSource === "tui_side_chat" || row.parentThreadId || row.source?.subAgent) continue;
          // A recent row identifies a pin but does not give its section position.
          if (group === recent && !pinOrderComplete && row.section?.id === pinnedSection) continue;
          seen.add(row.id);
          const status = openingStatuses?.get(row.id) ?? row.status;
          const [key, label] = reportedStatus(knownStatus(status) ? status : null, false, catalogNeedsInput(row));
          const bucket = ["approval", "input", "error"].includes(key) ? "attention" : key;
          counts.all++;
          if (Object.hasOwn(counts, bucket)) counts[bucket]++;
          const siblings = earlySides.get(row.id);
          counts.working += catalogSides(siblings, "working")?.length ?? 0;
          counts.idle += catalogSides(siblings, "idle")?.length ?? 0;
          let chats = catalogSides(siblings, openingFilter);
          const sideContext = (openingFilter === "working" || openingFilter === "idle") && bucket !== openingFilter && chats?.length;
          if (openingFilter !== "all" && openingFilter !== bucket && !sideContext) continue;
          let rootMatch = !sideContext;
          if (match) {
            const { title, prompt, branch } = labelsFor(row);
            const sideMatches = chats?.filter(chat => match.test(recentSideTitle(chat, siblings)));
            let matchesRoot = [title, row.cwd, label, prompt].some(text => typeof text === "string" && match.test(text));
            if (!matchesRoot) {
              const context = [["Branch", branch], ["Model", row.model], ["Provider", row.modelProvider], ["ID", row.id]]
                .find(([, text]) => typeof text === "string" && match.test(text));
              if (context) contextMatches.set(row.id, context);
              matchesRoot = Boolean(context);
            }
            if (!sideMatches?.length && !matchesRoot) continue;
            rootMatch &&= matchesRoot;
            if (sideMatches?.length) chats = sideMatches;
          }
          if (chats?.length) displayedSides.set(row.id, { chats, rootMatch });
          group.push(row);
        }
      }
      if (!openingFilterBar) {
        openingFilterBar = document.getElementById("filters");
        openingFilterBar.dataset.openingCounts = "";
        openingFilterBar.setAttribute("aria-describedby", "opening-filter-scope");
      }
      const hasPage = seen.size || (pinnedRows && recentRows);
      updateOpeningFilters(hasPage ? counts : {}, openingFilter);
      if (!hasPage) return;
      readOpeningSides(seen);
      openingCatalogRows = new Map();
      let next = list.firstElementChild;
      const batch = !next && document.createDocumentFragment();
      function place(key, entry) {
        existing.delete(key);
        entry.openingKey = key;
        if (batch) batch.append(entry);
        else if (entry === next) next = next.nextElementSibling;
        else if (entry.isConnected && list.moveBefore) list.moveBefore(entry, next);
        else list.insertBefore(entry, next);
      }
      for (const [name, rows] of [["Pinned", pins], ["Recent", recent]]) {
        if (!rows.length) continue;
        if (pins.length) {
          const heading = existing.get(name) ?? document.getElementById("opening-catalog-group").content.firstElementChild.cloneNode(true);
          heading.querySelector(".group-toggle").dataset.group = name.toLowerCase();
          heading.querySelector(".group-label").textContent = name;
          heading.querySelector(".group-count").textContent = rows.length;
          place(name, heading);
        }
        for (const row of rows) {
          const entry = existing.get(row.id) ?? catalogEntry(list, row.id);
          openingCatalogRows.set(row.id, entry);
          entry.openingThread = row;
          entry.openingNeedsInput = catalogNeedsInput(row);
          paintOpeningStatus(entry, openingStatuses?.get(row.id) ?? row.status, match);
          const title = entry.querySelector(".row-title > bdi");
          const { title: fullTitle, prompt, excerpt } = labelsFor(row);
          if (entry.openingTitle?.fullTitle !== fullTitle || entry.openingTitle.match !== match) {
            const parts = openingMatchParts(fullTitle, match, fullTitle.length > catalogLabelLength);
            const label = parts && fullTitle.length > catalogLabelLength ? parts.join("") : catalogLabel(fullTitle);
            entry.openingTitle = { title: label, fullTitle, match };
            renderCatalogMatch(title, label, parts);
            title.parentElement.title = entry.hoveredTitle ? fullTitle : label;
          }
          const directory = entry.querySelector(".row-project > bdi");
          const path = typeof row.cwd === "string" && row.cwd || "\u00a0";
          renderCatalogMatch(directory, path, openingMatchParts(path, match));
          const context = contextMatches?.get(row.id);
          entry.classList.toggle("no-preview", !excerpt && !context);
          const snippet = entry.querySelector(".snippet-line.user bdi");
          const kind = context?.[0];
          if (entry.openingMatchField !== kind) {
            snippet.previousElementSibling.textContent = kind || "";
            entry.openingMatchField = kind;
          }
          const previewParts = context ? openingMatchParts(context[1], match)
            : excerpt && prompt !== fullTitle && openingMatchParts(prompt, match);
          if (previewParts) {
            snippet.removeAttribute("data-excerpt");
            renderCatalogMatch(snippet, "", previewParts);
          } else {
            if (snippet.firstChild) snippet.replaceChildren();
            if (snippet.dataset.excerpt !== excerpt) snippet.dataset.excerpt = excerpt;
          }
          const side = displayedSides.get(row.id);
          entry.querySelector(".session-row").toggleAttribute("data-query-result", side?.rootMatch !== false);
          paintOpeningSides(entry, row.id, side?.chats, match);
          place(row.id, entry);
        }
      }
      for (const entry of existing.values()) entry.remove();
      if (batch) {
        watchCatalogTitles(list);
        list.setAttribute("data-boot-rows", "");
        list.append(batch);
      }
      if (openingDetails) {
        if (!openingDetails.row.isConnected) endOpeningDetails();
        else openingDetails.paint?.();
      }
      const empty = document.getElementById("list-empty");
      empty.hidden = pins.length + recent.length > 0;
      if (!empty.hidden) empty.textContent = query || openingFilter !== "all"
        ? "No matches yet. Loading sessions…" : "Loading sessions…";
      if (focused && focused !== document.activeElement)
        (focused.isConnected ? focused : document.getElementById("catalog-title")).focus({ preventScroll: true });
    }, hideCatalog);
    if (!previewEvents) return;
    refreshCatalog = refresh;
    const options = { signal: previewEvents.signal };
    function changed(event) {
      if (openingCreate?.form.body.contains(event.target)) return;
      if (pending && event.target.id === "query") {
        if (event.type === "compositionstart") composingQuery = event.target.value;
        else if (!event.isComposing) {
          composingQuery = undefined;
          refresh();
        }
      } else {
        catalog = null;
        hideCatalog();
        clearPreview();
      }
    }
    for (const event of ["input", "change", "compositionstart", "compositionend"])
      document.addEventListener(event, changed, options);
    function clearSearch(field) {
      field.value = "";
      field.focus({ preventScroll: true });
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    document.addEventListener("click", event => {
      if (pending && event.target.closest?.("#clear-search")) clearSearch(document.getElementById("query"));
      const button = event.target.closest?.("#filters[data-opening-counts] button[data-filter]");
      if ((pending || catalogPeer) && button && Object.hasOwn(emptyOpeningCounts, button.dataset.filter)) {
        if (document.hidden || !sameVisit() || (pending ?? catalogPeer).readyState !== WebSocket.OPEN) return discard();
        // Until the full list owns these rows, its filter handler cannot choose their scope.
        event.stopPropagation();
        openingFilter = button.dataset.filter;
        adoptedFilter?.(openingFilter);
        clearRowPress();
        refresh();
      }
    }, { ...options, capture: true });
    document.addEventListener("keydown", event => {
      const key = event.key;
      if (!pending || !["Enter", "ArrowDown", "ArrowUp", "Escape"].includes(key) || event.defaultPrevented ||
          event.isComposing || event.keyCode === 229 || composingQuery !== undefined ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const list = document.getElementById("session-list");
      const field = document.getElementById("query");
      const fromQuery = event.target === field;
      const fromRow = event.target.closest?.("#session-list[data-boot-rows] :is(.session-row, .catalog-side-chat)");
      if (!list?.hasAttribute("data-boot-rows") || (!fromQuery && !fromRow) || document.hidden ||
          !sameVisit() || pending.readyState !== WebSocket.OPEN) return;
      if (key === "Escape") {
        if (fromQuery && field.value) {
          event.preventDefault();
          clearSearch(field);
        }
        return;
      }
      if (key === "Enter" && event.repeat) {
        event.preventDefault();
        return;
      }
      if (key === "Enter" && !fromQuery) {
        if (catalogFrame) refresh();
        if (!fromRow.isConnected) event.preventDefault();
        return;
      }
      const query = field.value.trim();
      if (fromQuery && (query !== openingQuery || (key === "Enter" && !query))) return;
      function buttons() {
        const selector = fromQuery ? "[data-query-result]" : ":is(.session-row, .catalog-side-chat)";
        return [...list.querySelectorAll(selector + ":enabled:not([hidden] *, [inert] *)")];
      }
      let rows = buttons();
      if (catalogFrame) {
        const first = rows[0];
        refresh();
        rows = buttons();
        if (fromQuery && key === "Enter" && first !== rows[0]) return;
      }
      // Links and ID lists need the full catalog's destination lookup.
      const id = sessionIdPattern.test(query) ? query.toLowerCase() : null;
      if (fromQuery && !id && (/(?:https?:[\\/]|[\\/]{2})/i.test(query) ||
          query.split(/\s+/).every(word => sessionIdPattern.test(word)))) return;
      const step = key === "ArrowUp" ? -1 : 1;
      let target;
      if (fromQuery) {
        target = id ? rows.find(row => (row.dataset.threadId ?? row.dataset.sideId)?.toLowerCase() === id) : rows.at(step > 0 ? 0 : -1);
      } else {
        const index = rows.indexOf(fromRow);
        if (index < 0) return;
        target = rows[Math.max(0, Math.min(rows.length - 1, index + step))];
      }
      if (!target) return;
      event.preventDefault();
      if (key === "Enter") target.click();
      else target.focus();
    }, options);
  }
  function updateOpeningNotice(msg, side = sideLink) {
    if (side && (handshake.catalogNotice(msg) ||
      (msg.method === "web/sideConversation/changed" && msg.params?.threadId === side.params.threadId))) return true;
    if (openingTitle !== undefined && msg.method === "thread/name/updated" && msg.params?.threadId === direct) {
      openingTitle = typeof msg.params.threadName === "string" ? catalogLabel(msg.params.threadName) : "";
      if (previewShown) paintOpeningHeading();
    }
    return (msg.method === "account/updated" && msg.params?.reason !== "workspaceRoutingReady") ||
      (msg.params?.threadId === direct && ["thread/archived", "thread/deleted", "thread/closed"].includes(msg.method));
  }
  function fitsRpcLimit(text) {
    // A UTF-16 code unit needs at most three UTF-8 bytes.
    return text.length <= maxRpcBytes / 3 ||
      (text.length <= maxRpcBytes && new Blob([text]).size <= maxRpcBytes);
  }
  function buffer(event) {
    const { data } = event;
    // A stalled module download must not accumulate an open-ended broadcast stream.
    if (typeof data !== "string" || frames.length >= 64) return discard();
    if (data.length > 1024 * 1024 - frameSize) {
      // Hold one confirmed resume in wire order and let the client parse it on adoption.
      if (resume && resume === direct && confirmed && !receivedResume && sameVisit() &&
          data.startsWith('{"id":"web-boot-resume","result":') && fitsRpcLimit(data)) {
        receivedResume = true;
        frames.push(data);
        return;
      }
      for (const [id, page] of pendingCatalogPages ?? []) {
        if (event.catalogMessage?.id === id || data.startsWith(`{"id":${JSON.stringify(id)},"result":`)) {
          page.deferred = true;
          pendingCatalogPages.delete(id);
          return;
        }
      }
      // A matching gateway starts this response with its ID. Leave large turns for the normal read.
      if (!turnCursor || !data.startsWith('{"id":"web-boot-turn","result":')) return discard();
      turnCursor = undefined;
      return;
    }
    let msg;
    try { msg = event.catalogMessage ?? JSON.parse(data); } catch { return discard(); }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return discard();
    if (msg.id === handshake.resumeId && msg.method === undefined) {
      if (receivedResume) return discard();
      receivedResume = true;
    }
    if (msg.method === undefined && pendingCatalogPages?.has(msg.id)) {
      const page = pendingCatalogPages.get(msg.id);
      pendingCatalogPages.delete(msg.id);
      if (msg.result?.webCatalogDeferred === true) {
        page.deferred = true;
        return;
      }
    }
    frameSize += data.length;
    frames.push(msg);
    if (msg.method === "account/updated" && msg.params?.reason !== "workspaceRoutingReady") stopCreateOffer();
    receiveOpeningSides(msg);
    if (msg.method === "web/sideConversation/changed") invalidateOpeningSides(msg.params?.threadId);
    if (sideLink && earlySideReads.length && handshake.catalogNotice(msg)) clearOpeningSides();
    if (sideLink && updateOpeningNotice(msg)) {
      sideLink = undefined;
      clearPreview();
    }
    if (!previewShown && sideLink && window.navigation && sameVisit() &&
        msg.id === sideLink.id && msg.method === undefined && !msg.error) {
      const { threadId, sideThreadId } = sideLink.params;
      const side = msg.result?.side, siblings = earlySides.get(threadId);
      const chat = siblings?.find(row => row.id === sideThreadId);
      const message = sideLink.params.preview && typeof side?.message === "string" ? side.message : "";
      if (side?.id === sideThreadId && side.attachedToThreadId === threadId && (chat || (sideRoute && message))) {
        confirmed = true;
        openingTitle = chat ? recentSideTitle(chat, siblings) : "Side conversation";
        watchPreview(message, true);
      }
    }
    // Refresh account, membership and order from the live connection after an intervening change.
    if (catalog) {
      if (handshake.applyCatalogStatus(msg)) {
        // A status change can move a row. Keep the opening list usable until its replacement arrives.
        recheckCatalog = true;
      } else if (handshake.catalogNotice(msg)) {
        clearRowPress();
        clearOpeningSides();
        if (typeof msg.method !== "string" || msg.method.startsWith("account/")) openingFilter = "all";
        hideCatalog();
        if (!direct) clearPreview();
        catalog = null;
      // A row opened before app.js keeps its catalog replies for the sidebar.
      } else if (!direct && (msg.id === catalog[0].id || msg.id === catalog[1].id)) {
        const pins = msg.id === catalog[1].id, page = msg.result;
        if (!msg.error && Array.isArray(page?.data) &&
            page.data.length <= (pins ? 100 : 26) &&
            (!pins || (page.data.every(row => row?.section?.id === catalog[1].params.sectionId) &&
              new Set(page.data.map(row => row.id)).size === page.data.length))) {
          const firstPins = pins && !pinnedRows;
          if (pins) {
            pinnedRows = page.data;
            pinOrderComplete = page.nextCursor == null;
          } else recentRows = initialRecentRows(page);
          // Show the first rows as soon as their markup exists. Batch later page updates.
          if (!document.getElementById("session-list")?.hasAttribute("data-boot-rows")) {
            refreshCatalog?.();
          } else if (!firstPins || page.data.length) queueCatalogRefresh();
        }
      }
    }
    if (sideRoute && !sideLink && msg.id === handshake.id && msg.result?.webSideLinkOpen === true && sameVisit()) {
      sideLink = { id: "web-boot-side", method: "web/catalog/linkedSide",
        params: { threadId: thread, sideThreadId: child, forOpen: true,
          ...(wantsPreview && window.navigation && msg.result.webSideOpeningReply === true && { preview: true }) } };
      try { pending.send(JSON.stringify(sideLink)); } catch { discard(); }
      return;
    }
    if (!direct && !ordinaryCatalog) return;
    if (opening === undefined && catalog === undefined && msg.id === handshake.id) {
      try {
        canResume = msg.result?.webSavedOpening === true && msg.result.webBootResume === true;
        canOpenAndResume = canResume && msg.result.webSavedOpeningResume === true;
        canLocate = msg.result?.webTurnLocation === true && /^[a-f0-9]{40}$/i.test(msg.result.buildCommit ?? "") &&
          msg.result.webServerBuildCommit === msg.result.buildCommit;
        if (direct && msg.result?.webSavedOpening === true) {
          const combined = canOpenAndResume && Boolean(window.navigation);
          openSavedSession(combined, combined && msg.result.webInitialOpening === direct);
        } else if (ordinaryCatalog && msg.result?.webCatalogBoot === true) {
          boundedCatalog = msg.result.webBoundedCatalogPages === true;
          earlySideLinks = msg.result.webSideLinkOpen === true;
          sideOpeningReply = msg.result.webSideOpeningReply === true;
          const pages = catalogPages();
          pendingCatalogPages = new Map(pages.map(q => [q.id, q]));
          catalog = [...pages, ...["thread/loaded/list", "web/scheduledWakes"].map((method, i) =>
            ({ id: "web-boot-catalog-" + (i + 2), method, params: {} }))];
          watchCatalog();
          // A supporting gateway already sent both list requests when its daemon initialized.
          for (const request of catalog.slice(msg.result.webCatalogPages === true ? 2 : 0))
            pending.send(JSON.stringify(request));
        }
      } catch { discard(); }
    } else if (opening) {
      try {
        if (updateOpeningNotice(msg)) {
          if (resume) return discard();
          clearPreview();
          opening = null;
        } else if (msg.id === handshake.resumeId && resume === direct && confirmed && canLocate && linkedTurn && !locating) {
          const thread = msg.result?.thread, page = msg.result?.initialTurnsPage;
          if (!sameVisit()) return discard();
          if (thread?.id === direct && !thread.ephemeral && !thread.archived && !thread.attachedToThreadId &&
              Array.isArray(page?.data)) {
            canReadTurn = ["paginated", "legacy"].includes(thread.historyMode) && page.nextCursor &&
              !page.data.some(row => row.id === linkedTurn);
            if (thread.historyMode !== "legacy" && !canReadTurn) return;
            locating = linkedTurn;
            pending.send(JSON.stringify({ id: handshake.locateId, method: "thread/turns/locate",
              params: { threadId: direct, turnId: linkedTurn } }));
          }
        } else if (msg.id === handshake.locateId && canReadTurn && typeof msg.result?.turnCursor === "string" &&
            msg.result.turnCursor && sameVisit()) {
          canReadTurn = false;
          turnCursor = msg.result.turnCursor;
          pending.send(JSON.stringify({ id: handshake.turnPageId, method: "thread/turns/list", params: {
            threadId: direct, cursor: turnCursor, limit: 1, itemsView: "full", sortDirection: "desc",
            webToolOutput: true, webSavedImages: true,
          } }));
        } else if (msg.id === handshake.openingId && !msg.error && msg.result?.threadId === direct) {
          if (!sameVisit()) return discard();
          confirmed = true;
          if (canResume && !resume) {
            resume = direct;
            pending.send(JSON.stringify({ method: "initialized" }));
            pending.send(JSON.stringify({ id: handshake.resumeId, method: "thread/resume", params: {
              threadId: direct, excludeTurns: true,
              initialTurnsPage: { limit: 1, itemsView: "full", sortDirection: "desc", webToolOutput: true, webSavedImages: true },
            } }));
          }
          // Early text needs notification of every same-document route change, including replaceState.
          const message = typeof msg.result.message === "string" ? msg.result.message : "";
          if (wantsPreview && window.navigation && (message || openingTitle)) {
            clearPreview();
            watchPreview(message);
          }
        }
      } catch { discard(); }
    }
  }
  function initialize() {
    if (!sameVisit()) return discard();
    frames = [];
    pending.addEventListener("message", buffer);
    if (pending.protocol === startupProtocol) return;
    try {
      pending.send(JSON.stringify({ id: handshake.id, method: "initialize",
        params: direct && window.navigation && sameVisit()
          ? { ...handshake.params, webInitialOpening: { threadId: direct, preview: wantsPreview } }
          : ordinaryCatalog ? { ...handshake.params, webCatalogPages:true, webBoundedCatalogPages:true } : handshake.params }));
    } catch {
      discard();
    }
  }
  let startupVisit;
  function stopBuffering(keepPreview = false) {
    startupVisit?.abort();
    openingRow = undefined;
    if (!catalogPeer) hideCatalog(true);
    if (!catalogPeer) releaseOpeningPages();
    pendingCatalogPages = undefined;
    boundedCatalog = false;
    if (keepPreview) {
      const selectedSide = sideLink;
      pending.addEventListener("message", event => {
        try {
          // The application receives the same event while the preview is visible.
          const message = event.catalogMessage ??= JSON.parse(event.data);
          if (updateOpeningNotice(message, selectedSide)) clearPreview();
        } catch { clearPreview(); }
      }, { signal: previewEvents.signal });
    } else if (!catalogPeer) clearPreview();
    pending?.removeEventListener("open", initialize);
    pending?.removeEventListener("message", buffer);
    pending = undefined;
    frames = undefined;
    frameSize = 0;
    receivedResume = false;
    opening = catalog = resume = locating = turnCursor = sideLink = undefined;
    if (!keepPreview) openingTitle = undefined;
    canResume = false;
  }
  function releaseOpeningPages() {
    openingStatuses = recentRows = pinnedRows = undefined;
    pinOrderComplete = false;
    clearOpeningSides();
  }
  function discard({ keepRetryFocus = false } = {}) {
    stopCreateOffer();
    const peer = pending;
    openingFilter = "all";
    hideCatalog();
    if (!keepRetryFocus) catalogFocus = null;
    clearRowPress();
    stopBuffering();
    peer?.close();
  }
  // Leave the fragment for any launcher that runs before app.js takes the socket.
  if (canConnect(initialToken)) {
    try {
      const startupRoute = ordinaryCatalog ? "catalog-budget" : direct && window.navigation &&
        `${wantsPreview ? "session" : "turn"}.${direct}`;
      pending = orderedCatalogSocket(connect(initialToken, startupRoute));
      offerNewSession(pending);
      pending.addEventListener("open", initialize, { once: true });
      if ((startupRoute || sideRoute) && window.navigation) {
        startupVisit = new AbortController();
        const verify = () => { if (!sameVisit()) discard(); };
        window.navigation.addEventListener("currententrychange", verify, { signal: startupVisit.signal });
        window.addEventListener("storage", verify, { signal: startupVisit.signal });
      }
    } catch {
      discard();
    }
  }
  window.addEventListener("pagehide", discard, { once: true });

  return {
    route: () => location.search === initialSearch ? initialRoute : route(), connect, canConnect, discard,
    preferencesLoading, loadPreferencesEditor, watchControlIntent, fileWindowStyles,
    newSessionForm, stopCreateOffer, endOpeningDetails, paintPreviewPosition,
    get openingDetails() { return openingDetails; },
    handleNewSession(open, accept) {
      document.getElementById("new-session").onclick = open;
      if (accept && createVisit?.adopted && openingCreate?.current()) {
        createVisit = undefined;
        return releaseOpeningCreate(true);
      }
      stopCreateOffer();
    },
    handlePreferences(open) {
      window.removeEventListener("click", openEarlyPreferences);
      document.getElementById("preferences").onclick = () => open();
      if (earlyPreferences?.isConnected && document.getElementById("dialog").open) open(null, earlyPreferences);
      earlyPreferences = null;
    },
    applyFonts, FONT_ROLES, MIN_FONT_SIZE, MAX_FONT_SIZE, validFontSize, rememberTheme, validTheme, reportedStatus, catalogNeedsInput,
    recordedGitBranch,
    get openingCatalogRows() { return openingCatalogRows; },
    get hasOpeningSides() { return earlySides.size > 0; },
    get openingQuery() { return openingQuery; },
    sideTitle, sideLabels, recentSideTitle, paintSideBadge, paintPreviewSides, rankedSides, catalogSides, sidePageChats,
    get openingFilter() { return openingFilter; },
    onOpeningFilter(change) {
      adoptedFilter = change;
      updateOpeningActivity();
    },
    claimCatalog(list, entries) {
      if (!catalogPeer) return;
      catalogPeer = undefined;
      clearOpeningCounts(false);
      releaseOpeningPages();
      clearPreview();
      const keys = new Set(entries.map(entry => entry.key));
      for (const node of Array.from(list.children)) {
        if (keys.has(node.openingKey)) continue;
        openingCatalogRows.delete(node.openingKey);
        node.remove();
      }
      list.removeAttribute("data-boot-rows");
    },
    appendOpeningExcerpt,
    handleCatalogPress(open, sync, refreshPreview) { openCatalogRow = open; syncOpeningSelection = sync; openingDetailsChanged = refreshPreview; },
    handshake, catalogLabel, catalogLabelLength, labelPrefix, promptFileReference, promptPreviewLabel,
    watchCatalogTitles, setCatalogTitleHover, renderCatalogMatch, appendSearchMatch, matchSlice, excerptBounds,
    finishPreview() { if (!pending && previewShown) clearPreview(); },
    holdCatalogFocus(id, current) {
      catalogFocus = { id, current };
      document.getElementById("catalog-title").focus({ preventScroll: true });
    },
    restoreCatalogFocus(ready) {
      if (!catalogFocus) return;
      const button = document.querySelector(`#session-entry-${CSS.escape(catalogFocus.id)} .session-row`);
      if (document.activeElement !== document.getElementById("catalog-title") || catalogFocus.current?.() === false) catalogFocus = null;
      else if (button || ready) {
        catalogFocus = null;
        button?.focus({ preventScroll: true });
      }
    },
    launchToken() {
      const fragment = fragmentToken();
      rememberToken(fragment);
      const token = readToken(fragment);
      if (token !== initialToken) discard();
      return token;
    },
    takeSocket(token, route) {
      const peer = pending;
      if (peer && peer.readyState < WebSocket.CLOSING && token === initialToken && sameVisit())
        return peer;
      discard({ keepRetryFocus: !peer && token === initialToken && catalogFocus?.current?.() });
      return orderedCatalogSocket(connect(token, route));
    },
  };
})();

{
  const sheetSelector = 'head > link[rel="stylesheet"]';
  let sheetSettled = false, entryPreloaded = false, completingStyles;
  function restoreFullStyles(link) {
    return new Promise(resolve => {
      const full = document.createElement("link");
      full.rel = "stylesheet";
      full.href = link.dataset.fullCss;
      full.onload = () => { link.remove(); resolve(); };
      full.onerror = () => {
        full.remove();
        const retry = () => {
          window.removeEventListener("online", retry);
          delete ccxBoot.retryCatalogStyles;
          if (link.isConnected) void restoreFullStyles(link);
        };
        ccxBoot.retryCatalogStyles = retry;
        window.addEventListener("online", retry, { once: true });
        resolve();
      };
      link.after(full);
    });
  }
  function waitForWarmCatalog(link, apply) {
    const cached = performance.getEntriesByName(link.href, "resource").at(-1);
    if (cached?.transferSize !== 0 || !(cached.decodedBodySize > 0) ||
        !document.getElementById("workspace") || document.hidden || navigator.onLine === false ||
        [...new URLSearchParams(location.search).keys()].some(key => key !== "open") ||
        document.querySelector("dialog[open], #workspace.reading")) return false;
    const watch = new AbortController();
    const finish = () => {
      if (watch.signal.aborted) return;
      watch.abort();
      delete ccxBoot.finishCatalogStyles;
      try { apply(); } catch { void restoreFullStyles(link); }
    };
    let queued = false;
    ccxBoot.finishCatalogStyles = afterRender => {
      if (!afterRender) return finish();
      if (!queued) {
        queued = true;
        setTimeout(finish, 0);
      }
    };
    // Input and navigation can need conversation or dialog geometry before the next paint.
    for (const event of ["pointerdown", "click", "keydown", "beforetoggle", "beforeprint", "popstate",
                         "hashchange", "offline", "pagehide", "visibilitychange"])
      window.addEventListener(event, finish, { capture: true, signal: watch.signal });
    document.getElementById("browser-app")?.addEventListener("error", finish, { signal: watch.signal });
    return true;
  }
  async function completeCatalogStyles(link) {
    try {
      const slots = Array.from(link.sheet.cssRules).filter(rule =>
        rule.type === CSSRule.MEDIA_RULE && rule.conditionText === "all" && !rule.cssRules.length);
      const response = await fetch(link.dataset.deferredCss, { mode: "same-origin", redirect: "error" });
      if (!response.ok) throw Error("Catalog styles unavailable.");
      const sections = await response.json();
      if (!Array.isArray(sections) || sections.length !== slots.length || sections.some(rules => typeof rules !== "string"))
        throw Error("Incomplete catalog styles.");
      // Keep later overrides in their original cascade order.
      const apply = () => slots.forEach((slot, i) => slot.insertRule(`@media all { ${sections[i]} }`));
      if (!waitForWarmCatalog(link, apply)) apply();
    } catch {
      await restoreFullStyles(link);
    }
  }
  function loadModules() {
    const entry = document.getElementById("browser-app");
    const entryUrl = entry?.dataset.afterCss;
    const hints = document.getElementById("startup-modules");
    if (!entryUrl && !hints) return;
    const sheet = document.querySelector(sheetSelector);
    const styled = sheetSettled || sheet?.sheet || (!sheet && document.body);
    const parsed = document.readyState !== "loading";
    if (entryUrl && styled) {
      if (sheet?.dataset.deferredCss && !completingStyles) {
        completingStyles = completeCatalogStyles(sheet).then(() => {
          delete sheet.dataset.deferredCss;
          loadModules();
        });
      }
      if (parsed && !sheet?.dataset.deferredCss) {
        delete entry.dataset.afterCss;
        entry.src = entryUrl;
      } else if (!entryPreloaded) {
        // Fetch the module now. Its top-level code needs the rest of the document.
        const link = document.createElement("link");
        link.rel = "modulepreload";
        link.href = entryUrl;
        entry.before(link);
        entryPreloaded = true;
      }
    }
    if (!hints || !styled || !document.body) return;
    if (!parsed) {
      const timing = sheet && performance.getEntriesByName?.(sheet.href, "resource").at(-1);
      if (timing?.transferSize !== 0 || !(timing.decodedBodySize > 0)) return;
    }
    hints.replaceWith(hints.content);
  }
  function finishSheet(event) {
    if (event.target !== document.querySelector(sheetSelector)) return;
    document.removeEventListener("load", finishSheet, true);
    document.removeEventListener("error", finishSheet, true);
    sheetSettled = true;
    loadModules();
  }
  document.addEventListener("load", finishSheet, true);
  document.addEventListener("error", finishSheet, true);
  window.addEventListener("readystatechange", loadModules, { capture: true, once: true });
  // The import map and module URLs are available once the head is parsed.
  if (globalThis.MutationObserver) {
    const headParsed = new MutationObserver(() => {
      if (!document.body) return;
      headParsed.disconnect();
      loadModules();
    });
    headParsed.observe(document.documentElement, { childList: true });
  }
}

window.addEventListener("error", (event) => {
  if (event.target?.id !== "browser-app") return;
  ccxBoot.discard();
  const dialog = document.getElementById("boot-error");
  const status = document.getElementById("boot-error-message");
  dialog.oncancel = (event) => event.preventDefault();
  dialog.showModal();
  const loaded = document.querySelector('meta[name="codex-web-revision"]')?.content;
  let retryDelay = 2000;
  async function check(manual) {
    try {
      const response = await fetch(manual ? location.href : "/style.css", {
        method: "HEAD", cache: "no-store", mode: "same-origin", redirect: "error",
      });
      if (response.ok) {
        const current = response.headers.get("X-Codex-Web-Revision");
        if (manual || (/^[a-f0-9]{64}$/.test(current) && current !== loaded)) location.reload();
        return;
      }
      if (!manual && response.status < 500) return;
    } catch {}
    status.textContent = "The web server is unavailable. Reconnect and try again.";
    if (!manual) {
      setTimeout(() => check(false), retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30_000);
    }
  }
  document.getElementById("boot-reload").onclick = () => check(true);
  if (/^[a-f0-9]{64}$/.test(loaded)) void check(false);
}, true);
