import { installDialogMenu, isCompositionKey, revealListItem, scrollByPage } from "./navigation.js";

const pageSize = 100;
const folderSearchText = value => value.normalize("NFC").toLocaleLowerCase();

export function folderFilterChoice(matches, text) {
  if (!text || !matches.length) return null;
  if (matches.length === 1) return { index: 0, open: true };
  const query = folderSearchText(text);
  let exact = -1, shared = false;
  for (const [index, folder] of matches.entries()) {
    if (folder.name === text) return { index, open: true };
    if (folderSearchText(folder.name) === query) {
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

export function folderRange(count, first = 0, visible = pageSize, previousIndex = -1) {
  first = Math.min(first, Math.max(0, count - visible));
  if (previousIndex >= 0 && (previousIndex < first || previousIndex >= first + visible)) {
    if (first === 0) visible = Math.ceil((previousIndex + 1) / pageSize) * pageSize;
    else first = Math.min(Math.floor(previousIndex / pageSize) * pageSize, Math.max(0, count - visible));
  }
  return { first, visible, end: Math.min(first + visible, count) };
}

// Each visit belongs to one working-directory field in its original dialog.
export function installDirectoryPicker({ list, displayPath, activate, icon }) {
  const byId = id => document.getElementById("host-directory-" + id);
  const dialog = byId("dialog"), address = byId("path"), up = byId("up"), launch = byId("launch");
  const filter = byId("filter"), folders = byId("folders"), status = byId("status"), use = byId("use");
  const retry = byId("retry");
  const paging = byId("paging"), rangeText = byId("range"), rows = folders.getElementsByClassName("host-directory-row");
  const parentButton = byId("parents"), parentMenu = byId("parents-menu");
  let visit, pressedFilter;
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

  function close(restore = true) {
    if (!visit) return;
    const { opener, parent } = visit;
    clearParents();
    visit.request?.abort();
    visit = undefined;
    pressedFilter = undefined;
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

  function openFolder(folder) {
    const owner = visit, listing = owner?.listing;
    if (!listing) return;
    owner.positions.set(listing.data.path, {
      child: folder.path, parent: listing.data.parent, filter: filter.value,
      first: listing.first, visible: listing.visible, scrollTop: folders.scrollTop,
    });
    void navigate(folder.path, { parent: listing.data.path });
  }

  function render({ first = 0, visible = pageSize, focusIndex, returning } = {}) {
    const owner = visit, data = owner?.data;
    if (!data) return;
    const query = folderSearchText(filter.value);
    const cached = owner.listing;
    const matches = cached?.data === data && cached.query === query ? cached.matches :
      data.directories.filter(folder => folderSearchText(folder.name).includes(query));
    const previousIndex = returning ? matches.findIndex(folder => folder.path === returning.child) : -1;
    const range = folderRange(matches.length, first, visible, previousIndex);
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
    for (let index = range.first; index < range.end; index++) {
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
      activate(row, () => { if (current()) openFolder(folder); }, current);
      fragment.append(row);
    }
    if (range.end < matches.length) batchButton(false);
    folders.replaceChildren(fragment);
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

  async function navigate(path, { parent, select = false, fromChild } = {}) {
    const owner = visit;
    if (!owner || !owner.current()) { close(false); return; }
    clearParents();
    owner.request?.abort();
    const request = new AbortController();
    owner.request = request;
    owner.data = null;
    owner.listing = null;
    owner.path = path;
    retry.hidden = true;
    owner.fromChild = fromChild;
    // An ancestor reached through a different child starts a fresh listing.
    const saved = fromChild && owner.positions.get(path);
    const previous = saved && saved.child === fromChild ? saved : null;
    owner.parentPath = parent ?? previous?.parent ?? null;
    up.disabled = !owner.parentPath;
    use.disabled = filter.disabled = true;
    if (!select) filter.value = "";
    showPath(path);
    folders.replaceChildren();
    paging.hidden = true;
    folders.scrollTop = 0;
    message(select ? "Checking directory…" : "Loading folders…");
    try {
      const result = await list(path, request.signal);
      if (visit !== owner || request.signal.aborted) return;
      if (!owner.current()) { close(false); return; }
      if (typeof result?.path !== "string" || !result.path ||
          (result.parent !== null && typeof result.parent !== "string") ||
          !Array.isArray(result.directories) ||
          !result.directories.every(folder => typeof folder?.name === "string" && typeof folder.path === "string"))
        throw new Error("The session host returned an invalid directory listing.");
      if (select) {
        close(false);
        owner.choose(result.path);
        return;
      }
      owner.data = result;
      owner.parentPath = result.parent;
      showPath(result.path);
      up.disabled = !result.parent;
      parentButton.disabled = !result.parent || typeof result.root !== "string" ||
        !result.root || !result.parent.startsWith(result.root);
      use.disabled = filter.disabled = false;
      const returning = result.path === path ? previous : null;
      if (returning) filter.value = returning.filter;
      const previousRow = render({ first: returning?.first, visible: returning?.visible, returning });
      if (previousRow) {
        previousRow.dataset.returned = "";
        previousRow.setAttribute("aria-description", "Previously opened folder");
      }
      if (returning && !previousRow) message("The folder you left is no longer listed.");
      if (dialog.contains(document.activeElement) || document.activeElement === document.body) {
        const initial = !returning && matchMedia("(pointer: coarse)").matches ? folders.firstElementChild || use : filter;
        (previousRow || initial).focus({ preventScroll: true });
        if (previousRow) revealListItem(folders, previousRow);
      }
    } catch (error) {
      if (visit !== owner || request.signal.aborted) return;
      if (!owner.current()) { close(false); return; }
      message(error.message || "Could not list this directory.");
      retry.hidden = false;
    }
  }

  up.onclick = () => { if (visit?.parentPath) void navigate(visit.parentPath, { fromChild: visit.data?.path ?? visit.path }); };
  launch.onclick = () => { if (visit) void navigate(null); };
  retry.onclick = () => { if (visit) void navigate(visit.path, { parent: visit.parentPath, fromChild: visit.fromChild }); };
  activate(use, () => { if (visit?.data) void navigate(visit.data.path, { parent: visit.data.parent, select: true }); }, () => visit?.data);
  activate(byId("cancel"), () => close(), () => visit);
  for (const [id, last] of [["first", false], ["last", true]]) {
    activate(byId(id), () => boundary(last), () => !paging.hidden && visit?.listing);
  }
  filter.oninput = () => { render(); folders.scrollTop = 0; };
  const plainKey = event => !event.defaultPrevented && !isCompositionKey(event) &&
    !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
  filter.onblur = () => { pressedFilter = undefined; };
  filter.addEventListener("keyup", event => {
    if (event.key !== "Enter") return;
    const pressed = pressedFilter;
    pressedFilter = undefined;
    if (!pressed || !plainKey(event) || visit?.listing !== pressed.listing ||
        filter.value !== pressed.text || !visit.current()) return;
    event.preventDefault();
    const choice = folderFilterChoice(pressed.listing.matches, pressed.text);
    if (!choice) return;
    const folder = pressed.listing.matches[choice.index];
    revealFolder(choice.index);
    if (choice.open) openFolder(folder);
    else message("Choose a matching folder to open.");
  });
  dialog.addEventListener("keydown", event => {
    if (!plainKey(event)) return;
    if (event.target === filter && event.key === "Enter" && filter.value && visit?.listing) {
      event.preventDefault();
      if (!event.repeat) {
        if (visit.listing.query !== folderSearchText(filter.value)) render();
        pressedFilter = { listing: visit.listing, text: filter.value };
      }
      return;
    }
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
      visit = { opener, parent, choose, current, positions: new Map() };
      dialog.showModal();
      void navigate(path);
    },
  };
}
