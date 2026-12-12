import { DEFAULT_VIEWER } from "./daemon.js";

// Chromium clears the document selection when a toolbar button takes focus on pointer-down.
export function installFindSelection(pane, find, options) {
  let pressed;
  function read() {
    const selection = pane.ownerDocument.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed ||
        !pane.contains(selection.anchorNode) || !pane.contains(selection.focusNode)) return;
    const text = selection.toString();
    if (!text.trim() || /[\r\n]/.test(text)) return;
    const range = selection.getRangeAt(0);
    return { text, range: range.cloneRange(), anchor: range.startContainer };
  }
  pane.ownerDocument.addEventListener("pointerdown", (event) => {
    const inFind = find.contains(event.target);
    const optionsOpen = options?.getAttribute("aria-expanded") === "true";
    if (!event.button && (inFind || (!optionsOpen && options?.contains(event.target)))) {
      pressed = read() ?? (inFind && optionsOpen ? pressed : undefined);
    } else pressed = undefined;
  }, true);
  pane.ownerDocument.addEventListener("pointercancel", () => { pressed = undefined; }, true);
  return (fromToolbar) => {
    const saved = read() ?? (fromToolbar ? pressed : undefined);
    pressed = undefined;
    if (saved && pane.contains(saved.anchor) && saved.range.startContainer === saved.anchor &&
        saved.range.toString() === saved.text) return saved;
  };
}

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
