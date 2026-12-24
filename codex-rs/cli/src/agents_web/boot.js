const ccxBoot = (() => {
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
  const { params, view, thread } = initialRoute;
  const fragmentToken = () => new URLSearchParams(location.hash.slice(1)).get("token");
  function readToken(fragment) {
    if (fragment !== null) return fragment;
    try {
      return sessionStorage.getItem("codex-web-token");
    } catch {
      return null;
    }
  }
  function canConnect(token) {
    const { view, sessionWindow, singleThreadId } = location.search === initialSearch ? initialRoute : route();
    return (!sessionWindow || view === "file" || singleThreadId !== null) && /^[a-zA-Z0-9_-]+$/.test(token || "");
  }
  const url = new URL("/rpc", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const connect = token => new WebSocket(url, ["codex-web", `codex-token.${token}`]);

  const handshake = {
    id: "web-boot-init",
    openingId: "web-boot-opening",
    resumeId: "web-boot-resume",
    catalogNotice(method) {
      return method.startsWith("account/") || method.startsWith("thread/") || method.startsWith("turn/");
    },
    params: {
      clientInfo: { name: "codex_agents_web", version: "1" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true },
      webCatalogMessageExcerpts: true,
      webCatalogItemPage: true,
      webItemTypes: true,
      webUserSearchEdits: true,
      webArchiveOccurrences: true,
      webCatalogOccurrenceSearch: true,
      webArchivePreview: true,
      webTurnLocation: true,
      webSideLinkOpen: true,
      webSideResume: true,
      webSavedOpening: true,
      webDaemonDrain: true,
      webModelLaunchDefaults: true,
      webIdleRestart: true,
    },
    takeFrames(peer) {
      if (peer !== pending) return;
      const saved = frames && { frames, opening, catalog, resume };
      stopBuffering();
      return saved;
    },
  };
  const initialToken = readToken(fragmentToken());
  let pending, frames, opening, catalog, resume, canResume = false, frameSize = 0;
  const ordinaryCatalog = [...params.keys()].every(key => key === "open");
  const direct = (view === null || view === "session") && !params.has("side") &&
    !params.has("linked") && !params.has("diff") && !params.has("file") &&
    params.getAll("thread").length === 1 && sessionIdPattern.test(thread ?? "") && thread.toLowerCase();
  const initialSearch = location.search;
  const wantsPreview = !params.has("focusTurn");
  let previewEvents, previewShown = false;
  function sameVisit() {
    return location.search === initialSearch && readToken(fragmentToken()) === initialToken;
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
  }
  function clearPreview() {
    hidePreview();
    previewEvents?.abort();
    previewEvents = undefined;
  }
  function watchPreview(message) {
    previewEvents = new AbortController();
    const { signal } = previewEvents;
    function showPreview() {
      if (!sameVisit() || pending?.readyState !== WebSocket.OPEN) return discard();
      if (document.hidden) return hidePreview();
      if (previewShown) return;
      const preview = document.getElementById("opening-message");
      if (!preview) return;
      const label = document.getElementById("conversation-empty");
      label.textContent = "Latest saved reply · Opening conversation…";
      label.hidden = false;
      preview.textContent = message;
      preview.hidden = false;
      document.getElementById("workspace").classList.add("reading");
      document.getElementById("conversation").hidden = false;
      previewShown = true;
    }
    // The parser can reach interactive before the module finishes downloading.
    if (document.readyState === "loading")
      document.addEventListener("readystatechange", showPreview, { once: true, signal });
    document.addEventListener("visibilitychange", showPreview, { signal });
    window.navigation.addEventListener("currententrychange", showPreview, { signal });
    window.addEventListener("storage", showPreview, { signal });
    pending.addEventListener("close", discard, { signal });
    showPreview();
  }
  function buffer({ data }) {
    // A stalled module download must not accumulate an open-ended broadcast stream.
    if (typeof data !== "string" || frames.length >= 64 || (frameSize += data.length) > 1024 * 1024) {
      discard();
      return;
    }
    frames.push(data);
    // Refresh account, membership and order from the live connection after an intervening change.
    if (catalog && data.includes('"method"') && handshake.catalogNotice(JSON.parse(data).method ?? "")) {
      catalog = null;
    }
    if (!direct && !ordinaryCatalog) return;
    if (opening === undefined && catalog === undefined && data.includes(handshake.id)) {
      try {
        const reply = JSON.parse(data);
        if (reply.id !== handshake.id) return;
        if (direct && reply.result?.webSavedOpening === true) {
          opening = direct;
          canResume = reply.result.webBootResume === true;
          pending.send(JSON.stringify({ id: handshake.openingId, method: "web/session/opening",
            params: { threadId: direct, preview: wantsPreview } }));
        } else if (ordinaryCatalog && reply.result?.webCatalogBoot === true) {
          const sectionId = document.querySelector('meta[name="codex-pinned-section"]').content;
          const scope = { sourceKinds: ["interactive", "exec", "appServer", "subAgent"],
            cursor: null, modelProviders: [], currentAccountOnly: true, useStateDbOnly: true };
          catalog = [
            ["thread/list", { ...scope, limit: 26, sortKey: "recency_at", sortDirection: "desc" }],
            ["thread/loaded/list", {}],
            ["thread/list", { ...scope, limit: 100, sortKey: "section_position", sortDirection: "asc", sectionId }],
            ["web/scheduledWakes", {}],
          ].map(([method, params], i) => ({ id: "web-boot-catalog-" + i, method, params }));
          for (const request of catalog) pending.send(JSON.stringify(request));
        }
      } catch { discard(); }
    } else if (opening && (data.includes(handshake.openingId) || data.includes('"account/updated"') ||
                            data.includes('"thread/archived"') || data.includes('"thread/deleted"') ||
                            data.includes('"thread/closed"'))) {
      try {
        const msg = JSON.parse(data);
        if ((msg.method === "account/updated" && msg.params?.reason !== "workspaceRoutingReady") ||
            (msg.params?.threadId === direct && ["thread/archived", "thread/deleted", "thread/closed"].includes(msg.method))) {
          if (resume) return discard();
          clearPreview();
          opening = null;
        } else if (msg.id === handshake.openingId && !msg.error && msg.result?.threadId === direct) {
          if (!sameVisit()) return discard();
          if (canResume && !resume) {
            resume = direct;
            pending.send(JSON.stringify({ method: "initialized" }));
            pending.send(JSON.stringify({ id: handshake.resumeId, method: "thread/resume", params: {
              threadId: direct, excludeTurns: true,
              initialTurnsPage: { limit: 1, itemsView: "full", sortDirection: "desc", webToolOutput: true, webSavedImages: true },
            } }));
          }
          // Early text needs notification of every same-document route change, including replaceState.
          if (!previewEvents && wantsPreview && window.navigation &&
              typeof msg.result.message === "string" && msg.result.message)
            watchPreview(msg.result.message);
        }
      } catch { discard(); }
    }
  }
  function initialize() {
    frames = [];
    pending.addEventListener("message", buffer);
    try {
      pending.send(JSON.stringify({ id: handshake.id, method: "initialize", params: handshake.params }));
    } catch {
      discard();
    }
  }
  function stopBuffering() {
    clearPreview();
    pending?.removeEventListener("open", initialize);
    pending?.removeEventListener("message", buffer);
    pending = undefined;
    frames = undefined;
    frameSize = 0;
    opening = catalog = resume = undefined;
    canResume = false;
  }
  function discard() {
    const peer = pending;
    stopBuffering();
    peer?.close();
  }
  // Leave the fragment for any launcher that runs before app.js takes the socket.
  if (canConnect(initialToken)) {
    try {
      pending = connect(initialToken);
      pending.addEventListener("open", initialize, { once: true });
    } catch {
      discard();
    }
  }
  window.addEventListener("pagehide", discard, { once: true });

  return {
    route: () => location.search === initialSearch ? initialRoute : route(), connect, canConnect, discard,
    handshake,
    launchToken() {
      const fragment = fragmentToken();
      if (fragment !== null) {
        try { sessionStorage.setItem("codex-web-token", fragment); } catch {}
        history.replaceState(history.state, "", location.pathname + location.search);
      }
      const token = readToken(fragment);
      if (token !== initialToken) discard();
      return token;
    },
    takeSocket(token) {
      const peer = pending;
      if (peer && peer.readyState < WebSocket.CLOSING && token === initialToken &&
          (!opening || location.search === initialSearch))
        return peer;
      discard();
      return connect(token);
    },
  };
})();

window.addEventListener("error", (event) => {
  if (event.target?.id !== "browser-app") return;
  ccxBoot.discard();
  const dialog = document.getElementById("boot-error");
  const status = document.getElementById("boot-error-message");
  dialog.oncancel = (event) => event.preventDefault();
  document.getElementById("boot-reload").onclick = async () => {
    try {
      const response = await fetch(location.href, {
        method: "HEAD", cache: "no-store", mode: "same-origin", redirect: "error",
      });
      if (response.ok) {
        location.reload();
        return;
      }
    } catch {}
    status.textContent = "The web server is unavailable. Reconnect and try again.";
  };
  dialog.showModal();
}, true);
