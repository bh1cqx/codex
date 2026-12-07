import { DEFAULT_VIEWER } from "./daemon.js";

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
