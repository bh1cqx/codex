import { DEFAULT_VIEWER } from "./daemon.js";

export function revealViewerRange(range, pane) {
  const firstGlyph = range.cloneRange();
  firstGlyph.collapse(true);
  const { startContainer, startOffset } = firstGlyph;
  if (
    startContainer.nodeType === Node.TEXT_NODE &&
    startOffset < startContainer.length
  )
    firstGlyph.setEnd(startContainer, startOffset + 1);
  // Source scrolls in the pane. Fenced code and tables can have their own scrollers.
  let el = range.startContainer.parentElement;
  while (el) {
    if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
      const bounds = range.getBoundingClientRect();
      if (!bounds.height) return;
      const start = firstGlyph.getBoundingClientRect();
      const x = bounds.width <= el.clientWidth ? bounds : start;
      const y = bounds.height <= el.clientHeight ? bounds : start;
      const box = el.getBoundingClientRect();
      const left = box.left + el.clientLeft,
        top = box.top + el.clientTop;
      if (x.left < left || x.right > left + el.clientWidth)
        el.scrollLeft += x.left - left - (el.clientWidth - x.width) / 2;
      if (y.top < top || y.bottom > top + el.clientHeight)
        el.scrollTop += y.top - top - (el.clientHeight - y.height) / 2;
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
  mobilePresentation,
) {
  const phone = matchMedia("(max-width: 760px)");
  let wrapOverride;

  function sync() {
    const inline = panel.hasAttribute("data-duo-inline");
    const prefix = phone.matches || mobilePresentation?.() ? "mobile" : "desktop";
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
    const restore = wrapChanged && (panel.open || inline) && beforeWrap?.();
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
