const $ = (id) => document.getElementById(id);
const changeKinds = {
  add: "Add",
  delete: "Delete",
  update: "Update",
  rename: "Rename",
  binary: "Binary change",
  mode: "Mode change",
};
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
// Inserting only missing or moved nodes preserves keyboard focus and patch scrolling.
function order(parent, children) {
  let current = parent.firstElementChild;
  for (const child of children) {
    if (current === child) current = current.nextElementSibling;
    else parent.insertBefore(child, current);
  }
  while (current) {
    const next = current.nextElementSibling;
    current.remove();
    current = next;
  }
}

export function installDiffPanel({
  getState,
  getDiff,
  resolveDiffFile,
  diffBlock,
  loadOlder,
  onClose,
  onSelect,
}) {
  const panel = $("diff-panel"),
    list = $("diff-files"),
    all = $("diff-all");
  const details = $("diff-details"),
    content = $("diff-changes"),
    empty = $("diff-empty");
  const progress = $("diff-progress"),
    problem = $("diff-problem");
  let threadId,
    reference = null,
    turnId = null,
    opener,
    job,
    failure = "",
    pendingJump;
  let lastTurns, lastCwd, diff, lastSelection;
  const buttons = new Map(),
    groups = new Map();

  function select(path, turn = null) {
    show(path, turn);
    onSelect?.(path, turn);
  }
  list.onclick = (event) => {
    const target = event.target.closest("button[data-path]");
    if (target) select(target.dataset.path);
  };
  all.onclick = () => select(null);
  $("diff-close").onclick = () => dismiss(true);
  panel.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss(true);
  });
  $("diff-retry").onclick = () => {
    failure = "";
    sync();
  };

  function dismiss(notify) {
    if (!panel.open) return;
    job = null;
    threadId = null;
    panel.close();
    list.replaceChildren();
    content.replaceChildren();
    buttons.clear();
    groups.clear();
    lastTurns = diff = undefined;
    if (opener?.isConnected && opener.getClientRects().length)
      opener.focus({ preventScroll: true });
    else if ($("show-diff").getClientRects().length)
      $("show-diff").focus({ preventScroll: true });
    opener = null;
    if (notify) onClose?.();
  }

  function show(path = null, turn = null) {
    const state = getState();
    if (!state?.selectedId) return;
    if (panel.open && threadId !== state.selectedId) dismiss(false);
    const changed = !panel.open || path !== reference || turn !== turnId;
    if (!panel.open) {
      threadId = state.selectedId;
      opener = document.activeElement;
      lastSelection = undefined;
      failure = "";
      panel.showModal();
    }
    reference = path;
    turnId = turn;
    if (changed) {
      lastSelection = undefined;
      pendingJump = Boolean(turn);
      details.scrollTop = 0;
    }
    sync();
  }

  async function readHistory(request) {
    try {
      while (
        job === request &&
        getState().selectedId === threadId &&
        getState().connection === "connected" &&
        getState().hasOlderTurns
      ) {
        await loadOlder();
        if (job === request) sync();
      }
    } catch (error) {
      if (job === request)
        failure = error?.message || "Could not load earlier changes.";
    } finally {
      if (job === request) {
        job = null;
        sync();
      }
    }
  }

  function fileList(files, selected) {
    const wanted = new Set();
    const nodes = files.map(({ path }) => {
      wanted.add(path);
      if (!buttons.has(path)) {
        const li = element("li");
        const button = element("button", "", path);
        button.type = "button";
        button.dataset.path = path;
        button.title = path;
        button.dir = "auto";
        li.append(button);
        buttons.set(path, li);
      }
      const li = buttons.get(path);
      li.firstChild.setAttribute("aria-pressed", String(selected === path));
      return li;
    });
    for (const path of buttons.keys())
      if (!wanted.has(path)) buttons.delete(path);
    order(list, nodes);
  }

  function changeGroup(path, patches, ordinals) {
    let group = groups.get(path);
    if (!group) {
      const node = element("section", "diff-file");
      const title = element("h3", "", path ?? "Other recorded changes");
      title.dir = "auto";
      const changes = element("div", "diff-edits");
      node.append(title, changes);
      group = { node, changes, cards: new Map() };
      groups.set(path, group);
    }
    const cards = new Map(),
      occurrences = new Map();
    for (const patch of patches) {
      const index = occurrences.get(patch.turnId) ?? 0;
      occurrences.set(patch.turnId, index + 1);
      const key = `${patch.turnId}/${index}`;
      let card = group.cards.get(key);
      if (!card) {
        const node = element("section", "diff-edit");
        node.dataset.turnId = patch.turnId;
        const header = element("div", "diff-edit-heading");
        const kind = element("span", "diff-kind");
        const ordinal = element("span", "diff-turn");
        header.append(kind, ordinal);
        node.append(header);
        card = { node, kind, ordinal };
      }
      card.kind.dataset.kind = patch.kind || "other";
      setText(card.kind, changeKinds[patch.kind] || "Change");
      const ordinal = ordinals.get(patch.turnId);
      setText(card.ordinal, ordinal ? `Turn ${ordinal}` : "Turn");
      card.ordinal.title = patch.turnId;
      if (card.text !== patch.text) {
        const scroll = card.block?.scrollLeft || 0;
        const focused = card.block && document.activeElement === card.block;
        card.block?.remove();
        card.text = patch.text;
        card.block = patch.text ? diffBlock(patch.text) : null;
        if (card.block) {
          card.block.tabIndex = 0;
          card.block.setAttribute("role", "region");
          card.node.append(card.block);
          card.block.scrollLeft = scroll;
          if (focused) card.block.focus({ preventScroll: true });
        }
      }
      card.block?.setAttribute(
        "aria-label",
        `Diff${path ? ` for ${path}` : ""} in turn ${ordinal ?? patch.turnId}`,
      );
      cards.set(key, card);
    }
    group.cards = cards;
    order(
      group.changes,
      Array.from(cards.values(), (card) => card.node),
    );
    return group.node;
  }

  function sync() {
    if (!panel.open) return;
    const state = getState();
    if (state?.selectedId !== threadId) return dismiss(false);
    const cwd = state.thread?.cwd;
    const changed = !diff || lastTurns !== state.turns || lastCwd !== cwd;
    if (changed) {
      diff = getDiff(state);
      lastTurns = state.turns;
      lastCwd = cwd;
    }
    const { files, other } = diff;
    if (changed || lastSelection !== reference) {
      const selected =
        reference === null
          ? null
          : (turnId &&
              resolveDiffFile?.(files, reference, cwd, true, turnId)) ||
            files.find((file) => file.path === reference) ||
            resolveDiffFile?.(files, reference, cwd, false, turnId);
      lastSelection = reference;
      all.setAttribute("aria-pressed", String(reference === null));
      fileList(files, selected?.path);
      const ordinals = new Map(state.turns.map((turn, i) => [turn.id, i + 1]));
      const visible = reference === null ? files : selected ? [selected] : [];
      const nodes = visible.map((file) =>
        changeGroup(file.path, file.patches, ordinals),
      );
      if (reference === null && other.length)
        nodes.push(changeGroup(null, other, ordinals));
      order(content, nodes);
      const missing = reference !== null && !selected;
      $("diff-missing-file").hidden = !missing;
      if (missing) setText($("diff-missing-file"), reference);
      setText(
        empty,
        missing
          ? "No recorded diff for this file."
          : "No file changes recorded in this session.",
      );
      setText(
        $("diff-count"),
        `${files.length} ${files.length === 1 ? "file" : "files"}`,
      );
      for (const path of groups.keys())
        if (path !== null && !buttons.has(path)) groups.delete(path);
    }
    const remaining = state.loadingThread || state.hasOlderTurns;
    const offline = state.connection !== "connected";
    const loading = remaining && !failure && !offline;
    const message =
      failure ||
      (remaining && offline ? "Reconnect to load earlier changes." : "");
    empty.hidden =
      content.childElementCount > 0 || Boolean(remaining || failure);
    progress.hidden = !loading;
    if (loading) setText(progress, "Loading recorded changes…");
    problem.hidden = !message;
    setText($("diff-error"), message);
    $("diff-retry").hidden = !failure || offline;
    if (pendingJump) {
      const target = Array.from(
        content.querySelectorAll("[data-turn-id]"),
      ).find((node) => node.dataset.turnId === turnId);
      if (target) {
        details.scrollTop +=
          target.getBoundingClientRect().top -
          details.getBoundingClientRect().top;
        pendingJump = false;
      }
    }
    if (!job && loading && !state.loadingThread) {
      job = {};
      void readHistory(job);
    }
  }
  return { show, sync, close: () => dismiss(false) };
}
