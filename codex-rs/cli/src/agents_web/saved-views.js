import { SESSION_COLORS } from "./daemon.js";
import { catalogColorLabel, isCompositionKey, sessionSearchPattern } from "./navigation.js";

const formTemplate = document.createElement("template");
formTemplate.innerHTML = `<div class="saved-view-picker">
  <input
    class="answer-field"
    type="search"
    aria-label="Filter saved views"
    placeholder="Filter saved views"
    aria-controls="saved-view-list"
    aria-keyshortcuts="/"
    autocomplete="off"
    spellcheck="false"
    enterkeyhint="go"
    hidden
  />
  <div
    id="saved-view-list"
    class="saved-view-list"
    role="group"
    aria-label="Choose a saved view"
  ></div>
  <p class="saved-view-empty" role="status" hidden>
    No matching saved views.
  </p>
  <p class="saved-view-status" role="status">Loading saved views…</p>
  <div class="saved-view-save">
    <h3>Save current filters</h3>
    <p class="saved-view-hint" hidden>
      This host remembers No color in this tab. Choose another color
      filter to save a named view.
    </p>
    <p class="saved-view-scope"></p>
    <label
      >View name<input
        class="answer-field"
        type="text"
        autocomplete="off"
        disabled
    /></label>
    <button class="secondary saved-view-cancel" type="button" hidden>Cancel rename</button>
    <button class="secondary" type="submit" disabled>Save view</button>
  </div>
</div>`;

function sameViewFilters(a, b) {
  return (
    a.filter === b.filter &&
    a.color === b.color &&
    a.directory === b.directory &&
    a.draftsWithAttachments === b.draftsWithAttachments
  );
}
export function showSavedViews({
  $, state, client, account, picker, dialog, el, icon, button, firstPage,
  currentFilters, applyFilters, syncFilterOwner, renderCatalog, catalogQueryText,
  directoryPathText, directoryLabels, pickerNavigationRow, focusPickerChoice,
}) {
  let current = currentFilters();
  const labels = new Map(
    [...$("filters").querySelectorAll("[data-filter]")].map((node) => [
      node.dataset.filter,
      node.firstChild.textContent.trim(),
    ]),
  );
  function describe(view, directories) {
    const color = view.color;
    const directory = directories?.get(view.directory) ?? view.directory;
    return [
      view.filter === "all" ? "All sessions" : labels.get(view.filter),
      view.draftsWithAttachments && "With attachments",
      color && catalogColorLabel(color),
      directoryPathText(directory, view.directory),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const modal = $("dialog");
  const body = formTemplate.content.firstElementChild.cloneNode(true);
  const list = body.querySelector(".saved-view-list");
  const notice = body.querySelector(".saved-view-status");
  const name = body.querySelector(".saved-view-save input");
  const search = body.querySelector('input[type="search"]');
  const empty = body.querySelector(".saved-view-empty");
  const save = body.querySelector('[type="submit"]');
  const editor = body.querySelector(".saved-view-save");
  const cancelRename = editor.querySelector(".saved-view-cancel");
  const close = button("Close", "secondary", () => modal.close());
  const retry = button("Refresh views", "secondary", () => run("list"));
  retry.hidden = true;
  const scope = body.querySelector(".saved-view-scope");
  const saveHint = body.querySelector(".saved-view-hint");
  let owner,
    supportsNoColor = false,
    supportsRename = false,
    editing,
    saveDraft = "",
    busy = false,
    openingWithSlash = false,
    views = [];
  const attached = () =>
    modal.open &&
    body.isConnected &&
    account === state.catalogAccount &&
    state.connection === "connected";
  list.onkeydown = (event) => {
    const choice = event.target;
    const row = choice.parentElement;
    if (
      busy ||
      !attached() ||
      isCompositionKey(event) ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.shiftKey && event.key !== "/") ||
      !choice.matches("button") ||
      row.parentElement !== list
    )
      return;
    if (event.key === "F2" && supportsRename) {
      event.preventDefault();
      row.querySelector(".saved-view-rename").click();
      return;
    }
    if (event.key === "/") {
      event.preventDefault();
      openingWithSlash = true;
      search.focus();
      search.select();
      return;
    }
    const next = pickerNavigationRow(list, row, event.key);
    if (next) {
      const column = Array.prototype.indexOf.call(row.children, choice);
      focusPickerChoice(event, next.children[column]);
    }
  };
  function enableControls() {
    search.disabled = !owner || busy;
    name.disabled = search.disabled || (!editing && current.color === "none" && !supportsNoColor);
    name.oninput();
    cancelRename.disabled = busy;
    retry.disabled = busy;
    for (const item of list.querySelectorAll("button")) item.disabled = busy;
  }
  name.oninput = () => {
    name.setCustomValidity(
      [...name.value.trim()].length > 64
        ? "Use a name of up to 64 characters."
        : "",
    );
    save.disabled = name.disabled || !name.value.trim() || name.value.trim() === editing?.name;
  };
  function editName(view) {
    if (view && !editing) saveDraft = name.value;
    editing = view;
    editor.toggleAttribute("data-renaming", Boolean(view));
    editor.querySelector("h3").textContent = view ? `Rename ${view.name}` : "Save current filters";
    editor.querySelector("label").firstChild.data = view ? "New view name" : "View name";
    name.value = view ? view.name : saveDraft;
    save.textContent = view ? "Rename view" : "Save view";
    cancelRename.hidden = !view;
    enableControls();
    if (view) {
      name.focus();
      name.select();
    }
  }
  cancelRename.onclick = () => {
    const original = editing?.name;
    editName(null);
    const row = [...list.children].find((r) =>
      r.firstElementChild.getAttribute("aria-label") === original,
    );
    (row?.querySelector(".saved-view-rename") || (search.hidden ? name : search)).focus();
  };
  editor.onkeydown = (event) => {
    if (editing && !busy && !isCompositionKey(event) && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename.click();
    }
  };
  function showViews() {
    const paths = new Set([
      current.directory,
      ...views.map((view) => view.directory),
    ]);
    paths.delete("");
    const directories = directoryLabels(paths);
    scope.title = describe(current);
    scope.textContent = describe(current, directories);
    saveHint.hidden = current.color !== "none" || supportsNoColor;
    list.replaceChildren();
    const hasQuery = Boolean(catalogQueryText().trim());
    const match = sessionSearchPattern(search.value.trim());
    search.hidden = !views.length;
    let currentChoice;
    for (const view of views) {
      const description = describe(view);
      if (match && !match.test(view.name) && !match.test(description)) continue;
      const row = el("div", "saved-view-row");
      const pick = button("", "directory-choice", () => run("apply", view));
      pick.setAttribute("aria-label", view.name);
      pick.setAttribute("aria-description", description);
      pick.title = description;
      if (!hasQuery && sameViewFilters(current, view)) {
        pick.setAttribute("aria-current", "true");
        if (!currentChoice || view.name === picker.appliedName)
          currentChoice = pick;
      }
      let marker = icon("bookmark");
      if (SESSION_COLORS.includes(view.color)) {
        marker = el("span", "session-color-swatch");
        marker.dataset.color = view.color;
        marker.setAttribute("aria-hidden", "true");
      }
      pick.append(
        marker,
        el("bdi", "", view.name),
        el("small", "", describe(view, directories)),
      );
      const remove = button("", "icon-button", () => run("remove", view));
      remove.title = `Remove ${view.name}`;
      remove.setAttribute("aria-label", remove.title);
      remove.append(icon("remove-view"));
      row.append(pick);
      if (supportsRename) {
        const rename = button("", "icon-button saved-view-rename", () => editName(view));
        rename.title = `Rename ${view.name}`;
        rename.setAttribute("aria-label", rename.title);
        rename.setAttribute("aria-keyshortcuts", "F2");
        rename.append(icon("edit-name"));
        row.append(rename);
      }
      row.append(remove);
      list.append(row);
    }
    empty.hidden = !views.length || list.childElementCount > 0;
    return currentChoice;
  }
  search.oninput = showViews;
  search.onkeydown = (event) => {
    if (
      isCompositionKey(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    if (event.key === "/" && event.repeat && openingWithSlash) {
      event.preventDefault();
      return;
    }
    openingWithSlash = false;
    if (event.key === "Enter" || event.key === "ArrowDown") {
      event.preventDefault();
      const first = list.firstElementChild?.firstElementChild;
      if (event.key === "ArrowDown") first?.focus();
      else if (!event.repeat) first?.click();
    } else if (event.key === "Escape" && search.value) {
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      showViews();
    }
  };
  search.onkeyup = search.onblur = () => {
    openingWithSlash = false;
  };
  async function run(action, view, newName, initialPage) {
    if (busy || !attached()) return;
    const trigger = document.activeElement;
    const previous = [...list.children].indexOf(
      trigger.closest(".saved-view-row"),
    );
    let focusAfter = null;
    busy = true;
    retry.hidden = true;
    enableControls();
    try {
      let result;
      if (action === "rename") result = await client.renameCatalogView(owner, view, newName);
      else if (action === "save") result = await client.saveCatalogView(owner, view);
      else if (action === "remove") result = await client.removeCatalogView(owner, view);
      else result = await (initialPage ?? client.listCatalogViews());
      if (!attached()) return;
      if (!result?.owner || !Array.isArray(result.views))
        throw new Error("Could not read the saved views.");
      if (owner && owner !== result.owner) {
        syncFilterOwner(result.owner);
        renderCatalog();
        modal.close();
        return;
      }
      owner = result.owner;
      supportsNoColor = result.supportsNoColor === true;
      supportsRename = result.supportsRename === true;
      if (action === "rename") {
        if (picker.appliedName === view.name) picker.appliedName = newName;
        editName(null);
      }
      if (syncFilterOwner(owner)) renderCatalog();
      current = currentFilters();
      if (
        picker.appliedName &&
        !result.views.some((v) => v.name === picker.appliedName)
      )
        picker.appliedName = null;
      views = result.views;
      const expiredEdit = action === "list" && editing && !views.some((item) =>
        item.name === editing.name && sameViewFilters(item, editing),
      );
      if (expiredEdit) editName(null);
      if (action === "save" || !views.length) search.value = "";
      const currentChoice = showViews();
      const index = Math.max(0, Math.min(previous, list.childElementCount - 1));
      const savedChoice =
        (action === "save" || action === "apply" || action === "rename") &&
        [...list.children].find(
          (row) => row.firstElementChild.getAttribute("aria-label") === (newName ?? view.name),
        )?.firstElementChild;
      focusAfter =
        (action === "list" && currentChoice) ||
        savedChoice ||
        (action === "rename" && search.value && search) ||
        list.children[index]?.firstElementChild ||
        (search.hidden ? name : search);
      if (action === "apply") {
        const latest = result.views.find((item) => item.name === view.name);
        if (!latest) throw new Error("This saved view was removed.");
        if (!sameViewFilters(latest, view))
          throw new Error(
            "This view changed. Choose it again to apply its updated filters.",
          );
        applyFilters(view);
        picker.appliedName = latest.name;
        modal.close();
        renderCatalog();
        $("saved-views").focus({ preventScroll: true });
        return;
      }
      if (action === "save") name.value = "";
      if (action === "list" && picker.failure?.owner === owner) {
        notice.textContent = picker.failure.message;
        picker.failure = null;
        return;
      }
      if (expiredEdit) notice.textContent = "The saved view you were renaming changed or was removed.";
      else if (action === "rename") notice.textContent = `Renamed to ${newName}.`;
      else if (action === "save") notice.textContent = `Saved ${view.name}.`;
      else if (action === "remove") notice.textContent = `Removed ${view.name}.`;
      else notice.textContent = result.views.length ? "" : "No saved views yet.";
    } catch (error) {
      if (!attached()) {
        if (
          (action === "save" || action === "remove" || action === "rename") &&
          state.catalogAccount === account &&
          owner
        )
          picker.failure = { owner, message: error.message };
        return;
      }
      notice.textContent = error.message;
      retry.hidden = false;
      focusAfter ??= owner && trigger.isConnected ? trigger : retry;
    } finally {
      busy = false;
      if (attached()) {
        enableControls();
        if ([trigger, modal, document.body].includes(document.activeElement)) {
          if (list.contains(focusAfter)) {
            const availableHeight = Math.min(list.clientHeight, $("dialog-body").clientHeight);
            // When a wrapped description fills the list, keep the view name visible.
            const title = focusAfter.querySelector("bdi");
            const target = title && focusAfter.offsetHeight > availableHeight ? title : focusAfter;
            target.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
          // An offscreen choice can leave WebKit's keyboard focus on the dialog heading.
          focusAfter?.focus({ preventScroll: true });
        }
      }
    }
  }
  const form = $("dialog-form");
  function submitView(event) {
    event.preventDefault();
    if (document.activeElement === search)
      list.firstElementChild?.firstElementChild.click();
    else if (!save.disabled) {
      if (editing) void run("rename", editing, name.value.trim());
      else void run("save", { ...current, name: name.value.trim() });
    }
  }
  form.onsubmit = submitView;
  function clearPicker() {
    if (picker.clear !== clearPicker) return;
    picker.clear = null;
    if (body.parentElement !== $("dialog-body")) return;
    if (modal.open) modal.close();
    body.remove();
    $("dialog-actions").replaceChildren();
    if (form.onsubmit === submitView) form.onsubmit = null;
  }
  picker.clear = clearPicker;
  modal.addEventListener("close", () => {
    if (!modal.open) clearPicker();
  }, { once: true });
  dialog("Saved views", body, [retry, close], account);
  const title = $("dialog-title");
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
  void run("list", undefined, undefined, firstPage);
}
