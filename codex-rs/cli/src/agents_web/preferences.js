import {
  DEFAULT_HEADER, DEFAULT_VIEWER, FONT_FAMILIES, FONT_FAMILY_ROLES, slackRecipientList, validFontFamilies,
} from "./daemon.js";

const preferenceFields = `
<div id="duo-device-setting" hidden>
          <label><input id="duo-layout-device" type="checkbox" /> Foldable layout on this device</label>
          <p class="appearance-hint">Show layout choices on a wide touch screen. Applies immediately in this browser.</p>
        </div>
        <fieldset disabled>
          <legend><label for="web-theme">Theme</label></legend>
          <select id="web-theme" name="palette">
            <option value="github">GitHub</option>
            <option value="aurora">Aurora</option>
            <option value="ember">Ember</option>
            <option value="lagoon">Lagoon</option>
            <option value="velvet">Velvet</option>
            <option value="codex">Codex TUI</option>
            <option value="github-dimmed">GitHub Dimmed</option>
            <option value="github-contrast">GitHub High Contrast</option>
            <option value="catppuccin">Catppuccin</option>
            <option value="nord">Nord</option>
            <option value="solarized">Solarized</option>
            <option value="tokyo-night">Tokyo Night</option>
            <option value="bright">Bright</option>
            <option value="classic">Classic</option>
          </select>
          <div class="theme-preview" aria-hidden="true">
            <div class="theme-preview-head">
              <strong>Parser tests</strong
              ><span class="pill" data-status="working">Working</span>
            </div>
            <div class="theme-preview-row theme-preview-user">
              <span>You</span><span>Run the tests.</span>
            </div>
            <div class="theme-preview-row">
              <span>Codex</span><span><code>parser.test</code> passed.</span>
            </div>
          </div>
          <p class="appearance-hint">
            Save applies your preferences to every browser on this host.
          </p>
        </fieldset>
        <fieldset disabled>
          <legend>Color scheme</legend>
          <div class="appearance-options">
            <label
              ><input
                type="radio"
                name="colorScheme"
                value="system"
              />System</label
            >
            <label
              ><input
                type="radio"
                name="colorScheme"
                value="light"
              />Light</label
            >
            <label
              ><input type="radio" name="colorScheme" value="dark" />Dark</label
            >
          </div>
        </fieldset>
        <fieldset id="font-families" disabled hidden>
          <legend>Fonts</legend>
          <div class="general-font"></div>
          <div class="font-family-overrides"></div>
          <p class="appearance-hint">List titles default to Palatino and code to monospace. View choices override the general font. A title choice applies across views.</p>
          <button id="restore-fonts" class="secondary" type="button"
            aria-describedby="restore-fonts-scope">Restore default fonts</button>
          <p class="appearance-hint" id="restore-fonts-scope">Restores font families and text sizes on desktop and mobile, including file and diff viewers.</p>
        </fieldset>
        <fieldset disabled>
          <legend>Text sizes</legend>
          <table class="header-options viewer-options text-size-options">
            <thead>
              <tr>
                <td></td>
                <th scope="col">Desktop</th>
                <th scope="col">Mobile</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
          <p class="appearance-hint">
            Other text includes session lists, activity, and controls.
          </p>
        </fieldset>
        <fieldset disabled>
          <legend>Session colors</legend>
          <div class="appearance-options">
            <label
              ><input
                type="radio"
                name="sessionColorStyle"
                value="marker"
              />Marker</label
            >
            <label
              ><input
                type="radio"
                name="sessionColorStyle"
                value="background"
              />Row background</label
            >
          </div>
        </fieldset>
        <fieldset disabled>
          <legend>Activity groups</legend>
          <div
            class="device-choices"
            role="group"
            aria-labelledby="activity-desktop"
          >
            <span id="activity-desktop">Desktop</span>
            <div class="appearance-options">
              <label
                ><input
                  type="radio"
                  name="desktopActivityGroups"
                  value="expanded"
                />Expanded</label
              >
              <label
                ><input
                  type="radio"
                  name="desktopActivityGroups"
                  value="collapsed"
                />Collapsed</label
              >
            </div>
            <label class="current-activity-choice">
              <input type="checkbox" name="desktopKeepCurrentGroupCollapsed" />
              Keep the current group collapsed
            </label>
          </div>
          <div
            class="device-choices"
            role="group"
            aria-labelledby="activity-mobile"
          >
            <span id="activity-mobile">Mobile</span>
            <div class="appearance-options">
              <label
                ><input
                  type="radio"
                  name="mobileActivityGroups"
                  value="expanded"
                />Expanded</label
              >
              <label
                ><input
                  type="radio"
                  name="mobileActivityGroups"
                  value="collapsed"
                />Collapsed</label
              >
            </div>
            <label class="current-activity-choice">
              <input type="checkbox" name="mobileKeepCurrentGroupCollapsed" />
              Keep the current group collapsed
            </label>
          </div>
        </fieldset>
        <fieldset disabled>
          <legend><label for="copy-format">Default copy format</label></legend>
          <select id="copy-format" name="copyFormat">
            <option value="raw">Raw text</option>
            <option value="markdown">Markdown</option>
          </select>
          <p class="appearance-hint">
            Applies to Cmd+C and Ctrl+C on selected session content.
          </p>
        </fieldset>
        <fieldset disabled>
          <legend><label for="slack-recipients">Slack recipients</label></legend>
          <textarea id="slack-recipients" name="slackRecipients" rows="3"
            dir="auto" autocomplete="off" spellcheck="false"
            aria-describedby="slack-recipients-hint"></textarea>
          <p id="slack-recipients-hint" class="appearance-hint">
            Enter one display name, @name, or #channel per line.
          </p>
        </fieldset>
        <fieldset disabled>
          <legend>Conversation</legend>
          <table class="header-options">
            <thead><tr><td></td><th scope="col">Desktop</th><th scope="col">Mobile</th></tr></thead>
            <tbody><tr>
              <th scope="row">Pin turn prompt while scrolling</th>
              <td><label><input type="checkbox" name="desktopPinTurnPrompt" aria-label="Desktop pin turn prompt" /></label></td>
              <td><label><input type="checkbox" name="mobilePinTurnPrompt" aria-label="Mobile pin turn prompt" /></label></td>
            </tr></tbody>
          </table>
        </fieldset>
        <fieldset disabled>
          <legend>Diff and file previews</legend>
          <table class="header-options viewer-options">
            <thead>
              <tr>
                <td></td>
                <th scope="col">Desktop</th>
                <th scope="col">Mobile</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Wrap lines</th>
                <td>
                  <label
                    ><input
                      type="checkbox"
                      name="desktopViewerWrap"
                      aria-label="Desktop wrap lines"
                  /></label>
                </td>
                <td>
                  <label
                    ><input
                      type="checkbox"
                      name="mobileViewerWrap"
                      aria-label="Mobile wrap lines"
                  /></label>
                </td>
              </tr>
              <tr>
                <th scope="row">Font size</th>
                <td>
                  <select
                    name="desktopViewerFontSize"
                    aria-label="Desktop font size"
                  ></select>
                </td>
                <td>
                  <select
                    name="mobileViewerFontSize"
                    aria-label="Mobile font size"
                  ></select>
                </td>
              </tr>
            </tbody>
          </table>
          <p class="appearance-hint">
            The wrap button in an open viewer applies until you close it.
          </p>
        </fieldset>
        <details id="header-preferences">
          <summary>Header</summary>
          <fieldset disabled>
            <legend class="sr-only">Header</legend>
            <label class="installation-setting" for="installation-name"
              >Installation name</label
            >
            <input
              id="installation-name"
              name="installationName"
              type="text"
              dir="auto"
              placeholder="Codex"
              autocomplete="off"
              spellcheck="false"
              aria-describedby="installation-name-hint"
            />
            <p id="installation-name-hint" class="appearance-hint">
              Shown in the header and browser tab on every device. Leave blank
              to use Codex.
            </p>
            <table class="header-options">
              <thead>
                <tr>
                  <td></td>
                  <th scope="col">Desktop</th>
                  <th scope="col">Mobile</th>
                </tr>
              </thead>
              <tbody></tbody>
            </table>
          </fieldset>
          <fieldset id="resource-volumes" disabled hidden>
            <legend>Disk volumes</legend>
            <div id="resource-volume-choices"></div>
            <p class="appearance-hint">
              Choose mounts to monitor on this host.
            </p>
          </fieldset>
        </details>
        <p class="appearance-status" role="status"></p>
        <p class="appearance-error" role="alert"></p>`;

export function showPreferences(initial, {
  client, duoLayout, headerFields, el, button, dialog, reconcile, sameRowVersion,
  readDraftIdentity, preferenceVisit, preview, reloadForUpdate, updateAvailable, onClose,
}) {
  const state = client.state;
  const node = document.getElementById("dialog");
  const body = document.createElement("div");
  body.className = "appearance";
  body.innerHTML = preferenceFields;
  duoLayout.prepareSetting(body);
  const controls = body.querySelectorAll(
    "input:not(#duo-layout-device), select, textarea",
  );
  const fontControls = [];
  const familyGroup = body.querySelector("#font-families");
  const familyLabels = {
    general: "General font", title: "Session titles", list: "Session list", session: "Conversation", code: "Code",
  };
  const familyNames = {
    system: "System UI", inter: "Inter", verdana: "Verdana", georgia: "Georgia", palatino: "Palatino", mono: "Monospace",
  };
  const familyDefaults = { general: "Inter or system UI", title: "Use view default", code: "Default monospace" };
  for (const role of FONT_FAMILY_ROLES) {
    const label = el("label", "", familyLabels[role]);
    const select = el("select");
    select.name = "fontFamilies";
    select.dataset.fontRole = role;
    select.add(new Option(familyDefaults[role] ?? "Use general font", ""));
    for (const family of FONT_FAMILIES) select.add(new Option(familyNames[family], family));
    label.append(select);
    familyGroup.querySelector(role === "general" ? ".general-font" : ".font-family-overrides").append(label);
    fontControls.push(select);
  }
  const fontRows = body.querySelector(".text-size-options tbody");
  const fontLabels = {
    prompt: "Prompts",
    reply: "Replies",
    other: "Other text",
  };
  for (const role of ccxBoot.FONT_ROLES) {
    const row = fontRows.insertRow();
    const heading = el("th", "", fontLabels[role]);
    heading.scope = "row";
    row.append(heading);
    for (const device of ["Desktop", "Mobile"]) {
      const select = el("select");
      select.name = `${device.toLowerCase()}FontSizes`;
      select.dataset.fontRole = role;
      select.setAttribute(
        "aria-label",
        `${device} ${role === "other" ? "other text" : role} size`,
      );
      select.add(new Option("Theme default", ""));
      row.insertCell().append(select);
      fontControls.push(select);
    }
  }
  for (const select of body.querySelectorAll(".viewer-options select"))
    for (let px = ccxBoot.MIN_FONT_SIZE; px <= ccxBoot.MAX_FONT_SIZE; px++)
      select.add(new Option(`${px} px`, String(px)));
  const fields = body.querySelectorAll("fieldset");
  const groups = body.querySelectorAll(":scope > fieldset, :scope > details");
  const headerSettings = body.querySelector("#header-preferences");
  const headerRows = headerSettings.querySelector("tbody");
  headerSettings.addEventListener("toggle", client.syncHostResourcePolling);
  const volumes = body.querySelector("#resource-volumes");
  const volumeChoices = body.querySelector("#resource-volume-choices");
  const headerControls = [];
  for (const { key, name, desktopOnly } of headerFields) {
    const row = headerRows.insertRow();
    const title = el("th", "", name);
    title.scope = "row";
    row.append(title);
    for (const device of ["Desktop", "Mobile"]) {
      const cell = row.insertCell();
      if (desktopOnly && device === "Mobile") continue;
      const input = el("input");
      input.type = "checkbox";
      input.name = `${device.toLowerCase()}Header`;
      input.value = key;
      input.setAttribute("aria-label", `${device}: ${name}`);
      const label = el("label");
      label.append(input);
      cell.append(label);
      headerControls.push(input);
    }
  }
  const status = body.querySelector("[role=status]");
  const error = body.querySelector("[role=alert]");
  const cancel = button("Cancel", "secondary", () => node.close());
  const retry = button("Retry", "secondary", () => {
    if (checkingOwner) identifyEditor();
    else void load();
  });
  const reload = button("Reload for update", "secondary", reloadForUpdate);
  const save = el("button", "primary", "Save");
  save.type = "submit";
  const draft = {};
  if (initial?.draft) {
    const names = new Set(
      [...controls, ...fontControls, ...headerControls].map(
        (control) => control.name,
      ),
    );
    names.add("resourceMounts");
    for (const [key, value] of Object.entries(initial.draft)) {
      if (!names.has(key)) continue;
      if (key === "fontFamilies" && !validFontFamilies(value, true)) continue;
      if (
        key === "slackRecipients" &&
        !(Array.isArray(value) && value.every((name) => typeof name === "string"))
      )
        continue;
      draft[key] = value;
    }
  }
  let previousOwner = initial?.owner,
    principal = initial?.principal === true,
    ownerIsPrincipal = initial?.principal === true,
    checkingOwner = false,
    ownerUnavailable = false,
    identityRequest = 0,
    held = false;
  let attemptedSave = initial?.unconfirmedSave ? structuredClone(draft) : null;
  const editableVisit = preferenceVisit();
  const account = state?.catalogAccount;
  const editor = {
    restored: Boolean(initial?.draft),
    snapshot: () =>
      node.open &&
      body.isConnected &&
      preferenceVisit() === editableVisit &&
      (Object.keys(draft).length || attemptedSave)
        ? {
            owner: previousOwner,
            visit: editableVisit,
            principal,
            draft: attemptedSave ?? draft,
            unconfirmedSave: Boolean(attemptedSave),
            headerOpen: body.querySelector("#header-preferences")?.open,
          }
        : null,
    hold: () => {
      held = true;
    },
    sync,
    reconnected() {
      held = false;
      if (Object.keys(draft).length || attemptedSave) checkingOwner = true;
      if (!checkingOwner || previousOwner) identifyEditor();
      else principal = false;
      sync();
    },
  };
  function identifyEditor() {
    const attempt = ++identityRequest;
    const current = () =>
      attempt === identityRequest &&
      body.isConnected &&
      state.catalogAccount === account &&
      state.connection === "connected";
    principal = false;
    ownerUnavailable = false;
    if (checkingOwner) sync();
    void readDraftIdentity()
      .then(({ owner, accountPrincipal }) => {
        if (!current()) return;
        if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error();
        if (
          previousOwner &&
          (previousOwner !== owner ||
            ownerIsPrincipal !== (accountPrincipal === true))
        ) {
          node.close();
          return;
        }
        previousOwner = owner;
        principal = accountPrincipal === true;
        ownerIsPrincipal = principal;
        checkingOwner = false;
        sync();
      })
      .catch((err) => {
        if (!current() || err.connectionClosed) return;
        ownerUnavailable = true;
        sync();
      });
  }
  identifyEditor();
  if (initial?.headerOpen) headerSettings.open = true;
  let working = "",
    failure = "";

  function sync() {
    const current = state?.preferences;
    const online = state?.connection === "connected";
    const loadError = state?.preferencesError;
    node.toggleAttribute("data-checking-preference-owner", checkingOwner);
    for (const group of groups) group.hidden = checkingOwner;
    cancel.textContent = checkingOwner ? "Discard edits" : "Cancel";
    retry.textContent = checkingOwner ? "Retry account check" : "Retry";
    if (checkingOwner) {
      save.disabled = true;
      cancel.disabled = false;
      retry.hidden = !previousOwner || !ownerUnavailable;
      retry.disabled = !online;
      reload.hidden = true;
      status.textContent = !previousOwner
        ? "These edits are still in this tab. The original account could not be identified. Discard the edits to start again."
        : !online
          ? "Waiting to reconnect before showing unsaved preferences."
          : ownerUnavailable
            ? "These edits are still in this tab. Retry the account check to restore them."
            : "Checking the account before restoring unsaved preferences…";
      error.textContent =
        held && !online ? "Discard these preferences to reconnect." : "";
      preview(current);
      return;
    }
    const disabled = !online || !current || Boolean(working || loadError);
    for (const group of fields) group.disabled = disabled;
    familyGroup.hidden = !current?.fontFamilies;
    for (const control of controls) {
      const key = control.name;
      let saved = current?.[key];
      if (control.type === "checkbox") saved ??= false;
      if (key === "sessionColorStyle") saved ??= "marker";
      if (key === "slackRecipients") {
        if (sameRowVersion(saved, draft[key])) delete draft[key];
        const text = (draft[key] ?? saved ?? []).join("\n");
        if (control.value !== text) control.value = text;
        continue;
      }
      const resetViewerSize = draft[key] === null && key.endsWith("ViewerFontSize");
      if (saved === draft[key] || (resetViewerSize && state.viewerFontSizeOverrides?.[key] === null))
        delete draft[key];
      const value = resetViewerSize ? DEFAULT_VIEWER[key] : draft[key] ?? saved;
      if (control.type === "radio") control.checked = control.value === value;
      else if (control.type === "checkbox") control.checked = Boolean(value);
      else if (control.type === "text") {
        if (control.value !== (value ?? "")) control.value = value ?? "";
      } else if (value) control.value = value;
    }
    for (const select of fontControls) {
      const key = select.name;
      const role = select.dataset.fontRole;
      const saved = current?.[key]?.[role] ?? null;
      if (draft[key]?.[role] === saved) {
        delete draft[key][role];
        if (!Object.keys(draft[key]).length) delete draft[key];
      }
      const value = Object.hasOwn(draft[key] ?? {}, role)
        ? draft[key][role]
        : saved;
      select.value = value ?? "";
    }
    for (const input of headerControls) {
      const { name, value } = input;
      const saved = current?.[name]?.[value] ?? DEFAULT_HEADER[value];
      if (draft[name]?.[value] === saved) {
        delete draft[name][value];
        if (!Object.keys(draft[name]).length) delete draft[name];
      }
      input.checked = draft[name]?.[value] ?? saved;
    }
    const savedMounts = current?.resourceMounts ?? ["/"];
    const selected = draft.resourceMounts ?? savedMounts;
    const available = state?.hostResources?.mounts ?? [];
    if (
      draft.resourceMounts &&
      selected.length === savedMounts.length &&
      selected.every((path) => savedMounts.includes(path))
    )
      delete draft.resourceMounts;
    // Keep unavailable selections visible so a disconnected disk can be removed.
    volumes.hidden =
      !state?.hostResources ||
      (!available.length && !state.hostResources.samples.length);
    if (!volumes.hidden) {
      const paths = [...new Set([...available, ...savedMounts, ...selected])];
      reconcile(
        volumeChoices,
        paths.map((path) => ({
          key: path,
          version: available.includes(path),
          build() {
            const label = el("label");
            const input = el("input");
            input.type = "checkbox";
            input.name = "resourceMounts";
            input.value = path;
            input.setAttribute("aria-label", `Monitor ${path}`);
            label.append(input, el("bdi", "", path));
            if (!available.includes(path))
              label.append(el("small", "", "Unavailable"));
            return label;
          },
          update(label) {
            label.firstElementChild.checked = selected.includes(path);
          },
        })),
      );
    }
    if (node.open && body.isConnected && current) {
      preview(current, draft, selected);
    }
    const message =
      working === "saving"
        ? "Saving preferences…"
        : !online
          ? "Connect to the host to change preferences."
          : working === "loading" || (!current && !loadError)
            ? "Loading preferences…"
            : attemptedSave
              ? Object.keys(draft).length
                ? "The previous save was not confirmed. Review the proposed changes before saving again."
                : "The host already has these settings."
              : "";
    if (status.textContent !== message) status.textContent = message;
    const reason =
      held && !online
        ? "This browser could not preserve your unsaved preferences. Cancel to discard them and reconnect."
        : failure || (!working && loadError) || "";
    if (error.textContent !== reason) error.textContent = reason;
    reload.hidden = !updateAvailable();
    reload.disabled = Boolean(
      working ||
        Object.keys(draft).length ||
        state?.sideStorage === "temporary",
    );
    retry.hidden = !loadError;
    retry.disabled = !online || Boolean(working);
    save.disabled = disabled || !Object.keys(draft).length;
    cancel.disabled = working === "saving";
  }
  async function load() {
    if (working) return;
    working = "loading";
    failure = "";
    sync();
    try {
      await client.loadPreferences();
    } catch (err) {
      failure = err.message;
    } finally {
      working = "";
      sync();
    }
  }
  familyGroup.querySelector("#restore-fonts").onclick = () => {
    attemptedSave = null;
    for (const select of fontControls)
      (draft[select.name] ??= {})[select.dataset.fontRole] = null;
    draft.desktopViewerFontSize = null;
    draft.mobileViewerFontSize = null;
    failure = "";
    sync();
  };
  body.oninput = ({ target }) => {
    attemptedSave = null;
    if (target.dataset.fontRole) {
      (draft[target.name] ??= {})[target.dataset.fontRole] = target.value && target.name !== "fontFamilies"
        ? Number(target.value) : target.value || null;
    } else if (target.name === "slackRecipients") {
      draft.slackRecipients = target.value ? target.value.split("\n") : [];
    } else if (target.name === "resourceMounts") {
      const selected = new Set(
        draft.resourceMounts ?? state.preferences.resourceMounts,
      );
      if (target.checked) selected.add(target.value);
      else selected.delete(target.value);
      draft.resourceMounts = [...selected];
    } else if (
      target.name === "desktopHeader" ||
      target.name === "mobileHeader"
    )
      (draft[target.name] ??= {})[target.value] = target.checked;
    else if (target.type === "checkbox") draft[target.name] = target.checked;
    else if (target.name.endsWith("ViewerFontSize"))
      draft[target.name] = Number(target.value);
    else draft[target.name] = target.value;
    failure = "";
    sync();
  };
  document.getElementById("dialog-form").onsubmit = async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    working = "saving";
    attemptedSave = structuredClone(draft);
    failure = "";
    sync();
    try {
      if (attemptedSave.slackRecipients) {
        attemptedSave.slackRecipients = slackRecipientList(
          attemptedSave.slackRecipients,
        );
        draft.slackRecipients = attemptedSave.slackRecipients;
      }
      await client.updatePreferences(attemptedSave);
      attemptedSave = null;
      if (body.isConnected) node.close();
    } catch (err) {
      if (!err.connectionClosed) attemptedSave = null;
      failure = err.message;
    } finally {
      working = "";
      sync();
    }
  };
  const preventPendingCancel = (event) => {
    if (working === "saving" || checkingOwner) event.preventDefault();
  };
  node.addEventListener("cancel", preventPendingCancel);
  node.addEventListener(
    "close",
    () => {
      node.removeEventListener("cancel", preventPendingCancel);
      onClose(editor);
      if (held) window.dispatchEvent(new Event("codex:retry-reconnect"));
      client.syncHostResourcePolling();
    },
    { once: true },
  );
  sync();
  dialog("Preferences", body, [reload, retry, cancel, save]);
  if (!node.contains(document.activeElement)) {
    (body.querySelector("select:enabled") ?? cancel).focus({ preventScroll: true });
  }
  client.syncHostResourcePolling();
  return editor;
}
