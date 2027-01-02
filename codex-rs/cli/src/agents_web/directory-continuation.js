export function showContinueDirectoryDialog({
  thread, account, current, prepare, confirm, onCreated, initialDirectory = "",
  $, el, button, dialog, approvalReviewerLabel, catalogDirectories, directoryFieldRow,
  directoryPathField, directoryPathText, recentDirectories, watchDialog,
}) {
  if (!current() || !thread?.id || !thread.cwd) return;
  const modal = $("dialog"), form = $("dialog-form");
  if (document.querySelector("dialog[open]:not(#dialog)")) return;
  const body = el("div", "continue-directory");
  const source = el("dl"), sourceName = el("dd", "directory-path");
  const pathText = (path) => {
    const node = el("bdi", "", directoryPathText(path));
    node.dir = "auto";
    return node;
  };
  sourceName.append(pathText(thread.cwd));
  source.append(el("dt", "", "Current directory"), sourceName);
  const label = el("label", "", "Destination directory");
  const field = el("input", "answer-field");
  field.id = "continue-directory-path";
  field.autocomplete = "off";
  field.autocapitalize = "none";
  field.spellcheck = false;
  label.append(field);
  const hint = el("small", "directory-policy");
  hint.id = "continue-directory-path-hint";
  const path = directoryPathField(field, hint, initialDirectory);
  const chooseFolder = value => {
    path.select(value);
    field.dispatchEvent(new Event("input"));
    reviewButton.focus({ preventScroll: true });
  };
  const { section: choices, update: updateChoices } = recentDirectories(field, chooseFolder, false, true);
  const review = el("section", "directory-review");
  const reviewTitle = el("h3", "", "Review destination");
  reviewTitle.id = "continue-directory-review";
  reviewTitle.tabIndex = -1;
  review.setAttribute("aria-labelledby", reviewTitle.id);
  review.hidden = true;
  const feedback = el("p", "directory-feedback");
  feedback.setAttribute("role", "status");
  const cancel = button("Cancel", "secondary", () => modal.close());
  const reviewButton = button("Review directory", "primary", () => void check());
  const accept = button("", "primary", () => void submit());
  accept.hidden = true;
  body.append(source, directoryFieldRow(label, field, path.value, thread.cwd, chooseFolder, current), hint, choices, review, feedback);
  let prepared, retryTimer, version = 0, pending = false, attempted = false;
  const attached = () => modal.open && body.parentNode === $("dialog-body");
  const valid = () => attached() && current();
  function clearReview() {
    clearTimeout(retryTimer);
    version++;
    prepared = null;
    attempted = false;
    review.hidden = accept.hidden = true;
    review.replaceChildren();
    reviewButton.hidden = false;
    reviewButton.disabled = !field.value;
    choices.inert = false;
    field.readOnly = false;
    feedback.textContent = "";
  }
  function fact(list, name, value, isPath = false) {
    const term = el("dt", "", name), definition = el("dd", isPath ? "directory-path" : "");
    if (isPath) definition.append(pathText(value));
    else definition.textContent = value;
    list.append(term, definition);
  }
  function present(next) {
    if (next?.threadId !== thread.id || typeof next.operationId !== "string" || !next.operationId ||
        !["start","fork"].includes(next.mode) || !["trusted","untrusted","unrecorded"].includes(next.trust) ||
        typeof next.destinationCwd !== "string" || !next.destinationCwd ||
        typeof next.sourceCwd !== "string" || !next.sourceCwd ||
        next.destinationCwd === next.sourceCwd ||
        typeof next.permissions?.profile !== "string" || !next.permissions.profile ||
        (next.trust === "unrecorded" && (typeof next.trustRoot !== "string" || !next.trustRoot)))
      throw new Error("Could not verify this destination. Review the directory again.");
    const trust = next.trust === "unrecorded";
    const summary = el("dl");
    fact(summary, "Destination", next.destinationCwd, true);
    fact(summary, "Directory trust", {trusted:"Trusted",untrusted:"Untrusted",unrecorded:"No recorded choice"}[next.trust]);
    const history = el("p", "", next.mode === "fork"
      ? "The new session will include this session’s saved conversation."
      : "This session has no saved conversation. A new session will start in the destination directory.");
    const nodes = [reviewTitle, summary, history];
    if (trust) {
      const notice = el("p", "", "Trust ");
      notice.append(pathText(next.trustRoot), " to review the permissions for the new session.");
      nodes.push(notice);
    } else {
      const permissions = el("dl");
      fact(permissions, "Permissions", next.permissions.profile);
      if (typeof next.permissions.networkAccess === "boolean")
        fact(permissions, "Network access", next.permissions.networkAccess ? "Enabled" : "Restricted");
      const policy = next.permissions.approvalPolicy;
      const approval = {"untrusted":"For untrusted commands","on-request":"On request","on-failure":"On failure","never":"Never"}[policy];
      if (policy != null) fact(permissions,"Ask for approval",approval || (typeof policy === "string" ? policy : "Custom policy"));
      if (next.permissions.approvalsReviewer) fact(permissions, "Approval reviewer", approvalReviewerLabel(next.permissions.approvalsReviewer));
      const roots = next.permissions.workspaceRoots;
      if (Array.isArray(roots) && roots.length && !(roots.length === 1 && roots[0] === next.destinationCwd)) {
        const term = el("dt", "", "Workspace roots"), value = el("dd", "directory-path");
        for (const root of roots) value.append(pathText(root));
        permissions.append(term,value);
      }
      nodes.push(permissions);
    }
    prepared = next;
    sourceName.replaceChildren(pathText(next.sourceCwd));
    review.replaceChildren(...nodes);
    review.hidden = false;
    reviewButton.hidden = true;
    choices.hidden = true;
    accept.hidden = false;
    accept.disabled = false;
    accept.textContent = trust ? "Trust directory" : "Create session";
    reviewTitle.focus({ preventScroll: true });
    reviewTitle.scrollIntoView({ block: "start", inline: "nearest" });
  }
  async function check() {
    if (!valid() || pending || reviewButton.disabled || !field.value) return;
    clearReview();
    const request = version;
    reviewButton.disabled = true;
    feedback.textContent = "Checking directory…";
    let directory;
    let retryDelayMs = 250;
    async function preview() {
      if (!valid() || request !== version) return;
      try {
        directory ??= path.value();
        const result = await prepare(directory);
        if (!valid() || request !== version) return;
        present(result);
        feedback.textContent = "";
      } catch (error) {
        if (!valid() || request !== version) return;
        if (
          error.code === -32000 &&
          error.data?.reason === "integrationsStarting"
        ) {
          const waiting = "Waiting for session integrations…";
          if (feedback.textContent !== waiting) feedback.textContent = waiting;
          retryTimer = setTimeout(preview, retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, 4000);
          return;
        }
        clearReview();
        feedback.textContent = error.message || "Could not check this directory.";
      }
    }
    await preview();
  }
  async function submit() {
    if (!valid() || pending || !prepared || accept.hidden) return;
    const preview = prepared, trust = preview.trust === "unrecorded", request = version;
    pending = true;
    attempted = true;
    field.readOnly = true;
    choices.inert = true;
    accept.disabled = true;
    feedback.textContent = trust ? "Saving directory trust…" : "Creating session…";
    try {
      const answer = await confirm(preview, trust);
      if (!valid() || request !== version) return;
      if (answer?.state === "review" && trust && answer.preview?.trust === "trusted" &&
          answer.preview.destinationCwd === preview.destinationCwd && answer.preview.sourceCwd === preview.sourceCwd) {
        present(answer.preview);
        attempted = false;
        feedback.textContent = "";
      } else if (!trust && answer?.state === "completed" && answer.replacement?.sourceThreadId === thread.id &&
                 typeof answer.replacement.threadId === "string" && answer.replacement.threadId &&
                 answer.replacement.threadId !== thread.id &&
                 answer.replacement.cwd === preview.destinationCwd && answer.replacement.mode === preview.mode) {
        modal.close();
        onCreated(answer.replacement);
      } else throw new Error("Could not verify the new session. Check the session list.");
    } catch (error) {
      if (!valid() || request !== version) return;
      if (error.code === -32602) {
        clearReview();
        feedback.textContent = error.message || "Review the destination again.";
        field.focus();
        return;
      }
      feedback.textContent = error.message || "Could not confirm this request.";
      accept.textContent = "Check request again";
    } finally {
      pending = false;
      if (valid() && request === version) {
        field.readOnly = attempted;
        choices.inert = attempted;
        accept.disabled = false;
      }
    }
  }
  field.addEventListener("input", clearReview);
  form.onsubmit = event => {
    event.preventDefault();
    if (!prepared && !pending) void check();
  };
  dialog("Continue in another directory", body, [cancel, reviewButton, accept], account);
  modal.addEventListener("close", () => clearTimeout(retryTimer), { once: true });
  watchDialog(() => {
    if (!attached()) return;
    if (!current()) modal.close();
    else updateChoices(catalogDirectories());
  });
  clearReview();
  field.focus();
}
