import { installDialogMenu } from "./navigation.js";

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
        if (current()) void navigate(folder.path, parents[index + 1]?.path ?? null);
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

  function render(visible = pageSize, focusIndex) {
    const data = visit?.data;
    if (!data) return;
    const query = filter.value.normalize("NFC").toLocaleLowerCase();
    const matches = data.directories.filter(folder => folder.name.normalize("NFC").toLocaleLowerCase().includes(query));
    const rows = document.createDocumentFragment();
    for (const folder of matches.slice(0, visible)) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "host-directory-row";
      const label = document.createElement("bdi");
      label.dir = "auto";
      label.textContent = displayPath(folder.name, folder.path);
      row.append(icon("folder"), label, icon("chevron"));
      activate(row, () => navigate(folder.path, data.path), () => visit?.data === data && row.isConnected && folder);
      rows.append(row);
    }
    if (matches.length > visible) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "secondary";
      more.textContent = "Show more folders";
      more.onclick = () => render(visible + pageSize, visible);
      rows.append(more);
    }
    folders.replaceChildren(rows);
    message(matches.length ? "" : query ? "No matching folders." : "No subdirectories.");
    if (focusIndex !== undefined) folders.children[focusIndex]?.focus();
  }

  async function navigate(path, parentPath = null, select = false) {
    const owner = visit;
    if (!owner || !owner.current()) { close(false); return; }
    clearParents();
    owner.request?.abort();
    const request = new AbortController();
    owner.request = request;
    owner.data = null;
    owner.path = path;
    retry.hidden = true;
    owner.parentPath = parentPath;
    up.disabled = !parentPath;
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
      render();
      if (dialog.contains(document.activeElement) || document.activeElement === document.body) {
        const target = matchMedia("(pointer: coarse)").matches ? folders.firstElementChild || use : filter;
        target.focus({ preventScroll: true });
      }
    } catch (error) {
      if (visit !== owner || request.signal.aborted) return;
      if (!owner.current()) { close(false); return; }
      message(error.message || "Could not list this directory.");
      retry.hidden = false;
    }
  }

  up.onclick = () => { if (visit?.parentPath) void navigate(visit.parentPath); };
  launch.onclick = () => { if (visit) void navigate(null); };
  retry.onclick = () => { if (visit) void navigate(visit.path, visit.parentPath); };
  activate(use, () => { if (visit?.data) void navigate(visit.data.path, visit.data.parent, true); }, () => visit?.data);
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
      visit = { opener, parent, choose, current };
      dialog.showModal();
      void navigate(path);
    },
  };
}
