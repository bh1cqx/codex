import {
  agentName, agentOutcomeText, agentRowIssue, confirmedAgentOutcome, installSessionTree, spawnedSessionParent,
} from "./session-tree.js";
import { activateOnEnterRelease, installWorkspaceTerminal } from "./terminal-panel.js";
import {
  activityOrder,
  PROMPT_FILE_URL,
  promptUploadFits,
  itemLifecycle,
  canAcceptCatalogInput,
  editableQueueText,
  promptInputFile,
  promptTextLabel,
  fullCatalogMessageText,
  editPluginBindings,
  recalledPluginPrompt,
  savedUserTextPart,
  catalogOperationLabel,
  checkpointPrompt,
  conversationBlock,
  continuedItemOutput,
  continuedOutputIndex,
  commandSummary,
  goalBudgetValue,
  goalTokenCount,
  executableTools,
  exactSessionId,
  isStreamRetry,
  isStreamRetryError,
  isExecutingTool,
  toolOutcome,
  createAgentClient,
  ACTIVE_WRITER_NOTICE,
  DEFAULT_HEADER,
  DEFAULT_VIEWER,
  FONT_FAMILIES,
  FONT_FAMILY_ROLES,
  validFontFamilies,
  RECENT_DIRECTORY_LIMIT,
  THREAD_PAGE,
  MAX_WEB_FRAME_BYTES,
  SESSION_COLORS,
  matchesSessionColor,
  reasoningPreview,
  repeatedTurn,
  repeatedTurnNotice,
  turnViewId,
  recency,
  sessionTime,
  slackRecipientList,
} from "./daemon.js";
import {
  fileChangeDiff,
  fileChangePaths,
  imageFilePath,
  proseFileRanges,
  resolveLocalLink,
  resolveDiffFile,
  sessionDiff,
  worktreeComparisons,
} from "./diff.js";
import { installImageSize, revealViewerRange } from "./viewer-display.js";
import {
  caretAt,
  inlineImagePreview,
  initialTextBytes,
  maxTextBytes,
  parseTableCell,
  previewEncodingLabel,
  previewLineHash as sha256Text,
  rasterMime,
  rasterUrl,
  requiresRegularFile,
  validTextPageCursor,
  wrapReadingPlace,
} from "./file-content.js";
import { fileDataUrl, inlineImage, installDraftScope, TabAttachmentDrafts } from "./attachment-drafts.js";
import {
  followupLabels,
  inlineMarkdownTokens,
  prepareAssistantDirectives,
} from "./file-citations.js";
import {
  fencedMarkdown,
  markdownDestination,
  messageText,
  threadLinkId,
} from "./copy-markdown.js";
import { highlightToolText } from "./tool-syntax.js";
import {
  asyncQuestionNarrative,
  earliestDecisionTime,
  pendingDecisionTime,
  ELICITATION_REQUEST,
  elicitationForm,
  feedbackCard,
  isAsyncQuestionOnly,
  isQuestionOutput,
  parseQuestionReply,
  observedRows,
  questionDetails,
  questionProjection,
  recordedQuestion,
  watchDirectoryFit,
} from "./questions.js";
import {
  appendSavedExcerpt,
  appendSearchMatch,
  catalogMatch as catalogTextMatch,
  catalogMatchParts,
  markCatalogMatch,
  matchAt,
  renderCatalogMatch,
  catalogColorLabel,
  showSessionColor,
  catalogRowTop,
  downloadTextFile,
  installCatalogColorFilter,
  installStatusFilters,
  installHeaderActions,
  installNavigator,
  literalSearchRanges,
  indexedMessageMatches,
  originalWhitespaceOffsets,
  savedMarkdownMatches,
  nthSearchMatch,
  savedUserLinks,
  savedExcerptMatches,
  localDateLabel,
  localTimeLabel,
  loadedMessageMatch,
  messageExcerpt,
  mergeOutlineTurns,
  pendingSessionQuestions,
  placeContextMenu,
  recordedBranchBadge,
  recordedGitBranch,
  resetLocalTimeFormats,
  resourceBytes,
  revealListItem,
  installResourceMonitor,
  installRowMenu,
  installSelectionCopy,
  installDuoLayout,
  installSessionDivider,
  isCompositionKey,
  scrollByPage,
  sessionSearchFields,
  sessionQuestion,
  sessionSearchPattern,
  exactTerminalNumber,
  pastedSessionLink,
  linkedSessionLabels,
  sessionLinkStatus,
  validTurnLinkId,
} from "./navigation.js";
import {
  installPinReorder,
  installSessionSelection,
  installSessionSwipes,
} from "./row-actions.js";

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function setTitle(node, title) {
  if (node.title !== title) node.title = title;
}
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#${name}`);
  svg.append(use);
  return svg;
}
function button(text, cls, click) {
  const node = el("button", cls, text);
  node.type = "button";
  node.onclick = click;
  return node;
}
const pendingButtons = new WeakSet();
function busy(button, action) {
  if (button.disabled || pendingButtons.has(button)) return;
  pendingButtons.add(button);
  button.disabled = true;
  Promise.resolve()
    .then(action)
    .catch(showError)
    .finally(() => {
      pendingButtons.delete(button);
      button.disabled = false;
      schedule();
    });
}
function showError(error) {
  const text = error?.message || String(error);
  if ($("dialog").open) {
    let message = $("dialog-body").querySelector("[role=alert]");
    if (!message) {
      message = el("p", "dialog-error");
      message.setAttribute("role", "alert");
      $("dialog-body").append(message);
    }
    message.textContent = text;
  } else {
    const reported = state?.turns?.findLast(turn => turn.error?.message === text && conversationBlock(turn.error));
    const block = conversationBlock(reported?.error ?? error);
    $("notice-recovery")?.remove();
    if (block && state?.selectedId) {
      const visit = client.sessionVisit(state.selectedId);
      const review = button("Review history", "secondary", () => {
        if (visit()) showConversationRecovery(reported?.id, block);
      });
      review.id = "notice-recovery";
      $("notice").querySelector('[aria-label="Dismiss notice"]').before(review);
    }
    $("notice").querySelector("span").textContent = block ? "This conversation cannot be continued." : text;
    $("notice").hidden = false;
  }
}
$("notice").querySelector('[aria-label="Dismiss notice"]').onclick = () => {
  $("notice").hidden = true;
};

const { params: launchParams, view, sessionWindow, singleThreadId, sessionIdPattern } = ccxBoot.route();
const token = ccxBoot.launchToken();
const clearOpeningCatalog = ccxBoot.handshake?.clearCatalog ?? (() => ccxBoot.openingCatalogRows?.clear());
let hostDirectoryPicker, directoryPickerLoading, directoryPickerRetries = 0;
function loadDirectoryPicker() {
  if (!directoryPickerLoading) {
    const module = directoryPickerRetries
      ? import(`/directory-picker.js?retry=${directoryPickerRetries}`)
      : import("./directory-picker.js");
    directoryPickerLoading = module.then(({ installDirectoryPicker }) => {
      hostDirectoryPicker = installDirectoryPicker({
        list: (path, signal, nearestParent) => fileRequest("directories", { path, nearestParent }, { signal }),
        displayPath: directoryPathText,
        activate: activateOnEnterRelease,
        icon,
      });
      return hostDirectoryPicker;
    }).catch(error => {
      directoryPickerRetries++;
      directoryPickerLoading = null;
      throw error;
    });
  }
  return directoryPickerLoading;
}
$("dialog").addEventListener("close", () => {
  if (!$("dialog").open) hostDirectoryPicker?.close(false);
});

const diffWindow = view === "diff";
const fileWindow = view === "file";
const launchThread = launchParams.get("thread");
const launchSide = launchParams.get("side");
let launchLink = !sessionWindow && linkedThreadParam(launchParams);
let firstLinkedThread = !fileWindow && !diffWindow && !launchLink && (launchSide || launchThread)?.toLowerCase();
let openingSidebar = !sessionWindow && firstLinkedThread;
let draftHandoffFocus =
  sessionWindow && !diffWindow && location.hash === "#message";
document.documentElement.toggleAttribute("data-session-window", sessionWindow);
document.documentElement.toggleAttribute("data-diff-window", diffWindow);
document.documentElement.toggleAttribute("data-file-window", fileWindow);
const terminalEnabled = Boolean(token) && !diffWindow && !fileWindow;
const browsedTerminalOwners = new Map();
let workspaceTerminal = installWorkspaceTerminal({
  enabled: terminalEnabled,
  onReady(terminal) {
    workspaceTerminal = terminal;
    const id = terminalDraftTarget();
    terminal.setDraftTarget(id, id ? threadTitle(state.thread) : "");
    terminal.setSessionCreationEnabled(state?.connection === "connected" && !accountResetting && !draftScope.pending);
  },
  onError: showError,
  currentVisit: () => client.sessionVisit(state.selectedId),
  connect: () => ccxBoot.connect(token),
  prepareSession: id => client.prepareTerminalSession(id),
  beforeOpen: keepCatalogSessionVisible,
  captureReturnFocus: captureTerminalCatalogFocus,
  copyText,
  addToDraft: addTerminalSelection,
  openFile,
  openSession: openTerminalConversation,
  newSessionInFolder: sessionWindow ? undefined : (cwd, finished) => {
    if (state?.connection === "connected" && !accountResetting && !draftScope.pending)
      editDialog("create", { cwd }, undefined, finished);
  },
  onSessionStateChange(change) {
    if (change === "labels" && !browsedTerminalOwners.size && filter !== "ringing" && (filter !== "terminals" || !catalogQueryText().trim())) return;
    for (const id of browsedTerminalOwners.keys())
      if (workspaceTerminal.sessionTerminalCount(id) < 2) browsedTerminalOwners.delete(id);
    catalogOptions = null;
    schedule();
  },
});
function previewWithoutHistory(params) {
  return (
    fileWindow &&
    (!singleThreadId || !params.has("diff") || params.has("worktree"))
  );
}
const filePreviewOnly = previewWithoutHistory(launchParams);
let backgroundCommandView;
let cancelDialogRead;
const loadedWebRevision = document.querySelector(
  'meta[name="codex-web-revision"]',
)?.content;
let webUpdateAvailable = false;
let webUpdateCheck = 0;

async function checkWebUpdate(latest) {
  const sessionPreferences = $("session-preferences");
  if (
    fileWindow ||
    diffWindow ||
    (sessionWindow && !sessionPreferences) ||
    !/^[a-f0-9]{64}$/.test(loadedWebRevision)
  )
    return;
  const check = ++webUpdateCheck;
  try {
    if (typeof latest !== "string" || !/^[a-f0-9]{64}$/.test(latest)) {
      const response = await fetch("/style.css", {
        method: "HEAD",
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
      });
      if (!response.ok) return;
      latest = response.headers.get("X-Codex-Web-Revision");
    }
    if (check !== webUpdateCheck || state?.connection !== "connected") return;
    const available =
      /^[a-f0-9]{64}$/.test(latest) && latest !== loadedWebRevision;
    if (webUpdateAvailable === available) return;
    webUpdateAvailable = available;
    const control = $(sessionWindow ? "thread-actions" : "preferences");
    const label = sessionWindow ? "Session actions" : "Preferences";
    control.toggleAttribute("data-web-update", available);
    control.title = available ? `${label} · Web console update available` : label;
    control.setAttribute("aria-label", control.title);
    if (sessionWindow) {
      sessionPreferences.textContent = available
        ? "Preferences · Update available"
        : "Preferences…";
    }
    const announcement = sessionWindow
      ? "Web console update available in Session actions, Preferences."
      : "Web console update available in Preferences.";
    $("web-update-status").textContent = available ? announcement : "";
    schedule();
  } catch {
    // Static and older hosts can omit the asset revision.
  }
}

let accountResetting = false;
let activeRecordedImage;
let pendingDraftIdentity;
function readDraftIdentity() {
  if (pendingDraftIdentity) return pendingDraftIdentity;
  const request = client.catalogViewOwner().finally(() => {
    if (pendingDraftIdentity === request) pendingDraftIdentity = null;
  });
  return (pendingDraftIdentity = request);
}
const draftScope = installDraftScope(
  readDraftIdentity,
  (key, value) => attachmentDrafts.saveValue(key, value),
  () => {
    accountResetting = true;
    clearWorktreeLabel();
    workspaceTerminal.reset({ restoreFocus: false });
    client.close();
    try {
      for (const key of [
        catalogViewKey,
        "codex-web-session-visits",
        "codex-web-viewed-diffs",
      ]) sessionStorage.removeItem(key);
    } catch {}
    const markers = history.state?.[slackMarkerKey];
    history.replaceState(markers ? { [slackMarkerKey]: markers } : null, "", location.href);
    location.reload();
  },
  schedule,
);
let diffReviewAccount;
const reconnectInputs = installReconnectInputs();
let activeSearchSources = null;
const visiblePreviewIds = new Set();
const client = createAgentClient({
  onDrainProgress: showDrainProgress,
  onDrainQueued() {
    const side = sideSelected();
    const title = ccxBoot.catalogLabel(side ? selectedSideTitle() : threadTitle(state.thread));
    rowFeedback(`Queued in ${side ? "side chat" : "session"} “${title}”.`);
  },
  async draftThreadIds(checkedAllPages) {
    const ids = checkedAllPages ? new Set([...drafts.keys(), ...attachmentDrafts.keys()]) : emptyDrafts;
    if (!ids.size || accountResetting || !(await draftScope.ready({ waitForCurrentCheck: true }))) return [];
    return [...ids].filter(isCatalogDraft);
  },
  singleThreadId,
  directThreadId: singleThreadId,
  filePreviewOnly,
  retrySessionWriter: !fileWindow && !diffWindow,
  restoringEarlierTurn: id => pendingReading?.owner.id === id && pendingReading.saved.beforeLatest,
  linkedTurn(id, parent) {
    return pendingTurnLink?.owner === id && pendingTurnLink.main === parent && pendingTurnLink.account === state.catalogAccount
      ? pendingTurnLink.turn : null;
  },
  beforeSavedHistoryReplaced() {
    if (readingOwner) pendingReading = readingBeforeHistoryReplacement();
  },
  monitorHost: !diffWindow && !fileWindow,
  hostResourcesVisible,
  hostProcessRequest: () =>
    !accountResetting && dialogAccount === state?.catalogAccount ? resourceMonitor.processRequest() : null,
  onHostProcesses: (snapshot, error) => resourceMonitor.updateProcesses(snapshot, error),
  initialSideId: launchSide,
  visiblePreviewIds,
  onSideDraft: recordDraftDelivery,
  onRequestResolved: (owner, requestId) => decisionInbox?.forgetRequest(owner, requestId),
  onCommandCompleted: (id, item) => backgroundCommandView?.complete(id, item),
  onAgentMessage(id, turn, item) {
    if (id === state?.selectedId && id === renderedThread && !followingLatest &&
        state.connection === "connected" && !state.loadingThread)
      newHistoryMessages.add(`${turn}/${item}`);
  },
  observeCatalogMessage,
  expandedCatalogMessageIds(owner) {
    if (catalogPreview?.id !== owner) return [];
    return ["prompt", "reply"].flatMap((role) => {
      const target = $(`catalog-preview-${role}-read`).messageTarget;
      return target?.owner === owner && target.item && (target.loading || target.text !== undefined)
        ? [target.item] : [];
    });
  },
  observeCatalogFailure(owner, turn, message) {
    if (catalogPreview?.id !== owner) return;
    const target = $("catalog-preview-reason-read").messageTarget;
    if (target?.owner === owner && target.turn === turn && (target.loading || target.text !== undefined))
      target.text = message;
  },
  onQueueSnapshot(threadId, rows, canRetry = true) {
    for (const draft of draftDeliveries.values()) {
      if (
        draft.sideId !== threadId ||
        (draft.status !== "checking" && draft.status !== "queueUnavailable")
      )
        continue;
      if (!rows) {
        const status = canRetry ? "queueUnavailable" : "recover";
        if (draft.status !== status) recordDraftDelivery({ id: draft.id, status });
        continue;
      }
      const queued = rows.some(row => draft.queuedSubmissionId
        ? row.id === draft.queuedSubmissionId
        : row.clientUserMessageId === draft.id);
      const delivered = draft.queueUnconfirmed && state.thread?.id === threadId &&
        state.turns.some(turn => turn.items?.some(item => item.type === "userMessage" && item.clientId === draft.id));
      recordDraftDelivery({
        id: draft.id,
        status: queued || delivered ? "settled" : "recover",
      });
    }
  },
  onSideArchived(parentId, sideId) {
    const url = new URL(location.href);
    if (
      url.searchParams.get("thread") !== parentId ||
      url.searchParams.get("side") !== sideId
    )
      return;
    if (fileWindow) {
      url.searchParams.delete("side");
      history.replaceState(history.state, "", url);
    } else updateUrl(parentId, true);
  },
  pinnedSectionId: document.querySelector('meta[name="codex-pinned-section"]')
    .content,
  restartUiBlocker() {
    if (document.querySelector("dialog[open]")) return "dialog";
    if (document.querySelector("form[data-unsent-response]")) return "answer";
    if (filePicker) return "file";
    if (composerEdit) return "edit";
    if (client.recentArchive) return "archive";
    if (accountResetting || draftScope.pending || sending.size || catalogPreview || pendingLinkedTab)
      return "session";
    return "";
  },
  beforeDisconnect(current) {
    clearWorktreeLabel();
    disconnectedCatalogRows = current.threads;
    clearOpeningCatalog();
    filePreviewConnected = false;
    filePreview?.disconnect();
    decisionInbox?.clearDrafts();
    clearedCatalogFilters = null;
    if (!pendingReading && !pendingTurnLink && !openingUnread &&
        readingOwner?.saved && !readingOwner.temporary && readingOwner.id === current.selectedId) {
      pendingReading = readingBeforeHistoryReplacement();
      if (pendingReading) pendingReading.reconnecting = true;
    }
    reconnectFilter =
      !sessionWindow && !accountResetting && !draftScope.pending &&
      catalogOwner === current.catalogAccount && selectionOwner &&
      selectionOwner === savedFilterOwner
        ? { owner: selectionOwner, filter, draftsWithAttachments, account: catalogOwner }
        : null;
    pendingDraftIdentity = null;
    draftScope.interrupted();
    closeCatalogPreview(false);
    diffPanel?.resetReviewOwner();
    pendingLinkedTab?.finish();
    if (reconnectSelectionOwner) {
      // This socket never verified the owner of newly checked rows.
      const unverified = new Set(
        sessionSelection.selectedIds.filter((id) => !reconnectSelectionOwner.ids.has(id)),
      );
      if (unverified.size) sessionSelection.discard(unverified);
    } else if (sessionSelection.count) {
      reconnectSelectionOwner = {
        owner: selectionOwner,
        ids: new Set(sessionSelection.selectedIds),
      };
    }
    selectionOwner = null;
    if (sessionSelection.count) rowMenu.dismiss(true);
    batchConnection++;
    if ($("dialog").open && $("dialog-body").querySelector(".batch-sessions"))
      $("dialog").close();
    captureCatalogPosition();
    if (!current.selectedId && lastCatalogPosition?.scope === catalogReturnScope())
      reloadCatalogPosition = true;
    reconnectInputs.capture(current);
  },
  onConnected(revision) {
    filePreviewConnected = true;
    filePreview?.connect();
    draftScope.connected();
    reconnectInputs.connected(state);
    $("discard-pending-preferences")?.remove();
    void checkWebUpdate(revision);
    preferenceEditor?.reconnected();
    void restorePendingPreferences();
  },
  onCatalogRefresh() {
    disconnectedCatalogRows = undefined;
    // Recheck the time zone on a poll even when the tab never loses focus.
    stopCalendarTimer();
  },
  onCatalogRowChange(before, after) {
    if (before === catalogThreads || before === patchedRows) patchedRows = after;
  },
  onCatalogSnippetChange(id, before, after) {
    patchedRows = undefined;
    // The selected parent's snippet does not change its child agents.
    if (childThreads === before && id === childSession) childThreads = after;
    if (before !== catalogThreads && before !== snippetRows) return;
    if (before === catalogThreads) changedSnippets.clear();
    snippetRows = after;
    changedSnippets.add(id);
  },
  onInitialCatalogPages(rows) {
    disconnectedCatalogRows = undefined;
    // Paint each verified startup page before the next full application frame.
    if (catalogThreads === rows) return;
    queueMicrotask(() => {
      if (state.threads === rows && catalogThreads !== rows &&
          (catalogOwner === undefined || catalogOwner === state.catalogAccount) &&
          !state.selectedId && !sessionWindow && !accountResetting && !draftScope.pending && !document.hidden) {
        if (!appearanceDraft) applyTheme(state.preferences);
        renderCatalog();
      }
    });
  },
  connect: (route) => ccxBoot.takeSocket(token, route),
  handshake: ccxBoot.handshake,
  scheduleHistory(read, purpose) {
    const route = new URLSearchParams(location.search);
    if (route.has("diff") && route.has("worktree")) return;
    // Let the foreground tab paint the newest turn before its older page can arrive.
    if (document.hidden || (purpose === "catalog" && renderedThread === state.selectedId && previousTurns === state.turns)) setTimeout(read, 0);
    else requestAnimationFrame(() => setTimeout(read, 0));
  },
  onChange(next) {
    if (activeSearchSources && !activeSearchSources.current(next)) activeSearchSources.dismiss();
    if (activeRecordedImage && !activeRecordedImage.current(next, activeRecordedImage.opener)) closeRecordedImage(false);
    if (accountResetting) return;
    if (diffReviewAccount !== next.catalogAccount) {
      if (diffReviewAccount !== undefined) {
        if (reconnectFilter && reconnectFilter.account !== diffReviewAccount)
          reconnectFilter = null;
        pendingDraftIdentity = null;
        draftScope.check(true);
        filePreview?.closeMenu(true);
        if ($("file-preview").open) {
          filePreview?.close();
          syncFileRoute();
        }
        rowMenu.dismissPending(false);
        diffPanel?.resetReviewOwner();
      }
      diffReviewAccount = next.catalogAccount;
    }
    reconnectInputs.visit(next);
    if (next.connection !== "connected" || next.catalogAccount !== dialogAccount)
      clearSavedViewPicker?.();
    switchReadingPosition(next);
    if (pendingTurnLink) {
      pendingTurnLink.account ??= next.catalogAccount;
      if (pendingTurnLink.account !== next.catalogAccount)
        pendingTurnLink = null;
      else if (
        pendingTurnLink.started &&
        (next.connection !== "connected" || next.loadingThread)
      )
        pendingTurnLink = pendingTurnLink.turn
          ? { ...pendingTurnLink, started: false }
          : null;
    }
    if (
      $("dialog").open &&
      $("dialog-body").querySelector(".saved-view-picker, .pin-destination-picker") &&
      (next.connection !== "connected" || next.catalogAccount !== dialogAccount)
    )
      $("dialog").close();
    if (catalogOwner !== undefined && catalogOwner !== next.catalogAccount) {
      disconnectedCatalogRows = undefined;
      clearOpeningCatalog();
      clearTimeout(firstSidebarTimer);
      firstSidebarTimer = undefined;
      closeCatalogPreview(false);
      pendingLinkedTab?.finish();
      reconnectSelectionOwner = undefined;
      selectionOwner = null;
      reloadedSelection = null;
      batchConnection++;
      pendingPreferences = null;
      if (preferenceEditor) $("dialog").close();
      savedFilterOwner = null;
      lastAppliedViewName = null;
      filterOwnerCheck = null;
      savedViewFailure = null;
      unverifiedDirectory = "";
      catalogColorFilter.dismiss();
      recentDirectoryFilters.clear();
      pendingDirectoryFilter = "";
      catalogReturn = null;
      pendingCatalogReturn = null;
      reloadCatalogPosition = false;
      lastCatalogPosition = null;
      $("catalog").scrollTop = 0;
      if (history.state?.catalogReturn) {
        const entry = { ...history.state };
        delete entry.catalogReturn;
        history.replaceState(entry, "");
      }
    }
    if (next.connection !== "connected" || (state && next.catalogAccount !== state.catalogAccount))
      hostDirectoryPicker?.close(false);
    if (next.connection === "disconnected") {
      filterOwnerCheck = null;
      if (!savedFilterOwner) unverifiedDirectory = catalogDirectory;
      pendingDirectoryFilter = "";
      for (const id of recentDirectoryFilters.keys())
        recentDirectoryFilters.set(id, null);
      if (
        $("dialog").open &&
        $("dialog-body").querySelector(".directory-filter-choices")
      )
        $("dialog").close();
    }
    state = next;
    if (next.openingMessage && next.selectedId === renderedThread && !draftScope.pending && !pendingTurnLink && canShowOpeningReply()) {
      const preview = $("opening-message");
      setText(preview, next.openingMessage);
      preview.hidden = false;
    }
    if (next?.thread?.id === next.selectedId && next.connection === "connected") rememberReconnectOwner(next.selectedId);
    if (!diffWindow && selected !== next.selectedId) {
      rowMenu.dismissPending(false);
      catalogReturnInteraction = null;
      // Rendering can wait a frame. Conceal the departing transcript before switching the draft.
      $("history").hidden = Boolean(selected && next.selectedId && disclosureThread !== next.selectedId);
      selected = next.selectedId;
      messageBox.value = readDraft(selected);
      composerState();
    } else if (!diffWindow && sideSelected() && !draftScope.pending && messageBox.disabled !== messageBoxDisabled()) {
      composerState();
    }
    schedule();
    // A visible linked tab can wait seconds for its first animation frames.
    const id = next.selectedId;
    const sidebarChanged = openingSidebar && id === openingSidebar &&
      (next.recentSideChats !== catalogRecentSideChats || (next.catalogStatus === "ready" && catalogThreads !== next.threads));
    if ((firstLinkedThread && id === firstLinkedThread || sidebarChanged) && next.thread?.id === id &&
        !next.loadingThread && !next.creatingSide && !draftScope.pending && next.connection === "connected") {
      firstLinkedThread = null;
      const visit = linkActivation;
      queueMicrotask(() => renderOpenedThread(id, visit));
    }
  },
});
let state = null;
let pendingTurnLink = transcriptTurnTarget(launchParams);
let frame = 0;
const tabIcon = $("tab-icon");
const neutralTabIcon = tabIcon.getAttribute("href");
let iconRevision, iconSelection;
function setTabIcon(href) {
  if (tabIcon.getAttribute("href") !== href) tabIcon.setAttribute("href", href);
}
function syncTabIcon() {
  if (sessionWindow) return;
  let href = neutralTabIcon;
  if (state?.connection === "connected" && state.catalogStatus === "ready" &&
      !draftScope.pending && !accountResetting) {
    const selected = client.historyAvailability(state.selectedId) === "online" && state.thread;
    const selectedStatus = selected ? status(selected) : null;
    const selection = selectedStatus && `${selected.id}/${selectedStatus[0]}`;
    const revision = client.catalogAttentionRevision;
    if (iconRevision === revision && iconSelection === selection) return;
    iconRevision = revision;
    iconSelection = selection;
    if (state.threads.some((thread) => {
      const current = thread.id === selected?.id ? selectedStatus : status(thread, false);
      return statusGroup(catalogStatus(thread, current)[0]) === "attention";
    }))
      href = tabIcon.dataset.attention;
  } else {
    iconRevision = null;
  }
  setTabIcon(href);
}
function schedule() {
  // Browsers can suspend animation frames while another tab has focus.
  syncTabIcon();
  if (!frame) frame = requestAnimationFrame(render);
}

function threadTitle(thread, fallback = "Untitled session") {
  return (
    thread?.name || ccxBoot.promptPreviewLabel(thread?.preview?.trim() || "") || thread?.agentNickname || fallback
  );
}
const responseWaitLabel = "Waiting for a response";
const savedProgressLabel = "In progress when history was saved";
function status(thread, selected = thread?.id && state?.thread?.id === thread.id) {
  if (!selected) return ccxBoot.reportedStatus(thread?.status);
  if (client.showingSavedHistory) return ["saved", "Saved"];
  const active = state.activeTurnId;
  const requests = state.requests.filter(({ method, params }) =>
    params.threadId === thread.id &&
    (method === ELICITATION_REQUEST || !active || !params.turnId || params.turnId === active),
  );
  if (requests.some((r) => r.method === ELICITATION_REQUEST))
    return ["input", "Needs input"];
  return ccxBoot.reportedStatus(
    state.thread.status,
    requests.some((r) => r.method.endsWith("/requestApproval")),
    requests.some((r) => r.method === "item/tool/requestUserInput"),
    active && (state.waitingForResponse ? responseWaitLabel : "Working"),
  );
}
function catalogStatus(thread, runtime = status(thread)) {
  return runtime[0] !== "approval" && ccxBoot.catalogNeedsInput(thread)
    ? ["input", "Needs input"]
    : runtime;
}
function reportedChildOutcome(child, key, observed) {
  if (observed) {
    if (child.hasPendingAsyncQuestion && canAcceptCatalogInput(child) && ["Completed", "Idle", "Saved"].includes(observed))
      return "Needs input";
    return observed;
  }
  if (key === "approval") return "Waiting for approval";
  if (key === "input") return "Needs input";
  if (key === "working") return "Running";
  if (key === "error") return "Failed";
  return childTurnStatuses[child.latestTurn?.status] || null;
}
// Share the selected parent's observations across all children in one search or render.
function catalogAgentOutcomes() {
  let selectedAgents;
  return (thread, runtime, key, lastTurnFailed) => {
    const parent = spawnedSessionParent(thread);
    if (!parent) return;
    runtime ??= status(thread);
    key ??= catalogStatus(thread, runtime)[0];
    let observed;
    if (parent === state.selectedId && state.thread?.id === parent) {
      if (!selectedAgents) {
        const saved = savedChildren?.current() ? savedChildren : undefined;
        const children = childAgentRows(state.thread, state.turns, state.threads, saved);
        selectedAgents = new Map(children.map(agent => [agent.id, agent.status]));
      }
      observed = selectedAgents.get(thread.id);
    }
    const outcome = reportedChildOutcome(thread, canAcceptCatalogInput(thread) ? key : runtime[0], observed);
    const failed = lastTurnFailed ?? hasFailedLastTurn(thread, key);
    const issue = agentRowIssue(outcome, key, failed);
    const searchLabel = outcome === "Failed" && failed
      ? failedTurnLabel : issue || confirmedAgentOutcome(outcome);
    return { parent, outcome, issue, searchLabel };
  };
}
const failedTurnLabel = "Last turn failed";
function hasFailedLastTurn(thread, statusKey) {
  return (
    (statusKey === "idle" || statusKey === "saved" || statusKey === "error") &&
    thread.latestTurn?.status === "failed"
  );
}
function reviewableFailureId(thread) {
  if (
    !thread ||
    state.connection !== "connected" ||
    draftScope.pending ||
    accountResetting ||
    catalogOwner !== state.catalogAccount ||
    !client.hasCatalogMembership(thread.id)
  )
    return null;
  const key = catalogStatus(thread)[0];
  const last = hasFailedLastTurn(thread, key) ? thread.latestTurn : null;
  if (
    key === "error" &&
    !last?.errorMessage &&
    thread.lastConfirmedFailure?.errorMessage
  )
    return thread.lastConfirmedFailure.id;
  return last?.id ?? null;
}

function catalogFailureReason(thread, statusKey) {
  const message = thread.latestTurn?.errorMessage;
  return message && hasFailedLastTurn(thread, statusKey ?? catalogStatus(thread)[0])
    ? message
    : "";
}
let wakeFormats, checkedWakeFormats, detailFormat;
const dateTimeFields = {
  year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric",
};
function timeDetail(date) {
  detailFormat ??= new Intl.DateTimeFormat(undefined, dateTimeFields);
  return detailFormat.format(date);
}
function scheduledTimeFormats() {
  if (checkedWakeFormats) return checkedWakeFormats;
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  if (wakeFormats?.locale !== locale || wakeFormats.timeZone !== timeZone) {
    wakeFormats = {
      locale, timeZone,
      clock: new Intl.DateTimeFormat(undefined, {
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      }),
      details: new Intl.DateTimeFormat(undefined, { ...dateTimeFields, timeZoneName: "short" }),
    };
  }
  // Rows rendered together share one lookup of the browser's current locale and time zone.
  checkedWakeFormats = wakeFormats;
  queueMicrotask(() => { checkedWakeFormats = undefined; });
  return wakeFormats;
}
function scheduledStatus(wake, statusLabel, today = new Date(Date.now()), format = scheduledTimeFormats()) {
  const when = new Date(wake.atMs);
  const label = `${statusLabel} · ${wake.check ? "Checks" : "Wakes"} at ${format.clock.format(when)}`;
  const date =
    when.toDateString() === today.toDateString()
      ? ""
      : ` · ${localDateLabel(when, today)}`;
  return { when, label, date };
}
function decisionTimeLabel(timing, earliest) {
  const date = new Date(timing.at);
  return `${timing.label} ${localTimeLabel(date)}${timing.at === earliest ? " · Earliest known" : ""}`;
}
function catalogStatusText(thread, [key, label] = catalogStatus(thread)) {
  if (label === responseWaitLabel) return `Working · ${label}`;
  const wake = (key === "idle" || key === "saved") && upcomingWake(thread);
  if (!wake) return label;
  const scheduled = scheduledStatus(wake, label);
  return scheduled.label + scheduled.date;
}
function pill(thread, previous, [key, label] = status(thread), match) {
  const wake = (key === "idle" || key === "saved") && upcomingWake(thread);
  const format = wake && scheduledTimeFormats();
  const priorWake = previous?.scheduledWake;
  if (wake && priorWake?.atMs === wake.atMs && priorWake.check === wake.check &&
      priorWake.unit === wake.unit && previous.wakeFormat === format && previous.dataset.status === key &&
      previous.statusLabel === label && previous.statusMatch === match) return previous;
  const reuse = !wake && previous?.dataset.status === key && !previous.classList.contains("scheduled");
  if (reuse && previous.statusLabel === label && previous.statusMatch === match) return previous;
  const node = reuse ? previous : el("span", "pill");
  node.textContent = label;
  node.dataset.status = key;
  node.toggleAttribute("data-response-wait", label === responseWaitLabel);
  node.statusLabel = label;
  node.statusMatch = match;
  if (wake) {
    node.scheduledWake = wake;
    node.classList.add("scheduled");
    node.refreshClock = (today, currentFormat = scheduledTimeFormats()) => {
      const scheduled = scheduledStatus(wake, label, today, currentFormat);
      node.wakeFormat = currentFormat;
      node.textContent = scheduled.label;
      if (scheduled.date) node.append(el("span", "wake-date", scheduled.date));
      node.title = `${label} · ${wake.unit} · ${currentFormat.details.format(scheduled.when)}`;
      node.setAttribute("aria-label", node.textContent);
      markStatusMatch(node, match);
    };
    node.refreshClock(new Date(Date.now()), format);
  } else markStatusMatch(node, match);
  return node;
}
function markStatusMatch(node, match) {
  const hit = match?.exec(node.textContent);
  if (!hit) return;
  // The date in a scheduled badge has its own nonwrapping span.
  const first = node.firstChild;
  const point = (offset) =>
    offset > first.length
      ? [node.lastElementChild.firstChild, offset - first.length]
      : [first, offset];
  const range = document.createRange();
  range.setStart(...point(hit.index));
  range.setEnd(...point(hit.index + hit[0].length));
  const mark = el("mark");
  mark.append(range.extractContents());
  range.insertNode(mark);
}
function upcomingWake(thread) {
  const kind = thread?.status?.type;
  if (kind !== "idle" && kind !== "notLoaded") return null;
  const wake = state?.wakes?.[thread.id];
  return wake?.atMs > Date.now() ? wake : null;
}
function catalogIsShown() {
  return !state?.selectedId ||
    (duoLayout.mode ? duoLayout.mode === "sessions-chat" :
      !phoneHeader.matches && !$("workspace").hasAttribute("data-conversation-maximized"));
}

let catalogClock, lastCatalogTick, nextCatalogTick = Infinity, catalogClockFormat;
let catalogWakesFrom = -Infinity, catalogWakesUntil = Infinity;
const catalogTimeDeadlines = new Map();
function refreshCatalogTimes(calendarChanged = false, tick = false) {
  clearTimeout(catalogClock);
  if (document.hidden) {
    catalogTimeDeadlines.clear();
    lastCatalogTick = undefined;
    return;
  }
  const now = Date.now();
  if (!catalogIsShown()) {
    catalogTimeDeadlines.clear();
    lastCatalogTick = undefined;
    if ($("navigator").open && Number.isFinite(catalogWakesUntil))
      catalogClock = setTimeout(schedule, Math.min(catalogWakesUntil - now, 86_400_000));
    return;
  }
  if (now < catalogWakesFrom || now >= catalogWakesUntil) {
    schedule();
    return;
  }
  const today = new Date(now);
  const formatChanged = catalogClockFormat !== undefined && catalogClockFormat !== calendarFormat;
  calendarChanged ||= formatChanged ||
    (lastCatalogTick !== undefined && lastCatalogTick < calendarStart);
  catalogClockFormat = calendarFormat;
  const day = today.toDateString();
  let times;
  if (!tick || calendarChanged || now < lastCatalogTick) {
    catalogTimeDeadlines.clear();
    times = $("session-list").querySelectorAll(".row-time[datetime]");
  } else {
    // A throttled timer can have several deadlines ready at once.
    times = [];
    for (const [deadline, labels] of catalogTimeDeadlines) {
      if (deadline > now) continue;
      catalogTimeDeadlines.delete(deadline);
      for (const time of labels) times.push(time);
    }
  }
  for (const time of times) {
    if (
      calendarChanged ||
      now >= (time.nextLabelAt ?? -Infinity) ||
      now < lastCatalogTick
    ) {
      const at = Date.parse(time.dateTime);
      const date = new Date(at);
      let text;
      if (date.toDateString() === day) {
        const age = Math.max(0, now - at);
        const hourly = age >= 3_600_000;
        const unit = hourly ? 3_600_000 : 60_000;
        const count = Math.floor(age / unit);
        text = count ? `${count}${hourly ? "h" : "m"} ago` : "Just now";
        time.nextLabelAt = at + (count + 1) * unit;
      } else {
        text = localDateLabel(date, today);
        time.nextLabelAt = Infinity;
      }
      if (time.textContent !== text) time.textContent = text;
      if (formatChanged) {
        time.title = `${time.closest(".session-entry").timeLabel} ${timeDetail(date)}`;
        time.setAttribute("aria-label", time.title);
      }
    }
    const deadline = time.nextLabelAt;
    if (deadline !== Infinity) {
      const labels = catalogTimeDeadlines.get(deadline);
      if (labels) labels.push(time);
      else catalogTimeDeadlines.set(deadline, [time]);
    }
  }
  let next = catalogWakesUntil;
  for (const deadline of catalogTimeDeadlines.keys()) next = Math.min(next, deadline);
  lastCatalogTick = now;
  nextCatalogTick = next;
  if (Number.isFinite(next))
    catalogClock = setTimeout(
      refreshCatalogTimes,
      Math.min(next - now, 86_400_000),
      false, true,
    );
}
$("navigator").addEventListener("toggle", () => {
  if (!catalogIsShown()) refreshCatalogTimes();
});
function setTime(time, seconds, text, label) {
  const date = Number.isFinite(seconds) ? new Date(seconds * 1000) : null;
  if (date && Number.isFinite(date.getTime())) {
    time.dateTime = date.toISOString();
    time.textContent = text ?? localTimeLabel(date);
    const detail = timeDetail(date);
    time.title = label ? `${label} ${detail}` : detail;
    if (label) time.setAttribute("aria-label", time.title);
  } else {
    time.textContent = text ?? "";
    time.removeAttribute("datetime");
    time.removeAttribute("title");
    time.removeAttribute("aria-label");
  }
  return time;
}

let calendarStart, calendarEnd, calendarFormat, calendarTimer;
function stopCalendarTimer() {
  clearTimeout(calendarTimer);
  calendarTimer = undefined;
}
function resumeCalendar() {
  stopCalendarTimer();
  if (!document.hidden) schedule();
}
function syncCalendar() {
  if (document.hidden) return false;
  const now = Date.now();
  if (calendarTimer && now >= calendarStart && now < calendarEnd) return false;
  const today = new Date(now);
  const start = new Date(now).setHours(0, 0, 0, 0);
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const format = `${locale}/${timeZone}`;
  const changed =
    calendarStart !== undefined &&
    (calendarStart !== start || calendarFormat !== format);
  calendarStart = start;
  calendarEnd = new Date(now).setHours(24, 0, 0, 0);
  calendarFormat = format;
  stopCalendarTimer();
  calendarTimer = setTimeout(resumeCalendar, calendarEnd - now);
  if (changed) {
    detailFormat = undefined;
    rowsBeforeCatalogSearch = undefined;
    resetLocalTimeFormats();
    refreshFinderDates();
    const anchor = !followingLatest && historyReadingAnchor();
    for (const time of $("messages").querySelectorAll("time[datetime]")) {
      const date = new Date(time.dateTime);
      const text = localTimeLabel(date, today);
      if (time.textContent !== text) time.textContent = text;
      const title = timeDetail(date);
      if (time.title !== title) time.title = title;
    }
    if (anchor) restoreHistoryReadingAnchor(anchor);
    for (const node of document.querySelectorAll(".pill.scheduled"))
      node.refreshClock(today);
    if (!sessionWindow) refreshCatalogTimes(true);
    if ($("resource-details")?.isConnected) resourceMonitor.updateTime();
    contextTurns = catalogOptions = lastHeaderProfile = undefined;
  }
  return changed;
}
const drafts = new Map();
const reconnectOwners = new Map();
function rememberReconnectOwner(id) {
  if (
    id &&
    state?.thread?.id === id &&
    state.selectedId === id &&
    state.connection === "connected"
  )
    reconnectOwners.set(id, state.thread.name || "saved session");
}

const draftPrefix = draftScope.prefix + "codex-draft:";
const pluginDrafts = new Map();
const pluginDraftKey = (id) => draftScope.prefix + "codex-plugin-draft:" + id;
function draftPlugins(id, text) {
  if (!id || !text) return [];
  let saved = pluginDrafts.get(id);
  if (saved === undefined) {
    try {
      saved = JSON.parse(sessionStorage.getItem(pluginDraftKey(id)));
    } catch {}
    pluginDrafts.set(id, saved || null);
  }
  if (saved?.text !== text || !Array.isArray(saved.bindings)) return [];
  const validRange = (r) =>
    Number.isSafeInteger(r?.start) &&
    Number.isSafeInteger(r.end) &&
    r.start >= 0 &&
    r.end > r.start &&
    r.end <= text.length &&
    /^[@$]/.test(text.slice(r.start, r.end));
  return saved.bindings.filter(
    (b) =>
      typeof b?.name === "string" &&
      typeof b.path === "string" &&
      /^plugin:\/\/[^?\s]+(?:\?[^\s]*)?$/.test(b.path) &&
      (b.start === null
        ? Array.isArray(b.candidates) &&
          b.candidates.length > 1 &&
          b.candidates.every(validRange)
        : validRange(b)),
  );
}
function saveDraftPlugins(id, text, bindings) {
  const saved = bindings?.length ? { text, bindings } : null;
  if (!saved && !pluginDrafts.get(id)) return;
  pluginDrafts.set(id, saved);
  try {
    if (saved)
      sessionStorage.setItem(pluginDraftKey(id), JSON.stringify(saved));
    else sessionStorage.removeItem(pluginDraftKey(id));
  } catch {}
}
function offsetPlugins(bindings, offset) {
  return (bindings || []).map((b) =>
    b.start === null
      ? {
          ...b,
          candidates: b.candidates.map((r) => ({
            start: r.start + offset,
            end: r.end + offset,
          })),
        }
      : { ...b, start: b.start + offset, end: b.end + offset },
  );
}
const draftOrderKey = draftScope.prefix + "codex-draft-edit-order";
const emptyDraftPrefix = draftScope.prefix + "codex-empty-draft:";
const emptyDrafts = new Set();
const draftEdits = new Map();
let editSequence = 0;
let draftOrderUnsaved = false;
try {
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(draftPrefix)) drafts.set(key.slice(draftPrefix.length), null);
    else if (key.startsWith(emptyDraftPrefix)) emptyDrafts.add(key.slice(emptyDraftPrefix.length));
  }
  const order = JSON.parse(sessionStorage.getItem(draftOrderKey) || "[]");
  if (Array.isArray(order))
    for (const id of order)
      if (typeof id === "string" && sessionIdPattern.test(id))
        draftEdits.set(id, ++editSequence);
} catch {
  // Drafts still work in memory when tab storage is unavailable.
}
const draftDeliveryKey = draftScope.prefix + "codex-pending-side-drafts";
const draftDeliveries = new Map();
try {
  for (const draft of JSON.parse(
    sessionStorage.getItem(draftDeliveryKey) || "[]",
  ))
    if (
      typeof draft?.mainId === "string" &&
      typeof draft.sideId === "string" &&
      typeof draft.id === "string" &&
      typeof draft.text === "string" &&
      Array.isArray(draft.images) &&
      (!draft.target ||
        (["composer", "temporary"].includes(draft.target) &&
          Array.isArray(draft.attachmentNames) &&
          draft.attachmentNames.every((name) => typeof name === "string")))
    )
      draftDeliveries.set(draft.id, {
        ...draft,
        status:
          (draft.queuedSubmissionId || draft.queueUnconfirmed) && draft.target !== "temporary"
            ? "checking"
            : "recover",
      });
} catch {
  // Current-tab drafts still work if browser storage is unavailable.
}
function recordDraftDelivery(change) {
  const previous = draftDeliveries.get(change.id);
  if (change.text || change.images?.length) draftScope.claim();
  if (change.status === "queued" && !change.target) {
    // The temporary queue owns delivery until the daemon starts the queued message.
    draftDeliveries.set(change.id, change);
  } else if (change.status === "settled") draftDeliveries.delete(change.id);
  else
    draftDeliveries.set(change.id, {
      ...draftDeliveries.get(change.id),
      ...change,
    });
  if (previous?.target && (change.status === "settled" || change.images !== undefined)) {
    for (const file of previous.images)
      if (file.part?.type === "file" || file.storedPart) attachmentDrafts.releaseFile(previous.sideId, file);
  }
  try {
    if (draftDeliveries.size) {
      const drafts = [...draftDeliveries.values()].map((draft) => {
        if (!draft.target || draft.queuedSubmissionId) return draft;
        const files = draft.images.filter(file => file.part?.type === "file" || file.storedPart);
        if (!files.length) return { ...draft, images: [] };
        return {
          ...draft,
          images: files.map(file => attachmentDrafts.deliveryReference(file)),
          attachmentNames: [
            ...files.map(file => file.name),
            ...draft.images.filter(file => file.part?.type !== "file" && !file.storedPart).map(file => file.name),
            ...draft.attachmentNames.slice(draft.images.length),
          ],
        };
      });
      try {
        sessionStorage.setItem(draftDeliveryKey, JSON.stringify(drafts));
      } catch {
        // Large queued images may only fit in memory. Keep the text and attachment names across reload.
        const saved = attachmentDrafts.saveValue(
          draftDeliveryKey,
          JSON.stringify(
            drafts.map((draft) =>
              draft.queuedSubmissionId
                ? {
                    ...draft,
                    attachmentNames: [
                      ...draft.attachmentNames,
                      ...draft.images
                        .filter((image) => image.url)
                        .map((image) => image.name),
                    ],
                    images: draft.images.filter((image) => !image.url),
                  }
                : draft,
            ),
          ),
          true,
        );
        if (!saved) {
          schedule();
          return false;
        }
      }
    } else sessionStorage.removeItem(draftDeliveryKey);
  } catch {
    schedule();
    return false;
  }
  schedule();
  return true;
}
let filter = "all";
let checkClearedDrafts = false;
let draftsWithAttachments = false;
let catalogDirectory = "";
let pendingDirectoryFilter = "";
const recentDirectoryFilters = new Map();
let catalogColor = "";
let savedFilterOwner, filterOwnerCheck, savedViewFailure, lastAppliedViewName, clearSavedViewPicker;
let reconnectFilter;
let unverifiedDirectory = "";
let selected;
let renderedThread;
let catalogReturn;
let pendingCatalogReturn;
let reloadCatalogPosition = false;
let lastCatalogPosition;
let catalogDeparture;
let departingCatalogView;
let catalogViewHidden = false;
let catalogReturnInteraction;
let previousTurns,
  previousHooks,
  previousCheckpointAccess,
  previousForkAccess,
  previousTurnLinkAccess;
let previousRequests;
let previousQuestions;
let previousSubmittedQuestions,
  previousUnconfirmedQuestions,
  previousQuestionAvailability;
let previousGroupMode, previousPinPrompt;
let answersOnly = false;
let previousFirst;
let lastError;
let previousMain;
const sending = new Map();
const directoryRequests = new Map();
const finePointer = matchMedia("(hover: hover) and (pointer: fine)");
const mobileActivityLayout = matchMedia(
  "(max-width: 760px), (pointer: coarse)",
);
mobileActivityLayout.addEventListener("change", schedule);
const phoneHeader = matchMedia("(max-width: 760px)");
const duoLayout = installDuoLayout({
  enabled: !sessionWindow && !diffWindow && !fileWindow,
  onDiff: setDuoDiffVisible,
  onChange: schedule,
});
const maximizeConversation = $("maximize-conversation");
function setConversationMaximized(maximized) {
  $("workspace").toggleAttribute("data-conversation-maximized", maximized);
  const action = maximized ? "Restore conversation layout" : "Maximize conversation";
  maximizeConversation.title = action;
  maximizeConversation.setAttribute("aria-label", action);
  maximizeConversation.querySelector("use").setAttribute("href", maximized ? "#restore-panel" : "#maximize-panel");
}
maximizeConversation.onclick = () => {
  const reading = canAnchorBeforeReflow();
  const place = reading && captureReflowPosition();
  const row = reading && !place && historyReadingAnchor(true);
  setConversationMaximized(!$("workspace").hasAttribute("data-conversation-maximized"));
  if (!restoreReflowPosition(place) && !restoreHistoryReadingAnchor(row)) alignHistoryBottom();
  schedule();
};
maximizeConversation.onkeydown = (event) => {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
};
const titleRow = $("conversation-title").closest(".conversation-title-row");
const detailsToggle = $("session-details-toggle");
function sessionDetailsCollapsed() {
  return (phoneHeader.matches || duoLayout.mode) && detailsToggle.getAttribute("aria-expanded") === "false";
}
detailsToggle.onclick = () => {
  const expanded = detailsToggle.getAttribute("aria-expanded") === "false";
  detailsToggle.setAttribute("aria-expanded", String(expanded));
  renderDetailsPermission(lastHeaderProfile?.permissions);
  updateWorktreeLabel(state?.thread);
};
function placeSessionTitle() {
  const compact = (phoneHeader.matches || duoLayout.mode) && !$("conversation").hidden;
  const connection = $("connection");
  const target = compact ? connection : $("session-info");
  if (titleRow.parentElement !== target.parentElement) {
    const focused =
      titleRow.contains(document.activeElement) && document.activeElement;
    target.before(titleRow);
    if (focused) focused.focus({ preventScroll: true });
  }
}
phoneHeader.addEventListener("change", () => {
  placeSessionTitle();
  schedule();
});
function sideSelected() {
  return Boolean(state?.mainId && state.selectedId !== state.mainId);
}
function transcriptTurnTarget(params) {
  const main = exactSessionId(params.get("thread"));
  const side = params.has("side") ? exactSessionId(params.get("side")) : null;
  const turn = params.get("focusTurn");
  if (
    !main ||
    !validTurnLinkId(turn) ||
    params.getAll("thread").length !== 1 ||
    params.getAll("focusTurn").length !== 1 ||
    (params.has("side") &&
      (!side || side === main || params.getAll("side").length !== 1)) ||
    (params.has("view") &&
      (params.get("view") !== "session" ||
        params.getAll("view").length !== 1)) ||
    params.has("diff") ||
    params.has("file")
  )
    return null;
  return { main, owner: side ?? main, turn, account: state?.catalogAccount };
}
function updateUrl(id, replace = false, side = null, turn = null) {
  if (sessionWindow && id !== singleThreadId) return;
  const url = new URL(location.href);
  url.searchParams.delete("linked");
  if (sessionWindow) url.searchParams.set("view", view);
  if (id) url.searchParams.set("thread", id);
  else url.searchParams.delete("thread");
  if (side && id) url.searchParams.set("side", side);
  else url.searchParams.delete("side");
  if (diffWindow) url.searchParams.set("diff", "");
  else url.searchParams.delete("diff");
  url.searchParams.delete("turn");
  url.searchParams.delete("scope");
  url.searchParams.delete("pick");
  url.searchParams.delete("worktree");
  url.searchParams.delete("compare");
  clearFileTarget(url);
  if (id && validTurnLinkId(turn)) url.searchParams.set("focusTurn", turn);
  else url.searchParams.delete("focusTurn");
  pendingTurnLink = transcriptTurnTarget(url.searchParams);
  if (url.href !== location.href) {
    const bookmark =
      catalogReturn && (catalogReturn.destination ?? catalogReturn.id) === id &&
      (catalogReturn.order ? catalogReturn.bookmark : catalogReturn);
    history[replace ? "replaceState" : "pushState"](
      bookmark ? { catalogReturn: bookmark } : {},
      "",
      url,
    );
  }
}
let linkActivation = 0;
let pendingLinkedTab, pendingSideRoute;
function openThread(id, push = true, side = null, turn = null, direct = false) {
  reconnectFilter = null;
  if (push) reloadedSelection = null;
  if (turn) cancelReadingPosition();
  linkActivation++;
  pendingLinkedTab?.finish();
  rowMenu.dismissPending(false);
  if (sessionWindow && (!singleThreadId || id !== singleThreadId)) return;
  workspaceTerminal.restoreDock();
  pendingCatalogReturn = null;
  if (!sessionWindow && id && state?.mainId !== id) {
    catalogReturn = push
      ? rememberCatalogRow(id, side)
      : history.state?.catalogReturn;
  }
  const sameTurnOwner =
    validTurnLinkId(turn) &&
    state?.mainId === id &&
    state.selectedId === (side ?? id) &&
    canLinkTurn();
  if (
    sameTurnOwner &&
    push &&
    !new URLSearchParams(location.search).has("focusTurn")
  ) {
    const turnReturn = {
      owner: state.selectedId,
      account: state.catalogAccount,
      top: scroller.scrollTop,
      latest: followingLatest,
      earlier: state.historyTurn?.id,
      earlierCursor: client.searchTurnCursor(state.historyTurn),
      anchor: followingLatest ? undefined : captureReadingPosition(),
    };
    history.replaceState({ ...history.state, turnReturn }, "");
  }
  if (push) updateUrl(id, false, side, turn);
  else
    pendingTurnLink = transcriptTurnTarget(
      new URLSearchParams(location.search),
    );
  pendingSideRoute = null;
  if (sameTurnOwner || (push && !side && !turn && !direct && !sessionWindow &&
      id === state?.mainId && client.historyAvailability(id) === "online" &&
      !client.showingSavedHistory && !client.serverDraining && canCompose())) {
    schedule();
    return Promise.resolve();
  }
  if (!side || state?.mainId !== id || state.selectedId === side) {
    // Paint an explicitly opened catalog session as soon as its snapshot is ready.
    const visit = linkActivation;
    const opening = client.openThread(id, side, direct);
    if (!id || !push || direct || turn || sessionWindow)
      return opening.catch(reportRouteError);
    return opening.then(() => renderOpenedThread(side ?? id, visit)).catch(reportRouteError);
  }

  // Browser history can name the destination while its side membership is still being verified.
  const visit = linkActivation, previous = state.selectedId, account = state.catalogAccount;
  pendingSideRoute = side;
  composerState();
  return client.openThread(id, side).catch(error => {
    if (visit === linkActivation && state.mainId === id && state.selectedId === previous &&
        state.catalogAccount === account && state.connection === "connected")
      updateUrl(id, true, previous === id ? null : previous);
    reportRouteError(error);
  }).finally(() => {
    if (visit === linkActivation) {
      pendingSideRoute = null;
      composerState();
    }
  });
}

function canShowOpeningReply() {
  if (document.hidden) return false;
  const params = ccxBoot.route().params;
  return params.get("thread")?.toLowerCase() === state?.selectedId && !params.has("side") &&
    !params.has("linked") && !params.has("file") && !params.has("diff") && !params.has("focusTurn") &&
    (!params.has("view") || params.get("view") === "session");
}
function hideOpeningReply() {
  const preview = $("opening-message");
  setText(preview, "");
  preview.hidden = true;
}
function renderOpenedThread(id, visit) {
  if (frame && visit === linkActivation && state.selectedId === id && state.thread?.id === id &&
      !state.loadingThread && !draftScope.pending && !accountResetting && !document.hidden) {
    cancelAnimationFrame(frame);
    render();
  }
}

function sessionUrl(thread, side, turn = null) {
  const url = new URL(location.origin);
  url.pathname = location.pathname;
  url.searchParams.set("thread", thread);
  if (side) url.searchParams.set("side", side);
  if (turn) url.searchParams.set("focusTurn", turn);
  return url;
}
function linkedWindowUrl(link) {
  const url = sessionUrl(link.main, link.side, link.turn);
  if (link.review) {
    const { path, turn, scope, pick } = link.review;
    return diffWindowUrl(url, path, turn, scope, null, pick);
  }
  url.searchParams.set("view", "session");
  return url;
}
function linkedThreadParam(params) {
  const thread = params.get("thread");
  if (
    params.get("linked") === "1" ||
    /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/i.test(thread)
  )
    return threadLinkId(thread) ?? thread;
  return null;
}
async function followThreadLink(id, replace = false) {
  const from = location.href;
  try {
    const route = await client.resolveThreadLink(id);
    if (!route || location.href !== from) return;
    if (replace) updateUrl(route.main, true, route.side);
    openThread(route.main, !replace, route.side, null, true);
  } catch (error) {
    if (location.href === from) showError(error);
  }
}

function sessionAnchor(url, navigate, current) {
  const anchor = el("a");
  anchor.href = url.href;
  if (sessionWindow) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  }
  anchor.onclick = anchor.onauxclick = (event) => {
    if (event.defaultPrevented || event.altKey || event.button > 1) return;
    if (current && !current()) {
      event.preventDefault();
      return;
    }
    if (
      sessionWindow ||
      event.button ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      if (url.protocol === "http:" && token) {
        event.preventDefault();
        openPrivateTab(new URL(url));
      }
      return;
    }
    event.preventDefault();
    void navigate();
  };
  return anchor;
}

function threadAnchor(id) {
  // The destination may be a saved side conversation whose owner is known only after a read.
  return sessionAnchor(sessionUrl(`codex://threads/${id}`), () => followThreadLink(id));
}
function copySessionLink(thread, side, stillVisible) {
  return copyText(
    sessionUrl(thread, side).href,
    "Session link copied",
    "Copy this session link",
    false,
    stillVisible,
  );
}
function canLinkTurn() {
  const thread = state.thread;
  return Boolean(
    thread &&
      thread.id === state.selectedId &&
      !thread.ephemeral &&
      exactSessionId(state.mainId) &&
      exactSessionId(thread.id) &&
      !state.sessionUnavailable &&
      (!sideSelected() || state.sideStorage === "attached") &&
      ["online", "offline"].includes(client.historyAvailability(thread.id)),
  );
}
const turnButtonTemplates = new Map();
function turnIconButton(label, symbol, click) {
  let template = turnButtonTemplates.get(symbol);
  if (!template) {
    template = button("", "turn-action");
    template.title = label;
    template.setAttribute("aria-label", label);
    template.append(icon(symbol));
    turnButtonTemplates.set(symbol, template);
  }
  const action = template.cloneNode(true);
  action.onclick = click;
  return action;
}

function turnSearchButton(turnId) {
  const owner = state.selectedId, account = state.catalogAccount;
  const search = turnIconButton("Search this turn", "search", event => {
    if (search.isConnected && state.selectedId === owner && state.catalogAccount === account)
      searchTurnMessages(turnId, event.detail > 0);
  });
  search.classList.add("turn-search");
  search.setAttribute("aria-haspopup", "dialog");
  return search;
}

function turnIdButton(id, available = canLinkTurn) {
  const owner = state.selectedId, account = state.catalogAccount;
  const current = () => action.isConnected && available() &&
    state.selectedId === owner && state.catalogAccount === account;
  const action = turnIconButton("Copy turn ID", "copy-id", () => {
    if (current()) void copyText(id, "Turn ID copied", "Copy this turn ID", false, current);
  });
  return action;
}

function turnLinkButton(turnId) {
  const main = state.mainId,
    owner = state.selectedId,
    account = state.catalogAccount;
  const current = () =>
    action.isConnected &&
    state.catalogAccount === account &&
    state.mainId === main &&
    state.selectedId === owner &&
    canLinkTurn();
  const action = turnIconButton("Copy link to this turn", "link-icon", async () => {
    if (!current()) return;
    const attempt = ++copyAttempt;
    const currentCopy = () => attempt === copyAttempt && current();
    try {
      await client.requireUniqueTurn(owner, turnId);
      if (currentCopy()) await copyText(
        sessionUrl(main, owner === main ? null : owner, turnId).href,
        "Turn link copied",
        "Copy this turn link",
        false,
        current,
      );
    } catch (error) { if (currentCopy()) showError(error); }
  });
  return action;
}

function turnActions(turn, canLink, canCopyId) {
  const actions = el("span", "turn-actions");
  if (canLink) actions.append(turnLinkButton(turn.id));
  actions.append(turnSearchButton(turn.id));
  if (canCopyId) actions.append(turnIdButton(turn[recordedTurnId] ?? turn.id));
  return actions;
}
let copyAttempt = 0;
function manualCopyField(text, multiline) {
  const field = el(
    multiline || /[\r\n]/.test(text) ? "textarea" : "input",
    "answer-field",
  );
  field.readOnly = true;
  if (multiline) field.rows = 6;
  field.value = text;
  if (field.value !== text) {
    // Textareas normalize CR and CRLF to LF. Preserve the original on a full copy.
    field.oncopy = (event) => {
      if (
        !event.clipboardData ||
        field.selectionStart !== 0 ||
        field.selectionEnd !== field.value.length
      )
        return;
      event.clipboardData.setData("text/plain", text);
      event.preventDefault();
    };
  }
  return field;
}
async function copyText(
  content,
  confirmation,
  description,
  multiline = false,
  stillVisible,
) {
  const attempt = ++copyAttempt;
  const account = state.catalogAccount;
  const thread = state.selectedId;
  const route = location.href;
  const dialogs = [...document.querySelectorAll("dialog[open]")];
  const current = () =>
    attempt === copyAttempt &&
    account === state.catalogAccount &&
    thread === state.selectedId &&
    route === location.href &&
    (!stillVisible || stillVisible());
  const canFinish = () =>
    current() && document.hasFocus() && [...document.querySelectorAll("dialog[open]")].every(
      (node) => dialogs.includes(node),
    );
  let text = content;
  let copied = false;
  if (content instanceof Blob) {
    if (globalThis.ClipboardItem && navigator.clipboard?.write) {
      try {
        const plain = content.slice(0, content.size, "text/plain");
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": plain })]);
        copied = true;
      } catch {
        // Fall back to writeText if this browser rejects clipboard items.
      }
    }
    if (!copied) {
      if (!canFinish()) return;
      try {
        text = await content.text();
      } catch (error) {
        if (canFinish()) showError(error);
        return false;
      }
      if (!canFinish()) return;
    }
  }
  if (!copied) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Offer manual copying while the view that requested it is still open.
    }
  }
  if (!canFinish()) return;
  if (copied) rowFeedback(confirmation);
  else {
    $("row-feedback").hidden = true;
    const field = manualCopyField(text, multiline);
    const label = el("label", "", description);
    label.append(field);
    const close = button("Close", "secondary", () => $("dialog").close());
    $("dialog-form").onsubmit = (event) => {
      event.preventDefault();
      $("dialog").close();
    };
    dialog("Clipboard unavailable", label, [close], account);
    refreshDialog = () => {
      if (!current()) $("dialog").close();
    };
    field.select();
  }
  return copied;
}
const slackPicker = $("slack-recipient-picker");
const slackInput = $("slack-share-recipient");
const slackSaved = $("slack-share-saved");
const slackSubmit = $("slack-share-submit");
const slackStatus = $("slack-share-status");
const slackReviewed = $("slack-share-reviewed");
const slackAttempts = new Map();
const MAX_SLACK_ATTEMPTS = 32;
const slackMarkerKey = "codex-web-unconfirmed-slack";
try {
  const markers = history.state?.[slackMarkerKey] ?? JSON.parse(sessionStorage.getItem(slackMarkerKey) || "[]");
  for (const marker of markers.slice(0, MAX_SLACK_ATTEMPTS)) {
    if (typeof marker?.id === "string" && /^[a-f0-9]{64}$/.test(marker.item))
      slackAttempts.set(marker.id, { ...marker, unconfirmed: true });
  }
} catch {}
let slackChoice = null, slackFitFrame = 0;

function storeSlackAttempts() {
  const markers = [...slackAttempts.values()].filter((entry) => entry.pending || entry.unconfirmed)
    .map(({ id, item, scope, request }) => ({ id, item, scope, request }));
  try {
    if (markers.length) sessionStorage.setItem(slackMarkerKey, JSON.stringify(markers));
    else sessionStorage.removeItem(slackMarkerKey);
    if (history.state?.[slackMarkerKey]) {
      const entry = { ...history.state };
      delete entry[slackMarkerKey];
      history.replaceState(entry, "");
    }
  } catch {
    try { history.replaceState({ ...history.state, [slackMarkerKey]: markers }, ""); } catch {}
  }
}

function slackAnchor(view) {
  if (!view?.target() || !view.trigger.isConnected || view.trigger.disabled || slackShareItemKey(view.trigger) !== view.itemKey) return null;
  const rect = view.trigger.getBoundingClientRect();
  const clip = view.trigger.closest("#history")?.getBoundingClientRect();
  if (!rect.width || !rect.height || getComputedStyle(view.trigger).visibility !== "visible" ||
      (clip && (rect.bottom <= clip.top || rect.top >= clip.bottom || rect.right <= clip.left || rect.left >= clip.right))) return null;
  return rect;
}
function closeSlackPicker(restore = false) {
  const view = slackChoice;
  if (!view) return;
  slackChoice = null;
  view.trigger.setAttribute("aria-expanded", "false");
  if (slackPicker.matches(":popover-open")) slackPicker.hidePopover();
  slackInput.value = "";
  slackSaved.replaceChildren();
  slackStatus.textContent = "";
  if (restore && slackAnchor(view)) view.trigger.focus({ preventScroll: true });
}
function slackRecipient() {
  if (slackChoice?.inputError) return { name: "", error: slackChoice.inputError };
  try {
    return { name: slackRecipientList([slackInput.value])[0] || "", error: "" };
  } catch (error) {
    return { name: "", error: error.message };
  }
}
function slackAttemptsFor(view, opaque = false) {
  if (view.checking) return [];
  return [...slackAttempts.values()].filter((entry) => {
    if (entry.item !== view.item || (view.scope && entry.scope && entry.scope !== view.scope)) return false;
    const readable = entry.visit && (view.scope && entry.scope || entry.visit());
    return opaque ? !readable && (entry.pending || entry.unconfirmed) : readable;
  });
}
function slackAttemptFor(view, name) {
  const attempts = slackAttemptsFor(view);
  return attempts.find((attempt) => attempt.pending) ??
    attempts.findLast((attempt) => attempt.name === name && (attempt.unconfirmed || attempt.text === view.text));
}
function syncSlackPicker() {
  const view = slackChoice;
  if (!view) return;
  const rect = slackAnchor(view);
  if (!rect) return closeSlackPicker();
  const names = state.preferences?.slackRecipients ?? [];
  if (!view.names || names.length !== view.names.length || names.some((name, i) => name !== view.names[i])) {
    const focused = slackSaved.contains(document.activeElement) ? document.activeElement.value : null;
    view.names = [...names];
    view.choices = new Map(names.map((name, index) => {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.value = name;
      choice.append(el("bdi", "", name));
      choice.tabIndex = index ? -1 : 0;
      choice.setAttribute("aria-pressed", "false");
      return [name, choice];
    }));
    slackSaved.replaceChildren(...view.choices.values());
    view.tabChoice = slackSaved.firstElementChild;
    view.pressedChoice = null;
    $("slack-saved-group").hidden = !names.length;
    if (focused !== null)
      (view.choices.get(focused) ?? view.tabChoice ?? slackInput).focus({ preventScroll: true });
  }
  const { name, error } = slackRecipient(), attempt = slackAttemptFor(view, name);
  const opaque = slackAttemptsFor(view, true);
  const busy = Boolean(view.submitting || attempt?.pending || opaque.some((entry) => entry.pending));
  const uncertain = Boolean(opaque.length || attempt?.unconfirmed);
  const blocked = view.checking || view.storageError || uncertain && !view.reviewed;
  const choice = view.choices.get(name);
  if (view.pressedChoice !== choice) {
    view.pressedChoice?.setAttribute("aria-pressed", "false");
    choice?.setAttribute("aria-pressed", "true");
    view.pressedChoice = choice;
  }
  slackSaved.inert = slackInput.disabled = busy || Boolean(opaque.length && !view.reviewed);
  slackInput.setAttribute("aria-invalid", String(Boolean(error)));
  slackSubmit.disabled = !name || blocked;
  slackSubmit.setAttribute("aria-disabled", String(busy || blocked || !name));
  slackReviewed.hidden = !uncertain || busy || Boolean(view.reviewed);
  const submitLabel = uncertain && view.reviewed ? "Request again" : attempt?.error && !blocked && !busy ? "Retry request" : "Send";
  const cancel = $("slack-share-cancel"), cancelLabel = busy ? "Close" : "Cancel";
  if (slackSubmit.textContent !== submitLabel) slackSubmit.textContent = submitLabel;
  if (cancel.textContent !== cancelLabel) cancel.textContent = cancelLabel;
  const message = view.checking ? "Checking conversation…" : uncertain && view.reviewed ? "Requesting again could create a duplicate."
    : opaque.length ? "Delivery unconfirmed. Check the turn or queue."
    : busy ? "Requesting delivery…" : view.storageError || error || attempt?.error || view.capacityError || "";
  if (slackStatus.textContent !== message) slackStatus.textContent = message;
  slackStatus.toggleAttribute("data-error", Boolean(message && !busy && !view.checking));
  const rtl = getComputedStyle(view.trigger).direction === "rtl";
  const viewport = window.visualViewport;
  const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
  const above = rect.bottom + slackPicker.offsetHeight + 8 > bottom &&
    rect.top - (viewport?.offsetTop ?? 0) > bottom - rect.bottom;
  placeContextMenu(slackPicker, { x: rtl ? rect.right : rect.left, endAligned: rtl,
    y: above ? rect.top - slackPicker.offsetHeight - 4 : rect.bottom + 4 });
}
function scheduleSlackPicker() {
  if (!slackChoice || slackFitFrame) return;
  slackFitFrame = requestAnimationFrame(() => { slackFitFrame = 0; syncSlackPicker(); });
}
async function openSlackRecipientPicker(trigger, text) {
  if (slackChoice?.trigger === trigger) return closeSlackPicker(true);
  closeSlackPicker();
  const target = slackShareTarget();
  const itemKey = target && slackShareItemKey(trigger);
  if (!itemKey || !slackAnchor({ trigger, target, itemKey })) {
    rowFeedback("Slack sharing is unavailable in this conversation.");
    return;
  }
  const view = slackChoice = { trigger, target, itemKey, text, checking: true };
  slackInput.value = "";
  trigger.setAttribute("aria-controls", slackPicker.id);
  trigger.setAttribute("aria-expanded", "true");
  slackPicker.showPopover();
  syncSlackPicker();
  (slackSaved.firstElementChild ?? slackInput).focus({ preventScroll: true });
  try {
    const [scope, item] = await Promise.all([slackShareSourceKey(trigger, target), sha256Text(itemKey)]);
    view.item = item;
    view.scope = scope ? await sha256Text(scope) : null;
  } catch {
    view.storageError = "This browser could not identify the message. Reopen it to try again.";
  }
  if (slackChoice !== view) return;
  if (!slackAnchor(view)) return closeSlackPicker();
  view.checking = false;
  const retained = slackAttemptsFor(view);
  const pending = retained.find((entry) => entry.pending);
  if (pending || !slackInput.value) slackInput.value = (pending ??
    retained.findLast((entry) => entry.unconfirmed || entry.text === text))?.name || "";
  if (slackAttemptsFor(view, true).length) slackInput.value = "";
  const focused = slackPicker.contains(document.activeElement);
  syncSlackPicker();
  if (slackInput.disabled && focused)
    (slackReviewed.hidden ? $("slack-share-cancel") : slackReviewed).focus({ preventScroll: true });
}
slackReviewed.onclick = () => {
  const view = slackChoice;
  if (!view || slackReviewed.hidden || !slackAnchor(view)) return;
  view.reviewed = true;
  syncSlackPicker();
  slackInput.focus({ preventScroll: true });
};
slackSaved.addEventListener("focusin", (event) => {
  if (!slackChoice || event.target.parentElement !== slackSaved) return;
  if (slackChoice.tabChoice) slackChoice.tabChoice.tabIndex = -1;
  slackChoice.tabChoice = event.target;
  event.target.tabIndex = 0;
});
slackSaved.onkeydown = (event) => {
  if (event.target.parentElement !== slackSaved || isCompositionKey(event) ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const next = pickerNavigationRow(slackSaved, event.target, event.key);
  if (next) focusPickerChoice(event, next);
};
slackSaved.onclick = (event) => {
  const view = slackChoice, choice = event.target.closest("button");
  if (!view || slackSaved.inert || !choice || view.choices.get(choice.value) !== choice ||
      !slackAnchor(view) || !state.preferences?.slackRecipients?.includes(choice.value)) return;
  view.inputError = view.capacityError = "";
  slackInput.value = choice.value;
  syncSlackPicker();
  if (!event.detail && !slackSubmit.disabled) slackSubmit.focus({ preventScroll: true });
};
slackInput.oninput = () => {
  if (slackChoice) slackChoice.inputError = slackChoice.capacityError = "";
  syncSlackPicker();
};
slackInput.onpaste = (event) => {
  if (!slackChoice || !event.clipboardData) return;
  try {
    slackRecipientList([event.clipboardData.getData("text/plain")]);
  } catch (error) {
    event.preventDefault();
    slackChoice.inputError = error.message;
    syncSlackPicker();
  }
};
slackInput.onkeydown = (event) => {
  if (event.key === "Enter" && !isCompositionKey(event)) {
    event.preventDefault();
    if (!slackSubmit.disabled) slackSubmit.focus({ preventScroll: true });
  }
};
slackSubmit.onkeydown = (event) => {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
};
slackSubmit.onclick = async (event) => {
  const view = slackChoice;
  if (!view || view.checking || view.storageError || view.submitting || event.detail > 1) return;
  if (!slackAnchor(view)) return closeSlackPicker();
  const { name } = slackRecipient();
  if (!name) return syncSlackPicker();
  const prior = slackAttemptFor(view, name), opaque = slackAttemptsFor(view, true);
  if (prior?.pending || opaque.some((entry) => entry.pending) || (prior?.unconfirmed || opaque.length) && !view.reviewed) return;
  view.submitting = true;
  syncSlackPicker();
  let request;
  try {
    request = await sha256Text(JSON.stringify([view.item, view.scope, name, view.text]));
  } catch {
    view.storageError = "This browser could not identify the request. Reopen it to try again.";
  } finally {
    view.submitting = false;
  }
  if (slackChoice !== view || !slackAnchor(view)) return;
  if (!request) return syncSlackPicker();
  let attempt = prior?.request === request ? prior : opaque.find((entry) =>
    view.scope && entry.scope === view.scope && entry.request === request);
  if (!attempt) {
    if (slackAttempts.size >= MAX_SLACK_ATTEMPTS) {
      const expired = [...slackAttempts.values()].find((entry) => !entry.pending && !entry.unconfirmed);
      if (!expired) {
        view.capacityError = "This tab has too many unconfirmed requests. Check the turn or queue.";
        return syncSlackPicker();
      }
      slackAttempts.delete(expired.id);
    }
    attempt = { id: crypto.randomUUID(), scope: view.scope, item: view.item, request };
    slackAttempts.set(attempt.id, attempt);
  }
  Object.assign(attempt, { name, text: view.text, visit: view.target, pending: true, unconfirmed: false });
  view.reviewed = false;
  storeSlackAttempts();
  syncSlackPicker();
  try {
    const acknowledgement = await sendSlackShare(view.target, name, view.text, attempt.id);
    slackAttempts.delete(attempt.id);
    const showing = slackChoice?.itemKey === view.itemKey && slackChoice.target() &&
      (view.scope ? slackChoice.scope === view.scope : !slackChoice.scope && view.target());
    if (showing) closeSlackPicker(true);
    if (showing || view.target()) rowFeedback(acknowledgement);
  } catch (error) {
    attempt.unconfirmed = Boolean(error?.deliveryUnconfirmed || error?.connectionClosed);
    attempt.error = attempt.unconfirmed
      ? "Delivery unconfirmed. Check the turn or queue for this request."
      : error?.message || "Could not request Slack delivery.";
    if (!slackChoice && view.target()) rowFeedback(attempt.error);
  } finally {
    attempt.pending = false;
    storeSlackAttempts();
    if (slackChoice?.itemKey === view.itemKey) {
      const focused = document.activeElement === slackSubmit;
      syncSlackPicker();
      if (slackChoice && focused && slackSubmit.disabled && !slackInput.disabled) slackInput.focus({ preventScroll: true });
    }
  }
};
$("slack-share-cancel").onclick = () => closeSlackPicker(true);
slackPicker.addEventListener("toggle", () => {
  if (!slackPicker.matches(":popover-open")) closeSlackPicker();
});
slackPicker.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !isCompositionKey(event)) {
    event.preventDefault();
    event.stopPropagation();
    closeSlackPicker(true);
  }
});
slackPicker.addEventListener("focusout", (event) => {
  if (event.relatedTarget && !slackPicker.contains(event.relatedTarget)) closeSlackPicker();
});
document.addEventListener("scroll", (event) => {
  if (slackChoice && !slackPicker.contains(event.target)) scheduleSlackPicker();
}, true);
document.addEventListener("toggle", scheduleSlackPicker, true);
window.addEventListener("resize", scheduleSlackPicker);
window.visualViewport?.addEventListener("resize", scheduleSlackPicker);
window.visualViewport?.addEventListener("scroll", scheduleSlackPicker);

function popOutUrl(targetView, path, turnId, scope = null, git = null, pick = null) {
  const id = state.selectedId;
  const focus =
    targetView === "session" &&
    transcriptTurnTarget(new URLSearchParams(location.search));
  const url = sessionUrl(
    state.mainId ?? id,
    sideSelected() ? id : null,
    focus?.owner === id ? focus.turn : null,
  );
  if (targetView === "diff") return diffWindowUrl(url, path, turnId, scope, git, pick);
  url.searchParams.set("view", targetView);
  return url;
}

function diffWindowUrl(url, path, turnId, scope, git, pick) {
  url.searchParams.set("view", "diff");
  url.searchParams.set("diff", path ?? "");
  if (!git && pick !== null) url.searchParams.set("pick", pick);
  if (turnId) url.searchParams.set("turn", turnId);
  if (turnId && scope === "turn") url.searchParams.set("scope", "turn");
  if (git) {
    url.searchParams.set("worktree", git.root);
    if (git.mode !== "branch") url.searchParams.set("compare", git.mode);
  }
  return url;
}
function popOut(targetView, ...review) {
  if (!state?.selectedId || diffWindow || (sessionWindow && targetView === "session")) return;
  openPrivateTab(popOutUrl(targetView, ...review), true);
}
$("pop-out-session").onclick = () => popOut("session");

let sideChooserFor = null;
let sideChooserVersion, sideChooserNeedsList;
const sideFilter = $("side-chat-filter");
let sideFilterOwner, sideCompositionStart;
function sideFilterText() {
  return sideCompositionStart ?? sideFilter.value;
}
let sideChoiceLost = false;
let diffRouteWaiting = false;
function sideTitle(chat, fallback = "Side conversation") {
  return (
    chat?.name?.trim() ||
    ccxBoot.promptPreviewLabel(chat?.preview?.trim() || "").split("\n", 1)[0] ||
    fallback
  );
}
const recentSideTitles = new WeakMap(), sideChooserTitles = new WeakMap();
function sideLabels(chats, chooser = false) {
  const cache = chooser ? sideChooserTitles : recentSideTitles;
  let labels = cache.get(chats);
  if (!labels) {
    labels = new Map();
    const names = new Set(), repeated = new Set(), tails = new Set(), shared = new Set();
    for (const chat of chats) {
      const title = sideTitle(chat, chooser ? "Side conversation" : "");
      const key = title.toLocaleLowerCase(), tail = chat.id.slice(-8);
      if (names.has(key)) repeated.add(key);
      if (tails.has(tail)) shared.add(tail);
      names.add(key);
      tails.add(tail);
      labels.set(chat.id, { title, key, tail });
    }
    for (const [id, label] of labels) {
      if (!label.title || repeated.has(label.key))
        label.identity = shared.has(label.tail) ? id : label.tail;
    }
    cache.set(chats, labels);
  }
  return labels;
}
function recentSideTitle(chat, siblings) {
  const { title, identity } = sideLabels(siblings).get(chat.id);
  return identity ? `${title || "Side chat"} · ${identity}` : title;
}
function updateRecentSideTitle(button, chat, siblings, match = null) {
  const { title, identity } = sideLabels(siblings).get(chat.id);
  const label = recentSideTitle(chat, siblings);
  if (button.title === label && button.match === match && Boolean(button.sideIdentity) === Boolean(identity)) return;
  button.title = label;
  button.match = match;
  const name = button.querySelector("bdi");
  const text = title || "Side chat";
  const found = match?.exec(label);
  const end = found && found.index + found[0].length;
  const nameMatch = found && found.index < text.length
    ? matchAt(text, found.index, Math.min(end, text.length), text.length > ccxBoot.catalogLabelLength).parts : null;
  renderCatalogMatch(name, text, nameMatch);
  if (identity) {
    if (!button.sideIdentity) {
      button.sideIdentity = el("span", "recent-side-id");
      button.sideIdentity.dir = "ltr";
      name.after(button.sideIdentity);
    }
    const suffix = label.slice(text.length);
    const idMatch = found && end > text.length
      ? matchAt(suffix, Math.max(0, found.index - text.length), end - text.length, false).parts : null;
    renderCatalogMatch(button.sideIdentity, suffix, idMatch);
  } else if (button.sideIdentity) {
    button.sideIdentity.remove();
    button.sideIdentity = null;
  }
}
const selectedSideRows = new WeakMap();
function selectedSideTitle() {
  const { sideChats, selectedId } = state;
  let selected = selectedSideRows.get(sideChats);
  if (!selected || selected.id !== selectedId) {
    selected = { id: selectedId, chat: sideChats.find(chat => chat.id === selectedId) };
    selectedSideRows.set(sideChats, selected);
  }
  const chat = selected.chat;
  const recent = client.selectedRecentSide;
  // A fork can inherit its parent's name before the child's own history starts.
  const name = chat?.name || recent?.name;
  if (name) return name;
  if (chat?.preview || recent?.preview) return sideTitle(chat?.preview ? chat : recent);
  if (state.thread?.name && state.thread.name !== state.mainThread?.name) return state.thread.name;
  if (state.hasOlderTurns) return "Side conversation";
  const first = state.turns[0]?.items?.find(
    (item) => item.type === "userMessage" && !isStreamRetry(item),
  );
  return sideTitle({
    preview: first?.content?.find((part) => part.type === "text")?.text,
  });
}
function closeSideChooser(focus = false) {
  sideChooserFor = null;
  sideChooserVersion = null;
  sideChooserNeedsList = false;
  sideFilterOwner = null;
  sideChoiceLost = false;
  sideCompositionStart = undefined;
  sideFilter.value = "";
  sideFilter.hidden = true;
  sideRowMenu.dismiss();
  reconcile($("side-chat-list"), []);
  $("side-chooser").hidden = true;
  $("side-conversations").setAttribute("aria-expanded", "false");
  if (focus) $("side-conversations").focus({ preventScroll: true });
}
function loadSides() {
  client.listSideChats().catch(() => schedule());
}
function toggleSideChooser() {
  if (!state?.mainId || $("side-conversations").disabled) return;
  if (sideChooserFor === state.mainId) return closeSideChooser(true);
  sideChooserFor = state.mainId;
  sideFilterOwner = state.catalogAccount;
  sideChooserNeedsList = true;
  renderSideNavigation();
  (!sideFilter.hidden && !matchMedia("(pointer: coarse)").matches
    ? sideFilter
    : $("new-side").disabled || $("new-side").hidden ? $("close-side-chooser") : $("new-side")
  ).focus();
}
async function enterSide(mode, value = "", images = [], deliveryId) {
  const parent = state.mainId, visit = linkActivation;
  if (permissionView?.id === parent && permissionView.saving)
    throw new Error(
      "Wait for the permission change before opening a side conversation.",
    );
  if (
    mode !== "pick" &&
    !sideSelected() &&
    state.turns.at(-1)?.status === "inProgress"
  ) {
    const review = state.turns
      .at(-1)
      .items?.findLast((item) =>
        ["enteredReviewMode", "exitedReviewMode"].includes(item.type),
      );
    if (review?.type === "enteredReviewMode")
      throw new Error("Finish the review before starting a side conversation.");
  }
  let opened;
  try {
    opened =
      mode === "new"
        ? await client.createSideChat(value, images, deliveryId)
        : await client.openSideChat(mode === "pick" ? value : undefined);
  } finally {
    // An opening question can fail after the daemon has already created the side.
    if (parent === state.mainId && sideSelected() && !state.loadingThread) {
      if (state.selectedId !== new URLSearchParams(location.search).get("side"))
        updateUrl(parent, false, state.selectedId);
      if (opened === state.selectedId) {
        closeSideChooser();
        if (mode === "pick") renderOpenedThread(opened, visit);
        requestAnimationFrame(() => {
          if (state.selectedId === opened && window.getSelection()?.isCollapsed !== false)
            messageBox.focus({ preventScroll: true });
        });
      }
    }
  }
  return opened;
}
function returnMain() {
  const id = state.mainId, visit = linkActivation;
  closeSideChooser();
  updateUrl(id);
  client
    .openMain()
    .then(() => {
      renderOpenedThread(id, visit);
      if (state.selectedId === id) messageBox.focus({ preventScroll: true });
    })
    .catch(showError);
}
function canArchiveSide() {
  return (
    state?.sideStorage === "attached" &&
    state.connection === "connected" &&
    state.thread?.id === state.selectedId &&
    !state.loadingThread &&
    !state.creatingSide &&
    !state.sessionUnavailable &&
    state.mainThread?.canAcceptDirectInput !== false &&
    state.thread?.canAcceptDirectInput !== false
  );
}
function sideMatches(chat, term) {
  return !term || sideLabels(state.sideChats, true).get(chat.id).key.includes(term) ||
    chat.id.toLowerCase().includes(term);
}
function currentSideChoice(id) {
  if (!sideChooserFor || sideChooserFor !== state.mainId || sideFilterOwner !== state.catalogAccount ||
      state.connection !== "connected") return;
  const chat = state.sideChats.find((item) => item.id === id);
  const term = sideFilter.hidden ? "" : sideFilterText().trim().toLocaleLowerCase();
  if (chat && sideMatches(chat, term)) return chat;
}
function currentSavedSideChoice(id) {
  return state.sideStorage === "attached" && id !== state.temporarySideId && currentSideChoice(id);
}
function bindSideChat(button, parent, side, current, select, saved = () =>
  state.recentSideChats.get(parent)?.some(chat => chat.id === side && chat.storage === "attached")) {
  function openTab(event) {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (!button.disabled && button.isConnected && current() && saved())
      openPrivateTab(linkedWindowUrl({ main: parent, side }));
  }
  button.onauxclick = event => { if (event.button === 1) openTab(event); };
  button.onkeydown = event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.repeat &&
        !event.altKey && !event.shiftKey && !isCompositionKey(event)) openTab(event);
  };
  activateOnEnterRelease(button, (_, event) => {
    if (event?.ctrlKey || event?.metaKey) openTab(event);
    else select();
  }, current);
}
const recentSideNav = $("recent-side-chats");
recentSideNav.addEventListener("keydown", event => {
  const button = event.target.closest("button");
  if (!button || button.disabled || event.defaultPrevented || isCompositionKey(event) ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  let next;
  if (event.key === "Home") next = recentSideNav.firstElementChild;
  else if (event.key === "End") next = recentSideNav.lastElementChild;
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const forward = (event.key === "ArrowRight") === (getComputedStyle(recentSideNav).direction === "ltr");
    next = forward ? button.nextElementSibling : button.previousElementSibling;
  } else return;
  event.preventDefault();
  next?.focus();
});
let recentSideHeader, selectedSideObserver;
function revealSelectedSide([entry], observer) {
  // The chooser hides this strip while switching chats.
  if (!entry.contentRect.width) return;
  observer.disconnect();
  const pick = recentSideNav.querySelector('[aria-current="page"]');
  if (!pick) return;
  const strip = recentSideNav.getBoundingClientRect(), chip = pick.getBoundingClientRect();
  if (chip.right > strip.right) recentSideNav.scrollLeft += chip.right - strip.right;
  else if (chip.left < strip.left) recentSideNav.scrollLeft += chip.left - strip.left;
}
function activeSideBadge(label = "Active") {
  const badge = el("span", "pill", label);
  badge.dataset.status = "working";
  return badge;
}
function renderRecentSideChats(parent) {
  const chats = state.recentSideChats.get(parent), account = state.catalogAccount;
  const busy = state.creatingSide || client.historyAvailability(state.selectedId) !== "online";
  const version = [parent, account, chats, state.selectedId, busy];
  if (sameRowVersion(recentSideHeader, version)) return;
  recentSideHeader = version;
  const focused = recentSideNav.contains(document.activeElement) && document.activeElement;
  recentSideNav.hidden = !chats?.length;
  reconcile(recentSideNav, (chats ?? []).map(chat => ({
    key: chat.id,
    version: [parent, account],
    build() {
      const pick = el("button");
      pick.type = "button";
      pick.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Home End");
      const current = () => state.mainId === parent && state.catalogAccount === account &&
        !accountResetting && !draftScope.pending && !state.creatingSide &&
        client.historyAvailability(state.selectedId) === "online" &&
        state.recentSideChats.get(parent)?.some(item => item.id === chat.id) && state.selectedId;
      bindSideChat(pick, parent, chat.id, current, () => {
        if (!current()) return;
        if (state.selectedId === chat.id) messageBox.focus({ preventScroll: true });
        else enterSide("pick", chat.id).catch(showError);
      });
      pick.append(icon("side-chat-icon"), el("bdi"), activeSideBadge());
      return pick;
    },
    update(pick) {
      updateRecentSideTitle(pick, chat, chats);
      pick.lastElementChild.hidden = !chat.active;
      const selected = chat.id === state.selectedId;
      if (selected && pick.ariaCurrent !== "page") {
        selectedSideObserver ??= new ResizeObserver(revealSelectedSide);
        selectedSideObserver.observe(recentSideNav);
      }
      pick.ariaCurrent = selected ? "page" : null;
      pick.disabled = busy;
    },
  })));
  if (focused && document.activeElement === document.body)
    (focused.isConnected ? focused : $("side-conversations")).focus({ preventScroll: true });
}
function renderSideNavigation(checkAvailability = true) {
  const side = sideSelected();
  const parent =
    state.mainThread || (state.mainId && client.catalogRow(state.mainId));
  const trigger = $("side-conversations");
  const open = Boolean(sideChooserFor && sideChooserFor === state.mainId);
  const online = state.connection === "connected";
  trigger.toggleAttribute(
    "disabled",
    !online || !parent || parent.id !== state.mainId || Boolean(state.sessionUnavailable),
  );
  renderRecentSideChats(trigger.disabled || accountResetting || draftScope.pending ? null : state.mainId);
  const available = !trigger.disabled && Boolean(state.availableSideId);
  if (trigger.hasAttribute("data-has-chats") !== available) {
    trigger.toggleAttribute("data-has-chats", available);
    trigger.ariaDescription = available ? "Side chats available" : null;
    trigger.title = available
      ? "Side chats available (/side or /btw)"
      : "Side conversations (/side or /btw)";
  }
  if (open && (!online || sideFilterOwner !== state.catalogAccount)) {
    closeSideChooser();
    return;
  }
  const awaitingRoster = open && state.loadingThread;
  if (open && !awaitingRoster && sideChooserNeedsList) {
    sideChooserNeedsList = false;
    loadSides();
  } else if (checkAvailability && !trigger.disabled) client.checkSideAvailability({ roster: open });
  if (trigger.ariaExpanded !== String(open)) trigger.ariaExpanded = String(open);
  $("side-context").toggleAttribute("hidden", !side);
  if (side) {
    const name = parent ? threadTitle(parent) : "Main session";
    const parentName = $("side-main-name");
    setText(parentName, name);
    setTitle(parentName, name);
    const [kind, label] = status(parent);
    const marker = $("side-main-status");
    const text = online && ["working", "idle", "approval", "input", "error"].includes(kind) ? label : "";
    setText(marker, text);
    if (marker.dataset.status !== kind) marker.dataset.status = kind;
    marker.toggleAttribute("hidden", !text);
  }
  $("thread-actions").parentElement.toggleAttribute(
    "hidden", side && state.sideStorage !== "attached",
  );
  $("side-chooser").toggleAttribute("hidden", !open);
  if (!open) {
    sideRowMenu.dismiss();
    return;
  }
  const chats = state.sideChats;
  const focused = document.activeElement;
  const list = $("side-chat-list");
  const focusFromList = list.contains(focused);
  const filterable = state.sideStorage === "attached" &&
    (chats.length > 1 || Boolean(sideFilterText()) || focused === sideFilter);
  const showFilter = sideFilter.hidden && filterable;
  sideFilter.hidden = !filterable;
  const term = filterable ? sideFilterText().trim().toLocaleLowerCase() : "";
  const canCreate = Boolean(state.thread) && parent?.canAcceptDirectInput !== false;
  const recent = state.recentSideChats.get(state.mainId);
  const opening = state.creatingSide || awaitingRoster;
  const version = [
    chats, recent, term, filterable, state.mainId, state.selectedId, state.sideStorage, state.sideError,
    state.creatingSide, state.sideLoading, awaitingRoster, online, canCreate,
  ];
  if (sameRowVersion(sideChooserVersion, version)) {
    sideRowMenu.sync();
    return;
  }
  sideChooserVersion = version;
  const labels = sideLabels(chats, true);
  const active = new Set(recent?.filter(chat => chat.active).map(chat => chat.id));
  const matches = term ? chats.filter((chat) => sideMatches(chat, term)) : chats;
  const error = state.sideError;
  const busy = opening || state.sideLoading;
  const note = $("side-storage");
  note.hidden = state.sideStorage !== "temporary";
  const message =
    error ||
    (state.creatingSide
      ? "Opening side conversation…"
      : state.sideLoading || awaitingRoster
        ? "Loading side conversations…"
        : term && chats.length
          ? matches.length
            ? `${matches.length} matching side ${matches.length === 1 ? "chat" : "chats"}`
            : "No matching side chats."
          : chats.length ? "" : "No side conversations yet.");
  const statusLine = $("side-list-status");
  if (message !== statusLine.textContent) statusLine.textContent = message;
  statusLine.hidden = !message;
  $("retry-side-chats").hidden = !error;
  $("retry-side-chats").disabled = !online || busy;
  const create = $("new-side");
  create.hidden = side;
  create.textContent =
    state.sideStorage === "temporary" && chats.length
      ? "Open side chat"
      : "New side chat";
  create.disabled = !online || busy || !canCreate;
  reconcile(
    list,
    matches.map((chat) => ({
      key: chat.id,
      version: [state.sideStorage, chat.id === state.temporarySideId, hasDraft(chat.id)],
      build() {
        const li = el("li");
        const pick = el("button");
        pick.type = "button";
        bindSideChat(pick, state.mainId, chat.id, () => currentSideChoice(chat.id)?.id, () => {
          if (!currentSideChoice(chat.id)) return;
          if (state.selectedId === chat.id) closeSideChooser(true);
          else enterSide("pick", chat.id).catch(showError);
        }, () => state.sideStorage === "attached" && chat.id !== state.temporarySideId);
        pick.dataset.sideId = chat.id;
        pick.dir = "auto";
        if (hasDraft(chat.id)) pick.append(draftMarker());
        pick.append(el("span", "side-chat-title", labels.get(chat.id).title), activeSideBadge());
        li.append(pick);
        if (state.sideStorage === "attached" && chat.id !== state.temporarySideId) {
          const more = el("button", "side-more");
          more.type = "button";
          more.append(icon("options"));
          for (const trigger of [pick, more]) {
            trigger.setAttribute("aria-haspopup", "menu");
            trigger.setAttribute("aria-controls", "side-row-menu");
            trigger.setAttribute("aria-expanded", "false");
          }
          li.append(more);
        }
        return li;
      },
      update(li) {
        const pick = li.firstElementChild;
        const { title: label, identity } = labels.get(chat.id);
        const title = pick.querySelector(".side-chat-title");
        pick.querySelector(".pill").hidden = !active.has(chat.id);
        if (title.firstChild.data !== label) title.firstChild.data = label;
        let detail = pick.querySelector(".side-chat-id");
        if (identity) {
          if (!detail) {
            detail = el("span", "side-chat-id");
            detail.dir = "ltr";
            pick.append(detail);
          }
          const text = `ID ${identity}`;
          if (detail.textContent !== text) detail.textContent = text;
        } else detail?.remove();
        const tooltip = identity ? `${label} · ${chat.id}` : label;
        if (pick.title !== tooltip) pick.title = tooltip;
        pick.disabled = !online || opening;
        const more = pick.nextElementSibling;
        if (more) {
          const actions = identity ? `Actions for ${label}, ID ${identity}` : `Actions for ${label}`;
          if (more.title !== actions) {
            more.title = actions;
            more.setAttribute("aria-label", actions);
          }
          more.disabled = !online || opening;
        }
        if (state.selectedId === chat.id)
          pick.setAttribute("aria-current", "true");
        else pick.removeAttribute("aria-current");
      },
    })),
  );
  sideRowMenu.sync();
  if (showFilter && !matchMedia("(pointer: coarse)").matches &&
      (focused === create || focused === $("close-side-chooser"))) sideFilter.focus();
  else if (focusFromList && !focused.isConnected) {
    sideChoiceLost = true;
    (sideFilter.hidden ? $("close-side-chooser") : sideFilter).focus();
  }
}
async function useRecoveredDraft(draft) {
  const parent = draft.mainId;
  await attachmentDrafts.restoreFiles(draft.sideId, draft.images);
  if (
    state.mainId !== parent ||
    draftDeliveries.get(draft.id)?.status !== "recover"
  )
    return;
  if (draft.target === "composer") {
    if (
      state.selectedId !== draft.sideId ||
      state.thread?.id !== draft.sideId ||
      (state.thread.canAcceptDirectInput === false && !client.queueDuringDrain)
    )
      return;
    appendToDraft(draft.sideId, draft.text, draft.images, MAX_WEB_FRAME_BYTES, draft.plugins);
    recordDraftDelivery({ id: draft.id, status: "settled" });
    return;
  }
  let target = state.selectedId;
  if (
    !sideSelected() ||
    !state.thread ||
    state.thread.canAcceptDirectInput === false
  ) {
    if (sideSelected()) await client.openMain();
    if (state.mainId !== parent || state.thread?.id !== parent) return;
    target = await enterSide("new");
  }
  if (
    target === parent ||
    !target ||
    state.mainId !== parent ||
    state.thread?.id !== target ||
    state.thread.canAcceptDirectInput === false ||
    !draftDeliveries.has(draft.id)
  )
    return;
  const attachments =
    draft.target === "temporary"
      ? draft.images
      : draft.images.map((part) =>
          restoredAttachment(
            typeof part === "string" ? { type: "image", url: part } : part,
          ),
        );
  appendToDraft(target, draft.text, attachments, MAX_WEB_FRAME_BYTES, draft.plugins);
  recordDraftDelivery({ id: draft.id, status: "settled" });
}
function renderUnconfirmedDrafts() {
  const drafts = [...draftDeliveries.values()].filter(
    (draft) =>
      (draft.status === "recover" || draft.status === "queueUnavailable") &&
      draft.mainId === state.mainId &&
      (draft.target !== "composer" || draft.sideId === state.selectedId),
  );
  const panel = $("side-draft-recovery");
  panel.hidden = !drafts.length;
  $("notice").classList.toggle("with-draft-recovery", Boolean(drafts.length));
  if (!drafts.length) return;
  const onlySide = drafts.every((draft) => draft.target !== "composer");
  const label = `Unconfirmed ${onlySide ? "side " : ""}${drafts.length === 1 ? "draft" : "drafts"} (${drafts.length})`;
  if (panel.firstElementChild.textContent !== label)
    panel.firstElementChild.textContent = label;
  reconcile(
    $("side-draft-list"),
    drafts.map((draft) => ({
      key: draft.id,
      version: [
        draft,
        state.connection,
        state.creatingSide,
        state.thread?.id,
        state.thread?.canAcceptDirectInput,
        client.queueDuringDrain,
      ],
      build() {
        const row = el("li");
        row.dataset.sideId = draft.sideId;
        if (draft.text) row.append(el("pre", "plain", draft.text));
        const missing = draft.queuedSubmissionId
          ? draft.attachmentNames
          : draft.attachmentNames?.slice(draft.images.length);
        if (missing?.length)
          row.append(el("span", "file-path", `Reattach ${missing.join(", ")}`));
        if (draft.images.length)
          row.append(
            el(
              "span",
              "file-path",
              `${draft.images.length} ${draft.images.length === 1 ? "attachment" : "attachments"}`,
            ),
          );
        const actions = el("div", "side-draft-actions");
        if (draft.text)
          actions.append(
            button("Copy text", "secondary", () =>
              navigator.clipboard
                .writeText(draft.text)
                .then(() => rowFeedback("Draft copied"))
                .catch(showError),
            ),
          );
        const restore =
          draft.status === "queueUnavailable"
            ? button("Retry queue check", "secondary", (event) =>
                busy(event.currentTarget, () =>
                  client.refreshQueue(draft.sideId),
                ),
              )
            : button(
                draft.target === "composer"
                  ? "Add to draft"
                  : "Use in side chat",
                "secondary",
                (event) =>
                  busy(event.currentTarget, () => useRecoveredDraft(draft)),
              );
        if (draft.status === "queueUnavailable") {
          row.append(el("span", "file-path", "Could not check the queue."));
          restore.disabled = state.connection !== "connected";
        } else
          restore.disabled =
            state.connection !== "connected" ||
            state.creatingSide ||
            (!draft.text && !draft.images.length) ||
            (draft.target === "composer" &&
              (state.thread?.id !== draft.sideId ||
                (state.thread.canAcceptDirectInput === false && !client.queueDuringDrain)));
        actions.append(
          restore,
          button("Dismiss", "secondary", () =>
            recordDraftDelivery({ id: draft.id, status: "settled" }),
          ),
        );
        row.append(actions);
        return row;
      },
    })),
  );
}
$("side-conversations").onclick = toggleSideChooser;
$("close-side-chooser").onclick = () => closeSideChooser(true);
$("retry-side-chats").onclick = loadSides;
$("return-main").onclick = returnMain;
$("new-side").onclick = () => enterSide("new").catch(showError);
const sideList = $("side-chat-list");
let pressedSide;
sideList.addEventListener("pointerdown", (event) => {
  pressedSide = event.isPrimary && event.button === 0 ? event.target.closest("button") : null;
});
sideList.addEventListener("pointercancel", () => { pressedSide = null; });
sideList.addEventListener("click", (event) => {
  const pressed = pressedSide;
  pressedSide = null;
  if (!event.detail) return;
  const button = event.target.closest("button");
  const released = document.elementFromPoint(event.clientX, event.clientY)?.closest("button");
  if (button !== pressed || released !== button) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);
sideFilter.addEventListener("compositionstart", () => {
  if (sideChooserFor === state.mainId && sideFilterOwner === state.catalogAccount)
    sideCompositionStart = sideFilter.value;
});
sideFilter.addEventListener("compositionend", () => {
  const previous = sideCompositionStart;
  sideCompositionStart = undefined;
  if (previous !== undefined && previous !== sideFilter.value) {
    sideChoiceLost = false;
    renderSideNavigation(false);
  }
});
sideFilter.oninput = (event) => {
  if (sideCompositionStart !== undefined || event.isComposing) return;
  sideChoiceLost = false;
  renderSideNavigation(false);
};
$("side-chooser").addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isCompositionKey(event)) return;
  if (event.key === "/" && event.target !== sideFilter && !sideFilter.hidden) {
    event.preventDefault();
    event.stopPropagation();
    sideFilter.focus();
    sideFilter.select();
    return;
  }
  if (event.target.matches("[data-side-id]") && !event.shiftKey &&
      ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    if (frame) renderSideNavigation(false);
    if (!currentSideChoice(event.target.dataset.sideId) || !sideList.contains(event.target)) return;
    const choices = [...sideList.querySelectorAll("[data-side-id]:enabled")];
    const index = choices.indexOf(event.target);
    if (index < 0) return;
    const next = {
      Home: choices[0], End: choices.at(-1),
      ArrowDown: choices[index + 1],
      ArrowUp: choices[index - 1] ?? (sideFilter.hidden ? null : sideFilter),
    }[event.key];
    next?.focus();
    return;
  }
  if (event.target === sideFilter) {
    if (event.key === "Escape" && sideFilter.value) {
      event.preventDefault();
      sideFilter.value = "";
      sideChoiceLost = false;
      renderSideNavigation(false);
      return;
    }
    if (event.key === "Enter" || event.key === "ArrowDown") {
      event.preventDefault();
      if (event.repeat) return;
      if (frame) renderSideNavigation(false);
      if (!sideChooserFor) return;
      const list = $("side-chat-list");
      const first = list.firstElementChild?.firstElementChild;
      if (event.key === "Enter" && list.childElementCount === 1 && !sideChoiceLost) first.click();
      else first?.focus();
      sideChoiceLost = false;
      return;
    }
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeSideChooser(true);
  }
});
function reportRouteError(error) {
  if (sideSelected() && state.sideError && !state.thread) return;
  showError(error);
}
document.addEventListener("keydown", (event) => {
  if (
    event.key !== "/" ||
    !event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    isCompositionKey(event) ||
    diffWindow ||
    !state?.thread ||
    state.creatingSide ||
    document.querySelector("dialog[open]")
  )
    return;
  event.preventDefault();
  if (sideSelected()) returnMain();
  else if (!$("side-conversations").disabled)
    enterSide("reuse").catch(showError);
});

let diffTurns, diffCwd, diffOwner, lastTurnDiff, cachedDiff;
const turnDiffCache = new WeakMap();
let latestDiffInput;
function diffForTurn(turn, cwd) {
  const cached = turnDiffCache.get(turn);
  if (cached && cached.cwd === cwd) return cached.diff;
  let diff;
  if (turn === state?.turns.at(-1)) {
    const changes =
      turn.items?.filter((item) => item.type === "fileChange") ?? [];
    const last = latestDiffInput;
    // Streaming text replaces the latest turn object while its file edits retain their identity.
    if (
      last?.id === turn.id &&
      last.owner === state.selectedId &&
      last.cwd === cwd &&
      last.patch === turn.diff &&
      changes.length === last.changes.length &&
      changes.every((item, i) => item === last.changes[i])
    ) {
      diff = last.diff;
    } else {
      diff = sessionDiff([{ ...turn, items: changes }], cwd);
      latestDiffInput = {
        id: turn.id,
        owner: state.selectedId,
        cwd,
        patch: turn.diff,
        changes,
        diff,
      };
    }
  } else diff = sessionDiff([turn], cwd);
  turnDiffCache.set(turn, { cwd, diff });
  return diff;
}

function currentDiff(snapshot = state, turnId = null) {
  const { turns, thread } = snapshot;
  if (turnId) {
    const turn = turns.find((t) => turnViewId(t) === turnId);
    return turn ? diffForTurn(turn, thread?.cwd) : { files: [], other: [] };
  }
  if (turns !== diffTurns || thread?.cwd !== diffCwd || diffOwner !== snapshot.selectedId) {
    const last = turns.at(-1);
    const lastDiff = last && diffForTurn(last, thread?.cwd);
    // Streaming replaces the latest turn while its recorded diff and earlier turns stay intact.
    if (
      diffOwner !== snapshot.selectedId ||
      diffCwd !== thread?.cwd ||
      diffTurns?.length !== turns.length ||
      lastDiff !== lastTurnDiff ||
      turns.some((turn, i) => i < turns.length - 1 && turn !== diffTurns[i])
    ) {
      cachedDiff = sessionDiff(turns, thread?.cwd);
    }
    diffTurns = turns;
    diffCwd = thread?.cwd;
    diffOwner = snapshot.selectedId;
    lastTurnDiff = lastDiff;
  }
  return cachedDiff;
}

function diffUrl(path, turnId, scope = null, git = null) {
  const url = new URL(location.href);
  clearFileTarget(url);
  url.searchParams.delete("pick");
  url.searchParams.delete("focusTurn");
  url.searchParams.set("thread", state.mainId ?? state.selectedId);
  if (sideSelected()) url.searchParams.set("side", state.selectedId);
  else url.searchParams.delete("side");
  url.searchParams.set("diff", path ?? "");
  if (git) url.searchParams.set("worktree", git.root);
  else url.searchParams.delete("worktree");
  if (git && git.mode !== "branch") url.searchParams.set("compare", git.mode);
  else url.searchParams.delete("compare");
  if (turnId) url.searchParams.set("turn", turnId);
  else url.searchParams.delete("turn");
  if (turnId && scope === "turn") url.searchParams.set("scope", "turn");
  else url.searchParams.delete("scope");
  url.hash = "";
  return url;
}

const fileRouteKeys = ["file", "line", "column", "endLine", "endColumn", "lineHash", "sourceLines", "anchor", "encoding", "audioTime", "folderPage", "folderFilter", "folderKind", "previewBytes", "previewPosition", "textPage", "cell"];
const fileLocationKeys = fileRouteKeys.filter(key => !["file", "encoding", "previewBytes", "cell"].includes(key));
function clearFileTarget(url) {
  for (const key of fileRouteKeys) url.searchParams.delete(key);
}
function routeTableCell(url, path, value) {
  if (value && /\.(?:csv|tsv)$/i.test(path) && !fileLocationKeys.some(key => url.searchParams.has(key)))
    return parseTableCell(value)?.cell;
}
function fileTarget(url) {
  const path = url.searchParams.get("file");
  if (
    !path ||
    !/^(?:\/(?!\/)|~(?:\/|$)|[A-Za-z]:\/)/.test(path) ||
    /[\u0000-\u001f\u007f]/.test(path)
  )
    return null;
  const target = { path, threadId: fileThread(url) };
  const cell = routeTableCell(url, path, url.searchParams.get("cell"));
  if (cell) target.cell = cell;
  if (url.searchParams.has("textPage")) target.textPage = url.searchParams.get("textPage");
  else if (url.searchParams.get("previewPosition") === "end") target.previewPosition = "end";
  const bytes = Number(url.searchParams.get("previewBytes"));
  if (Number.isSafeInteger(bytes) && bytes > initialTextBytes && bytes <= maxTextBytes) target.previewBytes = bytes;
  const folderFilter = url.searchParams.get("folderFilter");
  if (folderFilter) target.folderFilter = folderFilter;
  const folderKind = url.searchParams.get("folderKind");
  if (["directory", "file", "symlink"].includes(folderKind)) target.folderKind = folderKind;
  const folderPage = url.searchParams.get("folderPage");
  if (/^[pn][df][A-Za-z0-9_-]+$/.test(folderPage ?? "")) target.folderPage = folderPage;
  const encoding = url.searchParams.get("encoding");
  if (encoding !== null) target.encoding = encoding;
  const sourceLines = url.searchParams.get("sourceLines");
  const lineHash = url.searchParams.get("lineHash");
  const fromPreview = sourceLines !== null && lineHash === null;
  const selection = fromPreview && /^(\d+)(?:-(\d+))?\.([0-9a-f]{64})$/.exec(sourceLines);
  for (const [i, key] of ["line", "endLine"].entries()) {
    const value = Number(fromPreview ? selection?.[i + 1] : url.searchParams.get(key));
    if (Number.isSafeInteger(value) && value > 0) target[key] = value;
  }
  if (fromPreview) {
    target.fromPreview = true;
    target.lineHash = selection && target.line && (!selection[2] || target.endLine >= target.line)
      ? selection[3] : "";
  } else if (lineHash !== null) {
    target.lineHash = /^[0-9a-f]{64}$/.test(lineHash) ? lineHash : "";
  } else if (target.line) {
    for (const key of ["column", "endColumn"]) {
      const value = Number(url.searchParams.get(key));
      if (Number.isSafeInteger(value) && value > 0) target[key] = value;
    }
  }
  const anchor = url.searchParams.get("anchor");
  if (anchor) target.anchor = anchor;
  const audioTime = Number(url.searchParams.get("audioTime"));
  if (Number.isFinite(audioTime) && audioTime > 0) target.audioTime = audioTime;
  return target;
}
function fileThread(url) {
  return url.searchParams.get("side") ?? url.searchParams.get("thread");
}
let openedFileRoute;
let fileCellTimer;
let closingFileHistory = false;
let fileLinkRoute, fileLinkBase;
function fileHref(target) {
  const href = location.href;
  if (href !== fileLinkRoute) {
    const base = new URL(href);
    clearFileTarget(base);
    for (const key of ["diff", "pick", "scope", "turn", "worktree", "compare", "focusTurn"])
      base.searchParams.delete(key);
    base.hash = "";
    fileLinkBase = base.href;
    fileLinkRoute = href;
  }
  const url = new URL(fileLinkBase);
  if (state?.mainId) {
    url.searchParams.set("thread", state.mainId);
    if (sideSelected()) url.searchParams.set("side", state.selectedId);
    else if (url.searchParams.has("side")) url.searchParams.delete("side");
  }
  url.searchParams.set("file", target.path);
  if (target.fromPreview) {
    const lines = [target.line, target.endLine].filter(Boolean).join("-");
    url.searchParams.set("sourceLines", `${lines}.${target.lineHash}`);
  } else {
    for (const key of ["line", "column", "endLine", "endColumn", "lineHash"])
      if (target[key] != null) url.searchParams.set(key, target[key]);
  }
  if (validTextPageCursor(target.textPage)) url.searchParams.set("textPage", target.textPage);
  else if (target.previewPosition === "end") url.searchParams.set("previewPosition", "end");
  for (const key of ["anchor", "encoding", "audioTime", "folderPage", "folderFilter", "folderKind", "previewBytes"])
    if (target[key] != null) url.searchParams.set(key, target[key]);
  const cell = routeTableCell(url, target.path, target.cell);
  if (cell) url.searchParams.set("cell", cell);
  return url.href;
}
function openFile(target, replace = false) {
  const url = fileHref(target);
  if (url !== location.href) {
    const depth = history.state?.fileDepth ?? 0;
    if (replace) history.replaceState(history.state, "", url);
    else history.pushState({ fileDepth: depth + 1 }, "", url);
  }
  const selected = { ...target, threadId: fileThread(new URL(url)) };
  openedFileRoute = { href: location.href, target: selected };
  showFilePreview(selected);
}
function stepFileCell(target) {
  const href = fileHref(target);
  const route = { href: location.href, target };
  openedFileRoute = route;
  showFilePreview(target);
  // Save the last cell of a keyboard sequence in the current history entry.
  clearTimeout(fileCellTimer);
  fileCellTimer = setTimeout(() => {
    if (openedFileRoute !== route || location.href !== route.href || route.href === href) return;
    history.replaceState(history.state, "", href);
    route.href = href;
  }, 200);
}
function openFileTab(target, popup = false) {
  const url = new URL(fileHref(target));
  url.searchParams.set("view", "file");
  openPrivateTab(url, popup);
}
function copyPreviewLink(target, stillVisible) {
  if (accountResetting || draftScope.pending || !stillVisible()) return;
  const route = new URL(fileHref(target));
  route.username = "";
  route.password = "";
  const fields = new URLSearchParams({ view: "file" });
  for (const key of ["thread", "side"]) {
    const id = route.searchParams.get(key);
    if (sessionIdPattern.test(id ?? "")) fields.set(key, id);
  }
  for (const key of fileRouteKeys) {
    if (route.searchParams.has(key)) fields.set(key, route.searchParams.get(key));
  }
  route.search = fields;
  return copyText(
    route.href, "Preview link copied", "Copy this preview link", false, stillVisible,
  );
}
function privateTabHref(url) {
  // The loopback server grants access through the launch fragment. HTTPS tunnels bootstrap their own.
  if (url.protocol === "http:" && token)
    url.hash = new URLSearchParams({ token });
  return url.href;
}
function openPrivateTab(url, popup = false) {
  window.open(
    privateTabHref(url),
    "_blank",
    popup
      ? "popup,noopener,noreferrer,width=920,height=760"
      : "noopener,noreferrer",
  );
}
function clearCurrentFileRoute() {
  openedFileRoute = null;
  const url = new URL(location.href);
  if (url.searchParams.has("file")) {
    clearFileTarget(url);
    history.replaceState(history.state, "", url);
  }
}
function closeFile() {
  if (fileWindow) {
    window.close();
    if (!window.closed) {
      $("file-preview-notice-text").textContent = "You can close this browser tab.";
      $("file-preview-notice").hidden = false;
    }
    return;
  }
  if (history.state?.fileDepth) {
    if (closingFileHistory) return;
    closingFileHistory = true;
    history.go(-history.state.fileDepth);
  } else {
    clearCurrentFileRoute();
    filePreview?.close();
    syncDiffRoute();
  }
}
async function postHostJson(path, params, signal, headers) {
  const response = await fetch(path, {
    method: "POST",
    mode: "same-origin",
    credentials: "same-origin",
    // WebKit suppresses the POST Origin with the page’s no-referrer policy.
    referrerPolicy: "same-origin",
    referrer: `${location.origin}/`,
    redirect: "manual",
    cache: "no-store",
    headers: {
      ...headers,
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify(params),
    signal,
  });
  if (response.type === "opaqueredirect")
    throw new Error("The host redirected this request. Reopen the private Command Center link.");
  return response;
}
const previewRevisionHeader = "X-Codex-Preview-Revision";
async function fileRequest(operation, target, { signal, previous } = {}) {
  if (operation === "preview" && target.encoding !== undefined && !previewEncodingLabel(target.encoding))
    throw new Error("Unsupported file preview encoding.");
  // An empty revision requests the first digest for a watched preview.
  const headers = {};
  if (operation === "preview") {
    if (target.textPage !== undefined && !validTextPageCursor(target.textPage))
      throw new Error("Invalid file section link.");
    const position = target.textPage === undefined && target.previewPosition === "end" ? "end" : "start";
    headers["X-Codex-Preview-Text-Position"] = position;
    headers["X-Codex-Preview-Text-Page"] = target.textPage ?? "current";
    headers["X-Codex-Preview-Audio"] = "wav";
    headers["X-Codex-Preview-Text-Bytes"] = String(target.previewBytes ?? initialTextBytes);
    headers["X-Codex-Folder-Page"] = target.folderPage ?? "first";
    if (target.folderKind) headers["X-Codex-Folder-Kind"] = target.folderKind;
    const bytes = new TextEncoder().encode(target.folderFilter ?? "");
    headers["X-Codex-Folder-Filter"] = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    if (previous !== undefined) {
      const origin = target.textPage === undefined ? position : "window";
      headers[previewRevisionHeader] = (previous?.textPreviewPosition ?? "start") === origin
        ? previous?.previewRevision ?? "" : "";
    }
  }
  const response = await postHostJson(`/local-file/${operation}`, {
    path: target.path,
    ...(operation === "preview" && target.encoding && { encoding: target.encoding }),
    ...(operation === "directories" && target.nearestParent && { nearestParent: true }),
    ...(requiresRegularFile(target) && { regularFile: true }),
  }, signal, headers);
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const error = new Error(
      result?.error || `The file request failed (HTTP ${response.status}).`,
    );
    error.status = response.status;
    if (operation === "directories" && result?.canBrowseParent === true) error.canBrowseParent = true;
    throw error;
  }
  if (previous === undefined) return response.json();
  const revision = response.headers.get(previewRevisionHeader);
  if (response.status === 204) {
    if (revision && revision === headers[previewRevisionHeader]) return previous;
    throw new Error("The host returned an invalid preview revision.");
  }
  const data = await response.json();
  if (data && typeof data === "object") data.previewRevision = revision;
  return data;
}
async function downloadFile(target) {
  const { url } = await fileRequest("download", target);
  if (!/^\/local-file\/download\/[\w-]{43}$/.test(url))
    throw new Error("The host returned an invalid download link.");
  const link = el("a");
  link.href = url;
  // The attachment response starts the download. A regular navigation preserves WebKit's site metadata.
  document.body.append(link);
  link.click();
  link.remove();
}
async function readLocalPreview(target, options) {
  try {
    return await fileRequest("preview", target, options);
  } catch (error) {
    // Fetch and interrupted response bodies reject with TypeError. Invalid JSON throws SyntaxError.
    if (error instanceof TypeError || [408, 429, 502, 503, 504].includes(error.status))
      error.temporary = true;
    throw error;
  }
}
let filePreview, filePreviewLoading, filePreviewConnected, filePreviewRetries = 0;
const filePreviewOptions = {
  getPreferences: () => state?.preferences,
  read: readLocalPreview,
  watch: client.watchFilePreview,
  readOwner: readDraftIdentity,
  downloadVisit: () => client.sessionVisit(state?.selectedId, { allowOffline: true }),
  updateMarkdownChildren,
  download: downloadFile,
  copyPath: (path) => copyText(path, "Path copied", "Copy this path"),
  copyLink: copyPreviewLink,
  navigate: openFile,
  stepCell: stepFileCell,
  hrefFor: fileHref,
  onClose: closeFile,
  onPopOut: (target) => openFileTab(target, true),
  renderMarkdown: markdown,
  canReviewWorktree: discoverWorktree,
  onReviewWorktree: openWorktreeDiff,
  reportError: showError,
  detached: fileWindow,
};

function loadFilePreview() {
  if (filePreviewLoading) return filePreviewLoading;
  const module = filePreviewRetries
    ? import(`/file-preview.js?retry=${filePreviewRetries}`)
    : import("./file-preview.js");
  filePreviewLoading = module
    .then(async viewer => {
      const panel = $("file-preview");
      // A rollback can serve an older viewer that expects controls in the document.
      if (!panel.firstElementChild && !viewer.installFilePreviewMarkup) {
        const response = await fetch("/", { mode: "same-origin", redirect: "error", cache: "no-store" });
        const controls = response.ok && new DOMParser().parseFromString(await response.text(), "text/html")
          .getElementById("file-preview");
        if (!controls?.firstElementChild) throw new Error("Could not load the file preview controls. Try again.");
        panel.replaceChildren(...controls.children);
      }
      filePreview = viewer.installFilePreview(filePreviewOptions);
      if (filePreviewConnected) filePreview.connect();
      else if (filePreviewConnected === false) filePreview.disconnect();
      return filePreview;
    })
    .catch(error => {
      filePreviewRetries++;
      filePreviewLoading = undefined;
      throw error;
    });
  return filePreviewLoading;
}

function showFilePreview(target) {
  if (filePreview) return filePreview.show(target);
  const href = location.href;
  loadFilePreview().then(panel => {
    if (href === location.href) panel.show(target);
  }, error => {
    if (href === location.href) showError(error);
  });
}
function syncFileRoute() {
  if (openedFileRoute?.href !== location.href) openedFileRoute = null;
  const target = openedFileRoute?.target ?? fileTarget(new URL(location.href));
  if (target && token) showFilePreview(target);
  else if ($("file-preview").open) filePreview?.close();
  return target;
}

function fileAnchor(target, label) {
  const link = el("a", "local-file-link", label);
  link.dataset.localPath = target.path;
  link.href = fileHref(target);
  link.title = target.path;
  return link;
}
function pathLink(path) {
  const target = resolveLocalLink(path, state?.thread?.cwd, { literal: true });
  return target ? fileAnchor(target, path) : document.createTextNode(path);
}
function linkedFile(anchor, previewOnly = false) {
  if (!anchor) return null;
  const route = new URL(anchor.href);
  if (route.origin !== location.origin || (previewOnly && !route.searchParams.has("file"))) return null;
  return fileTarget(route) ?? { path: anchor.dataset.localPath };
}
function warmFilePreview(event) {
  if (event.pointerType === "touch" ||
      !linkedFile(event.target.closest?.("a[data-local-path]"), true)) return;
  document.removeEventListener("pointerover", warmFilePreview);
  document.removeEventListener("focusin", warmFilePreview);
  if (filePreviewLoading) return;
  const link = document.createElement("link");
  link.rel = "modulepreload";
  link.href = "/file-preview.js";
  document.head.append(link);
}
if (token && !fileWindow) {
  document.addEventListener("pointerover", warmFilePreview);
  document.addEventListener("focusin", warmFilePreview);
}
function followFileLink(event) {
  if (event.defaultPrevented || event.altKey || event.button > 1) return;
  const anchor = event.target.closest?.("a[data-local-path]");
  const target = linkedFile(anchor, true);
  if (!target) return;
  const newTab =
    event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1;
  event.preventDefault();
  if (newTab) openFileTab(target);
  else openFile(target);
}
document.addEventListener("click", followFileLink);
document.addEventListener("auxclick", followFileLink);

let worktreeLinks;
const worktreeLabel = $("session-worktree");
let worktreeVisit;
function clearWorktreeLabel() {
  if (!worktreeVisit) return;
  worktreeVisit = undefined;
  worktreeLabel.hidden = true;
}
function currentWorktreeVisit(visit) {
  return visit && visit === worktreeVisit && visit.current() &&
    visit.directory === client.worktreeDirectory && visit.hint === client.worktreeCommand &&
    visit.revision === client.worktreeRevision && !state.loadingThread && !state.sessionUnavailable &&
    !accountResetting && !draftScope.pending;
}
function worktreeForStatus() {
  return currentWorktreeVisit(worktreeVisit) ? worktreeVisit.tree : undefined;
}
function worktreeDialogOpen() {
  return $("dialog").open && ($("status-panel") || $("pwd-facts"));
}
function showWorktree(node, tree, currentTree, label = tree.source === "command" ? "Command worktree" : "Worktree") {
  const text = `${label} · ${tree.path} · ${tree.branch ?? "detached HEAD"}`;
  if (node.title !== text) {
    const path = button("", "worktree-path", () => {
      const value = tree.path;
      const current = () => path.isConnected && currentTree()?.path === value;
      if (current()) void copyText(value, "Worktree path copied", "Copy this worktree path", false, current);
    });
    path.title = tree.path;
    path.setAttribute("aria-label", `Copy worktree path ${tree.path}`);
    path.append(el("bdi", "", tree.path));
    const branch = el("span", "worktree-branch");
    branch.append(" · ", el("bdi", "", tree.branch ?? "detached HEAD"));
    node.replaceChildren(label + " · ", path, branch);
    setTitle(node, text);
  }
  node.hidden = false;
}
function updateWorktreeLabel(thread, refresh = false) {
  const directory = client.worktreeDirectory;
  const headerVisible = lastHeaderProfile?.directory && !sessionDetailsCollapsed();
  if (!thread || !directory || thread.id !== state.selectedId ||
      state.connection !== "connected" || state.loadingThread || state.sessionUnavailable ||
      accountResetting || draftScope.pending) return clearWorktreeLabel();
  if (!headerVisible && !worktreeDialogOpen()) {
    if (!currentWorktreeVisit(worktreeVisit) || refresh) clearWorktreeLabel();
    return;
  }
  const hint = client.worktreeCommand, revision = client.worktreeRevision;
  const same = worktreeVisit?.current() && worktreeVisit.directory === directory && worktreeVisit.hint === hint;
  if (same && (worktreeVisit.unsupported ||
      (worktreeVisit.revision === revision && (!refresh || worktreeVisit.loading)))) return;
  const visit = {
    current: client.sessionVisit(thread.id), directory, hint, revision, loading: true,
    tree: same ? worktreeVisit.tree : undefined,
  };
  worktreeVisit = visit;
  if (!same) worktreeLabel.hidden = true;
  const requestedItem = hint?.itemId;
  client.currentWorktree().then(tree => {
    if (!currentWorktreeVisit(visit)) return;
    if (tree?.source !== "command" && hint?.itemId !== requestedItem) {
      visit.loading = false;
      updateWorktreeLabel(thread, true);
      return;
    }
    const previous = visit.tree;
    visit.tree = previous && tree && previous.path === tree.path &&
      previous.branch === tree.branch && previous.source === tree.source ? previous : tree;
    if (!tree) { worktreeLabel.hidden = true; return; }
    showWorktree(worktreeLabel, tree, worktreeForStatus);
  }).catch(error => {
    visit.unsupported = error.code === -32601;
    if (worktreeVisit === visit) {
      visit.tree = undefined;
      worktreeLabel.hidden = true;
    }
  }).finally(() => {
    visit.loading = false;
    if (worktreeVisit === visit && worktreeDialogOpen()) refreshDialog?.();
  });
}
const WORKTREE_DISCOVERY_INTERVAL_MS = 3000;
function syncWorktreeOwner() {
  if (!worktreeLinks) return;
  if (
    state?.connection === "connected" &&
    !state.loadingThread &&
    !state.sessionUnavailable &&
    state.selectedId === worktreeLinks.id &&
    state.thread?.id === worktreeLinks.id &&
    state.thread.cwd === worktreeLinks.cwd
  )
    return;
  clearTimeout(worktreeLinks.timer);
  worktreeLinks = null;
  for (const link of document.querySelectorAll(".worktree-diff-link"))
    link.remove();
  if (filePreview) $("file-preview-worktree").hidden = true;
}
function currentWorktreeRegistry() {
  syncWorktreeOwner();
  if (
    !state?.thread ||
    state.thread.id !== state.selectedId ||
    state.loadingThread ||
    state.connection !== "connected" ||
    state.sessionUnavailable
  )
    return null;
  return (worktreeLinks ??= {
    generation: Symbol(),
    id: state.thread.id,
    cwd: state.thread.cwd,
    candidates: new Set(),
    roots: new Set(),
  });
}
function readRegisteredWorktrees(registry = currentWorktreeRegistry()) {
  if (!registry)
    throw new Error("Open a connected session to review a worktree.");
  if (registry.job) return registry.job;
  clearTimeout(registry.timer);
  registry.timer = null;
  registry.lastRead = performance.now();
  const job = Promise.resolve()
    .then(() => {
      if (registry !== worktreeLinks)
        throw new Error("The open session changed.");
      return client.listWorktrees();
    })
    .then((entries) => {
      if (registry !== worktreeLinks)
        throw new Error("The open session changed.");
      registry.roots = new Set(entries.map((entry) => entry.path));
      return entries;
    })
    .catch((error) => {
      registry.roots.clear();
      throw error;
    })
    .finally(() => {
      if (registry !== worktreeLinks) return;
      registry.job = null;
      for (const anchor of document.querySelectorAll(
        "a[data-worktree-candidate]",
      ))
        addWorktreeLink(anchor);
      filePreview?.syncWorktree();
    });
  registry.job = job;
  return job;
}
function discoverWorktree(path) {
  const registry = currentWorktreeRegistry();
  if (!registry) return false;
  if (!registry.candidates.has(path)) {
    // One list serves all links added when a page of conversation history arrives.
    const refresh = () => {
      if (registry === worktreeLinks)
        readRegisteredWorktrees(registry).catch(() => {});
    };
    if (registry.candidates.size >= 2048)
      registry.candidates.delete(registry.candidates.values().next().value);
    registry.candidates.add(path);
    if (!registry.job && !registry.timer) {
      const delay =
        registry.lastRead === undefined
          ? 0
          : registry.lastRead +
            WORKTREE_DISCOVERY_INTERVAL_MS -
            performance.now();
      if (delay > 0) registry.timer = setTimeout(refresh, delay);
      else refresh();
    }
  }
  return registry.roots.has(path);
}
function worktreeDiffUrl(path, mode = "branch", file = null) {
  return diffUrl(file, null, null, { root: path, mode });
}
function addWorktreeLink(anchor) {
  const path = anchor.dataset.localPath;
  const next = anchor.nextElementSibling;
  const existing = next?.matches(".worktree-diff-link") ? next : null;
  if (!worktreeLinks?.roots?.has(path)) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const link = el("a", "worktree-diff-link file-review-link");
  link.href = worktreeDiffUrl(path).href;
  link.title = `View worktree diff for ${path}`;
  link.setAttribute("aria-label", "View worktree diff");
  link.append(icon("diff-icon"), "View diff");
  link.onclick = (event) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.button
    )
      return;
    event.preventDefault();
    const owner = new URL(link.href).searchParams;
    if (
      state?.selectedId === (owner.get("side") ?? owner.get("thread")) &&
      currentWorktreeRegistry()?.roots.has(path)
    )
      openWorktreeDiff(path);
  };
  anchor.after(link);
}
function openWorktreeDiff(path, mode = "branch", file = null) {
  if (!state?.selectedId || !path) return;
  if (diffPanel?.isInline()) {
    showDiffPanel(file, null, null, { root: path, mode });
    return;
  }
  const url = worktreeDiffUrl(path, mode, file);
  if (url.href !== location.href && !writeDiffRoute(url)) return;
  showDiffPanel(file, null, null, { root: path, mode });
}
function openDiff(path = null, turnId = null, scope = null) {
  if (!state?.selectedId) return;
  if (diffPanel?.isInline()) {
    showDiffPanel(path, turnId, scope);
    return;
  }
  const url = diffUrl(path, turnId, scope);
  if (url.href !== location.href && !writeDiffRoute(url)) return;
  showDiffPanel(path, turnId, scope);
}

function writeDiffRoute(url) {
  if (diffWindow || new URLSearchParams(location.search).has("diff"))
    history.replaceState(history.state, "", url);
  else history.pushState({ fromConversation: true }, "", url);
  if (previewWithoutHistory(url.searchParams) !== filePreviewOnly) {
    location.reload();
    return false;
  }
  return true;
}

function closeConversationDiff() {
  closeDiffPanel();
  if (history.state?.fromConversation) history.back();
  else updateUrl(state.mainId, true, sideSelected() ? state.selectedId : null);
}

async function askAboutDiff({
  threadId,
  turnId,
  path,
  oldPath,
  newPath,
  oldLines,
  newLines,
  excerpt,
  git,
}) {
  function requireWritableSession() {
    if (
      state.selectedId !== threadId ||
      state.thread?.id !== threadId ||
      state.sessionUnavailable
    )
      throw new Error("This session is no longer open.");
    if (state.thread.canAcceptDirectInput === false)
      throw new Error("This session is read-only.");
  }
  requireWritableSession();
  const filename =
    oldPath && newPath && oldPath !== newPath
      ? `${oldPath} → ${newPath}`
      : path;
  const ranges = [
    git
      ? `Git ${worktreeComparisons[git.mode]} changes in ${git.root}, ${git.baseLabel}${git.baseOid ? ` (${git.baseOid})` : ""}`
      : turnId && `turn ${turnId}`,
    oldLines && `before ${oldLines}`,
    newLines && `after ${newLines}`,
  ].filter(Boolean);
  const note = `${filename || (git ? "Unattributed Git change" : "Recorded change")}${ranges.length ? ` (${ranges.join(", ")})` : ""}\n${fencedMarkdown(excerpt, "diff")}`;
  if (diffWindow || fileWindow) {
    const current = client.sessionVisit(threadId);
    if (!(await draftScope.ready()) || !current() || accountResetting)
      throw new Error("The session changed. Select the diff lines again.");
    requireWritableSession();
    const next = [readDraft(threadId), note].filter(Boolean).join("\n\n");
    try {
      if (!attachmentDrafts.saveValue(`${draftPrefix}${threadId}`, next))
        throw new Error();
      if (token && !sessionStorage.getItem("codex-web-token"))
        sessionStorage.setItem("codex-web-token", token);
    } catch {
      throw new Error(
        "This window could not save the selection to its draft. Select fewer lines or copy the selection.",
      );
    }
    recordDraftEdit(threadId, true);
    const url = new URL(location.href);
    url.searchParams.set("view", "session");
    for (const name of [
      "diff",
      "pick",
      "turn",
      "scope",
      "worktree",
      "compare",
      "focusTurn",
    ])
      url.searchParams.delete(name);
    url.hash = "message";
    location.replace(url);
    return;
  }
  if (!diffPanel?.isInline()) closeConversationDiff();
  appendToDraft(threadId, note, []);
}

const canReviewRecordedRows = () => !accountResetting && canLinkTurn();
const diffPanelOptions = {
  getState: () => state,
  copyText,
  readReviewOwner: () => client.catalogViewOwner(),
  getDiff: currentDiff,
  resolveDiffFile,
  savePreferences: (patch) => client.updatePreferences(patch),
  loadOlder: () => client.loadOlderTurns(),
  retryThread: (id) => openThread(id, false),
  listWorktrees: readRegisteredWorktrees,
  directoryLabels,
  readWorktree: (path, mode) => client.readWorktreeDiff(path, mode),
  onSource: (git, file) => (git ? openWorktreeDiff(git.root, git.mode, file) : openDiff()),
  onSelect: (path, turnId, scope, git) =>
    writeDiffRoute(diffUrl(path, turnId, scope, git)),
  onPopOut: (path, turnId, scope, git, pick) =>
    popOut("diff", path, turnId, scope, git, pick),
  canPopOut: () => !sideSelected() || state.sideStorage !== "temporary",
  canReviewRecordedRows,
  canCopyLink: () => !draftScope.pending && canReviewRecordedRows(),
  onCopyLink: (path, turnId, scope, pick, current) => {
    const main = state.mainId;
    return copyText(
      popOutUrl("diff", path, turnId, scope, null, pick).href,
      "Diff link copied", "Copy this diff link", false,
      () => state.mainId === main && current(),
    );
  },
  onAsk: askAboutDiff,
  onOpenFile: openFileTab,
  readSourcePreview: readLocalPreview,
  onClose() {
    if (diffWindow) {
      window.close();
      $("diff-close-help").hidden = false;
      return;
    }
    closeConversationDiff();
  },
};

let diffPanel;
let loadingDiffPanel;
let diffVisit = 0;
let duoDiffVisible = false;

function loadDiffPanel() {
  if (!loadingDiffPanel) {
    loadingDiffPanel = Promise.all([import("./diff-panel.js"), import("./patch-view.js")])
      .then(([{ installDiffPanel }]) => {
        diffPanel = installDiffPanel(diffPanelOptions);
        diffPanel.setDuoVisible(duoDiffVisible);
        return diffPanel;
      })
      .catch(error => {
        loadingDiffPanel = undefined;
        throw error;
      });
  }
  return loadingDiffPanel;
}

function showDiffPanel(...selection) {
  if (diffPanel) return diffPanel.show(...selection);
  const visit = ++diffVisit;
  const owner = state?.selectedId;
  loadDiffPanel().then(panel => {
    if (visit === diffVisit && state?.selectedId === owner) panel.show(...selection);
  }, error => {
    if (visit === diffVisit && state?.selectedId === owner) showError(error);
  });
}

function closeDiffPanel() {
  ++diffVisit;
  diffPanel?.close();
}

function setDuoDiffVisible(active) {
  duoDiffVisible = active;
  if (diffPanel) diffPanel.setDuoVisible(active);
  else if (active) loadDiffPanel().catch(error => {
    if (duoDiffVisible) showError(error);
  });
}
$("show-diff").onclick = () => diffPanel?.isInline() ? diffPanel.expand() : openDiff();
$("diff-panel").addEventListener("close", schedule);

function syncDiffRoute() {
  const params = new URL(location.href).searchParams;
  if (previewWithoutHistory(params) !== filePreviewOnly) return;
  diffRouteWaiting = sideSelected() && !state.thread && params.has("diff");
  if (state?.sessionUnavailable || (sideSelected() && !state.thread))
    return closeDiffPanel();
  if (
    diffWindow ||
    (state?.mainId === params.get("thread") &&
      state?.selectedId === (params.get("side") ?? state?.mainId) &&
      params.has("diff"))
  ) {
    showDiffPanel(
      params.get("diff") || null,
      params.has("worktree") ? null : params.get("turn"),
      params.get("scope") === "turn" && params.get("turn") ? "turn" : null,
      params.has("worktree")
        ? {
            root: params.get("worktree"),
            mode: params.get("compare") ?? "branch",
          }
        : null,
      true,
      diffWindow && !params.has("worktree") && params.has("pick")
        ? (params.getAll("pick").length === 1 ? params.get("pick") : "")
        : null,
    );
  } else if (diffPanel?.alongsideChat()) diffPanel.sync();
  else closeDiffPanel();
}

function diffLink(path, turnId, label, literal = false, scope = null) {
  const link = el("a", "diff-file-link", label);
  link.href = diffUrl(path, turnId, scope).href;
  link.title = path ?? "Full diff";
  link.onclick = (event) => {
    if (
      event.button ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    const file =
      path == null
        ? null
        : resolveDiffFile(
            currentDiff(state, scope === "turn" ? turnId : null).files,
            path,
            state.thread?.cwd,
            literal,
            turnId,
          );
    openDiff(file?.path ?? path, turnId, scope);
  };
  return link;
}
function changeFileLinks(path, turnId, label, scope = null, canPreview = true) {
  const target = canPreview && resolveLocalLink(path, state.thread?.cwd, { literal: true });
  const review = diffLink(path, turnId, "", true, scope);
  review.classList.add("file-review-link");
  review.title = `View changes for ${path}`;
  review.setAttribute("aria-label", review.title);
  review.append(icon("diff-icon"));
  if (target) review.dataset.localPath = target.path;
  return [target ? fileAnchor(target, label) : el("span", "", label), review];
}
function sessionById(id) {
  return (
    state?.threads.find((thread) => thread.id === id) ??
    (state?.thread?.id === id ? state.thread : null)
  );
}
function terminalDirectoryId(thread) {
  return terminalEnabled && state?.connection === "connected" && client.canVerifyCatalogIds &&
    !accountResetting && thread?.cwd && !thread.archived &&
    !thread.ephemeral && !thread.attachedToThreadId && sessionIdPattern.test(thread.id)
    ? thread.id : null;
}
function selectedTerminalDirectoryId() {
  return terminalDirectoryId(sideSelected() ? state.mainThread : state.thread);
}
function selectedSessionTerminalId() {
  const thread = sideSelected() ? state.mainThread : state?.thread;
  if (accountResetting || !thread || thread.archived) return null;
  return workspaceTerminal.hasSessionTerminal(thread.id) ? thread.id : null;
}
async function openTerminalConversation(id, terminalCurrent) {
  if (!accountResetting && state.selectedId === id && !state.thread?.archived && !state.sessionUnavailable &&
      client.historyAvailability(id) !== "unavailable") {
    workspaceTerminal.restoreDock();
    $("conversation-title").focus({ preventScroll: true });
    return;
  }
  if (accountResetting || state.connection !== "connected") throw new Error("Reconnect to open this session.");
  if (sessionWindow) {
    if (singleThreadId !== id || state.mainThread?.id !== id || state.mainThread.archived || state.sessionUnavailable)
      throw new Error("The terminal’s session is unavailable.");
  } else {
    if (!client.canVerifyCatalogIds) throw new Error("The connected daemon cannot verify this saved session.");
    const visit = client.sessionVisit(state.selectedId);
    const current = () => terminalCurrent() && visit() && !accountResetting;
    const result = await client.findSessionById(id, "", current, true).catch(() => null);
    if (!current()) return;
    if (result?.status !== "done") throw new Error("Could not verify this saved session. Try again.");
    if (result.thread?.id !== id) throw new Error("The terminal’s session is no longer in the saved session list.");
  }
  return openThread(id);
}
function selectedTerminalPair(snapshot, reuse = false) {
  const targets = snapshot?.terminalSessions;
  if (!targets || accountResetting || snapshot.account !== state.catalogAccount || catalogOwner !== state.catalogAccount) return;
  if (reuse && !targets.some(target => target.existing)) return;
  const ids = sessionSelection.selectedIds;
  if (ids.length !== 2) return;
  const pair = [];
  for (const { id, cwd, existing } of targets) {
    const row = state.connection === "connected" ? client.catalogSessionById(id) : sessionById(id);
    if (!ids.includes(id) || !row || row.archived) return;
    if (reuse && workspaceTerminal.hasSessionTerminal(id) !== existing) return;
    if (reuse && existing) pair.push({ threadId: id, reuse: true });
    else {
      if (!terminalDirectoryId(row) || row.cwd !== cwd) return;
      pair.push({ threadId: id, name: threadTitle(row) });
    }
  }
  return pair;
}
function canEditDraft(id) {
  const owner = state.thread?.id === id ? state.thread : sessionById(id);
  return (
    state.connection === "connected" &&
    owner &&
    !sending.has(id) &&
    canAcceptCatalogInput(owner) &&
    hasDraft(id)
  );
}
function focusDraftEnd() {
  messageBox.focus({ preventScroll: true });
  const end = messageBox.value.length;
  messageBox.setSelectionRange(end, end);
}
function editDraft(id) {
  if (
    state.selectedId !== id ||
    sideSelected() ||
    (!state.thread && !state.loadingThread)
  ) {
    void openThread(id);
  }
  // Keep focus inside the user activation that opened the composer.
  if (frame) {
    cancelAnimationFrame(frame);
    render();
  }
  if (state.selectedId === id && !messageBox.disabled && !messageBox.readOnly)
    focusDraftEnd();
}
function pinLabel(thread, name = "") {
  const verb = thread?.isPinned ? "Unpin" : "Pin";
  return verb + (name ? ` ${name}` : "") + (client.pinTarget(thread?.id) === "device" ? " on this device" : "");
}
function visiblePinIds(id) {
  const scope = client.pinTarget(id);
  return Array.from(
    $("session-list").querySelectorAll(
      ".session-entry[data-pinned]:not([hidden]) .session-row",
    ),
    (row) => row.dataset.threadId,
  ).filter(pin => client.pinTarget(pin) === scope);
}
function neighboringPin(id, step) {
  const pins = visiblePinIds(id);
  const index = pins.indexOf(id);
  return index === -1 ? null : pins[index + step];
}
function pinMoveActions(id) {
  const pins = visiblePinIds(id),
    index = pins.indexOf(id);
  if (index < 0) return [];
  const above = pins[index - 1],
    below = pins[index + 1];
  const { first, last, count } = client.pinnedEndpoints(id);
  const actions = [];
  if (above)
    actions.push({
      key: "pin-up",
      label: "Move up in Pinned",
      icon: "arrow-up",
    });
  if (below)
    actions.push({
      key: "pin-down",
      label: "Move down in Pinned",
      icon: "arrow-down",
    });
  if (first && first !== id && first !== above)
    actions.push({
      key: "pin-top",
      label: "Move to top of Pinned",
      icon: "arrow-up",
    });
  if (last && last !== id && last !== below)
    actions.push({
      key: "pin-bottom",
      label: "Move to bottom of Pinned",
      icon: "arrow-down",
    });
  if (count > 2)
    actions.push({
      key: "pin-before",
      label: "Move before session…",
      icon: "pin",
    });
  return actions;
}

let movingPins = null;
let catalogNavigation = 0;
let browsingCatalogByScroll = false;
async function movePin(id, target, placement) {
  if (
    (!target && placement !== "top" && placement !== "bottom") ||
    movingPins ||
    pendingPins.has(id) ||
    pendingPins.has(target) ||
    state.connection !== "connected"
  )
    return;
  movingPins = [id, target];
  const account = state.catalogAccount;
  try {
    if (await client.movePinned(id, target, placement)) {
      rowFeedback("Pinned order updated");
      return true;
    }
  } catch (error) {
    if (state.catalogAccount === account) showError(error);
  } finally {
    movingPins = null;
  }
}

function choosePinDestination(id) {
  const account = state.catalogAccount,
    connection = batchConnection;
  const trigger = document.activeElement;
  const sourceEntry = () => $(`session-entry-${id}`);
  const selector = [".row-pin", ".row-more", ".session-row"].find((s) =>
    trigger.matches(s),
  );
  const control = () => selector && sourceEntry()?.querySelector(selector);
  const current = () =>
    state.catalogAccount === account &&
    connection === batchConnection &&
    state.connection === "connected" &&
    client.pinnedEndpoints(id).first &&
    sourceEntry()?.matches("[data-pinned]:not([hidden])");
  if (!current()) return;
  const modal = $("dialog");
  const body = el("div", "pin-destination-picker");
  const description = el("p", "pin-move-description");
  description.id = "pin-move-description";
  const field = el("input", "answer-field");
  field.type = "search";
  field.placeholder = "Find a pin";
  field.setAttribute("aria-label", "Find a pinned session");
  field.setAttribute("aria-describedby", description.id);
  const list = el("div", "pin-destinations");
  const empty = el("p", "picker-empty", "No matching pinned sessions.");
  empty.setAttribute("role", "status");
  body.append(description, field, list, empty);
  const cancel = button("Cancel", "secondary", () => modal.close());
  let rows, previousTerm, spaceTarget, pressed;
  function sync() {
    if (!current()) {
      modal.close();
      return;
    }
    const term = field.value.trim().toLocaleLowerCase();
    if (rows === state.threads && previousTerm === term) return;
    rows = state.threads;
    previousTerm = term;
    const scope = client.pinTarget(id);
    const pins = rows.filter(thread => thread.isPinned);
    const source = pins.find((thread) => thread.id === id);
    if (!source) {
      modal.close();
      return;
    }
    const next = `Moving ${threadTitle(source)}`;
    if (description.textContent !== next) description.textContent = next;
    const choices = [];
    const repeats = new Set();
    const seen = new Set();
    const keyFor = (pin) => JSON.stringify([threadTitle(pin), pin.cwd]);
    for (const pin of pins) {
      if (client.pinTarget(pin.id) !== scope) continue;
      const key = keyFor(pin);
      if (seen.has(key)) repeats.add(key);
      seen.add(key);
    }
    const terms = term.split(/\s+/u).filter(Boolean);
    for (const [i, pin] of pins.entries()) {
      if (pin.id === id || client.pinTarget(pin.id) !== scope) continue;
      const name = threadTitle(pin);
      const detail = !pin.cwd
        ? pin.id
        : repeats.has(keyFor(pin)) ? `${pin.cwd} · ${pin.id}` : pin.cwd;
      const haystack = `${name} ${detail} ${pin.id}`.toLocaleLowerCase();
      if (!terms.every((part) => haystack.includes(part))) continue;
      const target = pin.id;
      choices.push({
        key: target,
        build() {
          const item = button("", "pin-destination", activate);
          item.dataset.destination = target;
          item.append(
            el("span", "pin-rank", String(i + 1)),
            el("bdi", "pin-name", name),
            el("bdi", "pin-directory", detail),
          );
          return item;
        },
        update(item) {
          const [rank, title, directory] = item.children;
          const position = String(i + 1);
          if (rank.firstChild.data !== position) rank.firstChild.data = position;
          if (title.firstChild.data !== name) title.firstChild.data = name;
          if (directory.firstChild.data !== detail) directory.firstChild.data = detail;
        },
      });
    }
    const focused = list.contains(document.activeElement)
      ? document.activeElement.dataset.destination : null;
    reconcile(list, choices);
    if (focused) {
      const retained = list.querySelector(`[data-destination="${CSS.escape(focused)}"]`);
      if (!retained) cancel.focus({ preventScroll: true });
      else if (document.activeElement !== retained) retained.focus({ preventScroll: true });
    }
    empty.hidden = choices.length > 0;
  }
  list.onpointerdown = (event) => {
    pressed = event.isPrimary && event.button === 0
      ? event.target.closest("button") : null;
  };
  list.onpointercancel = () => {
    pressed = null;
  };
  function activate(event) {
    const item = event.currentTarget;
    const started = pressed;
    pressed = null;
    if (event.detail) {
      // A touch click can land on a different session after the list moves.
      const released = document.elementFromPoint(event.clientX, event.clientY)?.closest("button");
      if (started !== item || released !== item) return;
    }
    void choose(item);
  }
  async function choose(item) {
    const target = item.dataset.destination;
    if (
      !modal.open ||
      !body.isConnected ||
      !current() ||
      item.parentElement !== list ||
      !sessionById(target)?.isPinned
    ) return;
    modal.close();
    const navigation = catalogNavigation;
    const follow = document.activeElement === control();
    const moved = await movePin(id, target, "before");
    if (follow && moved) revealCatalogFocus(control, { navigation, center: true });
  }
  field.oninput = sync;
  field.onkeydown = (event) => {
    if (isCompositionKey(event) || event.altKey || event.ctrlKey || event.metaKey)
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      modal.close();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      list.firstElementChild?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      if (list.childElementCount === 1) list.firstElementChild.click();
      else list.firstElementChild?.focus();
    }
  };
  list.onkeydown = (event) => {
    if (isCompositionKey(event) || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const row = event.target.closest("button");
    if (!row) return;
    if (event.key === " ") {
      // Reordering a focused button can clear its native Space activation.
      event.preventDefault();
      if (!event.repeat) spaceTarget = row;
      return;
    }
    const next = event.key === "ArrowUp" && row === list.firstElementChild
      ? field
      : pickerNavigationRow(list, row, event.key);
    if (next) focusPickerChoice(event, next);
  };
  list.onkeyup = (event) => {
    if (event.key !== " ") return;
    const row = spaceTarget;
    spaceTarget = null;
    if (row === document.activeElement && row === event.target && !isCompositionKey(event)) {
      event.preventDefault();
      void choose(row);
    }
  };
  modal.addEventListener("close", () => {
    if (!modal.open) body.remove();
  }, { once: true });
  dialog("Move before session", body, [cancel], account);
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  refreshDialog = sync;
  sync();
}

const openTabAction = { key: "open-tab", label: "Open in new tab", icon: "pop-out" };
const copyLinkAction = {
  key: "copy-link",
  label: "Copy session link",
  icon: "copy-id",
};
const copySessionActions = [
  { ...copyLinkAction, label: "Copy session links" },
  { key: "copy-ids", label: "Copy session IDs", icon: "copy-id" },
  {
    key: "copy-markdown-links",
    label: "Copy links as Markdown",
    icon: "copy-id",
  },
];
function selectedMarkdownLinks(ids) {
  const titles = new Map(ids.map((id) => [id, ""]));
  const counts = new Map();
  for (const { id, name } of state.threads) {
    if (!titles.has(id) || typeof name !== "string") continue;
    const title = name.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, " ").trim();
    titles.set(id, title);
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  const usedLabels = new Set(counts.keys());
  const suffixes = new Set(ids.map((id) => id.slice(-8)));
  return ids
    .map((id) => {
      const title = titles.get(id);
      let label = title;
      if (!title || counts.get(title) > 1) {
        const identifier = suffixes.size === ids.length ? id.slice(-8) : id;
        const prefix = title ? `${title} · ` : "Session ";
        label = prefix + identifier;
        if (usedLabels.has(label)) label = prefix + id;
        while (usedLabels.has(label)) label += ` · ${identifier}`;
        usedLabels.add(label);
      }
      // Keep the saved name literal, including entities and Markdown punctuation.
      const literal = label.replace(/[\\[\]*_`~<>&|"'.-]/g, "\\$&");
      const href = sessionUrl(id).href.replaceAll("&", "&amp;");
      return `- [${literal}](${markdownDestination(href)})`;
    })
    .join("\n");
}

function catalogReadAction(receipt) {
  const unread = Boolean(receipt.firstUnread);
  return {
    key: unread ? "mark-read" : "mark-unread",
    label: unread ? "Mark as read" : "Mark as unread",
    icon: unread ? "receipt-read" : "receipt-unread",
    revision: receipt.revision,
  };
}
function terminalPairLabel(count) {
  return count === 2 ? "Show both terminals in a split" : "Choose terminals for a split";
}
function openCatalogTerminalPair(id, key, opener) {
  const thread = sessionById(id);
  if (!catalogTerminalState(thread)) return;
  const row = $(`session-entry-${id}`)?.querySelector(".session-row");
  workspaceTerminal.chooseSessionPair(id, key, {
    opener, ownerTitle: threadTitle(thread),
    returnFocus: captureTerminalCatalogFocus(opener) ?? captureTerminalCatalogFocus(row),
  });
}
function actionsFor(id) {
  const thread = sessionById(id);
  if (!thread) return [];
  const copy = { key: "copy", label: "Copy ID", icon: "copy-id" };
  const links = [copyLinkAction];
  const listed =
    catalogOwner === state.catalogAccount && state.threads.includes(thread);
  const terminalOutput = listed && catalogTerminalState(thread) && workspaceTerminal.canReadSessionOutput(id)
    ? [{ key: "terminal-output", label: "Read terminal output", icon: "wrap-lines", dialog: "terminal-output-dialog",
         revision: { account: state.catalogAccount } }]
    : [];
  const shellCount = listed && catalogTerminalState(thread) ? workspaceTerminal.sessionTerminalCount(id) : 0;
  if (shellCount > 1) {
    terminalOutput.push({ key: "browse-terminals", label: "Browse session terminals", icon: "terminal",
      revision: { account: state.catalogAccount } });
    terminalOutput.push({ key: "pair-session-terminals", label: terminalPairLabel(shellCount), icon: "terminal",
      dialog: shellCount > 2 ? "terminal-pair-dialog" : undefined,
      revision: { account: state.catalogAccount, pair: workspaceTerminal.sessionPairKey(id) } });
  }
  const singleTerminal = listed && catalogTerminalState(thread) && workspaceTerminal.singleTerminalNumber(id);
  if (singleTerminal) terminalOutput.push({ key: "rename-terminal", label: "Rename terminal", icon: "edit-name",
    dialog: "terminal-name-dialog", revision: { account: state.catalogAccount, number: singleTerminal } });
  const bellId = terminalOutput.length && workspaceTerminal.sessionBell(id);
  if (bellId) terminalOutput.unshift({
    key: "terminal-bell-output", label: "Read ringing terminal output", icon: "wrap-lines", dialog: "terminal-output-dialog",
    revision: { account: state.catalogAccount, bellId },
  });
  const folderNumber = terminalOutput.length && workspaceTerminal.sessionFolderNumber(id);
  if (folderNumber) terminalOutput.push({
    key: "terminal-folders", label: "Terminal folders", icon: "folder", dialog: "terminal-folders-dialog",
    revision: { account: state.catalogAccount, number: folderNumber },
  });
  if (canPreviewCatalogSession(id))
    links.unshift({ key: "preview", label: "Preview session", icon: "thought" });
  if (canReviewDecision(thread))
    links.unshift({ key: "review-decision", label: "Review decision", icon: "thought" });
  if (listed && sessionIdPattern.test(id)) links.unshift(openTabAction);
  if (listed && thread.cwd)
    links.push({
      key: "copy-directory",
      label: "Copy working directory",
      icon: "folder",
    });
  const branch = listed && !thread.archived && !thread.ephemeral && recordedGitBranch(thread.gitInfo);
  if (branch) {
    links.push({ key: "copy-branch", label: "Copy Git branch", icon: "copy-id" });
    links.push({ key: "find-branch", label: "Find sessions on this branch", icon: "search", dialog: "navigator",
      revision: { account: state.catalogAccount, branch } });
  }
  const directory =
    thread.cwd && thread.cwd !== catalogDirectory
      ? [
          {
            key: "filter-directory",
            label: "Filter to this directory",
            icon: "folder",
          },
        ]
      : [];
  if (state.connection !== "connected")
    return [...terminalOutput, ...directory, ...links, copy];
  const failedTurnId = listed && reviewableFailureId(thread);
  if (failedTurnId) {
    links.unshift({
      key: "review-failed-turn",
      label: failedTurnId === thread.latestTurn?.id ? "Review failed turn…" : "Review last confirmed failure…",
      icon: "search",
      dialog: "dialog",
      revision: { account: state.catalogAccount, turnId: failedTurnId },
    });
  }
  const parent = listed && client.catalogAgentParent(id);
  const listedTerminal = listed && !accountResetting && !thread.archived && client.hasCatalogMembership(id);
  return [
    ...(canEditDraft(id)
      ? [{ key: "edit-draft", label: "Edit draft", icon: "edit-name" }]
      : []),
    ...(thread.readState?.firstUnread
      ? [
          {
            key: "first-unread",
            label: "Open at first unread",
            icon: "arrow-down",
          },
        ]
      : []),
    ...(thread.readState ? [catalogReadAction(thread.readState)] : []),
    ...(parent ? [{
      key: "agent-parent", label: "Open parent session", icon: "arrow-up",
      revision: { parent, visit: client.sessionVisit(state.selectedId) },
    }] : []),
    ...(listed && client.canFindChildAgents(id)
      ? [{ key: "child-agents", label: "Find child agents", icon: "search" }]
      : []),
    ...(client.pinTarget(id) === "unavailable" ? [] : [{ key: "pin", label: pinLabel(thread), icon: "pin" }]),
    ...(listed && thread.isPinned ? pinMoveActions(id) : []),
    { key: "rename", label: "Rename", icon: "edit-name" },
    ...directory,
    ...(thread.projectId
      ? [
          {
            key: "browse-project",
            label: "Browse project sessions",
            icon: "search",
          },
        ]
      : []),
    ...(thread.cwd
      ? [{ key: "create", label: "New session here…", icon: "folder" }]
      : []),
    ...(listedTerminal && workspaceTerminal.hasSessionTerminal(id)
      ? [{ key: "session-terminal", label: "Show session terminal", icon: "terminal",
           revision: { account: state.catalogAccount } }]
      : []),
    ...terminalOutput,
    ...(listedTerminal && terminalDirectoryId(thread)
      ? [{ key: "terminal-here", label: "New terminal here", icon: "terminal",
           revision: { account: state.catalogAccount, cwd: thread.cwd } }]
      : []),
    ...links,
    copy,
    { key: "archive", label: "Archive", icon: "archive-box" },
  ];
}
const pendingPins = new Set();
const colorOptions = {
  current(ids) {
    const colors = state?.preferences?.sessionColors ?? {};
    const first = colors[ids[0]] ?? "none";
    return ids.every((id) => (colors[id] ?? "none") === first)
      ? first
      : "mixed";
  },
  apply(ids, color) {
    const missing = new Set(ids);
    if (state?.thread) missing.delete(state.thread.id);
    for (const thread of state?.threads ?? []) {
      if (!missing.size) break;
      missing.delete(thread.id);
    }
    if (state?.connection !== "connected" || !ids.length || missing.size)
      throw new Error("The selected sessions are no longer available.");
    return client.updatePreferences({
      sessionColors: Object.fromEntries(ids.map((id) => [id, color])),
    });
  },
};
let feedbackTimer;
function rowFeedback(text) {
  const notice = $("row-feedback");
  const host =
    document.activeElement?.closest("dialog[open]") ||
    document.querySelector("#file-preview[open], #diff-panel[open]") ||
    document.body;
  host.append(notice);
  notice.textContent = text;
  notice.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    notice.hidden = true;
  }, 2200);
}
let displayedArchive;
function renderArchiveNotice() {
  displayedArchive = client.recentArchive;
  const notice = $("archive-notice");
  if (!displayedArchive) {
    if (!notice.hidden) {
      notice.hidden = true;
      $("archive-notice-text").textContent = "";
    }
    return;
  }
  if (notice.hidden) notice.hidden = false;
  const { ids, restoring, error } = displayedArchive;
  const count = `${ids.size} session${ids.size === 1 ? "" : "s"}`;
  const text = restoring
    ? "Restoring sessions…"
    : error
      ? `${count} still archived. ${error}`
      : `Archived ${count}`;
  if ($("archive-notice-text").textContent !== text)
    $("archive-notice-text").textContent = text;
  const undo = $("undo-archive");
  if (undo.getAttribute("aria-disabled") !== String(restoring)) {
    undo.setAttribute("aria-disabled", String(restoring));
    $("dismiss-archive").disabled = restoring;
  }
}
async function undoCatalogArchive(archive, control) {
  if (!archive || client.recentArchive !== archive || archive.restoring) return;
  const connection = batchConnection;
  const [first] = archive.ids.keys();
  const follow = document.activeElement === control;
  const restored = await client.undoArchive(archive);
  if (
    restored == null ||
    connection !== batchConnection ||
    (client.recentArchive && client.recentArchive !== archive)
  )
    return;
  renderArchiveNotice();
  if (archive.ids.size) return;
  rowFeedback(
    restored
      ? `Restored ${restored} session${restored === 1 ? "" : "s"}`
      : "These sessions are no longer archived.",
  );
  if (
    follow &&
    (document.activeElement === control ||
      document.activeElement === document.body)
  )
    (
      $(`session-entry-${first}`)?.querySelector(".session-row") ??
      $("catalog-title")
    ).focus({ preventScroll: true });
}
$("undo-archive").onclick = (event) =>
  void undoCatalogArchive(displayedArchive, event.currentTarget);
$("dismiss-archive").onclick = () => {
  if (!displayedArchive || displayedArchive !== client.recentArchive) return;
  if (document.activeElement === $("dismiss-archive"))
    $("catalog-title").focus({ preventScroll: true });
  client.dismissArchive(displayedArchive);
};
async function runRowAction(id, key, revision) {
  if (key === "mark-read" || key === "mark-unread") {
    const type = key === "mark-read" ? "read" : "unread";
    try {
      await client.markCatalogRead(id, type, revision);
      rowFeedback(`Session marked as ${type}`);
    } catch (error) {
      showError(error);
    }
    return;
  }
  const thread = sessionById(id);
  if (!thread || !actionsFor(id).some((a) => a.key === key)) return;
  if (key === "preview") return openCatalogPreview(id);
  if (key === "review-failed-turn") return reviewCatalogFailure(id, revision);
  if (key === "review-decision")
    return reviewCatalogDecision(id, null, $(`session-entry-${id}`)?.querySelector(".row-more"));
  if (key === "agent-parent") {
    if (!revision?.visit() || client.catalogAgentParent(id) !== revision.parent) return;
    return openSessionOrigin(id, "parent", revision.parent, true).catch(showError);
  }
  if (key === "child-agents") return findChildAgents(id);
  if (key === "terminal-output" || key === "terminal-bell-output" || key === "terminal-folders" || key === "rename-terminal") {
    if (revision?.account === state.catalogAccount) {
      const row = $(`session-entry-${id}`)?.querySelector(".session-row");
      const options = {
        ownerTitle: threadTitle(thread),
        returnFocus: captureTerminalCatalogFocus(document.activeElement) ?? captureTerminalCatalogFocus(row),
      };
      if (key === "rename-terminal") workspaceTerminal.renameSessionTerminal(id, { ...options, number: revision.number });
      else if (key === "terminal-folders") workspaceTerminal.showSessionFolders(id, revision.number, options);
      else workspaceTerminal.readSessionOutput(id, { ...options, bellId: revision.bellId });
    }
    return;
  }
  if (key === "pair-session-terminals") {
    if (revision?.account === state.catalogAccount) openCatalogTerminalPair(id, revision.pair, document.activeElement);
    return;
  }
  if (key === "browse-terminals") {
    if (revision?.account !== state.catalogAccount) return;
    browsedTerminalOwners.set(id, filter);
    catalogOptions = null;
    renderCatalog();
    const entry = $(`session-entry-${id}`);
    (entry?.querySelector(".session-terminals-toggle") ?? entry?.querySelector(".terminal-match-show"))?.focus();
    return;
  }
  if (key === "session-terminal") {
    if (revision?.account === state.catalogAccount) workspaceTerminal.show(document.activeElement, { existingFor: id });
    return;
  }
  if (key === "terminal-here") {
    if (revision?.account === state.catalogAccount && revision.cwd === thread.cwd) {
      workspaceTerminal.show(document.activeElement, { threadId: id });
    }
    return;
  }
  if (key === "open-tab") {
    const url = sessionUrl(id);
    url.searchParams.set("view", "session");
    return openPrivateTab(url);
  }
  if (key === "filter-directory") {
    client.narrowCatalogSearch(thread.cwd, catalogQueryText().trim());
    return selectDirectory(thread.cwd);
  }
  if (key === "browse-project") return showProjectSessions(thread.projectId);
  if (key === "find-branch") {
    if (revision?.branch && revision.account === state.catalogAccount && revision.branch === recordedGitBranch(thread.gitInfo))
      showBranchSessions(revision.branch);
    return;
  }
  if (key === "edit-draft") return editDraft(id);
  if (key === "first-unread") return openFirstUnread(id, thread.readState);
  try {
    if (key === "pin") {
      if (pendingPins.has(id) || movingPins?.includes(id)) return;
      pendingPins.add(id);
      try {
        await client.setPinned(!thread.isPinned, id);
      } finally {
        pendingPins.delete(id);
      }
    } else if (key === "pin-before") {
      choosePinDestination(id);
    } else if (["pin-up", "pin-down", "pin-top", "pin-bottom"].includes(key)) {
      const endpoint = key === "pin-top" || key === "pin-bottom";
      const up = key === "pin-up" || key === "pin-top";
      const selector = endpoint
        ? [".row-pin", ".row-more", ".session-row"].find((s) =>
            document.activeElement.matches(s),
          )
        : ".row-pin";
      const control = () =>
        selector && $(`session-entry-${id}`)?.querySelector(selector);
      const navigation = catalogNavigation;
      const follow = document.activeElement === control();
      const moved = await movePin(
        id,
        endpoint ? null : neighboringPin(id, up ? -1 : 1),
        endpoint ? (up ? "top" : "bottom") : up ? "before" : "after",
      );
      if (follow && moved)
        revealCatalogFocus(control, { navigation, center: endpoint });
    } else if (key === "copy-link") {
      await copySessionLink(id);
    } else if (key === "copy-branch") {
      const branch = recordedGitBranch(thread.gitInfo);
      const current = () => {
        const row = state.threads.find((item) => item.id === id);
        return (
          !draftScope.pending && !accountResetting &&
          catalogOwner === state.catalogAccount && $("row-menu").hidden &&
          sessionSelection.count === 1 && sessionSelection.selectedIds[0] === id &&
          row && !row.archived && !row.ephemeral &&
          recordedGitBranch(row.gitInfo) === branch &&
          $(`session-entry-${id}`)?.getClientRects().length > 0
        );
      };
      if (current())
        await copyText(
          branch, "Git branch copied", "Copy this Git branch", false, current,
        );
    } else if (key === "copy-directory") {
      const cwd = thread.cwd;
      await copyText(
        cwd,
        "Working directory copied",
        "Copy this working directory",
        false,
        () =>
          $("row-menu").hidden &&
          sessionById(id)?.cwd === cwd &&
          $(`session-entry-${id}`)?.getClientRects().length > 0,
      );
    } else if (key === "copy") {
      try {
        await navigator.clipboard.writeText(id);
        rowFeedback("Session ID copied");
      } catch {
        showFacts("Copy session ID", [["Session ID", id]]);
      }
    } else {
      editDialog(key, thread);
    }
  } catch (error) {
    showError(error);
  }
}
function batchNames(ids) {
  const names = new Map(state.threads.map((row) => [row.id, threadTitle(row)]));
  return new Map(ids.map((id) => [id, names.get(id) ?? id]));
}
function archiveSelection(ids) {
  const names = batchNames(ids);
  const connection = batchConnection;
  const body = el("div");
  body.append(
    el(
      "p",
      "",
      "These sessions and any sessions they spawned will leave the session list. Restoring a session also restores previously archived sessions it spawned.",
    ),
  );
  const list = el("ul", "batch-sessions");
  for (const title of names.values()) list.append(el("li", "", title));
  body.append(list);
  const close = () => $("dialog").close();
  const cancel = button("Cancel", "secondary", close);
  const submit = el("button", "secondary danger", "Archive");
  submit.type = "submit";
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    if (submit.disabled || connection !== batchConnection) return;
    close();
    void runBatch(ids, "archive", names);
  };
  dialog(
    `Archive ${ids.length} sessions?`,
    body,
    [cancel, submit],
    state.catalogAccount,
  );
  cancel.focus();
}
let batchPending = false;
let batchConnection = 0;
let selectionOwner, reconnectSelectionOwner, reloadedSelection;
let disconnectedCatalogRows;
const eligibleReloadSelection = (ids, mode) =>
  ids.length > 1 || (mode && ids.length === 1);
function catalogSelectionRoute() {
  if (sessionWindow || location.pathname !== "/" || location.hash) return;
  const params = new URLSearchParams(location.search);
  for (const [name, value] of params) {
    if (name === "open" && value === "1") continue;
    if (
      (name !== "thread" && name !== "side") ||
      !sessionIdPattern.test(value) ||
      params.getAll(name).length !== 1
    )
      return;
  }
  const thread = params.get("thread"),
    side = params.get("side");
  if (side && !thread) return;
  return side ? `${thread}/${side}` : (thread ?? "catalog");
}
function bookmarkSelection() {
  if (!reloadedSelection && !sessionSelection.count) return;
  const entry = window.navigation?.currentEntry?.id;
  if (!entry || !$("catalog").clientHeight) return;
  const route = catalogSelectionRoute(),
    scope = catalogReturnScope();
  if (!route || !scope) return;
  // A second reload can arrive while the new document is still checking the owner.
  if (reloadedSelection?.scope === scope && reloadedSelection.route === route)
    return { ...reloadedSelection, entry };
  if (!sessionSelection.count) return;
  const pending = reconnectSelectionOwner;
  const owner = pending ? pending.owner : selectionOwner;
  if (!owner) return;
  const ids = sessionSelection.selectedIds.filter(
    (id) => !pending || pending.ids.has(id),
  );
  if (eligibleReloadSelection(ids, sessionSelection.mode))
    return { entry, route, owner, ids, mode: sessionSelection.mode, scope };
}
function restoreCheckedSessions() {
  const saved = reloadedSelection;
  if (!saved) return;
  if (
    saved.route !== catalogSelectionRoute() ||
    saved.scope !== catalogReturnScope() ||
    state.catalogStatus === "error" ||
    client.catalogFilterStatus === "retry" ||
    ["retry", "unsupported"].includes(client.catalogSearch?.status)
  ) {
    reloadedSelection = null;
    return;
  }
  if (
    state.connection !== "connected" ||
    state.catalogStatus !== "ready" ||
    selectionOwner !== saved.owner ||
    reloadCatalogPosition ||
    (pendingCatalogReturn?.scrollOnly && !pendingCatalogReturn.focusedId) ||
    client.catalogFilterStatus === "loading" ||
    client.catalogSearch?.status === "loading"
  )
    return;
  reloadedSelection = null;
  if ($("catalog").clientHeight)
    sessionSelection.restore(saved.ids, saved.mode);
}
function waitingForSelectionOwner() {
  return state?.connection === "connected" &&
    (reconnectSelectionOwner !== undefined || state.catalogStatus !== "ready");
}
function pendingMenuOwner(id) {
  const check = reconnectSelectionOwner;
  if (!check?.owner || !waitingForSelectionOwner() || batchPending ||
      draftScope.pending || accountResetting || catalogOwner !== state.catalogAccount)
    return;
  const ids = sessionSelection.selectedIds;
  if (ids.includes(id) && ids.every((key) => check.ids.has(key)) &&
      (state.catalogStatus === "loading" || ids.every(client.hasCatalogMembership)))
    return check;
}
function syncSelectionActions(count) {
  syncRowShortcuts();
  const trigger = $("selection-actions");
  const checking = waitingForSelectionOwner();
  trigger.disabled = !count;
  trigger.title = checking ? "Checking the account for selected sessions" : "";
  if (batchPending || (checking && !pendingMenuOwner(sessionSelection.selectedIds[0])))
    trigger.setAttribute("aria-disabled", "true");
  else trigger.removeAttribute("aria-disabled");
}
async function runBatch(ids, action, names, options = {}) {
  const { destination, destinationName, receipts } = options;
  if (batchPending || waitingForSelectionOwner()) return;
  const account = state.catalogAccount;
  const connection = batchConnection;
  batchPending = true;
  syncSelectionActions(sessionSelection.count);
  try {
    const result = await client.runSessionBatch(
      ids,
      action,
      destination,
      receipts,
      options.previousArchive,
    );
    if (account !== state.catalogAccount || connection !== batchConnection) return;
    const done = result.succeeded.length;
    const count = `${done} session${done === 1 ? "" : "s"}`;
    const outcome = {
      "mark-read": `Marked ${count} as read`,
      "mark-unread": `Marked ${count} as unread`,
      "pin": `Pinned ${count}`,
      "unpin": `Unpinned ${count}`,
      "archive": `Archived ${count}`,
      "tmux": `Opened ${count} in tmux ${destinationName}`,
    }[action];
    const summary = `${outcome}${result.skipped.length ? ` · ${result.skipped.length} skipped` : ""}${result.failed.length ? ` · ${result.failed.length} failed` : ""}`;
    const archive = action === "archive" && client.recentArchive;
    if (!result.failed.length) {
      if (!archive || result.skipped.length) rowFeedback(summary);
      return;
    }
    const body = el("div");
    body.append(el("p", "", summary));
    const list = el("ul", "batch-sessions");
    for (const { id, message } of result.failed)
      list.append(el("li", "", `${names.get(id) ?? id} — ${message}`));
    body.append(list);
    const close = () => $("dialog").close();
    const retryIds = result.failed
      .filter((f) => f.retryable !== false)
      .map((f) => f.id);
    const retry = button("Retry failed", "primary", () => {
      close();
      if (connection === batchConnection)
        void runBatch(retryIds, action, names, {
          ...options,
          previousArchive: archive,
        });
    });
    const undo = button("Undo archive", "secondary", () => {
      if (!archive || archive !== client.recentArchive) return;
      close();
      void undoCatalogArchive(archive, undo);
    });
    function showFailures() {
      if (account !== state.catalogAccount || connection !== batchConnection) return;
      const open = document.querySelector("dialog[open]");
      if (open) {
        open.addEventListener("close", showFailures, { once: true });
        return;
      }
      $("dialog-form").onsubmit = (event) => event.preventDefault();
      dialog(
        "Some sessions could not be updated",
        body,
        [
          button("Close", "secondary", close),
          ...(archive ? [undo] : []),
          ...(retryIds.length ? [retry] : []),
        ],
        account,
      );
      if (archive) {
        refreshDialog = () => {
          undo.hidden = client.recentArchive !== archive;
        };
        refreshDialog();
      }
    }
    showFailures();
  } catch (error) {
    rowFeedback(error.message);
  } finally {
    batchPending = false;
    syncSelectionActions(sessionSelection.count);
    schedule();
  }
}
const previewPanel = $("catalog-preview");
const previewMark = $("catalog-preview-mark");
const previewUnread = $("catalog-preview-unread");
const previewOpen = $("catalog-preview-open");
const previewFailure = $("catalog-preview-review-failure");
const previewTab = $("catalog-preview-tab");
const previewCopy = $("catalog-preview-copy-link");
const previewLastActive = $("catalog-preview-last-active");
const previewDirectory = $("catalog-preview-directory");
const previewPathDetails = $("catalog-preview-path-details");
let catalogPreview, pressedPreviewReceipt, pressedPreviewAction;
const fitPreviewDirectory = watchDirectoryFit(previewDirectory, previewPathDetails);
function compactSessionDirectory(path) {
  const name = catalogDirectoryLabels().get(path);
  return rowDirectorySuffixes.get(path)?.display ?? directoryPathText(name || path, path);
}
function syncPreviewDirectory(id, path) {
  const changed = catalogPreview.directoryId !== id || previewDirectory.textContent !== path;
  if (changed) {
    const focused = previewPathDetails.contains(document.activeElement);
    catalogPreview.directoryId = id;
    previewPathDetails.open = false;
    previewDirectory.textContent = $("catalog-preview-path-full").textContent = path;
    previewDirectory.setAttribute("aria-label", `Copy working directory ${path}`);
    previewDirectory.parentElement.hidden = !path;
    fitPreviewDirectory();
    if (focused) {
      const target = !path ? previewDirectory.closest(".catalog-preview-body")
        : previewPathDetails.hidden ? previewDirectory : previewPathDetails.querySelector("summary");
      target.focus({ preventScroll: true });
    }
  }
  const label = $("catalog-preview-path-label");
  const short = path && compactSessionDirectory(path);
  if (label.textContent !== short) label.textContent = short;
}
previewDirectory.onclick = $("catalog-preview-path-copy").onclick = () => {
  const view = currentCatalogPreview();
  if (!view) return;
  const id = view.id, path = previewDirectory.textContent;
  const current = () => catalogPreview === view && view.id === id && view.account === state.catalogAccount &&
    !draftScope.pending && !accountResetting && previewMember(id)?.cwd === path &&
    (previewPathDetails.hidden || previewPathDetails.open) && previewPanel.open &&
    previewPanel.dataset.checkout !== "same" && previewDirectory.textContent === path;
  if (path && current()) void copyText(path, "Working directory copied", "Copy this working directory", false, current);
};
function visiblePreviewEntry(id) {
  const entry = $(`session-entry-${id}`);
  return $("session-list").contains(entry) && !entry.closest("[hidden]") ? entry : null;
}
function previewMember(id) {
  return catalogOwner === state.catalogAccount && visiblePreviewEntry(id)
    ? client.catalogSessionById(id)
    : null;
}
const previewWorktree = $("catalog-preview-worktree");
function clearPreviewWorktree() {
  previewWorktree.hidden = true;
  previewWorktree.replaceChildren();
  previewWorktree.removeAttribute("title");
  delete previewPanel.dataset.checkout;
}
function syncPreviewBranch(thread, tree) {
  const branch = recordedGitBranch(thread.gitInfo);
  const field = $("catalog-preview-branch");
  const label = branch && tree && branch !== tree.branch ? "Recorded branch · " : "";
  if (field.textContent !== label + (branch ?? ""))
    field.replaceChildren(...(branch ? [label, recordedBranchBadge(branch)] : []));
  field.hidden = !branch || branch === tree?.branch;
}
function currentPreviewWorktree() {
  const read = catalogPreview?.checkout;
  return read?.current() && read.tree;
}
function syncPreviewWorktree(view, thread, refresh = false) {
  if (!thread || state.connection !== "connected") return;
  const { id, cwd } = thread;
  const version = [id, cwd, thread.updatedAt, thread.status?.type, client.catalogWorktreeRevision];
  const same = sameRowVersion(view.checkout?.version, version);
  if (same && (!refresh || view.checkout.loading)) return;
  const read = view.checkout = { version, loading: true, tree: same ? view.checkout.tree : null };
  if (!same) clearPreviewWorktree();
  read.current = () => {
    if (catalogPreview !== view || view.checkout !== read || view.id !== id || !previewPanel.open ||
        view.account !== state.catalogAccount || draftScope.pending || accountResetting || state.connection !== "connected") return false;
    const row = previewMember(id);
    return row && row.cwd === cwd;
  };
  requestAnimationFrame(async () => {
    let tree;
    try {
      if (!read.current() || document.hidden) return;
      tree = await client.catalogWorktree(id);
    } catch {
      // The recorded directory remains available when the host cannot verify a checkout.
    } finally {
      read.loading = false;
    }
    if (!read.current()) return;
    read.tree = tree;
    syncPreviewBranch(previewMember(id), tree);
    if (!tree) return clearPreviewWorktree();
    const sameDirectory = tree.path === cwd;
    const restoreFocus = sameDirectory && previewDirectory.parentElement.contains(document.activeElement);
    previewPanel.dataset.checkout = sameDirectory ? "same" : "different";
    const sharedLabel = tree.source === "command" ? "Command worktree (recorded directory)" : "Working directory and worktree";
    showWorktree(previewWorktree, tree, currentPreviewWorktree, sameDirectory ? sharedLabel : undefined);
    if (restoreFocus) previewWorktree.querySelector("button").focus({ preventScroll: true });
  });
}
function previewText(field, text, pattern = catalogMatch, end = text.length) {
  const cached = catalogPreview.textFields ??= new Map();
  const previous = cached.get(field);
  if (previous && previous.text === text && previous.pattern === pattern && previous.end === end) return;
  cached.set(field, { text, pattern, end });
  const hit = pattern?.exec(text);
  if (!hit) {
    const display = text.slice(0, end);
    if (field.childElementCount || field.textContent !== display) field.textContent = display;
    return;
  }
  // A search can match the cached fragment of a word omitted from the normal excerpt.
  const after = hit.index + hit[0].length;
  field.replaceChildren();
  appendSearchMatch(field, [text.slice(0, hit.index), hit[0], text.slice(after, Math.max(end, after))]);
}
function canPreviewCatalogSession(id) {
  return Boolean(
    catalogOwner === state.catalogAccount && client.catalogSessionById(id),
  );
}

function observeCatalogMessage(owner, turn, item, streaming) {
  if (catalogPreview?.id !== owner) return;
  const role = item.type === "agentMessage" ? "reply" : "prompt";
  const target = $(`catalog-preview-${role}-read`).messageTarget;
  if (target?.turn !== turn || target.item !== item.id ||
      (!target.loading && target.text === undefined)) return;
  // Only an explicitly opened message retains its complete body between list refreshes.
  target.text = fullCatalogMessageText(item, streaming);
}
for (const control of previewPanel.querySelectorAll(".preview-message-heading button")) {
  const role = control.dataset.role;
  let pressed;
  control.onpointerdown = () => { pressed = control.messageTarget; };
  control.onpointercancel = () => { pressed = null; };
  control.onblur = () => { if (pressed !== undefined) pressed = null; };
  control.onkeydown = (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.repeat || isCompositionKey(event)) event.preventDefault();
    else pressed = control.messageTarget;
  };
  control.onclick = async (event) => {
    const view = currentCatalogPreview();
    const target = pressed === undefined && !event.detail ? control.messageTarget : pressed;
    pressed = undefined;
    const row = view && previewMember(view.id);
    const page = row && client.catalogMessagePage(row, role);
    if (!target || control.hidden || !page || target !== control.messageTarget ||
        target.view !== view || target.owner !== row.id ||
        target.turn !== page.turn || target.item !== page.id ||
        target.revision !== page.revision || (role === "reason" && target.excerpt !== page.excerpt)) return;
    if (target.loading) return;
    target.error = "";
    if (target.text !== undefined) {
      delete target.text;
      return syncCatalogPreview();
    }
    target.loading = true;
    syncCatalogPreview();
    try {
      const text = await client.readCatalogMessage(row.id, role, page, () =>
        catalogPreview === view && control.messageTarget === target && view.id === row.id,
      );
      target.text ??= text;
    } catch (error) {
      if (target.text === undefined) target.error = error.message;
    } finally {
      target.loading = false;
      if (catalogPreview === view && control.messageTarget === target) syncCatalogPreview();
    }
  };
}
function openCatalogPreview(id, selection) {
  if (draftScope.pending || accountResetting || !previewMember(id)) return;
  // Keep the browsing order fixed while the background list receives live updates.
  const ids = selection || Array.from(
    $("session-list").querySelectorAll(
      ".session-entry:not([hidden]) .session-row[data-thread-id]",
    ),
    (row) => row.dataset.threadId,
  );
  const trigger = document.activeElement;
  catalogPreview = {
    id, ids, trigger, origin: id, account: state.catalogAccount, selected: Boolean(selection),
  };
  previewPanel.toggleAttribute("data-paging", ids.length > 1);
  $("catalog-preview-heading").textContent = selection ? "Selected sessions" : "Session preview";
  syncCatalogPreview();
  if (!catalogPreview) return;
  previewPanel.querySelector(".catalog-preview-body").scrollTop = 0;
  previewPanel.showModal();
  fitPreviewDirectory();
  $("catalog-preview-close").focus({ preventScroll: true });
}
function previewEntries() {
  const view = catalogPreview;
  if (!view.selected && view.visibleIds) return view.visibleIds;
  const ids = view.ids.filter((id) => {
    const entry = visiblePreviewEntry(id);
    return (
      entry &&
      (!view.selected || (entry.hasAttribute("data-selected") && client.hasCatalogMembership(id)))
    );
  });
  if (!view.selected) view.visibleIds = ids;
  return ids;
}
function canReviewDecision(thread) {
  return thread && state.connection === "connected" && !draftScope.pending && !accountResetting &&
    catalogOwner === state.catalogAccount && thread.canAcceptDirectInput !== false &&
    client.hasCatalogMembership(thread.id) && ["input", "approval"].includes(catalogStatus(thread)[0]);
}
function pendingCatalogDecision(thread, question) {
  return canReviewDecision(thread) && (!question || client.catalogPendingQuestionKeys(thread).some(
    item => item.id === question.id && item.turn === question.turn && item.title === question.title
  ));
}
function reviewCatalogDecision(id, question, trigger) {
  const thread = previewMember(id);
  if (pendingCatalogDecision(thread, question)) showDecisionInbox(false, "", thread, question, trigger);
}
function syncPreviewQuestions(thread) {
  const titles = thread ? [...pendingSessionQuestions(thread, state)] : [];
  const refs = thread && canReviewDecision(thread) ? client.catalogPendingQuestionKeys(thread) : [];
  const same = titles.length === refs.length && titles.every((title, i) => title === refs[i].title);
  const view = catalogPreview;
  const version = JSON.stringify([thread?.id, titles, same ? refs.map(q => [q.turn, q.id]) : []]);
  if (view.questionVersion !== version) {
    view.questionVersion = version;
    const list = $("catalog-preview-questions").querySelector("ul");
    list.replaceChildren(...titles.map((title, i) => {
      const li = el("li"), text = el("bdi", "", title);
      const question = same && refs[i] && titles.indexOf(title) === titles.lastIndexOf(title) && refs[i];
      if (question) {
        const action = button("", "preview-question-review", () => {
          if (catalogPreview === view && view.id === thread.id && action.isConnected)
            reviewCatalogDecision(thread.id, question, action);
        });
        action.setAttribute("aria-label", "Review " + title);
        action.append(text);
        li.append(action);
      } else li.append(text);
      return li;
    }));
  }
  $("catalog-preview-questions").hidden = !titles.length;
  const generic = $("catalog-preview-review");
  generic.hidden = !thread || !canReviewDecision(thread) ||
    (same && refs.length > 0 && new Set(titles).size === titles.length);
  generic.onclick = generic.hidden ? null : () => {
    if (catalogPreview === view && view.id === thread.id) reviewCatalogDecision(thread.id, null, generic);
  };
}
function syncPreviewDraft(id) {
  const match = id ? catalogMatch : null;
  const inDrafts = filter === "drafts";
  const draft = id && (inDrafts || drafts.has(id)) ? readDraft(id) : "";
  const attachments = id ? attachmentDrafts.names(id) : [];
  const text = inDrafts || match?.test(draft) ? draft : "";
  const names = inDrafts ? attachments : attachments.filter((name) => match?.test(name));
  const paragraph = $("catalog-preview-draft-text");
  previewText(paragraph, text, match);
  paragraph.hidden = !text;
  const files = $("catalog-preview-draft-files");
  if (catalogPreview.draftFileMatch !== match || !sameRowVersion(catalogPreview.draftFiles, names)) {
    files.replaceChildren(...names.map((name) => {
      const item = el("li");
      const label = el("bdi");
      markCatalogMatch(label, name, match);
      item.append(label);
      return item;
    }));
    catalogPreview.draftFiles = names;
    catalogPreview.draftFileMatch = match;
  }
  $("catalog-preview-draft-attachments").hidden = !names.length;
  const section = $("catalog-preview-draft");
  const hidden = !text && !names.length;
  if (section.hidden !== hidden) section.hidden = hidden;
}
function syncCatalogPreview(calendarChanged = false) {
  const view = catalogPreview;
  if (!view) return;
  if (draftScope.pending || accountResetting || view.account !== state.catalogAccount)
    return closeCatalogPreview(false);
  const ids = previewEntries();
  if (!ids.includes(view.id)) {
    const mark = view.pendingMark;
    const receipt = client.catalogSessionById(view.id)?.readState;
    if (filter !== "unread" || mark?.type !== "read" || !receipt || receipt.firstUnread)
      return closeCatalogPreview();
    // A read notification may remove the row before its matching write reply arrives.
    if (!mark.confirmed) return;
    if (receipt.revision !== mark.confirmed.revision || !ids.length) return closeCatalogPreview();
    const remaining = new Set(ids);
    const after = view.ids.slice(view.ids.indexOf(view.id) + 1);
    view.id = after.find((id) => remaining.has(id)) ?? ids.at(-1);
    previewPanel.querySelector(".catalog-preview-body").scrollTop = 0;
  }
  const { id } = view;
  const thread = previewMember(id);
  if (!thread) return closeCatalogPreview();
  client.setFocusedPreview(id);
  syncPreviewWorktree(view, thread);
  const lastActive = recency(thread);
  if (view.lastActive !== lastActive || calendarChanged) {
    view.lastActive = lastActive;
    setTime(previewLastActive.querySelector("time"), lastActive);
    previewLastActive.hidden = lastActive === null;
  }
  showSessionColor($("catalog-preview-color"), state.preferences?.sessionColors?.[id]);
  syncPreviewQuestions(thread);
  syncPreviewDraft(filter === "drafts" || catalogMatch ? id : null);
  const edit = filter === "drafts" && canEditDraft(id);
  if (view.primary?.id !== id || view.primary.edit !== edit) {
    view.primary = { id, edit };
    const canLink = sessionIdPattern.test(id);
    if (((edit || !canLink) && document.activeElement === previewTab) ||
        (!canLink && document.activeElement === previewCopy))
      previewOpen.focus({ preventScroll: true });
    previewOpen.textContent = edit ? "Edit draft" : "Open session";
    previewCopy.hidden = !canLink;
    previewTab.hidden = edit || !canLink;
  }
  const index = ids.indexOf(id);
  const runtime = catalogStatus(thread);
  const host = $("catalog-preview-badge");
  const badge = pill(thread, host.firstElementChild, runtime);
  if (!host.firstElementChild?.isEqualNode(badge)) host.replaceChildren(badge);
  syncPreviewBranch(thread, view.checkout?.tree);
  const turnId = reviewableFailureId(thread);
  if (turnId !== view.failure?.turnId || id !== view.failure?.id)
    view.failure = turnId ? { id, turnId, account: view.account } : null;
  if (!turnId && document.activeElement === previewFailure)
    previewOpen.focus({ preventScroll: true });
  previewFailure.hidden = !turnId;
  const failed = hasFailedLastTurn(thread, runtime[0]);
  $("catalog-preview-failed").hidden = !failed || runtime[0] === "error";
  const reason = catalogFailureReason(thread, runtime[0]);
  const failure = $("catalog-preview-failure");
  const previousReason = runtime[0] === "error" && thread.lastConfirmedFailure?.errorMessage;
  const heading = !reason && previousReason ? "Last confirmed failure" : "Failure reason";
  const failureHeading = $("catalog-preview-failure-heading");
  if (failureHeading.textContent !== heading) failureHeading.textContent = heading;
  const receipt = state.connection === "connected" && client.canVerifyCatalogIds && thread.readState;
  previewMark.hidden = !receipt;
  for (const control of [previewMark, previewUnread])
    control.setAttribute("aria-disabled", String(view.pendingMark?.id === id && !view.pendingMark.confirmed));
  if (!receipt) previewMark.receipt = null;
  else if (previewMark.receipt?.id !== id || previewMark.receipt.revision !== receipt.revision) {
    previewMark.receipt = {
      id, revision: receipt.revision, type: receipt.firstUnread ? "read" : "unread",
    };
    previewMark.textContent = catalogReadAction(receipt).label;
  }
  const showUnread = Boolean(receipt?.firstUnread);
  if (!showUnread && document.activeElement === previewUnread)
    (previewMark.hidden ? previewOpen : previewMark).focus({ preventScroll: true });
  previewUnread.hidden = !showUnread;
  const attachment = thread.latestPromptAttachment;
  const prompt = attachment || thread.latestPrompt;
  $("catalog-preview-prompt").classList.toggle(
    "prompt-attachment-caption",
    Boolean(attachment),
  );
  const reply = thread.lastMessage;
  const available = prompt !== undefined || reply !== undefined;
  const errors = [];
  for (const [role, text, end] of [
    ["reason", reason || previousReason],
    ["prompt", prompt, thread.promptExcerptEnd],
    ["reply", reply, thread.replyExcerptEnd],
  ]) {
    const field = $(`catalog-preview-${role}`);
    const control = $(`catalog-preview-${role}-read`);
    const page = (role === "reason" ? text : end !== undefined) && client.catalogMessagePage(thread, role);
    let target = control.messageTarget;
    if (!page || target?.view !== view || target.owner !== id ||
        target.turn !== page.turn || target.item !== page.id ||
        target.excerpt !== text || target.revision !== page.revision)
      target = control.messageTarget = page && {
        view, owner: id, turn: page.turn, item: page.id, excerpt: text, revision: page.revision,
      };
    const expanded = target?.text !== undefined;
    if (!target && document.activeElement === control)
      previewPanel.querySelector(".catalog-preview-body").focus({ preventScroll: true });
    control.hidden = !target;
    if (control.ariaExpanded !== String(expanded)) control.ariaExpanded = String(expanded);
    if (control.ariaDisabled !== String(Boolean(target?.loading))) control.ariaDisabled = String(Boolean(target?.loading));
    const label = target?.loading ? `Loading ${role}…` : expanded ? `Show ${role} excerpt` : `Read full ${role}`;
    if (control.textContent !== label) control.textContent = label;
    if (target?.error) errors.push(target.error);
    if (expanded) previewText(field, target.text, catalogMatch);
    else if (text) previewText(field, text, catalogMatch, role === "prompt" && attachment ? undefined : end);
    else if (role === "reason") previewText(field, "", null);
    else previewText(field, `No ${role} text in the latest turn.`, null);
    if (role === "reason") failure.hidden = !text;
    else {
      field.closest("section").hidden = !available;
      $(`catalog-preview-${role}-ending`).hidden = expanded || end === undefined;
    }
  }
  syncPreviewDirectory(id, thread.cwd || "");
  previewText($("catalog-preview-title"), threadTitle(thread));
  const notice = [available ? "" : "No excerpt is available in the session list yet.", view.receiptError, ...errors].filter(Boolean).join(" ");
  const statusField = $("catalog-preview-status");
  if (statusField.textContent !== notice) statusField.textContent = notice;
  statusField.hidden = !notice;
  const position = `${index + 1} of ${ids.length}`;
  const counter = $("catalog-preview-position");
  if (counter.textContent !== position) counter.textContent = position;
  for (const [button, atEnd] of [
    [$("catalog-preview-prev"), index <= 0],
    [$("catalog-preview-next"), index >= ids.length - 1],
  ]) {
    button.setAttribute("aria-disabled", String(atEnd));
    button.tabIndex = atEnd ? -1 : 0;
  }
}
function closeCatalogPreview(restore = true) {
  if (!catalogPreview) return;
  const { id, ids, trigger, origin, account, selected } = catalogPreview;
  syncPreviewQuestions(null);
  syncPreviewDraft(null);
  catalogPreview = null;
  clearPreviewWorktree();
  previewDirectory.removeAttribute("aria-label");
  client.setFocusedPreview(null);
  for (const control of previewPanel.querySelectorAll(".preview-message-heading button")) {
    control.messageTarget = null;
    control.hidden = true;
  }
  showSessionColor($("catalog-preview-color"));
  $("catalog-preview-badge").replaceChildren();
  $("catalog-preview-failed").hidden = true;
  $("catalog-preview-failure").hidden = true;
  $("catalog-preview-failure").querySelector("p").textContent = "";
  previewLastActive.hidden = true;
  setTime(previewLastActive.querySelector("time"), null);
  previewMark.hidden = previewUnread.hidden = true;
  previewMark.receipt = null;
  if (previewPanel.open) previewPanel.close();
  for (const key of ["title", "directory", "path-label", "path-full", "branch", "prompt", "reply", "position", "status"])
    $(`catalog-preview-${key}`).textContent = "";
  if (!restore || account !== state.catalogAccount) return;
  const restoreFocus = () => {
    const focus =
      (selected || id === origin) && trigger.isConnected && trigger === document.activeElement
        ? trigger
        : catalogFocusTarget($("session-list"), ids, id);
    if (focus) {
      focus.focus({ preventScroll: true });
      const { left, top, width, height } = focus.getBoundingClientRect();
      if (!focus.contains(document.elementFromPoint(left + width / 2, top + height / 2)))
        focus.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };
  if (!state.selectedId && renderedThread) {
    const before = document.activeElement;
    requestAnimationFrame(() => {
      if (!state.selectedId && !catalogPreview && account === state.catalogAccount &&
          (document.activeElement === before || document.activeElement === document.body))
        restoreFocus();
    });
  } else restoreFocus();
}
function currentCatalogPreview() {
  if (frame && catalogPreview?.selected) {
    renderCatalog();
    syncCatalogPreview();
  }
  return catalogPreview;
}
function stepCatalogPreview(step) {
  if (!currentCatalogPreview() || catalogPreview.account !== state.catalogAccount) return;
  const ids = previewEntries();
  const id = ids[ids.indexOf(catalogPreview.id) + step];
  if (!id || !previewMember(id)) return;
  catalogPreview.id = id;
  catalogPreview.pendingMark = null;
  catalogPreview.receiptError = "";
  syncCatalogPreview();
  previewPanel.querySelector(".catalog-preview-body").scrollTop = 0;
  if (!previewPanel.contains(document.activeElement))
    $("catalog-preview-close").focus();
}
for (const control of [previewMark, previewUnread]) {
  const capture = () => { pressedPreviewReceipt = { control, receipt: previewMark.receipt }; };
  control.onpointerdown = capture;
  control.onpointercancel = () => { pressedPreviewReceipt = null; };
  control.onkeydown = (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    if (event.repeat) event.preventDefault();
    else capture();
  };
}
previewMark.onclick = previewUnread.onclick = async (event) => {
  const press = pressedPreviewReceipt;
  pressedPreviewReceipt = undefined;
  if (press === null || (press && press.control !== event.currentTarget) || (!press && event.detail)) return;
  const receipt = press ? press.receipt : previewMark.receipt;
  // Consecutive touch taps can carry the browser's double-click count.
  if (event.detail > 1 && event.pointerType !== "touch") return;
  if (frame && catalogPreview) {
    renderCatalog();
    syncCatalogPreview();
  }
  const view = catalogPreview;
  const thread = receipt && previewMember(receipt.id);
  if (!thread || !view || view.id !== receipt.id || view.pendingMark ||
      view.account !== state.catalogAccount || receipt !== previewMark.receipt) return;
  if (event.currentTarget === previewUnread) {
    if (!thread.readState?.firstUnread || thread.readState.revision !== receipt.revision) return;
    closeCatalogPreview(false);
    return openFirstUnread(receipt.id, thread.readState);
  }
  const mark = { ...receipt };
  view.pendingMark = mark;
  view.receiptError = "";
  syncCatalogPreview();
  let failure;
  try {
    mark.confirmed = await client.markCatalogRead(mark.id, mark.type, mark.revision);
  } catch (error) {
    failure = error;
  }
  if (catalogPreview !== view || view.pendingMark !== mark) return;
  if (failure) {
    view.pendingMark = null;
    const current = client.catalogSessionById(mark.id)?.readState;
    view.receiptError = current?.revision !== mark.revision
      ? "Read state changed. Check the current session."
      : failure.message;
  }
  renderCatalog();
  syncCatalogPreview();
  view.pendingMark = null;
};
activateOnEnterRelease(
  previewFailure,
  () => {
    const target = currentCatalogPreview()?.failure;
    if (!target || previewFailure.hidden || !previewPanel.open) return;
    closeCatalogPreview(false);
    void reviewCatalogFailure(target.id, target);
  },
  () => catalogPreview?.failure,
);
$("catalog-preview-close").onclick = () => closeCatalogPreview();
$("catalog-preview-prev").onclick = () => stepCatalogPreview(-1);
$("catalog-preview-next").onclick = () => stepCatalogPreview(1);
function activatePreviewSession(event) {
  const action = pressedPreviewAction === undefined && !event.detail
    ? catalogPreview?.primary : pressedPreviewAction;
  pressedPreviewAction = undefined;
  if (frame && catalogPreview) {
    renderCatalog();
    syncCatalogPreview();
  }
  if (!action || catalogPreview?.primary !== action || draftScope.pending || accountResetting ||
      catalogPreview.account !== state.catalogAccount || !previewMember(action.id) ||
      (catalogPreview.selected && !sessionSelection.selectedIds.includes(action.id)) ||
      action.edit !== (filter === "drafts" && canEditDraft(action.id))) return;
  if (event.currentTarget === previewCopy) {
    if (!previewCopy.hidden)
      void copySessionLink(action.id, null, () => currentCatalogPreview()?.primary === action);
    return;
  }
  const separate = event.currentTarget === previewTab || event.button === 1 ||
    (!action.edit && (event.ctrlKey || event.metaKey));
  if (separate) {
    if (!action.edit) void runRowAction(action.id, "open-tab");
    return;
  }
  closeCatalogPreview(false);
  if (action.edit) editDraft(action.id);
  else openThread(action.id);
}
for (const control of [previewOpen, previewTab, previewCopy]) {
  control.onpointerdown = () => { pressedPreviewAction = catalogPreview?.primary; };
  control.onpointercancel = () => { pressedPreviewAction = null; };
  control.onkeydown = (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.repeat) event.preventDefault();
    else {
      pressedPreviewAction = catalogPreview?.primary;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !pressedPreviewAction?.edit) {
        event.preventDefault();
        activatePreviewSession(event);
      }
    }
  };
  control.onclick = activatePreviewSession;
  if (control === previewCopy) continue;
  control.onauxclick = (event) => {
    if (event.button === 1) {
      event.preventDefault();
      activatePreviewSession(event);
    }
  };
}
previewPanel.oncancel = (event) => {
  event.preventDefault();
  closeCatalogPreview();
};
previewPanel.onkeydown = (event) => {
  if (
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    isCompositionKey(event) || !["ArrowLeft", "ArrowRight"].includes(event.key)
  ) return;
  event.preventDefault();
  stepCatalogPreview(event.key === "ArrowLeft" ? -1 : 1);
};
const listActions = { actionsFor, run: runRowAction, icon };
const selectionBar = $("session-selection-bar");
function selectionFallback() {
  const toggle = $("select-sessions");
  if (catalogControlInView(toggle)) return toggle;
  if (!selectionBar.hidden) return $("select-all-sessions");
  return (
    catalogScrollAnchor()?.row.querySelector(".session-row, .group-toggle") ||
    toggle
  );
}
new ResizeObserver(() => {
  $("session-list").style.setProperty(
    "--selection-bar-height",
    `${selectionBar.offsetHeight}px`,
  );
}).observe(selectionBar);
function canUseRowRenameShortcut(row) {
  return (
    row?.matches(".session-row[data-thread-id]:focus") &&
    !row.closest("[hidden], [inert], [data-swipe-stage]") &&
    state.connection === "connected" &&
    catalogOwner === state.catalogAccount &&
    !batchPending &&
    !waitingForSelectionOwner() &&
    !sessionSelection.mode &&
    sessionSelection.count < 2
  );
}
function syncRowShortcuts(row = document.activeElement) {
  if (!row?.matches(".session-row[data-thread-id]")) return;
  const keys = [];
  if (canUseRowRenameShortcut(row)) keys.push("F2");
  if (canPreviewCatalogSession(row.dataset.threadId)) keys.push("P");
  if (!row.closest("[hidden], [inert], [data-swipe-stage]")) {
    const entry = row.closest("li");
    const toggle = entry?.agentBranch?.firstElementChild;
    if (row.closest(".agent-children") || toggle?.getAttribute("aria-expanded") === "true") keys.push("ArrowLeft");
    if (toggle || entry?.catalogSideChats?.querySelector("button:enabled")) keys.push("ArrowRight");
  }
  if (keys.length) row.setAttribute("aria-keyshortcuts", keys.join(" "));
  else row.removeAttribute("aria-keyshortcuts");
}
const sessionSelection = installSessionSelection($("session-list"), {
  refreshGroup() { if (frame) renderCatalog(); },
  onChange(ids, mode) {
    rowMenu.dismissPending();
    reloadedSelection = null;
    const count = ids.length;
    if (count && (mode || count > 1)) checkFilterOwner(true);
    if (disconnectedCatalogRows) {
      for (const id of ids) {
        if (!client.catalogRow(id, disconnectedCatalogRows)) continue;
        reconnectSelectionOwner ??= { owner: selectionOwner, ids: new Set() };
        reconnectSelectionOwner.ids.add(id);
      }
    }
    if (reconnectSelectionOwner) {
      const current = new Set(ids);
      for (const id of reconnectSelectionOwner.ids)
        if (!current.has(id)) reconnectSelectionOwner.ids.delete(id);
    }
    const hide = !mode && count < 2;
    const focused = document.activeElement;
    const returnFocus =
      (hide && selectionBar.contains(focused)) ||
      (!count && focused === $("selection-actions"));
    selectionBar.hidden = hide;
    if (!hide) setText($("session-selection-count"), `${count} selected`);
    syncSelectionActions(count);
    const toggle = $("select-sessions");
    toggle.setAttribute("aria-pressed", String(mode));
    toggle.title = mode ? "Exit selection mode" : "Select sessions";
    toggle.setAttribute("aria-label", toggle.title);
    syncCatalogMatchCount();
    if (returnFocus) selectionFallback().focus({ preventScroll: true });
  },
});
$("select-sessions").onclick = () =>
  sessionSelection.setMode(!sessionSelection.mode);
$("select-all-sessions").onclick = () => sessionSelection.selectAll();
$("clear-session-selection").onclick = () => {
  sessionSelection.clear();
  selectionFallback().focus({ preventScroll: true });
};
const dismissSelectionMenu = installSelectionCopy({
  getFormat: () => state?.preferences?.copyFormat ?? "raw",
  feedback: rowFeedback,
  openFile,
  downloadFile,
  linkedFile,
});
function openLocalMenu(event) {
  if (event.defaultPrevented) return;
  const anchor = event.target.closest?.("a[data-local-path]");
  const target = linkedFile(anchor);
  if (!target) return;
  if (filePreview) return filePreview.openMenu(event, target, anchor);
  event.preventDefault();
  const interaction = new AbortController();
  const dismiss = () => interaction.abort();
  for (const name of ["pointerdown", "focusin", "keydown", "popstate"])
    window.addEventListener(name, dismiss, { capture: true, signal: interaction.signal });
  const account = state?.catalogAccount, session = state?.selectedId;
  const href = anchor.href, route = location.href;
  const visible = () => !interaction.signal.aborted && state?.catalogAccount === account &&
    state?.selectedId === session && location.href === route && anchor.isConnected &&
    anchor.href === href && anchor.dataset.localPath === target.path && anchor.getClientRects().length;
  loadFilePreview().then(panel => {
    if (visible()) panel.openMenu(event, target, anchor);
  }, error => {
    if (visible()) showError(error);
  }).finally(dismiss);
}
document.addEventListener("contextmenu", openLocalMenu);
document.addEventListener("keydown", (event) => {
  if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))
    openLocalMenu(event);
});
const syncSessionDivider = sessionWindow
  ? null
  : installSessionDivider({
      getState: () => state,
      save: (sessionListWidth) =>
        client.updatePreferences({ sessionListWidth }),
      onError: showError,
    });
const rowMenu = installRowMenu($("session-list"), {
  icon,
  rowOrder: (parent) => renderedLists.get(parent),
  clippedTitle(row) {
    const text = row.querySelector(".row-title > bdi");
    if (!text) return;
    const label = text.parentElement;
    const name = row.closest(".session-entry")?.catalogSearch?.fullTitle ??
      sessionById(row.dataset.threadId)?.name;
    if (
      name &&
      (text.textContent !== name ||
        label.scrollWidth > label.clientWidth ||
        text.scrollHeight > text.clientHeight)
    )
      return name;
  },
  colorOptions,
  selection: sessionSelection,
  pendingMenuOwner,
  selectionTrigger: $("selection-actions"),
  selectionFallback,
  captureSelection() {
    if (sessionSelection.count < 2) return null;
    const ids = new Set(sessionSelection.selectedIds);
    const reads = new Map(
      state.threads
        .filter((thread) => ids.has(thread.id))
        .map((thread) => [thread.id, thread.readState]),
    );
    return {
      reads,
      range: sessionSelection.rangeBetweenSelected(),
      terminalSessions: ids.size === 2 ? Array.from(ids, id => ({
        id, cwd: sessionById(id)?.cwd, existing: workspaceTerminal.hasSessionTerminal(id),
      })) : null,
      scope: catalogReturnScope(),
      account: state.catalogAccount,
    };
  },
  actionsFor(id, snapshot) {
    if (batchPending || waitingForSelectionOwner()) return [];
    if (sessionSelection.count < 2) return actionsFor(id);
    const range = snapshot?.range;
    const rangeActions = range?.length
      ? [{ key: "select-range", label: `Select range (${range.length} sessions)`, icon: "plan-list" }]
      : [];
    const reusable = selectedTerminalPair(snapshot, true);
    const reuseActions = reusable ? [{
      key: "reuse-split-terminals",
      label: reusable.every(slot => slot.reuse) ? "Show existing terminals" : "Open missing terminal in split",
      icon: "terminal",
    }] : [];
    if (state.connection !== "connected") return [...reuseActions, ...rangeActions, ...copySessionActions];
    const selected = new Set(sessionSelection.selectedIds);
    const threads = state.threads.filter((thread) => selected.has(thread.id));
    const observed = threads.map((t) => snapshot?.reads.get(t.id)).filter(Boolean);
    const unread = observed.find((r) => r.firstUnread);
    const read = observed.find((r) => !r.firstUnread);
    const pinActions = threads.filter(t => client.pinTarget(t.id) !== "unavailable");
    const deviceOnly = pinActions.every(t => client.pinTarget(t.id) === "device");
    return [
      ...[unread, read].filter(Boolean).map(catalogReadAction),
      ...(pinActions.some((t) => !t.isPinned)
        ? [{ key: "pin", label: deviceOnly ? "Pin on this device" : "Pin", icon: "pin" }]
        : []),
      ...(pinActions.some((t) => t.isPinned)
        ? [{ key: "unpin", label: deviceOnly ? "Unpin on this device" : "Unpin", icon: "pin" }]
        : []),
      ...(catalogOwner === state.catalogAccount && threads.some((thread) => client.hasCatalogMembership(thread.id))
        ? [{ key: "preview-selected", label: "Preview selected sessions", icon: "thought" }]
        : []),
      ...reuseActions,
      ...(selectedTerminalPair(snapshot)
        ? [{ key: "split-terminals", label: "Open split terminals", icon: "terminal" }]
        : []),
      ...rangeActions,
      ...copySessionActions,
      { key: "archive", label: "Archive", icon: "archive-box" },
    ];
  },
  run(id, key, revision, snapshot) {
    const ids = sessionSelection.selectedIds;
    if (!ids.includes(id) || waitingForSelectionOwner()) return;
    if (key === "select-range") {
      if (batchPending) return;
      if (frame) renderCatalog();
      if (
        !snapshot || snapshot.account !== state.catalogAccount ||
        snapshot.scope !== catalogReturnScope() || !sessionSelection.selectRange(snapshot.range)
      ) {
        rowFeedback("The session range changed. Open Actions to review it.");
      }
      return;
    }
    if (key === "preview-selected") {
      if (ids.length < 2 || batchPending) return;
      const available = ids.filter(client.hasCatalogMembership);
      return openCatalogPreview(available.includes(id) ? id : available[0], available);
    }
    if (key === "split-terminals" || key === "reuse-split-terminals") {
      if (batchPending) return;
      if (frame) renderCatalog();
      const pair = selectedTerminalPair(snapshot, key === "reuse-split-terminals");
      if (pair) workspaceTerminal.show(document.activeElement, { terminalPair: pair });
      else rowFeedback("The selected sessions changed. Open Actions again.");
      return;
    }
    if (snapshot && (key === "mark-read" || key === "mark-unread"))
      return runBatch(ids, key, batchNames(ids), { receipts: snapshot.reads });
    if (ids.length < 2) return runRowAction(id, key, revision);
    if (key === "copy-ids")
      return copyText(ids.join("\n"), `${ids.length} session IDs copied`, "Copy these session IDs", true);
    if (key === "copy-markdown-links") {
      if (catalogOwner !== state.catalogAccount) return;
      return copyText(
        selectedMarkdownLinks(ids),
        `${ids.length} session links copied as Markdown`,
        "Copy these Markdown links",
        true,
      );
    }
    if (key === "copy-link")
      return copyText(
        ids.map((id) => sessionUrl(id).href).join("\n"),
        `${ids.length} session links copied`,
        "Copy these session links",
        true,
      );
    if (key === "archive") archiveSelection(ids);
    else void runBatch(ids, key, batchNames(ids));
  },
  connected: () => state.connection === "connected",
  listTmux: () => client.listTmuxSessions(),
  async openTmux(threadId, sessionId, name) {
    const ids = sessionSelection.selectedIds;
    if (!ids.includes(threadId) || waitingForSelectionOwner()) return;
    if (ids.length > 1)
      return runBatch(ids, "tmux", batchNames(ids), {
        destination: sessionId,
        destinationName: name,
      });
    try {
      const { reused } = await client.openInTmux(threadId, sessionId);
      rowFeedback(
        reused
          ? `Switched to the existing window in tmux ${name}`
          : `Opened a new window in tmux ${name}`,
      );
    } catch (error) {
      showError(error);
    }
  },
});
const sideRowMenu = installRowMenu($("side-chat-list"), {
  menu: $("side-row-menu"),
  rowAttribute: "data-side-id",
  moreSelector: ".side-more",
  scrollRoot: $("side-chooser"),
  fallbackFocus: $("side-conversations"),
  icon,
  actionsFor(id) {
    if (!currentSavedSideChoice(id)) return [];
    return canArchiveSide()
      ? [
          copyLinkAction,
          openTabAction,
          { key: "archive", label: "Archive", icon: "archive-box" },
        ]
      : [copyLinkAction, openTabAction];
  },
  run(id, key) {
    const chat = currentSavedSideChoice(id);
    if (!chat) return;
    if (key === "copy-link") void copySessionLink(state.mainId, id);
    else if (key === "open-tab") openPrivateTab(linkedWindowUrl({ main: state.mainId, side: id }));
    else if (key === "archive" && canArchiveSide())
      editDialog("archive-side", chat);
  },
});
const syncPinReorder = installPinReorder($("session-list"), {
  enabled: () =>
    state?.connection === "connected" &&
    !movingPins &&
    !sessionSelection.mode &&
    sessionSelection.count < 2,
  move: movePin,
  step: (id, up) => runRowAction(id, up ? "pin-up" : "pin-down"),
});
installSessionSwipes($("session-list"), {
  ...listActions,
  account: () => state.catalogAccount,
  enabled: () => !sessionSelection.mode && sessionSelection.count < 2,
});
const {
  recallPrompt,
  refreshScopedSessions,
  refreshGroupChoices,
  showGroupChooser,
  showLinkedSessions,
  showProjectSessions,
  showBranchSessions,
  checkSearchOwner,
  refreshFinderDates,
  clearCatalogKeyRows,
  showTurnOutline,
  searchTurnMessages,
  showWorkingSessions,
  showActiveSessions,
} = installNavigator({
  canShowOutline,
  catalogQueryText,
  catalogQueryTargetsSessions,
  selectedDirectory: () => catalogDirectory,
  directoryPathText,
  isRenderedSession: (id) => renderedThread === id,
  headerHasOutline: () =>
    state.connection === "connected" &&
    (!sideSelected() || state.sideStorage === "attached"),
  client,
  sessionWindow,
  openThread,
  reserveLinkedSessionTab,
  linkedWindowUrl,
  newProjectSession: (id, label) => editDialog("create", null, { id, label }),
  openDecisionInbox: (query) => openDecisionInbox(true, query),
  exportArchivedConversation: (id, name, visit, turnId) =>
    openTranscriptExport({ threadId: id, archived: true, turnId }, name, visit),
  turnIdButton,
  threadTitle,
  reconcile,
  catalogGroupChoices: () => catalogGroupChoices,
  jumpToGroup(key, close) {
    if (frame) renderCatalog();
    const getHeading = () =>
      $("session-list").querySelector(
        `.group-toggle[data-group="${CSS.escape(key)}"]`,
      );
    const heading = getHeading();
    if (!heading || !close()) return;
    const top = selectionBar.offsetHeight;
    heading.focus({ preventScroll: true });
    positionCatalogRow(heading, top);
    revealCatalogFocus(getHeading, { top });
  },
  pill: (thread, previous, match) =>
    pill(thread, previous, catalogStatus(thread), match),
  sessionGroup: (thread) => statusGroup(catalogStatus(thread)[0]),
  isActiveSession: thread => ["working", "approval", "input"].includes(status(thread)[0]),
  activeOperation: thread => catalogOperation(thread, status(thread)[0]),
  recentSideTitle,
  activeSideBadge,
  statusText: catalogStatusText,
  failureReason: catalogFailureReason,
  agentOutcomes: catalogAgentOutcomes,
  jumpToTurn,
  turnOutline,
  firstUnreadOutlineTurn,
  outlineTurns,
  loadedMessageText: (turn, item) => loadedMessageSource(turn, item)?.text,
  loadedMessageSource,
  readComposerSelection,
  restorePrompt,
});
window.navigation?.addEventListener("currententrychange", () => {
  if (!$("opening-message").hidden && !canShowOpeningReply()) hideOpeningReply();
});
window.addEventListener("popstate", () => {
  // A keyboard-stepped cell may not have reached the address bar yet.
  clearTimeout(fileCellTimer);
  if (openedFileRoute?.target.cell) openedFileRoute = null;
  if (closingFileHistory && !history.state?.fileDepth) {
    closingFileHistory = false;
    // A direct file link can still name the preview after unwinding its history.
    clearCurrentFileRoute();
  }
  reconnectFilter = null;
  if (catalogPreview && filter === "drafts") closeCatalogPreview(false);
  pendingLinkedTab?.finish();
  dismissDecisionInbox();
  $("dialog").close();
  rowMenu.dismissPending(false);
  const params = new URLSearchParams(location.search);
  const leavingTurn =
    pendingTurnLink ||
    $("messages").querySelector("[data-catchup-target][data-linked-turn]");
  pendingTurnLink = transcriptTurnTarget(params);
  const id = params.get("thread");
  const linked = !sessionWindow && linkedThreadParam(params);
  if (linked) {
    launchLink = linked;
    schedule();
  } else if (
    sessionWindow &&
    ((id?.toLowerCase() ?? null) !== singleThreadId ||
      params.get("view") !== view)
  ) {
    updateUrl(singleThreadId, true, sideSelected() ? state.selectedId : null);
  } else if (previewWithoutHistory(params) !== filePreviewOnly) {
    location.reload();
    return;
  } else if (
    id !== state?.mainId ||
    (params.get("side") ?? id) !== state?.selectedId
  )
    openThread(id, false, params.get("side"), null, true);
  else if (
    leavingTurn &&
    !pendingTurnLink &&
    !params.has("diff") &&
    !params.has("file")
  )
    void restoreTurnReturn(history.state?.turnReturn);
  syncFileRoute();
  syncDiffRoute();
  schedule();
});
$("back").onclick = () => openThread(null);
$("refresh").onclick = (event) =>
  busy(event.currentTarget, () => client.refresh());
const moreSessions = $("more-sessions");
const catalogPageSize = $("catalog-page-size");
const retryCatalog = $("retry-catalog");
let footerTitlePage, ordinaryCatalogLoad;
function syncMoreSessionsDisabled() {
  if (ordinaryCatalogLoad || footerTitleSearch()?.status === "loading")
    moreSessions.setAttribute("aria-disabled", "true");
  else moreSessions.removeAttribute("aria-disabled");
}
function catalogPageEntries() {
  return Array.from(
    $("session-list").querySelectorAll(
      ".group-toggle:not(:disabled), .session-entry:not([hidden]):not([inert]) .session-row:not(:disabled)",
    ),
  );
}
function footerTitleSearch() {
  const search = client.catalogSearch;
  if (
    search?.kind !== "title" ||
    search.query !== catalogQueryText().trim() ||
    search.status === "unsupported" ||
    (search.status === "done" && !search.ids.size)
  )
    return null;
  return search;
}
function catalogPageAction(link = catalogQueryLink()) {
  if (state.connection !== "connected") return null;
  const title = footerTitleSearch();
  if (title) {
    if (state.catalogStatus !== "ready") return null;
    if (
      footerTitlePage === title ||
      ["more", "loading", "retry"].includes(title.status)
    )
      return moreSessions;
    return null;
  }
  if (state.catalogStatus === "error" || client.catalogFilterStatus === "retry")
    return retryCatalog;
  if (
    state.catalogStatus !== "ready" ||
    !client.hasMoreCatalogThreads ||
    link ||
    (filter === "unread" && client.unreadCoverage?.status !== "unavailable")
  )
    return null;
  return moreSessions;
}
function syncCatalogPaging(link) {
  if (
    ordinaryCatalogLoad ||
    retryCatalog.hasAttribute("aria-disabled")
  )
    return;
  const action = catalogPageAction(link);
  const focus = document.activeElement;
  moreSessions.hidden = action !== moreSessions;
  retryCatalog.hidden = action !== retryCatalog;
  catalogPageSize.hidden = action !== moreSessions || Boolean(footerTitleSearch());
  if ((focus === moreSessions || focus === retryCatalog || focus === catalogPageSize) && focus.hidden) {
    const reset = $("reset-catalog-filters");
    (action ?? (reset.hidden ? activeCatalogFilter() : reset))?.focus({
      preventScroll: true,
    });
  }
}
let catalogPagePress;
const pageFooter = moreSessions.closest(".session-index");
pageFooter.addEventListener("pointerdown", event => {
  const control = event.target;
  catalogPagePress = event.isPrimary && event.button === 0 &&
    (control === moreSessions || control === retryCatalog) && !control.hasAttribute("aria-disabled")
    ? { control, x: event.clientX, y: event.clientY, rect: control.getBoundingClientRect(),
        account: state.catalogAccount, scope: catalogReturnScope() }
    : null;
});
pageFooter.addEventListener("pointercancel", () => { catalogPagePress = null; });
pageFooter.addEventListener("click", event => {
  const press = catalogPagePress;
  catalogPagePress = null;
  // A preview growing above the footer can send a stationary click to the common ancestor.
  const releasedOnFooter = event.target === pageFooter || event.target === moreSessions.parentElement;
  if (!press || !event.detail || !releasedOnFooter || press.control.hidden ||
      press.account !== state.catalogAccount || press.scope !== catalogReturnScope()) return;
  const { left, right, top, bottom } = press.rect;
  // The button can move between hit testing and the pointerdown listener.
  const stationary = Math.floor(press.x) === Math.floor(event.clientX) && Math.floor(press.y) === Math.floor(event.clientY);
  if (stationary || (event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom))
    press.control.click();
});
moreSessions.onclick = retryCatalog.onclick = async (event) => {
  const control = event.currentTarget;
  if (
    catalogOwner !== state.catalogAccount ||
    catalogPageAction() !== control ||
    moreSessions.hasAttribute("aria-disabled") ||
    retryCatalog.hasAttribute("aria-disabled")
  )
    return;
  const title = footerTitleSearch();
  if (title) {
    if (
      control !== moreSessions ||
      footerTitlePage === title ||
      !["more", "retry"].includes(title.status)
    )
      return;
    footerTitlePage = title;
    try {
      await continueTitleSearch(title, control);
    } finally {
      if (footerTitlePage === title) footerTitlePage = null;
      syncCatalogPaging();
    }
    return;
  }
  const navigation = catalogNavigation;
  const account = state.catalogAccount;
  const known = new Set(state.threads.map((thread) => thread.id));
  ordinaryCatalogLoad = control;
  control.setAttribute("aria-disabled", "true");
  control.focus({ preventScroll: true });
  try {
    if (control === retryCatalog) {
      if ($("notice").querySelector("span").textContent === state.error)
        $("notice").hidden = true;
      await client.refresh();
    } else await client.loadMoreCatalogThreads(Number(catalogPageSize.value) || THREAD_PAGE);
    if (
      document.activeElement !== control ||
      (browsingCatalogByScroll && catalogNavigation !== navigation) ||
      state.catalogAccount !== account ||
      state.catalogStatus !== "ready" ||
      client.catalogFilterStatus === "retry"
    )
      return;
    renderCatalog();
    const entries = catalogPageEntries();
    const next = entries.find(
      ({ dataset }) => dataset.threadId && !known.has(dataset.threadId),
    );
    const target =
      next ?? (client.hasMoreCatalogThreads ? null : entries.at(-1));
    target?.focus();
  } catch (error) {
    if (state.catalogAccount === account) showError(error);
  } finally {
    if (state.catalogAccount === account) {
      ordinaryCatalogLoad = null;
      control.removeAttribute("aria-disabled");
      syncMoreSessionsDisabled();
      syncCatalogPaging();
    }
  }
};
$("older").onclick = (event) =>
  busy(event.currentTarget, () => client.loadOlderTurns());
const searchOptions = $("catalog-search-options");
const searchSummary = $("catalog-search-summary");
let compactMatchCount = false;
let catalogMatchCounts;
function catalogQueryTargetsSessions() {
  return sessionSelection.mode || filter === "drafts";
}
function syncCatalogMatchCount() {
  if (!catalogMatchCounts) return;
  const count = $("catalog-match-count");
  const { sessions, conversations } = catalogMatchCounts;
  const number = String(catalogQueryTargetsSessions() ? sessions : conversations);
  if (count.dataset.count !== number) count.dataset.count = number;
  const unit = compactMatchCount ? "found" : number === "1" ? "match" : "matches";
  const text = `${number} ${unit}`;
  if (count.textContent !== text) count.textContent = text;
}
new ResizeObserver(([entry]) => {
  compactMatchCount = entry.contentRect.width > 0;
  syncCatalogMatchCount();
}).observe(searchOptions);
searchOptions.onclick = () => {
  searchOptions.setAttribute(
    "aria-expanded",
    String(searchOptions.getAttribute("aria-expanded") !== "true"),
  );
};
searchSummary.addEventListener("focusout", (event) => {
  if (event.relatedTarget || event.target.offsetWidth || searchSummary.hidden)
    return;
  if (event.target === searchOptions && !catalogLookup.hidden)
    catalogLookup.focus({ preventScroll: true });
  else if (event.target.matches(".catalog-search-action") && searchOptions.offsetWidth)
    searchOptions.focus({ preventScroll: true });
});
let catalogCompositionStart;
function catalogQueryText() {
  return catalogCompositionStart ?? $("query").value;
}
let parsedCatalogQuery;
function catalogQueryLink(value = catalogQueryText()) {
  const text = value.trim();
  if (parsedCatalogQuery?.text !== text || parsedCatalogQuery.pathname !== location.pathname)
    parsedCatalogQuery = { text, pathname: location.pathname, link: pastedSessionLink(text) };
  return parsedCatalogQuery.link;
}
function setCatalogQuery(value) {
  catalogCompositionStart = undefined;
  $("query").value = value;
}
const catalogQueryInput = $("query");
const ordinaryQueryHint = catalogQueryInput.title;
let numberedTerminalPress;
function numberedTerminalControl(read) {
  if (!isTerminalFilter(filter)) return null;
  const number = exactTerminalNumber(catalogQueryText());
  if (number === null) return null;
  const action = read ? "read" : "show";
  const control = $("session-list").querySelector(
    `.session-entry:not([hidden]) .row-terminal-matches [data-terminal-match="${action}-${number}"]`,
  );
  return control?.openFromQuery && control.getClientRects().length ? control : null;
}
catalogQueryInput.addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.altKey || event.ctrlKey || event.metaKey || isCompositionKey(event) ||
      !isTerminalFilter(filter) || exactTerminalNumber(catalogQueryText()) === null) return;
  const control = numberedTerminalControl(event.shiftKey);
  // The catalog's normal Enter action expands a folded result group.
  if (!control && !event.shiftKey && $("session-list").querySelector('.group-toggle[aria-expanded="false"]')) return;
  event.preventDefault();
  if (!event.repeat) numberedTerminalPress = { control, read: event.shiftKey };
});
catalogQueryInput.addEventListener("keyup", event => {
  if (event.key !== "Enter" || !numberedTerminalPress) return;
  const { control, read } = numberedTerminalPress;
  numberedTerminalPress = undefined;
  event.preventDefault();
  if (control && !isCompositionKey(event) && control === numberedTerminalControl(read)) control.openFromQuery();
});
catalogQueryInput.addEventListener("blur", () => { numberedTerminalPress = undefined; });
catalogQueryInput.addEventListener("compositionstart", () => {
  numberedTerminalPress = undefined;
  catalogCompositionStart = catalogQueryInput.value;
});
catalogQueryInput.addEventListener("compositionend", () => {
  const previous = catalogCompositionStart;
  catalogCompositionStart = undefined;
  if (previous !== undefined && previous !== catalogQueryInput.value) {
    reconnectFilter = null;
    renderCatalog();
  }
});
catalogQueryInput.oninput = (event) => {
  if (event.isComposing) return;
  catalogCompositionStart = undefined;
  reconnectFilter = null;
  renderCatalog();
};
const catalogLookup = $("catalog-lookup");
let pendingTitlePage;
const titleSearchStates = {
  loading: {
    label: "Searching titles…",
    empty: "Searching saved titles and previews…",
  },
  more: {
    label: "More title matches",
    empty: "No title matches on this page meet the current filters.",
  },
  retry: {
    label: "Retry title search",
    empty: "Could not search saved session titles.",
  },
  done: {
    label: "Titles searched",
    empty:
      "No matches with these filters. Saved title search is case-sensitive.",
  },
  unsupported: {
    label: "Title search unavailable",
    empty: "This daemon cannot search saved titles with these filters.",
  },
};
const idLookupStates = {
  loading: {
    label: "Finding session…",
    empty: "Checking the saved session ID…",
  },
  found: {
    label: "Session found",
    empty: "This session does not match your active filters.",
  },
  done: {
    label: "No ID match",
    empty: "No saved session with this ID was found here.",
  },
  retry: {
    label: "Retry ID lookup",
    empty: "Could not check this session ID. Try again.",
  },
  unsupported: {
    label: "ID lookup unavailable",
    empty: "This daemon can only find IDs in loaded sessions.",
  },
};
catalogLookup.onclick = async () => {
  if (
    catalogLookup.hidden ||
    catalogLookup.getAttribute("aria-disabled") === "true"
  )
    return;
  const query = catalogQueryText().trim();
  const link = catalogQueryLink(query);
  if (link?.error) return;
  if (link?.links)
    return showLinkedSessions(query, (thread, link) => {
      if (!matchesCatalogScope(thread)) return false;
      if (filter === "working" && link.side) return Boolean(catalogSideWorking(thread.id, link.side));
      const [key] = catalogStatus(thread);
      return matchesStatusFilter(
        statusGroup(key),
        Boolean(thread.readState?.firstUnread),
        draftsWithAttachments
          ? attachmentDrafts.has(thread.id)
          : hasDraft(thread.id),
        hasFailedLastTurn(thread, key),
        workspaceTerminal.hasSessionTerminal(thread.id),
        workspaceTerminal.sessionBell(thread.id) !== undefined,
      );
    });
  void checkFilterOwner(true);
  const search = client.catalogSearch;
  if (
    search?.kind !== "title" ||
    search.status !== "more" ||
    search.query !== query
  )
    return loadCatalogLookup(query, link);

  return continueTitleSearch(search, catalogLookup);
};
async function continueTitleSearch(search, control) {
  control.focus({ preventScroll: true });
  if (control === moreSessions)
    control.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: "instant",
    });
  pendingTitlePage = search;
  const scope = catalogReturnScope();
  const scroll = $("catalog").scrollTop;
  const known = new Set(search.ids);
  for (const { dataset } of catalogPageEntries()) known.add(dataset.threadId);
  try {
    await client.searchCatalogTitles(search.query);
    if (pendingTitlePage !== search) return;
  } finally {
    if (pendingTitlePage === search) pendingTitlePage = null;
  }
  if (
    search !== client.catalogSearch ||
    !["more", "done"].includes(search.status) ||
    scope !== catalogReturnScope() ||
    document.activeElement !== control ||
    $("catalog").scrollTop !== scroll
  )
    return;
  renderCatalog();
  const next = catalogPageEntries().find(
    ({ dataset }) =>
      search.ids.has(dataset.threadId) && !known.has(dataset.threadId),
  );
  if (next) {
    next.focus({ preventScroll: true });
    next.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    revealCatalogFocus(() => next, { center: true });
  } else if (control === moreSessions && search.status === "done") {
    catalogPageEntries().at(-1)?.focus({ preventScroll: true });
  }
}
function loadCatalogLookup(query, link) {
  if (link) return client.searchCatalogLink(query, link);
  if (exactSessionId(query)) return client.searchCatalogById(query);
  return client.searchCatalogTitles(query);
}
function rememberFilterChoice() {
  if (!reconnectFilter) return;
  if (reconnectFilter.account !== state.catalogAccount || state.connection !== "connected" ||
      draftScope.pending || accountResetting) {
    reconnectFilter = null;
    return;
  }
  // The unqualified reconnect notice can arrive after this control accepts input.
  reconnectFilter.filter = filter;
  reconnectFilter.draftsWithAttachments = filter === "drafts" && draftsWithAttachments;
}
$("filter-draft-attachments").onclick = () => {
  draftsWithAttachments = !draftsWithAttachments;
  rememberFilterChoice();
  renderCatalog();
};
const resetCatalog = $("reset-catalog-filters");
let clearedCatalogFilters, displayedCatalogReset, pressedCatalogReset;
function catalogResetAction() {
  if (accountResetting || draftScope.pending || catalogOwner !== state.catalogAccount) return null;
  if (filter !== "all" || catalogDirectory || catalogColor || catalogQueryText().trim())
    return [state.catalogAccount, filter, catalogDirectory, catalogColor, draftsWithAttachments, catalogQueryText()];
  if (clearedCatalogFilters?.account === state.catalogAccount && clearedCatalogFilters.grouping === catalogGrouping)
    return clearedCatalogFilters;
  return null;
}
resetCatalog.onpointerdown = () => { pressedCatalogReset = displayedCatalogReset; };
resetCatalog.onpointercancel = () => { pressedCatalogReset = null; };
resetCatalog.onblur = () => { if (pressedCatalogReset !== undefined) pressedCatalogReset = null; };
resetCatalog.onkeydown = (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.repeat || isCompositionKey(event)) event.preventDefault();
  else pressedCatalogReset = displayedCatalogReset;
};
resetCatalog.onclick = (event) => {
  const action = pressedCatalogReset === undefined && !event.detail ? displayedCatalogReset : pressedCatalogReset;
  pressedCatalogReset = undefined;
  if (!action || !sameRowVersion(displayedCatalogReset, action) ||
      !sameRowVersion(catalogResetAction(), action)) return;
  reconnectFilter = null;
  if (action === clearedCatalogFilters) {
    const saved = clearedCatalogFilters;
    clearedCatalogFilters = null;
    filter = saved.filter;
    pendingDirectoryFilter = catalogDirectory = saved.directory;
    catalogColor = saved.color;
    draftsWithAttachments = saved.attachments;
    setCatalogQuery(saved.query);
    client.setCatalogFilter(catalogColor, localCatalogFilterIds(),
      catalogDirectory, creationOrder(catalogGrouping), saved.pageLimit);
  } else {
    const lookup = catalogLookupBookmark();
    clearedCatalogFilters = {
      account: state.catalogAccount, grouping: catalogGrouping, filter,
      directory: catalogDirectory, color: catalogColor, attachments: draftsWithAttachments, query: catalogQueryText(),
      pageLimit: client.catalogPageLimit,
      lookup,
    };
    filter = "all";
    pendingDirectoryFilter = catalogDirectory = catalogColor = "";
    setCatalogQuery("");
  }
  checkClearedDrafts = false;
  renderCatalog();
  activeCatalogFilter()?.focus({ preventScroll: true });
  if (action.lookup) {
    pendingCatalogReturn = { account: action.account, scope: catalogReturnScope(), lookup: action.lookup, currentTab: true };
    resumeCatalogReturn();
  }
};
const groupingSelect = $("grouping");
const agentFoldOption = $("collapse-agent-branches"), agentFoldJump = $("catalog-agent-fold");
let catalogGrouping = groupingSelect.value;
function creationOrder(grouping) {
  if (grouping === "created") return "desc";
  if (grouping === "oldest") return "asc";
  return null;
}
let catalogGroupChoices = [];
const earliestDecisionButton = $("earliest-decision");
let earliestDecision, pressedDecision, revealedDecision;
function sameDecision(a, b) {
  return a && b && a.id === b.id && a.at === b.at && a.account === b.account && a.scope === b.scope;
}
earliestDecisionButton.onpointerdown = () => { pressedDecision = earliestDecision; };
earliestDecisionButton.onpointercancel = () => { pressedDecision = null; };
earliestDecisionButton.onblur = () => {
  if (pressedDecision) pressedDecision = null;
};
earliestDecisionButton.onkeydown = (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.repeat) event.preventDefault();
  else pressedDecision = earliestDecision;
};
earliestDecisionButton.onclick = (event) => {
  const target = pressedDecision === undefined && !event.detail ? earliestDecision : pressedDecision;
  pressedDecision = undefined;
  if (frame) renderCatalog();
  if (!sameDecision(target, earliestDecision)) {
    if (target && !earliestDecisionButton.hidden) earliestDecisionButton.focus({ preventScroll: true });
    return;
  }
  const entry = $("session-entry-" + target.id);
  if (!entry) return;
  if (entry.hidden) {
    revealedDecision = target;
    catalogOptions = null;
    renderCatalog();
  }
  const row = document.getElementById(entry.id)?.querySelector(".session-row");
  if (!row || row.closest("[hidden], [inert]")) return;
  row.classList.add("decision-jump-target");
  row.addEventListener("blur", () => row.classList.remove("decision-jump-target"), { once: true });
  row.focus({ preventScroll: true });
  revealCatalogFocus(() => row, { center: true });
};
$("session-list").addEventListener("focusout", () => {
  if (!revealedDecision) return;
  requestAnimationFrame(() => {
    if (!revealedDecision || document.activeElement?.closest(".session-entry")?.id === "session-entry-" + revealedDecision.id) return;
    revealedDecision = undefined;
    catalogOptions = null;
    schedule();
  });
});
function openCatalogGroups(event) {
  if (frame) renderCatalog();
  if (catalogGroupChoices.length < 2) return;
  const row =
    event.target.closest("#session-list > li") ?? catalogScrollAnchor()?.row;
  const group =
    row?.querySelector(".group-toggle") ||
    (row?.id &&
      $("session-list").querySelector(
        `.group-toggle[aria-controls~="${CSS.escape(row.id)}"]`,
      ));
  showGroupChooser(group?.dataset.group);
}
function updateGroupFoldOption(id, expanded) {
  const option = $(id);
  const disabled =
    catalogGroupChoices.length < 2 ||
    !catalogGroupChoices.some((group) => group.expanded === expanded);
  if (option.disabled !== disabled) option.disabled = option.hidden = disabled;
}
function canFoldCatalogAgents() {
  return !agentFoldOption.disabled && !accountResetting && catalogOwner === state.catalogAccount && catalogIsShown();
}

function agentFoldPosition(origin) {
  const catalog = $("catalog"), list = $("session-list"), bounds = catalog.getBoundingClientRect();
  const slot = agentFoldJump.parentElement.getBoundingClientRect();
  const bottom = slot.height && slot.top > bounds.top ? Math.min(bounds.bottom, slot.top) : bounds.bottom;
  const center = (bounds.top + bottom) / 2;
  const family = origin?.closest("#session-list > li")?.getBoundingClientRect();
  // Keep a focused family at the edge even when its individual row has just been clipped.
  const inFamily = family && family.bottom >= bounds.top - 1 && family.top <= bottom + 1;
  const reading = inFamily ? origin : document.elementsFromPoint(bounds.left + catalog.clientWidth / 2, center)
    .find(element => list.contains(element));
  const entry = reading?.closest("#session-list > li") || catalogScrollAnchor()?.row;
  const anchor = reading?.closest(".session-row, .agent-branch-toggle, .agent-bell-open, .group-toggle")?.getBoundingClientRect();
  const top = anchor && anchor.bottom > bounds.top && anchor.top < bottom
    ? anchor.top - bounds.top : center - bounds.top - (anchor?.height || 0) / 2;
  const group = entry?.matches(".group-row") ? entry.querySelector(".group-toggle")?.dataset.group : undefined;
  return { id: entry?.id, group, top };
}

function foldAgentsFromList(origin, position) {
  if (frame) renderCatalog();
  const list = $("session-list");
  if (!canFoldCatalogAgents() || (origin && !list.contains(origin))) return false;
  const { id, group, top } = position || agentFoldPosition(origin);
  catalogAgentTree.collapseBranches();
  function target() {
    const live = id && $(id);
    if (live && !live.hidden && list.contains(live)) {
      const control = live.agentBranch?.firstElementChild || live.querySelector(".session-row");
      if (control?.getClientRects().length) return control;
    }
    if (group) {
      const heading = list.querySelector(`.group-toggle[data-group="${CSS.escape(group)}"]`);
      if (heading?.getClientRects().length) return heading;
    }
    return activeCatalogFilter();
  }
  const control = target();
  if (control) {
    control.focus({ preventScroll: true });
    if (list.contains(control)) {
      positionCatalogRow(control, top);
      revealCatalogFocus(target, { top, center: !catalogControlInView(control) });
    }
  }
  return true;
}

groupingSelect.onchange = (event) => {
  reconnectFilter = null;
  const action = groupingSelect.selectedOptions[0];
  if (action?.value === "collapse-agents") {
    groupingSelect.value = catalogGrouping;
    if (frame) renderCatalog();
    if (canFoldCatalogAgents()) catalogAgentTree.collapseBranches();
  } else if (action?.value === "collapse" || action?.value === "expand") {
    groupingSelect.value = catalogGrouping;
    if (frame) renderCatalog();
    if (action.disabled) return;
    revealedDecision = undefined;
    const folds = catalogGroupFolds();
    for (const { id } of catalogGroupChoices) {
      if (action.value === "collapse") folds.add(id);
      else folds.delete(id);
    }
    catalogOptions = null;
    renderCatalog();
  } else if (action?.value === "jump") {
    groupingSelect.value = catalogGrouping;
    openCatalogGroups(event);
  } else {
    catalogGrouping = groupingSelect.value;
    schedule();
  }
};
$("catalog-group-jump").onclick = openCatalogGroups;
const catalogColorFilter = installCatalogColorFilter((color) => {
  reconnectFilter = null;
  catalogColor = color;
  renderCatalog();
});
const statusFilters = installStatusFilters();
function applyStatusFilter(value) {
  if (frame) renderCatalog();
  if (!statusFilters.isAvailable(value)) return false;
  filter = value;
  rememberFilterChoice();
  // The next selection action must see the filtered rows and toolbar position.
  renderCatalog();
  schedule();
  return true;
}
$("more-filters").onchange = (event) => {
  const menu = event.currentTarget;
  const choice = menu.selectedOptions[0];
  const focusOnChoice =
    document.activeElement === menu ||
    (menu.hidden && document.activeElement === activeCatalogFilter());
  // A native picker can commit an option after a live update removes it.
  if (!applyStatusFilter(choice?.value)) {
    menu.value = activeCatalogFilter() === menu ? filter : "";
    return;
  }
  if (focusOnChoice) activeCatalogFilter()?.focus({ preventScroll: true });
};
if (!sessionWindow && !diffWindow && !fileWindow) {
  const catalog = $("catalog");
  const jump = $("catalog-filter-jump");
  const currentFold = () => !agentFoldJump.hidden && !jump.hidden && canFoldCatalogAgents() &&
    JSON.stringify([state.catalogAccount, catalogGrouping, catalogFoldScope(catalogQueryText().trim())]);
  // Focusing a sticky button can scroll a short touch viewport before its click arrives.
  activateOnEnterRelease(agentFoldJump, position => {
    if (currentFold()) foldAgentsFromList(null, position);
  }, currentFold, () => agentFoldPosition(document.activeElement));
  new ResizeObserver(([entry]) => {
    catalog.style.setProperty(
      "--filter-jump-height",
      `${entry.contentRect.height}px`,
    );
  }).observe(jump.parentElement);
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries.at(-1);
      const { top, height } = entry.boundingClientRect;
      // Offer the shortcut once the centers of the filter buttons scroll above the list.
      const hide =
        !entry.rootBounds ||
        height === 0 ||
        top + height / 2 >= entry.rootBounds.top;
      if (jump.hidden === hide) return;
      // Keep pressed targets, open menus and pending page navigation anchored.
      const followEnd =
        !hide &&
        catalog.scrollTop > 0 &&
        catalog.scrollHeight - catalog.clientHeight - catalog.scrollTop <= 1 &&
        !pendingTitlePage && !ordinaryCatalogLoad &&
        $("row-menu").hidden && !catalog.querySelector("button:active");
      if (hide && document.activeElement === agentFoldJump) groupingSelect.focus({ preventScroll: true });
      jump.hidden = hide;
      if (followEnd) catalog.scrollTop = catalog.scrollHeight;
    },
    { root: catalog, threshold: 0.5 },
  );
  observer.observe($("filters"));
  function backToFilters() {
    catalog.scrollTop = 0;
    activeCatalogFilter()?.focus({ preventScroll: true });
  }
  jump.onclick = backToFilters;
  $("session-list").addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
        !event.defaultPrevented && !isCompositionKey(event) && event.target === document.activeElement &&
        event.target.matches(".session-row[data-thread-id], .agent-branch-toggle, .agent-bell-open") &&
        !event.target.closest("[hidden], [inert], [data-swipe-stage]")) {
      if (event.repeat || foldAgentsFromList(event.target)) event.preventDefault();
      return;
    }
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key.toLowerCase() === "g" || event.code === "KeyG") &&
      !event.defaultPrevented &&
      !isCompositionKey(event) &&
      catalogGroupChoices.length > 1
    ) {
      event.preventDefault();
      openCatalogGroups(event);
      return;
    }
    if (
      event.key === "Home" &&
      !event.defaultPrevented &&
      !isCompositionKey(event) &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      event.preventDefault();
      backToFilters();
    }
  });
}
$("filters").onclick = (event) => {
  const target = event.target.closest("button[data-filter]");
  if (target) applyStatusFilter(target.dataset.filter);
};
document.addEventListener("keydown", (event) => {
  if (
    !sessionWindow &&
    !isCompositionKey(event) &&
    event.key === "/" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.target.closest(
      "input,textarea,select,[contenteditable=true],dialog",
    ) &&
    $("catalog").offsetWidth
  ) {
    event.preventDefault();
    $("query").focus();
  }
});

// Preserve focus, expanded tool output and unanswered forms across daemon updates.
const renderedLists = new WeakMap();
const renderedCommands = new WeakMap();
function sameRowVersion(a, b) {
  return (
    a === b ||
    (Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => item === b[i]))
  );
}
function startsWithRenderedKeys(entries, records) {
  if (entries.length < records.size) return false;
  let i = 0;
  for (const key of records.keys())
    if (key !== entries[i++].key) return false;
  return true;
}
function reconcile(container, entries, detachedRows) {
  let structureChanged = false;
  const existing = renderedLists.get(container) || new Map();
  let remaining = existing;
  if (!startsWithRenderedKeys(entries, existing)) {
    remaining = new Map();
    for (const { key } of entries) remaining.set(key, existing.get(key));
    for (const [key, record] of existing)
      if (!remaining.has(key)) {
        record.node.remove();
        structureChanged = true;
      }
  }
  const catalog = container.id === "session-list";
  let batchAppend = catalog || container.id === "queued-list" || container.id === "side-chat-list" ||
    (container.id === "messages" && !container.firstElementChild);
  let next = container.firstElementChild;
  const prefixEnd = container.id === "messages" ? next : null;
  let fragment;
  for (const { key, version, build, update, group, toolState } of entries) {
    const previous = remaining.get(key);
    if (fragment && previous) {
      container.insertBefore(fragment, next);
      fragment = null;
    }
    let record = previous;
    if (!record && detachedRows) {
      const saved = detachedRows.get(key);
      const node = saved?.node;
      if (node?.catalogSearch && !node.parentNode && !node.agentBranch &&
          sameRowVersion(saved.version, version) &&
          !node.matches("[data-swipe-stage], [data-pin-dragging], [data-pin-drop]") &&
          !node.querySelector('[aria-expanded="true"], .session-row[aria-keyshortcuts]'))
        record = saved;
    }
    let restoreFocus, restoreOutputFocus;
    if (record && !group && record.node.classList.contains("activity-group")) {
      // If a group shrinks to one row, retain that row's native disclosure state.
      const nested = renderedLists.get(record.node.lastElementChild)?.get(key);
      if (nested) {
        if (nested.node.open) rememberCommandOutput(nested.node);
        if (record.node.contains(document.activeElement))
          restoreFocus = document.activeElement;
        if (next === record.node) next = nested.node;
        record.node.replaceWith(nested.node);
        if (nested.node.outputPosition !== undefined)
          restoreCommandOutput(nested.node);
        record = nested;
      }
    }
    let sameVersion = record && sameRowVersion(record.version, version);
    if (
      !sameVersion &&
      toolState &&
      record &&
      patchCommandOutput(record.node, record.version, version)
    ) {
      record.version = version;
      sameVersion = true;
    }
    if (
      !sameVersion &&
      record &&
      version?.type === "agentMessage" &&
      patchReply(record.node, record.version, version)
    ) {
      record.version = version;
      sameVersion = true;
    }
    if (!sameVersion) {
      structureChanged = true;
      const node = build();
      if (record) {
        if (record.node.contains(document.activeElement))
          restoreFocus = document.activeElement;
        if (
          record.node.dataset.itemType === "commandExecution" &&
          (group || node.dataset.itemType === "commandExecution")
        ) {
          if (record.node.open) rememberCommandOutput(record.node);
          if (!group) {
            node.outputPosition = record.node.outputPosition;
            node.toggleAttribute("data-output-wrap", record.node.hasAttribute("data-output-wrap"));
            restoreOutputFocus = restoreFocus?.matches(".command-output");
          }
        }
        if (!toolState && record.node.open && node.matches("details.tool"))
          node.open = true;
        // A singleton tool can already be expanded when the second activity arrives.
        if (group && record.node.matches("details.tool")) {
          renderedLists.set(node.lastElementChild, new Map([[key, record]]));
        }
        if (next === record.node) next = node;
        record.node.replaceWith(node);
      }
      record = { version, node };
    }
    if (record.node !== next) {
      structureChanged = true;
      const moveInList = (catalog || container === recentSideNav) && record.node.parentNode === container;
      if (!record.node.parentNode && (next ? next === prefixEnd : batchAppend)) {
        fragment ??= document.createDocumentFragment();
        fragment.append(record.node);
      } else if (moveInList && container.moveBefore) {
        container.moveBefore(record.node, next);
      } else if (moveInList && record.node.contains(document.activeElement)) {
        // Keep the focused row connected and place later siblings after it in order.
        batchAppend = false;
      } else {
        const focused = record.node.isConnected ? document.activeElement : null;
        const keepFocus =
          focused?.matches(
            ".row-pin, .row-more, .row-terminal, .session-row, .catalog-side-chat, .agent-branch-toggle, .agent-bell-open, .group-row button, .group-select input",
          ) && record.node.contains(focused);
        container.insertBefore(record.node, next);
        if (keepFocus && document.activeElement !== focused)
          focused.focus({ preventScroll: true });
      }
      if (record.node.open && record.node.outputPosition !== undefined)
        restoreCommandOutput(record.node);
    }
    if (toolState) {
      applyToolDisclosure(record.node, key, toolState);
      if (version?.type === "commandExecution" && isExecutingTool(version))
        renderedCommands.set(version, record);
    }
    update?.(record.node);
    if (restoreFocus) {
      if (restoreOutputFocus && record.node.open)
        restoreFocus = record.node.querySelector(".command-output") || restoreFocus;
      if (restoreFocus.matches(".output-wrap") && record.node.open)
        restoreFocus = record.node.querySelector(".output-wrap:not([hidden])") || restoreFocus;
      const focus =
        (!update || record.node.open) &&
        record.node.contains(restoreFocus) &&
        restoreFocus.getClientRects().length
          ? restoreFocus
          : record.node.querySelector("button,summary,input,textarea") ||
            record.node;
      focus.focus({ preventScroll: true });
    }
    if (!fragment) next = record.node.nextElementSibling;
    if (record !== previous) remaining.set(key, record);
  }
  if (fragment) container.insertBefore(fragment, next);
  renderedLists.set(container, remaining);
  return structureChanged;
}
// Reuse rendered operation ages until their minute or hour changes.
let catalogOperationsFrom = -Infinity, catalogOperationsUntil = Infinity;
function catalogOperation(thread, status) {
  if (status !== "working" || state.connection !== "connected") return null;
  let turn = thread.latestTurn,
    text =
      thread.currentOperation?.turnId === turn?.id &&
      thread.currentOperation?.label;
  if (state.thread?.id === thread.id) {
    turn = state.turns.findLast((t) => t.id === state.activeTurnId);
    const selectedTool = client.latestExecutingTool(turn);
    if (selectedTool) text = catalogOperationLabel(selectedTool);
    else if (thread.currentOperation?.turnId !== turn?.id) text = null;
  }
  if (turn?.status !== "inProgress") return null;
  if (!text) {
    const check = client.catalogPreToolCheck(thread.id, turn.id);
    if (!check) return null;
    if (check.lastObserved) return check.label;
    text = check.label;
  }
  const now = Date.now();
  const start = turn.startedAt;
  if (!Number.isFinite(start) || start <= 0) return text;
  const at = start * 1000;
  if (at > now) {
    catalogOperationsUntil = Math.min(catalogOperationsUntil, at);
    return text;
  }
  const when = new Date(at);
  const today = new Date(now);
  if (when.toDateString() !== today.toDateString())
    return `${text} · turn started ${localTimeLabel(when, today)}`;
  const minutes = Math.floor((now - at) / 60_000);
  const unit = minutes < 60 ? 60_000 : 3_600_000;
  const since = at + Math.floor((now - at) / unit) * unit;
  catalogOperationsFrom = Math.max(catalogOperationsFrom, since);
  catalogOperationsUntil = Math.min(catalogOperationsUntil, since + unit);
  const age =
    minutes < 1
      ? "just now"
      : minutes < 60
        ? `${minutes}m ago`
        : `${Math.floor(minutes / 60)}h ago`;
  return `${text} · turn started ${age}`;
}
function draftExcerpt(text) {
  const found = catalogMatchParts(text, catalogMatch, true);
  if (found) return found;
  if (filter !== "drafts" || !text) return "";
  const [line] = text.trimStart().match(/^[^\r\n]{0,160}/u);
  return line.trimEnd();
}
function draftMarker() {
  const marker = el("span", "draft-marker", "Draft");
  marker.title = "Unsent reply in this tab";
  return marker;
}
function reserveLinkedSessionTab(restoreResultFocus) {
  pendingLinkedTab?.finish();
  if (!client.canVerifyCatalogIds) {
    rowFeedback("This host cannot verify a session link for a new tab.");
    return;
  }
  // Keep the handle only while this neutral document still belongs to the gesture.
  const tab = window.open("about:blank", "_blank");
  if (!tab) {
    rowFeedback("Your browser blocked the new tab. Allow pop-ups for this site.");
    return;
  }
  tab.opener = null;
  const initial = tab.document;
  // A script-opened auxiliary tab starts with a copy of the opener's session storage.
  try {
    initial.defaultView.sessionStorage.clear();
  } catch {
    // Storage can be unavailable under browser privacy settings.
  }
  initial.documentElement.lang = document.documentElement.lang;
  initial.title = "Checking session link…";
  initial.body.textContent = initial.title;
  function stillWaiting() {
    try {
      return (
        !tab.closed &&
        tab.document === initial &&
        tab.location.href === "about:blank"
      );
    } catch {
      return false;
    }
  }
  pendingLinkedTab = {
    scope: catalogReturnScope(),
    restoreResultFocus,
    finish(url) {
      if (pendingLinkedTab !== this) return;
      pendingLinkedTab = null;
      recheckRestart();
      if (!stillWaiting()) return;
      if (!url) {
        tab.close();
        return;
      }
      const anchor = initial.createElement("a");
      anchor.rel = "noreferrer";
      anchor.href = privateTabHref(url);
      initial.body.append(anchor);
      anchor.click();
    },
  };
  return pendingLinkedTab;
}

function linkedSessionRow(query, link, title, detail, requested) {
  const item = el("li", "session-entry");
  item.id = `session-entry-${link.main}`;
  const row = button("", "session-row linked-session-result", activate);
  row.onauxclick = activate;
  async function activate(event) {
    if (
      event.defaultPrevented ||
      row.disabled ||
      row.closest("[inert], [hidden]") ||
      !$("session-list").contains(row)
    )
      return;
    const separate = event.type === "auxclick";
    if (separate && event.button !== 1) return;
    pendingLinkedTab?.finish();
    const attempt = ++linkActivation;
    let reserved;
    if (separate || link.review) {
      event.preventDefault();
      reserved = reserveLinkedSessionTab(document.activeElement === row);
      if (!reserved) return;
    }
    try {
      const result = await client.searchCatalogLink(query, link, true);
      if (
        result?.thread?.id !== link.main ||
        attempt !== linkActivation ||
        catalogQueryText().trim() !== query
      )
        return;
      renderCatalog();
      const visible = $("session-list").querySelector(".linked-session-result");
      if (visible?.dataset.linkTarget !== (link.side || link.main)) return;
      if (reserved) {
        if (
          pendingLinkedTab === reserved &&
          reserved.restoreResultFocus &&
          document.activeElement === document.body
        )
          visible.focus({ preventScroll: true });
        reserved.finish(linkedWindowUrl(link));
      } else openThread(link.main, true, link.side, link.turn ?? null);
    } finally {
      reserved?.finish();
    }
  }
  row.dataset.linkTarget = link.side || link.main;
  row.setAttribute("data-query-result", "");
  const labels = el("span", "linked-result-labels");
  const name = el("strong", link.review ? "" : "finder-session-title", title);
  const context = el("small", "", detail);
  for (const field of [name, context]) {
    field.dir = "auto";
    field.title = field.textContent;
  }
  labels.append(name);
  if (requested) labels.append(el("small", "linked-diff-detail", requested));
  labels.append(context);
  row.append(
    icon(link.review ? "diff-icon" : link.side ? "side-chat-icon" : "folder"),
    labels,
    icon("chevron"),
  );
  item.append(row);
  return item;
}
function currentCatalogResult(row) {
  const search = row.closest(".session-entry")?.catalogSearch;
  if (
    search?.savedMatch === "id" &&
    !client.catalogSessionById(row.dataset.threadId)
  )
    return null;
  const match = search?.match;
  if (!match) return row;
  if (catalogOwner !== state.catalogAccount) return null;
  if (match.test(search.statusText)) {
    const thread = sessionById(row.dataset.threadId);
    if (!frame && thread && match.test(catalogStatusText(thread))) return row;
    catalogOptions = null;
  } else if (!frame) return row;
  // Reconcile incoming changes before resolving the activated result by ID.
  renderCatalog();
  const entry = document.getElementById(
    `session-entry-${row.dataset.threadId}`,
  );
  return entry && !entry.closest("[hidden], [inert]")
    ? entry.querySelector(".session-row[data-thread-id]")
    : null;
}
const previewViewport = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!target.isConnected) continue;
    const id = target.firstElementChild.dataset.threadId;
    // The default threshold also reports a row touching the viewport edge.
    target.toggleAttribute("data-in-view", isIntersecting);
    if (isIntersecting) visiblePreviewIds.add(id);
    else visiblePreviewIds.delete(id);
  }
  client.loadVisiblePreviews();
}, { root: $("catalog") });
ccxBoot.watchCatalogTitles($("session-list"));
customElements.define("session-face", class extends HTMLElement {
  connectedCallback() { previewViewport.observe(this); }
  connectedMoveCallback() {} // The existing viewport observation follows this row.
  disconnectedCallback() {
    previewViewport.unobserve(this);
    this.removeAttribute("data-in-view");
    visiblePreviewIds.delete(this.firstElementChild.dataset.threadId);
    if (this.parentElement?.hoveredTitle) ccxBoot.setCatalogTitleHover(this.parentElement, null);
  }
});
function sessionRow(thread, branchName, displayStatus, lastTurnFailed) {
  const opening = ccxBoot.openingCatalogRows?.get(thread.id);
  const li = opening ?? $("catalog-session-row").content.firstElementChild.cloneNode(true);
  li.id = `session-entry-${thread.id}`;
  li.toggleAttribute("data-pinned", Boolean(thread.isPinned));
  if (thread.isPinned) li.dataset.pinScope = client.pinTarget(thread.id);
  const row = li.querySelector(".session-row");
  if (opening) {
    ccxBoot.openingCatalogRows.set(thread.id, null);
    delete li.openingTitle;
    delete li.openingNeedsInput;
    row.onkeydown = row.onpointerdown = row.onauxclick = null;
    row.setAttribute("aria-haspopup", "menu");
    row.setAttribute("aria-controls", "row-menu");
    row.setAttribute("aria-expanded", "false");
  }
  row.onclick = (event) => {
    const current = currentCatalogResult(row);
    if (!current || !sessionSelection.activate(event, thread.id, current))
      return;
    if (!event.detail && filter === "drafts" && canEditDraft(thread.id))
      editDraft(thread.id);
    else openThread(thread.id);
  };
  row.dataset.threadId = thread.id;
  const [kind] = displayStatus;
  if (kind === "input" || kind === "approval") row.dataset.attention = kind;
  else if (opening) delete row.dataset.attention;
  const title = row.querySelector(".row-title");
  if (hasDraft(thread.id)) title.prepend(draftMarker());
  if (thread.isPinned)
    title.prepend(el("span", "sr-only", client.pinTarget(thread.id) === "device" ? "Pinned on this device. " : "Pinned. "));
  const project = row.querySelector(".row-project");
  project.title = thread.cwd || thread.id;
  if (branchName) {
    const checkout = el("span", "row-checkout");
    project.replaceWith(checkout);
    checkout.append(project, recordedBranchBadge(branchName));
  }
  if (lastTurnFailed) {
    const snippet = row.querySelector(".snippet");
    const interaction = el("span", "row-failed-interaction");
    snippet.replaceWith(interaction);
    interaction.append(
      el("span", "row-last-failure", failedTurnLabel),
      snippet,
    );
  }
  const previous = opening ? row.lastElementChild : null;
  const badge = pill(thread, previous, displayStatus);
  if (!previous) row.append(badge);
  else if (badge !== previous) previous.replaceWith(badge);
  const pin = li.querySelector(".row-pin");
  pin.onclick = () => runRowAction(thread.id, "pin");
  pin.setAttribute("aria-pressed", String(Boolean(thread.isPinned)));
  pin.disabled = client.pinTarget(thread.id) === "unavailable";
  pin.title = pin.disabled ? "Pinning is unavailable for this account."
    : pinLabel(thread, "session") + (thread.isPinned ? " · Drag to reorder" : "");
  if (thread.isPinned) {
    pin.setAttribute("aria-describedby", "pin-order-help");
    pin.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
  }
  return li;
}
function catalogTerminalState(thread) {
  if (!thread || thread.archived || accountResetting || catalogOwner !== state.catalogAccount) return;
  const terminal = workspaceTerminal.sessionTerminalState(thread.id);
  if (terminal && (state.connection !== "connected" || client.hasCatalogMembership(thread.id))) return terminal;
}
function catalogSideWorking(parent, id) {
  return state.connection === "connected" && client.hasCatalogMembership(parent) &&
    state.recentSideChats.get(parent)?.some(chat => chat.id === id && chat.active);
}
function updateCatalogSideChats(entry, parent, title, siblings, chats, match, hasMatches = false) {
  let list = entry.catalogSideChats;
  if (!chats?.length) {
    if (!list) return false;
    list.remove();
    entry.catalogSideChats = null;
    return true;
  }
  if (!list) {
    list = entry.catalogSideChats = el("ul", "catalog-side-chats");
    entry.firstElementChild.after(list);
  }
  const listName = "Recent side chats for " + title;
  if (list.ariaLabel !== listName) list.ariaLabel = listName;
  const selected = state.mainId === parent && state.selectedId !== parent ? state.selectedId : null;
  const version = [siblings, match, selected, state.connection, filter === "working", hasMatches];
  if (sameRowVersion(list.sideVersion, version)) return false;
  list.sideVersion = version;
  return reconcile(list, chats.map(chat => ({
    key: chat.id,
    build() {
      const item = el("li"), pick = el("button", "catalog-side-chat");
      pick.type = "button";
      pick.dataset.sideId = chat.id;
      pick.setAttribute("aria-keyshortcuts", "ArrowLeft");
      pick.append(icon("side-chat-icon"), el("bdi"), activeSideBadge());
      const account = state.catalogAccount;
      const current = () => !accountResetting && !draftScope.pending && account === state.catalogAccount &&
        state.connection === "connected" && pick.isConnected && !pick.closest("[hidden], [inert], [data-swipe-stage]") &&
        state.recentSideChats.get(parent)?.some(side => side.id === chat.id && (filter !== "working" || side.active)) && chat.id;
      bindSideChat(pick, parent, chat.id, current, () => {
        if (frame) renderCatalog();
        if (!current()) return;
        if (state.selectedId === chat.id && state.thread?.id === chat.id)
          messageBox.focus({ preventScroll: true });
        else if (state.mainId === parent && state.thread) {
          catalogReturn = rememberCatalogRow(parent, chat.id);
          enterSide("pick", chat.id).catch(showError);
        } else openThread(parent, true, chat.id);
      });
      item.append(pick);
      return item;
    },
    update(item) {
      const pick = item.firstElementChild;
      pick.toggleAttribute("data-query-result", hasMatches);
      updateRecentSideTitle(pick, chat, siblings, match);
      pick.lastElementChild.hidden = !chat.active;
      pick.disabled = state.connection !== "connected";
      if (selected === chat.id) pick.setAttribute("aria-current", "true");
      else pick.removeAttribute("aria-current");
    },
  })));
}
function refreshCatalogSideLabels(before, after) {
  if (before.size !== after.size) return false;
  for (const [parent, chats] of after) {
    const previous = before.get(parent);
    if (previous === chats) continue;
    // Adding, removing or moving a button can change the catalog's focus and scroll position.
    if (previous?.length !== chats.length || chats.some((chat, i) =>
      chat.id !== previous[i].id || chat.active !== previous[i].active))
      return false;
    const entry = $(`session-entry-${parent}`);
    if (entry?.catalogSearch) {
      const shown = filter === "working" ? chats.filter(chat => chat.active) : chats;
      updateCatalogSideChats(entry, parent, entry.catalogSearch.title, chats, shown, null);
    }
  }
  return true;
}
function updateRowTerminal(entry, thread, title) {
  const terminal = catalogTerminalState(thread);
  let control = entry.terminalShortcut;
  if (!terminal) {
    if (!control) return;
    if (document.activeElement === control) entry.querySelector(".session-row").focus({ preventScroll: true });
    control.remove();
    entry.terminalShortcut = null;
    delete entry.dataset.terminalState;
    return;
  }
  if (!control) {
    const { id } = thread, account = state.catalogAccount;
    control = el("button", "row-terminal");
    control.type = "button";
    control.setAttribute("aria-controls", "workspace-terminal");
    control.append(icon("terminal"));
    const current = () => {
      if (account !== state.catalogAccount || !control.isConnected ||
          control.closest("[hidden], [inert]") || !control.getClientRects().length) return null;
      return catalogTerminalState(sessionById(id)) ? (workspaceTerminal.sessionBell(id) ?? control) : null;
    };
    activateOnEnterRelease(control, () => {
      const row = entry.querySelector(".session-row");
      if (current() && currentCatalogResult(row) === row)
        workspaceTerminal.show(control, { existingFor: id, bellId: workspaceTerminal.sessionBell(id) });
    }, current);
    entry.querySelector(".row-more").before(control);
    entry.terminalShortcut = control;
  }
  if (entry.dataset.terminalState !== terminal) entry.dataset.terminalState = terminal;
  const bell = workspaceTerminal.sessionBell(thread.id);
  control.toggleAttribute("data-bell", Boolean(bell));
  const action = bell ? "Show ringing terminal for " : terminal === "closed" ? "Show closed terminal for " : "Show terminal for ";
  const label = action + title;
  if (control.title !== label) {
    control.title = label;
    control.setAttribute("aria-label", label);
  }
}
function updateRowTerminalMatches(entry, thread, title, query, match, terminals) {
  let group = entry.terminalMatches;
  if (!terminals?.length) {
    group?.remove();
    entry.terminalMatches = null;
    return;
  }
  if (!group) {
    group = entry.terminalMatches = el("div", "row-terminal-matches");
    group.setAttribute("role", "group");
    entry.insertBefore(group, entry.terminalBrowser ?? null);
  }
  group.setAttribute("aria-label", (filter === "ringing" ? "Ringing terminals for " : "Matching terminals for ") + title);
  renderTerminalChoices(group, entry, thread.id, title, query, match, terminals, filter === "ringing");
}
function renderTerminalChoices(group, entry, id, title, query, match, terminals, marked) {
  const account = state.catalogAccount, scope = filter;
  reconcile(group, terminals.map(item => ({
    key: item.number,
    version: [item, query, title, scope, marked],
    build() {
      const result = el("div", "row-terminal-match");
      const show = el("button", "terminal-match-show"), label = el("bdi");
      const text = el("span", "terminal-match-label");
      const programMatch = match && item.program && !match.test(item.name) && match.test(item.program);
      const number = isTerminalFilter(scope) && exactTerminalNumber(query);
      if (number === item.number) {
        const start = item.numberOffset, digits = String(number);
        appendSearchMatch(label, [item.label.slice(0, start), digits, item.label.slice(start + digits.length)]);
      } else markCatalogMatch(label, item.label, match);
      text.append(label);
      if (programMatch) {
        const program = el("small"), programName = el("bdi");
        markCatalogMatch(programName, item.program, match);
        program.append("Program ", programName);
        text.append(program);
      }
      show.append(icon("terminal"), text);
      const current = () => {
        if (filter !== scope || catalogQueryText().trim() !== query || state.catalogAccount !== account ||
            !result.isConnected || result.closest("[hidden], [inert]") || !result.getClientRects().length) return null;
        return catalogTerminalState(sessionById(id)) && item;
      };
      function activate(open) {
        const row = entry.querySelector(".session-row");
        if (current() && currentCatalogResult(row) === row && result.isConnected) open();
      }
      function bind(control, action, name, target, open) {
        control.type = "button";
        control.dataset.terminalMatch = action + "-" + item.number;
        control.setAttribute("aria-label", name + item.label + (programMatch ? " · Program " + item.program : "") + " for " + title);
        control.setAttribute("aria-controls", target);
        control.title = control.getAttribute("aria-label");
        activateOnEnterRelease(control, () => activate(() => open(control)), current);
        if (number === item.number && (action === "show" || action === "read"))
          control.openFromQuery = () => activate(() => open(catalogQueryInput));
        result.append(control);
      }
      bind(show, "show", "Show terminal ", "workspace-terminal", opener => {
        workspaceTerminal.show(opener, { existingFor: id, terminalMatch: item, bellId: marked ? item.bellId : undefined });
      });
      if (item.readable) {
        const read = el("button", "terminal-match-read", "Read");
        read.setAttribute("aria-haspopup", "dialog");
        bind(read, "read", "Read terminal output from ", "terminal-output-dialog", opener => {
          workspaceTerminal.readSessionOutput(id, {
            terminalMatch: item, bellId: marked ? item.bellId : undefined, ownerTitle: title,
            returnFocus: opener === catalogQueryInput ? () => catalogQueryInput : captureTerminalCatalogFocus(opener),
          });
        });
      }
      if (item.hasFolder) {
        const folders = el("button", "terminal-match-folders");
        folders.append(icon("folder"));
        folders.setAttribute("aria-haspopup", "dialog");
        bind(folders, "folders", "Show folders for terminal ", "terminal-folders-dialog", () => {
          workspaceTerminal.showSessionFolders(id, item.number, {
            terminalMatch: item, ownerTitle: title, returnFocus: captureTerminalCatalogFocus(folders),
          });
        });
      }
      const rename = el("button", "terminal-match-rename");
      rename.append(icon("edit-name"));
      rename.setAttribute("aria-haspopup", "dialog");
      rename.setAttribute("aria-keyshortcuts", "F2");
      function openRename(opener) {
        workspaceTerminal.renameSessionTerminal(id, {
          terminalMatch: item, ownerTitle: title, returnFocus: captureTerminalCatalogFocus(opener),
        });
      }
      bind(rename, "rename", "Rename terminal ", "terminal-name-dialog", () => openRename(rename));
      rename.title += " (F2)";
      result.addEventListener("keydown", event => {
        if (event.key !== "F2" || isCompositionKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) activate(() => openRename(event.target));
      });
      return result;
    },
  })));
}
function updateOwnerTerminalList(entry, thread, title, query, match, shells, visible) {
  const id = thread.id, expanded = browsedTerminalOwners.get(id) === filter;
  let browser = entry.terminalBrowser;
  const candidates = shells?.length > 1 && (filter === "terminals" || expanded);
  let others;
  if (candidates) {
    const shown = new Set(visible);
    others = shells.filter(item => !shown.has(item));
  }
  if (!others?.length) {
    browser?.remove();
    entry.terminalBrowser = null;
    return;
  }
  if (!browser) {
    browser = entry.terminalBrowser = el("div", "session-terminals-browser");
    const toggle = el("button", "session-terminals-toggle"), group = el("div", "row-terminal-matches");
    const pair = el("button", "session-terminal-pair");
    pair.type = "button";
    toggle.type = "button";
    toggle.append(icon("chevron"), el("span"));
    group.id = "owner-terminals-" + id;
    group.setAttribute("role", "group");
    toggle.setAttribute("aria-controls", group.id);
    browser.append(toggle, pair, group);
    entry.append(browser);
    const account = state.catalogAccount;
    const current = () => {
      if (account !== state.catalogAccount || !browser.isConnected || browser.closest("[hidden], [inert]") ||
          !toggle.getClientRects().length || !catalogTerminalState(sessionById(id)) ||
          workspaceTerminal.sessionTerminalCount(id) < 2 || browser.scope !== filter ||
          browser.query !== catalogQueryText().trim()) return null;
      return browser.action;
    };
    const pairKey = () => current()?.open && !pair.hidden ? workspaceTerminal.sessionPairKey(id) : undefined;
    activateOnEnterRelease(pair, () => {
      const key = pairKey(), row = entry.querySelector(".session-row");
      if (key && currentCatalogResult(row) === row) openCatalogTerminalPair(id, key, pair);
    }, pairKey);
    function toggleList() {
      const action = current(), row = entry.querySelector(".session-row");
      if (!action || currentCatalogResult(row) !== row || action !== current()) return;
      if (action.open) browsedTerminalOwners.delete(id);
      else browsedTerminalOwners.set(id, filter);
      catalogOptions = null;
      renderCatalog();
      (toggle.isConnected ? toggle : entry.querySelector(".row-more"))?.focus({ preventScroll: true });
    }
    activateOnEnterRelease(toggle, toggleList, current);
    browser.onkeydown = event => {
      if (event.key !== "Escape" || !browser.action?.open || event.altKey || event.ctrlKey || event.metaKey ||
          event.shiftKey || isCompositionKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggleList();
    };
  }
  const toggle = browser.firstElementChild, group = browser.lastElementChild;
  const pair = toggle.nextElementSibling, pairLabel = terminalPairLabel(shells.length);
  pair.hidden = !expanded;
  if (pair.textContent !== pairLabel) pair.textContent = pairLabel;
  pair.setAttribute("aria-label", pairLabel + " · " + title);
  pair.setAttribute("aria-controls", shells.length === 2 ? "workspace-terminal" : "terminal-pair-dialog");
  if (shells.length > 2) pair.setAttribute("aria-haspopup", "dialog");
  else pair.removeAttribute("aria-haspopup");
  const count = others.length;
  const label = count + (visible?.length ? " other terminal" : " terminal") + (count === 1 ? "" : "s");
  if (toggle.lastChild.textContent !== label) toggle.lastChild.textContent = label;
  toggle.setAttribute("aria-label", label + " for " + title);
  toggle.setAttribute("aria-expanded", String(expanded));
  group.setAttribute("aria-label", (visible?.length ? "Other terminals for " : "Terminals for ") + title);
  group.hidden = !expanded;
  if (!browser.action || browser.scope !== filter || browser.query !== query || browser.action.open !== expanded ||
      browser.action.count !== count) browser.action = { open: expanded, count };
  browser.scope = filter;
  browser.query = query;
  renderTerminalChoices(group, entry, id, title, query, match, expanded ? others : [], false);
}
function catalogSnippet(thread, key, draft, lastTurnFailed, match, title) {
  const raw = thread.latestPrompt === undefined && thread.lastMessage === undefined &&
    ccxBoot.openingCatalogRows?.has(thread.id) && client.waitingForInitialPreview(thread.id) && thread.preview?.trim();
  const label = raw && ccxBoot.promptPreviewLabel(raw);
  return {
    latestPrompt: thread.latestPrompt,
    promptAttachment: thread.latestPromptAttachment,
    lastMessage: thread.lastMessage,
    openingPreview: label && (label === raw || label !== title) ? ccxBoot.catalogLabel(label) : "",
    pairedPreview: Boolean(!match && !draft && !lastTurnFailed &&
      (key === "idle" || key === "saved") &&
      (thread.latestPrompt || thread.latestPromptAttachment) && thread.lastMessage),
  };
}
function updateCatalogRowSearch(node, thread, search) {
  const {
    title,
    operation,
    match,
    draftPreview,
    attachmentName,
    attachmentCount,
    savedMatch,
  } = search;
  const previous = node.catalogSearch;
  if (
    previous &&
    previous.match === match &&
    previous.title === title &&
    previous.fullTitle === search.fullTitle &&
    previous.branch === search.branch &&
    previous.preview === search.preview &&
    previous.operation === operation &&
    previous.latestPrompt === search.latestPrompt &&
    previous.promptAttachment === search.promptAttachment &&
    previous.lastMessage === search.lastMessage &&
    previous.openingPreview === search.openingPreview &&
    previous.pairedPreview === search.pairedPreview &&
    previous.projectName === search.projectName &&
    previous.directoryLabel === search.directoryLabel &&
    previous.model === search.model &&
    previous.provider === search.provider &&
    previous.statusText === search.statusText &&
    previous.failureReason === search.failureReason &&
    previous.savedMatch === savedMatch &&
    previous.question === search.question &&
    sameRowVersion(previous.draftPreview, draftPreview) &&
    previous.attachmentName === attachmentName &&
    previous.attachmentCount === attachmentCount
  )
    return;
  node.catalogSearch = search;
  if (previous?.title !== title || (node.hoveredTitle && previous?.fullTitle !== search.fullTitle)) {
    const label = node.querySelector(".row-title");
    label.title = node.hoveredTitle ? search.fullTitle : title;
  }
  if (previous?.title !== title) {
    node.querySelector(".row-pin").setAttribute(
      "aria-label",
      pinLabel(thread, title),
    );
    node.querySelector(".row-more").setAttribute(
      "aria-label",
      `Actions for ${title}`,
    );
  }
  if (
    match ||
    previous?.match ||
    (previous && previous.statusText !== search.statusText)
  ) {
    const row = node.querySelector(".session-row");
    const displayStatus = catalogStatus(thread);
    const [kind] = displayStatus;
    if (kind === "input" || kind === "approval") row.dataset.attention = kind;
    else delete row.dataset.attention;
    const badge = row.querySelector(":scope > .pill");
    const current = pill(
      thread,
      badge,
      displayStatus,
      match?.test(search.statusText) ? match : undefined,
    );
    if (current !== badge) badge.replaceWith(current);
  }
  const branchBadge = search.branch && node.querySelector(".row-branch");
  if (branchBadge) {
    if (previous && previous.branch !== search.branch) {
      branchBadge.title = `Recorded Git branch: ${search.branch}`;
      branchBadge.setAttribute("aria-label", branchBadge.title);
      branchBadge.firstElementChild.textContent = search.branch;
    }
    node.classList.toggle("show-row-branch", !match?.test(search.branch));
  }
  const failure = node.firstElementChild.querySelector(".row-last-failure");
  const failureMatches =
    failure && markCatalogMatch(failure, failedTurnLabel, match);
  const titleMatches = renderCatalogMatch(
    node.querySelector(".row-title > bdi"),
    title,
    search.titleParts,
  );
  const project = node.querySelector(".row-project");
  const path = project.lastElementChild;
  const label = search.directoryLabel;
  if (label !== previous?.directoryLabel) {
    project.classList.toggle("directory-parts", Boolean(label));
    if (label) {
      const prefix = el(
        "span",
        "directory-prefix",
        thread.cwd.slice(0, -label.suffix.length),
      );
      const accessible = el("span", "sr-only", thread.cwd);
      prefix.setAttribute("aria-hidden", "true");
      path.setAttribute("aria-hidden", "true");
      project.replaceChildren(accessible, prefix, path);
    } else {
      path.removeAttribute("aria-hidden");
      project.replaceChildren(path);
    }
  }
  const rawPath = thread.cwd || thread.id;
  const pathMatch = match?.exec(rawPath);
  const inlinePathMatch =
    !label ||
    (pathMatch &&
      label.display === label.suffix &&
      pathMatch.index === rawPath.length - label.suffix.length &&
      (!label.ending ||
        pathMatch[0].length <= label.suffix.length - label.ending.length));
  if (label?.ending) {
    if (
      label !== previous?.directoryLabel ||
      !path.classList.contains("directory-two-ends")
    ) {
      path.replaceChildren(
        el(
          "span",
          "directory-start",
          label.display.slice(0, -label.ending.length),
        ),
        el("span", "directory-end", label.ending),
      );
      path.classList.add("directory-two-ends");
    }
    if (inlinePathMatch || previous?.match) {
      markCatalogMatch(
        path.firstElementChild,
        label.display.slice(0, -label.ending.length),
        inlinePathMatch ? match : null,
      );
    }
  } else {
    path.classList.remove("directory-two-ends");
    markCatalogMatch(
      path,
      label?.display ?? rawPath,
      inlinePathMatch ? match : null,
      !label,
    );
  }
  const snippet = node.querySelector(".snippet");
  const pathExcerpt = pathMatch && !inlinePathMatch;
  // A title-only filter leaves the ordinary prompt and reply preview unchanged.
  const fields = match
    ? sessionSearchFields(thread, search.projectName, undefined, search.failureReason)
    : [];
  const caption = search.promptAttachment;
  const filePrompt = caption && thread.latestPrompt;
  const rawMatch = filePrompt && match && !match.test(caption) && match.test(filePrompt);
  let prompt = caption || thread.latestPrompt;
  if (rawMatch) prompt = filePrompt;
  else if (filePrompt && caption === search.fullTitle) prompt = "";
  const matchedPreview = pathExcerpt || savedMatch || (match && (
    match.test(thread.id) || fields.some(([, text]) => text && match.test(text)) ||
    [prompt, thread.lastMessage, search.question,
      attachmentName, operation].some(text => text && match.test(text))
  ));
  const plainPreview = !matchedPreview && [filter === "drafts", prompt, thread.lastMessage,
    search.promptAttachment, draftPreview, search.question, attachmentName, attachmentCount, operation, search.pairedPreview, search.openingPreview];
  if (plainPreview && sameRowVersion(snippet.plainPreview, plainPreview)) return;
  snippet.plainPreview = plainPreview;
  const lines = document.createDocumentFragment();
  if (pathExcerpt) {
    const line = el("span", "snippet-line directory-match");
    line.title = rawPath;
    const excerpt = el("bdi");
    excerpt.append(el("mark", "", pathMatch[0]));
    line.append(el("b", "", "Directory"), excerpt);
    lines.append(line);
  }
  if (search.question) {
    const line = el("span", "snippet-line row-question");
    const text = el("bdi");
    markCatalogMatch(text, search.question, match, true);
    line.append(el("b", "", "Question"), " ", text);
    line.title = search.question;
    lines.append(line);
  }
  let contextMatch = Boolean(pathExcerpt);
  for (const [label, text] of fields) {
    const failure = label === "Failure reason";
    const found = catalogTextMatch(text, match, failure ? "words" : true);
    if (!found) continue;
    contextMatch = true;
    const line = el("span", "snippet-line");
    if (failure) line.classList.add("failure-match");
    const preview = el("bdi");
    if (failure) appendSavedExcerpt(preview, text, found);
    else appendSearchMatch(preview, found.parts);
    line.append(el("b", "", label), preview);
    line.title = text;
    lines.append(line);
  }
  if (draftPreview) {
    const line = el("span", "snippet-line user");
    const preview = el("bdi");
    if (Array.isArray(draftPreview)) appendSearchMatch(preview, draftPreview);
    else preview.textContent = draftPreview;
    line.append(el("b", "", "Unsent"), preview);
    lines.append(line);
  }
  if (attachmentName) {
    const line = el("span", "snippet-line draft-attachment");
    const name = el("bdi");
    markCatalogMatch(name, attachmentName, match, true);
    line.append(icon("attach"), el("span", "sr-only", "Attachment "), name);
    if (attachmentCount > 1) {
      const count = el("span", "attachment-count", `+${attachmentCount - 1}`);
      count.title = `${attachmentCount} attachments`;
      line.append(count);
    }
    lines.append(line);
  }
  if (operation && (filter !== "drafts" || match?.test(operation))) {
    const progress = el("span", "snippet-line row-operation");
    markCatalogMatch(progress, operation, match, true);
    progress.title = operation;
    lines.append(progress);
  }
  for (const [label, text] of [
    ["You", prompt],
    ["Codex", thread.lastMessage],
  ]) {
    if (
      !text ||
      ((filter === "drafts" || operation || contextMatch || search.question) &&
        !match?.test(text)) ||
      (search.question && text === search.question)
    )
      continue;
    const line = el(
      "span",
      `snippet-line ${label === "You" ? "user" : "agent"}`,
    );
    const preview = el("bdi");
    if (label === "You" && caption && !rawMatch)
      preview.classList.add("prompt-attachment-caption");
    const found = catalogTextMatch(text, match, "compact-words");
    if (found) {
      appendSavedExcerpt(preview, text, found);
    } else if (label === "You" && caption) {
      preview.textContent = ccxBoot.catalogLabel(text);
    } else {
      const firstParagraph = text.trim().split(/\n\s*\n/, 1)[0];
      preview.textContent = firstParagraph.replace(/(\*\*|`)(.*?)\1/g, "$2");
    }
    line.append(el("b", "", label), preview);
    line.title = text;
    lines.append(line);
  }
  if (
    savedMatch === "id" ||
    (!titleMatches &&
      !pathMatch &&
      !failureMatches &&
      match?.test(thread.id) &&
      !lines.querySelector("mark"))
  ) {
    const id = el("span", "snippet-line");
    id.title = thread.id;
    const value = el("bdi");
    markCatalogMatch(value, thread.id, match, true);
    id.append(el("b", "", savedMatch === "id" ? "Exact ID" : "ID"), value);
    if (filter === "drafts") lines.append(id);
    else lines.replaceChildren(id);
  }
  if (
    savedMatch === "title" &&
    !titleMatches &&
    !pathMatch &&
    !failureMatches &&
    !lines.querySelector("mark")
  ) {
    const parts = catalogMatchParts(search.preview, match, true);
    const line = el("span", "snippet-line");
    if (parts) {
      const preview = el("bdi");
      appendSearchMatch(preview, parts);
      line.append(el("b", "", "Preview"), preview);
    } else line.textContent = "Saved title matched";
    lines.prepend(line);
  }
  const opening = !lines.childNodes.length && !failure && !match &&
    search.openingPreview;
  const sameOpening = opening && snippet.classList.contains("opening-excerpt") &&
    snippet.querySelector(".user bdi")?.dataset.excerpt === opening;
  if (!sameOpening) {
    snippet.classList.remove("opening-excerpt");
    snippet.classList.toggle("paired-preview", search.pairedPreview);
    snippet.replaceChildren(lines);
    if (opening) ccxBoot.appendOpeningExcerpt?.(snippet, opening);
  }
  const empty = !snippet.childNodes.length;
  node.classList.toggle("no-preview", empty && !failure);
  if (empty) snippet.append(el("span", "snippet-line empty-snippet", "—"));
  if (empty) snippet.removeAttribute("title");
  else {
    // Expose line descriptions on the stable hover target.
    snippet.title = Array.from(
      snippet.children,
      (line) => line.title || line.textContent,
    ).join("\n");
  }
}

function statusGroup(key) {
  return ["approval", "input", "error"].includes(key) ? "attention" : key;
}
const groupNames = {
  attention: "Needs you",
  working: "Working",
  idle: "Ready",
  saved: "Inactive",
  unknown: "Unknown",
  unread: "Unread",
  drafts: "Drafts",
};
const collapsedCatalogGroups = new Set();
let catalogAgentTurns, catalogAgentItems = [], catalogAgentRevision = 0;
function agentActivityRevision(turns) {
  if (turns !== catalogAgentTurns && !continuedItemOutput(catalogAgentTurns, turns)) {
    catalogAgentTurns = turns;
    const items = turns.flatMap(childItems);
    if (!sameRowVersion(items, catalogAgentItems)) catalogAgentRevision++;
    catalogAgentItems = items;
  }
  return catalogAgentRevision;
}
const catalogAgentTree = installSessionTree({
  list: $("session-list"), el, icon, reconcile, title: threadTitle, activate: activateOnEnterRelease,
  refresh() { catalogOptions = null; renderCatalog(); },
  openRingingTerminal(toggle, target, current) {
    if (frame) renderCatalog();
    if (current() !== target.bellId || !catalogTerminalState(sessionById(target.threadId))) return;
    const account = state.catalogAccount, visit = state.selectedId, fallback = captureTerminalCatalogFocus(toggle);
    workspaceTerminal.show(toggle, {
      existingFor: target.threadId, bellId: target.bellId,
      returnFocus() {
        if (accountResetting || state.catalogAccount !== account || state.selectedId !== visit || !catalogIsShown()) return;
        if (frame) renderCatalog();
        return toggle.isConnected && toggle.getClientRects().length ? toggle : fallback?.() ?? activeCatalogFilter();
      },
    });
  },
});
const collapsedFilteredGroups = new Set();
let previousFoldScope = "";
function catalogFoldScope(query) {
  return filter === "all" && !catalogDirectory && !catalogColor && !query
    ? ""
    : JSON.stringify([
        filter,
        catalogDirectory,
        catalogColor,
        draftsWithAttachments,
        query,
      ]);
}
function catalogGroupFolds(query = catalogQueryText().trim()) {
  const scope = catalogFoldScope(query);
  if (scope !== previousFoldScope) {
    collapsedFilteredGroups.clear();
    previousFoldScope = scope;
  }
  return scope ? collapsedFilteredGroups : collapsedCatalogGroups;
}
let previousCatalogQuery = null;
let rowsBeforeCatalogSearch;
let catalogMatch = null;
let catalogRowMatches;
// Replacing catalog metadata gives the row a new identity. Live fields are matched separately.
function matchesCatalogRow(thread, match) {
  const previous = catalogRowMatches.get(thread);
  if (previous !== undefined) return previous;
  const matches = [
    threadTitle(thread), thread.preview,
    thread.name && thread.preview?.startsWith('Attached file "') && ccxBoot.promptPreviewLabel(thread.preview),
    agentName(thread), thread.id, thread.cwd,
    recordedGitBranch(thread.gitInfo), thread.model, thread.modelProvider,
    thread.latestPromptAttachment, thread.latestPrompt, thread.lastMessage,
  ].some(text => typeof text === "string" && match.test(text));
  catalogRowMatches.set(thread, matches);
  return matches;
}
const catalogViewKey = "codex-web-catalog-view";
let gatewayCatalogReload, updateCatalogReload;
window.addEventListener("codex:before-reconnect-reload", (event) => {
  if (!event.cancelable || sessionWindow || state?.selectedId) return;
  captureCatalogPosition();
  // Later listeners can cancel the gateway's replacement to protect unsaved work.
  queueMicrotask(() => {
    gatewayCatalogReload = event.defaultPrevented
      ? undefined
      : window.navigation?.currentEntry?.id;
  });
});
function rememberCatalogView(bookmark = lastCatalogPosition, atTop) {
  if (sessionWindow || accountResetting) return;
  try {
    const query = catalogQueryText();
    const validQuery = !catalogQueryLink(query)?.error;
    const selection = bookmarkSelection();
    const position =
      !state?.selectedId &&
      bookmark?.owner === savedFilterOwner &&
      bookmark?.scope === catalogReturnScope()
        ? bookmark
        : undefined;
    sessionStorage.setItem(
      catalogViewKey,
      JSON.stringify({
        openingEntry: state?.catalogStatus === "ready" && !state.selectedId &&
          !bookmark && !selection && !sessionSelection.mode && !sessionSelection.count &&
          !catalogFoldScope(query) &&
          catalogGrouping === "recent" && !collapsedCatalogGroups.size && !lastAppliedViewName &&
          client.catalogPageLimit === THREAD_PAGE && !document.querySelector('#session-list [data-pin-scope="device"]') &&
          (atTop ?? !$("catalog").scrollTop)
            ? window.navigation?.currentEntry?.id : undefined,
        position,
        selection,
        gatewayReload: gatewayCatalogReload,
        updateReload: selection ? updateCatalogReload : undefined,
        grouping: catalogGrouping,
        filter,
        draftsWithAttachments,
        directory: catalogDirectory,
        filterOwner:
          position || catalogFoldScope(query) || lastAppliedViewName ||
          recentDirectoryFilters.size || collapsedCatalogGroups.size || catalogGrouping !== "recent"
            ? savedFilterOwner
            : undefined,
        lastAppliedViewName,
        recentDirectoryIds: [...recentDirectoryFilters.keys()],
        color: catalogColor,
        query: validQuery ? query : "",
        collapsed: [...collapsedCatalogGroups],
        collapsedFiltered:
          validQuery && previousFoldScope === catalogFoldScope(query.trim())
            ? [...collapsedFilteredGroups]
            : [],
      }),
    );
  } catch {
    // The view still works when tab storage is unavailable.
  }
}
function restoreCatalogView() {
  if (sessionWindow) return;
  try {
    const type = performance.getEntriesByType("navigation")[0]?.type;
    const view = JSON.parse(sessionStorage.getItem(catalogViewKey));
    if (!view) return;
    const activation = window.navigation?.activation;
    const gatewayReload =
      !launchThread &&
      typeof view.gatewayReload === "string" &&
      activation?.navigationType === "replace" &&
      activation.from?.id === view.gatewayReload;
    const selection = view.selection;
    const selectionReload =
      selection &&
      typeof selection.entry === "string" &&
      selection.entry === activation?.from?.id &&
      (activation.navigationType === "reload" ||
        (activation.navigationType === "replace" &&
          (view.gatewayReload === selection.entry ||
            view.updateReload === selection.entry))) &&
      typeof selection.route === "string" &&
      selection.route === catalogSelectionRoute() &&
      typeof selection.scope === "string" &&
      typeof selection.owner === "string" &&
      /^[a-f0-9]{64}$/.test(selection.owner) &&
      typeof selection.mode === "boolean" &&
      Array.isArray(selection.ids) &&
      eligibleReloadSelection(selection.ids, selection.mode) &&
      selection.ids.every(
        (id) => typeof id === "string" && sessionIdPattern.test(id),
      );
    if (selectionReload) reloadedSelection = selection;
    if (
      type !== "reload" &&
      type !== "back_forward" &&
      !gatewayReload &&
      !selectionReload
    ) {
      sessionStorage.removeItem(catalogViewKey);
      return;
    }
    const position = view.position;
    const lookup = validCatalogLookup(position?.lookup, view.query);
    const hasRow =
      sessionIdPattern.test(position?.id) &&
      Number.isFinite(position.top) &&
      position.top >= 0 &&
      Number.isSafeInteger(position.limit) &&
      position.limit >= THREAD_PAGE &&
      position.limit % THREAD_PAGE === 0 &&
      [position.before, position.after].every(
        (id) => id === undefined || sessionIdPattern.test(id),
      );
    if (
      (type === "reload" || gatewayReload || selectionReload) &&
      !launchThread &&
      typeof position?.scope === "string" &&
      /^[a-f0-9]{64}$/.test(position.owner) &&
      (hasRow || (position.id === undefined && lookup?.owner === position.owner))
    ) {
      lastCatalogPosition = {
        ...position,
        lookup: lookup?.owner === position.owner ? lookup : null,
      };
      reloadCatalogPosition = true;
    }
    if (
      [...groupingSelect.options].some(
        (o) => !o.disabled && o.value === view.grouping,
      )
    ) {
      catalogGrouping = groupingSelect.value = view.grouping;
    }
    if (
      [...$("filters").querySelectorAll("button")].some(
        (b) => b.dataset.filter === view.filter,
      )
    )
      filter = view.filter;
    draftsWithAttachments =
      filter === "drafts" && view.draftsWithAttachments === true;
    catalogDirectory = typeof view.directory === "string" ? view.directory : "";
    savedFilterOwner =
      typeof view.filterOwner === "string" &&
      /^[a-f0-9]{64}$/.test(view.filterOwner)
        ? view.filterOwner
        : null;
    if (savedFilterOwner && typeof view.lastAppliedViewName === "string")
      lastAppliedViewName = view.lastAppliedViewName;
    if (!savedFilterOwner) unverifiedDirectory = catalogDirectory;
    if (Array.isArray(view.recentDirectoryIds)) {
      for (const id of view.recentDirectoryIds.slice(0, RECENT_DIRECTORY_LIMIT))
        if (typeof id === "string" && sessionIdPattern.test(id))
          recentDirectoryFilters.set(id, null);
    }
    if (view.color === "any" || view.color === "none" || SESSION_COLORS.includes(view.color))
      catalogColor = view.color;
    if (typeof view.query === "string") {
      if (catalogQueryLink(view.query)?.error) {
        view.query = "";
        sessionStorage.setItem(catalogViewKey, JSON.stringify(view));
      }
      setCatalogQuery(view.query);
    }
    const query = catalogQueryText().trim();
    previousFoldScope = catalogFoldScope(query);
    for (const [keys, set] of [
      [view.collapsed, collapsedCatalogGroups],
      [
        view.collapsedFiltered ?? (query && view.collapsedSearch),
        collapsedFilteredGroups,
      ],
    ]) {
      if (Array.isArray(keys))
        for (const key of keys) if (typeof key === "string") set.add(key);
    }
  } catch {
    // A stale view cannot prevent opening the session list.
  }
}
restoreCatalogView();
// A reload can start before the browser delivers the last scroll event.
$("catalog").addEventListener(
  "scroll",
  () => {
    captureCatalogPosition();
    const anchor = previewReadingAnchor;
    const catalog = $("catalog");
    if (anchor && anchor.scroll !== catalog.scrollTop) {
      const row = $(anchor.id);
      if (
        !row ||
        previewReaderScrolled(anchor, catalog, catalogRowTop(row, catalog))
      )
        previewReadingAnchor = null;
    }
  },
  { passive: true },
);
window.navigation?.addEventListener("navigate", (event) => {
  catalogDeparture = undefined;
  if (
    event.navigationType === "reload" ||
    (event.navigationType === "replace" && !event.destination.sameDocument)
  ) {
    captureCatalogPosition();
    catalogDeparture = event;
  }
});
if (!sessionWindow) {
  // A browser-initiated reload can skip the Navigation API's navigate event.
  window.addEventListener(
    "beforeunload",
    () => {
      captureCatalogPosition();
      departingCatalogView = {
        position: lastCatalogPosition ?? null,
        atTop: state?.catalogStatus === "ready" && !state.selectedId &&
          !lastCatalogPosition && !$("catalog").scrollTop,
      };
    },
    { passive: true },
  );
  window.addEventListener("pageshow", () => {
    catalogViewHidden = false;
    departingCatalogView = undefined;
    catalogDeparture = undefined;
  });
}
function qualifyProjectGroups(groups) {
  const byName = new Map();
  for (const group of groups.values()) {
    if (!byName.has(group.label)) byName.set(group.label, []);
    byName.get(group.label).push(group);
  }
  const used = new Set(byName.keys());
  for (const [name, peers] of byName) {
    if (peers.length < 2) continue;
    const ids = peers.map((group) => group.projectId).filter(Boolean);
    const tails = ids.map((id) => id.slice(-8));
    const distinct = new Set(tails).size === tails.length;
    const prefixes = new Set(),
      repeated = new Set();
    for (const id of ids) {
      const prefix = id.slice(0, 8);
      if (prefixes.has(prefix)) repeated.add(prefix);
      prefixes.add(prefix);
    }
    for (const group of peers) {
      if (!group.projectId) continue;
      const id = group.projectId;
      let suffix = distinct ? id.slice(-8) : id;
      if (used.has(`${name} · ${suffix}`)) suffix = id;
      while (used.has(`${name} · ${suffix}`)) suffix += ` · ${id}`;
      group.suffix = suffix;
      used.add(`${name} · ${suffix}`);
    }
    for (const group of peers) {
      const prefix = group.projectId?.slice(0, 8);
      if (!group.suffix || group.suffix.length <= 8 || repeated.has(prefix))
        continue;
      const compactName = `${name} · ${prefix}`;
      if (!used.has(compactName)) {
        group.visibleId = prefix;
        used.add(compactName);
      }
    }
  }
}

let branchTails;
function labelBranchGroups(groups) {
  const literal = groups.get("branch/Pinned");
  if (literal && groups.has("pinned")) literal.label = "Pinned (Git branch)";
  if (
    branchTails?.size === groups.size &&
    [...groups.keys()].every((key) => branchTails.has(key))
  ) {
    for (const [key, group] of groups) group.branchTail = branchTails.get(key);
    return;
  }
  const byTip = new Map();
  for (const [key, group] of groups) {
    if (!key.startsWith("branch/")) continue;
    const tip = group.label.split("/").at(-1);
    if (!byTip.has(tip)) byTip.set(tip, []);
    byTip.get(tip).push(group);
  }
  for (const peers of byTip.values()) {
    if (peers.length < 2) continue;
    const labels = directoryLabels(peers.map((group) => group.label));
    const suffixes = distinctiveDirectorySuffixes(labels);
    for (const group of peers)
      group.branchTail =
        suffixes.get(group.label)?.suffix ?? labels.get(group.label);
  }
  branchTails = new Map(
    Array.from(groups, ([key, group]) => [key, group.branchTail]),
  );
}

function distinctGroupLabel(name, suffix, visibleId, branchTail) {
  if (branchTail) {
    const label = el("bdi", "group-label branch-group-label");
    const prefix = name.slice(0, name.length - branchTail.length);
    if (prefix) label.append(el("span", "branch-label-prefix", prefix));
    label.append(el("bdi", "branch-label-tail", branchTail));
    return label;
  }
  const label = el("span", "group-label project-group-label");
  const tail = suffix ? null : /^(.*?[\s/_.-]+)([^\s/_.-]+)$/su.exec(name);
  if (suffix || tail) {
    label.append(
      el("bdi", "project-label-prefix", suffix ? `${name} · ` : tail[1]),
    );
  }
  const end = el("span", suffix ? "project-label-id" : "project-label-end");
  end.append(el("bdi", "", suffix || tail?.[2] || name));
  if (visibleId && visibleId !== suffix) {
    end.classList.add("project-label-full-id");
    const compact = el("span", "project-label-id project-label-compact-id");
    compact.append(el("bdi", "", visibleId));
    label.append(compact);
  }
  label.append(end);
  return label;
}

function catalogDayLabel(date, today, yesterday) {
  if (!date) return "Unknown date";
  const label = localDateLabel(date, today);
  if (date.toDateString() === today.toDateString()) return `Today · ${label}`;
  if (date.toDateString() === yesterday.toDateString())
    return `Yesterday · ${label}`;
  return label;
}

function catalogEntries(
  visible,
  grouping,
  collapsed,
  exactId,
  preferredPreviews,
) {
  const choices = [];
  const groups = new Map();
  const today = grouping === "day" ? new Date(Date.now()) : null;
  const yesterday = today && new Date(today);
  if (yesterday) yesterday.setDate(yesterday.getDate() - 1);
  let exact;
  for (const { thread, row, group, color, branch, needsResponse } of visible) {
    if (thread.id === exactId) {
      preferredPreviews?.add(row.key);
      exact = row;
      continue;
    }
    let label, key, swatch, lastActive;
    if (thread.isPinned) {
      key = "pinned";
      label = "Pinned";
    } else if (grouping === "recent" || creationOrder(grouping)) {
      key = grouping;
      label = grouping === "recent" ? "Recent" : groupingSelect.selectedOptions[0].textContent;
    } else if (grouping === "day") {
      lastActive = recency(thread);
      const date = lastActive == null ? null : new Date(lastActive * 1000);
      key = `day/${date?.toDateString() ?? "unknown"}`;
      label = groups.get(key)?.label ?? catalogDayLabel(date, today, yesterday);
    } else if (grouping === "status") {
      key = group;
      label = groupNames[key];
    } else if (grouping === "color") {
      key = `color/${color ?? "none"}`;
      label = color ? color[0].toUpperCase() + color.slice(1) : "No color";
      swatch = color;
    } else if (grouping === "model") {
      label = thread.model || "Unknown model";
      key = `model/${label}`;
    } else if (grouping === "branch") {
      key = branch ? `branch/${branch}` : "branch";
      label = branch || "No recorded branch";
    } else if (grouping === "project" && thread.projectId) {
      label =
        client.projectName(thread.projectId) ||
        thread.cwd ||
        "Unknown directory";
      key = `project/${thread.projectId}`;
    } else {
      label = thread.cwd || "Unknown directory";
      key = `directory/${label}`;
    }
    if (!groups.has(key))
      groups.set(key, {
        label,
        swatch,
        lastActive,
        rows: [],
        waiting: 0,
        projectId: key.startsWith("project/") ? thread.projectId : null,
      });
    const section = groups.get(key);
    if (label < section.label) section.label = label;
    section.rows.push(row);
    if (needsResponse) section.waiting++;
  }
  if (filter === "drafts" && grouping === "recent" && draftEdits.size)
    groups.get("recent")?.rows.sort(
      (left, right) =>
        (draftEdits.get(right.key) ?? 0) - (draftEdits.get(left.key) ?? 0),
    );
  if (grouping === "project") qualifyProjectGroups(groups);
  if (grouping === "branch") labelBranchGroups(groups);
  else branchTails = undefined;
  const showHeadings = (grouping !== "recent" && !creationOrder(grouping)) || groups.has("pinned");
  const order = Object.keys(groupNames);
  const entries = [...groups]
    .sort(([a, left], [b, right]) => {
      if (a === "pinned" || b === "color/none" || b === "branch") return -1;
      if (b === "pinned" || a === "color/none" || a === "branch") return 1;
      if (grouping === "status") return order.indexOf(a) - order.indexOf(b);
      if (grouping === "day")
        return (right.lastActive ?? -Infinity) - (left.lastActive ?? -Infinity);
      return (
        left.label.localeCompare(right.label) ||
        (left.suffix || "").localeCompare(right.suffix || "")
      );
    })
    .flatMap(([key, section]) => {
      const { label: base, suffix, visibleId, branchTail, rows, swatch, waiting, projectId } =
        section;
      const expanded = !showHeadings || !collapsed.has(key) ||
        Boolean(revealedDecision && rows.some((row) => row.key === revealedDecision.id));
      if (expanded && preferredPreviews) {
        for (const row of rows) preferredPreviews.add(row.key);
      }
      const entries = expanded ? rows : rows.map((row) => ({
        ...row, update: (node) => row.update(node, false),
      }));
      if (!showHeadings) return entries;
      const directory = key.startsWith("directory/");
      const branch = key.startsWith("branch/");
      const label = suffix ? `${base} · ${suffix}` : base;
      const name = directory
        ? (catalogDirectories().get(label) ?? label)
        : label;
      choices.push({
        id: key,
        title: directory ? directoryPathText(name) : base,
        detail:
          suffix ||
          (directory && label !== name ? directoryPathText(label) : ""),
        count: rows.length,
        waiting,
        expanded,
      });
      const heading = {
        key: `group/${key}`,
        version: [label, name, suffix, visibleId, branchTail],
        build() {
          const item = el("li", "group-row");
          const h2 = el("h2");
          const toggle = el("button", "group-toggle");
          toggle.type = "button";
          toggle.dataset.group = key;
          if (directory || projectId || branch) toggle.title = label;
          const chevron = el("span", "group-chevron");
          const count = el("span", "group-count");
          if (key === "working" || key === "idle") {
            count.classList.add("pill");
            count.dataset.status = key;
          }
          toggle.append(
            chevron,
            projectId || branch
              ? distinctGroupLabel(base, suffix, visibleId, branchTail)
              : el("span", "group-label", name),
            el("span", "group-waiting"),
            count,
          );
          if (swatch) {
            const marker = el("span", "session-color-swatch");
            marker.dataset.color = swatch;
            marker.setAttribute("aria-hidden", "true");
            chevron.after(marker);
          }
          h2.append(toggle);
          const select = el("label", "group-select");
          select.hidden = true;
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.setAttribute("aria-label", `Select sessions in ${label}`);
          select.title = checkbox.getAttribute("aria-label");
          select.append(checkbox);
          item.append(h2, select);
          if (projectId) {
            const browse = button("", "group-browse", () =>
              showProjectSessions(projectId),
            );
            browse.append(icon("search"));
            browse.title = "Browse project sessions";
            browse.setAttribute("aria-label", browse.title);
            browse.setAttribute("aria-description", label);
            browse.setAttribute("aria-haspopup", "dialog");
            item.append(browse);
          }
          return item;
        },
        update(item) {
          const toggle = item.querySelector("button");
          const controls = rows
            .map((row) => `session-entry-${row.key}`)
            .join(" ");
          if (toggle.getAttribute("aria-controls") !== controls)
            toggle.setAttribute("aria-controls", controls);
          if (toggle.getAttribute("aria-expanded") !== String(expanded))
            toggle.setAttribute("aria-expanded", String(expanded));
          const count = String(rows.length);
          if (toggle.lastElementChild.textContent !== count)
            toggle.lastElementChild.textContent = count;
          const badge = toggle.querySelector(".group-waiting");
          const pending = !expanded && waiting ? `${waiting} waiting` : "";
          if (badge.textContent !== pending) badge.textContent = pending;
          const description = `${label}, ${count} ${rows.length === 1 ? "session" : "sessions"}${pending ? `, ${pending} for input or approval` : ""}`;
          if (toggle.getAttribute("aria-label") !== description)
            toggle.setAttribute("aria-label", description);
        },
      };
      return [heading, ...entries];
    });
  if (exact) entries.unshift(exact);
  catalogGroupChoices = choices;
  return entries;
}
function activeCatalogFilter() {
  return [
    ...$("filters").querySelectorAll('[aria-pressed="true"], select'),
  ].find((control) => control.getClientRects().length);
}

// Follow the previous visible order when a live filter drops the focused row.
function adjacentCatalogRow(list, order, id) {
  let preceding = null;
  let passed = false;
  for (const key of order) {
    if (key === id) {
      passed = true;
      continue;
    }
    const entry = $(`session-entry-${key}`);
    if (!entry || entry.hidden) continue;
    if (passed) return entry.querySelector(".session-row");
    preceding = entry;
  }
  return (
    preceding || list.querySelector(".session-entry:not([hidden])")
  )?.querySelector(".session-row");
}

function catalogFocusTarget(list, order, id, control = ".session-row") {
  const entry = $(`session-entry-${id}`);
  if (entry?.hidden)
    return list.querySelector(
      `.group-toggle[aria-controls~="${CSS.escape(entry.id)}"]`,
    );
  if (control === ".agent-waiting-open" && entry?.agentBranch)
    return entry.agentBranch.waitingButton || entry.agentBranch.firstElementChild;
  return (
    entry?.querySelector(control) ||
    entry?.querySelector(".session-row") ||
    adjacentCatalogRow(list, order, id) ||
    activeCatalogFilter()
  );
}

function catalogRowControl(opener) {
  if (opener?.matches(".catalog-side-chat")) return `[data-side-id="${CSS.escape(opener.dataset.sideId)}"]`;
  if (opener?.matches(".agent-branch-toggle")) return ".agent-branch-toggle";
  if (opener?.matches(".agent-waiting-open")) return ".agent-waiting-open";
  if (opener?.matches(".session-terminals-toggle")) return ".session-terminals-toggle";
  if (opener?.matches(".session-terminal-pair")) return ".session-terminal-pair";
  const terminal = opener?.dataset.terminalMatch;
  if (terminal) return `[data-terminal-match="${CSS.escape(terminal)}"]`;
  return [".row-terminal", ".row-more", ".row-pin", ".session-row"].find(key => opener?.matches(key));
}
function captureTerminalCatalogFocus(opener) {
  const list = $("session-list");
  const entry = opener?.closest(".session-entry");
  if (!entry || entry.parentElement !== list) return;
  const id = entry.querySelector(".session-row")?.dataset.threadId;
  const selector = catalogRowControl(opener);
  if (!id || !selector) return;
  const account = state.catalogAccount, visit = state.selectedId;
  const scope = catalogReturnScope(), order = sessionSelection.visibleOrder;
  return () => {
    if (accountResetting || account !== state.catalogAccount || visit !== state.selectedId || !catalogIsShown()) return;
    if (frame) renderCatalog();
    if (catalogOwner !== account) return;
    const live = $(`session-entry-${id}`);
    const sameList = scope !== null && scope === catalogReturnScope();
    const anchor = (live || sameList) ? catalogFocusTarget(list, order, id) : activeCatalogFilter();
    const control = anchor?.closest(".session-entry")?.querySelector(selector);
    const target = control?.matches(':enabled:not([aria-disabled="true"])') && control.getClientRects().length
      ? control : (anchor ?? activeCatalogFilter());
    if (target && (!live || live.hidden) && !browsingCatalogByScroll) {
      const box = target.getBoundingClientRect();
      if (!target.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)))
        positionCatalogRow(target, ($("catalog").clientHeight - box.height) / 2);
    }
    return target;
  };
}

function catalogReturnScope() {
  const query = catalogQueryText();
  if (catalogQueryLink(query)?.error) return null;
  return JSON.stringify([
    filter,
    catalogGrouping,
    query,
    catalogDirectory,
    catalogColor,
    draftsWithAttachments,
  ]);
}
function visibleSession(entry, direction) {
  while (entry && (entry.hidden || !entry.classList.contains("session-entry")))
    entry = entry[direction];
  return entry?.querySelector(".session-row[data-thread-id]");
}
function catalogLookupBookmark() {
  const search = client.catalogSearch;
  if (!search?.ids.size || search.query !== catalogQueryText().trim()) return;
  return {
    kind: search.kind,
    limit: search.kind === "title" ? Math.max(THREAD_PAGE, search.limit) : 1,
  };
}
function validCatalogLookup(lookup, term) {
  if (!lookup || typeof term !== "string" || !term.trim()) return null;
  const query = term.trim();
  const link = catalogQueryLink(query);
  const kind = link ? "link" : exactSessionId(query) ? "id" : "title";
  return !link?.error &&
    !link?.links &&
    lookup.kind === kind &&
    /^[a-f0-9]{64}$/.test(lookup.owner) &&
    (kind === "title"
      ? Number.isSafeInteger(lookup.limit) &&
        lookup.limit >= THREAD_PAGE &&
        lookup.limit % THREAD_PAGE === 0
      : lookup.limit === 1)
    ? lookup
    : null;
}
function captureCatalogPosition() {
  // Teardown can scroll a still-connected list after the navigation starts.
  if (
    catalogViewHidden ||
    (catalogDeparture &&
      !catalogDeparture.defaultPrevented &&
      !catalogDeparture.signal.aborted) ||
    document.hidden ||
    sessionWindow ||
    state?.connection !== "connected" ||
    state.selectedId ||
    reloadCatalogPosition ||
    pendingCatalogReturn?.scrollOnly
  )
    return;
  const catalog = $("catalog");
  if (!catalog.clientHeight || $("dialog").open) return;
  const lookup = catalogLookupBookmark();
  if (!catalog.scrollTop && !lookup) {
    lastCatalogPosition = null;
    return;
  }
  const scope = catalogReturnScope();
  if (!scope) return;
  if (!savedFilterOwner) {
    if (!filterOwnerCheck) checkFilterOwner(true);
    return;
  }
  const position = { scope, owner: savedFilterOwner };
  if (lookup) position.lookup = { ...lookup, owner: savedFilterOwner };
  if (!catalog.scrollTop) {
    lastCatalogPosition = position;
    return;
  }
  const bounds = catalog.getBoundingClientRect();
  const anchor = catalogScrollAnchor();
  if (!anchor) return;
  const row = visibleSession(anchor.row, "nextElementSibling");
  if (!row) return;
  const top = row.getBoundingClientRect().top - bounds.top;
  if (top < 0 || top >= catalog.clientHeight) return;
  const entry = row.closest(".session-entry");
  lastCatalogPosition = {
    ...position,
    id: row.dataset.threadId,
    top,
    limit: client.catalogPageLimit,
    before: visibleSession(entry.previousElementSibling, "previousElementSibling")
      ?.dataset.threadId,
    after: visibleSession(entry.nextElementSibling, "nextElementSibling")
      ?.dataset.threadId,
  };
}

function catalogReturnId(control) {
  const data = control?.dataset;
  return data?.sideId || data?.threadId || data?.linkTarget;
}
function catalogSideControl(entry, id) {
  return id && entry?.querySelector(`.catalog-side-chat[data-side-id="${CSS.escape(id)}"]:enabled`);
}
function rememberCatalogRow(id, sideId) {
  const catalog = $("catalog");
  const entry = $(`session-entry-${id}`);
  const side = catalogSideControl(entry, sideId);
  const row = side || entry?.querySelector(".session-row");
  const bounds = row?.getBoundingClientRect();
  if (!bounds?.height) return null;
  const top = bounds.top - catalog.getBoundingClientRect().top;
  if (top + bounds.height <= 0 || top >= catalog.clientHeight) return null;
  const scope = catalogReturnScope();
  const saved = {
    id,
    account: state.catalogAccount,
    top,
    sideId: side?.dataset.sideId,
    order: sessionSelection.visibleOrder,
    bookmark: scope && {
      id,
      top,
      scope,
      sideId: side?.dataset.sideId,
      limit: client.catalogPageLimit,
      before: visibleSession(entry.previousElementSibling, "previousElementSibling")?.dataset.threadId,
      after: visibleSession(entry.nextElementSibling, "nextElementSibling")?.dataset.threadId,
    },
  };
  const lookup = catalogLookupBookmark();
  if (saved.bookmark && lookup && filterOwnerCheck) {
    const check = filterOwnerCheck;
    const remember = (owner) => {
      if (check !== filterOwnerCheck || !/^[a-f0-9]{64}$/.test(owner)) return;
      saved.bookmark.lookup = { ...lookup, owner };
      if (catalogReturn === saved && history.state?.catalogReturn?.id === id)
        history.replaceState(
          { ...history.state, catalogReturn: saved.bookmark },
          "",
        );
    };
    check.then(remember);
  }
  return saved;
}

function restoreCatalogRow(id) {
  const saved = catalogReturn;
  catalogReturn = null;
  if (catalogReturnInteraction) return;
  if (saved?.destination === id) id = saved.id;
  if (
    saved?.id === id &&
    !saved.order &&
    Number.isFinite(saved.top) &&
    Number.isSafeInteger(saved.limit) &&
    saved.limit > 0 &&
    [saved.before, saved.after].every(
      (n) =>
        n === undefined || (typeof n === "string" && sessionIdPattern.test(n)),
    ) &&
    typeof saved.scope === "string" &&
    saved.scope === catalogReturnScope()
  ) {
    pendingCatalogReturn = {
      id,
      top: saved.top,
      limit: saved.limit,
      before: saved.before,
      after: saved.after,
      sideId: exactSessionId(saved.sideId),
      scope: saved.scope,
      account: state.catalogAccount,
      lookup: validCatalogLookup(saved.lookup, catalogQueryText()),
    };
    $("catalog-title").focus({ preventScroll: true });
    resumeCatalogReturn();
    return;
  }
  const target = focusCatalogRow(id, saved?.order ? saved : null);
  if (
    saved?.order &&
    saved.id === id &&
    saved.account === state.catalogAccount &&
    saved.bookmark?.scope === catalogReturnScope() &&
    target.matches(".session-row, .catalog-side-chat") &&
    document.activeElement === target
  ) {
    const returning = {
      ...saved.bookmark,
      account: saved.account,
      focusedId: catalogReturnId(target),
    };
    pendingCatalogReturn = returning;
    settleCatalogReturn(returning);
  }
}

async function restoreCatalogLookup(saved) {
  const { kind, limit, owner } = saved.lookup;
  saved.loading = true;
  try {
    if (!saved.currentTab && (await checkFilterOwner(true)) !== owner) {
      if (pendingCatalogReturn === saved) pendingCatalogReturn = null;
      return;
    }
    const query = catalogQueryText().trim();
    const link = catalogQueryLink(query);
    while (
      pendingCatalogReturn === saved &&
      !state.selectedId &&
      saved.account === state.catalogAccount &&
      saved.scope === catalogReturnScope()
    ) {
      const page = client.catalogSearch;
      if (
        page &&
        (page.kind !== kind ||
          page.query !== query ||
          kind !== "title" ||
          page.status !== "more" ||
          page.limit >= limit)
      )
        break;
      const before = page?.limit;
      await loadCatalogLookup(query, link);
      if (client.catalogSearch?.limit === before) break;
    }
  } finally {
    saved.lookup = null;
    saved.loading = false;
    schedule();
  }
}

function resumeCatalogReturn() {
  const saved = pendingCatalogReturn;
  if (!saved) return;
  if (
    state.selectedId ||
    state.catalogAccount !== saved.account ||
    saved.scope !== catalogReturnScope() ||
    state.connection !== "connected" ||
    state.catalogStatus === "error"
  ) {
    pendingCatalogReturn = null;
    return;
  }
  if (saved.focusedId) {
    settleCatalogReturn(saved);
    return;
  }
  if (
    state.catalogStatus !== "ready" ||
    client.catalogFilterStatus === "loading" ||
    saved.loading
  )
    return;
  if (saved.lookup) {
    void restoreCatalogLookup(saved);
    return;
  }
  if (!saved.id) {
    pendingCatalogReturn = null;
    return;
  }
  const entry = $(`session-entry-${saved.id}`);
  const nearby = [saved.before, saved.after].every(
    (id) => !id || $(`session-entry-${id}`),
  );
  const depth = client.catalogPageLimit;
  if (
    !entry?.hidden &&
    depth < saved.limit &&
    client.hasMoreCatalogThreads &&
    !moreSessions.hidden &&
    depth !== saved.lastLimit &&
    (!entry || !nearby || needsCatalogReturnDepth(entry, saved))
  ) {
    saved.lastLimit = depth;
    saved.loading = true;
    client
      .loadMoreCatalogThreads(saved.limit - depth)
      .catch(() => {
        if (pendingCatalogReturn === saved) pendingCatalogReturn = null;
      })
      .finally(() => {
        saved.loading = false;
        schedule();
      });
    return;
  }
  if (saved.sideId && !entry?.hidden && !catalogSideControl(entry, saved.sideId)) {
    // A reloaded catalog can paint the parent before its verified side links arrive.
    const pending = client.pendingRecentSides(saved.id);
    if (pending) {
      saved.loading = true;
      pending.finally(() => {
        if (pendingCatalogReturn !== saved) return;
        saved.loading = false;
        schedule();
      });
      return;
    }
  }
  saved.loading = true;
  const order = [saved.before, saved.id, saved.after].filter(Boolean);
  const target = saved.scrollOnly
    ? [saved.id, saved.after, saved.before]
        .map((id) => id && $(`session-entry-${id}`))
        .find((row) => row && !row.hidden)?.querySelector(".session-row")
    : focusCatalogRow(saved.id, { ...saved, order });
  if (!target?.matches(".session-row, .catalog-side-chat")) {
    if (saved.scrollOnly) lastCatalogPosition = null;
    pendingCatalogReturn = null;
    return;
  }
  saved.focusedId = catalogReturnId(target);
  settleCatalogReturn(saved);
}

function needsCatalogReturnDepth(entry, saved) {
  // Loaded sessions can include both neighbors without enough scroll range to restore the row.
  const row = catalogSideControl(entry, saved.sideId) || entry.querySelector(".session-row");
  if (!row) return false;
  const catalog = $("catalog"), box = row.getBoundingClientRect();
  const inset = Math.min(Math.max(0, saved.top), Math.max(0, catalog.clientHeight - box.height));
  const scroll = catalog.scrollTop + box.top - catalog.getBoundingClientRect().top - inset;
  return scroll < -1 || scroll > catalog.scrollHeight - catalog.clientHeight + 1;
}

function settleCatalogReturn(saved) {
  // Align resized rows before paint. Once previews finish, wait for the layout to settle.
  if (saved.frame) return;
  let frames = 0,
    quietFrames = 0;
  const settle = () => {
    if (pendingCatalogReturn !== saved) return;
    saved.frame = 0;
    const target = saved.scrollOnly
      ? $(`session-entry-${saved.focusedId}`)?.querySelector(".session-row")
      : document.activeElement;
    if (
      catalogReturnId(target) === saved.focusedId &&
      !state.selectedId &&
      saved.scope === catalogReturnScope()
    ) {
      const delta = positionCatalogRow(target, saved.top);
      if (client.catalogPreviewsPending) return;
      quietFrames = Math.abs(delta) <= 1 ? quietFrames + 1 : 0;
      if (quietFrames < 4 && ++frames < 30) {
        saved.frame = requestAnimationFrame(settle);
        return;
      }
    }
    pendingCatalogReturn = null;
    if (saved.scrollOnly) captureCatalogPosition();
  };
  settle();
}

// Skipped rows can acquire their measured heights while a catalog preview is still pending.
new ResizeObserver(() => {
  if (pendingCatalogReturn?.focusedId) settleCatalogReturn(pendingCatalogReturn);
}).observe($("session-list"));

for (const type of [
  "pointerdown",
  "wheel",
  "touchstart",
  "touchmove",
  "keydown",
  "input",
  "focusin",
])
  document.addEventListener(
    type,
    (event) => {
      if (pendingTitlePage && (type === "focusin" || event.isTrusted))
        pendingTitlePage = null;
      if (pendingLinkedTab && (type === "focusin" || event.isTrusted))
        pendingLinkedTab.restoreResultFocus = false;
      if (type !== "focusin" && event.isTrusted) {
        settleLatest = false;
        pendingTurnLink = null;
        if (
          pendingReading &&
          (!pendingReading.owner.temporary || scroller.contains(event.target))
        ) {
          const control = event.target.closest?.("#continue-reading, #jump");
          const tabbing =
            pendingReading.paused &&
            type === "keydown" &&
            (event.key === "Tab" || event.key === "Shift");
          if (!control && !tabbing) cancelReadingPosition();
        }
      }
      if (
        previewReadingAnchor &&
        (type !== "focusin" ||
          previewReadingAnchor.focusId !==
            event.target.closest?.(".session-entry")?.id)
      )
        previewReadingAnchor = null;
      const inCatalog = $("catalog").contains(event.target);
      const scrolling = type === "wheel" || type === "touchmove";
      if (inCatalog && scrolling) browsingCatalogByScroll = true;
      else if (type === "keydown" && (event.key === "Tab" || inCatalog))
        browsingCatalogByScroll = false;
      else if (type === "pointerdown" && inCatalog)
        browsingCatalogByScroll = event.target === $("catalog");
      if (
        type !== "focusin" &&
        !(
          type === "keydown" &&
          event.altKey &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")
        ) &&
        inCatalog
      )
        catalogNavigation++;
      if (
        (reloadCatalogPosition || pendingCatalogReturn?.scrollOnly) &&
        preferenceEditor?.restored &&
        $("dialog").contains(event.target)
      )
        return;
      const internalFocus =
        event.target === $("catalog-title") ||
        (pendingCatalogReturn?.focusedId &&
          catalogReturnId(event.target) === pendingCatalogReturn.focusedId);
      if (event.type !== "focusin" || !internalFocus) {
        const canceledRestore = reloadCatalogPosition || pendingCatalogReturn?.scrollOnly;
        pendingCatalogReturn = null;
        reloadCatalogPosition = false;
        if (canceledRestore) captureCatalogPosition();
        // The split view can accept input before the return to the catalog is painted.
        if (renderedThread && state?.selectedId === null) {
          const scroll = (scrolling || type === "touchstart") && inCatalog;
          catalogReturnInteraction = scroll ? "scroll" : "control";
        }
      }
    },
    { capture: true, passive: true },
  );

function focusCatalogRow(id, saved) {
  const entry = $(`session-entry-${id}`);
  const list = $("session-list");
  const same = saved?.id === id && saved.account === state.catalogAccount;
  let target = entry?.hidden
    ? list.querySelector(
        `.group-toggle[aria-controls~="${CSS.escape(entry.id)}"]`,
      )
    : (same && catalogSideControl(entry, saved.sideId)) || entry?.querySelector(".session-row");
  if (!target && same) target = adjacentCatalogRow(list, saved.order, id);
  if (
    !target &&
    !catalogLookup.hidden &&
    catalogQueryLink()?.links
  )
    target = catalogLookup;
  if (!target)
    target =
      same && draftsWithAttachments
        ? $("filter-draft-attachments")
        : $("catalog-title");
  if (pendingCatalogReturn)
    pendingCatalogReturn.focusedId =
      catalogReturnId(target);
  target.focus({ preventScroll: true });
  if (same && list.contains(target)) positionCatalogRow(target, saved.top);
  else target.scrollIntoView({ block: "nearest" });
  return target;
}
function positionCatalogRow(target, y) {
  const catalog = $("catalog");
  const box = target.getBoundingClientRect();
  const offset = box.top - catalog.getBoundingClientRect().top;
  const lastTop = Math.max(0, catalog.clientHeight - box.height);
  const top = Math.min(Math.max(0, y ?? offset), lastTop);
  let next = catalog.scrollTop + offset - top;
  // At either edge, round the scroll offset so the row's fractional pixels still fit.
  if (top === 0) next = Math.floor(next);
  else if (top === lastTop) next = Math.ceil(next);
  const delta = next - catalog.scrollTop;
  if (Math.abs(delta) > 0.5) catalog.scrollTop = next;
  return delta;
}

function catalogControlInView(control) {
  const box = control.getBoundingClientRect();
  const view = $("catalog").getBoundingClientRect();
  const left = Math.max(box.left, view.left),
    right = Math.min(box.right, view.right),
    top = Math.max(box.top, view.top),
    bottom = Math.min(box.bottom, view.bottom);
  if (left >= right || top >= bottom) return false;
  const x = (left + right) / 2, y = (top + bottom) / 2;
  if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return false;
  const jump = $("catalog-filter-jump");
  if (jump.hidden) return true;
  // The floating catalog buttons can cover a row at the bottom of the pane.
  const slot = jump.parentElement.getBoundingClientRect();
  if (y < slot.top || y >= slot.bottom || x < slot.left || x >= slot.right) return true;
  const hit = document.elementFromPoint(x, y);
  return hit !== null && !hit.closest(".catalog-jump-slot button");
}

function revealCatalogFocus(
  getControl,
  { navigation = catalogNavigation, center = false, top },
) {
  const reveal = () => {
    if (navigation !== catalogNavigation) return;
    const control = getControl();
    if (control && control === document.activeElement)
      positionCatalogRow(
        control,
        center
          ? ($("catalog").clientHeight - control.offsetHeight) / 2
          : top,
      );
  };
  reveal();
  requestAnimationFrame(() => {
    reveal();
    // Offscreen rows can acquire their measured heights after the scroll.
    requestAnimationFrame(reveal);
  });
}

let previewReadingAnchor;
function previewReaderScrolled(anchor, catalog, contentTop) {
  // A scroll without movement of the row in the content belongs to the reader.
  return (
    !catalog.scrollTop ||
    (anchor.scroll !== undefined &&
      Math.abs(catalog.scrollTop - anchor.scroll) > 1 &&
      Math.abs(contentTop - anchor.contentTop) <= 1)
  );
}
function settlePreviewReadingRow(anchor) {
  function align() {
    if (previewReadingAnchor !== anchor) return false;
    const row = $(anchor.id);
    if (
      !row ||
      row.hidden ||
      !$("catalog").clientHeight ||
      state.connection !== "connected" ||
      anchor.session !== state.selectedId ||
      anchor.account !== state.catalogAccount ||
      anchor.scope !== catalogReturnScope()
    ) {
      previewReadingAnchor = null;
      return false;
    }
    const catalog = $("catalog");
    const contentTop = catalogRowTop(row, catalog);
    if (previewReaderScrolled(anchor, catalog, contentTop)) {
      previewReadingAnchor = null;
      return false;
    }
    positionCatalogRow(row, anchor.y);
    anchor.scroll = catalog.scrollTop;
    anchor.contentTop = contentTop;
    return true;
  }
  if (!align() || anchor.frame) return;
  // Skipped rows acquire their measured heights after the scroll adjustment.
  anchor.frame = requestAnimationFrame(() => {
    if (!align()) return;
    anchor.frame = requestAnimationFrame(() => {
      anchor.frame = 0;
      if (align() && !client.catalogPreviewsPending) previewReadingAnchor = null;
    });
  });
}

$("session-list").addEventListener("pointerdown", (event) => {
  if (!event.isTrusted || event.pointerType !== "mouse" || event.button !== 0 || event.altKey ||
      event.ctrlKey || event.metaKey || event.shiftKey || sessionSelection.mode) return;
  const row = event.target.closest?.(".session-row[data-thread-id]");
  if (!row || row !== document.activeElement) return;
  const watch = new AbortController();
  const options = { capture: true, signal: watch.signal };
  const cancel = () => watch.abort();
  for (const type of ["pointerdown", "pointercancel", "dragstart", "keydown", "wheel", "blur"])
    window.addEventListener(type, cancel, options);
  window.addEventListener("pointermove", move => {
    if (move.pointerId === event.pointerId && (move.clientX !== event.clientX || move.clientY !== event.clientY)) cancel();
  }, options);
  let released = false;
  window.addEventListener("pointerup", up => {
    released = up.pointerId === event.pointerId && up.button === 0 && up.clientX === event.clientX && up.clientY === event.clientY;
  }, options);
  const list = event.currentTarget;
  window.addEventListener("click", click => {
    cancel();
    // A stationary click can land on the list background as skipped rows acquire their height.
    if (!released || !click.isTrusted || click.defaultPrevented || !click.detail || click.button !== 0 ||
        click.ctrlKey || click.metaKey || click.altKey || click.shiftKey ||
        (click.target !== list && click.target !== list.parentElement) || row !== document.activeElement ||
        !list.contains(row)) return;
    click.stopPropagation();
    row.dispatchEvent(new MouseEvent("click", click));
  }, options);
});
$("session-list").addEventListener("focusin", (event) => {
  client.setFocusedPreview(
    event.target.closest(".session-row")?.dataset.threadId,
  );
  syncRowShortcuts(event.target);
});
$("session-list").addEventListener("focusout", (event) => {
  if (event.target.matches(".session-row"))
    event.target.removeAttribute("aria-keyshortcuts");
  client.setFocusedPreview(catalogPreview?.id);
});
$("session-list").addEventListener("keydown", (event) => {
  if (
    !["F2", "p"].includes(event.key) ||
    event.defaultPrevented ||
    event.repeat ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    isCompositionKey(event) ||
    !event.target.matches(".session-row[data-thread-id]:focus")
  )
    return;
  const row = currentCatalogResult(event.target);
  if (!row) return;
  const preview = event.key === "p";
  const valid = preview
    ? canPreviewCatalogSession(row.dataset.threadId)
    : canUseRowRenameShortcut(row);
  if (!valid) return;
  event.preventDefault();
  if (preview) openCatalogPreview(row.dataset.threadId);
  else void runRowAction(row.dataset.threadId, "rename");
});
let visibleCatalogEntries;
// The rows are in visual order and match from the first qualifying top onward.
function firstRowIndex(rows, matchesTop) {
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (matchesTop(rows[middle].getBoundingClientRect().top)) high = middle;
    else low = middle + 1;
  }
  return low;
}
function catalogScrollAnchor() {
  const catalog = $("catalog");
  if (!catalog.scrollTop) return;
  const bounds = catalog.getBoundingClientRect();
  const rows = (visibleCatalogEntries ??= $("session-list").querySelectorAll(
    ":scope > li:not([hidden])",
  ));
  const row = rows[firstRowIndex(rows, top => top >= bounds.top)];
  if (!row) return;
  const top = row.getBoundingClientRect().top;
  if (top < bounds.bottom) return { row, y: top - bounds.top };
}

function keepCatalogSessionVisible() {
  const catalog = $("catalog");
  const focused = document.activeElement;
  const focusedEntry = focused?.closest("#session-list > li");
  if (
    !catalog.clientHeight || !catalogIsShown() ||
    (catalog.contains(focused) && !focusedEntry)
  ) return;
  const originalScroll = catalog.scrollTop;
  const focusedRow = focusedEntry?.querySelector(".session-row, .group-toggle");
  const keepFocused = focusedRow && catalogControlInView(focusedRow);
  const row = keepFocused ? focusedRow : visibleSession(
    originalScroll ? catalogScrollAnchor()?.row : $("session-list").firstElementChild,
    "nextElementSibling",
  );
  if (!row) return;
  const pane = catalog.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  if (
    !box.height ||
    (!keepFocused && (box.top < pane.top - 1 || box.bottom > pane.bottom + 1))
  ) return;
  const originalY = box.top - pane.top;
  const originalWidth = catalog.clientWidth;
  let lastWidth = originalWidth, contentTop = originalScroll + originalY;
  const visit = state?.selectedId, account = state?.catalogAccount;
  const scope = catalogReturnScope();
  const interaction = new AbortController();
  let lastScroll = originalScroll;
  const resize = new ResizeObserver(reveal);
  function stop() {
    interaction.abort();
    resize.disconnect();
  }
  function ownsPosition(reflow = false) {
    return !interaction.signal.aborted && catalog.contains(row) && catalogIsShown() &&
      state?.selectedId === visit && state?.catalogAccount === account && catalogReturnScope() === scope &&
      catalog.clientHeight > 0 && row.offsetHeight > 0 && (reflow ||
        (Math.abs(catalog.scrollTop - lastScroll) <= 1 && Math.abs(catalogRowTop(row, catalog) - contentTop) <= 1));
  }
  function reveal() {
    // Rows can wrap to different heights when a phone rotates with the panel open.
    const reflow = catalog.clientWidth !== lastWidth;
    if (!ownsPosition(reflow)) return stop();
    if (reflow) {
      lastWidth = catalog.clientWidth;
      contentTop = catalogRowTop(row, catalog);
    }
    // The row's original position is clamped to the space left above the terminal.
    positionCatalogRow(row, originalY);
    lastScroll = catalog.scrollTop;
  }
  const events = { capture: true, passive: true, signal: interaction.signal };
  for (const type of ["pointerdown", "touchstart", "wheel", "keydown", "input", "focusin"])
    catalog.addEventListener(type, stop, events);
  resize.observe(catalog);
  return () => {
    const restore = catalog.clientWidth === originalWidth && lastScroll !== originalScroll && ownsPosition();
    stop();
    if (restore) catalog.scrollTop = originalScroll;
  };
}

let catalogThreads, catalogOptions, catalogColors, catalogOwner, catalogRecentSideChats;
let catalogSelectedOperation;
let snippetRows, patchedRows, patchableCatalog;
const changedSnippets = new Set();
let firstSidebarTimer;
function matchesCatalogColor(id) {
  if (catalogColor === "none" && !state.preferences) return false;
  return matchesSessionColor(catalogColor, state.preferences?.sessionColors?.[id]);
}
function matchesCatalogScope(thread) {
  return (
    (!catalogDirectory || thread.cwd === catalogDirectory) &&
    matchesCatalogColor(thread.id)
  );
}
$("session-list").addEventListener("auxclick", (event) => {
  if (event.button !== 1 || event.defaultPrevented) return;
  const row = event.target.closest("button.session-row[data-thread-id]");
  if (!row || row.disabled || row.closest("[hidden], [inert]")) return;
  event.preventDefault();
  if (currentCatalogResult(row))
    void runRowAction(row.dataset.threadId, "open-tab");
});
$("session-list").addEventListener("click", (event) => {
  const toggle = event.target.closest(".group-toggle");
  if (!toggle) return;
  const collapsed = catalogGroupFolds();
  const key = toggle.dataset.group;
  if (toggle.getAttribute("aria-expanded") === "true") collapsed.add(key);
  else collapsed.delete(key);
  revealedDecision = undefined;
  catalogOptions = null;
  renderCatalog();
});
function isTerminalFilter(value) {
  return value === "terminals" || value === "ringing";
}
function localCatalogFilterIds() {
  if (filter === "drafts") return catalogDraftIds();
  if (isTerminalFilter(filter))
    return workspaceTerminal.catalogOwnerIds(filter === "ringing", exactTerminalNumber(catalogQueryText()));
  return null;
}
function matchesStatusFilter(group, unread, draft, failed, terminal, ringing) {
  return (
    filter === "all" ||
    group === filter ||
    (filter === "unread" && unread) ||
    (filter === "failed" && failed) ||
    (filter === "drafts" && draft) ||
    (filter === "terminals" && terminal) ||
    (filter === "ringing" && ringing)
  );
}
function syncFilterOwner(owner, principal) {
  if (
    reloadedSelection &&
    (owner !== reloadedSelection.owner || principal === false)
  )
    reloadedSelection = null;
  if (typeof owner !== "string" || !/^[a-f0-9]{64}$/.test(owner)) {
    if (principal !== undefined) {
      selectionOwner = null;
      finishSelectionOwnerCheck();
    }
    return;
  }
  const selection = reconnectSelectionOwner;
  const changed = savedFilterOwner && savedFilterOwner !== owner;
  if (principal !== undefined) {
    selectionOwner = principal ? owner : null;
    finishSelectionOwnerCheck(owner, principal);
  } else if (changed) selectionOwner = null;
  const unknown =
    unverifiedDirectory && unverifiedDirectory === catalogDirectory;
  savedFilterOwner = owner;
  unverifiedDirectory = "";
  if (reloadCatalogPosition) {
    if (
      owner === lastCatalogPosition.owner &&
      !state.selectedId &&
      lastCatalogPosition.scope === catalogReturnScope()
    ) {
      pendingCatalogReturn = {
        ...lastCatalogPosition,
        scrollOnly: true,
        account: state.catalogAccount,
      };
      schedule();
    } else lastCatalogPosition = null;
    reloadCatalogPosition = false;
  }
  if (changed || unknown) {
    clearedCatalogFilters = null;
    catalogColor = catalogDirectory = pendingDirectoryFilter = "";
    filter = "all";
    setCatalogQuery("");
    if (changed) {
      lastCatalogPosition = null;
      $("catalog").scrollTop = 0;
      lastAppliedViewName = null;
      recentDirectoryFilters.clear();
      collapsedCatalogGroups.clear();
      collapsedFilteredGroups.clear();
      if (!selection) sessionSelection.clear();
      savedViewFailure = null;
    }
    catalogOptions = null;
    return true;
  }
}
function finishSelectionOwnerCheck(owner, principal = false) {
  const selection = reconnectSelectionOwner;
  if (!selection) return;
  reconnectSelectionOwner = undefined;
  const before = sessionSelection.count;
  if (!owner) sessionSelection.clear();
  else if (!principal || owner !== selection.owner) sessionSelection.discard(selection.ids);
  syncSelectionActions(sessionSelection.count);
  rowMenu.finishOwnerCheck(selection, principal && owner === selection.owner, client.hasCatalogMembership);
  if (sessionSelection.count < before)
    rowFeedback("Previous session selections cleared after reconnect.");
}
function checkFilterOwner(force = false) {
  if (
    filterOwnerCheck ||
    state.connection !== "connected" ||
    state.catalogStatus !== "ready" ||
    !(
      force ||
      (reconnectFilter && reconnectFilter.filter !== "all") ||
      reconnectSelectionOwner !== undefined ||
      reloadedSelection ||
      savedFilterOwner ||
      catalogDirectory ||
      catalogColor ||
      filter !== "all"
    )
  )
    return filterOwnerCheck;
  const request = client.catalogViewOwner().then(
    (result) => {
      if (request !== filterOwnerCheck) return;
      const saved = reconnectFilter;
      const changed = syncFilterOwner(result?.owner, result?.accountPrincipal === true);
      const reset = saved && saved.account !== state.catalogAccount;
      // Older daemons can announce routing readiness after the new socket's first owner check.
      if (saved && (reset || selectionOwner !== saved.owner)) reconnectFilter = null;
      if (
        reset && saved.filter !== "all" && selectionOwner === saved.owner && filter === "all" &&
        !accountResetting && !draftScope.pending && catalogOwner === state.catalogAccount
      ) {
        filter = saved.filter;
        draftsWithAttachments = saved.draftsWithAttachments;
        renderCatalog();
      } else if (changed) renderCatalog();
      if (reloadedSelection) schedule();
      if (!pendingCatalogReturn && $("catalog").scrollTop)
        captureCatalogPosition();
      return result?.owner;
    },
    () => {
      if (request === filterOwnerCheck) {
        reconnectFilter = null;
        reloadedSelection = null;
        finishSelectionOwnerCheck();
      }
    },
  );
  filterOwnerCheck = request;
  return request;
}
function showCatalogActivity(counts) {
  for (const node of $("session-activity").querySelectorAll("button")) {
    const count = node.querySelector(".count");
    const value = String(counts[node.dataset.scope]);
    if (count.textContent !== value) count.textContent = value;
  }
}
function renderCatalog(calendarChanged = false) {
  if (!state) return;
  if (pendingLinkedTab && pendingLinkedTab.scope !== catalogReturnScope())
    pendingLinkedTab.finish();
  if (reloadedSelection && reloadedSelection.scope !== catalogReturnScope())
    reloadedSelection = null;
  if (catalogOwner !== undefined && catalogOwner !== state.catalogAccount) {
    browsedTerminalOwners.clear();
    branchTails = undefined;
    catalogDirectory = "";
    catalogColor = "";
    filter = "all";
    setCatalogQuery("");
    collapsedCatalogGroups.clear();
    collapsedFilteredGroups.clear();
    sessionSelection.clear();
    dismissDecisionInbox();
  }
  checkFilterOwner();
  if (filter !== "drafts") {
    draftsWithAttachments = false;
    checkClearedDrafts = false;
  }
  const query = catalogQueryText().trim();
  const terminalScope = isTerminalFilter(filter);
  const terminalNumber = terminalScope ? exactTerminalNumber(query) : null;
  const searchHint = terminalScope ? "Terminal name or #number" : "Search";
  if (catalogQueryInput.placeholder !== searchHint) catalogQueryInput.placeholder = searchHint;
  if (terminalNumber === null) catalogQueryInput.removeAttribute("aria-keyshortcuts");
  else catalogQueryInput.setAttribute("aria-keyshortcuts", "Enter Shift+Enter");
  setTitle(catalogQueryInput, terminalScope
    ? "Search by terminal name, program, or #number. Enter shows a numbered terminal. Shift+Enter reads its output."
    : ordinaryQueryHint);
  const revealedOwner = revealedDecision && client.catalogSessionById(revealedDecision.id);
  if (revealedDecision &&
      (revealedDecision.account !== state.catalogAccount || revealedDecision.scope !== catalogReturnScope() ||
       pendingDecisionTime(revealedOwner, state)?.at !== revealedDecision.at))
    revealedDecision = undefined;
  if (
    client.catalogSearch &&
    (client.catalogSearch.query !== query || (isTerminalFilter(filter) && client.catalogSearch.kind === "title"))
  )
    client.clearCatalogSearch();
  const localIds = localCatalogFilterIds();
  client.setCatalogFilter(
    catalogColor,
    localIds,
    catalogDirectory,
    creationOrder(catalogGrouping),
  );
  syncDecisionChecks();
  syncUnreadSearch();
  const filterStatus = client.catalogFilterStatus;
  const savedSearch = client.catalogSearch;
  const link = catalogQueryLink(query);
  const exactId = link?.main ?? exactSessionId(query);
  const known = exactId && client.catalogSessionById(exactId);
  const found = Boolean(
    known &&
      (!catalogDirectory || known.cwd === catalogDirectory) &&
      (!link ||
        (savedSearch?.kind === "link" &&
          savedSearch.status === "done" &&
          savedSearch.ids.has(exactId) &&
          (!link.side || savedSearch.side?.id === link.side))),
  );
  const threads = state.threads;
  const catalogShown = catalogIsShown();
  if (!catalogShown || catalogOwner !== state.catalogAccount)
    rowsBeforeCatalogSearch = undefined;
  else if (query && !previousCatalogQuery)
    rowsBeforeCatalogSearch = new Map(renderedLists.get($("session-list")));
  if (query !== previousCatalogQuery) {
    previousCatalogQuery = query;
    catalogMatch = link ? null : sessionSearchPattern(query);
    catalogRowMatches = catalogMatch && new WeakMap();
  }
  const grouping = catalogGrouping;
  if (query || grouping !== "recent" || filter !== "all" || catalogColor || catalogDirectory || state.selectedId)
    clearOpeningCatalog();
  if (ccxBoot.handshake?.showingCatalog && state.catalogStatus === "loading") {
    for (const id of ccxBoot.openingCatalogRows.keys()) if (!client.catalogRow(id)) return;
  }
  const defaultPage = grouping === "recent" && filter === "all" &&
    !query && !catalogColor && !catalogDirectory && client.catalogPageLimit === THREAD_PAGE;
  const byCreation = creationOrder(grouping) !== null;
  const timeLabel = byCreation ? "Created" : "Last active";
  const timeHeading = $("session-time-heading");
  if (timeHeading.textContent !== timeLabel) timeHeading.textContent = timeLabel;
  const draftAtDate =
    draftTimeColumn &&
    !phoneHeader.matches &&
    !$("workspace").classList.contains("reading");
  const colors = state.preferences?.sessionColors;
  const selectedRuntime = state.thread ? status(state.thread) : null;
  const selectedStatus = selectedRuntime?.[0];
  const selectedTiming = filter === "attention" && pendingDecisionTime(state.thread, state);
  const selectedOperation = state.thread
    ? catalogOperation(client.catalogSessionById(state.thread.id) ?? state.thread, selectedStatus)
    : null;
  const agentRevision = state.thread && (catalogShown || $("navigator").open)
    ? JSON.stringify([state.thread.id, agentActivityRevision(state.turns), savedChildren?.revision])
    : null;
  const options = JSON.stringify([
    catalogShown,
    defaultPage,
    document.hidden,
    query,
    grouping,
    filter,
    draftsWithAttachments,
    draftAtDate,
    catalogDirectory,
    catalogColor,
    catalogColor === "none" && !state.preferences && (state.preferencesError ? "unavailable" : "loading"),
    state.connection,
    state.catalogStatus,
    state.mainId,
    state.selectedId,
    selectedRuntime,
    selectedTiming?.at,
    selectedTiming?.label,
    filter === "attention" && calendarStart,
    filter === "attention" && calendarFormat,
    agentRevision,
    state.hasMoreThreads,
    client.hasMoreCatalogThreads,
    filter === "unread" && client.unreadCoverage?.status === "unavailable",
    filterStatus,
    savedSearch?.status,
    savedSearch?.side?.name,
    found,
    state.catalogAccount,
    state.catalogMetadataRevision,
  ]);
  const now = Date.now();
  const operationChanged = selectedOperation !== catalogSelectedOperation;
  const wakesChanged = now < catalogWakesFrom || now >= catalogWakesUntil;
  const sameView = now >= catalogOperationsFrom && now < catalogOperationsUntil &&
    !wakesChanged && catalogOptions === options && catalogColors === colors;
  if (sameView && catalogThreads === threads && !query && !calendarChanged &&
      catalogRecentSideChats !== state.recentSideChats &&
      refreshCatalogSideLabels(catalogRecentSideChats, state.recentSideChats)) {
    catalogRecentSideChats = state.recentSideChats;
    refreshScopedSessions(selectedRuntime?.[1], calendarChanged, agentRevision);
  }
  if (sameView && catalogRecentSideChats === state.recentSideChats) {
    if (operationChanged && state.thread && (catalogThreads === threads || snippetRows === threads)) {
      changedSnippets.add(state.thread.id);
      snippetRows = threads;
    }
    // Search matches and an in-flight scroll restoration need the full layout.
    if (snippetRows === threads && !query && !calendarChanged && !previewReadingAnchor &&
        !rowMenu.focusedTrigger && !pendingCatalogReturn && !reloadCatalogPosition &&
        (!catalogShown || !$("catalog").scrollTop || !client.catalogPreviewsPending)) {
      refreshScopedSessions(selectedRuntime?.[1], calendarChanged, agentRevision, { snippetsOnly: true });
      const focused = document.activeElement;
      const keepFocus = catalogShown && !browsingCatalogByScroll &&
        focused?.closest("#session-list .session-entry:not([data-pinned])") &&
        focused.matches(":focus-visible") && catalogControlInView(focused);
      const top = catalogShown && !keepFocus && catalogScrollAnchor();
      if (catalogShown) for (const id of changedSnippets) {
        const node = $(`session-entry-${id}`);
        if (!node?.catalogSearch) continue;
        const thread = client.catalogSessionById(id);
        if (!thread) {
          snippetRows = undefined;
          break;
        }
        const [key] = catalogStatus(thread);
        const operation = id === state.selectedId ? selectedOperation : catalogOperation(thread, key);
        updateCatalogRowSearch(node, thread, {
          ...node.catalogSearch, operation,
          ...catalogSnippet(thread, key, hasDraft(id), hasFailedLastTurn(thread, key), null, node.catalogSearch.fullTitle),
        });
      }
      if (top) positionCatalogRow(top.row, top.y);
      if (keepFocus && !catalogControlInView(focused))
        revealCatalogFocus(() => focused, { center: true });
      if (snippetRows === threads) {
        catalogThreads = threads;
        catalogSelectedOperation = selectedOperation;
      }
      snippetRows = undefined;
      changedSnippets.clear();
    }
    if (catalogThreads === threads && catalogSelectedOperation === selectedOperation) {
      if (catalogShown && !document.hidden && (now < lastCatalogTick || now >= nextCatalogTick))
        refreshCatalogTimes(false, true);
      return;
    }
  }
  const previousRows = !operationChanged && patchableCatalog && patchedRows === threads && !snippetRows && sameView &&
    catalogRecentSideChats === state.recentSideChats && !calendarChanged && !revealedDecision ? catalogThreads : null;
  patchableCatalog = false;
  patchedRows = undefined;
  snippetRows = undefined;
  changedSnippets.clear();
  if (!previousRows) {
    catalogOperationsFrom = -Infinity;
    catalogOperationsUntil = Infinity;
  }
  catalogWakesFrom = -Infinity;
  catalogWakesUntil = Infinity;
  for (const wake of Object.values(state.wakes)) {
    const at = wake?.atMs;
    if (!Number.isFinite(at)) continue;
    if (at <= now) catalogWakesFrom = Math.max(catalogWakesFrom, at);
    else catalogWakesUntil = Math.min(catalogWakesUntil, at);
  }
  const list = $("session-list");
  if (catalogOwner !== undefined && catalogOwner !== state.catalogAccount) {
    const ownedFocus =
      list.contains(document.activeElement) ||
      document.activeElement === moreSessions ||
      document.activeElement === catalogPageSize ||
      document.activeElement === retryCatalog ||
      $("row-menu").contains(document.activeElement) ||
      selectionBar.contains(document.activeElement);
    ordinaryCatalogLoad = null;
    moreSessions.removeAttribute("aria-disabled");
    retryCatalog.removeAttribute("aria-disabled");
    rowMenu.dismiss();
    if (!catalogShown) {
      reconcile(list, []);
      visibleCatalogEntries = undefined;
      clearCatalogKeyRows();
      catalogGroupChoices = [];
      sessionSelection.sync();
    }
    if (ownedFocus) $("catalog-title").focus({ preventScroll: true });
  }
  refreshScopedSessions(selectedRuntime?.[1], calendarChanged || wakesChanged, agentRevision);
  catalogOwner = state.catalogAccount;
  catalogThreads = threads;
  catalogSelectedOperation = selectedOperation;
  catalogOptions = options;
  catalogColors = colors;
  catalogRecentSideChats = state.recentSideChats;
  if (grouping === "project" || (query && !link && !exactId && terminalNumber === null))
    void client.loadProjectNames();
  const previewHeading = $("session-preview-heading");
  const headingText = filter === "drafts" ? "Unsent draft" : "Preview";
  if (previewHeading.textContent !== headingText)
    previewHeading.textContent = headingText;
  catalogColorFilter.sync(catalogColor);
  $("open-decision-inbox").hidden = filter !== "attention";
  $("filter-directory").setAttribute(
    "aria-pressed",
    String(Boolean(catalogDirectory)),
  );
  const clearDirectory = $("clear-directory");
  clearDirectory.hidden = !catalogDirectory;
  clearDirectory.querySelector("span").textContent = catalogDirectory
    ? directoryPathText(
        catalogDirectories().get(catalogDirectory) ?? catalogDirectory,
        catalogDirectory,
      )
    : "";
  clearDirectory.title = `Show all directories · ${directoryPathText(catalogDirectory)}`;
  clearDirectory.setAttribute("aria-label", clearDirectory.title);
  if (pendingDirectoryFilter !== catalogDirectory) pendingDirectoryFilter = "";
  if (pendingDirectoryFilter) {
    const session = client.sessionInDirectory(pendingDirectoryFilter);
    if (session) {
      rememberDirectoryFilter(session);
      pendingDirectoryFilter = "";
    }
  }
  const match = terminalNumber === null ? catalogMatch : null;
  const terminalGroups = catalogShown && (isTerminalFilter(filter) || browsedTerminalOwners.size)
    ? workspaceTerminal.terminalsByOwner(false) : null;
  const counts = {
    all: 0,
    working: 0,
    attention: 0,
    unread: 0,
    idle: 0,
    saved: 0,
    failed: 0,
    drafts: 0,
    terminals: 0,
    ringing: 0,
  };
  if (catalogShown) catalogDirectoryLabels();
  const previous = renderedLists.get(list);
  const globalActivity = { working: 0, attention: 0 };
  const visible = [], otherAgents = [], agentStates = new Map();
  let queryMatchCount = 0;
  const waitingAgents = new Map();
  const agentState = catalogAgentOutcomes();
  let visibilityChanged = false;
  let timestampsChanged = false;
  let earliest;
  const moreToCheck = filterStatus
    ? filterStatus !== "done"
    : state.hasMoreThreads;
  const uncheckedDrafts = moreToCheck ? draftCandidateIds() : null;
  const terminalIds = workspaceTerminal.sessionIdsWithTerminals;
  const ringingIds = workspaceTerminal.sessionIdsWithBells;
  const ringingOwners = ringingIds.length && !accountResetting && catalogOwner === state.catalogAccount ? new Map() : null;
  const uncheckedRinging = ringingIds.length && (filter === "ringing" ? moreToCheck : state.hasMoreThreads)
    ? new Set(ringingIds) : null;
  const uncheckedTerminals = terminalIds.length && (filter === "terminals" ? moreToCheck : state.hasMoreThreads)
    ? new Set(terminalIds) : null;
  for (let index = 0; index < threads.length; index++) {
    const thread = threads[index];
    uncheckedDrafts?.delete(thread.id);
    uncheckedTerminals?.delete(thread.id);
    uncheckedRinging?.delete(thread.id);
    const runtime = status(thread), displayStatus = catalogStatus(thread, runtime);
    const [key, label] = displayStatus;
    const lastTurnFailed = hasFailedLastTurn(thread, key);
    const child = catalogShown && !link && agentState(thread, runtime, key, lastTurnFailed);
    if (child) {
      agentStates.set(thread.id, child);
      if (child.outcome === "Needs input" || child.outcome === "Waiting for approval")
        waitingAgents.set(thread.id, child.outcome);
    }
    const showFailureBadge =
      lastTurnFailed && (key !== "error" || Boolean(match?.test(failedTurnLabel)));
    const group = statusGroup(key);
    const sides = state.recentSideChats.get(thread.id);
    const activeSides = sides?.[0]?.active && state.connection === "connected" && client.hasCatalogMembership(thread.id)
      ? sides.filter(chat => chat.active) : null;
    const workingChildren = activeSides?.length ?? 0;
    globalActivity.working += workingChildren;
    if (group in globalActivity) globalActivity[group]++;
    if (!matchesCatalogScope(thread)) continue;
    counts.all++;
    const unread = Boolean(thread.readState?.firstUnread);
    const draft = draftsWithAttachments
      ? attachmentDrafts.has(thread.id)
      : hasDraft(thread.id);
    if (group in counts) counts[group]++;
    counts.working += workingChildren;
    if (unread) counts.unread++;
    if (draft) counts.drafts++;
    if (lastTurnFailed) counts.failed++;
    const terminal = workspaceTerminal.hasSessionTerminal(thread.id);
    const bellId = terminal ? workspaceTerminal.sessionBell(thread.id) : undefined;
    const ringing = bellId !== undefined;
    if (ringing && ringingOwners && (state.connection !== "connected" || client.hasCatalogMembership(thread.id))) {
      ringingOwners.set(thread.id, { threadId: thread.id, bellId, title: agentName(thread) || threadTitle(thread) });
    }
    if (terminal) counts.terminals++;
    if (ringing) counts.ringing++;
    const sideContext = filter === "working" && group !== "working" && workingChildren > 0 && (!exactId || link?.side);
    if (!catalogShown || (!sideContext && !matchesStatusFilter(group, unread, draft, lastTurnFailed, terminal, ringing))) continue;
    if (link) {
      if (found && thread.id === link.main &&
          (filter !== "working" || (link.side ? catalogSideWorking(thread.id, link.side) : !sideContext))) {
        queryMatchCount++;
        const { title, detail, requested } = linkedSessionLabels(
          thread,
          savedSearch.side,
          threadTitle,
          link.turn,
          link.review,
        );
        visible.push({
          thread,
          row: {
            key: thread.id,
            version: ["link", query, title, detail, requested],
            build: () => linkedSessionRow(query, link, title, detail, requested),
          },
        });
      }
      continue;
    }
    const color = colors?.[thread.id];
    const branch = recordedGitBranch(thread.gitInfo);
    const needsResponse = key === "input" || key === "approval";
    const retained = previousRows?.[index] === thread && !child && previous.get(thread.id);
    if (retained && !retained.node.agentBranch) {
      // Group headings still count these rows. Agent branches update their child lists below.
      visible.push({ thread, group, color, branch, needsResponse, row: { key: thread.id } });
      continue;
    }
    const operation =
      key === "working" && state.thread?.id === thread.id
        ? selectedOperation
        : catalogOperation(thread, key);
    const draftPreview =
      (filter === "drafts" || match) && drafts.has(thread.id)
        ? draftExcerpt(readDraft(thread.id))
        : "";
    const attachments =
      (filter === "drafts" || match) && attachmentDrafts.has(thread.id)
        ? attachmentDrafts.names(thread.id)
        : null;
    const attachmentName =
      (match && attachments?.find((name) => match.test(name))) ||
      (filter === "drafts" && attachments?.[0]);
    if (thread.id === exactId && !found) continue;
    const savedMatch =
      thread.id === exactId
        ? "id"
        : savedSearch?.kind === "title" && savedSearch.ids.has(thread.id)
          ? "title"
          : null;
    const projectName = match ? client.projectName(thread.projectId) : "";
    const statusText = match ? catalogStatusText(thread, displayStatus) : label;
    const failureReason = match && catalogFailureReason(thread, key);
    const question =
      match || (key === "input" && filter !== "drafts")
        ? sessionQuestion(thread, match, state)
        : undefined;
    const shells = terminalGroups && catalogTerminalState(thread) ? terminalGroups.get(thread.id) : undefined;
    const ringingShells = filter === "ringing" ? shells?.filter(item => item.bellId !== undefined) : undefined;
    const searchableShells = isTerminalFilter(filter) && !exactId ? ringingShells ?? shells : undefined;
    const matchingShells = terminalNumber !== null
      ? searchableShells?.filter(item => item.number === terminalNumber)
      : match ? searchableShells?.filter(item => match.test(item.name) || match.test(item.program)) : undefined;
    if (terminalNumber !== null && !matchingShells?.length) continue;
    const visibleShells = matchingShells?.length ? matchingShells : ringingShells;
    const scopedSides = filter === "working" ? activeSides : sides;
    const matchingSides = match && !terminalScope && !exactId
      ? scopedSides?.filter(chat => match.test(recentSideTitle(chat, sides))) : null;
    const sessionMatches = !match || Boolean(question || matchingShells?.length || savedMatch) ||
      Array.isArray(draftPreview) || matchesCatalogRow(thread, match) ||
      [projectName, statusText, failureReason, child?.issue, attachmentName, operation,
        lastTurnFailed && failedTurnLabel].some(text => text && match.test(text));
    const outsideSearch = !sessionMatches && !matchingSides?.length;
    if (outsideSearch && !child) continue;
    const shownSides = matchingSides?.length ? matchingSides : scopedSides;
    const sideResults = Boolean(matchingSides?.length || (sideContext && match && sessionMatches));
    queryMatchCount += Number(sessionMatches && !sideContext) + (sideResults ? shownSides.length : 0);
    const timing = filter === "attention" && (key === "input" || key === "approval")
      && pendingDecisionTime(thread, state);
    const catalogTime = byCreation ? sessionTime(thread.createdAt) : recency(thread);
    const rowBranch =
      grouping === "branch" && !thread.isPinned && thread.id !== exactId
        ? null
        : branch;
    const title = (child && agentName(thread)) || threadTitle(thread);
    const rowMatch = outsideSearch ? null : match;
    const longTitle = title.length > ccxBoot.catalogLabelLength;
    const titleParts = rowMatch ? catalogMatchParts(title, rowMatch, true) : null;
    const search = {
      match: rowMatch,
      title: longTitle && titleParts ? titleParts.join("") : ccxBoot.catalogLabel(title),
      fullTitle: title,
      titleParts,
      preview: savedMatch === "title" && thread.preview,
      operation,
      ...catalogSnippet(thread, key, draft, lastTurnFailed, match, title),
      directoryLabel: rowDirectorySuffixes.get(thread.cwd),
      statusText,
      failureReason,
      branch,
      question,
      projectName,
      model: match && thread.model,
      provider: match && thread.modelProvider,
      draftPreview,
      attachmentName,
      attachmentCount: attachments?.length,
      savedMatch,
    };
    // The tree can display other agents when the user expands a matching parent.
    const destination = outsideSearch ? otherAgents : visible;
    destination.push({
      thread,
      group,
      color,
      branch,
      needsResponse,
      timing,
      row: {
        key: thread.id,
        version: [
          state.catalogAccount,
          Boolean(thread.isPinned),
          client.pinTarget(thread.id),
          draft,
          filter === "drafts",
          thread.cwd,
          Boolean(rowBranch),
          grouping === "status" && !thread.isPinned && group,
          showFailureBadge,
          JSON.stringify(upcomingWake(thread)),
        ],
        build: () =>
          sessionRow(thread, rowBranch, displayStatus, showFailureBadge),
        update(node, expanded = true) {
          if (node.hidden === expanded) {
            node.hidden = !expanded;
            visibilityChanged = true;
          }
          const face = node.firstElementChild;
          const row = face.firstElementChild;
          const current = thread.id === state.mainId ? "true" : null;
          if (row.ariaCurrent !== current) row.ariaCurrent = current;
          row.toggleAttribute("data-query-result", sessionMatches && !sideContext);
          updateRowTerminal(node, thread, search.title);
          updateRowTerminalMatches(node, thread, search.title, query, match, visibleShells);
          updateOwnerTerminalList(node, thread, search.title, query, match, terminalNumber === null ? shells : undefined, visibleShells);
          if (updateCatalogSideChats(node, thread.id, search.title, sides, shownSides, match, sideResults))
            visibilityChanged = true;
          if (face.dataset.color !== color) {
            let marker = face.querySelector(".row-title > .session-color-swatch");
            if (color) {
              if (!marker) {
                marker = el("span", "session-color-swatch");
                marker.setAttribute("role", "img");
                face.querySelector(".row-title").prepend(marker);
              }
              showSessionColor(marker, color);
              face.dataset.color = color;
            } else {
              marker?.remove();
              delete face.dataset.color;
            }
          }
          if (unread && !node.unreadDot) {
            const dot = el("span", "unread-dot");
            dot.title = "Unread";
            dot.append(el("span", "sr-only", "Unread. "));
            node
              .querySelector(".row-title > :not(.session-color-swatch)")
              .before(dot);
            node.unreadDot = dot;
          }
          if (node.unreadDot) {
            // Keep the target of a press connected when another client marks it read.
            node.unreadDot.toggleAttribute("hidden", !unread);
            node.unreadDot.classList.toggle("unread-dot", unread);
          }
          if (node.catalogTime !== catalogTime || node.timeLabel !== timeLabel) {
            timestampsChanged = true;
            const time = node.querySelector(".row-time");
            setTime(time, catalogTime, "", timeLabel);
            node.timeLabel = timeLabel;
            delete time.nextLabelAt;
            node.catalogTime = catalogTime;
          }
          if (timing) {
            const time = node.decisionTime ??= el("time", "decision-time");
            time.toggleAttribute("data-earliest", timing.at === earliest);
            const label = decisionTimeLabel(timing, earliest);
            if (time.textContent !== label || time.at !== timing.at) {
              const date = new Date(timing.at);
              time.textContent = label;
              time.dateTime = date.toISOString();
              time.title = `${timing.label} ${timeDetail(date)}`;
              time.setAttribute("aria-label", time.title + (timing.at === earliest ? " · Earliest known" : ""));
              time.at = timing.at;
            }
            if (!time.parentNode) node.querySelector(".row-labels").append(time);
          } else if (node.decisionTime) {
            node.decisionTime.remove();
            node.decisionTime = null;
          }
          if (draft && Boolean(node.draftAtDate) !== draftAtDate) {
            const marker = node.querySelector(".draft-marker");
            const time = node.querySelector(".row-time");
            if (draftAtDate) {
              const metadata = el("span", "row-time-with-draft");
              time.replaceWith(metadata);
              metadata.append(time, marker);
            } else {
              time.parentElement.replaceWith(time);
              node.querySelector(".row-title > bdi").before(marker);
            }
            node.draftAtDate = draftAtDate;
          }
          updateCatalogRowSearch(node, thread, search);
        },
      },
    });
  }
  if (filter === "attention") earliest = earliestDecisionTime(visible.filter((entry) => entry.needsResponse));
  const partialDraftCount =
    uncheckedDrafts &&
    [...uncheckedDrafts].some(
      (id) => matchesCatalogColor(id) && isCatalogDraft(id),
    );
  if (checkClearedDrafts && state.catalogStatus === "ready") {
    if (counts.drafts) checkClearedDrafts = false;
    else if (!partialDraftCount) {
      checkClearedDrafts = false;
      filter = "all";
      return renderCatalog();
    }
  }
  const draftCount = `${counts.drafts}${partialDraftCount ? "+" : ""}`;
  const draftCountHint = partialDraftCount
    ? "More drafts may be in older sessions."
    : "";
  const countWithUnchecked = (count, unchecked) =>
    unchecked && [...unchecked].some(matchesCatalogColor) ? `${count}+` : count;
  statusFilters.sync(
    filter,
    Boolean(counts.drafts || partialDraftCount || filter === "drafts"),
    { ...counts, drafts: draftCount, terminals: countWithUnchecked(counts.terminals, uncheckedTerminals),
      ringing: countWithUnchecked(counts.ringing, uncheckedRinging) },
    draftCountHint,
    terminalIds.length > 0,
    ringingIds.length > 0,
  );
  showCatalogActivity(globalActivity);
  if (!catalogShown) {
    client.setCatalogPreviewPriority(null);
    client.setFocusedPreview(null);
    refreshCatalogTimes();
    return;
  }
  const focused = document.activeElement;
  const menuTrigger = rowMenu.focusedTrigger;
  const trigger = menuTrigger || focused;
  const entry = trigger?.closest(".session-entry");
  const control = catalogRowControl(trigger) ?? ".session-row";
  const focusedId = entry?.querySelector(".session-row")?.dataset.threadId;
  const followFocus =
    focusedId &&
    !browsingCatalogByScroll &&
    !entry.hasAttribute("data-pinned") &&
    (menuTrigger || trigger.matches(":focus-visible")) &&
    catalogControlInView(trigger);
  if (
    !previewReadingAnchor &&
    client.catalogPreviewsPending &&
    (phoneHeader.matches || state.selectedId) &&
    !pendingCatalogReturn &&
    !reloadCatalogPosition &&
    state.connection === "connected" &&
    (renderedThread ?? null) === (state.selectedId ?? null) &&
    $("catalog").scrollTop &&
    $("catalog").clientHeight
  ) {
    const top = followFocus
      ? {
          row: entry,
          y:
            entry.getBoundingClientRect().top -
            $("catalog").getBoundingClientRect().top,
        }
      : catalogScrollAnchor();
    if (top?.row.id) {
      const scroll = $("catalog").scrollTop;
      previewReadingAnchor = {
        id: top.row.id,
        y: top.y,
        scroll,
        contentTop: top.y + scroll,
        focusId: followFocus ? entry.id : null,
        session: state.selectedId,
        account: state.catalogAccount,
        scope: catalogReturnScope(),
      };
    }
  }
  const previewAnchor = previewReadingAnchor;
  const heading = focused
    ?.closest(".group-row")
    ?.querySelector(".group-toggle");
  let browse = heading && focused.matches(".group-browse") ? focused : null;
  const followBrowse =
    browse &&
    !browsingCatalogByScroll &&
    focused.matches(":focus-visible") &&
    catalogControlInView(focused);
  const browseScroll = browse ? $("catalog").scrollTop : null;
  const folds = catalogGroupFolds(query);
  const filtered = Boolean(
    query || filter !== "all" || catalogColor || catalogDirectory,
  );
  const preferred = !document.hidden && (filtered || folds.size || agentStates.size)
    ? new Set() : null;
  const menuBeforeLayout = rowMenu.captureRowPosition();
  const bellActions = !link && ringingOwners?.size ? [] : null;
  const tree = link ? visible : catalogAgentTree.render(visible, id => client.catalogRow(id, threads), {
    account: state.catalogAccount,
    scope: filtered ? JSON.stringify([query, filter, catalogColor, catalogDirectory]) : "",
    searching: Boolean(query), otherAgents,
    preferred, match, agentStates, ringingOwners, bellActions, waitingAgents,
    changed() { visibilityChanged = true; },
  });
  const entries = catalogEntries(tree, grouping, folds, exactId, preferred);
  let structureChanged = false;
  if (previousRows) {
    const edited = entries.filter(entry => entry.build);
    if (entries.length !== previous.size || !startsWithRenderedKeys(entries, previous) ||
        edited.some(({ key, version }) => !sameRowVersion(previous.get(key)?.version, version))) {
      catalogOptions = null;
      return renderCatalog(calendarChanged);
    }
    for (const { key, update } of edited) update(previous.get(key).node);
  } else {
    ccxBoot.claimCatalog?.(list, entries);
    structureChanged = reconcile(list, entries, rowsBeforeCatalogSearch);
  }
  patchableCatalog = !query && filter === "all" && grouping !== "status" && !revealedDecision;
  list.toggleAttribute("data-default-page", defaultPage);
  if (!query) rowsBeforeCatalogSearch = undefined;
  ccxBoot.restoreCatalogFocus(state.catalogStatus === "ready");
  if (bellActions?.length) catalogAgentTree.updateBellLabels(bellActions, compactSessionDirectory);
  const earliestTime = earliest === undefined ? null : list.querySelector(".decision-time[data-earliest]");
  earliestDecision = earliestTime && {
    id: earliestTime.closest(".session-row").dataset.threadId,
    at: earliest,
    account: state.catalogAccount,
    scope: catalogReturnScope(),
  };
  if (!earliestDecision && document.activeElement === earliestDecisionButton)
    (filter === "attention" ? $("open-decision-inbox") : activeCatalogFilter())?.focus({ preventScroll: true });
  earliestDecisionButton.hidden = !earliestDecision;
  visibleCatalogEntries = undefined;
  clearCatalogKeyRows();
  if (catalogPreview) catalogPreview.visibleIds = undefined;
  client.setCatalogPreviewPriority(preferred, Boolean(query || filter !== "all"));
  if (document.hidden) client.setFocusedPreview(null);
  const sameTimes = !structureChanged && !visibilityChanged && !timestampsChanged && lastCatalogTick !== undefined;
  refreshCatalogTimes(calendarChanged, sameTimes);
  rowMenu.finishRowLayout(menuBeforeLayout);
  const noGroupChoice = catalogGroupChoices.length < 2;
  const groupAction = $("choose-catalog-group");
  if (groupAction.disabled !== noGroupChoice) {
    groupAction.disabled = groupAction.hidden = noGroupChoice;
    const jump = $("catalog-group-jump");
    if (noGroupChoice && document.activeElement === jump) {
      const filters = $("catalog-filter-jump");
      (filters.hidden ? groupingSelect : filters).focus({ preventScroll: true });
    }
    jump.hidden = noGroupChoice;
  }
  updateGroupFoldOption("collapse-catalog-groups", true);
  updateGroupFoldOption("expand-catalog-groups", false);
  const noOpenBranches = Boolean(link) || !catalogAgentTree.canCollapseBranches;
  if (agentFoldOption.disabled !== noOpenBranches) {
    if (noOpenBranches && document.activeElement === agentFoldJump) {
      const filters = $("catalog-filter-jump");
      (filters.hidden ? groupingSelect : filters).focus({ preventScroll: true });
    }
    agentFoldOption.disabled = agentFoldOption.hidden = agentFoldJump.hidden = noOpenBranches;
  }
  refreshGroupChoices();
  if (structureChanged || visibilityChanged) {
    sessionSelection.sync();
    syncRowShortcuts();
  }
  syncSelectionActions(sessionSelection.count);
  syncPinReorder();
  if (focusedId) {
    const getControl = () =>
      catalogFocusTarget(list, previous?.keys() ?? [], focusedId, control);
    const updated = $(`session-entry-${focusedId}`);
    const target = getControl();
    if (!updated && !threads.length && state.catalogStatus !== "ready" &&
        !state.selectedId && focused.matches(".session-row")) {
      const account = state.catalogAccount, scope = catalogReturnScope(), navigation = catalogNavigation;
      ccxBoot.holdCatalogFocus(focusedId, () => state.catalogAccount === account && !state.selectedId &&
        catalogReturnScope() === scope && catalogNavigation === navigation);
    } else if (
      (!updated || updated.hidden || (!menuTrigger && !focused.isConnected)) &&
      target !== document.activeElement
    )
      target?.focus({ preventScroll: true });
    if (
      followFocus &&
      !updated?.hasAttribute("data-pinned") &&
      list.contains(target) &&
      !catalogControlInView(target)
    ) {
      if (menuTrigger && updated && !updated.hidden) rowMenu.dismiss(true);
      if (target === document.activeElement)
        revealCatalogFocus(getControl, { center: true });
    }
  } else if (heading && !heading.isConnected) {
    const current = list.querySelector(
      `.group-toggle[data-group="${CSS.escape(heading.dataset.group)}"]`,
    );
    const members = heading.getAttribute("aria-controls").split(" ").map($);
    const member = members.find((el) => el && !el.hidden);
    const hidden = members.find(Boolean);
    const groupRow = current?.closest(".group-row");
    const groupCheckbox =
      focused.matches(".group-select input") &&
      groupRow?.querySelector(".group-select:not([hidden]) input");
    if (browse) browse = groupRow?.querySelector(".group-browse");
    const target =
      groupCheckbox ||
      browse ||
      current ||
      member?.querySelector(".session-row") ||
      (hidden &&
        list.querySelector(
          `.group-toggle[aria-controls~="${CSS.escape(hidden.id)}"]`,
        )) ||
      list.querySelector(
        ".group-toggle, .session-entry:not([hidden]) .session-row",
      ) ||
      activeCatalogFilter();
    target?.focus({ preventScroll: true });
  }
  if (browse && document.activeElement === browse) {
    if (followBrowse && !catalogControlInView(browse))
      revealCatalogFocus(() => browse, { center: true });
    else if (!followBrowse && $("catalog").scrollTop !== browseScroll)
      $("catalog").scrollTop = browseScroll;
  }
  const titlePage = footerTitleSearch();
  let moreLabel = "Load more sessions";
  if (titlePage) {
    moreLabel =
      titlePage.status === "retry"
        ? "Retry loading title matches"
        : titlePage.status === "loading"
          ? "Loading title matches…"
          : "Load more title matches";
  } else if (filterStatus === "more") {
    if (catalogDirectory) moreLabel = "Load more in this directory";
    else if (filter === "drafts") moreLabel = "Load more drafts";
    else if (filter === "ringing") moreLabel = "Load more sessions with unread terminal bells";
    else if (filter === "terminals") moreLabel = "Load more sessions with terminals";
  }
  if (moreSessions.textContent !== moreLabel)
    moreSessions.textContent = moreLabel;
  syncMoreSessionsDisabled();
  $("select-all-sessions").textContent =
    client.hasMoreCatalogThreads ||
    filterStatus === "loading" ||
    filterStatus === "retry"
      ? "Select loaded"
      : "Select all";
  const attachmentsToggle = $("filter-draft-attachments");
  attachmentsToggle.hidden = filter !== "drafts";
  attachmentsToggle.setAttribute("aria-pressed", String(draftsWithAttachments));
  searchSummary.hidden =
    (!query || Boolean(link?.error)) && attachmentsToggle.hidden;
  $("catalog-match-count").hidden = !query || Boolean(link && !found);
  $("catalog").classList.toggle("searching-link", Boolean(link));
  const searchAll = $("search-all-sessions");
  searchAll.hidden = localIds !== null || Boolean(link || catalogColor);
  searchAll.disabled = searchAll.hidden || state.connection !== "connected";
  const searchAllLabel = catalogDirectory
    ? "Search messages"
    : exactId ? "Search mentions" : "Search all sessions";
  const searchAllText = searchAll.querySelector("span");
  if (searchAllText.textContent !== searchAllLabel)
    searchAllText.textContent = searchAllLabel;
  searchAll.setAttribute("aria-label", catalogDirectory ? "Search messages in this directory" : searchAllLabel);
  const showTitleSearch =
    !isTerminalFilter(filter) && (catalogDirectory || (!catalogColor && localIds === null));
  catalogLookup.hidden =
    !query ||
    Boolean(link?.error) ||
    (!exactId && !link?.links && !showTitleSearch);
  const lookupStatus = found ? "found" : savedSearch?.status;
  const lookupState = link
    ? null
    : (exactId ? idLookupStates : titleSearchStates)[lookupStatus];
  if (!catalogLookup.hidden) {
    const label = link?.links
      ? (link.idsOnly ? "Find sessions by ID" : "Find linked sessions")
      : link
        ? sessionLinkStatus(lookupStatus, link.side)
        : (lookupState?.label ?? (exactId ? "Find by ID" : "Search titles"));
    const text = catalogLookup.querySelector("span");
    if (text.textContent !== label) text.textContent = label;
    catalogLookup.title = link
      ? label
      : exactId
        ? "Find this exact saved session"
        : "Search saved titles and previews using the capitalization you typed";
    catalogLookup.setAttribute(
      "aria-label",
      lookupStatus || link
        ? label
        : exactId
          ? "Find session by ID"
          : catalogDirectory
            ? "Search titles in this directory"
            : label,
    );
    catalogLookup.setAttribute(
      "aria-disabled",
      String(
        state.connection !== "connected" ||
          state.catalogStatus !== "ready" ||
          ["loading", "found", "done", "unsupported"].includes(lookupStatus),
      ),
    );
  }
  const compactActions = visible.length > 0 && !catalogDirectory && !link && !exactId &&
    !lookupStatus && !catalogLookup.hidden && !searchAll.hidden;
  searchSummary.toggleAttribute("data-extra-search", compactActions);
  if (!compactActions && searchOptions.getAttribute("aria-expanded") === "true")
    searchOptions.setAttribute("aria-expanded", "false");
  catalogMatchCounts = query ? { sessions: visible.length, conversations: queryMatchCount } : null;
  syncCatalogMatchCount();
  const empty = $("list-empty");
  empty.hidden = visible.length > 0;
  if (filtered || clearedCatalogFilters?.grouping !== grouping ||
      clearedCatalogFilters?.account !== state.catalogAccount) clearedCatalogFilters = null;
  displayedCatalogReset = catalogResetAction();
  if (!displayedCatalogReset && document.activeElement === resetCatalog)
    activeCatalogFilter()?.focus({ preventScroll: true });
  resetCatalog.hidden = !displayedCatalogReset;
  const undo = Boolean(clearedCatalogFilters);
  const label = undo ? "Restore cleared filters and search" : "Clear filters and search";
  if (resetCatalog.title !== label) {
    resetCatalog.toggleAttribute("data-undo", undo);
    resetCatalog.title = label;
    resetCatalog.setAttribute("aria-label", label);
    resetCatalog.querySelector("span").firstChild.data = undo ? "Undo" : "Clear";
    resetCatalog.querySelector("span span").textContent = undo ? " clear" : " filters";
    resetCatalog.querySelector("path").setAttribute("display", undo ? "none" : "inline");
    resetCatalog.querySelector("use").setAttribute("display", undo ? "inline" : "none");
  }
  syncCatalogPaging(link);
  if (!empty.hidden) {
    if (state.connection !== "connected")
      empty.textContent =
        state.connection === "connecting"
          ? "Connecting to the daemon…"
          : "Waiting for the daemon. If the web server restarted, reopen the private URL printed by the CLI.";
    else if (state.catalogStatus === "error")
      empty.textContent = "Could not load sessions.";
    else if (link) {
      if (link.error) empty.textContent = link.error;
      else if (link.links)
        empty.textContent = link.idsOnly
          ? "Choose Find sessions by ID to review the pasted IDs."
          : "Choose Find linked sessions to review the pasted links.";
      else if (found)
        empty.textContent =
          "The linked conversation does not match your active filters.";
      else if (lookupStatus === "unsupported")
        empty.textContent =
          "This daemon cannot look up this saved conversation. Open the copied link in your address bar.";
      else if (lookupStatus === "done")
        empty.textContent = "No saved conversation matches this link here.";
      else if (lookupStatus === "retry")
        empty.textContent = "Could not check the link. Try again.";
      else if (lookupStatus === "loading")
        empty.textContent = "Checking the saved conversation…";
      else
        empty.textContent =
          filter === "drafts"
            ? `Choose ${sessionLinkStatus(null, link.side)} to check this link in Drafts.`
            : `Press Enter to find the linked ${link.side ? "side chat" : "session"}.`;
    } else if (lookupState) empty.textContent = lookupState.empty;
    else if (filterStatus === "retry")
      empty.textContent = catalogDirectory
        ? "Could not check older sessions in this directory."
        : filter === "drafts"
          ? "Could not check older sessions for drafts."
          : filter === "ringing"
            ? "Could not check older sessions for unread terminal bells."
          : filter === "terminals"
            ? "Could not check older sessions for terminals."
            : "Could not check older sessions for this color.";
    else if (state.catalogStatus === "loading" || filterStatus === "loading")
      empty.textContent = "Loading sessions…";
    else if (filter === "drafts") {
      if (draftsWithAttachments)
        empty.textContent = partialDraftCount
          ? "No loaded drafts with attachments match."
          : query || catalogColor || catalogDirectory
            ? "No drafts with attachments match these filters."
            : "No drafts with attachments in this tab.";
      else if (query || catalogColor || catalogDirectory)
        empty.textContent = partialDraftCount
          ? "No loaded drafts match these filters."
          : "No drafts in this tab match these filters.";
      else
        empty.textContent = partialDraftCount
          ? "No drafts in the loaded sessions in this tab."
          : "No drafts in this tab.";
    } else if (filter === "ringing")
      empty.textContent = !ringingIds.length ? "No session terminals have unread bells in this tab."
        : client.hasMoreCatalogThreads ? "No loaded sessions with unread terminal bells match these filters."
        : "No sessions with unread terminal bells match these filters.";
    else if (filter === "terminals")
      empty.textContent = !terminalIds.length ? "This tab has no session terminals."
        : client.hasMoreCatalogThreads ? "No loaded sessions with terminals match these filters."
        : "No sessions with terminals match these filters.";
    else if (catalogColor === "none" && !state.preferences)
      empty.textContent = state.preferencesError
        ? "Session colors are unavailable."
        : "Loading session colors…";
    else if (catalogColor)
      empty.textContent = client.hasMoreCatalogThreads
        ? "No loaded sessions match this color filter."
        : "No sessions match this color filter.";
    else if (catalogDirectory)
      empty.textContent = client.hasMoreCatalogThreads
        ? "No matching sessions loaded in this directory."
        : "No sessions in this directory match the current filters.";
    else if (!query && filter === "unread")
      empty.textContent = state.hasMoreThreads
        ? "No unread results in the loaded sessions."
        : "No unread results.";
    else if (!query && filter === "failed")
      empty.textContent = "No loaded sessions have a failed last turn.";
    else if (exactId) empty.textContent = "Find this session by its saved ID.";
    else if (query) empty.textContent = "No matches in the loaded sessions.";
    else if (filter !== "all")
      empty.textContent = state.hasMoreThreads
        ? "No matches in the loaded sessions."
        : "No sessions match this filter.";
    else
      empty.textContent =
        "No sessions yet. Start a new session to message Codex.";
  }
  // The search controls and footer can resize the catalog.
  if (previewAnchor) settlePreviewReadingRow(previewAnchor);
}

function reviewFollowup(control) {
  const { followupThread: id, followupPrompt: prompt } = control.dataset;
  const owner = Number(control.dataset.followupAccount);
  const current = () =>
    control.isConnected &&
    state.catalogAccount === owner &&
    state.selectedId === id &&
    state.thread?.id === id &&
    !state.sessionUnavailable;
  if (!current()) return;
  const modal = $("dialog");
  const preview = el("p", "followup-prompt", prompt);
  preview.dir = "auto";
  const cancel = button("Cancel", "secondary", () => modal.close());
  const add = button("Add to draft", "primary", () => {
    if (!current() || !canCompose(true) || sending.has(id)) return;
    try {
      appendToDraft(id, prompt, [], MAX_WEB_FRAME_BYTES);
      modal.close();
      messageBox.focus({ preventScroll: true });
      messageBox.setSelectionRange(
        messageBox.value.length,
        messageBox.value.length,
      );
    } catch (error) {
      showError(error);
    }
  });
  dialog("Suggested follow-up", preview, [cancel, add], owner);
  refreshDialog = () => {
    if (!current()) modal.close();
    else add.disabled = !canCompose(true) || sending.has(id);
  };
  refreshDialog();
}

function followupSuggestion(suggestion, documentTarget, fileEnvironment) {
  const actionable = Boolean(suggestion.prompt?.trim());
  const node = el(
    actionable ? "button" : "span",
    actionable ? "followup-suggestion" : "",
  );
  inlineText(node, suggestion.label, documentTarget, !actionable, undefined, false, fileEnvironment);
  if (actionable) {
    node.type = "button";
    node.dir = "auto";
    node.setAttribute("aria-haspopup", "dialog");
    node.title = "Review suggested prompt";
    node.dataset.followupThread = state.selectedId;
    node.dataset.followupAccount = String(state.catalogAccount);
    node.dataset.followupPrompt = suggestion.prompt;
    node.append(icon("chevron"));
    node.onclick = () => reviewFollowup(node);
  }
  return node;
}

function inlineText(
  parent,
  text,
  documentTarget,
  links = true,
  citations,
  ranges = false,
  fileEnvironment,
) {
  const spans = ranges ? proseFileRanges(text, state?.thread?.cwd, fileEnvironment) : null;
  let span = spans?.next().value,
    offset = 0;
  function appendPlain(end) {
    while (span && span.end <= end) {
      if (span.start >= offset) {
        parent.append(text.slice(offset, span.start));
        const source = text.slice(span.start, span.end);
        const link = fileAnchor(span.target, span.label);
        link.dataset.proseRange = "";
        if (source !== span.label) link.dataset.proseSource = source;
        parent.append(link);
        offset = span.end;
      }
      span = spans.next().value;
    }
    if (offset < end) parent.append(text.slice(offset, end));
    offset = end;
  }
  for (const match of text.matchAll(inlineMarkdownTokens)) {
    if (match.index < offset) continue;
    // A punctuation escape or an underscore pair can fall inside a filename.
    while (span && span.end <= offset) span = spans.next().value;
    while (span && span.end <= match.index) appendPlain(span.end);
    if (
      span &&
      span.start >= offset &&
      span.start <= match.index &&
      span.end >= match.index + match[0].length &&
      (match[1] || match[4] === "__" || match[6] === "_")
    ) {
      appendPlain(span.end);
      continue;
    }
    appendPlain(match.index);
    if (match[1]) parent.append(match[1]);
    else if (match[2]) {
      const code = el("code", "", match[3]);
      code.dir = "auto";
      parent.append(code);
    } else if (match[4] || match[6]) {
      const span = el(match[4] === "~~" ? "del" : match[4] ? "strong" : "em");
      const left = text[match.index - 1],
        right = text[match.index + match[0].length];
      inlineText(
        span,
        match[5] || match[7],
        documentTarget,
        links,
        citations,
        ranges &&
          (!left || /[\s([<"']/.test(left)) &&
          (!right || /[\s)\]>"'.,;:!?]/.test(right)),
        fileEnvironment,
      );
      parent.append(span);
    } else if (!match[8] && match[9] === "") {
      parent.append(match[0]);
    } else {
      const authored = (match[10] || match[11]).replace(/^<|>$/g, "");
      const citation = citations?.get(authored);
      const image = match[8] === "!" && !citation;
      if (match[8] && citation) parent.append("!");
      if (citation?.followup) {
        parent.append(followupSuggestion(citation, documentTarget, fileEnvironment));
        offset = match.index + match[0].length;
        continue;
      }
      const label = citation?.label ?? match[9];
      const target = citation ? citation.href : authored;
      let url;
      try {
        url = new URL(target);
      } catch {
        /* Relative paths can refer to a file in this session. */
      }
      const web =
        links &&
        url &&
        ["https:", "http:"].includes(url.protocol) &&
        (!image || (!url.username && !url.password));
      const local =
        links && resolveLocalLink(target, state?.thread?.cwd, { documentPath: documentTarget?.path, fileEnvironment });
      if (local && local.path === documentTarget?.path) {
        if (documentTarget.encoding) local.encoding = documentTarget.encoding;
        if (documentTarget.previewBytes) local.previewBytes = documentTarget.previewBytes;
      }
      const thread = links && !image && !citation && threadLinkId(target);
      const link = thread
        ? threadAnchor(thread)
        : local
          ? fileAnchor(local)
          : el(web ? "a" : "span");
      link.dir = "auto";
      link.title = citation ? local?.path || label : target;
      if (web || local || thread) link.dataset.markdownHref = target;
      if (web) {
        link.href = url.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      if (image) link.dataset.imageAlt = label;
      if (citation) link.textContent = label;
      else if (label) inlineText(link, label, documentTarget, false);
      else
        link.textContent = image ? target.split("/").at(-1) || "Image" : target;
      if (image && local) {
        parent.append(inlineImagePreview(link, label, readLocalPreview));
      } else parent.append(link);
      if (local && !image && !local.line && !local.anchor) {
        link.dataset.worktreeCandidate = "";
        if (discoverWorktree(local.path)) addWorktreeLink(link);
      }
    }
    offset = match.index + match[0].length;
  }
  appendPlain(text.length);
}
function fencedCode(language, text, inTranscript) {
  const block = el("div", "code-block");
  block.dataset.language = language;
  const header = el("div", "code-header");
  if (language) header.append(el("span", "", language));
  const copy = button("Copy", "copy-code", async () => {
    const copied = await copyText(
      text,
      "Code copied",
      "Copy this code block",
      true,
      () => copy.getClientRects().length > 0,
    );
    if (copied === undefined) return;
    copy.textContent = copied ? "Copied" : "Copy";
    copy.setAttribute("aria-label", copied ? "Code copied" : "Copy code");
  });
  copy.setAttribute("aria-label", "Copy code");
  header.append(copy);
  if (inTranscript)
    header.append(slackShareButton("code", "snippet-slack", () => text));
  block.append(header);
  if (["diff", "patch"].includes(language)) block.append(diffBlock(text));
  else {
    const pre = el("pre");
    const code = el("code");
    highlightToolText(code, text, language);
    pre.append(code);
    block.append(pre);
  }
  return block;
}
function tableCells(line) {
  if (!line?.includes("|")) return null;
  const text = line.trim();
  let cells;
  if (/[\\`]/.test(text)) {
    cells = [""];
    let fence = 0;
    for (const [chunk] of text.matchAll(/\\.|`+|\||[^\\`|]+|\\/g)) {
      if (chunk === "|" && !fence) cells.push("");
      else {
        if (chunk.startsWith("`") && (!fence || fence === chunk.length))
          fence = fence ? 0 : chunk.length;
        cells[cells.length - 1] += chunk;
      }
    }
    if (cells.length < 2) return null;
  } else cells = text.split("|");
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.map((cell) => cell.trim());
}
function markdownTableRow(rows, cells, columns, inline) {
  const row = rows.insertRow();
  for (let index = 0; index < columns; index++) {
    const cell = row.insertCell();
    cell.dir = "auto";
    inline(cell, cells[index] || "");
  }
}
function couldCompleteTableDivider(header, prefix) {
  const columns = tableCells(header)?.length;
  if (!columns) return false;
  const cells = prefix.trimStart().replace(/^\|/, "").split("|");
  const last = cells.pop();
  return cells.length < columns && cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell)) &&
    /^\s*:?(?:-{0,2}|-{3,}:?\s*)$/.test(last);
}
class MarkdownTableScroll extends HTMLElement {
  #size = new ResizeObserver(() => {
    const overflowing = this.clientWidth > 0 && this.scrollWidth > this.clientWidth;
    if (overflowing === this.hasAttribute("tabindex")) return;
    if (overflowing) {
      this.tabIndex = 0;
      this.setAttribute("role", "region");
      this.setAttribute("aria-label", "Scrollable table");
    } else {
      this.removeAttribute("tabindex");
      this.removeAttribute("role");
      this.removeAttribute("aria-label");
    }
  });

  constructor() {
    super();
    this.addEventListener("keydown", (event) => {
      if (
        event.target !== this ||
        !this.hasAttribute("tabindex") ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.defaultPrevented || isCompositionKey(event) ||
        (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
      ) return;
      event.preventDefault();
      this.scrollLeft += event.key === "ArrowRight" ? 40 : -40;
    });
  }

  connectedCallback() {
    this.#size.observe(this);
    this.#size.observe(this.firstElementChild);
  }

  disconnectedCallback() {
    this.#size.disconnect();
  }
}
customElements.define("markdown-table-scroll", MarkdownTableScroll);

function markdown(text, documentTarget, citations, ranges = false, tail, fileEnvironment) {
  const inline = (parent, part) =>
    inlineText(parent, part, documentTarget, true, citations, ranges, fileEnvironment);
  const body = el("div", "rich");
  const lines = String(text || "").split(/\r?\n/);
  function markBlockEnd(index) {
    // Appended text can still change an unterminated line, including a closing fence.
    if (tail && index < lines.length - 1) {
      tail.line = index + 1;
      tail.blocks = body.childElementCount;
    }
  }
  function heading(level, index) {
    const node = el(`h${Math.min(6, level + 2)}`);
    node.dir = "auto";
    node.dataset.markdownLevel = String(level);
    // More text can finish the heading or turn its line into a table header.
    if (documentTarget?.truncated && (index === lines.length - 1 ||
        (index === lines.length - 2 && couldCompleteTableDivider(lines[index], lines[index + 1]))))
      node.setAttribute("data-incomplete-heading", "");
    return node;
  }
  let paragraphStart, quote;
  function finishParagraph(end, node) {
    if (paragraphStart === undefined) return;
    node ??= el("p");
    node.dir = "auto";
    const source = end === paragraphStart + 1 ? lines[paragraphStart] : lines.slice(paragraphStart, end).join("\n");
    inline(node, source);
    body.append(node);
    paragraphStart = undefined;
  }
  const lists = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})[\t ]*([^`\s]*)/.exec(line);
    if (fence) {
      finishParagraph(i);
      const code = [];
      const close = new RegExp(
        `^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`,
      );
      while (++i < lines.length && !close.test(lines[i])) code.push(lines[i]);
      body.append(
        fencedCode(
          fence[2],
          code.join("\n") + (i < lines.length && code.length ? "\n" : ""),
          !documentTarget,
        ),
      );
      markBlockEnd(i);
      quote = null;
      lists.length = 0;
      continue;
    }
    const divider =
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(
        lines[i + 1] ?? "",
      ) && tableCells(lines[i + 1]);
    const headings = divider && tableCells(line);
    if (headings && headings.length === divider.length) {
      finishParagraph(i);
      const wrap = el("markdown-table-scroll", "table-scroll");
      const table = el("table");
      const headers = table.createTHead().insertRow();
      for (const [index, heading] of headings.entries()) {
        const th = el("th");
        th.dir = "auto";
        th.scope = "col";
        const left = divider[index].startsWith(":");
        const right = divider[index].endsWith(":");
        if (left || right)
          th.dataset.markdownAlign =
            left && right ? "center" : left ? "left" : "right";
        inline(th, heading);
        headers.append(th);
      }
      const rows = table.createTBody();
      i++;
      let cells;
      while ((cells = tableCells(lines[i + 1]))) {
        i++;
        markdownTableRow(rows, cells, headings.length, inline);
      }
      wrap.append(table);
      body.append(wrap);
      // Completed table rows can be retained while the last line is still growing.
      if (tail && (i === lines.length - 1 && rows.rows.length > 0 ||
          i === lines.length - 2 && lines.at(-1) === "")) {
        tail.tableBlock = body.childElementCount - 1;
        tail.tableRows = rows.rows.length - Number(i === lines.length - 1);
      }
      quote = null;
      lists.length = 0;
      continue;
    }
    const li = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/.exec(line);
    if (li) {
      finishParagraph(i);
      const indent = li[1].replace(/\t/g, "    ").length;
      while (lists.length && lists.at(-1).indent > indent) lists.pop();
      const ordered = /^\d/.test(li[2]);
      const tag = ordered ? "ol" : "ul";
      if (
        lists.at(-1)?.indent === indent &&
        lists.at(-1).node.localName !== tag
      )
        lists.pop();
      if (lists.at(-1)?.indent !== indent) {
        const node = el(tag);
        if (ordered) node.start = parseInt(li[2], 10);
        (lists.at(-1)?.node.lastElementChild || body).append(node);
        lists.push({ indent, node });
      }
      const entry = el("li");
      entry.dir = "auto";
      const check = /^\[([ xX])\]\s+(.+)$/.exec(li[3]);
      let box;
      if (check) {
        entry.className = "task-line";
        box = el("input");
        box.type = "checkbox";
        box.disabled = true;
        box.checked = check[1] !== " ";
        entry.append(box);
      }
      inline(entry, check ? check[2] : li[3]);
      if (box) box.setAttribute("aria-label", entry.textContent);
      lists.at(-1).node.append(entry);
      quote = null;
      continue;
    }
    lists.length = 0;
    if (line.startsWith(">")) {
      finishParagraph(i);
      if (!quote) {
        quote = el("blockquote");
        quote.dir = "auto";
        body.append(quote);
      } else quote.append("\n");
      inline(quote, line.replace(/^> ?/, ""));
      continue;
    }
    quote = null;
    if (!line.trim()) {
      finishParagraph(i);
      markBlockEnd(i);
      continue;
    }
    const atx = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    const underline = paragraphStart !== undefined && /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (underline && !/^(?: {4}| {0,3}\t)/.test(lines[paragraphStart])) {
      finishParagraph(i, heading(underline[1][0] === "=" ? 1 : 2, i));
    } else if (atx) {
      finishParagraph(i);
      const node = heading(atx[1].length, i);
      inline(node, atx[2]);
      body.append(node);
    } else if (
      /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)
    ) {
      finishParagraph(i);
      body.append(el("hr"));
    } else {
      paragraphStart ??= i;
    }
  }
  finishParagraph(lines.length);
  return body;
}
const REPLY_CHUNK_SIZE = 8192;
// Keep inline elements intact and split at existing line breaks so copy and search keep their offsets.
function segmentReplyParagraphs(body) {
  for (const paragraph of body.children) {
    if (paragraph.localName !== "p" || paragraph.textContent.length <= 2 * REPLY_CHUNK_SIZE) continue;
    const chunks = document.createDocumentFragment();
    const part = document.createDocumentFragment();
    let used = 0;
    function finishPart() {
      const span = el("span", "reply-lines");
      span.append(part);
      chunks.append(span);
      used = 0;
    }
    for (let node = paragraph.firstChild; node;) {
      const next = node.nextSibling;
      if (node.nodeType === Node.TEXT_NODE) {
        const source = node.data;
        let start = 0, end = source.indexOf("\n", Math.max(0, REPLY_CHUNK_SIZE - used));
        while (end >= 0 && (next || end + 1 < source.length)) {
          part.append(source.slice(start, end + 1));
          finishPart();
          start = end + 1;
          end = source.indexOf("\n", start + REPLY_CHUNK_SIZE);
        }
        used += source.length - start;
        if (!start) part.append(node);
        else if (start < source.length) part.append(source.slice(start));
      } else {
        used += node.textContent.length;
        part.append(node);
      }
      node = next;
    }
    if (chunks.firstChild) finishPart();
    paragraph.replaceChildren(chunks, part);
  }
}
function assistantMarkdown(text, live = false, fileEnvironment, body) {
  // Directives may depend on reference definitions elsewhere in the reply.
  const resumable = live && typeof text === "string" &&
    !text.includes(":codex-file-citation{") &&
    !text.includes(":codex-followup[");
  const cwd = state?.thread?.cwd;
  const previous = body?.markdownTail;
  const resume = resumable && previous && previous.cwd === cwd &&
    previous.route === location.href &&
    previous.worktreeGeneration === worktreeLinks?.generation;
  let offset = resume ? previous.offset : 0;
  let blocks = resume ? previous.blocks : 0;
  let table = resume && previous.table;
  if (table) {
    const wrapper = body.children[table.block];
    const rows = wrapper.firstElementChild.tBodies[0];
    const columns = rows.parentElement.tHead.rows[0].cells.length;
    const inline = (node, part) => inlineText(node, part, undefined, true, undefined, true, fileEnvironment);
    const fresh = document.createElement("tbody");
    const pending = rows.rows[table.rows] ?? null;
    const lines = text.slice(table.offset).split(/\r?\n/);
    let index = 0;
    let complete = 0;
    for (; index < lines.length; index++) {
      const cells = tableCells(lines[index]);
      if (!cells) break;
      markdownTableRow(fresh, cells, columns, inline);
      if (index < lines.length - 1) complete++;
    }
    updateMarkdownChildren(rows, fresh, pending);
    for (let i = 0; i < complete; i++) table.offset = text.indexOf("\n", table.offset) + 1;
    table.rows += complete;
    if (index === lines.length || (index === lines.length - 1 && !lines[index])) {
      wrapper.nextSibling?.remove();
      return body;
    }
    offset = table.offset;
    blocks = table.block + 1;
    if (index < lines.length - 1) table = null;
  }
  const tail = resumable ? { line: 0, blocks: 0 } : null;
  const source = offset ? text.slice(offset) : text;
  const prepared = resumable
    ? null
    : prepareAssistantDirectives(source, fileEnvironment ? fileEnvironment.cwd : cwd, live);
  const fresh = markdown(
    prepared?.text ?? source,
    undefined,
    prepared?.links,
    true,
    tail,
    fileEnvironment,
  );
  // A paragraph already on screen may contain the reader's selection or focused link.
  if (!live && !body && source?.length > 2 * REPLY_CHUNK_SIZE) segmentReplyParagraphs(fresh);
  if (body) updateMarkdownChildren(body, fresh, body.children[blocks] ?? null);
  else body = fresh;
  if (tail) {
    for (let i = 0; i < tail.line; i++) offset = text.indexOf("\n", offset) + 1;
    if (tail.tableRows !== undefined) {
      table = { block: blocks + tail.tableBlock, rows: tail.tableRows, offset: text.lastIndexOf("\n") + 1 };
    }
    body.markdownTail = {
      offset, blocks: blocks + tail.blocks, table, cwd, route: location.href,
      worktreeGeneration: worktreeLinks?.generation,
    };
  } else if (previous) delete body.markdownTail;
  body.toggleAttribute("data-pending-followup", Boolean(prepared?.pending));
  return body;
}
const imageDialog = $("recorded-image");
const imageTitle = $("recorded-image-title");
const imageArea = $("recorded-image-area");
const fullImage = imageArea.querySelector("img");
const imageSizeButton = $("recorded-image-size");
const recordedSize = installImageSize(imageArea, imageSizeButton);
const imagePrevious = $("recorded-image-prev");
const imageNext = $("recorded-image-next");
const imageState = $("recorded-image-state");
const imageRetry = $("recorded-image-retry");
let galleryRequest = 0;
imageRetry.onclick = () => {
  if (activeRecordedImage) showRecordedImage(activeRecordedImage.opener);
};
const visibleImages = new Set();
let activeThumbnailReads = 0;
function loadVisibleImages() {
  while (activeThumbnailReads < 3 && visibleImages.size) {
    const loader = visibleImages.values().next().value;
    visibleImages.delete(loader);
    if (!loader.isConnected || loader.hidden) continue;
    thumbnailVisibility.unobserve(loader);
    activeThumbnailReads++;
    loader
      .load()
      .catch(() => {})
      .finally(() => {
        activeThumbnailReads--;
        loadVisibleImages();
      });
  }
}
const thumbnailVisibility = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting, intersectionRect } of entries) {
    if (
      isIntersecting &&
      intersectionRect.width > 0 &&
      intersectionRect.height > 0 &&
      target.isConnected
    )
      visibleImages.add(target);
    else visibleImages.delete(target);
  }
  loadVisibleImages();
});
customElements.define(
  "saved-image-loader",
  class extends HTMLElement {
    connectedCallback() {
      if (!this.hidden) thumbnailVisibility.observe(this);
    }
    disconnectedCallback() {
      thumbnailVisibility.unobserve(this);
      visibleImages.delete(this);
    }
  },
);

function recordedImagesInMessage() {
  const active = activeRecordedImage;
  if (!active || !active.current(state, active.opener)) return [];
  const message = active.opener.parentElement;
  return [...message.querySelectorAll(":scope > .attachment-opener")].filter(opener => {
    const image = opener.firstElementChild;
    return opener.loadSavedImage || (image.complete && image.naturalWidth > 0);
  });
}
function syncRecordedImageNavigation() {
  const images = recordedImagesInMessage();
  const opener = activeRecordedImage.opener;
  const index = images.indexOf(opener);
  const position = images.length > 1 && index >= 0 ? `${index + 1} of ${images.length}` : "";
  const label = opener.firstElementChild.alt;
  const caption = position ? `${label} ${position}` : label;
  setRecordedImageTitle(caption, position);
  fullImage.alt = caption;
  imagePrevious.hidden = imageNext.hidden = images.length < 2 || index < 0;
  imagePrevious.setAttribute("aria-disabled", String(index <= 0));
  imageNext.setAttribute("aria-disabled", String(index < 0 || index + 1 >= images.length));
}
function showRecordedImage(opener) {
  activeRecordedImage.opener = opener;
  const thumbnail = opener.firstElementChild;
  const request = ++galleryRequest;
  const current = () => request === galleryRequest && activeRecordedImage?.opener === opener &&
    activeRecordedImage.current(state, opener);
  recordedSize.fit();
  if (document.activeElement === imageRetry) $("recorded-image-close").focus({ preventScroll: true });
  imageRetry.hidden = true;
  if (opener.loadSavedImage && !thumbnail.naturalWidth) {
    fullImage.removeAttribute("src");
    fullImage.hidden = imageSizeButton.hidden = true;
    imageState.hidden = false;
    imageState.firstElementChild.textContent = "Loading image…";
    syncRecordedImageNavigation();
    opener.loadSavedImage().then(() => {
      if (current()) showRecordedImage(opener);
    }).catch(error => {
      if (current()) {
        imageState.firstElementChild.textContent = error.message;
        imageRetry.hidden = false;
      }
    });
    return;
  }
  fullImage.hidden = false;
  imageState.hidden = true;
  const fits = thumbnail.naturalWidth <= imageArea.clientWidth &&
    thumbnail.naturalHeight <= imageArea.clientHeight;
  if (fits && document.activeElement === imageSizeButton)
    $("recorded-image-close").focus({ preventScroll: true });
  imageSizeButton.hidden = fits;
  fullImage.src = thumbnail.src;
  syncRecordedImageNavigation();
}
function stepRecordedImage(offset) {
  const images = recordedImagesInMessage();
  const index = images.indexOf(activeRecordedImage?.opener);
  if (index >= 0 && images[index + offset]) showRecordedImage(images[index + offset]);
}
imagePrevious.onclick = () => stepRecordedImage(-1);
imageNext.onclick = () => stepRecordedImage(1);
imageDialog.onkeydown = event => {
  if (imageNext.hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      isCompositionKey(event) || !["ArrowLeft", "ArrowRight"].includes(event.key) ||
      (event.target === imageArea && imageArea.hasAttribute("data-actual-size"))) return;
  event.preventDefault();
  stepRecordedImage(event.key === "ArrowLeft" ? -1 : 1);
};
function setRecordedImageTitle(caption, position) {
  if (imageTitle.getAttribute("aria-label") === caption) return;
  imageTitle.setAttribute("aria-label", caption);
  imageTitle.firstElementChild.textContent = caption;
  imageTitle.lastElementChild.textContent = position ? position.replace(" of ", "/") : "Image";
}
function syncRecordedImageSize() {
  if (imageDialog.open) recordedSize.sync(fullImage);
}
const recordedResize = new ResizeObserver(syncRecordedImageSize);
const recordedHistory = new MutationObserver(() => {
  if (activeRecordedImage && !activeRecordedImage.current(state, activeRecordedImage.opener))
    closeRecordedImage(false);
});
fullImage.onload = syncRecordedImageSize;
function closeRecordedImage(restore = true) {
  const active = activeRecordedImage;
  if (!active) return;
  activeRecordedImage = null;
  galleryRequest++;
  imageState.hidden = imageRetry.hidden = true;
  fullImage.hidden = false;
  imagePrevious.hidden = imageNext.hidden = true;
  recordedResize.disconnect();
  recordedHistory.disconnect();
  imageDialog.close();
  fullImage.removeAttribute("src");
  fullImage.alt = "";
  imageSizeButton.hidden = true;
  setRecordedImageTitle("Attached image", "");
  recordedSize.fit();
  if (restore && active.current(state, active.opener))
    active.opener.focus({ preventScroll: true });
}
$("recorded-image-close").onclick = () => closeRecordedImage();
imageDialog.oncancel = (event) => {
  event.preventDefault();
  closeRecordedImage();
};
imageDialog.onclose = () => {
  if (!imageDialog.open) closeRecordedImage();
};
function generatedImageUrl(result) {
  if (typeof result !== "string" || !result) return null;
  if (inlineImage.test(result)) return result;
  try {
    const header = atob(result.slice(0, 24));
    const mime =
      rasterMime(header) ||
      (header.slice(4, 8) === "ftyp" &&
        /^(avif|avis)$/.test(header.slice(8, 12)) &&
        "image/avif");
    return mime ? `data:${mime};base64,${result}` : null;
  } catch {
    return null;
  }
}
function recordedThumbnail(body, source, label, position, item) {
  const caption = position ? `${label} ${position}` : label;
  const owner = state.selectedId,
    account = state.catalogAccount;
  const thumbnail = el("img", "attachment");
  const deferred = typeof source === "object";
  const current = (s, target) =>
    !accountResetting &&
    !draftScope.pending &&
    target.isConnected &&
    target.parentElement === body &&
    s?.catalogAccount === account &&
    s.selectedId === owner &&
    s.thread?.id === owner &&
    !s.sessionUnavailable &&
    ["online", "offline"].includes(client.historyAvailability(owner));
  const opener = button("", "attachment-opener", () => {
    if (!current(state, opener) || document.querySelector("dialog[open]"))
      return;
    activeRecordedImage = { opener, current };
    opener.focus({ preventScroll: true });
    showRecordedImage(opener);
    imageDialog.showModal();
    recordedResize.observe(imageArea);
    recordedHistory.observe($("messages"), { childList: true, subtree: true });
    for (const image of body.querySelectorAll(
      ":scope > .attachment-opener > img",
    )) {
      if (!image.complete) image.loading = "eager";
    }
    syncRecordedImageSize();
  });
  opener.title = `Open ${caption.toLowerCase()}`;
  opener.setAttribute("aria-label", opener.title);
  opener.setAttribute("aria-haspopup", "dialog");
  thumbnail.alt = label;
  thumbnail.loading = "lazy";
  thumbnail.decoding = "async";
  thumbnail.onload = () => {
    if (activeRecordedImage?.opener.parentElement === body)
      syncRecordedImageNavigation();
  };
  thumbnail.onerror = () => {
    if (deferred) return;
    if (activeRecordedImage?.opener === opener) closeRecordedImage(false);
    opener.replaceWith(thumbnail);
    if (activeRecordedImage?.opener.parentElement === body)
      syncRecordedImageNavigation();
  };
  opener.append(thumbnail);
  if (!deferred) {
    thumbnail.src = source;
    return opener;
  }
  const loader = el("saved-image-loader", "", "Load image");
  const sized =
    Number.isInteger(source.width) &&
    source.width > 0 &&
    Number.isInteger(source.height) &&
    source.height > 0;
  const scale = sized
    ? Math.min(1, 420 / source.width, 240 / source.height)
    : 1;
  thumbnail.width = sized ? Math.max(1, Math.round(source.width * scale)) : 144;
  thumbnail.height = sized
    ? Math.max(1, Math.round(source.height * scale))
    : 80;
  let loading,
    retry = false;
  opener.loadSavedImage = loader.load = () => {
    if (loading) return loading;
    if (!current(state, opener))
      return Promise.reject(new Error("Reopen the image in its conversation."));
    loader.textContent = "Loading image…";
    loading = client
      .readSavedImage(owner, item, source, retry)
      .then(async (value) => {
        if (!current(state, opener)) throw new Error("The session changed.");
        const url =
          item.type === "imageGeneration" ? generatedImageUrl(value) : value;
        if (!url || !inlineImage.test(url))
          throw new Error("This image format cannot be displayed.");
        thumbnail.loading = "eager";
        thumbnail.src = url;
        try {
          await thumbnail.decode();
        } catch {
          throw new Error("This saved image could not be displayed.");
        }
        if (!current(state, opener)) throw new Error("The session changed.");
        loader.hidden = true;
        opener.title = `Open ${caption.toLowerCase()}`;
        opener.setAttribute("aria-label", opener.title);
      })
      .catch((error) => {
        loading = null;
        retry = true;
        if (current(state, opener)) {
          loader.textContent = "Retry image";
          opener.title = error.message;
          opener.setAttribute("aria-label", `Retry ${caption.toLowerCase()}`);
        }
        throw error;
      });
    return loading;
  };
  opener.append(loader);
  return opener;
}

function isRecordedImage(part) {
  return part.type === "image" && (inlineImage.test(part.url || "") || Boolean(part.imageRef));
}

const recordingFormats = [
  { mime: "audio/wav", extension: "wav", aliases: ["audio/x-wav", "audio/wave", "audio/vnd.wave"] },
  { mime: "audio/mpeg", extension: "mp3", aliases: ["audio/mp3"] },
  { mime: "audio/mp4", extension: "m4a", aliases: ["audio/m4a", "audio/x-m4a"] },
  { mime: "audio/webm", extension: "webm" },
  { mime: "audio/ogg", extension: "ogg" },
];

function recordingFormat(mime) {
  return recordingFormats.find(format => format.mime === mime || format.aliases?.includes(mime));
}

function userAttachment(part, inputs) {
  if (part.type === "skill" || part.type === "mention")
    return inputs.some((p) => p.type === "text" && p.text.includes(part.name))
      ? null
      : { label: part.name };
  if (isRecordedImage(part))
    return { label: "Attached image", image: part.url, reference: part.imageRef };
  if (part.type === "audio" && typeof part.url === "string" && /^data:/i.test(part.url)) {
    const comma = part.url.indexOf(",");
    if (comma > 0 && comma < part.url.length - 1) {
      const [mime, ...params] = part.url.slice(5, comma).toLowerCase().split(";");
      const format = recordingFormat(mime);
      if (format && params.includes("base64"))
        return { label: "Audio recording", audio: part.url, format };
    }
  }
  const label =
    { image: "Image", localImage: "Image", audio: "Audio", localAudio: "Audio" }[
      part.type
    ] || readableType(part.type);
  const target =
    part.path ||
    part.fileId ||
    (/^https?:\/\//i.test(part.url || "") && part.url);
  return { label, target };
}

function recordingControls({ label, audio, format }, number) {
  const prefix = `data:${format.mime};`;
  const src = audio.startsWith(prefix) ? audio : prefix + audio.slice(audio.indexOf(";") + 1);
  const player = el("audio", "attachment");
  player.controls = true;
  player.preload = "none";
  player.setAttribute("aria-label", `${label} ${number}`);
  player.src = src;
  const link = el("a", "", "Download recording");
  link.setAttribute("aria-label", `Download recording ${number}`);
  link.download = `recording-${number}.${format.extension}`;
  link.href = src;
  const controls = document.createDocumentFragment();
  controls.append(player, link);
  return controls;
}

function userContent(inputs = [], item) {
  const body = el("div", "rich user-content");
  const images = inputs.filter(isRecordedImage).length;
  let index = 0;
  let recording = 0;
  for (const part of inputs) {
    if (part.type === "text") {
      const paragraph = el("p", "plain", part.text);
      paragraph.dir = "auto";
      const file = promptInputFile(part);
      // Canonical Windows disk paths can carry a verbatim drive prefix.
      const target = file && resolveLocalLink(file.path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, ""), null, { literal: true });
      if (target) {
        const link = fileAnchor(target, part.text);
        link.setAttribute("aria-label", `Open ${file.name}`);
        paragraph.replaceChildren(link);
      }
      body.append(paragraph);
      continue;
    }
    const attachment = userAttachment(part, inputs);
    if (!attachment) continue;
    const { label, image, reference, target } = attachment;
    if (part.type === "skill" || part.type === "mention") {
      body.append(el("code", "", label));
    } else if (image || (reference && item)) {
      const position = images > 1 ? `${++index} of ${images}` : "";
      body.append(recordedThumbnail(body, image || reference, label, position, item));
    } else if (attachment.audio) {
      body.append(recordingControls(attachment, ++recording));
    } else {
      const entry = el("p", "file-path", label);
      if (target) entry.append(" · ", part.path ? pathLink(part.path) : target);
      body.append(entry);
    }
  }
  return body;
}
function readableType(type) {
  return String(type || "Tool").replace(/([a-z])([A-Z])/g, "$1 $2");
}
function pretty(value) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
function toolCode(value, language, className = "") {
  const pre = el("pre", className);
  if (typeof value === "object" && value !== null) language = "json";
  if (language) pre.dataset.language = language;
  highlightToolText(pre, pretty(value) ?? "", language);
  return pre;
}
function syncWrapControl(pre, control, wrapped) {
  if (control.getAttribute("aria-pressed") !== String(wrapped))
    control.setAttribute("aria-pressed", String(wrapped));
  if (pre.clientWidth) {
    const hide = !wrapped && pre.scrollWidth <= pre.clientWidth + 1;
    if (hide && document.activeElement === control) pre.focus({ preventScroll: true });
    if (control.hidden !== hide) control.hidden = hide;
  }
}
function syncOutputWrap(pre) {
  const control = pre.parentElement?.querySelector(".output-wrap");
  if (!control) return;
  syncWrapControl(pre, control, pre.closest(".tool")?.hasAttribute("data-output-wrap") ?? false);
}
function keepCodeSelection(event, pre) {
  const selection = getSelection();
  if (!event.button && !selection.isCollapsed &&
      pre.contains(selection.anchorNode) && pre.contains(selection.focusNode))
    event.preventDefault();
}
function appendCommandOutput(body, text) {
  const pre = el("pre", "command-output", text);
  pre.tabIndex = 0;
  pre.setAttribute("role", "region");
  pre.setAttribute("aria-label", "Command output");
  pre.setAttribute("aria-keyshortcuts", "Control+A Meta+A");
  const copy = button("", "copy-code output-copy", () => {
    const value = pre.textContent;
    const markdown = state.preferences?.copyFormat === "markdown";
    void copyText(
      markdown ? fencedMarkdown(value, "text") : value,
      markdown ? "Markdown copied" : "Raw text copied",
      "Copy this command output",
      true,
      () => !draftScope.pending && copy.checkVisibility({ visibilityProperty: true }),
    );
  });
  copy.title = "Copy command output";
  copy.setAttribute("aria-label", copy.title);
  copy.append(icon("copy-id"));
  const wrap = button("", "copy-code output-wrap", () => {
    const box = pre.closest(".tool");
    if (!box?.open || !wrap.checkVisibility({ visibilityProperty: true }) ||
        draftScope.pending || accountResetting) return;
    const atTail = box.hasAttribute("data-live") && commandOutputPosition(pre) === null;
    const restore = atTail ? null : wrapReadingPlace(pre);
    box.toggleAttribute("data-output-wrap");
    syncOutputWrap(pre);
    if (atTail) pre.scrollTop = pre.scrollHeight;
    else restore?.();
  });
  wrap.onmousedown = (event) => keepCodeSelection(event, pre);
  wrap.hidden = true;
  wrap.title = "Wrap lines";
  wrap.setAttribute("aria-label", wrap.title);
  wrap.setAttribute("aria-pressed", "false");
  wrap.append(icon("wrap-lines"));
  let wrapFrame;
  const size = new ResizeObserver(() => {
    cancelAnimationFrame(wrapFrame);
    wrapFrame = requestAnimationFrame(() => syncOutputWrap(pre));
  });
  pre.stopObservingWrap = () => {
    size.disconnect();
    cancelAnimationFrame(wrapFrame);
  };
  body.append(pre, copy, slackShareButton("command output", "output-slack", () => pre.textContent), wrap);
  size.observe(pre);
  return pre;
}
function toolResultText(text) {
  const paragraph = el("p", "tool-result-text", text);
  paragraph.dir = "auto";
  return paragraph;
}
function toolResultMedia(type, mimeType, data, nextRecordingNumber) {
  const mime =
    typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
  const label = `Returned ${type}${mime ? ` (${mime})` : ""}`;
  const fallback = toolResultText(label);
  if (!mime || mime.includes(",") || typeof data !== "string") return fallback;
  const prefix = `data:${mime};base64,`;
  if (data.slice(0, 5).toLowerCase() === "data:") {
    if (data.slice(0, prefix.length).toLowerCase() !== prefix) return fallback;
    data = data.slice(prefix.length);
  }
  if (type === "audio") {
    const format = recordingFormat(mime.split(";", 1)[0]);
    if (!format) return fallback;
    const payload = data.replace(/[\t\n\f\r ]/g, "");
    const remainder = payload.length % 4;
    if (
      remainder === 1 ||
      (remainder !== 0 && payload.endsWith("=")) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
    ) return fallback;
    const recording = { label, audio: prefix + payload, format };
    fallback.append(recordingControls(recording, nextRecordingNumber()));
    return fallback;
  }
  const src = rasterUrl(prefix + data);
  if (!src) return fallback;
  const image = el("img", "attachment");
  image.alt = label;
  image.loading = "lazy";
  image.decoding = "async";
  image.onerror = () => image.replaceWith(fallback);
  image.src = src;
  return image;
}
function appendDynamicResult(body, blocks, failed) {
  const output = document.createDocumentFragment();
  let recording = 0;
  for (const block of blocks ?? []) {
    let extra;
    if (block?.type === "inputText" && typeof block.text === "string") {
      const { type, text, ...fields } = block;
      output.append(toolResultText(text));
      extra = fields;
    } else if (block?.type === "inputImage" || block?.type === "inputAudio") {
      const media = block.type === "inputImage" ? "image" : "audio";
      const { type, [`${media}Url`]: url, ...fields } = block;
      const mime =
        typeof url === "string" &&
        /^data:([\w.+-]+\/[\w.+-]+(?:;[^,]*)?);base64,/i.exec(url)?.[1];
      output.append(toolResultMedia(media, mime, url, () => ++recording));
      extra = fields;
    } else output.append(toolCode(block));
    if (extra && Object.keys(extra).length) output.append(toolCode(extra));
  }
  if (
    !output.childElementCount ||
    (failed && !output.querySelector("img") && !output.textContent.trim())
  )
    output.append(toolResultText(failed ? "No error details." : "No output."));
  body.append(output);
}
function appendMcpResult(body, { content, structuredContent, ...details }) {
  let recording = 0;
  for (const block of content) {
    let extra;
    if (block?.type === "text" && typeof block.text === "string") {
      const { type, text, ...fields } = block;
      body.append(toolResultText(text));
      extra = fields;
    } else if (block?.type === "image" || block?.type === "audio") {
      const { type, mimeType, data, ...fields } = block;
      body.append(toolResultMedia(type, mimeType, data, () => ++recording));
      extra = fields;
    } else if (
      block?.type === "resource" &&
      block.resource &&
      typeof block.resource === "object"
    ) {
      const { type, resource, ...fields } = block;
      const { blob, text, ...properties } = resource;
      body.append(
        el("div", "tool-field", blob == null ? "Resource" : "Binary resource"),
      );
      if (typeof text === "string") body.append(toolResultText(text));
      else if (text != null) properties.text = text;
      extra = { ...fields, resource: properties };
    } else {
      body.append(toolCode(block));
    }
    if (extra && Object.keys(extra).length) body.append(toolCode(extra));
  }
  if (structuredContent != null)
    body.append(
      el("div", "tool-field", "Structured output"),
      toolCode(structuredContent),
    );
  if (Object.values(details).some((value) => value != null))
    body.append(toolCode(details));
  else if (!content.length && structuredContent == null)
    body.append(el("p", "tool-result-text", "No output."));
}
function savedOutputControl(item, turnId) {
  const owner = state.selectedId;
  const panel = el("div", "saved-output");
  const status = el("span");
  status.setAttribute("role", "status");
  const load = button("Load saved output", "secondary", async () => {
    if (load.disabled || !load.isConnected || state.selectedId !== owner)
      return;
    const visit = client.sessionVisit(owner);
    if (!visit()) {
      status.textContent = "Reconnect to load saved output.";
      return;
    }
    const focused = document.activeElement === load;
    load.disabled = true;
    load.textContent = "Loading saved output…";
    status.textContent = "";
    try {
      await client.loadSavedToolOutputs(owner, turnId, [item]);
      if (focused)
        requestAnimationFrame(() => {
          if (
            visit() &&
            document.activeElement === document.body &&
            getSelection()?.isCollapsed
          ) {
            $("messages")
              .querySelector(
                `.tool[data-turn-id="${CSS.escape(turnId)}"][data-item-id="${CSS.escape(item.id)}"] > summary`,
              )
              ?.focus({ preventScroll: true });
          }
        });
    } catch (error) {
      if (load.isConnected && state.selectedId === owner) {
        status.textContent =
          state.connection === "connected"
            ? error.message
            : "Reconnect to load saved output.";
        load.textContent = "Retry saved output";
        load.disabled = false;
      }
    }
  });
  panel.append(load, status);
  return panel;
}

function toolContent(item, turnId) {
  const body = el("div", "tool-content");
  if (item.type === "hookPrompt") {
    const runs = el("dl", "hook-prompt");
    for (const { text, hookRunId } of item.fragments) {
      const prompt = el("dd", "tool-result-text", text);
      prompt.dir = "auto";
      runs.append(el("dt", "tool-field", `Run ${hookRunId}`), prompt);
    }
    body.append(runs.childElementCount ? runs : toolResultText("No prompt text."));
  } else if (item.type === "preToolCheck") {
    if (item.statusMessage) body.append(el("p", "", item.statusMessage));
    for (const entry of item.entries) {
      const label = {
        feedback: "Feedback",
        error: "Error",
        stop: "Stop reason",
        warning: "Warning",
      }[entry.kind];
      body.append(el("div", "tool-field", label), el("pre", "", entry.text));
    }
    if (!body.childNodes.length) body.textContent = "No check output.";
  } else if (item.type === "commandExecution") {
    if (item.cwd) {
      const directory = el("p", "file-path");
      directory.append(pathLink(item.cwd));
      body.append(directory);
    }
    if (item.command) body.append(toolCode(item.command, "sh", "command"));
    if (item.webOutputDeferred) body.append(savedOutputControl(item, turnId));
    else if (item.aggregatedOutput) appendCommandOutput(body, item.aggregatedOutput);
  } else if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    const result = item.error ?? item.result ?? item.contentItems;
    const dynamic = item.type === "dynamicToolCall";
    const failed = Boolean(item.error) || toolOutcome(item) === "failed";
    if (item.arguments != null) {
      body.append(el("div", "tool-field", "Input"), toolCode(item.arguments));
    }
    if (result != null || (dynamic && failed)) {
      body.append(el("div", "tool-field", failed ? "Error" : "Output"));
      if (item.webOutputDeferred) body.append(savedOutputControl(item, turnId));
      else if (
        item.type === "mcpToolCall" &&
        !item.error &&
        Array.isArray(result.content)
      )
        appendMcpResult(body, result);
      else if (
        dynamic &&
        item.error == null &&
        item.result == null &&
        (result == null || Array.isArray(result))
      )
        appendDynamicResult(body, result, failed);
      else body.append(toolCode(result));
    }
  } else if (item.type === "imageGeneration") {
    const description = imageFilePath(item)?.path || item.revisedPrompt || item.status;
    if (description) body.append(toolCode(description));
    const source = item.imageRef || generatedImageUrl(item.result);
    if (source) body.append(recordedThumbnail(body, source, "Generated image", "", item));
  } else {
    const value = item.type === "functionCallOutput" ? item.output : item;
    body.append(toolCode(value ?? "No output"));
  }
  return body;
}
function disclosure(kind, label, title, content, meta = "") {
  const details = document.importNode($("transcript-tool").content.firstElementChild, true);
  details.dataset.itemType = kind;
  const [glyph, kindNode, titleNode, chevron] = details.firstElementChild.children;
  kindNode.textContent = label;
  titleNode.append(title ?? "");
  titleNode.title = titleNode.textContent;
  const symbol =
    {
      reasoning: "thought",
      commandExecution: "terminal",
      functionCallOutput: "terminal",
      fileChange: "edit-name",
      webSearch: "search",
      collabAgentToolCall: "side-chat-icon",
      subAgentActivity: "side-chat-icon",
      sleep: "activity",
    }[kind] || "tool-call";
  glyph.firstElementChild.setAttribute("href", `#${symbol}`);
  if (meta) chevron.before(el("span", "tool-meta", meta));
  details.ensureBody = () => {
    const created = details.children.length === 1;
    if (created) details.append(content());
    if (details.latestCommandText !== undefined)
      updateCommandOutput(details, details.latestCommandText);
    if (kind === "commandExecution") {
      const pre = details.querySelector(".command-output");
      if (pre) syncOutputWrap(pre);
    }
    if (
      kind === "commandExecution" &&
      (details.outputPosition !== undefined ||
        (created && details.hasAttribute("data-live")))
    )
      restoreCommandOutput(details);
  };
  details.ontoggle = () => {
    if (details.open) details.ensureBody();
  };
  return details;
}
function reasoningGroup(items, turnId) {
  const parts = items
    .flatMap((item) => [...(item.summary || []), ...(item.content || [])])
    .filter(Boolean);
  const last = items.findLast(
    (item) => item.summary?.some(Boolean) || item.content?.some(Boolean),
  );
  const preview = (
    last?.summary?.findLast(Boolean) ||
    last?.content?.findLast(Boolean) ||
    ""
  )
    .trim()
    .split("\n", 1)[0]
    .replace(/^#+\s*|\*\*|__|`/g, "");
  const details = disclosure(
    "reasoning",
    "Reasoning",
    preview,
    () => {
      const content = el("div", "tool-content thought");
      for (const text of parts) content.append(markdown(text));
      if (!parts.length)
        content.textContent = "No reasoning summary available.";
      return content;
    },
    items.length > 1 ? `${items.length} steps` : "",
  );
  details.dataset.itemId = items[0].id;
  details.dataset.turnId = turnId;
  return details;
}
function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${Number((ms / 1000).toFixed(1))} s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor(ms / 1000) % 60}s`;
}
function diffBlock(diff) {
  const pre = el("pre", "diff");
  let start = 0, previousKind;
  for (const { 0: line, index } of diff.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const kind = /^(diff --git |index |@@|\+\+\+ |--- )/.test(line)
      ? "hunk"
      : line.startsWith("+")
        ? "added"
        : line.startsWith("-")
          ? "removed"
          : "";
    if (kind === previousKind) continue;
    if (index > start)
      pre.append(el("span", previousKind, diff.slice(start, index)));
    start = index;
    previousKind = kind;
  }
  if (start < diff.length) pre.append(el("span", previousKind, diff.slice(start)));
  return pre;
}
function changeLinks(change, turnId) {
  const paths = fileChangePaths(change).filter(Boolean);
  const links = document.createDocumentFragment();
  for (const [i, reference] of paths.entries()) {
    if (i) links.append(" → ");
    links.append(...changeFileLinks(reference.path, turnId, reference.path, null, reference.local));
  }
  return links;
}

function fileChanges(item, turnId) {
  const body = el("div", "tool-content");
  for (const change of item.changes || []) {
    const kind = change.kind?.type;
    const label =
      { add: "Add", delete: "Delete", update: "Update" }[kind] || "Change";
    const path = el("p", "file-path", `${label} `);
    path.append(changeLinks(change, turnId));
    body.append(path);
    const diff = fileChangeDiff(change);
    if (diff) body.append(diffBlock(diff));
  }
  return body;
}

function toolLabel(item) {
  if (item.type === "preToolCheck")
    return item.turnId ? "Pre-tool check" : "Session pre-tool check";
  return (
    {
      fileChange: "Files",
      hookPrompt: "Hook prompt",
      mcpToolCall: "Tool",
      dynamicToolCall: "Tool",
      functionCallOutput: "Output",
      collabAgentToolCall: "Agent",
      subAgentActivity: "Agent",
      webSearch: "Search",
      imageView: "Image",
      imageGeneration: "Image",
      contextCompaction: "Compaction",
      reasoning: "Reasoning",
    }[item.type] || readableType(item.type)
  );
}

function toolTitle(item) {
  if (item.type === "preToolCheck") {
    const kind = item.status === "blocked" ? "feedback" : "error";
    return (
      item.entries.find((e) => e.kind === kind)?.text ||
      item.entries[0]?.text ||
      item.statusMessage
    );
  }
  return (
    item.command ||
    (item.server && item.tool ? `${item.server} · ${item.tool}` : item.tool) ||
    item.query ||
    item.name ||
    item.path ||
    item.agentPath ||
    ""
  );
}

function toolStatus(item) {
  if (item.type === "preToolCheck")
    return {
      running: "Running",
      failed: "Check failed",
      blocked: "Tool blocked",
      stopped: "Stopped",
      completed: "Done",
    }[item.status];
  if (
    item.type === "commandExecution" &&
    toolOutcome(item) === "inProgress" &&
    item.exitCode == null
  )
    return "";
  if (item.exitCode != null) return `Exit ${item.exitCode}`;
  return (
    {
      inProgress: "Running",
      completed: "Done",
      failed: "Failed",
      declined: "Declined",
      interrupted: "Interrupted",
    }[toolOutcome(item)] || ""
  );
}

// Keep selected text and focused links in the unchanged prefix when later Markdown arrives.
function updateMarkdownChildren(parent, fresh, current = parent.firstChild) {
  for (const next of [...fresh.childNodes]) {
    if (!current) {
      parent.append(next);
      continue;
    }
    const previous = current;
    current = current.nextSibling;
    // Retain the focusable scroller as table rows arrive.
    if (previous instanceof MarkdownTableScroll && next instanceof MarkdownTableScroll) {
      if (!previous.firstElementChild.isEqualNode(next.firstElementChild))
        updateMarkdownChildren(previous.firstElementChild, next.firstElementChild);
      continue;
    }
    if (previous.isEqualNode(next)) continue;
    // Keep a reader's expanded image while the surrounding reply streams.
    if (
      previous.matches?.(".markdown-image") &&
      next.matches?.(".markdown-image") &&
      previous.firstChild.isEqualNode(next.firstChild)
    )
      continue;

    if (
      previous.nodeType === Node.TEXT_NODE &&
      next.nodeType === Node.TEXT_NODE &&
      next.data.startsWith(previous.data)
    ) {
      previous.appendData(next.data.slice(previous.length));
    } else if (
      previous.cloneNode(false).isEqualNode(next.cloneNode(false)) &&
      (["P", "UL", "OL", "LI", "BLOCKQUOTE", "THEAD", "TBODY", "TR", "TH", "TD"].includes(previous.nodeName) ||
        previous.querySelector?.('.markdown-image-toggle[aria-expanded="true"]'))
    ) {
      updateMarkdownChildren(previous, next);
    } else previous.replaceWith(next);
  }
  while (current) {
    const next = current.nextSibling;
    current.remove();
    current = next;
  }
}

function patchReply(node, old, item) {
  if (
    old?.type !== "agentMessage" ||
    item.phase !== old.phase ||
    item.fileEnvironment !== old.fileEnvironment ||
    item.startedAtMs !== old.startedAtMs ||
    !item.text?.startsWith(old.text)
  )
    return false;
  const body = node.lastElementChild;
  if (!body?.classList.contains("rich")) return false;
  const live = node.dataset.turnId === state.activeTurnId &&
    item[itemLifecycle] !== "item/completed";
  assistantMarkdown(item.text, live, item.fileEnvironment, body);
  return true;
}

function renderItem(
  item,
  turn,
  questions,
  liveProse = false,
  checkpoint = false,
  showTurnActions = false,
) {
  if (["userMessage", "agentMessage", "plan"].includes(item.type)) {
    const user = item.type === "userMessage";
    const article = el("article", `message ${user ? "user" : "agent"}`);
    article.dataset.itemType = item.type;
    article.dataset.itemId = item.id;
    article.dataset.turnId = turn.id;
    if (item.phase) article.dataset.phase = item.phase;
    const byline = el("header", "byline");
    byline.append(
      el(
        "span",
        "speaker",
        user ? "You" : item.type === "plan" ? "Plan" : "Codex",
      ),
    );
    if (item.phase === "commentary")
      byline.append(el("span", "item-time", "Update"));
    const seconds = Number.isFinite(item.startedAtMs)
      ? item.startedAtMs / 1000
      : sessionTime(turn.startedAt);
    if (seconds != null)
      byline.append(setTime(el("time", "item-time"), seconds));
    article.append(byline);
    if (questions) {
      if (!user && !isAsyncQuestionOnly(item))
        article.append(
          assistantMarkdown(asyncQuestionNarrative(item), liveProse, item.fileEnvironment),
        );
      if (questions.length)
        article.append(
          user
            ? questionDetails(questions, inlineText)
            : el("div", "question-list"),
        );
      if (user && item.content.some((part) => part.type !== "text"))
        article.append(
          userContent(item.content.filter((part) => part.type !== "text"), item),
        );
    } else
      article.append(
        user
          ? userContent(item.content, item)
          : assistantMarkdown(item.text, liveProse, item.fileEnvironment),
      );
    const body = article.querySelector(":scope > .rich");
    if (
      body &&
      (!user || item.content.some((part) => part.type === "text" && part.text))
    ) {
      const name = user ? "prompt" : item.type === "plan" ? "plan" : "reply";
      const actions = messageActions(article, name, item.phase === "commentary" ? "update" : name);
      if (user) byline.prepend(...actions);
      else byline.append(...actions);
    }
    if (user) {
      // Keep the prompt text and its selection when rollback availability changes.
      const action = button("", "message-revert", () =>
        showCheckpointDialog(turn.id),
      );
      action.hidden = !checkpoint;
      action.title = "Roll back to before this prompt";
      action.setAttribute("aria-label", action.title);
      action.setAttribute("aria-haspopup", "dialog");
      action.append(icon("rewind"));
      byline.prepend(action);
    }
    if (showTurnActions) byline.prepend(turnActions(turn, true, true));
    return article;
  }
  const command =
    item.type === "commandExecution" ? commandSummary(item) : null;
  let title = command?.title ?? toolTitle(item);
  const image = imageFilePath(item);
  if (image) title = image.local ? pathLink(image.path) : document.createTextNode(image.path);
  if (item.type === "fileChange" && item.changes?.length) {
    title = document.createDocumentFragment();
    item.changes.forEach((change, index) => {
      if (index) title.append(", ");
      title.append(changeLinks(change, turn.id));
    });
  }
  const duration =
    item.durationMs ??
    (item.completedAtMs != null && item.startedAtMs != null
      ? item.completedAtMs - item.startedAtMs
      : null);
  const details = disclosure(
    item.type,
    command?.label ?? toolLabel(item),
    title,
    () =>
      item.type === "fileChange"
        ? fileChanges(item, turn.id)
        : toolContent(item, turn?.id ?? item.turnId),
    [toolStatus(item), durationText(duration)].filter(Boolean).join(" · "),
  );
  details.dataset.itemId = item.id;
  const turnId = turn?.id ?? item.turnId;
  if (turnId) details.dataset.turnId = turnId;
  details.dataset.outcome = toolOutcome(item) || "";
  return details;
}
function canRequestSlackShare() {
  const threadId = state?.selectedId;
  return Boolean(threadId && renderedThread === threadId && state.thread?.id === threadId &&
    canCompose() && client.historyAvailability(threadId) === "online");
}
function slackShareTarget() {
  if (!canRequestSlackShare()) return null;
  const current = client.sessionVisit(state.selectedId);
  return () => current() && canRequestSlackShare();
}
function slackShareItemKey(trigger) {
  const row = trigger.closest("[data-item-id], article[data-item-type='plan'][data-turn-id]");
  if (!row || !$("messages").contains(row) || !row.dataset.turnId) return null;
  const snippet = trigger.classList.contains("snippet-slack");
  return JSON.stringify([state.mainId, state.selectedId, row.dataset.turnId, row.dataset.itemId ?? null,
    snippet ? "code" : trigger.classList.contains("output-slack") ? "output" : "message",
    snippet ? [...row.querySelectorAll(".snippet-slack")].indexOf(trigger) : 0]);
}
async function slackShareSourceKey(trigger, target) {
  const source = slackShareItemKey(trigger);
  if (!source || !target?.()) return null;
  const identity = await readDraftIdentity().catch(() => null);
  return target() && identity?.accountPrincipal === true && /^[a-f0-9]{64}$/.test(identity.owner)
    ? `${identity.owner}/${source}` : null;
}
let slackShareAvailable;
function syncSlackShareAvailability() {
  const available = canRequestSlackShare();
  if (slackShareAvailable === available) return;
  slackShareAvailable = available;
  for (const action of $("messages").querySelectorAll(".slack-share"))
    action.disabled = !available;
}
function sendSlackShare(target, recipient, text, deliveryId) {
  if (!target?.()) throw new Error("The session changed. Reopen the message to share it.");
  return client.requestSlackShare(recipient, text, deliveryId);
}
function slackShareButton(name, className, readText) {
  const action = button("", `slack-share ${className}`, () => {
    if (!action.isConnected || !action.checkVisibility({ visibilityProperty: true })) return;
    const text = readText();
    if (!text.trim()) return showError(new Error("There is no text to share."));
    void openSlackRecipientPicker(action, text).catch(showError);
  });
  action.title = `Send ${name} to Slack`;
  action.setAttribute("aria-label", action.title);
  action.setAttribute("aria-haspopup", "dialog");
  action.disabled = !canRequestSlackShare();
  action.append(icon("slack-share-icon"));
  return action;
}
function messageActions(article, name, shareName = name) {
  const readText = (format) => {
    const body = article.querySelector(":scope > .rich");
    return body ? messageText(body, format) : "";
  };
  const action = button("", "message-copy", () => {
    const format = state.preferences?.copyFormat ?? "raw";
    const text = readText(format);
    if (text)
      void copyText(
        text,
        format === "markdown" ? "Markdown copied" : "Raw text copied",
        `Copy this ${name}`,
        true,
        () => action.getClientRects().length > 0,
      );
  });
  action.title = `Copy ${name}`;
  action.setAttribute("aria-label", action.title);
  action.append(icon("copy-id"));
  return [action, slackShareButton(shareName, "message-slack", () => readText(state.preferences?.copyFormat ?? "raw"))];
}
function renderPlan(plan, turnId) {
  const box = el("article", "message agent");
  box.dataset.itemType = "plan";
  box.dataset.turnId = turnId;
  const byline = el("header", "byline");
  byline.append(el("b", "speaker", "Plan"), ...messageActions(box, "plan"));
  const body = assistantMarkdown(plan.explanation);
  body.append(planSteps(plan.steps));
  box.append(byline, body);
  return box;
}
function planSteps(entries) {
  const steps = el("ol", "plan-steps");
  for (const { step, status } of entries) {
    const li = el("li");
    li.dataset.status = status;
    const marker = el(
      "span",
      "plan-marker",
      { completed: "✓", inProgress: "►", pending: "○" }[status] || "•",
    );
    marker.setAttribute("aria-hidden", "true");
    const spokenStatus =
      { completed: "Completed", inProgress: "In progress", pending: "Pending" }[
        status
      ] || status;
    li.append(marker, el("span", "sr-only", `${spokenStatus}. `));
    inlineText(li, step, undefined, true, undefined, true);
    steps.append(li);
  }
  return steps;
}

function approvalPermissions(profile) {
  const list = el("dl", "approval-context");
  const add = (label, value) => {
    const row = el("div");
    row.append(el("dt", "", label), el("dd", "plain", value));
    list.append(row);
  };
  if (profile?.network?.enabled != null)
    add("Network access", profile.network.enabled ? "Enabled" : "Disabled");
  const fs = profile?.fileSystem;
  const paths = new Map();
  function path(access, value) {
    if (typeof value !== "string" || !value) return;
    if (!paths.has(access)) paths.set(access, new Set());
    paths.get(access).add(value);
  }
  if (fs?.entries == null) {
    for (const mode of ["read", "write"])
      for (const value of fs?.[mode] ?? []) path(mode, value);
  }
  for (const entry of fs?.entries ?? []) {
    const location = entry?.path;
    if (location?.type === "path") path(entry.access, location.path);
    if (location?.type === "glob_pattern")
      path(entry.access, `Pattern: ${location.pattern}`);
    if (location?.type === "special" && location.value) {
      const { kind, subpath } = location.value;
      const base =
        {
          root: ":root",
          minimal: ":minimal",
          project_roots: ":workspace_roots",
          tmpdir: ":tmpdir",
          slash_tmp: "/tmp",
        }[kind] ??
        location.value.path ??
        kind;
      path(entry.access, subpath ? `${base}/${subpath}` : base);
    }
  }
  for (const [mode, values] of paths)
    add(
      { read: "Read files", write: "Write files", deny: "Deny file access" }[
        mode
      ] ?? mode,
      [...values].join("\n"),
    );
  if (fs?.globScanMaxDepth != null)
    add("Maximum glob depth", fs.globScanMaxDepth);
  return list;
}

function approvalTitle(request) {
  const p = request.params;
  if (request.method === "item/permissions/requestApproval")
    return "Review requested permissions";
  if (request.method === "item/fileChange/requestApproval")
    return "Review file changes";
  if (p.kind === "humanCommand") return "Human approval required";
  if (p.kind === "writeStdin") return "Review terminal input";
  return p.networkApprovalContext ? "Review network access" : "Review command";
}
class ApprovalCommand extends HTMLElement {
  #frame;
  #size = new ResizeObserver(() => {
    cancelAnimationFrame(this.#frame);
    this.#frame = requestAnimationFrame(() => this.#sync());
  });

  #sync() {
    const [wrap, pre] = this.children;
    syncWrapControl(pre, wrap, this.hasAttribute("data-wrap"));
    const scrolls = pre.scrollHeight > pre.clientHeight || pre.scrollWidth > pre.clientWidth;
    pre.tabIndex = scrolls ? 0 : -1;
  }

  setCommand(command) {
    const pre = toolCode(command, "sh", "command"), code = el("code");
    code.append(...pre.childNodes);
    pre.append(code);
    pre.tabIndex = -1;
    pre.setAttribute("role", "region");
    pre.setAttribute("aria-label", "Requested command");
    const wrap = button("Wrap lines", "secondary approval-wrap", () => {
      const restore = wrapReadingPlace(pre);
      this.toggleAttribute("data-wrap");
      this.#sync();
      restore?.();
    });
    wrap.hidden = true;
    wrap.setAttribute("aria-pressed", "false");
    wrap.prepend(icon("wrap-lines"));
    wrap.onmousedown = (event) => keepCodeSelection(event, pre);
    this.append(wrap, pre);
  }

  connectedCallback() {
    const pre = this.lastElementChild;
    this.#size.observe(pre);
    this.#size.observe(pre.firstElementChild);
  }
  disconnectedCallback() {
    this.#size.disconnect();
    cancelAnimationFrame(this.#frame);
  }
}
customElements.define("approval-command", ApprovalCommand);

function renderApproval(request, allowed = () => true) {
  const { method, params: p } = request;
  const permissions = method === "item/permissions/requestApproval";
  const files = method === "item/fileChange/requestApproval";
  const human = p.kind === "humanCommand";
  const network = p.networkApprovalContext;
  const form = el("form", "request question-card approval-request");
  form.onsubmit = (event) => event.preventDefault();
  const header = el("header", "question-card-header");
  const title = approvalTitle(request);
  form.setAttribute("aria-label", title);
  header.append(
    el("span", "question-card-kind", "Permission request"),
    el("h3", "", title),
  );
  form.append(header);
  if (p.reason) form.append(el("p", "plain", p.reason));
  const command =
    typeof p.command === "string" && p.command.trim() ? p.command : null;
  if (command) {
    const evidence = el("approval-command");
    evidence.setCommand(command);
    form.append(evidence);
  } else if (human)
    form.append(el("p", "plain", "The exact command is unavailable."));
  else if (p.commandActions?.length)
    form.append(toolCode(p.commandActions, "json"));
  if (p.cwd) form.append(el("p", "file-path", `Working directory: ${p.cwd}`));
  if (p.environmentId)
    form.append(el("p", "plain", `Environment: ${p.environmentId}`));
  if (network)
    form.append(el("p", "plain", `${network.protocol} · ${network.host}`));
  const profile = permissions ? p.permissions : p.additionalPermissions;
  if (profile) {
    form.append(approvalPermissions(profile));
    const details = el("details");
    details.append(
      el("summary", "", "Permission details"),
      toolCode(profile, "json"),
    );
    form.append(details);
  }
  if (files) {
    if (p.grantRoot)
      form.append(
        el("p", "file-path", `Requested session write access: ${p.grantRoot}`),
      );
    const item = state.turns
      .find((turn) => turn.id === p.turnId)
      ?.items.find((item) => item.id === p.itemId);
    if (item?.type === "fileChange" && item.changes?.length)
      form.append(fileChanges(item, p.turnId));
  }
  const actions = el("div", "actions question-card-actions approval-actions");
  const add = (label, result, primary = false) =>
    actions.append(
      button(label, primary ? "primary" : "secondary", (event) =>
        busy(event.currentTarget, () => {
          if (allowed()) return client.answer(request.id, result, request);
        }),
      ),
    );
  if (permissions) {
    if (profile && (profile.network || profile.fileSystem))
      add("Allow for this turn", { permissions: profile, scope: "turn" }, true);
    add("Deny", { permissions: {}, scope: "turn" });
  } else {
    // Older command requests omit the menu. Their negative decision aborts the turn.
    const fallback =
      files || human
        ? ["accept", "decline", "cancel"]
        : network
          ? ["accept", "acceptForSession", "cancel"]
          : ["accept", "cancel"];
    const offered = p.availableDecisions ?? fallback;
    const choices = new Set(Array.isArray(offered) ? offered : []);
    if (choices.has("accept") && (!human || command))
      add("Allow once", { decision: "accept" }, true);
    if (!human && choices.has("acceptForSession"))
      add(
        network
          ? "Allow this host for this session"
          : files
            ? "Allow these files for this session"
            : profile
              ? "Allow these permissions for this session"
              : "Allow this command for this session",
        { decision: "acceptForSession" },
      );
    if (choices.has("decline")) add("Deny", { decision: "decline" });
    if (choices.has("cancel"))
      add(choices.has("decline") ? "Cancel turn" : "Deny and stop turn", {
        decision: "cancel",
      });
    if (
      !actions.childElementCount ||
      (!human && [...choices].some((choice) => typeof choice === "object"))
    )
      form.append(
        el(
          "p",
          "question-card-caption",
          "Review additional decisions in the terminal.",
        ),
      );
  }
  const canReply =
    state.connection === "connected" &&
    !state.loadingThread &&
    state.thread?.id === p.threadId &&
    state.thread.canAcceptDirectInput !== false;
  if (canReply && actions.childElementCount)
    form.append(
      el("span", "question-role answer-role", "Your decision"),
      actions,
    );
  else if (!canReply)
    form.append(
      el(
        "p",
        "question-card-caption",
        state.thread?.canAcceptDirectInput === false
          ? "This session is read-only."
          : "Waiting for the session to connect.",
      ),
    );
  return form;
}
function questionAvailability(threadId, turnId) {
  if (state.connection !== "connected") return "Reconnect to answer.";
  if (state.loadingThread || state.thread?.id !== threadId)
    return "Opening session…";
  if (state.thread.canAcceptDirectInput === false)
    return "This session is read-only.";
  if (turnId && state.activeTurnId && state.activeTurnId !== turnId)
    return "Answer after the current turn.";
  return "";
}
function renderAsyncQuestions(
  container,
  rows,
  threadId,
  turnId,
  allowed = () => true,
  draft,
) {
  reconcile(
    container,
    rows.map((row, index) => {
      const id = row.questionItemId;
      let outcome = row.outcome;
      if (id && state.submittedQuestions.has(id)) outcome = "Answer submitted";
      else if (id && state.unconfirmedQuestions.has(id))
        outcome = "Delivery unconfirmed";
      const blocked = questionAvailability(threadId, turnId);
      return {
        key: index,
        version: JSON.stringify([
          id,
          row.prompt,
          row.options,
          row.answers,
          outcome,
          blocked,
          rows.length,
        ]),
        build() {
          if (!id || outcome || blocked)
            return recordedQuestion({ ...row, outcome }, inlineText, blocked);
          const question = {
            prompt: row.prompt,
            choices: row.options?.map((label) => ({ label })),
            allowOther: true,
          };
          const card = feedbackCard(
            [question],
            ([answer]) =>
              allowed() &&
              client.answerAsyncQuestion(threadId, turnId, id, answer),
            {
              index: index + 1,
              count: rows.length,
              draft,
              availability: () =>
                !allowed() || questionAvailability(threadId, turnId),
            },
          );
          card.dataset.responseOwner = threadId;
          card.dataset.responseKey = JSON.stringify(["async", turnId, id, row.prompt, row.options ?? []]);
          return card;
        },
      };
    }),
  );
}
function renderUrlRequest(request, allowed) {
  const { message, url, serverName } = request.params;
  const card = el("section", "request question-card url-request");
  const title = `External action · ${serverName}`;
  card.setAttribute("aria-label", title);
  card.append(el("h3", "", title), el("p", "plain", message));
  if (request.params.environmentId)
    card.append(
      el(
        "p",
        "question-card-caption",
        `Environment: ${request.params.environmentId}`,
      ),
    );
  let target;
  try {
    const address = new URL(url);
    if (
      address.protocol === "https:" &&
      !address.username &&
      !address.password &&
      !/[\u0000-\u001f\u007f]/.test(url)
    )
      target = address;
  } catch {}
  if (target) {
    const link = el("a", "", `Open ${target.origin}`);
    link.href = target.href;
    link.rel = "noopener noreferrer";
    link.target = "_blank";
    link.referrerPolicy = "no-referrer";
    card.append(link);
  } else
    card.append(
      el(
        "p",
        "question-card-caption",
        "This request has no usable HTTPS link.",
      ),
    );
  const actions = el("div", "actions question-card-actions");
  for (const [label, action] of [
    ["Mark complete", "accept"],
    ["Decline", "decline"],
    ["Cancel", "cancel"],
  ]) {
    if (action === "accept" && !target) continue;
    actions.append(
      button(label, action === "accept" ? "primary" : "secondary", (event) =>
        busy(event.currentTarget, () => {
          if (allowed())
            return client.answer(
              request.id,
              { action, content: null, _meta: null },
              request,
            );
        }),
      ),
    );
  }
  card.append(
    el("span", "question-role answer-role", "Your decision"),
    actions,
  );
  return card;
}
function renderRequest(request, allowed = () => true, draft) {
  const card = requestCard(request, () => !draftScope.pending && !accountResetting && allowed(), draft);
  card.dataset.responseOwner = request.params.threadId;
  card.dataset.responseKey = JSON.stringify([
    request.method,
    request.params.turnId ?? null,
    request.params.itemId ?? null,
    request.id,
    request.params.questions ?? null,
    request.params.serverName ?? null,
    request.params.environmentId ?? null,
    request.params.mode ?? null,
    request.params.message ?? null,
    request.params.requestedSchema ?? null,
  ]);
  return card;
}

function requestCard(request, allowed, draft) {
  if (request.method === ELICITATION_REQUEST) {
    if (request.params.mode === "form")
      return elicitationForm(
        request.params,
        (result) => allowed() && client.answer(request.id, result, request),
        draft,
      );
    return renderUrlRequest(request, allowed);
  }
  if (request.method !== "item/tool/requestUserInput")
    return renderApproval(request, allowed);
  const questions = (request.params.questions ?? []).map((q) => ({
    prompt: q.question || q.header,
    header: q.header,
    choices: q.options,
    secret: q.isSecret,
    allowOther: q.isOther,
  }));
  if (!questions.length)
    return el("p", "question-card-note", "This request contains no questions.");
  return feedbackCard(
    questions,
    (answers) =>
      allowed() &&
      client.answer(
        request.id,
        {
          answers: Object.fromEntries(
            request.params.questions.map((q, i) => [
              q.id,
              { answers: [answers[i]] },
            ]),
          ),
        },
        request,
      ),
    {
      draft,
      availability: () =>
        !allowed() || questionAvailability(request.params.threadId),
    },
  );
}
let decisionInbox, inboxLoading, inboxVisit, inboxRetries = 0;
function loadDecisionInbox() {
  if (inboxLoading) return inboxLoading;
  const module = inboxRetries
    ? import(`/decision-inbox.js?retry=${inboxRetries}`)
    : import("./decision-inbox.js");
  inboxLoading = module.catch(error => {
    // An older gateway still includes the inbox in its questions module.
    return import("/questions.js?panel=decisions")
      .then(exports => {
        if (!exports.installDecisionInbox) throw error;
        return exports;
      });
  }).catch(error => {
    inboxLoading = null;
    inboxRetries++;
    throw error;
  });
  return inboxLoading;
}
function createDecisionInbox(installDecisionInbox) {
  return installDecisionInbox({
    getState: () => state,
    isCompositionKey,
    catalogStatus,
    threadTitle,
    directoryLabel: compactSessionDirectory,
    sessionQuestion,
    sessionSearchPattern,
    renderQuestionMatch: (node, text, match) =>
      appendSavedExcerpt(node, text, catalogTextMatch(text, match, "words")),
    decisionTimeLabel,
    approvalTitle,
    renderRequest,
    renderAsyncQuestions,
    openOwner: (id) => client.openThread(id),
    loadEarlier: () => client.loadOlderTurns(),
    onClose: () => client.stopDecisionCheck(),
    onPaneChange: syncDecisionChecks,
    restoreOwner: (id, side) => {
      if (state?.mainId !== id || state?.selectedId !== (side || id))
        void client.openThread(id, side).catch(reportRouteError);
    },
  });
}
const catalogDecisionCheck = $("catalog-decision-check");
const unreadSearch = $("catalog-unread-search");
function syncUnreadSearch() {
  const coverage = client.unreadCoverage;
  if (filter !== "unread" && coverage?.status === "checking")
    client.stopUnreadSearch();
  unreadSearch.toggleAttribute(
    "hidden",
    filter !== "unread" || (!coverage && !client.hasMoreCatalogThreads),
  );
  if (unreadSearch.hidden) return;
  const [status, button] = unreadSearch.children;
  const count = `${coverage?.checked ?? 0} ${coverage?.checked === 1 ? "receipt" : "receipts"} checked`;
  const views = {
    checking: ["Stop searching", `Finding unread sessions… ${count}.`],
    more: ["Find more unread", `${count}. More sessions remain.`],
    stopped: ["Continue search", `Search stopped. ${count}.`],
    retry: ["Retry unread search", `Search incomplete. ${count}.`],
    unavailable: [
      "Retry unread search",
      "Saved read receipts are unavailable.",
    ],
    done: ["Search again", `Reached the end. ${count}.`],
  };
  const [label, note] = views[coverage?.status] ?? [
    "Find older unread",
    "Older sessions may be unread.",
  ];
  if (status.textContent !== note) status.textContent = note;
  if (button.textContent !== label) button.textContent = label;
  button.toggleAttribute(
    "disabled",
    state.connection !== "connected" || state.catalogStatus !== "ready",
  );
}
unreadSearch.querySelector("button").onclick = () => {
  if (client.unreadCoverage?.status === "checking") client.stopUnreadSearch();
  else void client.findOlderUnread();
};
const inboxDecisionCheck = $("inbox-decision-check");
let decisionCheckOrigin;
let decisionQuery;
let globalDecisionInbox = false;
function openDecisionInbox(global, query) {
  if (!sessionWindow) showDecisionInbox(global, query);
}
function dismissDecisionInbox() {
  if (decisionInbox) decisionInbox.close(false);
  else if (inboxVisit) $("decision-inbox").close();
}
function showDecisionInbox(global, query, thread, question, trigger = document.activeElement, pendingDrain) {
  const panel = $("decision-inbox"), close = $("inbox-close"), panels = panel.querySelector(".inbox-panels");
  if (panel.open) return;
  const open = () => {
    client.stopDecisionCheck();
    globalDecisionInbox = global;
    decisionInbox.open(thread ? null : global ? undefined : matchesCatalogScope, query, thread, question, trigger, pendingDrain);
    syncDecisionChecks();
  };
  if (decisionInbox) return open();
  const visit = inboxVisit = {}, account = state.catalogAccount, selected = state.selectedId, route = location.href;
  const current = () => panel.open && account === state.catalogAccount && selected === state.selectedId &&
    route === location.href && !accountResetting && !draftScope.pending;
  panels.hidden = true;
  $("inbox-count").textContent = "Loading…";
  close.onclick = () => panel.close();
  panel.showModal();
  close.focus();
  function finish() {
    if (inboxVisit !== visit) return false;
    inboxVisit = null;
    const valid = current();
    if (panel.open) panel.close();
    panels.hidden = false;
    $("inbox-count").textContent = "";
    return valid;
  }
  loadDecisionInbox().then(({ installDecisionInbox }) => {
    if (!finish()) return;
    if (thread) {
      thread = previewMember(thread.id);
      if (!pendingCatalogDecision(thread, question)) return;
    }
    decisionInbox = createDecisionInbox(installDecisionInbox);
    open();
  }, error => { if (finish()) showError(error); });
}
function syncDecisionChecks() {
  const inbox = $("decision-inbox");
  const listShown = filter === "attention";
  const inboxShown = inbox.open && inbox.dataset.pane === "list";
  for (const [panel, shown] of [
    [catalogDecisionCheck, listShown],
    [inboxDecisionCheck, inboxShown],
  ]) {
    const global = panel === inboxDecisionCheck && globalDecisionInbox;
    if (!shown && decisionCheckOrigin !== panel) {
      panel.toggleAttribute("hidden", true);
      continue;
    }
    const coverage = client.decisionCoverage(global);
    const checking = coverage?.status === "checking";
    if (
      checking &&
      panel === decisionCheckOrigin &&
      (!shown || catalogQueryText() !== decisionQuery)
    )
      return client.stopDecisionCheck();
    if (!shown) {
      panel.toggleAttribute("hidden", true);
      continue;
    }
    const sessions = coverage?.checked === 1 ? "session" : "sessions";
    const status = checking
      ? `Checking saved sessions… ${coverage.checked} checked.`
      : coverage?.status === "done"
        ? `${coverage.checked} saved ${sessions} checked for recorded decisions.`
        : coverage?.status === "retry"
          ? `Check incomplete. ${coverage.checked} ${sessions} checked.`
          : coverage?.status === "unreadable"
            ? "Some session histories could not be checked."
            : coverage?.status === "stopped"
              ? `Check stopped. ${coverage.checked} ${sessions} checked.`
              : "Some sessions haven’t been checked.";
    const label = checking
      ? "Stop checking"
      : ["retry", "unreadable"].includes(coverage?.status)
        ? "Retry check"
        : coverage?.status === "stopped"
          ? "Continue checking"
          : coverage?.status === "done"
            ? "Check again"
            : "Check older sessions";
    panel.toggleAttribute(
      "hidden",
      !coverage && !(global ? state.hasMoreThreads : client.hasMoreCatalogThreads),
    );
    if (panel.hidden) continue;
    const [note, action] = panel.children;
    if (note.textContent !== status) note.textContent = status;
    if (action.textContent !== label) action.textContent = label;
    action.toggleAttribute(
      "disabled",
      state.connection !== "connected" || state.catalogStatus !== "ready",
    );
  }
}
for (const panel of [catalogDecisionCheck, inboxDecisionCheck]) {
  panel.querySelector("button").onclick = () => {
    const global = panel === inboxDecisionCheck && globalDecisionInbox;
    if (client.decisionCoverage(global)?.status === "checking")
      client.stopDecisionCheck();
    else {
      decisionCheckOrigin = panel;
      decisionQuery = catalogQueryText();
      void client.checkOlderDecisions(global);
    }
  };
}
$("open-decision-inbox").onclick = () =>
  openDecisionInbox(false, catalogQueryText());
const scroller = $("history");
const pinnedPrompt = $("pinned-turn-prompt");
const promptMarkerSelector = "[data-turn-start], .message.user, .history-gap";
let promptMarkers = [], promptOwner, pinnedOriginal, promptFrame, currentOutlineButton;
function markOutlineTurn(id) {
  const row = id && contextWide && $("context-outline").open
    ? renderedLists.get($("context-outline-list"))?.get(id)?.node : null;
  if (currentOutlineButton === row) return;
  currentOutlineButton?.removeAttribute("aria-current");
  row?.setAttribute("aria-current", "location");
  currentOutlineButton = row;
}
const promptObserver = new MutationObserver((records) => {
  for (const record of records) {
    for (const nodes of [record.addedNodes, record.removedNodes]) {
      for (const node of nodes) {
        if (node.matches?.(promptMarkerSelector)) {
          readPromptMarkers();
          return;
        }
      }
    }
  }
});

function clearPinnedPrompt() {
  pinnedOriginal = undefined;
  if (!pinnedPrompt.hidden) {
    const focused = document.activeElement === pinnedPrompt;
    pinnedPrompt.hidden = true;
    pinnedPrompt.querySelector(".pinned-prompt-text").textContent = "";
    if (focused && scroller.clientHeight) scroller.focus({ preventScroll: true });
  }
}

function readPromptMarkers() {
  promptMarkers = $("messages").querySelectorAll(`:scope > :is(${promptMarkerSelector})`);
  schedulePinnedPrompt();
}

function stopPinnedPrompt() {
  if (promptOwner === undefined) return;
  promptObserver.disconnect();
  promptMarkers = [];
  promptOwner = undefined;
  markOutlineTurn(null);
  clearPinnedPrompt();
}

function updatePinnedPrompt() {
  promptFrame = 0;
  if (promptOwner !== state.selectedId || !promptMarkers.length ||
      !scroller.clientHeight) {
    markOutlineTurn(null);
    clearPinnedPrompt();
    return;
  }
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  const end = firstRowIndex(promptMarkers, y => y >= bottom);
  let row = promptMarkers[end - 1];
  // A zero-height turn anchor can enter the viewport before its first item.
  if (row?.hasAttribute("data-turn-start") && !row.offsetHeight &&
      row.nextElementSibling?.getBoundingClientRect().top >= bottom)
    row = promptMarkers[end - 2];
  markOutlineTurn(row?.dataset.turnStart || row?.dataset.turnId);
  if (!previousPinPrompt || !row?.matches(".message.user")) {
    clearPinnedPrompt();
    return;
  }
  if (row.getBoundingClientRect().bottom > top) {
    const start = renderedLists.get($("messages"))?.get(`turn-anchor/${row.dataset.turnId}`)?.node;
    let prior = start?.previousElementSibling;
    if (prior?.matches(".history-gap")) prior = prior.previousElementSibling;
    if (start === promptMarkers[0] || !prior || prior.getBoundingClientRect().bottom <= top) {
      clearPinnedPrompt();
      return;
    }
  }
  if (row === pinnedOriginal) return;
  const content = row.querySelector(".user-content");
  const text = content && Array.from(content.children, (part) =>
    part.textContent.trim() ||
    part.getAttribute("alt") ||
    part.querySelector("img.attachment")?.alt ||
    "",
  ).filter(Boolean).join(" ");
  if (!text) {
    clearPinnedPrompt();
    return;
  }
  pinnedOriginal = row;
  const excerpt = text.length > 512 ? text.slice(0, 512).toWellFormed() + "…" : text;
  pinnedPrompt.querySelector(".pinned-prompt-text").textContent = excerpt;
  pinnedPrompt.hidden = false;
}

function schedulePinnedPrompt() {
  if (promptMarkers.length && !promptFrame)
    promptFrame = requestAnimationFrame(updatePinnedPrompt);
}

function syncReadingMarkers(pinPrompt) {
  if (!pinPrompt && !(contextWide && $("context-outline").open)) {
    stopPinnedPrompt();
  } else if (promptOwner !== state.selectedId) {
    clearPinnedPrompt();
    promptOwner = state.selectedId;
    promptObserver.observe($("messages"), { childList: true });
    readPromptMarkers();
  } else schedulePinnedPrompt();
}

pinnedPrompt.onclick = () => {
  const prompt = pinnedOriginal;
  if (!prompt?.isConnected || promptOwner !== state.selectedId) return;
  cancelReadingPosition();
  followingLatest = false;
  clearPinnedPrompt();
  prompt.tabIndex = -1;
  prompt.focus({ preventScroll: true });
  prompt.scrollIntoView({ block: "start", inline: "nearest" });
  revealBelowPinnedPrompt(prompt);
  $("jump").hidden = false;
};
function revealBelowPinnedPrompt(target) {
  updatePinnedPrompt();
  if (!pinnedPrompt.hidden) {
    const overlap = pinnedPrompt.getBoundingClientRect().bottom - target.getBoundingClientRect().top;
    if (overlap > 0) scroller.scrollTop -= overlap;
  }
}

let followingLatest = true;
const newHistoryMessages = new Set();
const latestJump = $("jump");
function updateNewMessageNotice() {
  if (!newHistoryMessages.size && !latestJump.hasAttribute("data-new-messages")) return;
  if (pendingReading?.reconnecting) return;
  const history = $("messages");
  if (followingLatest) newHistoryMessages.clear();
  else if (!state.loadingThread && state.thread?.id === renderedThread && scroller.clientHeight) {
    const bottom = scroller.getBoundingClientRect().bottom;
    const rows = renderedLists.get(history);
    for (const key of newHistoryMessages) {
      const row = rows?.get(key)?.node;
      if (row && row.getBoundingClientRect().bottom > bottom + 1) break;
      newHistoryMessages.delete(key);
    }
  }
  const count = newHistoryMessages.size;
  if (count === Number(latestJump.dataset.newMessages ?? 0)) return;
  const label = count ? `${count} new message${count === 1 ? "" : "s"}` : "Latest";
  latestJump.querySelector("span").textContent = label;
  if (count) {
    latestJump.dataset.newMessages = String(count);
    latestJump.setAttribute("aria-label", `Jump to latest, ${label} from Codex below`);
  } else {
    delete latestJump.dataset.newMessages;
    latestJump.removeAttribute("aria-label");
  }
  $("new-message-status").textContent = count ? `${label} from Codex below.` : "";
}
let touchingHistory = false;
let historyInputFrame = 0;
const MOBILE_TAIL_SLACK_PX = 16;
// A pending scroll event for our last alignment may arrive after the viewport shrinks.
let lastFollowedTop = 0;
let lastFollowedHeight = 0;
let lastViewportHeight = 0;
let settleLatest = false;

let duoReadingPlace;
function canAnchorBeforeReflow() {
  return !followingLatest && !touchingHistory && !pendingReading && !pendingTurnLink &&
    !openingUnread && Boolean(state?.selectedId);
}
function rememberDuoReading(beforeDevicePreference = false) {
  duoReadingPlace = (duoLayout.tracksReading || beforeDevicePreference) && canAnchorBeforeReflow()
    ? captureReflowPosition(duoReadingPlace) : null;
}
// Anchor a visible character when a width change rewraps a long reply.
function captureReflowPosition(previous) {
  const rect = scroller.getBoundingClientRect();
  if (!rect.height || !rect.width) return previous;
  const selection = getSelection();
  let range;
  if (selection?.rangeCount && !selection.isCollapsed && scroller.contains(selection.anchorNode)) {
    const start = selection.getRangeAt(0).cloneRange();
    start.collapse(true);
    const glyph = start.getBoundingClientRect();
    if (glyph.top >= rect.top && glyph.bottom <= rect.bottom) range = start;
  }
  if (!range) {
    const middle = rect.top + rect.height / 2;
    for (const x of [0.20, 0.50, 0.75]) {
      const point = caretAt(rect.left + rect.width * x, middle);
      if (point?.startContainer.nodeType !== Node.TEXT_NODE ||
          !point.startContainer.parentElement?.closest("#messages [data-item-id]")) continue;
      const glyph = point.getBoundingClientRect();
      if (glyph.height && glyph.top >= rect.top && glyph.bottom <= rect.bottom) {
        range = point;
        break;
      }
    }
  }
  if (!range) return previous;
  return {
    range, owner: state.selectedId, account: state.catalogAccount,
    width: scroller.clientWidth, screenWidth: document.documentElement.clientWidth,
    navigation: historyNavigation, y: range.getBoundingClientRect().top - rect.top,
  };
}
function restoreDuoReading() {
  return duoLayout.tracksReading && restoreReflowPosition(duoReadingPlace);
}
function restoreReflowPosition(place) {
  if (!place || followingLatest || touchingHistory ||
      place.owner !== state?.selectedId || place.account !== state.catalogAccount ||
      place.navigation !== historyNavigation || !scroller.contains(place.range.startContainer)) return false;
  const width = scroller.clientWidth, screenWidth = document.documentElement.clientWidth;
  if (!width || (place.width === width && place.screenWidth === screenWidth)) return false;
  const glyph = place.range.getBoundingClientRect(), rect = scroller.getBoundingClientRect();
  if (!glyph.height || !rect.height) return false;
  place.width = width;
  place.screenWidth = screenWidth;
  const inset = Math.min(place.y, rect.height - glyph.height);
  scroller.scrollTop += glyph.top - rect.top - Math.max(0, inset);
  return true;
}

function historyIsEmpty() {
  return (
    state &&
    !state.turns.length &&
    !state.hasOlderTurns &&
    !state.historyTurn &&
    !pendingReading &&
    !pendingTurnLink &&
    !openingUnread &&
    !state.loadingThread &&
    ["online", "offline"].includes(client.historyAvailability(state.selectedId)) &&
    !$("messages").childElementCount &&
    !$("requests").childElementCount
  );
}

function alignHistoryBottom() {
  if (!followingLatest && historyIsEmpty()) {
    followingLatest = true;
    $("jump").hidden = true;
  }
  if (!followingLatest || touchingHistory || !scroller.clientHeight) return;
  updateNewMessageNotice();
  scroller.scrollTop = scroller.scrollHeight;
  lastFollowedTop = scroller.scrollTop;
  lastFollowedHeight = scroller.scrollHeight;
  lastViewportHeight = scroller.clientHeight;
  $("jump").hidden = true;
}
// The composer can change the viewport height, and images and tool output can grow after render.
const historyResize = new ResizeObserver((entries) => {
  const conversation = $("conversation");
  if (conversation.hidden) return;
  const size = entries.find(({ target }) => target === scroller);
  if (size) {
    const width = size.borderBoxSize?.[0]?.inlineSize;
    const gutter = width == null ? scroller.offsetWidth - scroller.clientWidth
      : Math.round(width) - Math.round(size.contentRect.width);
    const value = `${gutter}px`;
    if (conversation.style.getPropertyValue("--history-gutter") !== value)
      conversation.style.setProperty("--history-gutter", value);
  }
  if (!restoreDuoReading()) alignHistoryBottom();
  schedulePinnedPrompt();
  checkViewedResult();
});
historyResize.observe(scroller);
historyResize.observe(scroller.querySelector(".reading-width"));
window.addEventListener("resize", alignHistoryBottom);
window.visualViewport?.addEventListener("resize", alignHistoryBottom);
function clearHistoryInput() {
  cancelAnimationFrame(historyInputFrame);
  historyInputFrame = 0;
}
// A nested scroller or a selection can consume the input without scrolling the transcript.
function expectHistoryScroll(event) {
  duoReadingPlace = null;
  if (pendingReading?.paused && event.key === "Tab") return;
  if (event.target === $("continue-reading")) return;
  if (event.target.closest("input, textarea, select, [contenteditable=true]"))
    return;
  cancelReadingPosition();
  if (openingUnread?.id === state.selectedId) openingUnread = null;
  if (!followingLatest || !mobileActivityLayout.matches) return;
  cancelAnimationFrame(historyInputFrame);
  historyInputFrame = requestAnimationFrame(() => {
    historyInputFrame = requestAnimationFrame(clearHistoryInput);
  });
}
scroller.addEventListener(
  "touchmove",
  (event) => {
    if (event.touches.length === 1) expectHistoryScroll(event);
  },
  { passive: true },
);
scroller.addEventListener(
  "wheel",
  (event) => {
    if (event.deltaY && !event.ctrlKey && (openingUnread || event.deltaY < 0))
      expectHistoryScroll(event);
  },
  { passive: true },
);
scroller.addEventListener("keydown", (event) => {
  if (
    ["ArrowUp", "PageUp", "Home", "Tab"].includes(event.key) ||
    (event.key === " " && (event.shiftKey || openingUnread)) ||
    (openingUnread && ["ArrowDown", "PageDown", "End"].includes(event.key))
  )
    expectHistoryScroll(event);
});
scroller.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "touch" && event.buttons)
    expectHistoryScroll(event);
});
scroller.addEventListener(
  "scroll",
  (event) => {
    if (event.target !== scroller) clearHistoryInput();
  },
  true,
);
scroller.addEventListener("pointerup", (event) => {
  if (event.pointerType !== "touch") clearHistoryInput();
});
scroller.addEventListener(
  "touchstart",
  () => {
    touchingHistory = true;
    clearHistoryInput();
  },
  { passive: true },
);
function releaseHistoryTouch(event) {
  if (event.touches.length) return;
  touchingHistory = false;
  // The last touch can end before WebKit delivers its scroll event.
  if (
    followingLatest &&
    (!mobileActivityLayout.matches || historyInputFrame) &&
    scroller.scrollTop < lastFollowedTop - 1 &&
    !historyIsEmpty()
  ) {
    followingLatest = false;
    $("jump").hidden = false;
  }
  alignHistoryBottom();
}
for (const type of ["touchend", "touchcancel"])
  scroller.addEventListener(type, releaseHistoryTouch, { passive: true });
let attemptedRead, readPending, receiptFrame, renderedResult;
let historyNavigation = 0,
  openingUnread = null,
  capturedUnread = null,
  renderedUnread,
  previousHistoryTurn;
function firstUnreadFor(threadId) {
  const receipt = state.thread?.id === threadId && state.thread.readState;
  if (receipt?.firstUnread) {
    if (
      receipt.firstUnread.type === "threadStart" &&
      capturedUnread?.id === threadId &&
      capturedUnread.revision === receipt.revision &&
      capturedUnread.position.type === "turn"
    )
      return capturedUnread.position;
    return receipt.firstUnread;
  }
  return capturedUnread?.id === threadId ? capturedUnread.position : null;
}
let projectedHistory;
const questionEntriesByItems = new WeakMap();
const observationItemIds = new WeakMap();
const questionsByTurn = new Map();
const earlierAttemptViews = new WeakMap();
const recordedTurnId = Symbol("recorded turn ID");
function transcriptTurn(turn) {
  const id = turnViewId(turn);
  if (id === turn.id) return turn;
  if (!earlierAttemptViews.has(turn)) earlierAttemptViews.set(turn, { ...turn, id, [recordedTurnId]: turn.id });
  return earlierAttemptViews.get(turn);
}
function historyWithQuestions() {
  if (
    projectedHistory?.recent !== state.turns ||
    projectedHistory?.older !== state.historyTurn
  ) {
    const turns = (state.historyTurn ? [state.historyTurn, ...state.turns] : state.turns).map(transcriptTurn);
    projectedHistory = {
      recent: state.turns,
      older: state.historyTurn,
      turns,
      questions: questionProjection(turns, questionEntriesByItems),
    };
  }
  return projectedHistory;
}
function* outlinePrompts(turn, questions) {
  for (const item of turn.items ?? []) {
    const rows = questions.sources.get(item) ?? questions.fallbacks.get(item);
    for (const row of rows ?? []) {
      yield [item, row.prompt];
      for (const answer of row.answers) yield [item, answer];
    }
    if (item.type !== "userMessage" || isStreamRetry(item)) continue;
    // The transcript replaces a native reply envelope with its question card.
    const content = item.content ?? [];
    const inputs = rows ? content.filter((part) => part.type !== "text") : content;
    const textParts = inputs.filter((part) => part.type === "text");
    if (textParts.length) {
      let hasFile = false;
      const label = textParts.map(part => {
        const value = promptTextLabel(part);
        if (value !== part.text) hasFile = true;
        return value;
      }).join(" ").trim();
      if (label) yield [item, label];
      if (hasFile) yield [item, textParts.map(part => part.text).join(" ").trim()];
    }
    for (const part of inputs) {
      if (part.type === "text") continue;
      const attachment = userAttachment(part, inputs);
      if (attachment) {
        const { label, target } = attachment;
        yield [item, target ? `${label} · ${target}` : label];
      }
    }
  }
}
function outlineEntry(turn, questions, query, started) {
  let opening;
  for (const [item, text] of outlinePrompts(turn, questions)) {
    if (!text) continue;
    const first = opening === undefined;
    if (first) opening = ccxBoot.labelPrefix(text, 120).split("\n", 1)[0];
    if (!query) return { title: opening };
    const hit = loadedMessageMatch(text, query);
    if (!hit) continue;
    if (
      first &&
      hit.end <= opening.length &&
      item.type === "userMessage" &&
      !questions.fallbacks.has(item)
    )
      return { title: opening, range: hit };
    return {
      itemId: item.id,
      loadedQuery: query,
      ...messageExcerpt(text, hit.start, hit.end - hit.start, 8),
    };
  }
  const timeRange = loadedMessageMatch(started, query);
  if (opening !== undefined)
    return timeRange ? { title: opening, timeRange } : undefined;
  const retry = turn.items?.some(isStreamRetry);
  const title = retry ? "Retrying response" : `Turn ${started || turn.id}`;
  const range = loadedMessageMatch(title, query);
  if (!query || range) return { title, range, timeInTitle: !retry && !!started };
  if (timeRange) return { title, timeRange };
}
function unreadTurnViewId(position) {
  if (!position) return;
  if (position.type === "threadStart") return state.hasOlderTurns ? null : turnViewId(state.turns[0]);
  // A legacy receipt names only the ID. Older pages can contain its first occurrence.
  if (state.thread?.historyMode === "legacy" && state.hasOlderTurns) return null;
  const earliest = state.turns.find(turn => turn.id === position.turnId);
  return turnViewId(earliest) ?? position.turnId;
}

function outlineTurns(earlier = []) {
  const { turns } = historyWithQuestions();
  if (!earlier.length) return turns;
  const selected = state.historyTurn && turns[0];
  return mergeOutlineTurns(selected ? turns.slice(1) : turns, selected, earlier.map(transcriptTurn));
}
function firstUnreadOutlineTurn() {
  return unreadTurnViewId(firstUnreadFor(state.selectedId));
}
function turnOutline(query = "", outcome = "", earlier = []) {
  const turns = outlineTurns(earlier);
  const questions = earlier.length ? questionProjection(turns, questionEntriesByItems) : historyWithQuestions().questions;
  const first = firstUnreadOutlineTurn();
  const today = new Date(Date.now());
  return turns
    .flatMap((turn) => {
      if (outcome && turn.status !== outcome) return [];
      const started =
        sessionTime(turn.startedAt) == null
          ? ""
          : localTimeLabel(new Date(turn.startedAt * 1000), today);
      const entry = outlineEntry(turn, questions, query, started);
      if (!entry) return [];
      const meta = [
        !entry.timeInTitle && started,
        turn.status === "inProgress"
          ? (client.showingSavedHistory ? savedProgressLabel : "Working")
          : turn.status === "failed"
            ? "Failed"
            : turn.status === "interrupted"
              ? "Interrupted"
              : "",
      ];
      const files = diffForTurn(turn, state.thread?.cwd).files.length;
      if (files) meta.push(`${files} ${files === 1 ? "file" : "files"}`);
      const failures = (turn.items ?? []).filter(
        (item) =>
          (executableTools.has(item.type) ||
            item.type === "subAgentActivity") &&
          toolOutcome(item) === "failed",
      ).length;
      if (failures) meta.push(`${failures} failed`);
      if (first === turn.id) meta.push("First unread");
      return {
        id: turn.id,
        turnId: turn.id,
        ...entry,
        detail: meta.filter(Boolean).join(" · "),
      };
    })
    .reverse();
}
let loadedMessageTexts;
const excludedMessageText = ".byline, button:not(.followup-suggestion), input, textarea, [aria-hidden=true], [hidden], .code-header, .worktree-diff-link";
function invalidateMessageTexts(records) {
  if (!loadedMessageTexts) return;
  for (const { target } of records) {
    const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
    const article = element?.closest("article.message");
    if (article) loadedMessageTexts.delete(article);
  }
}
const searchTextObserver = new MutationObserver(invalidateMessageTexts);
$("navigator").addEventListener("close", () => {
  searchTextObserver.disconnect();
  loadedMessageTexts = undefined;
});
function loadedMessageSource(turnId, itemId) {
  if (renderedThread !== state.selectedId) return;
  if (previousTurns !== state.turns || previousHistoryTurn !== state.historyTurn)
    renderHistory(false);
  const article = renderedLists.get($("messages"))?.get(`${turnId}/${itemId}`)?.node;
  if (!article?.matches("article.message") || article.dataset.turnId !== turnId || article.dataset.itemId !== itemId)
    return;
  if (!$("navigator").open) return { text: messageSearchText(article) };
  if (article.closest(excludedMessageText)) return { text: "" };
  // Visible text can change in place as a reply streams or a question is answered.
  if (!loadedMessageTexts) {
    loadedMessageTexts = new WeakMap();
    searchTextObserver.observe($("messages"), {
      subtree: true, childList: true, characterData: true,
      attributeFilter: ["class", "hidden", "aria-hidden"],
    });
  } else invalidateMessageTexts(searchTextObserver.takeRecords());
  let entry = loadedMessageTexts.get(article);
  if (!entry) {
    entry = { text: messageSearchText(article) };
    loadedMessageTexts.set(article, entry);
  }
  return entry;
}

function messageSearchText(article, nodes, outline = false, savedUser = false) {
  const blockSelector = "p, li, blockquote, pre, td, th, dt, dd, h1, h2, h3, h4, h5, h6";
  if (article.closest(excludedMessageText)) return "";
  const user = !outline && article.dataset.itemType === "userMessage";
  let text = "", previousBlock, collapse = false, trailingSpace = true;
  function collect(parent, block) {
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.length || (user && !parent.closest(".user-content .plain"))) continue;
        if (outline && parent.closest(".transcript-question") &&
            !parent.closest(".question-prompt, .question-answer")) continue;
        let value = node.data, offset = 0;
        if (savedUser) {
          ({ text: value, offset } = savedUserTextPart(value));
          if (!value) continue;
        }
        if (block !== previousBlock) {
          if (!savedUser && text && !(collapse && trailingSpace)) text += " ";
          // Paragraphs, block quotes and fenced code preserve whitespace in transcript Markdown.
          collapse = !user && !outline && block?.matches(".rich :is(li, td, th, h1, h2, h3, h4, h5, h6)");
          previousBlock = block;
          trailingSpace = true;
        }
        let domOffset;
        if (collapse) {
          if (trailingSpace) offset = value.match(/^[\t\r\n ]+/)?.[0].length ?? 0;
          const raw = value.slice(offset);
          value = raw.replace(/[\t\r\n ]{2,}|[\t\r\n]/g, " ");
          if (!value) continue;
          trailingSpace = value.endsWith(" ");
          if (nodes && value.length !== raw.length)
            domOffset = originalWhitespaceOffsets(raw.matchAll(/[\t\r\n ]{2,}/g));
        }
        nodes?.push({ node, start: text.length, offset, length: value.length, domOffset });
        text += value;
      } else if (node.nodeType === Node.ELEMENT_NODE && !node.matches(excludedMessageText)) {
        if (!user && node.tagName === "BR") {
          text += "\n";
          trailingSpace = true;
        } else collect(node, node.matches(blockSelector) ? node : block);
      }
    }
  }
  collect(article, article.closest(blockSelector));
  return text;
}

function savedFollowupMatch(text, point) {
  if (point.localExcerpt) return;
  const item = client.loadedSearchTurn(point)?.items.find(row => row.id === point.itemId);
  if (item?.type !== "agentMessage" || !item.text?.includes(":codex-followup[")) return;
  // The daemon searches the ordinary Markdown, including the directive's stored prompt.
  const plain = messageSearchText(markdown(item.text));
  const match = nthSearchMatch(savedMarkdownMatches(plain, point.indexedQuery, point.matchOptions), point.occurrence);
  if (!match || !savedExcerptMatches(plain, match.start, match.end, point.title, point.range, true)) return;
  const before = followupLabels(plain.slice(0, match.start));
  const value = plain.slice(match.start, match.end);
  const after = followupLabels(plain.slice(match.end));
  if (before + value + after === text) return { start: before.length, end: before.length + value.length };
}

function highlightSearchHit(article, point, verifyExcerpt) {
  const { title, range, occurrence = 0, loadedQuery, indexedQuery } = point;
  CSS.highlights?.delete("conversation-find");
  if (
    (!loadedQuery && !indexedQuery) ||
    !range ||
    !article.classList.contains("message")
  )
    return;
  const nodes = [];
  const user = point.turnCursor && article.dataset.itemType === "userMessage";
  const literal = messageSearchText(article, nodes, Boolean(loadedQuery), user);
  const item = user && client.loadedSearchTurn(point)?.items?.find(row => row.id === point.itemId);
  const links = Array.isArray(item?.content) && !item.content.some(part => part.text_elements?.length || part.textElements?.length)
    && savedUserLinks(literal, client.userSearchEdits?.(item));
  const text = links?.text ?? literal;
  let start, end;
  if (loadedQuery) {
    const match = loadedMessageMatch(text, loadedQuery);
    if (!match) return;
    ({ start, end } = match);
  } else {
    const markdown = point.turnCursor && article.dataset.itemType === "agentMessage";
    let match = nthSearchMatch(markdown ? savedMarkdownMatches(text, indexedQuery, point.matchOptions) : indexedMessageMatches(text, indexedQuery, point.matchOptions), occurrence);
    if (verifyExcerpt && (!match || !savedExcerptMatches(text, match.start, match.end, title, range, markdown, point.localExcerpt)))
      match = savedFollowupMatch(text, point);
    if (!match) return;
    ({ start, end } = match);
  }
  const highlights = [];
  for (const span of links ? links.sourceRanges(start, end) : [{ start, end }]) {
    const first = nodes.find(x => x.start + x.length > span.start);
    const last = nodes.findLast(x => x.start < span.end);
    if (!first || !last) return;
    const found = new Range();
    const from = Math.max(0, span.start - first.start), to = Math.min(last.length, span.end - last.start);
    found.setStart(first.node, first.offset + (first.domOffset?.(from) ?? from));
    found.setEnd(last.node, last.offset + (last.domOffset?.(to) ?? to));
    highlights.push(found);
  }
  if (CSS.highlights) CSS.highlights.set("conversation-find", new Highlight(...highlights));
  return highlights[0];
}
async function jumpToTurn(id, point, valid = () => true, close = () => {}) {
  cancelReadingPosition();
  const visit = ++historyNavigation;
  const active = () =>
    state.selectedId === id && visit === historyNavigation && valid();
  if (!active()) return false;
  const cursor = point.linked ? await client.requireUniqueTurn(id, point.turnId, true) : point.turnCursor;
  const found = await client.locateTurn(
    id,
    point.turnId,
    cursor,
    active,
    point.itemId,
    point.searchRole,
  );
  if (!found || !active()) return false;
  const viewId = typeof found === "string" ? found : point.turnId;
  if (answersOnly) {
    const turn = state.turns.find(t => turnViewId(t) === viewId) ?? state.historyTurn;
    const hidden = turn && (point.itemId
      ? turn.items.some(item => item.id === point.itemId && !conversationItem(item))
      : !turn.items.some(conversationItem));
    if (hidden || point.fullTurn) setAnswersOnly(false);
  }
  followingLatest = false;
  renderSessionContext();
  renderHistory(false);
  const messages = $("messages");
  const key = point.itemId ? `${viewId}/${point.itemId}` : `turn-anchor/${viewId}`;
  let dest = renderedLists.get(messages)?.get(key)?.node;
  if (point.itemId) {
    if (dest?.dataset.turnId !== viewId || dest.dataset.itemId !== point.itemId)
      dest = messages.querySelector(`[data-turn-id="${CSS.escape(viewId)}"][data-item-id="${CSS.escape(point.itemId)}"]`);
  } else if (dest?.dataset.turnStart !== viewId) {
    dest = messages.querySelector(`[data-turn-start="${CSS.escape(viewId)}"]`);
  }
  if (!dest) return false;
  const savedLegacy = point.turnCursor && state.thread.historyMode === "legacy";
  const target = highlightSearchHit(dest, point, savedLegacy);
  if (savedLegacy && !target) return false;
  close();
  messages
    .querySelector("[data-catchup-target]")
    ?.removeAttribute("data-catchup-target");
  dest.toggleAttribute("data-catchup-target", true);
  dest.toggleAttribute("data-linked-turn", Boolean(point.linked));
  if (dest.classList.contains("history-turn-anchor")) {
    dest.setAttribute("role", "group");
    dest.setAttribute(
      "aria-label",
      point.linked ? "Linked turn" : "Start of turn",
    );
  }
  dest.tabIndex = -1;
  dest.focus({ preventScroll: true });
  dest.scrollIntoView({ block: point.itemId && !point.answer ? "center" : "start" });
  if (point.answer) revealBelowPinnedPrompt(dest);
  if (target) {
    revealViewerRange(target, scroller);
    if (previousPinPrompt) revealBelowPinnedPrompt(target);
  }
  $("jump").hidden = false;
  return true;
}

function isNavigableAnswer(item) {
  return item.type === "agentMessage" && item.phase !== "commentary" && item.delivery !== "async" &&
    Boolean(item.text?.trim()) && !isAsyncQuestionOnly(item);
}

function conversationItem(item) {
  return item.type === "userMessage" || item.type === "plan" ||
    (item.type === "agentMessage" && (item.phase !== "commentary" || item.questions?.length));
}

function setAnswersOnly(enabled) {
  if (enabled === answersOnly) return;
  cancelAnswerNavigation();
  const focus = document.activeElement;
  const historyFocus = scroller.contains(focus) || focus === $("full-history");
  let anchor = !followingLatest && historyReadingAnchor(true);
  if (enabled && anchor) {
    const rows = Array.from($("messages").children);
    const index = rows.indexOf(anchor.row);
    const kept = row => row.matches(
      ".message.user, .message.agent:not([data-phase=commentary]), .turn-error, .question-list, .history-first-unread, .history-gap",
    ) || row.querySelector(".transcript-question");
    if (index >= 0 && !kept(anchor.row)) {
      const row = rows.slice(0, index).findLast(kept) ?? rows.slice(index + 1).find(kept);
      if (row) anchor = { row, top: scroller.getBoundingClientRect().top };
    }
  }
  answersOnly = enabled;
  previousTurns = undefined;
  renderHistory(false);
  if (followingLatest) alignHistoryBottom();
  else if (anchor) restoreHistoryReadingAnchor(anchor);
  if (historyFocus && (!focus.isConnected || focus.hidden)) scroller.focus({ preventScroll: true });
}
$("full-history").onclick = () => setAnswersOnly(false);

let pendingAnswerJump;
function cancelAnswerNavigation() {
  if (pendingAnswerJump != null) {
    pendingAnswerJump = null;
    historyNavigation++;
  }
}
document.addEventListener("pointerdown", cancelAnswerNavigation, { capture: true, passive: true });
scroller.addEventListener("wheel", cancelAnswerNavigation, { passive: true });
document.addEventListener("focusin", event => {
  if (!scroller.contains(event.target)) cancelAnswerNavigation();
});

async function jumpToAnswer(newer) {
  const id = state.selectedId;
  const visit = client.sessionVisit(id, { allowOffline: true });
  if (!visit() || !canShowOutline()) return;
  const navigation = ++historyNavigation;
  pendingAnswerJump = navigation;
  const route = location.href;
  const active = () => visit() && route === location.href && !document.querySelector("dialog[open]");
  const current = () => navigation === historyNavigation && active();
  const messages = $("messages");
  const viewport = scroller.getBoundingClientRect();
  const top = pinnedPrompt.hidden ? viewport.top : Math.max(viewport.top, pinnedPrompt.getBoundingClientRect().bottom);
  const answerOrGap = "article[data-answer], .history-gap";
  const focused = document.activeElement;
  const mark = focused?.parentElement === messages && focused.matches("article[data-catchup-target]")
    ? focused : messages.querySelector("article[data-catchup-target]");
  const rect = mark?.getBoundingClientRect();
  // At a clamped scroll boundary the focused answer can begin below the top of the viewport.
  const anchored = rect && rect.top >= top - 1 && rect.top < viewport.bottom && mark.hasAttribute("data-answer");
  let row;
  if (anchored || followingLatest) {
    if (anchored) row = newer ? mark.nextElementSibling : mark.previousElementSibling;
    else if (!newer) row = messages.lastElementChild;
    while (row && !row.matches(answerOrGap))
      row = newer ? row.nextElementSibling : row.previousElementSibling;
  } else {
    const rows = messages.querySelectorAll(answerOrGap);
    const boundary = firstRowIndex(rows, y => newer ? y > top + 1 : y >= top - 1);
    row = rows[newer ? boundary : boundary - 1];
  }

  let target = row?.hasAttribute("data-answer") ? row.dataset : null;
  const gap = row?.classList.contains("history-gap");
  const searchOlder = !newer || gap;
  const detached = turnViewId(state.historyTurn);
  const gapRow = detached && messages.querySelector(".history-gap");
  const fromDetached = detached && ((anchored && mark.dataset.turnId === detached) ||
    (gapRow && gapRow.getBoundingClientRect().top > top));
  try {
    while (!target && searchOlder && state.hasOlderTurns && client.historyAvailability(id) === "online") {
      const previous = state.turns;
      await client.loadOlderTurns(undefined, current);
      if (!current() || previous === state.turns) return;
      // A search or deep link can display one turn above a gap. Locate that turn before crossing it.
      if (fromDetached && state.historyTurn) continue;
      const boundary = state.turns.findIndex(turn =>
        turnViewId(turn) === (fromDetached ? detached : turnViewId(previous[0])));
      if (boundary < 0) return;
      const turns = newer ? state.turns.slice(boundary + 1) : state.turns.slice(0, boundary).reverse();
      for (const turn of turns) {
        const item = newer ? turn.items.find(isNavigableAnswer) : turn.items.findLast(isNavigableAnswer);
        if (item) {
          target = { turnId: turnViewId(turn), itemId: item.id };
          break;
        }
      }
    }
    if (!current()) return;
    if (!target) {
      rowFeedback(searchOlder && state.hasOlderTurns && client.historyAvailability(id) === "offline"
        ? "Reconnect to search unloaded history." : newer ? "No later answer." : "No earlier answer.");
      return;
    }
    await jumpToTurn(id, { turnId: target.turnId, itemId: target.itemId, answer: true }, active);
  } catch (error) {
    if (current()) showError(error);
  } finally {
    if (pendingAnswerJump === navigation) pendingAnswerJump = null;
  }
}

scroller.addEventListener("keydown", event => {
  if (["Escape", "PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", "Tab", " "].includes(event.key))
    cancelAnswerNavigation();
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented ||
      isCompositionKey(event) || event.target.closest("input, textarea, select, [contenteditable=true]")) return;
  if (!["KeyK", "KeyJ", "KeyA"].includes(event.code) || !canShowOutline()) return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.code === "KeyA") setAnswersOnly(!answersOnly);
  else void jumpToAnswer(event.code === "KeyJ");
});

function followTurnLink() {
  const link = pendingTurnLink;
  if (
    !link ||
    link.started ||
    link.main !== state.mainId ||
    link.owner !== state.selectedId ||
    client.historyAvailability(link.owner) !== "online"
  )
    return;
  if (!canLinkTurn() || document.querySelector("dialog[open]")) {
    pendingTurnLink = null;
    return;
  }
  link.started = true;
  followingLatest = false;
  const route = location.href,
    visit = client.sessionVisit(link.owner);
  const navigation = historyNavigation + 1;
  const current = () =>
    pendingTurnLink === link &&
    route === location.href &&
    visit() &&
    historyNavigation === navigation &&
    !document.querySelector("dialog[open]");
  jumpToTurn(link.owner, { turnId: link.turn, linked: true }, current)
    .then((found) => {
      if (found || pendingTurnLink !== link) return;
      if (current())
        showError("This turn is no longer available in this conversation.");
      pendingTurnLink = null;
    })
    .catch((error) => {
      if (current()) showError(error);
      if (pendingTurnLink === link) pendingTurnLink = null;
    });
}
async function restoreTurnReturn(position) {
  const owner = state.selectedId;
  if (
    !position ||
    position.owner !== owner ||
    position.account !== state.catalogAccount ||
    !Number.isFinite(position.top) ||
    !canLinkTurn()
  )
    return;
  const target = {
    main: state.mainId,
    owner,
    account: state.catalogAccount,
    started: true,
  };
  pendingTurnLink = target;
  const visit = client.sessionVisit(owner, { allowOffline: true });
  const current = () => pendingTurnLink === target && visit();
  try {
    const restored =
      position.earlier &&
      (await client.locateTurn(owner, position.earlier, position.earlierCursor, current));
    if (!current()) return;
    if (!restored) client.clearHistoryTurn();
    const mark = $("messages").querySelector("[data-catchup-target]");
    if (mark?.contains(document.activeElement))
      $("conversation-title").focus({ preventScroll: true });
    mark?.removeAttribute("data-catchup-target");
    const anchor = typeof restored === "string" && position.anchor?.turnCursor === position.earlierCursor
      ? { ...position.anchor, turn: restored } : position.anchor;
    if (!position.latest && anchor?.output && !await loadReadingOutput(anchor, owner, current)) return;
    followingLatest = position.latest;
    renderHistory(false);
    if (followingLatest) alignHistoryBottom();
    else if (!placeReadingPosition(anchor)) scroller.scrollTop = position.top;
    $("jump").hidden = followingLatest;
  } catch (error) {
    if (current()) showError(error);
  } finally {
    if (pendingTurnLink === target) pendingTurnLink = null;
  }
}
async function openFirstUnread(id, receipt) {
  if (!receipt?.firstUnread) return;
  cancelReadingPosition();
  const pending = { id, position: receipt.firstUnread };
  openingUnread = pending;
  try {
    if (state.selectedId !== id) await openThread(id);
    if (openingUnread !== pending || state.selectedId !== id || !state.thread)
      return;
    // Resume can finish before the next paint makes the conversation interactive.
    if (frame && (renderedThread !== id || $("messages").inert)) {
      cancelAnimationFrame(frame);
      render();
    }
    if (state.readConflictRevision === receipt.revision)
      throw new Error(
        "Read state changed. Reopen the session to find its first unread turn.",
      );
    const position = state.thread.readState?.firstUnread ?? receipt.firstUnread;
    capturedUnread = {
      id,
      position,
      revision: state.thread.readState?.revision ?? receipt.revision,
    };
    const legacy = state.thread.historyMode === "legacy";
    if (legacy) {
      const visit = client.sessionVisit(id);
      while (state.hasOlderTurns && openingUnread === pending) {
        if (!visit() || client.historyAvailability(id) !== "online")
          throw new Error("Reconnect to load the first unread turn.");
        await client.loadOlderTurns(100, () => openingUnread === pending && visit());
      }
      if (openingUnread !== pending) return;
    }
    const target = legacy ? unreadTurnViewId(position) : position.turnId ??
      (await client.locateStart(id, () => openingUnread === pending));
    if (target && position.type === "threadStart" && !legacy)
      capturedUnread = {
        ...capturedUnread,
        position: { type: "turn", turnId: target },
      };
    if (
      target &&
      openingUnread === pending &&
      state.selectedId === id &&
      !(await jumpToTurn(
        id,
        { turnId: target },
        () => openingUnread === pending,
      ))
    )
      throw new Error("The first unread turn is no longer available.");
  } catch (error) {
    if (openingUnread === pending && state.selectedId === id) showError(error);
  } finally {
    if (openingUnread === pending) openingUnread = null;
  }
}
$("first-unread").onclick = () =>
  openFirstUnread(state.selectedId, {
    firstUnread: firstUnreadFor(state.selectedId),
  });

function checkViewedResult() {
  if (
    diffWindow ||
    fileWindow ||
    $("file-preview").open ||
    receiptFrame ||
    readPending
  )
    return;
  // Check after the transcript has painted. Focus, scroll, or a dialog can change in between.
  receiptFrame = requestAnimationFrame(() => {
    receiptFrame = 0;
    const thread = state?.thread;
    const receipt = thread?.readState;
    if (
      !receipt?.firstUnread ||
      openingUnread?.id === state.selectedId ||
      pendingReading ||
      (pendingTurnLink &&
        pendingTurnLink.owner === state.selectedId &&
        pendingTurnLink.turn !== state.turns.at(-1)?.id) ||
      state.readConflictRevision === receipt.revision ||
      state.selectedId !== thread.id ||
      state.loadingThread ||
      state.connection !== "connected" ||
      state.activeTurnId ||
      thread.status?.type === "active" ||
      document.hidden ||
      !document.hasFocus() ||
      document.querySelector("dialog[open]")
    )
      return;
    const turn = state.turns.at(-1);
    if (turn && !["completed", "failed", "interrupted"].includes(turn.status))
      return;
    if (!turn && receipt.firstUnread.type !== "threadStart") return;
    const result =
      turn && renderedResult
        ? renderedResult
        : receipt.firstUnread.type === "threadStart"
          ? $("conversation-empty")
          : null;
    if (!result || !result.getClientRects().length) return;
    const viewport = scroller.getBoundingClientRect();
    const rect = result.getBoundingClientRect();
    if (
      rect.bottom <= Math.max(viewport.top, 0) ||
      rect.bottom > Math.min(viewport.bottom, innerHeight) + 1
    )
      return;
    if (
      attemptedRead?.id === thread.id &&
      attemptedRead.revision === receipt.revision
    )
      return;
    const visit = { id: thread.id, revision: receipt.revision };
    attemptedRead = readPending = visit;
    // The next visit can retry a transient error. Never retry against a newer receipt here.
    client
      .acknowledgeRead(thread.id, receipt.revision)
      .catch(() => {})
      .finally(() => {
        if (readPending === visit) {
          readPending = null;
          checkViewedResult();
        }
      });
  });
}
scroller.onscroll = () => {
  schedulePinnedPrompt();
  if (!scroller.clientHeight || restoreDuoReading()) return;
  const top = scroller.scrollTop;
  const gap = scroller.scrollHeight - scroller.clientHeight - top;
  // A linked turn can briefly sit at the bottom before the rest of history arrives.
  if ((gap <= 1 && !pendingTurnLink && !pendingReading) || historyIsEmpty()) {
    followingLatest = true;
    lastFollowedTop = top;
    lastViewportHeight = scroller.clientHeight;
    lastFollowedHeight = scroller.scrollHeight;
  } else if (followingLatest && top !== lastFollowedTop) {
    // WebKit can move the transcript again as the focused reading controls disappear.
    if (settleLatest) {
      settleLatest = false;
      alignHistoryBottom();
      return;
    }
    // Mobile browsers can clamp scrollTop between two layouts before ResizeObserver runs.
    const layoutShift =
      mobileActivityLayout.matches &&
      !historyInputFrame &&
      (gap < MOBILE_TAIL_SLACK_PX ||
        lastViewportHeight !== scroller.clientHeight ||
        lastFollowedHeight !== scroller.scrollHeight);
    if (layoutShift) alignHistoryBottom();
    else followingLatest = false;
  }
  $("jump").hidden = followingLatest;
  rememberDuoReading();
  updateNewMessageNotice();
  checkViewedResult();
};
$("conversation").addEventListener("focusin", checkViewedResult);
window.addEventListener("focus", checkViewedResult);
window.addEventListener("blur", () => {
  attemptedRead = null;
});
document.addEventListener(
  "close",
  () => {
    checkViewedResult();
    if (pendingReading?.owner.temporary) schedule();
  },
  true,
);
$("jump").onclick = () => {
  duoReadingPlace = null;
  settleLatest = Boolean(pendingReading?.paused);
  cancelReadingPosition();
  historyNavigation++;
  pendingTurnLink = null;
  const url = new URL(location.href);
  if (url.searchParams.has("focusTurn")) {
    url.searchParams.delete("focusTurn");
    history.replaceState(history.state, "", url);
  }
  CSS.highlights?.delete("conversation-find");
  openingUnread = null;
  client.clearHistoryTurn();
  $("messages")
    .querySelector("[data-catchup-target]")
    ?.removeAttribute("data-catchup-target");
  followingLatest = true;
  clearHistoryInput();
  alignHistoryBottom();
};

function lastActivityLine(text = "") {
  // Terminal output may be large. Only its most recent printable line belongs in the summary.
  const tail = text
    .slice(-2048)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .trimEnd();
  const start = Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf("\r")) + 1;
  return tail
    .slice(start)
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trim();
}

function newerActivity(previous, candidate) {
  const seq = candidate[activityOrder] ?? 0,
    prior = previous[activityOrder] ?? 0;
  if (seq !== prior) return seq > prior;
  const at = candidate.completedAtMs ?? candidate.startedAtMs;
  const before = previous.completedAtMs ?? previous.startedAtMs;
  return at == null || before == null || at >= before;
}

function activityPreview(item, progress) {
  const command =
    item.type === "commandExecution" ? commandSummary(item) : null;
  let title = command?.title ?? toolTitle(item);
  let output;
  if (item.type === "reasoning") {
    const text =
      item[reasoningPreview] ||
      item.summary?.findLast((part) => part?.trim()) ||
      item.content?.findLast((part) => part?.trim());
    title = lastActivityLine(text).replace(/^#+\s*|\*\*|__|`/g, "");
  } else if (item.type === "commandExecution") {
    output = lastActivityLine(item.aggregatedOutput ?? item.webOutputTail ?? "");
  } else if (progress) {
    output = lastActivityLine(progress.message);
  } else if (item.type === "fileChange") {
    const file = item.changes?.at(-1);
    title = file && fileChangePaths(file).filter(Boolean).at(-1)?.path;
  } else if (item.type === "turnDiff") {
    title = sessionDiff([{ diff: item.diff }], state.thread?.cwd).files.at(
      -1,
    )?.path;
    return ["Turn diff", title].filter(Boolean).join(" · ");
  }
  return [command?.label ?? toolLabel(item), toolStatus(item), title, output]
    .filter(Boolean)
    .join(" · ")
    .replace(/\s+/g, " ");
}
const toolChoices = new Map(),
  groupChoices = new Map();
let disclosureThread, previousLiveTurn, previousMcpProgress;

function commandOutputPosition(pre) {
  const selection = window.getSelection();
  const atEnd =
    pre.scrollHeight - pre.clientHeight - pre.scrollTop <= 1 &&
    (selection?.isCollapsed !== false || !selection.containsNode(pre, true));
  return atEnd ? null : pre.scrollTop;
}
function selectedCommandOutput() {
  if (!$("messages").firstElementChild) return;
  const selection = getSelection();
  const text = selection?.anchorNode;
  if (
    selection?.isCollapsed ||
    !text?.parentElement?.matches(".command-output") ||
    selection.focusNode !== text
  )
    return;
  const output = text.parentElement;
  const key = output.closest(".tool")?.dataset.disclosureKey;
  if (!key) return;
  const { anchorOffset, focusOffset } = selection;
  const { data } = text;
  const selectionOffset = (pre) => {
    const range = selection.getRangeAt(0);
    const first = range.getClientRects()[0] ?? range.getBoundingClientRect();
    const box = pre.getBoundingClientRect();
    return { left: first.left - box.left, top: first.top - box.top };
  };
  const before = selectionOffset(output);
  return () => {
    if (!selection.isCollapsed) return;
    const pre = $("messages").querySelector(
      `.tool[data-disclosure-key="${CSS.escape(key)}"] .command-output`,
    );
    const next = pre?.firstChild;
    if (!next || pre.closest("details:not([open])")) return;
    // A final snapshot can include output from before the browser attached.
    let match = data;
    let shift = next.data.indexOf(match);
    if (shift < 0) {
      match = data.slice(0, Math.max(anchorOffset, focusOffset));
      if (!next.data.startsWith(match)) return;
      shift = 0;
    }
    if (next.data.indexOf(match, shift + 1) !== -1) return;
    selection.setBaseAndExtent(
      next, anchorOffset + shift, next, focusOffset + shift,
    );
    if (shift) {
      const after = selectionOffset(pre);
      pre.scrollBy(after.left - before.left, after.top - before.top);
    }
  };
}
const openCommands = '.tool[data-item-type="commandExecution"][open]';
function rememberCommandOutput(box) {
  if (box.closest("details:not([open])")) return;
  const pre = box.querySelector(".command-output");
  if (pre?.clientHeight)
    box.outputPosition = { top: commandOutputPosition(pre), left: pre.scrollLeft };
}
function restoreCommandOutput(box) {
  if (box.closest("details:not([open])")) return;
  const pre = box.querySelector(".command-output");
  if (pre?.clientHeight) {
    pre.scrollTo(
      box.outputPosition?.left ?? pre.scrollLeft,
      box.outputPosition?.top ?? pre.scrollHeight,
    );
    delete box.outputPosition;
  }
}
function applyToolDisclosure(node, key, { live, progress }) {
  node.dataset.disclosureKey = key;
  if (progress) {
    if (!node.progressLabel) {
      const label = el("span", "tool-progress");
      label.dir = "auto";
      label.setAttribute("role", "status");
      node.querySelector(".tool-title").append(label);
      node.progressLabel = label;
    }
    if (node.progressLabel.firstChild?.data !== progress.message)
      node.progressLabel.textContent = progress.message;
  } else if (node.progressLabel) {
    node.progressLabel.remove();
    delete node.progressLabel;
  }
  const open = toolChoices.get(key) ?? live;
  const command = node.dataset.itemType === "commandExecution";
  if (
    command &&
    node.open &&
    !open &&
    node.hasAttribute("data-live") &&
    node.outputPosition === undefined
  )
    rememberCommandOutput(node);
  node.toggleAttribute("data-live", live);
  if (node.open !== open) {
    node.open = open;
    // A batched row gets its first layout when the native toggle runs after insertion.
    if (open && node.isConnected) node.ensureBody?.();
  }
}

function patchCommandOutput(node, old, item) {
  if (
    old?.type !== "commandExecution" ||
    item?.type !== old.type ||
    item.webOutputDeferred ||
    (!old.webOutputDeferred && old.aggregatedOutput === item.aggregatedOutput) ||
    old.command !== item.command ||
    old.commandActions !== item.commandActions ||
    old.cwd !== item.cwd ||
    old.status !== item.status ||
    old.exitCode !== item.exitCode ||
    old.durationMs !== item.durationMs ||
    old.completedAtMs !== item.completedAtMs ||
    old.startedAtMs !== item.startedAtMs
  )
    return false;
  const text = item.aggregatedOutput ?? "";
  if (node.children.length > 1 && !node.closest("details:not([open])")) updateCommandOutput(node, text);
  else node.latestCommandText = text;
  return true;
}

function updateCommandOutput(node, text) {
  delete node.latestCommandText;
  const pre = node.querySelector(".command-output");
  if (!pre) node.querySelector(".saved-output")?.remove();
  if (!text) {
    if (pre) {
      node.querySelector(".output-copy")?.remove();
      node.querySelector(".output-slack")?.remove();
      node.querySelector(".output-wrap")?.remove();
      pre.stopObservingWrap();
      pre.remove();
    }
    return;
  }
  const live =
    node.hasAttribute("data-live") && !node.closest("details:not([open])");
  if (!pre) {
    const output = appendCommandOutput(node.lastElementChild, text);
    if (node.outputPosition !== undefined) restoreCommandOutput(node);
    else if (live) output.scrollTop = output.scrollHeight;
    return;
  }
  const follow =
    live &&
    pre.clientHeight > 0 &&
    commandOutputPosition(pre) === null;
  const output = pre.firstChild;
  if (output?.nodeType === Node.TEXT_NODE && text.startsWith(output.data))
    output.insertData(output.length, text.slice(output.length));
  else pre.textContent = text;
  syncOutputWrap(pre);
  if (follow) pre.scrollTop = pre.scrollHeight;
}

$("messages").addEventListener("click", (event) => {
  const summary = event.target.closest("summary");
  if (
    !summary ||
    event.defaultPrevented ||
    event.target.closest("a,button,input")
  )
    return;
  const box = summary.parentElement,
    key = box.dataset.disclosureKey;
  if (box.matches(".activity-group")) {
    if (box.open) box.querySelectorAll(openCommands).forEach(rememberCommandOutput);
  } else if (box.open && box.dataset.itemType === "commandExecution") {
    rememberCommandOutput(box);
  }
  if (key)
    (box.matches(".activity-group") ? groupChoices : toolChoices).set(
      key,
      !box.open,
    );
});

function newActivityGroup() {
  const box = el("details", "activity-group");
  const summary = el("summary", "activity-summary");
  summary.append(
    icon("chevron"),
    el("span", "activity-count"),
    el("span", "activity-issues"),
    el("span", "activity-latest"),
  );
  box.append(summary, el("div", "activity-items"));
  box.ontoggle = () => {
    if (!box.open) return;
    for (const command of box.querySelectorAll(openCommands)) {
      if (command.latestCommandText !== undefined) command.ensureBody();
      else if (command.hasAttribute("data-live") || command.outputPosition !== undefined)
        restoreCommandOutput(command);
    }
  };
  return box;
}

const activityNouns = {
  preToolCheck: "check",
  commandExecution: "command",
  mcpToolCall: "tool call",
  dynamicToolCall: "tool call",
  collabAgentToolCall: "agent action",
  subAgentActivity: "agent action",
  fileChange: "file change",
  turnDiff: "diff",
  reasoning: "reasoning update",
  webSearch: "search",
};
function visibleCheck(run) {
  return (
    run.threadId === state.thread?.id &&
    (run.status !== "completed" || run.entries.length > 0)
  );
}
function activityBreakdown(rows) {
  const categories = new Map(),
    outcomes = new Map();
  for (const { activity } of rows) {
    const noun = activityNouns[activity.type] || "other step";
    categories.set(noun, (categories.get(noun) || 0) + 1);
    const outcome = toolOutcome(activity);
    if (["blocked", "failed", "declined", "interrupted"].includes(outcome))
      outcomes.set(outcome, (outcomes.get(outcome) || 0) + 1);
  }
  const count = [...categories]
    .map(
      ([noun, n]) =>
        `${n} ${noun}${n === 1 ? "" : noun === "search" ? "es" : "s"}`,
    )
    .join(", ");
  const issues = [...outcomes].map(([name, n]) => `${n} ${name}`).join(", ");
  return { count, issues };
}

function setActivityPreview(box, key, activity, progress) {
  const version = progress ?? (activity.type === "turnDiff" ? activity.diff : activity);
  if (box.latestKey === key && box.previewKey === version) return;
  box.latestKey = key;
  box.previewKey = version;
  const preview = activityPreview(activity, progress);
  const label = box.firstElementChild.lastElementChild;
  label.textContent = preview;
  label.title = preview;
}

function addActivityRun(entries, rows, mode) {
  if (rows.length < 2) {
    entries.push(...rows);
    return;
  }
  entries.push({
    key: rows[0].key,
    group: true,
    version: newActivityGroup,
    build: newActivityGroup,
    update(box) {
      const key = rows[0].key;
      const live = rows.some((row) => row.toolState?.live);
      const open =
        groupChoices.get(key) ??
        (mode === "expanded" || (mode === "live" && live));
      if (box.open !== open) {
        if (!open)
          box.querySelectorAll(openCommands).forEach(rememberCommandOutput);
        box.open = open;
      }
      const before = box.activityRows;
      if (
        before?.length === rows.length &&
        rows.every(
          (row, i) =>
            row.key === before[i].key &&
            sameRowVersion(row.version, before[i].version) &&
            row.toolState?.live === before[i].toolState?.live &&
            row.toolState?.progress === before[i].toolState?.progress &&
            row.activity[activityOrder] === before[i].order,
        )
      )
        return;
      box.activityRows = rows.map(({ key, version, toolState, activity }) => ({
        key,
        version,
        toolState,
        order: activity[activityOrder],
      }));
      const latestRow = rows.reduce((best, row) => {
        const previous = best.toolState?.progress ?? best.activity;
        const candidate = row.toolState?.progress ?? row.activity;
        return newerActivity(previous, candidate) ? row : best;
      });
      const summary = box.firstElementChild;
      const { count, issues } = activityBreakdown(rows);
      if (summary.children[1].textContent !== count)
        summary.children[1].textContent = count;
      const issue = summary.querySelector(".activity-issues");
      if (issue.textContent !== issues) issue.textContent = issues;
      issue.hidden = !issues;
      setActivityPreview(box, latestRow.key, latestRow.activity, latestRow.toolState?.progress);
      box.dataset.disclosureKey = key;
      box.toggleAttribute("data-live", live);
      reconcile(box.lastElementChild, rows);
    },
  });
}

const childStatuses = new Map([
  ["pendingInit", "Starting"],
  ["running", "Running"],
  ["completed", "Completed"],
  ["interrupted", "Interrupted"],
  ["errored", "Failed"],
  ["shutdown", "Stopped"],
  ["notFound", "Unavailable"],
]);
const childKinds = new Map([
  ["started", "Running"],
  ["completed", "Completed"],
  ["interrupted", "Interrupted"],
]);
const childTurnStatuses = {
  inProgress: "Running",
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
};
const childSnapshots = {
  idle: "Idle",
  active: "Running",
  notLoaded: "Saved",
  systemError: "Failed",
};
const childItemsByTurn = new WeakMap();

function childItems(turn) {
  let items = childItemsByTurn.get(turn);
  if (!items) {
    items = (turn.items ?? []).filter(
      ({ type }) =>
        type === "subAgentActivity" || type === "collabAgentToolCall",
    );
    childItemsByTurn.set(turn, items);
  }
  return items;
}

function childAgentRows(parent, turns, threads, saved) {
  const children = new Map();
  const parentId = parent.id.toLowerCase();
  const spawn = (thread) => thread?.source?.subAgent?.thread_spawn;
  const owner = (thread) => {
    const direct = thread?.parentThreadId,
      nested = spawn(thread)?.parent_thread_id;
    const id = direct ?? nested;
    return typeof id === "string" && (nested == null || nested === id)
      ? id.toLowerCase()
      : null;
  };
  const ownParent = owner(parent),
    parentPath = spawn(parent)?.agent_path;
  const known = new Map(saved?.rows);
  for (const thread of threads) {
    const id = thread.id.toLowerCase(),
      savedRow = known.get(id);
    if (savedRow) {
      const status =
        (savedRow.status?.[activityOrder] ?? 0) >
        (thread.status?.[activityOrder] ?? 0)
          ? savedRow.status
          : (thread.status ?? savedRow.status);
      known.set(id, { ...savedRow, ...thread, status });
    } else known.set(id, thread);
  }

  function register(rawId, path, direct) {
    if (
      typeof rawId !== "string" ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(rawId)
    )
      return;
    const id = rawId.toLowerCase(),
      thread = known.get(id),
      from = owner(thread);
    if (
      id === parentId ||
      id === ownParent ||
      saved?.removed.has(id) ||
      (thread?.parentThreadId != null &&
        spawn(thread)?.parent_thread_id != null &&
        !from) ||
      thread?.attachedToThreadId ||
      thread?.ephemeral ||
      thread?.forkedFromId ||
      thread?.archived ||
      (from && from !== parentId)
    )
      return;
    if (path && !from) {
      const prefix = path.slice(0, path.lastIndexOf("/"));
      // A message to a sibling is also activity. Only the directly nested path establishes ownership.
      if (parentPath && prefix !== parentPath) return;
      if (parentPath || !ownParent)
        direct = parentPath ? prefix === parentPath : /^\/[^/]+$/.test(prefix);
    }
    if (!children.has(id)) children.set(id, { id, thread });
    const child = children.get(id);
    if (direct || from === parentId) child.direct = true;
    if (path) child.path = path;
    return child;
  }
  function observe(child, item, status, startHint) {
    if (!child || !status) return;
    // Spawn may report its initial state after the child already finished.
    if (startHint && ["Starting", "Running"].includes(status)) {
      child.start = status;
      return;
    }
    if (child.event && !newerActivity(child.event, item)) return;
    if (
      status === "Unavailable" &&
      ["Completed", "Failed", "Interrupted", "Stopped"].includes(child.status)
    )
      return;
    child.event = item;
    child.status = status;
  }
  for (const thread of known.values()) {
    if (owner(thread) === parentId) register(thread.id, null, true);
  }
  for (const turn of turns) {
    for (const item of childItems(turn)) {
      if (item.type === "subAgentActivity") {
        const started = item.kind === "started";
        const child = register(item.agentThreadId, item.agentPath, started);
        observe(child, item, childKinds.get(item.kind), started);
      } else if (
        item.type === "collabAgentToolCall" &&
        (!item.senderThreadId || item.senderThreadId.toLowerCase() === parentId)
      ) {
        const states = item.agentsStates ?? {},
          spawned = item.tool === "spawnAgent";
        for (const id of new Set([
          ...(item.receiverThreadIds ?? []),
          ...Object.keys(states),
        ])) {
          let status = childStatuses.get(states[id]?.status);
          if (!status && item.status === "completed") {
            if (["followupTask", "sendInput"].includes(item.tool))
              status = "Follow-up sent";
            if (item.tool === "resumeAgent") status = "Resumed";
          }
          const confirmed =
            spawned &&
            status !== "Unavailable" &&
            (status || item.status === "completed");
          const child = register(id, null, confirmed);
          // The tool's own status describes the call, not the agent.
          observe(child, item, status, spawned);
        }
      }
    }
  }
  return Array.from(children.values())
    .filter((child) => child.direct)
    .map(({ id, thread, path, status, event, start }) => {
      const label =
        path ||
        spawn(thread)?.agent_path ||
        thread?.agentNickname ||
        thread?.name ||
        id;
      const snapshot = childSnapshots[thread?.status?.type];
      const latest = thread?.latestTurn;
      const turnStatus = childTurnStatuses[latest?.status];
      const turnAt = latest?.completedAt ?? latest?.startedAt;
      const eventAt = event?.completedAtMs ?? event?.startedAtMs;
      // Turn headers use whole seconds. A same-second conflict keeps the parent observation.
      if (
        turnStatus &&
        (!event ||
          (turnAt != null && eventAt != null && turnAt * 1000 > eventAt))
      )
        status = turnStatus;
      // Current active/error catalog state can supersede restored history, not a newer live child event.
      if (
        (thread?.status?.[activityOrder] ?? 0) >=
          (event?.[activityOrder] ?? 0) &&
        ["Running", "Failed"].includes(snapshot)
      ) {
        const flags = thread.status.activeFlags ?? [];
        if (flags.includes("waitingOnApproval"))
          status = "Waiting for approval";
        else if (flags.includes("waitingOnUserInput")) status = "Needs input";
        else status = snapshot;
      }
      status ??= start || snapshot || "Unknown";
      return { id, label, status };
    });
}

let childSession,
  childActivity,
  childThreads,
  savedChildren,
  renderedChildren,
  renderedChildRows,
  childRowsRevision;

async function findChildAgents(id) {
  if (sessionWindow || !client.canFindChildAgents(id)) return;
  const account = state.catalogAccount;
  if (state.mainId !== id || state.selectedId !== id) {
    const opened = openThread(id),
      activation = linkActivation;
    await opened;
    if (activation !== linkActivation) return;
  }
  if (
    account !== state.catalogAccount ||
    document.querySelector("dialog[open]")
  )
    return;
  const visit = client.beginChildAgents(id);
  if (!visit) return;
  savedChildren = visit;
  const load = visit.read();
  render();
  const panel = $("child-agents");
  panel.open = true;
  $("child-agents-summary").focus();
  await load;
}

$("child-agents").ontoggle = ({ currentTarget }) => {
  client.setChildPreviewParent(currentTarget.open && !currentTarget.hidden ? state.selectedId : null);
};
$("child-agents-more").onclick = () => savedChildren?.read();
const goalStatuses = new Map(
  Object.entries({
    active: "Active",
    paused: "Paused",
    blocked: "Blocked",
    usageLimited: "Usage limited",
    budgetLimited: "Budget limited",
    complete: "Complete",
  }),
);
let displayedGoal, displayedGoalScope;
function renderGoal() {
  const panel = $("session-goal");
  const goal = state.goal;
  const controls = $("goal-controls");
  const toggle = $("goal-toggle");
  const saving = state.goalSaving;
  displayedGoalScope = client.goalScope();
  if (!saving || !goal) {
    const actions = goal && displayedGoalScope?.actions;
    controls.hidden = !actions?.includes("delete");
    $("goal-edit-objective").hidden = !actions?.includes("editObjective");
    $("goal-edit-budget").hidden = !actions?.includes("editBudget");
    const action = actions?.find(
      (value) => value === "pause" || value === "resume",
    );
    toggle.hidden = !action;
    if (action) {
      toggle.dataset.action = action;
      const label = action === "pause" ? "Pause goal" : "Resume goal";
      if (toggle.textContent !== label) toggle.textContent = label;
    }
  }
  toggle.disabled =
    $("goal-edit-objective").disabled =
    $("goal-edit-budget").disabled =
    $("goal-delete").disabled =
      Boolean(saving);
  if (goal === displayedGoal) return;
  const ownerChanged = goal?.threadId !== displayedGoal?.threadId;
  if (!goal || ownerChanged) panel.open = false;
  displayedGoal = goal;
  panel.hidden = !goal;
  const text = goal?.objective || "";
  const preview = $("goal-preview");
  if (ownerChanged || preview.textContent !== text) {
    preview.textContent = text;
    $("goal-objective").replaceChildren();
    inlineText($("goal-objective"), text);
  }
  if (!goal) return;
  panel.dataset.status = goal.status;
  const status = goalStatuses.get(goal.status) || "Unknown";
  if ($("goal-status").textContent !== status)
    $("goal-status").textContent = status;
  const budget = goalTokenCount(goal.tokenBudget);
  const used = goalTokenCount(goal.tokensUsed);
  const parts = [];
  if (used != null && budget != null)
    parts.push(
      `${exactTokens.format(used)} of ${exactTokens.format(budget)} tokens`,
    );
  else if (used != null) parts.push(`${exactTokens.format(used)} tokens used`);
  else if (budget != null)
    parts.push(`${exactTokens.format(budget)} token budget`);
  if (Number.isSafeInteger(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0)
    parts.push(
      `${goal.timeUsedSeconds < 60 ? `${goal.timeUsedSeconds}s` : durationText(goal.timeUsedSeconds * 1000)} elapsed`,
    );
  $("goal-usage").textContent = parts.join(" · ");
  $("goal-usage").hidden = !parts.length;
}

function updateChildAgentRow(row, label, status) {
  setText(row.firstElementChild, label);
  const badge = row.lastElementChild;
  if (badge.textContent !== status) {
    badge.textContent = status;
    badge.dataset.status = status === "Running" ? "working" : status.toLowerCase();
    badge.classList.toggle("pill", status === "Running" || status === "Idle");
  }
}

function renderChildAgents(reset) {
  const panel = $("child-agents"),
    parent = state.thread;
  if (!parent || parent.id !== state.selectedId) {
    panel.hidden = true;
    panel.open = false;
    childSession = renderedChildren = renderedChildRows = savedChildren = undefined;
    return;
  }
  if (savedChildren && !savedChildren.current()) savedChildren = null;
  const changed = reset || parent.id !== childSession;
  const activity = agentActivityRevision(state.turns);
  if (
    !changed &&
    childActivity === activity &&
    childThreads === state.threads &&
    renderedChildren === savedChildren &&
    childRowsRevision === savedChildren?.revision
  )
    return;
  renderedChildren = savedChildren;
  childRowsRevision = savedChildren?.revision;
  if (changed) panel.open = false;
  childSession = parent.id;
  childActivity = activity;
  childThreads = state.threads;
  const rows = childAgentRows(
    parent,
    state.turns,
    state.threads,
    savedChildren,
  );
  panel.hidden = !rows.length && !savedChildren;
  const notice = $("child-agents-status"),
    more = $("child-agents-more");
  const message = savedChildren?.loading
    ? "Finding child agents…"
    : savedChildren?.error ||
      (savedChildren?.started && !rows.length && !savedChildren.cursor
        ? "No saved child agents found."
        : "");
  if (notice.textContent !== message) notice.textContent = message;
  notice.hidden = !message;
  const hadFocus = document.activeElement === more;
  more.hidden =
    !savedChildren || (!savedChildren.cursor && !savedChildren.error);
  setText(more, savedChildren?.error ? "Retry" : "Load more child agents");
  more.setAttribute("aria-disabled", String(Boolean(savedChildren?.loading)));
  if (hadFocus && more.hidden)
    $("child-agents-summary").focus({ preventScroll: true });
  const counts = new Map();
  for (const { status } of rows)
    counts.set(status, (counts.get(status) || 0) + 1);
  setText(
    $("child-progress"),
    rows.length
      ? `${counts.get("Completed") || 0} of ${rows.length} ${rows.length === 1 ? "agent" : "agents"} completed`
      : "Child agents",
  );
  const outcomes = $("child-outcomes");
  setText(outcomes, agentOutcomeText(counts));
  outcomes.toggleAttribute("data-failed", counts.has("Failed"));
  const list = $("child-agent-list"), previous = renderedChildRows;
  renderedChildRows = rows;
  if (!changed && previous?.length === rows.length && rows.every((row, i) => row.id === previous[i].id)) {
    const existing = renderedLists.get(list);
    for (const [i, child] of rows.entries()) {
      if (child.label !== previous[i].label || child.status !== previous[i].status)
        updateChildAgentRow(existing.get(child.id).node, child.label, child.status);
    }
    return;
  }
  reconcile(
    list,
    rows.map(({ id, label, status }) => ({
      key: id,
      version: id,
      build() {
        const row = el("li");
        row.dataset.childId = id;
        const url = sessionUrl(id);
        if (sessionWindow) url.searchParams.set("view", "session");
        const name = sessionAnchor(url, () => openThread(id), () =>
          state.selectedId === childSession && !accountResetting && !draftScope.pending &&
          (!savedChildren || (savedChildren.current() && !savedChildren.removed.has(id))));
        name.dir = "auto";
        name.title = id;
        row.append(name, el("span", "child-status"));
        return row;
      },
      update(row) { updateChildAgentRow(row, label, status); },
    })),
  );
}

function openFailedTool(turnId, itemId) {
  if (answersOnly) setAnswersOnly(false);
  const key = `${turnId}/${itemId}`;
  const tool = $("messages").querySelector(
    `details.tool[data-disclosure-key="${CSS.escape(key)}"]`,
  );
  if (!tool) return;
  followingLatest = false;
  const group = tool.closest(".activity-group");
  if (group) {
    groupChoices.set(group.dataset.disclosureKey, true);
    group.open = true;
  }
  toolChoices.set(key, true);
  tool.open = true;
  const summary = tool.firstElementChild;
  summary.focus({ preventScroll: true });
  summary.scrollIntoView({ block: "center", inline: "nearest" });
}

function* recordedSearchSources(items) {
  const text = (value) => typeof value === "string" && value.trim();
  for (const item of items ?? []) {
    if (item.type !== "webSearch") continue;
    const action = item.action;
    if (action?.type === "search") {
      if (text(action.query)) yield { label: "Query", text: action.query };
      const queries = Array.isArray(action.queries) ? action.queries : [];
      for (const query of queries)
        if (text(query)) yield { label: "Query", text: query };
      if (!text(action.query) && !queries.some(text) && text(item.query))
        yield { label: "Query", text: item.query };
    } else if (action?.type === "openPage" || action?.type === "findInPage") {
      const pattern = action.type === "findInPage" && text(action.pattern) ? action.pattern : null;
      if (text(action.url) || pattern) {
        yield {
          label: action.type === "findInPage" ? "Find on page" : "Visited page",
          url: text(action.url) ? action.url : null,
          text: pattern,
        };
      } else if (text(item.query)) yield { label: "Search", text: item.query };
    } else if (text(item.query)) yield { label: "Search", text: item.query };

    if (Array.isArray(item.results)) {
      for (const result of item.results) {
        const title = text(result?.title) ? result.title : null;
        const url = text(result?.url) ? result.url : null;
        const snippet = text(result?.snippet) ? result.snippet : null;
        if (url || title || snippet) yield { label: "Result", text: title, url, snippet };
      }
    }
  }
}

function searchSourceUrl(raw) {
  if (
    !/^https?:\/\/[^/\\\s]/i.test(raw) ||
    /[\s\\\u0000-\u001f\u007f-\u009f]/u.test(raw)
  ) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (!url.username && !url.password) return url;
  } catch {}
  return null;
}

function showSearchSources(turn, opener, owner, account) {
  const modal = $("dialog");
  const visit = client.sessionVisit(owner, { allowOffline: true });
  const current = (snapshot = state) =>
    !accountResetting &&
    !draftScope.pending &&
    visit() &&
    snapshot.catalogAccount === account &&
    snapshot.thread?.id === owner &&
    !snapshot.sessionUnavailable &&
    (snapshot.historyTurn === turn || snapshot.turns.includes(turn));
  if (!opener.isConnected || document.querySelector("dialog[open]") || !current()) return;

  const list = el("ol", "turn-search-sources");
  const rows = recordedSearchSources(turn.items);
  let entry = rows.next();
  if (entry.done) return;
  const more = button("Show more sources", "secondary", () => append(true));
  const close = button("Close", "secondary", () => modal.close());
  let previousKind;
  function append(reveal = false) {
    if (!current()) return;
    const start = list.children.length;
    // Mount one page of recorded facts without a network read.
    for (let i = 0; i < 40 && !entry.done; i++, entry = rows.next()) {
      const fact = entry.value;
      const row = el("li");
      const kind = el("small", "source-kind", fact.label);
      if (previousKind === fact.label) kind.classList.add("sr-only");
      row.append(kind);
      previousKind = fact.label;
      if (fact.text) row.append(el("bdi", "", fact.text));
      if (fact.url) {
        const url = searchSourceUrl(fact.url);
        const address = el(url ? "a" : "bdi", "source-url", fact.url);
        if (url) {
          address.href = url.href;
          address.target = "_blank";
          address.rel = "noopener noreferrer";
          address.referrerPolicy = "no-referrer";
          address.dir = "auto";
        }
        row.append(address);
      }
      if (fact.snippet) row.append(el("bdi", "source-snippet", fact.snippet));
      list.append(row);
    }
    more.hidden = entry.done;
    if (reveal && list.children[start]) {
      const first = list.children[start];
      first.tabIndex = -1;
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: "nearest" });
    }
  }
  const follow = (event) => {
    if (event.target.closest("a") &&
        (!modal.open || !list.isConnected || !current())) event.preventDefault();
  };
  list.addEventListener("click", follow);
  list.addEventListener("auxclick", follow);
  opener.focus({ preventScroll: true });
  append();
  dialog("Search sources", list, [more, close], state.catalogAccount);
  close.focus({ preventScroll: true });
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  const view = {
    current,
    dismiss() {
      activeSearchSources = null;
      if (list.isConnected && modal.open) modal.close();
      list.replaceChildren();
    },
  };
  activeSearchSources = view;
  modal.addEventListener("close", () => {
    if (activeSearchSources === view) activeSearchSources = null;
    list.replaceChildren();
    if (!modal.open && current() && opener.isConnected)
      opener.focus({ preventScroll: true });
  }, { once: true });
}

const recapCache = new WeakMap();
function turnRecapEntry(turn, diff, canFork, linkAccess) {
  const cached = recapCache.get(turn);
  if (
    cached?.diff === diff &&
    cached.canFork === canFork &&
    cached.linkAccess === linkAccess
  )
    return cached.entry;
  let commands = 0,
    calls = 0;
  const failures = [];
  for (const item of turn.items ?? []) {
    if (item.type === "commandExecution") commands++;
    else if (executableTools.has(item.type) && item.type !== "fileChange")
      calls++;
    if (
      (executableTools.has(item.type) || item.type === "subAgentActivity") &&
      toolOutcome(item) === "failed"
    )
      failures.push(item.id);
  }
  const duration =
    turn.durationMs ??
    (Number.isFinite(turn.startedAt) && Number.isFinite(turn.completedAt)
      ? (turn.completedAt - turn.startedAt) * 1000
      : null);
  const elapsed = durationText(duration);
  const files = diff.files.length;
  const hasChanges = Boolean(files || diff.other.length);
  const entry =
    turn.id || commands || calls || hasChanges || failures.length || elapsed || canFork || linkAccess
      ? {
          key: `recap/${turn.id}`,
          version: [turn, canFork, linkAccess],
          build: () =>
            renderRecap(turn, {
              commands,
              calls,
              failures,
              elapsed,
              files,
              hasChanges,
              canFork,
              linkAccess,
            }),
        }
      : null;
  recapCache.set(turn, { diff, canFork, linkAccess, entry });
  return entry;
}

function renderRecap(
  turn,
  { commands, calls, failures, elapsed, files, hasChanges, canFork, linkAccess },
) {
  const row = el("div", "turn-recap");
  row.dataset.turnId = turn.id;
  row.dataset.outcome = turn.status;
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "Turn recap");
  row.append(
    icon("activity"),
    el(
      "span",
      "recap-outcome",
      turn.status === "completed"
        ? "Completed"
        : turn.status === "failed"
          ? "Failed"
          : "Interrupted",
    ),
  );
  if (commands)
    row.append(
      el("span", "", `${commands} command${commands === 1 ? "" : "s"}`),
    );
  if (calls)
    row.append(el("span", "", `${calls} tool call${calls === 1 ? "" : "s"}`));
  if (!recordedSearchSources(turn.items).next().done) {
    const { selectedId, catalogAccount } = state;
    const sources = button("Search sources", "recap-sources", () =>
      showSearchSources(turn, sources, selectedId, catalogAccount),
    );
    sources.setAttribute("aria-haspopup", "dialog");
    row.append(sources);
  }
  if (hasChanges) {
    const link = diffLink(
      null,
      turn.id,
      files
        ? `${files} ${files === 1 ? "file" : "files"} changed`
        : "View changes",
      false,
      "turn",
    );
    link.title = "Review this turn’s changes";
    row.append(link);
  }
  if (failures.length) {
    let index = 0;
    const jump = button(`${failures.length} failed`, "recap-failures", () => {
      openFailedTool(turn.id, failures[index]);
      index = (index + 1) % failures.length;
    });
    jump.title =
      failures.length === 1
        ? "Open the failed call"
        : "Jump to the next failed call";
    row.append(jump);
  }
  if (elapsed) {
    const time = el("span", "recap-duration", elapsed);
    time.title = "Elapsed time for this turn";
    row.append(time);
  }
  if (turn.itemsView && turn.itemsView !== "full")
    row.append(el("span", "", "Partial history"));
  if (canFork) {
    const owner = state.selectedId,
      account = state.catalogAccount;
    const fork = button("Fork through this turn", "recap-fork", () =>
      busy(fork, () => {
        if (fork.isConnected && state.catalogAccount === account)
          return forkSelectedSession(turn.id, owner);
      }),
    );
    fork.title = "Start a new session with the conversation through this turn";
    fork.prepend(icon("fork-icon"));
    row.append(fork);
  }
  const canLink = linkAccess && !repeatedTurn(turn) && validTurnLinkId(turn.id);
  if (canLink && linkAccess === "connected") {
    const main = state.mainId, owner = state.selectedId, account = state.catalogAccount;
    const action = button("Export this turn", "", () => {
      if (action.isConnected && state.mainId === main && state.selectedId === owner && state.catalogAccount === account)
        showTranscriptExport(turn.id);
    });
    action.setAttribute("aria-haspopup", "dialog");
    row.append(action);
  }
  if (turn.id) row.append(turnActions(turn, canLink, linkAccess));
  return row;
}

function historyReadingAnchor(preferSelected = false) {
  const box = scroller.getBoundingClientRect();
  if (!box.height) return;
  const messages = $("messages");
  let selectedRange, visibleSelection;
  const selection = preferSelected && getSelection();
  if (selection?.rangeCount && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const text = range.getBoundingClientRect();
    if (
      messages.contains(ancestor) &&
      text.top < box.bottom &&
      text.bottom > box.top
    ) {
      const element =
        ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
      const row = element?.closest("[data-item-id]");
      if (row) return { row, top: row.getBoundingClientRect().top };
      selectedRange = range;
      visibleSelection = text;
    }
  }
  const column = messages.getBoundingClientRect();
  const top = Math.max(box.top, visibleSelection?.top ?? box.top);
  const bottom = Math.min(box.bottom, visibleSelection?.bottom ?? box.bottom);
  const middle = (box.top + box.bottom) / 2;
  let fallback, closest, distance = Infinity;
  // A short prompt between two selected replies may sit entirely at the right edge.
  for (const fraction of [0.5, 0.25, 0.75]) {
    const y = top + (bottom - top) * fraction;
    for (const x of [column.left + column.width / 2, column.right - 2]) {
      const row = document
        .elementFromPoint(x, y)
        ?.closest("[data-item-id], [data-disclosure-key], #messages > *");
      if (!row || !messages.contains(row)) continue;
      const bounds = row.getBoundingClientRect();
      const anchor = { row, top: bounds.top };
      if (!selectedRange) return anchor;
      fallback ??= anchor;
      if (row.hasAttribute("data-item-id") && selectedRange.intersectsNode(row)) {
        const delta = Math.abs((bounds.top + bounds.bottom) / 2 - middle);
        if (delta < distance) {
          closest = anchor;
          distance = delta;
        }
      }
    }
  }
  return closest ?? fallback;
}

// Keep lightweight reading positions for the 32 most recent transcripts in this tab.
const readingPositions = new Map();
const readingPagesPerBatch = 8;
let readingOwner, pendingReading, temporaryReading;

function cancelReadingPosition() {
  if (!pendingReading) return;
  readingPositions.delete(pendingReading.owner.key);
  pendingReading = null;
  $("continue-reading").hidden = true;
}

function readingBeforeHistoryReplacement() {
  const saved = pendingReading?.saved ?? captureReadingPosition(followingLatest);
  if (saved && (pendingReading || !followingLatest || saved.output))
    return { saved, owner: readingOwner, atTail: pendingReading?.atTail ?? followingLatest };
}

function captureReadingPosition(atTail = false) {
  let anchor;
  if (atTail) {
    const output = document.activeElement;
    const row = output?.matches(".command-output") && output.closest(openCommands);
    if (row && scroller.contains(row)) {
      const bounds = output.getBoundingClientRect(), view = scroller.getBoundingClientRect();
      if (bounds.height && bounds.top < view.bottom && bounds.bottom > view.top)
        anchor = { row, top: row.getBoundingClientRect().top };
    }
  }
  anchor ??= historyReadingAnchor();
  if (!anchor) return;
  let turn = anchor.row.dataset.turnId;
  if (!turn) {
    let marker = anchor.row.closest("#messages > *");
    while (marker && !marker.dataset.turnStart)
      marker = marker.previousElementSibling;
    turn = marker?.dataset.turnStart;
  }
  if (!turn) return;
  const detached = previousHistoryTurn && turn === turnViewId(previousHistoryTurn);
  const cursor = detached && client.searchTurnCursor(previousHistoryTurn);
  const output = anchor.row.matches(openCommands) && anchor.row.querySelector(".command-output");
  return {
    turn,
    output: output?.clientHeight ? {
      top: commandOutputPosition(output),
      left: output.scrollLeft,
      wrapped: anchor.row.hasAttribute("data-output-wrap"),
    } : undefined,
    ...(detached && { nativeTurnId: previousHistoryTurn.id, turnCursor: cursor }),
    beforeLatest: !detached && turn !== turnViewId(previousTurns?.at(-1)),
    pageCursors: detached ? undefined : client.readingPageCursors(previousTurns, turn),
    item: anchor.row.dataset.itemId,
    disclosure: anchor.row.dataset.disclosureKey,
    expanded: anchor.row.open,
    recap: anchor.row.classList.contains("turn-recap"),
    inset: anchor.top - scroller.getBoundingClientRect().top,
  };
}

function saveReadingPosition(owner) {
  if (
    !owner.saved ||
    (owner.temporary && owner !== temporaryReading) ||
    renderedThread !== owner.id ||
    pendingReading ||
    !scroller.clientHeight ||
    document.querySelector("dialog[open]")
  )
    return;
  if (followingLatest) {
    readingPositions.delete(owner.key);
    return;
  }
  const saved = captureReadingPosition();
  if (!saved) return;
  readingPositions.delete(owner.key);
  readingPositions.set(owner.key, saved);
  if (readingPositions.size > 32)
    readingPositions.delete(readingPositions.keys().next().value);
}

function switchReadingPosition(next) {
  if (fileWindow || diffWindow) return;
  const { catalogAccount: account, mainId: main, selectedId: id } = next;
  if (temporaryReading && temporaryReading.id !== next.temporarySideId) {
    readingPositions.delete(temporaryReading.key);
    if (pendingReading?.owner.key === temporaryReading.key)
      cancelReadingPosition();
    temporaryReading = null;
  }
  if (
    !readingOwner ||
    readingOwner.account !== account ||
    readingOwner.main !== main ||
    readingOwner.id !== id
  ) {
    newHistoryMessages.clear();
    updateNewMessageNotice();
    if (readingOwner?.account !== account) readingPositions.clear();
    else saveReadingPosition(readingOwner);
    $("continue-reading").hidden = true;
    const key = JSON.stringify([main, id]);
    readingOwner = { account, main, id, key, saved: false };
    const saved = readingPositions.get(key);
    const route = new URLSearchParams(location.search);
    pendingReading =
      saved &&
      !pendingTurnLink &&
      openingUnread?.id !== id &&
      !route.has("file") &&
      !route.has("diff")
        ? { saved, owner: readingOwner }
        : null;
  }
  if (next.thread?.id === id && id) {
    readingOwner.temporary =
      next.temporarySideId === id &&
      next.sideStorage === "temporary" &&
      next.thread.ephemeral &&
      next.thread.forkedFromId === main;
    if (readingOwner.temporary) temporaryReading = readingOwner;
    readingOwner.saved =
      !next.sessionUnavailable &&
      (readingOwner.temporary ||
        (!next.thread.ephemeral &&
          (id === main || next.sideStorage === "attached")));
    if (!readingOwner.saved) cancelReadingPosition();
  } else if (!next.loadingThread && !next.thread) cancelReadingPosition();
}

function placeReadingPosition(saved, exact = false) {
  if (!saved || !Number.isFinite(saved.inset)) return false;
  const messages = $("messages");
  let dest;
  if (saved.item)
    dest = messages.querySelector(
      `[data-turn-id="${CSS.escape(saved.turn)}"][data-item-id="${CSS.escape(saved.item)}"]`,
    );
  if (!dest && saved.disclosure)
    dest = messages.querySelector(
      `[data-disclosure-key="${CSS.escape(saved.disclosure)}"]`,
    );
  if (!dest && saved.recap)
    dest = messages.querySelector(
      `.turn-recap[data-turn-id="${CSS.escape(saved.turn)}"]`,
    );
  if (dest?.matches("details") && saved.expanded !== undefined) {
    const group = dest.closest(".activity-group");
    if (group && group !== dest) {
      groupChoices.set(group.dataset.disclosureKey, true);
      group.open = true;
    }
    (group === dest ? groupChoices : toolChoices).set(
      saved.disclosure,
      saved.expanded,
    );
    dest.open = saved.expanded;
    if (dest.open) {
      if (saved.output && dest.dataset.itemType === "commandExecution") {
        dest.toggleAttribute("data-output-wrap", saved.output.wrapped);
        dest.outputPosition = saved.output;
      }
      dest.ensureBody?.();
    }
  }
  if (
    exact &&
    (saved.item || saved.disclosure || saved.recap) &&
    !dest?.getClientRects().length
  )
    return false;
  const row = dest?.getClientRects().length
    ? dest
    : messages.querySelector(`[data-turn-start="${CSS.escape(saved.turn)}"]`);
  if (!row) return false;
  const destination =
    scroller.scrollTop +
    row.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top -
    (row === dest ? saved.inset : 0);
  scroller.scrollTop = destination;
  return (
    !exact ||
    state.temporaryReplayComplete ||
    Math.abs(scroller.scrollTop - destination) <= 1
  );
}

async function loadReadingOutput(saved, owner, current) {
  if (client.historyAvailability(owner) === "online") {
    const turn = checkpointTurns().find(turn => turnViewId(turn) === saved.turn);
    const item = turn?.items.find(item => item.id === saved.item && item.type === "commandExecution");
    if (item?.webOutputDeferred) {
      try {
        await client.loadSavedToolOutputs(owner, saved.turn, [item]);
      } catch {
        // Keep the command visible so the reader can retry.
      }
    }
  }
  return current();
}

async function restoreReadingPosition() {
  const pending = pendingReading;
  if (!pending) return;
  if (pendingTurnLink || openingUnread) {
    cancelReadingPosition();
    return;
  }
  if (document.querySelector("dialog[open]")) {
    if (!pending.owner.temporary) cancelReadingPosition();
    return;
  }
  if (
    pending.started ||
    pending.paused ||
    !readingOwner.saved ||
    (pending.reconnecting && state.connection !== "connected") ||
    state.loadingThread
  )
    return;
  if (readingOwner.temporary) {
    const placed = placeReadingPosition(pending.saved, true);
    if (!placed && !state.temporaryReplayComplete) return;
    pendingReading = null;
    followingLatest = !placed;
    $("jump").hidden = followingLatest;
    if (followingLatest) {
      readingPositions.delete(readingOwner.key);
      alignHistoryBottom();
    }
    return;
  }
  if (!canLinkTurn()) return;
  pending.started = true;
  const { owner } = pending;
  let saved = pending.saved;
  const messages = $("messages");
  const visit = client.sessionVisit(owner.id, { allowOffline: true });
  const current = () => pendingReading === pending && visit();
  try {
    const start = `[data-turn-start="${CSS.escape(saved.turn)}"]`;
    const detached = saved.turnCursor || (saved.nativeTurnId && state.thread?.historyMode === "paginated");
    if (!detached && !messages.querySelector(start)) await client.initialHistory;
    if (!current()) return;
    if (detached) {
      const view = await client.locateTurn(owner.id, saved.nativeTurnId, saved.turnCursor, current).catch(() => false);
      if (!view || !current() || (saved.turnCursor && typeof view !== "string")) return;
      if (typeof view === "string") saved = { ...saved, turn: view };
    }
    // A separately displayed turn does not need the intervening history.
    let pages = 0;
    while (!detached && !state.turns.some((turn) => turnViewId(turn) === saved.turn)) {
      if (
        !state.hasOlderTurns ||
        client.historyAvailability(owner.id) !== "online"
      )
        return;
      if (pages >= readingPagesPerBatch) {
        pending.paused = true;
        $("jump").hidden = false;
        $("continue-reading").hidden = false;
        return;
      }
      try {
        pages += await client.restoreReadingPages(saved.turn, saved.pageCursors, readingPagesPerBatch - pages, current);
      } catch {
        return;
      }
      if (!current()) return;
      await new Promise(requestAnimationFrame);
      if (!current()) return;
    }
    if (saved.output && !await loadReadingOutput(saved, owner.id, current)) return;
    followingLatest = Boolean(pending.atTail);
    renderHistory(false);
    if (!placeReadingPosition(saved)) return;
    pendingReading = null;
    if (followingLatest) alignHistoryBottom();
    $("jump").hidden = followingLatest;
  } finally {
    if (pendingReading === pending && !pending.paused) {
      pendingReading = null;
      if (visit()) {
        readingPositions.delete(owner.key);
        followingLatest = true;
        alignHistoryBottom();
      }
    }
  }
}

$("continue-reading").onclick = () => {
  const pending = pendingReading;
  if (!pending?.paused) return;
  pending.paused = pending.started = false;
  $("continue-reading").hidden = true;
  $("conversation-title").focus({ preventScroll: true });
  void restoreReadingPosition();
};

function restoreHistoryReadingAnchor(anchor) {
  if (!anchor) return false;
  let { row } = anchor;
  if (!row.isConnected) {
    const attr = ["data-item-id", "data-disclosure-key", "data-turn-id"].find(
      (name) => row.hasAttribute(name),
    );
    if (!attr) return false;
    row = $("messages").querySelector(
      `[${attr}="${CSS.escape(row.getAttribute(attr))}"]`,
    );
  }
  if (!row?.getClientRects().length) return false;
  const offset = row.getBoundingClientRect().top - anchor.top;
  if (Math.abs(offset) > 0.5) scroller.scrollTop += offset;
  return true;
}

let contextWide = false;
const contextSize = new ResizeObserver(([entry]) => {
  const wide = entry.contentRect.width >= 900;
  if (wide !== contextWide) {
    contextWide = wide;
    if (!wide) markOutlineTurn(null);
    if (state?.selectedId) syncReadingMarkers(previousPinPrompt);
    schedule();
  }
});
contextSize.observe($("conversation"));
let contextPlan,
  contextFiles,
  contextTurn,
  contextOwner,
  contextTurns,
  contextHistoryTurn,
  contextCwd,
  contextUnread,
  contextHasOlder,
  contextLegacy,
  contextSaved;
function renderOutline() {
  reconcile(
    $("context-outline-list"),
    turnOutline().map((row) => ({
      key: row.id,
      version: [row.title, row.detail],
      build() {
        const link = button("", "outline-turn", () =>
          jumpToTurn(state.selectedId, row).catch(showError),
        );
        link.append(el("span", row.timeInTitle ? "outline-clock" : "", row.title));
        if (row.detail) link.append(el("small", "", row.detail));
        return link;
      },
    })),
  );
}
$("context-outline").ontoggle = () => {
  if ($("context-outline").open) renderOutline();
  else markOutlineTurn(null);
  if (state?.selectedId) syncReadingMarkers(previousPinPrompt);
};
function renderSessionContext() {
  const panel = $("session-work-context");
  if (!contextWide) return;
  const availability = client.historyAvailability(state.selectedId);
  const empty = $("context-empty");
  if (availability !== "online" && availability !== "offline") {
    markOutlineTurn(null);
    const message = availability === "loading"
      ? "Loading session context…"
      : "Session context unavailable.";
    if (empty.textContent !== message) empty.textContent = message;
    panel.toggleAttribute("data-empty", true);
    contextTurns = undefined;
    return;
  }
  const unread = firstUnreadFor(state.selectedId);
  const legacy = state.thread.historyMode === "legacy";
  const saved = client.showingSavedHistory;
  if (
    (contextTurns === state.turns || continuedItemOutput(contextTurns, state.turns)) &&
    contextHistoryTurn === state.historyTurn &&
    contextCwd === state.thread.cwd &&
    contextOwner === state.selectedId &&
    contextUnread === unread &&
    contextHasOlder === state.hasOlderTurns &&
    contextLegacy === legacy &&
    contextSaved === saved
  )
    return;
  contextUnread = unread;
  contextHasOlder = state.hasOlderTurns;
  contextLegacy = legacy;
  contextSaved = saved;
  contextTurns = state.turns;
  contextHistoryTurn = state.historyTurn;
  contextCwd = state.thread.cwd;
  const plan = state.turns.at(-1)?.plan?.steps;
  if (contextPlan !== plan) {
    contextPlan = plan;
    $("context-plan").hidden = !plan?.length;
    if (plan?.length) {
      const completed = plan.filter(
        (step) => step.status === "completed",
      ).length;
      const progress = $("context-plan-progress");
      progress.max = plan.length;
      progress.value = completed;
      progress.setAttribute(
        "aria-valuetext",
        `${completed} of ${plan.length} steps complete`,
      );
      $("context-plan-count").textContent = `${completed}/${plan.length}`;
    }
    $("context-plan-steps").replaceChildren(
      ...(plan?.length ? [planSteps(plan)] : []),
    );
  }
  let files,
    index = state.turns.length;
  while (index > 0) {
    const diff = diffForTurn(state.turns[--index], state.thread.cwd);
    if (diff.files.length) {
      files = diff.files;
      break;
    }
  }
  const turn = files && state.turns[index].id;
  if (
    files !== contextFiles ||
    turn !== contextTurn ||
    contextOwner !== state.selectedId
  ) {
    contextOwner = state.selectedId;
    contextFiles = files;
    contextTurn = turn;
    const list = $("context-file-list");
    const entries = (files ?? []).map(({ path, canPreview }) => ({
      key: path,
      version: [state.selectedId, turn, canPreview],
      build() {
        const li = el("li");
        const tail = path.lastIndexOf("/");
        const [link, review] = changeFileLinks(path, turn, "", "turn", canPreview);
        link.classList.add("context-file-link");
        link.setAttribute("aria-label", path);
        link.append(el("bdi", "", path.slice(tail + 1)));
        if (tail >= 0)
          link.append(el("bdi", "context-file-dir", path.slice(0, tail + 1)));
        li.append(link, review);
        return li;
      },
    }));
    reconcile(list, entries);
    $("context-files").hidden = !files;
  }
  const label = files ? `Turn ${index + 1}` : "";
  if ($("context-file-turn").textContent !== label)
    $("context-file-turn").textContent = label;
  const outline = $("context-outline");
  const hasTurns = state.turns.length > 0 || Boolean(state.historyTurn);
  outline.hidden = !hasTurns;
  if (hasTurns && outline.open) renderOutline();
  const isEmpty = !plan?.length && !files && !hasTurns;
  if (isEmpty && empty.textContent !== "No turns yet.") empty.textContent = "No turns yet.";
  panel.toggleAttribute("data-empty", isEmpty);
}

function renderHistory(changedThread, deferFirstAlignment = false) {
  if (changedThread || !state.thread) answersOnly = false;
  $("full-history").hidden = !answersOnly;
  const liveTurn =
    state.connection === "connected" &&
    !state.loadingThread &&
    state.thread?.canAcceptDirectInput !== false
      ? state.activeTurnId
      : null;
  if (disclosureThread !== state.selectedId) {
    disclosureThread = state.selectedId;
    reconcile($("messages"), []);
    $("history").hidden = false;
    toolChoices.clear();
    groupChoices.clear();
  }
  const mobile = mobileActivityLayout.matches;
  const groups =
    state.preferences?.[mobile ? "mobileActivityGroups" : "desktopActivityGroups"] ??
    (mobile ? "collapsed" : "expanded");
  const keepCollapsed = state.preferences?.[
    mobile ? "mobileKeepCurrentGroupCollapsed" : "desktopKeepCurrentGroupCollapsed"
  ];
  const groupMode = groups === "collapsed" && !keepCollapsed ? "live" : groups;
  const pinPrompt = Boolean(
    state.preferences?.[mobile ? "mobilePinTurnPrompt" : "desktopPinTurnPrompt"] &&
    ["online", "offline"].includes(client.historyAvailability(state.selectedId)),
  );
  const availability = questionAvailability(state.selectedId);
  const checkpoints = client.canRevert();
  const forkAccess = client.canForkThroughTurn();
  const turnLinkAccess = canLinkTurn() && state.connection;
  if (changedThread) CSS.highlights?.delete("conversation-find");
  if (
    state.connection !== "connected" ||
    (changedThread && capturedUnread?.id !== state.selectedId)
  )
    capturedUnread = null;
  const unread = firstUnreadFor(state.selectedId);
  if (unread && state.thread && state.connection === "connected")
    capturedUnread = {
      id: state.selectedId,
      position: unread,
      revision: state.thread.readState?.firstUnread
        ? state.thread.readState.revision
        : capturedUnread?.revision,
    };
  const unreadKey = unread?.turnId || unread?.type;
  const canLoadEarlier =
    state.hasOlderTurns &&
    client.historyAvailability(state.selectedId) === "online";
  $("catchup-tools").hidden = !state.thread || !state.turns.length;
  $("first-unread").hidden = !unread;
  const sameContext =
    !changedThread &&
    previousHooks === state.hookRuns &&
    previousCheckpointAccess === checkpoints &&
    previousForkAccess === forkAccess &&
    previousTurnLinkAccess === turnLinkAccess &&
    previousHistoryTurn === state.historyTurn &&
    renderedUnread === unreadKey &&
    previousRequests === state.requests &&
    previousQuestions === state.observedQuestions &&
    previousSubmittedQuestions === state.submittedQuestions &&
    previousUnconfirmedQuestions === state.unconfirmedQuestions &&
    previousMcpProgress === state.mcpProgress &&
    previousQuestionAvailability === availability &&
    previousGroupMode === groupMode &&
    previousPinPrompt === pinPrompt &&
    previousLiveTurn === liveTurn &&
    $("older").hidden === !canLoadEarlier;
  if (sameContext && previousTurns === state.turns) return;
  if (changedThread)
    followingLatest =
      openingUnread?.id !== state.selectedId &&
      !pendingReading &&
      pendingTurnLink?.owner !== state.selectedId;
  const anchor =
    !followingLatest && historyReadingAnchor(renderedUnread !== unreadKey);
  const outputIndex = sameContext && liveTurn ? continuedOutputIndex(previousTurns, state.turns) : -1;
  if (outputIndex !== -1) {
    const turn = state.turns.at(-1);
    const item = turn.items[outputIndex];
    const old = previousTurns.at(-1).items[outputIndex];
    const command = item.type === "commandExecution";
    const messages = $("messages");
    const record = command
      ? renderedCommands.get(old)
      : renderedLists.get(messages)?.get(`${turnViewId(turn)}/${item.id}`);
    const restoreSelection = command && selectedCommandOutput();
    if (
      record?.version === old && messages.contains(record.node) &&
      (command ? patchCommandOutput : patchReply)(record.node, old, item)
    ) {
      record.version = item;
      if (command) {
        renderedCommands.set(item, record);
        const group = record.node.closest(".activity-group");
        if (group) {
          group.activityRows = undefined;
          setActivityPreview(group, record.node.dataset.disclosureKey, item);
        }
        restoreSelection?.();
      }
      previousTurns = state.turns;
      syncReadingMarkers(pinPrompt);
      // The history resize observer follows the tail when the appended text changes its height.
      if (!followingLatest) finishHistoryScroll(anchor);
      return;
    }
  }
  const first = turnViewId(state.turns[0]);
  const prepended =
    !changedThread &&
    !followingLatest &&
    first !== previousFirst &&
    state.turns.some((turn) => turnViewId(turn) === previousFirst);
  const oldHeight = prepended ? scroller.scrollHeight : undefined;
  $("older").hidden = !canLoadEarlier;
  const firstPage = changedThread || (!previousTurns?.length && state.turns.length > 0);
  previousTurns = state.turns;
  previousHooks = state.hookRuns;
  previousCheckpointAccess = checkpoints;
  previousForkAccess = forkAccess;
  previousTurnLinkAccess = turnLinkAccess;
  previousHistoryTurn = state.historyTurn;
  renderedUnread = unreadKey;
  previousFirst = first;
  previousRequests = state.requests;
  if (previousQuestions !== state.observedQuestions) {
    previousQuestions = state.observedQuestions;
    questionsByTurn.clear();
    for (const record of previousQuestions) {
      if (record.status === "pending") continue;
      if (!questionsByTurn.has(record.turnId)) questionsByTurn.set(record.turnId, []);
      questionsByTurn.get(record.turnId).push(record);
    }
  }
  previousSubmittedQuestions = state.submittedQuestions;
  previousUnconfirmedQuestions = state.unconfirmedQuestions;
  previousQuestionAvailability = availability;
  previousGroupMode = groupMode;
  previousPinPrompt = pinPrompt;
  previousLiveTurn = liveTurn;
  previousMcpProgress = state.mcpProgress;
  const entries = [];
  const hooks = new Map();
  for (const run of answersOnly ? [] : state.hookRuns) {
    if (!visibleCheck(run)) continue;
    if (!hooks.has(run.turnId)) hooks.set(run.turnId, []);
    hooks.get(run.turnId).push({
      key: JSON.stringify(["hook", run.threadId, run.turnId, run.id]),
      version: run,
      activity: run,
      build: () => renderItem(run),
    });
  }
  addActivityRun(entries, hooks.get(null) || [], groupMode);
  const { turns: displayTurns, questions } = historyWithQuestions();
  const unreadView = unreadTurnViewId(unread);
  let newestTurnOffset = 0;
  let resultIndex;
  for (const turn of displayTurns) {
    if (state.historyTurn && turn.id === turnViewId(state.turns[0]))
      entries.push({
        key: "history/gap",
        version: state.historyTurn.id,
        build: () =>
          el("p", "history-gap", "Earlier turn above · Recent turns below"),
      });
    newestTurnOffset = entries.length;
    const firstUnread = unreadView === turn.id;
    entries.push({
      key: `turn-anchor/${turn.id}`,
      version: [firstUnread, repeatedTurn(turn)],
      build: () => {
        const marker = el(
          "div",
          firstUnread ? "history-first-unread" : "history-turn-anchor",
          firstUnread ? "First unread" : undefined,
        );
        marker.dataset.turnStart = turn.id;
        if (repeatedTurn(turn)) marker.dataset.nativeTurnId = turn[recordedTurnId] ?? turn.id;
        marker.tabIndex = -1;
        return marker;
      },
    });
    resultIndex = undefined;
    const items = turn.items || [];
    const checkpoint = checkpoints && !repeatedTurn(turn) && checkpointPrompt(turn);
    const retryItem = items.find(isStreamRetry);
    const retryError = isStreamRetryError(turn, turn.error?.message);
    const liveTool =
      liveTurn === turn.id ? client.latestExecutingTool(turn)?.id : undefined;
    const mcpProgress =
      turn.status === "inProgress" && (turn[recordedTurnId] ?? turn.id) === state.activeTurnId
        ? state.mcpProgress : null;
    const finished = ["completed", "failed", "interrupted"].includes(
      turn.status,
    );
    const canLink = turnLinkAccess && !repeatedTurn(turn) && validTurnLinkId(turn.id);
    let actionsOnPrompt = false;
    let finalIndex, finalItem;
    let activities = [];
    function flush() {
      addActivityRun(entries, activities, groupMode);
      activities = [];
    }
    const turnQuestions = questionsByTurn.get(turn.id);
    const turnHooks = hooks.get(turn.id);
    let itemIds;
    if (turnQuestions || turnHooks) {
      itemIds = observationItemIds.get(items);
      if (!itemIds) {
        itemIds = new Set(items.map(item => item.id));
        observationItemIds.set(items, itemIds);
      }
    }
    const syncByAnchor = new Map();
    const hooksByAnchor = new Map();
    for (const row of turnHooks ?? []) {
      const after = row.activity.after;
      const anchor =
        after === null || itemIds.has(after)
          ? after
          : (items.at(-1)?.id ?? null);
      if (!hooksByAnchor.has(anchor)) hooksByAnchor.set(anchor, []);
      hooksByAnchor.get(anchor).push(row);
    }
    for (const record of turnQuestions ?? []) {
      const after = itemIds.has(record.after) ? record.after : null;
      if (!syncByAnchor.has(after)) syncByAnchor.set(after, []);
      syncByAnchor.get(after).push(record);
    }
    function addObservedActivity(after) {
      activities.push(...(hooksByAnchor.get(after) || []));
      for (const record of syncByAnchor.get(after) ?? []) {
        flush();
        entries.push({
          key: JSON.stringify(["question", turn.id, record.callId]),
          version: record,
          build: () => questionDetails(observedRows(record), inlineText),
        });
      }
    }
    for (let index = 0; index < items.length; index++) {
      addObservedActivity(index ? items[index - 1].id : null);
      const source = items[index];
      let item = source;
      if (retryItem && isStreamRetry(item)) continue;
      const rows = questions.sources.get(item) ?? questions.fallbacks.get(item);
      if (answersOnly && !conversationItem(item) && !rows?.length) continue;
      if (retryItem && item.type === "hookPrompt") {
        const admission = `Recovery admission for ${retryItem.clientId}. Continue the original unfinished request from this thread using its saved scope and permissions. Verify the outcome of any earlier action before repeating it. Honor all newer user instructions and pending human decisions.`;
        const fragments = item.fragments.filter(
          (fragment) => fragment.text !== admission,
        );
        if (!fragments.length) continue;
        if (fragments.length !== item.fragments.length)
          item = { ...item, fragments };
      }
      const key = `${turn.id}/${item.id}`;
      if (isQuestionOutput(item)) continue;
      if (
        rows &&
        !rows.length &&
        !item.content?.some((part) => part.type !== "text")
      )
        continue;
      if (item.type === "reasoning") {
        const group = [item];
        while (
          items[index + 1]?.type === "reasoning" &&
          !syncByAnchor.has(items[index].id) &&
          !hooksByAnchor.has(items[index].id)
        )
          group.push(items[++index]);
        activities.push({
          key,
          version: group,
          activity: group.reduce((a, b) => (newerActivity(a, b) ? b : a)),
          build: () => reasoningGroup(group, turn.id),
        });
      } else {
        const asyncRows = questions.sources.get(item);
        const promptActions = canLink && !finished && !actionsOnPrompt && item.type === "userMessage";
        const liveProse =
          !finished &&
          turn.id === state.activeTurnId &&
          index === items.length - 1 &&
          item[itemLifecycle] !== "item/completed";
        const entry = {
          key,
          version: asyncRows
            ? [
                "async-questions",
                item.phase,
                item.startedAtMs,
                asyncQuestionNarrative(item),
              ]
            : rows
              ? [item, JSON.stringify(rows)]
              : item === source
                ? source
                : [source, retryItem.clientId],
          build: () =>
            renderItem(
              item,
              turn,
              rows,
              liveProse,
              item === checkpoint,
              promptActions,
            ),
        };
        if (item.type === "userMessage") {
          entry.update = (node) => {
            const action = node.querySelector(".message-revert");
            const hidden = item !== checkpoint;
            if (action.hidden !== hidden) {
              action.toggleAttribute("data-reserve-space", hidden);
              action.hidden = hidden;
            }
          };
        }
        if (promptActions) {
          actionsOnPrompt = true;
          entry.version = [
            item,
            "turn-actions",
            rows && JSON.stringify(rows),
          ];
        }
        if (item.type === "plan" && item.text?.includes(":codex-followup["))
          entry.version = [item, liveProse];
        if (item.type === "agentMessage") {
          entry.update = (node) => {
            node.toggleAttribute("data-answer", isNavigableAnswer(item));
            const body = node.lastElementChild;
            if (!liveProse && body?.hasAttribute("data-pending-followup"))
              body.replaceWith(assistantMarkdown(item.text, false, item.fileEnvironment));
            node.classList.toggle("turn-final-answer", item === finalItem);
            if (asyncRows)
              renderAsyncQuestions(
                node.lastElementChild,
                asyncRows,
                state.selectedId,
                turn.id,
              );
          };
        }
        if (
          ["userMessage", "agentMessage", "plan", "hookPrompt"].includes(
            item.type,
          )
        ) {
          flush();
          if (
            item.type === "agentMessage" &&
            item.phase !== "commentary" &&
            item.text?.trim()
          ) {
            resultIndex = entries.length;
            if (
              finished &&
              !isAsyncQuestionOnly(item) &&
              item.delivery !== "async"
            ) {
              finalIndex = resultIndex;
              finalItem = item;
            }
          }
          entries.push(entry);
        } else
          activities.push({
            ...entry,
            activity: item,
            toolState: {
              live: Boolean(liveTool && item.id === liveTool),
              progress:
                mcpProgress && item.type === "mcpToolCall" && isExecutingTool(item)
                  ? mcpProgress.get(item.id) : undefined,
            },
          });
      }
    }
    addObservedActivity(items.at(-1)?.id ?? null);
    if (turn.plan && !answersOnly) {
      flush();
      entries.push({
        key: `plan/${turn.id}`,
        version: turn.plan,
        build: () => renderPlan(turn.plan, turn.id),
      });
    }
    if (turn.diff && !answersOnly)
      activities.push({
        key: `diff/${turn.id}`,
        version: turn.diff,
        activity: {
          type: "turnDiff",
          diff: turn.diff,
          [activityOrder]: turn[activityOrder],
        },
        build: () =>
          disclosure(
            "fileChange",
            "Turn diff",
            diffLink(null, turn.id, "Full diff"),
            () => diffBlock(turn.diff),
          ),
      });
    flush();
    if (repeatedTurn(turn)) entries.push({
      key: `attempt/${turn.id}`, version: turn.id,
      build: () => el("p", "turn-recap", repeatedTurnNotice + " Turn links and forks are unavailable."),
    });
    if (client.showingSavedHistory && turn.status === "inProgress")
      entries.push({
        key: `saved-progress/${turn.id}`,
        version: turn.id,
        build: () => el("p", "turn-recap", savedProgressLabel),
      });
    if (turn.id && !actionsOnPrompt && (!finished || retryError || answersOnly)) {
      entries.push({
        key: `turn-actions/${turn.id}`,
        version: [turn.id, canLink, turnLinkAccess, turn[recordedTurnId]],
        build: () => turnActions(turn, canLink, turnLinkAccess),
      });
    }
    if (finished && !retryError && !answersOnly) {
      const recap = turnRecapEntry(
        turn,
        diffForTurn(turn, state.thread?.cwd),
        forkAccess && !repeatedTurn(turn) && turn.status === "completed" && Boolean(turn.id),
        turnLinkAccess,
      );
      if (recap) {
        const slot = finalIndex ?? entries.length;
        entries.splice(slot, 0, recap);
        if (resultIndex !== undefined && resultIndex >= slot) resultIndex++;
      }
    }
    if (
      !retryError &&
      (turn.error || turn.status === "interrupted" || turn.status === "failed")
    ) {
      const message =
        turn.error?.message ||
        (turn.status === "interrupted" ? "Turn interrupted" : "Turn failed");
      const block = conversationBlock(turn.error);
      const owner = state.selectedId;
      resultIndex = entries.length;
      entries.push({
        key: `status/${turn.id}`,
        version: [message, block?.field, block?.detail, owner],
        build: () => {
          if (!block) return el("p", "turn-error", message);
          const box = el("div", "turn-error conversation-block");
          box.append(el("strong", "", "This conversation cannot be continued."),
            button("Review history and recover…", "secondary", () => {
              if (state.selectedId === owner) showConversationRecovery(turn.id, block);
            }));
          return box;
        },
      });
    }
  }
  const restoreSelection = selectedCommandOutput();
  reconcile($("messages"), entries);
  if (newHistoryMessages.size > 1) {
    // Preserve transcript order so viewport checks can stop at the first message below.
    for (const { key } of entries) {
      if (newHistoryMessages.delete(key)) newHistoryMessages.add(key);
    }
  }
  syncReadingMarkers(pinPrompt);
  restoreSelection?.();
  renderedResult =
    entries.length > newestTurnOffset
      ? $("messages").children[resultIndex ?? entries.length - 1]
      : null;
  reconcile(
    $("requests"),
    state.requests
      .filter((r) => r.params.threadId === state.selectedId)
      .map((r) => ({
        key: r.id,
        version: [r, availability],
        build: () => renderRequest(r),
      })),
  );
  if (firstPage && followingLatest && deferFirstAlignment) return true;
  finishHistoryScroll(anchor, oldHeight);
}
function finishHistoryScroll(anchor, oldHeight) {
  if (followingLatest) alignHistoryBottom();
  else if (!restoreHistoryReadingAnchor(anchor) && oldHeight !== undefined)
    scroller.scrollTop += scroller.scrollHeight - oldHeight;
  updateNewMessageNotice();
}
function hasDraft(id) {
  return (
    attachmentDrafts.has(id) || (drafts.has(id) && /\S/.test(readDraft(id)))
  );
}
let draftSessionIds, attachmentSessionIds;
function draftCandidateIds() {
  if (draftsWithAttachments)
    return new Set(attachmentSessionIds ?? attachmentDrafts.keys());
  return new Set(
    draftSessionIds ?? [...drafts.keys(), ...attachmentDrafts.keys()],
  );
}
function isCatalogDraft(id) {
  return sessionIdPattern.test(id) && id === id.toLowerCase() && hasDraft(id);
}
function catalogDraftIds() {
  if (draftsWithAttachments)
    return (attachmentSessionIds ??= [...attachmentDrafts.keys()].filter(
      isCatalogDraft,
    ));
  return (draftSessionIds ??= [...draftCandidateIds()].filter(isCatalogDraft));
}
function updateDraftCatalog(id, hadDraft, excerptChanged = false) {
  if (hadDraft !== hasDraft(id)) {
    sideChooserVersion = null;
    draftSessionIds = null;
    if (hadDraft) {
      emptyDrafts.delete(id);
      try { sessionStorage.removeItem(emptyDraftPrefix + id); } catch {}
    } else if (state?.thread?.id === id && !state.thread.ephemeral && state.thread.preview === "") {
      emptyDrafts.add(id);
      try { sessionStorage.setItem(emptyDraftPrefix + id, "1"); } catch {}
    }
    if (hadDraft && filter === "drafts")
      checkClearedDrafts =
        !draftsWithAttachments ||
        ![...drafts.keys(), ...attachmentDrafts.keys()].some(isCatalogDraft);
  } else if (!excerptChanged) return;
  catalogOptions = null;
  schedule();
}
function recordDraftEdit(id, present) {
  const moved = present ? draftEdits.get(id) !== editSequence : draftEdits.has(id);
  if (!moved && !draftOrderUnsaved) return false;
  if (moved) {
    draftEdits.delete(id);
    if (present) draftEdits.set(id, ++editSequence);
  }
  try {
    if (draftEdits.size)
      sessionStorage.setItem(
        draftOrderKey,
        JSON.stringify([...draftEdits.keys()]),
      );
    else sessionStorage.removeItem(draftOrderKey);
    draftOrderUnsaved = false;
  } catch {
    // Retry a failed order write on the next edit without evicting stored draft attachments.
    draftOrderUnsaved = true;
  }
  return moved;
}
function writeDraft(id, text, bindings, selection) {
  if (!id) return;
  if (text) {
    draftScope.claim();
    rememberReconnectOwner(id);
  }
  if (composerEdit && id === selected) clearComposerEdit();
  const hadDraft = hasDraft(id);
  const showExcerpt = filter === "drafts" || catalogMatch;
  const previous = readDraft(id);
  const plugins = draftPlugins(id, previous);
  saveDraftPlugins(id, text, bindings ?? editPluginBindings(previous, text, plugins, selection));
  const before = showExcerpt && draftExcerpt(previous);
  if (text) drafts.set(id, text);
  else drafts.delete(id);
  try {
    if (text) attachmentDrafts.saveValue(`${draftPrefix}${id}`, text);
    else sessionStorage.removeItem(`${draftPrefix}${id}`);
  } catch {
    // The in-memory draft remains available when tab storage is full or disabled.
  }
  const reordered = text !== previous && recordDraftEdit(id, hasDraft(id));
  const previewChanged = catalogPreview?.id === id && text !== previous;
  updateDraftCatalog(
    id,
    hadDraft,
    (filter === "drafts" && reordered) ||
      (showExcerpt && (previewChanged || !sameRowVersion(before, draftExcerpt(text)))),
  );
}
function readDraft(id) {
  if (!id) return "";
  const current = drafts.get(id);
  if (current != null) return current;
  try {
    const text = sessionStorage.getItem(`${draftPrefix}${id}`) ?? "";
    if (text) drafts.set(id, text);
    return text;
  } catch {
    return "";
  }
}
const commands = [
  [
    "side",
    "Open a side conversation, or ask a question beside the main thread",
  ],
  ["btw", "Ask in a side conversation (alias for /side)"],
  ["model", "Choose a model and reasoning effort"],
  ["persistent", "Toggle Persistent reasoning for this session"],
  ["skills", "Mention an enabled skill from this workspace"],
  ["mcp", "Inspect this session’s MCP servers and tools"],
  ["mention", "Mention a file from this workspace"],
  ["diff", "Show all file changes recorded in this session"],
  ["ps", "List this session’s running background commands"],
  ["terminal", "Open the terminal. Use /terminal session for this session’s existing shell, /terminal here for a fresh one in its directory, /terminal switch to search open terminals, /terminal read to read retained output, /terminal new, /terminal split, /terminal split new, /terminal swap, /terminal single, /terminal maximize, or /terminal latest."],
  ["new", "Start a session in this working directory"],
  ["cd", "Continue in another directory"],
  ["resume", "Open a saved session by name or ID"],
  ["history", "Recall a previous prompt into your draft (Ctrl+R)"],
  ["goal", "Create or manage this session’s goal"],
  ["fork", "Branch the current conversation"],
  ["rename", "Rename this session"],
  ["archive", "Archive this session"],
  ["review", "Review changes, a branch, a commit, or custom instructions"],
  ["plan", "Work in Plan mode or return to Default mode"],
  ["compact", "Summarize this conversation to free context"],
  ["agents", "Return to the session list"],
  ["copy", "Copy the latest visible reply"],
  ["export", "Copy or download this saved conversation as Markdown"],
  ["status", "Show session settings and token usage"],
  ["statusline", "Choose the built-in footer or a local MCP status line"],
  ["pwd", "Show the working directory and Git worktree"],
];
function statusLineActive() {
  return Boolean(state?.thread?.id && state.selectedId === state.thread.id &&
    state.connection === "connected" && !state.loadingThread && !state.thread.ephemeral &&
    !fileWindow && !diffWindow && client.canUseStatusLine);
}
let browserStatusLine, statusLineLoading, statusLineRetries = 0;
function loadStatusLine() {
  if (!statusLineLoading) {
    const module = statusLineRetries
      ? import(`/statusline.js?retry=${statusLineRetries}`)
      : import("./statusline.js");
    statusLineLoading = module.then(({ installStatusLine }) => {
      browserStatusLine = installStatusLine({
        client, getState: () => state, getContext: contextWindow, active: statusLineActive,
      });
      browserStatusLine.sync();
      return browserStatusLine;
    }).catch(error => {
      statusLineRetries++;
      statusLineLoading = null;
      throw error;
    });
  }
  return statusLineLoading;
}
async function openStatusLinePicker() {
  const current = client.sessionVisit(state.selectedId);
  const statusLine = await loadStatusLine();
  if (current()) statusLine.openPicker();
}
const commandUsageKey = "codex-web-command-usage";
const knownCommands = new Set(commands.map(([name]) => name));
const commandHistoryLimit = 50;
const primaryCommand = (name) => (name === "btw" ? "side" : name);
let commandUses = [];
try {
  const saved = JSON.parse(sessionStorage.getItem(commandUsageKey));
  if (Array.isArray(saved))
    commandUses = saved
      .slice(-commandHistoryLimit)
      .filter((name) => knownCommands.has(name))
      .map(primaryCommand);
} catch {
  // Command suggestions still work in tabs without storage.
}
function recordCommand(name) {
  commandUses.push(primaryCommand(name));
  if (commandUses.length > commandHistoryLimit) commandUses.shift();
  try {
    sessionStorage.setItem(commandUsageKey, JSON.stringify(commandUses));
  } catch {
    // Keep ranking in this tab when storage is unavailable.
  }
}

const otherSessionCommands = new Set([
  "agents",
  "cd",
  "new",
  "resume",
  "fork",
  "archive",
]);
const sideCommands = new Set([
  "mcp",
  "copy",
  "export",
  "diff",
  "goal",
  "history",
  "mention",
  "ps",
  "terminal",
  "pwd",
  "skills",
  "status",
  "statusline",
]);
const messageBox = $("message");
const undoComposerEdit = $("undo-recall");
let composerEdit;
let pluginEditSelection;

function readComposerSelection() {
  return {
    text: messageBox.value,
    start: messageBox.selectionStart,
    end: messageBox.selectionEnd,
    direction: messageBox.selectionDirection,
    plugins: draftPlugins(selected, messageBox.value),
  };
}
function restorePrompt(id, text, opening, plugins = []) {
  if (!recallWritable(id)) return;
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized !== text) {
    const pos = i => text.slice(0,i).replace(/\r\n?/g, "\n").length;
    plugins = plugins.map(b => b.start === null
      ? { ...b, candidates:b.candidates.map(r=>({start:pos(r.start),end:pos(r.end)})) }
      : { ...b,start:pos(b.start),end:pos(b.end) });
    text = normalized;
  }
  const before =
    opening.text === messageBox.value ? opening : readComposerSelection();
  if (text === before.text && JSON.stringify(plugins) === JSON.stringify(before.plugins)) {
    messageBox.focus({ preventScroll: true });
    messageBox.setSelectionRange(text.length, text.length);
    return;
  }
  const visit = client.sessionVisit(id, { allowOffline: true });
  applyComposerEdit({ available: () => visit() && recallWritable(id), before, text, plugins, action: "recall" }, false);
}
function recallWritable(id) {
  const available = client.historyAvailability(id);
  return (
    (available === "online" || available === "offline") &&
    state.thread?.canAcceptDirectInput !== false &&
    !messageBox.disabled &&
    !messageBox.readOnly &&
    !sending.has(id)
  );
}
function clearComposerEdit() {
  composerEdit = null;
  recheckRestart();
  undoComposerEdit.hidden = true;
}
function applyComposerEdit(edit, undo) {
  const { before, text } = edit;
  messageBox.value = undo ? before.text : text;
  messageBox.focus({ preventScroll: true });
  if (undo)
    messageBox.setSelectionRange(before.start, before.end, before.direction);
  else messageBox.setSelectionRange(text.length, text.length);
  writeDraft(selected, messageBox.value, undo ? before.plugins : edit.plugins);
  messageBox.dispatchEvent(new Event("input"));
  rememberComposerEdit(edit, undo);
}
function rememberComposerEdit(edit, undo) {
  composerEdit = { ...edit, undone: undo };
  undoComposerEdit.textContent = (undo ? "Redo " : "Undo ") + edit.action;
  undoComposerEdit.hidden = false;
}
function stepComposerEdit(undo) {
  if (!composerEdit || composerEdit.undone === undo) return false;
  if (
    !composerEdit.available() ||
    messageBox.value !== (undo ? composerEdit.text : composerEdit.before.text)
  ) {
    clearComposerEdit();
    return false;
  }
  applyComposerEdit(composerEdit, undo);
  return true;
}
activateOnEnterRelease(undoComposerEdit, () => stepComposerEdit(!composerEdit?.undone), () => composerEdit);
messageBox.addEventListener("beforeinput", (event) => {
  pluginEditSelection = draftPlugins(selected, messageBox.value).length ? {
    id: selected, text: messageBox.value, start: messageBox.selectionStart, end: messageBox.selectionEnd,
  } : null;

  // Replacing text can briefly shrink the composer before its final size is measured.
  if (
    followingLatest &&
    (event.inputType !== "insertText" ||
      messageBox.selectionStart !== messageBox.selectionEnd)
  )
    messageBox.addEventListener("input", alignHistoryBottom, { once: true });
  if (!event.cancelable || event.defaultPrevented || isCompositionKey(event))
    return;
  const undo = event.inputType === "historyUndo";
  if (
    composerEdit &&
    (undo || event.inputType === "historyRedo") &&
    stepComposerHistory(event.target, undo)
  )
    event.preventDefault();
});
let pickerKey = "",
  dismissedPicker = "",
  manualCommands = false;
let pickerOptions = [],
  pickerIndex = 0,
  pickerContext = null,
  fileSearchTimer;

const goalArguments = [
  { label: "pause", action: "pause", detail: "Pause the current goal" },
  { label: "resume", action: "resume", detail: "Resume the current goal" },
  {
    label: "resume",
    action: "resumeWithBudget",
    detail: "Review the budget before resuming",
  },
  {
    label: "budget",
    action: "editBudget",
    detail: "Edit the goal’s token budget",
  },
  {
    label: "edit",
    action: "editObjective",
    detail: "Edit the current objective",
  },
  { label: "clear", action: "delete", detail: "Review goal deletion" },
];

function completionAtCaret() {
  if (
    messageBox.readOnly ||
    !state?.thread ||
    state.loadingThread ||
    state.connection !== "connected" ||
    (state.thread.canAcceptDirectInput === false && !client.queueDuringDrain)
  )
    return null;
  const start = messageBox.selectionStart,
    end = messageBox.selectionEnd;
  if (manualCommands)
    return { kind: "command", query: "", start, end, manual: true };
  if (document.activeElement !== messageBox || start !== end) return null;
  const left = messageBox.value.slice(0, start),
    right = messageBox.value.slice(end);
  const slash = /^\/([\w-]*)$/.exec(left);
  if (slash)
    return {
      kind: "command",
      query: slash[1],
      start: 0,
      end: end + right.match(/^[\w-]*/)[0].length,
    };
  const argument = /^\/goal[ \t]+([a-z]*)$/i.exec(left);
  if (argument) {
    const scope = client.goalScope();
    if (!scope) return null;
    const query = argument[1].toLowerCase();
    const afterCaret = right.match(/^\S*/)[0];
    const choices = goalArguments.filter(
      ({ label, action }) =>
        scope.actions.includes(action) && label.startsWith(query),
    );
    if (choices.length)
      return {
        kind: "goal",
        query,
        start: start - query.length,
        end: end + afterCaret.length,
        token: argument[1] + afterCaret,
        choices,
        scope,
      };
    return null;
  }
  const skill = /\$([\w:-]*)$/.exec(left);
  if (skill)
    return {
      kind: "skill",
      query: skill[1],
      start: start - skill[0].length,
      end: end + right.match(/^[\w:-]*/)[0].length,
    };
  const file = /(?:^|[\s(])@([^\s@,;()]*)$/.exec(left);
  if (file)
    return {
      kind: "file",
      query: file[1],
      start: start - file[1].length - 1,
      end: end + right.match(/^[^\s@,;()]*/)[0].length,
    };
  return null;
}
function hidePicker() {
  clearTimeout(fileSearchTimer);
  $("composer-picker").hidden = true;
  pickerOptions = [];
  messageBox.removeAttribute("aria-activedescendant");
  $("command-trigger").setAttribute("aria-expanded", "false");
  $("skill-trigger").setAttribute("aria-expanded", "false");
  $("file-trigger").setAttribute("aria-expanded", "false");
}
function dismissPicker() {
  dismissedPicker = pickerKey;
  manualCommands = false;
  hidePicker();
}
function markOption(index, scroll) {
  const list = $("composer-options");
  list.children[pickerIndex]?.setAttribute("aria-selected", "false");
  pickerIndex = index;
  const active = list.children[index];
  if (!active) {
    messageBox.removeAttribute("aria-activedescendant");
    return;
  }
  active.setAttribute("aria-selected", "true");
  messageBox.setAttribute("aria-activedescendant", active.id);
  if (scroll) active.scrollIntoView({ block: "nearest" });
}
function showOptions(options, empty) {
  pickerOptions = options;
  const list = $("composer-options");
  list.replaceChildren(
    ...options.map((option, i) => {
      const row = el("div");
      row.id = `composer-choice-${i}`;
      row.dataset.index = i;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.append(
        el("strong", "", option.label),
        el("small", "", option.detail),
      );
      return row;
    }),
  );
  $("picker-empty").textContent = empty;
  $("picker-empty").hidden = options.length > 0;
  markOption(0, false);
}
function updatePicker() {
  const context = completionAtCaret();
  const goalControlsAvailable =
    context?.kind === "command" && Boolean(client.goalScope());
  const key = context
    ? JSON.stringify([
        selected,
        state.thread.cwd,
        state.skillsRevision,
        Boolean(state.activeTurnId),
        ...(context.kind === "command"
          ? [
              goalControlsAvailable,
              state.catalogAccount,
              state.thread.modelProvider,
              state.thread.model,
              state.thread.reasoningEffort,
              state.thread.collaborationMode?.mode,
            ]
          : []),
        context,
      ])
    : "";
  if (
    key === pickerKey &&
    (context?.kind !== "goal" || pickerContext.scope.valid())
  )
    return;
  clearTimeout(fileSearchTimer);
  pickerKey = key;
  pickerContext = context;
  if (!context || key === dismissedPicker) {
    hidePicker();
    return;
  }
  dismissedPicker = "";
  const command = context.kind === "command";
  $("composer-picker").hidden = false;
  $("command-trigger").setAttribute(
    "aria-expanded",
    String(command || context.kind === "goal"),
  );
  $("skill-trigger").setAttribute(
    "aria-expanded",
    String(context.kind === "skill"),
  );
  $("file-trigger").setAttribute(
    "aria-expanded",
    String(context.kind === "file"),
  );
  $("picker-title").textContent = {
    command: "Commands",
    goal: "Goal actions",
    skill: "Workspace skills",
    file: "Workspace files",
  }[context.kind];
  $("picker-hint").textContent =
    command || context.kind === "goal"
      ? "↑↓ choose · Tab to complete"
      : "↑↓ choose · Enter to insert";
  if (context.kind === "goal") {
    showOptions(context.choices, "");
    return;
  }
  if (context.kind === "file") {
    if (!context.query) {
      showOptions([], "Type a file name");
      return;
    }
    showOptions([], "Searching files…");
    fileSearchTimer = setTimeout(async () => {
      try {
        const files = await client.searchFiles(context.query);
        if (pickerKey !== key || $("composer-picker").hidden) return;
        showOptions(
          files.map((file) => ({
            label: file.path,
            detail: file.match_type === "directory" ? "Directory" : "File",
            insert:
              /\s/.test(file.path) && !file.path.includes('"')
                ? `"${file.path}"`
                : file.path,
          })),
          "No matching files",
        );
      } catch (error) {
        if (pickerKey === key && !$("composer-picker").hidden)
          showOptions([], error.message);
      }
    }, 140);
    return;
  }
  const query = context.query.toLowerCase();
  function matching(options) {
    return options
      .filter(
        (option) =>
          option.name.toLowerCase().includes(query) ||
          option.detail.toLowerCase().includes(query),
      )
      .sort(
        (a, b) =>
          Number(b.name.toLowerCase().startsWith(query)) -
          Number(a.name.toLowerCase().startsWith(query)),
      );
  }
  if (command) {
    const options = commands
      .filter(([name]) => !sessionWindow || !otherSessionCommands.has(name))
      .filter(([name]) => name !== "cd" || directoryActionAvailable(state.selectedId))
      .filter(([name]) => name !== "export" || canExportConversation())
      .filter(([name]) => name !== "mcp" || canShowMcpTools())
      .filter(
        ([name]) =>
          (!sideSelected() || sideCommands.has(name)) &&
          (name !== "btw" || (Boolean(query) && name.startsWith(query))),
      )
      .filter(
        ([name]) =>
          !state.activeTurnId ||
          !["compact", "new", "fork", "review", "plan"].includes(name),
      )
      .map(([name, detail]) => ({ name, label: `/${name}`, detail }));
    const counts = new Map();
    for (const name of commandUses)
      counts.set(name, (counts.get(name) ?? 0) + 1);
    const uses = (option) => counts.get(primaryCommand(option.name)) ?? 0;
    // Stable sorts keep usage within the existing prefix and description match tiers.
    options.sort((a, b) => uses(b) - uses(a));
    function rankedCommands(persistent) {
      const goalDetail =
        state.thread.reasoningEffort === "persistent"
          ? "Keep Persistent reasoning enabled for this session"
          : "Enable Persistent reasoning for this session";
      const available = options
        .filter((option) => option.name !== "persistent" || persistent)
        .filter(
          (option) =>
            option.name !== "goal" || goalControlsAvailable || persistent,
        )
        .map((option) => {
          if (!persistent || !["goal", "persistent"].includes(option.name))
            return option;
          return {
            ...option,
            persistentCommand: true,
            detail: option.name === "goal" ? goalDetail : option.detail,
          };
        });
      const ranked = matching(available);
      const exact = ranked.findIndex((option) => option.name === query);
      if (exact > 0) ranked.unshift(...ranked.splice(exact, 1));
      return ranked;
    }
    const selectable = canSelectPersistent();
    const active = selectable && state.thread.reasoningEffort === "persistent";
    showOptions(rankedCommands(active), "No matching commands");
    if (active || !selectable) return;
    const eligible = rankedCommands(true);
    if (!eligible.some((option) => option.persistentCommand)) return;
    persistentAvailable()
      .then((available) => {
        if (
          !available ||
          pickerContext !== context ||
          $("composer-picker").hidden
        )
          return;
        const selectedName = pickerOptions[pickerIndex]?.name;
        showOptions(eligible, "No matching commands");
        const selectedIndex = eligible.findIndex(
          (option) => option.name === selectedName,
        );
        if (selectedIndex >= 0) markOption(selectedIndex, false);
      })
      .catch(() => {});
    return;
  }
  showOptions([], "Loading skills…");
  client
    .listSkills()
    .then((catalog) => {
      if (pickerKey !== key || $("composer-picker").hidden) return;
      const counts = new Map();
      for (const skill of catalog)
        counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
      showOptions(
        matching(
          catalog.map((skill) => {
            const duplicate = counts.get(skill.name) > 1;
            const detail =
              skill.interface?.shortDescription ||
              skill.shortDescription ||
              skill.description ||
              "";
            return {
              name: skill.name,
              label: `$${skill.name}`,
              detail: duplicate ? `${detail} · ${skill.path}` : detail,
              insert: duplicate
                ? `[$${skill.name}](skill://${skill.path})`
                : `$${skill.name}`,
            };
          }),
        ),
        "No matching skills",
      );
    })
    .catch((error) => {
      if (pickerKey === key) showOptions([], error.message);
    });
}
function replaceRange(text, start, end, caret = start + text.length) {
  messageBox.setRangeText(text, start, end, "end");
  if (messageBox.selectionEnd !== caret)
    messageBox.setSelectionRange(caret, caret);
  messageBox.focus({ preventScroll: true });
  messageBox.dispatchEvent(new Event("input"));
}
function beginMention(kind, replaceCommand = false) {
  manualCommands = false;
  dismissedPicker = "";
  pickerKey = "";
  if (!replaceCommand) {
    messageBox.focus({ preventScroll: true });
    if (completionAtCaret()?.kind === kind) {
      updatePicker();
      return;
    }
  }
  const start = replaceCommand ? 0 : messageBox.selectionStart;
  const end = replaceCommand
    ? messageBox.value.length
    : messageBox.selectionEnd;
  const pad = start && !/\s/.test(messageBox.value[start - 1]) ? " " : "";
  const marker = pad + (kind === "file" ? "@" : "$");
  // Separate an inserted file token from existing text that would otherwise be completed over.
  const suffix =
    kind === "file" && /^[^\s@,;()]/.test(messageBox.value.slice(end))
      ? " "
      : "";
  replaceRange(marker + suffix, start, end, start + marker.length);
}
async function chooseOption(completeOnly) {
  const option = pickerOptions[pickerIndex],
    context = pickerContext;
  if (!option || !context) return;
  if (context.kind === "goal") {
    const current = completionAtCaret();
    if (
      !context.scope.valid() ||
      current?.kind !== "goal" ||
      current.start !== context.start ||
      current.end !== context.end ||
      current.query !== context.query ||
      current.token !== context.token ||
      !current.choices.includes(option)
    ) {
      updatePicker();
      return;
    }
    replaceRange(option.label, context.start, context.end);
    dismissPicker();
    return;
  }
  const tail = messageBox.value.slice(context.end);
  let persistentCommand = option.persistentCommand;
  if (
    context.kind === "command" &&
    option.name === "goal" &&
    !persistentCommand &&
    !completeOnly &&
    !context.manual &&
    tail.trim() &&
    canSelectPersistent()
  ) {
    const draft = messageBox.value;
    try {
      persistentCommand = await persistentAvailable();
    } catch (error) {
      if (pickerContext === context) showError(error);
      return;
    }
    if (
      pickerContext !== context ||
      $("composer-picker").hidden ||
      messageBox.value !== draft ||
      pickerOptions[pickerIndex]?.name !== option.name
    )
      return;
  }
  dismissPicker();
  if (context.kind !== "command" || (completeOnly && !context.manual)) {
    const insert = option.insert || option.label;
    const existingSpace = tail.startsWith(" ");
    const separator =
      existingSpace || !tail || !/^[\s,.;!?)]/.test(tail) ? " " : "";
    replaceRange(
      insert + separator,
      context.start,
      context.end + Number(existingSpace),
    );
  } else if (
    (persistentCommand || (context.manual && option.name === "goal")) &&
    (context.manual || tail.trim())
  ) {
    const id = state.selectedId;
    if (sending.has(id)) return;
    if (!context.manual) {
      const prefix =
        !tail.startsWith(" ") && tail.trimStart().startsWith("/") ? " " : "";
      replaceRange(prefix, context.start, context.end);
      dismissPicker();
    }
    sending.set(id, "command");
    composerState();
    runSlashCommand(option.name, "", true)
      .catch(showError)
      .finally(() => {
        sending.delete(id);
        recheckRestart();
        composerState();
      });
  } else if (context.manual) {
    runSlashCommand(option.name, "", true).catch(showError);
  } else {
    replaceRange(option.label, context.start, context.end);
    $("composer").requestSubmit($("send"));
  }
}
$("composer-options").onmousedown = (event) => event.preventDefault();
$("composer-options").onclick = (event) => {
  const option = event.target.closest('[role="option"]');
  if (!option) return;
  markOption(Number(option.dataset.index), false);
  chooseOption(false);
};
$("command-trigger").onclick = () => {
  if (!$("composer-picker").hidden && pickerContext?.kind === "command") {
    dismissPicker();
    return;
  }
  messageBox.focus({ preventScroll: true });
  manualCommands = true;
  pickerKey = dismissedPicker = "";
  updatePicker();
};
$("skill-trigger").onclick = () => beginMention("skill");
$("file-trigger").onclick = () => beginMention("file");
$("model-trigger").onclick = (event) =>
  busy(event.currentTarget, () => runCommand("model", "", true));
messageBox.addEventListener("click", updatePicker);
messageBox.addEventListener("select", updatePicker);
messageBox.addEventListener("keyup", (event) => {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
    updatePicker();
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#composer")) dismissPicker();
});
$("composer").addEventListener("focusout", (event) => {
  if (event.relatedTarget && !$("composer").contains(event.relatedTarget))
    dismissPicker();
});

function factRows(facts) {
  const rows = new DocumentFragment();
  for (const [label, value] of facts)
    if (value != null && value !== "")
      rows.append(
        el("dt", "", label),
        el("dd", "", typeof value === "object" ? JSON.stringify(value) : value),
      );
  return rows;
}
function showFacts(title, facts) {
  const body = el("dl", "command-facts");
  body.append(factRows(facts));
  const close = button("Close", "secondary", () => $("dialog").close());
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    $("dialog").close();
  };
  dialog(title, body, [close]);
  return body;
}
const compactTokens = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumSignificantDigits: 3,
});
const exactTokens = new Intl.NumberFormat();
const quotaResetFields = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
};
const quotaFields = [
  { key: "usage5h", node: $("usage-5h"), name: "5-hour limit", minutes: 300 },
  {
    key: "usageWeekly",
    node: $("usage-weekly"),
    name: "Weekly limit",
    minutes: 10080,
  },
];
const headerFields = [
  ...quotaFields,
  { key: "usageSpend", name: "Account spend", node: $("usage-spend") },
  { key: "resources", name: "Host resources", node: $("host-resources") },
  {
    key: "activity",
    name: "Session activity",
    node: $("session-activity"),
    desktopOnly: true,
  },
  { key: "connection", name: "Connection", node: $("connection") },
  { key: "status", name: "Session status", node: $("thread-status") },
  { key: "directory", name: "Working directory and worktree", node: $("session-location") },
  { key: "model", name: "Model", node: $("session-model") },
  { key: "effort", name: "Reasoning effort", node: $("session-effort") },
  {
    key: "context",
    name: "Context window",
    node: $("session-context").parentElement,
  },
  {
    key: "permissions",
    name: "Permissions",
    node: $("permission-field"),
  },
];
const resourceMonitor = installResourceMonitor($("host-resources"), (body) => {
  if (document.querySelector("dialog[open]")) return;
  const close = button("Close", "secondary", () => $("dialog").close());
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    $("dialog").close();
  };
  dialog("Host resources", body, [close], state.catalogAccount);
  close.focus();
}, () => client.syncHostResourcePolling());
let lastHeaderProfile,
  lastHeaderRates,
  lastHeaderDevice,
  visibleQuotas = [],
  visibleSpendFacts = [];
function hostResourcesVisible() {
  if (lastHeaderProfile?.resources && (state?.preferences || state?.preferencesError)) return true;
  return $("dialog").open && Boolean(
    $("resource-overview")?.matches(":not([hidden])") || $("header-preferences")?.matches("[open]:not([hidden])")
  );
}
function quotaResetTime(seconds) {
  if (seconds == null) return null;
  const resets = new Date(seconds * 1000);
  if (Number.isNaN(resets.getTime())) return null;
  const year = new Date(Date.now()).getFullYear();
  return resets.toLocaleString(undefined, {
    ...quotaResetFields,
    ...(resets.getFullYear() !== year && { year: "numeric" }),
  });
}
function monthlySpendUsed(bucket) {
  const spend = bucket?.individualLimit;
  return spend?.unit === "usd" && /[1-9]/u.test(spend.limit) &&
    spend.resetsAt * 1000 > Date.now() && Number.isInteger(spend.remainingPercent)
    ? 100 - spend.remainingPercent : null;
}
function spendPercent(used) {
  return used === 100 ? ">99%" : `${used}%`;
}
function spendFacts(bucket) {
  const spend = bucket?.individualLimit;
  if (!spend) return [];
  const amount = (value) => spend.unit === "usd" ? `USD ${value}` : `${value} credits`;
  const cap = spend.limit === "unlimited" ? "Unlimited"
    : amount(spend.limit) + (bucket.spendControlReached ? " · Cap reached" : "");
  const used = monthlySpendUsed(bucket);
  return [
    ["Account spend", amount(spend.used)],
    ["Spend cap", cap],
    ...(used !== null && !bucket.spendControlReached
      ? [["Monthly limit used", spendPercent(used)]] : []),
    ["Spend resets", quotaResetTime(spend.resetsAt)],
  ];
}
let announcedSpend;
function renderSpendWarning(bucket, showSpend) {
  const used = monthlySpendUsed(bucket);
  const threshold = !bucket?.spendControlReached && used >= 70 ? (used >= 85 ? 85 : 70) : 0;
  const label = $("usage-spend");
  const live = $("spend-announcement");
  const percent = threshold ? spendPercent(used) : null;
  label.textContent = threshold ? `Spend ${percent}` : "Spend";
  label.classList.toggle("spend-warning", Boolean(threshold));
  if (!showSpend || !threshold) {
    if (live.textContent) live.textContent = "";
    return null;
  }
  const { limit, resetsAt } = bucket.individualLimit;
  const account = state.catalogAccount, provider = state.thread?.modelProvider;
  if (!announcedSpend || announcedSpend.account !== account || announcedSpend.provider !== provider ||
      announcedSpend.id !== bucket.limitId || announcedSpend.limit !== limit ||
      announcedSpend.resetsAt !== resetsAt || announcedSpend.threshold < threshold) {
    announcedSpend = { account, provider, id: bucket.limitId, limit, resetsAt, threshold };
    live.textContent = `Monthly spend is at ${percent} of the limit.`;
  }
  return `Monthly spend ${percent} of limit`;
}
function accountQuotas(rates) {
  const windows = [rates?.primary, rates?.secondary];
  return quotaFields.flatMap(({ key, name, minutes }) => {
    // The native status line recognizes durations within five percent of the named window.
    const value = windows.find(
      (w) => w && Math.abs(w.windowDurationMins - minutes) <= minutes * 0.05,
    );
    if (!value) return [];
    return [
      {
        key,
        name,
        remaining: `${Math.round(100 - value.usedPercent)}%`,
        reset: quotaResetTime(value.resetsAt),
      },
    ];
  });
}
function renderDetailsPermission(showPermissions) {
  const fullAccess = Boolean(
    showPermissions &&
      sessionDetailsCollapsed() &&
      state?.connection === "connected" &&
      !state.loadingThread &&
      !state.sessionUnavailable &&
      state.thread?.id === state.selectedId &&
      currentPermission().id === ":danger-full-access",
  );
  if (detailsToggle.classList.contains("full-access") === fullAccess) return;
  detailsToggle.classList.toggle("full-access", fullAccess);
  detailsToggle
    .querySelector("use")
    .setAttribute("href", fullAccess ? "#lock-open" : "#chevron");
  detailsToggle.title = fullAccess
    ? "Session details · Full Access"
    : "Session details";
  detailsToggle.ariaDescription = fullAccess ? "Full Access is enabled." : null;
}
function renderHeader(preferences) {
  const phone = phoneHeader.matches || duoLayout.active;
  const profile =
    preferences?.[phone ? "mobileHeader" : "desktopHeader"] ?? DEFAULT_HEADER;
  renderDetailsPermission(profile.permissions);
  const rates = state?.connection === "connected" ? state.rateLimits : null;
  const resources =
    state?.connection === "connected" ? state.hostResources : null;
  resourceMonitor.update(
    resources,
    profile.resources !== false,
    preferences?.resourceMounts,
  );
  if (
    profile === lastHeaderProfile &&
    rates === lastHeaderRates &&
    phone === lastHeaderDevice
  )
    return;
  lastHeaderProfile = profile;
  lastHeaderRates = rates;
  lastHeaderDevice = phone;
  for (const { key, node, minutes } of headerFields)
    if (!minutes && key !== "resources" && key !== "usageSpend") node.hidden = !profile[key];
  $("session-runtime").hidden = !(
    profile.model ||
    profile.effort ||
    profile.context
  );
  $("permission-status").classList.toggle(
    "header-item-off",
    !profile.permissions,
  );

  visibleQuotas = accountQuotas(rates).filter(({ key }) => profile[key]);
  visibleSpendFacts = profile.usageSpend ? spendFacts(rates) : [];
  for (const { key, node } of quotaFields) {
    const quota = visibleQuotas.find((q) => q.key === key);
    node.hidden = !quota;
    if (quota) node.querySelector("strong").textContent = quota.remaining;
  }
  const button = $("account-usage");
  button.querySelector(".usage-left").hidden = !visibleQuotas.length;
  $("usage-spend").hidden = !visibleSpendFacts.length;
  button.hidden = !visibleQuotas.length && !visibleSpendFacts.length;
  const labels = visibleQuotas.map((q) => `${q.name} ${q.remaining} left`);
  const warning = renderSpendWarning(rates, visibleSpendFacts.length > 0);
  if (visibleSpendFacts.length) labels.push(warning ?? "Account spend");
  const summary = labels.join(", ");
  button.setAttribute(
    "aria-label",
    ["Codex usage", summary].filter(Boolean).join(", "),
  );
  button.title = summary;
}
function usageFacts() {
  return visibleQuotas.flatMap(({ name, remaining, reset }) => [
    [name, `${remaining} remaining`],
    ["Resets", reset],
  ]).concat(visibleSpendFacts);
}
$("account-usage").onclick = () => {
  if ($("account-usage").hidden) return;
  const body = showFacts("Codex usage", usageFacts());
  let previous = visibleQuotas;
  refreshDialog = () => {
    if ($("account-usage").hidden) return $("dialog").close();
    if (previous !== visibleQuotas) {
      body.replaceChildren(factRows(usageFacts()));
      previous = visibleQuotas;
    }
  };
};
function contextWindow(usage) {
  // Match TokenUsage::percent_of_context_window_remaining in codex-protocol.
  const baseline = 12000;
  const last = usage?.last?.totalTokens;
  const used = Number.isSafeInteger(last) && last >= 0 ? last : null;
  const capacity = usage?.modelContextWindow;
  const size = Number.isSafeInteger(capacity) && capacity > 0 ? capacity : null;
  let percent = null;
  if (used !== null && size !== null) {
    percent =
      size <= baseline
        ? 0
        : Math.round(
            (100 * Math.max(0, size - Math.max(used, baseline))) /
              (size - baseline),
          );
  }
  const label =
    percent !== null
      ? `${percent}% left`
      : used !== null
        ? `${compactTokens.format(used)} used`
        : size !== null
          ? `${compactTokens.format(size)} window`
          : "unavailable";
  return { used, size, percent, label };
}
let lastRuntime;
function renderRuntime(thread) {
  const model = thread?.model || null;
  const effort = thread?.reasoningEffort || null;
  const usage = state.tokenUsage;
  const button = $("session-runtime");
  const disabled = !state.thread;
  if (
    lastRuntime &&
    lastRuntime.id === state.selectedId &&
    lastRuntime.model === model &&
    lastRuntime.effort === effort &&
    lastRuntime.usage === usage &&
    lastRuntime.profile === lastHeaderProfile &&
    lastRuntime.disabled === disabled
  )
    return;
  lastRuntime = {
    id: state.selectedId,
    model,
    effort,
    usage,
    disabled,
    profile: lastHeaderProfile,
  };
  const { used, size, percent, label } = contextWindow(usage);
  button.disabled = disabled;
  $("session-model").textContent = model || "Model unavailable";
  $("session-effort").textContent = effort
    ? `${effort} effort`
    : model
      ? "Default effort"
      : "Effort unavailable";
  $("session-context").textContent = `Context ${label}`;
  const counts = $("context-counts");
  counts.hidden = percent === null;
  counts.textContent =
    percent === null
      ? ""
      : `${compactTokens.format(used)} / ${compactTokens.format(size)}`;
  const meter = $("context-meter");
  meter.hidden = percent === null;
  if (percent !== null) meter.value = percent;
  // Counts are abbreviated in the strip and spelled out in the accessible name and /status.
  button.setAttribute(
    "aria-label",
    [
      "Session status",
      lastHeaderProfile.model &&
        (model ? `Model ${model}` : "Model unavailable"),
      lastHeaderProfile.effort &&
        (effort
          ? `Reasoning effort ${effort}`
          : $("session-effort").textContent),
      lastHeaderProfile.context && `Context ${label}`,
      lastHeaderProfile.context &&
        used !== null &&
        `${exactTokens.format(used)} tokens in context`,
      lastHeaderProfile.context &&
        size !== null &&
        `${exactTokens.format(size)} token window`,
    ]
      .filter(Boolean)
      .join(", "),
  );
}

const permissions = $("session-permissions");
const emptyPermissionChoices = [];
let permissionView;
function currentPermission() {
  return state?.thread
    ? client.permissionMode(state.thread)
    : { id: null, label: "Unknown" };
}
function canChangePermissions(id) {
  return Boolean(
    !sideSelected() &&
    id &&
    id === state?.selectedId &&
    state.thread?.id === id &&
    state.connection === "connected" &&
    !state.loadingThread &&
    !state.sessionUnavailable &&
    state.thread.canAcceptDirectInput !== false,
  );
}
async function loadPermissionChoices(view) {
  view.loading = true;
  view.error = "";
  schedule();
  try {
    view.choices = await client.listPermissionModes();
  } catch (error) {
    view.choices = null;
    view.error = error.message || "Could not load permission choices.";
  } finally {
    view.loading = false;
    if (view === permissionView) schedule();
  }
}
function renderPermissions() {
  const id = state.selectedId;
  const current = currentPermission();
  const writable = canChangePermissions(id);
  // Re-read policy choices after a reconnect or a change of model or workspace.
  const model = state.thread?.model,
    cwd = state.thread?.cwd;
  if (
    permissionView?.id !== id ||
    permissionView.model !== model ||
    permissionView.cwd !== cwd ||
    permissionView.writable !== writable
  ) {
    permissionView = { id, model, cwd, writable };
    if (writable) void loadPermissionChoices(permissionView);
  }
  const active = permissionView;
  const options = active.choices ?? emptyPermissionChoices;
  if (
    active.rendered !== options ||
    active.currentId !== current.id ||
    active.currentLabel !== current.label
  ) {
    const nodes = options.map((choice) => {
      const option = new Option(choice.label, choice.id);
      option.disabled = Boolean(choice.disabledReason);
      option.title = choice.disabledReason || choice.description || "";
      return option;
    });
    if (!options.some((choice) => choice.id === current.id))
      nodes.unshift(new Option(current.label, current.id ?? ""));
    permissions.replaceChildren(...nodes);
    permissions.classList.toggle(
      "full-access",
      current.id === ":danger-full-access",
    );
    Object.assign(active, {
      rendered: options,
      currentId: current.id,
      currentLabel: current.label,
    });
  }
  permissions.value = current.id ?? "";
  permissions.disabled =
    !writable ||
    !active.choices ||
    active.loading ||
    active.saving ||
    !options.some(
      (choice) => !choice.disabledReason && choice.id !== current.id,
    );
  const reason = !id
    ? "Open a session to change permissions."
    : state.thread?.canAcceptDirectInput === false
      ? "This session is read-only."
      : !writable
        ? "Wait for the session to connect."
        : options.find((choice) => choice.id === current.id)?.description || "";
  permissions.title = reason ? `${current.label} · ${reason}` : current.label;
  const status = $("permission-status");
  const text =
    active.error ||
    (active.saving
      ? "Updating session permissions…"
      : active.loading
        ? "Loading permission choices…"
        : "");
  if (status.textContent !== text) status.textContent = text;
  status.hidden = !text;
  status.toggleAttribute("data-error", Boolean(active.error));
  $("retry-permissions").hidden =
    !active.error || Boolean(active.choices) || !writable;
}

async function applyPermission(view, choice) {
  if (
    view !== permissionView ||
    view.saving ||
    !canChangePermissions(view.id) ||
    choice.disabledReason
  )
    return;
  view.saving = true;
  view.error = "";
  renderPermissions();
  try {
    await client.setPermissionMode(choice.id, view.id);
    if (view === permissionView && canChangePermissions(view.id)) {
      const applied = currentPermission();
      rowFeedback(
        applied.id === choice.id
          ? `Permissions updated to ${applied.label}`
          : "Permission change accepted.",
      );
    }
  } catch (error) {
    if (view === permissionView)
      view.error = error.message || "Could not update session permissions.";
  } finally {
    view.saving = false;
    if (view === permissionView) schedule();
  }
}

permissions.onchange = () => {
  const view = permissionView;
  const current = currentPermission();
  const choice = view?.choices?.find(
    (option) => option.id === permissions.value,
  );
  permissions.value = current.id ?? "";
  if (
    !choice ||
    choice.disabledReason ||
    choice.id === current.id ||
    !canChangePermissions(view.id)
  )
    return;
  if (!choice.requiresConfirmation) {
    void applyPermission(view, choice);
    return;
  }
  const node = $("dialog");
  const cancel = button("Cancel", "secondary", () => node.close());
  const confirm = button("Enable full access", "secondary danger", () => {
    node.close();
    if (
      currentPermission().id === current.id &&
      currentPermission().label === current.label
    )
      void applyPermission(view, choice);
  });
  const message = el(
    "p",
    "",
    "Full access allows Codex to edit files outside this workspace and run commands with network access without asking for approval.",
  );
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  dialog("Enable full access?", message, [cancel, confirm]);
  cancel.focus();
  refreshDialog = () => {
    const latest = currentPermission();
    if (
      permissionView !== view ||
      !canChangePermissions(view.id) ||
      latest.id !== current.id ||
      latest.label !== current.label
    )
      node.close();
  };
};
$("retry-permissions").onclick = () => {
  if (canChangePermissions(permissionView?.id) && !permissionView.loading)
    void loadPermissionChoices(permissionView);
};

function statusQuotaFacts() {
  if (state.connection !== "connected") return [];
  const buckets = state.accountRateLimits;
  const labels = new Map();
  const used = new Set();
  const duplicates = new Set();
  for (const { limitId, limitName } of buckets) {
    if (limitId === "codex") continue;
    const name = limitName?.trim() || limitId;
    labels.set(limitId, name);
    if (used.has(name)) duplicates.add(name);
    used.add(name);
  }
  // Reserve literal display names before qualifying duplicates with their IDs.
  for (const [id, name] of labels) {
    if (name === id || !duplicates.has(name)) continue;
    let label = name;
    do {
      label += ` (${id})`;
    } while (used.has(label));
    used.add(label);
    labels.set(id, label);
  }
  return buckets.flatMap((bucket) => [
    ...accountQuotas(bucket).map((window) => [
      bucket.limitId === "codex"
        ? `Account ${window.name.toLowerCase()}`
        : `${labels.get(bucket.limitId)} · ${window.name}`,
      `${window.remaining} remaining${window.reset ? ` · Resets ${window.reset}` : ""}`,
      JSON.stringify([bucket.limitId, window.key]),
    ]),
    ...spendFacts(bucket).map(([name, value]) => [
      labels.has(bucket.limitId) ? `${labels.get(bucket.limitId)} · ${name}` : name,
      value,
      JSON.stringify([bucket.limitId, name]),
    ]),
  ]);
}

function workspaceRootFacts(thread) {
  if (client.historyAvailability(thread.id) !== "online") return [];
  // Older snapshots can expose the thread roots without an environment selection.
  const groups = thread.environments === undefined && Array.isArray(thread.runtimeWorkspaceRoots)
    ? [{ runtimeWorkspaceRoots: thread.runtimeWorkspaceRoots }]
    : thread.environments;
  if (!Array.isArray(groups)) return [];
  const rows = [];
  for (const env of groups) {
    const roots = env?.runtimeWorkspaceRoots;
    if (!Array.isArray(roots) || roots.some((path) => typeof path !== "string" || !path || path.includes("\0")))
      return [];
    if (groups.length > 1 && (typeof env.environmentId !== "string" || !env.environmentId)) return [];
    const scope = groups.length > 1 ? ` · ${env.environmentId}` : "";
    if (!roots.length) rows.push([`Workspace roots${scope}`, "None"]);
    roots.forEach((path, index) => rows.push([
      `Workspace root${roots.length > 1 ? ` ${index + 1}` : ""}${scope}`, path,
      JSON.stringify(["workspaceRoot", env.environmentId, path]),
    ]));
  }
  return rows.length ? rows : [["Workspace roots", "None"]];
}

function approvalReviewerLabel(reviewer) {
  switch (reviewer) {
    case "user":
      return "You";
    case "auto_review":
    case "guardian_subagent":
      return "Auto-reviewer";
    default:
      return reviewer;
  }
}

function directoryFacts(cwd, tree) {
  return [
    ["Directory", cwd],
    [tree?.source === "command" ? "Command worktree" : "Worktree", tree?.path],
    ["Worktree branch", tree && (tree.branch ?? "detached HEAD")],
  ];
}
function showWorkingDirectory(thread) {
  const current = client.sessionVisit(thread.id, { allowOffline: true });
  let cwd = thread.cwd, tree = worktreeForStatus();
  const body = showFacts("Working directory", directoryFacts(cwd, tree));
  body.id = "pwd-facts";
  refreshDialog = () => {
    if (!current() || state.thread?.id !== thread.id) return $("dialog").close();
    const next = worktreeForStatus();
    if (tree === next && cwd === state.thread.cwd) return;
    cwd = state.thread.cwd;
    tree = next;
    body.replaceChildren(factRows(directoryFacts(cwd, tree)));
  };
  updateWorktreeLabel(thread);
}
function statusFacts(thread, tree) {
  const usage = state.tokenUsage;
  const { used, size, percent } = contextWindow(usage);
  const effort = thread.reasoningEffort;
  const gitInfo = Object.hasOwn(thread, "gitInfo")
    ? thread.gitInfo
    : client.catalogSessionById(thread.id)?.gitInfo;
  return {
    Overview: [
      ["Model", thread.model || "Unavailable"],
      [
        "Service tier",
        thread.serviceTier === null || thread.serviceTier === "default"
          ? "Standard"
          : thread.serviceTier,
      ],
      [
        "Reasoning",
        effort
          ? `${effort}${thread.reasoningEffortSource === "modelDefault" ? " (model default)" : ""}`
          : thread.model
            ? "Model default"
            : "Unavailable",
      ],
      ["Context remaining", percent !== null ? `${percent}%` : "Unavailable"],
      [
        "Tokens in context",
        used !== null ? exactTokens.format(used) : "Unavailable",
      ],
      [
        "Context window",
        size !== null ? exactTokens.format(size) : "Unavailable",
      ],
      ["Total tokens", usage?.total?.totalTokens?.toLocaleString()],
      ...statusQuotaFacts(),
    ],
    Details: [
      ["State", status(thread)[1]],
      ["Session", threadTitle(thread)],
      ["Thread ID", thread.id],
      ["Connected daemon build", state.runtimeBuilds?.daemon],
      ["Web server build", state.runtimeBuilds?.web],
      ...directoryFacts(thread.cwd, tree),
      ...workspaceRootFacts(thread),
      ["Recorded Git branch", recordedGitBranch(gitInfo)],
      ["Provider", thread.modelProvider],
      ["Mode", thread.collaborationMode?.mode],
      ["Permissions", currentPermission().label],
      [
        "Approval",
        thread.approvalPolicy && typeof thread.approvalPolicy === "object"
          ? "Custom"
          : thread.approvalPolicy,
      ],
      [
        "Approval reviewer",
        typeof thread.approvalsReviewer === "string" ? thread.approvalsReviewer : null,
      ],
      ["Permission profile", thread.activePermissionProfile?.id],
      ["Sandbox", thread.sandbox?.type],
    ],
  };
}
function showSessionStatus() {
  if (!state.thread) return;
  const id = state.thread.id;
  const account = state.catalogAccount;
  const report = el("div", "status-report");
  const tabs = el("div", "status-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Status sections");
  const panel = el("section", "status-panel");
  panel.id = "status-panel";
  panel.setAttribute("role", "tabpanel");
  const facts = el("dl", "command-facts");
  const note = el(
    "p",
    "context-note",
    "Codex estimates the percentage remaining after subtracting a 12,000-token baseline from both usage and window size.",
  );
  const feedback = el("p", "status-copy-feedback");
  feedback.setAttribute("role", "status");
  panel.append(facts, note);
  report.append(tabs, panel);
  let visibleBuilds = state.runtimeBuilds, visibleWorktree = worktreeForStatus();
  function ownsReport() {
    return state.thread?.id === id && state.selectedId === id && state.catalogAccount === account;
  }
  report.addEventListener("copy", (event) => {
    if (ownsReport() && visibleBuilds === state.runtimeBuilds && visibleWorktree === worktreeForStatus()) return;
    event.preventDefault();
    event.stopPropagation();
    if (report.closest("dialog[open]")) refresh();
  }, true);
  let sections,
    active,
    last,
    manual,
    copying = 0;
  function clearCopy() {
    manual?.remove();
    manual = null;
    feedback.textContent = "";
    return ++copying;
  }
  async function copy(text, label, multiline = false) {
    const generation = clearCopy();
    const builds = state.runtimeBuilds;
    try {
      await navigator.clipboard.writeText(text);
      if (generation === copying && builds === state.runtimeBuilds)
        feedback.textContent = `${label} copied`;
    } catch {
      if (!report.closest("dialog[open]") || !refresh() || generation !== copying || builds !== state.runtimeBuilds)
        return;
      const field = manualCopyField(String(text), multiline);
      manual = el("label", "", `${label} to copy`);
      manual.append(field);
      panel.before(manual);
      feedback.textContent = "Clipboard unavailable. Copy the selected text.";
      field.focus();
      field.select();
    }
  }
  const copyAll = button("Copy report", "secondary", () => {
    if (!copyAll.isConnected || !report.closest("dialog[open]") || !refresh())
      return;
    const text = Object.entries(sections)
      .map(([section, rows]) =>
        [section, ...rows.map(([label, value]) => `${label}: ${value}`)].join(
          "\n",
        ),
      )
      .join("\n\n");
    copy(`Session status\n\n${text}`, "Report", true);
  });
  const close = button("Close", "secondary", () => $("dialog").close());
  function paint() {
    const rows = sections[active];
    const fullAccess = currentPermission().id === ":danger-full-access";
    const version = JSON.stringify([active, rows, fullAccess]);
    if (last === version) return;
    last = version;
    const focused =
      facts.contains(document.activeElement) &&
      document.activeElement.dataset.field;
    facts.replaceChildren(
      ...rows.flatMap(([label, value, key = label]) => {
        const action = button("", "status-copy-field", () => {
          if (
            !facts.contains(action) ||
            !report.closest("dialog[open]") ||
            !refresh()
          )
            return;
          const row = sections[active].find(
            ([name, , field = name]) => field === key,
          );
          if (row) copy(row[1], row[0]);
        });
        action.dataset.field = key;
        action.title = `Copy ${label}`;
        action.setAttribute("aria-label", action.title);
        action.append(icon("copy-id"));
        const cell = el("dd");
        const text =
          label === "Approval reviewer" ? approvalReviewerLabel(value) : value;
        cell.append(
          label === "Permissions" && fullAccess
            ? el("span", "full-access", text)
            : text,
          action,
        );
        return [el("dt", "", label), cell];
      }),
    );
    if (focused)
      (
        facts.querySelector(`[data-field="${CSS.escape(focused)}"]`) || copyAll
      ).focus({ preventScroll: true });
    note.hidden =
      active !== "Overview" || contextWindow(state.tokenUsage).percent === null;
  }
  function select(tab) {
    clearCopy();
    active = tab.textContent;
    panel.setAttribute("aria-labelledby", tab.id);
    for (const item of tabs.children) {
      item.setAttribute("aria-selected", String(tab === item));
      item.tabIndex = tab === item ? 0 : -1;
    }
    paint();
  }
  function refresh() {
    if (!ownsReport()) {
      $("dialog").close();
      return false;
    }
    const tree = worktreeForStatus();
    if (visibleBuilds !== state.runtimeBuilds || visibleWorktree !== tree) {
      const focused = manual?.contains(document.activeElement);
      clearCopy();
      visibleBuilds = state.runtimeBuilds;
      visibleWorktree = tree;
      if (focused) copyAll.focus({ preventScroll: true });
    }
    sections = statusFacts(state.thread, tree);
    for (const key of Object.keys(sections))
      sections[key] = sections[key].filter(([, v]) => v != null && v !== "");
    if (active) paint();
    return true;
  }
  refresh();
  for (const key of Object.keys(sections)) {
    const tab = button(key, "", () => select(tab));
    tab.id = `status-tab-${key.toLowerCase()}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panel.id);
    tabs.append(tab);
  }
  tabs.onkeydown = (e) => {
    const buttons = [...tabs.children],
      index = buttons.indexOf(e.target);
    const dest = {
      ArrowLeft: (index + buttons.length - 1) % buttons.length,
      ArrowRight: (index + 1) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[e.key];
    if (dest == null) return;
    e.preventDefault();
    buttons[dest].focus();
    select(buttons[dest]);
  };
  select(tabs.firstChild);
  $("dialog-form").onsubmit = (e) => {
    e.preventDefault();
    $("dialog").close();
  };
  dialog("Session status", report, [feedback, copyAll, close], account);
  refreshDialog = refresh;
  updateWorktreeLabel(state.thread);
}
$("session-runtime").onclick = showSessionStatus;
const modelTrialPanel = $("model-trial");
const modelTrialAccept = $("model-trial-accept");
const modelTrialDefault = $("model-trial-default");
const seenModelTrials = new Set();
let modelTrialView;

function canShowModelTrial() {
  const id = state?.selectedId;
  return Boolean(id && !diffWindow && !fileWindow && canCompose() &&
    client.canCheckModelTrial() && !state.sessionUnavailable && !state.activeTurnId &&
    !state.queued.length && !state.queueStartingId && !state.requests.length && !sending.has(id) &&
    !(client.modelTrialSurface() === "welcome" && state.turns.length) &&
    document.visibilityState === "visible" && !document.querySelector("dialog[open]") &&
    $("composer-picker").hidden && !$("workspace-terminal").contains(document.activeElement) &&
    window.getSelection()?.isCollapsed !== false);
}

function canRestoreModel() {
  return (
    canShowModelTrial() &&
    messageBox.checkVisibility({ visibilityProperty: true }) &&
    !Array.from(
      document.querySelectorAll(
        '[role="menu"]:not([hidden]), [popover]:not([hidden])',
      ),
    ).some((node) => node.checkVisibility({ visibilityProperty: true })) &&
    (document.activeElement === messageBox ||
      !document.activeElement?.matches(
        "input, textarea, select, [contenteditable=true]",
      )) &&
    followingLatest &&
    selected === state.selectedId &&
    !messageBox.value.length &&
    !readDraft(selected).length &&
    !attachmentDrafts.has(selected)
  );
}

function sameModelTrial(first, second) {
  return Boolean(
    first &&
      second &&
      ["source", "target", "name", "effort", "otherEffort"].every(
        (key) => first[key] === second[key],
      ),
  );
}

async function discoverModelTrial(view, restore) {
  const current = () =>
    modelTrialView === view && view.current() && !view.dismissed;
  if (restore && canRestoreModel()) {
    view.checkingRestore = true;
    const result = await client
      .readModelTrial({ restore: true })
      .catch(() => null);
    view.checkingRestore = false;
    if (!current()) return;
    if (result?.action === "keep") {
      view.dismissed = true;
      return;
    }
    if (
      result?.action === "upgrade" &&
      !view.restoreCancelled &&
      canRestoreModel()
    ) {
      const visit = client.sessionVisit(state.selectedId);
      try {
        await client.applyModelTrial(result.offer);
        view.dismissed = true;
        if (visit() && state.thread?.model === result.offer.target)
          rowFeedback(
            "Upgraded this thread to " +
              result.offer.name +
              ". Use /model to change it.",
          );
        return;
      } catch {
        if (!current()) return;
      }
    }
  }
  if (!current()) return;
  const offer = await client.readModelTrial();
  if (!current() || !offer) return;
  view.key = JSON.stringify([
    state.catalogAccount,
    state.thread.modelProvider,
    view.surface,
    offer.target,
  ]);
  if (seenModelTrials.has(view.key)) return;
  view.offer = offer;
  schedule();
  if (
    modelTrialDefault &&
    state.thread?.modelProvider === "openai" &&
    client.readDefaultModelTrial
  ) {
    const preview = await client.readDefaultModelTrial().catch(() => null);
    if (current() && sameModelTrial(preview?.offer, offer)) view.savable = true;
  }
}

function cancelPendingModelRestore() {
  if (modelTrialView?.checkingRestore) modelTrialView.restoreCancelled = true;
}
messageBox.addEventListener("input", cancelPendingModelRestore);
document.addEventListener("contextmenu", cancelPendingModelRestore, true);
document.addEventListener(
  "click",
  (event) => {
    if (
      modelTrialView?.checkingRestore &&
      event.target?.closest?.('[aria-haspopup="menu"]')
    )
      cancelPendingModelRestore();
  },
  true,
);
document.addEventListener(
  "beforetoggle",
  (event) => {
    if (
      event.newState === "open" &&
      event.target?.matches?.("dialog, [popover]")
    )
      cancelPendingModelRestore();
  },
  true,
);
function checkPendingModelRestore() {
  if (modelTrialView?.checkingRestore && !canRestoreModel())
    cancelPendingModelRestore();
}
for (const event of ["focusin", "selectionchange", "visibilitychange"])
  document.addEventListener(event, checkPendingModelRestore, true);

function syncModelTrial() {
  if (modelTrialView && !modelTrialView.current()) modelTrialView = null;
  if (state.activeTurnId && modelTrialView) modelTrialView.dismissed = true;
  const restore =
    !state.loadingThread &&
    !draftScope.pending &&
    state.thread?.id === selected &&
    client.takeModelRestore?.();
  if (modelTrialView?.checkingRestore && !canRestoreModel())
    modelTrialView.restoreCancelled = true;
  if (!canShowModelTrial()) {
    modelTrialPanel.hidden = true;
    return;
  }
  if (!modelTrialView) {
    const view = {
      current: client.modelSelection(),
      surface: client.modelTrialSurface(),
    };
    modelTrialView = view;
    discoverModelTrial(view, restore)
      .catch((error) => {
        view.retryable = error.code !== -32601 && error.code !== -32602;
      })
      .finally(schedule);
  }
  const view = modelTrialView;
  modelTrialPanel.hidden = !view.offer || view.dismissed === true;
  if (!modelTrialPanel.hidden) {
    const name = view.offer.name;
    if ($("model-trial-name").textContent !== name)
      $("model-trial-name").textContent = name;
    modelTrialAccept.disabled = Boolean(view.applying);
    if (modelTrialDefault) {
      modelTrialDefault.hidden = !view.savable;
      modelTrialDefault.disabled = Boolean(view.applying);
    }
    seenModelTrials.add(view.key);
  }
}

$("model-trial-dismiss").onclick = event => {
  if (modelTrialView) modelTrialView.dismissed = true;
  modelTrialPanel.hidden = true;
  if (!event.detail) messageBox.focus({ preventScroll: true });
};
function acceptModelTrial(event, saveDefault) {
  const view = modelTrialView;
  if (
    !view?.offer ||
    view.applying ||
    modelTrialPanel.hidden ||
    !view.current() ||
    !canShowModelTrial() ||
    (saveDefault &&
      (!view.savable || !modelTrialDefault || modelTrialDefault.hidden))
  )
    return;
  const id = state.selectedId,
    visit = client.sessionVisit(id);
  const keyboard = !event.detail;
  view.applying = true;
  modelTrialAccept.disabled = true;
  if (modelTrialDefault) modelTrialDefault.disabled = true;
  const same = () =>
    modelTrialView === view &&
    !view.dismissed &&
    view.current() &&
    canShowModelTrial();
  const apply = async () => {
    const prepared = saveDefault
      ? await client.readDefaultModelTrial(true)
      : null;
    const latest = saveDefault
      ? prepared?.offer
      : await client.readModelTrial();
    if (!same()) return;
    if (!sameModelTrial(latest, view.offer)) {
      if (saveDefault) view.savable = false;
      else view.dismissed = true;
      rowFeedback(
        "The model invitation changed. Open the model picker to see current choices.",
      );
      return;
    }
    const applied = await client.applyModelTrial(latest);
    view.dismissed = true;
    if (!visit() || state.thread?.model !== latest.target) return;
    let message = "Using " + latest.name + " in this thread.";
    if (saveDefault) {
      if (!applied) {
        rowFeedback(
          "The session settings changed before its model could be saved as the default.",
        );
        return;
      }
      try {
        const status = await client.saveModelTrialDefault(id, prepared.ticket);
        message =
          status === "okOverridden"
            ? "Saved " +
              latest.name +
              " as the default. A higher-priority setting overrides it."
            : "Saved " + latest.name + " as the default for new sessions.";
      } catch (error) {
        message =
          "This session uses " +
          latest.name +
          ". Saving the default failed. " +
          error.message;
      }
    }
    if (visit()) {
      rowFeedback(message);
      if (
        keyboard &&
        (modelTrialPanel.contains(document.activeElement) ||
          document.activeElement === document.body)
      )
        messageBox.focus({ preventScroll: true });
    }
  };
  apply()
    .catch((error) => {
      if (same()) showError(error);
    })
    .finally(() => {
      view.applying = false;
      schedule();
    });
}
modelTrialAccept.onclick = (event) => acceptModelTrial(event, false);
if (modelTrialDefault)
  modelTrialDefault.onclick = (event) => acceptModelTrial(event, true);
function revisitModelTrial() {
  if (modelTrialView?.retryable) modelTrialView = null;
  schedule();
}
document.addEventListener("close", revisitModelTrial, true);
document.addEventListener("visibilitychange", revisitModelTrial);
document.addEventListener("focusin", () => { if (modelTrialView?.offer) schedule(); });
document.addEventListener("selectionchange", () => { if (modelTrialView?.offer) schedule(); });

function availableModelTiers(model, modes) {
  if (!Array.isArray(model.serviceTiers)) return null;
  if (model.serviceTiers.length && !modes) return null;
  return model.serviceTiers.filter(
    ({ id }) =>
      id === "flex" || (id === "ultrafast" ? modes.ultrafast : modes.fast),
  );
}

function supportsPersistent(model) {
  return (
    model.model !== "gpt-reserve" &&
    model.supportedReasoningEfforts?.some(
      (choice) => choice.reasoningEffort === "persistent",
    )
  );
}

function canSelectPersistent() {
  return (
    !sideSelected() &&
    !state.sessionUnavailable &&
    state.thread.model !== "gpt-reserve"
  );
}

async function persistentAvailable() {
  if (!canSelectPersistent()) return false;
  const current = client.modelSelection();
  const available =
    state.thread.reasoningEffort === "persistent" ||
    (await client.listModels().catch(() => [])).some(supportsPersistent);
  if (!current())
    throw new Error("The session or its model settings changed.");
  return available;
}

const effortBeforePersistent = new Map();

async function modelCommand(args, togglePersistent = false) {
  const thread = state.thread;
  const currentSession = client.modelSelection();
  function requireCurrentSession() {
    if (!currentSession())
      throw new Error("The session or its model settings changed.");
  }
  let models = await client.listModels();
  requireCurrentSession();
  const effortScope = JSON.stringify([
    state.catalogAccount,
    thread.id,
    thread.modelProvider,
    thread.collaborationMode?.mode || "default",
  ]);
  async function setModel(model, effort, tier) {
    requireCurrentSession();
    await client.setModel(model, effort, tier);
    if (
      effort === "persistent" &&
      thread.reasoningEffort &&
      thread.reasoningEffort !== "persistent"
    )
      effortBeforePersistent.set(effortScope, thread.reasoningEffort);
    else if (effort && effort !== "persistent")
      effortBeforePersistent.delete(effortScope);
  }
  if (togglePersistent) {
    if (thread.model === "gpt-reserve")
      throw new Error("Persistent reasoning is unavailable for this model.");
    const active = models.find((entry) => entry.model === thread.model);
    if (thread.reasoningEffort === "persistent") {
      const levels =
        active?.supportedReasoningEfforts?.map(
          (choice) => choice.reasoningEffort,
        ) || [];
      const previous = effortBeforePersistent.get(effortScope);
      const next = levels.includes(previous)
        ? previous
        : [active?.defaultReasoningEffort, ...levels].find(
            (level) => level && level !== "persistent",
          );
      if (!next)
        throw new Error("This model has no other reasoning effort available.");
      return setModel(active.model, next);
    }
    if (active && supportsPersistent(active))
      return setModel(active.model, "persistent");
    models = models.filter(supportsPersistent);
    if (!models.length)
      throw new Error("This provider has no models with Persistent reasoning.");
  }
  const modes =
    !togglePersistent && models.some((m) => m.serviceTiers?.length)
      ? await client.serviceTierModes().catch(() => null)
      : null;
  requireCurrentSession();
  if (!models.length) throw new Error("The daemon did not return any models.");
  const current =
    models.find((model) => model.model === thread.model) ||
    models.find((model) => model.isDefault) ||
    models[0];
  const savedTier =
    thread.serviceTier === "fast" ? "priority" : thread.serviceTier;
  function preferredTier(target) {
    const tiers = availableModelTiers(target, modes);
    if (!tiers) return undefined;
    if (
      target.model === thread.model ||
      savedTier === "default" ||
      tiers.some((t) => t.id === savedTier)
    )
      return savedTier ?? "default";
    return (
      tiers.find((t) => t.id === target.defaultServiceTier)?.id ?? "default"
    );
  }
  async function applyModel(target, effort, tier) {
    requireCurrentSession();
    const changedTier = tier !== undefined && tier !== (savedTier ?? "default");
    if (changedTier && tier !== "default") {
      const latest = availableModelTiers(
        target,
        await client.serviceTierModes(),
      );
      if (!latest?.some((t) => t.id === tier))
        throw new Error(
          "That service tier is no longer available. Reopen the model picker.",
        );
    }
    const serviceTier = tier === "default" ? null : tier;
    await setModel(target.model, effort, changedTier ? serviceTier : undefined);
  }
  if (args) {
    const match = /^(?:(?!-)(\S+))?(?:\s*--reasoning(?:=|\s+)(\S+))?$/.exec(
      args,
    );
    if (!match)
      throw new Error("Use /model MODEL or /model MODEL --reasoning LEVEL.");
    const chosen = match[1]
      ? models.find(
          (model) => model.model === match[1] || model.id === match[1],
        )
      : current;
    if (!chosen)
      throw new Error("Unknown model. Use /model to view available models.");
    if (
      match[2] &&
      !chosen.supportedReasoningEfforts.some(
        (option) => option.reasoningEffort === match[2],
      )
    )
      throw new Error("That reasoning effort is unavailable for this model.");
    await applyModel(
      chosen,
      match[2] ||
        (chosen.model === thread.model
          ? undefined
          : chosen.defaultReasoningEffort),
      preferredTier(chosen),
    );
    return;
  }
  const body = el("div", "model-choices"),
    model = el("select", "answer-field"),
    effort = el("select", "answer-field"),
    tier = el("select", "answer-field");
  const first = el("label", "", "Model"),
    second = el("label", "", "Reasoning effort"),
    tierLabel = el("label", "", "Service tier"),
    effortNote = el("p", "context-note"),
    tierNote = el("p", "context-note");
  first.append(model);
  second.append(effort);
  tierLabel.append(tier);
  effortNote.id = "model-effort-note";
  effort.setAttribute("aria-describedby", effortNote.id);
  tierNote.id = "model-tier-note";
  tier.setAttribute("aria-describedby", tierNote.id);
  body.append(first, second, effortNote, tierLabel, tierNote);
  for (const entry of models) {
    const name = entry.displayName || entry.model;
    const label = entry.isDefault === true ? `${name} (provider default)` : name;
    model.append(new Option(label, entry.model));
  }
  model.value = current.model;
  function updateChoices() {
    const target = models.find((m) => m.model === model.value);
    effort.replaceChildren(
      ...target.supportedReasoningEfforts.map(
        (o) => new Option(o.reasoningEffort, o.reasoningEffort),
      ),
    );
    effort.value =
      target.model === thread.model &&
      [...effort.options].some((o) => o.value === thread.reasoningEffort)
        ? thread.reasoningEffort
        : target.defaultReasoningEffort;
    second.hidden = togglePersistent || !effort.options.length;
    effort.onchange = () => {
      const choice = target.supportedReasoningEfforts.find(
        (option) => option.reasoningEffort === effort.value,
      );
      effortNote.textContent = second.hidden
        ? ""
        : choice?.description?.trim() || "";
      effortNote.hidden = !effortNote.textContent;
    };
    effort.onchange();
    if (togglePersistent) {
      effort.value = "persistent";
      tierLabel.hidden = tierNote.hidden = true;
      return;
    }
    const tiers = availableModelTiers(target, modes);
    const selected = preferredTier(target);
    tier.replaceChildren(new Option("Standard", "default"));
    for (const entry of tiers ?? []) {
      if (entry.id === "default") continue;
      const label = entry.name || entry.id;
      const option = new Option(
        entry.id === target.defaultServiceTier
          ? label + " (model default)"
          : label,
        entry.id,
      );
      option.title = entry.description || "";
      tier.append(option);
    }
    if (
      selected &&
      selected !== "default" &&
      !tiers.some((t) => t.id === selected)
    ) {
      const priorName =
        target.serviceTiers.find((entry) => entry.id === selected)?.name ||
        selected;
      const prior = new Option(priorName + " (unavailable)", selected);
      prior.disabled = true;
      tier.append(prior);
    }
    tier.value = selected ?? "default";
    tierLabel.hidden =
      !tiers ||
      (tier.options.length === 1 && (!savedTier || savedTier === "default"));
    tier.onchange = () => {
      tierNote.textContent =
        !tiers && target.serviceTiers?.length
          ? "Could not verify service tiers for this session."
          : tier.selectedOptions[0]?.title || "";
      tierNote.hidden = !tierNote.textContent;
    };
    tier.onchange();
  }
  updateChoices();
  model.onchange = updateChoices;
  const save = el(
    "button",
    "primary",
    togglePersistent ? "Use Persistent mode" : "Use model",
  );
  save.type = "submit";
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    busy(save, async () => {
      const target = models.find((m) => m.model === model.value);
      if (togglePersistent) await setModel(target.model, "persistent");
      else
        await applyModel(
          target,
          effort.value || undefined,
          tierLabel.hidden ? preferredTier(target) : tier.value,
        );
      if (body.isConnected) $("dialog").close();
    });
  };
  dialog(
    togglePersistent
      ? "Choose a model for Persistent mode"
      : "Model and reasoning",
    body,
    [button("Cancel", "secondary", () => $("dialog").close()), save],
  );
  refreshDialog = () => {
    if (!currentSession()) $("dialog").close();
  };
  model.focus();
}
let refreshDialog = null,
  dialogAccount = null;
function reviewDialog() {
  const threadId = state.selectedId,
    body = el("div", "model-choices"),
    scope = el("select", "answer-field"),
    detail = el("input", "answer-field");
  for (const [value, label] of [
    ["uncommittedChanges", "Uncommitted changes"],
    ["baseBranch", "Changes against a base branch"],
    ["commit", "A commit"],
    ["custom", "Custom instructions"],
  ])
    scope.append(new Option(label, value));
  const first = el("label", "", "Review scope"),
    second = el("label"),
    caption = el("span");
  first.append(scope);
  second.append(caption, detail);
  body.append(first, second);
  function selectScope() {
    second.hidden = scope.value === "uncommittedChanges";
    detail.required = !second.hidden;
    caption.textContent =
      {
        baseBranch: "Base branch",
        commit: "Commit SHA",
        custom: "Review instructions",
      }[scope.value] || "";
    detail.value = "";
  }
  scope.onchange = selectScope;
  selectScope();
  const submit = el("button", "primary", "Start review");
  submit.type = "submit";
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    busy(submit, async () => {
      if (threadId !== state.selectedId)
        throw new Error("The selected session changed.");
      const value = detail.value.trim(),
        type = scope.value;
      if (type !== "uncommittedChanges" && !value)
        throw new Error("Enter a review target.");
      if (type === "commit" && !/^[0-9a-f]{7,64}$/i.test(value))
        throw new Error("Enter a hexadecimal commit SHA.");
      if (type === "baseBranch" && value.startsWith("-"))
        throw new Error("Enter a branch name.");
      const target =
        type === "custom"
          ? { type, instructions: value }
          : type === "commit"
            ? { type, sha: value, title: null }
            : type === "baseBranch"
              ? { type, branch: value }
              : { type };
      await client.startReview(target);
      $("dialog").close();
    });
  };
  dialog("Review changes", body, [
    button("Cancel", "secondary", () => $("dialog").close()),
    submit,
  ]);
  scope.focus();
}
async function planCommand(prompt) {
  const threadId = state.selectedId;
  const current = client.sessionVisit(threadId);
  if (prompt || state.thread.collaborationMode?.mode !== "plan") {
    await client.setMode("plan");
    if (prompt) {
      if (!current() || !canCompose())
        throw new Error("The selected session changed.");
      await client.send(prompt);
    }
    return;
  }
  const revert = button("Use Default mode", "primary", () =>
    busy(revert, async () => {
      if (state.selectedId !== threadId)
        throw new Error("The selected session changed.");
      await client.setMode("default");
      $("dialog").close();
    }),
  );
  dialog("Plan mode", el("p", "", "This session is in Plan mode."), [
    button("Keep planning", "secondary", () => $("dialog").close()),
    revert,
  ]);
}
async function runSlashCommand(name, args, manual = false, parts, deliveryId) {
  const account = state.catalogAccount;
  const result = await runCommand(name, args, manual, parts, deliveryId);
  if (result === false || account !== state.catalogAccount) return false;
  recordCommand(name);
  return true;
}
async function runCommand(name, args, manual = false, parts, deliveryId) {
  if (sideSelected() && !sideCommands.has(name))
    throw new Error(`Return to the main session to use /${name}.`);
  if (sessionWindow && otherSessionCommands.has(name))
    throw new Error(`Use /${name} in the main Command Center window.`);
  if (!knownCommands.has(name))
    throw new Error(
      `Unknown web command /${name}. Type / to see available commands.`,
    );
  if (
    args &&
    ![
      "side",
      "btw",
      "new",
      "cd",
      "model",
      "rename",
      "resume",
      "goal",
      "review",
      "plan",
      "terminal",
    ].includes(name)
  )
    throw new Error(`/${name} does not take arguments.`);
  const thread = state.thread;
  if (!thread) throw new Error("Open a session to use commands.");
  if (
    state.activeTurnId &&
    ["compact", "new", "fork", "review", "plan"].includes(name)
  )
    throw new Error(
      `Wait for the current turn to finish before using /${name}.`,
    );
  switch (name) {
    case "goal":
      if (!args && (await persistentAvailable())) {
        if (state.thread.reasoningEffort !== "persistent")
          return modelCommand("", true);
        return;
      }
      return runGoalCommand(args);
    case "side":
    case "btw": {
      const menuImages = parts === undefined ? attachmentsFor(thread.id) : [];
      const images = parts ?? menuImages.map(attachmentInput);
      if (images.some(part => !part)) throw new Error("Wait for your attachments to finish loading or reattach missing files.");
      await enterSide(
        args || images.length ? "new" : "reuse",
        args,
        images,
        deliveryId,
      );
      if (menuImages.length) {
        setAttachments(
          thread.id,
          attachmentsFor(thread.id).filter(
            (entry) => !menuImages.includes(entry),
          ),
        );
      }
      return;
    }
    case "new": {
      const id = await client.createSession(thread.cwd);
      if (!id || id !== state.selectedId) return false;
      updateUrl(id);
      if (args) await client.renameSession(args, id);
      return;
    }
    case "fork":
      return forkSelectedSession();
    case "cd":
      return continueInDirectory(thread, args);
    case "history":
      return recallPrompt();
    case "resume": {
      const matches = state.threads.filter(
        (row) => row.id === args || row.name === args,
      );
      if (
        args &&
        (matches.length === 1 || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(args))
      )
        return openThread(matches[0]?.id || args);
      $("switch-session").click();
      if (args) {
        $("navigator-search").value = args;
        $("navigator-search").dispatchEvent(new Event("input"));
      }
      return;
    }
    case "rename":
      return args ? client.renameSession(args) : editDialog("rename");
    case "archive":
      return editDialog("archive");
    case "agents":
      return openThread(null);
    case "skills":
      return beginMention("skill", !manual);
    case "mention":
      return beginMention("file", !manual);
    case "diff":
      return openDiff();
    case "plan":
      return planCommand(args);
    case "review":
      return args
        ? client.startReview({ type: "custom", instructions: args })
        : reviewDialog();
    case "model":
    case "persistent":
      return modelCommand(args, name === "persistent");
    case "compact":
      return client.compact();
    case "pwd":
      return showWorkingDirectory(thread);
    case "status":
      return showSessionStatus();
    case "statusline":
      return openStatusLinePicker();
    case "terminal": {
      const switching = /^(switch|read)(?:\s+([\s\S]*))?$/i.exec(args);
      if (switching) {
        const read = switching[1].toLowerCase() === "read";
        if (!workspaceTerminal.searchTerminals($("message"), switching[2] ?? "", read))
          throw new Error(read ? "Open a terminal to read its output." : "Open a terminal to use the terminal switcher.");
        return;
      }
      const action = args.toLowerCase().replace(/\s+/g, " ");
      if (action === "swap") {
        if (!workspaceTerminal.show($("message"), { swap: true }))
          throw new Error("Open a split terminal to swap its panes.");
        return;
      }
      if (action === "session") {
        const id = selectedSessionTerminalId();
        if (!id) throw new Error("This session has no terminal open in this tab.");
        return workspaceTerminal.show($("message"), { existingFor: id });
      }
      if (action === "here") {
        const threadId = selectedTerminalDirectoryId();
        if (!threadId) throw new Error("This session’s working directory is unavailable.");
        return workspaceTerminal.show($("message"), { threadId });
      }
      if (action && !["new", "split", "split new", "single", "maximize", "latest"].includes(action))
        throw new Error("Use /terminal, /terminal session, /terminal here, /terminal switch, /terminal read, /terminal new, /terminal split, /terminal split new, /terminal swap, /terminal single, /terminal maximize, or /terminal latest.");
      return workspaceTerminal.show($("message"), {
        newShell: action === "new",
        split: action === "split",
        newSplit: action === "split new",
        single: action === "single",
        maximize: action === "maximize",
        latest: action === "latest",
      });
    }
    case "ps":
      return showBackgroundCommands();
    case "mcp":
      return showMcpTools();
    case "export":
      return showTranscriptExport();
    case "copy": {
      const visit = client.sessionVisit(thread.id, { allowOffline: true });
      if (!visit() || renderedThread !== thread.id)
        throw new Error("Wait for conversation history to load.");
      if (previousTurns !== state.turns || previousHistoryTurn !== state.historyTurn)
        renderHistory(false);
      const { turns } = historyWithQuestions();
      const rows = renderedLists.get($("messages"));
      for (let t = turns.length - 1; t >= 0; t--) {
        const turn = turns[t];
        for (let i = turn.items.length - 1; i >= 0; i--) {
          const item = turn.items[i];
          if (item.type !== "agentMessage" && item.type !== "plan") continue;
          const row = rows?.get(`${turn.id}/${item.id}`)?.node;
          const body = row?.querySelector(":scope > .rich");
          if (!body) continue;
          const reply = followupLabels(
            asyncQuestionNarrative(item),
            body.hasAttribute("data-pending-followup"),
          );
          if (!reply.trim()) continue;
          const label = item.type === "plan" ? "plan" : "reply";
          await copyText(
            reply, "Markdown copied", `Copy this ${label}`, true,
            () => visit() && body.isConnected,
          );
          return;
        }
      }
      throw new Error("There is no reply to copy.");
    }
  }
}

const attachmentDrafts = new TabAttachmentDrafts(schedule, draftScope.prefix, (thread, id) =>
  [...draftDeliveries.values()].some(draft => draft.target && draft.sideId === thread && draft.images.some(file => file.id === id)),
);
const pendingAttachmentFiles = new WeakMap();
const attachmentReadChanges = new EventTarget();
let removedAttachment;
const undoAttachment = $("undo-attachment");
function canUndoAttachment() {
  return (
    removedAttachment &&
    removedAttachment.threadId === selected &&
    removedAttachment.account === state.catalogAccount
  );
}
function restoreRemovedAttachment() {
  if (!canUndoAttachment() || undoAttachment.disabled) return;
  const { image, index } = removedAttachment;
  const images = attachmentsFor(selected).slice();
  if (
    images.reduce((total, file) => total + file.size, image.size) >=
    MAX_WEB_FRAME_BYTES
  ) {
    showError("Remove another attachment to stay within the 16 MiB limit.");
    return;
  }
  removedAttachment = null;
  images.splice(index, 0, image);
  setAttachments(selected, images);
  messageBox.focus({ preventScroll: true });
}
undoAttachment.onclick = restoreRemovedAttachment;
function stepComposerHistory(target, undo) {
  if (
    undo &&
    (target === messageBox || target === undoAttachment) &&
    canUndoAttachment() &&
    removedAttachment.keyboard &&
    !undoAttachment.disabled
  ) {
    restoreRemovedAttachment();
    return true;
  }
  return (
    (target === messageBox || target === undoComposerEdit) && stepComposerEdit(undo)
  );
}
$("composer").addEventListener("keydown", (event) => {
  if (
    event.defaultPrevented ||
    isCompositionKey(event) ||
    event.altKey ||
    !(event.metaKey || event.ctrlKey)
  )
    return;
  const key = event.key.toLowerCase();
  const undo = key === "z" && !event.shiftKey;
  const redo =
    (key === "z" && event.shiftKey) ||
    (key === "y" && event.ctrlKey && !event.metaKey && !event.shiftKey);
  if ((undo || redo) && stepComposerHistory(event.target, undo))
    event.preventDefault();
});
function attachmentsFor(id) {
  return attachmentDrafts.get(id);
}
function setAttachments(id, attachments, recordEdit = true) {
  if (attachments.length) {
    draftScope.claim();
    rememberReconnectOwner(id);
  }
  const hadDraft = hasDraft(id);
  const hadAttachments = attachmentDrafts.has(id);
  const previous = attachmentDrafts.get(id);
  attachmentDrafts.set(id, attachments);
  attachmentReadChanges.dispatchEvent(new Event(id));
  if (previous !== attachmentDrafts.get(id)) {
    const present = hasDraft(id);
    if (recordEdit || !present) recordDraftEdit(id, present);
  }
  if (hadAttachments !== attachmentDrafts.has(id)) attachmentSessionIds = null;
  updateDraftCatalog(id, hadDraft, filter === "drafts" || catalogMatch);
  if (state?.selectedId === id) composerState();
}
function attachmentInput(attachment) {
  return attachment.part ?? attachment.url;
}
function restoredAttachment(part) {
  const type = readableType(part.type);
  const name =
    part.name ||
    part.path ||
    part.fileId ||
    type[0].toUpperCase() + type.slice(1);
  return {
    id: crypto.randomUUID(),
    name,
    part,
    url:
      part.type === "image" && inlineImage.test(part.url)
        ? part.url
        : undefined,
    size: part.url?.length ?? 0,
  };
}
function appendToDraft(id, text, attachments, maxBytes = Infinity, plugins = []) {
  const active = selected === id;
  const retained = sending.get(id) === "retained";
  const current = retained ? "" : active ? messageBox.value : readDraft(id);
  const next = [current, text].filter(Boolean).join("\n\n");
  const merged = [...attachmentsFor(id), ...attachments];
  if (
    Number.isFinite(maxBytes) &&
    merged.reduce(
      (bytes, attachment) => bytes + attachment.size,
      new TextEncoder().encode(next).length,
    ) >= maxBytes
  )
    throw new Error(
      "The combined drafts exceed the message size limit. Shorten the current draft and try again.",
    );
  if (retained && text) sending.set(id, "delivery");
  if (!retained || text) {
    const shifted = offsetPlugins(plugins, current && text ? current.length+2 : current.length);
    writeDraft(id, next, [...draftPlugins(id,current),...shifted]);
    if (active) messageBox.value = next;
  }
  setAttachments(id, merged);
  if (
    active &&
    !messageBox.readOnly &&
    !document.querySelector("dialog[open]")
  ) {
    messageBox.focus({ preventScroll: true });
    messageBox.setSelectionRange(next.length, next.length);
  }
}
const waitingFileReads = [];
let activeFileReads = 0;
async function readFilePart(read) {
  if (activeFileReads === 4) await new Promise(resolve => waitingFileReads.push(resolve));
  else activeFileReads++;
  try {
    return await read();
  } finally {
    const next = waitingFileReads.shift();
    if (next) next();
    else activeFileReads--;
  }
}
function encodedImageSize(file, mime = "image/jpeg") {
  return Math.ceil(file.size / 3) * 4 + `data:${mime};base64,`.length;
}
async function waitForImageRoom(threadId, entry, bytes) {
  for (;;) {
    let settled = bytes, earlier = 0, before = true;
    for (const item of attachmentsFor(threadId)) {
      if (item === entry) before = false;
      settled += item.size;
      const pending = before && pendingAttachmentFiles.get(item);
      if (pending) earlier += encodedImageSize(pending);
    }
    if (settled >= MAX_WEB_FRAME_BYTES) return false;
    if (before) return removedAttachment?.image === entry;
    if (settled + earlier < MAX_WEB_FRAME_BYTES) return true;
    // An earlier file may turn out to be a document, fail to read, or be removed.
    await new Promise(resolve => attachmentReadChanges.addEventListener(threadId, resolve, { once: true }));
  }
}
async function readAttachment(file, replacement, threadId, entry, checkRoom) {
  const header = new Uint8Array(await readFilePart(() => file.slice(0, 12).arrayBuffer()));
  const mime = rasterMime(String.fromCharCode(...header));
  if (!mime) {
    if (!promptUploadFits(threadId, file, client.binaryPromptFiles))
      throw new Error(`Skipped “${file.name}”. Each file must fit in a 16 MiB upload message.`);
    const blob = file.slice(0, file.size, "application/octet-stream");
    // Small files fit the tab-local path even when IndexedDB is unavailable.
    const body = file.size <= 256 * 1024 ? { url: await readFilePart(() => fileDataUrl(blob)) } : { blob };
    return { part: { type: "file", name: file.name, ...body }, size: 0 };
  }
  if (checkRoom && !await waitForImageRoom(threadId, entry, encodedImageSize(file, mime)))
    throw new Error(`Skipped “${file.name}”. The selected images exceed the 16 MiB encoded message limit.`);
  const url = await readFilePart(() => fileDataUrl(file.slice(0, file.size, mime)));
  const part = replacement?.missingInput?.type === "image" ? { ...replacement.missingInput, url } : undefined;
  return { part, url, size: url.length };
}
function addFiles(files, replacementId) {
  const id = state?.selectedId;
  if (!id || draftScope.pending || accountResetting || !files.length) return;
  const canAttach = state.thread?.id === id &&
    (client.queueDuringDrain || (!state.loadingThread && state.thread.canAcceptDirectInput !== false));
  if (!canAttach && !canDraftWhileWaiting()) return;
  if (canUndoAttachment()) removedAttachment.keyboard = false;
  const old = attachmentsFor(id);
  const replacement =
    replacementId &&
    old.find((file) => file.id === replacementId && file.missingInput);
  if (replacementId && !replacement) return;
  const oversized = files.filter(file =>
    (client.binaryPromptFiles ? file.size : Math.ceil(file.size / 3) * 4) >= MAX_WEB_FRAME_BYTES);
  if (oversized.length) {
    const rejected = new Set(oversized);
    files = files.filter((file) => !rejected.has(file));
    const names = oversized.map((file) => `“${file.name}”`).join(", ");
    showError(`Skipped ${names}. Each file must fit in a 16 MiB upload message.`);
    if (!files.length) return;
  }
  const batch = files.map((file) => ({ id: crypto.randomUUID(), name: file.name, size: 0 }));
  const next = replacement
    ? old.flatMap((file) => (file === replacement ? batch : [file]))
    : [...old, ...batch];
  batch.forEach((entry, index) => pendingAttachmentFiles.set(entry, files[index]));
  const checkRoom = next.reduce((total, entry) => {
    const file = pendingAttachmentFiles.get(entry);
    return total + (file ? encodedImageSize(file) : entry.size);
  }, 0) >= MAX_WEB_FRAME_BYTES;
  setAttachments(id, next);
  const ready = new Map();
  let remaining = batch.length, timer;
  function applyReads() {
    clearTimeout(timer);
    timer = undefined;
    window.removeEventListener("pagehide", applyReads);
    const current = attachmentsFor(id);
    let size = current.reduce((total, file) => total + file.size, 0);
    function resolve(entry, attached) {
      if (!ready.has(entry)) return entry;
      const { file, error } = ready.get(entry);
      if (file && (!file.size || size + file.size < MAX_WEB_FRAME_BYTES)) {
        if (attached) size += file.size;
        return file;
      }
      if (attached && selected === id)
        showError(error ?? "These images exceed the 16 MiB encoded message limit. Remove an image or choose a smaller file.");
      return replacement;
    }
    const updated = current.map(entry => resolve(entry, true)).filter(Boolean);
    if (removedAttachment && ready.has(removedAttachment.image)) {
      const file = resolve(removedAttachment.image, false);
      if (file) removedAttachment.image = file;
      else removedAttachment = null;
    }
    ready.clear();
    setAttachments(id, updated, false);
  }
  batch.forEach(async (entry, index) => {
    try {
      const file = await readAttachment(files[index], replacement, id, entry, checkRoom);
      ready.set(entry, { file: { ...entry, ...file } });
    } catch (error) {
      ready.set(entry, { error });
    }
    if (--remaining === 0) applyReads();
    else if (timer === undefined) {
      timer = setTimeout(applyReads, 0);
      window.addEventListener("pagehide", applyReads);
    }
  });
}
function renderAttachments(images) {
  const list = $("attachments");
  list.hidden = !images.length;
  reconcile(
    list,
    images.map((image) => ({
      key: image.id,
      version: [image, image.part, image.missingInput, attachmentDrafts.isVolatile(image), attachmentDrafts.isSaving(image)],
      build() {
        const row = el("li", "attachment-draft");
        if (image.url) {
          const img = el("img");
          img.src = image.url;
          img.alt = "";
          row.append(img);
        }
        let name;
        if (["image", "file"].includes(image.missingInput?.type)) {
          name = button(
            `Reattach ${image.name}`,
            "attachment-name reattach-image",
            () => chooseFiles(image.id),
          );
        } else {
          const label = image.missingInput
            ? `${image.name} · unavailable after reload`
            : !attachmentInput(image)
              ? `Reading ${image.name}…`
              : image.name;
          name = el("span", "attachment-name", label);
        }
        name.title = name.textContent;
        row.append(name);
        if (attachmentInput(image) && attachmentDrafts.isVolatile(image)) {
          const notice = el(
            "small",
            "attachment-temporary",
            attachmentDrafts.isSaving(image) ? "Saving draft…" : "Reattach after reload",
          );
          notice.title = attachmentDrafts.isSaving(image)
            ? `Saving ${image.name} in this browser`
            : `The browser could not save ${image.name} in tab storage`;
          row.append(notice);
        }
        const remove = button("×", "remove-image", () => {
          const images = attachmentsFor(selected);
          const index = images.indexOf(image);
          if (index < 0) return;
          removedAttachment = {
            threadId: selected,
            account: state.catalogAccount,
            image,
            index,
            keyboard: true,
          };
          setAttachments(
            selected,
            images.filter((entry) => entry !== image),
          );
          undoAttachment.focus({ preventScroll: true });
          reconnectInputs.removed(["attachment", selected, image.id]);
        });
        remove.setAttribute("aria-label", `Remove ${image.name}`);
        row.append(remove);
        return row;
      },
    })),
  );
}
let filePicker;
function chooseFiles(replacementId) {
  if (draftScope.pending || accountResetting) return;
  filePicker = { threadId: selected, account: state.catalogAccount, replacementId };
  const input = $("image-files");
  input.multiple = !replacementId;
  input.click();
}
$("attach-image").onclick = () => chooseFiles();
$("image-files").oncancel = () => {
  filePicker = null;
  recheckRestart();
};
$("image-files").onchange = (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  const target = filePicker;
  filePicker = null;
  recheckRestart();
  if (!target || (target.threadId === selected && target.account === state.catalogAccount))
    addFiles(files, target?.replacementId);
  else
    showError(
      "The session changed while choosing files. Select the files again in this session.",
    );
};
messageBox.addEventListener("paste", (event) => {
  const files = Array.from(event.clipboardData?.files || []);
  if (!files.length) return;
  event.preventDefault();
  const text = event.clipboardData.getData("text/plain");
  if (text && !messageBox.readOnly) {
    messageBox.setRangeText(
      text,
      messageBox.selectionStart,
      messageBox.selectionEnd,
      "end",
    );
    messageBox.dispatchEvent(new Event("input"));
  }
  addFiles(files);
});
const composer = $("composer");
composer.addEventListener("dragover", (event) => {
  if (event.dataTransfer.types.includes("Files")) {
    event.preventDefault();
    composer.classList.add("drop-images");
  }
});
composer.addEventListener("dragleave", (event) => {
  if (!composer.contains(event.relatedTarget))
    composer.classList.remove("drop-images");
});
composer.addEventListener("drop", (event) => {
  composer.classList.remove("drop-images");
  if (event.dataTransfer.files.length) {
    event.preventDefault();
    addFiles(Array.from(event.dataTransfer.files));
  }
});
let turnClock, clockStart;
function updateTurnClock() {
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - clockStart));
  const elapsed = seconds < 60 ? `${seconds}s` : durationText(seconds * 1000);
  const label = `Turn elapsed ${elapsed}`;
  if ($("turn-elapsed").textContent !== label)
    $("turn-elapsed").textContent = label;
}
function renderTurnStatus() {
  const active = state?.activeTurnId;
  const thread = state?.thread;
  const kind =
    thread && state.connection === "connected" && !state.loadingThread
      ? status(thread)[0]
      : "";
  const check = kind === "working" && client.catalogPreToolCheck(thread.id, active);
  const liveCheck = check && !check.lastObserved ? check.label : "";
  const label =
    {
      approval: "Waiting for approval",
      input: "Waiting for your input",
      working: liveCheck || (state?.waitingForResponse ? responseWaitLabel : "Working"),
    }[kind] ?? "";
  const bar = $("turn-status");
  bar.toggleAttribute("data-pre-tool-check", Boolean(liveCheck));
  $("turn-state-label").title = liveCheck;
  bar.hidden = !label;
  bar.dataset.status = kind;
  if ($("turn-state-label").textContent !== label)
    $("turn-state-label").textContent = label;
  const start =
    label && active
      ? state.turns.findLast((t) => t.id === active)?.startedAt
      : null;
  const timed = Number.isFinite(start) && start > 0;
  if (timed) {
    clockStart = start;
    updateTurnClock();
  } else $("turn-elapsed").textContent = "";
  if (timed && !document.hidden)
    turnClock ??= setInterval(updateTurnClock, 1000);
  else {
    clearInterval(turnClock);
    turnClock = undefined;
  }
}
function canCompose(queueOnly = false) {
  return (
    (!pendingSideRoute || pendingSideRoute === state.selectedId) &&
    !accountResetting &&
    !draftScope.pending &&
    state.connection === "connected" &&
    Boolean(state.thread) &&
    (queueOnly && client.serverDraining
      ? client.queueDuringDrain && (!state.creatingSide || state.loadingThread)
      : !state.creatingSide && !state.loadingThread && state.thread.canAcceptDirectInput !== false)
  );
}
function canDraftWhileWaiting() {
  return !accountResetting && !draftScope.pending && (!pendingSideRoute || pendingSideRoute === state.selectedId) &&
    (client.openingSavedSide || (client.waitingForWriter && state.thread?.id === state.selectedId &&
      !state.creatingSide && !state.loadingThread));
}
function messageBoxDisabled(waitingDraft = canDraftWhileWaiting()) {
  if (!state.selectedId || (pendingSideRoute && pendingSideRoute !== state.selectedId)) return true;
  return !waitingDraft && ((state.thread?.canAcceptDirectInput === false && !client.queueDuringDrain) ||
    (sideSelected() && !state.thread));
}
function terminalDraftTarget(writable = state && canCompose(true)) {
  const id = state?.selectedId;
  if (!writable || !id || state.sessionUnavailable || state.thread?.id !== id ||
      selected !== id || sending.has(id)) return null;
  return id;
}
function addTerminalSelection(id, text, { beforeFocus, onError = showError } = {}) {
  if (!id || id !== terminalDraftTarget()) return;
  try {
    const before = readComposerSelection();
    const visit = client.sessionVisit(id);
    appendToDraft(id, fencedMarkdown(text.replace(/\r\n?/g, "\n"), "text"), [], MAX_WEB_FRAME_BYTES);
    if (canUndoAttachment()) removedAttachment.keyboard = false;
    rememberComposerEdit({
      action: "added output",
      available: () => visit() && terminalDraftTarget() === id,
      before,
      text: messageBox.value,
      plugins: draftPlugins(id, messageBox.value),
    }, false);
    beforeFocus?.();
    workspaceTerminal.restoreDock();
    focusDraftEnd();
    messageBox.scrollIntoView({ block: "nearest" });
  } catch (error) {
    onError(error);
  }
}
function renderDraftActions(
  writable = canCompose(true),
  images = attachmentsFor(state.selectedId),
) {
  const terminalTarget = terminalDraftTarget(writable);
  workspaceTerminal.setDraftTarget(terminalTarget, terminalTarget ? threadTitle(state.thread) : "");
  const text = messageBox.value;
  const disabled =
    !writable ||
    (!images.length && !text.trim()) ||
    images.some((image) => !attachmentInput(image)) ||
    sending.has(state.selectedId);
  $("send").toggleAttribute("disabled", disabled);
  $("queue-message").toggleAttribute(
    "disabled",
    disabled || !state.activeTurnId,
  );
  updatePicker();
  const sideCommand = !sideSelected() && /^\/(?:side|btw)(?:\s|$)/i.test(text);
  const queuePrompt = client.queueDuringDrain && !/^\/[a-z][a-z0-9-]*(?:\s|$)/i.test(text);
  const [action, glyph] = queuePrompt
    ? ["Queue", "queue-icon"]
    : sideCommand
      ? ["Side chat", "side-chat-icon"]
      : state.activeTurnId
        ? ["Steer", "steer-icon"]
        : ["Send", "arrow-up"];
  if ($("send-label").textContent !== action) {
    $("send-label").textContent = action;
    $("send").title = action;
    $("send").querySelector("use").setAttribute("href", `#${glyph}`);
  }
}
function composerState() {
  syncSlackShareAvailability();
  const readOnly = state.thread?.canAcceptDirectInput === false;
  const online = state.connection === "connected";
  const writable = canCompose(true);
  const queueOnly = client.queueDuringDrain;
  const waitingDraft = canDraftWhileWaiting();
  messageBox.disabled = messageBoxDisabled(waitingDraft);
  messageBox.readOnly = draftScope.pending || sending.get(state.selectedId) === "retained";
  if (composerEdit && !composerEdit.available()) clearComposerEdit();
  const messageLabel = sideSelected() ? "Message side conversation" : "Message Codex";
  if (messageBox.getAttribute("aria-label") !== messageLabel) {
    messageBox.setAttribute("aria-label", messageLabel);
    messageBox.placeholder = messageLabel + "…";
  }
  $("parent-session").hidden = !readOnly || !client.sessionOrigin("parent");
  const reopen = $("reopen-session");
  reopen.hidden = !client.showingSavedHistory || queueOnly;
  if (!reopen.hidden) setText(reopen, waitingDraft ? "Retry write access" : "Reopen session");
  reopen.disabled = !online || state.loadingThread || client.waitingForWriterRelease || pendingButtons.has(reopen);
  const images = attachmentsFor(state.selectedId);
  renderAttachments(images);
  undoAttachment.hidden = !canUndoAttachment();
  if (!undoAttachment.hidden) {
    const label = `Undo removal of ${removedAttachment.image.name}`;
    if (undoAttachment.textContent !== label) {
      undoAttachment.textContent = label;
      undoAttachment.title = label;
    }
    undoAttachment.disabled =
      messageBox.disabled ||
      messageBox.readOnly ||
      sending.get(selected) === "command";
  }
  for (const action of $("attachments").querySelectorAll("button"))
    action.disabled =
      messageBox.readOnly ||
      sending.get(state.selectedId) === "command" ||
      (!writable && !waitingDraft && action.classList.contains("reattach-image"));
  $("attach-image").disabled = !writable && !waitingDraft;
  renderDraftActions(writable, images);
  $("command-trigger").disabled = $("skill-trigger").disabled =
    !writable || messageBox.readOnly;
  $("file-trigger").disabled = messageBox.readOnly;
  $("file-trigger").hidden = !writable || !state.thread.cwd;
  const modelTrigger = $("model-trigger");
  modelTrigger.hidden = !writable || readOnly || sideSelected();
  const modelChoice =
    [state.thread?.model, state.thread?.reasoningEffort]
      .filter(Boolean)
      .join(" · ") || "Model & effort";
  const modelLabel = modelTrigger.lastElementChild;
  if (modelLabel.textContent !== modelChoice) {
    modelLabel.textContent = modelChoice;
    modelTrigger.title = `Choose model and reasoning effort · ${modelChoice}`;
  }
  $("queue-message").hidden = !state.activeTurnId || readOnly || queueOnly;
  $("stop").hidden = !state.activeTurnId || readOnly;
  $("stop").disabled =
    !writable || !state.activeTurnId || pendingButtons.has($("stop"));
  renderTurnStatus();
  let hint = readOnly
    ? "Read-only session"
    : !online
      ? "Reconnecting…"
      : state.loadingThread
        ? "Opening session…"
        : finePointer.matches && $("turn-status").hidden
          ? "Shift + Enter for a new line"
          : "";
  if (queueOnly) hint = "Finishing active turns. You can queue prompts here.";
  if (!queueOnly && waitingDraft && client.waitingForWriter) hint = client.waitingForWriterRelease
    ? "You can draft while CCX waits for the other writer to finish."
    : "Waiting for write access. You can draft while CCX retries.";
  if (messageBox.readOnly) hint = "Sending…";
  else if (
    !readOnly &&
    online &&
    state.thread?.collaborationMode?.mode === "plan"
  )
    hint = hint ? "Plan mode · " + hint : "Plan mode";
  const statusHint = $("composer-status");
  if (statusHint.textContent !== hint) statusHint.textContent = hint;
}
$("message").oninput = (event) => {
  if (!sessionWindow && launchThread && launchThread === state.mainId && !catalogThreads?.length) {
    clearTimeout(firstSidebarTimer);
    firstSidebarTimer = setTimeout(() => {
      firstSidebarTimer = undefined;
      schedule();
    }, 100);
  }
  if (canUndoAttachment()) removedAttachment.keyboard = false;
  manualCommands = false;
  dismissedPicker = "";
  const sel = pluginEditSelection;
  pluginEditSelection = null;
  writeDraft(selected, messageBox.value, undefined, sel && sel.id === selected && sel.text === readDraft(selected) ? sel : undefined);
  if (event.isTrusted && !event.isComposing && !messageBox.value)
    reconnectInputs.removed(["draft", selected]);
  if (state) renderDraftActions();
};
$("message").onkeydown = (event) => {
  if (isCompositionKey(event)) return;
  if (event.key === "Enter" && event.repeat && !event.shiftKey) {
    event.preventDefault();
    return;
  }
  if (!$("composer-picker").hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismissPicker();
      return;
    }
    if (
      pickerOptions.length &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        markOption(
          (pickerIndex +
            pickerOptions.length +
            (event.key === "ArrowUp" ? -1 : 1)) %
            pickerOptions.length,
          true,
        );
        return;
      }
      if (
        event.key === "Tab" ||
        (event.key === "Enter" && pickerContext?.kind !== "goal")
      ) {
        event.preventDefault();
        event.stopPropagation();
        chooseOption(event.key === "Tab");
        return;
      }
    }
  }
  if (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.altKey &&
    (event.ctrlKey || event.metaKey || finePointer.matches)
  ) {
    event.preventDefault();
    if (!$("send").disabled) $("composer").requestSubmit($("send"));
  }
};
async function deliverDraft(id, text, images, dispatch) {
  if (!canCompose(true) || id !== state.selectedId) return;
  rememberReconnectOwner(id);
  if (removedAttachment?.threadId === id) removedAttachment = null;
  const temporary = sideSelected() && state.sideStorage === "temporary";
  const key = crypto.randomUUID();
  const plugins = draftPlugins(id, text);
  const stored = recordDraftDelivery({
    id: key,
    target: temporary ? "temporary" : "composer",
    mainId: state.mainId,
    sideId: id,
    text,
    images,
    plugins,
    attachmentNames: images.map((image) => image.name),
    status: "sending",
  });
  if (stored) {
    writeDraft(id, "");
    messageBox.value = "";
    if (images.length) setAttachments(id, []);
    else composerState();
  } else {
    sending.set(id, "retained");
    composerState();
  }
  try {
    await dispatch(images.map(attachmentInput), key, plugins);
  } catch (error) {
    if (
      error.deliveryUnconfirmed ||
      (temporary && error.connectionClosed) ||
      (error.connectionClosed && error.code === -32000)
    ) {
      if (!stored && sending.get(id) === "retained" && !temporary) {
        // The original is still in the composer when the recovery copy could not be saved.
        recordDraftDelivery({ id: key, status: "settled" });
      } else if (draftDeliveries.has(key)) {
        recordDraftDelivery(error.queueUnconfirmed
          ? { id: key, queueUnconfirmed: true, status: "checking" }
          : { id: key, status: "recover" });
      }
    } else {
      if (stored || sending.get(id) !== "retained") {
        const restored = [text, readDraft(id)].filter(Boolean).join("\n\n");
        if (stored) setAttachments(id, [...images, ...attachmentsFor(id)]);
        const current = readDraft(id);
        const retained = offsetPlugins(draftPlugins(id,current), text && current ? text.length+2 : text.length);
        writeDraft(id, restored, [...plugins,...retained]);
        if (state.selectedId === id) messageBox.value = restored;
      }
      recordDraftDelivery({ id: key, status: "settled" });
    }
    throw error;
  }
  if (!stored) {
    if (sending.get(id) === "retained") clearSubmittedText(id, text);
    setAttachments(
      id,
      attachmentsFor(id).filter((attachment) => !images.includes(attachment)),
    );
  }
  if (draftDeliveries.get(key)?.status === "sending")
    recordDraftDelivery({ id: key, status: "settled" });
}
function clearSubmittedText(id, text) {
  if (readDraft(id) !== text) return;
  writeDraft(id, "");
  if (state.selectedId === id && messageBox.value === text)
    messageBox.value = "";
}
$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const queue = event.submitter === $("queue-message");
  if (!canCompose(true) || $("send").disabled || (queue && $("queue-message").disabled))
    return;
  if (composerEdit) clearComposerEdit();
  const id = state.selectedId;
  const text = messageBox.value;
  const command =
    !queue && /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(text.trimEnd());
  const name = command?.[1]?.toLowerCase();
  const args = command?.[2]?.trim() || "";
  const images = attachmentsFor(id);
  const side = name === "side" || name === "btw";
  const submitsPrompt =
    (side && (args || images.length)) ||
    ((name === "plan" || name === "review") && Boolean(args));
  sending.set(id, command && !submitsPrompt ? "command" : "delivery");
  try {
    let literal = !command;
    if (
      args &&
      (name === "persistent" ||
        (name === "goal" &&
          !goalArguments.some(({ label }) => label === args.toLowerCase())))
    ) {
      composerState();
      literal = await persistentAvailable();
      const currentImages = attachmentsFor(id);
      if (
        state.selectedId !== id ||
        messageBox.value !== text ||
        currentImages.length !== images.length ||
        images.some((image, i) => image !== currentImages[i])
      )
        return;
      if (literal) sending.set(id, "delivery");
    }
    if (literal) {
      await deliverDraft(id, text, images, (parts, key, plugins) =>
        queue ? client.queue(text, parts, key, plugins) : client.send(text, parts, key, plugins),
      );
      return;
    }
    dismissPicker();
    if (submitsPrompt) {
      await deliverDraft(id, text, side ? images : [], (parts, key) =>
        runSlashCommand(name, args, false, parts, key),
      );
    } else {
      composerState();
      if (await runSlashCommand(name, args)) clearSubmittedText(id, text);
    }
  } catch (error) {
    showError(error);
  } finally {
    sending.delete(id);
    recheckRestart();
    composerState();
  }
};
$("reopen-session").onclick = (event) =>
  busy(event.currentTarget, () => client.reopenSavedHistory());
$("parent-session").onclick = (event) =>
  visitSessionOrigin(event.currentTarget, state.selectedId, "parent");
$("stop").onclick = (event) =>
  busy(event.currentTarget, () => client.interrupt());

function backgroundCommandRow(command) {
  const row = el("li", "background-command");
  const code = el("code");
  highlightToolText(code, command.command, "shell");
  const facts = el("p", "background-command-facts");
  const values = [`Process ${command.processId}`];
  if (Number.isSafeInteger(command.osPid) && command.osPid > 0)
    values.push(`PID ${command.osPid}`);
  if (Number.isFinite(command.cpuPercent) && command.cpuPercent >= 0)
    values.push(`CPU ${command.cpuPercent}%`);
  if (Number.isFinite(command.rssKb) && command.rssKb >= 0)
    values.push(`RAM ${resourceBytes(command.rssKb * 1024)}`);
  facts.textContent = values.join(" · ");
  row.append(
    icon("terminal"),
    code,
    el("bdi", "file-path", command.cwd),
    facts,
  );
  return row;
}

function showBackgroundCommands() {
  const threadId = state.selectedId;
  const mainId = state.mainId;
  const account = state.catalogAccount;
  const modal = $("dialog");
  const body = el("section", "background-commands");
  const status = el("p", "background-command-status");
  status.setAttribute("role", "status");
  const list = el("ul");
  list.setAttribute("aria-label", "Running commands");
  const more = button("Load more", "secondary", () => load(next));
  const refresh = button("Refresh", "secondary", () =>
    load(error ? failedCursor : null),
  );
  const close = button("Close", "secondary", () => modal.close());
  const rows = new Map();
  const cursors = new Set();
  let next = null,
    failedCursor = null,
    loading,
    error = "",
    unsupported = false;
  let loadingMessage = "";
  let completedDuringRead;

  function attached() {
    return (
      state.selectedId === threadId &&
      state.thread?.id === threadId &&
      state.mainId === mainId &&
      state.catalogAccount === account &&
      state.connection === "connected" &&
      !state.loadingThread &&
      !state.sessionUnavailable
    );
  }
  function current() {
    return modal.open && body.isConnected && attached();
  }
  function paint() {
    const count = rows.size;
    if (error) status.textContent = error;
    else if (loading) status.textContent = loadingMessage;
    else if (count) {
      const label = count === 1 && !next ? "command" : "commands";
      status.textContent = `${count}${next ? "+" : ""} running ${label}`;
    } else {
      status.textContent = next
        ? "More commands are available."
        : "No running background commands.";
    }
    status.toggleAttribute("data-error", Boolean(error));
    list.hidden = !count;
    refresh.textContent = error ? "Retry" : "Refresh";
    refresh.hidden = unsupported;
    refresh.setAttribute("aria-disabled", String(Boolean(loading)));
    more.hidden = !next || Boolean(error);
    more.setAttribute("aria-disabled", String(Boolean(loading)));
    list.setAttribute("aria-busy", String(Boolean(loading)));
  }
  function remove(item) {
    const previous = rows.get(item.id);
    if (
      previous &&
      (!item.processId || previous.processId === item.processId)
    ) {
      previous.node.remove();
      rows.delete(item.id);
      paint();
    }
  }
  async function load(cursor = null) {
    if (loading || !current()) return;
    error = "";
    loadingMessage = cursor
      ? "Loading more commands…"
      : rows.size
        ? "Refreshing background commands…"
        : "Loading background commands…";
    loading = new AbortController();
    completedDuringRead = new Map();
    paint();
    try {
      const result = await client.listBackgroundCommands(
        threadId,
        cursor,
        loading.signal,
      );
      if (!current()) return;
      if (!cursor) {
        rows.clear();
        cursors.clear();
        list.replaceChildren();
      }
      next = result.nextCursor ?? null;
      for (const row of result.data) {
        if (
          completedDuringRead.has(row.itemId) &&
          (!completedDuringRead.get(row.itemId) ||
            completedDuringRead.get(row.itemId) === row.processId)
        )
          continue;
        const node = backgroundCommandRow(row);
        const prior = rows.get(row.itemId);
        if (prior) prior.node.replaceWith(node);
        else list.append(node);
        rows.set(row.itemId, { processId: row.processId, node });
      }
      if (next && cursors.has(next)) {
        next = null;
        throw new Error("The command list changed. Refresh to start again.");
      }
      if (next) cursors.add(next);
      failedCursor = null;
    } catch (failure) {
      if (!current()) return;
      failedCursor = next ? cursor : null;
      unsupported =
        failure.code === -32601 ||
        (failure.code === -32600 &&
          failure.message.includes("unknown variant") &&
          failure.message.includes("thread/backgroundTerminals/list"));
      error = unsupported
        ? "This daemon does not support listing background commands."
        : failure.message || "Could not load background commands.";
    } finally {
      loading = null;
      completedDuringRead = null;
      if (current()) {
        const moveFocus =
          (document.activeElement === more && (!next || error)) ||
          (unsupported && document.activeElement === refresh);
        paint();
        if (moveFocus)
          (unsupported ? close : refresh).focus({ preventScroll: true });
      }
    }
  }
  function onCompletion(owner, item) {
    if (owner !== threadId || !current() || typeof item.id !== "string") return;
    completedDuringRead?.set(item.id, item.processId);
    remove(item);
  }
  if (!attached()) return;
  body.append(status, list, more);
  dialog("Background commands", body, [refresh, close], account);
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  refreshDialog = () => {
    if (!attached()) modal.close();
  };
  backgroundCommandView = {
    complete: onCompletion,
    close() {
      loading?.abort();
      backgroundCommandView = null;
    },
  };
  void load();
}

const mcpLabels = {
  notStarted: "Not started", starting: "Starting", connected: "Connected",
  authenticationRequired: "Sign-in required", failed: "Failed", cancelled: "Cancelled",
  disabled: "Disabled", unknown: "Unknown", unsupported: "Unsupported",
  notLoggedIn: "Not logged in", bearerToken: "Bearer token", oAuth: "OAuth",
};
function mcpLabel(value) {
  return Object.hasOwn(mcpLabels, value) ? mcpLabels[value] : value;
}
function sameMcpServer(a, b) {
  return a.runtimeStatus === b.runtimeStatus && a.authStatus === b.authStatus &&
    a.discoveryFailed === b.discoveryFailed && a.tools.length === b.tools.length &&
    a.tools.every((tool, i) => tool.name === b.tools[i].name && tool.description === b.tools[i].description);
}
function mcpServerDetails(server, previous) {
  const node = el("details", "mcp-server");
  node.open = previous?.expanded ?? false;
  const summary = el("summary");
  summary.append(el("bdi", "mcp-server-name", server.name));
  if (server.environmentId != null)
    summary.append(el("bdi", "", `Environment ${server.environmentId}`));
  summary.append(el("span", "", mcpLabel(server.runtimeStatus) || "Status unavailable"));
  const count = el("span");
  summary.append(count);
  const auth = el("dl", "mcp-auth");
  auth.append(el("dt", "", "Authentication"), el("dd", "", mcpLabel(server.authStatus)));
  node.append(summary, auth);
  if (server.discoveryFailed) node.append(el("p", "mcp-error", "Tool discovery failed."));
  else if (!server.tools.length) node.append(el("p", "", "No tools reported."));
  const tools = el("dl", "mcp-tool-list");
  const more = button("Show more tools", "secondary", () => appendTools(true));
  node.append(tools, more);
  const batchSize = 50;
  let query, matches = [], shown = 0, openBeforeFilter = node.open;
  function appendTools(focus = false, size = batchSize) {
    const batch = matches.slice(shown, shown + size);
    const first = tools.childElementCount;
    for (const tool of batch) {
      tools.append(el("dt", "", tool.name));
      if (tool.description) tools.append(el("dd", "", tool.description));
    }
    shown += batch.length;
    more.hidden = shown >= matches.length;
    if (focus && batch.length) {
      const firstNew = tools.children[first];
      firstNew.tabIndex = -1;
      firstNew.focus();
    }
  }
  node.ontoggle = () => {
    if (node.open && !shown) appendTools();
  };
  return {
    node, server,
    view: () => ({ expanded: query ? openBeforeFilter : node.open, open: node.open, query, shown }),
    focusTarget(element) {
      if (!node.open) return summary;
      if (element.tagName === "BUTTON" && !more.hidden) return more;
      if (element.tagName === "DT") {
        const index = matches.findIndex(tool => tool.name === element.textContent);
        if (index >= 0) {
          if (index >= shown) appendTools(false, index + 1 - shown);
          const target = tools.querySelectorAll("dt")[index];
          target.tabIndex = -1;
          return target;
        }
      }
      return summary;
    },
    filter(value) {
      if (value === query) return !node.hidden;
      if (!query) openBeforeFilter = node.open;
      const serverMatch = !value || [server.name, server.environmentId].some(
        part => part?.toLocaleLowerCase().includes(value),
      );
      matches = serverMatch ? server.tools : server.tools.filter(
        tool => tool.name.toLocaleLowerCase().includes(value),
      );
      node.hidden = !serverMatch && !matches.length;
      node.open = previous?.query === value ? previous.open : (value ? !node.hidden : openBeforeFilter);
      query = value;
      const total = server.tools.length;
      const amount = matches.length === total ? String(total) : `${matches.length} of ${total}`;
      count.textContent = `${amount} ${total === 1 ? "tool" : "tools"}`;
      tools.replaceChildren();
      shown = 0;
      more.hidden = true;
      if (node.open) appendTools(false, Math.max(batchSize, previous?.shown ?? 0));
      previous = null;
      return !node.hidden;
    },
  };
}
function canShowMcpTools() {
  return client.canListMcpServers;
}
function showMcpTools() {
  if (!canShowMcpTools()) {
    showError(new Error("Open a connected session to inspect its MCP tools."));
    return false;
  }
  const id = state.selectedId, visit = client.sessionVisit(id);
  const modal = $("dialog"), body = el("section", "mcp-tools");
  const filter = el("input", "answer-field");
  filter.type = "search";
  filter.placeholder = "Filter servers and tools";
  filter.setAttribute("aria-label", filter.placeholder);
  const status = el("p");
  status.setAttribute("role", "status");
  const list = el("div", "mcp-servers");
  let rows = new Map();
  const cursors = new Set();
  const controller = new AbortController();
  let next = null, loading = false, error = "", failedCursor;
  const attached = () => visit() && canShowMcpTools();
  const current = () => modal.open && body.isConnected && attached() && !controller.signal.aborted;
  const more = button("Load more servers", "secondary", () => load(next));
  const refresh = button("Refresh", "secondary", () => load(null));
  const close = button("Close", "secondary", () => modal.close());
  function paint() {
    const term = filter.value.trim().toLocaleLowerCase();
    let visible = 0;
    for (const row of rows.values()) if (row.filter(term)) visible++;
    const partial = next !== null ? " · more servers available" : "";
    let caption = `${visible} ${visible === 1 ? "server" : "servers"}${partial}`;
    if (!visible) caption = term
      ? (next ? "No matches in the loaded servers." : "No matching servers or tools.")
      : (next ? "More servers are available." : "No MCP servers reported for this session.");
    status.textContent = error || (loading ? "Loading MCP servers…" : caption);
    status.classList.toggle("mcp-error", Boolean(error));
    more.hidden = next === null || failedCursor === null;
    more.textContent = typeof failedCursor === "string" ? "Retry" : "Load more servers";
    refresh.textContent = failedCursor === null ? "Retry" : "Refresh";
    more.setAttribute("aria-disabled", String(loading));
    refresh.setAttribute("aria-disabled", String(loading));
  }
  async function load(cursor) {
    if (loading || !current()) return;
    loading = true;
    error = "";
    failedCursor = undefined;
    paint();
    try {
      const page = await client.listMcpServers(id, cursor, controller.signal);
      if (!current()) return;
      const incoming = new Map(page.data.map(server => [
        JSON.stringify([server.name, server.environmentId]), server,
      ]));
      if (incoming.size !== page.data.length || (cursor !== null &&
          (cursors.has(page.nextCursor) || [...incoming.keys()].some(key => rows.has(key))))) {
        failedCursor = null;
        throw new Error("The MCP server list changed. Retry to reload it.");
      }
      const focused = document.activeElement;
      const focusedRow = list.contains(focused) && [...rows].find(([, row]) => row.node.contains(focused));
      const top = list.scrollTop;
      const updated = cursor === null ? new Map() : new Map(rows);
      for (const [key, server] of incoming) {
        const prior = rows.get(key);
        updated.set(key, prior && sameMcpServer(prior.server, server)
          ? prior : mcpServerDetails(server, prior?.view()));
      }
      rows = updated;
      reconcile(list, [...rows].map(([key, row]) => ({ key, version: row, build: () => row.node })));
      next = page.nextCursor;
      if (cursor === null) cursors.clear();
      if (next !== null) cursors.add(next);
      paint();
      list.scrollTop = top;
      if (focusedRow && document.activeElement !== focused) {
        const row = rows.get(focusedRow[0]);
        const target = row && !row.node.hidden ? row.focusTarget(focused) : filter;
        target.focus({ preventScroll: true });
        if (target !== filter) revealListItem(list, target);
      }
    } catch (failure) {
      if (!current()) return;
      if (failedCursor === undefined) failedCursor = cursor;
      error = failure.message || "Could not read the MCP tool inventory.";
    } finally {
      if (current()) {
        loading = false;
        const focusMore = document.activeElement === more;
        paint();
        if (focusMore && more.hidden) refresh.focus({ preventScroll: true });
      }
    }
  }
  filter.oninput = paint;
  body.append(filter, status, list, more);
  dialog("MCP tools", body, [refresh, close], state.catalogAccount, filter);
  $("dialog-form").onsubmit = event => event.preventDefault();
  refreshDialog = () => { if (!attached()) modal.close(); };
  cancelDialogRead = () => controller.abort();
  void load(null);
}
function canExportConversation() {
  return state.connection === "connected" && canLinkTurn();
}
function showTranscriptExport(turnId) {
  if (!canExportConversation()) {
    showError(new Error("Open a saved conversation to export it."));
    return false;
  }
  const id = state.selectedId;
  openTranscriptExport(
    { threadId: id, turnId, ...(sideSelected() && { parentThreadId: state.mainId }) },
    state.thread.name,
    client.sessionVisit(id),
  );
}
function openTranscriptExport(target, name, visit) {
  const { threadId: id, turnId } = target;
  const modal = $("dialog"), body = el("div");
  const label = el("label", "", "Latest turns");
  const limit = el("input", "answer-field");
  limit.type = "number";
  limit.min = limit.step = "1";
  limit.inputMode = "numeric";
  limit.placeholder = "All turns";
  label.append(limit);
  const status = el("p");
  status.setAttribute("role", "status");
  body.append(el("bdi", "", name || id), ...(turnId ? [] : [label]), status);
  const current = () => modal.open && body.isConnected && visit();
  let controller, markdown;
  const close = button("Close", "secondary", () => modal.close());
  const prepare = button("Prepare Markdown", "primary");
  prepare.type = "submit";
  const copy = button("Copy Markdown", "secondary", () => {
    if (!current() || markdown === undefined) return;
    const file = markdown;
    modal.close();
    void copyText(file, "Markdown copied", "Copy this Markdown transcript", true, visit);
  });
  const download = button("Download Markdown", "primary", () => {
    if (!current() || markdown === undefined) return;
    const suffix = turnId ? `-turn-${turnId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96)}`
      : limit.value ? `-last-${limit.valueAsNumber}` : "";
    downloadTextFile(markdown, `codex-session-${id}${suffix}.md`);
    modal.close();
  });
  function reset() {
    controller?.abort();
    markdown = undefined;
    download.hidden = copy.hidden = true;
    prepare.hidden = false;
    prepare.textContent = "Prepare Markdown";
    prepare.disabled = !limit.validity.valid || (limit.value !== "" && !Number.isSafeInteger(limit.valueAsNumber));
    status.textContent = prepare.disabled ? "Enter a positive whole number." : "";
  }
  async function load() {
    if (!current() || prepare.disabled || prepare.hidden) return;
    const lastTurns = !turnId && limit.value ? limit.valueAsNumber : undefined;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    if (document.activeElement === prepare) close.focus({ preventScroll: true });
    prepare.disabled = true;
    status.textContent = "Preparing Markdown…";
    try {
      const response = await postHostJson("/transcript/export", { ...target, lastTurns }, signal);
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error || `Could not export this conversation (HTTP ${response.status}).`);
      }
      if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "text/markdown")
        throw new Error("The host returned an unreadable transcript.");
      if (turnId && response.headers.get("X-Codex-Export-Scope") !== "turn")
        throw new Error("This host could not confirm a single-turn export.");
      const file = await response.blob();
      if (!current() || signal.aborted) return;
      if (!file.size) throw new Error("There is no saved conversation content to export.");
      markdown = file;
      copy.hidden = download.hidden = false;
      prepare.hidden = true;
      status.textContent = "Markdown is ready.";
      if (document.activeElement === close)
        download.focus({ preventScroll: true });
    } catch (error) {
      if (!current() || signal.aborted) return;
      status.textContent = error.message || "Could not export this conversation.";
      prepare.textContent = "Retry";
      prepare.disabled = false;
    }
  }
  limit.oninput = reset;
  reset();
  dialog(turnId ? "Export turn" : "Export conversation", body, [prepare, download, copy, close], state.catalogAccount, turnId ? close : prepare);
  $("dialog-form").onsubmit = (event) => { event.preventDefault(); void load(); };
  refreshDialog = () => { if (!visit()) modal.close(); };
  cancelDialogRead = () => {
    controller?.abort();
    markdown = undefined;
  };
  if (turnId) void load();
}
$("dialog").addEventListener("close", (event) => {
  if (!event.currentTarget.open) {
    cancelDialogRead?.();
    cancelDialogRead = null;
    backgroundCommandView?.close();
    if ($("resource-details")) client.syncHostResourcePolling();
    if (duoLayout.tracksReading && !followingLatest && !duoReadingPlace) rememberDuoReading();
  }
});

function dialog(title, body, buttons, account = null, initialFocus = null) {
  cancelDialogRead?.();
  cancelDialogRead = null;
  hostDirectoryPicker?.close(false);
  backgroundCommandView?.close();
  dialogAccount = account;
  const node = $("dialog");
  refreshDialog = null;
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(body);
  $("dialog-actions").replaceChildren(...buttons);
  if (!node.open) node.showModal();
  if (initialFocus) {
    initialFocus.focus({ preventScroll: true });
    return;
  }
  const firstInput = $("dialog-body").querySelector(
    "input:enabled, select:enabled",
  );
  if (firstInput) {
    firstInput.focus();
    if (firstInput.type !== "radio") firstInput.select?.();
  }
}
let appearanceDraft;
const directoryList = $("session-list");
let directoryListWidth = 0;
let draftTimeColumn = false;
function fitCatalogMetadata() {
  if (!directoryListWidth) return;
  const fontSize = parseFloat(getComputedStyle(directoryList).fontSize);
  // Allow for both row buttons and enough text to distinguish checkout paths.
  directoryList.toggleAttribute(
    "data-stacked-directory",
    directoryListWidth < 96 + 16 * fontSize,
  );
  // Leave the title enough room for its name, color and unread dot.
  const useDate = directoryListWidth < 45 * fontSize;
  if (draftTimeColumn !== useDate) {
    draftTimeColumn = useDate;
    schedule();
  }
}
new ResizeObserver(([entry]) => {
  if (directoryListWidth === entry.contentRect.width) return;
  directoryListWidth = entry.contentRect.width;
  fitCatalogMetadata();
}).observe(directoryList);
let appliedAppearance;
function applyTheme(preferences, draft = appearanceDraft) {
  if (!preferences || (!draft && appliedAppearance === preferences)) return;
  // The editor mutates its draft in place and restores saved preferences on close.
  appliedAppearance = draft ? undefined : preferences;
  ccxBoot.rememberTheme(preferences);
  const { dataset } = document.documentElement;
  const palette = draft?.palette ?? preferences.palette;
  const colorScheme = draft?.colorScheme ?? preferences.colorScheme;
  if (dataset.palette !== palette) dataset.palette = palette;
  if (dataset.colorScheme !== colorScheme) dataset.colorScheme = colorScheme;
  const sessionColorStyle =
    draft?.sessionColorStyle ?? preferences.sessionColorStyle ?? "marker";
  if (dataset.sessionColorStyle !== sessionColorStyle)
    dataset.sessionColorStyle = sessionColorStyle;
  if (ccxBoot.applyFonts(preferences, draft)) fitCatalogMetadata();
}
let installationName = "";
let tabContext = "Agents";
const tabTitle = document.querySelector("title");
function setTabTitle(context = tabContext) {
  tabContext = context;
  const title = installationName
    ? `${installationName} · ${context}`
    : `${context} · Codex`;
  setText(tabTitle, title);
}
function applyInstallationName(value) {
  const name = (value ?? "").trim();
  if (installationName === name) return;
  installationName = name;
  document.documentElement.toggleAttribute(
    "data-installation-name",
    Boolean(name),
  );
  const brand = $("brand-title");
  brand.textContent = name || "Codex";
  brand.title = brand.textContent;
  for (const id of ["session-installation-name", "diff-installation-name"]) {
    const label = $(id);
    label.textContent = name;
    label.title = name;
    label.hidden = !name;
  }
  setTabTitle();
}
function reconnectInventory(current) {
  const items = new Map();
  const add = (key, name, value, options = {}) => {
    if (value || options.queueEdit) items.set(JSON.stringify(key), { name, value, ...options });
  };
  const addFile = (key, file) => {
    const local = pendingAttachmentFiles.get(file) ?? file.part?.blob ?? file.url ?? file.part?.url;
    if (
      local instanceof Blob ||
      (typeof local === "string" && (inlineImage.test(local) || local.startsWith(PROMPT_FILE_URL)))
    )
      add(key, file.name, local, { file: true });
  };
  const thread = current.selectedId;
  const owns = (id) => id === thread || reconnectOwners.has(id);
  for (const field of document.querySelectorAll("#dialog[open] .queue-editor textarea[data-queue-id]")) {
    if (field.dataset.threadId === thread && field.value !== field.defaultValue)
      add(["queueEdit", thread, field.dataset.queueId, field.name], field.name, field.value, { queueEdit: true });
  }
  for (const form of document.querySelectorAll("form[data-unsent-response]")) {
    const owner = form.dataset.responseOwner;
    if (!owner || owner !== thread) continue;
    const parentDialog = form.closest("dialog");
    if (parentDialog && !parentDialog.open) continue;
    for (const [index, field] of Array.from(
      form.querySelectorAll("input,select,textarea"),
    ).entries()) {
      const choice = field.type === "radio" || field.type === "checkbox";
      if (choice && (!field.checked || field.hasAttribute("data-other-answer")))
        continue;
      const value =
        field.tagName === "SELECT"
          ? [...field.selectedOptions]
              .filter((o) => o.value)
              .map((o) => o.textContent)
              .join("\n")
          : field.value;
      const label =
        field.closest("[data-question-prompt]")?.dataset.questionPrompt ||
        field.labels?.[0]?.textContent ||
        "Unsubmitted answer";
      add(["answer", owner, form.dataset.responseKey, index], label, value, {
        secret: field.type === "password",
        response: {
          owner,
          key: form.dataset.responseKey,
          index,
          type: field.type,
          raw: field.multiple
            ? [...field.selectedOptions].map((option) => option.value)
            : field.value,
        },
      });
    }
  }
  for (const [owner, text] of drafts) {
    if (!text || !owns(owner)) continue;
    let stored;
    try {
      stored = sessionStorage.getItem(`${draftPrefix}${owner}`);
    } catch {
      /* The draft is still in this tab. */
    }
    if (stored !== text)
      add(
        ["draft", owner],
        owner === thread
          ? "Unsent message"
          : `Unsent message in ${reconnectOwners.get(owner) || "saved session"}`,
        text,
      );
  }
  const volatile =
    attachmentDrafts.volatileFiles?.() ??
    [...attachmentDrafts.keys()].flatMap((owner) =>
      attachmentDrafts
        .get(owner)
        .filter(
          (file) => !file.missingInput && attachmentDrafts.isVolatile(file),
        )
        .map((file) => ({ thread: owner, file })),
    );
  for (const { thread: owner, file } of volatile) {
    if (owns(owner)) addFile(["attachment", owner, file.id], file);
  }
  for (const draft of draftDeliveries.values()) {
    if (!["sending", "recover"].includes(draft.status) || !owns(draft.sideId))
      continue;
    add(
      ["delivery", draft.id],
      "Unconfirmed message",
      draft.text || "Check the conversation before sending again.",
      { delivery: true },
    );
    for (const file of draft.images)
      addFile(["delivery-file", draft.id, file.id], file);
  }
  return items;
}

function installReconnectInputs() {
  const dialog = $("reconnect-inputs"),
    review = $("reconnect-review"),
    rows = $("reconnect-items"),
    status = $("reconnect-status");
  if (!dialog || !review)
    return { connected() {}, restore() {}, visit() {}, capture() {}, removed() {} };
  const home = review.parentNode;
  function setReviewVisible(visible) {
    review.hidden = !visible;
    $("notice").classList.toggle("with-reconnect-review", visible);
  }
  let scope,
    saved,
    reviewed,
    discarded,
    held = false;
  let restoreAnswers, manualAnswers, manualScope;
  let accountEpoch,
    peerRevision = 0,
    knownOwner,
    capturedOwner,
    knownPrincipal = false,
    capturedPrincipal = false;
  let checkingOwner = false;
  function prepareOwner(current) {
    if (
      !current ||
      current.connection !== "connected" ||
      knownOwner ||
      checkingOwner
    )
      return;
    checkingOwner = true;
    verifyOwner(current);
  }
  function verifyOwner(current) {
    const revision = ++peerRevision;
    const account = current.catalogAccount;
    client
      .catalogViewOwner()
      .then(({ owner: value, accountPrincipal }) => {
        if (
          revision !== peerRevision ||
          state?.catalogAccount !== account ||
          state.connection !== "connected"
        )
          return;
        checkingOwner = false;
        knownOwner = /^[a-f0-9]{64}$/.test(value) ? value : null;
        if (restoreAnswers && restoreAnswers.ownerKey !== knownOwner)
          restoreAnswers = null;
        if (restoreAnswers) {
          if (accountPrincipal !== true || !restoreAnswers.verified) {
            restoreAnswers.answers = restoreAnswers.answers.filter(
              (item) => !item.secret,
            );
          }
          const local = restoreAnswers.answers.filter(
            (item) =>
              item.queueEdit ||
              item.secret ||
              accountPrincipal !== true ||
              !restoreAnswers.verified,
          );
          restoreAnswers.answers = restoreAnswers.answers.filter(
            (item) => !local.includes(item),
          );
          if (local.length) {
            manualAnswers = new Map(local.map(item => [item.key, item]));
            manualScope = owner(current);
            setReviewVisible(true);
            review.textContent = local.some(item => item.queueEdit) ? "Review saved edits" : "Review saved answers";
          }
        }
        knownPrincipal = accountPrincipal === true;
        schedule();
      })
      .catch(() => {
        if (revision === peerRevision) {
          checkingOwner = false;
          restoreAnswers = null;
        }
      });
  }
  const observeAnswer = (event) => {
    if (event.isTrusted && event.target.matches?.(".queue-editor textarea")) {
      prepareOwner(state);
      return;
    }
    const form =
      event.target instanceof Element &&
      event.target.closest("form[data-response-key]");
    if (!form || !event.isTrusted) return;
    if (restoreAnswers) {
      restoreAnswers.answers = restoreAnswers.answers.filter(
        ({ response }) =>
          !response || response.key !== form.dataset.responseKey ||
          response.owner !== form.dataset.responseOwner,
      );
      if (!restoreAnswers.answers.length) restoreAnswers = null;
    }
    prepareOwner(state);
  };
  document.addEventListener("input", observeAnswer);
  document.addEventListener("change", observeAnswer);
  const owner = (current) =>
    JSON.stringify([
      current.catalogAccount,
      current.mainId,
      current.selectedId,
    ]);
  function clear() {
    scope = saved = reviewed = discarded = null;
    held = false;
    if (dialog.open) dialog.close();
    setReviewVisible(false);
    review.textContent = "Review unsaved work";
    manualAnswers = manualScope = null;
    manualMode(false);
    rows.replaceChildren();
    status.textContent = "";
    if (review.parentNode !== home) home.insertBefore(review, $("workspace"));
  }
  function placeReview() {
    if (!held || dialog.open) return;
    const parent =
      document.activeElement?.closest("dialog[open]") ??
      [...document.querySelectorAll("dialog[open]")].at(-1);
    if (parent && review.parentNode !== parent) parent.prepend(review);
    else if (!parent && review.parentNode !== home)
      home.insertBefore(review, $("workspace"));
  }
  function manualMode(active) {
    const queueEdits = active && [...manualAnswers.values()].some(item => item.queueEdit);
    $("reconnect-title").textContent = active
      ? queueEdits ? "Previous edits kept in this tab" : "Previous answers kept in this tab"
      : "Save your work before reconnecting";
    $("reconnect-description").textContent = active
      ? queueEdits ? "The connection is back. Copy any edits you want to reuse after checking the current queue."
        : "The connection is back. These earlier answers are local copies. Review the current question before reusing one."
      : "The connection needs a fresh page. Keep a copy of anything you need from this tab.";
    $("reconnect-proceed").hidden = active;
    $("reconnect-later").textContent = active ? "Close" : "Keep this tab open";
  }
  function revealFocus() {
    if (!dialog.open) dialog.showModal();
    $("reconnect-title").focus({ preventScroll: true });
  }
  function render(items) {
    reviewed = new Map(items);
    rows.replaceChildren();
    status.textContent = "";
    for (const item of items.values()) {
      const row = el("section", "");
      if (item.response) row.append(el("span", "question-role", "Question"));
      const title = el("strong", "", item.name);
      row.append(title);
      if (item.file) {
        row.append(
          button("Save file", "secondary", () => {
            const blob = item.value instanceof Blob;
            const url = blob ? URL.createObjectURL(item.value) : item.value;
            const a = el("a", "");
            a.href = url;
            a.download = item.name;
            a.click();
            if (blob) setTimeout(() => URL.revokeObjectURL(url), 1000);
          }),
        );
      } else {
        const field = el(item.secret ? "input" : "textarea", "");
        if (item.secret) field.type = "password";
        else field.rows = 3;
        field.value = item.value;
        field.readOnly = true;
        if (item.response) {
          const answerLabel = el(
            "label",
            "question-role answer-role",
            "Your answer",
          );
          field.id = `reconnect-answer-${rows.childElementCount}`;
          title.id = field.id + "-question";
          answerLabel.id = field.id + "-label";
          answerLabel.htmlFor = field.id;
          field.setAttribute(
            "aria-labelledby",
            `${answerLabel.id} ${title.id}`,
          );
          row.append(answerLabel);
        } else field.setAttribute("aria-label", item.name);
        row.append(field);
        if (item.delivery)
          row.append(
            el(
              "p",
              "",
              "Delivery is unconfirmed. Check the conversation before sending again.",
            ),
          );
        row.append(
          button("Copy text", "secondary", async () => {
            try {
              await navigator.clipboard.writeText(item.value);
              status.textContent = "Text copied.";
            } catch {
              field.focus();
              field.select();
              status.textContent =
                "Text selected. Use your device’s copy action.";
            }
          }),
        );
      }
      rows.append(row);
    }
  }
  function remaining() {
    const items = new Map(saved);
    for (const [k, v] of reconnectInventory(state)) items.set(k, v);
    if (discarded)
      for (const [k, v] of items) {
        const old = discarded.get(k);
        if (
          old &&
          old.value === v.value &&
          old.secret === v.secret &&
          old.name === v.name &&
          old.file === v.file
        )
          items.delete(k);
      }
    return items;
  }
  window.addEventListener("codex:before-reconnect-reload", (event) => {
    if (
      !event.cancelable ||
      !scope ||
      !state ||
      scope !== owner(state) ||
      state.connection === "connected"
    )
      return;
    const items = remaining();
    if (!items.size) return;
    event.preventDefault();
    if (!held || discarded) {
      held = true;
      discarded = null;
      render(remaining());
      setReviewVisible(true);
      revealFocus();
    }
  });
  review.onclick = () => {
    if (manualAnswers && state.connection === "connected") {
      manualMode(true);
      render(manualAnswers);
      revealFocus();
      return;
    }
    if (!remaining().size) {
      window.dispatchEvent(new Event("codex:retry-reconnect"));
      return;
    }
    review.textContent = "Review unsaved work";
    render(remaining());
    revealFocus();
  };
  $("reconnect-later").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    if (held && !dialog.open) {
      discarded = null;
      placeReview();
      // A queued close can arrive after the user has focused another input.
      if (document.activeElement === document.body || dialog.contains(document.activeElement))
        review.focus({ preventScroll: true });
    }
  });
  document.addEventListener(
    "toggle",
    (event) => {
      if (event.target instanceof HTMLDialogElement) placeReview();
    },
    true,
  );
  $("reconnect-proceed").onclick = () => {
    if (!held || !reviewed || scope !== owner(state)) return;
    discarded = reviewed;
    status.textContent = "Checking the connection…";
    window.dispatchEvent(new Event("codex:retry-reconnect"));
  };
  return {
    removed(key) {
      if (!scope || scope !== owner(state) || state.connection === "connected") return;
      saved.delete(JSON.stringify(key));
      if (held && !remaining().size)
        window.dispatchEvent(new Event("codex:retry-reconnect"));
    },
    connected(current) {
      if (scope && scope === owner(current) && !discarded && capturedOwner) {
        const answers = [...(saved ?? [])].filter(([, item]) => item.response || item.queueEdit)
          .map(([key, item]) => ({ ...item, key }));
        if (answers.length)
          restoreAnswers = {
            owner: scope,
            ownerKey: capturedOwner,
            verified: capturedPrincipal,
            answers,
          };
      }
      clear();
      knownOwner = null;
      checkingOwner = false;
      if (restoreAnswers) prepareOwner(current);
    },
    restore(current) {
      if (
        !restoreAnswers ||
        !knownOwner ||
        restoreAnswers.ownerKey !== knownOwner ||
        current.connection !== "connected" ||
        current.loadingThread ||
        current.thread?.id !== current.selectedId
      )
        return;
      if (restoreAnswers.owner !== owner(current)) {
        restoreAnswers = null;
        return;
      }
      const forms = [...document.querySelectorAll("form[data-response-key]")];
      const remaining = [];
      for (const item of restoreAnswers.answers) {
        const answer = item.response;
        const form = forms.find(
          (node) =>
            node.dataset.responseOwner === answer.owner &&
            node.dataset.responseKey === answer.key &&
            (!node.closest("dialog") || node.closest("dialog").open),
        );
        if (!form) {
          remaining.push(item);
          continue;
        }
        const field = form.querySelectorAll("input, select, textarea")[
          answer.index
        ];
        if (
          !field ||
          field.type !== answer.type ||
          (field.closest("[data-question-prompt]")?.dataset.questionPrompt ||
            field.labels?.[0]?.textContent ||
            "Unsubmitted answer") !== item.name
        )
          continue;
        if (field.type === "radio" || field.type === "checkbox") {
          if (field.value !== answer.raw) continue;
          field.checked = true;
        } else if (field.multiple) {
          for (const option of field.options)
            option.selected = answer.raw.includes(option.value);
        } else {
          if (
            field.type === "select-one" &&
            ![...field.options].some(
              (option) =>
                option.value === answer.raw &&
                option.textContent === item.value,
            )
          )
            continue;
          field.value = answer.raw;
        }
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      restoreAnswers = remaining.length
        ? { ...restoreAnswers, answers: remaining }
        : null;
    },
    visit(current) {
      if (accountEpoch !== current.catalogAccount) {
        accountEpoch = current.catalogAccount;
        knownOwner = capturedOwner = null;
        if (manualAnswers) clear();
        knownPrincipal = capturedPrincipal = false;
        restoreAnswers = null;
        reconnectOwners.clear();
        checkingOwner = false;
      }
      const next = owner(current);
      if (manualAnswers && manualScope !== next) clear();
      if (restoreAnswers && restoreAnswers.owner !== next)
        restoreAnswers = null;
      if (scope && scope !== next) {
        const wasHeld = held;
        clear();
        if (wasHeld && current.connection !== "connected") {
          scope = next;
          saved = new Map();
          held = true;
          review.textContent = "Reconnect this tab";
          setReviewVisible(true);
        }
      }
    },
    capture(current) {
      const preserved = manualScope === owner(current) ? manualAnswers : null;
      clear();
      peerRevision++;
      checkingOwner = false;
      capturedOwner = knownOwner;
      capturedPrincipal = knownPrincipal;
      scope = owner(current);
      saved = new Map([...(preserved ?? []), ...reconnectInventory(current)]);
    },
  };
}

const pendingPreferencesKey = "codex-pending-preferences";
let preferenceEditor;
let editorOpenedSinceLoad = false;
let pendingPreferences = (() => {
  try {
    const raw = sessionStorage.getItem(pendingPreferencesKey);
    sessionStorage.removeItem(pendingPreferencesKey);
    if (!raw) return null;
    const value = JSON.parse(raw);
    const activation = window.navigation?.activation;
    if (
      activation?.navigationType !== "replace" ||
      typeof value?.entry !== "string" ||
      activation.from?.id !== value.entry ||
      typeof value.visit !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.owner) ||
      !value.draft ||
      Array.isArray(value.draft) ||
      typeof value.draft !== "object"
    )
      return null;
    return value;
  } catch {
    return null;
  }
})();
function preferenceVisit() {
  const location = new URL(window.location.href);
  return JSON.stringify([
    location.pathname,
    ...["view", "thread", "side", "file", "diff", "focusTurn"].map((key) =>
      location.searchParams.get(key),
    ),
  ]);
}
let preferenceRestoreAttempt = 0;
async function restorePendingPreferences() {
  const saved = pendingPreferences;
  if (
    !saved ||
    fileWindow ||
    diffWindow ||
    (sessionWindow && !$("session-preferences"))
  )
    return;
  const attempt = ++preferenceRestoreAttempt,
    account = state.catalogAccount;
  const current = () =>
    attempt === preferenceRestoreAttempt &&
    pendingPreferences === saved &&
    state.connection === "connected" &&
    state.catalogAccount === account;
  const sameVisit = () =>
    saved.visit === preferenceVisit() &&
    !editorOpenedSinceLoad &&
    !document.querySelector("dialog[open]");
  try {
    const identity = await client.catalogViewOwner();
    if (!current()) return;
    if (
      !saved.principal ||
      identity.accountPrincipal !== true ||
      identity.owner !== saved.owner ||
      !sameVisit()
    ) {
      pendingPreferences = null;
      return;
    }
    await client.loadPreferences();
    if (!current()) return;
    pendingPreferences = null;
    if (sameVisit()) openPreferences(saved);
  } catch (error) {
    if (current() && !error.connectionClosed) pendingPreferences = null;
  }
}
window.addEventListener("codex:before-reconnect-reload", (event) => {
  if (
    !event.cancelable ||
    event.defaultPrevented ||
    state?.connection === "connected"
  )
    return;
  const saved = preferenceEditor
    ? preferenceEditor.snapshot()
    : pendingPreferences?.visit === preferenceVisit() && !editorOpenedSinceLoad
      ? pendingPreferences
      : null;
  if (!saved) return;
  try {
    if (!saved.principal || !/^[a-f0-9]{64}$/.test(saved.owner))
      throw new Error();
    const entry = window.navigation?.currentEntry?.id;
    if (!entry) throw new Error();
    const raw = JSON.stringify({ ...saved, entry });
    sessionStorage.setItem(pendingPreferencesKey, raw);
    queueMicrotask(() => {
      if (event.defaultPrevented) {
        try {
          if (sessionStorage.getItem(pendingPreferencesKey) === raw)
            sessionStorage.removeItem(pendingPreferencesKey);
        } catch {}
      }
    });
  } catch {
    event.preventDefault();
    if (preferenceEditor) {
      preferenceEditor.hold();
      preferenceEditor.sync();
    } else if (!$("discard-pending-preferences")) {
      const discard = button(
        "Discard unsaved preferences and reconnect",
        "secondary",
        () => {
          pendingPreferences = null;
          discard.remove();
          window.dispatchEvent(new Event("codex:retry-reconnect"));
        },
      );
      discard.id = "discard-pending-preferences";
      $("workspace").before(discard);
      discard.focus();
    }
  }
});
function openPreferences(initial) {
  // Save the visible passage before this dialog covers the reader during opt-in.
  if (duoLayout.canChoose) rememberDuoReading(true);
  editorOpenedSinceLoad = true;
  captureCatalogPosition();
  const node = $("dialog");
  const body =
    $("appearance-options").content.firstElementChild.cloneNode(true);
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
  const reload = button("Reload for update", "secondary", () => {
    if (sending.size) {
      return showError(
        new Error("Wait for the message to finish sending before reloading."),
      );
    }
    if (document.querySelector("form[data-unsent-response]")) {
      return showError(
        new Error("Submit or clear the unfinished answer before reloading."),
      );
    }
    try {
      if (sessionStorage.getItem("codex-web-token") !== token) {
        return showError(
          new Error(
            "This tab could not save its connection. Open the console from its launch link to update.",
          ),
        );
      }
      for (const [id, text] of drafts) {
        if (
          text !== null &&
          sessionStorage.getItem(`${draftPrefix}${id}`) !== text
        ) {
          return showError(
            new Error(
              "Save or send the draft that only exists in this tab before reloading.",
            ),
          );
        }
      }
    } catch {
      return showError(
        new Error(
          "This tab could not verify its saved drafts. Keep it open to preserve them.",
        ),
      );
    }
    const hasVolatileFiles =
      attachmentDrafts.hasVolatileFiles?.() ??
      [...attachmentDrafts.keys()].some((id) =>
        attachmentDrafts
          .get(id)
          .some(
            (file) => !file.missingInput && attachmentDrafts.isVolatile(file),
          ),
      );
    if (hasVolatileFiles) {
      return showError(
        new Error(
          "Send or remove attachments that only exist in this tab before reloading.",
        ),
      );
    }
    updateCatalogReload = window.navigation?.currentEntry?.id;
    location.reload();
  });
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
  preferenceEditor = editor;
  function identifyEditor() {
    const attempt = ++identityRequest;
    const current = () =>
      attempt === identityRequest &&
      preferenceEditor === editor &&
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
      appearanceDraft = undefined;
      applyTheme(current);
      applyInstallationName(current?.installationName);
      renderHeader(current);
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
      appearanceDraft = draft;
      applyTheme(current);
      applyInstallationName(draft.installationName ?? current.installationName);
      if (draft.desktopHeader || draft.mobileHeader || draft.resourceMounts) {
        renderHeader({
          ...current,
          resourceMounts: selected,
          desktopHeader: { ...current.desktopHeader, ...draft.desktopHeader },
          mobileHeader: { ...current.mobileHeader, ...draft.mobileHeader },
        });
      } else renderHeader(current);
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
    reload.hidden = !webUpdateAvailable;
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
  $("dialog-form").onsubmit = async (event) => {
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
      if (preferenceEditor === editor) preferenceEditor = null;
      try {
        sessionStorage.removeItem(pendingPreferencesKey);
      } catch {}
      if (held) window.dispatchEvent(new Event("codex:retry-reconnect"));
      appearanceDraft = undefined;
      applyTheme(state?.preferences);
      applyInstallationName(state?.preferences?.installationName);
      renderHeader(state?.preferences);
      client.syncHostResourcePolling();
    },
    { once: true },
  );
  sync();
  dialog("Preferences", body, [reload, retry, cancel, save]);
  refreshDialog = sync;
  client.syncHostResourcePolling();
}
$("preferences").onclick = openPreferences;
let directoryThreads,
  directoryNames,
  rowDirectorySuffixes,
  recentDirectoryNames;
function catalogDirectoryLabels() {
  if (directoryThreads === state.threads) return directoryNames;
  const paths = new Set();
  for (const { cwd } of state.threads) if (cwd) paths.add(cwd);
  directoryThreads = state.threads;
  recentDirectoryNames = undefined;
  if (
    directoryNames?.size !== paths.size ||
    ![...paths].every((path) => directoryNames.has(path))
  ) {
    directoryNames = directoryLabels(paths);
    rowDirectorySuffixes = distinctiveDirectorySuffixes(
      directoryNames,
      rowDirectorySuffixes,
    );
  }
  return directoryNames;
}
function catalogDirectories() {
  const labels = catalogDirectoryLabels();
  if (recentDirectoryNames) return recentDirectoryNames;
  const activity = new Map();
  for (const thread of state.threads) {
    const { cwd } = thread;
    if (cwd)
      activity.set(
        cwd,
        Math.max(activity.get(cwd) ?? -Infinity, recency(thread) ?? -Infinity),
      );
  }
  const paths = [...labels.keys()].sort(
    (a, b) => activity.get(b) - activity.get(a) || a.localeCompare(b),
  );
  recentDirectoryNames = new Map(paths.map((path) => [path, labels.get(path)]));
  return recentDirectoryNames;
}
function directorySeparator(path) {
  return /^(?:[a-z]:[/\\]|\\\\)/i.test(path) ? "\\" : "/";
}
// Use just enough of the path to distinguish checkouts with the same name.
function directoryLabels(paths) {
  const labels = new Map(), names = new Set(), repeated = new Set();
  for (const path of paths) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!name || name.includes("\\")) return directorySuffixLabels(paths);
    if (names.has(name)) repeated.add(name);
    else names.add(name);
    labels.set(path, name);
  }
  if (repeated.size) {
    const ambiguous = [...paths].filter(path => repeated.has(labels.get(path)));
    for (const [path, label] of directorySuffixLabels(ambiguous)) labels.set(path, label);
  }
  return labels;
}
function directorySuffixLabels(paths) {
  const counts = new Map();
  const suffixes = new Map();
  for (const path of paths) {
    const separator = directorySeparator(path);
    const candidates = [];
    let suffix = "";
    const parts = path.split(separator === "\\" ? /[/\\]/ : "/");
    for (const part of parts.filter(Boolean).reverse()) {
      suffix = suffix ? `${part}${separator}${suffix}` : part;
      candidates.push(suffix);
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
    suffixes.set(path, candidates);
  }
  return new Map(
    [...suffixes].map(([path, suffixes]) => [
      path,
      suffixes.find((suffix) => counts.get(suffix) === 1) ?? path,
    ]),
  );
}
let directoryGraphemes;
function sharedDirectoryPrefix(name, other = "") {
  if (name === other) return 0;
  let end = 0;
  while (end < name.length && name[end] === other[end]) end++;
  if (!end || end === name.length) return end;
  if (typeof Intl.Segmenter !== "function")
    return name.slice(0, end).search(/[^ ._-]*$/u);
  // CRLF is the only pair of ASCII characters in one grapheme.
  if (
    name.charCodeAt(end - 1) < 128 && name.charCodeAt(end) < 128 &&
    !(name[end - 1] === "\r" && name[end] === "\n")
  ) return end;
  directoryGraphemes ??= new Intl.Segmenter();
  return directoryGraphemes.segment(name).containing(end).index;
}
function directoryWordStart(name, difference) {
  const boundary = name.slice(0, difference).search(/[^ ._-]*$/u);
  // Keep a nearby word boundary. Long unbroken names start at the differing grapheme.
  return difference < name.length && difference - boundary <= 4
    ? boundary
    : difference;
}
function distinctiveDirectorySuffixes(labels, previous) {
  const siblings = new Map(),
    suffixes = new Map();
  for (const [path, label] of labels) {
    const separator = directorySeparator(path),
      at = label.indexOf(separator);
    if (at === -1) continue;
    // Keep the original separators when locating a suffix from its normalized label.
    const parts = [
      ...path.matchAll(separator === "\\" ? /[^/\\]+/g : /[^/]+/g),
    ];
    const first = parts.at(-label.split(separator).filter(Boolean).length);
    if (!first) continue;
    const tail = label.slice(at);
    if (!siblings.has(tail)) siblings.set(tail, []);
    siblings.get(tail).push({ path, component: first[0], start: first.index });
  }
  for (const group of siblings.values()) {
    if (group.length === 1) group[0].offset = 0;
    else {
      group.sort((a, b) =>
        a.component < b.component ? -1 : a.component > b.component ? 1 : 0,
      );
      const projected = new Set();
      let ambiguous = false;
      for (const [index, row] of group.entries()) {
        const difference = Math.max(
          sharedDirectoryPrefix(row.component, group[index - 1]?.component),
          sharedDirectoryPrefix(row.component, group[index + 1]?.component),
        );
        row.offset = directoryWordStart(row.component, difference);
        const text = row.component.slice(row.offset);
        if (projected.has(text)) ambiguous = true;
        projected.add(text);
        row.detail = row.offset;
      }
      if (ambiguous) {
        // Removing the same common prefix preserves differences between all siblings.
        const difference = sharedDirectoryPrefix(
          group[0].component,
          group.at(-1).component,
        );
        const offset = directoryWordStart(group[0].component, difference);
        for (const row of group) row.offset = offset;
      }
    }
    for (const row of group) {
      const suffix = row.path.slice(row.start + row.offset);
      const display = directoryPathText(suffix, row.path);
      // Beyond six characters the inner variant can be clipped even in a short phone label.
      const ending =
        row.detail - row.offset > 6 && display === suffix
          ? row.path.slice(row.start + row.detail)
          : undefined;
      const prior = previous?.get(row.path);
      suffixes.set(
        row.path,
        prior?.suffix === suffix &&
          prior.display === display &&
          prior.ending === ending
          ? prior
          : { suffix, display, ending },
      );
    }
  }
  return suffixes;
}
function directoryPathText(text, path = text) {
  // POSIX filenames can contain backslashes, control characters, and trailing spaces.
  if (!path.startsWith("/")) return text;
  return text.replace(/\\|\p{Cc}| +/gu, (part, index) => {
    if (part[0] === " ") {
      const next = text[index + part.length];
      return !next || next === "/" ? "\\x20".repeat(part.length) : part;
    }
    return (
      { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" }[part] ??
      `\\u${part.charCodeAt(0).toString(16).padStart(4, "0")}`
    );
  });
}
function rememberDirectoryFilter({ id, cwd }) {
  const previous = [...recentDirectoryFilters];
  recentDirectoryFilters.clear();
  recentDirectoryFilters.set(id, cwd);
  for (const [other, path] of previous) {
    if (recentDirectoryFilters.size === RECENT_DIRECTORY_LIMIT) break;
    if (other !== id && path !== cwd) recentDirectoryFilters.set(other, path);
  }
}
function exactDirectoryPath(path) {
  const root = path.match(/^(?:\/|[a-z]:[/\\]|\\\\[^\\/]+[\\/][^\\/]+)/i)?.[0];
  if (!root) return "";
  const windows = root !== "/";
  const separator = windows ? "\\" : "/";
  const parts = [];
  for (const part of path.slice(root.length).split(windows ? /[/\\]/ : "/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const prefix = windows ? root.replaceAll("/", "\\") : root;
  return (
    prefix +
    (parts.length && !prefix.endsWith(separator) ? separator : "") +
    parts.join(separator)
  );
}
function pickerNavigationRow(list, row, key) {
  switch (key) {
    case "ArrowUp":
      return row.previousElementSibling ?? row;
    case "ArrowDown":
      return row.nextElementSibling ?? row;
    case "Home":
      return list.firstElementChild;
    case "End":
      return list.lastElementChild;
    case "PageUp":
    case "PageDown": {
      const rows = list.children;
      const index = Array.prototype.indexOf.call(rows, row);
      const step = key === "PageUp" ? -1 : 1;
      return rows[scrollByPage(list, index, step, (i) => rows[i])];
    }
  }
}
function focusPickerChoice(event, choice) {
  event.preventDefault();
  choice.focus({ preventScroll: true });
  choice.scrollIntoView({
    block: "nearest",
    inline: "nearest",
    behavior: "instant",
  });
}
function directoryPathField(field, pathHint, initial) {
  function selectPath(path) {
    field.value = directoryPathText(path);
    setPathEscaping(field.value !== path);
  }
  function setPathEscaping(escaped) {
    pathHint.hidden = !escaped;
    if (pathHint.hidden) field.removeAttribute("aria-describedby");
    else field.setAttribute("aria-describedby", pathHint.id);
  }
  function workingDirectory() {
    const text = field.value;
    if (pathHint.hidden) return text;
    return text.replace(/\\(\\|n|t|r|x20|u[\da-fA-F]{4}|.?)/gu, (_, escape) => {
      if (escape.startsWith("u") && escape.length === 5) {
        const code = parseInt(escape.slice(1), 16);
        if (code && (code < 0xd800 || code > 0xdfff))
          return String.fromCharCode(code);
      }
      const decoded = {
        "\\": "\\",
        "n": "\n",
        "t": "\t",
        "r": "\r",
        "x20": " ",
      }[escape];
      if (decoded !== undefined) return decoded;
      throw new Error(
        "Invalid path escape. Write \\\\ for a literal backslash.",
      );
    });
  }
  pathHint.textContent = "Escaped path. Use \\\\ for a backslash, \\n, \\r or \\t for line breaks and tabs, \\x20 for a space, or \\uXXXX for Unicode.";
  selectPath(initial);
  let selectingAll = false;
  field.addEventListener("beforeinput", () => {
    selectingAll =
      field.selectionStart === 0 &&
      field.selectionEnd === field.value.length;
  });
  field.addEventListener("input", () => {
    if (selectingAll || !field.value.startsWith("/"))
      setPathEscaping(false);
    selectingAll = false;
  });
  return { select: selectPath, value: workingDirectory };
}

function directoryFieldRow(label, field, getPath, fallback, choose, enabled = () => true) {
  const row = el("div", "directory-field-row");
  const account = state.catalogAccount;
  const current = () => field.isConnected && $("dialog").open && state.connection === "connected"
    && state.catalogAccount === account && !field.readOnly && !field.disabled && enabled();
  const browse = button("Browse folders", "secondary", async () => {
    if (browse.disabled || !current()) return;
    browse.disabled = true;
    try {
      const picker = hostDirectoryPicker ?? await loadDirectoryPicker();
      if (!current()) return;
      let path;
      try { path = getPath(); } catch { /* A partially edited path can still be replaced by browsing. */ }
      picker.open(browse, (path && exactDirectoryPath(path) && path) || fallback || null, choose, current);
    } catch (error) {
      if (current()) showError(error);
    } finally {
      browse.disabled = false;
    }
  });
  browse.setAttribute("aria-haspopup", "dialog");
  browse.setAttribute("aria-controls", "host-directory-dialog");
  row.append(label, browse);
  return row;
}

function recentDirectories(field, choose, forFilter = false, showFullPaths = false) {
  let directories = forFilter ? null : catalogDirectories();
  const section = el("section", "recent-directories");
  if (forFilter) section.classList.add("directory-filter-choices");
  const heading = el("div", "directory-heading");
  const fullPaths = el("input");
  fullPaths.type = "checkbox";
  fullPaths.checked = showFullPaths;
  section.classList.toggle("full-paths", showFullPaths);
  const label = el("label");
  label.append(fullPaths, "Full paths");
  heading.append(el("h3", "", "Recent directories"), label);
  const list = el("div", "directory-choices");
  const empty = el("p", "", "No matching directories in the loaded sessions.");
  section.append(heading, list, empty);
  function keepDirectoryPosition(update) {
    const top = list.getBoundingClientRect().top;
    const anchor =
      list.scrollTop > 0 &&
      [...list.children].find(
        (row) => row.getBoundingClientRect().bottom > top,
      );
    if (!anchor) return update();
    const offset = anchor.getBoundingClientRect().top - top;
    update();
    const row = anchor.isConnected
      ? anchor
      : [...list.children].find((node) => node.value === anchor.value);
    if (!row) return;
    const target = -offset >= row.offsetHeight ? 0 : offset;
    list.scrollTop +=
      row.getBoundingClientRect().top -
      list.getBoundingClientRect().top -
      target;
  }
  fullPaths.onchange = () =>
    keepDirectoryPosition(() =>
      section.classList.toggle("full-paths", fullPaths.checked),
    );
  fullPaths.onkeydown = (event) => {
    if (event.key !== "Enter" || isCompositionKey(event)) return;
    event.preventDefault();
    if (
      !event.repeat &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    )
      fullPaths.click();
  };
  const sync = () => {
    if (!directories) {
      section.hidden = true;
      return;
    }
    const query = field.value.toLowerCase();
    const focused =
      list.contains(document.activeElement) && document.activeElement.value;
    const choices = [];
    for (const [path, name] of directories) {
      const displayPath = directoryPathText(path);
      if (
        !path.toLowerCase().includes(query) &&
        !displayPath.toLowerCase().includes(query)
      )
        continue;
      choices.push({
        key: path,
        version: name,
        build() {
          const pick = button("", "directory-choice", () => choose(path));
          pick.value = path;
          pick.setAttribute("aria-label", displayPath);
          pick.title = displayPath;
          pick.append(
            icon("folder"),
            el("strong", "", directoryPathText(name, path)),
          );
          if (name !== path) pick.append(el("small", "", displayPath));
          return pick;
        },
        update(pick) {
          const current = forFilter
            ? path === catalogDirectory
            : displayPath === field.value;
          if (current !== pick.hasAttribute("aria-current")) {
            if (current) pick.setAttribute("aria-current", "true");
            else pick.removeAttribute("aria-current");
          }
        },
      });
    }
    reconcile(list, choices);
    label.hidden = !list.childElementCount;
    empty.hidden = Boolean(list.childElementCount);
    section.hidden =
      !list.childElementCount &&
      (!forFilter || Boolean(exactDirectoryPath(field.value)));
    if (focused && document.activeElement?.value !== focused) {
      const pick = [...list.children].find((node) => node.value === focused);
      (pick || field).focus({ preventScroll: true });
    }
  };
  field.addEventListener("input", sync);
  field.addEventListener("keydown", (event) => {
    if (
      event.key === "ArrowDown" &&
      !isCompositionKey(event) &&
      list.firstElementChild
    ) {
      event.preventDefault();
      list.firstElementChild.focus();
    }
  });
  list.onkeydown = (event) => {
    if (isCompositionKey(event)) return;
    if (["Home", "End", "PageUp", "PageDown"].includes(event.key)) {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.target.parentElement !== list
      )
        return;
      focusPickerChoice(
        event,
        pickerNavigationRow(list, event.target, event.key),
      );
      return;
    }
    const next =
      event.key === "ArrowUp"
        ? (event.target.previousElementSibling ?? field)
        : event.key === "ArrowDown"
          ? event.target.nextElementSibling
          : null;
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };
  sync();
  return {
    section,
    update(paths) {
      if (directories === paths) return;
      directories = paths;
      keepDirectoryPosition(sync);
    },
  };
}
function showContinueDirectoryDialog({
  thread, account, current, prepare, confirm, onCreated, initialDirectory = "",
}) {
  if (!current() || document.querySelector("dialog[open]") || !thread?.id || !thread.cwd) return;
  const modal = $("dialog"), form = $("dialog-form");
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
  refreshDialog = () => {
    if (!attached()) return;
    if (!current()) modal.close();
    else updateChoices(catalogDirectories());
  };
  clearReview();
  field.focus();
}

function selectDirectory(path) {
  reconnectFilter = null;
  unverifiedDirectory = "";
  catalogDirectory = path;
  pendingDirectoryFilter = path;
  catalogOptions = null;
  $("dialog").close();
  renderCatalog();
  $("filter-directory").focus();
}
function sameViewFilters(a, b) {
  return (
    a.filter === b.filter &&
    a.color === b.color &&
    a.directory === b.directory &&
    a.draftsWithAttachments === b.draftsWithAttachments
  );
}
$("saved-views").onclick = () => {
  // A new account can arrive before its scheduled catalog render.
  renderCatalog();
  const account = state.catalogAccount;
  const currentFilters = () => ({
    filter,
    color: catalogColor,
    directory: catalogDirectory,
    draftsWithAttachments: filter === "drafts" && draftsWithAttachments,
  });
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
  const body =
    $("saved-view-options").content.firstElementChild.cloneNode(true);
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
        if (!currentChoice || view.name === lastAppliedViewName)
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
  async function run(action, view, newName) {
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
      else result = await client.listCatalogViews();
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
        if (lastAppliedViewName === view.name) lastAppliedViewName = newName;
        editName(null);
      }
      if (syncFilterOwner(owner)) renderCatalog();
      current = currentFilters();
      if (
        lastAppliedViewName &&
        !result.views.some((v) => v.name === lastAppliedViewName)
      )
        lastAppliedViewName = null;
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
        reconnectFilter = null;
        filter = view.filter;
        catalogColor = view.color;
        pendingDirectoryFilter = catalogDirectory = view.directory;
        draftsWithAttachments = view.draftsWithAttachments;
        checkClearedDrafts = false;
        setCatalogQuery("");
        lastAppliedViewName = latest.name;
        modal.close();
        renderCatalog();
        $("saved-views").focus({ preventScroll: true });
        return;
      }
      if (action === "save") name.value = "";
      if (action === "list" && savedViewFailure?.owner === owner) {
        notice.textContent = savedViewFailure.message;
        savedViewFailure = null;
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
          savedViewFailure = { owner, message: error.message };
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
    if (clearSavedViewPicker !== clearPicker) return;
    clearSavedViewPicker = null;
    if (body.parentElement !== $("dialog-body")) return;
    if (modal.open) modal.close();
    body.remove();
    $("dialog-actions").replaceChildren();
    if (form.onsubmit === submitView) form.onsubmit = null;
  }
  clearSavedViewPicker = clearPicker;
  modal.addEventListener("close", () => {
    if (!modal.open) clearPicker();
  }, { once: true });
  dialog("Saved views", body, [retry, close], account);
  const title = $("dialog-title");
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
  void run("list");
};
$("clear-directory").onclick = () => selectDirectory("");
$("filter-directory").onclick = () => {
  const account = state.catalogAccount;
  const choose = (path) => {
    if (account === state.catalogAccount) selectDirectory(path);
  };
  const field = el("input", "answer-field");
  field.type = "search";
  field.setAttribute("aria-label", "Find a directory");
  field.placeholder = "Directory name or full path…";
  field.autocomplete = "off";
  field.setAttribute("autocapitalize", "none");
  field.spellcheck = false;
  const body = el("div");
  const { section: choices, update } = recentDirectories(field, choose, true);
  body.append(directoryFieldRow(field, field, () => field.value, catalogDirectory, choose), choices);
  const cancel = button("Cancel", "secondary", () => $("dialog").close());
  const apply = el("button", "primary", "Filter");
  apply.type = "submit";
  function selectedPath() {
    const matches = choices.querySelectorAll(".directory-choice");
    for (const choice of matches) {
      if (choice.value === field.value) return choice.value;
    }
    const path = exactDirectoryPath(field.value);
    if (path) return path;
    return field.value && matches.length === 1 ? matches[0].value : "";
  }
  const sync = () => {
    apply.disabled = !selectedPath();
  };
  field.addEventListener("input", sync);
  sync();
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    const path = selectedPath();
    if (path) choose(path);
  };
  dialog("Filter by working directory", body, [cancel, apply], account);
  refreshDialog = () => {
    if (state.connection !== "connected" || state.catalogStatus !== "ready")
      return;
    refreshDialog = null;
    const showChoices = () => {
      const loaded = catalogDirectories();
      const recent = [...recentDirectoryFilters.values()].filter(Boolean);
      update(
        recent.length
          ? directoryLabels(new Set([...recent, ...loaded.keys()]))
          : loaded,
      );
      sync();
    };
    showChoices();
    const ids = [...recentDirectoryFilters]
      .filter(([, path]) => !path)
      .map(([id]) => id);
    if (!ids.length) return;
    void client.recentDirectoryRows(ids).then((rows) => {
      if (
        !rows.length ||
        !choices.isConnected ||
        !$("dialog").open ||
        account !== state.catalogAccount
      )
        return;
      for (const { id, cwd } of rows)
        if (recentDirectoryFilters.has(id)) recentDirectoryFilters.set(id, cwd);
      const seen = new Set();
      for (const [id, cwd] of recentDirectoryFilters) {
        if (cwd && seen.has(cwd)) recentDirectoryFilters.delete(id);
        else if (cwd) seen.add(cwd);
      }
      showChoices();
    });
  };
  refreshDialog();
};
function editDialog(mode, target = state?.thread, project, terminalFolderFinished) {
  const sideArchive = mode === "archive-side";
  if (sessionWindow && mode !== "rename" && !sideArchive) return;
  const id = target?.id;
  const parentId = state?.mainId;
  const account = state.catalogAccount;
  const creating = mode === "create";
  const archiving = mode === "archive" || sideArchive;
  const title = creating
    ? "New session"
    : sideArchive
      ? "Archive side conversation?"
      : archiving
        ? "Archive session?"
        : "Rename session";
  let field, body, summary, pathHint;
  let pathInput;

  if (archiving) {
    body = el(
      "p",
      "",
      sideArchive
        ? `Archive “${sideTitle(target)}” and any sessions it spawned? It will leave this session’s side-chat list.`
        : `Archive “${threadTitle(target)}” and its spawned child sessions? They will leave the session list. Restoring a session also restores previously archived sessions it spawned.`,
    );
    if (sideArchive) {
      const label = sideTitle(target).toLocaleLowerCase();
      if (state.sideChats.some((chat) => chat.id !== id && sideTitle(chat).toLocaleLowerCase() === label)) {
        const identity = el("bdi", "side-chat-id", `ID ${id}`);
        identity.dir = "ltr";
        body.append(identity);
      }
    }
  } else {
    body = el(
      "label",
      "",
      creating ? "Working directory (optional)" : "Session name",
    );
    field = el("input", "answer-field");
    field.required = !creating;
    field.autocomplete = "off";
    if (creating) {
      field.placeholder = "Use the launch directory";
      pathHint = el("small");
      pathHint.id = "create-directory-hint";
      pathInput = directoryPathField(field, pathHint, target?.cwd ?? "");
      field.spellcheck = false;
      field.setAttribute("autocapitalize", "none");
    } else
      field.value =
        sideSelected() && target?.id === state.selectedId
          ? selectedSideTitle()
          : threadTitle(target, "");
    body.append(field);
    if (creating) {
      const label = body;
      const advanced = el("details", "new-session-options");
      const summaryLabel = el("label", "", "Reasoning summaries");
      summary = el("select", "answer-field");
      summary.append(new Option("Use configured default", ""));
      for (const name of ["Auto", "Concise", "Detailed", "None"])
        summary.append(new Option(name, name.toLowerCase()));
      const hint = el(
        "small",
        "",
        "Applies to this session when the model supports summaries.",
      );
      hint.id = "new-session-summary-hint";
      summary.setAttribute("aria-describedby", hint.id);
      summaryLabel.append(summary);
      advanced.append(
        el("summary", "", "Advanced options"),
        summaryLabel,
        hint,
      );
      body = el("div");
      if (project) {
        const projectRow = el("p", "create-project-name");
        const name = el("bdi", "", project.label);
        name.title = project.id;
        projectRow.append(icon("folder"), el("span", "", "Project"), name);
        body.append(projectRow);
      }
      const chooseFolder = path => {
        pathInput.select(path);
        field.dispatchEvent(new Event("input"));
        submit.focus({ preventScroll: true });
      };
      body.append(
        directoryFieldRow(label, field, pathInput.value, target?.cwd, chooseFolder, () => !pending),
        pathHint,
        recentDirectories(field, chooseFolder).section,
        advanced,
      );
    }
  }
  const cancel = button("Cancel", "secondary", () => $("dialog").close());
  const submit = el(
    "button",
    archiving ? "secondary danger" : "primary",
    creating ? "Create session" : archiving ? "Archive" : "Save name",
  );
  submit.type = "submit";
  let pending = false;
  const ownsDialog = () =>
    body.parentElement === $("dialog-body") && $("dialog").open;
  let folderCheck;
  if (terminalFolderFinished) {
    field.addEventListener("input", () => folderCheck?.abort());
    $("dialog").addEventListener("close", () => {
      folderCheck?.abort();
      if (!$("dialog").open && account === state.catalogAccount && body.parentElement === $("dialog-body"))
        terminalFolderFinished?.(false);
    }, { once: true });
  }
  $("dialog-form").onsubmit = async (event) => {
    event.preventDefault();
    if (pending || account !== state.catalogAccount) return;
    pending = true;
    submit.disabled = true;
    try {
      if (!creating && !sideArchive && !sessionById(id))
        throw new Error("This session is no longer available.");
      if (creating) {
        let cwd = pathInput.value();
        if (terminalFolderFinished && cwd === target.cwd) {
          const check = new AbortController();
          const value = field.value;
          const current = () =>
            !check.signal.aborted && ownsDialog() && account === state.catalogAccount && field.value === value;
          folderCheck = check;
          try {
            const directory = await fileRequest("directories", { path: cwd }, { signal: check.signal });
            if (typeof directory.path !== "string" || !directory.path)
              throw new Error("The session host returned an invalid directory.");
            cwd = directory.path;
          } catch (error) {
            if (!current()) return;
            // Hosts without directory browsing still support ordinary session creation.
            if (error.status !== 501) throw error;
          } finally {
            folderCheck = undefined;
          }
          if (!current()) return;
        }
        const created = await client.createSession(cwd, {
          summary: summary.value,
          projectId: project?.id,
        });
        if (!created || created !== state.selectedId) return;
        updateUrl(created);
        const unconfirmed = project && state.thread?.projectId !== project.id;
        if (terminalFolderFinished) {
          terminalFolderFinished(true);
          terminalFolderFinished = undefined;
        }
        if (ownsDialog()) $("dialog").close();
        requestAnimationFrame(() => {
          if (account !== state.catalogAccount || created !== state.selectedId)
            return;
          $("message").focus();
          if (unconfirmed)
            showError("Session created. Codex did not confirm its project.");
        });
        return;
      } else if (sideArchive) {
        await client.archiveSideConversation(parentId, id);
      } else if (archiving) {
        await client.archiveSession(id);
        if (
          !state.selectedId &&
          new URL(location.href).searchParams.get("thread") === id
        )
          updateUrl(null, true);
      } else {
        if (!field.value.trim()) throw new Error("Enter a session name.");
        await client.renameSession(field.value.trim(), id);
      }
      if (ownsDialog()) $("dialog").close();
      if (sideArchive && state.mainId === parentId) {
        rowFeedback("Side conversation archived");
        if (
          sideChooserFor === parentId &&
          document.activeElement === document.body
        ) {
          sideChoiceLost = true;
          (sideFilter.hidden ? $("close-side-chooser") : sideFilter).focus({ preventScroll: true });
        }
      }
    } catch (error) {
      if (ownsDialog()) showError(error);
    } finally {
      pending = false;
      submit.disabled = false;
    }
  };
  const list = $("session-list");
  if (
    mode === "rename" &&
    list.contains(document.activeElement) &&
    document.activeElement.closest(".session-entry")?.id ===
      `session-entry-${id}`
  ) {
    const order = [...renderedLists.get(list).keys()];
    const scope = catalogReturnScope();
    const connection = batchConnection;
    const selected = state.selectedId;
    const modal = $("dialog");
    modal.addEventListener(
      "close",
      () => {
        const focused = document.activeElement;
        if (
          (focused !== document.body && !modal.contains(focused)) ||
          document.querySelector("dialog[open]") ||
          body.parentElement !== $("dialog-body") ||
          connection !== batchConnection ||
          selected !== state.selectedId ||
          scope !== catalogReturnScope() ||
          !$("catalog").clientHeight
        )
          return;
        // A rename acknowledgment can precede the frame that returns its row to the filter.
        renderCatalog();
        const next = catalogFocusTarget(list, order, id);
        next?.focus({ preventScroll: true });
        if (next && !catalogControlInView(next))
          next.scrollIntoView({ block: "nearest" });
      },
      { once: true },
    );
  }
  dialog(title, body, [cancel, submit], account);
  if (sideArchive) {
    cancel.focus({ preventScroll: true });
    refreshDialog = () => {
      const available =
        state.mainId === parentId &&
        state.sideStorage === "attached" &&
        state.sideChats.some((chat) => chat.id === id);
      if (!pending && !available) $("dialog").close();
      else submit.disabled = pending || !canArchiveSide();
    };
  }
}
$("new-session").onclick = () =>
  editDialog("create", { cwd: catalogDirectory });
function canRenameTitle() {
  const side = sideSelected();
  return (
    state?.connection === "connected" &&
    Boolean(state.selectedId) &&
    !state.loadingThread &&
    !state.sessionUnavailable &&
    state.thread?.id === state.selectedId &&
    (!side || state.sideStorage === "attached") &&
    ((!sessionWindow && !side) || state.thread?.canAcceptDirectInput !== false)
  );
}
$("rename-title").onclick = () => {
  if (canRenameTitle()) editDialog("rename", state.thread);
};
async function forkSelectedSession(lastTurnId, parent) {
  const id = await client.forkSession(lastTurnId, parent);
  if (!id || id !== state.selectedId) return false;
  updateUrl(id);
}
function savedDirectoryRequest(key) {
  if (directoryRequests.has(key)) return directoryRequests.get(key);
  let value = history.state?.[key];
  try {
    value ??= JSON.parse(sessionStorage.getItem(key) ?? "null");
  } catch {}
  if (value && sessionIdPattern.test(value.operationId) &&
      typeof value.destinationCwd === "string" && value.destinationCwd &&
      typeof value.sourceCwd === "string" && value.sourceCwd &&
      ["fork", "start"].includes(value.mode)) {
    directoryRequests.set(key, value);
    return value;
  }
  return null;
}
function rememberDirectoryRequest(key, preview) {
  if (!sessionIdPattern.test(preview.operationId))
    throw new Error("Codex returned an invalid directory request.");
  const { operationId, sourceCwd, destinationCwd, mode } = preview;
  const record = { operationId, sourceCwd, destinationCwd, mode };
  directoryRequests.set(key, record);
  try { sessionStorage.setItem(key, JSON.stringify(record)); }
  catch {
    try { history.replaceState({ ...history.state, [key]: record }, ""); } catch {}
  }
}
function forgetDirectoryRequest(key, operationId) {
  if (savedDirectoryRequest(key)?.operationId !== operationId) return;
  directoryRequests.delete(key);
  try { sessionStorage.removeItem(key); } catch {}
  if (history.state?.[key]) {
    const remaining = { ...history.state };
    delete remaining[key];
    try { history.replaceState(remaining, ""); } catch {}
  }
}
function directoryActionAvailable(id) {
  return !accountResetting && !draftScope.pending && client.canContinueDirectory(id);
}
async function continueInDirectory(thread, initialDirectory = "") {
  const id = thread?.id;
  const scope = id && client.directoryScope(id);
  const current = () => scope?.current() && !accountResetting && !draftScope.pending;
  if (!current() || !directoryActionAvailable(id) ||
      (sending.has(id) && sending.get(id) !== "command"))
    throw new Error("Open an idle primary session with no queued messages to change directories.");
  const account = state.catalogAccount;
  const modal = $("dialog");
  const identity = await readDraftIdentity();
  if (!current() || modal.open) return false;
  if (typeof identity?.owner !== "string" || !/^[a-f0-9]{64}$/.test(identity.owner))
    throw new Error("Codex could not verify the session owner. Reconnect and try again.");
  const key = `codex-pending-directory:${identity.owner}:${id}`;
  const reportHere = (error) => { if (current()) showError(error); };
  async function openCreated(result, operationId) {
    if (!current()) return;
    try {
      if (await scope.open(result)) {
        updateUrl(result.threadId);
        forgetDirectoryRequest(key, operationId);
      } else if (current()) {
        throw new Error("The new session could not be opened. Check the directory request again.");
      }
    } catch (error) { reportHere(error); }
  }
  const pending = savedDirectoryRequest(key);
  if (pending) {
    const pendingId = pending.operationId;
    const status = await scope.status(pendingId);
    if (!current() || savedDirectoryRequest(key)?.operationId !== pendingId || modal.open) return false;
    const matches = status?.threadId === id && status.sourceCwd === pending.sourceCwd &&
      status.destinationCwd === pending.destinationCwd && status.mode === pending.mode;
    if (matches && status.state === "completed" && status.replacement?.sourceThreadId === id &&
        sessionIdPattern.test(status.replacement.threadId) && status.replacement.threadId !== id &&
        status.replacement.cwd === pending.destinationCwd && status.replacement.mode === pending.mode) {
      const body = el("div");
      body.append(el("p", "", "Your session was created in this directory."),
        el("bdi", "directory-path", directoryPathText(status.replacement.cwd)));
      dialog("Directory request", body, [
        button("Stay here", "secondary", () => {
          if (current()) forgetDirectoryRequest(key, pendingId);
          modal.close();
        }),
        button("Open new session", "primary", () => {
          modal.close();
          void openCreated(status.replacement, pendingId);
        }),
      ], account);
      refreshDialog = () => { if (!current() && modal.open) modal.close(); };
      return true;
    }
    if (!matches || !["ready", "failed"].includes(status?.state)) {
      const waiting = status?.state === "pending";
      const message = waiting ? "Codex is still processing this directory request."
        : "Codex could not verify the outcome. Check the session list before starting another request.";
      const check = button("Check again", "primary", () => {
        modal.close();
        if (current()) void continueInDirectory(thread, initialDirectory).catch(reportHere);
      });
      const close = button("Close", "secondary", () => modal.close());
      const dismiss = button("Dismiss request", "secondary", () => {
        if (current()) forgetDirectoryRequest(key, pendingId);
        modal.close();
      });
      dialog("Directory request", el("p", "", message), waiting ? [close, check] : [close, dismiss, check], account);
      refreshDialog = () => { if (!current() && modal.open) modal.close(); };
      return true;
    }
    forgetDirectoryRequest(key, pendingId);
  }
  if (!current() || !client.canContinueDirectory(id)) return false;
  let confirmedId;
  showContinueDirectoryDialog({
    thread, account, initialDirectory,
    current: () => current() && client.canContinueDirectory(id),
    prepare: scope.prepare,
    async confirm(preview, trustDirectory) {
      confirmedId = preview.operationId;
      rememberDirectoryRequest(key, preview);
      try {
        const result = await scope.confirm(confirmedId, trustDirectory);
        if (trustDirectory && result?.state === "review")
          forgetDirectoryRequest(key, confirmedId);
        return result;
      } catch (error) {
        if (error.code === -32602) forgetDirectoryRequest(key, confirmedId);
        throw error;
      }
    },
    onCreated: (result) => void openCreated(result, confirmedId),
  });
  return true;
}
function visitSessionOrigin(control, child, kind) {
  const target = client.sessionOrigin(kind);
  if (target) busy(control, () => openSessionOrigin(child, kind, target));
}
async function openSessionOrigin(child, kind, target, fromList = false) {
  if (!fromList && state.selectedId !== child) return;
  const attempt = ++linkActivation;
  const account = state.catalogAccount;
  const route = location.href;
  const samePage = () =>
    attempt === linkActivation &&
    route === location.href &&
    !document.querySelector("dialog[open]");
  const childVisit = client.sessionVisit(fromList ? state.selectedId : child);
  const scope = fromList && catalogReturnScope();
  const current = () =>
    samePage() && childVisit() && !draftScope.pending && !accountResetting &&
    (fromList
      ? $("row-menu").hidden && sessionSelection.count === 1 &&
        sessionSelection.selectedIds[0] === child && scope === catalogReturnScope() &&
        $(`session-entry-${child}`)?.getClientRects().length > 0
      : client.sessionOrigin(kind) === target);
  const progress = setTimeout(() => {
    if (current()) rowFeedback(`Finding the ${kind} session…`);
  }, 350);
  try {
    const bookmark = rememberCatalogRow(fromList ? child : target);
    if (fromList && bookmark) {
      bookmark.destination = target;
      if (bookmark.bookmark) bookmark.bookmark.destination = target;
    }
    const opened = await client.openSessionOrigin(kind, target, current, fromList ? child : null);
    if (
      opened &&
      attempt === linkActivation &&
      account === state.catalogAccount &&
      route === location.href &&
      state.thread?.id === target
    ) {
      pendingCatalogReturn = null;
      catalogReturn = bookmark;
      updateUrl(target);
    }
  } catch (error) {
    if (samePage() && childVisit()) throw error;
  } finally {
    clearTimeout(progress);
  }
}
async function reviewCatalogFailure(id, revision) {
  if (
    !revision ||
    revision.account !== state.catalogAccount ||
    reviewableFailureId(sessionById(id)) !== revision.turnId
  )
    return;
  if (
    state.mainId !== id ||
    state.selectedId !== id ||
    state.thread?.id !== id ||
    state.loadingThread
  ) {
    const opening = openThread(id);
    const activation = linkActivation;
    await opening;
    if (activation !== linkActivation) return;
  }
  const visit = client.sessionVisit(id);
  const current = () =>
    visit() &&
    revision.account === state.catalogAccount &&
    state.thread?.id === id &&
    !state.loadingThread &&
    !document.querySelector("dialog[open]");
  if (!current()) return;
  const turn = () => checkpointTurns().find((t) => t.id === revision.turnId);
  try {
    if (!turn()) await client.locateTurn(id, revision.turnId, null, current);
    if (!current()) return;
    const failed = turn();
    if (failed?.status === "failed")
      showConversationRecovery(failed.id, conversationBlock(failed.error));
    else showError("This failed turn is no longer available in the session.");
  } catch (error) {
    if (current()) showError(error);
  }
}

function checkpointTurns() {
  return state.historyTurn ? [state.historyTurn, ...state.turns] : state.turns;
}
function checkpointText(prompt) {
  return prompt.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function recoveryContents(turn) {
  const contents = [];
  for (const item of turn.items ?? []) {
    if (item.type === "reasoning") continue;
    if (item.type === "userMessage") {
      if (parseQuestionReply(item)) {
        contents.push(["Question response", ""]);
        continue;
      }
      const text = (item.content ?? [])
        .map((part) =>
          part.type === "text"
            ? part.text
            : part.name ||
              (part.type === "localImage"
                ? part.path
                : readableType(part.type)),
        )
        .filter(Boolean)
        .join("\n");
      contents.push(["You", text]);
    } else if (item.type === "agentMessage") {
      contents.push(["Assistant", fullCatalogMessageText(item, false)]);
    } else if (item.type === "commandExecution") {
      contents.push([
        "Command",
        [item.command, item.aggregatedOutput].filter(Boolean).join("\n"),
      ]);
    } else if (item.type === "fileChange") {
      contents.push([
        "Files",
        (item.changes ?? [])
          .flatMap((change) => [change.path, change.diff])
          .filter(Boolean)
          .join("\n"),
      ]);
    } else if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
      const parts = item.result?.content ?? item.contentItems;
      const output = Array.isArray(parts)
        ? parts
            .map((part) => part?.text)
            .filter((text) => typeof text === "string")
        : [];
      contents.push([
        "Tool",
        [toolTitle(item), item.error?.message, ...output]
          .filter(Boolean)
          .join("\n"),
      ]);
    } else if (
      item.type === "functionCallOutput" &&
      !isQuestionOutput(item) &&
      typeof item.output === "string"
    ) {
      contents.push(["Tool output", item.output]);
    } else {
      contents.push([toolLabel(item), toolTitle(item)]);
    }
  }
  return contents;
}

function fitRecoveryReader(excerpt) {
  const groupHeight = excerpt.parentElement.getBoundingClientRect().height;
  const readerHeight = excerpt.getBoundingClientRect().height;
  const controlsHeight = groupHeight - readerHeight;
  const available = Math.max(
    1,
    Math.floor($("dialog-body").clientHeight - controlsHeight),
  );
  excerpt.style.setProperty("--recovery-reader-space", `${available}px`);
}

function showExpandedRecoveryText(excerpt, text, needle, label) {
  if (!needle) {
    excerpt.textContent = text;
    fitRecoveryReader(excerpt);
    excerpt.parentElement.scrollIntoView({ block: "nearest" });
    return;
  }
  const { starts, ends } = literalSearchRanges(text, needle);
  const total = starts.length;
  let current = 0,
    position,
    controls;
  function show(index, opening = false) {
    current = (index + total) % total;
    const start = starts[current],
      end = ends[current];
    excerpt.replaceChildren();
    appendSearchMatch(excerpt, [
      text.slice(0, start),
      text.slice(start, end),
      text.slice(end),
    ]);
    if (position) position.textContent = `${current + 1} of ${total}`;
    if (opening) {
      fitRecoveryReader(excerpt);
      excerpt.parentElement.scrollIntoView({ block: "nearest" });
    }
    excerpt
      .querySelector("mark")
      .scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  if (total > 1) {
    controls = el("span", "recovery-matches");
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", `Search matches (${label})`);
    position = el("span");
    position.setAttribute("role", "status");
    controls.append(position);
    for (const [name, direction, step] of [
      ["Previous match", "arrow-up", -1],
      ["Next match", "arrow-down", 1],
    ]) {
      const move = button("", "icon-button", () => show(current + step));
      move.title = name;
      move.setAttribute("aria-label", name);
      move.setAttribute("aria-controls", excerpt.id);
      move.append(icon(direction));
      controls.append(move);
    }
    excerpt.before(controls);
  }
  show(0, true);
  return controls;
}

function appendRecoveryText(preview, label, value, pattern, index) {
  const text = value || "";
  const parts = pattern && catalogMatchParts(text, pattern, "words");
  const summary = text.length > 1600 ? text.slice(0, 1600) + "…" : text;
  const truncated = parts ? parts.join("") !== text : summary !== text;
  const heading = el("strong", "", label);
  if (pattern) markCatalogMatch(heading, label, pattern);
  const excerpt = el("pre");
  excerpt.id = "recovery-text-" + index;
  const showExcerpt = () => {
    excerpt.replaceChildren();
    if (parts) appendSearchMatch(excerpt, parts);
    else excerpt.textContent = summary;
  };
  showExcerpt();
  if (!truncated) {
    if (parts) {
      const { starts, ends } = literalSearchRanges(text, parts[1]);
      if (starts.length > 1) {
        excerpt.replaceChildren();
        let offset = 0;
        for (const [i, start] of starts.entries()) {
          excerpt.append(
            text.slice(offset, start),
            el("mark", "", text.slice(start, ends[i])),
          );
          offset = ends[i];
        }
        excerpt.append(text.slice(offset));
      }
    }
    preview.append(heading, excerpt);
    return;
  }

  const group = el("div", "recovery-content");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  let controls;
  const toggle = button("Show full text", "secondary", () => {
    const expand = toggle.getAttribute("aria-expanded") === "false";
    if (expand) {
      excerpt.classList.add("recovery-full-text");
      excerpt.tabIndex = 0;
      excerpt.setAttribute("role", "region");
      excerpt.setAttribute("aria-label", `Full text (${label})`);
      controls = showExpandedRecoveryText(excerpt, text, parts?.[1], label);
    } else {
      controls?.remove();
      excerpt.classList.remove("recovery-full-text");
      excerpt.removeAttribute("tabindex");
      excerpt.removeAttribute("role");
      excerpt.removeAttribute("aria-label");
      showExcerpt();
      toggle.scrollIntoView({ block: "nearest" });
    }
    toggle.setAttribute("aria-expanded", String(expand));
    toggle.textContent = expand ? "Show excerpt" : "Show full text";
  });
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", excerpt.id);
  group.append(heading, toggle, excerpt);
  preview.append(group);
}

function showConversationRecovery(reportedId, block) {
  const owner = state.selectedId;
  if (!owner || state.thread?.id !== owner) return;
  const visit = client.sessionVisit(owner, { allowOffline: true });
  const modal = $("dialog"),
    body = el("div", "checkpoint-dialog recovery-dialog");
  const filter = el("input", "answer-field");
  filter.type = "search";
  const filterLabel = el("label", "", "Find text in history");
  filterLabel.append(filter);
  const select = el("select", "answer-field");
  const selectLabel = el("label", "", "First turn to exclude");
  selectLabel.append(select);
  const preview = el("div", "recovery-preview"),
    status = el("p");
  preview.id = "recovery-preview";
  const itemFilter = el("label", "recovery-item-filter");
  const matchesOnly = el("input");
  matchesOnly.type = "checkbox";
  matchesOnly.checked = true;
  matchesOnly.setAttribute("aria-controls", preview.id);
  const matchCount = el("span");
  itemFilter.append(matchesOnly, matchCount);
  itemFilter.hidden = true;
  status.setAttribute("role", "status");
  if (block) {
    body.append(
      el("code", "", "conversation_blocked"),
      el(
        "p",
        "",
        block.field
          ? "Review the reported field and the conversation leading up to the error."
          : "The provider did not identify a specific message. Review the saved turns to choose where to resume.",
      ),
    );
    if (block.field)
      body.append(
        el("strong", "", "Provider field"),
        el("code", "", block.field),
      );
    if (block.detail)
      body.append(
        el("strong", "", "Provider detail"),
        el("p", "", block.detail),
      );
  }
  const earlierMatches = new Map();
  const owns = () =>
    modal.open &&
    body.parentElement === $("dialog-body") &&
    state.thread?.id === owner &&
    !state.loadingThread &&
    visit();
  const queryText = () => filter.value.trim().toLowerCase();
  let source,
    skipToReport,
    scan,
    run,
    boundaryLookup,
    progress = "";
  function stopSearch() {
    run?.abort();
    run = null;
    boundaryLookup?.abort();
    boundaryLookup = null;
  }
  function historySource() {
    if (!source) {
      source = client.recoveryHistorySource(owner);
      // A turn opened from a link can sit before a gap in the loaded history.
      skipToReport = Boolean(reportedId && !state.turns.some((turn) => turn.id === reportedId));
    }
    return source;
  }
  const isBlocked = (turn) => turn?.status === "failed" && Boolean(conversationBlock(turn.error));
  const firstBlocked = button("Select first blocked attempt", "secondary", async () => {
    if (!owns() || !reportedId) return;
    if (boundaryLookup) {
      stopSearch();
      progress = "Stopped checking earlier attempts.";
      refresh();
      return;
    }
    stopSearch();
    const controller = new AbortController();
    boundaryLookup = controller;
    const current = () => boundaryLookup === controller && owns() && !queryText();
    progress = "Checking earlier blocked attempts…";
    refresh();
    try {
      const at = state.turns.findIndex((turn) => turn.id === reportedId);
      let first = at;
      while (first > 0 && isBlocked(state.turns[first - 1])) first--;
      const loaded = at >= 0 && isBlocked(state.turns[at]) && (first > 0 || !state.hasOlderTurns);
      const result = loaded
        ? { turn: state.turns[first], count: at - first + 1 }
        : await historySource().firstBlocked(reportedId, controller.signal);
      if (!current()) return;
      if (!checkpointTurns().some((turn) => turn.id === result.turn.id)) {
        earlierMatches.set(result.turn.id, { turn: result.turn, order: result.order });
        previousMatches = -1;
      }
      refresh();
      select.value = result.turn.id;
      progress = result.count === 1 ? "This is the first blocked attempt in this sequence."
        : `Selected the first of ${result.count} consecutive blocked attempts.`;
    } catch (error) {
      if (current()) progress = error.message || "Could not check earlier blocked attempts.";
    } finally {
      controller.abort();
      if (boundaryLookup === controller) {
        boundaryLookup = null;
        if (owns()) refresh();
      }
    }
  });
  function useSelection() {
    stopSearch();
    const match = earlierMatches.get(select.value);
    if (match) source.open(match.turn);
  }
  const older = el("button", "secondary");
  older.type = "button";
  activateOnEnterRelease(
    older,
    () => {
      if (!owns()) return;
      if (boundaryLookup) stopSearch();
      if (run) {
        stopSearch();
        progress = `Search stopped after ${scan.checked} earlier turns.`;
        refresh();
      } else if (queryText()) {
        void searchEarlier();
      } else {
        busy(older, () => client.loadOlderTurns(undefined, owns));
      }
    },
    () => owns() && !older.hidden && (run || queryText() || older),
  );
  const inspect = button("View full turn in conversation", "secondary", () => {
    if (!owns() || !select.value) return;
    const turnId = select.value;
    useSelection();
    busy(inspect, () =>
      jumpToTurn(owner, { turnId, fullTurn: true }, visit, () => modal.close()),
    );
  });
  let readingOutput = false;
  const outputErrors = new Map();
  const retryOutput = button("Retry saved output", "secondary", () => {
    outputErrors.clear();
    refresh();
  });
  retryOutput.hidden = true;
  body.append(filterLabel, selectLabel, firstBlocked, status, retryOutput, older, itemFilter, preview, inspect);
  if (sessionWindow) {
    const main = el("a", "", "Open in main console");
    main.href = sessionUrl(
      state.mainId,
      owner === state.mainId ? null : owner,
    ).href;
    body.append(main);
  }
  const cancel = button("Cancel", "secondary", () => {
    stopSearch();
    modal.close();
  });
  const fork = button("Fork before this turn", "primary", () => {
    if (!owns() || !select.value) return;
    const turnId = select.value;
    useSelection();
    modal.close();
    busy(fork, async () => {
      if (!visit()) return;
      const id = await client.forkBeforeTurn(turnId, owner);
      if (id && state.selectedId === id) updateUrl(id);
    });
  });
  const revert = button(
    "Roll back before this turn…",
    "secondary danger",
    () => {
      if (owns() && select.value && client.canRevert()) {
        const turnId = select.value;
        useSelection();
        showCheckpointDialog(turnId, true);
      }
    },
  );
  const fresh = button("Start empty session", "primary", () => {
    if (!owns()) return;
    const cwd = state.thread.cwd;
    stopSearch();
    modal.close();
    busy(fresh, async () => {
      if (!visit()) return;
      const id = await client.createSession(cwd);
      if (id && state.selectedId === id) updateUrl(id);
    });
  });
  const entries = new WeakMap();
  function content(turn) {
    if (!entries.has(turn)) entries.set(turn, recoveryContents(turn));
    return entries.get(turn);
  }
  function itemMatches([label, text], query) {
    return (label + " " + text).toLowerCase().includes(query);
  }
  function matches(turn, query) {
    return (
      !query ||
      turn.id.toLowerCase().includes(query) ||
      content(turn).some((item) => itemMatches(item, query))
    );
  }
  async function searchEarlier() {
    const query = queryText();
    if (!query || run || !owns() || state.connection !== "connected") return;
    const controller = (run = new AbortController());
    const current = () => run === controller && owns() && queryText() === query;
    const onClose = () => {
      if (!owns()) controller.abort();
    };
    modal.addEventListener("close", onClose, { signal: controller.signal });
    try {
      historySource();
      scan ??= {
        cursor: source.cursor,
        checked: 0,
        seen: new Set(),
        skipToReport,
      };
      while (current() && scan.cursor) {
        progress = `Searching earlier turns… ${scan.checked} checked.`;
        refresh();
        const cursor = scan.cursor;
        const page = await source.read(cursor, controller.signal, scan.skipToReport ? reportedId : null);
        if (!current()) return;
        if (
          page.nextCursor &&
          (page.nextCursor === cursor || scan.seen.has(page.nextCursor))
        )
          throw new Error("The session returned a repeated history cursor.");
        scan.seen.add(cursor);
        scan.cursor = page.nextCursor;
        let added = 0;
        for (const turn of page.data) {
          const order = scan.checked++;
          if (scan.skipToReport) {
            if (turn.id === reportedId) scan.skipToReport = false;
            continue;
          }
          if (
            !earlierMatches.has(turn.id) &&
            matches(turn, query) &&
            !checkpointTurns().some(loaded => loaded.id === turn.id)
          ) {
            earlierMatches.set(turn.id, { turn, order });
            added++;
          }
        }
        if (added) {
          progress =
            added === 1
              ? "One earlier matching turn added."
              : `${added} earlier matching turns added.`;
          return;
        }
      }
      if (current())
        progress = scan.skipToReport
          ? "The reported turn could not be located in saved history."
          : "Reached the beginning of the session. No additional matches.";
    } catch (error) {
      if (current() && !controller.signal.aborted)
        progress = error.message || "Could not read earlier turns.";
    } finally {
      controller.abort();
      if (run === controller) {
        run = null;
        if (owns()) refresh();
      }
    }
  }
  let rememberedTurnId;
  let previousTurns,
    previousEarlier,
    previousQuery,
    previousMatches,
    previewed,
    previewQuery,
    selected;
  let otherItems = [];
  function updateItemVisibility() {
    const pattern = sessionSearchPattern(previewQuery);
    for (const [container, index] of otherItems) {
      if (!matchesOnly.checked && !container.firstChild) {
        const [label, text] = content(selected)[index];
        appendRecoveryText(container, label, text, pattern, index);
      }
      container.hidden = matchesOnly.checked;
    }
  }
  matchesOnly.onchange = updateItemVisibility;
  function refresh() {
    if (!visit()) {
      stopSearch();
      modal.close();
      return;
    }
    const query = queryText();
    const reportedIndex = state.turns.findIndex((turn) => turn.id === reportedId);
    const preceding = reportedIndex > 0 && state.turns[reportedIndex - 1];
    firstBlocked.hidden = !block || !reportedId || Boolean(query) ||
      (preceding ? !isBlocked(preceding) : reportedIndex === 0 && !state.hasOlderTurns);
    firstBlocked.textContent = boundaryLookup ? "Stop checking blocked attempts" : "Select first blocked attempt";
    const loaded = checkpointTurns();
    const turns = reportedId
      ? loaded.slice(0, loaded.findIndex((turn) => turn.id === reportedId) + 1)
      : loaded;
    if (
      state.turns !== previousTurns ||
      state.historyTurn !== previousEarlier ||
      query !== previousQuery ||
      previousMatches !== earlierMatches.size
    ) {
      // Remember the boundary before a search replaces the available options.
      if (query && !previousQuery && select.value) rememberedTurnId = select.value;
      const choice = select.value || rememberedTurnId || reportedId;
      const options = [];
      const loadedIds = new Set(turns.map((turn) => turn.id));
      const saved = [...earlierMatches.values()]
        .filter((match) => !loadedIds.has(match.turn.id))
        .sort((a, b) => a.order - b.order);
      for (const turn of [
        ...turns.toReversed(),
        ...saved.map((match) => match.turn),
      ]) {
        if (!turn.id || !matches(turn, query)) continue;
        const parts = content(turn);
        const title =
          parts.find(([label]) => label === "You")?.[1] ||
          parts[0]?.[1] ||
          readableType(turn.status);
        const time = turn.startedAt
          ? new Date(turn.startedAt * 1000).toLocaleString()
          : "";
        options.push(
          new Option(
            [
              turn.id === reportedId ? (block ? "Reported here" : "Failed here") : "",
              title.trim().replace(/\s+/g, " ").slice(0, 96),
              time,
            ]
              .filter(Boolean)
              .join(" · "),
            turn.id,
          ),
        );
      }
      select.replaceChildren(...options);
      if (options.some((option) => option.value === choice))
        select.value = choice;
      previousTurns = state.turns;
      previousEarlier = state.historyTurn;
      previousQuery = query;
      previousMatches = earlierMatches.size;
    }
    selected =
      turns.find((turn) => turn.id === select.value) ??
      earlierMatches.get(select.value)?.turn;
    // Read the preview first. A text search also needs output from the other eligible turns.
    const needsOutput = (turn) => turn.items.some((item) => item.webOutputDeferred);
    const pending = query ? turns.filter((turn) => turn !== selected && needsOutput(turn)).reverse() : [];
    if (selected && needsOutput(selected)) pending.unshift(selected);
    const next = pending.find((turn) => !outputErrors.has(turn.id));
    const failed = pending.find((turn) => outputErrors.has(turn.id));
    const outputError = failed && outputErrors.get(failed.id);
    if (next && !readingOutput && owns() && state.connection === "connected") {
      readingOutput = true;
      const batch = next.items.filter((item) => item.webOutputDeferred).slice(0, 100);
      client.loadSavedToolOutputs(owner, next.id, batch)
        .catch((error) => { if (owns()) outputErrors.set(next.id, error?.message || "Could not read saved tool output."); })
        .finally(() => { readingOutput = false; if (owns()) refresh(); });
    }
    retryOutput.hidden = !outputError || state.connection !== "connected";
    if (selected !== previewed || query !== previewQuery) {
      preview.replaceChildren();
      otherItems = [];
      const items = selected ? content(selected) : [];
      const hits = query ? items.map((item) => itemMatches(item, query)) : [];
      const count = hits.filter(Boolean).length;
      const canFilter = count > 0 && count < items.length;
      if (!canFilter && document.activeElement === matchesOnly)
        (selected ? select : filter).focus({ preventScroll: true });
      itemFilter.hidden = !canFilter;
      if (canFilter)
        matchCount.textContent = `Show only matching items (${count} of ${items.length})`;
      const pattern = sessionSearchPattern(query);
      items.forEach(([label, text], index) => {
        if (canFilter && !hits[index]) {
          // Keep each item's place so showing context preserves the open readers and their matches.
          const container = el("div");
          preview.append(container);
          otherItems.push([container, index]);
        } else appendRecoveryText(preview, label, text, pattern, index);
      });
      if (selected) {
        const identifier = [el("strong", "", "Turn ID"), el("pre", "", selected.id)];
        if (canFilter) preview.append(...identifier);
        else preview.prepend(...identifier);
      }
      previewed = selected;
      previewQuery = query;
      updateItemVisibility();
    }
    const focusedOlder = document.activeElement === older;
    const olderLabel = run
      ? "Stop search"
      : query
        ? "Search earlier turns"
        : "Load earlier turns";
    if (older.textContent !== olderLabel) older.textContent = olderLabel;
    older.hidden =
      !run && (query && scan ? !scan.cursor : !state.hasOlderTurns);
    older.disabled =
      state.connection !== "connected" || pendingButtons.has(older);
    if (focusedOlder && older.hidden)
      (selected ? select : filter).focus({ preventScroll: true });
    fork.hidden = !client.canForkBeforeTurn();
    revert.hidden = !client.canRevert();
    fresh.hidden =
      Boolean(run) ||
      sessionWindow ||
      diffWindow ||
      fileWindow ||
      (Boolean(select.options.length) && (!fork.hidden || !revert.hidden));
    fresh.disabled = state.connection !== "connected";
    inspect.disabled = !selected;
    fork.disabled = !selected || sending.has(owner);
    revert.disabled =
      !["completed", "failed", "interrupted"].includes(selected?.status) ||
      sending.has(owner);
    const message =
      outputError || (next && readingOutput && "Loading saved tool output…") ||
      (pending.length && state.connection !== "connected" && "Reconnect to load saved tool output.") ||
      progress ||
      (selected
        ? "A fork keeps the original session. Both actions exclude the selected turn and all later turns."
        : query
          ? "No loaded turns match."
          : "No saved turn is available at this point.");
    if (status.textContent !== message) status.textContent = message;
  }
  filter.oninput = () => {
    if (queryText() !== previousQuery) {
      stopSearch();
      scan = null;
      progress = "";
    }
    refresh();
  };
  select.onchange = () => {
    if (select.value) rememberedTurnId = select.value;
    if (boundaryLookup) stopSearch();
    if (!run) progress = "";
    refresh();
  };
  // Searching the shared form must never submit an earlier dialog's action.
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  dialog(
    block ? "Recover blocked conversation" : "Review recovery points",
    body,
    [cancel, revert, fresh, fork],
    state.catalogAccount,
  );
  const resize = new ResizeObserver(() => {
    if (body.isConnected)
      body.querySelectorAll(".recovery-full-text").forEach(fitRecoveryReader);
    else resize.disconnect();
  });
  resize.observe($("dialog-body"));
  modal.addEventListener("close", () => { if (!owns()) stopSearch(); resize.disconnect(); }, { once: true });
  refreshDialog = refresh;
  refresh();
}
function showCheckpointDialog(turnId, includeToolTurns = false) {
  const scope = client.checkpointScope({ includeToolTurns });
  if (!scope || sending.has(scope.threadId)) return;
  const turns = checkpointTurns();
  const modal = $("dialog");
  const body = el("div", "checkpoint-dialog");
  const account = state.catalogAccount;
  const cancel = button("Cancel", "secondary", () => modal.close());
  if (!turnId) {
    const field = el("select", "answer-field");
    field.id = "checkpoint-turn";
    const label = el("label", "", "Checkpoint");
    label.htmlFor = field.id;
    function fill() {
      const choice = field.value;
      field.replaceChildren();
      for (const turn of checkpointTurns().toReversed()) {
        const prompt = checkpointPrompt(turn);
        if (!prompt) continue;
        const text = checkpointText(prompt).trim().replace(/\s+/g, " ");
        const time = turn.startedAt
          ? new Date(turn.startedAt * 1000).toLocaleString()
          : "";
        field.add(
          new Option(
            [text.slice(0, 100) || "Attached input", time]
              .filter(Boolean)
              .join(" · "),
            turn.id,
          ),
        );
      }
      if (choice && [...field.options].some((o) => o.value === choice))
        field.value = choice;
    }
    const earlier = button("Load earlier turns", "secondary", () =>
      busy(earlier, () => client.loadOlderTurns()),
    );
    body.append(label, field, earlier);
    const next = button("Continue", "primary", () => {
      if (scope.valid() && field.value) showCheckpointDialog(field.value);
    });
    $("dialog-form").onsubmit = (event) => event.preventDefault();
    dialog("Choose a checkpoint", body, [cancel, next], account);
    let listed, earlierTurn, listedFormat;
    refreshDialog = () => {
      if (!scope.valid()) return modal.close();
      if (
        listed !== state.turns ||
        earlierTurn !== state.historyTurn ||
        listedFormat !== calendarFormat
      ) {
        listed = state.turns;
        earlierTurn = state.historyTurn;
        listedFormat = calendarFormat;
        fill();
      }
      next.disabled = !field.value;
      if (!state.hasOlderTurns && document.activeElement === earlier)
        field.focus();
      earlier.hidden = !state.hasOlderTurns;
    };
    refreshDialog();
    return;
  }
  const turn = turns.find((row) => row.id === turnId);
  const prompt = checkpointPrompt(turn);
  if (!turn || (!prompt && (!includeToolTurns || !["completed", "failed", "interrupted"].includes(turn.status)))) return;
  const text = prompt ? checkpointText(prompt) : "";
  const mixed = prompt?.content.some(
    (part) =>
      part.type !== "text" ||
      part.text_elements?.length ||
      part.textElements?.length,
  );
  const name = sideSelected() ? selectedSideTitle() : threadTitle(state.thread);
  const impactText = el("p");
  impactText.setAttribute("aria-live", "polite");
  function describeImpact(impact) {
    const later = impact?.later;
    let removed = "this turn and all later turns";
    if (later === 0) removed = "this turn";
    else if (later === 1) removed = "this turn and one later turn";
    else if (later > 1) removed = `this turn and ${later} later turns`;
    let completed = "";
    if (impact?.completed) {
      completed =
        later === 1
          ? " That later turn completed."
          : ` ${impact.completed} of those later turns completed.`;
    }
    return `Permanently remove ${removed} from “${name}”.${completed} Workspace files stay as they are.`;
  }
  impactText.textContent = describeImpact(null);
  body.append(impactText);
  body.append(
    el("blockquote", "checkpoint-quote", text.trim() || (prompt ? "Attached input" : "Turn " + turn.id)),
  );
  const restore = el("input");
  restore.type = "checkbox";
  if (text.trim()) {
    const choice = el("label", "checkpoint-restore");
    choice.append(
      restore,
      mixed
        ? "Append this prompt’s text to my draft"
        : "Append this prompt to my draft",
    );
    body.append(choice);
    if (mixed)
      body.append(
        el(
          "small",
          "",
          "Only plain text will be copied. Reattach any files or mentions you need.",
        ),
      );
  }
  const submit = el("button", "secondary danger", "Roll back session");
  submit.type = "submit";
  let pending = false;
  const ownsDialog = () =>
    modal.open && body.parentElement === $("dialog-body");
  const impactRead = new AbortController();
  $("dialog-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!ownsDialog() || pending || !scope.valid() || sending.has(scope.threadId)) return;
    pending = submit.disabled = true;
    impactRead.abort();
    submit.textContent = "Rolling back…";
    cancel.textContent = "Close";
    restore.disabled = true;
    const addToDraft = restore.checked;
    try {
      const sameAccount = await scope.revert(turnId);
      if (sameAccount && addToDraft) appendToDraft(scope.threadId, text, []);
      if (ownsDialog()) modal.close();
      if (sameAccount && state.selectedId === scope.threadId) {
        rowFeedback("Session rolled back");
        messageBox.focus({ preventScroll: true });
      }
    } catch (error) {
      if (ownsDialog()) {
        submit.hidden = true;
        showError(error);
        cancel.focus();
      } else if (
        state.selectedId === scope.threadId &&
        state.catalogAccount === account
      ) {
        rowFeedback(error.message);
      }
    }
  };
  dialog("Roll back session?", body, [cancel, submit], account, cancel);
  modal.addEventListener("close", () => impactRead.abort(), {
    once: true,
    signal: impactRead.signal,
  });
  scope
    .impact(turn, impactRead.signal)
    .then((impact) => {
      if (ownsDialog() && !pending && scope.valid())
        impactText.textContent = describeImpact(impact);
    })
    .catch(() => {
      // Keep the full rollback warning if the count could not be verified.
    })
    .finally(() => impactRead.abort());
  $("dialog-body").scrollTop = 0;
  refreshDialog = () => {
    if (!pending && (!scope.valid() || sending.has(scope.threadId)))
      modal.close();
  };
}
function selectedAutoAnswer() {
  const mode = state?.autoAnswer;
  return mode && mode.threadId === state.selectedId && canCompose()
    ? mode
    : null;
}
function openGoalDetails() {
  renderGoal();
  const panel = $("session-goal");
  if (panel.hidden) return;
  panel.open = true;
  panel.querySelector("summary").focus({ preventScroll: true });
}
function showGoalDialog(scope, action) {
  const creating = action === "create";
  const editingBudget = action === "editBudget";
  const editingObjective = action === "editObjective";
  const deleting = action === "delete";
  const modal = $("dialog");
  const account = state.catalogAccount;
  const body = el("div", "goal-dialog");
  const title = {
    create: "Create goal",
    editObjective: "Edit goal objective",
    editBudget: "Edit goal budget",
    delete: "Delete goal",
  }[action];
  const originalBudget =
    editingBudget && state.goal.tokenBudget != null
      ? String(state.goal.tokenBudget)
      : null;
  const limited = editingBudget && scope.actions.includes("resumeWithBudget");
  let input, budget, usage, loadStatus, objective;
  let objectiveDirty = false;
  if (creating || editingObjective) {
    const label = el("label", "", "Objective");
    input = el("textarea", "answer-field");
    input.id = "goal-input";
    input.dir = "auto";
    input.rows = 3;
    input.required = true;
    label.htmlFor = input.id;
    label.append(input);
    body.append(label);
    if (editingObjective) {
      input.readOnly = true;
      loadStatus = el("p", "goal-explanation", "Loading objective…");
      loadStatus.setAttribute("role", "status");
      body.append(loadStatus);
    } else {
      body.append(
        el(
          "p",
          "goal-explanation",
          "Codex will work toward this objective between turns.",
        ),
      );
    }
  } else {
    const quote = el("blockquote", "checkpoint-quote", state.goal.objective);
    quote.dir = "auto";
    body.append(quote);
    if (deleting)
      body.append(
        el(
          "p",
          "goal-explanation",
          "Deleting ends automatic work on this goal. A turn already in progress can finish.",
        ),
      );
  }
  if (creating || editingBudget) {
    const budgetLabel = el(
      "label",
      "",
      editingBudget ? "Total token budget" : "Token budget (optional)",
    );
    budget = el("input", "answer-field");
    budget.id = "goal-budget";
    budget.inputMode = "numeric";
    budget.autocomplete = "off";
    budget.spellcheck = false;
    budget.placeholder = "Session default";
    budget.value = originalBudget ?? "";
    budgetLabel.htmlFor = budget.id;
    budgetLabel.append(budget);
    body.append(budgetLabel);
    if (editingBudget) {
      usage = el("p", "goal-explanation");
      usage.id = "goal-budget-hint";
      budget.setAttribute("aria-describedby", usage.id);
      body.append(usage);
    }
  }
  const error = el("p", "dialog-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  body.append(error);
  const cancel = button("Cancel", "secondary", () => modal.close());
  const submit = el(
    "button",
    deleting ? "secondary danger" : "primary",
    editingObjective ? "Save objective" : editingBudget ? "Save budget" : title,
  );
  submit.type = "submit";
  const resume = limited ? el("button", "secondary", "Save and resume") : null;
  if (resume) resume.type = "submit";
  let pending = false,
    reading = false;
  const retry = editingObjective
    ? button("Retry", "secondary", loadObjective)
    : null;
  const ownsDialog = () => body.isConnected && modal.open;
  async function loadObjective() {
    if (reading || !scope.valid(action)) return;
    if (document.activeElement === retry) input.focus({ preventScroll: true });
    reading = true;
    input.readOnly = true;
    loadStatus.hidden = false;
    error.hidden = true;
    retry.hidden = true;
    try {
      const result = await scope.readObjective();
      if (!ownsDialog()) return;
      objective = result;
      input.value = result.objective;
    } catch (cause) {
      if (!ownsDialog()) return;
      error.textContent = cause.message;
      error.hidden = false;
    } finally {
      reading = false;
      if (ownsDialog()) {
        loadStatus.hidden = true;
        refresh();
        if (document.activeElement === document.body)
          (retry.hidden ? input : retry).focus({ preventScroll: true });
      }
    }
  }
  const refresh = () => {
    if (state.selectedId !== scope.threadId || state.catalogAccount !== account)
      return modal.close();
    const stale = !pending && !scope.valid(action);
    if (stale && error.hidden) {
      error.textContent =
        "The session’s goal changed or the connection closed. Reopen Goal to see its current state.";
      error.hidden = false;
    }
    submit.disabled = pending || stale || (creating && !input.value.trim());
    if (editingObjective) {
      submit.disabled = pending || stale || !objective || !objectiveDirty;
      input.readOnly = pending || stale || !objective;
      retry.hidden = reading || stale || Boolean(objective);
    }
    if (editingBudget) {
      const total = goalBudgetValue(budget.value);
      const used = goalTokenCount(state.goal?.tokensUsed);
      const headroom =
        total == null || used == null ? null : BigInt(total) - used;
      const invalid = total === undefined;
      budget.setAttribute("aria-invalid", String(invalid));
      let hint = "";
      if (used != null) hint = `${exactTokens.format(used)} tokens used. `;
      if (invalid) hint += "Enter a positive whole number.";
      else if (total === null)
        hint += "A blank budget uses the session default.";
      else if (headroom !== null && headroom <= 0n)
        hint += "This budget allows no further tokens.";
      else if (headroom !== null)
        hint += `${exactTokens.format(headroom)} tokens remaining.`;
      if (usage.textContent !== hint) usage.textContent = hint;
      submit.disabled ||= invalid || total === originalBudget;
      if (resume)
        resume.disabled =
          pending ||
          stale ||
          total == null ||
          (headroom != null && headroom <= 0n);
    }
  };
  $("dialog-form").onsubmit = async (event) => {
    event.preventDefault();
    const resuming = resume !== null && event.submitter === resume;
    if (
      pending ||
      !scope.valid(action) ||
      (resuming ? resume : submit).disabled
    )
      return;
    pending = submit.disabled = true;
    if (resume) resume.disabled = true;
    if (input) input.readOnly = true;
    if (budget) budget.readOnly = true;
    cancel.textContent = "Close";
    error.hidden = true;
    try {
      const confirmed = await scope.change(
        resuming ? "resumeWithBudget" : action,
        input?.value,
        budget?.value,
        objective?.revision,
      );
      if (!body.isConnected || !modal.open) return;
      modal.close();
      if (!confirmed) return;
      if (deleting) {
        rowFeedback("Goal deleted");
        $("thread-actions").focus({ preventScroll: true });
      } else {
        openGoalDetails();
        if (resuming && state.goal?.status === "budgetLimited")
          rowFeedback(
            "The goal is still budget limited. Review its usage and total budget.",
          );
      }
    } catch (cause) {
      if (!body.isConnected || !modal.open) return;
      error.textContent = cause.message;
      error.hidden = false;
      if (budget) error.scrollIntoView({ block: "nearest" });
    } finally {
      pending = false;
      if (body.isConnected && modal.open) {
        cancel.textContent = "Cancel";
        if (input) input.readOnly = false;
        if (budget) budget.readOnly = false;
        refresh();
      }
    }
  };
  dialog(
    deleting ? "Delete goal?" : title,
    body,
    [cancel, retry, submit, resume].filter(Boolean),
    account,
  );
  refreshDialog = refresh;
  body.oninput = () => {
    if (editingObjective && objective) {
      const text = input.value;
      objectiveDirty = Boolean(text.trim() && text !== objective.objective);
    }
    if (scope.valid(action)) error.hidden = true;
    refresh();
  };
  if (editingObjective) void loadObjective();
  refresh();
  (input || budget || cancel).focus({ preventScroll: true });
  if (editingBudget) budget.select();
}
async function runGoalCommand(args = "") {
  const scope = displayedGoalScope;
  if (!scope) throw new Error("Goal actions are unavailable for this session.");
  const command = args.toLowerCase();
  if (!scope.valid(command === "edit" ? "editObjective" : undefined))
    throw new Error("The goal changed. Review it and try again.");
  const canCreate = scope.actions.includes("create");
  if (!args) {
    if (canCreate) showGoalDialog(scope, "create");
    else openGoalDetails();
  } else if (command === "edit") {
    if (!scope.actions.includes("editObjective"))
      throw new Error("Open a writable goal to edit its objective.");
    showGoalDialog(scope, "editObjective");
  } else if (command === "clear" || command === "delete") {
    if (canCreate) throw new Error("This session has no goal to delete.");
    showGoalDialog(scope, "delete");
  } else if (
    scope.actions.includes("editBudget") &&
    (command === "budget" ||
      (command === "resume" && scope.actions.includes("resumeWithBudget")))
  ) {
    showGoalDialog(scope, "editBudget");
  } else if (command === "pause" || command === "resume") {
    if (!scope.actions.includes(command)) {
      const status = goalStatuses.get(state.goal?.status);
      throw new Error(
        status
          ? `Cannot ${command} a goal with status “${status}”.`
          : `Create a goal before using /goal ${command}.`,
      );
    }
    return scope.change(command);
  } else if (canCreate) {
    return scope.change("create", args);
  } else {
    throw new Error("Open /goal to manage this session’s goal.");
  }
}

function goalButtonAction(args) {
  const id = state.selectedId;
  const account = state.catalogAccount;
  void runGoalCommand(args).catch((error) => {
    if (state.selectedId === id && state.catalogAccount === account)
      showError(error);
  });
}
$("goal-toggle").onclick = (event) =>
  goalButtonAction(event.currentTarget.dataset.action);
$("goal-edit-objective").onclick = () => goalButtonAction("edit");
$("goal-edit-budget").onclick = () => goalButtonAction("budget");
$("goal-delete").onclick = () => goalButtonAction("delete");
$("auto-answer-active").onclick = (event) => {
  const mode = selectedAutoAnswer();
  if (!mode?.enabled || mode.saving) return;
  if (!event.detail) $("thread-actions").focus({ preventScroll: true });
  void client.setAutoAnswer(mode.threadId, false).catch(showError);
};
function canShowOutline() {
  const availability = client.historyAvailability(state.selectedId);
  return (
    (availability === "online" || availability === "offline") &&
    Boolean(
      state.turns.length ||
        state.historyTurn ||
        (availability === "online" && state.hasOlderTurns),
    )
  );
}
const syncHeaderActions = installHeaderActions({
  colorOptions,
  isAnswersOnly: () => answersOnly,
  pinLabel: thread => client.pinTarget(thread?.id) !== "unavailable" && pinLabel(thread),
  getSessionOrigin: client.sessionOrigin,
  canFindChildAgents: client.canFindChildAgents,
  getAutoAnswer: selectedAutoAnswer,
  getGoalLabel: () =>
    client.goalScope() && (state.goal ? "Manage goal" : "Create goal…"),
  canShowOutline,
  canExportConversation,
  canShowMcpTools,
  canBrowseWorking: thread => status(thread)[0] === "working",
  canChangeDirectory: directoryActionAvailable,
  canChooseStatusLine: () => client.canUseStatusLine && !state.thread?.ephemeral,
  canReviewRecovery: () => {
    if (sessionWindow || sideSelected())
      return Boolean(conversationBlock(state.error) || checkpointTurns().some(turn => conversationBlock(turn.error)));
    return Boolean(state.turns.length || state.historyTurn || conversationBlock(state.error));
  },
  canRevert: () =>
    client.canRevert() &&
    (state.hasOlderTurns || checkpointTurns().some(checkpointPrompt)),
  getThread: () =>
    state?.connection === "connected" &&
    state.thread?.id === state.selectedId &&
    (!sideSelected() || state.sideStorage === "attached")
      ? state.thread
      : null,
  linkOnly: sideSelected,
  sessionWindow,
  terminalEnabled,
  canOpenTerminalHere: selectedTerminalDirectoryId,
  canShowSessionTerminal: selectedSessionTerminalId,
  run(item, thread) {
    const action = item.dataset.action;
    if (action === "export") return showTranscriptExport();
    if (action === "mcp-tools") return showMcpTools();
    if (action === "turn-outline") return showTurnOutline();
    if (action === "answers-only") return setAnswersOnly(!answersOnly);
    if (action === "previous-answer" || action === "next-answer") return jumpToAnswer(action === "next-answer");
    if (action === "working-sessions") return showWorkingSessions();
    if (action === "copy-link") {
      void copySessionLink(
        state.mainId ?? thread.id,
        sideSelected() ? thread.id : null,
      );
    } else if (action === "child-agents") {
      void findChildAgents(thread.id);
    } else if (action === "fork-source" || action === "agent-parent") {
      visitSessionOrigin(
        item,
        thread.id,
        action === "agent-parent" ? "parent" : "source",
      );
    } else if (action === "preferences") {
      openPreferences();
    } else if (action === "workspace-terminal") {
      workspaceTerminal.show($("thread-actions"));
    } else if (action === "session-terminal") {
      const id = selectedSessionTerminalId();
      if (id) workspaceTerminal.show($("thread-actions"), { existingFor: id });
    } else if (action === "terminal-here") {
      const threadId = selectedTerminalDirectoryId();
      if (threadId) workspaceTerminal.show($("thread-actions"), { threadId });
    } else if (action === "background-commands") {
      showBackgroundCommands();
    } else if (action === "change-directory") {
      busy(item, () => continueInDirectory(thread));
    } else if (action === "fork") {
      busy(item, () => {
        if (state.selectedId === thread.id) return forkSelectedSession();
      });
    } else if (action === "statusline") {
      void openStatusLinePicker().catch(showError);
    } else if (action === "recover-history") {
      const reported = checkpointTurns().findLast(turn => conversationBlock(turn.error));
      showConversationRecovery(reported?.id, conversationBlock(reported?.error) || conversationBlock(state.error));
    } else if (action === "revert") {
      showCheckpointDialog();
    } else if (action === "goal") {
      goalButtonAction("");
    } else if (action === "pin") {
      void runRowAction(thread.id, action);
    } else if (action === "auto-answer") {
      const mode = selectedAutoAnswer();
      if (mode?.threadId === thread.id)
        void client.setAutoAnswer(thread.id, !mode.enabled).catch(showError);
    } else {
      editDialog(action, thread);
    }
  },
});

async function moveQueuedToDraft(threadId, queuedSubmissionId) {
  let snapshot;
  try {
    const removed = await client.removeQueued(
      queuedSubmissionId,
      threadId,
      (input, hasTemporaryBackup) => {
        const { text, bindings: plugins } = recalledPluginPrompt(input.filter(part => part.type !== "text" || part.text), "\n\n");
        const images = input
          .filter((part) => part.type !== "text" && !plugins.some(b => part.type === "mention" && b.name === part.name && b.path === part.path))
          .map(restoredAttachment);
        snapshot = { text, images, plugins };
        // The temporary side queue already holds a recoverable copy until deletion is confirmed.
        if (hasTemporaryBackup) return;
        snapshot = {
          id: crypto.randomUUID(),
          mainId: state.mainId,
          sideId: threadId,
          target:
            sideSelected() && state.sideStorage === "temporary"
              ? "temporary"
              : "composer",
          queuedSubmissionId,
          text,
          plugins,
          images,
          attachmentNames: [],
          status: "removing",
        };
        recordDraftDelivery(snapshot);
      },
    );
    if (removed) appendToDraft(threadId, snapshot.text, snapshot.images, Infinity, snapshot.plugins);
    if (snapshot?.id)
      recordDraftDelivery({ id: snapshot.id, status: "settled" });
  } catch (error) {
    if (snapshot?.id) {
      let status = "settled";
      if (error.connectionClosed || error.deliveryUnconfirmed)
        status = snapshot.target === "temporary" ? "recover" : "checking";
      recordDraftDelivery({ id: snapshot.id, status });
    }
    throw error;
  }
}

function showQueuedMessage(opener, account, threadId, queueId) {
  const modal = $("dialog");
  const sameSession = () =>
    account === state.catalogAccount && threadId === state.selectedId &&
    state.thread?.id === threadId && !state.sessionUnavailable &&
    !draftScope.pending && !accountResetting;
  if (modal.open || !opener.isConnected || !sameSession()) return;
  const body = el("div", "rich user-content queue-detail");
  body.tabIndex = 0;
  const currentItem = () => sameSession() && state.queued.find(entry => entry.id === queueId);
  const currentInput = () => {
    const item = currentItem();
    return item?.input ?? item?.content;
  };
  let lastInput, rendered, lastRevision, controller;
  let reading = true;
  const queuedText = () => currentInput()?.filter(part => part.type === "text" && part.text)
    .map(part => part.text).join("\n\n");
  const copy = button("Copy text", "secondary", () => {
    const text = queuedText();
    if (text) void copyText(text, "Queued text copied", "Copy this queued text", true,
      () => reading && modal.open && queuedText() === text);
  });
  const actions = [copy];
  if (exactSessionId(threadId) === threadId && typeof queueId === "string" && queueId &&
      !state.thread.ephemeral && state.sideStorage !== "temporary") {
    const id = /^[a-zA-Z0-9_-]+$/.test(queueId) ? queueId : "'" + queueId.replaceAll("'", "'\"'\"'") + "'";
    const command = `ccx queue --thread ${threadId} --list --id=${id}`;
    actions.push(button("Copy CLI command", "secondary", () => {
      if (reading && currentItem()) void copyText(command, "CLI command copied", "Copy this CLI command",
        command.includes("\n"), () => reading && modal.open && Boolean(currentItem()));
    }));
  }
  const status = el("p", "queue-attachment-status");
  status.setAttribute("role", "status");
  const retry = button("Retry attachments", "secondary", () => {
    if (reading && modal.open) void loadAttachments(currentItem());
  });
  function renderInput(input) {
    let recording = 0;
    body.replaceChildren(...input.map((part) => {
      if (part.type === "text") {
        const text = el("p", "plain", part.text);
        text.dir = "auto";
        return text;
      }
      const attachment = userAttachment(part, []);
      if (attachment.audio) return recordingControls(attachment, ++recording);
      const label = part.name || attachment.label;
      const path = part.path || attachment.target;
      const entry = el("p", "file-path", path && path !== label ? label + " · " + path : label);
      if (attachment.image) {
        const image = el("img", "attachment");
        image.alt = label;
        image.src = attachment.image;
        entry.append(image);
      }
      return entry;
    }));
  }
  async function loadAttachments(item) {
    if (!item?.webInputRevision) return;
    const load = new AbortController();
    controller = load;
    status.textContent = "Loading attachments…";
    retry.hidden = true;
    body.append(status, retry);
    const current = () => controller === load && !load.signal.aborted && modal.open &&
      body.isConnected && currentItem()?.webInputRevision === item.webInputRevision;
    try {
      const full = await client.readQueuedInput(threadId, item, load.signal);
      if (current()) renderInput(full);
    } catch (error) {
      if (!current()) return;
      status.textContent = error.message || "Could not load the queued attachments.";
      retry.hidden = false;
    }
  }
  const refresh = () => {
    const item = currentItem();
    const input = item?.input ?? item?.content;
    if (!Array.isArray(input)) return false;
    const revision = item.webInputRevision;
    if (input === lastInput && revision === lastRevision) return true;
    lastInput = input;
    const version = input.flatMap((part) =>
      [part.type, part.text, part.name, part.path, part.fileId, part.url],
    );
    if (lastRevision === revision && sameRowVersion(version, rendered)) return true;
    lastRevision = revision;
    rendered = version;
    controller?.abort();
    copy.hidden = !input.some(part => part.type === "text" && part.text);
    renderInput(input);
    if (revision) void loadAttachments(item);
    return true;
  };
  if (!Array.isArray(currentInput())) return;
  opener.focus({ preventScroll: true });
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  actions.push(button("Close", "secondary", () => modal.close()));
  dialog("Queued message", body, actions, account);
  refreshDialog = () => { if (!refresh()) modal.close(); };
  cancelDialogRead = () => controller?.abort();
  refresh();
  body.focus({ preventScroll: true });
  modal.addEventListener("close", () => {
    reading = false;
    if (!sameSession() || body.parentElement !== $("dialog-body") ||
        $("workspace").inert || document.querySelector("dialog[open]")) return;
    const focus = document.activeElement;
    if (focus !== document.body && focus !== opener && !modal.contains(focus)) return;
    const row = renderedLists.get($("queued-list"))?.get([account, threadId, queueId].join("/"))?.node;
    const target = row?.querySelector(".queue-preview") ||
      ($("queued").hidden ? $("conversation-title") : $("queued-count"));
    if (target.getClientRects().length) target.focus({ preventScroll: true });
  }, { once: true });
}

function editQueuedMessage(threadId, item) {
  const edit = client.editQueued(threadId, item);
  if (!edit?.present()) return;
  const body = el("div", "queue-editor");
  const fields = [];
  let retainedContent = false;
  for (const part of edit.input) {
    if (editableQueueText(part)) {
      const label = el(
        "label",
        "",
        edit.original.length > 1
          ? `Message text ${fields.length + 1}`
          : "Message text",
      );
      const field = el("textarea", "answer-field");
      field.value = part.text;
      field.defaultValue = field.value;
      field.name = edit.original.length === 1 ? "Unsubmitted queue edit" : `Unsubmitted queue edit ${fields.length + 1}`;
      field.dataset.threadId = threadId;
      field.dataset.queueId = item.id;
      field.rows = 3;
      fields.push(field);
      label.append(field);
      body.append(label);
    } else {
      retainedContent ||= part.type !== "text" || Boolean(part.text);
      const label =
        part.type === "text" ? "Formatted text" : readableType(part.type);
      const name = label.charAt(0).toUpperCase() + label.slice(1);
      body.append(
        el("p", "", `${name} retained${part.name ? ` · ${part.name}` : ""}`),
      );
    }
  }
  const status = el("p", "dialog-error");
  status.setAttribute("role", "status");
  status.hidden = true;
  body.append(status);
  const close = () => $("dialog").close();
  const cancel = button("Cancel", "secondary", close);
  const save = el("button", "primary", "Save changes");
  save.type = "submit";
  let saving = false,
    confirmed = false,
    rejected = false,
    lastPresent;
  const sync = (editorChanged = false) => {
    if (!edit.current()) {
      close();
      if (saving && !confirmed && state.connection !== "connected")
        showError(
          new Error(
            "Connection lost before the edit was confirmed. Check the queue after reconnecting.",
          ),
        );
      return;
    }
    const present = edit.present();
    if (!editorChanged && present === lastPresent) return;
    lastPresent = present;
    for (const field of fields) field.readOnly = saving || rejected || !present;
    if (!saving && !rejected && !present) {
      status.textContent =
        "This queued message changed or has already started. Reopen it to edit the current text.";
      status.hidden = false;
    }
    save.disabled =
      saving ||
      rejected ||
      !present ||
      (!retainedContent && !fields.some((f) => f.value.trim())) ||
      fields.every(field => field.value === field.defaultValue);
  };
  for (const field of fields) field.oninput = () => sync(true);
  $("dialog-form").onsubmit = async (event) => {
    event.preventDefault();
    sync(true);
    if (save.disabled || !edit.current()) return;
    saving = true;
    sync(true);
    try {
      await edit.save(
        // A textarea normalizes line endings even when its field was never changed.
        fields.map((field, i) => field.value === field.defaultValue ? edit.original[i] : field.value),
        () => {
          confirmed = true;
        },
      );
      if (body.parentElement === $("dialog-body") && edit.current()) close();
    } catch (error) {
      if (
        error.connectionClosed &&
        !confirmed &&
        body.parentElement === $("dialog-body")
      ) {
        sync();
        return;
      }
      if (body.parentElement !== $("dialog-body") || !edit.current()) return;
      rejected = true;
      status.textContent = error.message;
      status.hidden = false;
      sync(true);
    } finally {
      saving = false;
    }
  };
  dialog("Edit queued message", body, [cancel, save], state.catalogAccount);
  refreshDialog = sync;
  sync();
  fields[0].focus();
}

let queueSpace;
$("queued").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.repeat || isCompositionKey(event) || draftScope.pending || accountResetting) {
    event.preventDefault();
    return;
  }
  const control = event.target.closest("button");
  if (!control || event.key !== " ") return;
  event.preventDefault();
  queueSpace = control.getAttribute("aria-disabled") === "true"
    ? null
    : { control, neighbor: control.dataset.neighbor };
});
$("queued-list").addEventListener("focusout", () => { queueSpace = null; });
$("queued-list").addEventListener("keyup", (event) => {
  if (event.key !== " ") return;
  event.preventDefault();
  const press = queueSpace;
  queueSpace = null;
  const control = press?.control;
  if (
    control === event.target && document.activeElement === control &&
    !draftScope.pending && !accountResetting && !control.hidden && !control.disabled &&
    control.getAttribute("aria-disabled") !== "true" && control.dataset.neighbor === press.neighbor
  )
    control.click();
});

let renderedQueue, renderedQueueSummary;
function queuedMessageLabel(input) {
  const length = ccxBoot.catalogLabelLength + 1;
  let head = "";
  for (let i = 0; i < input.length && head.length < length; i++) {
    if (i) head += " ";
    const part = input[i];
    const label = part.type === "text" ? promptTextLabel(part) : part.name || part.path || readableType(part.type);
    head += String(label ?? "").slice(0, length - head.length);
  }
  return ccxBoot.catalogLabel(head);
}
$("queued").addEventListener("toggle", () => {
  if (state && !draftScope.pending && !accountResetting) renderQueue();
});
$("retry-queue").onclick = (event) => {
  const threadId = state.selectedId;
  const current = client.sessionVisit(threadId);
  busy(event.currentTarget, () => {
    if (current() && renderedQueueSummary?.owner === `${state.catalogAccount}/${threadId}` &&
        state.queueReadFailed && !draftScope.pending && !accountResetting)
      return client.refreshQueue(threadId, { invalidate: false });
  });
};
function renderQueue() {
  const panel = $("queued");
  const threadId = state.selectedId;
  const account = state.catalogAccount;
  const owner = `${account}/${threadId}`;
  const writable =
    state.connection === "connected" &&
    !state.loadingThread &&
    !state.sessionUnavailable &&
    state.thread?.id === threadId &&
    state.thread?.canAcceptDirectInput !== false;
  const editable = writable && state.thread.canAcceptDirectInput === true && client.canEditQueued();
  const snapshot = state.queued;
  const list = $("queued-list");
  const failed = state.queueReadFailed && state.connection === "connected" && state.thread?.id === threadId;
  if (renderedQueueSummary?.owner !== owner || renderedQueueSummary.snapshot !== snapshot ||
      renderedQueueSummary.failed !== failed) {
    const queued = snapshot.filter((item) => !isStreamRetry(item));
    renderedQueueSummary = { owner, snapshot, queued, failed };
    $("queue-read-error").hidden = !failed;
    panel.hidden = !queued.length;
    setText($("queued-count"), `Queued (${queued.length})`);
  }
  const { queued } = renderedQueueSummary;
  if (!panel.open) {
    // Release rows that belong to a previous visit even while the disclosure is closed.
    if (renderedQueue && renderedQueue[0] !== owner) {
      reconcile(list, []);
      renderedQueue = undefined;
    }
    return;
  }
  const version = [owner, state.queued, writable, editable, state.queueStartingId, state.movingQueue];
  if (sameRowVersion(renderedQueue, version)) return;
  renderedQueue = version;
  const focus = document.activeElement;
  const focusedRow = list.contains(focus) ? focus.closest("li") : null;
  const restore = focusedRow?.dataset.owner === owner &&
    !draftScope.pending && !accountResetting && !$("workspace").inert &&
    !document.querySelector("dialog[open]");
  reconcile(
    list,
    queued.map((item, index) => {
      const input = item.input ?? item.content ?? [];
      const current = () => account === state.catalogAccount && threadId === state.selectedId &&
        !draftScope.pending && !accountResetting && state.queued.includes(item);
      return {
        key: `${owner}/${item.id}`,
        version: item,
        build() {
          const preview = queuedMessageLabel(input);
          const actionLabel = ccxBoot.labelPrefix(preview, 80);
          const row = el("li");
          row.dataset.owner = owner;
          row.dataset.queueId = item.id;
          const label = button(preview, "queue-preview", (event) =>
            showQueuedMessage(event.currentTarget, account, threadId, item.id),
          );
          label.title = preview;
          label.setAttribute("aria-haspopup", "dialog");
          label.setAttribute("aria-label", "Read queued message: " + preview);
          row.append(label);
          for (const [direction, symbol] of [
            ["earlier", "arrow-up"],
            ["later", "arrow-down"],
          ]) {
            const move = button("", "queue-move secondary");
            move.dataset.direction = direction;
            move.title = `Move ${direction}`;
            move.setAttribute(
              "aria-label",
              `Move queued message ${direction}: ${actionLabel}`,
            );
            move.append(icon(symbol));
            row.append(move);
          }
          const edit = button("", "secondary queue-edit");
          edit.append(icon("edit-name"), el("span", "", "Edit"));
          edit.title = "Edit queued message";
          edit.setAttribute("aria-label", `Edit queued message ${actionLabel}`);
          row.append(edit);
          const remove = button("", "secondary queue-remove", (event) =>
            busy(event.currentTarget, () => {
              if (current()) return moveQueuedToDraft(threadId, item.id);
            }),
          );
          remove.append(icon("return-to-draft"), el("span", "", "Move to draft"));
          remove.title = "Move the message and its attachments to the current draft";
          remove.setAttribute(
            "aria-label",
            `Move to draft — ${actionLabel}`,
          );
          row.append(remove);
          return row;
        },
        update(row) {
          const before = queued[index - 1], after = queued[index + 1];
          const starting = state.queueStartingId;
          const controls = [writable, editable, state.movingQueue, before, after,
            starting === item.id, starting === before?.id, starting === after?.id];
          if (sameRowVersion(row.queueControls, controls)) return;
          row.queueControls = controls;
          const edit = row.querySelector(".queue-edit");
          edit.hidden = !editable || !input.some(editableQueueText);
          edit.disabled = state.queueStartingId === item.id;
          edit.onclick = () => {
            if (current()) editQueuedMessage(threadId, item);
          };
          for (const move of row.querySelectorAll(".queue-move")) {
            const step = move.dataset.direction === "earlier" ? -1 : 1;
            const target = queued[index + step];
            move.dataset.neighbor = target?.id ?? "";
            move.hidden = queued.length < 2 || !writable;
            const available =
              Boolean(target) &&
              !state.movingQueue &&
              item.id !== state.queueStartingId &&
              target.id !== state.queueStartingId;
            move.setAttribute("aria-disabled", String(!available));
            move.onclick = async () => {
              if (
                !available ||
                !writable ||
                state.movingQueue ||
                !current() ||
                !state.queued.includes(target)
              )
                return;
              try {
                await client.moveQueued(
                  threadId,
                  renderedQueueSummary.snapshot.map((entry) => entry.id),
                  item.id,
                  target.id,
                  step,
                );
              } catch (error) {
                if (
                  threadId === state.selectedId &&
                  account === state.catalogAccount
                )
                  showError(error);
              }
            };
          }
        },
      };
    }),
  );
  if (restore && (!focus.isConnected || focus.hidden || focus.disabled || document.activeElement === document.body)) {
    const row = renderedLists.get(list).get(`${owner}/${focusedRow.dataset.queueId}`)?.node;
    const control = row?.querySelector(focus.dataset.direction
      ? `[data-direction="${focus.dataset.direction}"]`
      : focus.matches(".queue-preview") ? ".queue-preview"
      : focus.matches(".queue-edit") ? ".queue-edit" : ".queue-remove");
    const target = control && !control.hidden && !control.disabled
      ? control : queued.length ? $("queued-count") : $("conversation-title");
    if (target.getClientRects().length) target.focus({ preventScroll: true });
  }
}

function showWindowStatus(message) {
  renderTurnStatus();
  $("conversation").hidden = true;
  $("notice").classList.remove("with-draft-recovery");
  placeSessionTitle();
  $("session-window-heading").textContent = "Session unavailable";
  $("session-window-message").textContent = message;
  $("session-window-empty").hidden = false;
  setTabTitle("Session unavailable");
  closeDiffPanel();
  $("dialog").close();
  $("navigator").close();
}

const restartMessages = {
  opening: "Web update pending. Waiting for this session to finish opening.",
  side: "Web update pending. Return to the main conversation to continue.",
  unsaved: "Web update pending. Waiting until this session can reopen.",
  turn: "Web update pending. This tab stays connected while the turn may need your approval.",
  request: "Web update pending. This tab stays connected for the pending request.",
  queue: "Web update pending. This tab stays connected while messages are queued.",
  dialog: "Web update pending. Finish here and close this dialog to continue.",
  answer: "Web update pending. This tab is keeping your unsubmitted answer.",
  file: "Web update pending. Finish choosing files to continue.",
  edit: "Web update pending. Finish editing your message to continue.",
  archive: "Web update pending. Undo is still available for the archived session.",
  session: "Web update pending. Waiting for this tab to finish its work.",
};
const restartNotice = $("web-restart-waiting");
const restartNoticeHome = restartNotice.previousElementSibling;
const drainNotice = $("daemon-drain"), drainAction = $("force-daemon-restart");
activateOnEnterRelease(drainAction, () => client.forceDaemonRestart(state.daemonDrain), () => state.daemonDrain);
const drainProgress = $("daemon-drain-progress"), drainSessions = $("drain-active-sessions");
const drainDecisions = $("drain-decisions");
if (sessionWindow) {
  for (const button of [drainSessions, drainDecisions]) {
    button.removeAttribute("aria-haspopup");
    button.removeAttribute("aria-controls");
    button.setAttribute("aria-description", "Opens in a new Command Center tab.");
  }
}
let requestedDrainView = !sessionWindow && !launchThread && launchParams.get("drainView");
if (requestedDrainView !== "sessions" && requestedDrainView !== "decisions") requestedDrainView = null;

function openDrainView(view, followSingle = false) {
  const drain = state.daemonDrain;
  const count = view === "sessions" ? drain?.runningTurns : drain?.waitingForUser;
  if (!(count > 0) || !client.serverDraining ||
      state.connection !== "connected" || accountResetting || draftScope.pending) return;
  if (sessionWindow) {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set("drainView", view);
    url.searchParams.set("drainId", drain.id);
    openPrivateTab(url);
  } else if (view === "sessions") showActiveSessions();
  else showDecisionInbox(true, "", undefined, undefined, drainDecisions, followSingle ? drain : undefined);
}

function resumeDrainView() {
  const drain = state.daemonDrain, view = requestedDrainView;
  if (!drain?.id || !client.serverDraining || state.connection !== "connected" ||
      accountResetting || draftScope.pending) return;
  const url = new URL(location.href);
  if (url.searchParams.get("drainView") !== view) {
    requestedDrainView = null;
    return;
  }
  const sameDrain = url.searchParams.get("drainId") === drain.id;
  if (sameDrain && (view === "sessions" ? drain.runningTurns : drain.waitingForUser) == null) return;
  requestedDrainView = null;
  url.searchParams.delete("drainView");
  url.searchParams.delete("drainId");
  history.replaceState(history.state, "", url);
  if (sameDrain && !state.selectedId && !document.querySelector("dialog[open]")) openDrainView(view, true);
}

activateOnEnterRelease(drainDecisions, () => {
  if (!document.querySelector("dialog[open]")) openDrainView("decisions");
}, () => state.daemonDrain);
drainSessions.onclick = () => openDrainView("sessions");
let drainTick, drainMinute, renderedDrainProgress;
function showDrainProgress() {
  const { runningTurns, startedAt, pendingRequests, waitingForUser, childAgentTurns, pauseRequestedTurns, countsChangedAt, disconnectedAt } = state?.daemonDrain ?? {};
  const now = disconnectedAt ?? Date.now();
  const minutes = startedAt == null ? null : Math.floor((now - startedAt * 1000) / 60_000);
  const live = client.serverDraining && state.connection === "connected";
  const steadyMinutes = countsChangedAt == null ? null : Math.floor((now - countsChangedAt * 1000) / 60_000);
  const nextMinute = minutes == null || disconnectedAt != null || document.hidden ? null : Math.min(
    startedAt * 1000 + (minutes + 1) * 60_000,
    steadyMinutes == null ? Infinity : countsChangedAt * 1000 + (steadyMinutes + 1) * 60_000,
  );
  const version = [runningTurns, pendingRequests, waitingForUser, childAgentTurns, pauseRequestedTurns, minutes, steadyMinutes,
    disconnectedAt != null, live, nextMinute];
  if (!requestedDrainView && sameRowVersion(renderedDrainProgress, version)) return;
  renderedDrainProgress = version;
  drainSessions.toggleAttribute("hidden", !(runningTurns > 0) || !live);
  drainDecisions.toggleAttribute("hidden", !(waitingForUser > 0) || !live);
  if (requestedDrainView) resumeDrainView();
  const children = childAgentTurns > 0 ? ` (${childAgentTurns} child agent${childAgentTurns === 1 ? "" : "s"})` : "";
  const count = runningTurns == null ? "" : `${runningTurns} active turn${runningTurns === 1 ? "" : "s"}${children}`;
  const elapsed = minutes == null || minutes < 0 ? "" : minutes ? `${minutes} min elapsed` : "Less than 1 min elapsed";
  const requests = pendingRequests > 0 ? `${pendingRequests} pending request${pendingRequests === 1 ? "" : "s"}` : "";
  const pausing = runningTurns > 0 && pauseRequestedTurns != null ? `${pauseRequestedTurns} asked to pause` : "";
  const waiting = waitingForUser > 0 ? `${waitingForUser} awaiting approval or input` : "";
  const unchanged = steadyMinutes > 0 ? `Counts unchanged for ${steadyMinutes} min` : "";
  const label = [count, pausing, waiting, requests, elapsed, unchanged].filter(Boolean).join(" · ");
  setText(drainProgress, disconnectedAt != null && label ? "Last known · " + label : label);
  drainProgress.toggleAttribute("hidden", !label);
  if (nextMinute !== drainMinute) {
    clearTimeout(drainTick);
    drainMinute = nextMinute;
    if (nextMinute != null) drainTick = setTimeout(showDrainProgress, nextMinute - now);
  }
}
document.addEventListener("visibilitychange", () => {
  if (state?.daemonDrain?.startedAt != null) showDrainProgress();
});
function placeDaemonDrain() {
  const modal = document.activeElement?.closest("dialog:modal") ?? [...document.querySelectorAll("dialog:modal")].at(-1);
  if (modal && drainNotice.parentElement !== modal) modal.prepend(drainNotice);
  else if (!modal && drainNotice.parentElement !== document.body) $("workspace").before(drainNotice);
}
const modalDrainObserver = new MutationObserver(records => {
  if (records.some(({ target }) => target.tagName === "DIALOG")) placeDaemonDrain();
});

function showDaemonDrain() {
  const drain = state.daemonDrain;
  const shown = !drainNotice.hidden;
  drainNotice.toggleAttribute("hidden", !drain);
  if (drain || !drainProgress.hidden || drainMinute != null) showDrainProgress();
  if (Boolean(drain) !== shown) {
    if (drain) {
      // WebKit can open a modal without delivering a dialog toggle event.
      modalDrainObserver.observe(document.body, { attributes:true, subtree:true, attributeFilter:["open"] });
    } else {
      modalDrainObserver.disconnect();
    }
    placeDaemonDrain();
  }
  if (!drain) return;
  let text = "The daemon is draining before restart.";
  if (drain.force === "accepted") text = "The daemon accepted the force restart.";
  else if (drain.force === "unconfirmed") text = "Connection lost before the daemon confirmed the restart. Reconnecting…";
  else if (drain.force === "sending") text = "Requesting a force restart…";
  else if (!client.serverDraining) text = "Connection lost during the daemon restart. Reconnecting…";
  else if (drain.error) text = drain.error;
  else if (drain.canForce) text += " Forcing a restart interrupts active work and can lose unsaved progress.";
  setText($("daemon-drain-status"), text);
  drainAction.toggleAttribute("hidden", !drain.id || !client.serverDraining);
  drainAction.toggleAttribute("disabled", !drain.canForce || Boolean(drain.force));
}
function recheckRestart() {
  if (!state?.restartWaiting) return;
  queueMicrotask(() => {
    client.recheckRestart();
    schedule();
  });
}
function showRestartStatus() {
  if (!state.restartWaiting) {
    restartNotice.hidden = true;
    if (restartNotice.previousElementSibling !== restartNoticeHome) restartNoticeHome.after(restartNotice);
    return;
  }
  const dialog = document.activeElement?.closest("dialog[open]") ??
    [...document.querySelectorAll("dialog:modal")].at(-1) ?? document.querySelector("dialog[open]");
  const message = restartMessages[dialog ? "dialog" : state.restartWaiting];
  if (dialog) {
    if (restartNotice.parentElement !== dialog) {
      dialog.prepend(restartNotice);
      dialog.addEventListener("close", recheckRestart, { once: true });
    }
  } else if (!state.selectedId) {
    if (restartNotice.nextElementSibling !== $("workspace")) $("workspace").before(restartNotice);
  } else if (restartNotice.previousElementSibling !== restartNoticeHome) {
    restartNoticeHome.after(restartNotice);
  }
  if (restartNotice.textContent !== message) restartNotice.textContent = message;
  restartNotice.hidden = false;
}
for (const type of ["toggle", "input", "change", "cancel"])
  document.addEventListener(type, recheckRestart, true);


function render() {
  if (browserStatusLine) browserStatusLine.sync();
  else if (!statusLineLoading && !statusLineRetries && statusLineActive())
    void loadStatusLine().catch(showError);
  frame = 0;
  scheduleSlackPicker();
  if (!state || accountResetting) return;
  client.recheckRestart();
  showDaemonDrain();
  showRestartStatus();
  if (draftScope.pending) {
    clearWorktreeLabel();
    $("connection").dataset.state = state.connection;
    return;
  }
  renderArchiveNotice();
  ccxBoot.finishPreview?.();
  const calendarChanged = !fileWindow && !diffWindow && syncCalendar();
  checkSearchOwner(calendarChanged);
  const id = state.selectedId;
  const preview = $("opening-message");
  const opening = state.openingMessage
    ? { text: state.openingMessage, reply: true }
    : !pendingTurnLink && client.openingCatalogPreview();
  const openingMessage = opening?.text && canShowOpeningReply() ? opening.text : null;
  setText(preview, openingMessage || "");
  preview.hidden = !openingMessage;
  const changedThread = renderedThread !== id;
  // A turn transition can resize both the header and the first-unread divider.
  const turnChangeAnchor =
    !changedThread &&
    !followingLatest &&
    !touchingHistory &&
    !pendingReading &&
    !pendingTurnLink &&
    !openingUnread &&
    !$("diff-panel").open &&
    previousLiveTurn !== state.activeTurnId &&
    historyReadingAnchor(true);
  if (changedThread) {
    duoReadingPlace = null;
    settleLatest = false;
    detailsToggle.setAttribute("aria-expanded", "false");
  }
  $("messages").inert =
    state.loadingThread && client.historyAvailability(id) !== "offline";
  syncWorktreeOwner();
  decisionInbox?.sync();
  const priorMain = previousMain;
  if (previousMain !== state.mainId) {
    previousMain = state.mainId;
    closeSideChooser();
  }
  syncHeaderActions();
  const autoAnswer = selectedAutoAnswer();
  const autoButton = $("auto-answer-active");
  autoButton.hidden = !autoAnswer?.enabled && !autoAnswer?.saving;
  autoButton.disabled = Boolean(autoAnswer?.saving);
  autoButton.lastElementChild.hidden = autoButton.disabled;
  const autoLabel = autoAnswer?.saving
    ? `Turning auto-answer ${autoAnswer.enabled ? "off" : "on"}…`
    : "Auto-answer on";
  if (autoButton.firstElementChild.textContent !== autoLabel)
    autoButton.firstElementChild.textContent = autoLabel;
  applyTheme(state.preferences);
  if ($("file-preview").open) {
    filePreview.syncDisplay();
    filePreview?.syncWorktree();
  }
  applyInstallationName(state.preferences?.installationName);
  renderHeader(state.preferences);
  const online = state.connection === "connected";
  const connection = $("connection");
  const connectionText = online
    ? "Connected"
    : state.connection === "connecting"
      ? "Connecting"
      : "Reconnecting";
  if ($("connection-label").textContent !== connectionText) {
    $("connection-label").textContent = connectionText;
  }
  connection.title = connectionText;
  connection.dataset.state = state.connection;
  $("workspace").toggleAttribute("data-connected", online);
  if (
    $("dialog").open &&
    dialogAccount !== null &&
    dialogAccount !== state.catalogAccount
  )
    $("dialog").close();
  else if ($("dialog").open) refreshDialog?.();
  else refreshDialog = null;
  client.syncHostResourcePolling();
  if (fileWindow) {
    const route = new URLSearchParams(location.search);
    if (route.has("diff")) {
      const message = !singleThreadId
        ? "Open this worktree from its session."
        : state.sessionUnavailable || (!state.thread && state.sideError);
      if (message) showWindowStatus(message);
      else {
        $("session-window-empty").hidden = true;
        const root = route.get("worktree");
        setTabTitle(
          root
            ? `Worktree diff · ${root}`
            : state.thread
              ? `Diff · ${threadTitle(state.thread)}`
              : "Session diff",
        );
        syncDiffRoute();
      }
      return;
    }
    const target = syncFileRoute();
    if (target) {
      $("session-window-empty").hidden = true;
      setTabTitle(target.path.split("/").filter(Boolean).at(-1) || "/");
    } else showWindowStatus("Open a local file link to preview it.");
    return;
  }
  if (diffWindow) {
    if (
      state.sessionUnavailable ||
      (sideSelected() && state.sideError && !state.thread)
    )
      showWindowStatus(state.sessionUnavailable || state.sideError);
    else {
      $("session-window-empty").hidden = true;
      const root = new URLSearchParams(location.search).get("worktree");
      setTabTitle(
        root
          ? `Worktree diff · ${root}`
          : state.thread
            ? `Diff · ${sideSelected() ? selectedSideTitle() : threadTitle(state.thread)}`
            : "Session diff",
      );
      syncDiffRoute();
    }
    return;
  }
  $("new-session").disabled = !online;
  workspaceTerminal.setSessionCreationEnabled(online && !accountResetting && !draftScope.pending);
  $("saved-views").disabled = !online;
  $("refresh").disabled = !online || pendingButtons.has($("refresh"));
  if (changedThread || (lastError === ACTIVE_WRITER_NOTICE && state.error !== lastError &&
      $("notice").querySelector("span").textContent === lastError))
    $("notice").hidden = true;
  if (
    state.error &&
    state.error !== lastError &&
    state.error !== state.sideError &&
    state.error !== state.sessionUnavailable
  )
    showError(state.error);
  lastError = state.error;
  const detail = Boolean(id);
  const returningToCatalog = !detail && Boolean(renderedThread);
  renderSideNavigation();
  renderUnconfirmedDrafts();
  const scrollAnchor =
    returningToCatalog && catalogReturnInteraction === "scroll"
      ? catalogScrollAnchor()
      : null;
  $("workspace").classList.toggle("reading", detail);
  $("conversation").hidden = !detail;
  duoLayout.sync(detail);
  const hideMaximize = !detail || sessionWindow || phoneHeader.matches || duoLayout.active;
  if (hideMaximize && $("workspace").hasAttribute("data-conversation-maximized"))
    setConversationMaximized(false);
  if (hideMaximize && detail && document.activeElement === maximizeConversation)
    $("conversation-title").focus({ preventScroll: true });
  maximizeConversation.hidden = hideMaximize;
  // A browser can opt into this layout after the reader has already scrolled up.
  if (duoLayout.tracksReading && !followingLatest && !duoReadingPlace) rememberDuoReading();
  placeSessionTitle();
  syncSessionDivider?.();
  if (sessionWindow) {
    if (state.sessionUnavailable) {
      showWindowStatus(state.sessionUnavailable);
      return;
    }
    $("session-window-empty").hidden = detail;
  } else {
    // Let a first draft paint before constructing the linked session's sidebar.
    const typingBeforeSidebar = firstSidebarTimer && detail && document.activeElement === messageBox &&
      !catalogThreads?.length && catalogOwner === state.catalogAccount && state.threads.length;
    if (!typingBeforeSidebar) renderCatalog(calendarChanged);
    if (openingSidebar && (openingSidebar !== id || (state.catalogStatus === "ready" && !typingBeforeSidebar)))
      openingSidebar = null;
    if (!detail) statusFilters.flush(returningToCatalog);
    syncCatalogPreview(calendarChanged);
    rowMenu.sync(returningToCatalog);
    resumeCatalogReturn();
    restoreCheckedSessions();
  }
  if (changedThread) {
    dismissSelectionMenu();
    attemptedRead = readPending = null;
    if (returningToCatalog) updateUrl(null, true);
    const previousId = priorMain || renderedThread;
    renderedThread = id;
    if (detail) {
      if (document.activeElement !== messageBox && !$("side-chooser").contains(document.activeElement))
        $("conversation-title").focus({ preventScroll: true });
    } else if (returningToCatalog && !sessionWindow) {
      if (scrollAnchor?.row.isConnected && !scrollAnchor.row.hidden)
        positionCatalogRow(scrollAnchor.row, scrollAnchor.y);
      restoreCatalogRow(previousId);
    }
    previousTurns = previousRequests = previousFirst = undefined;
  }
  if (changedThread || (diffRouteWaiting && state.thread)) {
    syncDiffRoute();
    syncFileRoute();
  } else diffPanel?.sync();
  if (launchLink && online) {
    const target = launchLink;
    launchLink = null;
    if (linkedThreadParam(new URLSearchParams(location.search)) === target)
      void followThreadLink(target, true);
  }
  renderGoal();
  if (!detail) {
    clearWorktreeLabel();
    stopPinnedPrompt();
    if (savedChildren) renderChildAgents(true);
    setTabTitle("Agents");
    return;
  }
  const thread = state.thread || client.catalogRow(id);
  const title = sideSelected()
    ? selectedSideTitle()
    : thread
      ? threadTitle(thread)
      : "Opening session…";
  setTabTitle(title);
  const heading = $("conversation-title");
  setText(heading, title);
  setTitle(heading, title);
  showSessionColor(
    $("conversation-color"),
    state.preferences?.sessionColors?.[id],
  );
  setText($("session-full-title"), title);
  $("rename-title").disabled = !canRenameTitle();
  $("rename-title").hidden = sideSelected() && state.sideStorage !== "attached";
  const directory = $("thread-location");
  const cwd = thread?.cwd || "";
  if (directory.textContent !== cwd) {
    directory.textContent = cwd;
    directory.title = cwd;
  }
  updateWorktreeLabel(state.thread);
  renderRuntime(thread);
  renderPermissions();
  const statusSlot = $("thread-status");
  const previous = statusSlot.firstElementChild;
  const badge = thread ? pill(thread, previous) : null;
  if (badge !== previous) statusSlot.replaceChildren(...(badge ? [badge] : []));
  const temporarySide = sideSelected() && state.sideStorage === "temporary";
  $("pop-out-session").disabled = !state.thread || temporarySide;
  setTitle($("pop-out-session"), temporarySide
    ? "Temporary side chats stay in this tab"
    : "Pop out session");
  setTitle($("diff-popout"), temporarySide
    ? "Temporary side chats stay in this tab"
    : "Open this diff in a separate window");
  const empty = $("conversation-empty");
  empty.toggleAttribute(
    "hidden",
    state.turns.some((turn) => turn.items?.length || turn.error) ||
    state.hookRuns.some(
      (r) =>
        visibleCheck(r) &&
        (!r.turnId ||
          state.turns.some((t) => t.id === r.turnId) ||
          state.historyTurn?.id === r.turnId),
    ) ||
    state.requests.length > 0,
  );
  const emptyMessage = sideSelected()
    ? state.sideError && !state.thread
      ? state.sideError
      : state.loadingThread
        ? "Opening side conversation…"
        : "Ask a question in this side conversation."
    : state.loadingThread
      ? openingMessage ? (opening.reply ? "Latest saved reply" : "Catalog preview") + " · Opening conversation…" : "Opening conversation…"
      : "No messages yet.";
  setText(empty, emptyMessage);
  let alignFirstPage;
  if (!$("diff-panel").open) {
    const reset = changedThread || disclosureThread !== id;
    renderChildAgents(reset);
    renderSessionContext();
    alignFirstPage = renderHistory(reset, true);
    reconnectInputs.restore(state);
    restoreReadingPosition();
    followTurnLink();
    checkViewedResult();
  }
  renderQueue();
  composerState();
  syncModelTrial();
  if (alignFirstPage && followingLatest) alignHistoryBottom();
  if (turnChangeAnchor && !followingLatest)
    restoreHistoryReadingAnchor(turnChangeAnchor);
  if (
    draftHandoffFocus &&
    state.thread?.id === (launchSide || singleThreadId) &&
    !messageBox.disabled &&
    !state.loadingThread
  ) {
    draftHandoffFocus = false;
    const url = new URL(location.href);
    url.hash = "";
    history.replaceState(history.state, "", url);
    focusDraftEnd();
  }
}
ccxBoot.handleCatalogPress?.((id, opening, event) => {
  if (!state || state.selectedId || draftScope.pending || accountResetting) return;
  if (!opening && (state.connection !== "connected" || catalogOwner !== state.catalogAccount)) return;
  const entry = opening ? ccxBoot.openingCatalogRows?.get(id) : $(`session-entry-${id}`);
  const row = entry?.querySelector(".session-row");
  if (!row?.getClientRects().length || row.disabled || row.closest("[inert]")) return;
  if (!opening && client.catalogSessionById(id)) row.click();
  else if ((opening || state.catalogStatus === "loading") &&
      sessionSelection.activate(event ?? new MouseEvent("click"), id, row))
    openThread(id, true, null, null, true);
}, () => {
  if (ccxBoot.handshake.showingCatalog) catalogOwner = state.catalogAccount;
  sessionSelection.sync();
});
if (sessionWindow && !fileWindow && !singleThreadId) {
  $("connection-label").textContent = "Disconnected";
  showWindowStatus("This window needs a valid session link.");
} else if (ccxBoot.canConnect(token)) {
  syncFileRoute();
  if (launchThread && !sessionWindow && !launchLink)
    openThread(launchThread, false, launchSide, null, true);
  client.start();
} else {
  $("connection-label").textContent = "Disconnected";
  if (sessionWindow)
    showWindowStatus(
      "Open this session from the private Command Center link to connect.",
    );
  else
    $("list-empty").textContent =
      "Open the private URL printed by the Codex CLI to view your sessions.";
  $("refresh").disabled = true;
}
function refreshVisibleSession() {
  if (!document.hidden && catalogPreview) syncPreviewWorktree(catalogPreview, previewMember(catalogPreview.id), true);
  if (
    document.hidden ||
    fileWindow ||
    diffWindow ||
    !state?.mainId ||
    client.historyAvailability(state.selectedId) !== "online"
  )
    return;
  updateWorktreeLabel(state.thread, true);
  client.checkSideAvailability({
    roster: sideChooserFor === state.mainId,
    force: true,
  });
}
window.addEventListener("focus", refreshVisibleSession);
function retryVisibleConnection() {
  if (!document.hidden && navigator.onLine !== false) client.retryConnection();
}
window.addEventListener("online", retryVisibleConnection);
document.addEventListener("visibilitychange", () => {
  client.syncWriterPolling();
  client.syncHostResourcePolling();
  resumeCalendar();
  if (!sessionWindow) {
    if (document.hidden) {
      client.setCatalogPreviewPriority(null);
      client.setFocusedPreview(null);
    } else {
      catalogOptions = null;
    }
    refreshCatalogTimes();
  }
  if (document.hidden) {
    hideOpeningReply();
    attemptedRead = null;
    if (!catalogViewHidden) rememberCatalogView();
  } else {
    if (state?.loadingThread) schedule();
    retryVisibleConnection();
    checkViewedResult();
  }
  if (!diffWindow) renderTurnStatus();
  if (
    document.visibilityState === "visible" &&
    state?.connection === "connected"
  ) {
    refreshVisibleSession();
    client.refresh(true).catch(() => {});
    client.loadPreferences().catch(() => {});
    client.refreshAccountRateLimits();
    client.refreshHostResources();
  }
});
window.addEventListener("pagehide", (event) => {
  if (catalogPreview && filter === "drafts") closeCatalogPreview(false);
  if (accountResetting) return;
  if (event.persisted) {
    draftScope.suspend();
    iconRevision = null;
    setTabIcon(neutralTabIcon);
  }
  pendingLinkedTab?.finish();
  // Some browsers dispatch visibilitychange after the final pagehide save.
  catalogViewHidden = true;
  rememberCatalogView(departingCatalogView?.position, departingCatalogView?.atTop);
  attachmentDrafts.flushEvicted();
  stopCalendarTimer();
  clearTimeout(catalogClock);
  clearInterval(turnClock);
  turnClock = undefined;
  if (!event.persisted) client.close();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    draftScope.check();
    resumeCalendar();
  }
});
window.addEventListener("focus", resumeCalendar);
window.addEventListener("languagechange", resumeCalendar);
