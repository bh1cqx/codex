const ccxBoot = (() => {
  const params = new URLSearchParams(location.search);
  const view = params.get("view");
  const sessionIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  const sessionWindow = ["session", "file", "diff"].includes(view);
  const thread = params.get("thread");
  const singleThreadId =
    sessionWindow && sessionIdPattern.test(thread ?? "") ? thread.toLowerCase() : null;
  const validWindow = !sessionWindow || view === "file" || singleThreadId !== null;
  const fragmentToken = () => new URLSearchParams(location.hash.slice(1)).get("token");
  function readToken(fragment) {
    if (fragment !== null) return fragment;
    try {
      return sessionStorage.getItem("codex-web-token");
    } catch {
      return null;
    }
  }
  const canConnect = token => validWindow && /^[a-zA-Z0-9_-]+$/.test(token || "");
  const url = new URL("/rpc", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const connect = token => new WebSocket(url, ["codex-web", `codex-token.${token}`]);

  // Leave the fragment for any launcher that runs before app.js takes the socket.
  const initialToken = readToken(fragmentToken());
  let pending;
  if (canConnect(initialToken)) {
    try {
      pending = connect(initialToken);
    } catch {
      // The client reports connection errors once its UI is ready.
    }
  }
  function discard() {
    pending?.close();
    pending = undefined;
  }
  window.addEventListener("pagehide", discard, { once: true });

  return {
    params, view, sessionWindow, singleThreadId, sessionIdPattern, connect, canConnect, discard,
    launchToken() {
      const fragment = fragmentToken();
      if (fragment !== null) {
        history.replaceState(history.state, "", location.pathname + location.search);
        try { sessionStorage.setItem("codex-web-token", fragment); } catch {}
      }
      const token = readToken(fragment);
      if (token !== initialToken) discard();
      return token;
    },
    takeSocket(token) {
      const peer = pending;
      pending = undefined;
      if (peer && peer.readyState < WebSocket.CLOSING && token === initialToken)
        return peer;
      peer?.close();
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
