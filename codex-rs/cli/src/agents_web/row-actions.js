import { focusCatalogBoundary, isCompositionKey, scrollByPage } from "./navigation.js";

const pinDragThreshold = 6;
const horizontalSwipe = (dx, dy) => Math.abs(dx) >= 1.5 * Math.abs(dy);

export function installSessionSelection(list, { onChange = () => {}, refreshGroup } = {}) {
  let selected = new Set(),
    anchor = null,
    mode = false,
    announcedMode = false;
  let announced = [];
  let visibleIds = [];
  const index = new Map();
  const groups = new Map();
  // Filtering removes rows and collapsed groups hide their entries. Offscreen rows still count.
  const eligible = (row, entry) => !row.disabled && !row.hidden && !entry.hidden && !entry.inert;
  function visibleRow(id) {
    const item = index.get(id);
    if (!item) return null;
    const { row, entry } = item;
    return row.dataset.threadId === id &&
      list.contains(entry) && entry.contains(row) && eligible(row, entry)
      ? row
      : null;
  }

  function paint(row, entry, pressed) {
    if (row.getAttribute("aria-pressed") !== String(pressed))
      row.setAttribute("aria-pressed", String(pressed));
    row.toggleAttribute("data-selected", pressed);
    entry.toggleAttribute("data-selected", pressed);
  }

  function paintGroup({ label, expanded, members, count }) {
    label.hidden = !mode || !expanded || !members.length;
    if (label.hidden) return;
    const checkbox = label.control;
    checkbox.checked = count === members.length;
    checkbox.indeterminate = count > 0 && !checkbox.checked;
  }

  let groupPress;
  function captureGroup(event) {
    const label = event.target.closest?.(".group-select");
    const group = label && groups.get(label);
    if (!mode || label?.hidden || !group) { groupPress = undefined; return; }
    groupPress = {
      label,
      selected: new Map(group.members.map((id) => [id, selected.has(id)])),
    };
  }
  list.addEventListener("pointerdown", captureGroup);
  list.addEventListener("pointercancel", () => { groupPress = null; });
  list.addEventListener("focusout", (event) => {
    if (groupPress?.label.contains(event.target)) groupPress = null;
  });
  list.addEventListener("keydown", (event) => {
    if (event.key !== " " || !event.target.closest?.(".group-select")) return;
    if (event.repeat || isCompositionKey(event)) event.preventDefault();
    else captureGroup(event);
  });
  list.addEventListener("change", (event) => {
    const label = event.target.closest(".group-select");
    if (!label) return;
    const press = groupPress;
    groupPress = undefined;
    refreshGroup?.();
    const group = groups.get(label);
    if (!mode || label.hidden || !group) return;
    const members = group.members.filter(visibleRow);
    if (!members.length || press === null || (press && (
      press.label !== label || press.selected.size !== members.length ||
      members.some((id) => press.selected.get(id) !== selected.has(id))
    ))) {
      paintGroup(group);
      return;
    }
    const remove = members.every((id) => selected.has(id));
    const next = new Set(selected);
    for (const id of members) {
      if (remove) next.delete(id);
      else next.add(id);
    }
    anchor = members[0];
    setSelection(next);
  });

  function announce() {
    const next = [...selected];
    if (
      announcedMode === mode &&
      next.length === announced.length &&
      next.every((id, i) => id === announced[i])
    )
      return;
    announced = next;
    announcedMode = mode;
    onChange([...next], mode);
  }

  function sync() {
    index.clear();
    groups.clear();
    // A terminal can keep this order for focus restoration after rows change.
    visibleIds = [];
    const retained = new Set();
    let group;
    for (const entry of list.querySelectorAll(".group-row, .session-entry")) {
      if (entry.classList.contains("group-row")) {
        const label = entry.querySelector(".group-select");
        group = null;
        if (label) {
          group = {
            label,
            expanded:
              entry
                .querySelector(".group-toggle")
                ?.getAttribute("aria-expanded") === "true",
            members: [],
            count: 0,
          };
          groups.set(label, group);
        }
        continue;
      }
      const row = entry.querySelector("button.session-row[data-thread-id]");
      if (!row) continue;
      const id = row.dataset.threadId;
      const enabled = eligible(row, entry);
      if (enabled) {
        index.set(id, { row, entry, position: visibleIds.length, group });
        visibleIds.push(id);
        if (selected.has(id)) retained.add(id);
        if (group) {
          group.members.push(id);
          if (selected.has(id)) group.count++;
        }
      }
      paint(row, entry, enabled && selected.has(id));
    }
    selected = retained;
    if (!index.has(anchor)) anchor = null;
    if (mode || announcedMode)
      for (const group of groups.values()) paintGroup(group);
    announce();
  }

  function setSelection(ids) {
    const ordered = [...ids]
      .filter(visibleRow)
      .sort((a, b) => index.get(a).position - index.get(b).position);
    const next = new Set(ordered);
    const touched = new Set();
    function changedRow(id, pressed) {
      const { row, entry, group } = index.get(id);
      paint(row, entry, pressed);
      if (group) {
        group.count += pressed ? 1 : -1;
        touched.add(group);
      }
    }
    for (const id of selected) if (!next.has(id)) changedRow(id, false);
    for (const id of next) if (!selected.has(id)) changedRow(id, true);
    selected = next;
    if (mode || announcedMode) {
      for (const group of mode === announcedMode ? touched : groups.values())
        paintGroup(group);
    }
    announce();
  }
  function clear() {
    if (groupPress) groupPress = null;
    mode = false;
    anchor = null;
    setSelection([]);
  }
  function setMode(value) {
    if (!value) return clear();
    const reset = !mode && selected.size < 2;
    if (reset) anchor = null;
    mode = true;
    setSelection(reset ? [] : selected);
  }
  function selectAll() {
    setSelection(visibleIds);
    if (!selected.has(anchor)) anchor = selected.values().next().value ?? null;
  }
  function rangeIds(first, last) {
    const start = index.get(first).position, end = index.get(last).position;
    return visibleIds.slice(Math.min(start, end), Math.max(start, end) + 1);
  }
  function rangeBetweenSelected() {
    const ids = [...selected].filter(visibleRow);
    if (ids.length < 2) return [];
    const members = rangeIds(ids[0], ids.at(-1)).filter(visibleRow);
    return members.length > ids.length ? members : [];
  }
  function selectRange(expected) {
    const members = rangeBetweenSelected();
    if (
      !members.length || members.length !== expected?.length ||
      members.some((id, i) => id !== expected[i])
    ) return false;
    setSelection(members);
    return true;
  }
  function range(target, additive, fallback) {
    if (!visibleRow(anchor)) anchor = fallback;
    const ids = rangeIds(anchor, target);
    setSelection(additive ? new Set([...selected, ...ids]) : ids);
  }
  function activate(event, id, currentRow = event.currentTarget) {
    const row = visibleRow(id);
    if (
      !row ||
      row !== currentRow ||
      event.defaultPrevented ||
      event.altKey ||
      event.button > 0
    )
      return false;
    const additive = event.metaKey || event.ctrlKey;
    if (event.shiftKey) range(id, additive, id);
    else {
      anchor = id;
      if (additive || mode) {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setSelection(next);
      } else setSelection([id]);
    }
    return !mode && !additive && !event.shiftKey;
  }
  function targetsFor(id) {
    if (!visibleRow(id)) return [];
    if (!selected.has(id)) {
      anchor = id;
      setSelection([id]);
    } else setSelection(selected);
    return [...selected];
  }

  list.addEventListener("keydown", (event) => {
    if (isCompositionKey(event)) return;
    const groupSelect = event.target.closest?.(".group-select");
    if (groupSelect && event.key === "Escape") {
      const fold = groupSelect
        .closest(".group-row")
        .querySelector(".group-toggle");
      clear();
      fold.focus({ preventScroll: true });
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const row = event.target.closest?.("button.session-row[data-thread-id]");
    if (
      !row ||
      event.defaultPrevented ||
      event.altKey ||
      visibleRow(row.dataset.threadId) !== row
    )
      return;
    const paging = event.key === "PageUp" || event.key === "PageDown";
    if (event.key === "Escape" && (selected.size || mode)) clear();
    else if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      event.key.toLowerCase() === "a"
    )
      selectAll();
    else if (
      event.shiftKey &&
      (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) ||
        (paging && !event.ctrlKey && !event.metaKey))
    ) {
      const step = ["ArrowUp", "PageUp", "End"].includes(event.key) ? -1 : 1;
      const position = index.get(row.dataset.threadId).position;
      let start = position + step;
      if (paging) {
        const pane = list.closest("#catalog") ?? document.scrollingElement;
        const toolbar = pane.querySelector("#session-selection-bar");
        start = scrollByPage(
          pane, position, step, (i) => visibleRow(visibleIds[i])?.closest("li"),
          pane.clientHeight - (toolbar?.offsetHeight ?? 0),
        );
      }
      if (event.key === "Home") start = 0;
      if (event.key === "End") start = visibleIds.length - 1;
      let next = row;
      for (let i = start; i >= 0 && i < visibleIds.length; i += step) {
        const candidate = visibleRow(visibleIds[i]);
        if (candidate) {
          next = candidate;
          break;
        }
      }
      range(
        next.dataset.threadId,
        event.metaKey || event.ctrlKey,
        row.dataset.threadId,
      );
      if (event.key === "Home" || event.key === "End")
        focusCatalogBoundary(list, next);
      else next.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });
  return {
    activate,
    targetsFor,
    sync,
    clear,
    selectAll,
    rangeBetweenSelected,
    selectRange,
    restore(ids, explicitMode) {
      const surviving = ids.filter(visibleRow);
      if (!surviving.length) return;
      mode = explicitMode || surviving.length === 1;
      anchor = null;
      setSelection(surviving);
    },
    discard(ids) {
      const keep = [...selected].filter((id) => !ids.has(id));
      if (!keep.length) clear();
      else {
        if (ids.has(anchor)) anchor = null;
        setSelection(keep);
      }
    },
    setMode,
    get selectedIds() {
      return [...selected].filter(visibleRow);
    },
    get visibleOrder() {
      return visibleIds;
    },
    get count() {
      return selected.size;
    },
    get mode() {
      return mode;
    },
  };
}

// Capture on the list so live row replacements don't interrupt a reorder.
export function installPinReorder(list, { enabled, move, step }) {
  const catalog = list.closest(".catalog");
  let drag,
    line,
    source,
    frame = 0,
    suppressClick = false;
  function finish() {
    if (!drag) return;
    const { pointer, active } = drag;
    drag = null;
    if (active) suppressClick = true;
    list.removeAttribute("data-pin-sorting");
    source?.removeAttribute("data-pin-dragging");
    line?.removeAttribute("data-pin-drop");
    source = line = null;
    cancelAnimationFrame(frame);
    frame = 0;
    if (list.hasPointerCapture(pointer)) list.releasePointerCapture(pointer);
  }
  function markTarget() {
    const hit = document
      .elementFromPoint(drag.x, drag.y)
      ?.closest(".session-entry[data-pinned]");
    const target = hit && list.contains(hit) && hit !== source && hit.dataset.pinScope === source?.dataset.pinScope ? hit : null;
    if (line !== target) line?.removeAttribute("data-pin-drop");
    line = target;
    if (line) {
      const box = line.getBoundingClientRect();
      line.dataset.pinDrop =
        drag.y < box.top + box.height / 2 ? "before" : "after";
    }
  }
  function scrollEdge() {
    frame = 0;
    if (!drag?.active) return;
    const box = catalog.getBoundingClientRect();
    if (
      drag.x < box.left ||
      drag.x >= box.right ||
      drag.y < box.top ||
      drag.y >= box.bottom
    )
      return;
    const edge = 40;
    const offset =
      Math.max(0, drag.y - box.bottom + edge) -
      Math.max(0, box.top + edge - drag.y);
    if (offset) {
      const top = catalog.scrollTop;
      catalog.scrollTop += Math.sign(offset) * Math.ceil(Math.abs(offset) / 3);
      if (catalog.scrollTop !== top) {
        markTarget();
        frame = requestAnimationFrame(scrollEdge);
      }
    }
  }
  function sync() {
    if (!drag) return;
    const previous = source;
    source = document.getElementById(`session-entry-${drag.id}`);
    if (
      !enabled() ||
      !source?.matches("[data-pinned]:not([hidden])") ||
      !source.getClientRects().length
    ) {
      finish();
      return;
    }
    if (drag.active) {
      if (previous !== source) previous?.removeAttribute("data-pin-dragging");
      source.setAttribute("data-pin-dragging", "");
      markTarget();
    }
  }
  list.addEventListener("pointerdown", (event) => {
    if (drag) {
      finish();
      return;
    }
    suppressClick = false;
    const handle = event.target.closest(".row-pin[aria-pressed=true]");
    if (!handle || !enabled() || !event.isPrimary || event.button !== 0) return;
    source = handle.closest(".session-entry");
    drag = {
      pointer: event.pointerId,
      touch: event.pointerType === "touch",
      id: source.querySelector(".session-row").dataset.threadId,
      startX: event.clientX,
      startY: event.clientY,
    };
  });
  document.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.active) {
      const dx = Math.abs(drag.x - drag.startX),
        dy = Math.abs(drag.y - drag.startY);
      if (Math.max(dx, dy) < pinDragThreshold) return;
      if (drag.touch && horizontalSwipe(dx, dy)) {
        finish();
        return;
      }
      drag.active = true;
      list.setPointerCapture(drag.pointer);
      list.setAttribute("data-pin-sorting", "");
    }
    sync();
    if (drag && !frame) frame = requestAnimationFrame(scrollEdge);
  });
  document.addEventListener("pointerup", (event) => {
    if (drag?.pointer !== event.pointerId) return;
    const { id, active } = drag;
    if (active) {
      drag.x = event.clientX;
      drag.y = event.clientY;
      sync();
    }
    const target = line?.querySelector(".session-row").dataset.threadId;
    const placement = line?.dataset.pinDrop;
    finish();
    if (active && target) void move(id, target, placement);
  });
  const cancelPointer = (event) => {
    if (drag?.pointer === event.pointerId) finish();
  };
  document.addEventListener("pointercancel", cancelPointer);
  list.addEventListener("lostpointercapture", (event) => {
    if (event.target === list) cancelPointer(event);
  });
  list.addEventListener(
    "contextmenu",
    (event) => {
      if (!drag) return;
      const active = drag.active;
      finish();
      if (active) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  list.addEventListener(
    "click",
    (event) => {
      if (!suppressClick || !(event.detail || event.pointerType)) return;
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );
  list.addEventListener("keydown", (event) => {
    if (
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !enabled()
    )
      return;
    const handle = event.target.closest(".row-pin[aria-pressed=true]");
    if (!handle || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    step(
      handle.closest(".session-entry").querySelector(".session-row").dataset
        .threadId,
      event.key === "ArrowUp",
    );
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drag) {
      event.preventDefault();
      finish();
    }
  });
  window.addEventListener("blur", finish);
  window.addEventListener("pagehide", finish);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) finish();
  });
  return sync;
}

// Touch drags reveal actions on the same session even when a catalog refresh replaces its row.
export function installSessionSwipes(
  list,
  { run, actionsFor, icon, enabled = () => true, account = () => "" },
) {
  let shown,
    drag,
    tap,
    actionDialog,
    pressedControl,
    suppressClick = false;

  const rowFor = (id) =>
    list
      .querySelector(`.session-row[data-thread-id="${CSS.escape(id)}"]`)
      ?.closest(".session-entry");
  const primary = (side) => (side > 0 ? "pin" : "archive");
  const secondary = (side) => (side > 0 ? "copy" : "rename");
  function faceControl(target) {
    const button = target.closest?.("button");
    const face = button?.closest(".session-face");
    if (!face || !list.contains(face)) return;
    const row = face.querySelector(".session-row[data-thread-id]");
    if (!row) return;
    let action;
    if (button === row) action = "open";
    else if (button.matches(".row-more")) action = "menu";
    else if (button.matches(".row-terminal")) action = "terminal";
    else if (button.matches(".row-pin"))
      action = button.getAttribute("aria-pressed") === "true" ? "unpin" : "pin";
    if (action) return `${account()}/${row.dataset.threadId}/${action}`;
  }

  function clear(restoreFocus = false) {
    if (!shown) return;
    const { entry, tray, id } = shown;
    const focused = restoreFocus && tray.contains(document.activeElement);
    shown = null;
    delete entry.dataset.swipeStage;
    delete entry.dataset.swipeArmed;
    entry.style.removeProperty("--swipe-offset");
    entry.style.removeProperty("--swipe-distance");
    tray.remove();
    if (focused)
      rowFor(id)?.querySelector(".session-row").focus({ preventScroll: true });
  }

  function paint(entry, id, offset, live) {
    const width = entry.getBoundingClientRect().width;
    if (!width) {
      clear();
      return;
    }
    const slot = Math.max(44, Math.min(62, Math.floor(width * 0.18)));
    const secondaryAt = Math.max(2 * slot + 6, Math.min(width * 0.4, 200));
    const primaryAt = Math.max(secondaryAt + 40, Math.min(width * 0.65, 320));
    const distance = Math.min(Math.abs(offset), width);
    const side = Math.sign(offset);
    if (!side || (!live && distance < slot / 2)) {
      clear();
      return;
    }
    const actions = actionsFor(id);
    const available = [primary(side), secondary(side)]
      .map((key) => actions.find((action) => action.key === key))
      .filter(Boolean);
    if (!available.length) {
      clear();
      return;
    }
    const intended =
      distance >= primaryAt
        ? primary(side)
        : distance >= secondaryAt
          ? secondary(side)
          : null;
    const armed = available.find((action) => action.key === intended);
    const count = Math.min(available.length, distance >= slot * 1.3 ? 2 : 1);
    const amount = live ? distance : count * slot;
    const buttons = armed ? [armed] : available.slice(0, count);
    if (shown?.entry !== entry) {
      clear();
      const tray = document.createElement("div");
      tray.className = "row-swipe-actions";
      tray.setAttribute("role", "group");
      tray.setAttribute("aria-label", "Session actions");
      entry.append(tray);
      shown = { entry, tray, id };
    }
    const { tray } = shown;
    const signature = JSON.stringify([
      armed?.key,
      ...buttons.map((action) => [action.key, action.label]),
    ]);
    if (signature !== shown.signature) {
      const focused =
        tray.contains(document.activeElement) &&
        document.activeElement.dataset.swipeAction;
      const nodes = buttons.map(({ key, label, icon: symbol }) => {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.swipeAction = key;
        button.setAttribute("aria-label", label);
        if (icon && symbol) button.append(icon(symbol));
        const caption = document.createElement("span");
        caption.textContent = armed
          ? key === "archive"
            ? "Release to review archive"
            : `Release to ${label[0].toLowerCase()}${label.slice(1)}`
          : label;
        button.append(caption);
        return button;
      });
      tray.replaceChildren(...nodes);
      if (focused && !live)
        nodes
          .find((node) => node.dataset.swipeAction === focused)
          ?.focus({ preventScroll: true });
      shown.signature = signature;
    }
    tray.inert = live;
    tray.dataset.side = side > 0 ? "left" : "right";
    entry.dataset.swipeStage = live ? "dragging" : "revealed";
    if (armed) entry.dataset.swipeArmed = armed.key;
    else delete entry.dataset.swipeArmed;
    entry.style.setProperty("--swipe-offset", `${side * amount}px`);
    entry.style.setProperty("--swipe-distance", `${amount}px`);
    Object.assign(shown, { offset: side * amount, armed: armed?.key, live });
  }

  function cancel() {
    if (drag || tap) suppressClick = true;
    drag = tap = null;
    clear(true);
  }
  function perform(id, key) {
    clear(true);
    if (
      !enabled() ||
      !rowFor(id) ||
      !actionsFor(id).some((action) => action.key === key)
    )
      return;
    run(id, key);
    const dialog = document.querySelector("#dialog[open]");
    if (dialog && actionDialog !== dialog) {
      actionDialog = dialog;
      dialog.addEventListener(
        "close",
        () => {
          actionDialog = null;
        },
        { once: true },
      );
    }
  }
  function advance(event) {
    if ((drag || tap) && !enabled()) return cancel();
    if (
      tap?.pointer === event.pointerId &&
      Math.hypot(event.clientX - tap.x, event.clientY - tap.y) >= 10
    ) {
      suppressClick = true;
      tap = null;
    }
    if (!drag || event.pointerId !== drag.pointer) return;
    const dx = event.clientX - drag.x,
      dy = event.clientY - drag.y;
    if (!drag.horizontal) {
      if (
        drag.onPinnedHandle &&
        Math.max(Math.abs(dx), Math.abs(dy)) >= pinDragThreshold &&
        !horizontalSwipe(dx, dy)
      ) {
        drag = null;
        clear();
        return;
      }
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      if (!horizontalSwipe(dx, dy)) {
        suppressClick = true;
        cancel();
        return;
      }
      drag.horizontal = true;
      if (
        list.isConnected &&
        list.hasPointerCapture(event.pointerId) === false
      ) {
        try {
          list.setPointerCapture(event.pointerId);
        } catch {
          /* The pointer may have ended. */
        }
      }
    }
    const entry = rowFor(drag.id);
    const box = entry?.getBoundingClientRect();
    if (
      !box ||
      event.clientY < box.top - 10 ||
      event.clientY > box.bottom + 10 ||
      Math.abs(dy) > Math.max(20, Math.abs(dx) * 0.75)
    ) {
      cancel();
      return;
    }
    drag.lastY = event.clientY;
    paint(entry, drag.id, drag.base + dx, true);
  }

  document.addEventListener(
    "pointerdown",
    (event) => {
      pressedControl = null;
      if (!event.isPrimary) {
        if (event.pointerType === "touch") {
          suppressClick = true;
          cancel();
        }
        return;
      }
      const recoverTap = suppressClick && !shown;
      suppressClick = false;
      if (event.pointerType !== "touch" || event.button !== 0) return;
      pressedControl = faceControl(event.target);
      const face = event.target.closest?.(".session-face");
      const button = event.target.closest?.("button");
      if (!enabled()) {
        cancel();
        suppressClick = false;
        return;
      }
      if (
        button &&
        !button.disabled &&
        ((actionDialog?.open && actionDialog.contains(button)) ||
          (shown && !shown.live && shown.tray.contains(button)))
      ) {
        tap = {
          pointer: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          id: shown?.id,
          key: button.dataset.swipeAction,
          button,
          top: button.getBoundingClientRect().top,
        };
        return;
      }
      if (shown && !shown.entry.contains(face)) {
        clear();
        suppressClick = true;
      }
      if (!face || !list.contains(face)) return;
      const id = face.querySelector(".session-row[data-thread-id]")?.dataset
        .threadId;
      if (id)
        drag = {
          id,
          pointer: event.pointerId,
          onPinnedHandle: button?.matches(".row-pin[aria-pressed=true]"),
          x: event.clientX,
          y: event.clientY,
          base: shown?.id === id ? shown.offset : 0,
          recover: recoverTap ? event.target.closest?.("button") : null,
          top: face.getBoundingClientRect().top,
        };
    },
    true,
  );
  document.addEventListener("pointermove", advance, {
    capture: true,
    passive: true,
  });
  document.addEventListener(
    "pointerup",
    (event) => {
      if (tap?.pointer === event.pointerId) {
        const choice = tap;
        tap = null;
        suppressClick = true;
        const target = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest("button");
        if (
          !target ||
          target.disabled ||
          Math.hypot(event.clientX - choice.x, event.clientY - choice.y) >=
            10 ||
          Math.abs(target.getBoundingClientRect().top - choice.top) >= 2
        )
          return;
        if (
          target === choice.button &&
          actionDialog?.open &&
          actionDialog.contains(target)
        ) {
          // Chrome may omit the native click on a dialog opened by the previous swipe.
          target.click();
        } else if (
          shown &&
          shown.id === choice.id &&
          shown.tray.contains(target) &&
          target.dataset.swipeAction === choice.key
        ) {
          perform(choice.id, choice.key);
        }
        return;
      }
      if (!drag || event.pointerId !== drag.pointer) return;
      if (drag.horizontal) advance(event);
      const finished = drag;
      drag = null;
      if (!finished?.horizontal) {
        if (finished?.base) {
          suppressClick = true;
          clear();
        } else if (finished?.recover) {
          // Mobile browsers can also omit the next tap's click after a handled drag.
          const target = document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest("button");
          const face = target?.closest(".session-face");
          if (
            target === finished.recover &&
            face &&
            Math.abs(face.getBoundingClientRect().top - finished.top) < 2 &&
            Math.hypot(event.clientX - finished.x, event.clientY - finished.y) <
              10
          ) {
            suppressClick = true;
            target.click();
          }
        }
        return;
      }
      suppressClick = true;
      if (!shown || shown.id !== finished.id) return;
      if (shown.armed) perform(finished.id, shown.armed);
      else paint(shown.entry, finished.id, shown.offset, false);
    },
    true,
  );
  document.addEventListener(
    "pointercancel",
    (event) => {
      if (event.pointerId === drag?.pointer || event.pointerId === tap?.pointer)
        cancel();
    },
    true,
  );
  list.addEventListener("contextmenu", cancel, true);
  list.addEventListener("lostpointercapture", (event) => {
    if (event.target === list && event.pointerId === drag?.pointer) cancel();
  });
  document.addEventListener("focusin", (event) => {
    // A replacement row receives focus before the observer restores its tray.
    if (!shown?.entry.isConnected) return;
    if (!shown.entry.contains(event.target) && !drag && !tap) {
      clear();
      return;
    }
    shown.focusedAction = shown.tray.contains(event.target)
      ? event.target.dataset.swipeAction
      : null;
  });
  document.addEventListener(
    "click",
    (event) => {
      const pointerClick = event.detail > 0 || Boolean(event.pointerType);
      const pressed = pressedControl;
      pressedControl = null;
      // A row can disappear before the browser dispatches the touch's click.
      if (
        pressed &&
        pointerClick &&
        event.isTrusted &&
        faceControl(event.target) !== pressed
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (suppressClick && pointerClick && event.isTrusted) {
        suppressClick = false;
      } else if (shown) {
        const button = event.target.closest?.("[data-swipe-action]");
        if (button && shown.tray.contains(button) && !shown.live)
          perform(shown.id, button.dataset.swipeAction);
        else {
          clear();
          if (!pointerClick) return;
        }
      } else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && (shown || drag)) {
      cancel();
      event.preventDefault();
    }
  });
  window.addEventListener("blur", cancel);
  window.addEventListener("pagehide", cancel);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
  window.addEventListener("resize", cancel);
  new MutationObserver(() => {
    if (!shown) return;
    const entry = rowFor(shown.id);
    const box = entry?.getBoundingClientRect();
    if (
      !box ||
      (drag?.horizontal &&
        (drag.lastY < box.top - 10 || drag.lastY > box.bottom + 10))
    ) {
      cancel();
      return;
    }
    const restore = entry !== shown.entry && shown.focusedAction;
    paint(entry, shown.id, shown.offset, shown.live);
    if (restore)
      shown?.tray
        .querySelector(`[data-swipe-action="${CSS.escape(restore)}"]`)
        ?.focus({ preventScroll: true });
  }).observe(list, { childList: true });
}
