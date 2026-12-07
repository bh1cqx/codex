import { DEFAULT_VIEWER } from "./daemon.js";

export function revealViewerRange(range, pane) {
  // Source scrolls in the pane. Fenced code and tables can have their own scrollers.
  let el = range.startContainer.parentElement;
  while (el) {
    if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
      const text = range.getClientRects()[0],
        box = el.getBoundingClientRect();
      if (text) {
        const left = box.left + el.clientLeft,
          top = box.top + el.clientTop;
        if (text.left < left || text.right > left + el.clientWidth)
          el.scrollLeft +=
            text.left - left - Math.max(0, (el.clientWidth - text.width) / 2);
        if (text.top < top || text.bottom > top + el.clientHeight)
          el.scrollTop += text.top - top - (el.clientHeight - text.height) / 2;
      }
    }
    if (el === pane) break;
    el = el.parentElement;
  }
}

export function installViewerDisplay(
  panel,
  button,
  getPreferences,
  beforeWrap,
) {
  const phone = matchMedia("(max-width: 760px)");
  let wrapOverride;

  function sync() {
    const prefix = phone.matches ? "mobile" : "desktop";
    const prefs = getPreferences();
    const wrapKey = `${prefix}ViewerWrap`;
    const sizeKey = `${prefix}ViewerFontSize`;
    const wrap =
      wrapOverride ??
      prefs?.[wrapKey] ??
      prefs?.diffWrap ??
      DEFAULT_VIEWER[wrapKey];
    const size = `${prefs?.[sizeKey] ?? DEFAULT_VIEWER[sizeKey]}px`;
    const wrapChanged = panel.hasAttribute("data-wrap") !== wrap;
    const restore = wrapChanged && panel.open && beforeWrap?.();
    if (wrapChanged) panel.toggleAttribute("data-wrap", wrap);
    if (button.getAttribute("aria-pressed") !== String(wrap))
      button.setAttribute("aria-pressed", String(wrap));
    if (panel.style.getPropertyValue("--viewer-font-size") !== size)
      panel.style.setProperty("--viewer-font-size", size);
    if (restore) restore();
  }

  button.onclick = () => {
    wrapOverride = !panel.hasAttribute("data-wrap");
    sync();
  };
  phone.addEventListener("change", sync);
  sync();
  return {
    sync,
    reset() {
      wrapOverride = undefined;
      sync();
    },
  };
}
