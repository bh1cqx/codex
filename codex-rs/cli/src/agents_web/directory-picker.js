import { installDialogMenu, revealListItem } from "./navigation.js";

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

// Each visit belongs to one working-directory field in its original dialog.
export function installDirectoryPicker({ list, displayPath, activate, icon }) {
  const byId = id => document.getElementById("host-directory-" + id);
  const dialog = byId("dialog"), address = byId("path"), up = byId("up"), launch = byId("launch");
  const filter = byId("filter"), folders = byId("folders"), status = byId("status"), use = byId("use");
  const retry = byId("retry");
  const pageSize = 100;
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

  function close(restore = true) {
    if (!visit) return;
    const { opener, parent } = visit;
    clearParents();
    visit.request?.abort();
    visit = undefined;
    if (dialog.open) dialog.close();
    folders.replaceChildren();
    address.textContent = filter.value = "";
    message("");
    if (restore && parent.open && opener.isConnected) opener.focus({ preventScroll: true });
  }

  function render({ visible = pageSize, focusIndex, returning } = {}) {
    const owner = visit, data = owner?.data;
    if (!data) return;
    const query = filter.value.normalize("NFC").toLocaleLowerCase();
    const matches = data.directories.filter(folder => folder.name.normalize("NFC").toLocaleLowerCase().includes(query));
    const previousIndex = returning ? matches.findIndex(folder => folder.path === returning.child) : -1;
    if (previousIndex >= visible) visible = Math.ceil((previousIndex + 1) / pageSize) * pageSize;
    const rows = document.createDocumentFragment();
    for (const folder of matches.slice(0, visible)) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "host-directory-row";
      const label = document.createElement("bdi");
      label.dir = "auto";
      label.textContent = displayPath(folder.name, folder.path);
      row.append(icon("folder"), label, icon("chevron"));
      const current = () => visit === owner && owner.data === data && row.isConnected && folder;
      activate(row, () => {
        if (!current()) return;
        owner.positions.set(data.path, {
          child: folder.path, parent: data.parent, filter: filter.value, visible, scrollTop: folders.scrollTop,
        });
        void navigate(folder.path, { parent: data.path });
      }, current);
      rows.append(row);
    }
    if (matches.length > visible) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "secondary";
      more.textContent = "Show more folders";
      more.onclick = () => {
        if (visit === owner && owner.data === data && more.isConnected)
          render({ visible: visible + pageSize, focusIndex: visible });
      };
      rows.append(more);
    }
    folders.replaceChildren(rows);
    message(matches.length ? "" : query ? "No matching folders." : "No subdirectories.");
    if (returning) folders.scrollTop = returning.scrollTop;
    if (focusIndex !== undefined) folders.children[focusIndex]?.focus();
    return previousIndex < 0 ? null : folders.children[previousIndex];
  }

  async function navigate(path, { parent, select = false, fromChild } = {}) {
    const owner = visit;
    if (!owner || !owner.current()) { close(false); return; }
    clearParents();
    owner.request?.abort();
    const request = new AbortController();
    owner.request = request;
    owner.data = null;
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
      const previousRow = render({ visible: returning?.visible, returning });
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
  filter.oninput = () => render();
  dialog.addEventListener("keydown", event => {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const row = event.target;
    if (row === filter && event.key === "ArrowDown" && folders.firstElementChild) {
      event.preventDefault();
      folders.firstElementChild.focus();
    } else if (row.parentElement === folders) {
      event.preventDefault();
      const target = event.key === "Home" ? folders.firstElementChild : event.key === "End" ? folders.lastElementChild
        : event.key === "ArrowUp" ? row.previousElementSibling || filter : row.nextElementSibling;
      target?.focus();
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
