import { selectionMarkdown } from "./copy-markdown.js";
import { installFindSelection } from "./viewer-display.js";
import { readPickLink } from "./patch-view.js";
import { assistantPreviewText, inlineMarkdownTokens } from "./file-citations.js";
import { parseQuestionReply } from "./questions.js";
import {
  canAcceptCatalogInput,
  exactSessionId,
  recalledPluginPrompt,
  excerptDisplayEnd,
  isStreamRetry,
  itemLifecycle,
  recordedAgentPath,
  recency,
  sessionTime,
  SESSION_COLORS,
  THREAD_LIST_ID_LIMIT,
  spawnedSessionParent,
  turnViewId,
  withinSessionDateRange,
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
  let lastContainerWidth;
  const observer = new ResizeObserver(() => {
    const width = workspace.clientWidth;
    if (drag && width !== lastContainerWidth) finish(false);
    lastContainerWidth = width;
    sync();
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
      for (const option of options) option.removeAttribute("hidden");
      more.value = "";
      const defaultWidth = more.getBoundingClientRect().width;
      used += defaultWidth + gap;
      const trim = () => {
        while (shown && (used > available || shown > limit))
          used -= widths[--shown];
      };
      trim();
      if (eligible.indexOf(current) >= shown) {
        more.value = active;
        used += more.getBoundingClientRect().width - defaultWidth;
        trim();
      }
    }
    for (const [index, button] of buttons.entries()) {
      const visible = eligible.indexOf(button);
      button.toggleAttribute("hidden", visible < 0 || visible >= shown);
      options[index].toggleAttribute("hidden", !button.hidden || visible < 0);
      // Native type-ahead can select a hidden option unless it is disabled.
      options[index].disabled = options[index].hidden;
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
  marker.hidden = !color;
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
    menu.setAttribute(
      "aria-label",
      summary
        ? `Actions for ${summary} sessions`
        : more.getAttribute("aria-label"),
    );
    if (tmuxGroup && (!connected() || !desktopViewport.matches)) {
      const hadFocus = tmuxGroup.contains(document.activeElement);
      tmuxGroup.remove();
      tmuxGroup = null;
      if (hadFocus)
        menu.querySelector(menuChoices)?.focus({ preventScroll: true });
    }
    const name = (!summary && clippedTitle?.(row)) || "";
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

function linkedDestinationKey({ main, side, turn, review }) {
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

function shortTurnLabel(turn) {
  const id = [...turn];
  return id.length > 24
    ? `${id.slice(0, 10).join("")}…${id.slice(-10).join("")}`
    : turn;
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
    search(text, (start, end) => {
      starts.push(start);
      ends.push(end);
      if (groupStarts) return groupStarts[lowerBound(groupStarts, end)] ?? text.length;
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

export function lowerBound(offsets, target) {
  let low = 0, high = offsets.length;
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

export function foldIndexedText(text) {
  if (!/[a-z]|[^\x00-\x7f]/.test(text)) return text;
  // An older browser can classify a character in the newer case tables as unassigned.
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
  function sourceAt(index) {
    while (source < text.length) {
      const code = text.codePointAt(source);
      const width = code < 128 ? 1 : foldIndexedPart(String.fromCodePoint(code)).length;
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

function messageExcerptFrom(source, pos, length, before = 40) {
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

function matchAt(text, index, after, excerpt) {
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
  if (parent.firstChild) parent.replaceChildren();
  appendSearchMatch(parent, parts);
  return true;
}
export function appendSearchMatch(node, [before, match, after]) {
  const mark = document.createElement("mark");
  mark.textContent = match;
  node.append(before, mark, after);
}

function appendFinderMatch(node, [before, hit, after]) {
  const prefix = document.createElement("span");
  prefix.className = "finder-match-prefix";
  prefix.textContent = before;
  appendSearchMatch(node, [prefix, hit, after]);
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

export function installNavigator({
  isRenderedSession,
  canShowOutline,
  catalogQueryText,
  catalogQueryTargetsSessions,
  selectedDirectory,
  directoryPathText,
  headerHasOutline,
  openDecisionInbox,
  exportArchivedConversation,
  turnIdButton,
  newProjectSession,
  catalogGroupChoices,
  jumpToGroup,
  client,
  sessionWindow,
  openThread,
  reserveLinkedSessionTab,
  linkedWindowUrl,
  threadTitle,
  reconcile,
  pill,
  sessionGroup,
  statusText,
  failureReason,
  agentOutcomes,
  readComposerSelection,
  restorePrompt,
  jumpToTurn,
  turnOutline,
  firstUnreadOutlineTurn,
  outlineTurns,
  loadedMessageText,
}) {
  const dialog = byId("navigator");
  const input = byId("navigator-search");
  const list = byId("navigator-list");
  const sortButton = byId("navigator-sort");
  const dateFilter = byId("navigator-date-filter"), dates = byId("navigator-dates");
  const since = byId("navigator-since"), before = byId("navigator-before");
  const dateKind = byId("navigator-date-kind"), clearDates = byId("navigator-clear-dates");
  const sinceLabel = byId("navigator-since-label"), beforeLabel = byId("navigator-before-label");
  let dateRange;
  const groupNeedsYou = byId("group-needs-you");
  const more = byId("navigator-more");
  const retry = byId("navigator-retry");
  const retrySessionsLabel = retry.textContent;
  const empty = byId("navigator-empty");
  const archive = byId("navigator-archive");
  const archiveMessages = byId("navigator-archive-messages");
  const previewPanel = byId("archive-preview");
  const previewHistory = byId("archive-preview-history");
  const previewMatches = byId("archive-preview-matches");
  const matchPosition = byId("archive-match-position");
  const previousMatch = byId("archive-match-previous");
  const nextMatch = byId("archive-match-next");
  const browseTurns = byId("archive-browse-turns");
  const searchAgain = byId("archive-search-again");
  const previewMore = byId("archive-preview-more");
  const previewExport = byId("archive-preview-export");
  const previewRestore = byId("archive-preview-restore");
  const previewRestoreError = byId("archive-preview-restore-error");
  const previewStatus = byId("archive-preview-status");
  let archiveDateTime;
  function refreshFinderDates() {
    archiveDateTime = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "medium",
    });
    for (const container of [list, previewHistory])
      for (const time of container.querySelectorAll("time[datetime]"))
        time.refreshClock();
  }
  refreshFinderDates();
  const createInProject = byId("navigator-create-project-session");
  const titles = {
    sessions: "Switch sessions",
    groups: "Jump to group",
    project: "Project sessions",
    recall: "Recall a prompt",
    outline: "Turn outline",
    messages: "Search this conversation",
    working: "Working sessions",
    attention: "Sessions needing you",
  };
  const outlineButton = byId("navigator-turn-outline");
  const outcomeLabel = byId("navigator-outcome"), outcome = outcomeLabel.querySelector("select");
  const countOutcomes = byId("navigator-count-outcomes"), outcomeCounts = byId("navigator-outcome-counts");
  function canSwitchToOutline() {
    return mode === "messages" && !headerHasOutline() && canShowOutline();
  }
  const previousButton = byId("navigator-previous");
  const inboxButton = byId("open-inbox-from-switcher");
  const visitKey = "codex-web-session-visits";
  let recentVisits = [],
    visitAccount = client.state.catalogAccount,
    recentlyOpenedFirst = false;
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
  function hasVisitOrder() {
    return (
      mode === "sessions" && !dateRange && !searchDirectory && !searchBranch && !scope && !catalogLinkScope && !input.value.trim()
    );
  }
  function previousSession() {
    const id = visits.find((visit) => visit !== client.state.mainId);
    return client.state.threads.find((thread) => thread.id === id);
  }
  function updateHeader() {
    const previous =
      mode === "sessions" && !dateRange && !searchDirectory && !searchBranch && !scope && !catalogLinkScope && previousSession();
    if (previousButton.hidden !== !previous) previousButton.hidden = !previous;
    const title = previous ? threadTitle(previous) : "";
    if (previousButton.title !== title) previousButton.title = title;
    const hideInbox =
      mode !== "sessions" || scope !== "attention" || !openDecisionInbox;
    if (inboxButton.hidden !== hideInbox) inboxButton.hidden = hideInbox;
  }
  previousButton.onclick = () => {
    const previous = previousSession();
    if (previous) {
      dialog.close();
      openThread(previous.id);
    }
  };
  inboxButton.onclick = () => {
    const query = input.value;
    dialog.close();
    openDecisionInbox?.(query);
  };
  const author = byId("navigator-author").querySelector("select");
  const matchCase = byId("navigator-match-case"), wholeWords = byId("navigator-whole-words");
  function messageOptions() {
    if (matchCase.checked || wholeWords.checked)
      return { caseSensitive: matchCase.checked, wholeWord: wholeWords.checked };
  }
  let sessionSearch,
    searchCursor,
    localSearch,
    lookup = 0;
  let refreshLocalSessions, highlightedOption;
  let heldSessionResult, releasedTouchResult, resultTab;
  function resultKey(target) {
    const button = target.closest?.(
      ".navigator-option, .navigator-result-action",
    );
    return button?.id || button?.dataset.session;
  }
  document.addEventListener(
    "pointerdown",
    () => {
      releasedTouchResult = null;
    },
    true,
  );
  list.addEventListener(
    "click",
    (event) => {
      const original = releasedTouchResult;
      releasedTouchResult = null;
      if (
        original &&
        (event.detail || event.pointerType) &&
        original !== resultKey(event.target)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (mode === "groups" && dialog.open) {
          // Require a fresh choice before Enter can activate the group under a stale touch.
          groupChoiceRemoved = true;
          input.focus({ preventScroll: true });
        }
      }
    },
    true,
  );
  function releaseSessionResult() {
    const held = heldSessionResult;
    if (!held) return;
    heldSessionResult = null;
    held.listeners.abort();
    if (held.changed && activeSessionSearch(held.search))
      refreshMetadataMatches(held.search);
  }
  list.addEventListener("pointerdown", (event) => {
    const key = resultKey(event.target);
    if (
      (event.button !== 0 && event.button !== 1) ||
      !event.isPrimary ||
      (mode !== "groups" && !sessionSearch?.saved && !recentlyOpenedFirst) ||
      !key
    )
      return;
    heldSessionResult?.listeners.abort();
    const listeners = new AbortController();
    const held = (heldSessionResult = { search: sessionSearch, listeners });
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener(
      "pointerup",
      (up) => {
        if (up.pointerId !== event.pointerId) return;
        // A compatibility click can land after the touch ends and the results move.
        if (up.pointerType === "touch") releasedTouchResult = key;
        setTimeout(() => {
          if (heldSessionResult === held) releaseSessionResult();
        }, 0);
      },
      options,
    );
    document.addEventListener(
      "pointercancel",
      (cancel) => {
        if (cancel.pointerId === event.pointerId) releaseSessionResult();
      },
      options,
    );
    list.addEventListener("click", releaseSessionResult, {
      signal: listeners.signal,
    });
  });
  let renderedKeyedMode;
  let groupOptionId = 0;
  let seenSearchCursors = new Set();
  let projectedItems = new Map();
  let messageCounts = new Map();
  let excerptSource;
  let messageReturn, messageHistory, messagePageError, messageTurn, ownerVisit;
  let recallSelection, openedFromSearchAction, searchDirectory, searchBranch;
  let historyAvailability;
  let outlineRecent, outlineEarlier, outlineUnread, outlineReturn, outlineScan;
  let countingOutcomes;
  function availableHistory() {
    if (mode === "messages" || mode === "outline" || mode === "recall")
      return client.historyAvailability(sourceThreadId);
  }
  const current = (n) =>
    generation === n &&
    (!ownerVisit || ownerVisit()) &&
    sourceAccount === client.state.catalogAccount &&
    dialog.open &&
    (Boolean(refreshLocalSessions) || client.state.selectedId === sourceThreadId);
  let archiveCursor = null;
  const archiveCursors = new Set();
  let preferredArchiveId, archiveOnline, archivePreview;
  let searchingArchiveMessages = false;
  let projectPage;
  let groupChoiceRemoved = false;
  let scope = "",
    catalogLinkScope;
  let restoring = false;
  let keyboardTarget = input;
  let mode,
    sourceAccount,
    sourceThreadId,
    selected,
    matches,
    generation = 0,
    timer;

  function moveHighlight(index) {
    if (projectPage) {
      projectPage.chooseAgain = false;
      lookup++;
    }
    if (mode === "archived" && matches?.length) preferredArchiveId = null;
    if (sessionSearch) {
      sessionSearch.restoreId = null;
      sessionSearch.userSelected = true;
    }
    highlight(index, true);
  }

  function highlight(index, scroll = false) {
    selected = Math.min(Math.max(index, 0), list.children.length - 1);
    const row = list.children[selected];
    const active = row?.matches(".navigator-option")
      ? row
      : row?.querySelector(".navigator-option");
    if (highlightedOption !== active) {
      highlightedOption?.setAttribute("aria-selected", "false");
      const oldButton = highlightedOption
        ?.closest('[role="row"]')
        ?.querySelector(".navigator-result-action");
      if (oldButton) oldButton.tabIndex = -1;
      highlightedOption = active;
      active?.setAttribute("aria-selected", "true");
      const button = row?.querySelector(".navigator-result-action");
      if (button) button.tabIndex = 0;
    }
    if (!active) {
      keyboardTarget.removeAttribute("aria-activedescendant");
      return;
    }
    if (keyboardTarget.getAttribute("aria-activedescendant") !== active.id)
      keyboardTarget.setAttribute("aria-activedescendant", active.id);
    if (scroll) active.scrollIntoView({ block: "nearest" });
  }

  async function openResultTab(index) {
    if (!matches[index] || !current(generation)) return;
    const tab = reserveLinkedSessionTab(false);
    if (!tab) return;
    resultTab = tab;
    try {
      await choose(index, input, tab);
    } catch (error) {
      if (resultTab === tab && current(generation)) draw(matches, error.message);
    } finally {
      if (resultTab === tab) resultTab = null;
      tab.finish();
    }
  }

  async function choose(index, opener = input, destinationTab = null) {
    const item = matches[index];
    if (!item || restoring || sourceAccount !== client.state.catalogAccount)
      return;
    if (mode === "groups") {
      jumpToGroup(item.id, () => {
        if (!current(generation) || !matches.some((row) => row.id === item.id))
          return false;
        dialog.close();
        return true;
      });
      return;
    }
    if (mode === "messages" || mode === "outline") {
      const n = generation,
        token = ++lookup;
      try {
        const active = () => current(n) && token === lookup;
        const saved = mode === "outline" && outlineScan?.turns.find(turn => turnViewId(turn) === item.turnId);
        if (saved && !(await outlineScan.source.open(saved, active))) return;
        const point = currentMessagePoint(item);
        const ok = point && await jumpToTurn(
          sourceThreadId,
          point,
          active,
          () => {
            if (mode === "messages") rememberMessageSearch(point);
            else {
              const turn = client.state.thread.historyMode === "legacy" &&
                client.state.turns.find(turn => turnViewId(turn) === point.turnId);
              outlineReturn = {
                current: client.sessionVisit(sourceThreadId, { allowOffline: true }),
                query: input.value,
                outcome: outcome.value,
                selected: turn
                  ? { ...point, nativeTurnId: turn.id, openingItem: turn.items[0] }
                  : point,
              };
            }
            dialog.close();
          },
        );
        if (!ok && current(n) && lookup === token) {
          if (point?.turnCursor && client.state.thread.historyMode === "legacy") {
            const rows = revealedMessageRows(point);
            retry.hidden = rows !== matches;
            draw(rows, rows === matches ? "This search result changed. Search again." :
              "The saved reply is open. Choose a visible match.", item.id);
          } else {
            empty.textContent = "This message or turn is no longer available.";
            empty.hidden = false;
          }
        }
      } catch (error) {
        if (current(n) && lookup === token) {
          if (mode === "outline" && error.historyChanged) {
            resetOutlineScan();
            drawOutline();
          }
          empty.textContent = error.message;
          empty.hidden = false;
        }
      }
      return;
    }
    if (mode === "sessions" && item.link) {
      const tab = destinationTab ?? (item.link.review ? reserveLinkedSessionTab(false) : null);
      if (item.link.review && !tab) return;
      try {
        if (sessionSearch?.link?.links)
          await openBundledLink(sessionSearch, item, tab);
        else await findLinkedSession(sessionSearch, true, tab);
      } finally {
        tab?.finish();
      }
      return;
    }
    if (mode === "sessions" && (item.exact || destinationTab)) {
      const n = generation,
        token = ++lookup;
      const valid = () => current(n) && token === lookup;
      const { thread, status } = await client.findSessionById(
        item.id,
        searchDirectory || "",
        valid,
        Boolean(destinationTab),
      );
      if (!valid()) return;
      if (!thread || !withinSessionDateRange(thread, dateRange) || (searchDirectory && thread.cwd !== searchDirectory) ||
          (searchBranch && recordedGitBranch(thread.gitInfo) !== searchBranch)) {
        const retry = status === "retry" || status === "unsupported";
        draw(
          destinationTab && retry ? matches : matches.filter((row) => row.id !== item.id),
          retry
            ? "Could not verify this session. Search again to retry."
            : "This session is no longer available.",
        );
        return;
      }
    }
    if (mode === "archived") {
      return searchingArchiveMessages
        ? openArchivePreview(item, index, opener)
        : restoreArchived(item);
    }
    if (mode === "project") {
      const page = projectPage,
        n = generation,
        token = ++lookup;
      const valid = () =>
        current(n) &&
        token === lookup &&
        projectPage.revision === client.state.projectListRevision &&
        projectPage.online;
      try {
        await page.pending;
        if (!valid() || !matches.some((row) => row.id === item.id)) return;
        if (page.refreshPages) {
          if (!more.hidden) more.focus({ preventScroll: true });
          return;
        }
        const thread = await client.findProjectSession(scope, item.id, valid);
        if (!valid()) return;
        if (!thread || thread.projectId !== scope) {
          projectPage.chooseAgain = true;
          draw(
            matches.filter((row) => row.id !== item.id),
            "This session is no longer in this project. Choose another session.",
          );
          return;
        }
      } catch (error) {
        if (valid()) draw(matches, error.message);
        return;
      }
    }
    if (refreshLocalSessions) {
      // A catalog notification can remove the clicked row before the next paint.
      refreshLocalSessions();
      if (!matches.some((row) => row.id === item.id)) return;
    } else if (sessionSearch?.saved) {
      if (!activeSessionSearch(sessionSearch)) return;
      refreshMetadataMatches(sessionSearch, true);
      if (!matches.some((row) => row.id === item.id)) return;
    }
    if (destinationTab) {
      if (matches.some((row) => row.id === item.id))
        destinationTab.finish(linkedWindowUrl({ main: item.id }));
      return;
    }
    dialog.close();
    if (mode === "sessions" || mode === "project") openThread(item.id);
    else if (mode === "recall") {
      if (ownerVisit())
        restorePrompt(sourceThreadId, item.text, recallSelection, item.bindings);
    } else {
      const target = byId("messages").querySelector(
        `[data-item-id="${CSS.escape(item.id)}"]`,
      );
      if (!target) return;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "center" });
    }
  }

  function canFindOffline(id) {
    return client.state.mainId === id && client.historyAvailability(id) === "offline";
  }

  function needsSearchAttach(id) {
    const { state } = client;
    return state.mainId !== id || state.thread?.id !== id || state.loadingThread;
  }

  async function findInResult(row, search) {
    if (!matches.includes(row)) return;
    if (refreshLocalSessions) refreshLocalSessions();
    else {
      if (!search || !activeSessionSearch(search)) return;
      refreshMetadataMatches(search, true);
    }
    if (!matches.some((item) => item.id === row.id && item.findInSession)) return;
    const query = search?.query ?? input.value.trim();
    const role = search?.messageAuthor ?? "all";
    const { state } = client;
    const offline = state.connection !== "connected";
    if (offline && !canFindOffline(row.id)) return;
    const handoff = ++generation;
    if (search) search.generation = handoff;
    refreshLocalSessions = null;
    sourceThreadId = state.selectedId;
    const needsAttach = !offline && needsSearchAttach(row.id);
    const explicitOpen = row.findInSession === "open";
    draw([], `Checking messages in ${row.title}…`);
    dialog.setAttribute("aria-busy", "true");
    input.readOnly = true;
    author.disabled = true;
    input.focus();
    function keepResult(notice) {
      input.readOnly = false;
      author.disabled = false;
      dialog.removeAttribute("aria-busy");
      ownerVisit = null;
      if (search) {
        search.checkNotice = notice;
        search.restoreId = row.id;
        refreshMetadataMatches(search, true);
        search.restoreId = null;
      } else update(notice, row.id);
    }
    const noMatch = "The session matched the catalog search. No visible message contains these words.";
    let firstPage = null, readError;
    if (needsAttach) {
      if (!explicitOpen) {
        ownerVisit = client.sessionVisit(sourceThreadId);
        try {
          firstPage = await client.checkCatalogMessages(row.id, query, role);
        } catch (error) {
          if (current(handoff)) keepResult(`Could not check messages. ${error.message}`);
          return;
        }
        if (!current(handoff)) return;
        if (!firstPage) {
          keepResult("This server checks messages after you open the session. Choose Open and search.");
          return;
        }
        if (!firstPage.data.length && !firstPage.nextCursor) {
          keepResult(noMatch);
          return;
        }
      }
      ownerVisit = null;
      sourceThreadId = row.id;
      empty.textContent = `Opening ${row.title}…`;
      const opening = openThread(row.id);
      ownerVisit = client.sessionVisit(row.id);
      await opening;
    }
    if (generation !== handoff || !dialog.open) return;
    const visit = client.sessionVisit(row.id, { allowOffline: true });
    if (!current(handoff) || !visit() || state.thread?.id !== row.id ||
        (!offline && (state.loadingThread || state.sessionUnavailable))) {
      dialog.close();
      return;
    }
    ownerVisit = visit;
    empty.textContent = `Checking messages in ${row.title}…`;
    if (!offline && client.supportsSavedMessageSearch()) {
      try {
        firstPage = await client.searchMessages(row.id, query, null, role, firstPage);
      } catch (error) {
        firstPage = null;
        if (client.supportsSavedMessageSearch()) readError = error.message;
      }
    }
    if (!current(handoff) || !visit()) return;
    const canSearch = firstPage ? firstPage.data.length || firstPage.nextCursor :
      (!offline && state.hasOlderTurns) || !loadedMessages(query, role).next().done;
    if (!canSearch) {
      keepResult(firstPage ? noMatch :
        readError ? `No match in the loaded turns. Could not check saved messages. ${readError}` :
        "No visible match in the loaded turns.");
      return;
    }
    dialog.close();
    show("messages", "", query, { visit, firstPage, readError, messageAuthor: role });
  }

  async function restoreArchived(row, preview) {
    const visit = generation;
    if (restoring || !current(visit) || !matches.includes(row)) return;
    if (
      preview &&
      (archivePreview !== preview || preview.generation !== visit ||
        !previewPanel.open || client.state.connection !== "connected" ||
        !client.hasArchivedSession(row.id))
    )
      return;
    if (searchingArchiveMessages && !client.hasArchivedSession(row.id)) {
      removeUnavailableArchiveResults();
      return;
    }
    restoring = true;
    if (preview) {
      preview.controller.abort();
      previewRestoreError.textContent = "";
      previewExport.disabled = true;
      previewRestore.setAttribute("aria-disabled", "true");
      previewRestore.textContent = "Restoring…";
    }
    try {
      const acknowledged = await client.restoreSession(row.id);
      if (!current(visit) || client.state.connection !== "connected") return;
      if (preview) {
        if (archivePreview !== preview) return;
        if (!acknowledged) return unavailableArchivePreview();
        closeArchivePreview(false);
      }
      dialog.close();
      openThread(row.id);
    } catch (error) {
      if (current(visit) && preview && archivePreview === preview) {
        if (!client.hasArchivedSession(row.id)) return unavailableArchivePreview();
        previewRestoreError.textContent = `Could not restore this session. ${error.message}`;
        preview.controller = new AbortController();
      } else if (!preview && current(visit)) {
        empty.textContent = error.message;
        empty.hidden = false;
      }
    } finally {
      restoring = false;
      if (preview && archivePreview === preview) {
        previewExport.disabled = false;
        previewRestore.removeAttribute("aria-disabled");
        previewRestore.textContent = "Restore and open";
        if (preview.loading && !preview.controller.signal.aborted) {
          preview.loading = false;
          if (preview.matchMode) void loadArchiveMatch(preview, preview.requestedMatch);
          else void loadArchivePreview();
        }
      }
    }
  }

  function closeArchivePreview(restoreFocus = true) {
    const visit = archivePreview;
    archivePreview = null;
    visit?.controller.abort();
    if (previewPanel.open) previewPanel.close();
    previewHistory.replaceChildren();
    byId("archive-preview-name").textContent = "";
    showSessionColor(byId("archive-preview-color"));
    const path = byId("archive-preview-directory");
    path.textContent = path.title = "";
    previewStatus.textContent = "";
    previewRestoreError.textContent = "";
    previewRestore.removeAttribute("aria-disabled");
    previewRestore.textContent = "Restore and open";
    if (restoreFocus && visit && current(visit.generation)) {
      const opener = visit.opener.isConnected
        ? visit.opener
        : list.querySelector(
            `.archive-preview-action[data-session="${CSS.escape(visit.id)}"]`,
          );
      (opener ?? input).focus({ preventScroll: true });
      list.scrollTop = visit.scrollTop;
    }
  }

  function unavailableArchivePreview() {
    preferredArchiveId = archivePreview.id;
    closeArchivePreview(false);
    draw(
      matches.filter((row) => row.id !== preferredArchiveId),
      "This session is no longer available in the archive.",
    );
    input.focus({ preventScroll: true });
  }

  function removeUnavailableArchiveResults() {
    const remaining = matches.filter((row) =>
      client.hasArchivedSession(row.id),
    );
    if (remaining.length === matches.length) return;
    const previous = preferredArchiveId ?? matches[selected]?.id;
    const focusedRow = list.contains(document.activeElement);
    if (!remaining.some((row) => row.id === previous))
      preferredArchiveId = previous;
    draw(remaining, "A session left these archive results.", previous);
    if (focusedRow && document.activeElement === document.body)
      input.focus({ preventScroll: true });
  }

  function archiveTurn(turn, visit, selectedItem, range) {
    const group = document.createElement("section");
    group.className = "archive-turn";
    for (const item of turn.items ?? []) {
      const user = item.type === "userMessage";
      if ((!user && item.type !== "agentMessage") || isStreamRetry(item))
        continue;
      const parts = item.content ?? [];
      const selected = item === selectedItem;
      const prompt = user
        ? parts
            .map((part) => {
              if (part.type === "text") return selected ? "" : part.text;
              if (["skill", "mention"].includes(part.type))
                return (selected && item.searchText.includes(part.name)) || parts.some(
                  (p) => p.type === "text" && p.text.includes(part.name),
                )
                  ? ""
                  : part.name;
              if (["image", "localImage"].includes(part.type))
                return "Image attachment";
              if (["audio", "localAudio"].includes(part.type))
                return "Audio attachment";
              return "";
            })
            .filter(Boolean)
            .join("\n")
        : "";
      const text = selected ? item.searchText : user ? prompt : previewText(item, turn);
      if (!text.trim()) continue;
      const message = document.createElement("article");
      message.className = user ? "archive-prompt" : "archive-reply";
      const speaker = document.createElement("b");
      speaker.textContent = user ? "You" : "Codex";
      const body = document.createElement("p");
      body.dir = "auto";
      const partsToMark = selected ? matchAt(text, range.start, range.end).parts
        : !selectedItem && catalogMatchParts(text, visit.match, false);
      if (partsToMark) appendSearchMatch(body, partsToMark);
      else body.textContent = text;
      message.append(speaker, body);
      if (selected && prompt) {
        const labels = document.createElement("p");
        labels.dir = "auto";
        labels.textContent = prompt;
        message.append(labels);
      }
      group.append(message);
    }
    if (!group.childElementCount) return null;
    if (Number.isFinite(turn.startedAt)) {
      const date = new Date(turn.startedAt * 1000);
      if (Number.isFinite(date.getTime())) {
        const time = document.createElement("time");
        time.dateTime = date.toISOString();
        time.refreshClock = () => {
          time.textContent = archiveDateTime.format(date);
        };
        time.refreshClock();
        group.prepend(time);
      }
    }
    const actions = document.createElement("div");
    actions.className = "archive-turn-actions";
    if (!visit.ambiguous.has(turn.id) && validTurnLinkId(turn.id) &&
        ["completed", "failed", "interrupted"].includes(turn.status)) {
      const action = document.createElement("button");
      action.dataset.exportTurn = turn.id;
      action.type = "button";
      action.className = "secondary";
      action.textContent = "Export this turn";
      action.setAttribute("aria-haspopup", "dialog");
      bindPreviewAction(action, current => {
        if (current === visit) exportArchivePreview(visit, action, turn.id);
      });
      actions.append(action);
    }
    actions.append(turnIdButton(turn.id, () =>
      currentArchivePreview(visit) && !restoring && client.hasArchivedSession(visit.id)));
    group.append(actions);
    return group;
  }

  function currentArchivePreview(visit) {
    return archivePreview === visit && previewPanel.open && current(visit.generation);
  }
  function markAmbiguousArchiveTurn(visit, id) {
    if (visit.ambiguous.has(id)) return;
    visit.ambiguous.add(id);
    previewHistory.querySelector(`[data-export-turn="${CSS.escape(id)}"]`)?.remove();
  }
  function archiveMatchSearch(query) {
    return { query, index: -1, hits: [], counts: new Map(), cursors: new Set() };
  }
  function updateArchiveMatchControls(visit) {
    const { search, matchMode, loading } = visit;
    previewMatches.hidden = !search;
    if (!search) return;
    browseTurns.textContent = matchMode ? "Browse turns" : "Back to matches";
    previousMatch.hidden = nextMatch.hidden = matchPosition.hidden = !matchMode;
    const { index, hits, next } = search;
    matchPosition.textContent = index < 0 ? "" : next === null
      ? `Match ${index + 1} of ${hits.length}` : `Match ${index + 1}`;
    previousMatch.setAttribute("aria-disabled", loading || index <= 0);
    nextMatch.setAttribute("aria-disabled", loading || index < 0 || (index + 1 >= hits.length && next === null));
    searchAgain.setAttribute("aria-disabled", loading);
  }

  async function loadArchiveMatch(visit, index) {
    const { search, controller } = visit;
    const valid = () => !controller.signal.aborted && currentArchivePreview(visit);
    if (!valid() || !visit.matchMode || restoring || visit.loading || index < 0) return;
    visit.loading = true;
    visit.requestedMatch = index;
    visit.retryMatch = null;
    previewMore.setAttribute("aria-disabled", "true");
    previewStatus.textContent = "Finding saved match…";
    updateArchiveMatchControls(visit);
    let offerRefresh = true;
    try {
      while (index >= search.hits.length && search.next !== null) {
        const page = await client.searchArchivedOccurrences(
          visit.id, search.query, search.next ?? null, valid, controller.signal,
        );
        if (!valid()) return;
        if (page === null) {
          if (author.value !== "all") throw new Error("This server cannot open archived matches by author. Choose Everyone to search both authors.");
          visit.search = null;
          visit.notice = "This daemon supports browsing saved turns.";
          return showArchiveView(visit, false);
        }
        if (page.nextCursor && search.cursors.has(page.nextCursor)) {
          search.next = null;
          previewStatus.textContent = "The server returned a repeated match page.";
          return;
        }
        for (const hit of page.data) {
          const anchor = visit.matchAnchors.get(hit.turnId);
          if (anchor && anchor !== hit.turnCursor) markAmbiguousArchiveTurn(visit, hit.turnId);
          else visit.matchAnchors.set(hit.turnId, hit.turnCursor);
          const key = JSON.stringify([hit.turnCursor, hit.itemId]);
          const occurrence = search.counts.get(key) ?? 0;
          search.hits.push({ hit, occurrence });
          search.counts.set(key, occurrence + 1);
        }
        search.next = page.nextCursor;
        if (search.next) search.cursors.add(search.next);
      }
      const selected = search.hits[index];
      if (!selected) {
        previewStatus.textContent = search.hits.length ? "No more saved matches." : "No matching saved messages.";
        return;
      }
      const { hit, occurrence } = selected;
      const turn = await client.readArchivedMatch(visit.id, hit, valid, controller.signal);
      if (!valid()) return;
      const item = turn?.items.find(item => item.id === hit.itemId);
      const text = item?.searchText;
      const match = typeof text === "string" && nthSearchMatch(indexedMessageMatches(text, search.query), occurrence);
      search.index = index;
      previewHistory.replaceChildren();
      if (!match || !savedExcerptMatches(text, match.start, match.end, hit.snippet, hit.snippetMatchRange)) {
        previewStatus.textContent = "This saved match changed.";
        return;
      }
      previewHistory.append(archiveTurn(turn, visit, item, match));
      previewStatus.textContent = "";
      previewHistory.querySelector("mark").scrollIntoView({ block: "center", inline: "nearest" });
      offerRefresh = false;
    } catch (error) {
      if (!valid()) return;
      if (error.code === "ARCHIVE_UNAVAILABLE") return unavailableArchivePreview();
      previewStatus.textContent = `Could not open the saved match. ${error.message}`;
      visit.retryMatch = index;
      previewMore.textContent = "Retry match";
      offerRefresh = search.hits.length > 0 || search.next != null;
    } finally {
      if (valid()) {
        visit.loading = false;
        updateArchiveMatchControls(visit);
        const focused = document.activeElement;
        previewMore.removeAttribute("aria-disabled");
        previewMore.hidden = visit.retryMatch == null;
        searchAgain.hidden = !offerRefresh;
        if ((focused === previewMore || focused === searchAgain) && focused.hidden) {
          const control = [previewMore, searchAgain, nextMatch, previousMatch, browseTurns].find(
            button => !button.hidden && button.getAttribute("aria-disabled") !== "true",
          );
          control.focus({ preventScroll: true });
        }
      }
    }
  }

  function showArchiveView(previous, matchMode) {
    previous.controller?.abort();
    const visit = archivePreview = {
      ...previous, matchMode, loading: false, pressedAction: null, retryMatch: null,
      controller: new AbortController(), cursor: null, cursors: new Set(), turns: new Set(),
    };
    previewHistory.replaceChildren();
    searchAgain.hidden = true;
    previewMore.hidden = true;
    previewMore.removeAttribute("aria-disabled");
    updateArchiveMatchControls(visit);
    if (matchMode) void loadArchiveMatch(visit, Math.max(0, visit.search.index));
    else void loadArchivePreview();
  }

  async function loadArchivePreview() {
    const visit = archivePreview;
    if (!visit || visit.loading || restoring) return;
    const { controller } = visit;
    const valid = () => !controller.signal.aborted && currentArchivePreview(visit);
    if (!valid()) return;
    const cursor = visit.cursor;
    visit.loading = true;
    previewStatus.textContent =
      cursor == null ? "Loading saved messages…" : "Loading older turns…";
    previewMore.setAttribute("aria-disabled", "true");
    const top = previewHistory.scrollTop;
    try {
      const page = await client.readArchivedPage(
        visit.id,
        cursor,
        valid,
        controller.signal,
      );
      if (!valid()) return;
      const repeated =
        page.nextCursor != null && visit.cursors.has(page.nextCursor);
      let first;
      for (const turn of repeated ? [] : page.turns) {
        if (visit.turns.has(turn.id)) markAmbiguousArchiveTurn(visit, turn.id);
        visit.turns.add(turn.id);
        const group = archiveTurn(turn, visit);
        if (group) {
          first ??= group;
          previewHistory.append(group);
        }
      }
      visit.cursor = repeated ? null : page.nextCursor;
      if (visit.cursor != null) visit.cursors.add(visit.cursor);
      let notice = "";
      if (repeated) notice = "The server returned a repeated history page.";
      else if (!first) {
        if (visit.cursor != null) notice = "No saved messages in these turns.";
        else
          notice = previewHistory.childElementCount
            ? "No older messages."
            : "No saved messages.";
      }
      previewStatus.textContent = notice || visit.notice || "";
      if (
        cursor != null &&
        first &&
        document.activeElement === previewMore &&
        previewHistory.scrollTop === top
      ) {
        first.tabIndex = -1;
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: "start" });
      } else if (
        visit.cursor == null &&
        document.activeElement === previewMore
      ) {
        const target = previewHistory.childElementCount
          ? previewHistory
          : byId("archive-preview-close");
        target.focus({ preventScroll: true });
      }
      previewMore.textContent = "Load older turns";
      previewMore.hidden = visit.cursor == null;
    } catch (error) {
      if (!valid()) return;
      if (error.code === "ARCHIVE_UNAVAILABLE")
        return unavailableArchivePreview();
      previewStatus.textContent = `Could not load saved messages. ${error.message}`;
      previewMore.textContent = "Retry";
      previewMore.hidden = false;
    } finally {
      if (valid()) {
        visit.loading = false;
        previewMore.removeAttribute("aria-disabled");
      }
    }
  }

  function openArchivePreview(row, index, opener) {
    if (
      archivePreview ||
      restoring ||
      !current(generation) ||
      mode !== "archived" ||
      matches[index] !== row
    )
      return;
    preferredArchiveId = null;
    highlight(index);
    const query = searchingArchiveMessages && input.value.trim();
    const visit = {
      id: row.id,
      opener,
      ambiguous: new Set(),
      matchAnchors: new Map(),
      match: sessionSearchPattern(query),
      search: query && archiveMatchSearch(query),
      generation,
      scrollTop: list.scrollTop,
    };
    byId("archive-preview-name").textContent = row.title;
    showSessionColor(byId("archive-preview-color"), client.state.preferences?.sessionColors?.[row.id]);
    const path = byId("archive-preview-directory");
    path.textContent = path.title = row.detail ?? "";
    previewExport.disabled = false;
    previewPanel.showModal();
    byId("archive-preview-close").focus({ preventScroll: true });
    showArchiveView(visit, Boolean(query));
  }
  previewMore.onclick = () => archivePreview?.matchMode
    ? loadArchiveMatch(archivePreview, archivePreview.retryMatch) : loadArchivePreview();
  bindPreviewAction(searchAgain, visit => {
    if (!visit.matchMode || visit.loading || restoring) return;
    visit.search = archiveMatchSearch(visit.search.query);
    previewHistory.replaceChildren();
    void loadArchiveMatch(visit, 0);
  });
  bindPreviewAction(previousMatch, visit => {
    if (previousMatch.getAttribute("aria-disabled") !== "true") void loadArchiveMatch(visit, visit.search.index - 1);
  });
  bindPreviewAction(nextMatch, visit => {
    if (nextMatch.getAttribute("aria-disabled") !== "true") void loadArchiveMatch(visit, visit.search.index + 1);
  });
  bindPreviewAction(browseTurns, visit => {
    if (visit.search && !restoring) showArchiveView(visit, !visit.matchMode);
  });
  function bindPreviewAction(button, action) {
    const press = () => { if (archivePreview) archivePreview.pressedAction = button; };
    button.onpointerdown = press;
    button.onpointercancel = () => {
      if (archivePreview?.pressedAction === button) archivePreview.pressedAction = null;
    };
    button.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.repeat) event.preventDefault();
      else press();
    };
    // A Space release can reach the same button after another preview opens.
    button.onkeyup = (event) => {
      if (event.key === " " && archivePreview?.pressedAction !== button) event.preventDefault();
    };
    button.onclick = (event) => {
      const visit = archivePreview;
      if (!visit) return;
      const pressed = visit.pressedAction === button;
      visit.pressedAction = null;
      if (!event.detail || pressed) action(visit);
    };
  }
  function exportArchivePreview(visit, opener, turnId) {
    const valid = () => currentArchivePreview(visit) && !restoring &&
      client.state.connection === "connected" && client.hasArchivedSession(visit.id);
    if (!valid()) return;
    opener.focus({ preventScroll: true });
    exportArchivedConversation(visit.id, byId("archive-preview-name").textContent, valid, turnId);
  }
  bindPreviewAction(previewExport, visit => exportArchivePreview(visit, previewExport));
  bindPreviewAction(previewRestore, (preview) => {
    const row = matches.find((item) => item.id === preview.id);
    if (row) void restoreArchived(row, preview);
  });
  byId("archive-preview-close").onclick = () => closeArchivePreview();
  previewPanel.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeArchivePreview();
  });
  previewPanel.addEventListener("close", () => {
    if (!previewPanel.open && archivePreview) closeArchivePreview();
  });

  function syncResultColor(option) {
    const surface = option.parentElement?.matches('[role="row"]') ? option.parentElement : option;
    const color = client.state.preferences?.sessionColors?.[option.dataset.colorSession];
    if (surface.dataset.color === color) return;
    let marker = option.querySelector(".session-color-swatch");
    if (color) {
      if (!marker) {
        marker = document.createElement("span");
        marker.className = "session-color-swatch";
        marker.setAttribute("aria-hidden", "true");
        option.querySelector(".option-name > strong").prepend(marker);
      }
      showSessionColor(marker, color);
      surface.dataset.color = color;
    } else {
      marker?.remove();
      delete surface.dataset.color;
    }
    const description = [option.searchDescription, color && marker.title].filter(Boolean).join(" · ");
    if (description) option.setAttribute("aria-description", description);
    else option.removeAttribute("aria-description");
  }

  let displayedColors;
  function syncFinderColors() {
    const colors = client.state.preferences?.sessionColors;
    if (sourceAccount !== client.state.catalogAccount || displayedColors === colors) return;
    displayedColors = colors;
    for (const option of list.querySelectorAll("[data-color-session]")) syncResultColor(option);
    if (archivePreview) showSessionColor(byId("archive-preview-color"), colors?.[archivePreview.id]);
  }

  function finderParents(rows) {
    const catalog = new Map(client.state.threads.map(thread => [thread.id, thread]));
    const parents = new Map(), firstByTitle = new Map(), sharedTitles = new Set();
    for (const row of rows) {
      // A saved search result can predate the child's current catalog entry.
      const id = spawnedSessionParent(catalog.get(row.id) ?? row.thread);
      if (!id) continue;
      const title = threadTitle(catalog.get(id), "");
      parents.set(row.id, { id, title });
      if (firstByTitle.has(title) && firstByTitle.get(title) !== id) sharedTitles.add(title);
      else firstByTitle.set(title, id);
    }
    for (const parent of parents.values()) parent.showId = !parent.title || sharedTitles.has(parent.title);
    return parents;
  }

  function draw(rows, message, previous = matches?.[selected]?.id, appendFrom = 0) {
    if (input.readOnly) return;
    const local = Boolean(refreshLocalSessions);
    const savedSearch = sessionSearch?.saved && sessionSearch;
    const sessions = local || Boolean(savedSearch);
    const parents = sessions && rows.length ? finderParents(rows) : null;
    const keyedMode =
      savedSearch ||
      (sessions || mode === "outline" || mode === "groups" ? mode : null);
    let next = appendFrom ? selected : rows.findIndex((row) => row.id === previous);
    if (sessions && next < 0 && previous && rows.length) {
      const positions = new Map(rows.map((row, i) => [row.id, i]));
      const neighbor =
        matches.slice(selected + 1).find((row) => positions.has(row.id)) ??
        matches.slice(0, selected).findLast((row) => positions.has(row.id));
      next = positions.get(neighbor?.id) ?? Math.min(selected, rows.length - 1);
    }
    next = Math.max(0, next);
    let keepInView = false;
    const old = list.children[selected];
    const focused = document.activeElement;
    const focusedOption =
      (sessions || mode === "groups") &&
      list.contains(focused) &&
      focused.matches(".navigator-option");
    if (
      old &&
      ((keyedMode &&
        keyedMode === renderedKeyedMode &&
        (sessions || mode === "groups") &&
        previous &&
        (next !== selected || rows[next]?.id !== previous)) ||
        (catalogLinkScope && sessionSearch?.userSelected && focused === list))
    ) {
      const option = old.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      keepInView = option.bottom > bounds.top && option.top < bounds.bottom;
    }
    const focusedFind = document.activeElement?.closest(
      ".navigator-result-action",
    )?.dataset.session;
    matches = rows;
    const search = sessionSearch;
    const archived = mode === "archived";
    const hasActions = archived || (mode !== "messages" && rows.some((row) => row.findInSession));
    const role = hasActions ? "grid" : "listbox";
    if (input.getAttribute("aria-haspopup") !== role)
      input.setAttribute("aria-haspopup", role);
    if (list.getAttribute("role") !== role) list.setAttribute("role", role);
    const buildOption = (row, index) => {
      const option = document.createElement("button");
      option.type = "button";
      option.tabIndex = -1;
      option.className = "navigator-option";
      if (mode === "groups") {
        option.classList.add("group-option");
        if (row.id.startsWith("branch/"))
          option.classList.add("branch-group-option");
        option.id = `navigator-group-${++groupOptionId}`;
      } else {
        if (mode === "outline") option.classList.add("outline-option");
        option.id = keyedMode
          ? `navigator-${sessions ? "session" : "turn"}-${row.id}`
          : `navigator-option-${index}`;
      }
      option.setAttribute("role", hasActions ? "gridcell" : "option");
      option.setAttribute("aria-selected", "false");
      const name = document.createElement("span");
      name.className = "option-name";
      const branchName =
        !row.link?.side &&
        row.matchedField?.label !== "Branch" &&
        recordedGitBranch(row.thread?.gitInfo);
      const branch = branchName ? recordedBranchBadge(branchName) : null;
      const title = document.createElement("strong");
      title.dir = "auto";
      if (row.timeInTitle) title.className = "outline-clock";
      if (row.titleMatch) {
        title.title = row.title;
        if (sessions) appendFinderMatch(title, row.titleMatch.parts);
        else appendSavedExcerpt(title, row.title, row.titleMatch);
      } else if (row.range) {
        const { start, end } = row.range;
        appendSearchMatch(title, [
          row.title.slice(0, start),
          row.title.slice(start, end),
          row.title.slice(end),
        ]);
      } else title.textContent = row.title;
      name.append(title);
      if (row.agentPath) {
        const field = document.createElement("small");
        field.className = "option-agent-path";
        field.title = row.agentPath;
        const value = document.createElement("span");
        const path = document.createElement("bdi");
        if (row.agentPathMatch) appendFinderMatch(path, row.agentPathMatch);
        else path.textContent = row.agentPath;
        value.append(path);
        field.append("Agent path · ", value);
        name.append(field);
      }
      const parent = parents?.get(row.id);
      if (parent) {
        const field = document.createElement("small");
        field.className = "option-agent-parent";
        field.title = [parent.title, parent.id].filter(Boolean).join(" · ");
        field.append("Parent ·");
        if (parent.title) {
          const label = document.createElement("bdi");
          label.className = "option-parent-title";
          label.textContent = parent.title;
          field.append(" ", label);
        }
        if (parent.showId) {
          const id = document.createElement("bdi");
          id.className = "option-parent-id";
          id.textContent = parent.id;
          field.append(" ", id);
        }
        name.append(field);
      }
      if (row.requested) {
        const requested = document.createElement("small");
        requested.className = "linked-diff-detail";
        requested.textContent = row.requested;
        name.append(requested);
      }
      if (row.matchedField) {
        const { label, text, parts } = row.matchedField;
        const field = document.createElement("small");
        field.dir = "auto";
        field.title = text;
        field.append(`${label} · `);
        if (label === "Failure reason" || row.matchedField.excerpt) {
          if (label === "Failure reason") field.classList.add("failure-match");
          const passage = document.createElement("bdi");
          appendSavedExcerpt(passage, text, row.matchedField.excerpt ?? row.matchedField);
          field.append(passage);
        } else if (label === "Directory") {
          const path = document.createElement("bdi");
          appendFinderMatch(path, parts);
          field.append(path);
        } else if (parts) appendSearchMatch(field, parts);
        else field.append(text);
        name.append(field);
      }
      if (
        row.detail &&
        (!row.matchedField || row.matchedField.excerpt || archived || mode === "project")
      ) {
        const detail = document.createElement("small");
        detail.dir = "auto";
        const withBranch =
          branch &&
          row.detail === row.thread.cwd &&
          !row.directoryMatch &&
          !row.snippetMatch;
        if (row.link?.turn) {
          detail.className = "linked-turn-id";
          detail.title = row.detail;
          const label = document.createElement("bdi");
          label.textContent = `Turn ${row.turnLabel ?? row.link.turn}`;
          detail.append(label);
          if (row.turnLabel && row.turnLabel !== row.link.turn) {
            const full = document.createElement("bdi");
            full.className = "linked-turn-full";
            full.setAttribute("aria-hidden", "true");
            full.textContent = row.link.turn;
            detail.append(full);
          }
          const context = document.createElement("span");
          context.className = "linked-turn-context";
          context.textContent = row.detail.slice(
            `Turn ${row.link.turn} · `.length,
          );
          detail.append(context);
          option.setAttribute(
            "aria-label",
            [row.title, row.detail, branch?.title].filter(Boolean).join(", "),
          );
        } else if (row.timeRange) {
          const { start, end } = row.timeRange;
          appendSavedExcerpt(detail, row.detail, matchAt(row.detail, start, end, false));
        } else if (row.snippetMatch) {
          option.setAttribute("aria-description", row.detail);
          appendSavedExcerpt(detail, row.detail, row.snippetMatch);
        } else if (row.directoryMatch) {
          appendSavedExcerpt(detail, row.detail, row.directoryMatch);
        } else if (archived || mode === "project" || withBranch) {
          detail.className = "option-directory";
          detail.title = row.detail;
          const path = document.createElement("bdi");
          path.textContent = row.detail;
          detail.append(path);
        } else detail.textContent = row.detail;
        if (withBranch) {
          const checkout = document.createElement("span");
          checkout.className = "option-checkout";
          checkout.append(detail, branch);
          name.append(checkout);
        } else name.append(detail);
      }
      if (branch && !branch.parentNode) name.append(branch);
      option.append(name);
      const facts = row.findInSession ? document.createElement("span") : option;
      if (facts !== option) {
        facts.className = "option-facts";
        option.append(facts);
      }
      function setArchiveLabel(timeDescription) {
        option.setAttribute(
          "aria-label",
          [
            `${searchingArchiveMessages ? "Preview" : "Restore and open"} ${row.title}`,
            row.detail,
            branch?.title,
            row.matchedField &&
              `${row.matchedField.label} ${row.matchedField.text}`,
            timeDescription,
            `Session ID ${row.id}`,
          ]
            .filter(Boolean)
            .join(", "),
        );
      }
      if (row.timestamp != null) {
        const date = new Date(row.timestamp * 1000);
        const time = document.createElement("time");
        const recalled = mode === "recall";
        const timeLabel = recalled ? "Turn started" : searchSort === "created" ? "Created" : "Last active";
        time.className = "item-time";
        time.dateTime = date.toISOString();
        time.refreshClock = () => {
          time.title = `${timeLabel}: ${date.toLocaleString()}`;
          const today = new Date(Date.now());
          time.textContent = archived ? archiveDateTime.format(date)
            : recalled || date.toDateString() === today.toDateString()
              ? localTimeLabel(date, today)
              : localDateLabel(date, today);
          if (archived) setArchiveLabel(`${timeLabel} ${time.textContent}`);
          else time.setAttribute("aria-label", time.title);
        };
        time.refreshClock();
        if (recalled) name.append(time);
        else facts.append(time);
      } else if (archived) setArchiveLabel();
      if (
        (mode === "sessions" || mode === "project") &&
        (row.link
          ? (row.link.side || row.link.main) === client.state.selectedId
          : row.thread?.id === client.state.mainId)
      ) {
        const here = document.createElement("small");
        here.className = "navigator-here";
        here.textContent = "Open here";
        facts.append(here);
      }
      if (row.thread && !archived && !row.link?.side)
        facts.append(pill(row.thread, undefined, row.statusMatch));
      if (mode === "archived") {
        option.classList.add("archive-option");
        const identity = document.createElement("small");
        identity.className = "archive-identity";
        const id = document.createElement(row.exactId ? "mark" : "span");
        id.textContent = row.id;
        identity.append("ID · ", id);
        name.append(identity);
        const action = document.createElement("small");
        action.textContent = searchingArchiveMessages ? "Preview" : "Restore";
        option.append(action);
        if (searchingArchiveMessages) {
          option.classList.add("archive-preview-action");
          option.dataset.session = row.id;
          option.setAttribute("aria-haspopup", "dialog");
        }
      }
      const canOpenTab = mode === "sessions" || mode === "project";
      const resultIndex = () => keyedMode
        ? matches.findIndex((item) => item.id === row.id)
        : (matches[index] === row ? index : -1);
      const openSeparate = (event) => {
        event.preventDefault();
        if (!event.repeat && list.contains(option)) void openResultTab(resultIndex());
      };
      option.onclick = (event) => {
        if (canOpenTab && (event.ctrlKey || event.metaKey)) openSeparate(event);
        else if (list.contains(option)) choose(resultIndex(), option);
      };
      if (canOpenTab) {
        option.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
        option.onauxclick = (event) => { if (event.button === 1) openSeparate(event); };
        option.onkeydown = (event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) &&
              !event.altKey && !event.shiftKey && !isCompositionKey(event)) openSeparate(event);
        };
      }
      const wrapper = hasActions ? document.createElement("div") : option;
      if (hasActions) {
        wrapper.setAttribute("role", "row");
        wrapper.append(option);
      }
      if (row.thread && !row.link?.side && (mode === "sessions" || mode === "project" || archived)) {
        option.dataset.colorSession = row.thread.id;
        option.searchDescription = option.getAttribute("aria-description");
        syncResultColor(option);
      }
      if (!hasActions) return option;
      if (archived ? !client.hasArchivedSession(row.id) : !row.findInSession)
        return wrapper;
      wrapper.className = archived ? "archive-result" : "navigator-result";
      const cell = document.createElement("div");
      cell.setAttribute("role", "gridcell");
      const find = document.createElement("button");
      find.type = "button";
      find.tabIndex = -1;
      find.className = "navigator-result-action secondary";
      if (archived && searchingArchiveMessages) {
        find.textContent = "Restore";
        find.title = `Restore and open ${row.title}`;
        find.onclick = () => restoreArchived(row);
      } else if (archived) {
        find.classList.add("archive-preview-action");
        find.textContent = "Preview";
        find.title = `Preview ${row.title}`;
        find.setAttribute("aria-haspopup", "dialog");
        find.onclick = () => openArchivePreview(row, index, find);
      } else {
        find.classList.add("find-in-result");
        if (row.findInSession === "open") {
          find.textContent = "Open and search";
          find.title = `Open and search ${row.title}`;
        } else {
          find.textContent = row.findInSession === "check" ? "Check messages" : "Find matches";
          find.title = `${find.textContent} in ${row.title}`;
        }
        find.onclick = () => {
          if (!list.contains(find)) return;
          const current = matches.find((match) => match.id === row.id);
          if (current?.findInSession) findInResult(current, search);
        };
      }
      find.setAttribute("aria-label", find.title);
      find.setAttribute(
        "aria-description",
        [row.detail, branch?.title, archived && `Session ID ${row.id}`]
          .filter(Boolean)
          .join(" · "),
      );
      find.dataset.session = row.id;
      find.onfocus = () => highlight(resultIndex());
      cell.append(find);
      wrapper.append(cell);
      return wrapper;
    };
    if (renderedKeyedMode && renderedKeyedMode !== keyedMode) reconcile(list, []);
    if (keyedMode) {
      if (!renderedKeyedMode) list.replaceChildren();
      reconcile(
        list,
        rows.map((row, index) => ({
          key: row.id,
          version: [
            row.title,
            row.titleMatch?.parts[0].length,
            row.titleMatch?.parts[1].length,
            row.agentPath,
            row.agentPathMatch?.[0].length,
            row.agentPathMatch?.[1].length,
            parents?.get(row.id)?.title,
            parents?.get(row.id)?.id,
            parents?.get(row.id)?.showId,
            row.detail,
            row.thread?.gitInfo?.branch,
            row.range?.start,
            row.range?.end,
            row.timeRange?.start,
            row.timeRange?.end,
            JSON.stringify(row.matchedField || row.snippetMatch),
            hasActions,
            row.findInSession,
            row.timestamp,
            row.id === client.state.mainId,
          ],
          build: () => buildOption(row, index),
          update(node) {
            if (mode === "groups") {
              let badge = node.querySelector(".group-waiting");
              if (row.waiting) {
                if (!badge) {
                  badge = document.createElement("span");
                  badge.className = "group-waiting";
                  node.append(badge);
                }
                const label = `${row.waiting} waiting`;
                if (badge.textContent !== label) badge.textContent = label;
              } else badge?.remove();
              return;
            }
            if (!sessions) return;
            const previous = hasActions
              ? node.querySelector(".pill")
              : node.lastElementChild;
            const current = pill(row.thread, previous, row.statusMatch);
            if (current !== previous && !previous.isEqualNode(current))
              previous.replaceWith(current);
          },
        })),
      );
    } else if (appendFrom) {
      const page = document.createDocumentFragment();
      for (let i = appendFrom; i < rows.length; i++) page.append(buildOption(rows[i], i));
      list.append(page);
    } else {
      list.replaceChildren(...rows.map(buildOption));
    }
    renderedKeyedMode = keyedMode;
    // A cached result can reopen after its color changed in another tab.
    syncFinderColors();
    highlight(next, keepInView);
    if (focusedOption && !list.contains(document.activeElement))
      (focused.isConnected ? focused : keyboardTarget).focus({
        preventScroll: true,
      });
    if (focusedFind) {
      const target = list.querySelector(
        `.navigator-result-action[data-session="${CSS.escape(focusedFind)}"]`,
      );
      (target ?? input).focus({ preventScroll: true });
    }
    if (empty.textContent !== message) empty.textContent = message;
    if (empty.hidden !== !message) empty.hidden = !message;
  }

  function previewText(item, turn) {
    return assistantPreviewText(
      item.text ?? "",
      turn.status === "inProgress" &&
        item === turn.items.at(-1) &&
        item.completedAtMs == null &&
        item[itemLifecycle] !== "item/completed",
    );
  }

  function excerptForHit(text, { start, end }) {
    if (excerptSource?.text !== text) excerptSource = { text };
    return messageExcerptFrom(excerptSource, start, end - start);
  }

  function matchesSearchTurn(turn, scope) {
    return turn?.id === scope.id && (
      turn === scope.opened ||
      (scope.cursor && client.searchTurnCursor(turn) === scope.cursor) ||
      (scope.opened.items[0] && turn.items?.[0] === scope.opened.items[0]) ||
      (!client.isRepeatedTurn(turn.id) && turnViewId(turn) === scope.viewId)
    );
  }

  function selectedSearchTurn() {
    if (!messageTurn) return null;
    if (client.state.turns.includes(messageTurn.opened) || client.state.historyTurn === messageTurn.opened)
      return messageTurn.opened;
    return client.state.turns.find(turn => matchesSearchTurn(turn, messageTurn)) ??
      (matchesSearchTurn(client.state.historyTurn, messageTurn) ? client.state.historyTurn : null);
  }

  function turnNeedsLoadedSearch() {
    return messageTurn && (!selectedSearchTurn() ||
      (!messageTurn.cursor && client.state.thread?.historyMode === "legacy"));
  }

  function* loadedMessages(query, role, scoped = false) {
    if (!query) return;
    const options = scoped ? messageOptions() : undefined;
    const turns = scoped && messageTurn ? [selectedSearchTurn()].filter(Boolean)
      : client.state.historyTurn ? [client.state.historyTurn, ...client.state.turns] : client.state.turns;
    for (let t = turns.length - 1; t >= 0; t--) {
      const turn = turns[t];
      const turnId = turnViewId(turn);
      for (let i = (turn.items?.length ?? 0) - 1; i >= 0; i--) {
        const item = turn.items[i];
        if (
          !["userMessage", "agentMessage"].includes(item.type) ||
          isStreamRetry(item) ||
          (role !== "all" && item.type !== role)
        )
          continue;
        const text = loadedMessageText(turnId, item.id);
        if (!text) continue;
        let occurrence = 0;
        for (const hit of indexedMessageMatches(text, query, options)) {
          yield {
            id: JSON.stringify([turnId, item.id, occurrence]),
            itemId: item.id,
            turnId,
            ...(client.state.thread.historyMode === "legacy" && {
              nativeTurnId: turn.id,
              loadedItem: item,
              openingItem: turn.items[0],
            }),
            indexedQuery: query,
            matchOptions: options,
            occurrence: occurrence++,
            ...excerptForHit(text, hit),
            detail: item.type === "userMessage" ? "You" : "Codex",
          };
        }
      }
    }
  }

  function currentMessagePoint(row) {
    if (!row.nativeTurnId || !client.isRepeatedTurn(row.nativeTurnId)) return row;
    // A new attempt can change the view ID of a result already on screen.
    const turn = client.state.turns.find(
      t => t.id === row.nativeTurnId &&
        ((row.openingItem && t.items[0] === row.openingItem) || t.items.includes(row.loadedItem)),
    );
    if (!turn) return null;
    const turnId = turnViewId(turn);
    return { ...row, turnId, id: JSON.stringify([turnId, row.itemId, row.occurrence]) };
  }

  function revealedMessageRows(item) {
    let rows = matches;
    const turn = !localSearch && client.loadedSearchTurn(item);
    // Revealing an older turn can make full follow-up labels available for its saved excerpts.
    if (turn) {
      const items = new Map();
      for (const entry of turn.items) {
        if (
          entry.type === "agentMessage" &&
          entry.text?.includes(":codex-followup[")
        ) {
          items.set(entry.id, entry);
          projectedItems.delete(searchItemKey(item, entry.id));
        }
      }
      if (items.size)
        rows = matches.flatMap((row) => {
          const entry = row.turnId === turn.id &&
            (client.state.thread.historyMode !== "legacy" || row.turnCursor === item.turnCursor) &&
            items.get(row.itemId);
          if (!entry) return [row];
          const parts = indexedItemPreview(
            searchItemKey(row),
            entry,
            turn,
            input.value.trim(),
            row.occurrence,
          );
          return parts?.map((part) => ({ ...row, ...part })) ?? [row];
        });
    }
    return rows;
  }

  function rememberMessageSearch(item) {
    if (!input.value.trim()) return;
    messageReturn = {
      current: client.sessionVisit(sourceThreadId, { allowOffline: true }),
      query: input.value,
      author: author.value,
      matchOptions: messageOptions(),
      turn: messageTurn,
      selected: item,
      visibleMatches: localSearch && matches.length,
      page: !localSearch && {
        history: messageHistory,
        rows: revealedMessageRows(item),
        cursor: searchCursor,
        seen: seenSearchCursors,
        counts: messageCounts,
        projected: projectedItems,
      },
      notice: localSearch ? empty.textContent : messagePageError,
    };
  }

  function loadedResults(query, message, selectedId, limit = 25) {
    const items = loadedMessages(query, author.value, true);
    localSearch = { items, next: items.next(), message, unavailable: messageTurn && !selectedSearchTurn() };
    drawLoadedPage([], selectedId, limit);
  }

  function loadedSearchNotice() {
    if (messageTurn) return "Searching messages loaded for this turn.";
    return client.state.hasOlderTurns
      ? "Searching loaded turns. Load earlier turns to include more messages."
      : "Searching loaded turns.";
  }

  function drawLoadedPage(rows, selectedId, limit = 25) {
    const start = rows.length;
    while (!localSearch.next.done && rows.length - start < Math.max(25, limit)) {
      rows.push(localSearch.next.value);
      localSearch.next = localSearch.items.next();
    }
    const offline = historyAvailability === "offline";
    more.hidden = localSearch.next.done && (Boolean(messageTurn) || offline || !client.state.hasOlderTurns);
    more.textContent = localSearch.next.done ? "Load earlier turns" : "More matches";
    let message = localSearch.message;
    if (offline)
      message = rows.length
        ? "Offline · Showing loaded messages."
        : "Offline · No matches in loaded messages.";
    if (messageTurn && !selectedSearchTurn()) message = "This turn is no longer available.";
    draw(
      rows,
      message || (rows.length ? "" : messageTurn ? "No matches in the loaded turn." : "No matches in loaded turns."),
      selectedId,
      start,
    );
  }

  function searchItemKey(hit, itemId = hit.itemId) {
    const turn = client.state.thread.historyMode === "legacy" ? hit.turnCursor : hit.turnId;
    return JSON.stringify([turn, itemId]);
  }

  // A saved excerpt can start inside a hidden prompt. Use the complete local item when available.
  function indexedItemPreview(key, item, turn, query, occurrence) {
    if (
      item?.type !== "agentMessage" ||
      !item.text?.includes(":codex-followup[")
    )
      return null;
    let projected = projectedItems.get(key);
    if (projected === null) return null;
    if (!projected) {
      const text = loadedMessageText(turnViewId(turn), item.id);
      if (text == null) return null;
      if (text === item.text) {
        projectedItems.set(key, null);
        return null;
      }
      // A jump may load this item after its earlier occurrences were listed.
      projected = { text, matches: savedMarkdownMatches(text, query, messageOptions()), occurrence };
      for (let i = 0; i < occurrence; i++)
        if (projected.matches.next().done) break;
      projectedItems.set(key, projected);
    }
    const { value: match } = projected.matches.next();
    return match
      ? [
          {
            ...excerptForHit(projected.text, match),
            occurrence: projected.occurrence++,
            localExcerpt: true,
          },
        ]
      : [];
  }

  function setMessagePage(cursor, error = "") {
    searchCursor = cursor;
    messagePageError = error;
    more.hidden = !cursor;
    more.textContent = cursor && error ? "Retry more matches" : "More matches";
    if (error) {
      empty.textContent = error;
      empty.hidden = false;
    }
  }

  async function findMessages(n, query, cursor, page) {
    if (!current(n)) return;
    if (!cursor) messageHistory = client.state.turns;
    try {
      for (;;) {
        const appliedOptions = messageOptions();
        page ??= await client.searchMessages(
          sourceThreadId,
          query,
          cursor,
          author.value,
          undefined,
          messageTurn?.id,
          messageTurn?.cursor,
          appliedOptions,
        );
        if (!current(n)) return;
        if (turnNeedsLoadedSearch())
          return loadedResults(query, loadedSearchNotice());
        const next = page.nextCursor;
        if (next == null) break;
        if (typeof next !== "string" || !next.length)
          throw new Error("Codex returned an invalid search cursor.");
        if (seenSearchCursors.has(next)) {
          setMessagePage(
            null,
            "Search stopped because the server pointed back to a previous page.",
          );
          return;
        }
        seenSearchCursors.add(next);
        if ((!messageTurn && author.value === "all") || page.data.length) break;
        cursor = next;
        searchCursor = next;
        page = undefined;
      }
      const rows = cursor ? matches : [];
      const appendFrom = rows.length;
      const options = messageOptions();
      for (const hit of page.data) {
        const key = searchItemKey(hit);
        const occurrence = messageCounts.get(key) || 0;
        messageCounts.set(key, occurrence + 1);
        const turn = client.loadedSearchTurn(hit);
        const item = turn?.items?.find((entry) => entry.id === hit.itemId);
        const previews = indexedItemPreview(key, item, turn, query, occurrence) ?? [
          {
            occurrence,
            title: hit.snippet,
            range: hit.snippetMatchRange,
          },
        ];
        for (const preview of previews)
          rows.push({
            ...preview,
            indexedQuery: query,
            matchOptions: options,
            id: JSON.stringify([cursor, rows.length]),
            itemId: hit.itemId,
            turnId: hit.turnId,
            turnCursor: hit.turnCursor,
            searchRole: hit.role,
            detail: author.value === "all" &&
              (hit.role === "user" ? "You" : hit.role === "assistant" ? "Codex" : ""),
          });
      }
      setMessagePage(page.nextCursor);
      draw(
        rows,
        rows.length
          ? ""
          : searchCursor
            ? "No matches for this author on this page."
            : "No matching messages.",
        matches[selected]?.id,
        appendFrom,
      );
    } catch (error) {
      if (!current(n)) return;
      if (error.unconfirmedMessageOptions) {
        loadedResults(query, "This daemon cannot confirm these matching options. Searching loaded messages.");
        return;
      }
      if (cursor) {
        setMessagePage(
          page ? null : cursor,
          `Could not load more matches. ${error.message}`,
        );
      } else {
        loadedResults(query, client.supportsSavedMessageSearch()
          ? `${messageTurn ? "Searching the loaded turn." : "Searching loaded turns."} ${error.message}`
          : loadedSearchNotice());
        if (messageTurn && client.supportsSavedMessageSearch()) retry.hidden = false;
      }
    }
  }

  function matchingSessionField(thread, match, projectName, reason, outcome) {
    if (!match) return;
    const question = sessionQuestion(thread, match, client.state);
    if (question)
      return {
        label: "Question",
        text: question,
        parts: catalogMatchParts(question, match, true),
      };
    const fields = sessionSearchFields(thread, projectName, undefined, reason, outcome);
    if (thread.latestPromptAttachment) fields.push(["Latest prompt", thread.latestPromptAttachment]);
    for (const [label, text] of fields) {
      const found = catalogMatch(
        text, match, label === "Failure reason" ? "words" : true,
      );
      if (found) return { label, text, ...found };
    }
    const parts = catalogMatchParts(thread.cwd, match);
    if (parts) return { label: "Directory", text: thread.cwd, parts };
  }

  function finderAgentPath(thread, requiredParent) {
    const path = recordedAgentPath(thread);
    if (!path.startsWith("/")) return "";
    const parent = spawnedSessionParent(thread);
    return parent && (requiredParent === undefined || parent === requiredParent) ? path : "";
  }

  function catalogMessageAction(source, query, clipped) {
    if (!source.includes("](")) return true;
    if (clipped) return "check";
    const projected = savedUserLinks(source)?.text;
    return projected && indexedMessageMatches(projected, query).next().done ? "check" : true;
  }

  function sessionEntry(thread, { query, match, exactId, snippetPattern, messageAuthor }, metadata = {}) {
    if (messageAuthor) match = null;
    const { status, reason, outcome } = metadata;
    const exact = thread.id === exactId;
    const statusMatch = !exact && status && match?.test(status) ? match : undefined;
    const title = threadTitle(thread);
    const reportedPath = metadata.agentPath ?? finderAgentPath(thread);
    const agentPath = reportedPath === title ? "" : reportedPath;
    const snippet = typeof thread.searchSnippet === "string" && thread.searchSnippet.trim()
      ? thread.searchSnippet : "";
    const row = {
      id: thread.id,
      exact,
      title,
      titleMatch: exact ? null : catalogMatch(title, match),
      agentPath,
      agentPathMatch: agentPath && !exact ? catalogMatchParts(agentPath, match) : null,
      detail: exact ? `Exact ID · ${thread.id}` : snippet || thread.cwd,
      matchedField:
        !exact &&
        match &&
        matchingSessionField(
          thread,
          match,
          client.projectName(thread.projectId),
          reason,
          statusMatch ? undefined : outcome,
        ),
      statusMatch,
      snippetMatch: !exact && catalogMatch(snippet, snippetPattern, "compact-words"),
      findInSession: Boolean(snippet) && catalogMessageAction(snippet, query, snippet.startsWith("... ") || snippet.endsWith(" ...")),
      thread,
    };
    if (query && !exact && !messageAuthor && (!snippet || row.findInSession === "check")) {
      const lowerQuery = query.toLowerCase();
      for (const [label, text, attachment, excerptEnd] of [
        ["Latest prompt", thread.latestPromptAttachment || thread.latestPrompt, thread.latestPromptAttachment, thread.promptExcerptEnd],
        ["Latest reply", thread.lastMessage, false, thread.replyExcerptEnd],
      ]) {
        if (typeof text !== "string" || !text) continue;
        // The local finder compares locale-independent lowercase strings.
        const hit = loadedMessageMatch(text, lowerQuery, "und");
        if (!hit) continue;
        if (!snippet && !row.matchedField && !row.titleMatch && !row.agentPathMatch && !statusMatch) {
          row.matchedField = {
            label, text, excerpt: matchAt(text, hit.start, hit.end, "compact-words"),
          };
        }
        if (!attachment) {
          row.findInSession = catalogMessageAction(text, query, excerptEnd !== undefined);
          if (row.findInSession === true) break;
        }
      }
    }
    if (row.findInSession) {
      if (client.state.connection !== "connected") {
        if (!canFindOffline(row.id)) row.findInSession = false;
      } else if (!client.canCheckCatalogMessages(row.id, query) && needsSearchAttach(row.id)) {
        row.findInSession = "open";
      }
    }
    return row;
  }

  function sessionTimestamp(thread, byCreation) {
    return byCreation ? sessionTime(thread.createdAt) : recency(thread);
  }

  function orderSessionMatches(rows, sort, query = "") {
    const term = query.toLowerCase();
    for (const row of rows) {
      row.timestamp = sessionTimestamp(row.thread, sort === "created");
      row.titlePriority = 0;
      if (sort === "relevance" && term) {
        const title = row.title.trim().split(/\r?\n/, 1)[0].toLowerCase();
        if (title === term) row.titlePriority = 3;
        else if (title.startsWith(term)) row.titlePriority = 2;
        else if (title.includes(term)) row.titlePriority = 1;
      }
    }
    return rows.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        b.titlePriority - a.titlePriority ||
        (b.timestamp ?? -Infinity) - (a.timestamp ?? -Infinity),
    );
  }
  let searchSort = "relevance";
  function showSearchSort() {
    const created = searchSort === "created";
    const archived = mode === "archived";
    const listing = (dateRange || searchBranch) && !input.value.trim();
    const label = created ? "Created" : searchSort === "relevance" && !archived && !listing
      ? "Relevance" : "Last active";
    sortButton.textContent = label;
    if (archived || listing) {
      sortButton.setAttribute("aria-label", "Sort by creation time");
      sortButton.setAttribute("aria-pressed", String(created));
    } else {
      sortButton.setAttribute("aria-label", `Sort sessions: ${label}`);
      sortButton.removeAttribute("aria-pressed");
    }
    sortButton.title = created ? "Show last active first"
      : archived || listing || searchSort === "relevance" ? "Show newest created first" : "Show title matches first";
  }

  function activeSessionSearch(search) {
    return (
      sessionSearch === search &&
      current(search.generation) &&
      search.account === client.state.catalogAccount &&
      client.state.connection === "connected"
    );
  }

  function linkInScope(link, thread) {
    if (!dateRange && !scope && !catalogLinkScope) return true;
    const parent = thread ?? client.catalogSessionById(link.main);
    if (parent && !withinSessionDateRange(parent, dateRange)) return false;
    if (!scope && !catalogLinkScope) return true;
    return Boolean(
      parent &&
        (!scope || sessionGroup(parent) === scope) &&
        (!catalogLinkScope || catalogLinkScope(parent)),
    );
  }
  function bundleRow(link, result, turnLabel) {
    if (!result.thread || !linkInScope(link, result.thread)) return null;
    return {
      id: link.turn || link.review ? linkedDestinationKey(link) : link.side || link.main,
      link,
      turnLabel,
      thread: result.thread,
      ...linkedSessionLabels(
        result.thread,
        result.side,
        threadTitle,
        link.turn,
        link.review,
      ),
    };
  }

  function drawBundle(search) {
    const links = search.link.links;
    const rows = [];
    let pending = 0,
      missing = 0,
      unavailable = 0,
      retry = 0,
      filtered = 0;
    for (const [i, link] of links.entries()) {
      const result = search.results[i];
      if (!result) {
        pending++;
        continue;
      }
      const row = bundleRow(link, result, search.turnLabels.get(link));
      if (row) {
        if (link.review) row.detail = `Link ${i + 1} · ${row.detail}`;
        rows.push(row);
      } else if (result.thread) filtered++;
      else if (result.status === "retry") retry++;
      else if (result.status === "unsupported") unavailable++;
      else missing++;
    }
    const noun = links.some((link) => link.turn || link.review) ? "destination" : "session";
    const note = [
      `${rows.length} of ${links.length} ${search.link.idsOnly ? "" : "linked "}${noun}${links.length === 1 ? "" : "s"} found.`,
      pending && `Checking ${pending} more…`,
      missing && `${missing} not found.`,
      filtered && `${filtered} outside the current filters.`,
      unavailable && `${unavailable} unavailable.`,
      retry && `${retry} could not be checked.`,
    ]
      .filter(Boolean)
      .join(" ");
    more.hidden = !retry;
    more.disabled = search.loading;
    more.textContent = search.link.idsOnly ? "Retry ID lookup" : "Retry link lookup";
    draw(rows, note);
  }

  async function findBundle(search) {
    if (!activeSessionSearch(search) || search.loading) return;
    const active = () => activeSessionSearch(search);
    const { links } = search.link;
    const pending = links.keys();
    const memberships = new Map();
    let frame;
    search.loading = true;
    more.disabled = true;
    async function checkLinks() {
      for (const i of pending) {
        if (!active()) return;
        if (search.results[i] && search.results[i].status !== "retry") continue;
        const link = links[i];
        // Multiple turn links can share one session and saved-side membership check.
        const key = `${link.main}/${link.side ?? ""}`;
        if (!memberships.has(key))
          memberships.set(key, client.findSessionLink(link, "", active));
        const result = await memberships.get(key);
        if (!active()) return;
        search.results[i] = result;
        frame ??= requestAnimationFrame(() => {
          frame = undefined;
          if (active()) drawBundle(search);
        });
      }
    }
    try {
      if (search.link.idsOnly) {
        const indices = [...pending].filter(i => !search.results[i] || search.results[i].status === "retry");
        for (let offset = 0; offset < indices.length && active(); offset += THREAD_LIST_ID_LIMIT) {
          const page = indices.slice(offset, offset + THREAD_LIST_ID_LIMIT);
          const results = await client.findSessionIdPage(page.map(i => links[i].main), active);
          if (!active()) return;
          for (const i of page) search.results[i] = results.get(links[i].main);
          drawBundle(search);
        }
      } else {
        await Promise.all(
          Array.from({ length: Math.min(3, links.length) }, checkLinks),
        );
      }
    } finally {
      cancelAnimationFrame(frame);
      search.loading = false;
      if (active()) drawBundle(search);
    }
  }

  function openCheckedLink(link, tab) {
    if (tab) tab.finish(linkedWindowUrl(link));
    else {
      dialog.close();
      openThread(link.main, true, link.side, link.turn ?? null);
    }
  }

  async function openBundledLink(search, item, tab) {
    const attempt = ++lookup;
    const valid = () => activeSessionSearch(search) && lookup === attempt;
    if (!valid()) return;
    const result = await client.findSessionLink(item.link, "", valid, true);
    if (!valid()) return;
    if (!bundleRow(item.link, result)) {
      for (const [i, link] of search.link.links.entries())
        if (link.main === item.link.main && link.side === item.link.side)
          search.results[i] = result;
      drawBundle(search);
      return;
    }
    openCheckedLink(item.link, tab);
  }

  async function findLinkedSession(search, open = false, tab) {
    if (!search?.link || !activeSessionSearch(search) || search.loading) return;
    const link = search.link;
    search.loading = true;
    more.disabled = true;
    try {
      const { status, thread, side } = await client.findSessionLink(
        link,
        "",
        () => activeSessionSearch(search),
        open,
      );
      if (!activeSessionSearch(search)) return;
      more.hidden = status !== "retry";
      more.textContent = "Retry link lookup";
      if (!thread || !linkInScope(link, thread)) {
        draw([], sessionLinkStatus(status));
      } else if (open) {
        openCheckedLink(link, tab);
      } else {
        draw(
          [
            {
              id: link.turn || link.review
                ? linkedDestinationKey(link)
                : link.side || link.main,
              link,
              thread,
              turnLabel: link.turn && shortTurnLabel(link.turn),
              ...linkedSessionLabels(thread, side, threadTitle, link.turn, link.review),
            },
          ],
          "",
        );
      }
    } finally {
      search.loading = false;
      if (activeSessionSearch(search)) more.disabled = false;
    }
  }

  function searchMetadata(thread, agentState) {
    return {
      status: statusText(thread),
      reason: failureReason?.(thread),
      outcome: agentState(thread)?.searchLabel,
      agentPath: finderAgentPath(thread),
    };
  }

  function localSessionMatches(query, match, exactId, confirmed, agentState = agentOutcomes()) {
    if (searchDirectory || (query && author.value !== "all")) return [];
    const rows = [];
    const search = { query, match, exactId };
    for (const thread of client.state.threads) {
      if (searchBranch && recordedGitBranch(thread.gitInfo) !== searchBranch) continue;
      if (!withinSessionDateRange(thread, dateRange)) continue;
      if ((thread.id === exactId && !confirmed) || (scope && sessionGroup(thread) !== scope)) continue;
      const metadata = match ? searchMetadata(thread, agentState) : undefined;
      if (query && !sessionQuestion(thread, match, client.state)) {
        const fields = sessionSearchFields(thread, client.projectName(thread.projectId),
          metadata.status, metadata.reason, metadata.outcome);
        const matchesField = match.test(metadata.agentPath) ||
          fields.some(([, text]) => typeof text === "string" && match.test(text));
        const text = [threadTitle(thread), thread.cwd, thread.id,
          thread.latestPromptAttachment || thread.latestPrompt, thread.lastMessage];
        if (!matchesField && !text.some(value => value?.toLowerCase().includes(query))) continue;
      }
      rows.push(sessionEntry(thread, search, metadata));
    }
    return rows;
  }

  function savedSessionEntry(search, thread, known, catalog, agentState) {
    const merged = { ...known?.thread, ...thread };
    const renamed = client.savedSearchName(thread.id);
    if (renamed !== undefined) merged.name = renamed;
    // A saved search page can predate catalog metadata changes.
    const membership = catalog.get(thread.id);
    if (searchDirectory && (membership?.cwd ?? thread.cwd) !== searchDirectory) return;
    const metadata = membership && searchMetadata(membership, agentState);
    if (membership) {
      for (const field of ["name", "preview"])
        if (!Object.hasOwn(merged, field) && Object.hasOwn(membership, field))
          merged[field] = membership[field];
      merged.projectId = membership.projectId;
      merged.status = membership.status;
      merged.hasPendingAsyncQuestion = membership.hasPendingAsyncQuestion;
      merged.canAcceptDirectInput = membership.canAcceptDirectInput;
      for (const key of ["model", "modelProvider"])
        if (Object.hasOwn(membership, key)) merged[key] = membership[key];
      if (
        membership.gitInfo === null ||
        membership.gitInfo?.branch !== undefined
      )
        merged.gitInfo = membership.gitInfo;
      // Prefer native activity from either snapshot over unrelated legacy updates.
      for (const key of ["recencyAt", "updatedAt"]) {
        const latest = sessionTime(membership[key]);
        if (latest !== null)
          merged[key] = Math.max(latest, sessionTime(thread[key]) ?? latest);
      }
      merged.createdAt = sessionTime(membership.createdAt) ?? thread.createdAt;
      // Earlier catalog records can identify the parent without including the agent path.
      if (!metadata.agentPath && !Object.hasOwn(membership.source?.subAgent?.thread_spawn ?? {}, "agent_path")) {
        metadata.agentPath = finderAgentPath(thread, spawnedSessionParent(membership));
      }
    }
    if (!withinSessionDateRange(merged, dateRange) || (searchBranch && recordedGitBranch(merged.gitInfo) !== searchBranch)) return;
    return sessionEntry(merged, search, metadata);
  }

  function drawSessionMatches(search, rows, activating) {
    // Keep the pressed result under the pointer until click chooses its session.
    if (!activating && heldSessionResult?.search === search) {
      heldSessionResult.changed = true;
      return;
    }
    let notice = search.notice;
    if (!notice && !rows.size) {
      if (!search.finished) notice = "Searching sessions…";
      else
        notice = search.cursor
          ? "No visible matches on this page."
          : "No matching sessions.";
    }
    draw(
      orderSessionMatches([...rows.values()], search.sort, search.query),
      [search.note, search.checkNotice, notice].filter(Boolean).join(" "),
      search.restoreId ?? matches?.[selected]?.id,
    );
  }

  function refreshMetadataMatches(search, activating = false) {
    const agentState = agentOutcomes();
    const exact = search.exactId && client.catalogSessionById(search.exactId);
    const local = localSessionMatches(
      search.query.toLowerCase(),
      search.match,
      search.exactId,
      exact,
      agentState,
    );
    const rows = new Map(local.map((row) => [row.id, row]));
    if (search.remoteExact && !exact)
      rows.set(search.exactId, search.remoteExact);
    const catalog = new Map(
      client.state.threads.map((thread) => [thread.id, thread]),
    );
    for (const [id, thread] of search.saved) {
      const row = savedSessionEntry(search, thread, rows.get(id), catalog, agentState);
      if (row) rows.set(id, row);
    }
    drawSessionMatches(search, rows, activating);
  }

  async function findSessions(search) {
    if (search.link?.links) return findBundle(search);
    if (search.link) return findLinkedSession(search);
    if (!activeSessionSearch(search) || search.loading) return;
    search.loading = true;
    more.disabled = true;
    try {
      if (search.exactId && !search.checkedId) {
        const lookup = await client.findSessionById(search.exactId, "", () =>
          activeSessionSearch(search),
        );
        if (!activeSessionSearch(search)) return;
        search.checkedId = true;
        if (lookup.thread && withinSessionDateRange(lookup.thread, dateRange)) {
          const target = sessionEntry(lookup.thread, search);
          search.remoteExact = target;
          const rows = [
            target,
            ...matches.filter((row) => row.id !== target.id),
          ];
          draw(
            orderSessionMatches(rows, search.sort),
            search.note,
            search.restoreId ??
              (search.userSelected ? matches[selected]?.id : target.id),
          );
        } else {
          search.note ||=
            lookup.status === "unsupported"
              ? "This daemon can only find IDs in loaded sessions."
              : lookup.status === "retry"
                ? "Could not verify the session ID. Search again to retry."
                : "No saved session with this ID was found.";
        }
      }
      const sort = search.sort === "created" ? "created_at" : "recency_at";
      const page = search.query
        ? await client.searchSessions(search.query, search.cursor, sort, searchDirectory, dateRange, searchBranch, search.messageAuthor)
        : await client.listSavedSessions(search.cursor, sort, searchDirectory, dateRange, searchBranch);
      if (!activeSessionSearch(search)) return;
      const rows = new Map(matches.map((row) => [row.id, row]));
      const catalog = new Map(
        client.state.threads.map((thread) => [thread.id, thread]),
      );
      const agentState = agentOutcomes();
      for (const thread of page.data) {
        if (thread.id === search.exactId) continue;
        search.saved.set(thread.id, thread);
        const row = savedSessionEntry(search, thread, rows.get(thread.id), catalog, agentState);
        if (row) rows.set(thread.id, row);
        else rows.delete(thread.id);
      }
      const repeated = page.nextCursor && search.seen.has(page.nextCursor);
      search.cursor = repeated ? null : page.nextCursor;
      if (search.cursor) search.seen.add(search.cursor);
      more.hidden = !search.cursor;
      more.textContent = search.query ? "More matches" : "Load more sessions";
      search.finished = true;
      search.notice = repeated
        ? "Codex returned a repeated search cursor."
        : "";
      drawSessionMatches(search, rows);
      // A selected saved hit may appear on a later page in the other order.
      if (!search.cursor || rows.has(search.restoreId)) search.restoreId = null;
    } catch (error) {
      if (!activeSessionSearch(search)) return;
      if (
        search.sort === "created" &&
        (error.code === -32602 ||
          (error.code === -32600 &&
            /sort.?key|created_at/i.test(error.message)))
      ) {
        searchSort = "recent";
        const note = "This server rejected creation-time search. Showing last active first.";
        if (input.readOnly) {
          // Keep the selected conversation's occurrence check alive while retrying the catalog.
          search.sort = searchSort;
          search.cursor = null;
          search.seen.clear();
          search.note = note;
          search.loading = false;
          showSearchSort();
          await findSessions(search);
        } else update(note, search.restoreId ?? matches?.[selected]?.id);
        return;
      }
      more.textContent = search.cursor ? "Retry more matches" : "Retry search";
      more.hidden = false;
      search.notice = `Could not search older sessions. ${error.message}`;
      draw(matches, [search.note, search.notice].filter(Boolean).join(" "));
    } finally {
      search.loading = false;
      if (activeSessionSearch(search)) more.disabled = false;
    }
  }

  function localSessionNotice(hasMatches) {
    const { connection, catalogStatus } = client.state;
    if (connection === "connecting")
      return hasMatches
        ? "Reconnecting. Showing loaded sessions."
        : "Connecting to the daemon…";
    if (connection !== "connected")
      return hasMatches
        ? "Disconnected. Showing loaded sessions."
        : "Disconnected. Waiting to reconnect…";
    if (catalogStatus === "error")
      return hasMatches
        ? "Could not refresh sessions. Showing loaded sessions."
        : "Could not load sessions.";
    if (catalogStatus === "loading")
      return hasMatches ? "Refreshing loaded sessions…" : "Loading sessions…";
    if (hasMatches) return "";
    return scope
      ? "No matching sessions in the loaded list."
      : "No sessions yet.";
  }

  function clearOutcomeCounts() {
    countingOutcomes?.abort();
    countingOutcomes = undefined;
    countOutcomes.removeAttribute("aria-busy");
    countOutcomes.textContent = "Count outcomes";
    outcomeCounts.hidden = true;
    outcomeCounts.textContent = "";
  }
  countOutcomes.onclick = async () => {
    if (countingOutcomes || mode !== "outline" || !["online", "offline"].includes(availableHistory())) return;
    const n = generation, controller = new AbortController();
    countingOutcomes = controller;
    countOutcomes.setAttribute("aria-busy", "true");
    outcomeCounts.hidden = false;
    outcomeCounts.textContent = "Counting turns…";
    try {
      const saved = await client.savedOutcomeCounts(sourceThreadId, controller.signal);
      if (controller.signal.aborted || !current(n)) return;
      const counts = saved ?? { completed: 0, failed: 0, interrupted: 0, inProgress: 0 };
      if (!saved) {
        for (const turn of outlineTurns(outlineScan?.turns)) {
          if (!Object.hasOwn(counts, turn.status)) throw new Error("A loaded turn has an unknown outcome.");
          counts[turn.status]++;
        }
      }
      const groups = Array.from(outcome.options).filter(option => option.value)
        .map(option => `${counts[option.value].toLocaleString()} ${option.textContent.toLowerCase()}`);
      outcomeCounts.textContent = [saved ? "All saved turns" : "Loaded turns", ...groups].join(" · ");
      countOutcomes.textContent = "Refresh counts";
    } catch (error) {
      if (!controller.signal.aborted && current(n)) outcomeCounts.textContent = error.message;
    } finally {
      if (countingOutcomes === controller) {
        countingOutcomes = undefined;
        countOutcomes.removeAttribute("aria-busy");
      }
    }
  };
  function resetOutlineScan() {
    clearOutcomeCounts();
    outlineScan?.controller.abort();
    outlineScan = null;
  }
  function drawOutline(selectedId) {
    outlineRecent = client.state.turns;
    outlineEarlier = client.state.historyTurn;
    outlineUnread = firstUnreadOutlineTurn();
    const turns = turnOutline(input.value.trim().toLocaleLowerCase(), outcome.value, outlineScan?.turns);
    const offline = historyAvailability === "offline";
    more.hidden = offline || !client.state.hasOlderTurns || outlineScan?.more === false;
    more.textContent = outcome.value ? "Find earlier turns" : "Load earlier turns";
    const message = turns.length ? "" : "No matching turns.";
    draw(
      turns,
      offline ? `Offline · ${message || "Showing loaded turns."}` : message,
      selectedId,
    );
  }

  async function findEarlierOutcomes(n) {
    if (!outlineScan) {
      const controller = new AbortController();
      outlineScan = {
        controller, turns: [], more: true,
        source: client.outlineOutcomeSource(sourceThreadId, outcome.value, controller.signal),
      };
    }
    const scan = outlineScan, query = input.value.trim().toLocaleLowerCase();
    const shown = new Set(matches.map(row => row.id));
    empty.textContent = "Checking earlier turns…";
    empty.hidden = false;
    while (current(n) && scan === outlineScan && scan.source) {
      const page = await scan.source.next({ withItems: Boolean(query) });
      if (!current(n) || scan !== outlineScan) return;
      if (!page) {
        scan.controller.abort();
        scan.turns = [];
        scan.source = null;
        break;
      }
      scan.turns.push(...page.data);
      scan.more = page.more;
      if (!page.more || (page.data.length && (!query || turnOutline(query, outcome.value, page.data).some(row => !shown.has(row.id))))) {
        drawOutline();
        return;
      }
    }
    if (!current(n) || scan !== outlineScan) return;
    // Legacy and older servers load their ordinary pages so repeated attempts stay distinct.
    while (client.state.hasOlderTurns && current(n) && scan === outlineScan) {
      const previous = client.state.turns;
      await client.loadOlderTurns(undefined, () => current(n) && scan === outlineScan);
      if (!current(n) || scan !== outlineScan) return;
      if (previous === client.state.turns || turnOutline(query, outcome.value).some(row => !shown.has(row.id))) break;
    }
    drawOutline();
  }

  let compositionStartValue;
  function update(note = "", restoreId, refreshPages = 0, firstMessagePage, { typing = false } = {}) {
    if (compositionStartValue !== undefined) return;
    resultTab?.finish();
    if (archivePreview) closeArchivePreview(false);
    const current = ++generation;
    clearTimeout(timer);
    resetOutlineScan();
    client.cancelSavedSearches();
    excerptSource = null;
    releaseSessionResult();
    sessionSearch = null;
    projectPage = null;
    refreshLocalSessions = null;
    retry.hidden = true;
    more.disabled = false;
    updateHeader();
    const term = input.value.trim();
    const query = term.toLowerCase();
    archiveMessages.hidden = mode !== "archived" || !term;
    if (mode === "archived" && (!term || (author.value === "all" && client.state.connection !== "connected" && !searchDirectory && !searchBranch)))
      searchingArchiveMessages = false;
    const link = mode === "sessions" && author.value === "all" && !searchDirectory && !searchBranch && pastedSessionLink(term);
    const catalogAuthors = term && (mode === "archived" ? searchingArchiveMessages :
      mode === "sessions" && !scope && !catalogLinkScope && !link && (author.value !== "all" || !exactSessionId(query)));
    byId("navigator-message-options").hidden = mode !== "messages" && !catalogAuthors;
    if (!hasVisitOrder()) {
      recentlyOpenedFirst = false;
      showSearchSort();
    }
    sortButton.hidden =
      mode !== "archived" &&
      (mode !== "sessions" || Boolean(scope || link) || (!query && !dateRange && !searchBranch));
    if (dateRange && since.valueAsNumber >= before.valueAsNumber) {
      client.closeArchived();
      archiveOnline = client.state.connection === "connected";
      more.hidden = true;
      draw([], since.valueAsNumber === before.valueAsNumber
        ? "No sessions in this date range."
        : "Choose a start date on or before the end date.");
      return;
    }
    historyAvailability = availableHistory();
    countOutcomes.disabled = !["online", "offline"].includes(historyAvailability);
    if (mode === "groups") {
      groupChoiceRemoved = false;
      more.hidden = true;
      drawGroups(restoreId, false);
      return;
    }
    if (
      historyAvailability === "loading" ||
      historyAvailability === "unavailable"
    ) {
      more.hidden = true;
      draw(
        [],
        historyAvailability === "loading"
          ? "Loading conversation…"
          : "Reopen this session after connecting to browse its history.",
      );
      return;
    }
    if (mode === "outline") {
      drawOutline(restoreId);
      return;
    }
    if (mode === "messages") {
      searchCursor = null;
      localSearch = false;
      seenSearchCursors = new Set();
      projectedItems = new Map();
      messageCounts = new Map();
      const saved = client.supportsSavedMessageSearch();
      if (!query || historyAvailability === "offline" || !saved || firstMessagePage === null ||
          turnNeedsLoadedSearch()) {
        loadedResults(term, note || (saved && firstMessagePage !== null ? "" : loadedSearchNotice()));
        return;
      }
      more.hidden = true;
      draw([], messageTurn ? "Searching turn…" : "Searching conversation…");
      if (firstMessagePage) return void findMessages(current, term, null, firstMessagePage);
      if (typing) timer = setTimeout(() => findMessages(current, term, null), 160);
      else void findMessages(current, term, null);
      return;
    }
    if (mode === "archived") {
      client.closeArchived();
      archiveOnline = client.state.connection === "connected";
      archiveMessages.textContent = searchingArchiveMessages
        ? "Session details"
        : "Search saved messages";
      archiveMessages.disabled = !archiveOnline;
      byId("navigator-title").textContent = searchingArchiveMessages
        ? "Archived messages"
        : "Archived sessions";
      archiveCursor = null;
      archiveCursors.clear();
      preferredArchiveId = restoreId;
      more.hidden = true;
      more.textContent = "Load more archived sessions";
      if (!archiveOnline) {
        draw([], "Disconnected. Waiting to load archived sessions.");
        return;
      }
      draw(
        [],
        searchingArchiveMessages
          ? "Searching saved messages…"
          : "Loading archived sessions…",
      );
      timer = setTimeout(
        () => loadArchived(current, term, null, note),
        term && (searchDirectory || searchBranch || !searchingArchiveMessages) ? 220 : 0,
      );
      return;
    }
    if (mode === "project") {
      const online = client.state.connection === "connected";
      projectPage = {
        pages: 0,
        refreshPages,
        cursor: null,
        revision: client.state.projectListRevision,
        online,
      };
      projectCaption();
      if (refreshPages && document.activeElement === more)
        input.focus({ preventScroll: true });
      more.hidden = true;
      if (!online) return draw([], "Reconnect to browse project sessions.");
      if (refreshPages) projectPage.pending = loadProject(current, term);
      else {
        draw([], "Loading project sessions…");
        timer = setTimeout(
          () => {
            projectPage.pending = loadProject(current, term);
          },
          term ? 220 : 0,
        );
      }
      return;
    }
    if (mode === "recall") {
      more.hidden =
        historyAvailability !== "online" || !client.state.hasOlderTurns;
      more.textContent = "Load earlier turns";
      const turns = client.state.historyTurn
        ? [client.state.historyTurn, ...client.state.turns]
        : client.state.turns;
      const filter = term.toLocaleLowerCase();
      const prompts = [];
      for (const turn of turns) {
        for (const item of turn.items ?? []) {
          if (
            item.type !== "userMessage" ||
            isStreamRetry(item) ||
            parseQuestionReply(item)
          )
            continue;
          const { text, bindings } = recalledPluginPrompt(item.content);
          if (!text.trim()) continue;
          const hit = loadedMessageMatch(text, filter);
          if (filter && !hit) continue;
          prompts.push({
            id: JSON.stringify([turn.id, item.id]),
            title: text,
            text,
            bindings,
            timestamp: sessionTime(turn.startedAt),
            titleMatch: hit && matchAt(text, hit.start, hit.end, true),
          });
        }
      }
      draw(
        prompts.reverse(),
        prompts.length ? "" : "No matching prompts in the loaded turns.",
      );
      return;
    }
    more.hidden = Boolean(query) || !client.state.hasMoreThreads;
    more.textContent = "Load more sessions";
    if (searchDirectory && !term && !dateRange) {
      more.hidden = true;
      return draw([], "Enter text to search saved messages.");
    }
    if (link) {
      more.hidden = true;
      if (link.error) return draw([], link.error);
      if (link.links) {
        if (client.state.connection !== "connected")
          return draw([], link.idsOnly ? "Reconnect to look up these session IDs." : "Reconnect to look up these links.");
        const results = link.links.map(({ main, side }) => {
          const thread = !side && client.catalogSessionById(main);
          return thread ? { status: "done", thread } : null;
        });
        const search = (sessionSearch = {
          generation: current,
          account: client.state.catalogAccount,
          link,
          results,
          turnLabels: new Map(),
        });
        const labels = new Map();
        for (const link of search.link.links) {
          if (!link.turn) continue;
          const short = shortTurnLabel(link.turn);
          const key = JSON.stringify([link.main, link.side, short]);
          const prior = labels.get(key);
          if (prior) search.turnLabels.set(prior, prior.turn);
          search.turnLabels.set(link, prior ? link.turn : short);
          labels.set(key, link);
        }
        drawBundle(search);
        if (results.some((result) => !result))
          timer = setTimeout(() => findBundle(search), 220);
        return;
      }
      const search = (sessionSearch = {
        generation: current,
        account: client.state.catalogAccount,
        link,
        inScope: linkInScope(link),
      });
      if (!search.inScope)
        return draw([], "No linked session matches this filter.");
      if (client.state.connection !== "connected")
        return draw([], "Reconnect to look up this link.");
      draw([], "Checking the linked conversation…");
      timer = setTimeout(() => findLinkedSession(search), 220);
      return;
    }
    const match = sessionSearchPattern(term);
    const messageAuthor = term && author.value !== "all" ? author.value : undefined;
    const exactId = searchDirectory || searchBranch || messageAuthor ? null : exactSessionId(query);
    const localOnly = scope || (!query && !dateRange && !searchBranch);
    if (localOnly || client.state.connection !== "connected") {
      refreshLocalSessions = () => {
        if (!localOnly && client.state.connection === "connected")
          return update("", matches[selected]?.id);
        updateHeader();
        if (match && !exactId) client.loadProjectNames();
        const confirmed = exactId && client.catalogSessionById(exactId);
        const rows = localSessionMatches(query, match, exactId, confirmed);
        if (hasVisitOrder()) {
          const recent = visitedIds();
          if (recent.length < 2) recentlyOpenedFirst = false;
          sortButton.hidden = recent.length < 2;
          sortButton.setAttribute("aria-pressed", String(recentlyOpenedFirst));
          sortButton.setAttribute("aria-label", "Recently opened first");
          sortButton.textContent = "Recently opened";
          sortButton.title = recentlyOpenedFirst
            ? "Restore default session order"
            : "Show recently opened sessions first";
          if (recentlyOpenedFirst) {
            const rank = new Map(recent.map((id, i) => [id, i]));
            rows.sort(
              (a, b) =>
                (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size),
            );
          }
        }
        const { connection, catalogStatus, hasMoreThreads } = client.state;
        const online = connection === "connected";
        const hideMore =
          !online ||
          catalogStatus !== "ready" ||
          Boolean(query) ||
          !hasMoreThreads;
        const hideRetry = !online || catalogStatus !== "error";
        const focused = document.activeElement;
        if (more.hidden !== hideMore) more.hidden = hideMore;
        if (retry.hidden !== hideRetry) retry.hidden = hideRetry;
        if ((focused === more && hideMore) || (focused === retry && hideRetry))
          keyboardTarget.focus({ preventScroll: true });
        const previous = restoreId;
        restoreId = undefined;
        draw(
          query ? orderSessionMatches(rows, searchSort, query) : rows,
          note || (localOnly ? localSessionNotice(rows.length > 0) : "Reconnect to search older sessions."),
          previous,
        );
      };
      return refreshLocalSessions();
    }
    const confirmed = exactId && client.catalogSessionById(exactId);
    if (match && !exactId && !searchDirectory) client.loadProjectNames();
    const search = (sessionSearch = {
      generation: current,
      query: term,
      match,
      messageAuthor,
      snippetPattern: sessionSearchPattern(
        term.replace(/\p{White_Space}+/gu, " "),
      ),
      exactId,
      checkedId: Boolean(confirmed),
      saved: new Map(),
      metadataRevision: client.state.catalogMetadataRevision,
      catalog: client.state.threads,
      sort: searchSort,
      note,
      restoreId,
      cursor: null,
      seen: new Set(),
      account: client.state.catalogAccount,
    });
    const local = localSessionMatches(query, match, exactId, confirmed);
    draw(
      orderSessionMatches(local, searchSort, query),
      note || (local.length ? "" : "Searching sessions…"),
      restoreId,
    );
    timer = setTimeout(() => findSessions(search), 220);
  }

  function projectCaption() {
    createInProject.disabled = !projectPage.online;
    if (projectPage.captionRevision === client.state.catalogMetadataRevision)
      return;
    projectPage.captionRevision = client.state.catalogMetadataRevision;
    if (projectPage.online) void client.loadProjectNames();
    const caption = byId("navigator-project");
    const name = client.projectName(scope);
    const duplicates =
      name &&
      client.state.threads.filter(
        ({ projectId }) =>
          projectId &&
          projectId !== scope &&
          client.projectName(projectId) === name,
      );
    const short = scope.slice(-8);
    const text = duplicates?.length
      ? `${name} · ${duplicates.some(({ projectId }) => projectId.endsWith(short)) ? scope : short}`
      : name || scope;
    if (caption.textContent !== text) caption.textContent = text;
    caption.title = name ? `${name} · ${scope}` : scope;
  }

  async function loadProject(n, term) {
    const page = projectPage;
    const rows = page.cursor ? matches.slice() : [];
    const match = sessionSearchPattern(term);
    let cursor = page.cursor;
    let fetched = 0;
    more.disabled = true;
    try {
      do {
        const result = await client.listProjectSessions(scope, term, cursor);
        if (!current(n)) return;
        for (const thread of result.data) {
          const title = threadTitle(thread);
          const titleMatch = catalogMatch(title, match, true);
          const preview =
            !titleMatch && catalogMatchParts(thread.preview, match, true);
          rows.push({
            id: thread.id,
            title,
            titleMatch,
            matchedField: preview && {
              label: "Preview",
              text: thread.preview,
              parts: preview,
            },
            thread,
            detail: thread.cwd,
            timestamp: sessionTimestamp(thread, false),
          });
        }
        cursor = result.nextCursor;
        fetched++;
      } while (cursor && fetched < page.refreshPages);
      const previous = matches[selected]?.id;
      page.chooseAgain = Boolean(
        previous && !rows.some((row) => row.id === previous),
      );
      page.refreshPages = 0;
      page.pages += fetched;
      page.cursor = cursor;
      more.hidden = !cursor;
      more.textContent = "Load more sessions";
      let notice = "";
      if (page.chooseAgain)
        notice =
          "The selected session left these results. Choose another session.";
      else if (!rows.length) {
        notice = "No sessions in this project.";
        if (cursor) notice = "No visible sessions on this page.";
        else if (term)
          notice =
            "No matching sessions in this project. Match the capitalization in the saved title or preview.";
      }
      draw(rows, notice, previous);
    } catch (error) {
      if (!current(n)) return;
      more.hidden = error.code === "PROJECT_SCOPE_UNSUPPORTED";
      more.textContent = "Retry";
      draw(more.hidden ? [] : matches, error.message);
    } finally {
      if (current(n)) more.disabled = false;
    }
  }

  function archiveSearchResult(thread, match, requestedId, byCreation) {
    if (!withinSessionDateRange(thread, dateRange)) return;
    const title = threadTitle(thread);
    const row = {
      id: thread.id,
      thread,
      title,
      detail: thread.cwd,
      timestamp: sessionTimestamp(thread, byCreation),
    };
    if (searchingArchiveMessages) {
      const text = thread.searchSnippet;
      row.matchedField = {
        label: "Message",
        text,
        excerpt: catalogMatch(text, match, true),
      };
      return row;
    }
    if (requestedId) {
      if (thread.id.toLowerCase() !== requestedId) return;
      row.exactId = true;
      return row;
    }
    row.titleMatch = catalogMatch(title, match, true);
    row.directoryMatch = catalogMatch(thread.cwd, match, true);
    if (!row.titleMatch && !row.directoryMatch)
      row.matchedField = matchingSessionField(thread, match);
    if (!match || row.titleMatch || row.directoryMatch || row.matchedField)
      return row;
  }

  async function loadArchived(requestGeneration, query, cursor, note = "") {
    const messages = searchingArchiveMessages;
    const rows = new Map(
      (cursor == null ? [] : matches).map((row) => [row.id, row]),
    );
    const before = rows.size;
    const match = sessionSearchPattern(
      messages ? query.replace(/\p{White_Space}+/gu, " ") : query,
    );
    const requestedId = !messages && exactSessionId(query);
    const byCreation = searchSort === "created";
    const sort = byCreation ? "created_at" : "recency_at";
    function drawPage(message) {
      if (messages) {
        for (const id of rows.keys())
          if (!client.hasArchivedSession(id)) rows.delete(id);
      }
      const id = preferredArchiveId ?? matches[selected]?.id;
      if (rows.has(preferredArchiveId)) preferredArchiveId = null;
      const missing =
        preferredArchiveId && more.hidden && rows.size
          ? messages
            ? "Previous selection unavailable. Choose a match to preview."
            : "Previous selection unavailable. Choose a session to restore."
          : "";
      draw(
        [...rows.values()],
        [note, message, missing].filter(Boolean).join(" "),
        id,
      );
    }
    let pages = 0;
    try {
      do {
        const page = messages
          ? await client.searchArchivedMessages(query, cursor, sort, searchDirectory, dateRange, searchBranch, author.value)
          : await client.listArchived(cursor, query ? 100 : 25, sort, searchDirectory, dateRange, searchBranch);
        if (!current(requestGeneration)) return;
        for (const thread of page.data) {
          const row = archiveSearchResult(
            thread,
            match,
            requestedId,
            byCreation,
          );
          if (row) rows.set(thread.id, row);
        }
        archiveCursors.add(cursor);
        pages++;
        cursor = requestedId && rows.size > 0 ? null : page.nextCursor;
        if (cursor && archiveCursors.has(cursor)) {
          archiveCursor = null;
          more.hidden = true;
          drawPage("Codex returned a repeated archive cursor.");
          return;
        }
      } while (
        !messages &&
        query &&
        cursor &&
        rows.size - before < 25 &&
        pages < 5
      );
      archiveCursor = cursor;
      more.hidden = !archiveCursor;
      more.textContent = messages
        ? "More matches"
        : query
          ? "Search more archived sessions"
          : "Load more archived sessions";
      drawPage(
        rows.size
          ? ""
          : archiveCursor
            ? "No matches on these pages."
            : messages
              ? "No saved messages match."
              : "No archived sessions match.",
      );
    } catch (error) {
      if (!current(requestGeneration)) return;
      if (
        byCreation &&
        [-32600, -32602].includes(error.code) &&
        /created_at|sort.?key/i.test(error.message) &&
        !/cursor/i.test(error.message)
      ) {
        searchSort = "recent";
        update(
          "This server rejected creation-time sorting. Showing last active first.",
          preferredArchiveId ?? matches[selected]?.id,
        );
        return;
      }
      if (messages && error.code === -32601) {
        archiveCursor = null;
        more.hidden = true;
        drawPage("Saved message search is unavailable on this server.");
        return;
      }
      archiveCursor = cursor;
      more.hidden = false;
      more.textContent = messages
        ? "Retry message search"
        : "Retry archive search";
      drawPage(error.message);
    }
  }

  function show(next, filter = "", query = "", { linkScope, visit, directory, branch, firstPage, readError, turn, messageAuthor } = {}) {
    const fromCatalog =
      next === "sessions" || next === "project" || next === "groups";
    if (
      (sessionWindow && fromCatalog) ||
      document.querySelector("dialog[open]") ||
      (!fromCatalog && !client.state.thread) ||
      (next === "recall" && client.state.thread.canAcceptDirectInput === false)
    )
      return;
    const saved =
      next === "messages" &&
      !query &&
      !visit &&
      messageReturn?.current() &&
      (!turn || (messageReturn.turn && matchesSearchTurn(turn, messageReturn.turn)))
        ? messageReturn
        : null;
    const outline = next === "outline" && !query && outlineReturn?.current()
      ? outlineReturn : null;
    if (next === "outline") outlineReturn = null;
    if (next !== "outline") messageReturn = null;
    if (mode === "archived") client.closeArchived();
    dialog.removeAttribute("aria-busy");
    mode = next;
    messageTurn = saved?.turn ?? (turn ? { id: turn.id, viewId: turnViewId(turn), opened: turn, cursor: client.searchTurnCursor(turn) } : null);
    retry.hidden = true;
    retry.textContent = mode === "messages" ? "Search again" : retrySessionsLabel;
    groupNeedsYou.hidden = true;
    groupNeedsYou.setAttribute("aria-pressed", "false");
    compositionStartValue = undefined;
    openedFromSearchAction = document.activeElement === byId("search-all-sessions");
    recentlyOpenedFirst = false;
    const initialGroup = mode === "groups" ? filter : null;
    sourceAccount = client.state.catalogAccount;
    searchSort = "relevance";
    byId("navigator-message-options").hidden = mode !== "messages";
    matchCase.parentElement.hidden = wholeWords.parentElement.hidden = mode !== "messages";
    matchCase.checked = Boolean(saved?.matchOptions?.caseSensitive);
    wholeWords.checked = Boolean(saved?.matchOptions?.wholeWord);
    outcomeLabel.hidden = mode !== "outline";
    outcome.value = outline?.outcome ?? "";
    outlineButton.hidden = !canSwitchToOutline();
    author.disabled = false;
    author.value = saved?.author ?? messageAuthor ?? "all";
    scope = mode === "groups" ? "" : filter;
    catalogLinkScope = linkScope;
    searchDirectory = directory;
    searchBranch = branch;
    sourceThreadId = client.state.selectedId;
    ownerVisit =
      next === "recall"
        ? client.sessionVisit(sourceThreadId, { allowOffline: true })
        : (saved?.current ?? visit);
    recallSelection = next === "recall" ? readComposerSelection() : null;
    matches = [];
    input.readOnly = false;
    input.value = saved?.query ?? outline?.query ?? query;
    const sessions = mode === "sessions";
    const choosingLink = Boolean(catalogLinkScope);
    keyboardTarget.removeAttribute("aria-activedescendant");
    keyboardTarget = choosingLink ? list : input;
    input.parentElement.hidden = choosingLink;
    if (choosingLink) list.tabIndex = 0;
    else list.removeAttribute("tabindex");
    archive.hidden = !sessions || Boolean(scope) || choosingLink;
    dateFilter.hidden = archive.hidden;
    dates.hidden = true;
    dateFilter.setAttribute("aria-expanded", "false");
    dateKind.value = "updated";
    since.value = before.value = "";
    readDates();
    createInProject.hidden = mode !== "project";
    archive.setAttribute("aria-pressed", "false");
    const caption = byId("navigator-project");
    caption.hidden = mode !== "project" && !searchDirectory && !searchBranch;
    caption.classList.toggle("navigator-branch-scope", Boolean(searchBranch));
    if (searchDirectory) caption.textContent = caption.title = directoryPathText(searchDirectory);
    if (searchBranch) caption.textContent = caption.title = `Git branch: ${searchBranch}`;
    if (!caption.hidden)
      dialog.setAttribute("aria-describedby", "navigator-project");
    else dialog.removeAttribute("aria-describedby");
    byId("navigator-title").textContent = choosingLink
      ? (pastedSessionLink(query)?.idsOnly ? "Choose a session by ID" : "Choose a linked session")
      : searchDirectory
        ? "Search messages"
        : messageTurn ? "Search this turn" : titles[sessions && scope ? scope : mode];
    input.placeholder =
      mode === "groups"
        ? "Find a group"
        : mode === "project"
          ? "Case-sensitive search"
          : scope
            ? "Filter these sessions"
            : searchDirectory
              ? "Search saved messages"
              : sessions
                ? "Search titles, text, or status"
                : mode === "outline"
                  ? "Filter turns"
                  : mode === "messages"
                    ? "Search messages"
                    : "Search this session’s prompts";
    if (mode === "project") {
      input.title =
        "Search saved titles and previews using their original capitalization.";
      input.setAttribute("aria-description", input.title);
    } else {
      input.removeAttribute("title");
      input.removeAttribute("aria-description");
    }
    dialog.showModal();
    if (saved && !turnNeedsLoadedSearch() && (!saved.page || client.searchHistoryKey(saved.page.history) === client.searchHistoryKey(client.state.turns))) {
      ++generation;
      historyAvailability = availableHistory();
      more.disabled = false;
      if (saved.page) {
        const page = saved.page;
        messageHistory = page.history;
        localSearch = false;
        seenSearchCursors = page.seen;
        messageCounts = page.counts;
        projectedItems = page.projected;
        setMessagePage(page.cursor, saved.notice);
        draw(page.rows, saved.notice, saved.selected.id);
      } else loadedResults(saved.query.trim(), saved.notice, currentMessagePoint(saved.selected)?.id, saved.visibleMatches);
      highlightedOption?.scrollIntoView({ block: "nearest" });
    } else update(readError ? `Searching loaded turns. ${readError}` : "",
      outline ? currentMessagePoint(outline.selected)?.turnId : initialGroup, 0, firstPage);
    keyboardTarget.focus();
    if (saved || outline) input.select();
    if (outline || (initialGroup && matches[selected]?.id === initialGroup))
      highlightedOption?.scrollIntoView({ block: "nearest" });
  }

  function drawGroups(previous = matches[selected]?.id, live = true) {
    const pattern = sessionSearchPattern((compositionStartValue ?? input.value).trim());
    const groups = catalogGroupChoices();
    const onlyWaiting = groupNeedsYou.getAttribute("aria-pressed") === "true";
    const anyWaiting = groups.some((group) => group.waiting > 0);
    if (!anyWaiting && !onlyWaiting && document.activeElement === groupNeedsYou)
      input.focus({ preventScroll: true });
    groupNeedsYou.hidden = !onlyWaiting && !anyWaiting;
    const rows = [];
    for (const group of groups) {
      if (onlyWaiting && !group.waiting) continue;
      const titleMatch = pattern?.exec(group.title);
      const detailMatch =
        !titleMatch && catalogMatch(group.detail, pattern, true);
      if (pattern && !titleMatch && !detailMatch) continue;
      const count = `${group.count} ${group.count === 1 ? "session" : "sessions"}`;
      rows.push({
        id: group.id,
        title: group.title,
        ...(titleMatch && {
          range: {
            start: titleMatch.index,
            end: titleMatch.index + titleMatch[0].length,
          },
        }),
        detail: group.detail || (group.expanded ? count : `${count} · Collapsed`),
        waiting: group.waiting,
        snippetMatch: detailMatch,
      });
    }
    if (live && previous && !rows.some((row) => row.id === previous))
      groupChoiceRemoved = true;
    let message = "";
    if (!rows.length)
      message = onlyWaiting && !anyWaiting ? "No groups need a response." : "No matching groups.";
    else if (groupChoiceRemoved)
      message = "The selected group is no longer here. Choose another group.";
    draw(rows, message, previous);
  }
  groupNeedsYou.onclick = () => {
    if (mode !== "groups" || !current(generation)) return;
    const enabled = groupNeedsYou.getAttribute("aria-pressed") === "true";
    groupNeedsYou.setAttribute("aria-pressed", String(!enabled));
    groupChoiceRemoved = false;
    drawGroups(matches[selected]?.id, false);
  };
  if (/Mac|iPhone|iPad/.test(navigator.platform))
    byId("switch-shortcut").textContent = "⌘ K";
  for (const trigger of byId("session-activity").querySelectorAll("button")) {
    trigger.onclick = () => show("sessions", trigger.dataset.scope);
  }
  for (const field of [byId("query"), input]) {
    field.addEventListener("paste", (event) => {
      if (field === input && (mode !== "sessions" || searchDirectory || searchBranch)) return;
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
    });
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
  outlineButton.onclick = () => {
    if (!current(generation) || !canSwitchToOutline()) return;
    const query = input.value;
    const origin = client.sessionVisit(sourceThreadId, { allowOffline: true });
    dialog.close();
    if (origin()) show("outline", "", query, { visit: origin });
  };
  author.onchange = matchCase.onchange = wholeWords.onchange = () => update();
  outcome.onchange = () => update();
  dateFilter.onclick = () => {
    dates.hidden = !dates.hidden;
    dateFilter.setAttribute("aria-expanded", String(!dates.hidden));
  };
  function readDates() {
    const created = dateKind.value === "created", label = created ? "Created" : "Updated";
    const start = since.valueAsNumber / 1000, end = before.valueAsNumber / 1000;
    sinceLabel.textContent = label + " since (UTC)";
    beforeLabel.textContent = label + " before (UTC)";
    dateRange = Number.isFinite(start) || Number.isFinite(end) ? {
      ...(Number.isFinite(start) && { [created ? "createdSince" : "updatedSince"]: start }),
      ...(Number.isFinite(end) && { [created ? "createdBefore" : "updatedBefore"]: end }),
    } : undefined;
    dateFilter.toggleAttribute("data-active", Boolean(dateRange));
    dateFilter.textContent = dateRange ? "Dates set" : "Dates";
    dateFilter.title = !dateRange ? "Filter sessions by date"
      : label + " " + [since.value && `since ${since.value}`, before.value && `before ${before.value}`]
          .filter(Boolean).join(" · ") + " (UTC)";
    before.setAttribute("aria-invalid", String(start > end));
  }
  function applyDates() {
    readDates();
    update();
  }
  dateKind.onchange = since.onchange = before.onchange = applyDates;
  clearDates.onclick = () => {
    since.value = before.value = "";
    applyDates();
  };
  sortButton.onclick = () => {
    if (hasVisitOrder()) {
      if (visitedIds().length < 2) return;
      recentlyOpenedFirst = !recentlyOpenedFirst;
      update();
      highlight(0, true);
      input.focus({ preventScroll: true });
      return;
    }
    const id =
      mode === "archived"
        ? (preferredArchiveId ?? matches[selected]?.id)
        : (sessionSearch?.restoreId ?? matches[selected]?.id);
    if (mode === "archived" || ((dateRange || searchBranch) && !input.value.trim()))
      searchSort = searchSort === "created" ? "recent" : "created";
    else searchSort = searchSort === "relevance" ? "created" : searchSort === "created" ? "recent" : "relevance";
    update("", id);
  };
  archive.onclick = () => {
    if (sessionWindow) return;
    if (mode === "archived") client.closeArchived();
    mode = mode === "archived" ? "sessions" : "archived";
    const archived = mode === "archived";
    searchingArchiveMessages = Boolean(archived && (searchDirectory || searchBranch || author.value !== "all") && input.value.trim());
    archive.setAttribute("aria-pressed", String(archived));
    byId("navigator-title").textContent = archived
      ? "Archived sessions" : searchDirectory ? "Search messages" : titles.sessions;
    input.placeholder = archived
      ? "Search archived sessions"
      : searchDirectory ? "Search saved messages" : "Search titles, text, or status";
    matches = [];
    update();
    input.focus();
  };
  archiveMessages.onclick = () => {
    if (
      mode !== "archived" ||
      !input.value.trim() ||
      !current(generation) ||
      !archiveOnline
    )
      return;
    searchingArchiveMessages = !searchingArchiveMessages;
    if (!searchingArchiveMessages) author.value = "all";
    update();
    input.focus({ preventScroll: true });
  };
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
  byId("close-navigator").onclick = () => dialog.close();
  createInProject.onclick = () => {
    if (mode === "project" && projectPage?.online)
      newProjectSession(scope, byId("navigator-project").textContent);
  };
  input.addEventListener("compositionstart", () => {
    if (dialog.open) compositionStartValue = input.value;
  });
  input.addEventListener("compositionend", () => {
    const previous = compositionStartValue;
    compositionStartValue = undefined;
    if (dialog.open && previous !== undefined && previous !== input.value) {
      if (!searchDirectory && !searchBranch) searchingArchiveMessages = author.value !== "all";
      update();
    }
  });
  input.oninput = (event) => {
    if (compositionStartValue !== undefined || event.isComposing) return;
    if (!searchDirectory && !searchBranch) searchingArchiveMessages = author.value !== "all";
    const typing = !["insertFromPaste", "insertFromDrop", "insertReplacementText"].includes(event.inputType);
    update("", undefined, 0, undefined, { typing });
  };
  dialog.addEventListener("keydown", (event) => {
    if (isCompositionKey(event) || event.target !== keyboardTarget) return;
    if (
      mode === "groups" &&
      groupChoiceRemoved &&
      matches.length &&
      ["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key) &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      groupChoiceRemoved = false;
      empty.hidden = true;
    }
    if (event.key === "PageDown" || event.key === "PageUp") {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      const step = event.key === "PageDown" ? 1 : -1;
      const next = scrollByPage(list, selected, step, (i) => list.children[i]);
      if (next !== selected) moveHighlight(next);
      else highlightedOption?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(selected + (event.key === "ArrowDown" ? 1 : -1));
    } else if (
      event.target === list &&
      (event.key === "Home" || event.key === "End")
    ) {
      event.preventDefault();
      moveHighlight(event.key === "Home" ? 0 : matches.length - 1);
    } else if (
      event.key === "Enter" ||
      (event.target === list && event.key === " ")
    ) {
      event.preventDefault();
      if (
        event.repeat ||
        (mode === "groups" && groupChoiceRemoved) ||
        (mode === "archived" && preferredArchiveId) ||
        projectPage?.chooseAgain
      )
        return;
      if (
        sessionSearch?.exactId &&
        !matches[selected]?.exact &&
        !sessionSearch.userSelected
      )
        return;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey &&
          !event.shiftKey && (mode === "sessions" || mode === "project")) {
        void openResultTab(selected);
      } else choose(selected);
    }
  });
  retry.onclick = () => {
    if (mode === "messages" && current(generation)) {
      keyboardTarget.focus({ preventScroll: true });
      update();
      return;
    }
    if (!refreshLocalSessions || !current(generation)) return;
    keyboardTarget.focus({ preventScroll: true });
    if (
      client.state.connection === "connected" &&
      client.state.catalogStatus === "error"
    )
      client.refresh().catch(() => {}); // The catalog status reports the failure.
  };
  more.onclick = async () => {
    if (
      refreshLocalSessions &&
      (!current(generation) ||
        client.state.connection !== "connected" ||
        client.state.catalogStatus !== "ready" ||
        !client.state.hasMoreThreads)
    )
      return;
    if (sessionSearch) {
      if (keyboardTarget === list) list.focus({ preventScroll: true });
      return findSessions(sessionSearch);
    }
    const n = generation;
    const focusedPage =
      (["archived", "project", "messages", "outline"].includes(mode) ||
        refreshLocalSessions) &&
      document.activeElement === more;
    more.disabled = true;
    try {
      if (mode === "outline" && outcome.value) {
        await findEarlierOutcomes(n);
        return;
      }
      if (mode === "project") {
        projectPage.pending = loadProject(n, input.value.trim());
        await projectPage.pending;
        return;
      }
      if (mode === "messages" && !localSearch && searchCursor) {
        await findMessages(generation, input.value.trim(), searchCursor);
        return;
      }
      if (mode === "messages" && localSearch && !localSearch.next.done) {
        drawLoadedPage(matches, matches[selected]?.id);
        return;
      }
      if (mode === "archived") {
        await loadArchived(generation, input.value.trim(), archiveCursor);
        return;
      }
      await (mode !== "sessions"
        ? client.loadOlderTurns()
        : client.loadMoreThreads());
      if (current(n)) {
        if (refreshLocalSessions) refreshLocalSessions();
        else if (mode === "messages" && localSearch)
          loadedResults(input.value.trim(), localSearch.message,
            matches[selected] && currentMessagePoint(matches[selected])?.id, matches.length);
        else update();
      }
    } catch (error) {
      if (current(n)) {
        if (refreshLocalSessions) refreshLocalSessions();
        else {
          if (mode === "outline" && error.historyChanged) {
            resetOutlineScan();
            drawOutline();
          }
          empty.textContent = error.message;
          empty.hidden = false;
        }
      }
    } finally {
      if (current(n)) {
        more.disabled = false;
        if (
          focusedPage &&
          (document.activeElement === document.body ||
            document.activeElement === more)
        )
          (more.hidden ? input : more).focus({ preventScroll: true });
      }
    }
  };
  dialog.addEventListener("close", () => {
    compositionStartValue = undefined;
    resultTab?.finish();
    if (dialog.open) return;
    resetOutlineScan();
    excerptSource = null;
    releaseSessionResult();
    if (document.activeElement === document.body || dialog.contains(document.activeElement)) {
      if (mode === "groups") {
        const fallback = byId("catalog-filter-jump");
        (fallback.getClientRects().length ? fallback : byId("grouping")).focus({
          preventScroll: true,
        });
      } else if (mode === "sessions" && openedFromSearchAction &&
                 sourceAccount === client.state.catalogAccount) {
        const options = byId("catalog-search-options");
        if (options.offsetWidth) options.focus({ preventScroll: true });
      }
    }
    recallSelection = null;
    outlineRecent = outlineEarlier = outlineUnread = undefined;
    if (archivePreview) closeArchivePreview(false);
    if (mode === "archived") client.closeArchived();
    if (mode === "project") client.closeProjectSessions();
    dialog.removeAttribute("aria-busy");
    generation++;
    clearTimeout(timer);
    if (mode === "messages") {
      localSearch = null;
      projectedItems = new Map();
      seenSearchCursors = new Set();
      messageCounts = new Map();
      messageHistory = null;
      matches = [];
      list.replaceChildren();
      input.value = "";
    }
    client.cancelSavedSearches();
    sessionSearch = null;
    projectPage = null;
    refreshLocalSessions = null;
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
      else if (previewPanel.open) closeArchivePreview();
      else if (dialog.open) dialog.close();
      else show("sessions");
    }
  });
  const catalogQuery = byId("query");
  function clearCatalogQuery() {
    if (!catalogQuery.value) return;
    catalogQuery.focus({ preventScroll: true });
    catalogQuery.value = "";
    catalogQuery.dispatchEvent(new Event("input", { bubbles: true }));
  }
  byId("clear-search").onclick = clearCatalogQuery;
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
    const sessions = ".session-entry:not([hidden]) .session-row";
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
    let rows = [
      ...list.querySelectorAll(
        fromQuery ? queryResult : `.group-toggle, ${sessions}, .session-entry:not([hidden]) > .catalog-side-chats button:enabled`,
      ),
    ];
    if (fromQuery && !rows.length) {
      const query = event.target.value.trim();
      if (!exactSessionId(query) && !pastedSessionLink(query))
        rows = [...list.querySelectorAll(foldedGroups)];
    }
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
    if (index < 0 && !fromQuery) return;
    if (
      index === last &&
      ["ArrowDown", "PageDown"].includes(event.key) &&
      !footer.hidden
    ) {
      event.preventDefault();
      footer.focus();
      return;
    }
    if (event.key === "End" || (fromQuery && step < 0)) {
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
    refreshFinderDates,
    showGroupChooser: (key) => show("groups", key),
    refreshGroupChoices() {
      if (mode !== "groups" || !dialog.open) return;
      if (current(generation)) drawGroups();
      else dialog.close();
    },
    showTurnOutline: () => show("outline"),
    searchTurnMessages(viewId) {
      const turn = client.state.turns.find(turn => turnViewId(turn) === viewId) ??
        (turnViewId(client.state.historyTurn) === viewId ? client.state.historyTurn : null);
      if (turn) show("messages", "", "", { turn });
    },
    showWorkingSessions: () => show("sessions", "working"),
    showBranchSessions: (branch) => show("sessions", "", "", { branch }),
    recallPrompt: () => show("recall"),
    showProjectSessions: (id) => {
      if (id && client.state.threads.some((thread) => thread.projectId === id))
        show("project", id);
    },
    showLinkedSessions: (query, matches) =>
      show("sessions", "", query, { linkScope: matches }),
    checkSearchOwner(calendarChanged) {
      if (messageReturn && !messageReturn.current()) messageReturn = null;
      if (outlineReturn && !outlineReturn.current()) outlineReturn = null;
      if (dialog.open && mode === "messages")
        outlineButton.hidden = !canSwitchToOutline();
      if (!dialog.open) {
        if (archivePreview) closeArchivePreview(false);
        return;
      }
      if (sessionSearch?.saved && client.state.connection !== "connected" && current(sessionSearch.generation) &&
          matches.some(row => row.findInSession && canFindOffline(row.id)))
        return update("", matches[selected]?.id);
      if (
        (ownerVisit && !ownerVisit()) ||
        sourceAccount !== client.state.catalogAccount ||
        (["project", "archived", "groups"].includes(mode) &&
          client.state.selectedId !== sourceThreadId) ||
        (historyAvailability && client.state.selectedId !== sourceThreadId) ||
        (sessionSearch && !activeSessionSearch(sessionSearch))
      ) {
        if (archivePreview) closeArchivePreview(false);
        dialog.close();
      } else if (mode === "archived") {
        if (archiveOnline !== (client.state.connection === "connected")) {
          const id =
            archivePreview?.id ?? preferredArchiveId ?? matches[selected]?.id;
          update("", id);
        } else if (
          archivePreview &&
          !restoring &&
          !client.hasArchivedSession(archivePreview.id)
        ) {
          unavailableArchivePreview();
        } else if (searchingArchiveMessages && !restoring) {
          removeUnavailableArchiveResults();
        }
      } else if (projectPage) {
        if (
          projectPage.revision !== client.state.projectListRevision ||
          projectPage.online !== (client.state.connection === "connected")
        )
          update("", undefined, Math.max(1, projectPage.pages));
        else projectCaption();
      } else if (historyAvailability !== availableHistory()) update();
      else if (mode === "messages" && messageTurn && Boolean(selectedSearchTurn()) === Boolean(localSearch?.unavailable))
        update();
      else if (
        mode === "outline" &&
        (historyAvailability === "online" ||
          historyAvailability === "offline") &&
        !more.disabled &&
        (calendarChanged ||
          outlineRecent !== client.state.turns ||
          outlineEarlier !== client.state.historyTurn ||
          outlineUnread !== firstUnreadOutlineTurn())
      )
        drawOutline();
    },
    refreshScopedSessions(selectedStatus, calendarChanged, agentRevision) {
      rememberVisit();
      if (!dialog.open) return;
      syncFinderColors();
      if (refreshLocalSessions) return refreshLocalSessions();
      const search = sessionSearch;
      if (search?.saved && activeSessionSearch(search)) {
        const revised =
          search.metadataRevision !== client.state.catalogMetadataRevision;
        const rowsChanged = search.catalog !== client.state.threads;
        const statusChanged = search.selectedStatus !== selectedStatus;
        const agentsChanged = search.agentRevision !== agentRevision;
        if (revised || rowsChanged || statusChanged || agentsChanged || calendarChanged) {
          search.catalog = client.state.threads;
          search.selectedStatus = selectedStatus;
          search.agentRevision = agentRevision;
          search.metadataRevision = client.state.catalogMetadataRevision;
          if (!search.exactId && !searchDirectory && (revised || rowsChanged))
            client.loadProjectNames();
          if (revised || rowsChanged || !search.exactId) refreshMetadataMatches(search);
        }
      }
      if (
        scope &&
        search?.link &&
        !search.link.links &&
        search.inScope !== linkInScope(search.link)
      )
        update();
    },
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

function processTable(onDemand) {
  const pane = resourceElement("section", "process-pane");
  pane.id = "resource-processes";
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
  return { pane, render, reset, request };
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
  const processes = processTable(processDemandChanged);
  const views = resourceElement("div", "resource-views");
  views.setAttribute("role", "group");
  views.setAttribute("aria-label", "Resource view");
  const choices = [overview, processes.pane].map((panel, i) => {
    const choice = resourceElement("button", "", i ? "Top processes" : "Overview");
    choice.type = "button";
    choice.setAttribute("aria-controls", panel.id);
    choice.onclick = () => selectView(i === 1);
    views.append(choice);
    return choice;
  });
  detail.append(views, overview, processes.pane);
  function selectView(open, notify = true) {
    if (notify && processes.pane.hidden === !open) return;
    if (open) clearSample?.();
    overview.hidden = open;
    processes.pane.hidden = !open;
    choices[0].setAttribute("aria-pressed", String(!open));
    choices[1].setAttribute("aria-pressed", String(open));
    if (!open) {
      processes.reset();
      if (notify && detail.closest("dialog[open]")) updateDetail();
    }
    if (detail.parentElement) detail.parentElement.scrollTop = 0;
    if (notify) processDemandChanged?.();
  }
  function processRequest() {
    return !processes.pane.hidden && detail.closest("dialog[open]") &&
      processes.pane.checkVisibility({ visibilityProperty: true }) ? processes.request() : null;
  }
  byId("dialog").addEventListener("close", () => {
    if (!processes.pane.hidden && !detail.closest("dialog[open]")) selectView(false);
  });
  selectView(false, false);
  let last = null,
    visible = false,
    mountKey,
    miniCards = [],
    cards = [],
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
    updateTime();
    for (const card of cards) card.update(samples, interval, reset);
  }
  function update(data, enabled = true, preferredMounts) {
    const has = Array.isArray(data?.samples) && data.samples.length > 0;
    const requested = preferredMounts ?? data?.selectedMounts ?? [];
    const mounts = Array.isArray(requested)
      ? [...new Set(requested.filter((m) => typeof m === "string"))]
      : [];
    const key = JSON.stringify(mounts);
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
      miniCards = build(mini, true, mounts);
      cards = build(grid, false, mounts);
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
  return { update, updateTime, processRequest, updateProcesses: processes.render };
}
