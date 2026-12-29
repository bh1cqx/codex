import {
  parsePatch,
  readPickLink,
  renderPatch,
  patchExcerpt,
  patchSourceRange,
} from "./patch-view.js";
import { continuedItemOutput } from "./daemon.js";
import { resolveLocalLink, worktreeComparisons, worktreeDiff } from "./diff.js";
import { previewEncodingLabel, previewLineHash, previewSourceRange, updatedTextOffset } from "./file-content.js";
import {
  compileLiteralSearch,
  downloadTextFile,
  foldPathText,
  isCompositionKey,
  relatedSearchQueries,
} from "./navigation.js";
import { installFindSelection, installViewerDisplay, revealViewerRange } from "./viewer-display.js";

const $ = (id) => document.getElementById(id);
const RENDERED_PATCH_LINES = 4000;
const SEARCHABLE_WORKTREE_COUNT = 8;
const missingPick = "These selected lines could not be verified in the recorded patch.";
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

// Split layout interleaves old and new rows. Keep the exact indices in patch order.
function patchRowMask(rows) {
  const indices = rows.map((row) => Number(row.dataset.patchLine));
  const bytes = new Uint8Array((Math.max(...indices) >> 3) + 1);
  for (const index of indices) bytes[index >> 3] |= 1 << (index & 7);
  return btoa(String.fromCharCode(...bytes));
}

function pathLabel(path) {
  const label = element("bdi", "diff-path");
  const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  if (split)
    label.append(element("span", "diff-directory", path.slice(0, split)));
  label.append(element("span", "diff-basename", path.slice(split)));
  return label;
}
function stats(node, counts) {
  node.hidden = !counts;
  if (!counts) return;
  if (!node.childElementCount)
    node.append(element("span", "diff-plus"), element("span", "diff-minus"));
  setText(node.firstElementChild, `+${counts.added}`);
  setText(node.lastElementChild, `−${counts.removed}`);
  node.toggleAttribute("data-partial", counts.partial);
  node.title = `${counts.added} additions, ${counts.removed} deletions in the displayed patches${counts.partial ? ". Some changes have no line counts." : ""}`;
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

function readingAnchor(pane, preferred) {
  if (!pane.childElementCount || !pane.scrollHeight) return null;
  const r = pane.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  // Probe below the sticky file header, where the user is reading the patch.
  const visible = (node) => {
    if (!node || !pane.contains(node)) return false;
    const rect = node.getBoundingClientRect();
    return rect.bottom > r.top && rect.top < r.bottom;
  };
  const hit = pane.ownerDocument.elementFromPoint(
    r.left + Math.min(r.width / 2, 120),
    r.top + Math.min(r.height / 2, 100),
  );
  const atPoint = hit?.closest(
    ".diff-code,pre.diff-patch,.diff-edit-heading,.diff-file-heading",
  );
  const focus = document.activeElement?.closest(".diff-code,pre.diff-patch");
  let node =
    preferred?.find(visible) ||
    (visible(focus) ? (focus.contains(atPoint) ? atPoint : focus) : atPoint);
  if (node?.matches(".diff-deferred")) node = node.closest(".diff-edit");
  if (!node || !pane.contains(node)) return null;
  const card = node.closest(".diff-edit");
  return {
    node,
    offset: node.getBoundingClientRect().top - r.top,
    card,
    cardOffset: card && card.getBoundingClientRect().top - r.top,
  };
}

function restoreAnchor(pane, anchor) {
  if (!anchor) return;
  const original = pane.contains(anchor.node);
  const node = original ? anchor.node : anchor.card;
  if (!node || !pane.contains(node)) return;
  // Keep the same code at the same offset inside the scroller when the toolbar height changes.
  const delta =
    node.getBoundingClientRect().top -
    pane.getBoundingClientRect().top -
    (original ? anchor.offset : anchor.cardOffset);
  if (Math.abs(delta) >= 1) pane.scrollTop += delta;
}

function samePatchSource(model, change) {
  return (
    model.turnId === change.turnId &&
    model.itemId === change.itemId &&
    model.kind === change.kind &&
    model.oldPath === change.oldPath &&
    model.newPath === change.newPath
  );
}

function samePatch(model, change, text) {
  return samePatchSource(model, change) && model.patch.text === text;
}

function refreshedFindModel(file, original) {
  if (!file) return;
  const atKey = file.byKey.get(original.key);
  if (atKey === original) return original;
  // Another edit can insert a patch before the previously selected one.
  const candidates = file.models.filter(model => samePatchSource(model, original));
  if (original.itemId && candidates.length === 1) return candidates[0];
  const exact = candidates.filter(model => model.patch.text === original.patch.text);
  if (exact.length === 1) return exact[0];
  return candidates.includes(atKey) ? atKey : undefined;
}

function refreshedFindLine(lines, index, next) {
  const sameText = (a, b) => a?.type === b?.type && a?.text === b?.text;
  const selected = lines[index];
  if (selected.oldLine == null && selected.newLine == null) return -1;
  const sameLine = line => sameText(line, selected);
  const address = next.findIndex(line => line.type === selected.type &&
    line.oldLine === selected.oldLine && line.newLine === selected.newLine);
  const unique = (rows, matches) => {
    const first = rows.findIndex(matches);
    return first >= 0 && first === rows.findLastIndex(matches) ? first : -1;
  };
  const moved = unique(next, sameLine);
  if (moved >= 0 && (moved === address || unique(lines, sameLine) === index)) return moved;
  // Repeated lines can move together. Keep the occurrence with the same neighboring lines.
  if (moved < 0 && next.some(sameLine)) {
    const passage = (line, i, rows) => sameLine(line) &&
      sameText(lines[index - 1], rows[i - 1]) && sameText(lines[index + 1], rows[i + 1]);
    const located = unique(next, passage);
    if (located >= 0 && unique(lines, passage) === index) return located;
  }
  if (address >= 0) return address;
  // When a source line disappears, resume at the next line on the same side.
  const side = selected.newLine == null ? "oldLine" : "newLine";
  const following = next.findIndex(line => line[side] != null && line[side] >= selected[side]);
  return following < 0 ? next.length : following;
}

function refreshedFindPosition(hit, model) {
  if (!model) return;
  const original = hit.model;
  if (original === model) return hit;
  const oldLines = original.patch.lines, lines = model.patch.lines;
  if (!lines || !oldLines) {
    if (oldLines || lines) return;
    const offset = updatedTextOffset(original.patch.text, model.patch.text, hit.offset);
    return offset === undefined ? undefined : { lineIndex: 0, offset };
  }
  const oldLine = oldLines[hit.lineIndex];
  const lineIndex = refreshedFindLine(oldLines, hit.lineIndex, lines);
  if (lineIndex < 0) return;
  const line = lines[lineIndex];
  if (!line) return { lineIndex, offset: 0 };
  if (line.type === oldLine.type && line.text === oldLine.text) return { lineIndex, offset: hit.offset };
  if (line.type !== oldLine.type || line.oldLine !== oldLine.oldLine || line.newLine !== oldLine.newLine)
    return { lineIndex, offset: 0 };
  const offset = updatedTextOffset(oldLine.text, line.text, hit.offset);
  return { lineIndex, offset: offset ?? hit.offset };
}

function identifiablePatch({ patch, kind }) {
  if (patch.lines && (patch.added || patch.removed)) return true;
  const text = patch.text;
  if (!text) return false;
  // A full blob pair identifies omitted bodies. An abbreviated ID or a delta alone does not.
  const ids =
    /^index ([0-9a-f]{40}|[0-9a-f]{64})\.\.([0-9a-f]{40}|[0-9a-f]{64})(?: [0-7]{6})?\r?$/m.exec(
      text,
    );
  if (ids && ids[1].length === ids[2].length) {
    const noOld = /^0+$/.test(ids[1]),
      noNew = /^0+$/.test(ids[2]);
    if (
      (!noOld && !noNew) ||
      (kind === "add" && !noNew) ||
      (kind === "delete" && !noOld)
    )
      return true;
  }
  // The host can supply complete raw text beyond the syntax renderer's size limit.
  if (kind === "add" && /^(?:\+[^\n]*(?:\n|$))+$/.test(text)) return true;
  if (kind === "delete" && /^(?:-[^\n]*(?:\n|$))+$/.test(text)) return true;
  return false;
}

function diffReviewBookmarks(readOwner) {
  const key = "codex-web-viewed-diffs";
  const limit = 512;
  const hash = /^[0-9a-f]{64}$/;
  let marks = new Map();
  let persistedOwner,
    ownerRead,
    generation = {},
    replacement;
  try {
    const raw = sessionStorage.getItem(key);
    const saved = raw?.length <= limit * 256 && JSON.parse(raw);
    const activation = window.navigation?.activation;
    if (
      saved?.entry &&
      saved.entry === activation?.from?.id &&
      (activation.navigationType === "reload" ||
        (activation.navigationType === "replace" && saved.replacement)) &&
      /^(?:account|provider):[0-9a-f]{64}$/.test(saved.owner) &&
      Array.isArray(saved.marks) &&
      saved.marks.length <= limit &&
      saved.marks.every(
        (m) =>
          Array.isArray(m) && m.length === 3 && m.every((s) => hash.test(s)),
      )
    ) {
      marks = new Map(
        saved.marks.map(([scope, key, value]) => [key, { scope, value }]),
      );
      persistedOwner = saved.owner;
    }
    if (raw && !persistedOwner) sessionStorage.removeItem(key);
  } catch {}

  function persist() {
    try {
      const entry = window.navigation?.currentEntry?.id;
      if (entry && persistedOwner && marks.size) {
        sessionStorage.setItem(
          key,
          JSON.stringify({
            entry,
            owner: persistedOwner,
            marks: [...marks].map(([key, { scope, value }]) => [
              scope,
              key,
              value,
            ]),
            replacement: replacement === entry,
          }),
        );
      } else sessionStorage.removeItem(key);
    } catch {
      try {
        sessionStorage.removeItem(key);
      } catch {}
    }
  }
  function reset() {
    generation = {};
    ownerRead = null;
    if (!persistedOwner) {
      marks.clear();
      persistedOwner = null;
      persist();
    }
  }
  function identify() {
    if (!ownerRead) {
      const current = generation;
      ownerRead = Promise.resolve()
        .then(readOwner)
        .catch(() => null)
        .then((v) => {
          if (current !== generation) return;
          // Provider-scoped identities can recover review hints for patches this tab already displays.
          const verified =
            typeof v?.accountPrincipal === "boolean" && hash.test(v.owner)
              ? `${v.accountPrincipal ? "account" : "provider"}:${v.owner}`
              : null;
          if (persistedOwner && persistedOwner !== verified) marks.clear();
          persistedOwner = verified;
          persist();
        });
    }
    return ownerRead;
  }
  let lastScope, lastScopeHash;
  function scopeHash(scope) {
    if (scope !== lastScope) {
      lastScope = scope;
      lastScopeHash = previewLineHash(scope);
    }
    return lastScopeHash;
  }
  function fileKey(scope, path, record) {
    return (record.bookmarkKey ??= previewLineHash(
      JSON.stringify([scope, path]),
    ));
  }
  function signature(record) {
    return (record.bookmarkSignature ??= previewLineHash(
      JSON.stringify(
        record.models.map((m) => [
          m.turnId,
          m.kind,
          m.oldPath,
          m.newPath,
          m.patch.text,
        ]),
      ),
    ));
  }
  window.addEventListener("pagehide", persist);
  window.addEventListener("codex:before-reconnect-reload", (event) => {
    queueMicrotask(() => {
      replacement =
        event.cancelable && !event.defaultPrevented
          ? window.navigation?.currentEntry?.id
          : null;
    });
  });
  return {
    get any() {
      return marks.size > 0;
    },
    reset,
    async prune(scope, records, current) {
      if (!marks.size) return;
      const epoch = generation;
      const target = await scopeHash(scope);
      if (epoch !== generation || !current()) return;
      const entries = [...marks].filter(([, item]) => item.scope === target);
      if (!entries.length) return;
      const present = new Set(
        await Promise.all(
          records.map(([path, record]) => fileKey(scope, path, record)),
        ),
      );
      if (epoch !== generation || !current()) return;
      let removed = false;
      for (const [key, entry] of entries) {
        if (!present.has(key) && marks.get(key) === entry) {
          marks.delete(key);
          removed = true;
        }
      }
      if (removed && persistedOwner) persist();
    },
    async match(scope, path, record, current, complete) {
      const epoch = generation;
      await identify();
      if (epoch !== generation || !current() || !marks.size) return false;
      const key = await fileKey(scope, path, record);
      const expected = marks.get(key);
      if (!expected || !current()) return false;
      const value = record.identifiable ? await signature(record) : null;
      if (epoch !== generation || !current() || marks.get(key) !== expected)
        return false;
      if (value === expected.value) return true;
      if (complete) {
        marks.delete(key);
        if (persistedOwner) persist();
      }
      return false;
    },
    async set(scope, path, record, checked, current) {
      const epoch = generation;
      const eligible = checked && record.identifiable;
      if (!eligible && !marks.size) return;
      const identity = eligible ? identify() : null;
      const [key, value, group] = await Promise.all([
        fileKey(scope, path, record),
        eligible ? signature(record) : null,
        eligible ? scopeHash(scope) : null,
      ]);
      if (epoch !== generation || !current()) return;
      if (marks.delete(key) && persistedOwner) persist();
      if (!value) return;
      await identity;
      if (epoch !== generation || !current()) return;
      marks.set(key, { scope: group, value });
      if (marks.size > limit) marks.delete(marks.keys().next().value);
      if (persistedOwner) persist();
    },
  };
}

function installDiffNavigation(panel) {
  const phone = matchMedia("(max-width: 640px)");
  const inline = () => panel.hasAttribute("data-duo-inline");
  const compact = () => phone.matches || inline();
  const popout = $("diff-popout");
  const buttons = {
    files: $("diff-files-toggle"),
    options: $("diff-options-toggle"),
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
        $(name === "files" ? "diff-all" : "diff-layout").focus({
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
      if (openingWithSlash && event.target === $("diff-filter"))
        event.preventDefault();
      return;
    }
    openingWithSlash = false;
    if (event.target.closest("input,textarea,select,[contenteditable=true]"))
      return;
    event.preventDefault();
    openingWithSlash = true;
    if (compact() && active !== "files") buttons.files.click();
    $("diff-filter").focus({ preventScroll: true });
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
    const menu = $(button.getAttribute("aria-controls"));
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
      $(button.getAttribute("aria-controls")).contains(control),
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
      $("diff-options").append(popout);
      if (focused === popout)
        restore = active === "options" ? popout : buttons.options;
      else if (!active) restore = owner;
    } else {
      close();
      $("diff-close").before(popout);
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

export function installDiffPanel({
  getState,
  copyText,
  readReviewOwner,
  getDiff,
  resolveDiffFile,
  savePreferences,
  loadOlder,
  retryThread,
  onClose,
  onPopOut,
  canPopOut,
  canReviewRecordedRows,
  canCopyLink,
  onCopyLink,
  onSelect,
  onAsk,
  onOpenFile,
  readSourcePreview,
  listWorktrees,
  directoryLabels,
  readWorktree,
  onSource,
}) {
  const panel = $("diff-panel");
  panel.insertAdjacentHTML("beforeend", `
      <div class="diff-toolbar" role="group" aria-label="Diff display">
        <div id="diff-options" role="group" aria-label="Diff options">
          <div class="diff-source-label">
            <label for="diff-source">Source</label>
            <select id="diff-source" aria-label="Diff source">
              <option value="">Session changes</option>
            </select>
            <button
              id="diff-find-source"
              class="secondary"
              type="button"
              aria-haspopup="dialog"
              aria-controls="diff-source-picker"
              hidden
            >
              <svg class="icon" aria-hidden="true"><use href="#search" /></svg>
              <span>Session changes</span>
            </button>
          </div>
          <label class="diff-compare-label" for="diff-compare" hidden
            >Comparison
            <select id="diff-compare" aria-label="Git comparison">
              <option value="branch">Branch changes</option>
              <option value="working">Uncommitted changes</option>
              <option value="staged">Staged changes</option>
              <option value="unstaged">Unstaged and untracked</option>
            </select>
          </label>
          <button id="diff-git-refresh" type="button" class="secondary" hidden>
            Refresh Git diff
          </button>
          <button id="diff-save-comparison" type="button" class="secondary" disabled hidden>
            Download full patch
          </button>
          <label class="diff-layout-label" for="diff-layout"
            ><span>Diff layout</span>
            <select id="diff-layout" disabled>
              <option value="auto">Auto layout</option>
              <option value="unified">Unified</option>
              <option value="split">Side by side</option>
            </select>
          </label>
          <button
            type="button"
            id="diff-find"
            class="secondary"
            aria-expanded="false"
            aria-controls="diff-find-form"
            title="Find in changes (Ctrl+F or ⌘F)"
          >
            <svg class="icon" aria-hidden="true"><use href="#search" /></svg>
            Find in changes
          </button>
          <button
            id="diff-fold-all"
            class="secondary"
            type="button"
            aria-controls="diff-changes"
            hidden
          >
            Collapse all files
          </button>
        </div>
        <span id="diff-total-stats" class="diff-stats" hidden></span>
        <span id="diff-review-progress" hidden></span>
        <span
          id="diff-progress"
          role="status"
          title="Loading recorded changes"
          hidden
        ></span>
        <div class="diff-hunk-nav" role="group" aria-label="Change navigation">
          <button
            id="diff-prev-hunk"
            type="button"
            aria-label="Previous hunk"
            aria-keyshortcuts="P"
            title="Previous hunk (P)"
            disabled
          >
            <svg class="icon" aria-hidden="true"><use href="#arrow-up" /></svg>
          </button>
          <button
            id="diff-next-hunk"
            type="button"
            aria-label="Next hunk"
            aria-keyshortcuts="N"
            title="Next hunk (N)"
            disabled
          >
            <svg class="icon" aria-hidden="true">
              <use href="#arrow-down" />
            </svg>
          </button>
        </div>
      </div>
      <form
        id="diff-find-form"
        role="search"
        aria-label="Find in changes"
        hidden
      >
        <input
          id="diff-find-query"
          type="text"
          class="answer-field"
          aria-label="Find in changes"
          placeholder="Find in changes"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          enterkeyhint="next"
          dir="auto"
        />
        <label>
          <input id="diff-find-case" type="checkbox" />
          Match case
        </label>
        <label>
          <input id="diff-find-words" type="checkbox" />
          Whole words
        </label>
        <label>
          <input id="diff-find-files" type="checkbox" />
          One match per file
        </label>
        <select id="diff-find-lines" class="answer-field" aria-label="Lines to search">
          <option value="all">All lines</option>
          <option value="changed">Changed lines</option>
          <option value="added">Added lines</option>
          <option value="removed">Removed lines</option>
        </select>
        <select id="diff-find-scope" class="answer-field" aria-label="Files to search">
          <option value="all">All files</option>
          <option value="filtered">Filtered files</option>
          <option value="remaining">Remaining files</option>
          <option value="current" disabled>Current file only</option>
        </select>
        <span id="diff-find-count" dir="auto" role="status"></span>
        <button
          type="button"
          id="diff-find-prev"
          class="secondary"
          aria-label="Previous match"
          title="Previous match"
        >
          <svg class="icon" aria-hidden="true"><use href="#arrow-up" /></svg>
        </button>
        <button
          type="submit"
          id="diff-find-next"
          class="secondary"
          aria-label="Next match"
          title="Next match"
        >
          <svg class="icon" aria-hidden="true"><use href="#arrow-down" /></svg>
        </button>
        <button
          type="button"
          id="diff-find-close"
          class="secondary"
          aria-label="Close find"
          title="Close find"
        >
          ×
        </button>
      </form>
      <div id="diff-git-source-info" hidden>
        <button id="diff-git-toggle" type="button" aria-expanded="false" aria-controls="diff-git-info" title="Worktree details">
          <span class="sr-only">Worktree details: </span>
          <svg class="icon" aria-hidden="true"><use href="#chevron" /></svg>
          <span id="diff-git-comparison"></span>
          <span aria-hidden="true">·</span>
          <bdi id="diff-git-name"></bdi>
        </button>
        <p id="diff-git-info" dir="auto" tabindex="-1"></p>
        <p id="diff-git-warnings" role="status" hidden></p>
      </div>
      <p id="diff-display-error" role="alert" hidden></p>
      <div id="diff-ask-bar">
        <button
          id="diff-ask"
          aria-label="Ask Codex about this"
          class="secondary"
          type="button"
          disabled
          aria-describedby="diff-line-status"
        >
          Ask Codex<span class="diff-ask-detail"> about this</span>
        </button>
        <button
          id="diff-extend"
          class="secondary"
          type="button"
          aria-pressed="false"
          hidden
        >
          Extend range
        </button>
        <button
          id="diff-copy-link"
          class="secondary"
          type="button"
          aria-label="Copy link to selected lines"
          title="Copy link to selected lines"
          aria-describedby="diff-line-status"
          hidden
        >
          Copy link
        </button>
        <button
          id="diff-open-file"
          class="secondary"
          type="button"
          title="Open the selected lines in the current worktree file in a new tab"
          aria-describedby="diff-line-status"
          hidden
        >
          Open in file
          <svg class="icon" aria-hidden="true"><use href="#pop-out" /></svg>
        </button>
        <span id="diff-line-status" role="status"
          >Select lines in one patch.</span
        >
      </div>
      <span id="diff-line-keys" class="sr-only"
        >Click a line, or use Up and Down on a patch. Hold Shift or choose
        Extend range to select through another line.</span
      >
      <div id="diff-close-help" role="status" hidden>
        Use your browser’s close button to close this tab.
      </div>
      <div id="diff-problem" hidden>
        <span id="diff-error" role="alert"></span>
        <button type="button" class="secondary" id="diff-retry">Retry</button>
      </div>
      <div class="diff-workspace">
        <nav
          id="diff-file-picker"
          aria-label="Changed files"
          class="diff-navigation"
        >
          <input
            id="diff-filter"
            type="search"
            aria-label="Filter changed files"
            aria-keyshortcuts="/"
            title="Filter by parts of a current or former path in any order (/). Use Up or Down to focus a match."
            placeholder="Filter files…"
            autocomplete="off"
            spellcheck="false"
          />
          <select id="diff-change-type" aria-label="Change type">
            <option value="">All changes</option>
            <option value="add">Added</option>
            <option value="update">Modified</option>
            <option value="delete">Deleted</option>
            <option value="rename">Renamed</option>
          </select>
          <div class="diff-file-actions">
            <button id="diff-all" type="button" aria-pressed="true">
              Full diff
            </button>
            <button id="diff-copy-paths" type="button" title="Copy the file paths shown in this list" disabled>
              Copy paths
            </button>
          </div>
          <button id="diff-this-turn" type="button" aria-pressed="true" hidden>
            This turn
          </button>
          <div id="diff-files">
            <section hidden>
              <h3 id="diff-remaining-label">
                Remaining <span id="diff-remaining-count"></span>
              </h3>
              <ul
                id="diff-remaining-files"
                aria-labelledby="diff-remaining-label"
              ></ul>
            </section>
            <section hidden>
              <h3 id="diff-viewed-label">
                Viewed <span id="diff-viewed-count"></span>
              </h3>
              <ul
                id="diff-viewed-files"
                aria-labelledby="diff-viewed-label"
              ></ul>
            </section>
          </div>
          <p id="diff-filter-empty" hidden>No matching files</p>
        </nav>
        <section id="diff-details" aria-label="Recorded changes" tabindex="0">
          <h3 id="diff-missing-file" dir="auto" hidden></h3>
          <p id="diff-empty" class="empty" hidden></p>
          <p id="diff-review-done" role="status" hidden></p>
          <div id="diff-changes"></div>
        </section>
      </div>
  `);
  installDiffNavigation(panel);
  const list = $("diff-files"),
    remainingList = $("diff-remaining-files"),
    viewedList = $("diff-viewed-files"),
    all = $("diff-all");
  const details = $("diff-details"),
    content = $("diff-changes"),
    empty = $("diff-empty");
  const progress = $("diff-progress"),
    problem = $("diff-problem");
  const home = panel.parentElement;
  let duoSlot = null, parked = false, expandedInline = false;
  const isInline = () => panel.hasAttribute("data-duo-inline");
  const isVisible = () => panel.open || isInline();
  const alongsideChat = () => Boolean(duoSlot) && !panel.open;

  function presentInline(inline) {
    panel.toggleAttribute("data-duo-inline", inline);
    if (inline) {
      panel.setAttribute("role", "region");
      duoSlot.append(panel);
    } else {
      panel.removeAttribute("role");
      home.append(panel);
    }
    panel.dispatchEvent(new Event("diffpresentationchange"));
  }

  function setDuoVisible(active) {
    if (active === Boolean(duoSlot)) return;
    if (active) {
      duoSlot = $("duo-diff");
      if (duoSlot && !panel.open) sync();
    } else {
      duoSlot = null;
      if (isInline()) {
        if (picker.open) picker.close();
        job = registryJob = gitJob = null;
        // Keep file, comparison, marked lines and scroll for the same conversation.
        parked = true;
        presentInline(false);
      }
      if (!parked) reading.sync();
    }
  }

  function expand(routed = false) {
    if (!isInline()) return;
    expandedInline = !routed;
    presentInline(false);
    panel.showModal();
    $("diff-close").focus({ preventScroll: true });
    sync();
  }

  $("diff-fullscreen").onclick = () => expand();
  const download = $("diff-save-comparison");
  function worktreeOwner(state) {
    return JSON.stringify([state.catalogAccount, state.selectedId, state.thread?.cwd]);
  }
  function currentGitReview() {
    const state = getState();
    return Boolean(
      isVisible() && git && gitReview?.root === git.root && !gitJob && !gitError &&
      !state.loadingThread && !state.sessionUnavailable && state.connection === "connected" &&
      state.selectedId === threadId && state.thread?.id === threadId &&
      registryOwner === worktreeOwner(state),
    );
  }
  function downloadable() {
    return currentGitReview() && Boolean(gitReview.diff) && !gitReview.warnings.length;
  }
  download.onclick = () => {
    if (!downloadable()) return;
    const filename = `${worktreeComparisons[git.mode].replaceAll(" ", "-")}-changes.patch`;
    downloadTextFile(gitReview.diff, filename, "text/x-diff;charset=utf-8");
  };
  let threadId,
    reference = null,
    turnId = null,
    turnScope = null,
    opener,
    job,
    failure = "",
    pendingJump;
  let lastTurns, lastCwd, diff, lastSelection, selectedPath = null;
  const fileRows = new Map(),
    groups = new Map(),
    remainingPaths = new Set();
  let matchingFileButtons, viewedFilesChanged = false;
  const reviewScopes = new Map();
  const bookmarks = diffReviewBookmarks(readReviewOwner);
  let reviewKey,
    gitBaseline,
    restoring = new WeakSet(),
    edits = new Map();
  let reviewConfirmed = false,
    reviewComplete = false;
  function remember(path, record, checked) {
    if (path === null || !record) return;
    const key = reviewKey + "\n" + path;
    const edit = {};
    const pending = edits;
    pending.set(key, edit);
    record.bookmarkEdit = edit;
    restoring.add(record);
    void bookmarks
      .set(reviewKey, path, record, checked, () => pending.get(key) === edit)
      .catch(() => {})
      .finally(() => {
        if (pending.get(key) === edit) pending.delete(key);
      });
  }
  let reviewFrame;
  function paintReview() {
    if (reviewFrame) return;
    reviewFrame = requestAnimationFrame(() => {
      reviewFrame = 0;
      if (isVisible()) redraw();
    });
  }
  function restore(path, record) {
    if (
      !bookmarks.any ||
      path === null ||
      restoring.has(record) ||
      viewed.has(path)
    )
      return;
    const scope = reviewKey;
    const visit = restoring;
    const choice = record.bookmarkEdit;
    visit.add(record);
    const current = () =>
      isVisible() &&
      restoring === visit &&
      reviewKey === scope &&
      filesByPath.get(path) === record &&
      record.bookmarkEdit === choice;
    void bookmarks
      .match(scope, path, record, current, reviewComplete)
      .then((matches) => {
        if (!matches || !current()) return;
        viewed.add(path);
        viewedFilesChanged = true;
        paintReview();
      })
      .catch(() => {});
  }
  function resetReviewOwner() {
    if (parked || isInline() || expandedInline) close();
    copyPaths.disabled = true;
    clearPick();
    clearFind();
    bookmarks.reset();
    reviewScopes.clear();
    filesByPath.clear();
    viewed.clear();
    folded.clear();
    restoring = new WeakSet();
    edits = new Map();
    lastTurns = diff = undefined;
  }
  const layout = $("diff-layout"),
    filter = $("diff-filter"),
    changeType = $("diff-change-type"),
    copyPaths = $("diff-copy-paths"),
    foldAll = $("diff-fold-all");
  const wrap = $("diff-wrap"),
    copyLink = $("diff-copy-link");
  for (const action of [wrap, copyLink])
    action.addEventListener("mousedown", (event) => {
      if (event.button === 0 && selectionTouches(details)) {
        event.preventDefault();
        action.focus({ preventScroll: true });
      }
    });
  const reading = installViewerDisplay(
    panel,
    wrap,
    () => getState()?.preferences,
    () => {
      const anchor = readingAnchor(details);
      return () => restoreAnchor(details, anchor);
    },
    () => Boolean(duoSlot),
  );
  const wide = matchMedia("(min-width: 900px)");
  let filesByPath = new Map(),
    folded = new Set(),
    viewed = new Set();
  let reviewThread,
    reviewScope = null,
    openSelected = false,
    hunks = [],
    hunkIndex = -1,
    lastScroll,
    lastMarkerOffset,
    saving = false;
  const source = $("diff-source"),
    compare = $("diff-compare");
  const findSource = $("diff-find-source"),
    picker = $("diff-source-picker"),
    query = $("diff-source-query"),
    results = $("diff-source-results");
  const sourceRows = new Map();
  const noChanges = { files: [], other: [] };
  let git = null,
    registry = null,
    registryJob,
    registryOwner,
    registryError = "",
    gitJob,
    gitReview,
    gitModel,
    gitError = "";
  function activeSource() {
    return $(query.getAttribute("aria-activedescendant"));
  }
  function highlightSource(option) {
    const previous = activeSource();
    if (previous !== option) previous?.setAttribute("aria-selected", "false");
    if (!option) {
      query.removeAttribute("aria-activedescendant");
      return;
    }
    option.setAttribute("aria-selected", "true");
    query.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }
  function filterSources(preferred) {
    const terms = foldPathText(query.value).match(/\S+/gu) ?? [];
    let count = 0;
    let first, current;
    for (const [row, text] of sourceRows) {
      const matches = terms.every((term) => text.includes(term));
      row.toggleAttribute("hidden", !matches);
      if (!matches) continue;
      count++;
      first ??= row;
      if (row.hasAttribute("aria-current")) current = row;
    }
    setText(
      $("diff-source-status"),
      count
        ? `${count} ${count === 1 ? "source" : "sources"}`
        : "No matching branches or paths.",
    );
    highlightSource(preferred && !preferred.hidden ? preferred : current ?? first);
  }
  function renderSources(preferredRoot = activeSource()?.dataset.root) {
    const entries = [
      { path: "", branch: "Session changes" },
      ...(registry ?? []),
    ];
    sourceRows.clear();
    let preferred;
    for (const entry of entries) {
      const label = entry.branch || "Detached HEAD";
      const row = element("button", "navigator-option");
      row.type = "button";
      row.tabIndex = -1;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.dataset.root = entry.path;
      row.id = `diff-source-result-${sourceRows.size}`;
      const name = element("span", "option-name");
      name.append(element("strong", "", label));
      if (entry.path) name.append(element("small", "", entry.path));
      row.append(name);
      if (entry.path === (git?.root ?? "")) {
        row.setAttribute("aria-current", "true");
        row.append(element("span", "source-current", "Current"));
      }
      if (entry.path === preferredRoot) preferred = row;
      sourceRows.set(row, foldPathText(`${label} ${entry.path}`));
    }
    results.replaceChildren(...sourceRows.keys());
    filterSources(preferred);
  }
  function chooseSource(root) {
    if (root === undefined) return;
    picker.close();
    if (root !== (git?.root ?? ""))
      onSource?.(root ? { root, mode: "branch" } : null);
  }
  findSource.onclick = () => {
    query.value = "";
    picker.showModal();
    query.focus();
    renderSources(git?.root ?? "");
  };
  $("diff-source-dismiss").onclick = () => picker.close();
  picker.addEventListener("close", () => {
    if (picker.open) return;
    highlightSource(null);
    results.replaceChildren();
    sourceRows.clear();
  });
  query.oninput = () => filterSources(activeSource());
  query.onkeydown = (event) => {
    if (isCompositionKey(event)) return;
    const active = activeSource();
    if (event.key === "Enter") {
      event.preventDefault();
      chooseSource(active?.dataset.root);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const sibling =
        event.key === "ArrowDown" ? "nextElementSibling" : "previousElementSibling";
      let next = active?.[sibling];
      while (next?.hidden) next = next[sibling];
      highlightSource(next ?? active);
    } else if (event.key === "Escape") {
      event.preventDefault();
      picker.close();
    }
  };
  results.onclick = (event) =>
    chooseSource(event.target.closest("[data-root]")?.dataset.root);
  const gitToggle = $("diff-git-toggle"), gitInfo = $("diff-git-info");
  function showGitDetails(open) {
    gitToggle.setAttribute("aria-expanded", String(open));
    gitInfo.tabIndex = open ? 0 : -1;
  }
  gitToggle.onclick = () => showGitDetails(gitToggle.getAttribute("aria-expanded") !== "true");
  function sourceOptions() {
    if (git) {
      const labels = registry && directoryLabels(registry.map((entry) => entry.path));
      const name = labels?.get(git.root) ?? git.root?.split("/").at(-1);
      setText($("diff-git-name"), name || git.root || "Invalid worktree");
    }
    const searchable = registry?.length >= SEARCHABLE_WORKTREE_COUNT;
    source.hidden = Boolean(searchable);
    findSource.hidden = !searchable;
    source.parentElement.querySelector("label").htmlFor = searchable
      ? findSource.id
      : source.id;
    if (searchable) {
      const selected = registry.find((entry) => entry.path === git?.root);
      const label = git
        ? selected?.branch || selected?.path || git.root
        : "Session changes";
      setText(findSource.lastElementChild, label);
      findSource.setAttribute("aria-label", `Choose diff source, ${label}`);
      findSource.title = selected
        ? `${selected.branch || "Detached HEAD"} · ${selected.path}`
        : "Search diff sources by branch or path";
      if (picker.open) renderSources();
      return;
    }
    if (picker.open) picker.close();
    const choices = [new Option("Session changes", "")];
    for (const entry of registry ?? [])
      choices.push(
        new Option(
          `${entry.branch || "Detached HEAD"} · ${entry.path}`,
          entry.path,
        ),
      );
    if (git && !choices.some((option) => option.value === git.root))
      choices.push(new Option(git.root || "Invalid worktree link", git.root));
    source.replaceChildren(...choices);
    source.value = git?.root ?? "";
  }
  function resetGit() {
    showGitDetails(false);
    setText(gitInfo, "");
    setText($("diff-git-warnings"), "");
    $("diff-git-warnings").hidden = true;
    gitJob = null;
    gitModel = gitReview = null;
    gitError = "";
  }
  function loadGit(owner) {
    if (!listWorktrees || !readWorktree) return;
    const currentOwner = worktreeOwner(getState());
    const stillAttached = () => {
      const state = getState();
      return (
        isVisible() &&
        state.connection === "connected" &&
        !state.loadingThread &&
        worktreeOwner(state) === currentOwner &&
        state.selectedId === owner &&
        state.thread?.id === owner
      );
    };
    if (registryOwner !== currentOwner) {
      registryOwner = currentOwner;
      registryJob = null;
      registry = null;
      registryError = "";
      resetGit();
      sourceOptions();
    }
    if (!registry && !registryJob && !registryError) {
      const request = {};
      registryJob = request;
      Promise.resolve()
        .then(() =>
          registryJob === request && stillAttached() ? listWorktrees() : null,
        )
        .then((entries) => {
          if (registryJob !== request || !stillAttached()) return;
          if (!Array.isArray(entries))
            throw Error("The host returned an invalid worktree list.");
          registry = entries;
          sourceOptions();
        })
        .catch((error) => {
          if (registryJob === request)
            registryError = error.message || "Could not list Git worktrees.";
        })
        .finally(() => {
          if (registryJob === request) {
            registryJob = null;
            sync();
          }
        });
    }
    if (!git || !registry || gitJob || gitReview || gitError) return;
    if (!Object.hasOwn(worktreeComparisons, git.mode)) {
      gitError = "Unknown Git comparison mode.";
      return;
    }
    if (!registry.some((entry) => entry.path === git.root)) {
      gitError = "This checkout is not registered for the selected session.";
      return;
    }
    const request = {};
    gitJob = request;
    const { root, mode } = git;
    Promise.resolve()
      .then(() =>
        gitJob === request && stillAttached() ? readWorktree(root, mode) : null,
      )
      .then((review) => {
        if (gitJob !== request || !stillAttached()) return;
        if (
          !review ||
          review.root !== root ||
          (review.mode !== mode &&
            !(review.mode === undefined && (mode === "branch" || mode === "working"))) ||
          typeof review.diff !== "string" ||
          !Array.isArray(review.warnings)
        )
          throw Error("The host returned an unexpected worktree review.");
        const baseline = JSON.stringify([review.baseLabel, review.baseOid]);
        if (gitBaseline !== baseline) {
          if (gitBaseline !== undefined) clearFind();
          gitBaseline = baseline;
          viewed.clear();
          restoring = new WeakSet();
          filesByPath.clear();
        } else clearOpaqueViewed();
        reviewKey = JSON.stringify([
          getState().mainId,
          threadId,
          "worktree",
          root,
          mode,
          baseline,
        ]);
        gitReview = review;
        gitModel = worktreeDiff(review.diff, root);
      })
      .catch((error) => {
        if (gitJob === request)
          gitError = error.message || "Could not read Git changes.";
      })
      .finally(() => {
        if (gitJob === request) {
          gitJob = null;
          sync();
        }
      });
  }
  function refreshGit() {
    clearPick();
    registryJob = registry = null;
    registryError = "";
    resetGit();
    sync();
  }
  source.onchange = () =>
    onSource?.(source.value ? { root: source.value, mode: "branch" } : null);
  compare.onchange = () => {
    if (git) onSource?.({ root: git.root, mode: compare.value }, reference);
  };
  $("diff-git-refresh").onclick = refreshGit;
  const blocks = new WeakMap();
  function displayedRows(block) {
    return (blocks.get(block).rows ??= [...block.querySelectorAll(".diff-code")]);
  }
  const cardNodes = new WeakMap();
  let windowed = false;
  const observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(
          (entries) => {
            if (!isVisible() || !windowed) return;
            const anchor = readingAnchor(details, picked?.rows);
            for (const entry of entries) {
              const card = cardNodes.get(entry.target);
              if (
                !card ||
                !content.contains(entry.target) ||
                entry.target.closest("[hidden]")
              )
                continue;
              if (entry.isIntersecting) mount(card);
              else defer(card);
            }
            restoreAnchor(details, anchor);
            if (!findForm.hidden) paintFind(false);
          },
          { root: details, rootMargin: "125% 0px" },
        )
      : null;
  const ask = $("diff-ask"),
    openFile = $("diff-open-file"),
    extend = $("diff-extend"),
    lineStatus = $("diff-line-status");
  let picked,
    requestedPick = null,
    pendingPick,
    extending = false,
    asking = false;

  function syncLinkActions() {
    $("diff-popout").disabled =
      Boolean(picked?.preparingLink) || canPopOut?.() === false;
    copyLink.hidden = !canCopyPick();
  }

  function clearPick(message = "Select lines in one patch.") {
    picked?.sourceRead?.abort();
    ask.parentElement.toggleAttribute(
      "data-feedback",
      message !== "Select lines in one patch.",
    );
    if (selectionFrame) cancelAnimationFrame(selectionFrame);
    selectionFrame = 0;
    for (const row of picked?.rows ?? [])
      row.removeAttribute("data-line-selected");
    picked = null;
    pendingPick = null;
    syncLinkActions();
    extending = false;
    extend.hidden = true;
    openFile.hidden = true;
    extend.setAttribute("aria-pressed", "false");
    ask.disabled = true;
    setText(lineStatus, message);
  }
  function currentPick() {
    const state = getState();
    return (
      picked &&
      isVisible() &&
      state?.thread &&
      !state.sessionUnavailable &&
      (!state.thread.id || state.thread.id === threadId) &&
      threadId === state.selectedId &&
      (!git || currentGitReview()) &&
      content.contains(picked.block) &&
      !picked.block.closest("[hidden]") &&
      blocks.has(picked.block)
    );
  }
  function uniquePick(selection, { groupPath, model }) {
    const file = filesByPath.get(groupPath);
    if (file !== selection.checkedFile) {
      selection.checkedFile = file;
      selection.unique =
        file?.byKey.get(model.key) === model &&
        !file.models.some((other) => other !== model && samePatch(other, model, model.patch.text));
    }
    return selection.unique;
  }
  function recordedLink() {
    if (!currentPick() || canReviewRecordedRows?.() === false) return null;
    if (!picked.link) return picked.link ?? null;
    return uniquePick(picked, blocks.get(picked.block)) ? picked.link : "";
  }
  function canCopyPick() {
    return Boolean(
      onCopyLink && picked?.link && canCopyLink?.() && recordedLink(),
    );
  }
  function readOnlyPickProblem(selection, info) {
    if (git || getState().thread?.canAcceptDirectInput !== false) return;
    if (!selection.rows.length || !canReviewRecordedRows?.())
      return "This session is read-only.";
    if (!uniquePick(selection, info)) return missingPick;
  }
  function canAskPick() {
    return Boolean(
      !asking && onAsk && currentPick() && getState().thread.canAcceptDirectInput !== false,
    );
  }
  copyLink.onclick = () => {
    const selection = picked;
    const current = () => picked === selection && canCopyPick();
    if (current()) void onCopyLink(reference, turnId, turnScope, selection.link, current);
  };
  async function selectionDigest(model, mask) {
    const patch = await (model.pickDigest ??= previewLineHash(
      JSON.stringify([
        threadId,
        model.turnId,
        model.itemId,
        model.kind,
        model.oldPath,
        model.newPath,
        model.patch.text,
      ]),
    ));
    return previewLineHash(patch + ":" + mask);
  }

  async function preparePickLink(current, info) {
    current.preparingLink = true;
    syncLinkActions();
    try {
      const mask = patchRowMask(current.rows);
      current.link = uniquePick(current, info)
        ? JSON.stringify([info.turnId, info.path, await selectionDigest(info.model, mask), mask])
        : "";
    } catch {
      current.link = "";
    } finally {
      current.preparingLink = false;
      if (picked === current) syncLinkActions();
    }
  }

  async function restorePick(request, snapshot) {
    const target = request.target;
    if (!target) return clearPick(missingPick);
    const matches = [];
    for (const path of groups.keys()) {
      for (const model of filesByPath.get(path).models) {
        if (
          model.turnId === target.turn &&
          (model.newPath ?? model.oldPath ?? path) === target.path &&
          model.patch.lines &&
          target.mask.length <= 4 * Math.ceil(model.patch.lines.length / 24)
        )
          matches.push({ path, model });
      }
    }
    let card;
    try {
      const digests = await Promise.all(
        matches.map(({ model }) => selectionDigest(model, target.mask)),
      );
      if (request !== pendingPick || snapshot !== diff) return;
      const exact = matches.filter((_, i) => digests[i] === target.digest);
      if (exact.length !== 1) return clearPick(missingPick);
      const [{ path, model }] = exact;
      if (folded.delete(path)) redraw();
      card = groups.get(path)?.cards.get(model.key);
      if (!card || card.patch !== model.patch) return clearPick(missingPick);
      mount(card, true);
    } catch {
      if (request === pendingPick && snapshot === diff) clearPick(missingPick);
      return;
    }
    const rows = displayedRows(card.block).filter((row) => {
      const index = Number(row.dataset.patchLine);
      return target.bits.charCodeAt(index >> 3) & (1 << (index & 7));
    });
    if (!rows.length || patchRowMask(rows) !== target.mask)
      return clearPick(missingPick);
    pick(card.block, rows, rows[0], rows.at(-1));
    if (currentPick()) {
      picked.restored = target;
      jump(rows[0]);
      card.block.focus({ preventScroll: true });
    }
  }
  async function prepareFile(current, info) {
    const path = info.newPath;
    if (
      !onOpenFile ||
      !git ||
      git.mode === "staged" ||
      !Array.isArray(gitReview?.sourceFiles) ||
      !gitReview.sourceFiles.includes(path) ||
      !path ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      return;
    const target = resolveLocalLink(
      `${git.root.replace(/\/$/, "")}/${path}`,
      null,
      { literal: true },
    );
    const range = target && patchSourceRange(info.patch, current.rows);
    if (!range) return;
    const encodings = gitReview.sourceEncodings;
    const encoding = encodings && Object.hasOwn(encodings, path) ? encodings[path] : undefined;
    if (encoding !== undefined && !previewEncodingLabel(encoding)) return;
    const { text, ...position } = range;
    const file = { ...target, ...position, lineHash: await previewLineHash(text), ...(encoding && { encoding }) };
    if (text.includes("$Id$") && Array.isArray(gitReview?.sourceIdentPaths) &&
        gitReview.sourceIdentPaths.includes(path)) {
      if (!readSourcePreview || picked !== current || !currentPick()) return;
      const read = new AbortController();
      current.sourceRead = read;
      const data = await readSourcePreview(file, { signal: read.signal });
      const source = previewSourceRange(data, position);
      // Verify the Git form, then bind the link to the expanded working text.
      if (!source || source.text.replace(/\$Id:[^$\n]*\$/g, "$Id$") !== text) return;
      file.lineHash = await previewLineHash(source.text);
    }
    if (picked === current && currentPick()) {
      current.file = file;
      openFile.hidden = false;
    }
  }
  openFile.onclick = () => {
    if (currentPick() && picked.file) onOpenFile(picked.file);
  };
  function pick(block, rows, anchor, last, raw = null) {
    const info = blocks.get(block);
    if (!info || block.closest("[hidden]")) return clearPick();
    clearPick();
    if (git && !currentGitReview()) return;
    const selection =
      raw === null
        ? patchExcerpt(info.patch, rows)
        : { excerpt: raw, oldLines: null, newLines: null };
    if (!selection.excerpt) return;
    const current = { block, rows, anchor, last, selection };
    const problem = readOnlyPickProblem(current, info);
    if (problem) return clearPick(problem);
    picked = current;
    for (const row of rows) row.setAttribute("data-line-selected", "");
    const coords = [
      selection.oldLines && `Old ${selection.oldLines}`,
      selection.newLines && `new ${selection.newLines}`,
    ].filter(Boolean);
    setText(
      lineStatus,
      [info.path || "Unattributed patch", ...coords].join(" · "),
    );
    ask.disabled = !canAskPick();
    extend.hidden = !rows.length;
    if (
      !git && rows.length &&
      (onCopyLink || (onPopOut && !document.documentElement.hasAttribute("data-diff-window")))
    )
      void preparePickLink(current, info);
    if (rows.length)
      void prepareFile(current, info).catch(() => {
        if (picked === current)
          setText(
            lineStatus,
            "The selected source lines could not be verified.",
          );
      });
  }
  function pickLine(row, range) {
    if (!row) return;
    const block = row.closest("pre.diff-patch");
    const anchor = range && picked?.block === block ? picked.anchor : row;
    if (!anchor || anchor === row) return pick(block, [row], row, row);
    const lines = displayedRows(block);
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
    if (!isVisible() || !selected?.rangeCount || selected.isCollapsed) return;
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
    const lines = displayedRows(block);
    const first = lines.indexOf(start.closest(".diff-code"));
    const last = lines.indexOf(end.closest(".diff-code"));
    const candidates = lines.slice(Math.max(0, first), last < 0 ? undefined : last + 1);
    const line = document.createRange();
    const rows = candidates.filter((row) => {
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
    if (isVisible() && !selectionFrame)
      selectionFrame = requestAnimationFrame(() => {
        selectionFrame = 0;
        pickText();
      });
  });
  content.addEventListener("click", (event) => {
    if (event.button || !document.getSelection()?.isCollapsed) return;
    const row = event.target.closest(".diff-code");
    if (row) {
      pickLine(row, extending || event.shiftKey);
      if (row.hasAttribute("data-old-line") || row.hasAttribute("data-new-line"))
        row.closest("pre.diff-patch").focus({ preventScroll: true });
    } else if (blocks.has(event.target) && event.target.dataset.layout === "raw")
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
    const here =
      (picked?.block === block && picked.last) ||
      event.target.closest(".diff-code");
    if (here && event.key === "Enter") {
      event.preventDefault();
      if (canAskPick()) ask.click();
      return;
    }
    const rows = displayedRows(block);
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
    if (!canAskPick()) return;
    const current = picked,
      owner = threadId;
    const { path, oldPath, newPath, turnId } = blocks.get(current.block);
    asking = true;
    ask.disabled = true;
    try {
      await onAsk({
        threadId: owner,
        turnId,
        ...(git && {
          git: {
            root: git.root,
            mode: git.mode,
            baseLabel: gitReview.baseLabel,
            baseOid: gitReview.baseOid,
            headOid: gitReview.headOid,
          },
        }),
        path,
        oldPath,
        newPath,
        ...current.selection,
      });
    } catch (error) {
      if (threadId === owner && isVisible())
        setText(
          lineStatus,
          error.message || "Could not add the selection to the draft.",
        );
    } finally {
      asking = false;
      ask.disabled = !canAskPick();
    }
  };
  wide.addEventListener("change", sync);
  async function saveDisplay(patch) {
    if (saving) return;
    saving = true;
    layout.disabled = true;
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
  const find = $("diff-find"),
    findForm = $("diff-find-form"),
    findQuery = $("diff-find-query"),
    findCase = $("diff-find-case"),
    findWords = $("diff-find-words"),
    findLines = $("diff-find-lines"),
    findScope = $("diff-find-scope"),
    findCurrent = findScope.querySelector('option[value="current"]'),
    findFiles = $("diff-find-files"),
    findCount = $("diff-find-count"),
    findCountText = findCount.appendChild(document.createTextNode("")),
    findPrev = $("diff-find-prev"),
    findNext = $("diff-find-next");
  const readFindSelection = installFindSelection(content, find, $("diff-options-toggle"));
  let findHits = [],
    findIndex = -1,
    findTerm = "",
    findAnchor, revealedHit,
    findDiff,
    painted,
    incompleteFind = false,
    skippedRaw = false,
    limitedFind = false;
  const maxFindHits = 1000;
  const findLineTypes = {
    all: null,
    changed: ["added", "removed"],
    added: ["added"],
    removed: ["removed"],
  };

  function clearFind() {
    findForm.hidden = true;
    find.setAttribute("aria-expanded", "false");
    findQuery.value = "";
    findCase.checked = false;
    findWords.checked = false;
    findLines.value = "all";
    findScope.value = "all";
    findFiles.checked = false;
    findHits = [];
    findIndex = -1;
    findTerm = "";
    findAnchor = revealedHit = undefined;
    findDiff = painted = undefined;
    CSS.highlights?.delete("diff-find");
  }
  function openFind(fromToolbar = false) {
    const selection = findForm.hidden ? readFindSelection(fromToolbar) : null;
    panel.dispatchEvent(new Event("diffcontextchange"));
    if (selection) {
      const { text, range } = selection;
      const block = elementAt(range.startContainer)?.closest("pre.diff-patch");
      const info = blocks.get(block);
      const line = elementAt(range.startContainer)?.closest(".diff-line-text") ??
        (block?.dataset.layout === "raw" ? block : null);
      if (info && line?.contains(range.endContainer)) {
        const prefix = range.cloneRange();
        prefix.selectNodeContents(line);
        prefix.setEnd(range.startContainer, range.startOffset);
        const offset = prefix.toString().length;
        const lineIndex = Number(line.closest("[data-patch-line]")?.dataset.patchLine ?? 0);
        findQuery.value = text;
        collectFind();
        findIndex = Math.max(0, findHits.findIndex(hit =>
          hit.model === info.model && hit.lineIndex === lineIndex && hit.offset === offset));
      }
    }
    findForm.hidden = false;
    find.setAttribute("aria-expanded", "true");
    findQuery.focus();
    findQuery.select();
    paintFind(false);
  }
  function closeFind() {
    clearFind();
    (find.getClientRects().length ? find : $("diff-options-toggle")).focus({
      preventScroll: true,
    });
  }
  function findUsesFileList() {
    return findScope.value === "filtered" || findScope.value === "remaining";
  }
  function collectFind() {
    const term = findQuery.value;
    const old = relatedSearchQueries(findTerm, term, findCase.checked)
      ? findHits[findIndex] ?? findAnchor
      : undefined;
    findTerm = term;
    findDiff = diff;
    findHits = [];
    incompleteFind = skippedRaw = limitedFind = false;
    const lineTypes = findLineTypes[findLines.value];
    const scope = findScope.value;
    const includesPath = (path) => scope === "remaining"
      ? remainingPaths.has(path)
      : scope !== "filtered" || fileRows.get(path)?.li.hidden === false;
    const anchorModel = old && includesPath(old.path)
      ? refreshedFindModel(filesByPath.get(old.path), old.model)
      : undefined;
    const position = old && refreshedFindPosition(old, anchorModel);
    let oldPatchStart = -1, nextFileStart = -1;
    if (term && diff) {
      const visitMatches = compileLiteralSearch(term, {
        caseSensitive: findCase.checked,
        wholeWords: findWords.checked,
      });
      // Only a typed query scans patches. Stop at a bounded number of locations.
      const paths = scope === "current" ? [selectedPath] : [
        ...diff.files.map((file) => file.path),
        ...(diff.other.length ? [null] : []),
      ];
      const perFile = findFiles.checked;
      search: for (const path of paths) {
        if (!includesPath(path)) {
          if (old && path === old.path) nextFileStart = findHits.length;
          continue;
        }
        for (const model of filesByPath.get(path)?.models ?? []) {
          // Keep the patch's position even if the filter skips all its lines.
          if (model === anchorModel) oldPatchStart = findHits.length;
          const { text, lines } = model.patch;
          if (
            !text ||
            model.kind === "binary" ||
            (!lines &&
              /^(?:Binary files .* differ|GIT binary patch|File content omitted:)/m.test(
                text,
              ))
          ) {
            incompleteFind = true;
            continue;
          }
          const raw = !lines;
          if (lineTypes && raw) {
            skippedRaw = true;
            continue;
          }
          const source = lines ?? [{ text }];
          for (const [lineIndex, line] of source.entries()) {
            if (lineTypes && !lineTypes.includes(line.type)) continue;
            visitMatches(line.text, (start, end) => {
              if (findHits.length === maxFindHits) {
                limitedFind = true;
                return false;
              }
              findHits.push({
                path,
                model,
                lineIndex,
                raw,
                offset: start,
                length: end - start,
              });
              return !perFile;
            });
            if (limitedFind) break search;
            if (perFile && findHits.at(-1)?.path === path) continue search;
          }
        }
      }
    }
    findAnchor = findHits.length ? undefined : old;
    findIndex = 0;
    if (!old) return;
    const retained = findHits.findIndex((item) => {
      if (findFiles.checked) return item.path === old.path;
      if (!position || item.model !== anchorModel || item.lineIndex !== position.lineIndex) return false;
      const oldEnd = position.offset + old.length;
      const end = item.offset + item.length;
      return (item.offset <= position.offset && end >= oldEnd) ||
        (item.offset >= position.offset && end <= oldEnd);
    });
    if (retained >= 0) {
      findIndex = retained;
      return;
    }
    if (nextFileStart >= 0 && nextFileStart < findHits.length) {
      findIndex = nextFileStart;
      return;
    }
    if (oldPatchStart < 0 || !position) return;
    for (let i = oldPatchStart; i < findHits.length; i++) {
      const hit = findHits[i];
      if (hit.model !== anchorModel || hit.lineIndex > position.lineIndex ||
          (hit.lineIndex === position.lineIndex && hit.offset >= position.offset)) {
        findIndex = i;
        return;
      }
    }
  }
  function findHitNeedsReveal(hit) {
    return hit.model !== revealedHit?.model || hit.lineIndex !== revealedHit.lineIndex ||
      hit.offset !== revealedHit.offset || folded.has(hit.path) ||
      !groups.get(hit.path)?.cards.get(hit.model.key)?.block;
  }
  function paintFind(reveal) {
    if (findForm.hidden) return;
    if (findDiff !== diff) collectFind();
    const hit = findHits[findIndex];
    for (const [button, direction] of [[findPrev, "Previous"], [findNext, "Next"]]) {
      button.disabled = !hit || (findFiles.checked && findHits.length === 1 &&
        (!findUsesFileList() || reveal || !findHitNeedsReveal(hit)));
      const label = direction + (findFiles.checked ? " matching file" : " match");
      if (button.title !== label) {
        button.title = label;
        button.setAttribute("aria-label", label);
      }
    }
    const partial =
      !reviewComplete || incompleteFind || gitReview?.warnings.length;
    const where = partial ? " in loaded changes" : "";
    const skipped = skippedRaw ? " · raw patches skipped" : "";
    const total = limitedFind ? `${maxFindHits}+` : findHits.length;
    const unit = findFiles.checked ? (total === 1 ? " file" : " files") : "";
    const caption = findQuery.value
      ? (hit ? `${findIndex + 1} of ${total}${unit}` : "No matches") + where + skipped
      : "";
    if (findCountText.data !== caption) findCountText.data = caption;
    const sourceLine = hit?.model.patch.lines?.[hit.lineIndex];
    const position =
      sourceLine?.newLine != null
        ? `after line ${sourceLine.newLine}`
        : sourceLine?.oldLine != null
          ? `before line ${sourceLine.oldLine}`
          : "";
    const description = hit
      ? [caption, hit.path ?? "Other changes", position]
          .filter(Boolean)
          .join(", ")
      : caption;
    if (findCount.getAttribute("aria-label") !== description)
      findCount.setAttribute("aria-label", description);
    if (!hit) {
      CSS.highlights?.delete("diff-find");
      painted = revealedHit = undefined;
      return;
    }
    const { path, model } = hit;
    if (reveal) {
      revealedHit = hit;
      if (reference !== null && reference !== path) select(path);
      if (folded.delete(path)) redraw();
    }
    const card = groups.get(path)?.cards.get(model.key);
    if (card && reveal) mount(card, true);
    const block = card?.block;
    if (painted?.hit === hit && painted.block === block && !reveal) return;
    CSS.highlights?.delete("diff-find");
    painted = { hit, block };
    if (!block) return;
    const line = hit.raw ? block : blocks.get(block).lineBodies[hit.lineIndex];
    if (!line) return;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    const range = new Range();
    let start = hit.offset,
      end = start + hit.length;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (start >= 0 && start < node.length) range.setStart(node, start);
      if (end <= node.length) {
        range.setEnd(node, end);
        if (CSS.highlights)
          CSS.highlights.set("diff-find", new Highlight(range));
        if (reveal) revealViewerRange(range, details);
        break;
      }
      start -= node.length;
      end -= node.length;
    }
  }
  function stepFind(delta) {
    if (findNext.disabled) return;
    if (findUsesFileList() && findHitNeedsReveal(findHits[findIndex])) {
      paintFind(true);
      return;
    }
    findIndex = (findIndex + delta + findHits.length) % findHits.length;
    paintFind(true);
  }
  function refreshFind() {
    collectFind();
    paintFind(true);
  }
  find.onclick = (event) => (findForm.hidden ? openFind(event.detail > 0) : closeFind());
  $("diff-find-close").onclick = closeFind;
  findQuery.oninput = refreshFind;
  findFiles.onchange = findWords.onchange = findCase.onchange =
    findLines.onchange = findScope.onchange = refreshFind;
  findForm.onkeydown = (event) => {
    if (event.key !== "Enter" || event.target.tagName !== "INPUT" || isCompositionKey(event))
      return;
    event.preventDefault();
    stepFind(event.shiftKey ? -1 : 1);
  };
  findPrev.onclick = () => stepFind(-1);
  findForm.onsubmit = (event) => {
    event.preventDefault();
    stepFind(1);
  };
  document.addEventListener("keydown", (event) => {
    if (
      !isVisible() ||
      (!panel.contains(event.target) && (event.target !== document.body || isInline())) ||
      event.defaultPrevented ||
      isCompositionKey(event)
    )
      return;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "f"
    ) {
      event.preventDefault();
      openFind();
    } else if (
      event.key === "Escape" &&
      !findForm.hidden &&
      !panel.dataset.mobileMenu
    ) {
      event.preventDefault();
      closeFind();
    }
  });

  layout.onchange = () => saveDisplay({ diffLayout: layout.value });
  filter.oninput = changeType.onchange = () => {
    filterFiles();
    if (findUsesFileList()) {
      collectFind();
      // Keep the picker open while the user edits its filters.
      paintFind(false);
    }
  };
  const visibleFileSelector = "li:not([hidden]) > button[data-path]";
  function matchingButtons() {
    return matchingFileButtons ??= Array.from(list.querySelectorAll(visibleFileSelector));
  }
  copyPaths.onclick = () => {
    const query = filter.value, kind = changeType.value, scope = reviewKey;
    const current = () => isVisible() && threadId === getState().selectedId &&
      reviewKey === scope && filter.value === query && changeType.value === kind;
    if (copyPaths.disabled || !current()) return;
    const paths = matchingButtons().map((button) => button.dataset.path);
    const json = paths.some((path) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(path));
    void copyText(
      json ? JSON.stringify(paths) : paths.join("\n"),
      `${paths.length} file ${paths.length === 1 ? "path" : "paths"} copied${json ? " as JSON" : ""}`,
      json ? "Copy these file paths as JSON" : "Copy these file paths",
      true, current,
    );
  };
  filter.onkeydown = list.onkeydown = (event) => {
    if (
      event.defaultPrevented ||
      isCompositionKey(event) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
    const { key, target } = event;
    const fromFilter = target === filter;
    if (fromFilter) {
      if (!["ArrowDown", "ArrowUp", "Enter"].includes(key)) return;
      if (key === "Enter" && !filter.value.trim() && !changeType.value) return;
    } else if (
      !target.matches("button[data-path]") ||
      !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)
    ) {
      return;
    }

    let next;
    if (key === "Home" || (fromFilter && key !== "ArrowUp")) {
      next = list.querySelector(visibleFileSelector);
    } else {
      const buttons = matchingButtons();
      if (fromFilter || key === "End") next = buttons.at(-1);
      else {
        const index = buttons.indexOf(target);
        const step = key === "ArrowDown" ? 1 : -1;
        next = buttons[index + step] ?? target;
      }
    }
    if (!next) return;
    event.preventDefault();
    if (key !== "Enter") next.focus();
    else if (!event.repeat) next.click();
  };
  function patchViewportTop() {
    return (
      details.getBoundingClientRect().top +
      details.clientTop +
      parseFloat(getComputedStyle(details).paddingTop)
    );
  }
  function jump(node, top = patchViewportTop()) {
    const heading = node.closest(".diff-file").firstElementChild;
    const start = top + heading.getBoundingClientRect().height;
    details.scrollTop = Math.floor(
      details.scrollTop + node.getBoundingClientRect().top - start,
    );
  }
  function firstVisibleHunk(top) {
    for (let first = 0; first < hunks.length;) {
      const { card } = hunks[first];
      const count = card.info.model.hunks.length;
      const heading = card.node.closest(".diff-file").firstElementChild;
      const start = top + heading.getBoundingClientRect().height;
      const bounds = card.node.getBoundingClientRect();
      if (bounds.bottom > start) {
        if (bounds.top >= start) return first;
        mount(card, true);
        // Hunk headers remain in vertical order in both patch layouts.
        let low = 0;
        let high = count;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          if (card.markers[mid].getBoundingClientRect().top < start)
            low = mid + 1;
          else high = mid;
        }
        if (low < count) return first + low;
      }
      first += count;
    }
    return hunks.length;
  }
  function moveHunk(direction) {
    if (!hunks.length) return;
    const top = patchViewportTop();
    const previous = hunks[hunkIndex];
    const marker = previous?.card.markers?.[previous.index];
    // Mounting deferred patches can change scrollTop without moving the hunk on screen.
    const stillAtHunk =
      lastScroll !== undefined &&
      (lastScroll === details.scrollTop ||
        (marker &&
          Math.abs(
            marker.getBoundingClientRect().top - top - lastMarkerOffset,
          ) < 1));
    if (!stillAtHunk) {
      const boundary = firstVisibleHunk(top);
      hunkIndex = direction > 0 ? boundary : boundary - 1;
    } else hunkIndex += direction;
    hunkIndex = (hunkIndex + hunks.length) % hunks.length;
    const { card, index } = hunks[hunkIndex];
    mount(card, true);
    const target = card.markers[index];
    jump(target, top);
    target.focus({ preventScroll: true });
    lastScroll = details.scrollTop;
    lastMarkerOffset = target.getBoundingClientRect().top - top;
  }
  $("diff-prev-hunk").onclick = () => moveHunk(-1);
  $("diff-next-hunk").onclick = () => moveHunk(1);
  panel.addEventListener("keydown", (event) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isCompositionKey(event) ||
      event.target.closest(
        "input, textarea, select, [contenteditable=true], [role=menu]",
      )
    )
      return;
    const key = event.key.toLowerCase();
    if (!hunks.length || (key !== "n" && key !== "p")) return;
    event.preventDefault();
    moveHunk(key === "n" ? 1 : -1);
  });

  function select(path, turn = turnScope ? turnId : null, scope = turnScope) {
    if (path !== null) {
      folded.delete(path);
      lastSelection = undefined;
    }
    lastScroll = undefined;
    const same = path === reference && turn === turnId && scope === turnScope;
    show(path, turn, scope, git);
    if (same) panel.dispatchEvent(new Event("diffcontextchange"));
    if (!isInline()) onSelect?.(path, turn, scope, ...(git ? [git] : []));
  }
  list.onclick = (event) => {
    const target = event.target.closest("button[data-path]");
    if (target) select(target.dataset.path);
  };
  all.onclick = () => select(null, null, null);
  foldAll.onclick = () => {
    const collapse = [...groups.keys()].some((path) => !folded.has(path));
    for (const path of groups.keys()) {
      if (collapse) folded.add(path);
      else folded.delete(path);
    }
    redraw();
    panel.dispatchEvent(new Event("diffcontextchange"));
  };
  $("diff-this-turn").onclick = () => select(null, turnId, "turn");
  $("diff-popout").onclick = () =>
    onPopOut(reference, turnId, turnScope, git, recordedLink());
  function dismiss() {
    if (!expandedInline) return onClose();
    expandedInline = false;
    if (!duoSlot || threadId !== getState()?.selectedId) return close();
    panel.close();
    presentInline(true);
    $("diff-fullscreen").focus({ preventScroll: true });
    sync();
  }
  $("diff-close").onclick = dismiss;
  panel.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  $("diff-retry").onclick = () => {
    const state = getState();
    if (state.selectedId !== threadId) return;
    if (state.threadLoadError && !state.thread) {
      registryOwner = undefined;
      return retryThread(threadId);
    }
    if (git) return refreshGit();
    failure = "";
    sync();
  };

  function clearOpaqueViewed() {
    for (const path of viewed) {
      if (filesByPath.get(path)?.identifiable === false) {
        viewed.delete(path);
        folded.delete(path);
      }
    }
  }
  function close() {
    if (!isVisible() && !parked) return;
    const restoreFocus = panel.open;
    parked = false;
    expandedInline = false;
    clearFind();
    clearOpaqueViewed();
    if (picker.open) picker.close();
    clearPick();
    job = null;
    restoring = new WeakSet();
    threadId = null;
    git = null;
    resetGit();
    registryJob = registry = registryOwner = null;
    registryError = "";
    if (isInline()) presentInline(false);
    else if (panel.open) panel.close();
    reading.reset();
    remainingList.replaceChildren();
    viewedList.replaceChildren();
    content.replaceChildren();
    fileRows.clear();
    matchingFileButtons = undefined;
    remainingPaths.clear();
    groups.clear();
    observer?.disconnect();
    for (const path of filesByPath.keys())
      if (!viewed.has(path)) filesByPath.delete(path);
    hunks = [];
    filter.value = changeType.value = "";
    $("diff-display-error").hidden = true;
    lastTurns = diff = undefined;
    if (restoreFocus) {
      if (opener?.isConnected && opener.getClientRects().length)
        opener.focus({ preventScroll: true });
      else if ($("show-diff").getClientRects().length)
        $("show-diff").focus({ preventScroll: true });
    }
    opener = null;
  }

  function show(path = null, turn = null, scope = null, requestedGit = null, routed = false, link = null) {
    const state = getState();
    if (!state?.selectedId) return;
    if (parked || (isVisible() && threadId !== state.selectedId)) close();
    if (routed && isInline()) expand(true);
    const gitChanged =
      git?.root !== requestedGit?.root || git?.mode !== requestedGit?.mode;
    if (gitChanged) {
      git = requestedGit;
      resetGit();
      sourceOptions();
      filter.value = changeType.value = "";
    }
    if (git) turn = null;
    scope = !git && scope === "turn" && turn ? "turn" : null;
    const changed =
      gitChanged ||
      !isVisible() ||
      path !== reference ||
      turn !== turnId ||
      scope !== turnScope ||
      link !== requestedPick;
    const scopedTurn = git
      ? JSON.stringify(["git", git.root, git.mode])
      : scope
        ? turn
        : null;
    if (reviewThread !== state.selectedId || reviewScope !== scopedTurn) {
      clearFind();
      clearOpaqueViewed();
      if (reviewThread === state.selectedId) {
        for (const path of filesByPath.keys())
          if (!viewed.has(path)) filesByPath.delete(path);
        reviewScopes.set(reviewScope, {
          filesByPath,
          folded,
          viewed,
          gitBaseline,
        });
        if (reviewScopes.size > 8)
          reviewScopes.delete(reviewScopes.keys().next().value);
      } else reviewScopes.clear();
      ({ filesByPath, folded, viewed, gitBaseline } = reviewScopes.get(
        scopedTurn,
      ) ?? {
        filesByPath: new Map(),
        folded: new Set(),
        viewed: new Set(),
      });
      groups.clear();
      observer?.disconnect();
      reviewThread = state.selectedId;
      reviewScope = scopedTurn;
      reviewKey = JSON.stringify([
        state.mainId,
        reviewThread,
        git ? "worktree" : "session",
        scopedTurn,
      ]);
      restoring = new WeakSet();
      lastTurns = diff = undefined;
      job = null;
      failure = "";
    }
    if (!isVisible()) {
      threadId = state.selectedId;
      opener = document.activeElement;
      lastSelection = undefined;
      failure = "";
      if (duoSlot && !routed) presentInline(true);
      else panel.showModal();
    }
    reference = path;
    turnId = turn;
    turnScope = scope;
    requestedPick = link;
    if (changed) {
      clearPick();
      if (link !== null && !git) pendingPick = { target: readPickLink(link) };
      lastSelection = undefined;
      pendingJump = Boolean(turn && !scope);
      openSelected = path !== null;
      hunkIndex = -1;
      lastScroll = undefined;
      details.scrollTop = 0;
    }
    sync();
    if (changed) panel.dispatchEvent(new Event("diffcontextchange"));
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
    const occurrences = new Map();
    const byKey = new Map();
    let unchanged = before?.models.length === patches.length;
    let added = 0,
      removed = 0,
      countable = false,
      partial = false;
    const models = patches.map((patch, i) => {
      const occurrence = occurrences.get(patch.turnId) ?? 0;
      occurrences.set(patch.turnId, occurrence + 1);
      const key = `${patch.turnId}/${occurrence}`;
      const old = before?.byKey.get(key);
      const same = old && samePatch(old, patch, patch.text);
      if (!same || before?.models[i] !== old) unchanged = false;
      const model = same
        ? old
        : {
            key,
            turnId: patch.turnId,
            itemId: patch.itemId,
            kind: patch.kind,
            oldPath: patch.oldPath,
            newPath: patch.newPath,
            patch: parsePatch(patch.text, patch.kind),
          };
      if (!same) {
        model.hunks =
          model.patch.lines?.filter((line) => line.type === "hunk") ?? [];
        model.lineCount = model.patch.lines?.length ?? 0;
      }
      byKey.set(key, model);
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
      byKey,
      kinds: new Set(models.map(({ kind }) => kind === "binary" || kind === "mode" ? "update" : kind)),
      identifiable: models.length > 0 && models.every(identifiablePatch),
      counts: countable ? { added, removed, partial } : null,
    };
    filesByPath.set(path, file);
    if (viewed.delete(path) || (before && edits.has(reviewKey + "\n" + path))) {
      folded.delete(path);
      remember(path, file, false);
    }
    return file;
  }

  function updateAdvance(group, path) {
    if (!group.advance) return;
    const seen = viewed.has(path);
    const hasNext = remainingPaths.has(path)
      ? remainingPaths.size > 1
      : remainingPaths.size > 0;
    group.advance.hidden = group.changes.hidden || (seen && !hasNext);
    setText(
      group.advance,
      seen
        ? "Next unviewed file"
        : hasNext
          ? "Mark viewed & next"
          : "Mark viewed",
    );
  }
  function setFileViewed(path, checked) {
    viewedFilesChanged ||= viewed.has(path) !== checked;
    if (checked) {
      viewed.add(path);
      folded.add(path);
    } else {
      viewed.delete(path);
      folded.delete(path);
    }
    remember(path, filesByPath.get(path), checked);
  }
  function advance(path) {
    const files = diff.files;
    const index = files.findIndex((f) => f.path === path);
    if (index < 0) return;
    setFileViewed(path, true);
    remainingPaths.delete(path);
    const next =
      files.find((f, i) => i > index && remainingPaths.has(f.path)) ??
      files.find((f) => remainingPaths.has(f.path));
    if (next) {
      select(next.path);
      groups.get(next.path)?.toggle.focus({ preventScroll: true });
    } else {
      redraw();
      groups.get(path)?.toggle.focus({ preventScroll: true });
    }
  }
  function filterFiles() {
    matchingFileButtons = undefined;
    const terms = foldPathText(filter.value).match(/\S+/gu) ?? [];
    const kind = changeType.value;
    const matchesPath = (name) => terms.every((term) => name.includes(term));
    remainingPaths.clear();
    let seen = 0;
    for (const [path, { li, searchPaths }] of fileRows) {
      const matches =
        (!kind || filesByPath.get(path).kinds.has(kind)) &&
        (!terms.length || searchPaths.some(matchesPath));
      li.toggleAttribute("hidden", !matches);
      if (!matches) continue;
      if (viewed.has(path)) seen++;
      else remainingPaths.add(path);
    }
    setText($("diff-remaining-count"), String(remainingPaths.size));
    setText($("diff-viewed-count"), String(seen));
    copyPaths.disabled = !copyText || (!remainingPaths.size && !seen);
    setText(copyPaths, !reviewComplete || gitReview?.warnings.length ? "Copy loaded paths" : "Copy paths");
    remainingList.parentElement.hidden = !remainingPaths.size;
    viewedList.parentElement.hidden = !seen;
    const status = $("diff-filter-empty");
    status.hidden = (!kind && !terms.length) || remainingPaths.size > 0;
    if (!status.hidden)
      setText(
        status,
        seen ? "All matching files viewed." : "No matching files",
      );
    for (const [path, group] of groups) updateAdvance(group, path);
  }
  function fileList(files, selected) {
    const wanted = new Set(),
      remaining = [],
      seen = [];
    for (const { path, aliases, formerPaths } of files) {
      wanted.add(path);
      let row = fileRows.get(path);
      if (!row) {
        const li = element("li");
        const button = element("button");
        button.type = "button";
        button.dataset.path = path;
        button.setAttribute("aria-label", path);
        button.append(pathLabel(path), element("span", "diff-stats"));
        li.append(button);
        row = { li };
        fileRows.set(path, row);
      }
      const { li } = row;
      const button = li.firstElementChild;
      const paths = formerPaths ? [...new Set([...aliases, ...formerPaths])] : aliases;
      if (
        row.paths?.length !== paths.length ||
        paths.some((name, index) => name !== row.paths[index])
      ) {
        row.paths = paths;
        row.searchPaths = paths.map(foldPathText);
        const former = paths.filter((name) => name !== path);
        row.formerNames = former.length ? "Formerly " + former.join(", ") : "";
        button.title = row.formerNames ? path + "\n" + row.formerNames : path;
      }
      button.setAttribute("aria-pressed", String(selected === path));
      const isViewed = viewed.has(path);
      if (isViewed !== button.hasAttribute("data-viewed")) {
        button.toggleAttribute("data-viewed", isViewed);
        if (findScope.value === "remaining" && !li.hidden) findDiff = undefined;
      }
      stats(button.lastElementChild, filesByPath.get(path).counts);
      button.setAttribute(
        "aria-description",
        [
          isViewed ? "Viewed" : "",
          row.formerNames,
          filesByPath.get(path).counts && button.lastElementChild.title,
        ]
          .filter(Boolean)
          .join(". "),
      );
      (isViewed ? seen : remaining).push(li);
    }
    for (const path of fileRows.keys())
      if (!wanted.has(path)) fileRows.delete(path);
    const focused =
      list.contains(document.activeElement) && document.activeElement;
    order(remainingList, remaining);
    order(viewedList, seen);
    filterFiles();
    if (
      focused &&
      focused !== document.activeElement &&
      focused.checkVisibility()
    )
      focused.focus({ preventScroll: true });
  }

  function redraw() {
    lastSelection = undefined;
    sync();
  }
  function mount(card, navigate = false) {
    if (card.block || !card.patch.text) return;
    if (
      !navigate &&
      card.placeholder &&
      (picked?.block === card.placeholder || selectionTouches(card.placeholder))
    )
      return;
    const focused = card.placeholder?.contains(document.activeElement);
    const lineBodies = [];
    const block = renderPatch(card.patch, card.display, lineBodies);
    blocks.set(block, { ...card.info, lineBodies });
    block.setAttribute("aria-describedby", "diff-line-keys");
    block.setAttribute("aria-label", card.label);
    if (card.placeholder) card.placeholder.replaceWith(block);
    else card.node.append(block);
    card.placeholder = null;
    card.block = block;
    card.markers = block.querySelectorAll(".diff-hunk-start");
    block.scrollLeft = card.scroll ?? 0;
    if (focused) block.focus({ preventScroll: true });
  }
  function defer(card) {
    if (card.placeholder || !card.patch.text) return;
    const block = card.block;
    if (block) {
      if (
        picked?.block === block ||
        block.contains(document.activeElement) ||
        selectionTouches(block)
      )
        return;
      card.height = block.getBoundingClientRect().height;
      card.scroll = block.scrollLeft;
    }
    const box = element(
      "pre",
      "diff diff-patch diff-deferred",
      card.patch.text,
    );
    box.dataset.layout = "raw";
    box.tabIndex = 0;
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", card.label);
    blocks.set(box, card.info);
    const lines =
      card.display === "split" && card.patch.rows
        ? card.patch.rows.length
        : card.lineCount;
    box.style.contentVisibility = "auto";
    const estimate = card.height
      ? `${card.height}px`
      : `min(1000000px, calc(6px + ${lines}lh))`;
    box.style.containIntrinsicBlockSize = `auto ${estimate}`;
    // Raw text is immediately readable while scrolling. Keyboard focus opens the decorated version too.
    box.onfocus = () => mount(card);
    if (block) block.replaceWith(box);
    else card.node.append(box);
    card.placeholder = box;
    card.block = null;
    card.markers = null;
  }
  function selectionTouches(node) {
    const selection = document.getSelection();
    return Boolean(
      selection &&
        !selection.isCollapsed &&
        (node.contains(selection.anchorNode) ||
          node.contains(selection.focusNode)),
    );
  }
  function release(group) {
    if (!group) return;
    for (const card of group.cards.values())
      if (observer) observer.unobserve(card.node);
    group.changes.replaceChildren();
    group.cards.clear();
  }
  function changeGroup(path, file, ordinals, display) {
    let group = groups.get(path);
    if (!group) {
      const node = element("section", "diff-file");
      const header = element("header", "diff-file-heading");
      const title = element("h3");
      const toggle = element("button", "diff-file-toggle");
      toggle.type = "button";
      if (path) {
        toggle.title = path;
        toggle.setAttribute("aria-label", path);
      }
      toggle.append(
        pathLabel(
          path ?? (git ? "Other Git changes" : "Other recorded changes"),
        ),
      );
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
          setFileViewed(path, check.checked);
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
      let advanceButton;
      if (check) {
        advanceButton = element("button", "diff-review-next");
        advanceButton.type = "button";
        advanceButton.onclick = () => advance(path);
        node.append(advanceButton);
      }
      group = {
        node,
        changes,
        cards: new Map(),
        toggle,
        check,
        stat,
        advance: advanceButton,
      };
      groups.set(path, group);
    }
    group.toggle.setAttribute("aria-expanded", String(!folded.has(path)));
    group.changes.hidden = folded.has(path);
    updateAdvance(group, path);
    if (group.check) group.check.checked = viewed.has(path);
    stats(group.stat, file.counts);
    if (group.changes.hidden) {
      release(group);
      return group.node;
    }
    const cards = new Map();
    for (const model of file.models) {
      const { key, turnId, kind, patch, oldPath, newPath, lineCount } = model;
      let card = group.cards.get(key);
      if (!card) {
        const node = element("section", "diff-edit");
        if (turnId != null) node.dataset.turnId = turnId;
        const header = element("div", "diff-edit-heading");
        const kind = element("span", "diff-kind");
        const ordinal = element("span", "diff-turn");
        header.append(kind, ordinal);
        node.append(header);
        card = { node, kind, ordinal };
        cardNodes.set(node, card);
      }
      card.kind.dataset.kind = kind || "other";
      setText(card.kind, changeKinds[kind] || "Change");
      const ordinal = ordinals.get(turnId);
      setText(card.ordinal, git ? "Git" : ordinal ? `Turn ${ordinal}` : "Turn");
      card.ordinal.title = git ? git.root : turnId;
      card.label = `Diff${path ? ` for ${path}` : ""} ${git ? `in ${git.root}` : `in turn ${ordinal ?? turnId}`}${display === "split" && patch.lines ? ", before on the left and after on the right" : ""}`;
      if (card.patch !== patch || card.display !== display) {
        card.scroll = card.block?.scrollLeft ?? card.scroll;
        const focused = card.block?.contains(document.activeElement);
        card.block?.remove();
        card.placeholder?.remove();
        card.block = card.placeholder = null;
        card.height = 0;
        card.patch = patch;
        card.lineCount = lineCount;
        card.display = display;
        card.info = {
          model,
          groupPath: path,
          patch,
          turnId,
          path: newPath ?? oldPath ?? path,
          oldPath: oldPath ?? null,
          newPath: newPath ?? null,
        };
        if (focused) mount(card);
        if (focused) card.block?.focus({ preventScroll: true });
      }
      if (!windowed || !patch.lines) mount(card);
      else if (!card.block) defer(card);
      if (observer && patch.lines) {
        if (windowed) observer.observe(card.node);
        else observer.unobserve(card.node);
      }
      card.block?.setAttribute("aria-label", card.label);
      cards.set(key, card);
    }
    for (const [key, card] of group.cards) {
      if (!cards.has(key) && observer) observer.unobserve(card.node);
    }
    group.cards = cards;
    order(
      group.changes,
      Array.from(cards.values(), (card) => card.node),
    );
    return group.node;
  }

  function sync() {
    const state = getState();
    if (parked && (threadId !== state?.selectedId || state.sessionUnavailable)) close();
    if (duoSlot && !panel.open) {
      if (
        !state?.selectedId || state.sessionUnavailable ||
        state.thread?.id !== state.selectedId
      ) {
        if (isInline()) close();
        return;
      }
      if (parked) {
        parked = false;
        presentInline(true);
      } else if (!isInline() || threadId !== state.selectedId) return show();
    }
    if (!isVisible()) return;
    if (state?.selectedId !== threadId) return close();
    const connected = state.connection === "connected";
    const confirmed =
      connected && state.thread?.id === threadId && !state.loadingThread;
    if (confirmed) loadGit(threadId);
    else if (registryOwner !== undefined) {
      registryOwner = undefined;
      registry = registryJob = null;
      registryError = "";
      resetGit();
      sourceOptions();
    }
    setText($("diff-title"), git ? "Worktree diff" : "Session diff");
    source.parentElement.hidden = !listWorktrees;
    source.disabled = findSource.disabled = !confirmed || Boolean(registryJob);
    compare.parentElement.hidden = !git;
    compare.value = git?.mode ?? "branch";
    compare.disabled = !confirmed;
    $("diff-git-refresh").hidden = !git && !registryError;
    $("diff-git-refresh").disabled =
      !confirmed || Boolean(registryJob || gitJob);
    download.hidden = !git;
    download.disabled = !downloadable();
    download.title = gitReview?.warnings.length
      ? "Some changes were omitted from this comparison"
      : "Save all files in this worktree comparison";
    const warn = $("diff-git-warnings"),
      warnings = gitReview?.warnings ?? [];
    $("diff-git-source-info").hidden = !git;
    if (git) {
      setText($("diff-git-comparison"), compare.selectedOptions[0]?.label ?? "Git comparison");
      const meta = gitReview
        ? [
            gitReview.branch || "Detached HEAD",
            gitReview.baseLabel,
            gitReview.baseOid,
          ]
            .filter(Boolean)
            .join(" · ")
        : "";
      setText(
        gitInfo,
        [git.root || "Invalid worktree", meta].filter(Boolean).join(" · "),
      );
      setText(warn, warnings.join(" "));
      warn.hidden = !warnings.length;
    }
    const cwd = git ? git.root : state.thread?.cwd;
    const input = git ? (gitModel ?? noChanges) : state.turns;
    const prefs = state.preferences;
    const mode = prefs?.diffLayout ?? "auto";
    const display =
      mode === "auto" ? (!duoSlot && wide.matches ? "split" : "unified") : mode;
    const layoutChanged = panel.dataset.layout !== display;
    panel.dataset.layout = display;
    reading.sync();
    layout.disabled =
      saving ||
      !prefs ||
      Boolean(state.preferencesError) ||
      state.connection !== "connected";
    if (!saving) layout.value = mode;
    const complete =
      confirmed &&
      (git
        ? Boolean(gitReview)
        : !state.hasOlderTurns ||
          (turnScope && state.turns.some((turn) => turn.id === turnId)));
    const sameInput = lastTurns === input || (!git && continuedItemOutput(lastTurns, input));
    const inputChanged = !diff || !sameInput || lastCwd !== cwd;
    const next = inputChanged ? (git ? input : getDiff(state, turnScope ? turnId : null)) : diff;
    const changed =
      next !== diff ||
      // Loading earlier turns can change a scoped patch's ordinal.
      (turnScope && inputChanged) ||
      lastCwd !== cwd ||
      confirmed !== reviewConfirmed ||
      complete !== reviewComplete;
    if (complete && !reviewComplete) restoring = new WeakSet();
    reviewConfirmed = confirmed;
    reviewComplete = complete;
    const anchor =
      changed && lastSelection === reference && !pendingJump
        ? readingAnchor(details, picked?.rows)
        : null;
    diff = next;
    lastTurns = input;
    lastCwd = cwd;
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
        if (confirmed) restore(file.path, record);
        if (record.counts) {
          added += record.counts.added;
          removed += record.counts.removed;
          countable = true;
          partial ||= record.counts.partial;
        } else partial = true;
      }
      if (other.length) present.add(null);
      for (const path of new Set([...filesByPath.keys(), ...folded]))
        if ((!git || gitReview) && !present.has(path)) {
          release(groups.get(path));
          if (viewed.delete(path) || (complete && bookmarks.any))
            remember(path, filesByPath.get(path), false);
          filesByPath.delete(path);
          folded.delete(path);
          groups.delete(path);
        }
      if (complete && (!git || !gitReview.warnings.length) && bookmarks.any) {
        const visit = restoring,
          snapshot = diff;
        const records = files.map(({ path }) => [path, filesByPath.get(path)]);
        void bookmarks
          .prune(
            reviewKey,
            records,
            () => isVisible() && diff === snapshot && visit === restoring,
          )
          .catch(() => {});
      }
      stats(
        $("diff-total-stats"),
        countable ? { added, removed, partial } : null,
      );
    }
    let revealFind = false;
    const refreshFileList = changed || viewedFilesChanged;
    if (refreshFileList || layoutChanged || lastSelection !== reference) {
      const selected =
        reference === null
          ? null
          : (turnId &&
              resolveDiffFile?.(files, reference, cwd, true, turnId)) ||
            files.find((file) => file.path === reference) ||
            resolveDiffFile?.(files, reference, cwd, false, turnId);
      const path = selected?.path ?? reference;
      const previousPath = selectedPath;
      if (findScope.value === "current" && path !== previousPath) {
        findDiff = undefined;
        revealFind = path !== null;
      }
      selectedPath = path;
      findCurrent.disabled = path === null;
      if (findCurrent.disabled && findScope.value === "current") findScope.value = "all";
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
      if (refreshFileList) {
        viewedFilesChanged = false;
        fileList(files, selected?.path);
      } else if (path !== previousPath) {
        fileRows.get(previousPath)?.li.firstElementChild.setAttribute("aria-pressed", "false");
        fileRows.get(path)?.li.firstElementChild.setAttribute("aria-pressed", "true");
      }
      const ordinals = new Map(
        git ? [] : state.turns.map((turn, i) => [turn.id, i + 1]),
      );
      const visible = reference === null ? files : selected ? [selected] : [];
      const visiblePaths = new Set(visible.map((file) => file.path));
      if (reference === null && other.length) visiblePaths.add(null);
      const foldFocused = document.activeElement === foldAll;
      foldAll.hidden = visiblePaths.size < 2;
      if (!foldAll.hidden)
        setText(
          foldAll,
          [...visiblePaths].some((path) => !folded.has(path))
            ? "Collapse all files"
            : "Expand all files",
        );
      for (const [path, group] of groups)
        if (!visiblePaths.has(path)) {
          release(group);
          groups.delete(path);
        }
      let lineCount = 0;
      for (const path of visiblePaths) {
        if (!folded.has(path))
          for (const model of filesByPath.get(path).models)
            lineCount += model.lineCount;
      }
      windowed = Boolean(observer && lineCount > RENDERED_PATCH_LINES);
      const nodes = visible.map((file) =>
        changeGroup(file.path, filesByPath.get(file.path), ordinals, display),
      );
      if (reference === null && other.length)
        nodes.push(changeGroup(null, filesByPath.get(null), ordinals, display));
      order(content, nodes);
      if (foldFocused && foldAll.hidden) {
        if (panel.dataset.mobileMenu === "options")
          panel.dispatchEvent(new Event("diffcontextchange"));
        else
          (nodes[0]?.querySelector(".diff-file-toggle") ?? $("diff-close")).focus({
            preventScroll: true,
          });
      }
      const previousHunk = hunks[hunkIndex];
      hunks = [];
      for (const path of visiblePaths) {
        const group = groups.get(path);
        if (group.changes.hidden) continue;
        for (const model of filesByPath.get(path).models) {
          const card = group.cards.get(model.key);
          for (const [index, line] of model.hunks.entries())
            hunks.push({ card, index, header: line.text });
        }
      }
      hunkIndex = hunks.findIndex(
        (entry) =>
          previousHunk?.card === entry.card &&
          previousHunk.header === entry.header,
      );
      if (hunkIndex < 0) lastScroll = undefined;
      $("diff-prev-hunk").disabled = $("diff-next-hunk").disabled =
        !hunks.length;
      const review = $("diff-review-progress");
      review.hidden = !files.length;
      setText(review, `${viewed.size}/${files.length} viewed`);
      const missing = reference !== null && !selected;
      $("diff-missing-file").hidden = !missing;
      if (missing) setText($("diff-missing-file"), reference);
      setText(
        empty,
        missing
          ? git
            ? "No Git patch for this file in this comparison."
            : "No recorded diff for this file."
          : git
            ? warnings.length
              ? "No file patches were returned."
              : "No changes in this Git comparison."
            : turnScope
              ? "No file changes recorded for this turn."
              : "No file changes recorded in this session.",
      );
      const count = `${files.length} ${files.length === 1 ? "file" : "files"}`;
      setText($("diff-count"), String(files.length));
      setText($("diff-desktop-count"), count);
    }
    const remaining =
      !git &&
      (state.loadingThread ||
        (state.hasOlderTurns &&
          (!turnScope || !state.turns.some((turn) => turn.id === turnId))));
    const offline = !connected;
    const error =
      (!state.thread && state.threadLoadError) ||
      (git ? gitError || registryError : failure);
    const loading =
      (git ? !gitReview || Boolean(registryJob || gitJob) : remaining) &&
      !error &&
      !offline;
    const done = $("diff-review-done");
    done.hidden =
      !files.length ||
      viewed.size !== files.length ||
      Boolean(error || (git && (loading || warnings.length)));
    if (!done.hidden) {
      setText(
        done,
        remaining
          ? "All loaded files viewed. Earlier changes may add files."
          : other.length
            ? "All files viewed. Unattributed changes are listed separately."
            : "All files viewed.",
      );
    }
    const message =
      error ||
      (git && offline
        ? "Reconnect to load Git changes."
        : remaining && offline
          ? "Reconnect to load earlier changes."
          : "");
    empty.hidden =
      content.childElementCount > 0 || Boolean(remaining || message || loading);
    progress.hidden = !loading;
    if (loading) {
      progress.title = git ? "Loading Git changes" : "Loading recorded changes";
      setText(progress, "Loading…");
    }
    problem.hidden = !message;
    setText($("diff-error"), message);
    $("diff-retry").hidden = !error || offline;
    if (pendingJump) {
      const target = Array.from(
        content.querySelectorAll("[data-turn-id]"),
      ).find((node) => node.dataset.turnId === turnId);
      if (target) {
        const card = cardNodes.get(target);
        if (card) mount(card, true);
        jump(target);
        pendingJump = false;
      }
    }
    if (!git && !job && loading && !state.loadingThread) {
      job = {};
      void readHistory(job);
    }
    ask.hidden = Boolean(git) && state.thread?.canAcceptDirectInput === false;
    if (picked && !currentPick()) {
      const target = picked.restored;
      clearPick(target && !layoutChanged ? missingPick : undefined);
      if (target && layoutChanged) pendingPick = { target };
    }
    if (picked) {
      const problem = readOnlyPickProblem(picked, blocks.get(picked.block));
      if (problem) clearPick(problem);
      else ask.disabled = !canAskPick();
    }
    restoreAnchor(details, anchor);
    if (!findForm.hidden) paintFind(revealFind);
    syncLinkActions();
    if (
      pendingPick && confirmed && pendingPick.snapshot !== diff &&
      (complete || !pendingPick.target || state.turns.some((turn) => turn.id === pendingPick.target.turn))
    ) {
      pendingPick.snapshot = diff;
      void restorePick(pendingPick, diff);
    }
  }
  return { show, sync, close, expand, setDuoVisible, isInline, alongsideChat, resetReviewOwner };
}
