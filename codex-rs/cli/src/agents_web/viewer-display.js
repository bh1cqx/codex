import { DEFAULT_VIEWER } from "./daemon.js";

// Chromium clears the document selection when a toolbar button takes focus on pointer-down.
export function installFindSelection(pane, button, options, { source, rendered = false } = {}) {
  let pressed;
  const inButton = target => typeof button === "string" ? target.closest?.(button) : button.contains(target);
  function read() {
    const selection = pane.ownerDocument.getSelection();
    const scope = source ? pane.querySelector(source) : pane;
    if (!scope || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0).cloneRange();
    if (!scope.contains(range.startContainer)) return;
    if (!scope.contains(range.endContainer)) {
      if (!source) return;
      // A final-line triple-click can end at the start of the next visible element.
      range.setEnd(scope, scope.childNodes.length);
      const clipped = range.toString().replaceAll("\r\n", "\n");
      const visible = selection.toString().replaceAll("\r\n", "\n");
      if (visible !== clipped && visible !== clipped + "\n") return;
    }
    const text = source ? range.toString() : selection.toString();
    if (!text || (!source && (!text.trim() || /[\r\n]/.test(text)))) return;
    const rangeText = rendered ? range.toString() : text;
    return { text, rangeText, range, anchor: range.startContainer };
  }
  pane.ownerDocument.addEventListener("pointerdown", (event) => {
    const onButton = inButton(event.target);
    const optionsOpen = options?.getAttribute("aria-expanded") === "true";
    if (!event.button && (onButton || (!optionsOpen && options?.contains(event.target)))) {
      pressed = read() ?? (onButton && optionsOpen ? pressed : undefined);
    } else pressed = undefined;
  }, true);
  if (source) pane.ownerDocument.addEventListener("pointerup", (event) => {
    if (!inButton(event.target)) pressed = undefined;
  }, true);
  pane.ownerDocument.addEventListener("pointercancel", () => { pressed = undefined; }, true);
  return (fromToolbar) => {
    const clicked = fromToolbar ? pressed : undefined;
    const saved = (source || rendered) && clicked ? clicked : read() ?? clicked;
    pressed = undefined;
    if (saved && pane.contains(saved.anchor) && saved.range.startContainer === saved.anchor &&
        saved.range.toString() === saved.rangeText) return saved;
    if (saved && source) return { stale: true };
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

export function installImageSize(area, button) {
  const fitTabIndex = area.tabIndex;
  function setActual(actual) {
    area.toggleAttribute("data-actual-size", actual);
    area.tabIndex = actual ? 0 : fitTabIndex;
    const label = actual ? "Fit to screen" : "Actual size";
    button.setAttribute("aria-label", label);
    button.firstElementChild.textContent = label;
    button.lastElementChild.textContent = actual ? "Fit" : "1:1";
  }
  function fit() {
    setActual(false);
    area.scrollTo(0, 0);
  }
  button.onclick = () => {
    if (area.hasAttribute("data-actual-size")) fit();
    else {
      setActual(true);
      area.focus({ preventScroll: true });
    }
  };
  return {
    fit,
    sync(image) {
      if (!image?.naturalWidth || !area.clientWidth || !area.clientHeight) return;
      button.hidden = image.naturalWidth <= area.clientWidth && image.naturalHeight <= area.clientHeight;
      if (button.hidden) fit();
    },
  };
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
