window.addEventListener("error", (event) => {
  if (event.target?.id !== "browser-app") return;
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
