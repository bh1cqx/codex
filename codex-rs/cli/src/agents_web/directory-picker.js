import { foldPathText, installDialogMenu, isCompositionKey, revealListItem, scrollByPage } from "./navigation.js";

const pageSize = 100;
const plainKey = event => !event.defaultPrevented && !isCompositionKey(event) &&
  !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;

function onTextEnter(field, current, act) {
  let pressed;
  field.addEventListener("keydown", event => {
    if (event.key !== "Enter" || !plainKey(event)) return;
    const owner = current();
    if (!owner) return;
    event.preventDefault();
    if (!event.repeat) pressed = { owner, text: field.value };
  });
  for (const type of ["input", "blur"]) field.addEventListener(type, () => { pressed = undefined; });
  field.addEventListener("keyup", event => {
    if (event.key !== "Enter") return;
    const start = pressed;
    pressed = undefined;
    if (!start || !plainKey(event) || field.value !== start.text || current() !== start.owner) return;
    event.preventDefault();
    act(start.owner, start.text);
  });
}

export function hostFolderPath(text, base, root) {
  if (!text || text.includes("\0")) return null;
  const windowsRoot = path => path?.match(/^(?:[a-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i)?.[0];
  const windowsBase = root === "/" ? null : windowsRoot(root || base);
  if (!windowsBase) {
    if (text.startsWith("/") || (!base && !root && windowsRoot(text))) return text;
    return base ? base + (base.endsWith("/") ? "" : "/") + text : null;
  }
  if (windowsRoot(text)) return text;
  if (/^[a-z]:|^[\\/]{2}/i.test(text)) return null;
  const rooted = /^[\\/]/.test(text), parent = rooted ? windowsBase : base || windowsBase;
  return parent + (/[\\/]$/.test(parent) ? "" : "\\") + (rooted ? text.slice(1) : text);
}

const foldedFolderNames = new WeakMap();

function foldedFolderName(folder) {
  let name = foldedFolderNames.get(folder);
  if (name === undefined) {
    name = foldPathText(folder.name);
    foldedFolderNames.set(folder, name);
  }
  return name;
}

export function matchingFolders(data, query, previous) {
  if (!query) return data.directories;
  let folders = data.directories;
  if (previous?.data === data) {
    if (previous.query === query) return previous.matches;
    if (query.includes(previous.query)) folders = previous.matches;
  }
  return folders.filter(folder => foldedFolderName(folder).includes(query));
}

export function folderFilterChoice(matches, text) {
  if (!text || !matches.length) return null;
  if (matches.length === 1) return { index: 0, open: true };
  const query = foldPathText(text);
  let exact = -1, shared = false;
  for (const [index, folder] of matches.entries()) {
    if (folder.name === text) return { index, open: true };
    if (foldedFolderName(folder) === query) {
      if (exact < 0) exact = index;
      else shared = true;
    }
  }
  return { index: Math.max(0, exact), open: exact >= 0 && !shared };
}

// The session host supplies the normalized parent and its filesystem root. A
// backslash is a valid folder-name character under a POSIX root.
export function parentFolders(parent, root) {
  if (!root || !parent || !parent.startsWith(root)) return [];
  const folders = [];
  for (let path = parent; path !== root;) {
    const slash = path.lastIndexOf("/");
    const boundary = root === "/" ? slash : Math.max(slash, path.lastIndexOf("\\"));
    if (boundary < 0) return [];
    folders.push({ path, name: path.slice(boundary + 1) });
    path = boundary <= root.length ? root : path.slice(0, boundary);
  }
  folders.push({ path: root, name: root });
  return folders;
}

export function folderRange(count, first = 0, visible = pageSize, previousIndex = -1, preserveWindowSize = false) {
  first = Math.min(first, Math.max(0, count - visible));
  if (previousIndex >= 0 && (previousIndex < first || previousIndex >= first + visible)) {
    if (first === 0 && !preserveWindowSize) visible = Math.ceil((previousIndex + 1) / pageSize) * pageSize;
    else first = Math.min(Math.floor(previousIndex / pageSize) * pageSize, Math.max(0, count - visible));
  }
  return { first, visible, end: Math.min(first + visible, count) };
}

// Each visit belongs to one working-directory field in its original dialog.
export function installDirectoryPicker({ list, displayPath, activate, icon }) {
  const byId = id => document.getElementById("host-directory-" + id);
  const dialog = byId("dialog"), address = byId("path"), up = byId("up"), launch = byId("launch");
  const filter = byId("filter"), folders = byId("folders"), status = byId("status"), use = byId("use");
  const retry = byId("retry"), findParent = byId("existing-parent");
  const paging = byId("paging"), rangeText = byId("range"), rows = folders.getElementsByClassName("host-directory-row");
  const goTo = byId("go-to"), pathDialog = byId("go-dialog"), pathField = byId("go-path");
  const back = byId("back"), forward = byId("forward");
  const pathGo = byId("go-open"), pathStatus = byId("go-status"), pathBase = byId("go-base");
  const parentButton = byId("parents"), parentMenu = byId("parents-menu");
  let visit;
  const closeParents = installDialogMenu(parentButton, parentMenu, {
    activate, owner: () => visit?.data, first: parentChoices,
  });

  function parentChoices() {
    const data = visit?.data;
    if (!data) return null;
    const parents = parentFolders(data.parent, data.root);
    const choices = document.createDocumentFragment();
    for (const [index, folder] of parents.entries()) {
      const button = document.createElement("button");
      button.type = "button";
      button.tabIndex = -1;
      button.setAttribute("role", "menuitem");
      const label = document.createElement("bdi");
      label.dir = "auto";
      label.textContent = displayPath(folder.name, folder.path);
      button.append(label);
      if (folder.path !== folder.name) {
        const full = document.createElement("small");
        const path = document.createElement("bdi");
        path.dir = "auto";
        path.textContent = displayPath(folder.path);
        full.append(path);
        button.append(" ", full);
      }
      const current = () => visit?.data === data && !parentMenu.hidden && button.isConnected && folder;
      activate(button, () => {
        if (current()) void navigate(folder.path, {
          parent: parents[index + 1]?.path, fromChild: index ? parents[index - 1].path : data.path,
        });
      }, current);
      choices.append(button);
    }
    parentMenu.replaceChildren(choices);
    return parentMenu.firstElementChild;
  }

  function clearParents() {
    closeParents();
    parentButton.disabled = true;
    parentMenu.replaceChildren();
  }

  function message(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function showPath(path) {
    address.textContent = path ? displayPath(path) : "Launch directory";
    address.scrollTop = address.scrollHeight;
  }

  function pathMessage(text, invalid = false) {
    pathStatus.textContent = text;
    pathStatus.hidden = !text;
    if (invalid) pathField.setAttribute("aria-invalid", "true");
    else pathField.removeAttribute("aria-invalid");
  }

  function closePath(restore = true) {
    const edit = visit?.pathEdit;
    if (!edit) return;
    visit.pathEdit = null;
    edit.request?.abort();
    if (pathDialog.open) pathDialog.close();
    pathField.value = pathBase.textContent = "";
    pathMessage("");
    if (restore && dialog.open) {
      const opener = edit.opener;
      const target = opener && dialog.contains(opener) && !opener.disabled && !opener.closest("[hidden], [inert]") ? opener : goTo;
      target.focus({ preventScroll: true });
    }
  }

  function editPath(opener = goTo) {
    const owner = visit;
    if (!owner?.current() || goTo.disabled || owner.pathEdit || !dialog.open) return;
    closeParents();
    const base = owner.data?.path ?? owner.path;
    pathField.value = base || "";
    // A relative path keeps the exact host base if the textarea normalizes a carriage return.
    if (base && pathField.value !== base) pathField.value = ".";
    owner.pathEdit = { base, root: owner.data?.root, opener, token: {} };
    pathBase.textContent = base ? "Relative to " + displayPath(base) : "Enter an absolute folder path.";
    pathGo.disabled = !pathField.value;
    pathMessage("");
    pathDialog.showModal();
    pathField.focus();
    pathField.select();
  }

  function pathEdited() {
    const edit = visit?.pathEdit;
    if (!edit) return;
    edit.token = {};
    edit.request?.abort();
    edit.request = null;
    pathGo.disabled = !pathField.value;
    pathMessage("");
  }

  async function checkPath() {
    const owner = visit, edit = owner?.pathEdit;
    if (!edit || edit.request) return;
    if (!owner.current()) { close(false); return; }
    const submitted = pathField.value;
    const path = hostFolderPath(submitted, edit.base, edit.root);
    if (!path) { pathMessage(submitted ? "Enter a complete folder path." : "Enter a folder path.", true); return; }
    const request = edit.request = new AbortController();
    const current = () => {
      if (visit !== owner || owner.pathEdit !== edit || edit.request !== request) return false;
      if (pathField.value === submitted) return true;
      pathEdited();
      return false;
    };
    pathGo.disabled = true;
    pathMessage("Checking folder…");
    try {
      const result = await readDirectory(path, request.signal);
      if (!current()) return;
      if (!owner.current()) { close(false); return; }
      const position = result.path === owner.data?.path ? {
        first: owner.listing.first, visible: owner.listing.visible, filter: filter.value, scrollTop: folders.scrollTop,
      } : null;
      closePath(false);
      void navigate(result.path, { confirmed: result, position });
    } catch (error) {
      if (!current()) return;
      if (!owner.current()) { close(false); return; }
      edit.request = null;
      pathGo.disabled = false;
      pathMessage(error.message || "Could not open this folder.", true);
      pathField.focus({ preventScroll: true });
    }
  }

  function close(restore = true) {
    if (!visit) return;
    const { opener, parent } = visit;
    closePath(false);
    clearParents();
    visit.request?.abort();
    visit = undefined;
    if (dialog.open) dialog.close();
    folders.replaceChildren();
    paging.hidden = true;
    address.textContent = filter.value = "";
    message("");
    if (restore && parent.open && opener.isConnected) opener.focus({ preventScroll: true });
  }

  function folderAt(index) {
    return rows[index - visit.listing.first];
  }

  function focusFolder(index) {
    const row = folderAt(index);
    if (!row) return;
    row.dataset.pageTarget = "";
    row.focus({ preventScroll: true });
    revealListItem(folders, row);
  }

  function revealFolder(index) {
    if (!folderAt(index)) render({ first: Math.floor(index / pageSize) * pageSize });
    focusFolder(index);
  }

  function boundary(last) {
    const count = visit?.listing?.matches.length;
    if (count) revealFolder(last ? count - 1 : 0);
  }

  function openFolder(folder, row) {
    const owner = visit, listing = owner?.listing;
    if (!listing) return;
    if (row) listing.focusedRow = row;
    owner.positions.set(listing.data.path, {
      child: folder.path, parent: listing.data.parent, filter: filter.value,
      first: listing.first, visible: listing.visible, scrollTop: folders.scrollTop,
    });
    void navigate(folder.path, { parent: listing.data.path });
  }

  function historyTarget(step) {
    if (!visit || visit.pathEdit) return;
    // Back can recover the last confirmed folder while a new location is loading or unavailable.
    if (visit.unlistedLocation) return step < 0 ? visit.history[visit.historyIndex] : undefined;
    return visit.history[visit.historyIndex + step];
  }

  function updateHistoryButtons() {
    back.disabled = !historyTarget(-1);
    forward.disabled = !historyTarget(1);
  }

  function revisit(step) {
    const entry = historyTarget(step);
    if (entry) void navigate(entry.path, { historyIndex: visit.history.indexOf(entry) });
  }

  function rowInView(row) {
    const bounds = row.getBoundingClientRect();
    const top = folders.getBoundingClientRect().top + folders.clientTop;
    return bounds.bottom > top && bounds.top < top + folders.clientHeight;
  }

  function saveHistoryPosition(owner) {
    const listing = owner.listing, entry = owner.history[owner.historyIndex];
    if (!listing || entry?.path !== listing.data.path) return;
    const row = listing.focusedRow;
    Object.assign(entry, { filter: filter.value, first: listing.first, visible: listing.visible,
      scrollTop: folders.scrollTop, child: row && rowInView(row) ? listing.matches[row.folderIndex].path : null });
  }

  function appendFolderRows(fragment, owner, start, end) {
    const { data, matches } = owner.listing;
    for (let index = start; index < end; index++) {
      const folder = matches[index];
      const row = document.createElement("button");
      row.type = "button";
      row.className = "host-directory-row";
      row.folderIndex = index;
      const label = document.createElement("bdi");
      label.dir = "auto";
      label.textContent = displayPath(folder.name, folder.path);
      row.append(icon("folder"), label, icon("chevron"));
      const current = () => visit === owner && owner.data === data && row.isConnected && folder;
      activate(row, () => { if (current()) openFolder(folder, row); }, current);
      fragment.append(row);
    }
  }

  function render({ first = 0, visible = pageSize, focusIndex, returning, preserveWindowSize } = {}) {
    const owner = visit, data = owner?.data;
    if (!data) return;
    const query = foldPathText(filter.value);
    const previous = owner.listing;
    const matches = matchingFolders(data, query, previous);
    const previousIndex = returning?.child ? matches.findIndex(folder => folder.path === returning.child) : -1;
    const range = folderRange(matches.length, first, visible, previousIndex, preserveWindowSize);
    const listing = owner.listing = { ...range, data, query, matches };
    const fragment = document.createDocumentFragment();
    function batchButton(earlier) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = earlier ? "Show earlier folders" : "Show more folders";
      activate(button, () => {
        const start = earlier ? Math.max(0, range.first - pageSize) : range.first;
        render({ first: start, visible: range.visible + (earlier ? range.first - start : pageSize),
          focusIndex: earlier ? range.first - 1 : range.end });
      }, () => visit === owner && owner.listing === listing && button.isConnected && listing);
      fragment.append(button);
    }
    if (range.first) batchButton(true);
    let suffixStart = range.first;
    if (previous?.matches === matches && previous.first < range.end && range.first < previous.end) {
      const firstKept = Math.max(range.first, previous.first);
      suffixStart = Math.min(range.end, previous.end);
      // Drop the old paging buttons and rows outside the shared range.
      while (folders.firstElementChild.folderIndex !== firstKept) folders.firstElementChild.remove();
      while (folders.lastElementChild.folderIndex !== suffixStart - 1) folders.lastElementChild.remove();
      appendFolderRows(fragment, owner, range.first, firstKept);
      folders.prepend(fragment);
    } else folders.replaceChildren();
    appendFolderRows(fragment, owner, suffixStart, range.end);
    if (range.end < matches.length) batchButton(false);
    folders.append(fragment);
    paging.hidden = matches.length <= pageSize;
    rangeText.textContent = paging.hidden ? "" : `${range.first + 1}–${range.end} of ${matches.length} folders`;
    message(matches.length ? "" : query ? "No matching folders." : "No subdirectories.");
    if (returning) folders.scrollTop = returning.scrollTop;
    if (focusIndex !== undefined) focusFolder(focusIndex);
    return previousIndex < 0 ? null : folderAt(previousIndex);
  }

  function moveFolder(index, step, page) {
    let listing = visit.listing;
    const height = folders.clientHeight;
    const top = folderAt(index).getBoundingClientRect().top;
    // Measure real row heights on both sides of a batch boundary, including wrapped names.
    while (step < 0 ? listing.first > 0 : listing.end < listing.matches.length) {
      const edge = step < 0 ? listing.first : listing.end - 1;
      const distance = Math.abs(folderAt(edge).getBoundingClientRect().top - folderAt(index).getBoundingClientRect().top);
      if (page ? distance >= height : index !== edge) break;
      const first = step < 0 ? Math.max(0, listing.first - pageSize) : Math.max(listing.first, index - pageSize + 1);
      const end = step > 0 ? Math.min(listing.matches.length, listing.end + pageSize) : Math.min(listing.end, index + pageSize);
      render({ first, visible: end - first });
      folders.scrollTop += folderAt(index).getBoundingClientRect().top - top;
      listing = visit.listing;
    }
    const target = page ? scrollByPage(folders, index, step, folderAt) : index + step;
    if (target < 0) filter.focus(); else focusFolder(target);
  }

  async function readDirectory(path, signal, nearestParent = false) {
    const result = await list(path, signal, nearestParent);
    if (typeof result?.path !== "string" || !result.path ||
        (result.parent !== null && typeof result.parent !== "string") ||
        !Array.isArray(result.directories) ||
        !result.directories.every(folder => typeof folder?.name === "string" && typeof folder.path === "string"))
      throw new Error("The session host returned an invalid directory listing.");
    return result;
  }

  async function navigate(path, { parent, select = false, fromChild, confirmed, position, historyIndex, nearestParent = false } = {}) {
    const owner = visit;
    if (!owner || !owner.current()) { close(false); return; }
    closePath(false);
    clearParents();
    saveHistoryPosition(owner);
    if (historyIndex !== undefined) {
      owner.historyIndex = historyIndex;
      position = owner.history[historyIndex];
      parent = position.parent;
    }
    owner.unlistedLocation = historyIndex === undefined && path !== owner.history[owner.historyIndex]?.path;
    updateHistoryButtons();
    owner.request?.abort();
    const request = new AbortController();
    owner.request = request;
    owner.data = null;
    owner.listing = null;
    owner.path = path;
    owner.nearestParent = nearestParent;
    retry.hidden = findParent.hidden = true;
    owner.fromChild = fromChild;
    // An ancestor reached through a different child starts a fresh listing.
    const saved = fromChild && owner.positions.get(path);
    const previous = saved && saved.child === fromChild ? saved : null;
    owner.parentPath = parent ?? previous?.parent ?? null;
    up.disabled = !owner.parentPath;
    goTo.disabled = use.disabled = filter.disabled = true;
    if (!select) filter.value = "";
    showPath(path);
    folders.replaceChildren();
    paging.hidden = true;
    folders.scrollTop = 0;
    message(nearestParent ? "Looking for an available parent folder…" :
      select ? "Checking directory…" : "Loading folders…");
    // Removing the focused row or disabling a history button can move focus to the document.
    if (document.activeElement === document.body || document.activeElement?.disabled || document.activeElement?.hidden) {
      byId("title").focus({ preventScroll: true });
    }
    try {
      const result = confirmed || await readDirectory(path, request.signal, nearestParent);
      if (visit !== owner || request.signal.aborted) return;
      if (!owner.current()) { close(false); return; }
      if (select) {
        close(false);
        owner.choose(result.path);
        return;
      }
      owner.data = result;
      owner.parentPath = result.parent;
      let entry = owner.history[owner.historyIndex];
      if (!entry || (historyIndex === undefined && entry.path !== result.path)) {
        entry = {};
        owner.history.splice(owner.historyIndex + 1, Infinity, entry);
        owner.historyIndex++;
      }
      entry.path = result.path;
      entry.parent = result.parent;
      owner.unlistedLocation = false;
      updateHistoryButtons();
      showPath(result.path);
      up.disabled = !result.parent;
      parentButton.disabled = !result.parent || typeof result.root !== "string" ||
        !result.root || !result.parent.startsWith(result.root);
      goTo.disabled = use.disabled = filter.disabled = false;
      const savedPosition = position?.filter !== undefined ? position : null;
      const returning = result.path === path ? previous ?? savedPosition : null;
      if (returning) filter.value = returning.filter;
      const previousRow = render({ first: returning?.first, visible: returning?.visible, returning,
        preserveWindowSize: historyIndex !== undefined });
      if (previousRow) {
        previousRow.dataset.returned = "";
        previousRow.setAttribute("aria-description", historyIndex === undefined ? "Previously opened folder" : "Previously focused folder");
      }
      if (returning?.child && !previousRow) message("The folder you left is no longer listed.");
      if (dialog.contains(document.activeElement) || document.activeElement === document.body) {
        const initial = !returning && matchMedia("(pointer: coarse)").matches ? folders.firstElementChild || use : filter;
        const historyControl = back.disabled ? forward : back;
        const defaultControl = position ? goTo : initial;
        const fallback = historyIndex !== undefined && !historyControl.disabled ? historyControl : defaultControl;
        (previousRow || fallback).focus({ preventScroll: true });
        if (previousRow && (historyIndex === undefined || !rowInView(previousRow))) revealListItem(folders, previousRow);
      }
    } catch (error) {
      if (visit !== owner || request.signal.aborted) return;
      if (!owner.current()) { close(false); return; }
      message(error.message || "Could not list this directory.");
      goTo.disabled = false;
      retry.hidden = false;
      findParent.hidden = error.canBrowseParent !== true;
      if (document.activeElement === byId("title")) retry.focus({ preventScroll: true });
    }
  }

  up.onclick = () => { if (visit?.parentPath) void navigate(visit.parentPath, { fromChild: visit.data?.path ?? visit.path }); };
  launch.onclick = () => { if (visit) void navigate(null); };
  activate(findParent, () => {
    if (visit && !findParent.hidden) void navigate(visit.path, { nearestParent: true });
  }, () => !findParent.hidden && visit?.request);
  retry.onclick = () => {
    if (!visit) return;
    if (visit.nearestParent) {
      void navigate(visit.path, { nearestParent: true });
      return;
    }
    const entry = visit.history[visit.historyIndex];
    if (!visit.unlistedLocation && entry?.path === visit.path) void navigate(entry.path, { historyIndex: visit.historyIndex });
    else void navigate(visit.path, { parent: visit.parentPath, fromChild: visit.fromChild });
  };
  activate(back, () => revisit(-1), () => historyTarget(-1));
  activate(forward, () => revisit(1), () => historyTarget(1));
  activate(use, () => { if (visit?.data) void navigate(visit.data.path, { parent: visit.data.parent, select: true }); }, () => visit?.data);
  activate(byId("cancel"), () => close(), () => visit);
  activate(goTo, editPath, () => !goTo.disabled && visit?.request);
  activate(pathGo, checkPath, () => !pathGo.disabled && visit?.pathEdit?.token);
  activate(byId("go-cancel"), () => closePath(), () => visit?.pathEdit);
  pathField.oninput = pathEdited;
  onTextEnter(pathField, () => visit?.pathEdit, checkPath);
  pathDialog.oncancel = event => { event.preventDefault(); closePath(); };
  pathDialog.onclose = () => { if (!pathDialog.open) closePath(); };
  for (const [id, last] of [["first", false], ["last", true]]) {
    activate(byId(id), () => boundary(last), () => !paging.hidden && visit?.listing);
  }
  filter.oninput = () => { render(); folders.scrollTop = 0; };
  folders.addEventListener("focusin", event => {
    if (visit?.listing && event.target.folderIndex !== undefined) visit.listing.focusedRow = event.target;
  });
  onTextEnter(filter, () => {
    if (!filter.value || !visit?.listing || !visit.current()) return null;
    if (visit.listing.query !== foldPathText(filter.value)) render();
    return visit.listing;
  }, (listing, text) => {
    const choice = folderFilterChoice(listing.matches, text);
    if (!choice) return;
    const folder = listing.matches[choice.index];
    revealFolder(choice.index);
    if (choice.open) openFolder(folder);
    else message("Choose a matching folder to open.");
  });
  dialog.addEventListener("keydown", event => {
    if (!event.defaultPrevented && !isCompositionKey(event) && event.altKey && !event.shiftKey &&
        !event.ctrlKey && !event.metaKey && !visit?.pathEdit && parentMenu.hidden &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      if (!event.repeat) revisit(event.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (!event.defaultPrevented && !isCompositionKey(event) && !event.altKey && event.shiftKey &&
        event.ctrlKey !== event.metaKey && event.key.toLowerCase() === "g" && !goTo.disabled) {
      event.preventDefault();
      if (!event.repeat) editPath(document.activeElement);
      return;
    }
    if (!plainKey(event)) return;
    if (!visit?.listing?.matches.length || !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) return;
    const row = event.target;
    if (row === filter && event.key === "ArrowDown") {
      event.preventDefault();
      boundary(false);
    } else if (row.parentElement === folders) {
      event.preventDefault();
      if (event.key === "Home" || event.key === "End") {
        boundary(event.key === "End");
        return;
      }
      const step = event.key.endsWith("Up") ? -1 : 1, page = event.key.startsWith("Page");
      if (row.folderIndex !== undefined) moveFolder(row.folderIndex, step, page);
      else {
        const leading = row === folders.firstElementChild;
        const index = leading ? visit.listing.first : visit.listing.end - 1;
        if (page || leading === (step < 0)) moveFolder(index, step, page);
        else focusFolder(index);
      }
    }
  });
  dialog.oncancel = event => { event.preventDefault(); if (!closeParents(true)) close(); };
  dialog.onclose = () => { if (!dialog.open) close(); };
  return {
    close,
    open(opener, path, choose, current) {
      if (visit || !current()) return;
      const parent = opener.closest("dialog");
      if (!parent?.open) return;
      visit = { opener, parent, choose, current, positions: new Map(), history: [], historyIndex: -1 };
      dialog.showModal();
      void navigate(path);
    },
  };
}
