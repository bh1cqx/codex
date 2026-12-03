import { parsePatch, renderPatch, patchExcerpt } from "./diff-patch.js";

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
function stats(node, counts) {
  node.hidden = !counts;
  if (!counts) return;
  if (!node.childElementCount)
    node.append(element("span", "diff-plus"), element("span", "diff-minus"));
  setText(node.firstElementChild, `+${counts.added}`);
  setText(node.lastElementChild, `−${counts.removed}`);
  node.toggleAttribute("data-partial", counts.partial);
  node.title = `${counts.added} additions, ${counts.removed} deletions in recorded patches${counts.partial ? ". Some changes have no line counts." : ""}`;
}
// A state-preserving move keeps a live patch focused and horizontally scrolled.
function order(parent, children) {
  let current = parent.firstElementChild;
  for (const child of children) {
    if (current === child) current = current.nextElementSibling;
    else if (child.parentElement !== parent)
      parent.insertBefore(child, current);
    else if (parent.moveBefore) parent.moveBefore(child, current);
    else {
      const focus = document.activeElement;
      const restoreFocus = child.contains(focus);
      const pane = restoreFocus && parent.closest("#diff-details");
      const position = pane && focus.getBoundingClientRect();
      const viewport = pane && pane.getBoundingClientRect();
      const patches = Array.from(
        child.querySelectorAll(".diff-patch"),
        (pre) => [pre, pre.scrollLeft],
      );
      parent.insertBefore(child, current);
      if (restoreFocus) focus.focus({ preventScroll: true });
      for (const [pre, offset] of patches) pre.scrollLeft = offset;
      if (
        pane &&
        position.top < viewport.bottom &&
        position.bottom > viewport.top
      )
        pane.scrollTop += focus.getBoundingClientRect().top - position.top;
    }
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
  savePreferences,
  loadOlder,
  onClose,
  onPopOut,
  onSelect,
  onAsk,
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
    turnScope = null,
    opener,
    job,
    failure = "",
    pendingJump;
  let lastTurns, lastCwd, diff, lastSelection;
  const buttons = new Map(),
    groups = new Map();
  const reviewScopes = new Map();
  const layout = $("diff-layout"),
    wrap = $("diff-wrap"),
    filter = $("diff-filter");
  const wide = matchMedia("(min-width: 900px)");
  let filesByPath = new Map(),
    folded = new Set(),
    viewed = new Set();
  let reviewThread,
    reviewScope = null,
    openSelected = false,
    hunkNodes = [],
    hunkIndex = -1,
    lastScroll,
    saving = false;
  const blocks = new WeakMap();
  const ask = $("diff-ask"),
    extend = $("diff-extend"),
    lineStatus = $("diff-line-status");
  let picked,
    extending = false,
    asking = false;

  function clearPick(message = "Select lines in one patch.") {
    if (selectionFrame) cancelAnimationFrame(selectionFrame);
    selectionFrame = 0;
    for (const row of picked?.rows ?? [])
      row.removeAttribute("data-line-selected");
    picked = null;
    extending = false;
    extend.hidden = true;
    extend.setAttribute("aria-pressed", "false");
    ask.disabled = true;
    setText(lineStatus, message);
  }
  function currentPick() {
    return (
      picked &&
      panel.open &&
      threadId === getState()?.selectedId &&
      content.contains(picked.block) &&
      !picked.block.closest("[hidden]") &&
      blocks.has(picked.block)
    );
  }
  function pick(block, rows, anchor, last, raw = null) {
    const info = blocks.get(block);
    if (!info || block.closest("[hidden]")) return clearPick();
    clearPick();
    if (getState().thread?.canAcceptDirectInput === false)
      return clearPick("This session is read-only.");
    const selection =
      raw === null
        ? patchExcerpt(info.patch, rows)
        : { excerpt: raw, oldLines: null, newLines: null };
    if (!selection.excerpt) return;
    picked = { block, rows, anchor, last, selection };
    for (const row of rows) row.setAttribute("data-line-selected", "");
    const coords = [
      selection.oldLines && `Old ${selection.oldLines}`,
      selection.newLines && `new ${selection.newLines}`,
    ].filter(Boolean);
    setText(
      lineStatus,
      [info.path || "Unattributed patch", ...coords].join(" · "),
    );
    ask.disabled = asking || !onAsk;
    extend.hidden = !rows.length;
  }
  function pickLine(row, range) {
    if (!row) return;
    const block = row.closest("pre.diff-patch");
    const anchor = range && picked?.block === block ? picked.anchor : row;
    if (!anchor || anchor === row) return pick(block, [row], row, row);
    const lines = Array.from(block.querySelectorAll(".diff-code"));
    const from = lines.indexOf(anchor),
      to = lines.indexOf(row);
    pick(
      block,
      lines.slice(Math.min(from, to), Math.max(from, to) + 1),
      anchor,
      row,
    );
  }
  function elementAt(node) {
    return node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  }
  function pickText() {
    const selected = document.getSelection();
    if (!panel.open || !selected?.rangeCount || selected.isCollapsed) return;
    const range = selected.getRangeAt(0);
    const start = elementAt(range.startContainer),
      end = elementAt(range.endContainer);
    if (!content.contains(start) && !content.contains(end)) return;
    const block = start?.closest("pre.diff-patch");
    if (
      selected.rangeCount !== 1 ||
      !block ||
      !block.contains(end) ||
      !blocks.has(block)
    )
      return clearPick("Select lines within one patch.");
    if (block.dataset.layout === "raw")
      return pick(block, [], null, null, range.toString());
    const line = document.createRange();
    const rows = [...block.querySelectorAll(".diff-code")].filter((row) => {
      if (!range.intersectsNode(row)) return false;
      line.selectNodeContents(row.firstElementChild);
      return (
        range.compareBoundaryPoints(Range.START_TO_END, line) > 0 &&
        range.compareBoundaryPoints(Range.END_TO_START, line) < 0
      );
    });
    if (rows.length) pick(block, rows, rows[0], rows.at(-1));
    else clearPick();
  }
  let selectionFrame = 0;
  document.addEventListener("selectionchange", () => {
    if (panel.open && !selectionFrame)
      selectionFrame = requestAnimationFrame(() => {
        selectionFrame = 0;
        pickText();
      });
  });
  content.addEventListener("click", (event) => {
    if (event.button || !document.getSelection()?.isCollapsed) return;
    const row = event.target.closest(".diff-code");
    if (row) pickLine(row, extending || event.shiftKey);
    else if (blocks.has(event.target) && event.target.dataset.layout === "raw")
      clearPick("Select text in this patch to quote it.");
  });
  content.addEventListener("keydown", (event) => {
    const block = event.target.closest("pre.diff-patch");
    if (
      !block ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !["ArrowUp", "ArrowDown", "Enter"].includes(event.key)
    )
      return;
    if (block.dataset.layout === "raw") return;
    const rows = [...block.querySelectorAll(".diff-code")];
    const here =
      (picked?.block === block && picked.last) ||
      event.target.closest(".diff-code");
    if (here && event.key === "Enter" && !ask.disabled) {
      event.preventDefault();
      ask.click();
      return;
    }
    const index = here
      ? rows.indexOf(here) + (event.key === "ArrowUp" ? -1 : 1)
      : 0;
    const row = rows[Math.min(rows.length - 1, Math.max(0, index))];
    if (!row) return;
    event.preventDefault();
    pickLine(row, extending || event.shiftKey);
    row.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  extend.onclick = () => {
    if (!currentPick()) return clearPick();
    document.getSelection()?.removeAllRanges();
    extending = !extending;
    extend.setAttribute("aria-pressed", String(extending));
    if (extending) setText(lineStatus, "Select the last line of the range.");
    else pick(picked.block, picked.rows, picked.anchor, picked.last);
  };
  ask.onclick = async () => {
    if (asking || !currentPick()) return;
    const current = picked,
      owner = threadId;
    const { path, oldPath, newPath, turnId } = blocks.get(current.block);
    asking = true;
    ask.disabled = true;
    try {
      await onAsk({
        threadId: owner,
        turnId,
        path,
        oldPath,
        newPath,
        ...current.selection,
      });
    } catch (error) {
      if (threadId === owner && panel.open)
        setText(
          lineStatus,
          error.message || "Could not add the selection to the draft.",
        );
    } finally {
      asking = false;
      ask.disabled = !currentPick() || !onAsk;
    }
  };
  wide.addEventListener("change", sync);
  async function saveDisplay(patch) {
    if (saving) return;
    saving = true;
    layout.disabled = wrap.disabled = true;
    const error = $("diff-display-error");
    error.hidden = true;
    try {
      await savePreferences(patch);
    } catch (err) {
      setText(error, err.message || "Could not save diff settings.");
      error.hidden = false;
    } finally {
      saving = false;
      sync();
    }
  }
  layout.onchange = () => saveDisplay({ diffLayout: layout.value });
  wrap.onchange = () => saveDisplay({ diffWrap: wrap.checked });
  filter.oninput = filterFiles;
  function jump(node) {
    const heading = node.closest(".diff-file")?.firstElementChild;
    details.scrollTop +=
      node.getBoundingClientRect().top -
      details.getBoundingClientRect().top -
      (heading?.offsetHeight ?? 0);
  }
  function moveHunk(direction) {
    if (!hunkNodes.length) return;
    if (lastScroll !== details.scrollTop) {
      const first = hunkNodes.findIndex(
        (node) =>
          node.getBoundingClientRect().top >=
          details.getBoundingClientRect().top,
      );
      hunkIndex =
        first < 0 ? hunkNodes.length : first - (direction > 0 ? 1 : 0);
    }
    hunkIndex = (hunkIndex + direction + hunkNodes.length) % hunkNodes.length;
    const target = hunkNodes[hunkIndex];
    jump(target);
    target.focus({ preventScroll: true });
    lastScroll = details.scrollTop;
  }
  $("diff-prev-hunk").onclick = () => moveHunk(-1);
  $("diff-next-hunk").onclick = () => moveHunk(1);
  panel.addEventListener("keydown", (event) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.isComposing ||
      event.target.closest(
        "input, textarea, select, [contenteditable=true], [role=menu]",
      )
    )
      return;
    const key = event.key.toLowerCase();
    if (!hunkNodes.length || (key !== "n" && key !== "p")) return;
    event.preventDefault();
    moveHunk(key === "n" ? 1 : -1);
  });

  function select(path, turn = turnScope ? turnId : null, scope = turnScope) {
    if (path !== null) {
      folded.delete(path);
      lastSelection = undefined;
    }
    lastScroll = undefined;
    show(path, turn, scope);
    onSelect?.(path, turn, scope);
  }
  list.onclick = (event) => {
    const target = event.target.closest("button[data-path]");
    if (target) select(target.dataset.path);
  };
  all.onclick = () => select(null, null, null);
  $("diff-this-turn").onclick = () => select(null, turnId, "turn");
  $("diff-popout").onclick = () => onPopOut(reference, turnId, turnScope);
  $("diff-close").onclick = onClose;
  panel.addEventListener("cancel", (event) => {
    event.preventDefault();
    onClose();
  });
  $("diff-retry").onclick = () => {
    failure = "";
    sync();
  };

  function close() {
    if (!panel.open) return;
    clearPick();
    job = null;
    threadId = null;
    panel.close();
    list.replaceChildren();
    content.replaceChildren();
    buttons.clear();
    groups.clear();
    for (const path of filesByPath.keys())
      if (!viewed.has(path)) filesByPath.delete(path);
    hunkNodes = [];
    filter.value = "";
    $("diff-display-error").hidden = true;
    lastTurns = diff = undefined;
    if (opener?.isConnected && opener.getClientRects().length)
      opener.focus({ preventScroll: true });
    else if ($("show-diff").getClientRects().length)
      $("show-diff").focus({ preventScroll: true });
    opener = null;
  }

  function show(path = null, turn = null, scope = null) {
    const state = getState();
    if (!state?.selectedId) return;
    if (panel.open && threadId !== state.selectedId) close();
    scope = scope === "turn" && turn ? "turn" : null;
    const changed =
      !panel.open ||
      path !== reference ||
      turn !== turnId ||
      scope !== turnScope;
    const scopedTurn = scope ? turn : null;
    if (reviewThread !== state.selectedId || reviewScope !== scopedTurn) {
      if (reviewThread === state.selectedId) {
        for (const path of filesByPath.keys())
          if (!viewed.has(path)) filesByPath.delete(path);
        reviewScopes.set(reviewScope, { filesByPath, folded, viewed });
      } else reviewScopes.clear();
      ({ filesByPath, folded, viewed } = reviewScopes.get(scopedTurn) ?? {
        filesByPath: new Map(),
        folded: new Set(),
        viewed: new Set(),
      });
      groups.clear();
      reviewThread = state.selectedId;
      reviewScope = scopedTurn;
      lastTurns = diff = undefined;
      job = null;
      failure = "";
    }
    if (!panel.open) {
      threadId = state.selectedId;
      opener = document.activeElement;
      lastSelection = undefined;
      failure = "";
      panel.showModal();
    }
    reference = path;
    turnId = turn;
    turnScope = scope;
    if (changed) {
      clearPick();
      lastSelection = undefined;
      pendingJump = Boolean(turn && !scope);
      openSelected = path !== null;
      hunkIndex = -1;
      lastScroll = undefined;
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
        (!turnScope || !getState().turns.some((turn) => turn.id === turnId)) &&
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

  // Reuse parsed patches on notification-only updates and compare exactly what was reviewed.
  function collect(path, patches) {
    const before = filesByPath.get(path);
    let unchanged = before?.models.length === patches.length;
    let added = 0,
      removed = 0,
      countable = false,
      partial = false;
    const models = patches.map((patch, i) => {
      const old = before?.models[i];
      const same =
        old &&
        old.turnId === patch.turnId &&
        old.kind === patch.kind &&
        old.oldPath === patch.oldPath &&
        old.newPath === patch.newPath &&
        old.patch.text === patch.text;
      if (!same) unchanged = false;
      const model = same
        ? old
        : {
            turnId: patch.turnId,
            kind: patch.kind,
            oldPath: patch.oldPath,
            newPath: patch.newPath,
            patch: parsePatch(patch.text, patch.kind),
          };
      if (model.patch.added != null) {
        countable = true;
        added += model.patch.added;
        removed += model.patch.removed;
      } else partial = true;
      return model;
    });
    if (unchanged) return before;
    const file = {
      models,
      counts: countable ? { added, removed, partial } : null,
    };
    filesByPath.set(path, file);
    if (viewed.delete(path)) folded.delete(path);
    return file;
  }

  function filterFiles() {
    const query = filter.value.trim().toLowerCase();
    let matches = 0;
    for (const [path, li] of buttons) {
      li.hidden = !path.toLowerCase().includes(query);
      if (!li.hidden) matches++;
    }
    $("diff-filter-empty").hidden = !query || matches > 0;
  }
  function fileList(files, selected) {
    const wanted = new Set();
    const nodes = files.map(({ path }) => {
      wanted.add(path);
      if (!buttons.has(path)) {
        const li = element("li");
        const button = element("button");
        button.type = "button";
        button.dataset.path = path;
        button.title = path;
        button.setAttribute("aria-label", path);
        const label = element("bdi", "diff-path", path);
        button.append(label, element("span", "diff-stats"));
        li.append(button);
        buttons.set(path, li);
      }
      const li = buttons.get(path);
      const button = li.firstElementChild;
      button.setAttribute("aria-pressed", String(selected === path));
      button.toggleAttribute("data-viewed", viewed.has(path));
      stats(button.lastElementChild, filesByPath.get(path).counts);
      button.setAttribute(
        "aria-description",
        [
          viewed.has(path) ? "Viewed" : "",
          filesByPath.get(path).counts && button.lastElementChild.title,
        ]
          .filter(Boolean)
          .join(". "),
      );
      return li;
    });
    for (const path of buttons.keys())
      if (!wanted.has(path)) buttons.delete(path);
    order(list, nodes);
    filterFiles();
  }

  function redraw() {
    lastSelection = undefined;
    sync();
  }
  function changeGroup(path, file, ordinals, display) {
    let group = groups.get(path);
    if (!group) {
      const node = element("section", "diff-file");
      const header = element("header", "diff-file-heading");
      const title = element("h3");
      const toggle = element("button", "diff-file-toggle");
      toggle.type = "button";
      if (path) toggle.title = path;
      toggle.append(element("bdi", "", path ?? "Other recorded changes"));
      title.append(toggle);
      const stat = element("span", "diff-stats");
      header.append(title, stat);
      let check;
      if (path != null) {
        const label = element("label", "diff-viewed-label");
        check = element("input", "diff-viewed");
        check.type = "checkbox";
        check.setAttribute("aria-label", `Mark ${path} as viewed`);
        label.append(check, "Viewed");
        header.append(label);
        check.onchange = () => {
          if (check.checked) {
            viewed.add(path);
            folded.add(path);
          } else {
            viewed.delete(path);
            folded.delete(path);
          }
          redraw();
        };
      }
      const changes = element("div", "diff-edits");
      changes.id = `diff-edits-${crypto.randomUUID()}`;
      toggle.setAttribute("aria-controls", changes.id);
      toggle.onclick = () => {
        if (!folded.delete(path)) folded.add(path);
        redraw();
      };
      node.append(header, changes);
      group = { node, changes, cards: new Map(), toggle, check, stat };
      groups.set(path, group);
    }
    group.toggle.setAttribute("aria-expanded", String(!folded.has(path)));
    group.changes.hidden = folded.has(path);
    if (group.check) group.check.checked = viewed.has(path);
    stats(group.stat, file.counts);
    if (group.changes.hidden) return group.node;
    const cards = new Map(),
      occurrences = new Map();
    for (const { turnId, kind, patch, oldPath, newPath } of file.models) {
      const index = occurrences.get(turnId) ?? 0;
      occurrences.set(turnId, index + 1);
      const key = `${turnId}/${index}`;
      let card = group.cards.get(key);
      if (!card) {
        const node = element("section", "diff-edit");
        node.dataset.turnId = turnId;
        const header = element("div", "diff-edit-heading");
        const kind = element("span", "diff-kind");
        const ordinal = element("span", "diff-turn");
        header.append(kind, ordinal);
        node.append(header);
        card = { node, kind, ordinal };
      }
      card.kind.dataset.kind = kind || "other";
      setText(card.kind, changeKinds[kind] || "Change");
      const ordinal = ordinals.get(turnId);
      setText(card.ordinal, ordinal ? `Turn ${ordinal}` : "Turn");
      card.ordinal.title = turnId;
      if (card.patch !== patch || card.display !== display) {
        const scroll = card.block?.scrollLeft || 0;
        const focused = card.block?.contains(document.activeElement);
        card.block?.remove();
        card.patch = patch;
        card.display = display;
        card.block = patch.text ? renderPatch(patch, display) : null;
        if (card.block) {
          blocks.set(card.block, {
            patch,
            turnId,
            path: newPath ?? oldPath ?? path,
            oldPath: oldPath ?? null,
            newPath: newPath ?? null,
          });
          card.block.setAttribute("aria-describedby", "diff-line-keys");
          card.node.append(card.block);
          card.block.scrollLeft = scroll;
          if (focused) card.block.focus({ preventScroll: true });
        }
      }
      card.block?.setAttribute(
        "aria-label",
        `Diff${path ? ` for ${path}` : ""} in turn ${ordinal ?? turnId}${card.block?.dataset.layout === "split" ? ", before on the left and after on the right" : ""}`,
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
    if (state?.selectedId !== threadId) return close();
    const cwd = state.thread?.cwd;
    const prefs = state.preferences;
    const mode = prefs?.diffLayout ?? "auto";
    const display =
      mode === "auto" ? (wide.matches ? "split" : "unified") : mode;
    const layoutChanged = panel.dataset.layout !== display;
    panel.dataset.layout = display;
    panel.toggleAttribute("data-wrap", Boolean(prefs?.diffWrap));
    layout.disabled = wrap.disabled =
      saving ||
      !prefs ||
      Boolean(state.preferencesError) ||
      state.connection !== "connected";
    if (!saving) {
      layout.value = mode;
      wrap.checked = Boolean(prefs?.diffWrap);
    }
    const changed = !diff || lastTurns !== state.turns || lastCwd !== cwd;
    if (changed) {
      diff = getDiff(state, turnScope ? turnId : null);
      lastTurns = state.turns;
      lastCwd = cwd;
    }
    const { files, other } = diff;
    if (changed) {
      const present = new Set(files.map((file) => file.path));
      let added = 0,
        removed = 0,
        countable = false,
        partial = false;
      for (const file of [
        ...files,
        ...(other.length ? [{ path: null, patches: other }] : []),
      ]) {
        const record = collect(file.path, file.patches);
        if (record.counts) {
          added += record.counts.added;
          removed += record.counts.removed;
          countable = true;
          partial ||= record.counts.partial;
        } else partial = true;
      }
      if (other.length) present.add(null);
      for (const path of new Set([...filesByPath.keys(), ...folded]))
        if (!present.has(path)) {
          filesByPath.delete(path);
          folded.delete(path);
          viewed.delete(path);
          groups.delete(path);
        }
      stats(
        $("diff-total-stats"),
        countable ? { added, removed, partial } : null,
      );
    }
    if (changed || layoutChanged || lastSelection !== reference) {
      const selected =
        reference === null
          ? null
          : (turnId &&
              resolveDiffFile?.(files, reference, cwd, true, turnId)) ||
            files.find((file) => file.path === reference) ||
            resolveDiffFile?.(files, reference, cwd, false, turnId);
      lastSelection = reference;
      if (openSelected && selected) {
        folded.delete(selected.path);
        openSelected = false;
      }
      all.setAttribute(
        "aria-pressed",
        String(reference === null && !turnScope),
      );
      $("diff-this-turn").hidden = !turnScope;
      $("diff-this-turn").setAttribute(
        "aria-pressed",
        String(reference === null && Boolean(turnScope)),
      );
      if (turnScope) {
        const n = state.turns.findIndex((turn) => turn.id === turnId);
        setText(
          $("diff-this-turn"),
          n >= 0 ? `Turn ${n + 1} changes` : "This turn",
        );
      }
      fileList(files, selected?.path);
      const ordinals = new Map(state.turns.map((turn, i) => [turn.id, i + 1]));
      const visible = reference === null ? files : selected ? [selected] : [];
      const nodes = visible.map((file) =>
        changeGroup(file.path, filesByPath.get(file.path), ordinals, display),
      );
      if (reference === null && other.length)
        nodes.push(changeGroup(null, filesByPath.get(null), ordinals, display));
      order(content, nodes);
      const previousHunk = hunkNodes[hunkIndex];
      hunkNodes = [
        ...content.querySelectorAll(
          ".diff-edits:not([hidden]) .diff-hunk-start",
        ),
      ];
      hunkIndex = hunkNodes.indexOf(previousHunk);
      if (hunkIndex < 0) lastScroll = undefined;
      $("diff-prev-hunk").disabled = $("diff-next-hunk").disabled =
        !hunkNodes.length;
      const review = $("diff-review-progress");
      review.hidden = !files.length;
      setText(review, `${viewed.size}/${files.length} viewed`);
      const missing = reference !== null && !selected;
      $("diff-missing-file").hidden = !missing;
      if (missing) setText($("diff-missing-file"), reference);
      setText(
        empty,
        missing
          ? "No recorded diff for this file."
          : turnScope
            ? "No file changes recorded for this turn."
            : "No file changes recorded in this session.",
      );
      setText(
        $("diff-count"),
        `${files.length} ${files.length === 1 ? "file" : "files"}`,
      );
    }
    const remaining =
      state.loadingThread ||
      (state.hasOlderTurns &&
        (!turnScope || !state.turns.some((turn) => turn.id === turnId)));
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
        jump(target);
        pendingJump = false;
      }
    }
    if (!job && loading && !state.loadingThread) {
      job = {};
      void readHistory(job);
    }
    if (picked && !currentPick()) clearPick();
  }
  return { show, sync, close };
}
