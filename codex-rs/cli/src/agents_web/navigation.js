import { selectionMarkdown } from "./copy-markdown.js";
import { installFindSelection } from "./viewer-display.js";
import { readPickLink } from "./diff.js";
import { inlineMarkdownTokens } from "./file-citations.js";
import {
  canAcceptCatalogInput,
  exactSessionId,
  excerptDisplayEnd,
  SESSION_COLORS,
  turnViewId,
} from "./daemon.js";

const byId = (id) => document.getElementById(id);

const shortDate = { month: "short", day: "numeric" };
let monthDay, monthDayYear, clockMinutes, clockSeconds, sampleTimeFormat;

export function resetLocalTimeFormats() {
  monthDay = monthDayYear = clockMinutes = clockSeconds = sampleTimeFormat = undefined;
}

export function localDateLabel(date, today) {
  const format =
    date.getFullYear() === today.getFullYear()
      ? (monthDay ??= new Intl.DateTimeFormat(undefined, shortDate))
      : (monthDayYear ??= new Intl.DateTimeFormat(undefined, {
          ...shortDate,
          year: "numeric",
        }));
  return format.format(date);
}

export function localTimeLabel(
  date,
  today = new Date(Date.now()),
  seconds = false,
) {
  const format = seconds
    ? (clockSeconds ??= new Intl.DateTimeFormat(undefined, {
        timeStyle: "medium",
      }))
    : (clockMinutes ??= new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
      }));
  const clock = format.format(date);
  return date.toDateString() === today.toDateString()
    ? clock
    : `${localDateLabel(date, today)} · ${clock}`;
}

export function isCompositionKey(event) {
  // Key code 229 also covers keystrokes just outside the composition events.
  return event.isComposing || event.keyCode === 229;
}

export function scrollByPage(scroller, index, step, rowAt, height = scroller.clientHeight) {
  const first = rowAt(index);
  if (!first) return index;
  const start = first.getBoundingClientRect().top;
  let target = index;
  let offset = 0;
  for (let row = rowAt(target + step); row; row = rowAt(target + step)) {
    const distance = row.getBoundingClientRect().top - start;
    if (target !== index && Math.abs(distance) >= height) break;
    target += step;
    offset = distance;
  }
  if (offset) scroller.scrollTop += offset;
  return target;
}

export function catalogRowTop(row, catalog) {
  return (
    row.getBoundingClientRect().top -
    catalog.getBoundingClientRect().top +
    catalog.scrollTop
  );
}

export function focusCatalogBoundary(list, target) {
  const scroller = list.closest("#catalog") ?? document.scrollingElement;
  target.focus({ preventScroll: true });
  const interaction = new AbortController();
  const events = { capture: true, passive: true, signal: interaction.signal };
  const resize = new ResizeObserver(reveal);
  let lastScroll, lastPosition;
  function stop() {
    resize.disconnect();
    interaction.abort();
  }
  function scrolledAway() {
    const scroll = scroller.scrollTop;
    if (lastScroll === undefined || scroll === lastScroll) return false;
    const shift = catalogRowTop(target, scroller) - lastPosition;
    if (scroll !== 0 && Math.abs(scroll - lastScroll) <= Math.abs(shift) + 1)
      return false;
    // Scroll anchoring can adjust a fully visible endpoint before later rows resize.
    const row = target.getBoundingClientRect();
    const pane = scroller.getBoundingClientRect();
    return scroll === 0 || row.top < pane.top - 1 || row.bottom > pane.bottom + 1;
  }
  function reveal() {
    if (
      document.activeElement !== target ||
      !list.contains(target) ||
      scrolledAway()
    ) {
      stop();
      return;
    }
    target.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    lastScroll = scroller.scrollTop;
    lastPosition = catalogRowTop(target, scroller);
  }
  for (const type of [
    "keydown",
    "pointerdown",
    "wheel",
    "touchstart",
    "focusin",
  ]) {
    document.addEventListener(type, stop, events);
  }
  scroller.addEventListener(
    "scroll",
    () => {
      if (scrolledAway()) stop();
    },
    events,
  );
  // Offscreen rows and the floating filter buttons can resize after a long jump.
  resize.observe(list);
  const jumpButtons = list.parentElement.querySelector(".catalog-jump-slot");
  if (jumpButtons) resize.observe(jumpButtons);
  reveal();
}

export function installDiffNavigation() {
  const panel = byId("diff-panel");
  const phone = matchMedia("(max-width: 640px)");
  const inline = () => panel.hasAttribute("data-duo-inline");
  const compact = () => phone.matches || inline();
  const popout = byId("diff-popout");
  const buttons = {
    files: byId("diff-files-toggle"),
    options: byId("diff-options-toggle"),
  };
  let active,
    openingWithSlash = false;

  function close(restoreFocus = false) {
    if (!active) return;
    const button = buttons[active];
    active = null;
    delete panel.dataset.mobileMenu;
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus && (panel.open || inline())) button.focus({ preventScroll: true });
  }
  for (const [name, button] of Object.entries(buttons)) {
    button.onkeydown = (event) => {
      if (event.key === "Enter" && event.repeat) event.preventDefault();
    };
    button.onclick = (event) => {
      const wasOpen = active === name;
      close();
      if (wasOpen || !compact()) return;
      active = name;
      panel.dataset.mobileMenu = name;
      button.setAttribute("aria-expanded", "true");
      if (!event.detail)
        byId(name === "files" ? "diff-all" : "diff-layout").focus({
          preventScroll: true,
        });
    };
  }
  panel.addEventListener("keydown", (event) => {
    if (
      event.key !== "/" ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      isCompositionKey(event) ||
      event.target.closest("dialog") !== panel
    )
      return;
    if (event.repeat) {
      if (openingWithSlash && event.target === byId("diff-filter"))
        event.preventDefault();
      return;
    }
    openingWithSlash = false;
    if (event.target.closest("input,textarea,select,[contenteditable=true]"))
      return;
    event.preventDefault();
    openingWithSlash = true;
    if (compact() && active !== "files") buttons.files.click();
    byId("diff-filter").focus({ preventScroll: true });
  });
  window.addEventListener("keyup", (event) => {
    if (event.key === "/" || event.code === "Slash") openingWithSlash = false;
  });
  window.addEventListener("blur", () => {
    openingWithSlash = false;
  });
  panel.addEventListener("pointerdown", (event) => {
    if (!active) return;
    const button = buttons[active];
    const menu = byId(button.getAttribute("aria-controls"));
    if (!menu.contains(event.target) && !button.contains(event.target)) close();
  });
  panel.addEventListener(
    "cancel",
    (event) => {
      if (!active) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    },
    true,
  );
  panel.addEventListener("diffcontextchange", () => close(true));
  panel.addEventListener("close", () => close());
  function toggleFor(control) {
    return Object.values(buttons).find((button) =>
      byId(button.getAttribute("aria-controls")).contains(control),
    );
  }
  // A browser can blur a control hidden by the media query before notifying resize().
  panel.addEventListener("focusout", (event) => {
    if (
      panel.open &&
      compact() &&
      !event.relatedTarget &&
      !event.target.getClientRects().length
    )
      toggleFor(event.target)?.focus({ preventScroll: true });
  });
  function resize() {
    const focused = document.activeElement;
    const owner = toggleFor(focused);
    let restore;
    if (compact()) {
      byId("diff-options").append(popout);
      if (focused === popout)
        restore = active === "options" ? popout : buttons.options;
      else if (!active) restore = owner;
    } else {
      close();
      byId("diff-close").before(popout);
      if (focused === popout) restore = popout;
    }
    if (panel.open || inline()) restore?.focus({ preventScroll: true });
  }
  panel.addEventListener("diffpresentationchange", () => {
    close();
    resize();
  });
  phone.addEventListener("change", resize);
  resize();
}

// A reported pair of viewport segments takes priority over the manual touch layout.
export function installDuoLayout({ enabled, onDiff, onChange }) {
  const root = document.documentElement;
  const workspace = byId("workspace");
  const controls = byId("duo-layout");
  const slot = byId("duo-diff");
  const coarse = matchMedia("(pointer: coarse)");
  const columns = matchMedia("(horizontal-viewport-segments: 2)");
  const rows = matchMedia("(vertical-viewport-segments: 2)");
  const modes = ["sessions-chat", "chat-diff", "chat-only"];
  const preferenceKey = "codex-duo-layout";
  const postureKey = "codex-duo-modes";
  let manual = false;
  let choices = {};
  let posture = "landscape";
  let current = null;
  let active = false;
  let observedWidth, postureHeight, keyboardInset = false;
  let wasFocused;
  try {
    manual = localStorage.getItem(preferenceKey) === "1";
    const saved = JSON.parse(sessionStorage.getItem(postureKey) || "{}");
    if (saved && typeof saved === "object") choices = saved;
  } catch {}
  function sync(reading) {
    const vertical = columns.matches;
    const horizontal = rows.matches;
    const segments = vertical || horizontal;
    // A software keyboard can change both viewport height and its reported orientation.
    const manualTouch = enabled && manual && coarse.matches && !segments;
    if (!active && (!enabled || (!segments && !manualTouch))) return;
    const width = root.clientWidth, height = root.clientHeight;
    const editor = document.activeElement;
    const editing = editor?.matches("textarea:read-write, input:read-write") || editor?.isContentEditable;
    if (manualTouch && width === observedWidth && height < postureHeight &&
        (keyboardInset || (reading && current && editing))) {
      keyboardInset = true;
    } else {
      observedWidth = width;
      postureHeight = height;
      keyboardInset = false;
    }
    active = enabled && (segments || manualTouch) &&
      (segments || (width >= 600 && Math.min(width, postureHeight) >= 480));
    const spans = window.viewport?.segments || window.visualViewport?.segments;
    const paneFits = !segments || !spans || spans.length !== 2 ||
      [...spans].every((pane) => pane.width >= 300);
    if (vertical) posture = "landscape";
    else if (horizontal) posture = "portrait";
    else if (Math.abs(width - postureHeight) > 16)
      posture = width > postureHeight ? "landscape" : "portrait";
    let mode = active && reading
      ? choices[posture] || (posture === "portrait" ? "chat-only" : "sessions-chat")
      : null;
    const pair = width >= 640 && paneFits;
    if (mode && (!modes.includes(mode) || !pair)) mode = "chat-only";
    root.toggleAttribute("data-duo", active);
    if (segments && active) root.dataset.duoSegments = vertical ? "columns" : "rows";
    else delete root.dataset.duoSegments;
    controls.hidden = !mode;
    for (const button of controls.children) {
      button.disabled = !pair && button.dataset.mode !== "chat-only";
      button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    }
    if (current === mode) return;
    const focus = document.activeElement;
    const hiddenControl = focus?.closest("#catalog, #session-divider, #duo-diff, #duo-layout");
    if (hiddenControl) wasFocused = focus;
    const wasDiff = current === "chat-diff";
    current = mode;
    if (mode) workspace.dataset.duoMode = mode;
    else delete workspace.dataset.duoMode;
    slot.hidden = mode !== "chat-diff";
    if (wasDiff !== !slot.hidden) onDiff(!slot.hidden);
    if (wasFocused && !wasFocused.getClientRects().length &&
        (focus === wasFocused || focus === document.body) && reading) {
      const next = mode ? controls.querySelector('[aria-pressed="true"]') : byId("back");
      next?.focus({ preventScroll: true });
    }
    wasFocused = null;
  }
  controls.onclick = (event) => {
    const button = event.target.closest("button[data-mode]");
    if (!current || !button || button.disabled) return;
    choices[posture] = button.dataset.mode;
    try { sessionStorage.setItem(postureKey, JSON.stringify(choices)); } catch {}
    onChange();
  };
  new ResizeObserver(([entry]) => {
    if (rows.matches) root.style.setProperty("--duo-header-height", `${entry.borderBoxSize[0].blockSize}px`);
  }).observe(byId("workspace-bar"));
  for (const q of [coarse, columns, rows]) q.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  window.addEventListener("storage", (event) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    manual = event.newValue === "1";
    onChange();
  });
  return {
    sync,
    get mode() { return current; },
    get active() { return active; },
    get canChoose() { return enabled && coarse.matches; },
    get tracksReading() { return enabled && (columns.matches || rows.matches || (manual && coarse.matches)); },
    prepareSetting(body) {
      const section = body.querySelector("#duo-device-setting");
      section.hidden = !enabled || !coarse.matches || columns.matches || rows.matches;
      const toggle = section.querySelector("input");
      toggle.checked = manual;
      toggle.oninput = (event) => {
        event.stopPropagation();
        manual = toggle.checked;
        try {
          if (manual) localStorage.setItem(preferenceKey, "1");
          else localStorage.removeItem(preferenceKey);
        } catch {}
        onChange();
      };
    },
  };
}

export function installSessionDivider({ getState, save, onError }) {
  const workspace = byId("workspace");
  const catalog = byId("catalog");
  const divider = byId("session-divider");
  let drag = null;
  let desired; // undefined follows the host; null requests the responsive default.
  let saving = false;
  let appliedWidth;

  function bounds() {
    const style = getComputedStyle(workspace);
    return {
      min: parseFloat(style.getPropertyValue("--session-list-min")),
      max: Math.min(
        4096,
        workspace.clientWidth -
          parseFloat(style.getPropertyValue("--conversation-min")),
      ),
    };
  }

  function allowed() {
    const state = getState();
    return (
      state?.connection === "connected" &&
      Boolean(state.preferences) &&
      !state.preferencesError
    );
  }

  function show(width) {
    if (width === appliedWidth) return;
    appliedWidth = width;
    if (width == null) workspace.style.removeProperty("--session-list-width");
    else workspace.style.setProperty("--session-list-width", `${width}px`);
  }
  function sync() {
    if (drag) {
      if (!allowed() || !divider.getClientRects().length) finish(false);
      return;
    }
    show(
      desired !== undefined
        ? desired
        : getState()?.preferences?.sessionListWidth,
    );
    if (!divider.getClientRects().length) return;
    const { min, max } = bounds();
    const now = Math.round(catalog.getBoundingClientRect().width);
    divider.setAttribute("aria-valuemin", min);
    divider.setAttribute("aria-valuemax", max);
    divider.setAttribute("aria-valuenow", now);
    divider.setAttribute("aria-valuetext", `${now} pixels`);
    divider.setAttribute("aria-disabled", String(!allowed()));
  }

  async function commit(width) {
    desired = width;
    sync();
    if (saving) return;
    saving = true;
    try {
      while (desired !== undefined) {
        const next = desired;
        if (next !== (getState()?.preferences?.sessionListWidth ?? null))
          await save(next);
        if (next === desired) desired = undefined;
      }
    } catch (error) {
      desired = undefined;
      onError(error);
    } finally {
      saving = false;
      sync();
    }
  }

  function move(clientX) {
    const width = Math.max(
      drag.min,
      Math.min(drag.max, Math.round(drag.startWidth + clientX - drag.startX)),
    );
    if (width !== drag.width) {
      drag.width = width;
      show(width);
      divider.setAttribute("aria-valuenow", width);
      divider.setAttribute("aria-valuetext", `${width} pixels`);
    }
  }
  function finish(accept) {
    if (!drag) return;
    const { pointerId, startWidth, width } = drag;
    drag = null;
    workspace.classList.remove("resizing-session-list");
    if (divider.hasPointerCapture(pointerId))
      divider.releasePointerCapture(pointerId);
    if (
      accept &&
      width !== startWidth &&
      allowed() &&
      divider.getClientRects().length
    )
      void commit(width);
    else sync();
  }
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary || drag || !allowed()) return;
    event.preventDefault();
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(event.pointerId);
    const width = Math.round(catalog.getBoundingClientRect().width);
    drag = {
      ...bounds(),
      containerWidth: workspace.clientWidth,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      width,
    };
    workspace.classList.add("resizing-session-list");
  });
  divider.addEventListener("pointermove", (event) => {
    if (event.pointerId === drag?.pointerId) move(event.clientX);
  });
  divider.addEventListener("pointerup", (event) => {
    if (event.pointerId !== drag?.pointerId) return;
    move(event.clientX);
    finish(true);
  });
  for (const name of ["pointercancel", "lostpointercapture"]) {
    divider.addEventListener(name, (event) => {
      if (event.pointerId === drag?.pointerId) finish(false);
    });
  }
  window.addEventListener("blur", () => finish(false));
  divider.addEventListener("dblclick", () => {
    if (!drag && allowed()) void commit(null);
  });
  divider.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drag) {
      event.preventDefault();
      finish(false);
      return;
    }
    if (drag || !allowed() || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const { min, max } = bounds();
    const width = Math.round(catalog.getBoundingClientRect().width);
    const keys = {
      ArrowLeft: width - 16,
      ArrowRight: width + 16,
      Home: min,
      End: max,
      Enter: null,
    };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    const next = keys[event.key];
    if (next === null) void commit(null);
    else {
      const clamped = Math.max(min, Math.min(max, next));
      if (clamped !== width) void commit(clamped);
    }
  });
  const observer = new ResizeObserver(() => {
    if (drag && workspace.clientWidth !== drag.containerWidth) finish(false);
    if (drag || workspace.classList.contains("reading")) sync();
  });
  observer.observe(workspace);
  observer.observe(catalog);
  observer.observe(divider);
  return () => {
    const disabled = !allowed();
    if (drag && disabled) finish(false);
    if (!drag) show(desired !== undefined ? desired : getState()?.preferences?.sessionListWidth);
    if (divider.getAttribute("aria-disabled") !== String(disabled))
      divider.setAttribute("aria-disabled", String(disabled));
  };
}

function menuViewport() {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? document.documentElement.clientWidth;
  const height = viewport?.height ?? document.documentElement.clientHeight;
  return {
    left: left + 4,
    top: top + 4,
    right: left + Math.min(width, window.innerWidth > 0 ? window.innerWidth : width) - 4,
    bottom: top + Math.min(height, window.innerHeight > 0 ? window.innerHeight : height) - 4,
  };
}

// A mobile window can shrink before its layout or visual viewport emits a resize event.
function watchOpenMenuSize(menu, resize) {
  let width = window.innerWidth, height = window.innerHeight;
  let frame = requestAnimationFrame(check);
  function check() {
    if (menu.hidden) return;
    if (window.innerWidth !== width || window.innerHeight !== height) {
      width = window.innerWidth;
      height = window.innerHeight;
      resize();
    }
    if (!menu.hidden) frame = requestAnimationFrame(check);
  }
  return () => cancelAnimationFrame(frame);
}

export function placeContextMenu(menu, { x, y, endAligned = false }) {
  const { left, top, right, bottom } = menuViewport();
  const focused = document.activeElement;
  const choice = menu.contains(focused) && focused.getBoundingClientRect();
  const before = choice && menu.getBoundingClientRect();
  const wasVisible =
    choice && choice.bottom > before.top && choice.top < before.bottom;
  menu.style.setProperty("--menu-width", `${right - left}px`);
  menu.style.maxHeight = `${bottom - top}px`;
  const width = menu.offsetWidth;
  menu.style.left = `${Math.max(left, Math.min(endAligned ? x - width : x, right - width))}px`;
  menu.style.top = `${Math.max(top, Math.min(y, bottom - menu.offsetHeight))}px`;
  if (wasVisible) revealListItem(menu, focused);
}

export function revealListItem(list, item) {
  const choice = item.getBoundingClientRect();
  const top = list.getBoundingClientRect().top + list.clientTop;
  const bottom = top + list.clientHeight;
  if (choice.bottom > bottom) list.scrollTop += choice.bottom - bottom;
  else if (choice.top < top) list.scrollTop -= top - choice.top;
}

export function installDialogMenu(trigger, menu, { activate, owner, first }) {
  const dialog = trigger.closest("dialog");
  function place() {
    if (menu.hidden) return;
    const box = trigger.getBoundingClientRect();
    placeContextMenu(menu, { x: box.right, y: box.bottom + 4, endAligned: true });
  }
  const resize = new ResizeObserver(place);
  function close(restore = false) {
    if (menu.hidden) return false;
    resize.disconnect();
    window.visualViewport?.removeEventListener("resize", place);
    if (menu.matches(":popover-open")) menu.hidePopover();
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restore) trigger.focus({ preventScroll: true });
    return true;
  }
  const resetKeys = installMenuKeys(menu, close);
  activate(trigger, () => {
    if (close(true) || !dialog.open || !owner()) return;
    const choice = first();
    if (!choice) return;
    resetKeys();
    menu.hidden = false;
    menu.showPopover();
    place();
    resize.observe(dialog);
    window.visualViewport?.addEventListener("resize", place);
    trigger.setAttribute("aria-expanded", "true");
    choice.focus({ preventScroll: true });
  }, owner);
  function dismissOutside(event) {
    if (!trigger.parentElement.contains(event.target)) close();
  }
  dialog.addEventListener("pointerdown", dismissOutside);
  dialog.addEventListener("focusin", dismissOutside);
  return close;
}

export function downloadTextFile(content, filename, type) {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function installSelectionCopy({
  getFormat,
  feedback,
  linkedFile,
  openFile,
  downloadFile,
}) {
  const menu = byId("selection-menu");
  const diff = byId("diff-panel");
  const preview = byId("file-preview");
  const items = [...menu.querySelectorAll("button")];
  let saved, opener, keyboardSelectAll;

  function selection(target) {
    const root =
      target.closest("#file-preview[open], #diff-panel[open], #diff-panel[data-duo-inline]") ??
      byId("conversation");
    if (
      root.hidden ||
      !root.contains(target) ||
      byId("dialog").open ||
      byId("navigator").open
    )
      return null;
    const field = target.closest("input:not([type=password]), textarea");
    if (target.closest("input[type=password]")) return null;
    if (field) {
      if (
        field.selectionStart == null ||
        field.selectionStart === field.selectionEnd
      )
        return null;
      const raw = field.value.slice(field.selectionStart, field.selectionEnd);
      return { raw, root, field };
    }
    const active = window.getSelection();
    if (!active || active.isCollapsed || !active.rangeCount) return null;
    const ranges = Array.from({ length: active.rangeCount }, (_, i) =>
      active.getRangeAt(i),
    );
    if (
      !ranges.every(
        (r) => root.contains(r.startContainer) && root.contains(r.endContainer),
      )
    )
      return null;
    const output = target.closest(".command-output, .hook-prompt dd");
    // Chromium can omit the final newline of preformatted text from a rendered selection.
    const raw =
      ranges.length === 1 && output?.contains(ranges[0].commonAncestorContainer)
        ? ranges[0].toString()
        : active.toString();
    return raw ? { raw, root, ranges } : null;
  }
  function markdown(pick) {
    return pick.field
      ? pick.raw
      : pick.ranges
          .map((range) => selectionMarkdown(pick.root, range))
          .join("\n\n") || pick.raw;
  }
  function dismiss(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    saved?.observer?.disconnect();
    saved = null;
    if (restoreFocus && opener?.isConnected)
      opener.focus({ preventScroll: true });
    opener = null;
  }
  function currentSelection() {
    if (!saved) return null;
    const { root, route, link } = saved;
    if (
      location.href !== route ||
      root.hidden ||
      (root.localName === "dialog" && !root.open && !root.hasAttribute("data-duo-inline")) ||
      byId("dialog").open ||
      byId("navigator").open ||
      (root !== preview && preview.open) ||
      (root !== preview && root !== diff && diff.open)
    ) {
      dismiss();
      return null;
    }
    if (
      saved.file &&
      (!root.contains(link) ||
        link.href !== saved.href ||
        link.dataset.localPath !== saved.path ||
        !link.getClientRects().length)
    ) {
      saved.file = null;
      saved.observer.disconnect();
      if (document.activeElement?.dataset.fileAction)
        items[0].focus({ preventScroll: true });
      for (const item of items) if (item.dataset.fileAction) item.hidden = true;
      placeContextMenu(menu, saved.point);
    }
    return saved;
  }
  function fit() {
    const pick = currentSelection();
    if (pick) placeContextMenu(menu, pick.point);
  }
  function open(pick, point, target) {
    dismiss();
    // Freeze both strings before menu focus or a streamed update can change the DOM selection.
    const link = target.closest?.("a[data-local-path]");
    const file = linkedFile(link);
    saved = {
      raw: pick.raw,
      markdown: markdown(pick),
      file,
      link,
      root: pick.root,
      route: location.href,
      point,
      href: link?.href,
      path: link?.dataset.localPath,
    };
    if (file) {
      const observer = new MutationObserver(currentSelection);
      saved.observer = observer;
      observer.observe(pick.root, { childList: true, subtree: true });
      observer.observe(link, {
        attributes: true,
        attributeFilter: ["href", "data-local-path"],
      });
    }
    for (const button of items)
      if (button.dataset.fileAction) button.hidden = !file;
    opener = pick.field ?? document.activeElement;
    (pick.root.localName === "dialog" ? pick.root : document.body).append(menu);
    menu.hidden = false;
    placeContextMenu(menu, point);
    items[0].focus({ preventScroll: true });
  }
  document.addEventListener("contextmenu", (event) => {
    if (menu.contains(event.target)) {
      event.preventDefault();
      return;
    }
    dismiss();
    const pick = selection(event.target);
    if (!pick) return;
    // Touch Chromium requests a menu after the keyboard selects an editable field.
    if (
      pick.field &&
      pick.field === keyboardSelectAll &&
      !pick.field.readOnly &&
      event.pointerType === "touch" &&
      event.button === -1
    ) {
      keyboardSelectAll = null;
      event.preventDefault();
      return;
    }
    const x = event.clientX,
      y = event.clientY;
    if (
      !pick.field &&
      !pick.ranges.some((r) =>
        Array.from(r.getClientRects()).some(
          (rect) =>
            rect.width > 0 &&
            x >= rect.left &&
            x <= rect.right &&
            y >= rect.top &&
            y <= rect.bottom,
        ),
      )
    )
      return;
    event.preventDefault();
    open(pick, { x, y }, event.target);
  });
  document.addEventListener("copy", (event) => {
    if (event.defaultPrevented || !event.clipboardData) return;
    const format = getFormat();
    if (saved && !currentSelection()) return;
    let text = saved?.[format];
    if (text == null) {
      const field = document.activeElement;
      if (
        field?.matches(
          "input, textarea, [contenteditable]:not([contenteditable=false])",
        ) ||
        field?.isContentEditable
      )
        return;
      const anchor = window.getSelection()?.anchorNode;
      const pick =
        anchor &&
        selection(
          anchor.nodeType === Node.ELEMENT_NODE ? anchor : anchor.parentElement,
        );
      if (!pick) return;
      text = format === "markdown" ? markdown(pick) : pick.raw;
    }
    event.clipboardData.setData("text/plain", text);
    if (format === "markdown")
      event.clipboardData.setData("text/markdown", text);
    event.preventDefault();
  });
  menu.addEventListener("click", async (event) => {
    if (!currentSelection()) return;
    const fileAction =
      event.target.closest("[data-file-action]")?.dataset.fileAction;
    if (fileAction && saved?.file) {
      const { file } = saved;
      dismiss(true);
      if (fileAction === "open") openFile(file);
      else await downloadFile(file).catch((error) => feedback(error.message));
      return;
    }
    const item = event.target.closest("[data-format]");
    if (!item || !saved) return;
    const text = saved[item.dataset.format];
    dismiss(true);
    try {
      if (navigator.clipboard?.writeText)
        await navigator.clipboard.writeText(text);
      else {
        const transfer = (event) => {
          event.clipboardData.setData("text/plain", text);
          event.preventDefault();
        };
        document.addEventListener("copy", transfer, true);
        try {
          if (!document.execCommand("copy"))
            throw new Error("Copy unavailable");
        } finally {
          document.removeEventListener("copy", transfer, true);
        }
      }
      feedback(
        item.dataset.format === "markdown"
          ? "Markdown copied"
          : "Raw text copied",
      );
    } catch {
      feedback(
        "Clipboard access was blocked. Use your browser’s copy shortcut.",
      );
    }
  });
  document.addEventListener("keydown", (event) => {
    keyboardSelectAll =
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "a"
        ? event.target
        : null;
    if (
      !event.defaultPrevented &&
      !isCompositionKey(event) &&
      keyboardSelectAll?.matches?.(".tool .command-output")
    ) {
      const text = keyboardSelectAll.firstChild;
      if (text?.nodeType === Node.TEXT_NODE) {
        event.preventDefault();
        getSelection().setBaseAndExtent(text, 0, text, text.length);
      }
      return;
    }
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
      return;
    const pick = selection(event.target);
    if (!pick) return;
    const box = (pick.field ?? pick.ranges[0]).getBoundingClientRect();
    event.preventDefault();
    open(pick, { x: box.left, y: box.bottom }, event.target);
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      dismiss(true);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
      return;
    }
    const options = items.filter((button) => !button.hidden);
    const index = options.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % options.length,
      ArrowUp: (index - 1 + options.length) % options.length,
      Home: 0,
      End: options.length - 1,
    }[event.key];
    if (next == null) return;
    event.preventDefault();
    options[next].focus();
  });
  for (const name of ["pointerdown", "focusin"])
    document.addEventListener(
      name,
      (event) => {
        keyboardSelectAll = null;
        if (!menu.contains(event.target)) dismiss();
      },
      true,
    );
  // A streamed edit can scroll the transcript while the reader chooses a copy format.
  for (const name of ["wheel", "touchmove"])
    document.addEventListener(
      name,
      (event) => {
        if (!menu.contains(event.target)) dismiss();
      },
      { capture: true, passive: true },
    );
  document.addEventListener("close", () => dismiss(), true);
  window.addEventListener("blur", () => dismiss());
  window.addEventListener("resize", fit);
  window.visualViewport?.addEventListener("resize", fit);
  window.visualViewport?.addEventListener("scroll", fit);
  window.addEventListener("popstate", currentSelection);
  return dismiss;
}

const menuChoices =
  ':is([role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]):not([hidden]):not(:disabled)';

function sessionColorsMenu({ current, apply }, targets, dismiss, place) {
  const group = document.createElement("div");
  group.className = "session-color-menu";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Session color");
  const caption = document.createElement("div");
  caption.className = "session-color-caption";
  const grid = document.createElement("div");
  grid.className = "session-color-options";
  const error = document.createElement("p");
  error.setAttribute("role", "alert");
  error.hidden = true;
  group.append(caption, grid, error);
  let saving = false;
  function sync() {
    const color = current(targets());
    const title =
      color === "mixed" ? "Session color · Mixed colors" : "Session color";
    if (caption.textContent !== title) caption.textContent = title;
    for (const item of grid.children)
      item.setAttribute("aria-checked", String(item.dataset.color === color));
  }
  for (const color of ["none", ...SESSION_COLORS]) {
    const label = color[0].toUpperCase() + color.slice(1);
    const item = document.createElement("button");
    item.type = "button";
    item.tabIndex = -1;
    item.dataset.color = color;
    item.title = label;
    item.setAttribute("aria-label", label);
    item.setAttribute("role", "menuitemradio");
    const swatch = document.createElement("span");
    swatch.className = "session-color-swatch";
    swatch.dataset.color = color;
    swatch.setAttribute("aria-hidden", "true");
    item.append(swatch);
    item.onclick = async () => {
      const ids = targets();
      if (saving || !ids.length) return;
      if (current(ids) === color) return dismiss(true);
      saving = true;
      error.hidden = true;
      for (const button of grid.children)
        button.setAttribute("aria-disabled", "true");
      const stillOpen = () =>
        group.isConnected &&
        !group.closest("[hidden]") &&
        ids.join() === targets().join();
      try {
        await apply(ids, color === "none" ? null : color);
        if (stillOpen()) dismiss(true);
      } catch (problem) {
        if (stillOpen()) {
          error.textContent =
            problem.message || "Could not save the session color.";
          error.hidden = false;
          place?.();
        }
      } finally {
        saving = false;
        for (const button of grid.children)
          button.removeAttribute("aria-disabled");
      }
    };
    grid.append(item);
  }
  sync();
  return { group, sync };
}

export function installMenuKeys(menu, dismiss) {
  let prefix = "";
  let lastTyped = 0;
  menu.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      isCompositionKey(event) ||
      event.key === "Shift"
    )
      return;
    const printable =
      event.key.length === 1 &&
      event.key !== " " &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey;
    if (!printable) prefix = "";
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      dismiss(true);
      return;
    }
    const items = [...menu.querySelectorAll(menuChoices)];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    let next;
    const color = items[i]?.closest(".session-color-options");
    if (
      color &&
      ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
    ) {
      const choices = [...color.children];
      const from = choices.indexOf(items[i]);
      let target;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const step = event.key === "ArrowRight" ? 1 : -1;
        target = choices[(from + step + choices.length) % choices.length];
      } else {
        const columns =
          getComputedStyle(color).gridTemplateColumns.split(" ").length;
        const up = event.key === "ArrowUp";
        const adjacent = up
          ? items.indexOf(choices[0]) - 1
          : items.indexOf(choices.at(-1)) + 1;
        target =
          choices[from + (up ? -columns : columns)] ??
          items[(adjacent + items.length) % items.length];
      }
      event.preventDefault();
      target.focus();
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        next = (i + 1) % items.length;
        break;
      case "ArrowUp":
        next = (i + items.length - 1) % items.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      default: {
        if (!printable) return;
        const key = event.key.toLowerCase();
        const now = performance.now();
        if (now - lastTyped > 700) prefix = "";
        lastTyped = now;
        const find = (text, start) => {
          for (let offset = 0; offset < items.length; offset++) {
            const index = (start + offset) % items.length;
            const item = items[index];
            const label = item.getAttribute("aria-label") || item.textContent;
            if (
              item.getAttribute("aria-disabled") !== "true" &&
              label.trimStart().toLowerCase().startsWith(text)
            )
              return index;
          }
          return -1;
        };
        next =
          prefix && prefix !== key ? find(prefix + key, Math.max(i, 0)) : -1;
        if (next >= 0) prefix += key;
        else {
          next = find(key, i + 1);
          prefix = next < 0 ? "" : key;
        }
        if (next < 0) return;
        break;
      }
    }
    event.preventDefault();
    items[next].focus();
  });
  return () => {
    prefix = "";
  };
}

export function installStatusFilters() {
  const bar = byId("filters");
  const space = bar.parentElement;
  const more = byId("more-filters");
  const buttons = [...bar.querySelectorAll("button[data-filter]")];
  const options = buttons.map((button) => {
    const option = new Option("", button.dataset.filter);
    option.title = button.title;
    more.add(option);
    return option;
  });
  const phone = matchMedia("(max-width: 480px)");
  const optionSizing = CSS.supports("field-sizing", "content");
  let active = "all",
    eligible = [],
    signature;
  const activeButton = () =>
    buttons.find((button) => button.dataset.filter === active);
  let fitFrame;
  function scheduleFit() {
    if (fitFrame === undefined) fitFrame = requestAnimationFrame(fit);
  }
  function fit() {
    fitFrame = undefined;
    if (!eligible.length) return;
    const width = space.getBoundingClientRect().width;
    if (!width) return;
    const focused = document.activeElement;
    const focusedOverflow = focused === more && more.value === active;
    const current = activeButton();
    for (const button of buttons) button.toggleAttribute("hidden", !eligible.includes(button));
    const style = getComputedStyle(bar);
    const available =
      width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const gap = parseFloat(style.columnGap);
    const widths = eligible.map(
      (button) => button.getBoundingClientRect().width + gap,
    );
    let used = widths.reduce((sum, item) => sum + item, -gap);
    let shown = eligible.length;
    const limit = phone.matches ? 3 : shown;
    const overflow = used > available || shown > limit;
    more.toggleAttribute("hidden", !overflow);
    if (overflow) {
      // Fixed-size selects use the widest option. Content-sized selects use only the selected label.
      if (!optionSizing) {
        for (const option of options) {
          if (option.hidden) option.hidden = false;
        }
      }
      more.value = "";
      const defaultWidth = more.getBoundingClientRect().width;
      used += defaultWidth + gap;
      const trim = () => {
        while (shown && (used > available || shown > limit))
          used -= widths[--shown];
      };
      trim();
      if (eligible.indexOf(current) >= shown) {
        const selected = options[buttons.indexOf(current)];
        if (selected.hidden) selected.hidden = false;
        more.value = active;
        used += more.getBoundingClientRect().width - defaultWidth;
        trim();
      }
    }
    for (const [index, button] of buttons.entries()) {
      const visible = eligible.indexOf(button);
      button.toggleAttribute("hidden", visible < 0 || visible >= shown);
      const option = options[index];
      const hidden = !button.hidden || visible < 0;
      if (option.hidden !== hidden) option.hidden = hidden;
      // Native type-ahead can select a hidden option unless it is disabled.
      if (option.disabled !== hidden) option.disabled = hidden;
    }
    if (!overflow || !current.hidden) more.value = "";
    if (
      focused === more &&
      (more.hidden || (focusedOverflow && !current.hidden))
    ) {
      // Hiding an open native picker can commit another status during layout.
      activeButton().focus({ preventScroll: true });
    } else if (buttons.includes(focused) && focused.hidden)
      (eligible.includes(focused) || current.hidden ? more : current).focus({
        preventScroll: true,
      });
  }
  // Showing More can change the height of the observed filter row.
  const observer = new ResizeObserver(scheduleFit);
  observer.observe(space);
  observer.observe(buttons[0]);
  phone.addEventListener("change", scheduleFit);
  function sync(filter, draftAvailable, counts, draftHint, hasTerminals, hasRinging) {
    const next = JSON.stringify([filter, draftAvailable, counts, draftHint, hasTerminals, hasRinging]);
    if (signature === next) return;
    let refit = signature === undefined || active !== filter;
    signature = next;
    active = filter;
    const previousEligible = eligible;
    eligible = buttons.filter(
      ({ dataset: { filter: key } }) =>
        (key !== "drafts" || draftAvailable) &&
        (key !== "terminals" || hasTerminals || key === active) &&
        (key !== "ringing" || hasRinging || key === active) &&
        (key !== "failed" || counts.failed > 0 || key === active),
    );
    for (const [index, button] of buttons.entries()) {
      const key = button.dataset.filter;
      const value = String(counts[key]);
      const count = button.querySelector(".count");
      const previous = count.textContent;
      if (previous !== value) {
        // Badges use monospace digits. The selected overflow option uses the UI font.
        refit ||=
          previous.length !== value.length ||
          more.value === key ||
          (!more.hidden && !optionSizing);
        count.textContent = value;
      }
      const pressed = String(key === filter);
      if (button.getAttribute("aria-pressed") !== pressed)
        button.setAttribute("aria-pressed", pressed);
      const option = options[index];
      const label = `${button.firstChild.textContent.trim()} ${value}`;
      if (option.textContent !== label) option.textContent = label;
      if (key === "drafts") button.title = option.title = draftHint;
    }
    if (
      refit ||
      previousEligible.length !== eligible.length ||
      eligible.some((button, i) => previousEligible[i] !== button)
    )
      scheduleFit();
  }
  return {
    fit: scheduleFit,
    sync,
    isAvailable: (key) =>
      eligible.some((button) => button.dataset.filter === key),
  };
}

export function showSessionColor(marker, color) {
  marker.toggleAttribute("hidden", !color);
  if (marker.dataset.color === color) return;
  if (color) {
    marker.dataset.color = color;
    marker.title = `Session color: ${color}`;
    marker.setAttribute("aria-label", marker.title);
  } else {
    delete marker.dataset.color;
    marker.removeAttribute("title");
    marker.removeAttribute("aria-label");
  }
}

export function catalogColorLabel(value) {
  if (value === "none") return "No color";
  if (value === "any") return "Any color";
  return value ? value[0].toUpperCase() + value.slice(1) : "All sessions";
}

export function installCatalogColorFilter(onChange) {
  const catalog = byId("catalog");
  const trigger = byId("filter-color");
  const menu = byId("catalog-color-menu");
  const marker = trigger.querySelector(".session-color-swatch");
  for (const value of ["", "any", "none", ...SESSION_COLORS]) {
    const item = document.createElement("button");
    item.type = "button";
    item.tabIndex = -1;
    item.value = value;
    item.setAttribute("role", "menuitemradio");
    const label = catalogColorLabel(value);
    if (SESSION_COLORS.includes(value)) {
      const swatch = marker.cloneNode();
      swatch.hidden = false;
      swatch.dataset.color = value;
      item.append(swatch);
    }
    item.append(label);
    item.onclick = () => {
      if (!menu.matches(":popover-open") || !trigger.getClientRects().length)
        return;
      dismiss(true);
      onChange(value);
    };
    menu.append(item);
  }
  let selected, anchorBox;
  function sync(value) {
    if (selected === value) return;
    selected = value;
    for (const item of menu.children) {
      const checked = item.value === value;
      item.setAttribute("aria-checked", String(checked));
      if (checked) {
        trigger.dataset.colorLabel = item.textContent;
        trigger.title = `Filter by session color · ${item.textContent}`;
        trigger.setAttribute("aria-label", trigger.title);
      }
    }
    trigger.toggleAttribute("data-active", Boolean(value));
    marker.hidden = !SESSION_COLORS.includes(value);
    marker.dataset.color = value;
  }
  function dismiss(restore = false) {
    if (!menu.matches(":popover-open")) return;
    menu.hidePopover();
    if (restore) trigger.focus({ preventScroll: true });
  }
  function fit() {
    if (!menu.matches(":popover-open")) return;
    const box = trigger.getBoundingClientRect();
    const bounds = catalog.getBoundingClientRect();
    if (
      !box.width ||
      !box.height ||
      box.bottom <= bounds.top ||
      box.top >= bounds.bottom ||
      box.right <= bounds.left ||
      box.left >= bounds.right
    ) {
      dismiss();
      return;
    }
    anchorBox = box;
    placeContextMenu(menu, {
      x: box.right,
      y: box.bottom + 4,
      endAligned: true,
    });
  }
  function open() {
    resetTypeahead();
    menu.showPopover();
    fit();
    if (!menu.matches(":popover-open")) return;
    const checked = menu.querySelector('[aria-checked="true"]');
    checked.focus({ preventScroll: true });
    revealListItem(menu, checked);
  }
  trigger.onclick = (event) => {
    event.preventDefault();
    if (menu.matches(":popover-open")) dismiss(true);
    else open();
  };
  trigger.onkeydown = (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open();
  };
  const resetTypeahead = installMenuKeys(menu, dismiss);
  document.addEventListener("focusin", (event) => {
    if (
      menu.matches(":popover-open") &&
      event.target !== trigger &&
      !menu.contains(event.target)
    )
      dismiss();
  });
  catalog.addEventListener("scroll", () => {
    if (!anchorBox || !menu.matches(":popover-open")) return;
    const box = trigger.getBoundingClientRect();
    if (
      Math.abs(box.top - anchorBox.top) >= 1 ||
      Math.abs(box.left - anchorBox.left) >= 1
    )
      dismiss();
  });
  const resize = new ResizeObserver(fit);
  resize.observe(catalog);
  resize.observe(trigger);
  window.addEventListener("resize", fit);
  window.visualViewport?.addEventListener("resize", fit);
  window.visualViewport?.addEventListener("scroll", fit);
  sync("");
  return { sync, dismiss };
}

export function installHeaderActions({
  pinLabel,
  getThread,
  getSessionOrigin,
  canFindChildAgents,
  getAutoAnswer,
  getGoalLabel,
  canChangeDirectory,
  canExportConversation,
  canShowMcpTools,
  canReviewRecovery,
  canChooseStatusLine,
  canRevert,
  canShowOutline,
  isAnswersOnly,
  canBrowseWorking,
  sessionWindow,
  terminalEnabled,
  canOpenTerminalHere,
  canShowSessionTerminal,
  linkOnly,
  run,
  colorOptions,
}) {
  const trigger = byId("thread-actions");
  const menu = byId("thread-actions-menu");
  const items = [...menu.querySelectorAll("[data-action]")];
  const pin = menu.querySelector('[data-action="pin"]');
  let openedFor, colors, pressedPointer, press, releaseTimer, stopSizeWatch;
  function dismiss(restoreFocus = false) {
    if (menu.hidden) return;
    clearTimeout(releaseTimer);
    pressedPointer = null;
    stopSizeWatch?.();
    menu.hidden = true;
    colors?.group.remove();
    colors = null;
    openedFor = null;
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  function sync() {
    const thread = getThread();
    trigger.toggleAttribute("disabled", !thread);
    if (menu.hidden) return;
    const focused = document.activeElement;
    for (const item of items) {
      const action = item.dataset.action;
      if (action === "workspace-terminal") {
        item.hidden = !thread || !terminalEnabled;
        continue;
      }
      if (action === "terminal-here") {
        item.hidden = !thread || !canOpenTerminalHere?.();
        continue;
      }
      if (action === "session-terminal") {
        item.hidden = !thread || !canShowSessionTerminal?.();
        continue;
      }
      if (action === "preferences") {
        item.hidden = !sessionWindow;
        continue;
      }
      if (action === "child-agents") {
        item.hidden =
          !thread || sessionWindow || linkOnly() || !canFindChildAgents(thread.id);
        continue;
      }
      if (action === "fork-source" || action === "agent-parent") {
        item.hidden =
          !thread ||
          !getSessionOrigin(action === "agent-parent" ? "parent" : "source");
        continue;
      }
      if (action === "goal") {
        const label = thread && getGoalLabel();
        item.hidden = !label;
        if (label && item.textContent !== label) item.textContent = label;
        continue;
      }
      if (["turn-outline", "previous-answer", "next-answer", "answers-only"].includes(action)) {
        item.hidden = !thread || !canShowOutline();
        if (action === "answers-only") item.setAttribute("aria-checked", String(isAnswersOnly()));
        continue;
      }
      if (action === "export") {
        item.hidden = !thread || !canExportConversation?.();
        continue;
      }
      if (action === "mcp-tools") {
        item.hidden = !thread || !canShowMcpTools?.();
        continue;
      }
      if (action === "working-sessions") {
        item.hidden = !thread || sessionWindow || linkOnly() || !canBrowseWorking(thread);
        continue;
      }
      if (action === "statusline") {
        item.hidden = !thread || !canChooseStatusLine?.();
        continue;
      }
      if (action === "recover-history") {
        item.hidden = !thread || !canReviewRecovery?.();
        continue;
      }
      if (action === "revert") {
        item.hidden = !thread || !canRevert();
        continue;
      }
      if (action === "change-directory") {
        item.hidden = !thread || !canChangeDirectory?.(thread.id);
        continue;
      }
      if (action === "auto-answer") {
        const mode = getAutoAnswer();
        item.hidden = !thread || typeof mode?.enabled !== "boolean";
        item.disabled = Boolean(mode?.saving);
        item.setAttribute("aria-checked", String(mode?.enabled === true));
        const value = byId("auto-answer-value");
        const label = mode?.enabled ? "On" : "Off";
        if (value.textContent !== label) value.textContent = label;
        continue;
      }
      item.hidden =
        action !== "copy-link" &&
        action !== "background-commands" &&
        (linkOnly() || (sessionWindow && action !== "rename"));
    }
    if (openedFor && openedFor !== thread?.id) dismiss();
    const label = pinLabel(thread);
    if (!label) pin.hidden = true;
    else if (pin.textContent !== label) pin.textContent = label;
    colors?.sync();
    if (
      !menu.hidden &&
      menu.contains(focused) &&
      (focused.hidden || focused.disabled)
    ) {
      const choices = [...menu.querySelectorAll(menuChoices)];
      const target =
        choices.findLast(
          (item) =>
            focused.compareDocumentPosition(item) &
            Node.DOCUMENT_POSITION_PRECEDING,
        ) ?? choices[0];
      if (target) {
        target.focus({ preventScroll: true });
        revealListItem(menu, target);
        if (press?.choice === focused) press.focus = target;
      } else dismiss(true);
    }
  }
  function fitMenu() {
    if (menu.hidden) return;
    const { left, top, right, bottom } = menuViewport();
    const anchor = trigger.parentElement.getBoundingClientRect();
    menu.style.setProperty("--menu-width", `${right - left}px`);
    const end = Math.min(
      right,
      Math.max(left + menu.offsetWidth, anchor.right),
    );
    menu.style.right = `${anchor.right - end}px`;

    const below = Math.max(top, anchor.bottom + 3);
    const above = Math.min(bottom, anchor.top - 3);
    const composer = byId("composer").getBoundingClientRect();
    const overlapsComposer =
      composer.left < end && composer.right > end - menu.offsetWidth;
    const lowerEdge =
      overlapsComposer && composer.top >= below + 2 * anchor.height
        ? Math.min(bottom, composer.top)
        : bottom;
    const spaceBelow = lowerEdge - below;
    const openAbove =
      spaceBelow < menu.scrollHeight && above - top > spaceBelow;
    menu.style.maxHeight = `${openAbove ? above - top : spaceBelow}px`;
    menu.style.top = `${(openAbove ? above - menu.offsetHeight : below) - anchor.top}px`;
  }
  window.addEventListener("resize", fitMenu);
  window.visualViewport?.addEventListener("resize", fitMenu);
  window.visualViewport?.addEventListener("scroll", fitMenu);
  function open(last = false) {
    const thread = getThread();
    if (!thread) return;
    resetTypeahead();
    colors?.group.remove();
    openedFor = thread.id;
    menu.hidden = false;
    sync();
    stopSizeWatch?.();
    stopSizeWatch = watchOpenMenuSize(menu, fitMenu);
    if (!linkOnly()) {
      colors = sessionColorsMenu(
        colorOptions,
        () => (openedFor && openedFor === getThread()?.id ? [openedFor] : []),
        dismiss,
      );
      menu.querySelector('[data-action="fork"]').before(colors.group);
    }
    fitMenu();
    trigger.setAttribute("aria-expanded", "true");
    const choices = [...menu.querySelectorAll(menuChoices)];
    choices.at(last ? -1 : 0).focus();
  }
  trigger.onclick = () => (menu.hidden ? open() : dismiss(true));
  trigger.onkeydown = (event) => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    open(event.key === "ArrowUp");
  };
  menu.onclick = (event) => {
    const item = event.target.closest("[data-action]");
    const thread = getThread();
    if (
      menu.hidden ||
      !item ||
      item.hidden ||
      item.disabled ||
      !thread ||
      thread.id !== openedFor
    )
      return;
    dismiss(true);
    run(item, thread);
  };
  const resetTypeahead = installMenuKeys(menu, dismiss);
  for (const name of ["pointerdown", "click", "keydown", "focusin"])
    document.addEventListener(
      name,
      (event) => {
        if (name === "pointerdown" && event.isPrimary && event.button === 0) {
          press =
            !menu.hidden && menu.contains(event.target)
              ? { choice: event.target.closest("button") }
              : null;
        } else if (name === "click") {
          // A touch click can land on a different command after a live update.
          const original = press;
          press = null;
          if (
            original &&
            (event.detail || event.pointerType) &&
            (menu.hidden || event.target.closest("button") !== original.choice)
          ) {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (!menu.hidden && original.focus?.matches(menuChoices)) {
              original.focus.focus({ preventScroll: true });
              revealListItem(menu, original.focus);
            }
            return;
          }
        } else if (name === "keydown") press = null;
        if (menu.hidden) return;
        if (name === "focusin") {
          // Keep the clicked item available through a pointer's focus changes.
          if (pressedPointer != null || event.target.contains(menu)) return;
        } else {
          clearTimeout(releaseTimer);
          pressedPointer =
            name === "pointerdown" &&
            event.isPrimary &&
            event.button === 0 &&
            menu.contains(event.target)
              ? event.pointerId
              : null;
        }
        if (!trigger.parentElement.contains(event.target)) dismiss();
      },
      true,
    );
  document.addEventListener(
    "pointerup",
    (event) => {
      if (pressedPointer !== event.pointerId) return;
      // The browser may deliver focus and click after pointerup, or cancel the click.
      releaseTimer = setTimeout(() => {
        pressedPointer = null;
      }, 0);
    },
    true,
  );
  document.addEventListener("pointercancel", (event) => {
    if (event.pointerId === pressedPointer) pressedPointer = null;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) dismiss();
  });
  return sync;
}

export function installRowMenu(
  list,
  {
    actionsFor,
    run,
    icon,
    connected,
    listTmux,
    openTmux,
    selection,
    selectionTrigger,
    selectionFallback,
    captureSelection,
    pendingMenuOwner,
    clippedTitle,
    colorOptions,
    menu = byId("row-menu"),
    rowOrder,
    rowAttribute = "data-thread-id",
    moreSelector = ".row-more",
    fallbackFocus = byId("query"),
    scrollRoot = byId("catalog"),
  },
) {
  let id, opener, choices, pointerOffset, triggerBox, placementBox, tmuxGroup, colors;
  let selectionAtOpen, toolbarIds, keyboardAnchor, rowAnchor, stopSizeWatch;
  let checking, openedWhileChecking = false;
  const titleCaption = document.createElement("span");
  const commands = document.createElement("div");
  titleCaption.className = "menu-session-title";
  titleCaption.dir = "auto";
  titleCaption.setAttribute("aria-hidden", "true");
  let desktopInput = false;
  const desktopViewport = matchMedia("(min-width: 761px)");
  const entryFor = (target) => target.closest("li");
  const rowIn = (entry) => entry?.querySelector(`button[${rowAttribute}]`);
  const currentRow = () =>
    list.querySelector(`button[${rowAttribute}="${CSS.escape(id)}"]`);
  function triggerFor(row) {
    if (toolbarIds) return selectionTrigger;
    return opener === "more"
      ? row?.closest("li")?.querySelector(moreSelector)
      : row;
  }
  function setExpanded(row, expanded) {
    const triggers = toolbarIds
      ? [selectionTrigger]
      : [row, row?.closest("li")?.querySelector(moreSelector)];
    for (const trigger of triggers)
      trigger?.setAttribute("aria-expanded", String(expanded));
  }
  function place() {
    if (!placementBox) return;
    const { left, top, width, height } = placementBox;
    placeContextMenu(menu, {
      x: left + (pointerOffset ? Math.min(pointerOffset.x, width) : 0),
      y: top + (pointerOffset ? Math.min(pointerOffset.y, height) : height),
    });
  }
  function menuItem(key, label, symbol, activate) {
    const item = document.createElement("button");
    item.type = "button";
    item.tabIndex = -1;
    item.setAttribute("role", "menuitem");
    item.dataset.action = key;
    const text = document.createElement("span");
    text.textContent = label;
    item.append(icon(symbol), text);
    if ((key === "rename" || key === "preview") && !selection?.mode && !toolbarIds) {
      item.setAttribute("aria-label", label);
      const shortcut = document.createElement("kbd");
      shortcut.textContent = key === "preview" ? "P" : "F2";
      shortcut.setAttribute("aria-hidden", "true");
      item.append(shortcut);
    }
    item.onclick = () => {
      if (!id || !menu.contains(item)) return;
      const target = id;
      dismiss(true);
      activate(target);
    };
    return item;
  }
  async function loadTmux() {
    const group = document.createElement("div");
    tmuxGroup = group;
    group.className = "tmux-destinations";
    group.setAttribute("role", "group");
    group.setAttribute("aria-labelledby", "tmux-destinations-title");
    const heading = document.createElement("div");
    heading.id = "tmux-destinations-title";
    heading.textContent = "Open in tmux";
    const status = document.createElement("div");
    status.className = "tmux-list-status";
    status.setAttribute("role", "status");
    status.textContent = "Loading sessions…";
    group.append(heading, status);
    commands.append(group);
    place();
    try {
      const sessions = await listTmux();
      if (tmuxGroup !== group) return;
      if (sessions.length) {
        const names = new Set();
        const duplicates = new Set();
        for (const { name } of sessions) {
          if (names.has(name)) duplicates.add(name);
          names.add(name);
        }
        status.replaceWith(
          ...sessions.map(({ id: sessionId, name, serverName }) => {
            const destination =
              duplicates.has(name) && serverName
                ? `${name} (${serverName})`
                : name;
            const label = `Open in tmux ${destination}`;
            const item = menuItem(
              `tmux:${sessionId}`,
              label,
              "terminal",
              (threadId) => openTmux(threadId, sessionId, destination),
            );
            item.title = label;
            return item;
          }),
        );
      } else {
        status.textContent = "No tmux sessions";
      }
    } catch {
      if (tmuxGroup !== group) return;
      status.textContent = "Tmux sessions unavailable";
    }
    place();
  }
  function dismiss(restore = false) {
    if (!id) return;
    stopSizeWatch?.();
    const row = currentRow();
    let trigger = triggerFor(row);
    const lostToolbar =
      toolbarIds && (trigger.disabled || !trigger.getClientRects().length);
    if (lostToolbar) trigger = selectionFallback?.() || byId("select-sessions");
    setExpanded(row, false);
    id = null;
    checking = null;
    openedWhileChecking = false;
    triggerBox = placementBox = null;
    selectionAtOpen = null;
    toolbarIds = null;
    keyboardAnchor = null;
    rowAnchor = null;
    tmuxGroup = null;
    colors?.group.remove();
    colors = null;
    menu.hidden = true;
    titleCaption.remove();
    titleCaption.textContent = "";
    if (restore)
      (trigger || fallbackFocus).focus({ preventScroll: !lostToolbar });
  }
  function captureRowPosition() {
    if (!rowAnchor || !triggerBox) return;
    const row = currentRow();
    const box = triggerFor(row)?.getBoundingClientRect();
    if (
      box &&
      Math.abs(box.top - triggerBox.top) < 1 &&
      Math.abs(box.left - triggerBox.left) < 1
    ) {
      const parent = entryFor(row).parentElement;
      return { anchor: rowAnchor, top: scrollRoot.scrollTop, parent, order: rowOrder?.(parent) };
    }
  }
  function keptCatalogPosition(before, entry) {
    if (!before?.order?.has(id) || entry.parentElement !== before.parent) return false;
    const next = rowOrder(before.parent);
    if (!next?.has(id)) return false;
    // Compare the surviving sessions on either side of the opener across this list update.
    const preceding = new Set();
    let oldGroup, newGroup;
    for (const key of before.order.keys()) {
      if (key === id) break;
      if (key.startsWith("group/")) oldGroup = key;
      else if (next.has(key)) preceding.add(key);
    }
    for (const key of next.keys()) {
      if (key === id) break;
      if (key.startsWith("group/")) newGroup = key;
      else if (before.order.has(key) && !preceding.delete(key)) return false;
    }
    return !preceding.size && (!oldGroup || !newGroup || oldGroup === newGroup);
  }
  function finishRowLayout(before) {
    if (before && rowAnchor === before.anchor)
      dismissIfMoved(currentRow(), true, false, false, before);
  }
  function dismissIfMoved(
    row,
    restoreFocus,
    resized = false,
    followLayout = false,
    beforeLayout,
  ) {
    if (!triggerBox) return false;
    const box = triggerFor(row)?.getBoundingClientRect();
    const view = scrollRoot.getBoundingClientRect();
    const visible =
      box?.width > 0 &&
      box.height > 0 &&
      box.bottom > view.top &&
      box.top < view.bottom &&
      box.right > view.left &&
      box.left < view.right;
    // Scroll compensation can move the opener by a fraction of a CSS pixel.
    const moved =
      visible &&
      (Math.abs(box.left - triggerBox.left) >= 1 ||
        Math.abs(box.top - triggerBox.top) >= 1);
    const sameKeyboardAnchor =
      keyboardAnchor?.row === row &&
      keyboardAnchor.top === scrollRoot.scrollTop &&
      keyboardAnchor.left === scrollRoot.scrollLeft;
    const entry = row && entryFor(row);
    const contentTop = visible && box.top - view.top + scrollRoot.scrollTop;
    // A session can stay in place while previews load or neighboring sessions appear and disappear.
    const rowLayout =
      rowAnchor &&
      rowAnchor.pinned === entry?.hasAttribute("data-pinned") &&
      ((rowAnchor.before === entry.previousElementSibling?.id &&
        rowAnchor.after === entry.nextElementSibling?.id) || keptCatalogPosition(beforeLayout, entry)) &&
      (beforeLayout ||
        (followLayout && openedWhileChecking &&
          rowAnchor.top === scrollRoot.scrollTop && rowAnchor.left === scrollRoot.scrollLeft) ||
        (rowAnchor.pinned && Math.abs(contentTop - rowAnchor.contentTop) >= 1));
    if (
      visible &&
      (resized || !moved || (followLayout && sameKeyboardAnchor) || rowLayout)
    ) {
      if (rowAnchor) rowAnchor.contentTop = contentTop;
      if (beforeLayout && rowLayout) {
        rowAnchor.before = entry.previousElementSibling?.id;
        rowAnchor.after = entry.nextElementSibling?.id;
      }
      if (resized || moved) {
        triggerBox = box;
        // Keep the open action under the pointer while catalog rows change height.
        if (!beforeLayout) placementBox = box;
        place();
      }
      if (keyboardAnchor) {
        keyboardAnchor.top = scrollRoot.scrollTop;
        keyboardAnchor.left = scrollRoot.scrollLeft;
      }
      return false;
    }
    // Let the catalog finish restoring focus before dismissing a regrouped session.
    if (beforeLayout && (!rowAnchor?.pinned || scrollRoot.scrollTop === beforeLayout.top)) return false;
    dismiss(restoreFocus && visible && menu.contains(document.activeElement));
    return true;
  }
  function sync(resized = false) {
    if (!id) return;
    const row = currentRow();
    if (checking) {
      if (checking.row !== row || checking.trigger !== triggerFor(row) ||
          !row?.getClientRects().length || pendingMenuOwner(id) !== checking.owner)
        dismiss(menu.contains(document.activeElement));
      else dismissIfMoved(row, true, resized, true);
      return;
    }
    const snapshot = selectionAtOpen;
    const items = actionsFor(id, snapshot);
    if (
      !row?.getClientRects().length ||
      !items.length ||
      (keyboardAnchor &&
        selection &&
        (selection.count !== 1 || selection.selectedIds[0] !== id)) ||
      (toolbarIds &&
        (selection.count !== toolbarIds.size ||
          !selection.selectedIds.every((item) => toolbarIds.has(item))))
    ) {
      dismiss(Boolean(toolbarIds && menu.contains(document.activeElement)));
      return;
    }
    if (dismissIfMoved(row, true, resized, true)) return;
    const more = entryFor(row).querySelector(moreSelector);
    setExpanded(row, true);
    const count = selection?.count ?? 1;
    const summary = count > 1 ? `${count} selected` : "";
    const name = (!summary && clippedTitle?.(row)) || "";
    menu.setAttribute(
      "aria-label",
      summary
        ? `Actions for ${summary} sessions`
        : name ? `Actions for ${name}` : more.getAttribute("aria-label"),
    );
    if (tmuxGroup && (!connected() || !desktopViewport.matches)) {
      const hadFocus = tmuxGroup.contains(document.activeElement);
      tmuxGroup.remove();
      tmuxGroup = null;
      if (hadFocus)
        menu.querySelector(menuChoices)?.focus({ preventScroll: true });
    }
    if (titleCaption.textContent !== name) {
      titleCaption.textContent = name;
      if (name) menu.prepend(titleCaption);
      else titleCaption.remove();
      place();
    }
    const labels = [summary, ...items.map((item) => item.label)].join("\n");
    if (colorOptions && connected() && !colors)
      colors = sessionColorsMenu(
        colorOptions,
        () => (id ? selection.selectedIds : []),
        dismiss,
        place,
      );
    else if (colors && !connected()) {
      colors.group.remove();
      colors = null;
    }
    colors?.sync();
    if (choices === labels) return;
    const focused =
      menu.contains(document.activeElement) && document.activeElement;
    const activeKey = focused?.dataset?.action;
    choices = labels;
    const beforeColors = items.some((action) => action.key === "copy")
      ? "copy"
      : "archive";
    // Keep the title mounted while live actions change under it.
    commands.replaceChildren(
      ...items.flatMap(({ key, label, icon: symbol, revision, dialog }) => {
        const item = menuItem(key, label, symbol, (target) =>
          run(target, key, revision, snapshot),
        );
        if (dialog) {
          item.setAttribute("aria-haspopup", "dialog");
          item.setAttribute("aria-controls", dialog);
        }
        return key === beforeColors && colors ? [colors.group, item] : [item];
      }),
      ...(tmuxGroup ? [tmuxGroup] : []),
    );
    if (summary) {
      const caption = document.createElement("span");
      caption.className = "menu-selection-count";
      caption.textContent = summary;
      commands.prepend(caption);
    }
    if (!commands.parentElement) menu.append(commands);
    if (focused?.isConnected) focused.focus({ preventScroll: true });
    else if (activeKey)
      (
        menu.querySelector(`[data-action="${CSS.escape(activeKey)}"]`) ||
        menu.querySelector('[role="menuitem"]')
      ).focus();
    place();
  }
  function show(entry, anchor, event) {
    const row = rowIn(entry);
    if (!row) return false;
    dismiss();
    const rowId = row.getAttribute(rowAttribute);
    const fromToolbar = anchor === selectionTrigger;
    if (!fromToolbar) selection?.targetsFor(rowId);
    const owner = pendingMenuOwner?.(rowId);
    const snapshot = owner ? null : captureSelection?.();
    if (!owner && !actionsFor(rowId, snapshot).length) return false;
    resetTypeahead();
    toolbarIds = fromToolbar ? new Set(selection.selectedIds) : null;
    selectionAtOpen = snapshot;
    const fromKeyboard =
      event.type === "keydown" ||
      (event.type === "click" && event.detail === 0);
    keyboardAnchor =
      !fromToolbar && fromKeyboard && (selection?.count ?? 1) === 1
        ? { row, top: scrollRoot.scrollTop, left: scrollRoot.scrollLeft }
        : null;
    id = rowId;
    opener = anchor?.closest(moreSelector) ? "more" : "row";
    choices = null;
    menu.hidden = false;
    stopSizeWatch = watchOpenMenuSize(menu, onResize);
    if (owner) {
      const status = document.createElement("div");
      status.className = "menu-check-status";
      status.setAttribute("role", "status");
      status.tabIndex = -1;
      status.textContent = "Checking the account for selected sessions…";
      checking = { owner, row, trigger: triggerFor(row), last: event.key === "ArrowUp" };
      openedWhileChecking = true;
      menu.setAttribute("aria-label", "Session actions");
      commands.replaceChildren(status);
      menu.replaceChildren(commands);
      setExpanded(row, true);
      status.focus({ preventScroll: true });
    } else {
      sync();
      if (menu.hidden) return false;
      focusAction(event.key === "ArrowUp");
    }
    triggerBox = placementBox = triggerFor(row).getBoundingClientRect();
    if (!fromToolbar && (selection?.count ?? 1) === 1) {
      rowAnchor = {
        pinned: entry.hasAttribute("data-pinned"),
        before: entry.previousElementSibling?.id,
        after: entry.nextElementSibling?.id,
        top: scrollRoot.scrollTop,
        left: scrollRoot.scrollLeft,
        contentTop:
          triggerBox.top - scrollRoot.getBoundingClientRect().top + scrollRoot.scrollTop,
      };
    }
    pointerOffset =
      event.type === "contextmenu" && (event.clientX || event.clientY)
        ? {
            x: Math.max(0, event.clientX - triggerBox.left),
            y: Math.max(0, event.clientY - triggerBox.top),
          }
        : null;
    place();
    desktopInput = event.pointerType
      ? event.pointerType === "mouse"
      : matchMedia("(hover: hover) and (pointer: fine)").matches;
    loadDesktopTmux();
    return true;
  }
  function focusAction(last) {
    const items = menu.querySelectorAll(menuChoices);
    items[last ? items.length - 1 : 0]?.focus({ preventScroll: true });
  }
  function loadDesktopTmux() {
    if (id && !checking && listTmux && !tmuxGroup && desktopViewport.matches && desktopInput && connected())
      loadTmux();
  }
  function finishOwnerCheck(owner, confirmed, member) {
    if (!checking || checking.owner !== owner) return;
    const { row, trigger, last } = checking;
    if (!confirmed || row !== currentRow() || trigger !== triggerFor(row) ||
        !selection.selectedIds.every(member) || !menu.contains(document.activeElement)) {
      dismiss(menu.contains(document.activeElement));
      return;
    }
    checking = null;
    selectionAtOpen = captureSelection?.();
    sync();
    if (menu.hidden) return;
    focusAction(last);
    loadDesktopTmux();
  }
  if (selectionTrigger) {
    const showSelection = (event) =>
      show(
        list.querySelector(".session-entry[data-selected]"),
        selectionTrigger,
        event,
      );
    selectionTrigger.onclick = (event) =>
      toolbarIds ? dismiss(true) : showSelection(event);
    selectionTrigger.onkeydown = (event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      showSelection(event);
    };
  }
  list.addEventListener("contextmenu", (event) => {
    const entry = entryFor(event.target);
    if (show(entry, event.target, event)) event.preventDefault();
  });
  list.addEventListener("click", (event) => {
    const trigger = event.target.closest(moreSelector);
    if (trigger) show(entryFor(trigger), trigger, event);
  });
  list.addEventListener("keydown", (event) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
      return;
    const entry = entryFor(event.target);
    if (show(entry, event.target, event)) event.preventDefault();
  });
  menu.addEventListener("keydown", (event) => {
    if (
      !["PageDown", "PageUp"].includes(event.key) ||
      event.defaultPrevented ||
      isCompositionKey(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !titleCaption.isConnected ||
      event.target !== menu.querySelector(menuChoices)
    )
      return;
    const before = titleCaption.scrollTop;
    const step = event.key === "PageDown" ? 1 : -1;
    titleCaption.scrollTop += step * titleCaption.clientHeight;
    if (titleCaption.scrollTop !== before) event.preventDefault();
  });
  for (const type of ["keydown", "keyup"]) menu.addEventListener(type, (event) => {
    if (openedWhileChecking && (event.key === "Enter" || event.key === " ") &&
        (checking || (type === "keydown" && event.repeat))) event.preventDefault();
  });
  const resetTypeahead = installMenuKeys(menu, dismiss);
  function dismissOutside(event) {
    if (
      id &&
      !menu.contains(event.target) &&
      !(toolbarIds && selectionTrigger.contains(event.target))
    )
      dismiss();
  }
  document.addEventListener("pointerdown", dismissOutside, true);
  document.addEventListener("focusin", dismissOutside);
  scrollRoot.addEventListener("scroll", () => {
    if (id) dismissIfMoved(currentRow(), false);
  });
  const onResize = () => {
    if (!id) return;
    sync(true);
    loadDesktopTmux();
  };
  window.addEventListener("resize", onResize);
  window.visualViewport?.addEventListener("resize", onResize);
  window.visualViewport?.addEventListener("scroll", onResize);
  window.addEventListener("blur", () => dismiss());
  return {
    sync,
    dismiss,
    captureRowPosition,
    finishRowLayout,
    finishOwnerCheck,
    dismissPending(restore = true) {
      if (checking) dismiss(restore && menu.contains(document.activeElement));
    },
    get focusedTrigger() {
      return !toolbarIds && id && menu.contains(document.activeElement)
        ? triggerFor(currentRow())
        : null;
    },
  };
}

const sessionLinkStart = /(?:https?:[\\/]|[\\/]{2})/i;

// Transcript turns are oldest first. Saved outline pages arrive newest first.
export function mergeOutlineTurns(recent, selected, earlier) {
  const seen = new Set(recent.map(turn => turn.id));
  const prefix = [];
  for (const turn of earlier) {
    if (seen.has(turn.id)) continue;
    seen.add(turn.id);
    prefix.push(turn.id === selected?.id ? selected : turn);
  }
  prefix.reverse();
  if (selected && !seen.has(selected.id)) prefix.push(selected);
  return prefix.concat(recent);
}

export function validTurnLinkId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 1024 &&
    Boolean(id.trim()) &&
    !/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(id) &&
    (id.length <= 512 || [...id].length <= 512)
  );
}

export function linkedDestinationKey({ main, side, turn, review }) {
  return JSON.stringify([main, side ?? null, turn ?? null, review ?? null]);
}

function copiedMarkdownUrls(text) {
  if (!text.startsWith("- [")) return null;
  // Read complete bullets and ignore URLs that appear in their labels.
  const item =
    /- \[(?:\\[^\r\n]|[^\[\]\\\r\n])+\]\((?:<(https?:\/\/[^<>\s\\]+)>|(https?:\/\/[^()<>\s\\]+))\)(?:\s+|$)/y;
  const urls = [];
  while (item.lastIndex < text.length) {
    const match = item.exec(text);
    if (!match) return null;
    urls.push((match[1] ?? match[2]).replaceAll("&amp;", "&"));
  }
  return urls;
}

export function pastedSessionLink(text, page = location) {
  if (!sessionLinkStart.test(text)) {
    // A single ID uses the existing lookup, which also searches for mentions.
    const parts = text.trim().split(/\s+/);
    if (parts.length < 2) return null;
    const ids = new Set();
    for (const part of parts) {
      const id = exactSessionId(part);
      if (!id) return null;
      ids.add(id);
    }
    return { idsOnly: true, links: Array.from(ids, main => ({ main, side: null })) };
  }
  const invalid = {
    error:
      "Paste only session, turn or recorded diff links. To copy a list, choose Copy session links or Copy links as Markdown.",
  };
  const source = text.trim();
  const pastedWord = (part) => {
    const offset = part.search(sessionLinkStart);
    if (offset < 0) return null;
    const result = parseSessionLink(part.slice(offset), page, invalid);
    return offset > 0 && result ? invalid : result;
  };
  const markdown = copiedMarkdownUrls(source);
  const results = markdown
    ? markdown.map((url) => parseSessionLink(url, page, invalid))
    : source.split(/\s+/).map(pastedWord);
  if (!results.some(Boolean)) {
    // Keep mixed session-link text local even when it only appears in a label.
    return markdown && source.split(/\s+/).some(pastedWord) ? invalid : null;
  }
  const error = results.find((result) => result?.error);
  if (results.some((result) => !result)) return invalid;
  if (error) return error;
  if (results.length === 1) return results[0];
  const unique = new Map(
    results.map((link) => [linkedDestinationKey(link), link]),
  );
  return { links: [...unique.values()] };
}

function parseSessionLink(text, page, invalid) {
  let url;
  try {
    url = new URL(text, page.href);
  } catch {
    return /[?&#](?:thread|side|token|focusTurn)(?:=|%3d)/i.test(text)
      ? invalid
      : null;
  }
  const params = url.searchParams;
  if (
    url.username ||
    url.password ||
    params.has("token") ||
    new URLSearchParams(url.hash.slice(1)).has("token")
  )
    return invalid;
  if (!params.has("thread") && !params.has("side")) {
    if (params.has("focusTurn")) return invalid;
    return /[?&#](?:thread|side|token|focusTurn)(?:=|%3d)/i.test(text)
      ? invalid
      : null;
  }
  if (url.origin !== page.origin || url.pathname !== page.pathname)
    return { error: "This session link belongs to another installation." };
  const recorded = params.get("view") === "diff";
  const fields = recorded
    ? ["thread", "side", "view", "diff", "turn", "scope", "pick"]
    : ["thread", "side", "view", "focusTurn"];
  if (
    !/^https?:\/\//i.test(text) ||
    /[\s\\#]/.test(text) ||
    !params.has("thread") ||
    (params.has("view") && !recorded && params.get("view") !== "session") ||
    [...params.keys()].some((key) => !fields.includes(key) || params.getAll(key).length !== 1)
  )
    return invalid;
  const main = exactSessionId(params.get("thread")),
    side = exactSessionId(params.get("side")),
    turn = params.get(recorded ? "turn" : "focusTurn");
  if (
    !main ||
    main === side ||
    main !== params.get("thread").toLowerCase() ||
    (params.has("side") && side !== params.get("side").toLowerCase()) ||
    (turn !== null && !validTurnLinkId(turn))
  ) return invalid;
  if (recorded) {
    const path = params.get("diff"), scope = params.get("scope");
    if (path === null || (scope !== null && (scope !== "turn" || !turn))) return invalid;
    return { main, side, review: { path, turn, scope, pick: params.get("pick") } };
  }
  return { main, side, ...(turn !== null && { turn }) };
}

function requestedDiffRows(review) {
  const pick = readPickLink(review.pick);
  if (
    !pick ||
    (pick.path !== null && (!pick.path || /[\u0000-\u001f\u007f-\u009f]/u.test(pick.path))) ||
    !validTurnLinkId(pick.turn) ||
    (review.path && pick.path !== review.path) ||
    (review.turn && pick.turn !== review.turn)
  ) return null;

  let rows = 0;
  for (let i = 0; i < pick.bits.length; i++) {
    // Clear the lowest selected bit on each iteration.
    for (let byte = pick.bits.charCodeAt(i); byte; byte &= byte - 1) rows++;
  }
  return { path: pick.path, rows };
}

function linkedDiffFilename(path) {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const chars = [...name];
  return chars.length > 24
    ? `${chars.slice(0, 5).join("")}…${chars.slice(-18).join("")}`
    : name;
}

export function linkedSessionLabels(thread, side, threadTitle, turn, review) {
  const parent = threadTitle(thread);
  const title = side ? side.name || "Saved side chat" : parent;
  const detail = side
    ? `Side chat · ${parent}`
    : thread.cwd
      ? `Linked session · ${thread.cwd}`
      : "Linked session";
  if (review) {
    const context = [title, side && parent];
    if (review.pick === null) {
      context.push(review.path, review.turn && `Turn ${review.turn}`);
      return { title: "Open recorded diff", detail: context.filter(Boolean).join(" · ") };
    }
    const selection = requestedDiffRows(review);
    const path = selection?.path || review.path;
    const requested = selection
      ? `${selection.rows} ${selection.rows === 1 ? "row" : "rows"} requested`
      : "Selection requested";
    const target = path ? `${requested} · ${linkedDiffFilename(path)}` : requested;
    context.push(review.turn && `Turn ${review.turn}`);
    return { title: "Open recorded diff", detail: context.filter(Boolean).join(" · "), requested: target };
  }
  return { title, detail: turn ? `Turn ${turn} · ${detail}` : detail };
}

export function sessionLinkStatus(status, side) {
  switch (status) {
    case "found":
      return side ? "Side chat found" : "Session found";
    case "loading":
      return "Checking link…";
    case "done":
      return "Link not found";
    case "retry":
      return "Retry link lookup";
    case "unsupported":
      return "Link lookup unavailable";
    default:
      return side ? "Find linked side chat" : "Find linked session";
  }
}

export function exactTerminalNumber(query) {
  const match = /^#(\d+)$/.exec(query.trim());
  return match ? Number(match[1]) : null;
}

const wordStart = /(?<!\p{ID_Continue})/uy;
const wordEnd = /(?!\p{ID_Continue})/uy;

export function sessionSearchPattern(
  query,
  { global = false, caseSensitive = false, wholeWords = false } = {},
) {
  if (!query) return null;
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    wholeWords ? wordStart.source + literal + wordEnd.source : literal,
    (global ? "g" : "") + (caseSensitive ? "u" : "iu"),
  );
}

// The visitor receives UTF-16 offsets and can return false to stop or a later offset to resume.
export function compileLiteralSearch(
  query,
  { caseSensitive = false, wholeWords = false } = {},
) {
  if (!query) return () => {};
  const fitsPattern = query.length <= 2048;
  // Whole-word lookarounds can retry a long prefix at every separator.
  if (fitsPattern && (!wholeWords || query.length <= 256)) {
    const pattern = sessionSearchPattern(query, { global: true, caseSensitive, wholeWords });
    return (text, visit) => {
      let offset = 0;
      while (offset < text.length) {
        pattern.lastIndex = offset;
        const match = pattern.exec(text);
        if (!match) return;
        offset = pattern.lastIndex;
        const next = visit(match.index, offset);
        if (next === false) return;
        if (typeof next === "number" && next > offset) offset = next;
      }
    };
  }
  const literal = fitsPattern ? sessionSearchPattern(query, { caseSensitive }) : null;
  let search;
  return (text, visit) => {
    if (query.length > 2 * text.length || (literal && !literal.test(text))) return;
    search ??= longLiteralMatcher(query, caseSensitive, wholeWords);
    search(text, visit);
  };
}

function longLiteralMatcher(query, caseSensitive, wholeWords) {
  // A selected wrapped line can exceed the engine's regexp size limit. Use
  // the same Unicode case equivalence one character at a time for long terms.
  const chars = Array.from(query), patterns = new Map();
  function equal(a, b) {
    if (a === b) return true;
    if (caseSensitive) return false;
    let pattern = patterns.get(a);
    if (!pattern) { pattern = sessionSearchPattern(a); patterns.set(a, pattern); }
    return pattern.test(b);
  }
  const prefix = new Uint32Array(chars.length);
  let length = 0;
  for (let i = 1; i < chars.length; i++) {
    while (length && !equal(chars[length], chars[i])) length = prefix[length - 1];
    if (equal(chars[length], chars[i])) length++;
    prefix[i] = length;
  }
  // Retain the input's UTF-16 positions for the last query-length characters.
  return (text, visit) => {
    const positions = new Uint32Array(chars.length);
    let slot = 0, offset = 0, matched = 0;
    while (offset < text.length) {
      const ch = String.fromCodePoint(text.codePointAt(offset));
      positions[slot] = offset;
      slot = (slot + 1) % chars.length;
      offset += ch.length;
      while (matched && !equal(chars[matched], ch)) matched = prefix[matched - 1];
      if (equal(chars[matched], ch)) matched++;
      if (matched === chars.length) {
        const start = positions[slot];
        if (wholeWords) {
          wordStart.lastIndex = start;
          wordEnd.lastIndex = offset;
          if (!wordStart.test(text) || !wordEnd.test(text)) {
            matched = prefix[matched - 1];
            continue;
          }
        }
        const next = visit(start, offset);
        if (next === false) return;
        if (typeof next === "number" && next > offset) offset = next;
        matched = 0;
      }
    }
  };
}

export function lineStartOffsets(text) {
  const starts = [0];
  for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n", newline + 1)) {
    starts.push(newline + 1);
  }
  return starts;
}

export function* matchingLineRanges(text, offsets, firstHit = 0, hitLimit = offsets.length) {
  let lineEnd = 0;
  for (let hit = firstHit; hit < hitLimit; hit++) {
    const at = offsets[hit];
    if (at < lineEnd) continue;
    const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
    const newline = text.indexOf("\n", at);
    lineEnd = newline < 0 ? text.length : newline + 1;
    yield [start, lineEnd];
  }
}

export function literalSearchRanges(text, query, options, groupStarts) {
  const starts = [], ends = [];
  if (!query) return { starts, ends };
  const search = compileLiteralSearch(query, options);
  // A multiline query must match within one group.
  if (groupStarts && query.includes("\n")) {
    for (let i = 0; i < groupStarts.length; i++) {
      const from = groupStarts[i], to = groupStarts[i + 1] ?? text.length;
      search(text.slice(from, to), (start, end) => {
        starts.push(from + start);
        ends.push(from + end);
        return false;
      });
    }
  } else {
    let boundary = -1;
    search(text, (start, end) => {
      starts.push(start);
      ends.push(end);
      if (groupStarts) {
        boundary = lowerBound(groupStarts, end, boundary + 1);
        return groupStarts[boundary] ?? text.length;
      }
    });
  }
  return { starts, ends };
}

export function relatedSearchQueries(previous, current, caseSensitive) {
  if (!previous || !current) return false;
  const [needle, text] = previous.length <= current.length ? [previous, current] : [current, previous];
  if (text.includes(needle)) return true;
  if (caseSensitive) return false;
  let found = false;
  compileLiteralSearch(needle)(text, () => {
    found = true;
    return false;
  });
  return found;
}

export function lowerBound(offsets, target, from) {
  let low = from ?? 0, high = offsets.length;
  if (from !== undefined) {
    // Probe nearby group boundaries first, doubling the distance across gaps.
    high = low;
    for (let step = 1; high < offsets.length && offsets[high] < target; step *= 2) {
      low = high + 1;
      high = Math.min(high + step, offsets.length);
    }
  }
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

// These Unicode 16 and 17 lowercase pairs can be missing from browser case tables.
const newerLowercase = new Map([
  ["\u1c89", "\u1c8a"], ["\ua7cb", "\u0264"], ["\ua7cc", "\ua7cd"], ["\ua7ce", "\ua7cf"],
  ["\ua7d2", "\ua7d3"], ["\ua7d4", "\ua7d5"], ["\ua7da", "\ua7db"], ["\ua7dc", "\u019b"],
]);

function foldIndexedPart(part) {
  if (part === "ı") return part;
  const code = part.codePointAt(0);
  if (code < 128) return part.toUpperCase();
  const lower = part.toLowerCase();
  if (lower !== part) return lower.toUpperCase();
  if (code >= 0x10d50 && code <= 0x10d65) return String.fromCodePoint(code + 32).toUpperCase();
  if (code >= 0x16ea0 && code <= 0x16eb8) return String.fromCodePoint(code + 27).toUpperCase();
  // Uppercase also expands ligatures and sharp s.
  return (newerLowercase.get(part) ?? part).toUpperCase();
}

const specialIndexedCase = new RegExp(
  `[ı${[...newerLowercase.keys()].join("")}\\u{10d50}-\\u{10d65}\\u{16ea0}-\\u{16eb8}]`, "u",
);

export function foldIndexedText(text) {
  if (!/[a-z]|[^\x00-\x7f]/.test(text)) return text;
  // Only dotless i and the newer case mappings need per-character handling.
  if (!specialIndexedCase.test(text)) return text.toLowerCase().toUpperCase();
  return text.replace(/[\x00-\x7f]+|[\p{Cased}\p{Unassigned}]/gu, foldIndexedPart);
}

export function foldPathText(text) {
  // Case folding can introduce combining marks.
  return foldIndexedText(text.normalize("NFD")).normalize("NFD");
}

export function* indexedMessageMatches(text, query, { caseSensitive = false, wholeWord = false } = {}) {
  const needle = caseSensitive ? query : foldIndexedText(query);
  if (!needle) return;
  const folded = caseSensitive ? text : foldIndexedText(text);
  let offset = 0, source = 0, mapped = 0;
  // Repeated characters have the same folded UTF-16 width throughout a message.
  const widths = new Map();
  function sourceAt(index) {
    while (source < text.length) {
      const code = text.codePointAt(source);
      let width = 1;
      if (code >= 128) {
        width = widths.get(code);
        if (width === undefined) {
          width = foldIndexedPart(String.fromCodePoint(code)).length;
          widths.set(code, width);
        }
      }
      if (mapped + width > index) break;
      mapped += width;
      source += code > 0xffff ? 2 : 1;
    }
    return source;
  }
  function wholeRange(start, end) {
    if (!wholeWord) return true;
    wordStart.lastIndex = start;
    wordEnd.lastIndex = end;
    return wordStart.test(text) && wordEnd.test(text);
  }
  for (let at; (at = folded.indexOf(needle, offset)) >= 0;) {
    const after = at + needle.length;
    if (folded.length === text.length) {
      if (wholeRange(at, after)) {
        yield { start: at, end: after };
        offset = after;
      } else offset = at + 1;
      continue;
    }
    const start = sourceAt(at), firstMapped = mapped;
    const last = sourceAt(after - 1), char = String.fromCodePoint(text.codePointAt(last));
    const end = last + char.length;
    if (wholeRange(start, end)) {
      yield { start, end };
      // A partial fold such as “f” in “ﬃ” consumes the whole original character.
      offset = mapped + foldIndexedPart(char).length;
    } else {
      // A rejected candidate can overlap a later whole word.
      source = start;
      mapped = firstMapped;
      offset = at + 1;
    }
  }
}

export function nthSearchMatch(matches, occurrence) {
  for (let i = 0; i < occurrence; i++) if (matches.next().done) return;
  return matches.next().value;
}

export function* savedMarkdownMatches(text, query, options) {
  const projected = text.replace(/\p{White_Space}{2,}|(?! )\p{White_Space}/gu, " ");
  const matches = indexedMessageMatches(projected, query, options);
  if (projected.length === text.length) {
    yield* matches;
    return;
  }
  // A range spanning one projected space covers the whole whitespace run in the DOM.
  const runs = text.matchAll(/\p{White_Space}{2,}/gu);
  let run = runs.next().value, removed = 0;
  function domOffset(offset) {
    while (run && run.index - removed < offset) {
      removed += run[0].length - 1;
      run = runs.next().value;
    }
    return offset + removed;
  }
  for (const { start, end } of matches) yield { start: domOffset(start), end: domOffset(end) };
}

// User messages keep literal Markdown outside inline links. Retain each label's source offsets.
export function savedUserLinks(source, edits) {
  if (edits === undefined ? !source.includes("](") : edits.length === 0) return;
  const spans = [];
  let text = "", links = 0;
  function keep(start, end, replacement) {
    if (replacement === "" || (start === end && replacement === undefined)) return;
    const last = spans.at(-1);
    if (replacement === undefined && last?.end === start && last.replacement === undefined) last.end = end;
    else spans.push({ start, end, at: text.length, replacement });
    text += replacement ?? source.slice(start, end);
  }
  function read(part, base, label) {
    let pos = 0;
    for (const m of part.matchAll(inlineMarkdownTokens)) {
      const [literal, escaped, ticks, code, strong, bold, italic, emphasis, image, link] = m;
      const start = base + m.index, end = start + literal.length;
      keep(base + pos, start);
      if (link !== undefined && (!image || label)) {
        links++;
        read(link, start + (image ? 2 : 1), true);
      } else if (strong || italic) {
        const n = (strong ?? italic).length;
        if (!label) keep(start, start + n);
        read(bold ?? emphasis, start + n, label);
        if (!label) keep(end - n, end);
      } else if (label && escaped) keep(start + 1, end);
      else if (label && ticks) {
        const pad = Number(code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code));
        keep(start + ticks.length + pad, end - ticks.length - pad);
      } else keep(start, end);
      pos = m.index + literal.length;
    }
    keep(base + pos, base + part.length);
  }
  if (edits === undefined) {
    read(source, 0, false);
    if (!links || !/[^\p{White_Space}]/u.test(text)) return;
  } else {
    let copied = 0;
    for (const { start, end, text } of edits) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < copied ||
          end < start || end > source.length || typeof text !== "string")
        throw new Error("The saved prompt changed. Search again.");
      keep(copied, start);
      keep(start, end, text);
      copied = end;
    }
    keep(copied, source.length);
  }
  return { text, sourceRanges(start, end) {
    const ranges = [];
    for (const span of spans) {
      const replaced = span.replacement !== undefined;
      const left = Math.max(0, start - span.at);
      const right = Math.min(replaced ? span.replacement.length : span.end - span.start, end - span.at);
      if (left >= right || span.start === span.end) continue;
      const head = replaced ? span.start : span.start + left, tail = replaced ? span.end : span.start + right;
      if (ranges.at(-1)?.end === head) ranges.at(-1).end = tail;
      else ranges.push({ start: head, end: tail });
    }
    return ranges;
  } };
}

export function savedExcerptMatches(text, start, end, excerpt, range, markdown = false, local = false) {
  if (typeof excerpt !== "string" || !Number.isSafeInteger(range?.start) ||
      !Number.isSafeInteger(range.end) || range.start < 0 || range.end <= range.start || range.end > excerpt.length)
    return false;
  if (local) {
    const fresh = messageExcerpt(text, start, end - start);
    return fresh.title === excerpt && fresh.range.start === range.start && fresh.range.end === range.end;
  }
  // Native clipped excerpts retain 49 preceding and 96 following Unicode scalars.
  const storedLeft = excerpt.slice(0, range.start), storedRight = excerpt.slice(range.end);
  const clippedLeft = storedLeft.startsWith("... ") && [...storedLeft.slice(4)].length === 49;
  const clippedRight = storedRight.endsWith(" ...") && [...storedRight.slice(0, -4)].length === 96;
  const fits = (before, match, after, left, selected, right) =>
    match === selected &&
    (before === left || (clippedLeft && before.length > left.length - 4 && before.endsWith(left.slice(4)))) &&
    (after === right || (clippedRight && after.length > right.length - 4 && after.startsWith(right.slice(0, -4))));
  const parts = [text.slice(0, start), text.slice(start, end), text.slice(end),
    storedLeft, excerpt.slice(range.start, range.end), storedRight];
  if (fits(...parts)) return true;
  if (!markdown) return false;
  const [before, matched, after, left, selected, right] = parts.map(part => part.replace(/\p{White_Space}+/gu, " "));
  return fits(before.replace(/^ /, ""), matched, after.replace(/ $/, ""), left, selected, right);
}

export function* pendingSessionQuestions(thread, state) {
  if (!canAcceptCatalogInput(thread)) return;
  const live = state.selectedId === thread.id && state.activeQuestionTitles;
  if (live) yield* live;
  if (thread.hasPendingAsyncQuestion && thread.pendingQuestionTitles)
    yield* thread.pendingQuestionTitles;
}

export function sessionQuestion(thread, match, state) {
  for (const question of pendingSessionQuestions(thread, state))
    if (!match || match.test(question)) return question;
}

export function recordedGitBranch(gitInfo) {
  const branch = gitInfo?.branch;
  if (typeof branch === "string" && branch.trim() && branch !== "HEAD")
    return branch;
}

export function recordedBranchBadge(branchName) {
  const badge = document.createElement("span");
  badge.className = "row-branch";
  badge.title = `Recorded Git branch: ${branchName}`;
  badge.setAttribute("role", "img");
  badge.setAttribute("aria-label", badge.title);
  const name = document.createElement("bdi");
  name.className = "branch-name";
  name.textContent = branchName;
  badge.append(name);
  return badge;
}

export function sessionSearchFields(thread, projectName, statusText, failureReason, agentOutcome) {
  return [
    ["Branch", recordedGitBranch(thread.gitInfo)],
    ["Project", projectName],
    ["Model", thread.model],
    ["Provider", thread.modelProvider],
    ["Status", statusText],
    ["Failure reason", failureReason],
    ["Agent outcome", agentOutcome],
  ];
}

// Length-changing lowercase mappings expand the base or remove a combining mark.
function originalClusterRange(cluster, lower, start, end) {
  const delta = cluster.length - lower.length;
  if (!delta) return { start, end };
  const baseLength = cluster.codePointAt(0) > 0xffff ? 2 : 1;
  if (delta < 0) {
    const lowerBaseEnd = baseLength - delta;
    return {
      start: start < lowerBaseEnd ? 0 : start + delta,
      end: end < lowerBaseEnd ? baseLength : end + delta,
    };
  }
  // Align surviving marks from the end because Turkish and Azeri can drop the first dot above.
  let raw = cluster.length,
    rawEnd = raw;
  for (let i = lower.length - 1; i >= baseLength; i--) {
    raw = cluster.lastIndexOf(lower[i], raw - 1);
    if (i + 1 === end) rawEnd = raw + 1;
    if (i === start) return { start: raw, end: rawEnd };
  }
  return { start: 0, end: end === baseLength ? raw : rawEnd };
}

// The query is already locale-lowercased once for all loaded messages.
export function loadedMessageMatch(text, query, locale) {
  if (!query) return null;
  const lower = locale === "und" ? text.toLowerCase() : text.toLocaleLowerCase(locale);
  const start = lower.indexOf(query);
  if (start < 0) return null;
  const end = start + query.length;
  if (lower.length === text.length) return { start, end };
  // Group plain ASCII together and keep each base with its combining marks.
  const segments = /\p{ASCII}+(?!\p{M})|\P{M}\p{M}*|\p{M}+/gu;
  let lowerAt = 0,
    rawStart;
  for (const cluster of text.matchAll(segments)) {
    const segment = cluster[0];
    const folded = locale === "und" ? segment.toLowerCase() : segment.toLocaleLowerCase(locale);
    const next = lowerAt + folded.length;
    if (next > start) {
      const span = originalClusterRange(
        segment,
        folded,
        Math.max(0, start - lowerAt),
        Math.min(folded.length, end - lowerAt),
      );
      rawStart ??= cluster.index + span.start;
      if (end <= next)
        return { start: rawStart, end: cluster.index + span.end };
    }
    lowerAt = next;
  }
  return null;
}

const CATALOG_MATCH_LEAD = 6;
let excerptGraphemes;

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
      excerptGraphemes ??= new Intl.Segmenter();
      const clusters = source.clusters ??= excerptGraphemes.segment(text);
      if (start) start = clusters.containing(start).index;
      if (end < text.length) {
        const last = clusters.containing(end - 1);
        end = last.index + last.segment.length;
      }
    }
  }
  return [start, end];
}

export function messageExcerpt(text, pos, length, before) {
  return messageExcerptFrom({ text }, pos, length, before);
}

export function messageExcerptFrom(source, pos, length, before = 40) {
  const { text } = source;
  const [start, end] = excerptBounds(
    source,
    Math.max(0, pos - before),
    Math.min(text.length, pos + length + 100),
  );
  const offset = pos - start + (start ? 1 : 0);
  return {
    title:
      (start ? "…" : "") +
      text.slice(start, end) +
      (end < text.length ? "…" : ""),
    range: length ? { start: offset, end: offset + length } : null,
  };
}

export function catalogMatch(text, match, excerpt) {
  const found = typeof text === "string" && match?.exec(text);
  if (!found) return null;
  return matchAt(text, found.index, found.index + found[0].length, excerpt);
}

function excerptWordStart(text, start, index, compact) {
  if (!start) return 0;
  const prefix = text.slice(start - 1, index);
  const gap = /^\S*\s+/u.exec(prefix);
  if (gap && (compact || gap[0].length < prefix.length))
    return start - 1 + gap[0].length;
  if (compact) return start;
  // Wrapping rows can recover a nearby word start.
  const floor = Math.max(0, start - CATALOG_MATCH_LEAD);
  const boundary = floor + text.slice(floor, start).search(/\S*$/u);
  return !boundary || /\s/u.test(text[boundary - 1]) ? boundary : start;
}

export function matchAt(text, index, after, excerpt) {
  let start = 0;
  let end = text.length;
  if (excerpt) {
    start = Math.max(0, index - CATALOG_MATCH_LEAD);
    end = Math.min(end, after + 120);
    const compact = excerpt === "compact-words";
    if (compact || excerpt === "words") {
      start = excerptWordStart(text, start, index, compact);
      if (end < text.length)
        end = after + excerptDisplayEnd(text.slice(after, end), text.slice(end, end + 2));
    }
    [start, end] = excerptBounds({ text }, start, end);
  }
  return {
    start,
    parts: [
      (start ? "…" : "") + text.slice(start, index),
      text.slice(index, after),
      text.slice(after, end),
    ],
  };
}

export function catalogMatchParts(text, match, excerpt) {
  return catalogMatch(text, match, excerpt)?.parts ?? null;
}
export function markCatalogMatch(parent, text, match, excerpt = false) {
  const parts = catalogMatchParts(text, match, excerpt);
  if (!parts) {
    if (parent.childNodes.length !== 1 || parent.firstChild.nodeValue !== text)
      parent.textContent = text;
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
export function appendSearchMatch(node, [before, match, after]) {
  const mark = document.createElement("mark");
  mark.textContent = match;
  node.append(before, mark, after);
}

export function appendSavedExcerpt(detail, snippet, { start, parts }) {
  detail.title = snippet;
  // The omitted prefix still determines the direction of the original paragraph.
  if (start > 0) {
    const prefix = document.createElement("span");
    prefix.hidden = true;
    prefix.textContent = snippet.slice(0, start);
    detail.append(prefix);
  }
  appendSearchMatch(detail, parts);
}

export function pasteSessionLink(event) {
  const field = event.currentTarget;
  const text = event.clipboardData?.getData("text/plain");
  if (!text || !/[\r\n]/.test(text) || !pastedSessionLink(text)) return;
  event.preventDefault();
  field.setRangeText(
    text.replace(/[\r\n]+/g, " "),
    field.selectionStart,
    field.selectionEnd,
    "end",
  );
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

export function installNavigator(options) {
  const {
    client, sessionWindow, isRenderedSession, catalogQueryText, catalogQueryTargetsSessions, selectedDirectory,
  } = options;
  const dialog = byId("navigator");
  const previewPanel = byId("archive-preview");
  let finder, loading, opening, retries = 0;
  const input = byId("navigator-search");
  const list = byId("navigator-list");
  const empty = byId("navigator-empty");
  const retry = byId("navigator-retry");
  const retryLabel = retry.textContent;
  const titles = {
    sessions: "Switch sessions",
    groups: "Jump to group",
    project: "Project sessions",
    recall: "Recall a prompt",
    outline: "Turn outline",
    messages: "Search this conversation",
    working: "Working sessions",
    active: "Active sessions in this catalog",
    attention: "Sessions needing you",
  };
  const visitKey = "codex-web-session-visits";
  let recentVisits = [],
    visitAccount = client.state.catalogAccount;
  let visits = [];
  if (!sessionWindow) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(visitKey));
      if (Array.isArray(saved))
        visits = saved.filter((id) => typeof id === "string").slice(0, 2);
    } catch {
      /* Storage may be unavailable in this tab. */
    }
  }
  function rememberVisit() {
    const {
      mainId: id,
      selectedId,
      thread,
      catalogAccount,
      connection,
    } = client.state;
    if (visitAccount !== catalogAccount || connection !== "connected") {
      recentVisits.length = 0;
      visitAccount = catalogAccount;
    }
    if (sessionWindow || !id || thread?.id !== id) return;
    if (
      connection === "connected" &&
      selectedId === id &&
      recentVisits[0] !== id &&
      client.catalogSessionById(id)
    )
      recentVisits = [id, ...recentVisits.filter((old) => old !== id)].slice(
        0,
        8,
      );
    if (visits[0] === id) return;
    visits = [id, ...visits.filter((old) => old !== id)].slice(0, 2);
    try {
      sessionStorage.setItem(visitKey, JSON.stringify(visits));
    } catch {
      /* Keep the in-memory visits. */
    }
  }
  function visitedIds() {
    return recentVisits.filter(
      (id) => id !== client.state.mainId && client.catalogSessionById(id),
    );
  }
  function previousSession() {
    const id = visits.find((visit) => visit !== client.state.mainId);
    return id && client.catalogRow(id);
  }

  function canOpenFinder(mode) {
    const catalog = mode === "sessions" || mode === "project" || mode === "groups";
    return !document.querySelector("dialog[open]") && !(sessionWindow && catalog) &&
      (catalog || Boolean(client.state.thread)) &&
      (mode !== "recall" || client.state.thread.canAcceptDirectInput !== false);
  }
  function labelFinder(mode, scope, query, { linkScope, directory, turn }) {
    byId("navigator-title").textContent = linkScope
      ? (pastedSessionLink(query)?.idsOnly ? "Choose a session by ID" : "Choose a linked session")
      : directory
        ? "Search messages"
        : turn ? "Search this turn" : titles[mode === "sessions" && scope ? scope : mode];
    input.placeholder =
      mode === "groups"
        ? "Find a group"
        : mode === "project"
          ? "Case-sensitive search"
          : scope
            ? "Filter these sessions"
            : directory
              ? "Search saved messages"
              : mode === "sessions"
                ? "Search titles, text, or status"
                : mode === "outline"
                  ? "Filter turns"
                  : mode === "messages"
                    ? "Search messages"
                    : "Search this session’s prompts";
  }
  function loadFinder(request) {
    if (!loading) {
      const module = retries ? import(`/session-finder.js?retry=${retries}`) : import("./session-finder.js");
      loading = module.then(({ installSessionFinder }) => {
        retry.textContent = retryLabel;
        return installSessionFinder({ ...options, visitedIds, previousSession, canOpenFinder, labelFinder });
      }).catch(error => {
        retries++;
        loading = null;
        throw error;
      });
    }
    return loading.then(installed => {
      finder = installed;
      if (opening !== request || !dialog.open) return;
      if (!request.current()) return dialog.close();
      opening = null;
      empty.hidden = retry.hidden = true;
      if (finder.showOpening) {
        finder.showOpening(request.mode, request.filter, request.query, request.settings, request);
      } else {
        // A rollback can serve the previous finder, which opens its own dialog.
        const query = input.value;
        const start = input.selectionStart, end = input.selectionEnd, direction = input.selectionDirection;
        dialog.close();
        finder.show(request.mode, request.filter, query, request.settings);
        if (dialog.open && document.activeElement === input && start !== null && end !== null)
          input.setSelectionRange(start, end, direction);
      }
    }, () => {
      if (opening !== request || !dialog.open) return;
      if (!request.current()) return dialog.close();
      empty.textContent = "Could not load search.";
      retry.textContent = "Retry loading search";
      retry.hidden = false;
    });
  }
  function show(mode, filter = "", query = "", settings = {}) {
    if (finder) return finder.show(mode, filter, query, settings);
    if (!canOpenFinder(mode)) return;
    const account = client.state.catalogAccount;
    const thread = client.state.selectedId;
    const visit = thread && client.sessionVisit(thread, { allowOffline: true });
    opening = {
      mode, filter, query, settings, opener: document.activeElement,
      current: () => account === client.state.catalogAccount && thread === client.state.selectedId &&
        (!visit || visit()) && (!settings.visit || settings.visit()),
    };
    labelFinder(mode, filter, query, settings);
    input.parentElement.hidden = Boolean(settings.linkScope);
    input.value = query;
    byId("navigator-archive").hidden = retry.hidden = true;
    empty.hidden = false;
    empty.textContent = "Loading search…";
    if (settings.linkScope) list.tabIndex = 0;
    else list.removeAttribute("tabindex");
    dialog.showModal();
    (settings.linkScope ? list : input).focus();
    return loadFinder(opening);
  }
  retry.onclick = () => {
    if (!opening) return;
    retry.hidden = true;
    empty.textContent = "Loading search…";
    (opening.settings.linkScope ? list : input).focus();
    loadFinder(opening);
  };
  byId("close-navigator").onclick = () => dialog.close();
  dialog.addEventListener("keydown", event => {
    if (opening && event.key === "Escape" && !isCompositionKey(event)) {
      event.preventDefault();
      dialog.close();
    }
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open && opening) {
      opening = null;
      input.value = "";
    }
  });
  input.addEventListener("compositionstart", () => { if (opening) opening.composition = input.value; });
  input.addEventListener("compositionend", () => { if (opening) opening.composition = undefined; });
  input.addEventListener("paste", event => {
    if (opening?.mode === "sessions" && !opening.settings.directory && !opening.settings.branch) pasteSessionLink(event);
  });
  if (/Mac|iPhone|iPad/.test(navigator.platform))
    byId("switch-shortcut").textContent = "⌘ K";
  for (const trigger of byId("session-activity").querySelectorAll("button")) {
    trigger.onclick = () => show("sessions", trigger.dataset.scope);
  }
  byId("switch-session").onclick = () => show("sessions");
  byId("search-all-sessions").onclick = () =>
    show("sessions", "", catalogQueryText().trim(), { directory: selectedDirectory() });
  const findPrompt = byId("find-prompt");
  const readMessageSelection = installFindSelection(byId("messages"), findPrompt);
  byId("history").addEventListener("keydown", event => {
    if (event.defaultPrevented || isCompositionKey(event) || event.altKey || event.shiftKey ||
        event.ctrlKey === event.metaKey || event.key.toLowerCase() !== "f" ||
        event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") ||
        !isRenderedSession(client.state.selectedId) || findPrompt.disabled || findPrompt.hidden) return;
    event.preventDefault();
    if (!event.repeat) findPrompt.click();
  });
  let pressedMessageVisit;
  findPrompt.addEventListener("pointerdown", () => {
    pressedMessageVisit = client.sessionVisit(client.state.selectedId, { allowOffline: true });
  });
  findPrompt.onclick = (event) => {
    const fromPointer = event.detail > 0;
    const pressed = fromPointer ? pressedMessageVisit : undefined;
    if (fromPointer) pressedMessageVisit = undefined;
    const selection = readMessageSelection(fromPointer);
    if (pressed && !pressed()) return;
    const id = client.state.selectedId;
    const visit = pressed ?? client.sessionVisit(id, { allowOffline: true });
    const availability = client.historyAvailability(id);
    if (selection && visit() && isRenderedSession(id) &&
        (availability === "online" || availability === "offline")) {
      const { startContainer, endContainer } = selection.range;
      const element = (node) => node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      const start = element(startContainer), end = element(endContainer);
      const block = start?.closest("p, li, blockquote, pre, td, th, h1, h2, h3, h4, h5, h6");
      const body = block?.closest(".message[data-item-type=agentMessage] > .rich, .message[data-item-type=userMessage] > .rich.user-content");
      if (body && block.contains(end) && !start.closest("button, summary") && !end.closest("button, summary") &&
          (!body.classList.contains("user-content") || block.matches("p.plain"))) {
        show("messages", "", selection.text.trim(), { visit });
        return;
      }
    }
    show("messages");
  };
  byId("open-turn-outline").onclick = () => show("outline");
  byId("message").addEventListener("keydown", (event) => {
    if (
      !isCompositionKey(event) &&
      event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "r"
    ) {
      event.preventDefault();
      show("recall");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (
      !isCompositionKey(event) &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "k"
    ) {
      event.preventDefault();
      if (sessionWindow) return;
      const focusedDialog = event.target.closest?.("dialog[open]");
      if (previewPanel.open && focusedDialog?.id === "dialog") focusedDialog.close();
      else if (previewPanel.open) finder?.closeArchivePreview();
      else if (dialog.open) dialog.close();
      else show("sessions");
    }
  });
  const catalogQuery = byId("query");
  catalogQuery.addEventListener("paste", pasteSessionLink);
  function clearCatalogQuery() {
    if (!catalogQuery.value) return;
    catalogQuery.focus({ preventScroll: true });
    catalogQuery.value = "";
    catalogQuery.dispatchEvent(new Event("input", { bubbles: true }));
  }
  byId("clear-search").onclick = clearCatalogQuery;
  const catalogControls = ".group-toggle, .session-entry:not([hidden]) .session-row, " +
    ".session-entry:not([hidden]) > .catalog-side-chats button:enabled";
  let catalogKeyRows;
  byId("catalog").addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      isCompositionKey(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const fromQuery = event.target === catalogQuery;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const target = event.target;
      const right = event.key === "ArrowRight";
      if (target.matches(".group-toggle")) {
        event.preventDefault();
        if (event.repeat) return;
        const expanded = target.getAttribute("aria-expanded") === "true";
        if (right !== expanded) target.click();
        else if (right) {
          for (const id of target.getAttribute("aria-controls").split(" ")) {
            const row = byId(id)?.querySelector(".session-row:not(:disabled)");
            if (row && !row.closest("[hidden], [inert]")) {
              row.focus();
              break;
            }
          }
        }
      } else if (!right && target.matches(".session-row[data-thread-id]")) {
        const entry = target.closest(".session-entry");
        const heading =
          entry &&
          byId("session-list").querySelector(
            `.group-toggle[aria-controls~="${CSS.escape(entry.id)}"]`,
          );
        if (heading) {
          event.preventDefault();
          heading.focus();
        }
      }
      return;
    }
    if (event.key === "Escape") {
      if (fromQuery && event.target.value) {
        event.preventDefault();
        clearCatalogQuery();
      }
      return;
    }
    const paging = event.key === "PageUp" || event.key === "PageDown";
    if (!paging && !["ArrowUp", "ArrowDown", "End", "Enter"].includes(event.key))
      return;
    if (fromQuery && (paging || event.key === "End")) return;
    const list = byId("session-list");
    const queryControl = catalogQueryTargetsSessions() ? ".session-row" : "[data-query-result]";
    const queryResult = `${queryControl}:enabled:not([hidden] *, [inert] *)`;
    const foldedGroups = '.group-toggle[aria-expanded="false"]';
    const lookup = byId("catalog-lookup");
    if (event.key === "Enter") {
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      if (!fromQuery || !event.target.value.trim()) return;
      event.preventDefault();
      const first = list.querySelector(queryResult);
      const exactId = exactSessionId(event.target.value);
      const drafts = byId("filters").querySelector(
        '[data-filter="drafts"][aria-pressed="true"]',
      );
      const link = pastedSessionLink(event.target.value.trim());
      if (link) {
        if (link.error) return;
        if (
          !link.links &&
          first?.dataset.linkTarget === (link.side || link.main)
        )
          first.click();
        else if (!drafts && !lookup.hidden) lookup.click();
        return;
      }
      if (exactId) {
        if (
          first?.dataset.threadId === exactId &&
          client.catalogSessionById(exactId)
        )
          first.click();
        else if (!drafts && !lookup.hidden) lookup.click();
        return;
      }
      if (first) {
        first.click();
        return;
      }
      const group = list.querySelector(foldedGroups);
      if (group) {
        group.click();
        list.querySelector(queryResult)?.focus();
      } else if (!selectedDirectory() && !byId("search-all-sessions").disabled)
        byId("search-all-sessions").click();
      else if (!lookup.hidden && !drafts) lookup.click();
      return;
    }
    const keyRows = () => catalogKeyRows ??= [...list.querySelectorAll(catalogControls)];
    if (fromQuery) {
      const last = event.key === "ArrowUp";
      const endpoint = selector => last
        ? keyRows().findLast(row => row.matches(selector))
        : list.querySelector(selector);
      let target = endpoint(queryResult);
      if (!target) {
        const query = catalogQuery.value.trim();
        if (!exactSessionId(query) && !pastedSessionLink(query)) target = endpoint(foldedGroups);
      }
      if (target) {
        event.preventDefault();
        if (last) focusCatalogBoundary(list, target);
        else target.focus();
      }
      return;
    }
    const rows = keyRows();
    const index = rows.indexOf(document.activeElement);
    const last = rows.length - 1;
    if (last < 0) return;
    const step = ["ArrowUp", "PageUp"].includes(event.key) ? -1 : 1;
    const more = byId("more-sessions");
    const footer = more.hidden ? byId("retry-catalog") : more;
    if (step < 0 && event.target === footer && !footer.hidden) {
      event.preventDefault();
      focusCatalogBoundary(list, rows[last]);
      return;
    }
    if (index < 0) return;
    if (
      index === last &&
      ["ArrowDown", "PageDown"].includes(event.key) &&
      !footer.hidden
    ) {
      event.preventDefault();
      footer.focus();
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusCatalogBoundary(list, rows[last]);
      return;
    }
    const target = paging
      ? scrollByPage(event.currentTarget, index, step, (i) =>
          rows[i]?.closest("li"),
        )
      : Math.min(Math.max(index + step, 0), last);
    event.preventDefault();
    rows[target].focus();
  });
  return {
    clearCatalogKeyRows() { catalogKeyRows = undefined; },
    refreshFinderDates: () => finder?.refreshFinderDates(),
    checkSearchOwner(...args) {
      if (opening && dialog.open && !opening.current()) dialog.close();
      finder?.checkSearchOwner(...args);
    },
    refreshGroupChoices: () => finder?.refreshGroupChoices(),
    refreshScopedSessions(...args) {
      rememberVisit();
      finder?.refreshScopedSessions(...args);
    },
    showGroupChooser: (key) => show("groups", key),
    showTurnOutline: () => show("outline"),
    searchTurnMessages(viewId) {
      const turn = client.state.turns.find(turn => turnViewId(turn) === viewId) ??
        (turnViewId(client.state.historyTurn) === viewId ? client.state.historyTurn : null);
      if (turn) show("messages", "", "", { turn });
    },
    showWorkingSessions: () => show("sessions", "working"),
    showActiveSessions: () => show("sessions", "active"),
    showBranchSessions: (branch) => show("sessions", "", "", { branch }),
    recallPrompt: () => show("recall"),
    showProjectSessions: (id) => {
      if (id && client.state.threads.some((thread) => thread.projectId === id))
        show("project", id);
    },
    showLinkedSessions: (query, matches) =>
      show("sessions", "", query, { linkScope: matches }),
  };
}

const rateUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
const resourceMinute = 60000;
const resourceDetailWindow = 3 * resourceMinute;
const roundBytes = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
});
const resourceNumber = (n) => (Number.isFinite(n) && n >= 0 ? n : null);
export function resourceBytes(n) {
  if (resourceNumber(n) === null) return null;
  let unit = 0;
  while (n >= 1024 && unit < rateUnits.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${roundBytes.format(n)} ${rateUnits[unit]}`;
}
function resourcePercent(used, total) {
  return resourceNumber(used) !== null &&
    Number.isFinite(total) &&
    total > 0 &&
    used <= total
    ? (used / total) * 100
    : null;
}
function resourcePoint(sample, name, mount) {
  const disk = sample.disks?.[mount];
  switch (name) {
    case "cpu":
      return resourceNumber(sample.cpuPercent) !== null &&
        sample.cpuPercent <= 100
        ? sample.cpuPercent
        : null;
    case "ram":
      return resourcePercent(sample.ramUsedBytes, sample.ramTotalBytes);
    case "rx":
      return resourceNumber(sample.rxBytesPerSec);
    case "tx":
      return resourceNumber(sample.txBytesPerSec);
    case "used":
      return resourcePercent(disk?.usedBytes, disk?.totalBytes);
    case "read":
      return resourceNumber(disk?.readBytesPerSec);
    case "write":
      return resourceNumber(disk?.writeBytesPerSec);
  }
}
function resourceScale(max) {
  if (max <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 5, 10].find((n) => max / step <= n) ?? 10) * step;
}
const displayReading = (value, rate = false) =>
  value === null
    ? "—"
    : rate
      ? `${resourceBytes(value)}/s`
      : `${Math.round(value)}%`;

function resourceReading(sample, key, mount, rate, detail) {
  const value = sample ? resourcePoint(sample, key, mount) : null;
  const label = displayReading(value, rate);
  if (detail && (key === "ram" || key === "used")) {
    const disk = sample?.disks?.[mount];
    const used = resourceBytes(key === "ram" ? sample?.ramUsedBytes : disk?.usedBytes);
    const total = resourceBytes(key === "ram" ? sample?.ramTotalBytes : disk?.totalBytes);
    if (used || total) return `${used ?? "—"} / ${total ?? "—"}${value === null ? "" : ` (${label})`}`;
  }
  return label;
}

// A gap in the sampler or an unavailable field starts a new line; a first point stands alone.
function resourceSeries(samples, key, mount, max, interval, windowMs) {
  const end = samples.at(-1)?.atMs,
    begin = end - windowMs;
  let d = "",
    previous;
  for (const sample of samples) {
    const n = resourcePoint(sample, key, mount);
    if (n === null) {
      previous = undefined;
      continue;
    }
    const x = Math.max(
        0,
        Math.min(100, ((sample.atMs - begin) * 100) / windowMs),
      ).toFixed(2),
      y = (Math.min(1, Math.max(0, 1 - n / max)) * 29 + 1).toFixed(2);
    if (
      previous === undefined ||
      sample.atMs <= previous ||
      sample.atMs - previous > interval * 1.5
    )
      d += `M${x} ${y}l0 0`;
    else d += `L${x} ${y}`;
    previous = sample.atMs;
  }
  return d;
}
function resourceElement(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function resourceText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function resourceChart(keys) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 100 32");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const key of keys) {
    const path = document.createElementNS(ns, "path");
    path.dataset.series = key;
    path.setAttribute("vector-effect", "non-scaling-stroke");
    svg.append(path);
  }
  return svg;
}
const resources = {
  cpu: { title: "CPU", keys: ["cpu"] },
  ram: { title: "RAM", keys: ["ram"] },
  network: { title: "Network", keys: ["rx", "tx"] },
  disk: { title: "Volume", keys: ["used"], rates: ["read", "write"] },
};
const directions = { rx: "↓", tx: "↑", read: "R", write: "W" };
const readingNames = {
  cpu: "CPU used",
  ram: "RAM used",
  used: "Space used",
  rx: "Received",
  tx: "Sent",
  read: "Read",
  write: "Write",
};
function sampleTime(atMs) {
  const date = new Date(atMs);
  if (!Number.isFinite(date.getTime())) return "Time unavailable";
  sampleTimeFormat ??= new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    second: "2-digit", timeZoneName: "short",
  });
  return sampleTimeFormat.format(date);
}
function resourceInspector(chart, keys, rate, mount, caption, index, claim) {
  const readout = resourceElement("span", "resource-sample");
  readout.dir = "auto";
  readout.hidden = true;
  caption.prepend(readout);
  const marker = document.createElementNS(chart.namespaceURI, "line");
  marker.setAttribute("y1", "0");
  marker.setAttribute("y2", "32");
  marker.setAttribute("vector-effect", "non-scaling-stroke");
  marker.setAttribute("visibility", "hidden");
  chart.append(marker);
  chart.setAttribute("role", "slider");
  const rangeDescription = resourceElement("span", "sr-only");
  rangeDescription.id = `resource-range-${index}-${keys[0]}`;
  caption.append(rangeDescription);
  chart.setAttribute("aria-describedby", `resource-inspection-help ${rangeDescription.id}`);
  chart.setAttribute("aria-label", [mount, keys.map((k) => readingNames[k]).join(" and ")].filter(Boolean).join(" · "));
  chart.setAttribute("aria-valuemin", "0");
  chart.removeAttribute("aria-hidden");
  let samples = [], interval, selected, press;
  function place() {
    const view = chart.closest("#dialog-body")?.getBoundingClientRect();
    if (!view || readout.hidden) return;
    const box = chart.getBoundingClientRect();
    readout.style.visibility = box.bottom < view.top || box.top > view.bottom ? "hidden" : "";
    const height = readout.offsetHeight, below = box.bottom + 3;
    const top = below + height <= view.bottom ? below : box.top - 3 - height;
    readout.style.top = `${Math.max(view.top, Math.min(top, view.bottom - height)) - caption.getBoundingClientRect().top}px`;
  }
  function sync() {
    const i = samples.findIndex((sample) => sample.atMs === selected);
    const sample = samples[i] ?? samples.at(-1);
    if (i < 0) selected = undefined;
    const label = sample && `${sampleTime(sample.atMs)} · ${keys.map((key) =>
      `${readingNames[key]} ${resourceReading(sample, key, mount, rate, true)}`).join(" · ")}`;
    chart.setAttribute("tabindex", samples.length ? "0" : "-1");
    chart.setAttribute("aria-disabled", String(!samples.length));
    chart.setAttribute("aria-valuemax", String(Math.max(0, samples.length - 1)));
    chart.setAttribute("aria-valuenow", String(i < 0 ? Math.max(0, samples.length - 1) : i));
    chart.setAttribute("aria-valuetext", label || "No samples");
    resourceText(readout, i < 0 ? "" : label);
    readout.hidden = i < 0;
    place();
    marker.setAttribute("visibility", i < 0 ? "hidden" : "visible");
    if (i >= 0) {
      const x = 100 * (1 - (samples.at(-1).atMs - selected) / resourceDetailWindow);
      marker.setAttribute("x1", x);
      marker.setAttribute("x2", x);
    }
  }
  function clear() { select(undefined); }
  function select(at) {
    if (at === selected) return;
    if (at !== undefined) claim(clear, place);
    selected = at;
    sync();
  }
  function point(x) {
    const box = chart.getBoundingClientRect();
    if (!samples.length || !box.width || x < box.left || x > box.right) return;
    const at = samples.at(-1).atMs + ((x - box.left) / box.width - 1) * resourceDetailWindow;
    const nearest = samples.reduce((best, s) => Math.abs(s.atMs - at) < Math.abs(best.atMs - at) ? s : best);
    // A tap in an unsampled gap must not borrow a value from its far edge.
    select(Math.abs(nearest.atMs - at) <= interval * 0.75 ? nearest.atMs : undefined);
  }
  chart.onfocus = () => {
    if (!press && selected === undefined && chart.matches(":focus-visible")) select(samples.at(-1)?.atMs);
  };
  chart.onblur = clear;
  chart.onkeydown = (event) => {
    if (!samples.length || isCompositionKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const last = samples.length - 1;
    let next = samples.findIndex((s) => s.atMs === selected);
    if (next < 0) next = last;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown": next--; break;
      case "ArrowRight":
      case "ArrowUp": next++; break;
      case "Home": next = 0; break;
      case "End": next = last; break;
      default: return;
    }
    event.preventDefault();
    select(samples[Math.max(0, Math.min(next, last))].atMs);
  };
  chart.onpointerdown = (event) => {
    if (event.isPrimary && event.button === 0)
      press = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  chart.onpointermove = (event) => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) press = null;
    if (event.pointerType === "mouse" && !event.buttons) {
      point(event.clientX);
    }
  };
  chart.onpointerleave = (event) => {
    if (event.pointerType === "mouse") {
      if (document.activeElement !== chart) clear();
    }
  };
  chart.onpointercancel = () => { press = null; };
  chart.onpointerup = (event) => {
    const start = press;
    press = null;
    if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 6) {
      if (samples.length) chart.focus({ preventScroll: true });
      point(event.clientX);
    }
  };
  return (points, cadence, reset, ranges) => {
    samples = points;
    interval = cadence;
    resourceText(rangeDescription, `Past 3 minutes. ${ranges.join(". ")}`);
    if (reset) {
      selected = undefined;
      press = null;
    }
    sync();
  };
}

function resourceCard(kind, mount, mini, index, claim) {
  const def = resources[kind],
    title = mount ?? def.title;
  const node = resourceElement(
    mini ? "span" : "section",
    mini ? "resource-mini" : "resource-card",
  );
  node.dataset.metric = kind;
  if (mount != null) node.dataset.mount = mount;
  const name = resourceElement(mini ? "span" : "h3", "resource-name", title);
  name.dir = "auto";
  name.title = title;
  node.append(name);
  const values = new Map(),
    charts = [];
  function group(keys, rate) {
    const row = resourceElement("span", "resource-readings");
    for (const k of keys) {
      const tag = resourceElement("span", "resource-value");
      if (keys.length > 1) {
        const direction = resourceElement(
          "span",
          "resource-direction",
          mini ? directions[k] : readingNames[k],
        );
        direction.dataset.series = k;
        tag.append(direction, " ");
      }
      const value = resourceElement("span", "", "—");
      value.dataset.reading = k;
      values.set(k, value);
      tag.append(value);
      row.append(tag);
    }
    const chart = resourceChart(keys);
    node.append(row, chart);
    const scale = mini ? null : resourceElement("small", "resource-axis");
    const peak = mini ? null : resourceElement("small", "resource-peak");
    let inspect;
    if (scale) {
      scale.dir = peak.dir = "auto";
      const caption = resourceElement("span", "resource-chart-caption");
      caption.append(peak, scale);
      node.append(caption);
      inspect = resourceInspector(chart, keys, rate, mount, caption, index, claim);
    }
    charts.push({ keys, rate, chart, scale, peak, inspect });
  }
  group(def.keys, kind === "network");
  if (!mini && def.rates) group(def.rates, true);
  return {
    node,
    update(samples, interval, reset = false) {
      const last = samples.at(-1);
      for (const { keys, rate, chart, scale, peak, inspect } of charts) {
        const all = keys.map((key) =>
          samples
            .map((s) => resourcePoint(s, key, mount))
            .filter((v) => v !== null),
        );
        const highs = all.map((values) => values.length ? Math.max(...values) : null);
        const max = rate ? resourceScale(Math.max(0, ...highs)) : 100;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          resourceText(values.get(k), resourceReading(last, k, mount, rate, !mini));
          const d = resourceSeries(
            samples,
            k,
            mount,
            max,
            interval,
            mini ? resourceMinute : resourceDetailWindow,
          );
          const path = chart.children[i];
          if (path.getAttribute("d") !== d) path.setAttribute("d", d);
        }
        if (scale) {
          const caption = rate ? `0–${resourceBytes(max)}/s` : "0–100%";
          const peaks = highs.flatMap((high, i) => {
            if (high === null) return [];
            const value = displayReading(high, rate);
            return keys.length === 1 ? [value] : [`${directions[keys[i]]} ${value}`];
          });
          resourceText(peak, peaks.length ? `Peak ${peaks.join(" · ")}` : "");
          resourceText(
            scale,
            peaks.length ? caption : "No samples",
          );
          const ranges = all.map((nums, i) => nums.length
            ? `${readingNames[keys[i]]}: ${displayReading(Math.min(...nums), rate)} to ${displayReading(highs[i], rate)}`
            : `${readingNames[keys[i]]}: no samples`);
          inspect(samples, interval, reset, ranges);
        }
      }
    },
  };
}

const processMetrics = [
  { key: "cpu", label: "CPU", fields: ["cpuPercent"], sampleLabels: ["CPU"] },
  { key: "memory", label: "Memory", fields: ["memoryBytes"], sampleLabels: ["Resident memory"] },
  { key: "network", label: "Network", fields: ["networkRxBytesPerSec", "networkTxBytesPerSec"], directions: ["Rx", "Tx"], sampleLabels: ["TCP received", "TCP sent"] },
  { key: "disk", label: "Disk", fields: ["diskReadBytesPerSec", "diskWriteBytesPerSec"], directions: ["Read", "Write"], sampleLabels: ["Disk read", "Disk written"] },
];

function setProcessReading(output, key, field, reading) {
  const raw = resourceNumber(reading[field]);
  const partial = key === "network" && reading.networkPartial === true;
  const value = partial && raw === 0 ? null : raw;
  const text = key === "memory" ? resourceBytes(value) ?? "—" : displayReading(value, key !== "cpu");
  const atLeast = partial && value !== null;
  resourceText(output, atLeast ? `≥${text}` : text);
  if (value === null || atLeast) {
    const description = atLeast ? `At least ${text}` : "Unavailable";
    output.title = description;
    output.setAttribute("role", "img");
    output.setAttribute("aria-label", description);
  } else {
    output.removeAttribute("title");
    output.removeAttribute("role");
    output.removeAttribute("aria-label");
  }
}

function processTable(pane, onDemand) {
  const controls = resourceElement("div", "process-controls");
  const sortLabel = resourceElement("label", "", "Rank by");
  const sort = resourceElement("select");
  sort.id = "resource-process-sort";
  for (const { key, label } of processMetrics) sort.add(new Option(label, key));
  sortLabel.append(sort);
  const filter = resourceElement("input");
  filter.type = "search";
  filter.id = "resource-process-filter";
  filter.placeholder = "Name or PID";
  filter.setAttribute("aria-label", "Filter by name or PID");
  filter.onkeydown = (event) => {
    if (event.key === "Enter") event.preventDefault();
  };
  const pause = resourceElement("button", "secondary", "Pause updates");
  pause.type = "button";
  controls.append(sortLabel, pause, filter);

  const message = resourceElement("p", "process-status");
  message.setAttribute("role", "status");
  const count = resourceElement("span");
  const time = resourceElement("time");
  const summary = resourceElement("p", "process-summary");
  summary.append(count, time);
  const coverage = resourceElement("p", "process-coverage");
  const table = resourceElement("table", "process-table");
  table.setAttribute("aria-label", "Process rankings");
  const header = table.createTHead().insertRow();
  function heading(text) {
    const cell = resourceElement("th", "", text);
    cell.scope = "col";
    header.append(cell);
    return cell;
  }
  heading("#").setAttribute("aria-label", "Rank");
  heading("Process");
  const columns = processMetrics.map(({ key, label }) => {
    const cell = heading("");
    cell.dataset.processMetric = key;
    const rank = resourceElement("button", "process-rank", label);
    rank.type = "button";
    rank.setAttribute("aria-label", `Rank by ${label}`);
    rank.onclick = () => {
      if (sort.value === key) return;
      sort.value = key;
      changed();
    };
    const arrow = resourceElement("span", "process-sort-arrow", "↓");
    arrow.setAttribute("aria-hidden", "true");
    rank.append(arrow);
    cell.append(rank, resourceElement("span", "process-rank-label", label));
    if (key === "network") cell.title = "TCP connections observed across samples";
    if (key === "cpu") cell.title = "100% equals one CPU core";
    return cell;
  });
  const rows = table.createTBody();
  pane.append(controls, message, summary, coverage, table);
  let paused = false, lastSnapshot, pendingSnapshot, sampleDialog, pressingProcess;
  function focusReading(reading) {
    const index = lastSnapshot?.rows.findIndex(r => r.pid === reading.pid && r.name === reading.name);
    const target = rows.rows[index]?.cells[1].firstElementChild ?? (paused ? pause : sort);
    if (document.activeElement !== target) target.focus();
  }
  function inspect(row) {
    const snapshot = lastSnapshot;
    const reading = snapshot?.rows[row.sectionRowIndex];
    if (sampleDialog || !reading || !pane.closest("dialog[open]")) return;
    const dialog = resourceElement("dialog", "process-sample");
    dialog.setAttribute("aria-label", `Process sample for ${reading.name}, PID ${reading.pid}`);
    const name = resourceElement("h2");
    name.tabIndex = -1;
    name.autofocus = true;
    name.append(resourceElement("bdi", "", reading.name));
    const sampledAt = new Date(snapshot.sampledAtMs);
    const stamp = resourceElement("time", "", `Sampled ${sampledAt.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}`);
    stamp.dateTime = sampledAt.toISOString();
    const values = resourceElement("dl");
    processMetrics.forEach(({ key, fields, sampleLabels }) => {
      fields.forEach((field, i) => {
        const definition = resourceElement("dd");
        const value = resourceElement("span");
        setProcessReading(value, key, field, reading);
        definition.append(value);
        values.append(resourceElement("dt", "", sampleLabels[i]), definition);
      });
    });
    const back = resourceElement("button", "secondary", "Back to rankings");
    back.type = "button";
    dialog.append(name, resourceElement("p", "", `PID ${reading.pid}`), stamp, values);
    if (snapshot.networkScope !== "tcp") dialog.append(resourceElement("p", "", "Per-process network rates are unavailable."));
    else if (reading.networkPartial) dialog.append(resourceElement("p", "", "≥ marks a lower bound when TCP connections change."));
    dialog.append(back);
    function dismiss() {
      if (sampleDialog !== dialog) return;
      sampleDialog = null;
      dialog.close();
      dialog.remove();
      focusReading(reading);
    }
    back.onclick = dismiss;
    dialog.onclose = dismiss;
    dialog.oncancel = event => {
      event.preventDefault();
      dismiss();
    };
    sampleDialog = dialog;
    pane.append(dialog);
    dialog.showModal();
  }
  function setPaused(value) {
    paused = value;
    pendingSnapshot = null;
    message.classList.toggle("sr-only", paused);
    resourceText(pause, paused ? "Resume updates" : "Pause updates");
    sort.disabled = filter.disabled = paused;
    for (const cell of columns) cell.firstElementChild.disabled = paused;
  }
  pause.onclick = () => {
    if (pause.getAttribute("aria-disabled") === "true") return;
    setPaused(!paused);
    if (paused) {
      resourceText(message, "Updates paused. Resume to change the rank or filter.");
      message.hidden = false;
      const sampledAt = new Date(lastSnapshot.sampledAtMs);
      resourceText(time, `Sampled ${sampledAt.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}`);
    }
    onDemand?.();
  };
  function selectingRows() {
    const selection = document.getSelection();
    return selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(rows);
  }
  function flushPending() {
    if (pendingSnapshot && !pressingProcess && !selectingRows()) render(pendingSnapshot);
  }
  function releasePress() {
    pressingProcess = false;
    flushPending();
  }
  document.addEventListener("selectionchange", flushPending);
  document.addEventListener("pointercancel", releasePress);
  window.addEventListener("blur", releasePress);
  document.addEventListener("pointerup", () => {
    // The click must read the row that received the press.
    if (pressingProcess) setTimeout(releasePress, 0);
  });
  function request() {
    const query = filter.value.trim();
    return [...query].length <= 128 ? { sort: sort.value, query, paused } : null;
  }
  function render(snapshot, error) {
    if (lastSnapshot === snapshot && !error && snapshot) return;
    if (!snapshot) pressingProcess = false;
    if (!snapshot && !error && sampleDialog) {
      const dialog = sampleDialog;
      sampleDialog = null;
      dialog.close();
      dialog.remove();
    }
    if (snapshot?.supported && !error && !pane.hidden && (pressingProcess || selectingRows())) {
      pendingSnapshot = snapshot;
      if (!pressingProcess) {
        resourceText(message, "Updates paused while text is selected.");
        message.hidden = false;
      }
      return;
    }
    pendingSnapshot = null;
    const focusedButton = document.activeElement?.closest(".process-inspect");
    const focusedReading = focusedButton && lastSnapshot?.rows[focusedButton.closest("tr").sectionRowIndex];
    if (paused) setPaused(false);
    lastSnapshot = snapshot;
    pane.dataset.sort = sort.value;
    for (const cell of columns) {
      if (cell.dataset.processMetric === sort.value) cell.setAttribute("aria-sort", "descending");
      else cell.removeAttribute("aria-sort");
    }
    const valid = request();
    const readings = valid && snapshot?.supported && !error ? snapshot.rows : [];
    pause.setAttribute("aria-disabled", String(!readings.length));
    const ranking = processMetrics.find(({ key }) => key === sort.value);
    const filtered = !!filter.value.trim();
    let status = "";
    if (!valid) status = "Use 128 characters or fewer.";
    else if (error) status = "Process readings unavailable.";
    else if (!snapshot) status = "Loading processes…";
    else if (!snapshot.supported) status = "Process readings unavailable on this host.";
    else if (filtered && !snapshot.matchedCount) status = "No matching processes.";
    else if (snapshot.warmingUp) status = "Collecting initial rate readings…";
    else if (!readings.length) status = snapshot.matchedCount
      ? `${ranking.label} readings unavailable for these processes.`
      : "No processes reported.";
    resourceText(message, status);
    message.hidden = !status;
    table.hidden = !readings.length && !header.contains(document.activeElement);
    summary.hidden = !readings.length;
    resourceText(count, readings.length
      ? `${readings.length} of ${filtered ? snapshot.matchedCount : snapshot.processCount} ${filtered ? "matches" : "processes"}` : "");
    if (readings.length) {
      const sampledAt = new Date(snapshot.sampledAtMs);
      time.dateTime = sampledAt.toISOString();
      resourceText(time, `Updated ${localTimeLabel(sampledAt, undefined, true)}`);
    } else {
      time.removeAttribute("datetime");
      resourceText(time, "");
    }
    let context = "";
    if (snapshot?.supported && !error && valid) {
      if (sort.value === "cpu") context = "100% equals one CPU core.";
      if (sort.value === "network" && snapshot.matchedCount) context = snapshot.networkScope === "tcp"
        ? "TCP connections observed across samples. ≥ marks a lower bound."
        : "Per-process network rates are unavailable.";
    }
    resourceText(coverage, context);
    coverage.hidden = !context;
    while (rows.rows.length > readings.length) rows.deleteRow(-1);
    const scores = readings.map(row => {
      const values = ranking.fields.map((field) => resourceNumber(row[field]));
      if (values.includes(null) && !(ranking.key === "network" && row.networkPartial)) return 0;
      return values.reduce((sum, value) => sum + (value ?? 0), 0);
    });
    const peak = Math.max(0, ...scores);
    for (const [index, reading] of readings.entries()) {
      let row = rows.rows[index];
      if (!row) {
        row = rows.insertRow();
        row.insertCell().textContent = String(index + 1);
        const identity = resourceElement("th", "process-identity");
        identity.scope = "row";
        const inspectButton = resourceElement("button", "process-inspect");
        inspectButton.type = "button";
        inspectButton.setAttribute("aria-haspopup", "dialog");
        inspectButton.onpointerdown = event => { pressingProcess = event.isPrimary && event.button === 0; };
        inspectButton.onclick = () => {
          if (row.isConnected) inspect(row);
          releasePress();
        };
        inspectButton.append(resourceElement("bdi"));
        identity.append(inspectButton, resourceElement("small"));
        row.append(identity);
        for (const { key, directions } of processMetrics) {
          const cell = row.insertCell();
          cell.dataset.processMetric = key;
          for (const direction of directions ?? [""]) {
            const pair = resourceElement("span", "process-reading");
            if (direction) {
              const prefix = resourceElement("small", "", direction);
              const longName = { Rx: "Received", Tx: "Sent" }[direction];
              if (longName) {
                prefix.title = longName;
                prefix.replaceChildren(resourceElement("span", "sr-only", longName));
                const short = resourceElement("span", "", direction);
                short.setAttribute("aria-hidden", "true");
                prefix.append(short);
              }
              pair.append(prefix);
            }
            pair.append(resourceElement("span"));
            cell.append(pair);
          }
        }
      }
      const identity = row.cells[1];
      const inspectButton = identity.firstElementChild;
      identity.setAttribute("aria-label", `${reading.name}, PID ${reading.pid}`);
      resourceText(inspectButton.firstElementChild, reading.name);
      inspectButton.setAttribute("aria-label", `View metrics for ${reading.name}, PID ${reading.pid}`);
      inspectButton.title = reading.name;
      resourceText(identity.lastElementChild, `PID ${reading.pid}`);
      row.dataset.pid = String(reading.pid);
      row.style.setProperty("--process-share", `${peak ? 100 * scores[index] / peak : 0}%`);
      for (const [i, { key, fields }] of processMetrics.entries()) {
        const cell = row.cells[i + 2];
        fields.forEach((field, j) => setProcessReading(cell.children[j].lastElementChild, key, field, reading));
      }
    }
    if (focusedReading && !pane.hidden && pane.closest("dialog[open]")) focusReading(focusedReading);
  }
  function changed() {
    render(null);
    onDemand?.();
  }
  sort.onchange = changed;
  filter.oninput = changed;
  function reset() {
    filter.value = "";
    sort.value = "cpu";
    render(null);
  }
  reset();
  return { render, reset, request };
}

export function installResourceMonitor(button, showDetails, processDemandChanged) {
  const mini = button.querySelector(".resource-miniature"),
    compactReading = button.querySelector(".resource-compact-reading");
  const detail = resourceElement("div", "resource-details");
  detail.id = "resource-details";
  const note = resourceElement("p", "resource-note");
  const grid = resourceElement("div", "resource-grid");
  const help = resourceElement("p", "sr-only", "Use Left and Right to read earlier and later samples. Home and End select the first and latest samples.");
  help.id = "resource-inspection-help";
  const overview = resourceElement("section");
  overview.id = "resource-overview";
  overview.append(note, help, grid);
  const processPane = resourceElement("section", "process-pane");
  processPane.id = "resource-processes";
  let processes;
  const views = resourceElement("div", "resource-views");
  views.setAttribute("role", "group");
  views.setAttribute("aria-label", "Resource view");
  const choices = [overview, processPane].map((panel, i) => {
    const choice = resourceElement("button", "", i ? "Top processes" : "Overview");
    choice.type = "button";
    choice.setAttribute("aria-controls", panel.id);
    choice.onclick = () => selectView(i === 1);
    views.append(choice);
    return choice;
  });
  detail.append(views, overview, processPane);
  function selectView(open, notify = true) {
    if (notify && processPane.hidden === !open) return;
    if (open) {
      clearSample?.();
      processes ??= processTable(processPane, processDemandChanged);
    }
    overview.hidden = open;
    processPane.hidden = !open;
    choices[0].setAttribute("aria-pressed", String(!open));
    choices[1].setAttribute("aria-pressed", String(open));
    if (!open) {
      processes?.reset();
      if (notify && detail.closest("dialog[open]")) updateDetail();
    }
    if (detail.parentElement) detail.parentElement.scrollTop = 0;
    if (notify) processDemandChanged?.();
  }
  function processRequest() {
    return !processPane.hidden && detail.closest("dialog[open]") &&
      processPane.checkVisibility({ visibilityProperty: true }) ? processes.request() : null;
  }
  byId("dialog").addEventListener("close", () => {
    if (!processPane.hidden && !detail.closest("dialog[open]")) selectView(false);
  });
  selectView(false, false);
  let last = null,
    visible = false,
    mountKey,
    mounts = [],
    miniCards,
    cards,
    interval = 3000,
    samples = [],
    clearSample, placeSample;
  function claimSample(clear, place) {
    if (clearSample !== clear) clearSample?.();
    clearSample = clear;
    placeSample = place;
  }
  byId("dialog-body").addEventListener("scroll", () => placeSample?.(), { passive: true });
  new ResizeObserver(() => placeSample?.()).observe(grid);
  function build(wrapper, compact, mounts) {
    const list = [
      resourceCard("cpu", null, compact, 0, claimSample),
      resourceCard("ram", null, compact, 0, claimSample),
      resourceCard("network", null, compact, 0, claimSample),
      ...mounts.map((m, i) => resourceCard("disk", m, compact, i, claimSample)),
    ];
    wrapper.replaceChildren(...list.map((c) => c.node));
    return list;
  }
  function updateTime() {
    resourceText(
      note,
      samples.length
        ? "Past 3 minutes · Updated " +
            localTimeLabel(new Date(samples.at(-1).atMs), undefined, true)
        : "Resource readings unavailable.",
    );
  }
  function updateDetail(reset = false) {
    cards ??= build(grid, false, mounts);
    updateTime();
    for (const card of cards) card.update(samples, interval, reset);
  }
  function update(data, enabled = true, preferredMounts) {
    const has = Array.isArray(data?.samples) && data.samples.length > 0;
    const requested = preferredMounts ?? data?.selectedMounts ?? [];
    const nextMounts = Array.isArray(requested)
      ? [...new Set(requested.filter((m) => typeof m === "string"))]
      : [];
    const key = JSON.stringify(nextMounts);
    if (
      last === data &&
      visible === Boolean(enabled && has) &&
      key === mountKey
    )
      return;
    last = data;
    visible = Boolean(enabled && has);
    button.hidden = !visible;
    if (key !== mountKey) {
      clearSample = placeSample = undefined;
      mountKey = key;
      mounts = nextMounts;
      miniCards = cards = undefined;
    }
    interval =
      Number.isFinite(data?.intervalMs) && data.intervalMs > 0
        ? data.intervalMs
        : 3000;
    const ordered = (data?.samples ?? [])
      .filter((s) => Number.isFinite(s?.atMs))
      .slice(-128);
    const end = ordered.at(-1)?.atMs;
    samples = ordered.filter(
      (s, i) =>
        s.atMs >= end - resourceDetailWindow &&
        (i === 0 || s.atMs > ordered[i - 1].atMs),
    );
    if (visible) {
      miniCards ??= build(mini, true, mounts);
      const recent = samples.filter(
        (sample) => sample.atMs >= end - resourceMinute,
      );
      for (const card of miniCards) card.update(recent, interval);
      const cpu = samples.length ? resourcePoint(samples.at(-1), "cpu") : null;
      resourceText(compactReading, cpu === null ? "" : displayReading(cpu));
      button.title =
        cpu === null
          ? "Host resources"
          : `Host resources · CPU ${displayReading(cpu)}`;
    }
    if (!overview.hidden && detail.closest("dialog[open]")) updateDetail();
  }
  button.onclick = () => {
    if (!visible || document.querySelector("dialog[open]")) return;
    selectView(false, false);
    updateDetail(true);
    showDetails(detail);
    if (detail.parentElement) detail.parentElement.scrollTop = 0;
  };
  return { update, updateTime, processRequest, updateProcesses: (snapshot, error) => processes?.render(snapshot, error) };
}
