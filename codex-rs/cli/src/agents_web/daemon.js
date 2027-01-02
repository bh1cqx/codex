import { fileDataUrl } from "./attachment-drafts.js";
import { assistantPreviewSource } from "./file-citations.js";
import { fileChangePaths } from "./diff.js";
import { editDevicePins, mayHaveDevicePins, readDevicePins } from "./device-pins.js";
import {
  asyncAnswerText,
  ELICITATION_REQUEST,
  supportedElicitation,
  catalogQuestionScan,
  questionProjection,
  finishQuestion,
  isQuestionOutput,
  observeQuestion,
  validRequestQuestions,
  submitQuestion,
  parseQuestionReply,
} from "./questions.js";

// The managed Unix-socket WebSocket accepts 16 MiB per unfragmented request.
export const MAX_WEB_FRAME_BYTES = 16 * 1024 * 1024;
export const PROMPT_FILE_URL = "data:application/octet-stream;base64,";
const promptUploadMethod = "web/promptAttachment/upload";
const longestWebRequestId = "web-" + Number.MAX_SAFE_INTEGER;
const attachedFilePrefix = "Attached file ";

function fitsWebFrame(text, bodyBytes = 0) {
  const spare = MAX_WEB_FRAME_BYTES - bodyBytes - text.length;
  if (!(spare >= 0)) return false;
  if (2 * text.length <= spare) return true;
  // Each UTF-16 code unit in this window can add at most two bytes.
  const nonAscii = /[^\x00-\x7f]/;
  const start = text.search(nonAscii);
  if (start < 0 || !nonAscii.test(text.slice(start + Math.floor(spare / 2)))) return true;
  const buffer = new Uint8Array(MAX_WEB_FRAME_BYTES - bodyBytes);
  return new TextEncoder().encodeInto(text, buffer).read === text.length;
}

function binaryFileHeader(id, threadId, name) {
  return JSON.stringify({ id, threadId, name }) + "\n";
}

function promptFrameFits(id, threadId, name, dataBytes, binary) {
  if (dataBytes >= MAX_WEB_FRAME_BYTES) return false;
  if (binary) return fitsWebFrame(binaryFileHeader(id, threadId, name), dataBytes);
  const params = { threadId, name, dataBase64: "" };
  const envelope = JSON.stringify({ id, method: promptUploadMethod, params });
  return fitsWebFrame(envelope, dataBytes);
}

export function promptUploadFits(threadId, file, binary = false) {
  // The request ID can grow between selection and Send.
  const bytes = binary ? file.size : 4 * Math.ceil(file.size / 3);
  return promptFrameFits(longestWebRequestId, threadId, file.name, bytes, binary);
}

function uploadLimit(name, binary) {
  return `“${name}” exceeds the 16 MiB ${binary ? "" : "encoded "}upload limit. Choose a smaller file.`;
}

// Browser-only ordering stays out of tool payloads displayed as JSON.
export const activityOrder = Symbol("activity order");
export const reasoningPreview = Symbol("latest reasoning part");
export const itemLifecycle = Symbol("observed item lifecycle");
const creationPosition = Symbol("native creation order");
const CATALOG_EXCERPT_LENGTH = 240;
export const FONT_FAMILY_ROLES = ["general", "title", "list", "session", "code"];
export const FONT_FAMILIES = ["system", "inter", "verdana", "georgia", "palatino", "mono"];
export const DEFAULT_VIEWER = Object.freeze({
  desktopViewerWrap: false,
  mobileViewerWrap: true,
  desktopViewerFontSize: 14,
  mobileViewerFontSize: 12,
});
function validFontOverrides(overrides, roles, valid, allowReset) {
  return (
    overrides !== null &&
    typeof overrides === "object" &&
    !Array.isArray(overrides) &&
    Object.entries(overrides).every(
      ([role, value]) =>
        roles.includes(role) && (valid(value) || (allowReset && value === null)),
    )
  );
}
function validFontSizes(sizes, allowReset = false) {
  return validFontOverrides(sizes, ccxBoot.FONT_ROLES, ccxBoot.validFontSize, allowReset);
}
export function validFontFamilies(families, allowReset = false) {
  return validFontOverrides(
    families,
    FONT_FAMILY_ROLES,
    family => FONT_FAMILIES.includes(family),
    allowReset,
  );
}
export const DEFAULT_HEADER = Object.freeze({
  usage5h: true,
  usageWeekly: true,
  usageSpend: true,
  resources: true,
  activity: true,
  connection: true,
  status: true,
  directory: true,
  model: true,
  effort: true,
  context: true,
  permissions: true,
});

function headerPreferences(overrides = {}) {
  if (
    !overrides ||
    typeof overrides !== "object" ||
    Array.isArray(overrides) ||
    !Object.entries(overrides).every(
      ([key, value]) =>
        Object.hasOwn(DEFAULT_HEADER, key) && typeof value === "boolean",
    )
  )
    throw new Error("The host returned invalid appearance preferences.");
  return { ...DEFAULT_HEADER, ...overrides };
}
function installationTitle(value) {
  if (typeof value === "string" && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value)) {
    const name = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    if ([...name].length <= 64) return name;
  }
  throw new Error(
    "Use one line of up to 64 characters for the installation name, without control characters.",
  );
}
export function slackRecipientList(values) {
  if (
    !Array.isArray(values) ||
    values.some(
      (name) => typeof name !== "string" || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(name),
    )
  )
    throw new Error(
      "Enter each Slack recipient on one line, without control characters.",
    );
  const names = values.map((name) =>
    name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""),
  );
  return [...new Set(names.filter(Boolean))];
}
function mountList(value) {
  return (
    Array.isArray(value) &&
    value.every((path) => typeof path === "string" && path.startsWith("/"))
  );
}

function mergeHostResources(previous, frame, after) {
  if (
    !frame ||
    !Number.isSafeInteger(frame.intervalMs) ||
    frame.intervalMs <= 0 ||
    !mountList(frame.mounts) ||
    !mountList(frame.selectedMounts) ||
    !Array.isArray(frame.samples) ||
    frame.samples.length > 60
  )
    return null;
  let last = frame.incremental ? after : -1;
  if (
    last == null ||
    (frame.incremental && previous?.samples.at(-1)?.atMs !== last)
  )
    return null;
  for (const sample of frame.samples) {
    if (!Number.isSafeInteger(sample?.atMs) || sample.atMs <= last) return null;
    last = sample.atMs;
  }
  return {
    mounts: frame.mounts,
    selectedMounts: frame.selectedMounts,
    intervalMs: frame.intervalMs,
    samples: frame.incremental
      ? previous.samples.concat(frame.samples).slice(-60)
      : frame.samples,
  };
}
const SOURCES = [[], ["exec", "appServer", "subAgent"]];
const NAMED_SOURCES = ["cli", "vscode", ...SOURCES[1]];
const CATALOG_SOURCES = ["interactive", ...SOURCES[1]];
const PINS_CHANGED =
  "Pinned sessions changed. Refresh their order and try again.";
function rejectsPinQuery(error) {
  if (![-32600, -32601, -32602].includes(error.code)) return false;
  // Parser errors can mention supported fields after naming a different rejected argument.
  const reason = error.message.toLowerCase().split(/,\s*expected\b/, 1)[0].replace(/[`'"]/g, "");
  const argument = /\b(?:unknown|unrecognized|unsupported)\s+(?:(?:field|variant|sort key|parameter)\b:?\s*)?(\w+)/.exec(reason)?.[1];
  if (["section_position", "sectionid", "section_id"].includes(argument)) return true;
  return /\b(?:thread sections?|section[- ]ordered (?:thread )?list(?:ing)?|section_position|section_?id) (?:is |are )?(?:not supported|not enabled|unsupported|disabled|unavailable without sqlite state)\b/.test(reason);
}
export const THREAD_PAGE = 25;
const CATALOG_READ_PAGE = 100;
const AGENT_INDEX_PAGE = 100;
const READ_TIMEOUT_MS = 30_000;
const CATALOG_PAGE_TTL_MS = 60_000;
const METADATA_READ_CONCURRENCY = 8;
export const THREAD_LIST_ID_LIMIT = 100;
const PREVIEW_WORKERS = 3;
const CATALOG_ITEM_PAGE_SIZE = 16;
// Keep at most one suspended row for each worker.
const MAX_PREVIEW_SCANS = PREVIEW_WORKERS * 2;
export const RECENT_DIRECTORY_LIMIT = 8;
const HISTORY = { limit: 8, itemsView: "full", sortDirection: "desc" };
const READING_PAGE_CONCURRENCY = 3;
const INITIAL_HISTORY = { ...HISTORY, limit: 1 };
const INITIAL_HISTORY_ITEM_BUDGET = 64;
export const ACTIVE_WRITER_NOTICE = "Opened read-only. Another process has this session open.";
function serverDraining(error) {
  return error.code === -32600 && (error.data == null
    ? error.message === "Server is draining; retry after reconnecting"
    : error.data.reason === "serverShuttingDown");
}

const GOAL_STATUSES = new Set([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

function budgetDigits(text) {
  if (!/^[1-9]\d{0,18}$/.test(text)) return undefined;
  return text.length === 19 && text > "9223372036854775807" ? undefined : text;
}

function currentGoalBudget(budget) {
  if (budget == null) return null;
  if (typeof budget === "number")
    return Number.isSafeInteger(budget) && budget > 0
      ? String(budget)
      : undefined;
  return typeof budget === "string" ? budgetDigits(budget) : undefined;
}

export function goalBudgetValue(input) {
  if (typeof input !== "string") return undefined;
  const text = input.trim();
  if (text === "") return null;
  return budgetDigits(text.replace(/^0+/, ""));
}

export function goalTokenCount(value) {
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && (value === "0" || budgetDigits(value)))
    return BigInt(value);
  return null;
}

function daemonVersionAtLeast(version, minor) {
  return Boolean(
    version &&
      (+version[1] > 0 ||
        +version[2] > minor ||
        (+version[2] === minor && (+version[3] > 0 || !version[4]))),
  );
}

function structuredCommit(value) {
  return typeof value === "string" && value.length === 40 && /^[\da-f]+$/i.test(value)
    ? value.toLowerCase() : "";
}

function reportedBuild(version, commit, fallback) {
  const release = [version, fallback].find(value => typeof value === "string" &&
    /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(value));
  const revision = structuredCommit(commit);
  return [release, revision].filter(Boolean).join(" · ");
}

function legacyDaemonVersion(agent) {
  if (typeof agent !== "string") return;
  const [product, ambiguous] = agent.matchAll(/\/([^/\s()]+)(?=\s+\()/g);
  if (ambiguous) return;
  if (product) return product[1];
  if (!agent.includes("(")) return /\/([^/\s()]+)$/.exec(agent)?.[1];
}

const absoluteHostPath = /^(?:\/|[a-z]:[/\\]|\\\\[^\\/]+[\\/][^\\/]+)/i;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export function exactSessionId(text) {
  const id = typeof text === "string" ? text.trim() : "";
  return uuid.test(id) ? id.toLowerCase() : null;
}
export const SESSION_COLORS = Object.freeze([
  "blue",
  "teal",
  "green",
  "amber",
  "orange",
  "rose",
  "violet",
]);
export function matchesSessionColor(filter, assigned) {
  if (!filter) return true;
  if (filter === "none") return !assigned;
  return filter === "any" ? Boolean(assigned) : filter === assigned;
}
const sessionColorStyles = new Set(["marker", "background"]);
function validSessionColors(colors, allowClear = false) {
  return (
    colors !== null &&
    typeof colors === "object" &&
    !Array.isArray(colors) &&
    Object.entries(colors).every(
      ([id, color]) =>
        id === id.toLowerCase() &&
        uuid.test(id) &&
        (SESSION_COLORS.includes(color) || (allowClear && color === null)),
    )
  );
}
const QUESTIONS = new Set([
  ELICITATION_REQUEST,
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
]);

const MENTION = /\[\$([\w:-]+)\]\(([^)\n]+)\)|\$([\w:-]+)/g;
// The native mention parser treats common shell variables as ordinary text.
const ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "PWD",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "XDG_CONFIG_HOME",
]);

function unboundSkills(text, parts) {
  const refs = [];
  for (const [, linked, target, plain] of text.matchAll(MENTION)) {
    const name = linked || plain;
    const path = linked ? target.replace(/^skill:\/\//, "") : undefined;
    if (
      !ENV_NAMES.has(name.toUpperCase()) &&
      !parts.some(
        (p) =>
          p?.type === "skill" && p.name === name && (!path || p.path === path),
      )
    )
      refs.push({ name, path });
  }
  return refs;
}

function catalogSkills(refs, catalog) {
  const inputs = new Map();
  for (const { name, path } of refs) {
    const skill = catalog.find(
      (s) => s.enabled && s.name === name && (!path || s.path === path),
    );
    if (skill)
      inputs.set(skill.path, {
        type: "skill",
        name: skill.name,
        path: skill.path,
      });
  }
  return [...inputs.values()];
}

export function skillInputs(text, catalog) {
  return catalogSkills(unboundSkills(text, []), catalog);
}

// Bindings use browser string offsets while editing. App-server text elements use UTF-8 byte offsets.
function pluginTokenRanges(text, labels) {
  const matches = [];
  for (const label of labels) {
    if (!label) continue;
    for (const sigil of ["@", "$"]) {
      const token = sigil + label;
      let pos = 0;
      while ((pos = text.indexOf(token, pos)) !== -1) {
        const start = pos;
        pos += token.length;
        if (
          /[\p{L}\p{N}_-]/u.test(text[start - 1] || "") ||
          /[\p{L}\p{N}_-]/u.test(text[pos] || "")
        )
          continue;
        matches.push({ start, end: pos });
      }
    }
  }
  return matches.sort((a, b) => a.start - b.start || b.end - a.end);
}

export function recalledPluginPrompt(content, separator = "") {
  const inputs = Array.isArray(content) ? content : [];
  const textParts = inputs.filter(
    (part) => part?.type === "text" && typeof part.text === "string",
  );
  const text = textParts.map((part) => part.text).join(separator);
  const mentions = inputs.filter(
    (part) =>
      part?.type === "mention" &&
      typeof part.name === "string" &&
      typeof part.path === "string" &&
      /^plugin:\/\/[^?\s]+(?:\?[^\s]*)?$/.test(part.path),
  );
  if (!mentions.length && !text.includes("plugin://"))
    return { text, bindings: [] };
  const annotations = [];
  let offset = 0;
  for (const part of textParts) {
    if (!Array.isArray(part.text_elements) || !part.text_elements.length) {
      offset += part.text.length + separator.length;
      continue;
    }
    const needed = new Set();
    for (const el of part.text_elements) {
      const range = el?.byteRange || el?.byte_range;
      needed.add(range?.start);
      needed.add(range?.end);
    }
    const points = new Map([[0, 0]]);
    let index = 0,
      byte = 0;
    needed.delete(0);
    for (const ch of part.text) {
      const cp = ch.codePointAt(0);
      byte += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      index += ch.length;
      if (needed.delete(byte)) {
        points.set(byte, index);
        if (!needed.size) break;
      }
    }
    for (const el of part.text_elements || []) {
      const range = el?.byteRange || el?.byte_range;
      const start = points.get(range?.start),
        end = points.get(range?.end);
      if (start !== undefined && end > start)
        annotations.push({
          start: offset + start,
          end: offset + end,
          placeholder: el.placeholder,
        });
    }
    offset += part.text.length + separator.length;
  }

  const edits = [];
  const shown = [];
  let cursor = 0,
    size = 0;
  const candidates = [];
  for (const m of text.matchAll(
    /\[(@[^\]\r\n]+)\]\((plugin:\/\/[^\s()]+)\)/g,
  )) {
    const [original, token, path] = m;
    if (!path.slice(9).split("?")[0]) continue;
    const attr = annotations.find(
      (a) => a.start === m.index && a.end === m.index + original.length,
    );
    if (
      attr &&
      typeof attr.placeholder === "string" &&
      attr.placeholder !== token
    )
      continue;
    const before = text.slice(cursor, m.index);
    shown.push(before, token);
    size += before.length;
    candidates.push({
      start: size,
      end: size + token.length,
      name: token.slice(1),
      path,
    });
    size += token.length;
    cursor = m.index + original.length;
    edits.push({ end: cursor, removed: original.length - token.length });
  }
  shown.push(text.slice(cursor));
  const display = shown.join("");
  const mapped = (position) =>
    position -
    edits.reduce((n, e) => n + (e.end <= position ? e.removed : 0), 0);
  const covered = (a, b) => a.start < b.end && b.start < a.end;
  const attributed = annotations.map((a) => ({
    start: mapped(a.start),
    end: mapped(a.end),
    placeholder: a.placeholder,
  }));
  const bindings = candidates.slice();
  const matchedLinks = new Set();
  for (const part of mentions) {
    const link = candidates.find(
      (c) => c.path === part.path && !matchedLinks.has(c),
    );
    if (link) {
      link.name = part.name;
      matchedLinks.add(link);
      continue;
    }
    const slug = part.path.slice(9).split(/[?@]/, 1)[0];
    const labels = new Set([part.name, slug]);
    if (slug.toLowerCase() === part.name.toLowerCase().replace(/\s+/g, "-"))
      labels.add(part.name.replace(/\s+/g, "-"));
    const ranges = pluginTokenRanges(display, labels).filter(
      (r) => !bindings.some((b) => b.start !== null && covered(r, b)),
    );
    const selected = ranges.find((r) =>
      attributed.some(
        (a) =>
          a.start === r.start &&
          a.end === r.end &&
          (a.placeholder == null ||
            a.placeholder === display.slice(r.start, r.end)),
      ),
    );
    const plain = ranges.filter((r) => !attributed.some((a) => covered(r, a)));
    const range = selected || (plain.length === 1 ? plain[0] : null);
    if (range) bindings.push({ ...range, name: part.name, path: part.path });
    else if (plain.length > 1) {
      bindings.push({
        start: null,
        name: part.name,
        path: part.path,
        candidates: plain,
      });
    }
  }
  return { text: display, bindings };
}

export function editPluginBindings(before, after, bindings, selection) {
  if (!bindings.length || before === after) return bindings;
  const change = (start, end) =>
    before.slice(0, start) === after.slice(0, start) &&
    after.length >= start + before.length - end &&
    after.endsWith(before.slice(end));
  let start, end;
  if (selection && change(selection.start, selection.end)) {
    ({ start, end } = selection);
    let right = end + after.length - before.length;
    // A paste or accessibility edit can replace the whole field and retain its original prefix.
    while (start < end && start < right && before[start] === after[start])
      start++;
    while (
      end > start &&
      right > start &&
      before[end - 1] === after[right - 1]
    ) {
      end--;
      right--;
    }
  } else {
    start = 0;
    while (
      start < before.length &&
      start < after.length &&
      before[start] === after[start]
    )
      start++;
    end = before.length;
    let right = after.length;
    while (
      end > start &&
      right > start &&
      before[end - 1] === after[right - 1]
    ) {
      end--;
      right--;
    }
  }
  const delta = after.length - before.length;
  function move(range) {
    const shift = range.end <= start ? 0 : range.start >= end ? delta : null;
    if (shift === null) return null;
    const next = { start: range.start + shift, end: range.end + shift };
    if (
      before.slice(range.start, range.end) !==
        after.slice(next.start, next.end) ||
      /[\p{L}\p{N}_-]/u.test(after[next.start - 1] || "") ||
      /[\p{L}\p{N}_-]/u.test(after[next.end] || "")
    )
      return null;
    return next;
  }
  const result = [];
  for (const binding of bindings) {
    if (binding.start === null) {
      const candidates = binding.candidates.map(move);
      if (candidates.every(Boolean)) result.push({ ...binding, candidates });
    } else {
      const range = move(binding);
      if (range) result.push({ ...binding, ...range });
    }
  }
  return result;
}

function pluginInput(text, bindings) {
  const encode = new TextEncoder();
  let position = 0,
    bytes = 0;
  const placed = bindings.filter(b => b.start !== null).sort((a, b) => a.start - b.start);
  const elements = placed.map(b => {
      bytes += encode.encode(text.slice(position, b.start)).length;
      const start = bytes,
        token = text.slice(b.start, b.end);
      bytes += encode.encode(token).length;
      position = b.end;
      return { byteRange: { start, end: bytes }, placeholder: token };
    });
  return {
    elements,
    mentions: [...placed, ...bindings.filter(b => b.start === null)].map(({ name, path }) => ({
      type: "mention",
      name,
      path,
    })),
  };
}

const permissionLabels = {
  ":workspace": "Ask for approval",
  ":approve-for-me": "Approve for me",
  ":read-only": "Read Only",
  ":danger-full-access": "Full Access",
};

function permissionSnapshot(result) {
  const nested = result.thread || {};
  return {
    activePermissionProfile: Object.hasOwn(result, "activePermissionProfile")
      ? result.activePermissionProfile
      : nested.activePermissionProfile,
    approvalsReviewer: result.approvalsReviewer ?? nested.approvalsReviewer,
    approvalPolicy: result.approvalPolicy ?? nested.approvalPolicy,
    sandbox:
      result.sandbox ??
      result.sandboxPolicy ??
      nested.sandbox ??
      nested.sandboxPolicy,
  };
}

function currentPermissionMode(thread) {
  if (!thread) return { id: null, label: "Unknown" };
  const {
    activePermissionProfile: profile,
    approvalPolicy: policy,
    approvalsReviewer,
    sandbox,
  } = thread;
  const reviewer =
    approvalsReviewer === "guardian_subagent"
      ? "auto_review"
      : approvalsReviewer;
  let id = profile?.id;
  if (id && !id.startsWith(":")) return { id, label: id };
  if (!id) {
    // Without named-profile provenance, compare only the canonical legacy policy shapes.
    if (sandbox?.type === "readOnly" && !sandbox.networkAccess)
      id = ":read-only";
    if (
      sandbox?.type === "workspaceWrite" &&
      !sandbox.networkAccess &&
      !sandbox.writableRoots?.length &&
      !sandbox.excludeTmpdirEnvVar &&
      !sandbox.excludeSlashTmp
    )
      id = ":workspace";
    if (sandbox?.type === "dangerFullAccess") id = ":danger-full-access";
  }
  if (
    id === ":workspace" &&
    policy === "on-request" &&
    reviewer === "auto_review"
  )
    id = ":approve-for-me";
  const expectedPolicy = id === ":danger-full-access" ? "never" : "on-request";
  const expectedReviewer = id === ":approve-for-me" ? "auto_review" : "user";
  if (
    permissionLabels[id] &&
    !profile?.extends &&
    policy === expectedPolicy &&
    reviewer === expectedReviewer
  )
    return { id, label: permissionLabels[id] };
  return {
    id: null,
    label: profile || sandbox || policy || reviewer ? "Custom" : "Unknown",
  };
}

function sessionMetadata(result) {
  const mode = result.collaborationMode?.settings;
  const effort =
    mode?.reasoning_effort ??
    result.reasoningEffort ??
    result.thread.reasoningEffort ??
    null;
  return {
    ...result.thread,
    modelProvider: result.modelProvider ?? result.thread.modelProvider,
    model: result.model ?? mode?.model ?? result.thread.model,
    ...(Object.hasOwn(result, "serviceTier") && {
      serviceTier: result.serviceTier,
    }),
    reasoningEffort: effort,
    reasoningEffortSource: effort == null ? null : "session",
    collaborationMode: result.collaborationMode,
    ...(Object.hasOwn(result, "environments") && { environments: result.environments }),
    runtimeWorkspaceRoots: result.runtimeWorkspaceRoots,
    ...permissionSnapshot(result),
  };
}

function sessionReasoningEffort(thread) {
  return thread?.reasoningEffortSource === "session" ? thread.reasoningEffort : null;
}

export function sessionTime(seconds) {
  // JavaScript dates can represent 100 million days on either side of the epoch.
  return Number.isSafeInteger(seconds) && Math.abs(seconds) <= 8_640_000_000_000
    ? seconds
    : null;
}

export function withinSessionDateRange(thread, range) {
  if (!range) return true;
  const created = range.createdSince != null || range.createdBefore != null;
  const time = sessionTime(created ? thread?.createdAt : thread?.updatedAt);
  const since = created ? range.createdSince : range.updatedSince;
  const before = created ? range.createdBefore : range.updatedBefore;
  if (since == null && before == null) return true;
  return time !== null && (since == null || time >= since) && (before == null || time < before);
}

function checkedSessionDateRange(range) {
  if (range != null && (typeof range !== "object" || Array.isArray(range)))
    throw new Error("Choose a valid update date range.");
  const created = range?.createdSince != null || range?.createdBefore != null;
  const start = created ? "createdSince" : "updatedSince";
  const end = created ? "createdBefore" : "updatedBefore";
  const since = range?.[start], before = range?.[end];
  if (since == null && before == null) return null;
  if ((created && (range.updatedSince != null || range.updatedBefore != null)) ||
      (since != null && !Number.isSafeInteger(since)) ||
      (before != null && !Number.isSafeInteger(before)) ||
      (since != null && before != null && since > before))
    throw new Error(created ? "Choose a valid creation date range." : "Choose a valid update date range.");
  return { ...(since != null && { [start]: since }), ...(before != null && { [end]: before }) };
}

function sameSessionDateRange(a, b) {
  return a?.updatedSince === b?.updatedSince && a?.updatedBefore === b?.updatedBefore &&
    a?.createdSince === b?.createdSince && a?.createdBefore === b?.createdBefore;
}

function emptySessionDateRange(range) {
  return range != null && ((range.updatedSince != null && range.updatedSince === range.updatedBefore) ||
    (range.createdSince != null && range.createdSince === range.createdBefore));
}

export function recency(thread) {
  return sessionTime(thread.recencyAt ?? thread.updatedAt);
}

export function editableQueueText(part) {
  return (
    part?.type === "text" &&
    typeof part.text === "string" &&
    (part.text_elements === undefined ||
      (Array.isArray(part.text_elements) && !part.text_elements.length)) &&
    Object.keys(part).every((key) =>
      ["type", "text", "text_elements"].includes(key),
    )
  );
}

export function promptInputFile(part) {
  if (typeof part.text !== "string" || !part.text.startsWith(attachedFilePrefix) || !editableQueueText(part)) return null;
  return ccxBoot.promptFileReference(part.text);
}

export function promptTextLabel(part) {
  return promptInputFile(part)?.name ?? part.text;
}

function matchesSavedTitle(name, preview, query) {
  return name?.includes(query) || preview?.includes(query) ||
    (preview?.startsWith(attachedFilePrefix) && ccxBoot.promptPreviewLabel(preview).includes(query));
}

function byRecency(left, right) {
  return (
    (recency(right) ?? -Infinity) - (recency(left) ?? -Infinity) ||
    right.id.localeCompare(left.id)
  );
}

function visibleThread(thread) {
  return !thread.ephemeral && !thread.attachedToThreadId;
}

function unloadedManagedAgent(error) {
  return (
    error.code === -32600 &&
    error.message ===
      "cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it"
  );
}

function listedSource(row, kinds) {
  const source = row.source?.subAgent ? "subAgent" : row.source;
  return kinds.length
    ? kinds.includes(source)
    : source === "cli" ||
        source === "vscode" ||
        typeof source?.custom === "string";
}

export function recordedAgentParent(thread) {
  const spawn = thread.source?.subAgent?.thread_spawn;
  if (thread.threadSource != null && thread.threadSource !== "subagent")
    return null;
  if (spawn == null) {
    if (thread.source != null || thread.threadSource !== "subagent") return null;
  } else if (typeof spawn !== "object" || Array.isArray(spawn)) return null;
  const nested = spawn?.parent_thread_id;
  if (
    thread.parentThreadId != null &&
    nested != null &&
    thread.parentThreadId !== nested
  )
    return null;
  const id = thread.parentThreadId ?? nested;
  return id && id === exactSessionId(id) && id !== thread.id ? id : null;
}

export function spawnedSessionParent(thread) {
  if (!thread || thread.ephemeral || thread.archived || thread.attachedToThreadId || thread.forkedFromId) return null;
  // Older catalog rows can carry just the protocol's dedicated subagent parent ID.
  if ((thread.source == null || thread.source === "subAgent") &&
      (thread.threadSource == null || thread.threadSource === "subagent")) {
    const parent = exactSessionId(thread.parentThreadId);
    return parent && parent !== thread.id ? parent : null;
  }
  return recordedAgentParent(thread);
}

export function recordedAgentPath(thread) {
  const path = thread?.source?.subAgent?.thread_spawn?.agent_path;
  return typeof path === "string" ? path : "";
}

export function canAcceptCatalogInput(thread) {
  // A stored spawned agent omits the live v1/v2 input capability.
  if (thread.source?.subAgent?.thread_spawn)
    return thread.canAcceptDirectInput === true;
  return thread.canAcceptDirectInput !== false;
}

function version(thread) {
  return `${thread.updatedAt}/${recency(thread)}/${thread.status.type}/${canAcceptCatalogInput(thread)}`;
}

// Refreshes combine plain RPC records with symbol-keyed activity and creation order.
function sameCatalogData(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Reflect.ownKeys(left);
  return keys.length === Reflect.ownKeys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameCatalogData(left[key], right[key]));
}

function sameCatalogIds(left, right) {
  return left === right || (left != null && right != null && left.size === right.size &&
    [...left].every(id => right.has(id)));
}

function questionTitlesChanged(before, after) {
  return (
    before !== after &&
    ((before?.length ?? 0) !== (after?.length ?? 0) ||
      (before ?? []).some((title, i) => title !== after[i]))
  );
}

function statusNeedsAttention(row) {
  return row.status?.type === "systemError" || Boolean(waitingForDecision(row));
}

function waitingForDecision(row) {
  return row.status?.activeFlags?.some(
    (flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput",
  );
}

function carryStatusOrder(status, previous) {
  if (
    !previous?.[activityOrder] ||
    status[activityOrder] ||
    status.type !== previous.type
  )
    return status;
  const flags = status.activeFlags ?? [],
    before = previous.activeFlags ?? [];
  return flags.length === before.length &&
    flags.every((flag) => before.includes(flag))
    ? { ...status, [activityOrder]: previous[activityOrder] }
    : status;
}

export const earlyStreamClose =
  "stream disconnected before completion: stream closed before response.completed";

export function isStreamRetry(item) {
  const id =
    item.type === "userMessage" ? item.clientId : item.clientUserMessageId;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    )
  )
    return false;
  const parts = item.type === "userMessage" ? item.content : item.input;
  return (
    parts?.length === 1 &&
    parts[0].type === "text" &&
    !parts[0].text_elements?.length &&
    !parts[0].textElements?.length &&
    parts[0].text ===
      `[Codex stream retry ${id}]\nStop unless the local recovery hook admits this retry.`
  );
}

export function checkpointPrompt(turn) {
  if (!["completed", "interrupted", "failed"].includes(turn?.status)) return;
  const item = turn.items?.find((part) => part.type === "userMessage");
  if (
    item?.content?.some((part) => part.type !== "text" || part.text?.trim()) &&
    !isStreamRetry(item) &&
    !parseQuestionReply(item)
  )
    return item;
}

// Providers may put their JSON error inside the transport's human-readable message.
export function conversationBlock(error) {
  if (!error) return null;
  const message = typeof error === "string" ? error : error.message;
  let provider =
    error.data?.error ??
    error.error ??
    (error.data?.code === "conversation_blocked" ? error.data : error);
  for (const text of [message, error.additionalDetails]) {
    if (typeof text !== "string" || !text.includes("conversation_blocked"))
      continue;
    const first = text.indexOf("{"),
      last = text.lastIndexOf("}");
    if (first < 0 || last <= first) continue;
    try {
      const parsed = JSON.parse(text.slice(first, last + 1));
      const candidate = parsed?.error ?? parsed;
      if (candidate?.code === "conversation_blocked") {
        provider = candidate;
        break;
      }
    } catch {
      /* A transport can also return just the public message. */
    }
  }
  if (
    provider.code !== "conversation_blocked" &&
    error.codexErrorInfo !== "conversationBlocked" &&
    !(
      typeof message === "string" &&
      /^this conversation cannot be continued[.!]?$/i.test(message.trim())
    )
  )
    return null;
  const publicMessage =
    typeof provider.message === "string" ? provider.message.trim() : "";
  const extra =
    typeof error.additionalDetails === "string" &&
    !error.additionalDetails.includes("conversation_blocked")
      ? error.additionalDetails.trim()
      : "";
  const detail =
    error.misalignment?.detailedExplanation ||
    provider.details?.message ||
    extra ||
    (publicMessage &&
    !/^this conversation cannot be continued[.!]?$/i.test(publicMessage)
      ? publicMessage
      : "");
  return {
    detail: typeof detail === "string" ? detail : "",
    field: typeof provider.param === "string" ? provider.param : "",
  };
}

export function isStreamRetryError(turn, message) {
  if (message !== earlyStreamClose) return false;
  const latestUserInput = turn?.items?.findLast(
    (item) => item.type === "userMessage",
  );
  return Boolean(latestUserInput && isStreamRetry(latestUserInput));
}

let catalogGraphemes;
function catalogPrefix(text, limit) {
  let end = limit;
  const head = text.slice(0, end + 2);
  // Inspect the next code point before cutting a grapheme at the cache boundary.
  if (/[^\x20-\x7e]/u.test(head.slice(end - 1, end + 1))) {
    if (typeof Intl.Segmenter === "function") {
      catalogGraphemes ??= new Intl.Segmenter();
      end = catalogGraphemes.segment(head).containing(end).index;
    } else {
      // With no segmenter, stop between two plain characters rather than split a cluster.
      const plain = /^[\x20-\x7e\p{Script=Han}]{2}$/u;
      while (end && !plain.test(head.slice(end - 1, end + 1))) end--;
    }
  }
  return text.slice(0, end);
}

function catalogExcerpt(text) {
  if (text.length <= CATALOG_EXCERPT_LENGTH) return { text };
  const prefix = catalogPrefix(text, CATALOG_EXCERPT_LENGTH);
  return {
    text: prefix,
    end: excerptDisplayEnd(prefix, text.slice(prefix.length, prefix.length + 2)),
  };
}

export function excerptDisplayEnd(prefix, following) {
  let end = prefix.trimEnd().length;
  if (end === prefix.length && /^[\p{L}\p{N}\p{M}_]/u.test(following)) {
    const fragment = /\s+[\p{L}\p{N}\p{M}_]{1,16}$/u.exec(prefix);
    if (fragment) end = fragment.index;
  }
  return end;
}

function catalogPromptAttachmentLabel(item, text) {
  if (typeof item.webCatalogPromptFiles === "string") return item.webCatalogPromptFiles;
  if (!item.webCatalogTextDeferred && text.startsWith(attachedFilePrefix)) {
    const names = item.content.map(part => part.type === "text" && promptInputFile(part)?.name);
    if (names.every(Boolean)) {
      const label = names.join(", ");
      return label.length > CATALOG_EXCERPT_LENGTH ? `${names.length} file${names.length === 1 ? "" : "s"} attached` : label;
    }
  }
  if (item.webCatalogHasText ?? Boolean(text.trim())) return "";
  let images = 0, recordings = 0;
  for (const part of item.content) {
    if (part.type === "image" || part.type === "localImage") images++;
    if (part.type === "audio" || part.type === "localAudio") recordings++;
  }
  const media = [];
  if (images) media.push(images === 1 ? "1 image" : `${images} images`);
  if (recordings) media.push(recordings === 1 ? "1 audio recording" : `${recordings} audio recordings`);
  return media.length ? media.join(" and ") + " attached" : "";
}

export function fullCatalogMessageText(item, streaming) {
  if (item.type === "agentMessage") return assistantPreviewSource(item.text, streaming, Infinity);
  return isStreamRetry(item)
    ? "Retrying response"
    : item.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" ");
}

// Native prompt search trims Unicode White_Space from each text part before joining it.
export function savedUserTextPart(raw) {
  const marker = "## My request for Codex:";
  const prefix = raw.indexOf(marker);
  let offset = prefix < 0 ? 0 : prefix + marker.length, end = raw.length;
  while (offset < end && /\p{White_Space}/u.test(raw[offset])) offset++;
  while (end > offset && /\p{White_Space}/u.test(raw[end - 1])) end--;
  return { offset, text: raw.slice(offset, end) };
}

function sidePromptPreview(item) {
  if (item?.type !== "userMessage" || !Array.isArray(item.content)) return "";
  for (const part of item.content) {
    if (part?.type === "image" || part?.type === "localImage") return "[Image]";
    if (part?.type === "audio" || part?.type === "localAudio") return "[Audio]";
    if (part?.type !== "text" || typeof part.text !== "string") continue;
    const text = promptInputFile(part)?.name ?? savedUserTextPart(part.text).text;
    if (text) return text.split(/\r?\n/, 1)[0].match(/^.{1,240}/su)[0];
  }
  return "";
}

function savedUserSource(item) {
  return item.content.filter(part => part.type === "text")
    .map(part => savedUserTextPart(part.text).text).join("");
}

// A turn item can be revised under its original ID.
function questionHead(item) {
  if (item.type === "agentMessage")
    return JSON.stringify(item.questions ?? null);
  if (item.type === "userMessage")
    return JSON.stringify(
      parseQuestionReply(item)?.map(({ questionItemId, question }) => [
        questionItemId,
        question,
      ]) ?? null,
    );
}

export function commandSummary(item) {
  const outcome = toolOutcome(item);
  const running = outcome === "inProgress" && item.exitCode == null;
  const finished =
    item.exitCode != null || outcome === "completed" || outcome === "failed";
  const fallback = {
    label: running ? "Running" : finished ? "Ran" : "Command",
    title: commandPreview(item.command || ""),
  };
  if (!item.commandActions?.length) return fallback;
  const groups = [];
  for (const action of item.commandActions) {
    let label, target;
    switch (action?.type) {
      case "read":
        label = running ? "Reading" : "Read";
        target = action.path || action.name;
        break;
      case "listFiles":
        label = running ? "Listing" : finished ? "Listed" : "List";
        target = action.path || "files";
        break;
      case "search":
        label = running ? "Searching" : finished ? "Searched" : "Search";
        target = action.query
          ? `for “${action.query}”${action.path ? ` in ${action.path}` : ""}`
          : action.path;
        break;
      default:
        return fallback;
    }
    if (!target) return fallback;
    if (groups.at(-1)?.label === label) groups.at(-1).targets.push(target);
    else groups.push({ label, targets: [target] });
  }
  const [first, ...rest] = groups;
  return {
    label: first.label,
    title: [
      first.targets.join(", "),
      ...rest.map((group) => `${group.label} ${group.targets.join(", ")}`),
    ].join(" · "),
  };
}

export function toolOutcome(item) {
  if (
    (item.exitCode != null && item.exitCode !== 0) ||
    (item.type === "dynamicToolCall" && item.success === false) ||
    (item.type === "mcpToolCall" && (item.error || item.result?.isError))
  )
    return "failed";
  return item.status;
}
function commandPreview(command) {
  const text = command.trim();
  const end = text.indexOf("\n");
  return end === -1 ? text : `${text.slice(0, end).trimEnd()} …`;
}

export const executableTools = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageGeneration",
  "imageView",
  "sleep",
]);
export function isExecutingTool(
  item,
  lifecycle = item[itemLifecycle],
  startedAt = item.startedAtMs,
  completedAt = item.completedAtMs,
) {
  if (
    !executableTools.has(item.type) ||
    lifecycle === "item/completed" ||
    completedAt != null ||
    item.completedAtMs != null ||
    item.exitCode != null
  )
    return false;
  const outcome = toolOutcome(item);
  return outcome
    ? ["inProgress", "in_progress", "running", "generating"].includes(outcome)
    : lifecycle === "item/started" || startedAt != null;
}

// A short label is enough for the catalog. Leave tool arguments and output in the transcript.
export function catalogOperationLabel(item) {
  let text;
  if (item.type === "commandExecution") {
    const summary = commandSummary({
      command: item.command?.slice(0, 1024),
      commandActions:
        item.commandActions?.length <= 4 ? item.commandActions : null,
      status: "inProgress",
    });
    let command = summary.title;
    if (summary.label === "Running") {
      const wrapper =
        /^(?:\S*\/)?(?:ba|z|da)?sh -[a-z]*c[a-z]* (['"])([\s\S]*)\1$/.exec(
          command,
        );
      if (wrapper) command = commandPreview(wrapper[2]);
      const runner =
        /^(?:(?:npm|pnpm|yarn) (?:run )?test|cargo (?:nextest run|test)|(?:node --test|python3? -m (?:pytest|unittest)|pytest|go test))(?:\s|$)/;
      if (
        runner.test(command) &&
        !/[;&|`]/.test(command) &&
        !command.includes("$(")
      )
        return "Running tests";
    }
    text = [summary.label, command].filter(Boolean).join(" ");
  } else if (item.type === "fileChange") {
    const files = item.changes?.length;
    text =
      files === 1
        ? `Editing ${fileChangePaths(item.changes[0]).filter(Boolean).map(ref => ref.path).join(" → ")}`
        : files
          ? `Editing ${files} files`
          : "Editing files";
  } else {
    const name = [item.server || item.namespace, item.tool]
      .filter(Boolean)
      .join(" · ");
    text = {
      mcpToolCall: name ? `Running ${name}` : "Running tool",
      dynamicToolCall: name ? `Running ${name}` : "Running tool",
      collabAgentToolCall: name ? `Running ${name}` : "Running agent tool",
      webSearch: "Searching the web",
      imageGeneration: "Generating image",
      imageView: "Viewing image",
      sleep: "Waiting",
    }[item.type];
  }
  return compactLabel(text);
}

export function compactLabel(text, limit = 88) {
  const clean = text?.replace(/\s+/g, " ").trim();
  return clean?.length > limit ? `${catalogPrefix(clean, limit - 1)}…` : clean;
}

const legacyAttempt = Symbol("legacy turn occurrence");
export const repeatedTurnNotice = "This turn ID belongs to multiple attempts.";

export function repeatedTurn(turn) {
  return turn?.[legacyAttempt] !== undefined;
}

export function turnViewId(turn) {
  return turn?.[legacyAttempt] || turn?.id?.startsWith("\u001f")
    ? "\u001f" + JSON.stringify([turn.id, turn[legacyAttempt] ?? 0])
    : turn?.id;
}

function markLegacyAttempts(turns, searchAnchors) {
  const counts = new Map(), repeated = new Set();
  let stale = false;
  for (const [index, turn] of turns.entries()) {
    const count = counts.get(turn.id) ?? 0;
    if (count || searchAnchors.get(turn.id) === null) repeated.add(turn.id);
    counts.set(turn.id, count + 1);
    if (index < turns.length - 1 && turn.status === "inProgress") stale = true;
  }
  if (!repeated.size && !stale) return turns;
  return turns.map((turn, index) => {
    if (index < turns.length - 1 && turn.status === "inProgress")
      turn = { ...turn, status: "interrupted" };
    if (!repeated.has(turn.id)) return turn;
    const occurrence = counts.get(turn.id) - 1;
    counts.set(turn.id, occurrence);
    return turn[legacyAttempt] === occurrence ? turn : { ...turn, [legacyAttempt]: occurrence };
  });
}

function replaceAt(items, index, item) {
  return index === -1 ? [...items, item] : items.with(index, item);
}

function replaceById(items, item) {
  return replaceAt(items, items.findLastIndex((old) => old.id === item.id), item);
}

function indexTurnItems(items) {
  const positions = new Map();
  for (let i = 0; i < items.length; i++) {
    const id = items[i].id;
    const prior = positions.get(id);
    if (prior) prior.last = i;
    else positions.set(id, { first: i, last: i });
  }
  return positions;
}

// A frame can span several output appends to one live item, including an earlier parallel command.
const priorOutputTurns = new WeakMap();
const replyHasText = new WeakMap();
export function continuedOutputIndex(before, after) {
  const run = priorOutputTurns.get(after);
  return run?.snapshots.has(before) ? run.index : -1;
}
export function continuedItemOutput(before, after) {
  return continuedOutputIndex(before, after) !== -1;
}
function recordOutputAppend(before, after, index) {
  let run = priorOutputTurns.get(before);
  if (run?.index !== index) run = { index, snapshots: new WeakSet() };
  priorOutputTurns.delete(before);
  run.snapshots.add(before);
  priorOutputTurns.set(after, run);
}

// A turn notification can omit its items even after the server has streamed them.
function mergeTurn(old, next) {
  const items = new Map((old?.items ?? []).map((item) => [item.id, item]));
  for (const item of next.items ?? []) {
    const previous = items.get(item.id);
    const order = item[activityOrder] ?? previous?.[activityOrder];
    const lifecycle = item[itemLifecycle] ?? previous?.[itemLifecycle];
    items.set(
      item.id,
      order
        ? { ...item, [activityOrder]: order, [itemLifecycle]: lifecycle }
        : item,
    );
  }
  const merged = { ...old, ...next, items: [...items.values()] };
  if (next.status === "failed" && !next.error && conversationBlock(old?.error)) merged.error = old.error;
  return merged;
}

function updateItem(method, params, item) {
  switch (method) {
    case "item/started":
    case "item/completed":
      if (
        method === "item/started" &&
        (item?.[itemLifecycle] === "item/completed" ||
          item?.completedAtMs != null ||
          ["completed", "failed", "declined", "interrupted"].includes(
            item?.status,
          ))
      )
        return null;
      return { ...params.item, [itemLifecycle]: method };
    case "item/agentMessage/delta":
    case "item/plan/delta":
      return {
        ...item,
        id: params.itemId,
        type: method === "item/plan/delta" ? "plan" : "agentMessage",
        text: (item?.text ?? "") + params.delta,
      };
    case "item/commandExecution/outputDelta":
      return {
        ...item,
        id: params.itemId,
        type: "commandExecution",
        aggregatedOutput: (item?.aggregatedOutput ?? "") + params.delta,
      };
    case "item/fileChange/patchUpdated":
      return {
        ...item,
        id: params.itemId,
        type: "fileChange",
        changes: params.changes,
      };
    case "item/reasoning/textDelta":
    case "item/reasoning/summaryTextDelta": {
      const isContent = method === "item/reasoning/textDelta";
      const key = isContent ? "content" : "summary";
      const index = isContent ? params.contentIndex : params.summaryIndex;
      const parts = [...(item?.[key] ?? [])];
      parts[index] = (parts[index] ?? "") + params.delta;
      return {
        ...item,
        id: params.itemId,
        type: "reasoning",
        [key]: parts,
        [reasoningPreview]: parts[index],
      };
    }
    default:
      return null;
  }
}

const QUOTA_REFRESH_MS = 60_000;
// A side chat created by another native client does not announce its parent.
const SIDE_AVAILABILITY_REFRESH_MS = 60_000;
const SIDE_AVAILABILITY_WAIT_MS = 150;
const QUOTA_FRESH_MS = 15 * 60_000;

function quotaWindow(window, previous, now) {
  if (
    !Number.isFinite(window?.usedPercent) ||
    window.usedPercent < 0 ||
    window.usedPercent > 100
  )
    return null;
  const minutes =
    window.windowDurationMins ?? previous?.windowDurationMins ?? null;
  const reset = window.resetsAt ?? previous?.resetsAt ?? null;
  if (
    (minutes !== null && (!Number.isSafeInteger(minutes) || minutes <= 0)) ||
    (reset !== null && !Number.isSafeInteger(reset))
  )
    return null;
  return {
    usedPercent: window.usedPercent,
    windowDurationMins: minutes,
    resetsAt: reset,
    expires: Math.min(
      now + QUOTA_FRESH_MS,
      reset === null ? Infinity : reset * 1000,
    ),
  };
}

function quotaSpend(value, now) {
  const decimal = (amount) => typeof amount === "string" && /^\d+(?:\.\d+)?$/u.test(amount);
  const { used, limit, unit = "credit", resetsAt } = value ?? {};
  if (!decimal(used) || !(limit === "unlimited" || decimal(limit)) ||
      !(unit === "credit" || unit === "usd") || !Number.isSafeInteger(resetsAt)) return null;
  return {
    unit, used, limit, resetsAt,
    ...(Number.isSafeInteger(value.remainingPercent) && {
      remainingPercent: Math.max(0, Math.min(100, value.remainingPercent)),
    }),
    expires: Math.min(now + QUOTA_FRESH_MS, resetsAt * 1000),
  };
}

function accountQuotas(request, publish) {
  // undefined selects the account-wide read. null suspends quota reads for this view.
  let scope = null,
    provider,
    account,
    primaryId = "codex",
    buckets = new Map(),
    rolling,
    pending,
    lastRead = -Infinity,
    timer,
    expiry,
    unsupported = false;

  function record(target, value, id, now) {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      typeof id !== "string" ||
      !id
    )
      return;
    const previous = target.get(id);
    const bucket = {
      limitId: id,
      limitName:
        typeof value.limitName === "string"
          ? value.limitName
          : (previous?.limitName ?? null),
    };
    for (const key of ["primary", "secondary"]) {
      bucket[key] =
        value[key] == null
          ? (previous?.[key] ?? null)
          : quotaWindow(value[key], previous?.[key], now);
    }
    bucket.individualLimit = value.individualLimit == null
      ? previous?.individualLimit : quotaSpend(value.individualLimit, now);
    bucket.spendControlReached = previous?.spendControlReached ?? null;
    if (Object.hasOwn(value, "spendControlReached"))
      bucket.spendControlReached = typeof value.spendControlReached === "boolean"
        ? value.spendControlReached : null;
    target.set(id, bucket);
  }

  function show() {
    clearTimeout(expiry);
    const now = Date.now();
    const snapshots = [];
    let earliest = Infinity;
    for (const [id, bucket] of buckets) {
      const snapshot = {
        limitId: id,
        limitName: bucket.limitName,
        primary: null,
        secondary: null,
      };
      for (const key of ["primary", "secondary"]) {
        const window = bucket[key];
        if (window?.expires > now) {
          const { expires, ...value } = window;
          earliest = Math.min(earliest, expires);
          snapshot[key] = value;
        } else bucket[key] = null;
      }
      if (bucket.individualLimit?.expires > now) {
        const { expires, ...spend } = bucket.individualLimit;
        earliest = Math.min(earliest, expires);
        snapshot.individualLimit = spend;
        snapshot.spendControlReached = bucket.spendControlReached;
      } else {
        bucket.individualLimit = null;
        bucket.spendControlReached = null;
      }
      if (snapshot.primary || snapshot.secondary || snapshot.individualLimit) snapshots.push(snapshot);
      else buckets.delete(id);
    }
    snapshots.sort(
      (a, b) =>
        (b.limitId === "codex") - (a.limitId === "codex") ||
        a.limitId.localeCompare(b.limitId),
    );
    if (earliest !== Infinity) expiry = setTimeout(show, earliest - now);
    publish(snapshots, primaryId);
  }

  function clear() {
    clearTimeout(timer);
    clearTimeout(expiry);
    pending = rolling = null;
    unsupported = false;
    lastRead = -Infinity;
    buckets.clear();
    primaryId = "codex";
  }

  function select(threadId, modelProvider, catalogAccount) {
    if (scope === threadId && provider === modelProvider && account === catalogAccount)
      return false;
    scope = threadId;
    provider = modelProvider;
    account = catalogAccount;
    clear();
    refresh();
    return true;
  }

  function refresh() {
    if (scope === null || unsupported || globalThis.document?.hidden) return;
    if (pending || Date.now() - lastRead < QUOTA_REFRESH_MS) return pending;
    clearTimeout(timer);
    lastRead = Date.now();
    const updates = (rolling = new Map());
    const params = scope ? { threadId: scope } : undefined;
    const job = request("account/rateLimits/read", params)
      .then((result) => {
        if (rolling !== updates) return;
        const fresh = new Map(),
          now = Date.now();
        const single = result?.rateLimits;
        if (single) record(fresh, single, single.limitId ?? "codex", now);
        for (const [key, bucket] of Object.entries(
          result?.rateLimitsByLimitId ?? {},
        )) {
          if (bucket && (bucket.limitId == null || bucket.limitId === key)) {
            fresh.delete(key);
            record(fresh, bucket, key, now);
          }
        }
        // Replay only fields received after the read started; untouched windows keep their age.
        for (const [id, patch] of updates) {
          record(fresh, patch.metadata, id, now);
          for (const key of ["primary", "secondary", "individualLimit"]) {
            const update = patch[key];
            if (update) record(fresh, { [key]: update.value }, id, update.at);
          }
        }
        const id = single?.limitId ?? "codex";
        // The catalog normally shows account windows. A default provider can instead report only spend.
        primaryId = scope || fresh.get(id)?.individualLimit ? id : "codex";
        buckets = fresh;
        show();
      })
      .catch((error) => {
        if (rolling !== updates) return;
        unsupported = scope
          ? error.data?.reason === "usageUnavailable" || [-32601, -32602].includes(error.code)
          : [-32600, -32601].includes(error.code);
        if (scope && unsupported) {
          buckets.clear();
          show();
        }
      })
      .finally(() => {
        if (rolling !== updates) return;
        pending = rolling = null;
        if (!unsupported)
          timer = setTimeout(refresh, QUOTA_REFRESH_MS);
      });
    pending = job;
    return job;
  }

  function update(value) {
    // Notifications have no thread or provider owner. A scoped view only trusts its own RPC.
    if (scope !== undefined) return;
    const id = value?.limitId ?? "codex";
    if (typeof id !== "string" || !id || !value) return;
    const now = Date.now();
    if (rolling) {
      const patch = rolling.get(id) ?? { metadata: {} };
      if (typeof value.limitName === "string")
        patch.metadata.limitName = value.limitName;
      patch.metadata.spendControlReached = value.spendControlReached ?? null;
      if (value.individualLimit != null)
        patch.individualLimit = { value: value.individualLimit, at: now };
      for (const key of ["primary", "secondary"]) {
        const window = value[key];
        if (window != null) {
          const previous = patch[key]?.value;
          patch[key] = {
            value: {
              ...window,
              windowDurationMins:
                window.windowDurationMins ?? previous?.windowDurationMins,
              resetsAt: window.resetsAt ?? previous?.resetsAt,
            },
            at: now,
          };
        }
      }
      rolling.set(id, patch);
    }
    record(buckets, { ...value, spendControlReached: value.spendControlReached ?? null }, id, now);
    show();
  }
  return { select, refresh, update };
}

function verifiedWorktree({ worktree }) {
  if (typeof worktree?.path === "string" && absoluteHostPath.test(worktree.path) &&
      (worktree.branch === null || typeof worktree.branch === "string") &&
      (worktree.source === "session" || worktree.source === "command")) return worktree;
  return null;
}

export function createAgentClient({
  connect,
  handshake,
  onConnected,
  onCatalogRefresh,
  onInitialCatalogPages,
  onCatalogSnippetChange,
  onCatalogRowChange,
  onDrainProgress,
  beforeDisconnect,
  restartUiBlocker = () => "",
  onChange,
  pinnedSectionId,
  singleThreadId = null,
  directThreadId = null,
  initialSideId = null,
  filePreviewOnly = false,
  verifyDirectSession = !filePreviewOnly,
  retrySessionWriter = !filePreviewOnly,
  restoringEarlierTurn,
  linkedTurn,
  beforeSavedHistoryReplaced,
  monitorHost = true,
  hostResourcesVisible = () => true,
  draftThreadIds,
  hostProcessRequest = () => null,
  onHostProcesses = () => {},
  onSideDraft = () => {},
  onQueueSnapshot = () => {},
  onDrainQueued,
  onRequestResolved,
  visiblePreviewIds,
  observeCatalogMessage,
  expandedCatalogMessageIds,
  observeCatalogFailure,
  onSideArchived = () => {},
  onCommandCompleted,
  onAgentMessage,
  scheduleHistory = (read) => setTimeout(read, 0),
}) {
  if (
    singleThreadId !== null &&
    (typeof singleThreadId !== "string" || !singleThreadId.trim())
  )
    throw new Error("Invalid session ID.");
  const { readReceipt } = handshake;
  const fixedWindow = "This window is limited to its selected session.";
  const state = {
    connection: "disconnected",
    restartWaiting: "",
    daemonDrain: null,
    runtimeBuilds: null,
    get movingQueue() {
      return Boolean(queueMove && queueMove.id === state.selectedId);
    },
    get catalogAccount() {
      return catalogAccount;
    },
    preferences: null,
    viewerFontSizeOverrides: null,
    statusLineRevision: 0,
    modelListRevision: 0,
    preferencesError: null,
    hostResources: null,
    wakes: {},
    threads: [],
    catalogStatus: "loading",
    catalogMetadataRevision: 0,
    projectListRevision: 0,
    hasMoreThreads: false,
    mainId: singleThreadId,
    mainThread: null,
    sideChats: [],
    recentSideChats: new Map(),
    availableSideId: null,
    sideStorage: null,
    temporarySideId: null,
    temporaryReplayComplete: false,
    sideLoading: false,
    creatingSide: false,
    sideError: null,
    selectedId:
      singleThreadId && initialSideId ? initialSideId : singleThreadId,
    readConflictRevision: null,
    sessionUnavailable: null,
    threadLoadError: null,
    thread: null,
    turns: [],
    mcpProgress: null,
    hookRuns: [],
    tokenUsage: null,
    goal: null,
    get goalSaving() {
      return goalWrite?.action ?? null;
    },
    autoAnswer: null,
    rateLimits: null,
    accountRateLimits: [],
    loadingThread: Boolean(singleThreadId),
    hasOlderTurns: false,
    historyTurn: null,
    activeTurnId: null,
    waitingForResponse: false,
    requests: [],
    observedQuestions: [],
    activeQuestionTitles: null,
    submittedQuestions: new Set(),
    unconfirmedQuestions: new Set(),
    queued: [],
    queueReadFailed: false,
    queueStartingId: null,
    error: null,
  };
  const submissions = new Map(),
    unconfirmed = new Map(),
    sendingQuestions = new Map();
  const emptySubmissions = new Set();
  function rememberQuestion(store, threadId, id) {
    store.set(threadId, new Set([...(store.get(threadId) ?? []), id]));
  }
  function clearQuestionDelivery(threadId) {
    submissions.delete(threadId);
    unconfirmed.delete(threadId);
    for (const [token, delivery] of sendingQuestions)
      if (delivery.threadId === threadId) sendingQuestions.delete(token);
  }
  const changed = () => {
    if (state.mcpProgress && !attachedTurnId(state.selectedId))
      state.mcpProgress = null;
    if (quotas.select(quotaThread(), state.thread?.modelProvider, catalogAccount)) {
      state.rateLimits = null;
      state.accountRateLimits = [];
    }
    if (!singleThreadId) {
      let titles = null;
      if (
        state.requests.length &&
        state.connection === "connected" &&
        state.activeTurnId &&
        state.thread &&
        state.thread.id === state.selectedId &&
        canAcceptCatalogInput(state.thread)
      ) {
        for (const request of state.requests) {
          const { threadId, turnId, itemId, questions } = request.params;
          if (
            request.method !== "item/tool/requestUserInput" ||
            threadId !== state.selectedId ||
            turnId !== state.activeTurnId ||
            typeof itemId !== "string" ||
            !itemId.trim()
          )
            continue;
          for (const q of questions ?? []) {
            if (q.question.trim()) (titles ??= []).push(q.question);
          }
        }
      }
      if (questionTitlesChanged(state.activeQuestionTitles, titles)) {
        state.activeQuestionTitles = titles;
        state.catalogMetadataRevision++;
      }
    }
    state.submittedQuestions =
      submissions.get(state.selectedId) ?? emptySubmissions;
    state.unconfirmedQuestions =
      unconfirmed.get(state.selectedId) ?? emptySubmissions;
    if (state.thread && state.thread.id === state.mainId)
      state.mainThread = state.thread;
    recheckRestart();
    onChange(state);
  };
  const skillCatalogs = new Map();
  let socket, poll, retry, restartRound, deferredRestartRound, checkingRestartRound, preparedRestartVisit;
  let retryPrepareVisit, reconnectDelay = 2000;
  let previewWatch;
  const reverting = new Set();
  let revertUnsupported = false;
  let directoryContinuationUnsupported = false;
  let daemonVersion;
  let resourceTimer,
    resourceJob,
    resourcesUnsupported = false;
  let processView;
  let running = false;
  let serial = 0;
  let nextActivityOrder = 0;
  let catalogWorktreeUnsupportedPeer, focusedCheckout;
  let worktreeCommand, worktreeScopeChanged = false, worktreeRevision = 0;

  function localWorktreeDirectory(environments, cwd) {
    if (environments == null || (Array.isArray(environments) && !environments.length)) return cwd;
    if (Array.isArray(environments) && environments.length === 1 && environments[0]?.environmentId === "local")
      return environments[0].cwd || cwd;
    return null;
  }

  function rememberWorktreeCommand(turnId, command) {
    if (!turnId || !command?.id || typeof command.cwd !== "string" || !command.cwd) return;
    if (worktreeCommand?.turnId === turnId && worktreeCommand.cwd === command.cwd) {
      // Reuse the displayed checkout but refresh with the latest native command.
      worktreeCommand.itemId = command.id;
    } else {
      worktreeCommand = { turnId, itemId: command.id, cwd: command.cwd };
    }
  }

  function lastWorktreeCommand(turn) {
    return turn.items?.findLast(item =>
      item.type === "commandExecution" && item.id && typeof item.cwd === "string" && item.cwd);
  }

  function restoreWorktreeCommand(turns) {
    worktreeCommand = undefined;
    if (!localWorktreeDirectory(state.thread?.environments, state.thread?.cwd)) return;
    for (let i = turns.length - 1; i >= 0 && !worktreeCommand; i--) {
      const turn = turns[i];
      rememberWorktreeCommand(turn.id, lastWorktreeCommand(turn));
    }
  }
  const pending = new Map();
  let savedSearchVisit, savedSearchRenames, savedFinder, childAgentVisit;
  let removedSavedSearchRows;
  let visible = THREAD_PAGE;
  let catalogCreationOrder = null;
  let listing, catalogPeer, sessionBatch, wakeRead;
  // Loaded attached sessions stay out of the main catalog.
  let attachedReadUntil = new Map();
  let catalogAgents, scopedCatalogAgents = true;
  const projectNames = new Map();
  let projectLookup, projectListing;
  let projectNameRetryAt = Infinity;
  let recentArchive, archiveFilter;
  const restoringArchives = new Set();
  const archiveOrigins = new Map();
  const archiveListings = new Set();
  let projectNamesUnsupported = false;
  let acceptsListIds = true;
  let tryCombinedCatalog = false;
  let verifyLoadedMembership = false;
  let catalogAccount = 0;
  let catalogViewRequest;
  let savedViewCapability;
  let ringingViewListsSupported = false;
  let confirmedCatalogIds;
  let catalogColor = "";
  let catalogCandidateIds = null;
  let catalogDirectory = "";
  let catalogSearch = null;
  const idLookups = new Set();
  let filterPage = newFilterPage();
  let pinOrder = [];
  let pinRevision = 0;
  let sharedPinIds, devicePins;
  let storedPages = new Map();
  let historyChanged = false;
  let selection = 0;
  let newThreadSelection;
  let modelRestoreSelection;
  let receivedTrialTurn = false;
  let respondingTurnId = null;
  let loadedHistoryAccount;
  let linkLookup = 0;
  let originLookup;
  let previousAttachedId = null;
  let unavailableParent = null;
  let openingOrigin;
  let subscription = null;
  let binaryPromptFiles = false;
  let savedOpeningSupported = false, bootOpening, bootResume, linkedLocation;
  let scopedDirect = directThreadId, directAccount = null;
  function checkingDirectSession(id) {
    return Boolean(scopedDirect && id === scopedDirect && directAccount !== catalogAccount);
  }
  let removed = null;
  let archivedRoot = null;
  const modelCatalogs = new Map(), modelSummaries = new Map();
  const trialEfforts = new Map();
  let scopedModels = false, modelSummarySupported = false;
  let settingsRevision = 0;
  let permissionsRevision = 0;
  let permissionCatalog = null;
  let openingSettings = null;
  let contextRevision = 0;
  let goalRevision = 0;
  let goalOwner = null;
  let goalRead = null;
  let goalWrite = null;
  let goalRetry;
  let goalIdentity = 0;
  let goalObjectiveIdentity = 0;
  let goalManage = false;
  let goalsUnsupported = false;
  let receiptVersion = 0;
  const receiptReads = new Map();
  let frozenReceipt = false;
  let drainingPeer = null;
  let daemonDrainSupported = false;
  let canCheckDrainWriter = false;
  let drainQueueVisit = null;
  let writerRetry = null;
  let openingWriter = null;
  let pendingRead = null;
  const catalogMarks = new Map();
  let holdUnread = false;
  const temporaryDrafts = new Map();
  function finishSideDraft(id, status, reason) {
    const draft = temporaryDrafts.get(id);
    if (!draft) return;
    temporaryDrafts.delete(id);
    onSideDraft({ ...draft, status, reason });
  }
  let sideGeneration = 0,
    sideProbe,
    sideCheckTimer,
    nextSideCheck = 0,
    sideList,
    sideListUpdates,
    sideOpen,
    activeSideStorage = null;
  const archivedSides = new Set();
  const sideArchives = new Map();
  const recentSideChecks = new Map();
  const verifiedSideUntil = new WeakMap();
  const recentSideById = new Map();
  let openingSidePages = [];
  let loadedSideParents = new Set();
  let recentSideRequest, recentSidesUnsupported = false;
  const recentActiveHints = new Set();
  let recentHintsUnsupported = false;

  function patchCatalogAgent(id, fields) {
    if (!catalogAgents || catalogAgents.peer !== socket || catalogAgents.account !== catalogAccount) return;
    const row = catalogAgents.rows.get(id);
    if (row) catalogAgents.rows.set(id, { ...row, ...fields });
    if (catalogAgents.loading)
      catalogAgents.patches.set(id, { ...catalogAgents.patches.get(id), ...fields });
  }

  function updateReceipt(id, readState, selected = true) {
    patchCatalogAgent(id, { readState });
    unreadCheck?.updates?.set(id, readState);
    if (
      readState?.firstUnread &&
      unreadCheck?.checked.has(id) &&
      !unreadRows.has(id) &&
      !catalogRow(id)
    )
      clearUnreadSearch();
    if (!readState?.firstUnread) unreadRows.delete(id);
    else if (unreadRows.has(id))
      unreadRows.set(id, { ...unreadRows.get(id), readState });
    if (bootCatalog || listing) {
      // A startup page can predate a receipt even before the first refresh starts.
      const patches = (listing ?? bootCatalog).patches;
      patches.set(id, { ...patches.get(id), readState });
    }
    const previous = state.threads;
    updateRow(id, { readState });
    if (previous !== state.threads) onCatalogRowChange?.(previous, state.threads);
    if (state.selectedId === id) {
      receiptVersion++;
      if (selected && state.thread?.id === id)
        state.thread = { ...state.thread, readState };
    }
    changed();
  }

  function loadSelectedReceipt(id, generation, peer) {
    const version = receiptVersion;
    readThread(id, { metadataOnly: true })
      .then((reply) => {
        if (
          selection === generation &&
          socket === peer &&
          receiptVersion === version &&
          reply.thread?.id === id
        ) {
          if (state.thread?.id === id && !state.thread.name && reply.thread.name)
            state.thread = { ...state.thread, name: reply.thread.name };
          updateReceipt(id, readReceipt(reply.readState));
        }
      })
      .catch(() => {});
  }

  function readThread(id, { metadataOnly = false } = {}) {
    const compact = metadataOnly && matchingBuilds;
    // Full metadata includes the preview and can satisfy either kind of read.
    const pending = receiptReads.get(id);
    if (pending && (compact || !pending.compact)) return pending.read;
    const reply = compact
      ? request("thread/readMetadata", { threadId: id })
      : request("thread/read", { threadId: id, includeTurns: false });
    const read = reply.finally(() => {
      if (receiptReads.get(id)?.read === read) receiptReads.delete(id);
    });
    receiptReads.set(id, { read, compact });
    return read;
  }

  async function resolveThreadLink(id) {
    const lookup = ++linkLookup,
      generation = selection,
      account = catalogAccount,
      peer = socket;
    const current = () =>
      lookup === linkLookup &&
      generation === selection &&
      account === catalogAccount &&
      peer === socket;
    if (singleThreadId) throw new Error(fixedWindow);
    if (!uuid.test(id) || id !== id.toLowerCase())
      throw new Error("Invalid conversation link.");
    if (state.connection !== "connected")
      throw new Error("Wait for Codex to connect.");
    if (id === state.selectedId) return null;
    try {
      const thread = (await readThread(id, { metadataOnly: true }))?.thread;
      if (!current()) return null;
      if (thread?.id !== id)
        throw new Error("Linked conversation unavailable.");
      if (thread.ephemeral)
        throw new Error("This conversation has no saved transcript.");
      const owner = thread.attachedToThreadId;
      if (owner == null) return { main: id, side: null };
      if (!uuid.test(owner) || owner !== owner.toLowerCase() || owner === id)
        throw new Error("Invalid side conversation owner.");
      const parent =
        state.mainThread?.id === owner
          ? state.mainThread
          : (await readThread(owner, { metadataOnly: true }))?.thread;
      if (!current()) return null;
      if (parent?.id !== owner || parent.ephemeral || parent.attachedToThreadId)
        throw new Error(
          "The main session for this side conversation is unavailable.",
        );
      return { main: owner, side: id };
    } catch (error) {
      if (current()) throw error;
      return null;
    }
  }

  async function acknowledgeRead(id, revision) {
    const displayed = state.thread?.readState;
    if (
      state.connection !== "connected" ||
      state.sessionUnavailable ||
      state.loadingThread ||
      !id ||
      id !== state.selectedId ||
      id !== state.thread?.id ||
      !displayed?.firstUnread ||
      displayed.revision !== revision ||
      state.readConflictRevision === revision ||
      holdUnread ||
      catalogMarks.get(id) === "unread" ||
      pendingRead
    )
      return null;
    const attempt = {};
    const version = receiptVersion;
    const peer = socket;
    const generation = selection;
    pendingRead = attempt;
    const current = () =>
      selection === generation && socket === peer && state.thread?.id === id;
    let received = false;
    try {
      let receipt,
        conflict = false;
      try {
        const reply = await request("thread/readState/update", {
          threadId: id,
          operation: { type: "read" },
          expectedRevision: revision,
        });
        receipt = readReceipt(reply.readState);
      } catch (error) {
        if (!current()) return null;
        if (error.data?.reason !== "readStateConflict") throw error;
        receipt = readReceipt(error.data.readState);
        conflict = true;
      }
      if (!current() || !receipt) return null;
      received = true;
      if (conflict) {
        state.readConflictRevision = frozenReceipt
          ? revision
          : receipt.revision;
      }
      // The daemon may broadcast this update, followed by newer activity, before replying.
      if (version === receiptVersion)
        updateReceipt(id, receipt, !frozenReceipt || !conflict);
      else if (
        frozenReceipt &&
        !conflict &&
        state.thread.readState === displayed
      ) {
        state.thread = { ...state.thread, readState: receipt };
        changed();
      }
      return { readState: receipt, conflict };
    } finally {
      if (pendingRead === attempt) {
        pendingRead = null;
        if (received) changed();
      }
    }
  }

  async function markCatalogRead(id, type, revision) {
    const peer = socket,
      account = catalogAccount,
      visit = selection;
    const current = () =>
      peer === socket &&
      account === catalogAccount &&
      state.connection === "connected";
    const row = () => catalogRow(id);
    const observed = row()?.readState;
    if (
      singleThreadId ||
      !current() ||
      catalogPeer !== peer ||
      !uuid.test(id) ||
      !observed ||
      observed.revision !== revision ||
      type !== (observed.firstUnread ? "read" : "unread")
    )
      throw new Error("Read state changed. Reopen the session menu.");
    if (catalogMarks.has(id))
      throw new Error(
        "A read-state update is already pending for this session.",
      );
    catalogMarks.set(id, type);
    try {
      let receipt,
        conflict = false;
      try {
        const reply = await request("web/catalog/readState/update", {
          threadId: id,
          operation: { type },
          expectedRevision: revision,
        });
        receipt = readReceipt(reply.readState);
      } catch (error) {
        if (!current() || error.data?.reason !== "readStateConflict")
          throw error;
        receipt = readReceipt(error.data.readState);
        conflict = true;
      }
      if (!current() || !row())
        throw new Error("The session catalog changed. Refresh the list.");
      if (
        !receipt ||
        (!conflict &&
          (type === "read"
            ? receipt.firstUnread !== null
            : receipt.firstUnread?.type !== "threadStart"))
      )
        throw new Error(
          "Codex did not confirm the read state. Refresh the list.",
        );
      if (
        visit === selection &&
        state.selectedId === id &&
        !conflict &&
        [revision, receipt.revision].includes(row().readState?.revision)
      )
        holdUnread = type === "unread";
      if (row().readState?.revision === revision) {
        if (conflict && visit === selection && state.thread?.id === id)
          state.readConflictRevision = frozenReceipt
            ? state.thread.readState?.revision
            : receipt.revision;
        updateReceipt(id, receipt, !frozenReceipt);
      }
      if (conflict)
        throw new Error("Read state changed. Reopen the session menu.");
      return receipt;
    } finally {
      if (peer === socket && account === catalogAccount)
        catalogMarks.delete(id);
    }
  }

  function refreshDefaultEffort() {
    if (state.thread?.reasoningEffortSource === "modelDefault") {
      state.thread = {
        ...state.thread,
        reasoningEffort: null,
        reasoningEffortSource: null,
      };
    }
    if (state.thread) resolveDefaultEffort();
  }

  function resolveDefaultEffort() {
    if (filePreviewOnly) return;
    const generation = selection,
      revision = settingsRevision,
      catalogRevision = state.modelListRevision,
      account = catalogAccount,
      { model, reasoningEffort } = state.thread;
    if (!model || reasoningEffort != null) return;
    listModels(model)
      .then((models) => {
        const effort = models.find(
          (entry) => entry.model === model || entry.id === model,
        )?.defaultReasoningEffort;
        if (
          !effort ||
          generation !== selection ||
          revision !== settingsRevision ||
          catalogRevision !== state.modelListRevision ||
          account !== catalogAccount ||
          state.thread?.model !== model
        )
          return;
        state.thread = {
          ...state.thread,
          reasoningEffort: effort,
          reasoningEffortSource: "modelDefault",
        };
        changed();
      })
      .catch(() => {});
  }

  function clearGoal() {
    clearTimeout(goalRetry);
    goalRevision++;
    goalIdentity++;
    goalObjectiveIdentity++;
    goalOwner = null;
    goalRead = null;
    goalWrite = null;
    goalManage = false;
    state.goal = null;
  }
  function setGoal(goal, owner) {
    if (
      goal !== null &&
      (goal?.threadId !== owner ||
        typeof goal.objective !== "string" ||
        !goal.objective.trim() ||
        typeof goal.status !== "string")
    )
      return false;
    const previous = state.goal;
    const changedObjective =
      goal?.objective !== previous?.objective ||
      goal?.createdAt !== previous?.createdAt ||
      goal?.status !== previous?.status;
    if (changedObjective) goalObjectiveIdentity++;
    if (
      changedObjective ||
      currentGoalBudget(goal?.tokenBudget) !==
        currentGoalBudget(previous?.tokenBudget)
    )
      goalIdentity++;
    state.goal = goal;
    return true;
  }
  function hydrateGoal(refresh = false, retryDelay = 1000) {
    const owner = state.thread?.id;
    if (
      !owner ||
      state.connection !== "connected" ||
      owner !== state.selectedId ||
      state.thread.ephemeral ||
      activeSideStorage === "temporary" ||
      goalsUnsupported ||
      goalRead ||
      (!refresh && goalOwner === owner)
    )
      return;
    clearTimeout(goalRetry);
    goalOwner = owner;
    const read = (goalRead = {});
    const revision = goalRevision;
    request("thread/goal/get", { threadId: owner }, (reply) => {
      if (goalRead !== read) return;
      goalRead = null;
      // A newer event wins on goal data. Only the direct read grants management.
      const current = revision !== goalRevision || setGoal(reply?.goal, owner);
      goalManage = current && reply?.canManage === true;
      changed();
    }).catch((error) => {
      if (goalRead !== read) return;
      goalRead = null;
      goalManage = false;
      if (error.code === -32601) goalsUnsupported = true;
      else if ([-32603, -32001, -32000].includes(error.code))
        goalRetry = setTimeout(
          () => hydrateGoal(true, Math.min(retryDelay * 2, 60_000)),
          retryDelay,
        );
      changed();
    });
  }

  function goalScope() {
    const threadId = goalOwner;
    const attached = () =>
      goalManage &&
      state.connection === "connected" &&
      !state.loadingThread &&
      !state.creatingSide &&
      !state.sessionUnavailable &&
      state.selectedId === threadId &&
      subscription === threadId &&
      state.thread?.id === threadId &&
      state.thread.canAcceptDirectInput === true &&
      !state.thread.ephemeral &&
      activeSideStorage !== "temporary";
    if (!attached() || state.goalSaving) return null;
    const goal = state.goal;
    if (goal && !Number.isSafeInteger(goal.createdAt)) return null;
    const actions = goal ? ["delete"] : ["create"];
    if (goal && GOAL_STATUSES.has(goal.status)) actions.unshift("editObjective");
    const oldBudget = currentGoalBudget(goal?.tokenBudget);
    if (goal && oldBudget !== undefined && GOAL_STATUSES.has(goal.status)) {
      actions.unshift("editBudget");
      if (goal.status === "budgetLimited") actions.unshift("resumeWithBudget");
    }
    if (goal?.status === "active") actions.unshift("pause");
    else if (["paused", "blocked", "usageLimited"].includes(goal?.status))
      actions.unshift("resume");
    const identity = goalIdentity;
    const objectiveIdentity = goalObjectiveIdentity;
    const visit = selection;
    const peer = socket;
    const account = catalogAccount;
    const viewing = () =>
      visit === selection &&
      peer === socket &&
      account === catalogAccount &&
      threadId === goalOwner;
    const sameGoal = (action) =>
      action === "editObjective"
        ? objectiveIdentity === goalObjectiveIdentity
        : identity === goalIdentity;
    const valid = (action) => viewing() && sameGoal(action) && attached();
    const expected = goal && {
      objective: goal.objective,
      status: goal.status,
      createdAt: goal.createdAt,
    };
    return {
      threadId,
      actions,
      valid,
      async readObjective() {
        if (
          !valid("editObjective") ||
          !actions.includes("editObjective") ||
          state.goalSaving
        )
          throw new Error("The goal changed. Open its actions again.");
        const reply = await request("web/goal/change", {
          threadId,
          action: "readObjective",
          expected,
        });
        if (!valid("editObjective"))
          throw new Error("The goal changed. Open its actions again.");
        if (
          typeof reply?.objective !== "string" ||
          !reply.objective.trim() ||
          typeof reply.revision !== "string" ||
          !reply.revision
        )
          throw new Error("Codex did not return the current objective.");
        return { objective: reply.objective, revision: reply.revision };
      },
      async change(action, objective, tokenBudget = "", objectiveRevision) {
        if (!valid(action) || !actions.includes(action) || state.goalSaving)
          throw new Error("The goal changed. Open its actions again.");
        const params = { threadId, action };
        const editBudget =
          action === "editBudget" || action === "resumeWithBudget";
        const budget = goalBudgetValue(tokenBudget);
        if ((action === "create" || editBudget) && budget === undefined)
          throw new Error(
            "Enter a token budget from 1 to 9223372036854775807.",
          );
        if (action === "create") {
          const text = typeof objective === "string" ? objective.trim() : "";
          if (!text) throw new Error("Enter a goal objective.");
          if ([...text].length > 4000)
            throw new Error("Use 4,000 characters or fewer for the objective.");
          params.objective = text;
          if (budget !== null) params.tokenBudget = budget;
        } else {
          params.expected = { ...expected };
          if (action === "editObjective") {
            if (typeof objective !== "string" || !objective.trim())
              throw new Error("Enter a goal objective.");
            if (typeof objectiveRevision !== "string" || !objectiveRevision)
              throw new Error("Read the current objective before saving.");
            params.objective = objective;
            params.revision = objectiveRevision;
          } else if (editBudget) {
            const used = goalTokenCount(state.goal.tokensUsed);
            if (
              action === "resumeWithBudget" &&
              (budget === null || (used !== null && BigInt(budget) <= used))
            )
              throw new Error(
                "Enter a total token budget greater than the tokens already used to resume this goal.",
              );
            params.tokenBudget = budget;
            params.expected.tokenBudget = oldBudget;
          }
        }
        const write = (goalWrite = { action });
        const revision = goalRevision;
        changed();
        try {
          await request("web/goal/change", params, (reply) => {
            if (goalWrite !== write || !sameGoal(action)) return;
            const confirmed = reply?.goal;
            if (
              confirmed?.threadId === threadId &&
              revision !== goalRevision &&
              state.goal
            ) {
              // Usage can advance while the mutation response is in flight.
              const observed = goalTokenCount(state.goal.tokensUsed);
              if (
                observed !== null &&
                observed > (goalTokenCount(confirmed.tokensUsed) ?? -1n)
              )
                confirmed.tokensUsed = state.goal.tokensUsed;
              if (
                action === "editObjective" &&
                currentGoalBudget(state.goal.tokenBudget) !== oldBudget
              )
                confirmed.tokenBudget = state.goal.tokenBudget;
              for (const key of ["timeUsedSeconds", "updatedAt"])
                if (
                  Number.isFinite(state.goal[key]) &&
                  (!Number.isFinite(confirmed[key]) ||
                    state.goal[key] > confirmed[key])
                )
                  confirmed[key] = state.goal[key];
            }
            if (
              (action === "delete" ? confirmed !== null : !confirmed) ||
              !setGoal(confirmed, threadId)
            )
              throw new Error("Codex did not confirm the goal change.");
            goalRevision++;
          });
          return viewing();
        } catch (error) {
          if (visit !== selection || account !== catalogAccount) return false;
          if (error.connectionClosed)
            throw new Error(
              "Connection lost. Check the goal after reconnecting.",
            );
          if (!viewing()) return false;
          if (error.code === -32601) goalManage = false;
          else hydrateGoal(true);
          throw error;
        } finally {
          if (goalWrite === write) {
            goalWrite = null;
            changed();
          }
        }
      },
    };
  }

  function applyAutoAnswer(result) {
    if (
      !state.autoAnswer ||
      result?.threadId !== state.autoAnswer.threadId ||
      typeof result.enabled !== "boolean"
    )
      return false;
    state.autoAnswer = { threadId: result.threadId, enabled: result.enabled };
    changed();
    return true;
  }

  function loadAutoAnswer() {
    const thread = state.thread;
    if (
      thread?.canAcceptDirectInput !== true ||
      !uuid.test(thread.id) ||
      thread.id !== thread.id.toLowerCase() ||
      thread.ephemeral ||
      activeSideStorage === "temporary"
    )
      return;
    const scope = (state.autoAnswer = { threadId: thread.id });
    request("web/autoAnswer/get", { threadId: thread.id }, (result) => {
      if (state.autoAnswer === scope) applyAutoAnswer(result);
    }).catch(() => {});
  }

  async function setAutoAnswer(threadId, enabled) {
    const current = state.autoAnswer;
    if (
      writableThread() !== threadId ||
      state.selectedId !== threadId ||
      state.creatingSide ||
      current?.threadId !== threadId ||
      typeof current.enabled !== "boolean" ||
      typeof enabled !== "boolean"
    )
      throw new Error("Open a writable session to change auto-answer.");
    if (current.saving || current.enabled === enabled) return;
    const pending = (state.autoAnswer = { ...current, saving: true });
    changed();
    try {
      await request("web/autoAnswer/set", { threadId, enabled }, (result) => {
        if (state.autoAnswer === pending && !applyAutoAnswer(result))
          throw new Error("The host did not confirm the auto-answer setting.");
      });
    } catch (error) {
      if (state.autoAnswer !== pending) return;
      state.autoAnswer = current;
      changed();
      throw error;
    }
  }

  function hydrateContext() {
    if (state.tokenUsage || !state.thread?.path) return;
    const threadId = state.thread.id,
      generation = selection,
      version = contextRevision,
      peer = socket;
    request("web/threadContext", { threadId })
      .then(({ tokenUsage, model }) => {
        if (
          tokenUsage?.last &&
          (!model || state.thread?.model === model) &&
          generation === selection &&
          version === contextRevision &&
          peer === socket &&
          state.thread?.id === threadId
        ) {
          state.tokenUsage = tokenUsage;
          changed();
        }
      })
      .catch(() => {});
  }

  function updateCatalogModel(id, settings) {
    const fields = {};
    for (const key of ["model", "modelProvider"]) {
      if (typeof settings[key] === "string" || settings[key] === null)
        fields[key] = settings[key];
    }
    if (!Object.keys(fields).length) return false;
    if (listing)
      listing.patches.set(id, { ...listing.patches.get(id), ...fields });
    const row = catalogRow(id);
    if (!row || Object.keys(fields).every((key) => fields[key] === row[key]))
      return false;
    updateRow(id, fields);
    if (state.mainThread?.id === id)
      state.mainThread = { ...state.mainThread, ...fields };
    if (unreadRows.has(id))
      unreadRows.set(id, { ...unreadRows.get(id), ...fields });
    state.catalogMetadataRevision++;
    return true;
  }

  function rememberedTrialEfforts(thread) {
    const saved = trialEfforts.get(thread.id);
    if (!saved) return null;
    if (saved.model === thread.model && saved.provider === thread.modelProvider) return saved;
    trialEfforts.delete(thread.id);
    return null;
  }

  function modelTrialView(thread) {
    const efforts = rememberedTrialEfforts(thread);
    return {
      resumed: selection !== newThreadSelection,
      mode: thread.collaborationMode?.mode || "default",
      serviceTier: thread.serviceTier ?? null,
      defaultEffort: efforts?.default ?? null,
      planEffort: efforts?.plan ?? null,
    };
  }

  function applySettings(settings) {
    const saved = trialEfforts.get(state.thread.id);
    if (saved) {
      if ((settings.model && saved.model !== settings.model) ||
          (settings.modelProvider && saved.provider !== settings.modelProvider)) {
        trialEfforts.delete(state.thread.id);
      } else if (Object.hasOwn(settings, "reasoningEffort")) {
        const mode = settings.collaborationMode?.mode || state.thread.collaborationMode?.mode || "default";
        saved[mode] = settings.reasoningEffort;
      }
    }
    if ((Object.hasOwn(settings, "cwd") && settings.cwd !== state.thread.cwd) ||
        (Object.hasOwn(settings, "environments") &&
          localWorktreeDirectory(settings.environments, settings.cwd) !==
          localWorktreeDirectory(state.thread.environments, state.thread.cwd))) {
      worktreeCommand = undefined;
      worktreeScopeChanged = true;
      worktreeRevision++;
    }
    updateCatalogModel(state.thread.id, settings);
    if (
      (Object.hasOwn(settings, "model") &&
        state.thread.model !== settings.model) ||
      (Object.hasOwn(settings, "modelProvider") &&
        settings.modelProvider !== state.thread.modelProvider)
    ) {
      contextRevision++;
      state.tokenUsage = null;
    }
    settingsRevision++;
    state.thread = {
      ...state.thread,
      ...settings,
      reasoningEffortSource:
        settings.reasoningEffort == null ? null : "session",
    };
    resolveDefaultEffort();
    changed();
  }

  let creating = null;
  let queueRead = null;
  let queueMove = null;
  let queuePreviewSupported = false;
  let queueRevisionEdits = false;
  let queueSupportsExpectedInput = false;
  function refreshQueue(threadId, { invalidate = true } = {}) {
    if (threadId !== state.selectedId) return;
    if (queueRead?.current()) {
      if (invalidate) queueRead.invalidated = true;
      return queueRead.promise;
    }
    const read = { current: sessionVisit(threadId), invalidated: false };
    queueRead = read;
    read.promise = readQueue(threadId, read);
    return read.promise;
  }

  function refreshQueueUnless(threadId, current, observed) {
    if (observed(state.queued)) return;
    // A change notification may already be reading the acknowledged write.
    if (queueRead?.current()) {
      void queueRead.promise.then(rows => {
        if (current() && !observed(rows)) void refreshQueue(threadId);
      });
    } else void refreshQueue(threadId);
  }

  function reportQueue(threadId, rows) {
    // A missing queue entry may already be in the history being restored.
    if (drainQueueVisit?.restoring) drainQueueVisit.restoring.snapshot = rows;
    else onQueueSnapshot(threadId, rows);
  }

  async function findDeliveredPrompt(threadId, clientId, text, current) {
    // Confirm an older submission by its client ID, even when prompts have identical text.
    if (!current() || !text || !supportsIndexedHistory() || !userSearchEditsSupported) return false;
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const read = (method, params) => request(method, { threadId, ...params }, undefined, signal);
    const cursors = new Set();
    const forward = "thread/searchOccurrences", reverse = "thread/searchOccurrences/reverse";
    let method = reverseOccurrenceSearchSupported ? reverse : forward;
    let cursor = null, previousTurn, previousItem;
    do {
      cursors.add(cursor);
      const limit = method === reverse && !cursor ? 1 : THREAD_PAGE;
      const params = { searchTerm: text, role: "user", limit, cursor };
      const page = await read(method, params).catch(error => {
        if (cursor || method !== reverse || !current() || !unavailableHistoryMethod(error, reverse)) throw error;
        reverseOccurrenceSearchSupported = false;
        method = forward;
        return read(method, { ...params, limit: THREAD_PAGE });
      });
      if (!current() || !validMatchPage(page)) return false;
      for (const hit of page.data) {
        if (hit.role !== "user" || (hit.turnId === previousTurn && hit.itemId === previousItem)) continue;
        previousTurn = hit.turnId;
        previousItem = hit.itemId;
        const { data } = await read("thread/items/read", {
          turnId: hit.turnId, itemIds: [hit.itemId], deferImages: true, webUserSearchItem: hit.itemId,
        });
        if (!current()) return false;
        if (data?.length === 1 && data[0].turnId === hit.turnId && data[0].item?.id === hit.itemId &&
            data[0].item.type === "userMessage" && data[0].item.clientId === clientId) return true;
      }
      cursor = page.nextCursor;
    } while (cursor && !cursors.has(cursor));
    return false;
  }

  async function readQueue(threadId, read) {
    try {
      do {
        read.invalidated = false;
        const rows = [];
        const cursors = new Set();
        let cursor, startingId, guarded;
        do {
          const visit = drainQueueVisit;
          const watch = !cursor && visit?.id === threadId && visit.account === catalogAccount && !visit.watchUnsupported;
          const params = { threadId, limit: 50, ...(cursor && { cursor }), ...(watch && { watchDuringDrain: true }),
            ...(queuePreviewSupported && { deferMedia: true }) };
          const page = await request("thread/queue/list", params, undefined, AbortSignal.timeout(READ_TIMEOUT_MS)).catch(error => {
            if (watch && visit === drainQueueVisit && read.current() &&
                error.code === -32601 && error.message === "Unsupported browser request") {
              visit.watchUnsupported = true;
              read.invalidated = true;
            }
            if (!read.invalidated) throw error;
          });
          if (!read.current() || queueRead !== read) return;
          // An offset cursor belongs to the queue order on the page that issued it.
          if (read.invalidated) break;
          if (!Array.isArray(page?.data))
            throw new Error("The daemon returned an invalid queue.");
          if (!cursor) {
            startingId = page.webStartingId ?? null;
            guarded = page.supportsExpectedInput === true;
          }
          rows.push(...page.data);
          cursor = page.nextCursor;
          if (cursor && cursors.has(cursor))
            throw new Error("The daemon returned a repeated queue cursor.");
          cursors.add(cursor);
        } while (cursor);
        if (read.invalidated) continue;
        // Keep unchanged submissions attached to their controls across native queue snapshots.
        const previous = new Map(state.queued.map(item => [item.id, item]));
        for (const [i, item] of rows.entries()) {
          const old = previous.get(item.id);
          if (old && sameCatalogData(old, item)) rows[i] = old;
        }
        if (rows.length !== state.queued.length || rows.some((row, i) => row !== state.queued[i]))
          state.queued = rows;
        state.queueReadFailed = false;
        state.queueStartingId = startingId;
        queueSupportsExpectedInput = guarded;
        reportQueue(threadId, state.queued);
        changed();
        return state.queued;
      } while (read.current());
    } catch (error) {
      if (read.current() && queueRead === read) {
        state.queueReadFailed = error.code !== -32601 &&
          !(error.code === -32600 && /unknown (variant|method).*thread\/queue\/list/i.test(error.message));
        reportQueue(threadId, null);
        changed();
      }
    } finally {
      if (queueRead === read) queueRead = null;
    }
  }

  async function readQueuedInput(threadId, item, signal) {
    const current = sessionVisit(threadId);
    const present = () => current() && state.thread?.id === threadId && !state.sessionUnavailable && state.queued.includes(item);
    const unavailable = "This queued message changed or has already started. Reopen it to read its current input.";
    signal?.throwIfAborted();
    if (!present()) throw new Error(unavailable);
    const preview = item.input ?? item.content;
    if (item.webInputRevision === undefined) return preview;
    if (!queuePreviewSupported || typeof item.webInputRevision !== "string" || !item.webInputRevision || !Array.isArray(preview))
      throw new Error(unavailable);
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const reply = await request("web/queue/read", { threadId, queuedSubmissionId: item.id, expectedRevision: item.webInputRevision },
      undefined, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (!present() || !Array.isArray(reply?.input) || reply.input.length !== preview.length ||
        !preview.every((part, index) => {
          if (typeof part?.type !== "string") return false;
          const full = reply.input[index];
          if ((part.type === "image" || part.type === "audio") && !Object.hasOwn(part, "url") &&
              typeof full?.url === "string" && /^data:/i.test(full.url)) {
            const { url, ...metadata } = full;
            return sameCatalogData(metadata, part);
          }
          return sameCatalogData(full, part);
        }))
      throw new Error(unavailable);
    return reply.input;
  }

  function editQueued(threadId, item) {
    const current = sessionVisit(threadId);
    if (
      !daemonVersionAtLeast(daemonVersion, 170) ||
      !Array.isArray(item?.input) ||
      state.queueStartingId === item.id ||
      state.thread?.canAcceptDirectInput !== true ||
      !current() ||
      state.loadingThread ||
      state.sessionUnavailable ||
      state.thread.id !== threadId
    )
      return null;
    const input = item.input;
    let lastQueue, lastRow = item;
    let unchanged = true;
    const plain = input.filter(editableQueueText);
    const editable = plain.filter(part => !promptInputFile(part));
    if (!editable.length) return null;
    const original = editable.map(part => part.text);
    const present = () => {
      if (
        !current() ||
        state.thread?.canAcceptDirectInput !== true ||
        state.loadingThread ||
        state.sessionUnavailable ||
        state.queueStartingId === item.id
      )
        return false;
      if (lastQueue === state.queued) return unchanged;
      lastQueue = state.queued;
      const row = lastQueue.find((entry) => entry.id === item.id);
      if (row !== lastRow) {
        lastRow = row;
        unchanged = row?.webInputRevision === item.webInputRevision && sameCatalogData(row?.input, input);
      }
      return unchanged;
    };
    return {
      current,
      present,
      original,
      input,
      async save(changes, onConfirmed) {
        if (changes.length !== editable.length) throw new Error("The number of editable text parts changed.");
        // The relay expects a value for each plain text part, including stored file references.
        let next = 0;
        const texts = plain.map(part => part === editable[next] ? changes[next++] : part.text);
        const stale = "This queued message changed or has already started. Reopen it to edit the current text.";
        if (!present()) throw new Error(stale);
        let expected = { expectedInput: input };
        if (item.webInputRevision !== undefined) {
          if (queueRevisionEdits && (queueSupportsExpectedInput || state.temporarySideId === threadId)) {
            expected = { expectedRevision: item.webInputRevision };
          } else {
            expected = { expectedInput: await readQueuedInput(threadId, lastRow) };
            if (!present()) throw new Error(stale);
          }
        }
        const backup = temporaryDrafts.get(item.id);
        const corrected = backup && { ...backup, text: texts.join("\n\n") };
        if (
          corrected &&
          onSideDraft({ ...corrected, status: "queued" }) === false
        ) {
          onSideDraft({ ...backup, status: "queued" });
          throw new Error(
            "There is not enough draft storage for this edit. Shorten it and reopen the message.",
          );
        }
        if (corrected) temporaryDrafts.set(item.id, corrected);
        let updated;
        try {
          updated = await request("web/queue/edit", {
            threadId,
            queuedSubmissionId: item.id,
            ...expected,
            texts,
          });
        } catch (error) {
          if (
            corrected &&
            !error.connectionClosed &&
            temporaryDrafts.get(item.id) === corrected
          ) {
            temporaryDrafts.set(item.id, backup);
            onSideDraft({ ...backup, status: "queued" });
          }
          throw error;
        }
        if (current()) {
          if (updated?.updated !== true)
            throw new Error(
              "Codex could not confirm the edit. Check this session’s queue before trying again.",
            );
          onConfirmed();
          let index = 0;
          const expected = input.map(part =>
            editableQueueText(part) ? { ...part, text: texts[index++] } : part,
          );
          const matchesEdit = rows => rows?.some(row => row.id === item.id && sameCatalogData(row.input, expected));
          refreshQueueUnless(threadId, current, matchesEdit);
        }
      },
    };
  }

  async function moveQueued(threadId, expected, fromId, toId, direction) {
    const generation = selection;
    const account = catalogAccount;
    const peer = socket;
    function checkOwner() {
      if (
        peer !== socket ||
        account !== catalogAccount ||
        generation !== selection ||
        writableThread() !== threadId ||
        state.selectedId !== threadId
      )
        throw new Error(
          "The selected session changed before moving the message.",
        );
    }
    checkOwner();
    if (queueMove?.id === threadId) return;
    const move = { id: threadId };
    queueMove = move;
    changed();
    async function apply() {
      checkOwner();
      const rows = await refreshQueue(threadId);
      checkOwner();
      const ids = rows?.map((row) => row.id);
      if (
        !ids ||
        (direction !== -1 && direction !== 1) ||
        ids.length !== expected.length ||
        ids.some((id, i) => id !== expected[i]) ||
        new Set(ids).size !== ids.length
      )
        throw new Error("The queue changed. Check the order and try again.");
      const visible = rows.filter((row) => !isStreamRetry(row));
      const index = visible.findIndex((row) => row.id === fromId);
      if (fromId === state.queueStartingId || toId === state.queueStartingId)
        throw new Error("The first queued message is already starting.");
      if (index < 0 || visible[index + direction]?.id !== toId)
        throw new Error(
          "The queued messages are no longer next to each other.",
        );
      const from = ids.indexOf(fromId);
      const to = ids.indexOf(toId);
      [ids[from], ids[to]] = [ids[to], ids[from]];
      await request("thread/queue/reorder", {
        threadId,
        queuedSubmissionIds: ids,
      });
    }
    try {
      if (globalThis.navigator?.locks)
        await navigator.locks.request(`codex-web-queue-${threadId}`, apply);
      else await apply();
    } finally {
      if (
        peer === socket &&
        account === catalogAccount &&
        generation === selection &&
        threadId === state.selectedId
      )
        await refreshQueue(threadId);
      if (queueMove === move) queueMove = null;
      changed();
    }
  }
  let olderCursor, olderRequest, initialHistory, initialPageTask;
  const streamedItemPositions = new WeakMap();
  const executingToolByItems = new WeakMap();

  function latestExecutingTool(turn) {
    if (turn?.status !== "inProgress" || turn.id !== state.activeTurnId || !turn.items?.length)
      return;
    if (executingToolByItems.has(turn.items)) return executingToolByItems.get(turn.items);
    let latest;
    for (const item of turn.items) {
      if (!isExecutingTool(item)) continue;
      if (
        latest?.startedAtMs != null &&
        item.startedAtMs != null &&
        latest.startedAtMs > item.startedAtMs
      )
        continue;
      latest = item;
    }
    executingToolByItems.set(turn.items, latest);
    return latest;
  }

  const savedItemPages = new WeakMap();
  const userEdits = new WeakMap();
  const legacySearchAnchors = new Map();
  const searchHistoryRoots = new WeakMap();
  const checkpointImpacts = new WeakMap();
  const savedImages = new WeakMap();
  const outputReads = new WeakMap();
  let checkLegacyTail = false, matchingBuilds = false;
  let turnLocationSupported = false, sideLinkOpenSupported = false, sideResumeSupported = false;
  const visitedHistoryCursors = new Set();
  let details = new Map();
  const liveCatalogTurns = new Map();
  let catalogPreviewUnsupported = false;
  let catalogItemPageSupported = false;
  let catalogMessageExcerptsSupported = false;
  let itemTypesSupported = false;
  let userSearchEditsSupported = false;
  let reverseOccurrenceSearchSupported = false;
  let archiveOccurrencesSupported = false;
  let catalogOccurrencesSupported = false, unsupportedCatalogThread;
  let archivePreviewSupported = false;
  const archiveMatchOrigins = new WeakMap();
  let acceptsSearchRole = true;
  let acceptsSearchTurn = true;
  let legacySearchUnavailable = false;
  const previewQueue = new Map();
  let openingPreview;
  let catalogOpeningVisit;
  let previewAfterSelection;
  const previewChildren = new Map();
  const pendingChildPreviews = new Set();
  let visiblePreviewFamily, childPreviewParent, preferChildPreview = true;
  let scanAllPreviews = false, backgroundPreviews = false;
  let preferredPreviewIds,
    focusedPreviewId,
    preferFilteredPreview = true;
  const previewJobs = new Map();
  const previewContinuations = [];
  let preferNewPreview = true;
  let decisionCheck, unreadCheck;
  const unreadRows = new Map(),
    unreadOnlyRows = new Set(),
    unreadPages = new Map();
  let unreadReceiptsUnavailable = false,
    legacyReceiptPages = false;
  const decisionRows = new Map();

  function quotaThread() {
    if (filePreviewOnly || !socket || state.connection !== "connected") return null;
    const id = state.selectedId;
    if (!id) return undefined;
    // An old transcript read may succeed even when the provider's thread is not loaded.
    if (state.loadingThread || subscription !== id || !hasLoadedHistory(id))
      return null;
    if (daemonVersionAtLeast(daemonVersion, 175)) return id;
    // Only a confirmed first-party thread can use the older daemon's default-account snapshot.
    return state.thread.modelProvider === "openai" ? undefined : null;
  }

  const quotas = accountQuotas(request, (snapshots, primaryId) => {
    state.accountRateLimits = snapshots;
    state.rateLimits =
      snapshots.find((snapshot) => snapshot.limitId === primaryId) ?? null;
    changed();
  });

  function shouldReadHostResources() {
    return monitorHost && !filePreviewOnly && !resourcesUnsupported &&
      state.connection === "connected" && !globalThis.document?.hidden && hostResourcesVisible();
  }
  function syncHostResourcePolling() {
    syncHostProcessPolling();
    const poll = shouldReadHostResources();
    if (poll === (resourceTimer !== undefined)) return;
    if (poll) {
      resourceTimer = setInterval(refreshHostResources, 3000);
      refreshHostResources();
    } else {
      clearInterval(resourceTimer);
      resourceTimer = undefined;
    }
  }

  function processDemand() {
    const demand = monitorHost && !filePreviewOnly && socket && state.connection === "connected"
      ? hostProcessRequest() : null;
    return !globalThis.document?.hidden || demand?.paused ? demand : null;
  }

  function sameProcessRequest(view, demand) {
    return view && demand && view.peer === socket && view.account === catalogAccount &&
      view.sort === demand.sort && view.query === demand.query;
  }

  function syncHostProcessPolling() {
    const demand = processDemand();
    const previous = processView;
    const same = sameProcessRequest(previous, demand);
    if ((!demand && !previous) || (same && Boolean(previous.paused) === Boolean(demand.paused))) return;
    if (previous) {
      clearTimeout(previous.timer);
      previous.controller.abort();
    }
    if (same && demand.paused) {
      processView = { ...previous, paused: true };
      return;
    }
    processView = null;
    onHostProcesses(null);
    if (!demand) return;

    const view = { ...demand, paused: false, peer: socket, account: catalogAccount, controller: new AbortController() };
    processView = view;
    if (previous && previous.query !== view.query && previous.sort === view.sort) {
      view.timer = setTimeout(() => pollProcesses(view), 150);
    } else {
      void pollProcesses(view);
    }
  }

  async function pollProcesses(view) {
    const current = () => processView === view && sameProcessRequest(view, processDemand());
    if (!current()) return syncHostProcessPolling();
    try {
      const frame = await request("web/resources/processes",
        { sort: view.sort, query: view.query }, undefined, view.controller.signal);
      if (!current()) return syncHostProcessPolling();
      if (typeof frame?.supported !== "boolean" || !Array.isArray(frame.rows) ||
          (frame.rows.length && (!Number.isSafeInteger(frame.sampledAtMs) || !Number.isFinite(new Date(frame.sampledAtMs).getTime()))) ||
          frame.rows.length > 20 || !frame.rows.every(row => Number.isSafeInteger(row?.pid) && typeof row.name === "string")) {
        throw new Error("Invalid process readings.");
      }
      onHostProcesses(frame);
      if (!frame.supported) return;
    } catch (error) {
      if (!current()) return syncHostProcessPolling();
      if (error.code === -32601) {
        onHostProcesses({ supported: false, rows: [] });
        return;
      }
      onHostProcesses(null, error);
    }
    view.timer = setTimeout(() => pollProcesses(view), 3000);
  }

  function refreshHostResources() {
    if (!shouldReadHostResources()) return;
    if (resourceJob) return resourceJob;
    const peer = socket;
    const after = state.hostResources?.samples.at(-1)?.atMs;
    const job = request(
      "web/resources/read",
      after == null ? {} : { afterMs: after },
    )
      .then((frame) => {
        if (peer !== socket) return;
        state.hostResources = mergeHostResources(
          state.hostResources,
          frame,
          after,
        );
        changed();
      })
      .catch((error) => {
        if (peer !== socket) return;
        resourcesUnsupported = error.code === -32601;
        if (resourcesUnsupported) syncHostResourcePolling();
        if (state.hostResources) {
          state.hostResources = null;
          changed();
        }
      })
      .finally(() => {
        if (resourceJob === job) resourceJob = null;
      });
    resourceJob = job;
    return job;
  }

  let bootCatalog;
  const boundedCatalogPrefixes = new WeakSet();
  function request(method, params, applyResult, signal, adoptId) {
    if (bootCatalog && !applyResult && !signal && adoptId === undefined) {
      const match = bootCatalog.pages.findIndex(q => q.method === method && sameCatalogData(q.params, params));
      if (match !== -1) {
        const { promise, bounded } = bootCatalog.pages.splice(match, 1)[0];
        if (method !== "thread/list") return promise;
        const peer = socket, account = catalogAccount;
        return promise.then(result => {
          if (result?.webCatalogDeferred !== true) {
            if (bounded && result?.nextCursor) boundedCatalogPrefixes.add(result);
            return result;
          }
          if (socket !== peer || catalogAccount !== account) throw new Error("The session catalog changed.");
          return request(method, params);
        });
      }
    }
    if (!signal && method === "thread/list" && params?.sectionId)
      signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (socket?.readyState !== 1) throw new Error("Disconnected from Codex.");
      const id = adoptId ?? `web-${++serial}`;
      pending.set(id, { method, resolve, reject, applyResult });
      if (method === "web/sideConversation/resume") sideOpen.requestId = id;
      if (signal) {
        const peer = socket;
        const abort = () => {
          pending.delete(id);
          if (
            method === "thread/search" &&
            peer === socket &&
            peer.readyState === 1 &&
            daemonVersionAtLeast(daemonVersion, 171)
          ) {
            // Native cancellation is scoped to the original request on this connection.
            request("thread/search/cancel", { requestId: id }).catch(() => {});
          }
          reject(signal.reason);
          if (deferredRestartRound !== undefined) queueMicrotask(changed);
        };
        signal.addEventListener("abort", abort, { once: true });
        pending.get(id).cleanup = () =>
          signal.removeEventListener("abort", abort);
      }
      try {
        if (adoptId !== undefined) return;
        if (method === promptUploadMethod && params.blob instanceof Blob) {
          const header = new Blob([binaryFileHeader(id, params.threadId, params.name)]);
          if (header.size > 4096) throw new Error("Choose a filename of up to 255 bytes.");
          const frame = new Blob([header, params.blob]);
          if (frame.size > MAX_WEB_FRAME_BYTES)
            throw new Error(uploadLimit(params.name, true));
          socket.send(frame);
          return;
        }
        const message = JSON.stringify({ id, method, params });
        if (
          (Array.isArray(params?.input) || method === "web/queue/edit" || method === promptUploadMethod) &&
          !fitsWebFrame(message)
        ) {
          throw new Error(method === promptUploadMethod
            ? uploadLimit(params.name, false)
            : "The message exceeds the 16 MiB encoded message limit. Remove an attachment or shorten the text.");
        }
        socket.send(message);
      } catch (error) {
        pending.get(id)?.cleanup?.();
        pending.delete(id);
        reject(error);
      }
    });
  }

  function report(error) {
    if (!state.sessionUnavailable) state.error = error.message;
    changed();
  }

  function preferencesError(error) {
    state.preferencesError = error.message;
    changed();
  }

  function applyPreferences(preferences) {
    // Older bridges omit preferences added in newer releases.
    const {
      activityGroups = "auto",
      desktopActivityGroups = activityGroups === "auto"
        ? "expanded"
        : activityGroups,
      mobileActivityGroups = activityGroups === "auto"
        ? "collapsed"
        : activityGroups,
      copyFormat = "raw",
      installationName = "",
      slackRecipients = [],
      diffLayout = "auto",
      diffWrap = false,
      desktopViewerWrap = preferences?.diffWrap ??
        DEFAULT_VIEWER.desktopViewerWrap,
      mobileViewerWrap = preferences?.diffWrap ??
        DEFAULT_VIEWER.mobileViewerWrap,
      desktopViewerFontSize = DEFAULT_VIEWER.desktopViewerFontSize,
      mobileViewerFontSize = DEFAULT_VIEWER.mobileViewerFontSize,
      resourceMounts = ["/"],
    } = preferences || {};
    const width = preferences?.sessionListWidth;
    if (
      (width != null &&
        (!Number.isInteger(width) || width < 240 || width > 4096)) ||
      !ccxBoot.validTheme(preferences?.palette, preferences?.colorScheme) ||
      !["auto", "collapsed", "expanded"].includes(activityGroups) ||
      !["expanded", "collapsed"].includes(desktopActivityGroups) ||
      !["expanded", "collapsed"].includes(mobileActivityGroups) ||
      (Object.hasOwn(preferences, "desktopKeepCurrentGroupCollapsed") &&
        typeof preferences.desktopKeepCurrentGroupCollapsed !== "boolean") ||
      (Object.hasOwn(preferences, "mobileKeepCurrentGroupCollapsed") &&
        typeof preferences.mobileKeepCurrentGroupCollapsed !== "boolean") ||
      (Object.hasOwn(preferences, "desktopPinTurnPrompt") &&
        typeof preferences.desktopPinTurnPrompt !== "boolean") ||
      (Object.hasOwn(preferences, "mobilePinTurnPrompt") &&
        typeof preferences.mobilePinTurnPrompt !== "boolean") ||
      !["raw", "markdown"].includes(copyFormat) ||
      !["auto", "unified", "split"].includes(diffLayout) ||
      typeof diffWrap !== "boolean" ||
      typeof desktopViewerWrap !== "boolean" ||
      typeof mobileViewerWrap !== "boolean" ||
      !ccxBoot.validFontSize(desktopViewerFontSize) ||
      !ccxBoot.validFontSize(mobileViewerFontSize) ||
      (Object.hasOwn(preferences, "desktopFontSizes") &&
        !validFontSizes(preferences.desktopFontSizes)) ||
      (Object.hasOwn(preferences, "mobileFontSizes") &&
        !validFontSizes(preferences.mobileFontSizes)) ||
      (Object.hasOwn(preferences, "fontFamilies") &&
        !validFontFamilies(preferences.fontFamilies)) ||
      !mountList(resourceMounts) ||
      (Object.hasOwn(preferences, "sessionColorStyle") &&
        !sessionColorStyles.has(preferences.sessionColorStyle)) ||
      (Object.hasOwn(preferences, "sessionColors") &&
        !validSessionColors(preferences.sessionColors))
    )
      throw new Error("The host returned invalid appearance preferences.");
    if (
      catalogColor === "none" &&
      (unreadCheck || (decisionCheck && !decisionCheck.global))
    ) {
      const before = state.preferences?.sessionColors ?? {};
      const after = preferences.sessionColors ?? {};
      if (
        Object.keys(before).some((id) => !after[id]) ||
        Object.keys(after).some((id) => !before[id])
      ) {
        clearUnreadSearch();
        if (!decisionCheck?.global) stopDecisionCheck(true);
      }
    }
    state.preferences = {
      ...preferences,
      resourceMounts,
      installationName: installationTitle(installationName),
      slackRecipients: slackRecipientList(slackRecipients),
      desktopHeader: headerPreferences(preferences.desktopHeader),
      mobileHeader: headerPreferences(preferences.mobileHeader),
      activityGroups,
      desktopActivityGroups,
      mobileActivityGroups,
      copyFormat,
      diffLayout,
      diffWrap,
      desktopViewerWrap,
      mobileViewerWrap,
      desktopViewerFontSize,
      mobileViewerFontSize,
    };
    state.viewerFontSizeOverrides = {
      desktopViewerFontSize: preferences.desktopViewerFontSize ?? null,
      mobileViewerFontSize: preferences.mobileViewerFontSize ?? null,
    };
    if (catalogColor) updateFilterPage(false);
    state.preferencesError = null;
    changed();
  }

  async function loadPreferences() {
    const peer = socket;
    try {
      return await request("web/preferences/get", {}, applyPreferences);
    } catch (error) {
      if (peer === socket) preferencesError(error);
      throw error;
    }
  }

  function requestCatalogViews(action, params) {
    const peer = socket,
      account = catalogAccount;
    const current = () => peer === socket && account === catalogAccount;
    const send = async () => {
      if (!current())
        throw new Error("The session catalog changed. Reopen Saved views.");
      const method = `web/catalogViews/${action}`;
      if (action === "owner") return request(method, params, undefined, AbortSignal.timeout(READ_TIMEOUT_MS));
      const known =
        savedViewCapability?.peer === peer && savedViewCapability.account === account
          ? savedViewCapability
          : undefined;
      const terminalView = params.view?.filter === "terminals";
      const ringingView = params.view?.filter === "ringing";
      if (ringingView && known && !known.ringing)
        throw new Error("This host cannot save Ringing views.");
      if (terminalView && known && !known.terminals)
        throw new Error("This host cannot save Terminals views.");
      const firstRingingList = action === "list" && !known && ringingViewListsSupported;
      const includeRinging = known?.ringing || ringingView || firstRingingList;
      const includeTerminals = known?.terminals || terminalView || includeRinging;
      if (known?.enabled || includeTerminals || (action === "list" && !known)) {
        try {
          const extended = { ...params, includeNoColor: true };
          if (includeTerminals) extended.includeTerminals = true;
          if (includeRinging) extended.includeRinging = true;
          let result = await request(method, extended);
          if (action === "list" && !includeTerminals && result?.supportsTerminalViews === true) {
            if (!current()) throw new Error("The session catalog changed. Reopen Saved views.");
            extended.includeTerminals = true;
            result = await request(method, extended);
          }
          if (action === "list" && extended.includeTerminals && !includeRinging && result?.supportsRingingTerminalViews === true) {
            if (!current()) throw new Error("The session catalog changed. Reopen Saved views.");
            result = await request(method, { ...extended, includeRinging: true });
          }
          if (current()) {
            savedViewCapability = {
              peer, account, enabled: result?.supportsNoColor === true,
              terminals: result?.supportsTerminalViews === true,
              ringing: result?.supportsRingingTerminalViews === true,
            };
          }
          return result;
        } catch (error) {
          if (ringingView && [-32601, -32602].includes(error.code) && current())
            throw new Error("This host cannot save Ringing views.");
          if (action !== "list" || ![-32601, -32602].includes(error.code) || !current())
            throw error;
          if (firstRingingList) {
            ringingViewListsSupported = false;
            return send();
          }
          savedViewCapability = { peer, account, enabled: false };
        }
      }
      if (action === "rename") throw new Error("This host cannot rename saved views.");
      if (params.view?.color === "none")
        throw new Error("This host cannot save No color views.");
      return request(method, params);
    };
    // The bridge allows one saved-view request per socket, including during account changes.
    const previous = catalogViewRequest;
    const sameConnection = previous && previous.peer === peer;
    if (
      sameConnection &&
      previous.account === account &&
      previous.action === action &&
      previous.deviceScope === params.includeDeviceScope &&
      (action === "list" || action === "owner")
    )
      return previous.result;
    const result = sameConnection ? previous.result.then(send, send) : send();
    catalogViewRequest = { peer, account, action, deviceScope: params.includeDeviceScope, result };
    const clear = () => {
      if (catalogViewRequest?.result === result) catalogViewRequest = null;
    };
    result.then(clear, clear);
    return result;
  }

  function projectName(id) {
    return projectNames.get(id)?.name ?? "";
  }

  function resetProjectNames() {
    projectLookup = null;
    projectNameRetryAt = Infinity;
    projectNames.clear();
    projectNamesUnsupported = false;
    state.catalogMetadataRevision++;
  }

  async function loadProjectNames() {
    if (
      projectLookup ||
      projectNamesUnsupported ||
      !socket ||
      catalogPeer !== socket ||
      state.catalogStatus !== "ready"
    )
      return;
    const ids = new Set();
    const now = Date.now();
    let nextRetry = Infinity;
    for (const { projectId } of state.threads) {
      if (!projectId) continue;
      const cached = projectNames.get(projectId);
      const retryAt = cached?.retryAt ?? Infinity;
      if (!cached || retryAt <= now) ids.add(projectId);
      else nextRetry = Math.min(nextRetry, retryAt);
      if (ids.size === THREAD_PAGE) break;
    }
    if (!ids.size) {
      projectNameRetryAt = nextRetry;
      return;
    }
    projectLookup = ids;
    let names, retry;
    try {
      const result = await request("web/catalog/projectNames", {
        projectIds: [...ids],
      });
      names = result.names;
      retry = new Set(result.retryProjectIds);
    } catch (error) {
      if (projectLookup !== ids) return;
      if (error.code === -32601) projectNamesUnsupported = true;
      retry = ids;
    }
    if (projectLookup !== ids) return;
    projectLookup = null;
    let renamed = false;
    for (const id of ids) {
      if (retry.has(id)) {
        projectNames.set(id, {
          name: projectName(id),
          retryAt: Date.now() + 30_000,
        });
        continue;
      }
      const name = typeof names?.[id] === "string" ? names[id] : "";
      if (projectName(id) !== name) renamed = true;
      projectNames.set(id, { name });
    }
    if (renamed) {
      state.catalogMetadataRevision++;
      changed();
    }
    void loadProjectNames();
  }

  const attentionRevisions = new WeakMap();
  let nextAttentionRevision = 0;
  const positionsByCatalog = new WeakMap();
  function catalogRowPositions(rows = state.threads) {
    let positions = positionsByCatalog.get(rows);
    if (!positions) {
      positions = new Map();
      rows.forEach((row, index) => positions.set(row.id, index));
      positionsByCatalog.set(rows, positions);
    }
    return positions;
  }

  function catalogRow(id, rows = state.threads) {
    return rows[catalogRowPositions(rows).get(id)];
  }

  function updateRow(id, fields) {
    if (decisionRows.has(id)) {
      const updated = { ...decisionRows.get(id), ...fields };
      if (
        updated.hasPendingAsyncQuestion === false &&
        !waitingForDecision(updated)
      )
        decisionRows.delete(id);
      else decisionRows.set(id, updated);
    }
    for (const lookup of idLookups)
      if (lookup.id === id) Object.assign(lookup.fields, fields);
    const positions = catalogRowPositions();
    const index = positions.get(id);
    const row = state.threads[index];
    const search = catalogSearch;
    if (search?.side?.id === id && Object.hasOwn(fields, "name"))
      search.side = { ...search.side, name: fields.name };
    if (search?.kind === "title") {
      if (search.patches)
        search.patches.set(id, { ...search.patches.get(id), ...fields });
      if (Object.hasOwn(fields, "name") && search.removed.get(id))
        search.removed.set(id, { name: fields.name ?? null });
      if (
        row &&
        search.directory &&
        search.ids.has(id) &&
        Object.hasOwn(fields, "name")
      ) patchTitleResult(search, row, fields);
      for (const { rows } of search.directoryPages.values()) {
        const row = rows.get(id);
        if (row) rows.set(id, patchTitleResult(search, row, fields));
      }
    }
    if (!row) return;
    if (Object.keys(fields).every(key => Object.hasOwn(row, key) && row[key] === fields[key])) return;
    if (
      (Object.hasOwn(fields, "pendingQuestionTitles") &&
        questionTitlesChanged(row.pendingQuestionTitles, fields.pendingQuestionTitles)) ||
      (Object.hasOwn(fields, "pendingQuestionStartedAtMs") &&
        row.pendingQuestionStartedAtMs !== fields.pendingQuestionStartedAtMs)
    )
      state.catalogMetadataRevision++;
    const rows = state.threads;
    const next = { ...row, ...fields };
    state.threads = rows.with(index, next);
    // Ordinary idle/working transitions leave the tab attention indicator unchanged.
    const attentionRevision = attentionRevisions.get(rows);
    if (attentionRevision !== undefined &&
        (next.status === row.status || statusNeedsAttention(next) === statusNeedsAttention(row)) &&
        next.canAcceptDirectInput === row.canAcceptDirectInput &&
        next.hasPendingAsyncQuestion === row.hasPendingAsyncQuestion)
      attentionRevisions.set(state.threads, attentionRevision);
    // A metadata update keeps every row in the same position.
    positionsByCatalog.set(state.threads, positions);
  }

  function needsPreview(row) {
    if (
      catalogSearch?.extra.has(row.id) ||
      (unreadOnlyRows.has(row.id) && !decisionRows.has(row.id))
    )
      return false;
    const saved = details.get(row.id);
    return (
      saved?.version !== version(row) ||
      Date.now() >= (saved.retryAfter ?? Infinity)
    );
  }

  function byCatalogOrder(left, right) {
    if (!catalogCreationOrder) return byRecency(left, right);
    if (catalogCreationOrder === "desc") [left, right] = [right, left];
    const unknown = catalogCreationOrder === "asc" ? Infinity : -Infinity;
    const seconds =
      (sessionTime(left.createdAt) ?? unknown) - (sessionTime(right.createdAt) ?? unknown);
    if (seconds) return seconds;
    const a = left[creationPosition], b = right[creationPosition];
    // A source bucket keeps legacy native page order when its daemon only exposes whole seconds.
    return (
      (a?.ms ?? Infinity) - (b?.ms ?? Infinity) ||
      (a?.source ?? Infinity) - (b?.source ?? Infinity) ||
      (a?.rank ?? Infinity) - (b?.rank ?? Infinity) ||
      left.id.localeCompare(right.id)
    );
  }

  function orderRows(rows) {
    const ranks = new Map(pinOrder.map((id, index) => [id, index]));
    return rows.sort(
      (left, right) =>
        Number(right.isPinned) - Number(left.isPinned) ||
        (ranks.get(left.id) ?? Infinity) - (ranks.get(right.id) ?? Infinity) ||
        byCatalogOrder(left, right),
    );
  }

  function pendingQuestionFields(row, sources, latestTurn) {
    const titles = [];
    let earliest;
    const active = latestTurn?.status === "inProgress" ? latestTurn.id : null;
    if (canAcceptCatalogInput(row)) {
      const submitted = submissions.get(row.id);
      const unknown = unconfirmed.get(row.id);
      for (const source of sources.values()) {
        if (!source || (active && active !== source.turnId)) continue;
        for (const { id, title } of source.questions)
          if (!submitted?.has(id) && !unknown?.has(id)) {
            titles.push(title);
            if (source.startedAtMs !== undefined && (earliest === undefined || source.startedAtMs < earliest))
              earliest = source.startedAtMs;
          }
      }
    }
    return {
      hasPendingAsyncQuestion: titles.length > 0,
      pendingQuestionTitles: titles.length ? titles : undefined,
      pendingQuestionStartedAtMs: earliest,
    };
  }

  function updatePendingQuestions(id) {
    const saved = details.get(id);
    const row = catalogRow(id);
    if (!row || !saved?.questionSources) return;
    const fields = pendingQuestionFields(
      row,
      saved.pendingSources ?? saved.questionSources,
      row.latestTurn,
    );
    Object.assign(saved.snippet, fields);
    updateRow(id, fields);
  }

  function catalogFailureMessage(error) {
    if (typeof error?.message !== "string") return;
    let message = error.message.trim();
    // Some providers put their whole JSON error response in the message field.
    const envelope = /^(?:stream disconnected before completion:\s*)?(?=\{|\[)/;
    const prefix = envelope.exec(message);
    if (prefix) {
      const payload = message.slice(prefix[0].length);
      if (payload.length > 16_384) return;
      try {
        const body = JSON.parse(payload);
        const reason = body?.error?.message ?? body?.message;
        if (typeof reason !== "string") return;
        message = reason.trim();
      } catch {
        return;
      }
      if (envelope.test(message)) return;
    }
    return message || undefined;
  }

  function catalogFailureExcerpt(message) {
    const { text, end } = catalogExcerpt(message);
    return end === undefined ? { errorMessage: text } :
      { errorMessage: text.slice(0, end) + "…", errorMessageContinues: true };
  }

  function catalogTurn(owner, turn) {
    const summary = {
      id: turn.id,
      status: turn.status,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
    };
    if (turn.status === "failed") {
      const message = catalogFailureMessage(turn.error);
      if (message) Object.assign(summary, catalogFailureExcerpt(message));
      observeCatalogFailure?.(owner, turn.id, message);
    }
    return summary;
  }

  function catalogMessageProjection(threadId, fullMessageIds) {
    return catalogMessageExcerptsSupported
      ? { fullMessageIds: fullMessageIds ?? expandedCatalogMessageIds?.(threadId) ?? [] }
      : true;
  }

  async function readAgentPreview(row, current, read) {
    if (!current()) return null;
    let page;
    try {
      const messages = catalogMessageProjection(row.id);
      page = await read("web/catalog/latestTurnPreview", {
        threadId: row.id,
        ...(messages !== true && messages),
      });
    } catch (error) {
      if (error.code !== -32601) throw error;
    }
    if (!current()) return null;
    if (page?.catalogPreview === true) return page;
    // A browser tab can reconnect to a gateway from an earlier release.
    catalogPreviewUnsupported = true;
    return null;
  }

  function catalogItemPageParams(threadId, turnId, cursor, fullMessageIds) {
    return {
      threadId,
      turnId,
      limit: CATALOG_ITEM_PAGE_SIZE,
      sortDirection: "desc",
      cursor,
      deferOutput: { commandExecution: true, mcpToolCall: true },
      ...(daemonVersionAtLeast(daemonVersion, 178) && { deferImages: true }),
      webCatalogPreview: catalogMessageProjection(threadId, fullMessageIds),
    };
  }

  function catalogTurnSupersedes(next, prior) {
    if (!next || !prior) return false;
    if (next.id === prior.id)
      return prior.status === "inProgress" && ["completed", "failed", "interrupted"].includes(next.status);
    return Number.isFinite(next.startedAt) && Number.isFinite(prior.startedAt) && next.startedAt > prior.startedAt;
  }

  function runningPreToolCheck(id, turnId) {
    return state.hookRuns.findLast((run) =>
      run.threadId === id && run.turnId === turnId && run.status === "running",
    );
  }

  function preToolCheckLabel(check, lastObserved) {
    const message = check.statusMessage.trim();
    if (!message) return lastObserved ? "Last observed pre-tool check" : "Running pre-tool check";
    return compactLabel(`${lastObserved ? "Last observed check" : "Pre-tool check"} · ${message}`);
  }

  function catalogPreToolCheck(id, turnId) {
    if (!turnId) return null;
    if (subscription === id && state.thread?.id === id && state.activeTurnId === turnId) {
      const current = runningPreToolCheck(id, turnId);
      if (current) return { label: preToolCheckLabel(current, false), lastObserved: false };
    }
    const live = liveCatalogTurns.get(id);
    return live?.turn.id === turnId ? live.lastCheck ?? null : null;
  }

  function rememberDepartingPreToolCheck() {
    const id = state.thread?.id;
    if (!id || subscription !== id || !state.activeTurnId) return;
    const check = runningPreToolCheck(id, state.activeTurnId);
    if (!check) return;
    const turn = state.turns.findLast((entry) => entry.id === state.activeTurnId);
    if (turn?.status !== "inProgress" || !state.threads.some((row) => row.id === id && row.status.type === "active")) return;
    let live = liveCatalogTurns.get(id);
    if (live && live.turn.id !== turn.id) return;
    if (!live) {
      live = { turn: catalogTurn(id, turn), running: new Map(), finished: new Set() };
      liveCatalogTurns.set(id, live);
    }
    // Unsubscribing stops hook notifications. Keep only the last check the tab actually saw.
    live.lastCheck = { id: check.id, label: preToolCheckLabel(check, true), lastObserved: true };
    state.catalogMetadataRevision++;
  }

  function currentCatalogTool(live, saved = null) {
    let current = saved?.turnId === live.turn.id && !live.finished.has(saved.id) ? saved : null;
    for (const tool of live.running.values()) {
      if (current?.startedAtMs != null && tool.startedAtMs != null && current.startedAtMs > tool.startedAtMs)
        continue;
      current = tool;
    }
    return current;
  }

  function selectedPreviewTurn(row) {
    if (openingPreview && row?.id === openingPreview.id && hasCatalogMembership(row.id) &&
        subscription === row.id && hasLoadedHistory(row.id) && state.turns.at(-1) === openingPreview.turn &&
        openingPreview.version === version(row))
      return openingPreview.turn;
  }

  async function latestExchange(row, current, job, read, includeFirstItems = false) {
    const legacy = row.historyMode === "legacy";
    // Legacy rollouts support turn reads but do not have a paginated item index.
    const scan = catalogQuestionScan(legacy);
    const saved = details.get(row.id);
    const turnCursors = new Set();
    const changedItems = new Set(saved?.changedItems);
    const liveAtStart = liveCatalogTurns.get(row.id);
    const finishedTools = new Set();
    let latestPrompt, lastMessage, turnCursor, head, operation;
    const canAnswer = canAcceptCatalogInput(row);
    const compact = legacy && !canAnswer && !catalogPreviewUnsupported &&
      (row.status.type === "idle" || row.status.type === "notLoaded") &&
      spawnedSessionParent(row) && row.id === exactSessionId(row.id);
    let firstPage = compact ? await readAgentPreview(row, current, read) : null;
    // The first catalog refresh can use a complete turn just received by the selected writer.
    const selectedTurn = selectedPreviewTurn(row);
    if (selectedTurn) {
      firstPage = { data: [selectedTurn], nextCursor: null };
      openingPreview = null;
    }
    const doneQuestions = () => !canAnswer || scan.complete;
    const complete = () =>
      doneQuestions() &&
      latestPrompt !== undefined &&
      lastMessage !== undefined;
    do {
      if (!current()) return null;
      const turns = firstPage ?? await read("thread/turns/list", {
        threadId: row.id,
        // Most sessions end at their latest prompt. Batch older answer-only turns on demand.
        limit: turnCursor ? HISTORY.limit : 1,
        sortDirection: "desc",
        itemsView: legacy ? "full" : "notLoaded",
        ...(legacy && { webCatalogPreview: catalogMessageProjection(row.id) }),
        ...(!legacy && !turnCursor && includeFirstItems && row.id === exactSessionId(row.id) &&
          { webCatalogItemPage: expandedCatalogMessageIds?.(row.id) ?? [] }),
        cursor: turnCursor,
      });
      firstPage = null;
      let firstItems = includeFirstItems && !turnCursor && turns.data.length === 1 && turns.catalogItemPage;
      if (firstItems) {
        const expanded = expandedCatalogMessageIds?.(row.id);
        // A message may have been expanded while its excerpt was in flight.
        if (expanded?.length && firstItems.data.some(({ item }) => item.webCatalogTextDeferred && expanded.includes(item.id)))
          firstItems = null;
      }
      for (const turn of turns.data) {
        if (!current()) return null;
        const latest = !job.latestTurn;
        if (latest) job.latestTurn = catalogTurn(row.id, turn);
        if (includeFirstItems && !turnCursor && turns.catalogItemError) throw new Error(turns.catalogItemError.message);
        const itemCursors = new Set();
        let cursor;
        do {
          if (!current()) return null;
          const page = legacy || turn === selectedTurn
            ? { data: turn.items.toReversed().map((item) => ({ item })) }
            : (!cursor && firstItems) || await read(
                "thread/items/list", catalogItemPageParams(row.id, turn.id, cursor),
              );
          // Limit operation discovery to the page already needed for the newest turn.
          if (
            latest &&
            !cursor &&
            turn.status === "inProgress" &&
            row.status.type === "active"
          ) {
            for (const entry of page.data.slice(0, CATALOG_ITEM_PAGE_SIZE)) {
              const item = entry.item,
                started = entry.startedAtMs ?? item.startedAtMs;
              if (liveAtStart?.turn.id === turn.id && liveAtStart.finished.has(item.id)) continue;
              if (
                !isExecutingTool(
                  item,
                  item[itemLifecycle],
                  started,
                  entry.completedAtMs ?? item.completedAtMs,
                )
              ) {
                if (executableTools.has(item.type) && (entry.completedAtMs != null || item.completedAtMs != null || item.exitCode != null || toolOutcome(item)))
                  finishedTools.add(item.id);
                continue;
              }
              if (
                !operation ||
                (Number.isFinite(started) &&
                  Number.isFinite(operation.startedAtMs) &&
                  started > operation.startedAtMs)
              ) {
                operation = {
                  id: item.id,
                  label: catalogOperationLabel(item),
                  turnId: turn.id,
                  startedAtMs: started,
                };
              }
            }
          }
          for (const { item, completedAtMs } of page.data) {
            const streaming = turn.status === "inProgress" && (completedAtMs ?? item.completedAtMs) == null;
            if (!item.webCatalogTextDeferred && (item.type === "agentMessage" || item.type === "userMessage"))
              observeCatalogMessage?.(row.id, turn.id, item, streaming);
            const revised = changedItems.delete(
              JSON.stringify([turn.id, item.id]),
            );
            head ??= {
              id: item.id,
              turnId: turn.id,
              question: questionHead(item),
            };
            if (
              latest &&
              latestPrompt === undefined &&
              item.type === "userMessage" &&
              !parseQuestionReply(item)
            ) {
              const text = fullCatalogMessageText(item);
              const attachment = catalogPromptAttachmentLabel(item, text);
              latestPrompt = {
                ...catalogExcerpt(attachment && !text.startsWith(attachedFilePrefix) ? "" : text),
                attachment,
                id: item.id,
                cursor,
              };
            }
            if (latest && lastMessage === undefined && item.type === "agentMessage") {
              const excerpt = catalogExcerpt(
                assistantPreviewSource(
                  item.text,
                  turn.status === "inProgress" &&
                    head.id === item.id &&
                    (completedAtMs ?? item.completedAtMs) == null,
                  CATALOG_EXCERPT_LENGTH,
                ),
              );
              lastMessage = { ...excerpt, id: item.id, cursor };
            }
            if (
              saved?.head?.turnId === turn.id &&
              saved.head.id === item.id &&
              !revised &&
              !changedItems.size &&
              saved.head.question === questionHead(item)
            ) {
              if (latest && saved.snippet.latestTurn?.id === turn.id) {
                if (!latestPrompt && saved.snippet.latestPrompt !== undefined) {
                  latestPrompt = {
                    text: saved.snippet.latestPrompt,
                    attachment: saved.snippet.latestPromptAttachment,
                    end: saved.snippet.promptExcerptEnd,
                    ...saved.promptPage,
                  };
                }
                if (!lastMessage && saved.snippet.lastMessage !== undefined) {
                  lastMessage = {
                    text: saved.snippet.lastMessage,
                    end: saved.snippet.replyExcerptEnd,
                    ...saved.replyPage,
                  };
                }
              }
              if (!doneQuestions() && saved.questionSources)
                scan.useCached(saved.questionSources);
            }
            if (!doneQuestions()) scan.observe(item, turn.id);
            if (complete()) break;
          }
          cursor = page.nextCursor;
          if (cursor && itemCursors.has(cursor))
            throw new Error("Codex returned a repeated item cursor.");
          itemCursors.add(cursor);
        } while (cursor && !complete());
        // The catalog snippets describe only the latest turn.
        latestPrompt ??= { text: "" };
        lastMessage ??= { text: "" };
        if (complete()) break;
      }
      turnCursor = turns.nextCursor;
      if (turnCursor && turnCursors.has(turnCursor))
        throw new Error("Codex returned a repeated turn cursor.");
      turnCursors.add(turnCursor);
    } while (turnCursor && !complete());
    if (!current()) return null;
    let live = liveCatalogTurns.get(row.id);
    const latest = job.latestTurn;
    if (row.status.type === "active" && latest) {
      if (live && live.turn.id !== latest.id && catalogTurnSupersedes(live.turn, latest)) {
        job.latestTurn = live.turn;
        operation = currentCatalogTool(live);
      } else {
        if (live && (latest.id !== live.turn.id || latest.status !== "inProgress") &&
            (live === liveAtStart || catalogTurnSupersedes(latest, live.turn))) {
          liveCatalogTurns.delete(row.id);
          live = null;
        }
        if (!live && latest.status === "inProgress" && finishedTools.size) {
          live = { turn: latest, running: new Map(), finished: new Set() };
          liveCatalogTurns.set(row.id, live);
        }
        if (latest.status === "inProgress" && live?.turn.id === latest.id) {
          // Keep saved completions even if their start notifications are still in flight.
          for (const id of finishedTools) {
            live.running.delete(id);
            live.finished.add(id);
          }
          if (operation && live.lastCheck) {
            delete live.lastCheck;
            state.catalogMetadataRevision++;
          }
          operation = currentCatalogTool(live, operation);
        }
      }
    }
    return {
      head,
      messageTurn: job.latestTurn?.id,
      messageRevision: saved?.messageRevision ?? 0,
      promptPage: latestPrompt?.end !== undefined && { id: latestPrompt.id, cursor: latestPrompt.cursor },
      replyPage: lastMessage?.end !== undefined && { id: lastMessage.id, cursor: lastMessage.cursor },
      questionSources: canAnswer ? scan.sources : undefined,
      snippet: {
        latestTurn: job.latestTurn ?? null,
        currentOperation: operation ?? null,
        latestPrompt: latestPrompt?.text ?? "",
        latestPromptAttachment: latestPrompt?.attachment ?? "",
        lastMessage: lastMessage?.text ?? "",
        promptExcerptEnd: latestPrompt?.end,
        replyExcerptEnd: lastMessage?.end,
        ...pendingQuestionFields(row, scan.sources, job.latestTurn),
      },
    };
  }

  function catalogMessagePage(row, role) {
    if (role === "reason") {
      const turn = row?.latestTurn ?? row?.lastConfirmedFailure;
      if (turn?.status === "failed" && turn.errorMessageContinues)
        return { turn: turn.id, excerpt: turn.errorMessage };
      return;
    }
    const saved = details.get(row?.id);
    if (!saved?.messageTurn || saved.messageTurn !== row.latestTurn?.id) return;
    const page = role === "prompt" ? saved.promptPage : saved.replyPage;
    if (page?.id) return { ...page, turn: saved.messageTurn, revision: saved.messageRevision };
  }

  async function readCatalogMessage(id, role, target, stillOpen) {
    const row = catalogSessionById(id);
    const turn = row?.latestTurn;
    const peer = socket;
    const current = () => {
      const page = catalogMessagePage(catalogSessionById(id), role);
      return Boolean(stillOpen() && peer === socket && page && page.turn === target.turn &&
        page.id === target.id && page.revision === target.revision && page.excerpt === target.excerpt);
    };
    const stale = role === "reason" ? "The latest turn no longer has this failure reason." :
      "This message changed. Read it again from the current preview.";
    if (!current()) throw new Error(stale);
    let entry;
    const legacy = row.historyMode === "legacy";
    if (legacy || role === "reason") {
      const result = await request("thread/turns/list", {
        threadId: id,
        sortDirection: "desc",
        limit: 1,
        itemsView: role === "reason" ? "notLoaded" : "full",
        ...(legacy && role !== "reason" && { webCatalogPreview: catalogMessageProjection(id, [target.id]) }),
      });
      const latest = result.data[0];
      if (role === "reason") {
        const message = latest?.status === "failed" && catalogFailureMessage(latest.error);
        const excerpt = message && catalogFailureExcerpt(message);
        if (current() && latest?.id === target.turn && excerpt?.errorMessageContinues &&
            excerpt.errorMessage === target.excerpt) return message;
        throw new Error(stale);
      }
      if (latest?.id === turn.id) {
        const item = latest.items.find((part) => part.id === target.id);
        if (item) entry = { item };
      }
    } else {
      // New activity can shift an item off the page that supplied its excerpt.
      const seen = new Set();
      let cursor = target.cursor;
      let retryFromHead = Boolean(cursor);
      while (current()) {
        const result = await request(
          "thread/items/list",
          catalogItemPageParams(id, turn.id, cursor, [target.id]),
        );
        entry = result.data.find((part) => part.turnId === turn.id && part.item.id === target.id);
        if (entry) break;
        cursor = retryFromHead ? undefined : result.nextCursor;
        if (!retryFromHead && (!cursor || seen.has(cursor))) break;
        retryFromHead = false;
        seen.add(cursor);
      }
    }
    if (!current() || !entry || entry.item.webCatalogTextDeferred) throw new Error(stale);
    const item = entry.item;
    if ((role === "prompt" && item.type === "userMessage" && !parseQuestionReply(item)) ||
        (role === "reply" && item.type === "agentMessage"))
      return fullCatalogMessageText(item, turn.status === "inProgress" &&
        (entry.completedAtMs ?? item.completedAtMs) == null);
    throw new Error(stale);
  }

  function forgetPreviews() {
    openingPreview = null;
    catalogOpeningVisit = undefined;
    previewAfterSelection = undefined;
    details.clear();
    liveCatalogTurns.clear();
    catalogPreviewUnsupported = false;
    previewQueue.clear();
    previewChildren.clear();
    visiblePreviewFamily = undefined;
    pendingChildPreviews.clear();
    scanAllPreviews = backgroundPreviews = false;
    preferredPreviewIds = focusedPreviewId = null;
    focusedCheckout = undefined;
    preferFilteredPreview = true;
    for (const job of previewJobs.values()) job.stale = true;
    for (const resume of previewContinuations.splice(0)) resume();
    if (!socket) previewJobs.clear();
    preferNewPreview = true;
    state.threads = state.threads.map((row) => ({
      ...row,
      hasPendingAsyncQuestion: undefined,
      pendingQuestionTitles: undefined,
      pendingQuestionStartedAtMs: undefined,
      currentOperation: null,
      lastConfirmedFailure: null,
    }));
  }

  function observeFocusedCheckout(method, p) {
    if (method === "thread/settings/updated") {
      const settings = p.threadSettings;
      if (!settings || (settings.cwd === undefined && settings.environments === undefined)) return;
      const cwd = localWorktreeDirectory(settings.environments, settings.cwd ?? catalogRow(p.threadId)?.cwd);
      if (focusedCheckout.cwd === cwd) return;
      focusedCheckout.cwd = cwd;
      focusedCheckout.command = undefined;
    } else if (method === "item/started" && p.item?.type === "commandExecution") {
      const cwd = p.item.cwd;
      if (typeof cwd !== "string" || !absoluteHostPath.test(cwd) || cwd === focusedCheckout.command) return;
      focusedCheckout.command = cwd;
    } else if (method !== "turn/completed" && method !== "thread/reverted" &&
        !(method === "thread/status/changed" && p.status?.type === "idle")) return;
    focusedCheckout.revision++;
    changed();
  }

  function observeCatalogActivity(method, p) {
    const turnEvent = method === "turn/started" || method === "turn/completed";
    const itemEvent =
      (method === "item/started" || method === "item/completed") &&
      executableTools.has(p.item?.type);
    const statusEvent = method === "thread/status/changed";
    const observed = liveCatalogTurns.get(p.threadId);
    if (observed?.lastCheck && observed.turn.id === p.turnId && (
      itemEvent ||
      ((method === "item/started" || method === "item/completed") && p.item?.type === "agentMessage") ||
      (method === "hook/completed" && p.run?.eventName === "preToolUse" &&
        p.run.id === observed.lastCheck.id && ["completed", "failed", "blocked", "stopped"].includes(p.run.status))
    )) {
      delete observed.lastCheck;
      state.catalogMetadataRevision++;
      changed();
    }
    if (
      !turnEvent &&
      !itemEvent &&
      !statusEvent &&
      method !== "thread/reverted"
    )
      return;
    const row = catalogRow(p.threadId);
    if (!row) return;
    const live = liveCatalogTurns.get(row.id);
    if (method === "thread/reverted" || (statusEvent && p.status?.type !== "active"))
      liveCatalogTurns.delete(row.id);
    let fields;
    if (turnEvent) {
      const turn = p.turn;
      const latest = live?.turn ?? row.latestTurn ?? row.lastConfirmedFailure;
      if (
        method === "turn/started" &&
        latest &&
        ((latest.id === turn?.id && latest.status && latest.status !== "inProgress") ||
          (latest.id !== turn?.id &&
            Number.isFinite(turn?.startedAt) &&
            Number.isFinite(latest.startedAt) &&
            turn.startedAt < latest.startedAt))
      )
        return;
      if (!turn?.id) return;
      if (method === "turn/completed" && latest?.id && latest.id !== turn.id) {
        // A later terminal event can arrive without a start; history resolves ambiguous ordering.
        if (
          row.latestTurn ||
          !Number.isFinite(turn.startedAt) ||
          !Number.isFinite(latest.completedAt) ||
          turn.startedAt <= latest.completedAt
        )
          return;
      }
      fields = {
        currentOperation: null,
        latestTurn: catalogTurn(row.id, turn),
      };
      if (method === "turn/started") {
        if (live?.turn.id === turn.id) fields.currentOperation = currentCatalogTool(live);
        else liveCatalogTurns.set(row.id, { turn: fields.latestTurn, running: new Map(), finished: new Set() });
      } else liveCatalogTurns.delete(row.id);
      if (method === "turn/completed" && turn.status === "failed")
        fields.latestTurn.liveFailure = true;
      if (
        method === "turn/started" &&
        row.latestTurn?.id !== turn.id &&
        row.hasPendingAsyncQuestion
      ) {
        Object.assign(fields, {
          hasPendingAsyncQuestion: undefined,
          pendingQuestionTitles: undefined,
          pendingQuestionStartedAtMs: undefined,
        });
      }
    } else if (itemEvent) {
      const turn = live?.turn ?? row.latestTurn;
      if (turn?.id !== p.turnId || turn.status !== "inProgress") return;
      const observed = live ?? { turn, running: new Map(), finished: new Set() };
      liveCatalogTurns.set(row.id, observed);
      const item = p.item;
      if (
        method === "item/started" &&
        isExecutingTool(item, method, p.startedAtMs ?? item.startedAtMs)
      ) {
        const started = p.startedAtMs ?? item.startedAtMs;
        if (observed.finished.has(item.id)) return;
        observed.running.set(item.id, {
          id: item.id, turnId: p.turnId, startedAtMs: started, label: catalogOperationLabel(item),
        });
        fields = { latestTurn: turn, currentOperation: currentCatalogTool(observed, row.currentOperation) };
      } else {
        observed.running.delete(item.id);
        observed.finished.add(item.id);
        if (row.currentOperation?.id === item.id)
          fields = { currentOperation: currentCatalogTool(observed) };
      }
    } else if (statusEvent && p.status?.type === "active") {
      // Other clients can start a retry without sending this connection turn/started.
      if (
        row.lastConfirmedFailure ||
        (row.status?.type !== "active" && row.latestTurn?.status === "failed")
      ) {
        liveCatalogTurns.delete(row.id);
        fields = { latestTurn: null, currentOperation: null };
      }
    } else if (method === "thread/reverted") {
      fields = { latestTurn: null, currentOperation: null };
    } else if (statusEvent && p.status?.type !== "systemError" && row.lastConfirmedFailure) {
      fields = { lastConfirmedFailure: null };
    } else if (row.currentOperation) fields = { currentOperation: null };
    if (!fields) return;
    const saved = details.get(row.id);
    if (saved) Object.assign(saved.snippet, fields);
    if (Object.hasOwn(fields, "latestTurn")) fields.lastConfirmedFailure = null;
    const pending = previewJobs.get(row.id);
    if (pending)
      pending.operationFields = { ...pending.operationFields, ...fields };
    if (listing)
      listing.patches.set(row.id, {
        ...listing.patches.get(row.id),
        ...fields,
      });
    const previous = state.threads;
    updateRow(row.id, fields);
    if (itemEvent && previous !== state.threads &&
        Object.keys(fields).every(key => key === "currentOperation" || row[key] === fields[key]))
      onCatalogSnippetChange?.(row.id, previous, state.threads);
    changed();
  }

  function invalidatePreview(id, history = false, reverted = false) {
    if (openingPreview?.id === id) openingPreview = null;
    if (decisionCheck?.status === "checking") decisionCheck.dirty.add(id);
    if (
      decisionCheck?.checked.has(id) &&
      !catalogRow(id)
    )
      stopDecisionCheck(true);
    const saved = details.get(id);
    if (saved) saved.retryAfter = 0;
    if (history && saved) {
      saved.messageTurn = null;
      saved.messageRevision = (saved.messageRevision ?? 0) + 1;
    }
    const job = previewJobs.get(id);
    if (job) job.stale = true;
    if (history) {
      const row = catalogRow(id);
      if (!row) {
        const child = childAgentVisit?.current() && childAgentVisit.rows.get(id);
        if (child) {
          childAgentVisit.previewAfter.delete(child);
          if (childPreviewParent === state.selectedId) {
            pendingChildPreviews.add(id);
            loadPreviews();
          }
        }
        return;
      }
      if (reverted && saved) {
        delete saved.head;
        delete saved.questionSources;
        delete saved.pendingSources;
        delete saved.changedItems;
      }
      if (reverted && row.hasPendingAsyncQuestion) {
        delete saved?.snippet.hasPendingAsyncQuestion;
        delete saved?.snippet.pendingQuestionTitles;
        delete saved?.snippet.pendingQuestionStartedAtMs;
        updateRow(id, {
          hasPendingAsyncQuestion: undefined,
          pendingQuestionTitles: undefined,
          pendingQuestionStartedAtMs: undefined,
        });
        changed();
      }
      if (!previewQueue.has(id)) previewQueue.set(id, row);
      loadPreviews();
    }
  }

  function queueChildPreviews() {
    pendingChildPreviews.clear();
    if (!childPreviewParent || childPreviewParent !== state.selectedId) return;
    for (const id of previewChildren.get(childPreviewParent) ?? [])
      pendingChildPreviews.add(id);
    if (childAgentVisit?.current())
      for (const id of childAgentVisit.rows.keys()) pendingChildPreviews.add(id);
  }

  function nextChildPreview() {
    for (const id of pendingChildPreviews) {
      pendingChildPreviews.delete(id);
      if (previewJobs.has(id) || childPreviewParent !== state.selectedId) continue;
      const catalog = catalogRow(id);
      if (catalog) {
        if (hasCatalogMembership(id) && spawnedSessionParent(catalog) === childPreviewParent && needsPreview(catalog))
          return { row: catalog };
      } else if (childAgentVisit?.current()) {
        const row = childAgentVisit.rows.get(id);
        if (row && !(childAgentVisit.previewAfter.get(row) > Date.now()))
          return { row, visit: childAgentVisit };
      }
    }
  }

  async function readSavedChildPreview(row, visit) {
    // Off-page child cards need only the latest turn header.
    const job = {};
    previewJobs.set(row.id, job);
    const current = () => childPreviewParent === state.selectedId && !job.stale &&
      visit.current() && visit.rows.get(row.id) === row;
    try {
      const page = await request("thread/turns/list", {
        threadId: row.id, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
      });
      if (!current()) return;
      const turn = page.data[0];
      const next = { ...row, latestTurn: turn && catalogTurn(row.id, turn) };
      visit.previewAfter.set(next, Date.now() + CATALOG_PAGE_TTL_MS);
      visit.rows.set(row.id, next);
      visit.revision++;
      changed();
    } catch {
      if (current()) visit.previewAfter.set(row, Date.now() + 60000);
    } finally {
      if (previewJobs.get(row.id) === job) {
        previewJobs.delete(row.id);
        const latest = childAgentVisit?.current() && childAgentVisit.rows.get(row.id);
        if (childPreviewParent && latest && !(childAgentVisit.previewAfter.get(latest) > Date.now()))
          pendingChildPreviews.add(row.id);
        loadPreviews();
      }
    }
  }

  function firstQueuedPreview(ids) {
    if (!ids?.size || (ids.size < previewQueue.size && ids.isDisjointFrom?.(previewQueue))) return;
    for (const [id, row] of previewQueue)
      if (ids.has(id)) return row;
  }

  function loadPreviews() {
    // The ordinary catalog poll resumes previews if the foreground read stalls.
    if (previewAfterSelection === selection) return;
    // A scan waiting on its next page keeps its cursor without occupying a worker.
    const visibleBurst = catalogItemPageSupported && visiblePreviewIds?.size;
    while (previewJobs.size - previewContinuations.length < (visibleBurst ? MAX_PREVIEW_SCANS : PREVIEW_WORKERS)) {
      const visibleOnly = previewJobs.size - previewContinuations.length >= PREVIEW_WORKERS;
      let row, first, child;
      if (
        (previewQueue.size || pendingChildPreviews.size) &&
        previewJobs.size < MAX_PREVIEW_SCANS &&
        (preferNewPreview || !previewContinuations.length)
      ) {
        const all = !visiblePreviewIds || scanAllPreviews || backgroundPreviews;
        first = previewQueue.values().next().value;
        const selected = openingPreview && previewQueue.get(openingPreview.id);
        row = previewQueue.get(focusedPreviewId) ?? (selectedPreviewTurn(selected) && selected);
        if (!row && !visibleOnly && preferChildPreview) child = nextChildPreview();
        if (!child && !row && (visibleOnly || preferFilteredPreview || !all)) {
          if (visiblePreviewIds?.size) {
            row = firstQueuedPreview(visiblePreviewIds);
            if (!row && !visibleOnly && previewChildren.size) {
              if (!visiblePreviewFamily) {
                // Iterate newly added descendants once, including nested waiting agents.
                visiblePreviewFamily = new Set(visiblePreviewIds);
                for (const parent of visiblePreviewFamily)
                  for (const child of previewChildren.get(parent) ?? []) visiblePreviewFamily.add(child);
              }
              row = firstQueuedPreview(visiblePreviewFamily);
            }
          }
          if (!row && !visibleOnly && all) row = firstQueuedPreview(preferredPreviewIds);
        }
        if (!child && !row && !visibleOnly && all) row = first;
        if (!child && !row && !visibleOnly && !preferChildPreview) child = nextChildPreview();
      }
      if (child) {
        preferChildPreview = false;
        preferNewPreview = false;
        if (child.visit) void readSavedChildPreview(child.row, child.visit);
        else startPreview(child.row);
      } else if (row) {
        previewQueue.delete(row.id);
        pendingChildPreviews.delete(row.id);
        const pending = previewJobs.get(row.id);
        if (pending) {
          pending.recheck = true;
          continue;
        }
        if (!needsPreview(row)) continue;
        preferChildPreview = true;
        // A promoted row yields the next start to the ordinary queue head.
        preferFilteredPreview = row === first;
        preferNewPreview = false;
        startPreview(row);
      } else if (!visibleOnly && previewContinuations.length) {
        preferNewPreview = true;
        previewContinuations.shift()();
      } else return;
    }
  }

  function startPreview(row) {
    const peer = socket;
    const account = catalogAccount;
    const job = { stale: false };
    const previewVersion = version(row);
    const current = () => {
      if (peer !== socket || account !== catalogAccount || job.stale) return false;
      const latest = catalogRow(row.id);
      return latest === row || (latest !== undefined && version(latest) === previewVersion);
    };
    previewJobs.set(row.id, job);
    function readPage(method, params) {
      if (
        !params.cursor ||
        (!previewQueue.size && !pendingChildPreviews.size && !previewContinuations.length)
      )
        return request(method, params);
      return new Promise((resume) => {
        previewContinuations.push(resume);
        loadPreviews();
      }).then(() => {
        if (!current()) throw new Error("The catalog preview changed.");
        return request(method, params);
      });
    }
    latestExchange(row, current, job, readPage, catalogItemPageSupported)
      .then((exchange) => {
        if (!exchange || !current()) return;
        if (job.operationFields) {
          const observed = job.operationFields;
          const savedTurn = exchange.snippet.latestTurn;
          if (!catalogTurnSupersedes(savedTurn, observed.latestTurn) && (
            observed.latestTurn ||
            !observed.currentOperation ||
            observed.currentOperation.turnId === savedTurn?.id
          )) {
            const savedTool = exchange.snippet.currentOperation;
            Object.assign(exchange.snippet, observed);
            // The reply can already contain the completion for a start received during this read.
            const tool = observed.currentOperation;
            const live = tool && liveCatalogTurns.get(row.id);
            if (tool && live?.turn.id === tool.turnId && live.finished.has(tool.id))
              exchange.snippet.currentOperation = savedTool;
          }
        }
        // Recency has second precision. Recheck recent/active rows to catch changes in the same second.
        const recent =
          Date.now() - Math.max(row.updatedAt, recency(row)) * 1000 < 15000;
        const retryAfter =
          row.status.type === "active" || recent
            ? Date.now() + 12000
            : decisionRows.has(row.id)
              ? Date.now() + CATALOG_PAGE_TTL_MS
              : Infinity;
        details.set(row.id, {
          version: previewVersion,
          retryAfter,
          ...exchange,
        });
        const previous = state.threads;
        const prior = catalogRow(row.id);
        const snippet = exchange.snippet;
        updateRow(row.id, { ...snippet, lastConfirmedFailure: null });
        // A completed preview on an idle root only changes its snippet.
        if (
          previous !== state.threads && (prior.status.type === "idle" || prior.status.type === "notLoaded") &&
          !spawnedSessionParent(prior) && !prior.lastConfirmedFailure && prior.latestTurn?.status !== "failed" &&
          snippet.latestTurn?.status !== "failed" && !prior.hasPendingAsyncQuestion && !snippet.hasPendingAsyncQuestion
        ) onCatalogSnippetChange?.(row.id, previous, state.threads);
        changed();
      })
      .catch(() => {
        if (current()) {
          const saved = details.get(row.id);
          const live = liveCatalogTurns.get(row.id);
          const turn = job.latestTurn ?? live?.turn;
          const observed = row.status.type === "active" && turn?.status === "inProgress" && turn.id === live?.turn.id;
          const snippet = {
            ...saved?.snippet,
            latestPromptAttachment:
              job.latestTurn && job.latestTurn.id !== saved?.messageTurn
                ? ""
                : saved?.snippet.latestPromptAttachment,
            latestTurn: turn,
            currentOperation: observed ? currentCatalogTool(live) : null,
            hasPendingAsyncQuestion: undefined,
            pendingQuestionTitles: undefined,
            pendingQuestionStartedAtMs: undefined,
          };
          details.set(row.id, {
            ...saved,
            questionSources: undefined,
            pendingSources: undefined,
            failedDecisionRead: canAcceptCatalogInput(row),
            snippet,
            version: previewVersion,
            retryAfter: Date.now() + 60000,
          });
          const previous = state.threads;
          updateRow(
            row.id,
            job.latestTurn ? { ...snippet, lastConfirmedFailure: null } : snippet,
          );
          if (!saved && previous === state.threads) onCatalogSnippetChange?.(row.id, previous, state.threads);
          changed();
        }
      })
      .finally(() => {
        if (previewJobs.get(row.id) !== job) return;
        previewJobs.delete(row.id);
        if (
          (job.recheck || !current()) &&
          catalogPeer === peer &&
          socket === peer
        ) {
          const latest = catalogRow(row.id);
          if (latest && needsPreview(latest)) previewQueue.set(latest.id, latest);
        }
        loadPreviews();
      });
  }

  function catalogPage(sourceKinds, limit, cursor, scope, read = request) {
    return read("thread/list", {
      sourceKinds,
      limit,
      cursor,
      modelProviders: [],
      currentAccountOnly: true,
      useStateDbOnly: true,
      sortKey: "recency_at",
      sortDirection: "desc",
      ...scope,
    });
  }

  async function confirmsTitleFilter(kinds, scope, signal) {
    const control = await catalogPage(
      kinds, 1, null, { ...scope, archived: false, searchTerm: crypto.randomUUID() },
      (method, params) => request(method, params, null, signal),
    );
    signal?.throwIfAborted();
    return Array.isArray(control?.data) && control.data.length === 0 && control.nextCursor === null;
  }

  function unsupportedProjectScope() {
    return Object.assign(
      new Error("This daemon does not support this project filter."),
      {
        code: "PROJECT_SCOPE_UNSUPPORTED",
      },
    );
  }

  function affectsProjectSessions(method, params) {
    const project = projectListing;
    if (!project) return false;
    if (method === "project/changed") return params.projectId === project.id;
    if (method === "thread/started")
      return params.thread?.projectId === project.id;
    if (
      ![
        "thread/name/updated",
        "thread/project/updated",
        "thread/archived",
        "thread/deleted",
        "thread/unarchived",
      ].includes(method)
    )
      return false;
    if (method === "thread/project/updated" && params.projectId === project.id)
      return true;
    if (project.origins.has(params.threadId)) return true;
    const member = catalogRow(params.threadId);
    if (member && Object.hasOwn(member, "projectId"))
      return member.projectId === project.id;
    if (method === "thread/name/updated")
      return (
        project.pending ||
        (project.query && params.threadName?.includes(project.query))
      );
    // An uncataloged session may have left or re-entered the open project.
    return true;
  }

  function projectCurrent(project) {
    return (
      project === projectListing &&
      project.peer === socket &&
      project.account === catalogAccount &&
      project.revision === state.projectListRevision &&
      state.connection === "connected"
    );
  }

  async function projectPage(project, source, from, id) {
    const scope = { projectId: project.id, archived: false };
    if (id) scope.includedThreadIds = [id];
    else if (project.query) scope.searchTerm = project.query;
    const limit = id ? 1 : THREAD_PAGE;
    let page;
    try {
      page = await catalogPage(SOURCES[source], limit, from, scope);
    } catch (error) {
      if (
        id &&
        [-32600, -32602].includes(error.code) &&
        /included.?thread.?ids/i.test(error.message)
      )
        return null;
      if (
        error.code === -32601 ||
        ([-32600, -32602].includes(error.code) &&
          /unknown|unsupported|not supported|unrecognized/i.test(
            error.message,
          ) &&
          /project|search.?term/i.test(error.message))
      )
        throw unsupportedProjectScope();
      throw error;
    }
    if (!projectCurrent(project))
      throw new Error("The session project or account changed.");
    if (
      id &&
      Array.isArray(page?.data) &&
      (page.nextCursor !== null || page.data.some((row) => row?.id !== id))
    )
      return null;
    if (
      !Array.isArray(page?.data) ||
      page.data.length > limit ||
      !(
        page.nextCursor === null ||
        (typeof page.nextCursor === "string" && page.nextCursor)
      )
    )
      throw new Error("Codex returned an invalid project session page.");
    const visible = page.data.filter(
      (row) => row && visibleThread(row) && row.archived !== true,
    );
    if (
      visible.some(
        (row) =>
          !listedSource(row, SOURCES[source]) ||
          (!id && row.projectId !== project.id),
      )
    )
      throw unsupportedProjectScope();
    if (
      visible.some(
        (row) =>
          !savedDirectoryRow(row) || typeof row.status?.type !== "string",
      )
    )
      throw new Error("Codex returned an invalid project session.");
    if (
      !id &&
      project.query &&
      !project.verified.has(source) &&
      visible.some(row => !matchesSavedTitle(row.name, row.preview, project.query))
    ) {
      // An indexed native title may match even when neither display field contains the query.
      const supported = await confirmsTitleFilter(SOURCES[source], scope);
      if (!projectCurrent(project))
        throw new Error("The session project or account changed.");
      if (!supported) throw unsupportedProjectScope();
      project.verified.add(source);
    }
    const members = id
      ? visible.filter((row) => row.projectId === project.id)
      : visible;
    members.sort(byRecency);
    return {
      rows: members.map((row) => ({ row, from })),
      cursor: page.nextCursor,
    };
  }

  async function listProjectSessions(projectId, term = "", cursor = null) {
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    if (
      typeof projectId !== "string" ||
      !projectId.trim() ||
      typeof term !== "string"
    )
      throw new Error("Choose a session project.");
    if (!socket || state.connection !== "connected")
      throw new Error("Reconnect to load project sessions.");
    const query = term.trim();
    if (cursor === null) {
      projectListing = {
        id: projectId,
        query,
        peer: socket,
        account: catalogAccount,
        revision: state.projectListRevision,
        cursor: null,
        verified: new Set(),
        origins: new Map(),
        pages: SOURCES.map(() => ({
          rows: [],
          cursor: null,
          started: false,
          seen: new Set(),
        })),
      };
    }
    const project = projectListing;
    if (
      !project ||
      !projectCurrent(project) ||
      project.id !== projectId ||
      project.query !== query ||
      cursor !== project.cursor
    )
      throw new Error("Refresh this project's session list.");
    if (project.pending) return project.pending;
    const load = async () => {
      const pages = await Promise.all(
        project.pages.map(async (old, source) => {
          if (old.rows.length || (old.started && !old.cursor))
            return { ...old, rows: old.rows.slice() };
          const page = await projectPage(project, source, old.cursor);
          if (page.cursor && old.seen.has(page.cursor))
            throw new Error(
              "Codex returned a repeated project session cursor.",
            );
          return {
            ...page,
            started: true,
            seen: new Set(old.seen).add(page.cursor),
          };
        }),
      );
      if (!projectCurrent(project))
        throw new Error("The session project or account changed.");
      const data = [];
      // Consume the two sorted streams until either needs another native page.
      while (
        data.length < THREAD_PAGE &&
        !pages.some((p) => !p.rows.length && p.cursor)
      ) {
        const [a, b] = pages.map((p) => p.rows[0]?.row);
        if (!a && !b) break;
        const source = !a || (b && byRecency(a, b) > 0) ? 1 : 0;
        const { row, from } = pages[source].rows.shift();
        if (!project.origins.has(row.id)) {
          project.origins.set(row.id, { source, from });
          data.push(row);
        }
      }
      project.pages = pages;
      project.cursor = pages.some((p) => p.rows.length || p.cursor)
        ? crypto.randomUUID()
        : null;
      return { data, nextCursor: project.cursor };
    };
    project.pending = load().finally(() => {
      project.pending = null;
    });
    return project.pending;
  }

  async function findProjectSession(projectId, id, current = () => true) {
    const project = projectListing;
    const origin = project?.origins.get(id);
    if (
      !origin ||
      project.id !== projectId ||
      !projectCurrent(project) ||
      !current()
    )
      return null;
    let page;
    if (verifyLoadedMembership && acceptsListIds)
      page = await projectPage(project, origin.source, null, id);
    if (!projectCurrent(project) || !current()) return null;
    if (!page) page = await projectPage(project, origin.source, origin.from);
    if (!projectCurrent(project) || !current()) return null;
    return page.rows.find((entry) => entry.row.id === id)?.row ?? null;
  }

  function archiveUnavailable() {
    return Object.assign(
      new Error("This session is no longer available in the archive."),
      { code: "ARCHIVE_UNAVAILABLE" },
    );
  }

  function closeArchived() {
    archiveFilter?.controller.abort();
    archiveFilter = null;
    archiveListings.clear();
    archiveOrigins.clear();
  }

  function invalidateArchiveRestores(id) {
    for (const restore of restoringArchives)
      if (restore.id === id) restoringArchives.delete(restore);
  }

  function forgetArchived(id) {
    invalidateArchiveRestores(id);
    for (const removed of archiveListings) removed.add(id);
    if (archiveFilter?.buffer) archiveFilter.buffer = archiveFilter.buffer.filter(entry => entry.row.id !== id);
    const undoRemoved = recentArchive?.ids.delete(id);
    if (archiveOrigins.delete(id) || undoRemoved) changed();
  }

  function archivedRow(row) {
    return (
      row &&
      typeof row.id === "string" &&
      row.id &&
      visibleThread(row) &&
      row.archived !== false &&
      listedSource(row, NAMED_SOURCES)
    );
  }

  function archivedInput(part) {
    switch (part?.type) {
      case "text":
        return typeof part.text === "string"
          ? [{ type: part.type, text: part.text }]
          : [];
      case "skill":
      case "mention":
        return typeof part.name === "string"
          ? [{ type: part.type, name: part.name }]
          : [];
      case "image":
      case "localImage":
      case "audio":
      case "localAudio":
        return [{ type: part.type }];
      default:
        return [];
    }
  }

  function cancelSavedSearches() {
    savedSearchVisit?.abort();
    savedSearchVisit = null;
    savedSearchRenames = null;
    removedSavedSearchRows = null;
    savedFinder?.controller.abort();
    savedFinder = null;
    if (archiveFilter?.range || archiveFilter?.gitBranch || archiveFilter?.searchTerm !== undefined)
      archiveFilter.controller.abort();
  }

  function savedMessageRole(author) {
    return { userMessage: "user", agentMessage: "assistant" }[author];
  }

  const unconfirmedSearchAuthor = "This server cannot filter saved messages by author. Choose Everyone to search both authors.";

  async function readSavedSearchPage(
    { searchTerm, cursor, sortKey, sourceKinds = NAMED_SOURCES, cwd, gitBranch, role, updatedSince, updatedBefore, createdSince, createdBefore },
    archived,
    signal,
  ) {
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    const peer = socket,
      account = catalogAccount;
    savedSearchVisit ??= new AbortController();
    const visit = signal
      ? AbortSignal.any([savedSearchVisit.signal, signal])
      : savedSearchVisit.signal;
    const { data, nextCursor, cwdFilterApplied, roleFilterApplied } = await request(
      "thread/search",
      {
        searchTerm,
        ...(role && { role }),
        ...(cursor !== null && { cursor }),
        ...(archived && { archived: true }),
        ...(cwd && { cwd }),
        ...(gitBranch && { gitBranch }),
        ...(updatedSince != null && { updatedSince }),
        ...(updatedBefore != null && { updatedBefore }),
        ...(createdSince != null && { createdSince }),
        ...(createdBefore != null && { createdBefore }),
        currentAccountOnly: true,
        sourceKinds,
        sortKey,
        limit: THREAD_PAGE,
      },
      null,
      visit,
    ).catch(error => {
      if (role && rejectsFinderField(error, "role"))
        throw new Error(unconfirmedSearchAuthor);
      throw error;
    });
    visit.throwIfAborted();
    if (
      peer !== socket ||
      account !== catalogAccount ||
      state.connection !== "connected"
    )
      throw new Error("The session catalog changed during search.");
    if (
      nextCursor != null &&
      (typeof nextCursor !== "string" || !nextCursor.length)
    )
      throw new Error("Codex returned an invalid session search cursor.");
    if (role && roleFilterApplied !== true)
      throw new Error(unconfirmedSearchAuthor);
    if (!Array.isArray(data) || (role && data.some(hit => typeof hit?.snippet !== "string" || !hit.snippet.trim())))
      throw new Error("Codex returned an invalid session search page.");
    return { data, nextCursor: nextCursor ?? null, cwdFilterApplied };
  }

  async function savedSearchPage(page, archived, signal, bounded = archived) {
    const { data, nextCursor, cwdFilterApplied } = await readSavedSearchPage(page, archived, signal);
    if (bounded && data.length > THREAD_PAGE)
      throw new Error("Codex returned an invalid session search page.");
    return {
      data: data
        .filter((hit) =>
          archived
            ? archivedRow(hit?.thread) && typeof hit.snippet === "string"
            : hit?.thread && visibleThread(hit.thread),
        )
        .map(({ thread, snippet }) => ({ ...thread, searchSnippet: snippet })),
      nextCursor,
      ...(page.cwd && { cwdFilterApplied }),
    };
  }

  function savedFinderSource(kinds) {
    return { kinds, rows: [], cursor: null, seen: new Set(), done: false };
  }

  function rejectsSearchArgument(error, argument) {
    return (
      [-32600, -32602].includes(error.code) &&
      error.message.split(", expected", 1)[0].includes(argument)
    );
  }

  function rejectsFinderField(error, field) {
    return (error.code === -32601 && error.message === "Unsupported browser request") ||
      rejectsSearchArgument(error, `unknown field \`${field}\``);
  }

  function checkFinderBranch(gitBranch) {
    if (gitBranch != null && (typeof gitBranch !== "string" || !gitBranch.trim()))
      throw new Error("Choose a recorded Git branch.");
  }

  async function recordedDirectorySpelling(first, nextCursor, cwd, kinds, archived, signal) {
    // The native predicate resolves symlinks. The catalog groups recorded path spellings.
    if (first || nextCursor) return first?.cwd;
    const probe = await catalogPage(
      kinds, 1, null, { cwd, archived },
      (method, params) => request(method, params, null, signal),
    );
    signal.throwIfAborted();
    if (!Array.isArray(probe?.data) || probe.data.length > 1)
      throw new Error("Codex returned an invalid directory session page.");
    return probe.data[0]?.cwd;
  }

  function rejectsSessionDateRange(error, range) {
    return range && Object.keys(range).some(field => rejectsFinderField(error, field));
  }

  async function fillSavedFinderSource(search, source) {
    const { directory, searchTerm, sortKey } = search;
    const { signal } = search.controller;
    const listing = searchTerm === undefined;
    const groups = source.kinds === CATALOG_SOURCES ? SOURCES : [source.kinds];
    while (!source.rows.length && !source.done) {
      const cwd = !source.unscoped && !search.rejectsCwd && directory;
      const range = search.rejectsRange ? null : search.range;
      const gitBranch = !search.rejectsBranch && search.gitBranch;
      const wire = { ...(cwd && { cwd }), ...(gitBranch && { gitBranch }), ...range, sortKey };
      let page;
      try {
        page = listing ? await catalogPage(
          source.kinds, THREAD_PAGE, source.cursor,
          { ...wire, archived: false, ...(search.titleQuery && { searchTerm: search.titleQuery }) },
          (method, params) => request(method, params, null, signal),
        ) : await savedSearchPage({
          ...wire, searchTerm, role: search.role, sourceKinds: source.kinds, cursor: source.cursor,
        }, false, signal, true);
      } catch (error) {
        if (gitBranch && rejectsFinderField(error, "gitBranch")) search.rejectsBranch = true;
        else if (rejectsSessionDateRange(error, range)) search.rejectsRange = true;
        else if (cwd && rejectsFinderField(error, "cwd")) search.rejectsCwd = true;
        else throw error;
        signal.throwIfAborted();
        continue;
      }
      signal.throwIfAborted();
      const { data, nextCursor } = page;
      if (!Array.isArray(data) || data.length > THREAD_PAGE ||
          (nextCursor != null && (typeof nextCursor !== "string" || !nextCursor)))
        throw new Error("Codex returned an invalid session search page.");
      if (nextCursor && source.seen.has(nextCursor))
        throw new Error("Codex returned a repeated session search cursor.");
      if (search.titleQuery && !source.verifiedTitle &&
          data.some(row => !matchesSavedTitle(row?.name, row?.preview, search.titleQuery))) {
        if (!await confirmsTitleFilter(source.kinds, wire, signal))
          throw new Error("This server cannot verify saved title matches.");
        source.verifiedTitle = true;
      }
      if (cwd && !source.checkedSpelling) {
        if (listing || page.cwdFilterApplied === true) {
          const first = data.find(row => typeof row?.cwd === "string");
          const spelling = await recordedDirectorySpelling(first, nextCursor, cwd, source.kinds, false, signal);
          if (spelling === directory) source.checkedSpelling = true;
          else if (spelling || !nextCursor) {
            source.unscoped = true;
            source.cursor = null;
            source.seen.clear();
            continue;
          }
        } else source.unscoped = true;
      }
      source.rows = data.filter(row => (!directory || row?.cwd === directory) &&
        (!search.gitBranch || row?.gitInfo?.branch === search.gitBranch) &&
        savedDirectoryRow(row) && (listing || typeof row.searchSnippet === "string") &&
        withinSessionDateRange(row, search.range) && groups.some(kinds => listedSource(row, kinds)));
      if (gitBranch && data.some(row => row?.gitInfo?.branch !== gitBranch)) search.ignoresBranch = true;
      source.cursor = nextCursor;
      if (nextCursor) source.seen.add(nextCursor);
      else source.done = true;
    }
  }

  async function savedFinderPage(search) {
    // A retry can resume after matching rows have been consumed from an earlier native page.
    const data = search.buffer ??= [];
    const target = () => search.rejectsBranch || search.ignoresBranch ? THREAD_PAGE + 1 : THREAD_PAGE;
    const timestamp = search.sortKey === "created_at" ? row => sessionTime(row.createdAt) : recency;
    do {
      try {
        for (const source of search.sources)
          await fillSavedFinderSource(search, source);
      } catch (error) {
        if (search.sources.length !== 1 || search.sources[0].kinds !== CATALOG_SOURCES ||
            !rejectsSearchArgument(error, "unknown variant `interactive`")) throw error;
        search.sources = SOURCES.map(savedFinderSource);
        continue;
      }
      // Preserve each native order. Older daemons expose whole seconds for cross-source ties.
      while (data.length < target() && search.sources.every(s => s.done || s.rows.length)) {
        const [first, second] = search.sources.filter(s => s.rows.length);
        if (!first) break;
        const newer = second &&
          (timestamp(second.rows[0]) ?? -Infinity) > (timestamp(first.rows[0]) ?? -Infinity);
        const row = (newer ? second : first).rows.shift();
        if (!search.ids.has(row.id)) {
          search.ids.add(row.id);
          data.push(row);
        }
      }
    } while (data.length < (search.gitBranch ? target() : 1) && search.sources.some(s => s.rows.length || !s.done));
    search.controller.signal.throwIfAborted();
    const page = data.splice(0, THREAD_PAGE);
    const more = data.length || search.sources.some(s => s.rows.length || !s.done);
    search.cursor = more ? crypto.randomUUID() : null;
    return { data: page, nextCursor: search.cursor };
  }

  async function readSavedFinder({ searchTerm, titleQuery, cursor, sortKey, directory, range, gitBranch, role }) {
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    if (typeof directory !== "string") throw new Error("Choose a session directory.");
    checkFinderBranch(gitBranch);
    if (searchTerm !== undefined && (typeof searchTerm !== "string" || !searchTerm.trim()))
      throw new Error("Enter words to search saved messages.");
    if (cursor === null) {
      savedFinder?.controller.abort();
      const kinds = directory || gitBranch || searchTerm === undefined ? CATALOG_SOURCES : NAMED_SOURCES;
      savedFinder = {
        directory, gitBranch, role, titleQuery, searchTerm, sortKey, range, cursor, controller: new AbortController(),
        sources: [savedFinderSource(kinds)], ids: new Set(),
      };
    }
    const search = savedFinder;
    if (!search || directory !== search.directory || gitBranch !== search.gitBranch || role !== search.role ||
        titleQuery !== search.titleQuery || searchTerm !== search.searchTerm ||
        sortKey !== search.sortKey || !sameSessionDateRange(range, search.range) || cursor !== search.cursor)
      throw new Error("Refresh the saved session search.");
    if (emptySessionDateRange(range)) return { data: [], nextCursor: null };
    search.pending ??= savedFinderPage(search).finally(() => { search.pending = null; });
    return search.pending;
  }

  function archivePage(page, id, signal) {
    if (page.searchTerm !== undefined)
      return savedSearchPage(page, true, signal);
    return request("thread/list", {
      ...page,
      archived: true,
      sourceKinds: NAMED_SOURCES,
      currentAccountOnly: true,
      modelProviders: [],
      useStateDbOnly: true,
      ...(id && { includedThreadIds: [id] }),
    }, null, signal);
  }

  async function loadArchivePage(origin, directory = "", bounds, gitBranch) {
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    if (typeof directory !== "string") throw new Error("Choose an archive directory.");
    checkFinderBranch(gitBranch);
    const range = checkedSessionDateRange(bounds);
    const filtered = Boolean(directory || range || gitBranch || origin.role);
    if (origin.cursor != null && ((!gitBranch && archiveFilter?.gitBranch) || (!origin.role && archiveFilter?.role)))
      throw new Error("Refresh the archive for these filters.");
    if (filtered && origin.cursor === null) {
      closeArchived();
      archiveFilter = {
        directory, range, gitBranch, ...origin, seen: new Set(), controller: new AbortController(),
      };
    } else if (!filtered && archiveFilter) closeArchived();
    const scoped = archiveFilter;
    if (filtered && (!scoped || directory !== scoped.directory || gitBranch !== scoped.gitBranch || origin.cursor !== scoped.cursor ||
        origin.role !== scoped.role || origin.searchTerm !== scoped.searchTerm || origin.sortKey !== scoped.sortKey || !sameSessionDateRange(range, scoped.range)))
      throw new Error("Refresh the archive for these filters.");
    if (emptySessionDateRange(range)) return { data: [], nextCursor: null };
    if (!scoped) return readArchivePage(origin, null);
    scoped.pending ??= readArchivePage(origin, scoped)
      .finally(() => { scoped.pending = null; });
    return scoped.pending;
  }

  async function readArchivePage(origin, scoped) {
    const peer = socket,
      account = catalogAccount;
    const directory = scoped?.directory;
    const signal = scoped?.controller.signal;
    const removed = new Set();
    archiveListings.add(removed);
    const check = () => {
      if (!archiveListings.has(removed) || peer !== socket || account !== catalogAccount)
        throw archiveUnavailable();
      signal?.throwIfAborted();
    };
    try {
      const limit = origin.limit ?? THREAD_PAGE;
      let page;
      let cursor = scoped?.gitBranch ? scoped.nativeCursor ?? null : origin.cursor;
      const pending = [...(scoped?.buffer ?? [])], seen = new Set();
      const target = () => scoped.rejectsBranch || scoped.ignoresBranch ? limit + 1 : limit;
      while (true) {
        if (scoped?.gitBranch && ((scoped.cursor && !cursor) || pending.length >= target())) break;
        const cwd = !scoped?.unscoped && directory;
        const range = scoped?.rejectsRange ? null : scoped?.range;
        const gitBranch = !scoped?.rejectsBranch && scoped?.gitBranch;
        const wire = { ...origin, cursor, ...(cwd && { cwd }), ...(gitBranch && { gitBranch }), ...range };
        try {
          page = await archivePage(wire, undefined, signal);
        } catch (error) {
          if (gitBranch && rejectsFinderField(error, "gitBranch")) scoped.rejectsBranch = true;
          else if (rejectsSessionDateRange(error, range)) scoped.rejectsRange = true;
          else if (cwd && rejectsFinderField(error, "cwd")) scoped.unscoped = true;
          else throw error;
          check();
          continue;
        }
        check();
        if (scoped) {
          const { data, nextCursor } = page;
          if (!Array.isArray(data) || data.length > (wire.limit ?? THREAD_PAGE) ||
              (nextCursor != null && (typeof nextCursor !== "string" || !nextCursor)))
            throw new Error("Codex returned an invalid archive page.");
          if (nextCursor && (seen.has(nextCursor) || scoped.seen.has(nextCursor)))
            throw new Error("Codex returned a repeated archive cursor.");
          if (cwd && !scoped.checkedSpelling) {
            const listing = wire.searchTerm === undefined;
            if (!listing && page.cwdFilterApplied !== true) scoped.unscoped = true;
            else {
              const first = data.find(row => typeof row?.cwd === "string");
              const spelling = listing && !range ? first?.cwd : await recordedDirectorySpelling(
                first, nextCursor, directory, NAMED_SOURCES, true, signal,
              );
              check();
              if (spelling === directory) scoped.checkedSpelling = true;
              else if (spelling || !nextCursor) {
                scoped.unscoped = true;
                cursor = null;
                seen.clear();
                continue;
              }
            }
          }
          if (nextCursor) seen.add(nextCursor);
        }
        const data = page.data.filter(row => row && !removed.has(row.id) &&
          (!scoped || (archivedRow(row) && (!directory || row.cwd === directory) &&
            (!scoped.gitBranch || row.gitInfo?.branch === scoped.gitBranch) &&
            withinSessionDateRange(row, scoped.range))));
        if (gitBranch && page.data.some(row => row?.gitInfo?.branch !== gitBranch)) scoped.ignoresBranch = true;
        // A branch page can span native pages. Preview replays the page that supplied each row.
        for (const row of data) pending.push({ row, wire });
        cursor = page.nextCursor ?? null;
        if (!cursor || !scoped || (!scoped.gitBranch && data.length)) break;
      }
      const available = pending.filter(entry => !removed.has(entry.row.id));
      const entries = scoped?.gitBranch ? available.splice(0, limit) : available;
      if (scoped) {
        for (const token of seen) scoped.seen.add(token);
        if (scoped.gitBranch) {
          scoped.buffer = available;
          scoped.nativeCursor = cursor;
          cursor = available.length || cursor ? crypto.randomUUID() : null;
        }
        scoped.cursor = cursor;
      }
      for (const { row, wire } of entries) {
        if (!archivedRow(row)) continue;
        const visit = archiveOrigins.get(row.id) ?? {};
        Object.assign(visit, { page: wire, directory, gitBranch: scoped?.gitBranch, range: scoped?.range });
        archiveOrigins.set(row.id, visit);
      }
      const data = entries.map(entry => entry.row);
      return scoped ? { data, nextCursor: cursor } : { ...page, data };
    } finally {
      archiveListings.delete(removed);
    }
  }

  async function withArchivedMember(threadId, valid, signal, read) {
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    const visit = archiveOrigins.get(threadId);
    const peer = socket,
      account = catalogAccount;
    function checkVisit() {
      signal?.throwIfAborted();
      if (
        !visit ||
        archiveOrigins.get(threadId) !== visit ||
        !peer ||
        peer !== socket ||
        account !== catalogAccount ||
        state.connection !== "connected" ||
        !valid()
      )
        throw archiveUnavailable();
    }
    async function checkMembership() {
      checkVisit();
      const indexed = verifyLoadedMembership && acceptsListIds;
      // Older daemons ignore includedThreadIds. Recheck the page that supplied the row.
      const origin = () => archivePage(visit.page, undefined, signal);
      let page;
      if (indexed) {
        try {
          page = await archivePage({ cursor: null, limit: 1, sortKey: "recency_at" }, threadId, signal);
        } catch (error) {
          if (!(visit.directory || visit.range || visit.gitBranch) || !rejectsSearchArgument(error, "unknown field `includedThreadIds`"))
            throw error;
        }
        checkVisit();
        if (Array.isArray(page?.data) &&
            (page.nextCursor !== null || page.data.some(row => row?.id !== threadId))) {
          if (!visit.directory && !visit.range && !visit.gitBranch) throw new Error("Codex returned an invalid archive membership page.");
          page = undefined;
        }
      }
      if (!indexed || page === undefined) page = await origin();
      checkVisit();
      if (!Array.isArray(page?.data))
        throw new Error("Codex returned an invalid archive membership page.");
      const member = page.data.find(row => row?.id === threadId && archivedRow(row));
      if (!member || (visit.directory && member.cwd !== visit.directory) ||
          (visit.gitBranch && member.gitInfo?.branch !== visit.gitBranch) || !withinSessionDateRange(member, visit.range)) {
        forgetArchived(threadId);
        throw archiveUnavailable();
      }
    }
    await checkMembership();
    checkVisit();
    try {
      return await read(visit);
    } finally {
      await checkMembership();
      checkVisit();
    }
  }

  function archivedTurns(page, limit, matchItem) {
    if (
      !Array.isArray(page?.data) ||
      page.data.length > limit ||
      page.data.some(
        (turn) =>
          typeof turn?.id !== "string" ||
          !turn.id ||
          !Array.isArray(turn.items) ||
          (turn.itemsView != null && turn.itemsView !== "full"),
      ) ||
      !(
        page.nextCursor == null ||
        (typeof page.nextCursor === "string" && page.nextCursor)
      )
    )
      throw new Error("Codex returned an invalid archive history page.");
    return page.data.map(({ id, startedAt, status, items }) => ({
      id,
      startedAt,
      status,
      items: items.flatMap((item) => {
        const matched = matchItem && item?.id === matchItem && typeof item.searchText === "string"
          ? { searchText: item.searchText } : {};
        if (item?.type === "agentMessage" && (typeof item.text === "string" || matched.searchText !== undefined))
          return [{ type: item.type, id: item.id,
            ...(typeof item.text === "string" && { text: item.text }), ...matched }];
        if (item?.type === "userMessage" && Array.isArray(item.content)) {
          const content = item.content.filter(Boolean);
          if (!isStreamRetry({ ...item, content }))
            return [
              {
                type: item.type,
                id: item.id,
                content: content.flatMap(archivedInput),
                ...matched,
              },
            ];
        }
        return [];
      }),
    }));
  }

  async function readArchivedPage(threadId, cursor = null, valid = () => true, signal) {
    const page = await withArchivedMember(threadId, valid, signal, () => request("thread/turns/list", {
      threadId, ...HISTORY, limit: 3, ...(cursor !== null && { cursor }),
      ...(archivePreviewSupported && { webArchivePreview: true }),
    }, null, signal));
    return { turns: archivedTurns(page, 3), nextCursor: page.nextCursor ?? null };
  }

  function validMatchPage(page) {
    return Array.isArray(page?.data) && page.data.length <= THREAD_PAGE &&
      (page.nextCursor == null || (typeof page.nextCursor === "string" && page.nextCursor)) &&
      page.data.every(hit => {
        const range = hit?.snippetMatchRange;
        return hit && [hit.turnId, hit.itemId, hit.turnCursor].every(id => typeof id === "string" && id) &&
          (hit.role == null || hit.role === "user" || hit.role === "assistant") &&
          typeof hit.snippet === "string" && Number.isSafeInteger(range?.start) &&
          Number.isSafeInteger(range.end) && range.start >= 0 && range.start < range.end &&
          range.end <= hit.snippet.length;
      });
  }

  function canCheckCatalogMessages(threadId, query) {
    const last = unsupportedCatalogThread;
    return catalogOccurrencesSupported && (!last || last.id !== threadId || last.account !== catalogAccount ||
      (last.query != null && last.query !== query?.toLowerCase()));
  }

  async function checkCatalogMessages(threadId, searchTerm, author) {
    if (!canCheckCatalogMessages(threadId, searchTerm)) return null;
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    savedSearchVisit ??= new AbortController();
    const { signal } = savedSearchVisit;
    const peer = socket, account = catalogAccount;
    let page;
    const role = savedMessageRole(author);
    try {
      page = await request("web/catalog/searchOccurrences", {
        threadId, searchTerm, cursor: null, limit: THREAD_PAGE, ...(role && { role }),
      }, null, signal);
    } catch (error) {
      if (error.code !== -32601) throw error;
      page = null;
    }
    if (peer !== socket || account !== catalogAccount || signal.aborted)
      throw new Error("The session list changed. Check the message again.");
    if (page !== null && !validMatchPage(page)) throw new Error("Codex returned an invalid catalog match page.");
    if (role && page?.data.some(hit => hit.role !== role)) {
      if (page.data.some(hit => hit.role == null)) page = null;
      else page = { ...page, data: page.data.filter(hit => hit.role === role) };
    }
    if (page === null || (!page.data.length && page.nextCursor)) {
      unsupportedCatalogThread = { id: threadId, account, query: page && searchTerm.toLowerCase() };
      return null;
    }
    return page;
  }

  async function searchArchivedOccurrences(threadId, searchTerm, cursor = null, valid = () => true, signal) {
    if (!archiveOccurrencesSupported) return null;
    return withArchivedMember(threadId, valid, signal, async visit => {
      if (typeof searchTerm !== "string" || !searchTerm.trim() || visit.page.searchTerm !== searchTerm)
        throw new Error("Choose a result from this archive search.");
      let page;
      try {
        page = await request("web/archive/searchOccurrences", {
          threadId, searchTerm, cursor, limit: THREAD_PAGE, ...(visit.page.role && { role: visit.page.role }),
        }, null, signal);
      } catch (error) {
        if (error.data?.reason === "archiveUnavailable") {
          if (archiveOrigins.get(threadId) === visit && valid()) forgetArchived(threadId);
          throw archiveUnavailable();
        }
        if (error.code === -32601) return null;
        throw error;
      }
      if (page === null) return null;
      if (!validMatchPage(page)) throw new Error("Codex returned an invalid archive match page.");
      if (visit.page.role) {
        if (page.data.some(hit => hit.role == null))
          throw new Error("This server did not identify the author of an archived match.");
        page = { ...page, data: page.data.filter(hit => hit.role === visit.page.role) };
      }
      for (const hit of page.data) archiveMatchOrigins.set(hit, { visit, searchTerm });
      return { data: page.data, nextCursor: page.nextCursor ?? null };
    });
  }

  async function readArchivedMatch(threadId, hit, valid = () => true, signal) {
    const origin = archiveMatchOrigins.get(hit);
    return withArchivedMember(threadId, valid, signal, async visit => {
      if (!origin || origin.visit !== visit || origin.searchTerm !== visit.page.searchTerm)
        throw new Error("Choose a match from this archive search.");
      const page = await request("thread/turns/list", {
        threadId, ...HISTORY, limit: 1, cursor: hit.turnCursor, webArchiveMatchItem: hit.itemId,
      }, null, signal);
      const [turn] = archivedTurns(page, 1, hit.itemId);
      if (page.backwardsCursor !== hit.turnCursor || turn?.id !== hit.turnId ||
          !hasSearchMessage(turn, hit.itemId, hit.role)) return null;
      return turn.items.some(item => item.id === hit.itemId && typeof item.searchText === "string") ? turn : null;
    });
  }

  function catalogCreationPosition(row, page, source, rank, direction) {
    const ms = page.creationTimesMs?.[row.id];
    const exact = Number.isSafeInteger(ms) && Math.floor(ms / 1000) === row.createdAt;
    if (exact) return { ms };
    if (source === CATALOG_SOURCES) source = listedSource(row, SOURCES[1]) ? SOURCES[1] : SOURCES[0];
    return { source: SOURCES.indexOf(source), rank: direction === "asc" ? rank : -rank };
  }

  function catalogListOrder() {
    return catalogCreationOrder
      ? { sortKey: "created_at", sortDirection: catalogCreationOrder }
      : { sortKey: "recency_at" };
  }

  function checkCombinedSourceError(error, peer) {
    if (peer !== socket || !rejectsSearchArgument(error, "unknown variant `interactive`")) throw error;
    tryCombinedCatalog = false;
  }

  async function listCatalog(limit, recentOnly, onPrefix) {
    const peer = socket;
    if (tryCombinedCatalog) {
      try {
        return [await listSource(CATALOG_SOURCES, limit, false, recentOnly, onPrefix)];
      } catch (error) {
        checkCombinedSourceError(error, peer);
      }
    }
    return Promise.all(SOURCES.map(kinds => listSource(kinds, limit, false, recentOnly)));
  }

  async function listSource(
    sourceKinds,
    limit,
    pinned = false,
    recentOnly = false,
    onPrefix,
  ) {
    const rows = [];
    let missingReceipts = false;
    let cursor = null;
    const seenCursors = new Set();
    const sort = catalogListOrder();
    const combined = !pinned && sourceKinds === CATALOG_SOURCES;
    const readLimit = combined ? limit + 1 : limit;
    const orderTime = sort.sortKey === "created_at" ? row => sessionTime(row.createdAt) : recency;
    const pages = storedPages;
    const cached = pages.get(sourceKinds);
    const peer = socket,
      account = catalogAccount;
    do {
      let page;
      try {
        const remaining = readLimit - rows.length;
        // Check a short tie first, then take full native pages through a long tie.
        const pageSize = remaining > 0 ? Math.min(CATALOG_READ_PAGE, remaining) : remaining === 0 ? THREAD_PAGE : CATALOG_READ_PAGE;
        page = await catalogPage(
          sourceKinds, pageSize, cursor,
          pinned ? { sectionId: pinnedSectionId, sortKey: "section_position", sortDirection: "asc" } : sort,
        );
      } catch (error) {
        if (pinned && !cursor && rejectsPinQuery(error)) return null;
        throw error;
      }
      if (socket !== peer) throw new Error("Disconnected from Codex.");
      if (account !== catalogAccount)
        throw new Error("The session catalog changed. Refresh the list.");
      if (page.data.length && !page.readStates) missingReceipts = true;
      // Merge pin positions before hiding side or temporary sessions from the catalog.
      for (const row of pinned ? page.data : page.data.filter(visibleThread))
        rows.push({
          ...row,
          ...(sort.sortKey === "created_at" && !pinned && {
            [creationPosition]: catalogCreationPosition(row, page, sourceKinds, rows.length, sort.sortDirection),
          }),
          readState: readReceipt(page.readStates?.[row.id]),
        });
      if (onPrefix && !cursor && boundedCatalogPrefixes.has(page) && page.data.length && rows.length < readLimit) {
        if (pinned) onPrefix(checkedPinRows(rows), true, false);
        else if (sort.sortKey === "recency_at") {
          // Later pages can still reorder recent rows tied at the cursor.
          const boundary = recency(page.data.at(-1));
          if (boundary !== null) onPrefix(rows.filter(row => (recency(row) ?? -Infinity) > boundary), false, false);
        }
      }
      // Reuse older pages for one minute while the newest page has the same members and boundary.
      if (
        !cursor &&
        !pinned &&
        recentOnly &&
        limit > 100 &&
        cached?.limit === limit &&
        cached.until > Date.now() &&
        cached.boundary === page.nextCursor &&
        cached.head.length === rows.length &&
        cached.head.every((id, i) => id === rows[i].id) &&
        page.nextCursor
      ) {
        return {
          rows: [...rows, ...cached.tail],
          fresh: new Set(cached.head),
          more: cached.more,
          missingReceipts: missingReceipts || cached.missingReceipts,
        };
      }
      if (!cursor && !pinned)
        pages.set(sourceKinds, {
          limit,
          head: rows.map((row) => row.id),
          boundary: page.nextCursor,
        });
      if (page.nextCursor && seenCursors.has(page.nextCursor))
        throw new Error("Codex returned a repeated session cursor.");
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor && (rows.length < readLimit ||
      // Finish the boundary second before applying the browser's tie order.
      (combined && orderTime(rows[limit - 1]) === orderTime(rows.at(-1)))));
    if (!pinned) {
      const cache = pages.get(sourceKinds);
      Object.assign(cache, {
        until: Date.now() + CATALOG_PAGE_TTL_MS,
        tail: rows.slice(cache.head.length),
        more: Boolean(cursor),
        missingReceipts,
      });
    }
    return {
      rows,
      more: Boolean(cursor),
      fresh: new Set(rows.map((row) => row.id)),
      missingReceipts,
    };
  }

  // Some daemons ignore includedThreadIds. Read a one-row page at each custom pin’s
  // known position; skip intervening pins in larger pages and verify the same order.
  async function customPinCursors(interactive, missing, params, current) {
    const positions = new Map(interactive.map((row, i) => [row.id, i]));
    const cursors = new Map(),
      seen = new Set();
    let cursor = null,
      index = 0;
    for (const row of missing) {
      const target = positions.get(row.id);
      while (index <= target) {
        const limit = index === target ? 1 : Math.min(100, target - index);
        const page = await request("thread/list", {
          ...params,
          sourceKinds: [],
          sortDirection: "asc",
          cursor,
          limit,
        });
        if (
          !current() ||
          !Array.isArray(page.data) ||
          page.data.length !== limit ||
          page.data.some((pin, i) => pin.id !== interactive[index + i]?.id)
        )
          throw new Error(PINS_CHANGED);
        if (index === target) {
          if (typeof page.backwardsCursor !== "string" || !page.backwardsCursor)
            throw new Error(PINS_CHANGED);
          cursors.set(row.id, page.backwardsCursor);
        }
        index += limit;
        cursor = page.nextCursor;
        if (
          index < interactive.length &&
          (typeof cursor !== "string" || !cursor || seen.has(cursor))
        )
          throw new Error(PINS_CHANGED);
        seen.add(cursor);
      }
    }
    return cursors;
  }

  function resetPinScope() {
    const local = devicePins;
    if (local?.ids.size) {
      const keep = id => !local.ids.has(id) || sharedPinIds?.has(id);
      const clear = thread => thread?.isPinned && !keep(thread.id) ? { ...thread, isPinned: false } : thread;
      pinOrder = pinOrder.filter(keep);
      state.threads = orderRows(state.threads.map(clear));
      state.thread = clear(state.thread);
      state.mainThread = clear(state.mainThread);
      state.catalogMetadataRevision++;
    }
    devicePins?.channel?.close();
    devicePins = undefined;
    sharedPinIds = local?.ready ? null : undefined;
  }

  function pinTarget(id) {
    if (!pinnedSectionId) return "unavailable";
    if (sharedPinIds !== null && (!devicePins?.ids.has(id) || sharedPinIds?.has(id)))
      return "shared";
    return devicePins?.ready && hasCatalogMembership(id) ? "device" : "unavailable";
  }

  async function reloadDevicePins(local) {
    if (devicePins !== local) return;
    const read = ++local.read;
    const ids = await readDevicePins(local.scope);
    if (devicePins !== local || read !== local.read) return;
    const previous = [...local.ids];
    const different = previous.length !== ids.length || ids.some((id, i) => previous[i] !== id);
    if (local.ready && !different) return;
    local.ready = true;
    local.unavailable = false;
    if (different) local.ids = new Set(ids);
    state.catalogMetadataRevision++;
    if (different) {
      pinRevision++;
      await refresh(true);
    } else changed();
  }

  function loadDevicePinScope(recentOnly) {
    if (!pinnedSectionId) return;
    try {
      if (!globalThis.indexedDB) return;
    } catch { return; }
    const local = devicePins ??= { ids: new Set(), read: 0 };
    if (!local.listening && typeof BroadcastChannel === "function") {
      local.listening = true;
      try {
        local.channel = new BroadcastChannel("codex-device-pins");
        local.channel.onmessage = () => {
          if (devicePins !== local) return;
          if (local.scope) reloadDevicePins(local).catch(report);
          else Promise.resolve(local.loading).then(() => {
            if (devicePins === local) loadDevicePinScope(false);
          });
        };
      } catch { /* Catalog refreshes also check storage when notifications are unavailable. */ }
    }
    if (local.loading) return;
    if (local.channel && recentOnly && (local.ready || (local.noStore && sharedPinIds !== null))) return;
    if (local.unavailable && recentOnly) return;
    const load = async () => {
      if (!local.scope) {
        local.noStore = sharedPinIds !== null && !await mayHaveDevicePins();
        if (devicePins !== local || local.noStore) return;
        const identity = await requestCatalogViews("owner", { includeDeviceScope: true });
        if (devicePins !== local) return;
        if (identity?.accountPrincipal !== true || !/^[0-9a-f]{64}$/.test(identity.deviceScope ?? "")) {
          local.unavailable = true;
          return;
        }
        local.scope = identity.deviceScope;
      }
      await reloadDevicePins(local);
    };
    local.loading = load().catch(() => { local.unavailable = true; }).finally(() => { local.loading = null; });
  }

  async function devicePinRows(deviceIds, stored, shared, fresh, peer, current) {
    const ids = [...deviceIds].filter(id => !shared.has(id));
    const found = new Map();
    if (catalogSearch?.ids.size && catalogPeer === peer) {
      for (const row of state.threads)
        if (deviceIds.has(row.id) && catalogSearch.ids.has(row.id)) found.set(row.id, row);
    }
    const missing = ids.filter(id => !stored.has(id) && !found.has(id));
    // A failed named-source metadata probe can still leave interactive ID lookups available.
    for (let i = 0; i < missing.length; i += THREAD_LIST_ID_LIMIT) {
      let chunk = missing.slice(i, i + THREAD_LIST_ID_LIMIT);
      for (const kinds of [NAMED_SOURCES, SOURCES[0]]) {
        if (!chunk.length) break;
        const page = await listIdPage(chunk, peer, kinds);
        if (!current()) return [];
        if (!page) continue;
        for (const row of page.data) {
          if (visibleThread(row) && row.archived !== true && listedSource(row, kinds)) {
            found.set(row.id, { ...row, readState: readReceipt(page.readStates?.[row.id]) });
            fresh.add(row.id);
          }
        }
        chunk = chunk.filter(id => !found.has(id));
      }
    }
    return ids.map(id => stored.get(id) ?? found.get(id)).filter(row => row && visibleThread(row) && row.archived !== true);
  }

  function checkedPinRows(rows) {
    if (new Set(rows.map(row => row.id)).size !== rows.length ||
        rows.some(row => row.section?.id !== pinnedSectionId)) throw new Error(PINS_CHANGED);
    return rows.filter(visibleThread);
  }
  async function listPins(onPrefix) {
    if (!pinnedSectionId) return [];
    if (tryCombinedCatalog) {
      const peer = socket;
      try {
        const ordered = await listSource(CATALOG_SOURCES, Infinity, true, false, onPrefix);
        return ordered && checkedPinRows(ordered.rows);
      } catch (error) {
        checkCombinedSourceError(error, peer);
      }
    }
    const [combined, interactive] = await Promise.all([
      listSource(NAMED_SOURCES, Infinity, true),
      listSource(SOURCES[0], Infinity, true),
    ]);
    if (!combined && !interactive) return null;
    if (!combined || !interactive) throw new Error("The session host could not confirm the pinned order.");
    const ids = new Set(combined.rows.map((row) => row.id));
    const interactiveIds = new Set(interactive.rows.map((row) => row.id));
    if (
      ids.size !== combined.rows.length ||
      interactiveIds.size !== interactive.rows.length
    )
      throw new Error(PINS_CHANGED);
    const overlap = interactive.rows.filter((row) => ids.has(row.id));
    if (
      combined.rows
        .filter((row) => interactiveIds.has(row.id))
        .some((row, i) => row.id !== overlap[i].id)
    )
      throw new Error(PINS_CHANGED);
    const missing = interactive.rows.filter((row) => !ids.has(row.id));
    if (!missing.length) return combined.rows.filter(visibleThread);
    if (combined.rows.every((row) => interactiveIds.has(row.id)))
      return interactive.rows.filter(visibleThread);

    // Custom interactive sources have no explicit sourceKinds variant. Their native reverse
    // cursor finds the preceding combined-source pin without interpreting the opaque rank.
    const after = new Map();
    const peer = socket,
      account = catalogAccount,
      revision = pinRevision;
    const current = () =>
      socket === peer && catalogAccount === account && pinRevision === revision;
    const params = {
      sectionId: pinnedSectionId,
      sortKey: "section_position",
      modelProviders: [],
      currentAccountOnly: true,
      useStateDbOnly: true,
      limit: 1,
    };
    let cursors;
    for (const row of missing) {
      let cursor = cursors?.get(row.id);
      if (!cursor) {
        const page = await request("thread/list", {
          ...params,
          sourceKinds: [],
          includedThreadIds: [row.id],
          sortDirection: "asc",
        });
        if (!current()) throw new Error(PINS_CHANGED);
        if (
          page.data?.length === 1 &&
          page.data[0].id === row.id &&
          typeof page.backwardsCursor === "string" &&
          page.backwardsCursor
        )
          cursor = page.backwardsCursor;
        else {
          cursors = await customPinCursors(
            interactive.rows,
            missing,
            params,
            current,
          );
          cursor = cursors.get(row.id);
        }
      }
      const previous = await request("thread/list", {
        ...params,
        sourceKinds: NAMED_SOURCES,
        sortDirection: "desc",
        cursor,
      });
      const id = previous.data?.[0]?.id ?? null;
      if (
        !current() ||
        !Array.isArray(previous.data) ||
        previous.data.length > 1 ||
        (previous.data.length && !ids.has(id))
      )
        throw new Error(PINS_CHANGED);
      if (!after.has(id)) after.set(id, []);
      after.get(id).push(row);
    }
    return [
      ...(after.get(null) ?? []),
      ...combined.rows.flatMap((row) => [row, ...(after.get(row.id) ?? [])]),
    ].filter(visibleThread);
  }

  async function listIdPage(
    ids,
    peer,
    sourceKinds,
    directory,
    read = request,
    archived = false,
    parent = null,
  ) {
    let page;
    try {
      page = await read("thread/list", {
        includedThreadIds: ids,
        ...(parent && { attachedToThreadId: parent }),
        sourceKinds,
        ...(directory && { cwd: directory }),
        archived,
        limit: ids.length,
        modelProviders: [],
        currentAccountOnly: true,
        useStateDbOnly: true,
      });
    } catch (error) {
      return error.code === -32601 || error.code === -32602 ? false : null;
    }
    if (socket !== peer) return null;
    const wanted = new Set(ids);
    if (
      !Array.isArray(page?.data) ||
      page.nextCursor !== null ||
      page.data.some(
        (row) =>
          !wanted.delete(row?.id) || (directory && row.cwd !== directory),
      )
    ) {
      // Older daemons can ignore an unrecognized list filter.
      return false;
    }
    return page;
  }

  function catalogFamilyRoots() {
    const roots = new Set();
    const parents = new Map();
    for (const row of state.threads) {
      if (hasCatalogMembership(row.id) && row.id === exactSessionId(row.id) && activeOriginSession(row))
        parents.set(row.id, spawnedSessionParent(row));
    }
    const visited = new Map();
    for (const id of parents.keys()) {
      let member = id;
      while (!visited.has(member)) {
        visited.set(member, id);
        const parent = parents.get(member);
        // Keep a seed for incomplete and cyclic families as well.
        if (!parents.has(parent) || visited.get(parent) === id) {
          roots.add(member);
          break;
        }
        member = parent;
      }
    }
    return roots;
  }

  function catalogChildIds(rows) {
    const children = new Map();
    for (const row of rows.values()) {
      const parent = spawnedSessionParent(row);
      if (!parent) continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(row.id);
    }
    return children;
  }

  // Discover older children without making the first catalog page wait for every agent.
  async function discoverCatalogAgents(peer) {
    if (peer !== socket || !daemonVersionAtLeast(daemonVersion, 168) || state.connection !== "connected") return;
    const account = catalogAccount, prior = catalogAgents;
    const same = prior?.peer === peer && prior.account === account;
    if (same && prior.loading) {
      prior.checkAgain = true;
      return;
    }
    const roots = scopedCatalogAgents ? catalogFamilyRoots() : null;
    if (same && sameCatalogIds(prior.roots, roots) && Date.now() < prior.expires) return;
    const scan = catalogAgents = { peer, account, roots, loading: true, expires: Infinity,
      rows: same ? prior.rows : new Map(), children: same ? prior.children : null,
      removed: new Set(), patches: new Map() };
    const current = () => catalogAgents === scan && socket === peer && catalogAccount === account;
    const rows = new Map();
    const ids = roots && [...roots];
    try {
      for (let offset = 0; offset < (ids?.length ?? 1); offset += THREAD_LIST_ID_LIMIT) {
        const ancestors = ids?.slice(offset, offset + THREAD_LIST_ID_LIMIT);
        const cursors = new Set();
        let cursor;
        do {
          const page = await request("thread/list", {
            ...(ancestors && { ancestorThreadId: ancestors }),
            sourceKinds: ["subAgentThreadSpawn"], modelProviders: [], currentAccountOnly: true,
            archived: false, useStateDbOnly: true, limit: AGENT_INDEX_PAGE, ...(cursor && { cursor }),
          }, undefined, AbortSignal.timeout(READ_TIMEOUT_MS));
          if (!current() || !Array.isArray(page?.data) || page.data.length > AGENT_INDEX_PAGE) return;
          for (const row of page.data) {
            if (!row?.id || row.id !== exactSessionId(row.id) || !activeOriginSession(row) || !spawnedSessionParent(row)) continue;
            if (!scan.removed.has(row.id)) rows.set(row.id, { ...row, readState: readReceipt(page.readStates?.[row.id]) });
          }
          cursor = page.nextCursor;
          if (cursor != null && (typeof cursor !== "string" || !cursor || cursors.has(cursor))) return;
          if (cursor) cursors.add(cursor);
        } while (cursor);
      }
      for (const id of scan.removed) rows.delete(id);
      for (const [id, fields] of scan.patches) {
        if (rows.has(id)) Object.assign(rows.get(id), fields);
      }
      const previous = scan.rows;
      scan.rows = rows;
      scan.children = catalogChildIds(rows);
      // An unrelated agent discovered on an older host does not change this catalog view.
      const known = new Set(state.threads.map(row => row.id));
      const changedFamily = [...previous, ...rows].some(([id, row]) =>
        (known.has(id) || known.has(spawnedSessionParent(row))) &&
        !sameCatalogData(previous.get(id), rows.get(id)));
      if (changedFamily) {
        await listing?.promise;
        if (current()) void refresh(true).catch(report);
      }
    } catch (error) {
      if (current() && roots && [-32600, -32602].includes(error.code) &&
          /invalid type: sequence, expected a string|unknown field `ancestorThreadId`/.test(error.message)) {
        scopedCatalogAgents = false;
        scan.checkAgain = true;
      }
    } finally {
      scan.loading = false;
      scan.patches.clear();
      // A refresh during pagination can expire the in-flight result.
      if (scan.expires !== 0) scan.expires = Date.now() + CATALOG_PAGE_TTL_MS;
      if (current() && (scan.checkAgain || !scan.expires)) void discoverCatalogAgents(peer);
    }
  }

  async function includeCatalogFamilies(candidates, stored, listed, fresh, sideParents, peer, current) {
    const index = catalogAgents?.peer === peer && catalogAgents.account === catalogAccount ? catalogAgents : null;
    const indexedRows = index?.rows, indexedChildren = index?.children;
    const storedChildren = catalogChildIds(stored);
    const attempted = new Set();
    let frontier = [...candidates.values()];
    function add(row, next) {
      if (!row || candidates.has(row.id) || !activeOriginSession(row) || !row.status?.type) return;
      candidates.set(row.id, row);
      listed.add(row.id);
      fresh.add(row.id);
      next.push(row);
    }
    while (frontier.length) {
      const next = [], missing = new Set();
      for (const row of frontier) {
        for (const id of indexedChildren?.get(row.id) || []) {
          // A fresh listing can change the child's parent.
          if (!stored.has(id)) add(indexedRows.get(id), next);
        }
        for (const id of storedChildren.get(row.id) || []) add(stored.get(id), next);
        const parent = spawnedSessionParent(row) || sideParents.get(row.id)?.attachedToThreadId;
        if (!parent || candidates.has(parent) || attempted.has(parent)) continue;
        const known = stored.get(parent) ?? indexedRows?.get(parent);
        if (known) add(known, next);
        else if (acceptsListIds && daemonVersionAtLeast(daemonVersion, 168)) missing.add(parent);
        attempted.add(parent);
      }
      const ids = [...missing];
      for (let i = 0; i < ids.length; i += THREAD_LIST_ID_LIMIT) {
        let wanted = ids.slice(i, i + THREAD_LIST_ID_LIMIT);
        for (const kinds of [NAMED_SOURCES, SOURCES[0]]) {
          if (!wanted.length || !current()) break;
          const page = await listIdPage(wanted, peer, kinds);
          if (!page || !current()) break;
          for (const row of page.data) add({ ...row, readState: readReceipt(page.readStates?.[row.id]) }, next);
          wanted = wanted.filter(id => !candidates.has(id));
        }
      }
      if (!current()) return;
      frontier = next;
    }
  }

  async function listLoadedMetadata(
    ids,
    peer,
    members,
    sideParents,
    sourceKinds,
  ) {
    const withSides = matchingBuilds && tryCombinedCatalog;
    const read = withSides
      ? (method, params) => request(method, { ...params, includeAttachedThreads: true })
      : request;
    const page = await listIdPage(ids, peer, sourceKinds, null, read);
    if (page === false && socket === peer) acceptsListIds = false;
    if (!page) return [];
    for (const row of page.data) {
      const parent = row.attachedToThreadId;
      if (!parent) members.add(row.id);
      else if (withSides && (row.status?.type === "active" || row.status?.type === "idle") && row.ephemeral === false &&
          row.archived !== true && (row.threadSource == null || row.threadSource === "tui_side_chat") &&
          parent !== row.id && parent === exactSessionId(parent)) {
        sideParents.set(row.id, row);
      }
    }
    if (!page.readStates) return [];
    return page.data
      .filter(
        (row) =>
          row.status?.type &&
          row.status.type !== "notLoaded" &&
          (!row.source?.subAgent?.thread_spawn ||
            typeof row.canAcceptDirectInput === "boolean"),
      )
      .map((row) => ({
        ...row,
        readState: readReceipt(page.readStates[row.id]),
      }));
  }

  function savedDirectoryRow(row) {
    if (
      typeof row?.id !== "string" ||
      !uuid.test(row.id) ||
      row.id !== row.id.toLowerCase() ||
      !visibleThread(row) ||
      row.archived === true ||
      typeof row.cwd !== "string" ||
      !absoluteHostPath.test(row.cwd)
    )
      return null;
    return { id: row.id, cwd: row.cwd };
  }

  function sessionInDirectory(cwd) {
    if (!socket || catalogPeer !== socket || state.catalogStatus !== "ready")
      return null;
    for (const row of state.threads) {
      if (row.cwd !== cwd || !confirmedCatalogIds?.has(row.id)) continue;
      const saved = savedDirectoryRow(row);
      if (saved) return saved;
    }
    return null;
  }

  function hasCatalogMembership(id) {
    return Boolean(
      id && !singleThreadId && socket && catalogPeer === socket &&
      state.catalogStatus === "ready" &&
      (confirmedCatalogIds?.has(id) || catalogSearch?.ids.has(id)),
    );
  }

  function catalogSessionById(term) {
    const id = exactSessionId(term);
    if (!hasCatalogMembership(id)) return null;
    const row = catalogRow(id);
    return row && visibleThread(row) && row.archived !== true ? row : null;
  }

  function openingCatalogPreview() {
    if (!state.loadingThread || state.thread || state.turns.length || state.threadLoadError ||
        state.sessionUnavailable || state.selectedId !== state.mainId || scopedDirect) return null;
    const row = catalogSessionById(state.selectedId);
    if (!row) return null;
    const saved = details.get(row.id);
    if (row.lastMessage && saved?.messageTurn && saved.messageTurn === row.latestTurn?.id && !needsPreview(row)) {
      const text = row.replyExcerptEnd === undefined
        ? row.lastMessage : row.lastMessage.slice(0, row.replyExcerptEnd) + "…";
      return { text, reply: true };
    }
    // A revert starts a new selection while the old catalog row can still be visible.
    if (catalogOpeningVisit === selection && typeof row.preview === "string")
      return { text: ccxBoot.catalogLabel(ccxBoot.promptPreviewLabel(row.preview.trim())) };
    return null;
  }

  async function findSessionById(
    term,
    directory = "",
    current = () => true,
    fresh = false,
    read = request,
    includeExcluded = false,
  ) {
    const id = exactSessionId(term);
    const empty = (status) => ({ status, thread: null });
    if (!id || singleThreadId) return empty("unsupported");
    if (!socket || catalogPeer !== socket || state.catalogStatus !== "ready" || !current()) return empty("retry");
    const known = catalogSessionById(id);
    if (known && (!fresh || !verifyLoadedMembership || !acceptsListIds))
      return {
        status: "done",
        thread: !directory || known.cwd === directory ? known : null,
      };
    const results = await findSessionIdPage([id], current, directory, read, includeExcluded);
    return results.get(id);
  }

  async function findSessionIdPage(ids, current, directory = "", read = request, includeExcluded = false) {
    const empty = (status) => ({ status, thread: null });
    const all = (status) => new Map(ids.map(id => [id, empty(status)]));
    if (!ids.length || ids.length > THREAD_LIST_ID_LIMIT ||
        ids.some(id => !id || exactSessionId(id) !== id)) return all("unsupported");
    const peer = socket, account = catalogAccount;
    const active = () => peer && peer === socket && catalogPeer === peer &&
      account === catalogAccount && state.catalogStatus === "ready" && current();
    if (!active()) return all("retry");
    if (singleThreadId || !verifyLoadedMembership || !acceptsListIds) return all("unsupported");

    const lookups = new Map(ids.map(id => [id, { id, fields: {}, removed: false }]));
    const results = new Map();
    let missing = [...lookups.keys()];
    let status = "done";
    for (const lookup of lookups.values()) idLookups.add(lookup);
    try {
      for (const kinds of [NAMED_SOURCES, SOURCES[0]]) {
        const page = await listIdPage(missing, peer, kinds, directory, read);
        if (!active()) return all("retry");
        if (!page) {
          status = page === false ? "unsupported" : "retry";
          break;
        }
        for (const row of page.data) {
          if (!visibleThread(row) || row.archived === true) {
            results.set(row.id, empty(includeExcluded ? "excluded" : "done"));
          } else if (!savedDirectoryRow(row) || !listedSource(row, kinds) ||
                     typeof row.status?.type !== "string" || !Number.isFinite(row.updatedAt)) {
            results.set(row.id, empty("retry"));
          } else {
            const pinned = row.section === undefined
              ? pinOrder.includes(row.id)
              : Boolean(pinnedSectionId && row.section?.id === pinnedSectionId);
            results.set(row.id, {
              status: "done",
              thread: {
                ...row,
                readState: readReceipt(page.readStates?.[row.id]),
                isPinned: pinned || Boolean(devicePins?.ready && devicePins.ids.has(row.id)),
              },
            });
          }
        }
        missing = missing.filter(id => !results.has(id) && !lookups.get(id).removed);
        if (!missing.length) break;
      }
      for (const [id, lookup] of lookups) {
        const result = lookup.removed ? empty("done") : results.get(id) ?? empty(status);
        if (result.thread) Object.assign(result.thread, lookup.fields);
        results.set(id, result);
      }
      return results;
    } finally {
      for (const lookup of lookups.values()) idLookups.delete(lookup);
    }
  }

  function activeOriginSession(thread) {
    return (
      thread &&
      visibleThread(thread) &&
      thread.archived !== true &&
      thread.threadSource !== "tui_side_chat" &&
      (thread.path == null ||
        (typeof thread.path === "string" &&
          !(
            archivedRoot &&
            thread.path.replaceAll("\\", "/").startsWith(archivedRoot)
          )))
    );
  }

  function attachedChildAgentParent(id) {
    return (
      state.mainId === id &&
      state.selectedId === id &&
      (subscription === id || frozenReceipt) &&
      historyAvailability(id) === "online" &&
      activeOriginSession(state.thread)
    );
  }

  function canFindChildAgents(id) {
    return Boolean(
      !singleThreadId &&
        !filePreviewOnly &&
        state.connection === "connected" &&
        daemonVersionAtLeast(daemonVersion, 168) &&
        id &&
        id === exactSessionId(id) &&
        (attachedChildAgentParent(id) ||
          activeOriginSession(catalogSessionById(id))),
    );
  }

  function beginChildAgents(id) {
    if (!canFindChildAgents(id) || !attachedChildAgentParent(id)) return null;
    const current = sessionVisit(id);
    const rows = new Map(),
      removed = new Set(),
      cursors = new Set();
    const visit = {
      rows,
      removed,
      previewAfter: new WeakMap(),
      revision: 0,
      pendingStatuses: null,
      loading: false,
      started: false,
      cursor: null,
      error: "",
      current: () =>
        childAgentVisit === visit &&
        current() &&
        state.thread?.id === id &&
        !state.sessionUnavailable &&
        activeOriginSession(state.thread),
      async read() {
        if (
          !visit.current() ||
          visit.loading ||
          (visit.started && !visit.cursor && !visit.error)
        )
          return;
        visit.loading = true;
        visit.pendingStatuses = new Map();
        visit.revision++;
        visit.error = "";
        changed();
        try {
          const page = await request("thread/list", {
            parentThreadId: id,
            sourceKinds: ["subAgent"],
            currentAccountOnly: true,
            archived: false,
            modelProviders: [],
            useStateDbOnly: true,
            limit: THREAD_PAGE,
            ...(visit.cursor && { cursor: visit.cursor }),
          });
          if (!visit.current()) return;
          const next = page?.nextCursor;
          if (
            !Array.isArray(page?.data) ||
            page.data.length > THREAD_PAGE ||
            (next != null &&
              (typeof next !== "string" || !next.length || cursors.has(next)))
          )
            throw new Error("Codex returned an invalid child agent page.");
          for (const row of page.data) {
            const spawn = row?.source?.subAgent?.thread_spawn;
            if (
              !row?.id ||
              row.id !== exactSessionId(row.id) ||
              row.id === id ||
              removed.has(row.id) ||
              !activeOriginSession(row) ||
              row.forkedFromId ||
              (row.threadSource != null && row.threadSource !== "subagent") ||
              (spawn != null &&
                (typeof spawn !== "object" || Array.isArray(spawn))) ||
              (!spawn &&
                !(row.source == null && row.threadSource === "subagent")) ||
              (row.parentThreadId != null && row.parentThreadId !== id) ||
              (spawn?.parent_thread_id != null &&
                spawn.parent_thread_id !== id) ||
              (row.parentThreadId !== id && spawn?.parent_thread_id !== id)
            )
              continue;
            const status = visit.pendingStatuses.get(row.id);
            rows.set(row.id, status ? { ...row, status } : row);
          }
          visit.cursor = next ?? null;
          if (next) cursors.add(next);
        } catch (error) {
          if (visit.current())
            visit.error = error.message || "Child agents unavailable.";
        } finally {
          visit.started = true;
          visit.loading = false;
          visit.pendingStatuses = null;
          visit.revision++;
          if (visit.current()) {
            queueChildPreviews();
            loadPreviews();
            changed();
          }
        }
      },
    };
    childAgentVisit = visit;
    return visit;
  }

  function cancelOriginLookup() {
    originLookup?.abort();
    originLookup = null;
    openingOrigin = null;
  }


  function catalogAgentParent(child) {
    if (
      filePreviewOnly || state.loadingThread || state.selectedId !== state.mainId ||
      (state.selectedId && historyAvailability(state.selectedId) !== "online") ||
      !daemonVersionAtLeast(daemonVersion, 168)
    )
      return null;
    const row = catalogSessionById(child);
    if (!row || row.id !== child || !activeOriginSession(row) || row.forkedFromId)
      return null;
    return recordedAgentParent(row);
  }

  function sessionOrigin(kind) {
    const child = state.selectedId;
    const thread = state.thread;
    if (
      singleThreadId ||
      filePreviewOnly ||
      state.mainId !== child ||
      !child ||
      child !== exactSessionId(child) ||
      historyAvailability(child) !== "online" ||
      state.sessionUnavailable ||
      !activeOriginSession(thread)
    )
      return null;
    const scoped = daemonVersionAtLeast(daemonVersion, 168);
    let id;
    if (kind === "source" && scoped && subscription === child) {
      id = thread.forkedFromId;
    } else if (kind === "parent" && (subscription === child || frozenReceipt)) {
      id = recordedAgentParent(thread);
      if (id === unavailableParent) return null;
      if (
        !scoped &&
        (id !== previousAttachedId || !daemonVersion) &&
        !(thread.canAcceptDirectInput === false && id === thread.parentThreadId)
      )
        return null;
    }
    return id && id === exactSessionId(id) && id !== child ? id : null;
  }

  async function findSessionOrigin(kind, expected, current, signal, catalogOnly = false) {
    const empty = (status) => ({ status, thread: null });
    // Older daemons ignore the account filter on ordinary catalog requests.
    if (!daemonVersionAtLeast(daemonVersion, 168))
      return kind === "parent" && current() && sessionOrigin(kind) === expected
        ? { status: "done", thread: { id: expected } }
        : empty("unsupported");
    if (state.catalogStatus === "loading") {
      // A direct session link can finish attaching before its first catalog page arrives.
      try {
        await new Promise((resolve, reject) => {
          signal.throwIfAborted();
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          refresh()
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", abort));
        });
      } catch {
        return empty("retry");
      }
    }
    if (!current() || signal.aborted) return empty("retry");
    if (catalogPeer !== socket || state.catalogStatus !== "ready")
      return empty("retry");
    const read = (method, params) => request(method, params, null, signal);
    const lookup = { id: expected, fields: {}, removed: false };
    const indexed = verifyLoadedMembership && acceptsListIds;
    idLookups.add(lookup);
    async function pageFor(kinds, scope = {}) {
      const byId = scope.includedThreadIds != null;
      let cursor = null;
      const seen = new Set();
      do {
        if (!current() || signal.aborted) return empty("retry");
        const page = await catalogPage(
          kinds,
          byId ? 1 : THREAD_LIST_ID_LIMIT,
          cursor,
          { archived: false, ...scope },
          (method, params) => readScanPage(method, params, signal),
        );
        if (!current()) return empty("retry");
        if (lookup.removed) return empty("done");
        if (
          byId &&
          (page.nextCursor || page.data.some((row) => row?.id !== expected))
        )
          return empty("retry");
        const matches = page.data.filter((row) => row?.id === expected);
        if (matches.length > 1) return empty("retry");
        const row = matches[0];
        if (row) {
          if (!activeOriginSession(row)) return empty("excluded");
          if (
            !savedDirectoryRow(row) ||
            !listedSource(row, kinds) ||
            typeof row.status?.type !== "string" ||
            !Number.isFinite(row.updatedAt)
          )
            return empty("retry");
          return { status: "done", thread: { ...row, ...lookup.fields } };
        }
        cursor = page.nextCursor;
        if (seen.has(cursor)) return empty("retry");
        seen.add(cursor);
      } while (cursor);
      return empty("done");
    }
    try {
      if (indexed) {
        const found = await findSessionById(
          expected,
          "",
          current,
          true,
          read,
          true,
        );
        if (!current()) return empty("retry");
        if (
          lookup.removed ||
          (found.thread && !activeOriginSession(found.thread))
        )
          return empty("done");
        if (found.thread || found.status !== "done") return found;
      } else {
        // Earlier daemons ignore includedThreadIds; inspect only active, account-scoped pages.
        for (const kinds of [NAMED_SOURCES, SOURCES[0]]) {
          const found = await pageFor(kinds);
          if (lookup.removed || found.thread || found.status !== "done")
            return found;
        }
      }
      // The managed-agent check below requires a readable, attached child.
      if (catalogOnly) return empty("done");
      // Managed agents can be absent from the ordinary list, even in exact-ID queries.
      const root = state.thread?.sessionId;
      if (
        kind === "parent" &&
        root &&
        root === exactSessionId(root) &&
        root !== state.selectedId &&
        root !== expected
      ) {
        const related = await pageFor(["subAgent"], {
          ancestorThreadId: root,
          ...(indexed && { includedThreadIds: [expected] }),
        });
        if (lookup.removed || related.thread || related.status !== "done")
          return related;
      }
      // Unloaded managed agents can lack a usable tree root in a saved transcript.
      if (kind === "parent" && !lookup.removed && current()) {
        const result = await read("web/agentParent/available", {
          threadId: state.selectedId,
          parentThreadId: expected,
        });
        if (!current() || typeof result?.available !== "boolean")
          return empty("retry");
        if (!lookup.removed && result.available)
          return { status: "done", thread: { id: expected } };
      }
      return empty("done");
    } catch {
      return empty("retry");
    } finally {
      idLookups.delete(lookup);
    }
  }

  async function openSessionOrigin(kind, id, current = () => true, catalogChild = null) {
    const target = () => catalogChild ? catalogAgentParent(catalogChild) : sessionOrigin(kind);
    if (
      !id || openingOrigin || (catalogChild && kind !== "parent") ||
      id !== target() || !current()
    )
      return false;
    const previous = state.selectedId,
      peer = socket,
      visit = sessionVisit(previous);
    originLookup?.abort();
    const run = (originLookup = new AbortController());
    const valid = () =>
      !run.signal.aborted && visit() && id === target() && current();
    try {
      const signal = AbortSignal.any([
        run.signal,
        AbortSignal.timeout(READ_TIMEOUT_MS),
      ]);
      if (catalogChild) {
        const childRow = await findSessionOrigin("parent", catalogChild, valid, signal, true);
        if (!valid()) return false;
        if (
          !childRow.thread || childRow.thread.forkedFromId ||
          recordedAgentParent(childRow.thread) !== id
        )
          throw new Error("The agent’s parent could not be verified. Refresh the session list.");
      }
      const lookup = (signal) => findSessionOrigin(kind, id, valid, signal, Boolean(catalogChild));
      const { status, thread } = await lookup(signal);
      if (!valid()) return false;
      if (!thread)
        throw new Error(
          status === "done" || status === "excluded"
            ? `The ${kind} session is unavailable in this account.`
            : `Could not verify the ${kind} session. Try opening it again.`,
        );
      if (
        catalogChild && state.mainId === id && state.selectedId === id &&
        activeOriginSession(state.thread) && historyAvailability(id) === "online"
      )
        return true;
      const staged = {
        kind,
        id,
        previous,
        current: valid,
        removed: false,
        opened: false,
        wasAttached: Boolean(previous && subscription === previous),
        async verifyRead() {
          if (!valid()) return false;
          const recheck = AbortSignal.any([
            run.signal,
            AbortSignal.timeout(READ_TIMEOUT_MS),
          ]);
          const match = await lookup(recheck);
          if (!valid()) return false;
          if (!match.thread || staged.removed)
            throw new Error(`The ${kind} session is no longer available.`);
          return true;
        },
      };
      openingOrigin = staged;
      try {
        await attach(id, selection, peer, null, INITIAL_HISTORY, staged);
      } finally {
        // The relay changes its attachment even when the new resume fails or is dismissed.
        if (
          !staged.opened &&
          previous &&
          visit() &&
          (subscription === previous || (!staged.wasAttached && frozenReceipt))
        )
          await restoreOriginChild(previous, peer, visit, staged.wasAttached);
      }
      return staged.opened && state.selectedId === id;
    } finally {
      if (originLookup === run) {
        openingOrigin = null;
        originLookup = null;
      }
    }
  }

  async function restoreOriginChild(child, peer, visit, wasAttached, sideParent = null) {
    const account = catalogAccount;
    function restore(reply, attached) {
      if (!visit()) {
        if (
          attached &&
          peer === socket &&
          account === catalogAccount &&
          state.selectedId !== child
        )
          request("thread/unsubscribe", { threadId: child }).catch(() => {});
        return;
      }
      if (reply?.thread?.id !== child || (sideParent ? reply.thread.attachedToThreadId !== sideParent : !activeOriginSession(reply.thread)))
        throw new Error("The original session is no longer available.");
      state.thread = {
        ...state.thread,
        source: reply.thread.source,
        sessionId: reply.thread.sessionId,
        threadSource: reply.thread.threadSource,
        parentThreadId: reply.thread.parentThreadId,
        forkedFromId: reply.thread.forkedFromId,
        canAcceptDirectInput:
          wasAttached && reply.thread.canAcceptDirectInput === true,
      };
      subscription = attached ? child : null;
      state.mcpProgress = null;
      changed();
    }
    try {
      // The parent attempt replaced the saved child's native selection and writer watch.
      if (!wasAttached && writerRetry)
        return await attach(child, selection, peer, null, HISTORY, null, { refresh: true });
      try {
        await request(
          "thread/resume",
          { threadId: child, excludeTurns: true },
          (reply) => restore(reply, true),
        );
      } catch (error) {
        if (wasAttached || !visit() || !unloadedManagedAgent(error))
          throw error;
        await request(
          "thread/read",
          { threadId: child, includeTurns: false },
          (reply) => restore(reply, false),
        );
      }
    } catch (error) {
      if (visit()) {
        subscription = null;
        stopWriterRetry();
        frozenReceipt = false;
        state.thread = { ...state.thread, canAcceptDirectInput: false };
        changed();
        throw error;
      }
    }
  }

  async function findSessionLink(
    link,
    directory = "",
    current = () => true,
    fresh = false,
  ) {
    const main = exactSessionId(link?.main),
      side = exactSessionId(link?.side);
    const empty = (status) => ({ status, thread: null, side: null });
    if (!main || (link.side != null && (!side || side === main)))
      return empty("unsupported");
    if (!side)
      return {
        ...(await findSessionById(main, directory, current, fresh)),
        side: null,
      };
    const peer = socket,
      account = catalogAccount;
    const valid = () =>
      peer === socket && account === catalogAccount && current();
    const owner = { id: main, fields: {} },
      child = { id: side, fields: {} };
    idLookups.add(owner);
    idLookups.add(child);
    try {
      const parent = await findSessionById(main, directory, valid, fresh);
      if (!valid()) return empty("retry");
      if (owner.removed || child.removed) return empty("done");
      if (!parent.thread) return empty(parent.status);
      if (!verifyLoadedMembership || !acceptsListIds)
        return empty("unsupported");
      const reply = await request("web/catalog/linkedSide", {
        threadId: main,
        sideThreadId: side,
      });
      if (!valid()) return empty("retry");
      if (owner.removed || child.removed || reply?.side === null)
        return empty("done");
      const result = reply?.side;
      if (
        result?.id !== side ||
        result.attachedToThreadId !== main ||
        (result.name !== null && typeof result.name !== "string")
      )
        return empty("retry");
      return {
        status: "done",
        thread: { ...parent.thread, ...owner.fields },
        side: {
          id: side,
          attachedToThreadId: main,
          name: Object.hasOwn(child.fields, "name")
            ? child.fields.name
            : result.name,
        },
      };
    } catch (error) {
      return empty(
        valid() && [-32601, -32602].includes(error.code)
          ? "unsupported"
          : "retry",
      );
    } finally {
      idLookups.delete(child);
      idLookups.delete(owner);
    }
  }

  async function recentDirectoryRows(ids) {
    const peer = socket,
      account = catalogAccount;
    if (
      !peer ||
      singleThreadId ||
      state.connection !== "connected" ||
      !Array.isArray(ids)
    )
      return [];
    const wanted = new Set();
    for (const id of ids) {
      if (typeof id === "string" && uuid.test(id) && id === id.toLowerCase())
        wanted.add(id);
      if (wanted.size === RECENT_DIRECTORY_LIMIT) break;
    }
    if (!wanted.size) return [];
    const matches = new Map();
    function collect(row) {
      const saved = savedDirectoryRow(row);
      if (saved) matches.set(saved.id, saved);
    }
    if (!verifyLoadedMembership || !acceptsListIds) {
      if (catalogPeer !== peer || state.catalogStatus !== "ready") return [];
      for (const row of state.threads)
        if (wanted.has(row.id) && confirmedCatalogIds?.has(row.id))
          collect(row);
    } else {
      let missing = [...wanted];
      for (const sources of [NAMED_SOURCES, SOURCES[0]]) {
        const result = await listIdPage(missing, peer, sources);
        if (!result || peer !== socket || account !== catalogAccount) return [];
        const seen = new Set();
        for (const row of result.data) {
          seen.add(row.id);
          collect(row);
        }
        missing = missing.filter((id) => !seen.has(id));
        if (!missing.length) break;
      }
    }
    return [...wanted]
      .filter((id) => matches.has(id))
      .map((id) => matches.get(id));
  }

  function newFilterPage(ids = []) {
    return {
      ids,
      limit: THREAD_PAGE,
      status: ids.length || (catalogDirectory && !hasFilterIds()) ? "loading" : "done",
      extra: new Set(),
      checked: new Set(),
      until: 0,
      directoryPages: new Map(),
      useCwdOnly: false,
      useIdsOnly: false,
    };
  }

  function hasFilterIds() {
    return (
      catalogCandidateIds !== null || Boolean(catalogColor && catalogColor !== "none")
    );
  }

  function usesFilterPage() {
    if (catalogCandidateIds !== null && !filterPage.ids.length) return true;
    return (
      (catalogDirectory ||
        (hasFilterIds() && verifyLoadedMembership)) &&
      filterPage.status !== "fallback"
    );
  }

  function filteredCatalogIds(preferences) {
    const colors = preferences?.sessionColors ?? {};
    if (!hasFilterIds()) return [];
    const ids =
      catalogCandidateIds === null
        ? Object.keys(colors)
        : [
            ...new Set(
              catalogCandidateIds.filter(
                (id) =>
                  typeof id === "string" &&
                  uuid.test(id) &&
                  id === id.toLowerCase(),
              ),
            ),
          ];
    if (!catalogColor) return ids;
    if (catalogColor === "none" && !preferences) return [];
    return ids.filter((id) => matchesSessionColor(catalogColor, colors[id]));
  }

  function setCatalogFilter(
    color, candidateIds = null, directory = "", creationOrder = null, initialLimit = THREAD_PAGE,
  ) {
    const order = creationOrder === "asc" ? "asc" : creationOrder ? "desc" : null;
    const orderChanged = order !== catalogCreationOrder;
    if (
      !orderChanged &&
      color === catalogColor &&
      candidateIds === catalogCandidateIds &&
      directory === catalogDirectory
    )
      return;
    const previousPages = usesFilterPage();
    stopDecisionCheck(true);
    clearUnreadSearch();
    const newView =
      orderChanged ||
      directory !== catalogDirectory ||
      color !== catalogColor ||
      (candidateIds === null) !== (catalogCandidateIds === null);
    const keepDirectoryPages =
      !orderChanged &&
      directory &&
      directory === catalogDirectory &&
      (!verifyLoadedMembership || filterPage.useCwdOnly);
    if (
      orderChanged ||
      (directory !== catalogDirectory &&
        directory !== catalogSearch?.directory) ||
      (catalogSearch?.kind === "title" &&
        !directory &&
        (color || candidateIds !== null))
    )
      clearCatalogSearch();
    if (orderChanged) {
      catalogCreationOrder = order;
      visible = THREAD_PAGE;
      storedPages = new Map();
      discardInitialCatalogPages(listing);
      listing = null;
      replaceCatalogRows(orderRows([...state.threads]));
    }
    catalogDirectory = directory;
    catalogColor = color;
    catalogCandidateIds = candidateIds;
    updateFilterPage(newView, keepDirectoryPages, previousPages, initialLimit);
  }

  function updateFilterPage(
    newView,
    keepDirectoryPages = false,
    previousPages = usesFilterPage(),
    initialLimit = THREAD_PAGE,
  ) {
    const ids = filteredCatalogIds(state.preferences);
    const prior = filterPage;
    if (
      !newView &&
      ids.length === prior.ids.length &&
      ids.every((id, i) => id === prior.ids[i])
    )
      return;
    if (!decisionCheck?.global) stopDecisionCheck(true);
    clearUnreadSearch();
    filterPage = newFilterPage(ids);
    filterPage.limit = initialLimit;
    if (
      keepDirectoryPages ||
      (!newView &&
        catalogDirectory &&
        (!verifyLoadedMembership || prior.useCwdOnly))
    ) {
      filterPage.limit = prior.limit;
      filterPage.directoryPages = prior.directoryPages;
      filterPage.useCwdOnly = prior.useCwdOnly;
      filterPage.extra = prior.extra;
      filterPage.status = prior.status;
    } else if (!newView && catalogCandidateIds !== null) {
      filterPage.limit = prior.limit;
      filterPage.until = prior.until;
      if (ids.length && prior.status === "fallback")
        filterPage.status = "fallback";
      const eligible = new Set(ids);
      for (const id of prior.extra) {
        if (!eligible.has(id)) continue;
        filterPage.extra.add(id);
        if (prior.checked.has(id)) filterPage.checked.add(id);
      }
    }
    if (prior.extra.size)
      replaceCatalogRows(
        state.threads.filter((row) => {
          if (!prior.extra.has(row.id) || filterPage.extra.has(row.id))
            return true;
          if (!catalogSearch?.ids.has(row.id)) return false;
          catalogSearch.extra.add(row.id);
          return true;
        }),
      );
    if (
      state.connection === "connected" &&
      (newView || catalogColor !== "none" || previousPages || usesFilterPage())
    )
      refresh(true).catch(report);
  }

  async function lookupFilterRows(ids, peer, current) {
    const rows = new Map();
    const directory = catalogDirectory;
    const page = filterPage;
    for (let i = 0; i < ids.length; i += THREAD_LIST_ID_LIMIT) {
      let chunk = ids.slice(i, i + THREAD_LIST_ID_LIMIT);
      for (const source of [NAMED_SOURCES, SOURCES[0]]) {
        if (!chunk.length) break;
        const cwd = !page.useIdsOnly && directory;
        let reply = await listIdPage(chunk, peer, source, cwd);
        if (reply === false && cwd && current()) {
          // Some daemons support the ID index but ignore or reject the directory predicate.
          page.useIdsOnly = true;
          reply = await listIdPage(chunk, peer, source);
        }
        if (!current()) return null;
        if (!reply) return reply;
        const found = new Set();
        for (const row of reply.data) {
          found.add(row.id);
          if (directory && row.cwd !== directory) continue;
          rows.set(row.id, {
            ...row,
            ...(reply.creationTimesMs && {
              [creationPosition]: catalogCreationPosition(row, reply, source, rows.size, "desc"),
            }),
            readState: readReceipt(reply.readStates?.[row.id]),
          });
        }
        chunk = chunk.filter((id) => !found.has(id));
      }
    }
    return rows;
  }

  async function collectFilterRows(batch, candidates, fresh, peer, reuseOlder) {
    const page = batch.filterPage;
    const ids = page.ids.filter((id) => !candidates.has(id));
    const current = () =>
      page === filterPage &&
      peer === socket &&
      batch.account === catalogAccount;
    const idFilter = hasFilterIds();
    if (idFilter && !page.ids.length) {
      page.status = "done";
      return;
    }
    if (
      catalogDirectory &&
      (!idFilter || !verifyLoadedMembership || page.useCwdOnly)
    ) {
      await collectDirectoryRows(batch, candidates, fresh, current, reuseOlder);
      return;
    }
    if (!batch.recentOnly || page.until <= Date.now()) {
      page.checked.clear();
      page.until = Date.now() + CATALOG_PAGE_TTL_MS;
    }
    const needsMatch =
      (catalogCandidateIds !== null || catalogDirectory) &&
      !page.ids.some((id) => {
        const row = candidates.get(id);
        return (
          row &&
          (!catalogDirectory || row.cwd === catalogDirectory) &&
          visibleThread(row) &&
          !batch.archived.has(id)
        );
      });
    const extra = new Set();
    let end = 0;
    do {
      const requested = ids.slice(end, page.limit);
      end += requested.length;
      const missing = requested.filter((id) => !page.checked.has(id));
      // Record the snapshot before awaiting so a concurrent restore can invalidate it.
      for (const id of missing) page.checked.add(id);
      const rows = await lookupFilterRows(missing, peer, current);
      if (!current()) return;
      if (!rows) {
        if (rows === false && catalogDirectory) {
          page.useCwdOnly = true;
          await collectDirectoryRows(
            batch,
            candidates,
            fresh,
            current,
            reuseOlder,
          );
          return;
        }
        if (rows === null) {
          for (const id of page.extra) {
            const row = catalogRow(id, batch.previous);
            if (row && !candidates.has(id) && !batch.archived.has(id))
              candidates.set(id, row);
          }
        }
        page.checked.clear();
        page.status = rows === false ? "fallback" : "retry";
        return;
      }
      const fetched = new Set(missing);
      for (const id of requested) {
        if (!page.checked.has(id)) continue;
        const row = fetched.has(id) ? rows.get(id) : catalogRow(id, batch.previous);
        if (!row || !visibleThread(row) || batch.archived.has(id)) continue;
        candidates.set(id, row);
        if (fetched.has(id)) fresh.add(id);
        extra.add(id);
      }
      if (!needsMatch || extra.size || end === ids.length) break;
      // This tab can keep draft IDs after their sessions have been archived.
      page.limit = Math.max(page.limit, end + THREAD_PAGE);
    } while (end < ids.length);
    page.extra = extra;
    page.status = end < ids.length ? "more" : "done";
  }

  async function directorySource(page, sourceKinds, current, reuseOlder) {
    const cached = page.directoryPages.get(sourceKinds);
    const valid = page.query
      ? Boolean(cached)
      : reuseOlder && cached?.until > Date.now();
    const extend = valid && page.limit > cached.limit;
    const fresh = new Set();
    const rows = new Map(extend ? cached.rows : []);
    let cursor = extend ? cached.cursor : null;
    if (extend && !cursor) return { ...cached, limit: page.limit, fresh };
    const seen = extend ? new Set(cached.seen) : new Set();
    let head = extend ? cached.head : null;
    const directory = catalogDirectory;
    const sort = catalogListOrder();
    do {
      let result;
      const limit = Math.min(THREAD_PAGE, page.limit - rows.size);
      try {
        result = await catalogPage(sourceKinds, limit, cursor, {
          ...sort,
          ...(directory && { cwd: directory }),
          archived: false,
          ...(page.query && { searchTerm: page.query }),
        });
      } catch (error) {
        if (error.code === -32602 && (!cursor || page.query)) return false;
        throw error;
      }
      if (!current()) return false;
      if (
        !Array.isArray(result?.data) ||
        result.data.length > limit ||
        (result.nextCursor !== null &&
          (typeof result.nextCursor !== "string" || !result.nextCursor))
      )
        throw new Error("Invalid directory session page.");
      if (directory && result.data.some((row) => row?.cwd !== directory))
        return false;
      const visible = result.data.filter(
        (row) => visibleThread(row) && row.archived !== true,
      );
      if (page.query) {
        for (const row of visible) {
          if (
            !savedDirectoryRow(row) ||
            typeof row.status?.type !== "string" ||
            !Number.isFinite(row.updatedAt)
          )
            throw new Error("Invalid directory search result.");
          if (!listedSource(row, sourceKinds)) return false;
        }
        // The stored title can match even when both public display fields differ.
        if (
          !page.verified.has(sourceKinds) &&
          visible.some(row => !matchesSavedTitle(row.name, row.preview, page.query))
        ) {
          const supported = await confirmsTitleFilter(sourceKinds, { ...sort, ...(directory && { cwd: directory }) });
          if (!current() || !supported) return false;
          page.verified.add(sourceKinds);
        }
      }
      for (const row of visible) {
        rows.set(row.id, {
          ...row,
          ...(sort.sortKey === "created_at" && {
            [creationPosition]: catalogCreationPosition(row, result, sourceKinds, rows.size, sort.sortDirection),
          }),
          readState: readReceipt(result.readStates?.[row.id]),
        });
        fresh.add(row.id);
      }
      if (!head) {
        head = { ids: [...rows.keys()], next: result.nextCursor };
        if (
          valid &&
          cached.limit === page.limit &&
          head.next &&
          head.next === cached.head.next &&
          head.ids.length === cached.head.ids.length &&
          head.ids.every((id, i) => id === cached.head.ids[i])
        ) {
          return { ...cached, fresh, rows: new Map([...cached.rows, ...rows]) };
        }
      }
      cursor = result.nextCursor;
      if (cursor && seen.has(cursor))
        throw new Error("Repeated directory session cursor.");
      if (cursor) seen.add(cursor);
    } while (!page.query && cursor && rows.size < page.limit);
    return {
      rows,
      cursor,
      seen,
      head,
      fresh,
      limit: page.limit,
      until: extend ? cached.until : Date.now() + CATALOG_PAGE_TTL_MS,
    };
  }

  function narrowCatalogSearch(directory, query) {
    const search = catalogSearch;
    if (!search || search.query !== query || !search.ids.size) return;
    const ids = new Set(
      state.threads
        .filter((row) => row.cwd === directory && search.ids.has(row.id))
        .map((row) => row.id),
    );
    if (!ids.size) return;
    replaceCatalogRows(
      state.threads.filter(
        (row) => !search.extra.has(row.id) || ids.has(row.id),
      ),
    );
    catalogSearch = {
      ...search,
      directory,
      ids,
      extra: new Set([...search.extra].filter((id) => ids.has(id))),
    };
    if (search.kind === "title") {
      // Known hits survive narrowing. A directory search starts its own cursors.
      Object.assign(catalogSearch, {
        status: search.status === "done" ? "done" : "more",
        limit: 0,
        directoryPages: new Map(),
        verified: new Set(),
        patches: null,
      });
    }
  }

  function clearCatalogSearch(notify = true) {
    if (!catalogSearch) return;
    const { extra } = catalogSearch;
    catalogSearch = null;
    if (extra.size)
      replaceCatalogRows(state.threads.filter((row) => !extra.has(row.id)));
    if (notify) changed();
  }

  function replaceCatalogRows(rows, previous = state.threads) {
    if (
      rows.length !== state.threads.length ||
      rows.some((row) => {
        const old = catalogRow(row.id, previous);
        return (
          !old ||
          questionTitlesChanged(
            old.pendingQuestionTitles,
            row.pendingQuestionTitles,
          ) ||
          old.pendingQuestionStartedAtMs !== row.pendingQuestionStartedAtMs ||
          old.model !== row.model ||
          old.modelProvider !== row.modelProvider ||
          (old.gitInfo && old.gitInfo.branch) !==
            (row.gitInfo && row.gitInfo.branch) ||
          old.projectId !== row.projectId ||
          recency(old) !== recency(row) ||
          sessionTime(old.createdAt) !== sessionTime(row.createdAt)
        );
      })
    )
      state.catalogMetadataRevision++;
    state.threads = rows;
  }

  function mergeCatalogSearchRows(rows, hits, pinnedIds) {
    if (catalogSearch) {
      const { ids, extra } = catalogSearch;
      extra.clear();
      for (const row of hits) {
        if (ids.has(row.id) && !rows.has(row.id)) {
          extra.add(row.id);
          rows.set(row.id, pinnedIds && row.isPinned !== pinnedIds.has(row.id)
            ? { ...row, isPinned: pinnedIds.has(row.id) } : row);
        }
      }
    }
    return orderRows([...rows.values()]);
  }

  function searchCatalogById(term) {
    return searchCatalogTarget(term, { main: term }, "id");
  }

  function searchCatalogLink(term, link, fresh = false) {
    return searchCatalogTarget(term, link, "link", fresh);
  }

  async function searchCatalogTarget(term, link, kind, fresh = false) {
    const id = exactSessionId(link?.main),
      sideId = exactSessionId(link?.side);
    if (
      typeof term !== "string" ||
      !term.trim() ||
      !id ||
      (link.side != null && (!sideId || sideId === id)) ||
      singleThreadId
    )
      return;
    const query = term.trim();
    if (
      catalogSearch?.kind !== kind ||
      catalogSearch.query !== query ||
      catalogSearch.main !== id ||
      catalogSearch.sideId !== sideId
    ) {
      clearCatalogSearch(false);
      catalogSearch = {
        kind,
        query,
        main: id,
        sideId,
        ids: new Set(),
        extra: new Set(),
      };
    }
    const search = catalogSearch;
    if (
      search.status === "loading" ||
      (!fresh && ["done", "unsupported"].includes(search.status))
    )
      return;
    search.status = "loading";
    changed();
    const current = () =>
      catalogSearch === search && search.status === "loading";
    const result =
      kind === "link"
        ? await findSessionLink(link, catalogDirectory, current, fresh)
        : await findSessionById(id, catalogDirectory, current);
    if (!current()) return;
    const { status, thread } = result;
    if (thread || search.extra.size) {
      const rows = new Map(state.threads.map((row) => [row.id, row]));
      for (const extra of search.extra) rows.delete(extra);
      search.ids.clear();
      if (thread) {
        search.ids.add(id);
        if (rows.has(id) && !confirmedCatalogIds?.has(id))
          rows.set(id, { ...rows.get(id), ...thread });
      }
      replaceCatalogRows(mergeCatalogSearchRows(rows, thread ? [thread] : []));
    } else search.ids.clear();
    if (kind === "link") search.side = result.side;
    search.status = status;
    changed();
    return result;
  }

  async function searchCatalogTitles(term) {
    const query = typeof term === "string" ? term.trim() : "";
    const peer = socket;
    if (
      !query ||
      singleThreadId ||
      (!catalogDirectory && (catalogColor || catalogCandidateIds !== null)) ||
      !peer ||
      catalogPeer !== peer ||
      state.connection !== "connected" ||
      state.catalogStatus !== "ready"
    )
      return;
    if (catalogSearch?.kind !== "title" || catalogSearch.query !== query) {
      clearCatalogSearch(false);
      catalogSearch = {
        kind: "title",
        query,
        limit: THREAD_PAGE,
        directoryPages: new Map(),
        verified: new Set(),
        ids: new Set(),
        extra: new Set(),
        removed: new Map(),
      };
    }
    const page = catalogSearch;
    if (["loading", "done", "unsupported"].includes(page.status)) return;
    if (page.status === "more") page.limit += THREAD_PAGE;
    page.status = "loading";
    const patches = new Map();
    page.patches = patches;
    changed();
    const current = () =>
      socket === peer && page === catalogSearch && page.patches === patches;
    try {
      const sources = await Promise.all(
        SOURCES.map((s) => directorySource(page, s, current, true)),
      );
      if (!current()) return;
      if (sources.some((source) => !source)) {
        page.status = "unsupported";
      } else {
        const found = new Map();
        for (const [index, source] of sources.entries()) {
          page.directoryPages.set(SOURCES[index], source);
          for (let [id, row] of source.rows) {
            // A fresh match under the new name also confirms a matching stored title.
            if (
              source.fresh.has(id) &&
              page.removed.get(id)?.name === (row.name ?? null)
            )
              page.removed.delete(id);
            if (patches.has(id)) {
              row = patchTitleResult(page, row, patches.get(id));
              source.rows.set(id, row);
            }
            if (!page.removed.has(id)) found.set(id, row);
          }
        }
        const hits = [...found.values()].sort(byCatalogOrder).slice(0, page.limit);
        const rows = new Map(state.threads.map((row) => [row.id, row]));
        for (const id of page.extra) rows.delete(id);
        const more = found.size > page.limit || sources.some((s) => s.cursor);
        const retained =
          page.directory && more
            ? state.threads.filter(
                (row) => page.ids.has(row.id) && row.cwd === page.directory,
              )
            : [];
        page.ids = new Set([...retained, ...hits].map((row) => row.id));
        replaceCatalogRows(
          mergeCatalogSearchRows(rows, [
            ...retained,
            ...hits.map((row) => catalogRow(row.id) ?? row),
          ]),
        );
        page.status = more ? "more" : "done";
      }
    } catch (error) {
      if (!current()) return;
      page.status = [-32601, -32602].includes(error.code)
        ? "unsupported"
        : "retry";
    }
    page.patches = null;
    changed();
  }

  function removeCatalogSearchHit(id) {
    confirmedCatalogIds?.delete(id);
    for (const lookup of idLookups) if (lookup.id === id) lookup.removed = true;
    if (!catalogSearch) return;
    if (id && (catalogSearch.main === id || catalogSearch.sideId === id)) {
      catalogSearch.status = "done";
      catalogSearch.side = null;
      catalogSearch.ids.clear();
      if (catalogSearch.extra.size) {
        replaceCatalogRows(
          state.threads.filter((row) => !catalogSearch.extra.has(row.id)),
        );
        catalogSearch.extra.clear();
      }
    }
    catalogSearch.removed?.set(id, null);
    catalogSearch.ids.delete(id);
  }

  function patchTitleResult(search, row, fields) {
    if (
      Object.hasOwn(fields, "name") &&
      search.removed.get(row.id) !== null &&
      row.name?.includes(search.query) &&
      !matchesSavedTitle(fields.name, row.preview, search.query)
    ) {
      search.removed.set(row.id, { name: fields.name ?? null });
      if (search.ids.delete(row.id)) state.catalogMetadataRevision++;
    }
    return { ...row, ...fields };
  }

  async function collectDirectoryRows(
    batch,
    candidates,
    fresh,
    current,
    reuseOlder,
  ) {
    const page = batch.filterPage;
    let sources;
    try {
      sources = await Promise.all(
        SOURCES.map((s) => directorySource(page, s, current, reuseOlder)),
      );
    } catch {
      if (!current()) return;
      page.directoryPages.clear();
      page.status = "retry";
      for (const id of page.extra) {
        const row = catalogRow(id, batch.previous);
        if (row && !candidates.has(id) && !batch.archived.has(id))
          candidates.set(id, row);
      }
      return;
    }
    if (!current()) return;
    if (sources.some((s) => !s)) {
      page.status = "fallback";
      return;
    }
    const found = new Map();
    const fetched = new Set();
    for (const [i, source] of sources.entries()) {
      page.directoryPages.set(SOURCES[i], source);
      for (const row of source.rows.values()) {
        if (batch.archived.has(row.id)) continue;
        if (source.fresh.has(row.id)) {
          found.set(row.id, row);
          fetched.add(row.id);
        } else if (!found.has(row.id)) {
          found.set(row.id, catalogRow(row.id, batch.previous) ?? row);
        }
      }
    }
    page.extra = new Set();
    for (const row of [...found.values()]
      .sort(byCatalogOrder)
      .slice(0, page.limit)) {
      if (candidates.has(row.id)) continue;
      page.extra.add(row.id);
      candidates.set(row.id, row);
      if (fetched.has(row.id) || !catalogRow(row.id, batch.previous)) fresh.add(row.id);
    }
    page.status =
      found.size > page.limit || sources.some((s) => s.cursor)
        ? "more"
        : "done";
  }

  async function loadedIds() {
    const ids = [];
    let cursor = null;
    do {
      const page = await request(
        "thread/loaded/list",
        cursor ? { cursor } : {},
      );
      ids.push(...page.data);
      if (cursor && page.nextCursor === cursor)
        throw new Error("Codex returned a repeated loaded-session cursor.");
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  }

  function discardInitialCatalogPages(batch) {
    const page = batch?.initialRows;
    if (!page || state.catalogStatus !== "loading") return false;
    // A session created in this tab can arrive before the initial catalog finishes.
    const retained = state.threads === page
      ? batch.previous
      : state.threads.filter(row => batch.created.has(row.id) || !catalogRow(row.id, page));
    replaceCatalogRows(retained);
    return true;
  }

  function refreshWakes(peer, account) {
    if (wakeRead?.peer === peer && wakeRead.account === account) return;
    const read = wakeRead = { peer, account };
    request("web/scheduledWakes", {}).catch(() => ({ wakes: {} })).then(result => {
      if (read !== wakeRead) return;
      wakeRead = null;
      const wakes = result?.wakes ?? {};
      if (socket === peer && catalogAccount === account && !sameCatalogData(state.wakes, wakes)) {
        state.wakes = wakes;
        state.catalogMetadataRevision++;
        changed();
      }
    });
  }

  function refresh(recentOnly = false) {
    if (recentOnly) previewAfterSelection = undefined;
    if (filePreviewOnly || singleThreadId || state.connection !== "connected")
      return Promise.resolve();
    if (state.catalogStatus === "error" && !recentOnly) {
      state.catalogStatus = "loading";
      changed();
    }
    if (
      sessionBatch?.deferRefresh &&
      sessionBatch.peer === socket &&
      sessionBatch.account === catalogAccount
    ) {
      sessionBatch.refreshRequested = true;
      return Promise.resolve();
    }
    if (listing) return listing.promise;
    if (!recentOnly) {
      backgroundPreviews = false;
      if (catalogAgents) catalogAgents.expires = 0;
    }
    const reuseOlder = recentOnly && !historyChanged;
    historyChanged = false;
    const batch = {
      filterPage,
      recentOnly,
      patches: bootCatalog?.patches ?? new Map(),
      created: new Map(),
      archived: new Set(),
      previous: state.threads,
      account: catalogAccount,
      pinRevision,
    };
    const peer = socket;
    listing = batch;
    refreshWakes(peer, batch.account);
    const currentListing = () => listing === batch && socket === peer && batch.account === catalogAccount;
    // Show confirmed roots as either first page arrives, until the complete batch takes over.
    let firstPins = [], firstRecent = [], completePins = false;
    function showFirstPage(source, pinned, complete = true) {
      if (!currentListing() || state.catalogStatus !== "loading" || batch.previous.length ||
          batch.filterPage !== filterPage || batch.pinRevision !== pinRevision ||
          state.threads !== (batch.initialRows ?? batch.previous)) return;
      const page = new Map();
      for (const row of source) {
        if (!batch.archived.has(row.id) && activeOriginSession(row) && !row.parentThreadId && !row.source?.subAgent)
          page.set(row.id, { ...row, isPinned: pinned || threadIsPinned(row), ...batch.patches.get(row.id) });
      }
      if (!page.size) return;
      if (pinned) {
        firstPins = [...page.values()];
        completePins = complete;
      } else firstRecent = [...page.values()].sort(byCatalogOrder).slice(0, visible);
      const pins = new Set(firstPins.map(row => row.id));
      const rows = [...firstPins, ...firstRecent.filter(row => !pins.has(row.id) && (completePins || !row.isPinned))];
      if (!rows.length) return;
      batch.initialRows = rows;
      replaceCatalogRows(batch.initialRows);
      changed();
      onInitialCatalogPages?.(batch.initialRows);
    }
    const onPrefix = state.catalogStatus === "loading" && !batch.previous.length ? showFirstPage : undefined;
    batch.promise = Promise.all([
      listCatalog(visible, reuseOlder, onPrefix).then(pages => {
        if (state.catalogStatus === "loading" && !batch.previous.length)
          showFirstPage(pages.flatMap(page => page.rows), false);
        return pages;
      }),
      loadedIds(),
      listPins(onPrefix).then(rows => {
        if (rows?.length) showFirstPage(rows, true);
        return rows;
      }),
    ])
      .then(async ([pages, loaded, sharedRows]) => {
        if (!currentListing()) return;
        const stored = new Map(
          pages.flatMap((page) => page.rows.map((row) => [row.id, row])),
        );
        const candidates = new Map(
          [...stored.values()]
            .sort(byCatalogOrder)
            .slice(0, visible)
            .map((row) => [row.id, row]),
        );
        const shared = new Set(sharedRows?.map(row => row.id));
        const fresh = new Set([...shared, ...pages.flatMap(page => [...page.fresh])]);
        const deviceIds = devicePins?.ids;
        const localRows = deviceIds?.size
          ? await devicePinRows(deviceIds, stored, shared, fresh, peer, currentListing) : [];
        if (!currentListing()) return;
        const pinnedRows = [...(sharedRows ?? []), ...localRows];
        const pinnedIds = new Set(pinnedRows.map((row) => row.id));
        for (const row of pinnedRows) candidates.set(row.id, row);
        for (const id of loaded)
          if (stored.has(id) && fresh.has(id))
            candidates.set(id, stored.get(id));
        const missing = loaded.filter((id) => !fresh.has(id));
        const attachedUntil = new Map();
        if (recentOnly && attachedReadUntil.size) {
          const now = Date.now();
          for (const id of missing) {
            const until = attachedReadUntil.get(id);
            if (now < until && until <= now + CATALOG_PAGE_TTL_MS) attachedUntil.set(id, until);
          }
        }
        attachedReadUntil = attachedUntil;
        const ownerChanged = batch.account > 0;
        const listed = new Set(stored.keys());
        const sideParents = new Map();
        if (tryCombinedCatalog || ownerChanged || missing.length > METADATA_READ_CONCURRENCY) {
          let offset = 0;
          const readRemaining = async () => {
            while (currentListing() && acceptsListIds && offset < missing.length) {
              const ids = missing.slice(offset, offset + THREAD_LIST_ID_LIMIT);
              offset += ids.length;
              const kinds = tryCombinedCatalog ? CATALOG_SOURCES : NAMED_SOURCES;
              const rows = await listLoadedMetadata(ids, peer, listed, sideParents, kinds);
              if (!currentListing()) return;
              // The legacy named source filter omits custom interactive sessions.
              if (ownerChanged && !tryCombinedCatalog && acceptsListIds) {
                const unmatched = ids.filter((id) => !listed.has(id));
                if (unmatched.length)
                  rows.push(...await listLoadedMetadata(unmatched, peer, listed, sideParents, SOURCES[0]));
              }
              for (const row of rows) {
                candidates.set(row.id, row);
                fresh.add(row.id);
              }
            }
          };
          const batches = Math.ceil(missing.length / THREAD_LIST_ID_LIMIT);
          const workers = Math.min(batches, METADATA_READ_CONCURRENCY);
          await Promise.all(Array.from({ length: workers }, readRemaining));
          if (!currentListing()) return;
        }
        // A first connection can also inherit loaded sessions from a different owner.
        const excluded = new Set();
        if (!ownerChanged && verifyLoadedMembership) {
          const unknown = missing.filter((id) => !listed.has(id) && !fresh.has(id) && !attachedUntil.has(id));
          for (
            let offset = 0;
            offset < unknown.length;
            offset += THREAD_LIST_ID_LIMIT
          ) {
            if (!currentListing()) return;
            const ids = unknown.slice(offset, offset + THREAD_LIST_ID_LIMIT);
            const reply = await request("web/catalog/loadedMembership", {
              threadIds: ids,
            }).catch(() => null);
            if (Array.isArray(reply?.excludedThreadIds))
              for (const id of reply.excludedThreadIds) excluded.add(id);
          }
        }
        const unresolved = missing.filter(
          (id) =>
            !fresh.has(id) &&
            !excluded.has(id) &&
            (!attachedUntil.has(id) || listed.has(id)) &&
            (!ownerChanged || listed.has(id)),
        );
        for (
          let offset = 0;
          offset < unresolved.length;
          offset += METADATA_READ_CONCURRENCY
        ) {
          if (!currentListing()) return;
          const ids = unresolved.slice(offset, offset + METADATA_READ_CONCURRENCY);
          const reads = await Promise.allSettled(ids.map(readThread));
          for (const [i, read] of reads.entries())
            if (read.status === "fulfilled") {
              const { thread, readState } = read.value;
              const parent = thread.attachedToThreadId;
              if (thread.id === ids[i] && parent && parent === exactSessionId(parent) &&
                  parent !== thread.id && !thread.ephemeral)
                attachedUntil.set(thread.id, Date.now() + CATALOG_PAGE_TTL_MS);
              else attachedUntil.delete(ids[i]);
              candidates.set(thread.id, {
                ...thread,
                readState: readReceipt(readState),
              });
              fresh.add(thread.id);
            }
        }
        if (
          socket !== peer ||
          batch.account !== catalogAccount ||
          batch.filterPage !== filterPage
        )
          return;
        if (usesFilterPage()) {
          await collectFilterRows(batch, candidates, fresh, peer, reuseOlder);
          if (
            socket !== peer ||
            batch.account !== catalogAccount ||
            batch.filterPage !== filterPage
          )
            return;
        }
        if (decisionRows.size || unreadRows.size) {
          for (const id of unreadOnlyRows)
            if (candidates.has(id)) unreadOnlyRows.delete(id);
          const current = () =>
            socket === peer &&
            batch.account === catalogAccount &&
            batch.filterPage === filterPage;
          await refreshDiscoveredRows(
            candidates,
            listed,
            fresh,
            batch.patches,
            peer,
            current,
          );
          if (!current()) return;
        }
        if (catalogCandidateIds === null && draftThreadIds && verifyLoadedMembership && acceptsListIds) {
          const checkedAllPages = stored.size <= visible && pages.every((page) => !page.more);
          const draftsInTab = await draftThreadIds(checkedAllPages);
          if (!currentListing() || batch.filterPage !== filterPage) return;
          const missingDrafts = draftsInTab.filter((id) => !candidates.has(id));
          if (missingDrafts.length) {
            const drafts = await lookupFilterRows(missingDrafts, peer, currentListing);
            if (!currentListing() || batch.filterPage !== filterPage) return;
            for (const [id, row] of drafts || []) {
              // Older conversations with previews follow ordinary list pagination.
              if (row.preview !== "" || row.ephemeral || !visibleThread(row)) continue;
              candidates.set(id, row);
              fresh.add(id);
              listed.add(id);
            }
          }
        }
        await includeCatalogFamilies(candidates, stored, listed, fresh, sideParents, peer, currentListing);
        if (!currentListing() || batch.filterPage !== filterPage) return;
        if (deviceIds !== devicePins?.ids && (deviceIds?.size || devicePins?.ids.size)) return;
        const rows = new Map();
        unreadReceiptsUnavailable = pages.some((page) => page.missingReceipts);
        for (const row of batch.created.values()) candidates.set(row.id, row);
        for (const [id, patch] of batch.patches) {
          if (patch.isPinned === false) pinnedIds.delete(id);
          if (patch.isPinned === true) pinnedIds.add(id);
        }
        const previousSharedPins = sharedPinIds;
        if (batch.pinRevision === pinRevision) {
          pinOrder = [...pinnedIds];
          sharedPinIds = sharedRows ? shared : null;
        }
        for (const row of candidates.values()) {
          if (visibleThread(row) && !batch.archived.has(row.id)) {
            const cached = details.get(row.id);
            const previous = catalogRow(row.id, batch.previous);
            const entry = {
              ...row,
              ...(!fresh.has(row.id) &&
                previous && {
                  model: previous.model,
                  modelProvider: previous.modelProvider,
                }),
              readState: fresh.has(row.id)
                ? row.readState
                : previous?.readState,
              isPinned: pinnedIds.has(row.id),
              ...cached?.snippet,
              ...batch.patches.get(row.id),
            };
            entry.status = carryStatusOrder(entry.status, previous?.status);
            const turnPatched = Object.hasOwn(batch.patches.get(row.id) ?? {}, "latestTurn");
            const mayShowPriorFailure =
              previous &&
              entry.status.type === "systemError" &&
              canAcceptCatalogInput(previous) === canAcceptCatalogInput(entry) &&
              !turnPatched;
            entry.lastConfirmedFailure =
              mayShowPriorFailure && !entry.latestTurn ? previous.lastConfirmedFailure : null;
            if (
              cached?.version !== version(entry) ||
              cached?.retryAfter === 0
            ) {
              const priorFailure = previous?.latestTurn;
              const sameFailureHistory =
                priorFailure?.status === "failed" &&
                previous.updatedAt === entry.updatedAt &&
                recency(previous) === recency(entry) &&
                canAcceptCatalogInput(previous) === canAcceptCatalogInput(entry);
              const observedFailure =
                sameFailureHistory &&
                priorFailure.liveFailure &&
                ["idle", "notLoaded", "systemError"].includes(entry.status.type);
              const sameFailedTurn =
                sameFailureHistory &&
                entry.status.type === "systemError" &&
                (previous.status.type === "systemError" ||
                  batch.patches.get(row.id)?.status?.type === "systemError") &&
                cached?.snippet.latestTurn?.status === "failed" &&
                priorFailure.id === cached.snippet.latestTurn.id;
              if (!turnPatched) {
                if (
                  observedFailure &&
                  (!entry.latestTurn || entry.latestTurn === priorFailure)
                )
                  entry.latestTurn = priorFailure;
                else if (!sameFailedTurn) {
                  const lastFailure = priorFailure?.liveFailure
                    ? priorFailure
                    : previous?.lastConfirmedFailure;
                  if (mayShowPriorFailure && lastFailure?.errorMessage)
                    entry.lastConfirmedFailure = lastFailure;
                  delete entry.latestTurn;
                }
              }
              if (
                !Object.hasOwn(
                  batch.patches.get(row.id) ?? {},
                  "currentOperation",
                )
              )
                delete entry.currentOperation;
              delete entry.hasPendingAsyncQuestion;
              delete entry.pendingQuestionTitles;
              delete entry.pendingQuestionStartedAtMs;
            }
            const live = liveCatalogTurns.get(row.id);
            if (live && entry.status.type === "active" && (!entry.latestTurn || entry.latestTurn.id === live.turn.id)) {
              entry.latestTurn ??= live.turn;
              if (entry.latestTurn.status === "inProgress")
                entry.currentOperation = currentCatalogTool(live, entry.currentOperation);
            }
            rows.set(row.id, entry);
          }
        }
        // Loaded-session reads alone cannot establish current account membership.
        for (const row of pinnedRows) listed.add(row.id);
        for (const id of filterPage.extra) listed.add(id);
        for (const page of filterPage.directoryPages.values())
          for (const id of page.rows.keys()) listed.add(id);
        for (const id of batch.archived) listed.delete(id);
        const previousMembership = confirmedCatalogIds;
        confirmedCatalogIds = listed;
        catalogPeer = peer;
        state.catalogStatus = "ready";
        const now = Date.now();
        if (now >= projectNameRetryAt) {
          projectNameRetryAt = Infinity;
          state.catalogMetadataRevision++;
        }
        const ordered = mergeCatalogSearchRows(rows, state.threads, pinnedIds);
        const unchanged = recentOnly && sameCatalogIds(previousMembership, listed) &&
          sameCatalogIds(previousSharedPins, sharedPinIds) && sameCatalogData(state.threads, ordered);
        if (!unchanged) replaceCatalogRows(ordered, batch.previous);
        const parent = rows.get(state.mainId);
        if (state.mainThread && parent && state.selectedId !== state.mainId)
          state.mainThread = { ...state.mainThread, ...parent };
        const selected = rows.get(state.selectedId);
        if (
          state.thread &&
          selected &&
          state.thread.isPinned !== selected.isPinned
        )
          state.thread = { ...state.thread, isPinned: selected.isPinned };
        state.hasMoreThreads =
          stored.size > visible || pages.some((page) => page.more);
        for (const id of unreadOnlyRows)
          if (!unreadRows.has(id)) unreadOnlyRows.delete(id);
        for (const id of unreadPages.keys())
          if (!unreadRows.has(id)) unreadPages.delete(id);
        details = new Map([...details].filter(([id]) => rows.has(id)));
        for (const id of liveCatalogTurns.keys())
          if (rows.get(id)?.status.type !== "active") liveCatalogTurns.delete(id);
        previewChildren.clear();
        visiblePreviewFamily = undefined;
        for (const row of state.threads) {
          const parent = spawnedSessionParent(row);
          if (!parent) continue;
          if (!previewChildren.has(parent)) previewChildren.set(parent, []);
          previewChildren.get(parent).push(row.id);
        }
        previewQueue.clear();
        for (const row of state.threads)
          if (needsPreview(row)) previewQueue.set(row.id, row);
        queueChildPreviews();
        loadDevicePinScope(recentOnly);
        onCatalogRefresh?.();
        changed();
        loadPreviews();
        loadedSideParents = new Set();
        for (const [child, row] of sideParents) {
          const parent = row.attachedToThreadId, known = recentSideById.get(child);
          loadedSideParents.add(parent);
          if (!(row.status.type === "active" ? known?.active : known?.idle) && !recentSideRequest?.ids.has(parent))
            recentSideChecks.delete(parent);
        }
        refreshRecentSides();
        void discoverCatalogAgents(peer);
      })
      .catch((error) => {
        if (!currentListing()) return;
        discardInitialCatalogPages(batch);
        state.catalogStatus = "error";
        changed();
        throw error;
      })
      .finally(() => {
        if (listing === batch) {
          listing = null;
          if (
            (batch.pinRevision !== pinRevision ||
              batch.filterPage !== filterPage) &&
            socket === peer
          ) {
            if (discardInitialCatalogPages(batch)) changed();
            return refresh(true);
          }
        }
      });
    bootCatalog = null;
    return batch.promise;
  }

  async function loadMoreThreads(count = THREAD_PAGE) {
    if (singleThreadId) return;
    visible += count;
    await listing?.promise;
    await refresh();
  }

  async function loadMoreCatalogThreads(remaining = THREAD_PAGE) {
    // Restore a deeper bookmark one native page at a time.
    const count = Math.min(remaining, CATALOG_READ_PAGE);
    if (!usesFilterPage()) return loadMoreThreads(count);
    if (filterPage.status !== "more") return;
    filterPage.limit += count;
    await listing?.promise;
    await refresh(true);
  }

  function stopDecisionCheck(reset = false) {
    const check = decisionCheck;
    if (!check) return;
    if (reset) decisionCheck = undefined;
    else if (check.status === "checking") check.status = "stopped";
    else return;
    check.run?.abort();
    changed();
  }
  async function refreshDiscoveredRows(
    candidates,
    listed,
    fresh,
    patches,
    peer,
    current,
  ) {
    const cached = new Map([...unreadRows, ...decisionRows]);
    for (const id of unreadRows.keys()) {
      const ordinary = candidates.get(id);
      const receipt =
        ordinary?.readState &&
        (patches.get(id)?.readState ?? ordinary.readState);
      if (ordinary && fresh.has(id) && !receipt?.firstUnread)
        unreadRows.delete(id);
    }
    // Older daemons ignore includedThreadIds. Recheck only each hit’s originating catalog page.
    if (unreadPages.size && unreadRows.size) {
      const sources = new Set(
        [...unreadRows.keys()]
          .filter((id) => !candidates.has(id))
          .map((id) => unreadPages.get(id))
          .filter(Boolean),
      );
      for (const scope of sources) {
        const result = await catalogPage(
          scope.source,
          THREAD_PAGE,
          scope.cursor,
          {
            archived: false,
            ...(scope.directory && { cwd: scope.directory }),
          },
          (method, params) =>
            request(
              method,
              params,
              null,
              AbortSignal.timeout(READ_TIMEOUT_MS),
            ),
        ).catch(() => null);
        if (!current()) return;
        const valid =
          Array.isArray(result?.data) &&
          result.data.length <= THREAD_PAGE &&
          (result.nextCursor === null ||
            (typeof result.nextCursor === "string" &&
              result.nextCursor &&
              result.data.length)) &&
          new Set(result.data.map((row) => row?.id)).size ===
            result.data.length;
        const rows = new Map(
          (valid ? result.data : []).map((row) => [row?.id, row]),
        );
        for (const [id, page] of unreadPages) {
          if (page !== scope || candidates.has(id) || !unreadRows.has(id))
            continue;
          const row = rows.get(id),
            verified = readReceipt(result?.readStates?.[id]);
          const receipt = verified && (patches.get(id)?.readState ?? verified);
          if (
            row &&
            savedDirectoryRow(row) &&
            typeof row.status?.type === "string" &&
            Number.isFinite(row.updatedAt) &&
            listedSource(row, scope.source) &&
            (!scope.directory || row.cwd === scope.directory) &&
            receipt?.firstUnread
          ) {
            candidates.set(id, { ...row, readState: receipt });
            fresh.add(id);
            listed.add(id);
          } else {
            unreadRows.delete(id);
            unreadOnlyRows.delete(id);
            unreadPages.delete(id);
            if (unreadCheck && (!row || !result?.readStates))
              restartUnreadSearch(result?.readStates ? "retry" : "unavailable");
          }
        }
      }
    }
    const ids = [...cached.keys()].filter(
      (id) =>
        !candidates.has(id) && (decisionRows.has(id) || unreadRows.has(id)),
    );
    for (let i = 0; i < ids.length; i += THREAD_LIST_ID_LIMIT) {
      let batch = ids.slice(i, i + THREAD_LIST_ID_LIMIT);
      for (const source of SOURCES) {
        if (!batch.length) break;
        const page = await listIdPage(
          batch,
          peer,
          source,
          null,
          (method, params) =>
            request(
              method,
              params,
              null,
              AbortSignal.timeout(READ_TIMEOUT_MS),
            ),
        );
        if (!current()) return;
        if (!page) {
          let decisionMiss = false,
            unreadMiss = false;
          for (const id of batch) {
            if (decisionRows.delete(id)) decisionMiss = true;
            if (unreadRows.delete(id)) unreadMiss = true;
            decisionCheck?.checked.delete(id);
          }
          if (unreadMiss) restartUnreadSearch("retry");
          if (decisionMiss && decisionCheck) {
            decisionCheck.run?.abort();
            Object.assign(decisionCheck, {
              status: "retry",
              offset: 0,
              source: 0,
              cursor: null,
            });
            decisionCheck.cursors.clear();
            decisionCheck.listed.clear();
          }
          break;
        }
        for (const row of page.data) {
          if (
            (!decisionRows.has(row.id) && !unreadRows.has(row.id)) ||
            !visibleThread(row) ||
            row.archived ||
            !listedSource(row, source)
          )
            continue;
          const verified = readReceipt(page.readStates?.[row.id]);
          const receipt =
            verified && (patches.get(row.id)?.readState ?? verified);
          if (unreadRows.has(row.id) && !receipt?.firstUnread) {
            unreadRows.delete(row.id);
            if (!page.readStates) restartUnreadSearch("unavailable");
          }
          if (!decisionRows.has(row.id) && !unreadRows.has(row.id)) continue;
          listed.add(row.id);
          fresh.add(row.id);
          candidates.set(row.id, { ...row, readState: receipt });
        }
        batch = batch.filter((id) => !candidates.has(id));
      }
      for (const id of batch) {
        decisionRows.delete(id);
        unreadRows.delete(id);
        unreadOnlyRows.delete(id);
        decisionCheck?.checked.delete(id);
      }
    }
    for (const [id, row] of [...unreadRows, ...decisionRows])
      if (!cached.has(id) && !candidates.has(id)) candidates.set(id, row);
  }

  async function readScanPage(method, params, signal) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const result = await request(
      method,
      params,
      null,
      AbortSignal.any([signal, timeout]),
    );
    if (
      !Array.isArray(result?.data) ||
      result.data.length > params.limit ||
      !(
        result.nextCursor === null ||
        (typeof result.nextCursor === "string" && result.nextCursor)
      ) ||
      (result.nextCursor && !result.data.length)
    )
      throw new Error("Invalid saved session page.");
    if (method !== "thread/list") {
      for (const entry of result.data) {
        if (method === "thread/turns/list") {
          if (
            typeof entry?.id !== "string" ||
            !entry.id ||
            typeof entry.status !== "string" ||
            (params.itemsView === "full" &&
              (!Array.isArray(entry.items) ||
                entry.items.some(
                  (item) => !item?.id || typeof item.type !== "string",
                )))
          )
            throw new Error("Invalid recorded turn.");
        } else if (
          typeof entry?.item?.id !== "string" ||
          !entry.item.id ||
          typeof entry.item.type !== "string"
        )
          throw new Error("Invalid recorded item.");
      }
    }
    return result;
  }
  async function checkDecisionRow(row, check, current, read) {
    const id = row.id;
    if (!canAcceptCatalogInput(row)) return;
    const waiting = waitingForDecision(row);
    let exchange;
    if (!waiting) {
      const cached = details.get(id);
      if (
        cached?.version === version(row) &&
        cached.questionSources &&
        !needsPreview(row) &&
        !decisionRows.has(id)
      )
        exchange = cached;
      else {
        check.dirty.delete(id);
        exchange = await latestExchange(row, current, {}, read);
        if (check.dirty.has(id) && !check.removed.has(id))
          throw new Error("The recorded session changed during the check.");
      }
    }
    if (!current() || check.removed.has(id)) return;
    check.checked.add(id);
    const existing = catalogRow(id);
    const verifiedSnippet = exchange && { ...exchange.snippet, lastConfirmedFailure: null };
    const found = { ...row, ...existing, ...verifiedSnippet };
    if (exchange && (existing || exchange.snippet.hasPendingAsyncQuestion))
      details.set(id, {
        ...exchange,
        version: version(found),
        failedDecisionRead: false,
        retryAfter:
          Date.now() +
          (found.status.type === "active" ? 12000 : CATALOG_PAGE_TTL_MS),
      });
    if (existing && verifiedSnippet) updateRow(id, verifiedSnippet);
    if (waiting || exchange?.snippet.hasPendingAsyncQuestion) {
      decisionRows.set(id, found);
      if (!existing) replaceCatalogRows(orderRows([...state.threads, found]));
    } else if (decisionRows.has(id)) {
      decisionRows.delete(id);
    }
  }
  function newCatalogScan(global) {
    return {
      checked: new Set(),
      listed: new Set(),
      removed: new Set(),
      global:
        global ||
        (!catalogColor && !catalogDirectory && catalogCandidateIds === null),
      directory: global ? "" : catalogDirectory,
      ids:
        !global && hasFilterIds()
          ? filteredCatalogIds(state.preferences)
          : null,
      offset: 0,
      source: 0,
      cursor: null,
      cursors: new Set(),
    };
  }
  function clearUnreadSearch() {
    unreadCheck?.run?.abort();
    unreadCheck = undefined;
  }
  function restartUnreadSearch(status) {
    clearUnreadSearch();
    unreadCheck = newCatalogScan(false);
    unreadCheck.status = status;
  }
  function stopUnreadSearch() {
    if (unreadCheck?.status !== "checking") return;
    unreadCheck.status = "stopped";
    unreadCheck.run?.abort();
    changed();
  }
  function collectUnreadRows(page, rows, check) {
    const location = {
      source: SOURCES[check.source],
      cursor: check.cursor,
      directory: check.directory,
    };
    if (
      !page.readStates ||
      typeof page.readStates !== "object" ||
      Array.isArray(page.readStates)
    ) {
      check.status = "unavailable";
      return false;
    }
    for (const row of rows) {
      if (
        Object.hasOwn(page.readStates, row.id) &&
        !readReceipt(page.readStates[row.id])
      )
        throw new Error("Invalid saved read receipt.");
    }
    let found = false;
    const metadata = new Map(state.threads.map((row) => [row.id, row]));
    for (const row of rows) {
      const id = row.id;
      const saved = readReceipt(page.readStates[id]);
      const receipt = saved && (check.updates.get(id) ?? saved);
      if (!receipt) continue;
      if (receipt.firstUnread) {
        const existing = metadata.get(id),
          match = { ...row, ...existing, readState: receipt };
        unreadRows.set(id, match);
        if (legacyReceiptPages) unreadPages.set(id, location);
        if (!existing) unreadOnlyRows.add(id);
        metadata.set(id, match);
        if (!existing?.readState?.firstUnread) found = true;
      } else {
        unreadRows.delete(id);
        if (metadata.get(id)?.readState?.firstUnread)
          metadata.set(id, { ...metadata.get(id), readState: receipt });
      }
      check.checked.add(id);
    }
    if (rows.length) replaceCatalogRows(orderRows([...metadata.values()]));
    return found;
  }
  function findOlderUnread() {
    if (!unreadCheck || unreadCheck.status === "done")
      unreadCheck = newCatalogScan(false);
    return scanCatalog(unreadCheck, true);
  }
  function checkOlderDecisions(global = false) {
    const unfiltered =
      global ||
      (!catalogColor && !catalogDirectory && catalogCandidateIds === null);
    if (
      !decisionCheck ||
      decisionCheck.status === "done" ||
      decisionCheck.global !== unfiltered
    )
      decisionCheck = { ...newCatalogScan(global), dirty: new Set() };
    return scanCatalog(decisionCheck, false);
  }
  async function scanCatalog(check, unread) {
    if (
      singleThreadId ||
      catalogPeer !== socket ||
      state.connection !== "connected" ||
      state.catalogStatus !== "ready" ||
      check.status === "checking"
    )
      return;
    const peer = socket,
      account = catalogAccount,
      run = (check.run = new AbortController());
    const selected = () =>
      (unread ? unreadCheck : decisionCheck) === check && check.run === run;
    const current = () =>
      selected() &&
      !run.signal.aborted &&
      socket === peer &&
      catalogAccount === account;
    const read = (method, params) => readScanPage(method, params, run.signal);
    check.status = "checking";
    changed();
    try {
      while (
        current() &&
        check.source < SOURCES.length &&
        (!check.ids || check.offset < check.ids.length)
      ) {
        const source = SOURCES[check.source];
        const ids = check.ids?.slice(check.offset, check.offset + THREAD_PAGE);
        if (unread) check.updates = new Map();
        const byId = ids && !(unread && legacyReceiptPages);
        const page = await catalogPage(
          source,
          byId ? ids.length : THREAD_PAGE,
          check.cursor,
          {
            archived: false,
            ...(check.directory && { cwd: check.directory }),
            ...(byId && { includedThreadIds: ids }),
          },
          read,
        );
        if (!current()) return;
        if (page.nextCursor && check.cursors.has(page.nextCursor))
          throw new Error("Repeated saved session cursor.");
        const seen = new Set(),
          rows = [];
        for (const row of page.data) {
          if (
            !row ||
            seen.has(row.id) ||
            (byId && !ids.includes(row.id)) ||
            (check.directory && row.cwd !== check.directory)
          )
            throw new Error("Unexpected saved session.");
          seen.add(row.id);
          if (ids && !byId) {
            check.eligibleIds ??= new Set(check.ids);
            if (!check.eligibleIds.has(row.id)) continue;
          }
          if (
            !check.global &&
            catalogColor === "none" &&
            (!state.preferences || state.preferences.sessionColors?.[row.id])
          )
            continue;
          if (!visibleThread(row) || row.archived || check.removed.has(row.id))
            continue;
          if (
            !savedDirectoryRow(row) ||
            !listedSource(row, source) ||
            !Number.isFinite(row.updatedAt) ||
            typeof row.status?.type !== "string"
          )
            throw new Error("Invalid saved session.");
          if (!check.checked.has(row.id)) rows.push(row);
        }
        if (
          page.nextCursor &&
          page.data.every((row) => check.listed.has(row.id))
        )
          throw new Error("The saved session page did not advance.");
        let found = false;
        if (unread) {
          found = collectUnreadRows(page, rows, check);
          if (check.status === "unavailable") return;
        } else {
          for (let i = 0; i < rows.length; i += 3) {
            await Promise.all(
              rows
                .slice(i, i + 3)
                .map((row) => checkDecisionRow(row, check, current, read)),
            );
            if (!current()) return;
            changed();
          }
        }
        if (page.nextCursor) {
          for (const id of seen) check.listed.add(id);
          check.cursors.add(page.nextCursor);
          check.cursor = page.nextCursor;
        } else {
          check.cursor = null;
          check.listed.clear();
          check.cursors.clear();
          if (++check.source === SOURCES.length && byId) {
            check.offset += ids.length;
            check.source = 0;
          }
        }
        if (unread) {
          changed();
          if (
            found &&
            check.source < SOURCES.length &&
            (!check.ids || check.offset < check.ids.length)
          ) {
            check.status = "more";
            return;
          }
        }
      }
      if (current()) check.status = "done";
    } catch {
      if (current()) check.status = "retry";
    } finally {
      run.abort();
      if (selected()) {
        check.updates = null;
        check.run = null;
        changed();
      }
    }
  }

  function updateRecentSides(map, parent, chats, changedId) {
    const next = ccxBoot.rankedSides(chats);
    const previous = map.get(parent) ?? [];
    if (previous.length === next.length && previous.every((chat, i) =>
      ["id", "name", "preview", "active", "idle", "updatedAt", "storage"].every(field => chat[field] === next[i][field]))) return map;
    if (map === state.recentSideChats) map = new Map(map);
    // A live event changes only one chat, but it can displace a recent idle sibling.
    if (changedId && next.length === chats.length) {
      const changed = chats.at(-1);
      if (changed?.id === changedId) recentSideById.set(changedId, changed);
      else recentSideById.delete(changedId);
    } else {
      for (const chat of previous) recentSideById.delete(chat.id);
      for (const chat of next) recentSideById.set(chat.id, chat);
    }
    if (next.length) map.set(parent, next);
    else map.delete(parent);
    return map;
  }

  function publishRecentSides(map) {
    if (map === state.recentSideChats) return;
    state.recentSideChats = map;
    changed();
  }

  function resetRecentSides() {
    recentSideRequest?.controller.abort();
    recentSideRequest = null;
    recentSidesUnsupported = recentHintsUnsupported = false;
    recentActiveHints.clear();
    openingSidePages = [];
    recentSideChecks.clear();
    loadedSideParents.clear();
    recentSideById.clear();
    state.recentSideChats = new Map();
  }

  function refreshRecentSides(focused = false) {
    if (filePreviewOnly || state.connection !== "connected" || globalThis.document?.hidden) return;
    const owners = new Set();
    if (!state.sessionUnavailable && state.mainThread?.id === state.mainId &&
        activeOriginSession(state.mainThread) && (hasLoadedHistory(state.selectedId) || state.loadingThread) &&
        state.mainId === exactSessionId(state.mainId)) owners.add(state.mainId);
    if (!focused) {
      for (const row of state.threads)
        if (hasCatalogMembership(row.id) && row.id === exactSessionId(row.id) && activeOriginSession(row)) owners.add(row.id);
      let kept = state.recentSideChats;
      for (const parent of new Set([...recentSideChecks.keys(), ...state.recentSideChats.keys()])) {
        if (owners.has(parent)) continue;
        recentSideRequest?.ids.delete(parent);
        recentSideChecks.delete(parent);
        kept = updateRecentSides(kept, parent, []);
      }
      publishRecentSides(kept);
    }
    if (recentSideRequest) return;
    const opening = openingSidePages.find(page => page.params.threadIds.some(id => owners.has(id)));
    if (opening) {
      const remaining = opening.params.threadIds.filter(id => !owners.has(id));
      if (focused && remaining.length) {
        openingSidePages[openingSidePages.indexOf(opening)] = { ...opening, params: { threadIds: remaining } };
      } else openingSidePages = openingSidePages.filter(page => page !== opening);
    } else if (!focused && state.catalogStatus === "ready") openingSidePages = [];
    if (!owners.size) recentActiveHints.clear();
    // One complete parent page can resolve a burst of unknown children in one round trip.
    const hintPage = !focused && recentActiveHints.size > 1 && owners.size <= recentActiveHints.size;
    const now = Date.now();
    // A page returns all its labels together. Keep unrelated owners off the first visible lookup.
    const ids = [];
    const groups = opening ? [opening.params.threadIds] : hintPage ? [owners] : [[state.mainId], loadedSideParents, visiblePreviewIds ?? [], owners];
    for (const group of groups) {
      for (const id of group) {
        if (owners.has(id) && (opening || hintPage || (recentSideChecks.get(id) ?? 0) <= now)) ids.push(id);
        if (ids.length === THREAD_LIST_ID_LIMIT) break;
      }
      if (ids.length) break;
    }
    const hint = !ids.length && owners.size && recentActiveHints.values().next().value;
    if (!ids.length && !hint) return;
    if (hint) {
      recentActiveHints.delete(hint);
      // A pending child's owner can differ from the session that just regained focus.
      if (focused) {
        for (const parent of recentSideChecks.keys()) {
          if (hasCatalogMembership(parent)) owners.add(parent);
        }
      }
    }
    const next = now + SIDE_AVAILABILITY_REFRESH_MS;
    let unexpired = state.recentSideChats;
    for (const id of ids) {
      recentSideChecks.set(id, next);
      const known = state.recentSideChats.get(id);
      if (known) unexpired = updateRecentSides(unexpired, id, known);
    }
    publishRecentSides(unexpired);
    if (recentSidesUnsupported) return;
    const activity = new Map();
    if (hint) activity.set(hint, null);
    if (hintPage) {
      for (const id of recentActiveHints) activity.set(id, null);
      recentActiveHints.clear();
    }
    const batch = recentSideRequest = { opening, hint, activity, ids: hint ? owners : new Set(ids), controller: new AbortController(),
      removed: new Set(), updated: new Set(), discovery: new Map() };
    const read = opening?.promise ?? request("web/sideConversation/recent", hint ? { activeThreadId: hint } : { threadIds: ids }, undefined, batch.controller.signal);
    batch.done = read
      .then(result => {
        if (recentSideRequest !== batch || !Array.isArray(result?.chats)) return;
        if (hint) {
          if (!Array.isArray(result.threadIds) || result.threadIds.length > 1) return;
          const parent = result.threadIds[0];
          if (!batch.ids.has(parent) || !recentSideChecks.has(parent)) return;
          batch.ids = new Set([parent]);
          recentSideChecks.set(parent, next);
        }
        if (!batch.discovery) {
          // Too many unknown sessions changed to reconcile this page. Read it again.
          for (const parent of batch.ids) {
            if (recentSideChecks.get(parent) === next) recentSideChecks.delete(parent);
          }
          return;
        }
        const rows = new Map();
        const seen = new Set();
        for (const chat of ccxBoot.sidePageChats(result)) {
          if (!chat || !batch.ids.has(chat.parentId) || recentSideChecks.get(chat.parentId) !== next ||
              !chat.id || chat.id !== exactSessionId(chat.id) || chat.id === chat.parentId || seen.has(chat.id) || batch.removed.has(chat.id) ||
              (chat.parentId === state.mainId && archivedSides.has(chat.id)) ||
              typeof chat.active !== "boolean" || sessionTime(chat.updatedAt) === null ||
              (chat.name != null && typeof chat.name !== "string") || typeof chat.preview !== "string" ||
              !(chat.storage === "attached" || (chat.storage === "temporary" && chat.id === state.temporarySideId))) continue;
          seen.add(chat.id);
          const update = batch.discovery.get(chat.id);
          const active = batch.activity.get(chat.id) ?? update?.active ?? chat.active;
          const idle = update?.idle ?? (active === chat.active && chat.idle === true);
          const name = update && Object.hasOwn(update, "name") ? update.name : chat.name;
          const updatedAt = update?.at !== undefined && (update.turn || chat.active !== active)
            ? Math.max(chat.updatedAt, update.at) : chat.updatedAt;
          if (active) recentActiveHints.delete(chat.id);
          if (!rows.has(chat.parentId)) rows.set(chat.parentId, new Map());
          rows.get(chat.parentId).set(chat.id, active === chat.active && idle === (chat.idle === true) && name === chat.name && updatedAt === chat.updatedAt
            ? chat : { ...chat, name, active, idle, updatedAt });
        }
        let nextSides = state.recentSideChats;
        for (const parent of batch.ids) {
          if (recentSideChecks.get(parent) !== next) continue;
          const received = rows.get(parent) ?? new Map();
          const current = nextSides.get(parent) ?? [];
          for (const known of current) {
            const chat = received.get(known.id);
            if (chat && !chat.preview && known.preview)
              received.set(chat.id, { ...chat, preview: known.preview });
          }
          let chats = [...received.values()];
          if (batch.updated.size && current.some(chat => batch.updated.has(chat.id))) {
            // A live sibling can change which chats qualify during a lookup.
            chats = [
              ...current.filter(chat => batch.updated.has(chat.id) || !received.has(chat.id)),
              ...chats.filter(chat => !batch.updated.has(chat.id)),
            ];
          }
          nextSides = updateRecentSides(nextSides, parent, chats);
          const first = nextSides.get(parent)?.[0];
          if (first && received.has(first.id)) verifiedSideUntil.set(first, next);
        }
        publishRecentSides(nextSides);
      })
      .catch(error => {
        if (recentSideRequest !== batch) return;
        if (opening) handshake.clearRecentSides?.();
        if (hint && (error.code === -32601 || error.code === -32602)) {
          recentHintsUnsupported = true;
          recentActiveHints.clear();
        } else if (error.code === -32601) recentSidesUnsupported = true;
      })
      .finally(() => {
        if (recentSideRequest !== batch) return;
        recentSideRequest = null;
        refreshRecentSides();
        if (opening) changed();
      });
  }

  function invalidateRecentSides(parent) {
    if (openingSidePages.length) openingSidePages = openingSidePages.filter(page => !page.params.threadIds.includes(parent));
    if (!uuid.test(parent) || (parent !== state.mainId && !hasCatalogMembership(parent))) return;
    recentSideChecks.set(parent, 0);
    recentSideRequest?.ids.delete(parent);
    refreshRecentSides();
  }

  function recentSideEvent(method, p) {
    const id = p.threadId;
    const removed = method === "thread/archived" || method === "thread/deleted", closed = method === "thread/closed";
    const start = method === "turn/started", end = method === "turn/completed", status = method === "thread/status/changed";
    const prompt = method === "item/completed" && p.item?.type === "userMessage";
    if (!removed && !closed && !start && !end && !status && !prompt && method !== "thread/name/updated") return;
    if (openingSidePages.length) openingSidePages = [];
    if (removed || (closed && state.temporarySideId === id)) {
      recentSideRequest?.removed.add(id);
      recentActiveHints.delete(id);
    }
    let chat = recentSideById.get(id);
    let parent = chat?.parentId;
    const pending = recentSideRequest?.discovery;
    const active = start || (status && p.status?.type === "active");
    const idle = end || (status && p.status?.type === "idle");
    const rename = method === "thread/name/updated" && (p.threadName == null || typeof p.threadName === "string");
    if (!chat && pending && id && id === exactSessionId(id) && id !== state.mainId &&
        (rename || start || end || closed || (status && ["idle", "active", "notLoaded", "systemError"].includes(p.status?.type))) && !catalogRow(id)) {
      // The lookup must confirm the side and its owner before any event becomes visible.
      const update = pending.get(id) ?? {};
      if (rename) update.name = p.threadName ?? null;
      else {
        update.active = active;
        update.idle = idle;
        update.at = Math.floor(Date.now() / 1000);
        update.turn ||= start || end;
      }
      pending.set(id, update);
      if (pending.size > THREAD_LIST_ID_LIMIT) recentSideRequest.discovery = null;
    }
    if (recentSideRequest?.activity.has(id) && (start || end || status || closed)) {
      if (active && recentSideRequest.activity.get(id) === false && recentActiveHints.size < THREAD_LIST_ID_LIMIT)
        recentActiveHints.add(id);
      if (!active) recentActiveHints.delete(id);
      recentSideRequest.activity.set(id, active);
    }
    if (status && !active && !chat?.active && (!chat || (chat.idle === true) === idle)) return;
    if (status && active && chat?.active && !chat.idle) {
      // Keep this live status ahead of a recent-page reply already in flight.
      if (recentSideRequest?.ids.has(parent)) recentSideRequest.updated.add(id);
      return;
    }
    if (!chat && (start || end || status || prompt)) {
      const listed = state.sideChats.find(item => item.id === id);
      if (listed && state.mainId && state.sideStorage) {
        parent = state.mainId;
        chat = { id, parentId: parent, name: listed.name, preview: listed.preview ?? "", storage: state.sideStorage,
          active: id === state.selectedId && Boolean(state.activeTurnId) };
      }
    }
    if (!chat && status && p.status?.type === "active" && id === exactSessionId(id) &&
        !catalogRow(id) && id !== state.mainId &&
        !recentSidesUnsupported && !recentHintsUnsupported && recentSideChecks.size &&
        !recentSideRequest?.activity.has(id) && recentActiveHints.size < THREAD_LIST_ID_LIMIT) {
      recentActiveHints.add(id);
      refreshRecentSides();
    }
    if (!chat) return;
    if (closed && chat.storage === "attached" && !chat.active && !chat.idle) return;
    if (chat.storage === "temporary" && id !== state.temporarySideId) return;
    const preview = prompt && !chat.name && !chat.preview ? sidePromptPreview(p.item) : "";
    if (prompt && !preview) return;
    if (preview) {
      if (parent === state.mainId)
        state.sideChats = state.sideChats.map(row => row.id === id ? { ...row, preview } : row);
    }
    const siblings = (state.recentSideChats.get(parent) ?? []).filter(item => item.id !== id);
    if (!removed && (!closed || chat.storage === "attached")) {
      const fields = prompt ? { preview, updatedAt: Math.floor(Date.now() / 1000) } :
        method === "thread/name/updated" ? { name: p.threadName ?? null } :
        { active, idle, updatedAt: start || end || active !== chat.active
          ? Math.max(chat.updatedAt ?? 0, Math.floor(Date.now() / 1000)) : chat.updatedAt };
      siblings.push({ ...chat, ...fields });
    }
    if (recentSideRequest?.ids.has(parent)) recentSideRequest.updated.add(id);
    publishRecentSides(updateRecentSides(state.recentSideChats, parent, siblings, id));
    if (removed || (closed && chat.storage === "temporary")) invalidateRecentSides(parent);
  }

  function resetSideChats() {
    clearTimeout(sideCheckTimer);
    sideGeneration++;
    sideArchives.clear();
    archivedSides.clear();
    sideListUpdates = null;
    sideProbe = sideList = sideOpen = null;
    nextSideCheck = 0;
    state.availableSideId = state.sideStorage = state.sideError = null;
    state.sideChats = [];
    state.sideLoading = state.creatingSide = false;
  }

  function setMain(id) {
    if (state.mainId === id) return;
    resetSideChats();
    state.mainId = id;
    state.mainThread = null;
  }

  function scheduleSideAvailability(until = Date.now() + SIDE_AVAILABILITY_REFRESH_MS) {
    clearTimeout(sideCheckTimer);
    nextSideCheck = until;
    sideCheckTimer = setTimeout(() => {
      nextSideCheck = 0;
      if (!globalThis.document?.hidden) changed();
    }, Math.max(0, until - Date.now()));
  }

  function useRecentSide(parent) {
    const recent = state.recentSideChats.get(parent)?.[0];
    const until = verifiedSideUntil.get(recent);
    if (until === undefined || until <= Date.now()) return false;
    scheduleSideAvailability(until);
    if (state.availableSideId !== recent.id) {
      state.availableSideId = recent.id;
      changed();
    }
    return true;
  }

  async function checkSideAvailability({ roster = false, force = false } = {}) {
    const parent = state.mainId;
    if (
      !parent ||
      state.mainThread?.id !== parent ||
      historyAvailability(state.selectedId) !== "online" ||
      state.sessionUnavailable ||
      state.creatingSide ||
      sideArchives.size ||
      sideList ||
      sideProbe ||
      globalThis.document?.hidden ||
      (!force && Date.now() < nextSideCheck)
    )
      return;
    refreshRecentSides(true);
    if (roster) {
      listSideChats().catch(() => {});
      return;
    }
    const batch = recentSideRequest;
    if (!force && !batch?.ids.has(parent) && useRecentSide(parent)) return;
    const probe = (sideProbe = { removed: new Set() });
    const waiting = !force && batch && !batch.hint && batch.ids.has(parent) && !state.recentSideChats.has(parent);
    scheduleSideAvailability();
    let timer;
    try {
      if (waiting) {
        // Slow preview reads can finish after the cheaper availability probe.
        await Promise.race([batch.done, new Promise(resolve => {
          timer = setTimeout(resolve, SIDE_AVAILABILITY_WAIT_MS);
        })]);
        if (sideProbe !== probe || sideList || !nextSideCheck) return;
        if (batch.ids.has(parent) && useRecentSide(parent)) return;
      }
      const result = await request("web/sideConversation/availability", { threadId: parent });
      if (sideProbe !== probe || sideList || !nextSideCheck) return;
      const id = result?.sideThreadId;
      if (probe.removed.has(id)) {
        nextSideCheck = 0;
        return;
      }
      state.availableSideId =
        uuid.test(id) && id !== parent && !archivedSides.has(id) ? id : null;
      if (id === null && state.sideChats.length) state.sideChats = [];
    } catch {
      if (sideProbe === probe && !sideList) state.availableSideId = null;
    } finally {
      clearTimeout(timer);
      if (sideProbe === probe) {
        sideProbe = null;
        changed();
      }
    }
  }

  function listSideChats() {
    if (sideList) return sideList;
    const parent = state.mainId,
      peer = socket,
      generation = sideGeneration;
    if (
      !parent ||
      state.mainThread?.id !== parent ||
      state.sessionUnavailable ||
      state.connection !== "connected"
    )
      return Promise.reject(new Error("Open a connected main session first."));
    scheduleSideAvailability();
    const current = () => peer === socket && generation === sideGeneration;
    // A notification can arrive before a first listing reveals that this ID is a side.
    const updates = sideListUpdates = { removed: new Set(), names: new Map() };
    state.sideLoading = true;
    state.sideError = null;
    const job = request("web/sideConversation/list", { threadId: parent })
      .then(({ chats, storage }) => {
        if (!current()) return [];
        if (
          !Array.isArray(chats) ||
          !["attached", "temporary"].includes(storage)
        )
          throw new Error(
            "The daemon returned an invalid side conversation list.",
          );
        state.sideChats = [];
        for (const chat of chats) {
          if (!uuid.test(chat?.id) || chat.id === parent) continue;
          if (updates.removed.has(chat.id)) archivedSides.add(chat.id);
          if (!archivedSides.has(chat.id))
            state.sideChats.push(updates.names.has(chat.id) ? { ...chat, name: updates.names.get(chat.id) } : chat);
        }
        sideProbe = null;
        state.sideStorage = storage;
        state.availableSideId = state.sideChats[0]?.id ?? null;
        const known = state.recentSideChats.get(parent);
        if (known?.length) {
          const previous = new Map(known.map(chat => [chat.id, chat]));
          state.sideChats = state.sideChats.map(chat => !chat.preview && previous.get(chat.id)?.preview
            ? { ...chat, preview: previous.get(chat.id).preview } : chat);
          const listed = new Map(state.sideChats.map(chat => [chat.id, chat]));
          state.recentSideChats = updateRecentSides(state.recentSideChats, parent, known.filter(chat => listed.has(chat.id)).map(chat =>
            ({ ...chat, name: listed.get(chat.id).name, preview: listed.get(chat.id).preview ?? "" })));
        }
        return state.sideChats;
      })
      .catch((error) => {
        if (!current()) return [];
        sideProbe = null;
        state.availableSideId = null;
        state.sideError = error.message;
        throw error;
      })
      .finally(() => {
        if (sideList === job) {
          sideList = null;
          sideListUpdates = null;
          state.sideLoading = false;
          changed();
        }
      });
    sideList = job;
    changed();
    return job;
  }

  function openSide(
    mode,
    requested,
    prompt = "",
    images = [],
    restoring = false,
    deliveryId,
  ) {
    if (sideOpen) {
      if (
        mode === sideOpen.mode &&
        requested === sideOpen.id &&
        prompt === sideOpen.prompt &&
        images.length === sideOpen.images.length &&
        images.every((image, i) => image === sideOpen.images[i])
      )
        return sideOpen.job;
      return Promise.reject(
        new Error("Wait for the side conversation to open."),
      );
    }
    const parent = state.mainId,
      peer = socket,
      generation = selection;
    if (
      !parent ||
      (!restoring && (!state.thread || state.loadingThread)) ||
      state.sessionUnavailable ||
      state.connection !== "connected"
    )
      return Promise.reject(new Error("Open a connected main session first."));
    if (mode === "new" && state.selectedId !== parent)
      return Promise.reject(
        new Error(
          "Return to the main session before starting another side conversation.",
        ),
      );
    if (requested && archivedSides.has(requested)) {
      const error = new Error("This side conversation was archived.");
      if (restoring) {
        state.loadingThread = false;
        state.sideError = error.message;
        changed();
      }
      return Promise.reject(error);
    }
    if (state.mainThread?.canAcceptDirectInput === false && !requested)
      return Promise.reject(new Error("This session is read-only."));
    const operation = { mode, id: requested, prompt, images };
    sideOpen = operation;
    const account = catalogAccount;
    const current = () =>
      sideOpen === operation && parent === state.mainId && peer === socket &&
      account === catalogAccount;
    const job = (async () => {
      const savedDuringDrain = () => mode === "reuse" && requested && canCheckDrainWriter &&
        drainingPeer === peer && current() && generation === selection;
      let side;
      const attached = { threadId: requested, storage: "attached" };
      const ensureCurrent = () => {
        if (!current() || generation !== selection) throw new Error("Session selection changed.");
      };
      const verifySavedSide = async (forOpen = false) => {
        const linked = await request("web/catalog/linkedSide", {
          threadId: parent, sideThreadId: requested, ...(forOpen && { forOpen: true }),
        });
        ensureCurrent();
        if (linked?.side?.id !== requested || linked.side.attachedToThreadId !== parent)
          throw new Error("The saved side conversation is unavailable.");
        return attached;
      };
      const warm = mode === "reuse" && requested && !restoring && sideResumeSupported &&
        !filePreviewOnly && drainingPeer !== peer && subscription === state.selectedId && !frozenReceipt &&
        activeSideStorage !== "temporary" && requested !== state.temporarySideId && state.thread?.id === subscription;
      if (warm) {
        Object.assign(operation, {
          kind: "side", previous: subscription, wasAttached: true, opened: false,
          current: () => current() && !archivedSides.has(requested),
        });
        try {
          await attach(requested, generation, peer, "attached", INITIAL_HISTORY, operation);
        } catch (error) {
          if (operation.checked && !operation.opened && current() && selection === generation &&
              state.selectedId === operation.previous && subscription === operation.previous)
            await restoreOriginChild(operation.previous, peer,
              () => current() && selection === generation && state.selectedId === operation.previous,
              true, operation.previous !== parent ? parent : null);
          throw error;
        }
        if (!operation.current() || !operation.opened || state.selectedId !== requested)
          throw new Error("Session selection changed.");
      } else if (restoring) {
        const lookup = requested && sideLinkOpenSupported && !savedDuringDrain() && requested !== state.temporarySideId;
        const saved = lookup
          ? await request("web/catalog/linkedSide", { threadId: parent, sideThreadId: requested, forOpen: true })
              .then(({ side }) => side?.id === requested && side.attachedToThreadId === parent ? side : null, () => null)
          : null;
        let thread, resumed = false;
        ensureCurrent();
        try {
          const parentView = saved?.parentThread;
          const loaded = ["idle", "active"].includes(parentView?.status?.type) &&
            typeof parentView.canAcceptDirectInput === "boolean";
          // The matching bridge verifies the saved parent's workspace and the child's attachment.
          const stored = matchingBuilds && parentView?.status?.type === "notLoaded" &&
            parentView.ephemeral === false && parentView.historyMode === "paginated" &&
            ["cli", "vscode", "appServer", "exec"].includes(parentView.source);
          if (parentView?.id === parent && activeOriginSession(parentView) && (loaded || stored)) {
            thread = parentView;
          } else {
            ({ thread } = await request("thread/resume", { threadId: parent, excludeTurns: true }));
            resumed = true;
          }
        } catch (error) {
          const draining = serverDraining(error) && savedDuringDrain();
          if (!draining && (!saved || error.message !== `thread ${parent} already has an active writer`))
            throw error;
          ensureCurrent();
          state.mainThread = null;
          side = saved ? attached : await verifySavedSide();
          thread = saved?.parentThread ?? (await readThread(parent)).thread;
          thread = { ...thread, canAcceptDirectInput: false };
        }
        if (!current() || generation !== selection) {
          if (
            resumed && peer === socket &&
            state.mainId !== parent &&
            state.selectedId !== parent
          )
            request("thread/unsubscribe", { threadId: parent }).catch(() => {});
          throw new Error("Session selection changed.");
        }
        if (resumed) subscription = parent;
        if (thread.id !== parent || !activeOriginSession(thread))
          throw new Error("The daemon returned a different main session.");
        if (
          singleThreadId &&
          archivedRoot &&
          thread.path?.replaceAll("\\", "/").startsWith(archivedRoot)
        ) {
          unavailable("This session was archived.", "archived");
          throw new Error(state.sessionUnavailable);
        }
        state.mainThread = thread;
        if (saved) side = attached;
      }
      if (warm) side = attached;
      if (!side && !restoring && requested && frozenReceipt &&
          (state.selectedId === parent || activeSideStorage === "attached") &&
          sideLinkOpenSupported && requested !== state.temporarySideId && drainingPeer !== peer)
        side = await verifySavedSide(true);
      if (!side && savedDuringDrain()) side = await verifySavedSide();
      side ??= await request("web/sideConversation/open", {
        threadId: parent,
        mode,
        ...(requested ? { sideThreadId: requested } : {}),
      });
      if (!current() || (!warm && generation !== selection))
        throw new Error("Session selection changed.");
      if (
        !uuid.test(side.threadId) ||
        side.threadId === parent ||
        (requested && requested !== side.threadId) ||
        !["attached", "temporary"].includes(side.storage)
      )
        throw new Error("The daemon returned a different side conversation.");
      const id = side.threadId;
      if (archivedSides.has(id))
        throw new Error("This side conversation was archived.");
      operation.childId = id;
      if (side.storage === "temporary") state.temporarySideId = id;
      state.sideError = null;
      sideGeneration++;
      sideList = null;
      sideListUpdates = null;
      state.sideLoading = false;
      state.sideStorage = side.storage;
      sideProbe = null;
      scheduleSideAvailability();
      state.availableSideId = id;
      if (!state.sideChats.some((chat) => chat.id === id))
        state.sideChats = [
          ...state.sideChats,
          { id, name: null, preview: "" },
        ];
      if (!warm) {
        if (restoring && side.storage === "attached") refreshRecentSides(true);
        await selectThread(id, side.storage);
      }
      if (!current() || state.selectedId !== id || state.thread?.id !== id)
        throw new Error("Session selection changed.");
      const known = state.recentSideChats.get(parent) ?? [];
      if (!known.some(chat => chat.id === id)) {
        if (mode === "new") {
          const listed = state.sideChats.find(chat => chat.id === id);
          state.recentSideChats = updateRecentSides(state.recentSideChats, parent, [...known, {
            id, parentId: parent, name: listed?.name ?? null, preview: listed?.preview ?? "", updatedAt: Math.floor(Date.now() / 1000),
            active: Boolean(state.activeTurnId), storage: side.storage,
          }]);
        }
        // A full page already underway can supply this saved child's shortcuts.
        if (mode === "new" || side.storage !== "attached" || recentSideRequest?.hint || !recentSideRequest?.ids.has(parent))
          invalidateRecentSides(parent);
      }
      if (prompt.trim() || images.length)
        await deliver(prompt, Boolean(state.activeTurnId), images, deliveryId);
      return id;
    })()
      .catch((error) => {
        if (current()) {
          state.sideError = error.message;
          if (restoring) {
            state.loadingThread = false;
            if (subscription === parent) {
              subscription = null;
              request("thread/unsubscribe", { threadId: parent }).catch(
                () => {},
              );
            }
          }
        }
        throw error;
      })
      .finally(() => {
        if (sideOpen === operation) {
          sideOpen = null;
          state.creatingSide = false;
          changed();
        }
      });
    operation.job = job;
    state.creatingSide = true;
    state.sideError = null;
    changed();
    return job;
  }

  function leaveDrainQueue() {
    if (drainQueueVisit?.restoring && state.loadingThread) state.thread = null;
    if (drainQueueVisit && socket?.readyState === 1)
      request("thread/unsubscribe", { threadId: drainQueueVisit.id }).catch(() => {});
    drainQueueVisit = null;
  }

  function discardInitialPage() {
    initialPageTask?.done();
    initialPageTask = null;
  }

  function resumeVisibleHistory() {
    const task = initialPageTask;
    // A legacy resume may need its unpaged history to distinguish repeated turn IDs.
    if (!task || task.scheduled || (task.paginated && globalThis.document?.hidden)) return;
    task.scheduled = true;
    scheduleHistory(() => {
      if (initialPageTask !== task) return;
      task.scheduled = false;
      if (task.paginated && globalThis.document?.hidden) return;
      initialPageTask = null;
      task.read();
    });
  }

  function clearThread() {
    discardInitialPage();
    openingPreview = null;
    worktreeCommand = undefined;
    worktreeScopeChanged = false;
    state.openingMessage = null;
    stopWriterRetry();
    legacySearchAnchors.clear();
    legacySearchUnavailable = false;
    newThreadSelection = undefined;
    modelRestoreSelection = undefined;
    receivedTrialTurn = false;
    childAgentVisit = null;
    previousAttachedId = unavailableParent = null;
    cancelOriginLookup();
    loadedHistoryAccount = null;
    respondingTurnId = null;
    clearGoal();
    state.hookRuns = state.hookRuns.filter((run) => run.status !== "running");
    state.autoAnswer = null;
    pendingRead = null;
    frozenReceipt = false;
    leaveDrainQueue();
    holdUnread = false;
    state.readConflictRevision = null;
    permissionCatalog = null;
    openingSettings = null;
    olderCursor = null;
    olderRequest = initialHistory = null;
    visitedHistoryCursors.clear();
    checkLegacyTail = false;
    Object.assign(state, {
      temporaryReplayComplete: false,
      threadLoadError: null,
      historyTurn: null,
      thread: null,
      turns: [],
      mcpProgress: null,
      hasOlderTurns: false,
      activeTurnId: null,
      waitingForResponse: false,
      tokenUsage: null,
      requests: [],
      observedQuestions: [],
      queued: [],
      queueReadFailed: false,
      queueStartingId: null,
    });
  }

  function unavailable(reason, removal = null) {
    selection++;
    clearThread();
    removed = removal;
    if (subscription && socket?.readyState === 1)
      request("thread/unsubscribe", { threadId: subscription }).catch(() => {});
    subscription = null;
    state.selectedId = state.mainId;
    activeSideStorage = null;
    resetSideChats();
    state.mainThread = null;
    state.loadingThread = false;
    state.error = state.sessionUnavailable = `Session unavailable. ${reason}`;
    changed();
  }

  // A focused window has no row actions for other sessions, even if invoked programmatically.
  function guardTarget(id) {
    if (id === state.selectedId && id !== state.mainId) {
      if (!activeSideStorage)
        throw new Error("Open a connected side conversation first.");
      writableThread();
    }
    if (!singleThreadId) return;
    if (
      id !== state.selectedId ||
      (id !== singleThreadId && !activeSideStorage)
    )
      throw new Error(fixedWindow);
    if (state.sessionUnavailable) throw new Error(state.sessionUnavailable);
    writableThread();
  }

  function stopWriterRetry() {
    openingWriter = null;
    if (writerRetry) clearTimeout(writerRetry.timer);
    writerRetry = null;
  }

  function waitingForWriterRelease() {
    return writerRetry !== null && drainingPeer === socket && !matchingBuilds && !writerRetry.released;
  }

  function waitForWriter(id, opening) {
    stopWriterRetry();
    const retry = (writerRetry = { delay: 4000, timer: null, attempt: null, poll, watching });
    function watching() {
      // A watched session still needs a fallback when a release goes unreported.
      if (retry.delay === 30_000) return;
      clearTimeout(retry.timer);
      retry.delay = 30_000;
      if (!retry.attempt) schedule();
    }
    function schedule() {
      if (!globalThis.document?.hidden) retry.timer = setTimeout(poll, retry.delay);
    }
    function poll(manual = false) {
      if (writerRetry !== retry) return;
      if (retry.attempt) {
        if (manual) retry.refresh = true;
        return retry.attempt;
      }
      clearTimeout(retry.timer);
      if (globalThis.document?.hidden || waitingForWriterRelease()) return;
      if (state.loadingThread || originLookup || openingOrigin || sideOpen) {
        schedule();
        return;
      }
      if (!frozenReceipt || historyAvailability(id) !== "online") {
        stopWriterRetry();
        return;
      }
      retry.pendingRelease = false;
      retry.refresh = manual;
      const attempt = attach(id, selection, socket, activeSideStorage, HISTORY, null, retry);
      retry.attempt = attempt
        .catch((error) => {
          if (manual) throw error;
          if (writerRetry !== retry) return;
          stopWriterRetry();
          report(error);
        })
        .finally(() => {
          if (writerRetry !== retry) return;
          retry.attempt = null;
          retry.delay = Math.min(30_000, retry.delay * 2);
          if (retry.pendingRelease) poll();
          else schedule();
        });
      if (manual) {
        state.loadingThread = true;
        changed();
      }
      return retry.attempt;
    }
    retry.released = opening?.released === true;
    if (opening?.watching) watching();
    else schedule();
    if (!opening || opening.released) watchWriter(id);
  }

  function watchWriter(id) {
    if (socket?.readyState === 1)
      socket.send(JSON.stringify({ method: "web/session/watchWriter", params: { threadId: id } }));
  }

  function attach(
    id,
    generation,
    peer,
    sideStorage = null,
    history = INITIAL_HISTORY,
    fromOrigin = null,
    writerProbe = null,
  ) {
    const account = catalogAccount;
    const direct = id && !sideStorage && id === scopedDirect && !fromOrigin;
    const reopening = !fromOrigin && frozenReceipt && hasLoadedHistory(id);
    // A returning reader needs the earlier turns in the first window.
    const initialPage = history === INITIAL_HISTORY && !sideStorage && !fromOrigin && restoringEarlierTurn?.(id)
      ? HISTORY : history;
    const sameVisit = () => selection === generation && socket === peer;
    let releasedResume = false;
    const current = () =>
      sameVisit() && (!(direct || fromOrigin || reopening || releasedResume) || account === catalogAccount);
    const parent = state.mainId;
    function verify(thread) {
      if (thread.id !== id)
        throw new Error("The daemon returned a different session.");
      if (fromOrigin?.destinationCwd !== undefined &&
          (thread.cwd !== fromOrigin.destinationCwd || thread.canAcceptDirectInput !== true))
        throw new Error("The new session did not confirm the reviewed working directory.");
      if (fromOrigin && (fromOrigin.removed || (fromOrigin.kind !== "side" && !activeOriginSession(thread))))
        throw new Error(
          `The ${fromOrigin.kind} session is no longer available.`,
        );
      if (sideStorage === "attached" && thread.attachedToThreadId !== parent)
        throw new Error(
          "The side conversation belongs to a different session.",
        );
      if (
        sideStorage === "temporary" &&
        (!thread.ephemeral || thread.forkedFromId !== parent)
      )
        throw new Error(
          "The temporary conversation belongs to a different session.",
        );
      if (!sideStorage && thread.attachedToThreadId)
        throw new Error("Open this side conversation from its main session.");
    }
    const job = Promise.resolve()
      .then(async () => {
        if (!current()) return;
        if (!fromOrigin && subscription && subscription !== id) {
          const leaving = request("thread/unsubscribe", {
            threadId: subscription,
          });
          subscription = null;
          if (!id) return leaving;
          // The daemon orders requests for the same thread. A different thread can resume immediately.
          leaving.catch((error) => {
            if (peer === socket) report(error);
          });
        }
        if (!id || !current()) return;
        if (direct && !reopening) {
          const message = await savedRootOpening(id, peer, current);
          if (!current()) return;
          directAccount = account;
          if (message) {
            state.openingMessage = message;
            changed();
          }
        }
        const earlyResume = direct && !reopening && bootResume?.threadId === id ? bootResume : null;
        let release;
        function show(thread, page, readOnlyNotice = null) {
          verify(thread);
          state.openingMessage = null;
          const archivedPath = archivedRoot && thread.path?.replaceAll("\\", "/").startsWith(archivedRoot);
          if ((writerProbe || releasedResume) && (thread.archived || thread.ephemeral || archivedPath))
            throw new Error("This session is no longer available for writing.");
          if (singleThreadId && archivedPath) {
            if (sideStorage)
              throw new Error("This side conversation was archived.");
            unavailable("This session was archived.", "archived");
            return;
          }
          if (fromOrigin || reopening) {
            if (
              !Array.isArray(page?.data) ||
              page.data.some(
                (turn) =>
                  !turn?.id ||
                  !Array.isArray(turn.items) ||
                  turn.items.some(
                    (item) => !item?.id || typeof item.type !== "string",
                  ),
              ) ||
              !(page.nextCursor === null || typeof page.nextCursor === "string")
            )
              throw new Error(
                `The daemon did not return a valid ${fromOrigin?.kind ?? "session"} history.`,
              );
          }
          if (fromOrigin) {
            if (fromOrigin.kind === "side") rememberDepartingPreToolCheck();
            generation = ++selection;
            if (fromOrigin.kind !== "side") setMain(id);
            clearThread();
            state.selectedId = id;
            subscription = readOnlyNotice ? null : id;
            activeSideStorage = sideStorage;
            if (sideStorage) state.sideStorage = sideStorage;
            state.error = state.sessionUnavailable = null;
            fromOrigin.opened = true;
            if (fromOrigin.wasAttached && fromOrigin.previous !== id)
              request("thread/unsubscribe", {
                threadId: fromOrigin.previous,
              }).catch(() => {});
          }
          if (reopening) {
            if (writerProbe) {
              beforeSavedHistoryReplaced?.();
              generation = ++selection;
            }
            const settings = openingSettings;
            clearThread();
            openingSettings = settings;
            state.error = null;
          }
          if (readOnlyNotice) {
            state.error = readOnlyNotice;
            frozenReceipt = true;
            // Stored spawned threads omit the live input capability until resume succeeds.
            if (readOnlyNotice === ACTIVE_WRITER_NOTICE && retrySessionWriter &&
                !thread.ephemeral && !thread.archived && !archivedPath && thread.canAcceptDirectInput !== false)
              waitForWriter(id, release);
          }
          state.thread = {
            ...thread,
            ...((fromOrigin || readOnlyNotice || ((reopening || releasedResume) && thread.source?.subAgent?.thread_spawn)) && {
              canAcceptDirectInput: !readOnlyNotice && thread.canAcceptDirectInput === true,
            }),
            isPinned: threadIsPinned(thread),
          };
          if (account === catalogAccount)
            updateCatalogModel(id, { ...thread, ...openingSettings });
          if (filePreviewOnly) {
            if (openingSettings) {
              applySettings(openingSettings);
              openingSettings = null;
            }
            return;
          }
          if (
            resumed &&
            !readOnlyNotice &&
            !sideStorage &&
            (history === INITIAL_HISTORY || reopening)
          )
            modelRestoreSelection = selection;
          olderCursor = page.nextCursor;
          rememberSavedPage(page, undefined);
          const recent = page.data.toReversed().map(safeTurn);
          state.turns = thread.historyMode === "legacy" ? markLegacyAttempts(recent, legacySearchAnchors) : recent;
          const latest = recent[0];
          if (!singleThreadId && !sideStorage && !readOnlyNotice && history === INITIAL_HISTORY &&
              thread.historyMode === "paginated" && thread.status?.type === "idle" && page.nextCursor === null &&
              recent.length === 1 && latest.itemsView === "full" && latest.status === "completed" &&
              Array.isArray(latest.items) && latest.items.length <= CATALOG_ITEM_PAGE_SIZE)
            openingPreview = { id, version: version(thread), turn: latest };
          restoreWorktreeCommand(state.turns);
          loadedHistoryAccount = account;
          if (state.thread.canAcceptDirectInput !== false) unconfirmed.delete(id);
          state.activeTurnId = readOnlyNotice
            ? null
            : state.turns.findLast((turn) => turn.status === "inProgress")?.id ?? null;
          checkLegacyTail = !matchingBuilds && !olderCursor && thread.historyMode === "legacy" && legacyHasLiveTurn();
          state.hasOlderTurns = Boolean(olderCursor || checkLegacyTail);
          state.loadingThread = false;
          const linked = !reopening && account === catalogAccount && matchingBuilds && turnLocationSupported &&
            !thread.ephemeral && !thread.archived && !archivedPath && (!sideStorage || sideStorage === "attached") &&
            (!readOnlyNotice || direct) && linkedTurn?.(id, parent);
          const earlier = linked && olderCursor && !recent.some(turn => turn.id === linked);
          if (linked && !readOnlyNotice && (earlier || thread.historyMode === "legacy")) {
            const prepared = earlyResume?.location;
            const promise = prepared?.turnId === linked ? prepared.promise :
              request("thread/turns/locate", { threadId: id, turnId: linked }, undefined, AbortSignal.timeout(READ_TIMEOUT_MS));
            promise.catch(() => {});
            linkedLocation = { ...prepared, turnId: linked, promise, current: sessionVisit(id) };
          }
          if (openingSettings) {
            const settings = openingSettings;
            openingSettings = null;
            applySettings(settings);
          } else {
            resolveDefaultEffort();
          }
          hydrateContext();
          hydrateGoal();
          loadAutoAnswer();
          changed();
          refreshRecentSides(true);
          const remaining = HISTORY.limit - page.data.length;
          const prefetchOlder = olderCursor && remaining > 0 &&
            (thread.historyMode !== "paginated" || recent.length !== 1 || latest.items.length < INITIAL_HISTORY_ITEM_BUDGET);
          if (!earlier && (prefetchOlder || checkLegacyTail)) {
            const cursor = olderCursor;
            discardInitialPage();
            initialHistory = new Promise((done) => {
              function read() {
                if (!current() || olderCursor !== cursor) return done();
                loadOlderTurns(Math.max(1, remaining))
                  .catch((error) => {
                    if (current()) report(error);
                  })
                  .then(done);
              }
              initialPageTask = { read, done, paginated: thread.historyMode === "paginated" };
              resumeVisibleHistory();
            });
          }
        }
        let resumed = false;
        async function resume(warmSide, startup) {
          // Install the snapshot at its frame boundary, before dispatching any subsequent delta.
          const projection = conversationPage(initialPage, sideStorage);
          if (startup) {
            bootResume = null;
            startup.resolve();
          }
          await request(
            warmSide ? "web/sideConversation/resume" : "thread/resume",
            warmSide ? {
              threadId: parent, sideThreadId: id,
              projectItems: projection.webSavedImages === true,
            } : {
              threadId: id,
              excludeTurns: true,
              ...(!filePreviewOnly && { initialTurnsPage: projection }),
            },
            (result) => {
              if (socket !== peer || ((direct || fromOrigin || reopening || releasedResume) && account !== catalogAccount)) return;
              if (!current() || (fromOrigin && !fromOrigin.current())) {
                // A successful resume subscribes even when the user has already selected another thread.
                if (
                  (state.selectedId !== id || removed) &&
                  (!openingOrigin ||
                    openingOrigin === fromOrigin ||
                    openingOrigin.id !== id)
                )
                  request("thread/unsubscribe", { threadId: id }).catch(
                    (error) => {
                      if (peer === socket) report(error);
                    },
                  );
                return;
              }
              if (warmSide && !fromOrigin.checked)
                throw new Error("The side conversation was not confirmed.");
              if (!fromOrigin) subscription = id;
              resumed = true;
              if (!filePreviewOnly && !result.initialTurnsPage)
                throw new Error(
                  "The daemon did not return a live session snapshot.",
                );
              show(sessionMetadata(result), result.initialTurnsPage);
              if (!filePreviewOnly && current()) {
                receiptReads.delete(id);
                loadSelectedReceipt(id, generation, peer);
                const queue = refreshQueue(id);
                if (sideStorage === "temporary") {
                  // The bridge finishes replaying this side before answering its queue read.
                  queue.then(() => {
                    if (
                      current() &&
                      account === catalogAccount &&
                      state.temporarySideId === id
                    ) {
                      state.temporaryReplayComplete = true;
                      changed();
                    }
                  });
                }
              }
            },
            undefined,
            startup ? handshake.resumeId : undefined,
          );
        }
        try {
          await resume(fromOrigin?.kind === "side", earlyResume);
        } catch (error) {
          if (!current()) return;
          if (resumed) {
            if (subscription === id || fromOrigin) {
              if (subscription === id) subscription = null;
              request("thread/unsubscribe", { threadId: id }).catch(() => {});
            }
            throw error;
          }
          const busyWriter = error.message === `thread ${id} already has an active writer`;
          if (sideStorage && /\bis archived\b/i.test(error.message))
            throw error;
          if (sideStorage === "temporary") throw error;
          if (fromOrigin) {
            const savedSide = fromOrigin.kind === "side" && fromOrigin.checked;
            const savedParent = fromOrigin.kind === "parent" &&
              (unloadedManagedAgent(error) || (busyWriter && daemonVersionAtLeast(daemonVersion, 168)));
            if (!savedSide && !savedParent) throw error;
            if (!fromOrigin.current() || (fromOrigin.verifyRead && !(await fromOrigin.verifyRead()))) return;
          }
          if (
            singleThreadId &&
            !sideStorage &&
            /\bis archived\b/i.test(error.message)
          ) {
            unavailable("This session was archived.", "archived");
            return;
          }
          const draining = serverDraining(error);
          if (writerProbe?.pendingRelease && (busyWriter || error.code === -32001)) return;
          if (writerProbe && (!writerProbe.refresh || draining)) {
            // The daemon can reject a resume before checking the writer lease.
            if (error.code === -32001) return;
            if (busyWriter) {
              writerProbe.released = false;
              watchWriter(id);
              return;
            }
            if (!draining) throw error;
            if (error.data?.queueDuringDrain !== true || (!matchingBuilds && !writerProbe.released)) return;
            stopWriterRetry();
          }
          // A separate daemon may hold the writer lease while the saved transcript remains readable.
          receiptReads.delete(id);
          // Freeze the receipt before loading history so it cannot describe a later, unseen result.
          let member = false;
          if (draining && sideStorage !== "temporary") {
            const owner = sideStorage === "attached" ? parent : null;
            member = await drainQueueMember(id, peer, owner);
            if (!current() || account !== catalogAccount) return;
            if (!member) {
              onQueueSnapshot(id, null, false);
              throw new Error("This saved session is unavailable for the current account.");
            }
          }
          const metadata = await readThread(id);
          if (!current() || (draining && account !== catalogAccount) || (fromOrigin && !fromOrigin.current())) return;
          verify(metadata.thread);
          const archived = archivedRoot && metadata.thread.path?.replaceAll("\\", "/").startsWith(archivedRoot);
          const queueable = member && error.data?.queueDuringDrain === true && !writerRetry && !filePreviewOnly &&
            metadata.thread.ephemeral === false && metadata.thread.archived !== true && !archived &&
            canAcceptCatalogInput(metadata.thread);
          // Expose the verified queue while history loads. Other actions still require a writer.
          const earlyQueue = queueable && !fromOrigin && !reopening;
          if (earlyQueue) {
            state.thread = { ...sessionMetadata(metadata), canAcceptDirectInput: false };
            drainQueueVisit = { id, account, restoring: {} };
            void refreshQueue(id);
            changed();
          }
          const watchOpening = busyWriter && retrySessionWriter && !filePreviewOnly && !writerProbe && !reopening &&
            (!fromOrigin || fromOrigin.kind === "side") && !metadata.thread.ephemeral && !metadata.thread.archived &&
            !archived && metadata.thread.canAcceptDirectInput !== false;
          if (watchOpening) {
            release = { id };
            release.ready = new Promise(resolve => { release.notify = resolve; });
            openingWriter = release;
            watchWriter(id);
          }
          const historyRead = filePreviewOnly ? null :
            request("thread/turns/list", { threadId: id, ...conversationPage(initialPage, sideStorage) });
          let page;
          try {
            // Resume immediately when the owner leaves during a slow saved-history read.
            if (release && await Promise.race([historyRead, release.ready]) === release &&
                openingWriter === release && current() && account === catalogAccount &&
                (!fromOrigin || fromOrigin.current()) && !globalThis.document?.hidden) {
              releasedResume = true;
              try {
                await resume(false);
                return;
              } catch (retryError) {
                if (resumed) {
                  if (!fromOrigin && subscription === id) subscription = null;
                  request("thread/unsubscribe", { threadId: id }).catch(() => {});
                  throw retryError;
                }
                if (retryError.message !== error.message && retryError.code !== -32001 && !serverDraining(retryError))
                  throw retryError;
              }
            }
            page = await historyRead;
          } finally {
            if (openingWriter === release) openingWriter = null;
          }
          if (!current() || ((draining || watchOpening) && account !== catalogAccount) || (fromOrigin && (!fromOrigin.current() || (fromOrigin.verifyRead && !(await fromOrigin.verifyRead())))))
            return;
          if (busyWriter && writerProbe?.pendingRelease) return;
          const lostWriter = earlyQueue && !drainQueueVisit && drainingPeer === peer;
          show(
            {
              ...sessionMetadata(metadata),
              readState: readReceipt(metadata.readState),
            },
            page,
            busyWriter || lostWriter ? ACTIVE_WRITER_NOTICE : `Opened read-only. ${error.message || "Live session access is unavailable."}`,
          );
          if (member && !state.sessionUnavailable && state.thread?.id === id) {
            if (queueable && !lostWriter && drainingPeer === peer) {
              drainQueueVisit ??= { id, account };
              state.error = null;
            }
            if (drainQueueVisit?.restoring) {
              const { snapshot } = drainQueueVisit.restoring;
              delete drainQueueVisit.restoring;
              if (!queueRead?.current()) onQueueSnapshot(id, snapshot);
            } else {
              void refreshQueue(id);
            }
          }
        }
      })
      .catch((error) => {
        if (!current()) return;
        if (drainQueueVisit?.restoring) {
          queueRead = null;
          leaveDrainQueue();
          state.queued = [];
          state.queueReadFailed = false;
          state.queueStartingId = null;
          onQueueSnapshot(id, null);
        }
        if (fromOrigin || reopening) throw error;
        state.openingMessage = null;
        if (!singleThreadId || sideStorage) {
          state.threadLoadError = error.message;
          throw error;
        }
        unavailable(error.message);
      })
      .finally(() => {
        if (writerProbe && !writerProbe.refresh) return;
        if (!sameVisit() || (fromOrigin && (!current() || !fromOrigin.opened))) return;
        state.loadingThread = false;
        changed();
      });
    return job;
  }

  function selectThread(id, sideStorage = null) {
    rememberDepartingPreToolCheck();
    state.sessionUnavailable = null;
    selection++;
    clearThread();
    state.selectedId = id;
    activeSideStorage = sideStorage;
    state.error = null;
    state.loadingThread = Boolean(id);
    const visit = selection;
    if (!sideStorage && id && state.connection === "connected" && catalogRow(id)) {
      catalogOpeningVisit = visit;
      previewAfterSelection = visit;
    }
    changed();
    if (state.connection !== "connected") return Promise.resolve();
    const opening = attach(id, selection, socket, sideStorage);
    if (previewAfterSelection === visit) {
      const release = () => {
        if (previewAfterSelection !== visit) return;
        previewAfterSelection = undefined;
        loadPreviews();
      };
      opening.then(release, release);
    }
    return opening;
  }

  let revertingHistory;
  function refreshRevertedHistory(id, fromNotification = false) {
    if (
      fromNotification &&
      revertingHistory?.generation === selection &&
      revertingHistory.awaitingNotification
    ) {
      revertingHistory.awaitingNotification = false;
      return;
    }
    const generation = ++selection;
    const refresh = (revertingHistory = {
      generation,
      awaitingNotification: !fromNotification,
    });
    const thread = state.thread,
      turns = state.turns;
    clearThread();
    // Keep this same-session snapshot on screen until its replacement is ready.
    state.thread = thread;
    state.turns = turns;
    state.loadingThread = true;
    changed();
    void attach(id, generation, socket, activeSideStorage, HISTORY)
      .catch((error) => {
        if (selection !== generation) return;
        state.thread = null;
        state.turns = [];
        report(error);
      })
      .finally(() => {
        if (revertingHistory === refresh) revertingHistory = null;
      });
  }

  function checkedOpeningMessage(id, result) {
    if (result?.threadId !== id) throw new Error("This saved session is unavailable for the current account.");
    return typeof result.message === "string" ? result.message : "";
  }

  async function savedRootOpening(id, peer, current) {
    if (savedOpeningSupported) {
      const opening = bootOpening?.threadId === id ? bootOpening.promise : null;
      bootOpening = null;
      return opening ?? checkedOpeningMessage(id, await request("web/session/opening", { threadId: id, preview: false }));
    }
    // Older servers may ignore an unfamiliar filter. Require the release that added account scoping.
    if (!daemonVersionAtLeast(daemonVersion, 170))
      throw new Error("This daemon cannot verify the saved session’s account.");
    for (const sourceKinds of [[], [...NAMED_SOURCES, "unknown"]]) {
      if (verifyLoadedMembership) {
        const page = await listIdPage([id], peer, sourceKinds);
        if (!current()) return;
        if (page && page.data.some(row => row.id === id && visibleThread(row) && row.archived !== true)) return "";
        if (page) continue;
      }
      const cursors = new Set();
      let cursor;
      do {
        const page = await request("thread/list", { currentAccountOnly: true, archived: false,
          modelProviders: [], sourceKinds, useStateDbOnly: true, limit: 100, cursor }, undefined,
          AbortSignal.timeout(READ_TIMEOUT_MS));
        if (!current()) return;
        if (!Array.isArray(page?.data)) break;
        if (page.data.some(row => row.id === id && visibleThread(row) && row.archived !== true)) return "";
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) break;
        cursors.add(cursor);
      } while (typeof cursor === "string" && cursor.length);
    }
    throw new Error("This saved session is unavailable for the current account.");
  }

  function openThread(id, sideId = null, direct = false) {
    if (singleThreadId && id !== singleThreadId)
      return Promise.reject(new Error(fixedWindow));
    if (removed) return Promise.reject(new Error(state.sessionUnavailable));
    if (bootResume && (bootResume.threadId !== id || sideId || !direct)) {
      bootResume.resolve();
      bootResume = null;
      socket?.close();
    }
    if (decisionCheck?.run) stopDecisionCheck();
    if (unreadCheck?.run) stopUnreadSearch();
    scopedDirect = id && !sideId && direct && verifyDirectSession ? id : null;
    directAccount = null;
    const previous =
      daemonVersion &&
      !daemonVersionAtLeast(daemonVersion, 168) &&
      !sideId &&
      id &&
      state.mainId === state.selectedId &&
      subscription === state.selectedId &&
      historyAvailability(state.selectedId) === "online" &&
      activeOriginSession(state.thread)
        ? state.selectedId
        : null;
    const warmSide = sideId && uuid.test(sideId) && sideId !== id && sideResumeSupported &&
      socket?.readyState === 1 && state.mainId === id && subscription === state.selectedId &&
      state.thread?.id === subscription && !state.loadingThread && !frozenReceipt;
    setMain(id);
    sideOpen = null;
    state.creatingSide = false;
    if (warmSide) return openSide("reuse", sideId);
    if (sideId !== null) {
      selection++;
      clearThread();
      state.selectedId = sideId;
      activeSideStorage = null;
      state.loadingThread = true;
      state.error = state.sideError = state.sessionUnavailable = null;
      changed();
      if (!id || !uuid.test(sideId) || id === sideId) {
        state.loadingThread = false;
        state.sideError = "Invalid side conversation.";
        changed();
        return Promise.reject(new Error(state.sideError));
      }
      if (state.connection !== "connected") return Promise.resolve();
      return openSide("reuse", sideId, "", [], true);
    }
    state.sideError = null;
    const open = selectThread(id);
    previousAttachedId = previous;
    return open;
  }

  async function prepareTerminalSession(threadId) {
    if (selection !== newThreadSelection || threadId !== state.selectedId || threadId !== state.thread?.id ||
        state.thread.ephemeral || state.thread.attachedToThreadId)
      return null;
    const peer = socket, account = catalogAccount, visit = selection;
    let result;
    try {
      result = await request("web/terminal/prepareSession", { threadId });
    } catch (error) {
      if (error.code !== -32601) throw error;
    }
    if (peer !== socket || account !== catalogAccount || visit !== selection)
      throw new Error("The selected session changed. Open the terminal again.");
    return exactSessionId(result?.ticket);
  }

  async function createSession(
    cwd,
    { forkFrom, lastTurnId, beforeTurnId, summary, projectId } = {},
  ) {
    if (singleThreadId) throw new Error(fixedWindow);
    if (state.connection !== "connected")
      throw new Error("Wait for Codex to connect.");
    const peer = socket,
      account = catalogAccount;
    const generation = ++selection;
    const previous = state.selectedId;
    const current = () =>
      socket === peer && selection === generation && catalogAccount === account;
    state.loadingThread = true;
    state.error = null;
    changed();
    const job = (creating?.job ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (!current()) return null;
        const oldSubscription = subscription;
        let id,
          adopted = false;
        await request(
          forkFrom ? "thread/fork" : "thread/start",
          forkFrom
            ? {
                threadId: forkFrom,
                ...(lastTurnId !== undefined && { lastTurnId }),
                ...(beforeTurnId !== undefined && { beforeTurnId }),
                excludeTurns: true,
              }
            : {
                ...(cwd?.trim() && { cwd }),
                ...(projectId && { projectId }),
                ...(summary && {
                  config: { model_reasoning_summary: summary },
                }),
              },
          (result) => {
            const thread = sessionMetadata(result);
            id = thread.id;
            if (!current()) return;
            adopted = true;
            clearThread();
            if (!forkFrom) newThreadSelection = generation;
            setMain(id);
            activeSideStorage = null;
            subscription = id;
            listing?.created.set(id, thread);
            state.selectedId = id;
            state.thread = {
              ...thread,
              isPinned: threadIsPinned(thread),
            };
            loadedHistoryAccount = account;
            replaceCatalogRows(
              orderRows([
                state.thread,
                ...state.threads.filter((row) => row.id !== id),
              ]),
            );
            state.loadingThread = false;
            resolveDefaultEffort();
            hydrateContext();
            hydrateGoal();
            loadAutoAnswer();
            loadSelectedReceipt(id, generation, peer);
            changed();
          },
        );
        const release = adopted ? oldSubscription : id;
        if (
          peer === socket &&
          release &&
          release !== subscription &&
          release !== state.selectedId
        )
          await request("thread/unsubscribe", { threadId: release }).catch(
            (error) => {
              if (current()) report(error);
            },
          );
        if (adopted && forkFrom && current() && state.selectedId === id) {
          let page;
          try {
            page = await request("thread/turns/list", {
              threadId: id,
              ...conversationPage(HISTORY),
            });
          } catch (error) {
            if (!current()) return null;
            report(
              new Error(
                `Fork created. Reopen this session to load its history. ${error.message}`,
              ),
            );
            return id;
          }
          if (current()) {
            rememberSavedPage(page, undefined);
            const snapshot = page.data.toReversed().map(safeTurn);
            for (const live of state.turns) {
              const i = snapshot.findLastIndex((turn) => turn.id === live.id);
              if (i === -1) snapshot.push(live);
              else snapshot[i] = mergeSavedTurn(snapshot[i], live);
            }
            state.turns = state.thread?.historyMode === "legacy" ? markLegacyAttempts(snapshot, legacySearchAnchors) : snapshot;
            restoreWorktreeCommand(state.turns);
            olderCursor = page.nextCursor;
            state.hasOlderTurns = Boolean(olderCursor);
            changed();
          }
        }
        return adopted && current() ? id : null;
      })
      .catch(async (error) => {
        if (!current()) return null;
        if ((lastTurnId !== undefined || beforeTurnId !== undefined) && state.selectedId === forkFrom) {
          // A rejected fork releases the bridge’s attachment to the parent.
          loadedHistoryAccount = null;
          try {
            await attach(forkFrom, generation, peer);
          } catch (resumeError) {
            if (!current()) return null;
            throw new Error(
              `${error.message} Could not reopen the original session. ${resumeError.message}`,
            );
          }
          if (!current()) return null;
        }
        throw error;
      })
      .finally(() => {
        if (creating?.job === job) creating = null;
        if (current() && state.selectedId === previous) {
          state.loadingThread = false;
          changed();
        }
      });
    creating = { generation, job };
    return job;
  }

  async function renameSession(name, id = state.selectedId) {
    guardTarget(id);
    if (!id || !name.trim()) throw new Error("Enter a session name.");
    await request("thread/name/set", { threadId: id, name: name.trim() });
    notify("thread/name/updated", { threadId: id, threadName: name.trim() });
  }

  function threadIsPinned(thread) {
    return Boolean(pinnedSectionId && thread.section?.id === pinnedSectionId) ||
      Boolean(devicePins?.ready && devicePins.ids.has(thread.id) && hasCatalogMembership(thread.id));
  }

  async function editLocalPins(local, update) {
    let edited;
    await editDevicePins(local.scope, ids => {
      if (devicePins !== local || !local.scope) throw new Error(PINS_CHANGED);
      const next = update(ids);
      edited = next !== ids;
      return next;
    });
    if (devicePins !== local) return;
    if (edited && local.channel) {
      try { local.channel.postMessage(null); }
      catch { local.channel.close(); local.channel = null; }
    }
    try { await reloadDevicePins(local); }
    catch { throw new Error("The change was saved on this device. Refresh the session list to confirm the order."); }
  }

  async function setPinned(pinned, threadId = state.selectedId) {
    guardTarget(threadId);
    if (!threadId || !pinnedSectionId)
      throw new Error("Select a session to pin or unpin.");
    const target = pinTarget(threadId);
    if (target === "unavailable") throw new Error("Pinning is unavailable for this account.");
    if (target === "device") {
      return editLocalPins(devicePins, ids => {
        if (pinTarget(threadId) !== "device") throw new Error(PINS_CHANGED);
        if (pinned) return ids.includes(threadId) ? ids : [...ids, threadId];
        return ids.filter(id => id !== threadId);
      });
    }
    if (!pinned && !devicePins) loadDevicePinScope(true);
    const local = devicePins;
    const sectionId = pinned ? pinnedSectionId : null;
    const peer = socket,
      account = catalogAccount;
    const batch = sessionBatch?.deferredPinNotes.has(threadId)
      ? sessionBatch
      : null;
    await request("thread/section/move", { threadId, sectionId });
    if (
      peer === socket &&
      account === catalogAccount &&
      (!batch || batch.deferredPinNotes.has(threadId))
    ) {
      notify("thread/section/changed", { threadId, sectionId }, true);
    }
    if (!pinned && local && devicePins === local) {
      await local.loading;
      if (devicePins === local && local.scope && peer === socket && account === catalogAccount) {
        try {
          await editLocalPins(local, ids => ids.includes(threadId) ? ids.filter(id => id !== threadId) : ids);
        } catch (error) {
          throw new Error(`Shared pin removed. ${error.message}`);
        }
      }
    }
  }

  function pinnedEndpoints(threadId) {
    if (!socket || catalogPeer !== socket || !pinOrder.includes(threadId))
      return {};
    const target = pinTarget(threadId);
    if (target === "unavailable") return {};
    const pins = devicePins?.ids.size ? pinOrder.filter(id => pinTarget(id) === target) : pinOrder;
    return { first: pins[0], last: pins.at(-1), count: pins.length };
  }

  function reorderedPins(pins, id, target, placement) {
    const index = pins.indexOf(id);
    if (index < 0) throw new Error(PINS_CHANGED);
    const others = pins.filter(pin => pin !== id);
    let next = placement === "top" ? 0 : others.length;
    if (placement === "before" || placement === "after") {
      next = others.indexOf(target);
      if (next < 0) throw new Error(PINS_CHANGED);
      if (placement === "after") next++;
    }
    if (index === next) return pins;
    others.splice(next, 0, id);
    return others;
  }

  async function movePinned(threadId, targetId, placement) {
    const endpoint = placement === "top" || placement === "bottom";
    if (
      singleThreadId ||
      !pinnedSectionId ||
      state.connection !== "connected" ||
      !threadId ||
      (!endpoint && (!targetId || !["before", "after"].includes(placement)))
    )
      throw new Error("Select pinned sessions to reorder.");
    if (!endpoint && threadId === targetId) return false;
    const target = pinTarget(threadId);
    if (target === "unavailable" || (!endpoint && pinTarget(targetId) !== target))
      throw new Error("Choose two pins saved in the same place.");
    if (target === "device") {
      let moved = false;
      await editLocalPins(devicePins, ids => {
        if (pinTarget(threadId) !== "device" ||
            (!endpoint && (!hasCatalogMembership(targetId) || pinTarget(targetId) !== "device")))
          throw new Error(PINS_CHANGED);
        const ordered = reorderedPins(ids, threadId, targetId, placement);
        moved = ordered !== ids;
        return ordered;
      });
      return moved;
    }
    const peer = socket,
      account = catalogAccount,
      revision = pinRevision;
    const rows = await listPins();
    const pins = rows?.map(row => row.id);
    if (
      socket !== peer ||
      account !== catalogAccount ||
      revision !== pinRevision ||
      !pins
    )
      throw new Error(PINS_CHANGED);
    const ordered = reorderedPins(pins, threadId, targetId, placement);
    if (ordered === pins) return false;
    const beforeThreadId = ordered[ordered.indexOf(threadId) + 1];
    await request("thread/section/move", {
      threadId,
      sectionId: pinnedSectionId,
      ...(beforeThreadId && { beforeThreadId }),
    });
    if (socket !== peer || account !== catalogAccount)
      throw new Error("Reconnect to confirm the pinned order.");
    pinRevision++;
    await refresh(true);
    return true;
  }

  async function archiveSession(id = state.selectedId) {
    if (singleThreadId) throw new Error(fixedWindow);
    if (!id) throw new Error("Select a session first.");
    if (
      id !== state.mainId &&
      (id === state.selectedId ||
        state.sideChats.some((chat) => chat.id === id))
    )
      return archiveSideConversation(state.mainId, id);
    guardTarget(id);
    const archive = beginArchive();
    try {
      await archiveCatalogRow(id, archive);
      await refresh();
    } finally {
      archive.ready = true;
      changed();
    }
  }

  function beginArchive(previous) {
    const ids =
      previous && previous === recentArchive && !previous.restoring
        ? previous.ids
        : [];
    recentArchive = { ids: new Map(ids), ready: false, restoring: false };
    changed();
    return recentArchive;
  }

  async function archiveCatalogRow(id, archive) {
    const peer = socket,
      account = catalogAccount;
    const row = catalogRow(id);
    if (row && visibleThread(row) && row.threadSource !== "tui_side_chat")
      archive.ids.set(id, listedSource(row, SOURCES[1]) ? SOURCES[1] : []);
    try {
      await request("thread/archive", { threadId: id });
    } catch (error) {
      archive.ids.delete(id);
      throw error;
    }
    if (peer !== socket || account !== catalogAccount) return;
    invalidateArchiveRestores(id);
    listing?.archived.add(id);
    filterPage.checked.delete(id);
    removeCatalogSearchHit(id);
    replaceCatalogRows(state.threads.filter((row) => row.id !== id));
    historyChanged = true;
    if (state.selectedId === id) await openThread(null);
    else changed();
  }

  async function openInTmux(threadId, sessionId) {
    guardTarget(threadId);
    return request("web/tmux/open", { threadId, sessionId });
  }

  async function runSessionBatch(
    ids,
    action,
    tmuxSessionId,
    receipts,
    previousArchive,
  ) {
    if (singleThreadId) throw new Error(fixedWindow);
    if (sessionBatch) throw new Error("Another bulk action is in progress.");
    if (state.connection !== "connected" || !socket || catalogPeer !== socket)
      throw new Error("Wait for the session catalog to reconnect.");
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.some((id) => typeof id !== "string" || !id.trim())
    )
      throw new Error("Select sessions from the catalog first.");
    const mark =
      action === "mark-read"
        ? "read"
        : action === "mark-unread"
          ? "unread"
          : null;
    if (!mark && !["pin", "unpin", "archive", "tmux"].includes(action))
      throw new Error("Unknown bulk session action.");
    const pin = action === "pin" || action === "unpin";
    if (pin && !pinnedSectionId)
      throw new Error("The pinned section is unavailable.");
    if (
      action === "tmux" &&
      (typeof tmuxSessionId !== "string" || !tmuxSessionId.trim())
    )
      throw new Error("Choose a tmux session first.");
    function catalogTarget(id) {
      const row = catalogRow(id);
      return row &&
        visibleThread(row) &&
        row.threadSource !== "tui_side_chat" &&
        (state.selectedId !== id || state.mainId === id) &&
        !state.sideChats.some((chat) => chat.id === id)
        ? row
        : null;
    }
    const targets = new Set(ids);
    const allowed = new Set([...targets].filter(catalogTarget));
    const parents = new Map(
      state.threads.map((row) => [row.id, row.parentThreadId]),
    );
    const requestedArchives = new Set();
    function actedOnAncestor(id) {
      const visited = new Set();
      for (
        let parent = parents.get(id);
        parent && !visited.has(parent);
        parent = parents.get(parent)
      ) {
        if (requestedArchives.has(parent)) return true;
        visited.add(parent);
      }
      return false;
    }
    const batch = {
      peer: socket,
      account: catalogAccount,
      action,
      targets,
      archived: new Set(),
      deferredPinNotes: new Set(),
      deferRefresh: pin || action === "archive",
      refreshRequested: false,
    };
    const current = () =>
      socket === batch.peer &&
      catalogAccount === batch.account &&
      state.connection === "connected";
    const result = { succeeded: [], skipped: [], failed: [] };
    sessionBatch = batch;
    const archive = action === "archive" && beginArchive(previousArchive);
    try {
      for (const id of batch.targets) {
        if (!current()) {
          result.failed.push({
            id,
            message: "Not attempted because the connection or account changed.",
          });
          continue;
        }
        const row = allowed.has(id) && catalogTarget(id);
        if (allowed.has(id) && action === "archive" && batch.archived.has(id)) {
          result.skipped.push(id);
          continue;
        }
        if (!row) {
          result.failed.push({
            id,
            message: "This session is no longer available in the catalog.",
            ...(mark && { retryable: false }),
          });
          continue;
        }
        if (pin && row.isPinned === (action === "pin")) {
          result.skipped.push(id);
          continue;
        }
        try {
          if (mark) {
            const seen = receipts?.get(id);
            if (!seen || !row.readState) {
              result.failed.push({
                id,
                message: "Read state is unavailable for this session.",
                retryable: false,
              });
              continue;
            }
            if (Boolean(seen.firstUnread) !== (mark === "read")) {
              result.skipped.push(id);
              continue;
            }
            await markCatalogRead(id, mark, seen.revision);
          } else if (pin) {
            batch.deferredPinNotes.add(id);
            await setPinned(action === "pin", id);
          } else if (action === "archive") {
            if (actedOnAncestor(id)) {
              // The daemon acknowledges a parent's archive before broadcasting the affected child IDs.
              const { data } = await request("thread/list", {
                includedThreadIds: [id],
                archived: true,
                currentAccountOnly: true,
                sourceKinds: NAMED_SOURCES,
                modelProviders: [],
                useStateDbOnly: true,
                limit: 1,
              });
              if (!current())
                throw new Error(
                  "Not attempted because the connection or account changed.",
                );
              if (batch.archived.has(id) || data.some((row) => row.id === id)) {
                result.skipped.push(id);
                continue;
              }
              if (!catalogTarget(id))
                throw new Error(
                  "This session is no longer available in the catalog.",
                );
            }
            await archiveCatalogRow(id, archive);
            requestedArchives.add(id);
          } else await openInTmux(id, tmuxSessionId);
          result.succeeded.push(id);
        } catch (error) {
          if (action === "archive" && batch.archived.has(id))
            result.skipped.push(id);
          else
            result.failed.push({
              id,
              message: error.message || "The session action failed.",
              ...(mark &&
                catalogTarget(id)?.readState?.revision !==
                  receipts?.get(id)?.revision && { retryable: false }),
            });
        }
      }
      if (
        batch.deferRefresh &&
        (result.succeeded.length || batch.refreshRequested) &&
        current()
      ) {
        // A pre-existing listing may have sampled the old section positions.
        if (listing) await listing.promise.catch(() => {});
        batch.deferRefresh = false;
        if (current()) await refresh().catch(report);
      }
      return result;
    } finally {
      sessionBatch = null;
      if (archive) {
        archive.ready = true;
        changed();
      }
    }
  }

  async function restoreSession(threadId, refreshList = true) {
    if (singleThreadId || filePreviewOnly) throw new Error(fixedWindow);
    const restore = { id: threadId };
    restoringArchives.add(restore);
    try {
      await request("thread/unarchive", { threadId });
      // Later lifecycle events already updated the picker and Undo.
      if (!restoringArchives.has(restore)) return false;
      forgetArchived(threadId);
      filterPage.checked.delete(threadId);
      historyChanged = true;
      if (refreshList) refresh().catch(report);
      return true;
    } finally {
      restoringArchives.delete(restore);
    }
  }

  async function undoArchive(archive) {
    if (
      !archive ||
      archive !== recentArchive ||
      !archive.ready ||
      archive.restoring
    )
      return;
    archive.restoring = true;
    archive.error = "";
    changed();
    let restored = 0;
    try {
      for (const [id, sources] of archive.ids) {
        if (archive !== recentArchive) return;
        try {
          if (verifyLoadedMembership && acceptsListIds) {
            const page = await listIdPage([id], socket, sources, null, request, true);
            if (archive !== recentArchive) return;
            if (!archive.ids.has(id)) continue;
            if (!page)
              throw new Error("Codex could not verify this archived session.");
            const [row] = page.data;
            if (
              !row ||
              !visibleThread(row) ||
              row.archived === false ||
              row.threadSource === "tui_side_chat" ||
              (row.source != null && !listedSource(row, sources))
            ) {
              archive.ids.delete(id);
              continue;
            }
          }
          await restoreSession(id, false);
          restored++;
        } catch (error) {
          archive.error ||=
            error.message || "The session could not be restored.";
        }
      }
      if (restored && archive === recentArchive) {
        if (listing) await listing.promise.catch(() => {});
        if (archive === recentArchive) await refresh().catch(report);
      }
      return archive === recentArchive ? restored : null;
    } finally {
      archive.restoring = false;
      if (archive === recentArchive) changed();
    }
  }

  function removeSide(id, removal) {
    removeCatalogSearchHit(id);
    const parent = state.mainId;
    const active = state.selectedId === id;
    const openingAnother = sideOpen && (sideOpen.childId ?? sideOpen.id) !== id;
    const attached =
      active &&
      activeSideStorage === "attached" &&
      state.thread?.id === id &&
      state.thread.attachedToThreadId === parent &&
      !state.loadingThread;
    archivedSides.add(id);
    recentSideEvent("thread/" + removal, { threadId: id });
    state.sideChats = state.sideChats.filter((chat) => chat.id !== id);
    if (state.availableSideId === id) {
      state.availableSideId = state.sideChats[0]?.id ?? null;
      nextSideCheck = 0;
    }
    clearQuestionDelivery(id);
    if (removal === "archived" && attached && !openingAnother) {
      const operation = sideArchives.get(id);
      if (operation) operation.returnedToMain = true;
      openThread(parent).catch((error) => {
        if (state.mainId === parent && state.selectedId === parent)
          report(error);
      });
      onSideArchived(parent, id);
    } else if (active) {
      // Deep links whose ownership is unconfirmed and deleted children stay read-only.
      if (!openingAnother) {
        selection++;
        sideGeneration++;
        sideProbe = sideOpen = sideList = null;
        sideListUpdates = null;
        state.creatingSide = state.sideLoading = false;
      }
      clearThread();
      activeSideStorage = null;
      state.loadingThread = false;
      state.sideError = `This side conversation was ${removal}.`;
      if (subscription === id) {
        subscription = null;
        request("thread/unsubscribe", { threadId: id }).catch(() => {});
      }
      changed();
    } else changed();
  }

  function archiveSideConversation(parentId, sideId) {
    if (
      !uuid.test(parentId) ||
      !uuid.test(sideId) ||
      sideId === parentId ||
      state.mainId !== parentId ||
      state.mainThread?.id !== parentId ||
      state.connection !== "connected" ||
      state.sessionUnavailable
    )
      return Promise.reject(
        new Error("Open the side conversation's main session first."),
      );
    const inFlight = sideArchives.get(sideId);
    if (inFlight) return inFlight.job;
    if (
      state.mainThread.canAcceptDirectInput === false ||
      state.thread?.canAcceptDirectInput === false
    )
      return Promise.reject(new Error("This session is read-only."));
    if (state.sideStorage !== "attached")
      return Promise.reject(
        new Error("Only saved side conversations can be archived."),
      );
    const active = state.selectedId === sideId;
    if (
      state.loadingThread ||
      state.thread?.id !== state.selectedId ||
      (state.selectedId !== parentId &&
        (activeSideStorage !== "attached" ||
          state.thread.attachedToThreadId !== parentId)) ||
      (!active &&
        !archivedSides.has(sideId) &&
        !state.sideChats.some((chat) => chat.id === sideId))
    )
      return Promise.reject(
        new Error(
          "This side conversation is no longer available for this main session.",
        ),
      );
    if (archivedSides.has(sideId))
      return Promise.resolve({ parentId, sideId, returnedToMain: false });
    const operation = { returnedToMain: false, confirmed: false };
    sideArchives.set(sideId, operation);
    operation.job = request("web/sideConversation/archive", {
      threadId: parentId,
      sideThreadId: sideId,
    })
      .then(() => {
        if (sideArchives.get(sideId) === operation && !operation.confirmed)
          removeSide(sideId, "archived");
      })
      .catch((error) => {
        if (!operation.confirmed) throw error;
      })
      .then(() => ({
        parentId,
        sideId,
        returnedToMain: operation.returnedToMain,
      }))
      .finally(() => {
        if (sideArchives.get(sideId) === operation) sideArchives.delete(sideId);
      });
    return operation.job;
  }

  function readOlderPage(threadId, cursor, storage, limit = HISTORY.limit) {
    return request("thread/turns/list", { threadId, cursor, ...conversationPage(HISTORY, storage), limit });
  }

  function loadOlderTurns(limit = HISTORY.limit, isCurrent, prefetchedPage) {
    if (olderRequest) {
      // A manual page request can adopt an in-flight reading-position page.
      if (!isCurrent) olderRequest.isCurrent = null;
      return olderRequest.promise;
    }
    if ((!olderCursor && !checkLegacyTail) || state.connection !== "connected")
      return Promise.resolve();
    const generation = selection, peer = socket, account = catalogAccount;
    const owner = state.selectedId, parent = state.mainId, storage = activeSideStorage;
    const cursor = olderCursor;
    const job = { isCurrent };
    const current = () => generation === selection && peer === socket && account === catalogAccount &&
      state.selectedId === owner && state.thread?.id === owner && job.isCurrent?.() !== false;
    const pageRequest = checkLegacyTail ? Promise.resolve({ data: [], nextCursor: null })
      : (prefetchedPage ?? readOlderPage(owner, cursor, storage, limit));
    job.promise = pageRequest
      .then(async (page) => {
        if (!current()) return;
        const repeated = page.nextCursor && (page.nextCursor === cursor || visitedHistoryCursors.has(page.nextCursor));
        // Older daemons can replace every same-ID row with the live turn in both paging orders.
        let incomplete = !page.data.length || repeated || (!matchingBuilds && !page.nextCursor && legacyHasLiveTurn());
        if (state.thread.historyMode === "legacy" && !matchingBuilds && !incomplete && !page.nextCursor) {
          // Older descending cursors can skip a segment when the anchor ID was reused.
          const ids = [...page.data.toReversed(), ...state.turns].map(turn => turn.id);
          let index = 0;
          const complete = await scanLegacyHeaders(owner, current, turn => turn.id === ids[index++]);
          if (!current()) return;
          incomplete = !complete || index !== ids.length;
        }
        if (state.thread.historyMode === "legacy" && incomplete) {
          const previous = new Set(state.turns);
          const full = await readLegacySnapshot(owner, parent, storage, current);
          if (!full || !current()) return;
          const snapshot = full.map(safeTurn);
          for (const turn of state.turns) {
            if (frozenReceipt || (previous.has(turn) && turn.status !== "inProgress")) continue;
            const index = snapshot.findLastIndex((row) => row.id === turn.id);
            if (index < 0) snapshot.push(turn);
            else if (turn.status !== "inProgress" || snapshot[index].status === "inProgress") {
              // Replay and live events can assign different item IDs to the same prompt or decision.
              snapshot[index] = turn.items?.length ? turn : { ...turn, items: snapshot[index].items };
            }
          }
          state.turns = markLegacyAttempts(snapshot, legacySearchAnchors);
          state.historyTurn = null;
          checkLegacyTail = false;
          olderCursor = null;
          state.hasOlderTurns = false;
          changed();
          return;
        }
        if (repeated) throw new Error("Codex returned a repeated history cursor. Retry loading earlier turns.");
        rememberSavedPage(page, cursor);
        const older = page.data.toReversed().map(safeTurn);
        if (state.thread?.historyMode === "legacy") {
          const detached = state.historyTurn, anchor = searchTurnCursor(detached);
          if (anchor) {
            await findSavedAttempt(owner, older, detached, anchor, current);
            if (!current()) return;
          }
          state.turns = markLegacyAttempts([...older, ...state.turns], legacySearchAnchors);
        } else {
          const loaded = new Set(state.turns.map((turn) => turn.id));
          state.turns = [...older.filter((turn) => !loaded.has(turn.id)), ...state.turns];
        }
        const detached = state.historyTurn;
        if (detached && state.turns.some((turn) => turn.id === detached.id)) {
          const anchor = searchTurnCursor(detached);
          if (!anchor || state.turns.some(turn => turn.id === detached.id && searchTurnCursor(turn) === anchor))
            state.historyTurn = null;
          else if (detached[legacyAttempt] !== anchor)
            state.historyTurn = { ...detached, [legacyAttempt]: anchor };
        }
        visitedHistoryCursors.add(cursor);
        olderCursor = page.nextCursor;
        state.hasOlderTurns = Boolean(olderCursor);
        changed();
      })
      .finally(() => {
        if (olderRequest === job) olderRequest = null;
      });
    olderRequest = job;
    return job.promise;
  }

  function readingPageCursors(turns, turnId) {
    if (state.thread?.historyMode === "legacy") return;
    const cursors = [];
    for (let i = (turns?.length ?? 0) - 1; i >= 0; i--) {
      const turn = turns[i], page = savedItemPages.get(turn.items);
      if (page?.sortDirection === "desc" && page.cursor && cursors.at(-1) !== page.cursor)
        cursors.push(page.cursor);
      if (turnViewId(turn) === turnId) return cursors;
    }
  }

  async function restoreReadingPages(turnId, cursors, remaining, current) {
    const start = cursors?.indexOf(olderCursor) ?? -1;
    if (olderRequest || start < 0 || state.thread.historyMode !== "paginated") {
      await loadOlderTurns(undefined, current);
      return 1;
    }
    const head = loadOlderTurns(undefined, current);
    const next = cursors.slice(start + 1, start + Math.min(READING_PAGE_CONCURRENCY, remaining));
    const requests = next.map(cursor =>
      readOlderPage(state.selectedId, cursor, activeSideStorage).catch(() => null));
    await head;
    let loaded = 1;
    for (const [i, cursor] of next.entries()) {
      // A fresh page can reach the bookmark early or invalidate the next saved cursor.
      if (!current() || olderRequest || olderCursor !== cursor || state.turns.some(turn => turn.id === turnId)) break;
      const page = await requests[i];
      if (!page || !current() || olderRequest || olderCursor !== cursor) break;
      await loadOlderTurns(undefined, current, Promise.resolve(page));
      loaded++;
    }
    return loaded;
  }

  function legacyHasLiveTurn() {
    return state.activeTurnId != null || state.thread?.status?.type === "active" ||
      state.turns.some(turn => turn.status === "inProgress");
  }

  function navigationHeaders() {
    return { itemsView: "notLoaded", omitErrors: matchingBuilds || undefined };
  }

  async function scanLegacyHeaders(threadId, current, visit) {
    const seen = new Set();
    let cursor;
    do {
      const page = await request("thread/turns/list", {
        threadId, cursor, limit: 100, sortDirection: "asc", ...navigationHeaders(),
      });
      if (!current() || !Array.isArray(page.data) || (cursor && !page.data.length)) return false;
      for (const turn of page.data) if (!visit(turn)) return false;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) return false;
      seen.add(cursor);
    } while (cursor);
    return true;
  }

  async function readLegacySnapshot(threadId, parent, storage, current) {
    let response;
    try {
      response = await request("thread/read", { threadId, includeTurns: true });
    } catch (error) {
      if (!current()) return null;
      throw new Error(`Could not read the complete saved history. Retry loading earlier turns. ${error.message}`);
    }
    if (!current()) return null;
    const thread = response?.thread;
    if (thread?.id !== threadId || thread.historyMode !== "legacy" || !Array.isArray(thread.turns) ||
        (storage === "attached" && thread.attachedToThreadId !== parent) ||
        (storage === "temporary" && (!thread.ephemeral || thread.forkedFromId !== parent)) ||
        thread.turns.some(turn => !turn?.id || !Array.isArray(turn.items) ||
          turn.items.some(item => !item?.id || typeof item.type !== "string")))
      throw new Error("The daemon did not return this session’s complete legacy history. Retry loading earlier turns.");
    return thread.turns;
  }

  function hasLoadedHistory(threadId) {
    return Boolean(
      threadId &&
        state.selectedId === threadId &&
        state.thread?.id === threadId &&
        loadedHistoryAccount === catalogAccount,
    );
  }

  function attachedTurnId(threadId) {
    return subscription === threadId && hasLoadedHistory(threadId) ? state.activeTurnId : null;
  }

  function historyAvailability(threadId) {
    const online = state.connection === "connected";
    if (online && state.loadingThread) return "loading";
    if (!hasLoadedHistory(threadId)) return "unavailable";
    return online ? "online" : "offline";
  }
  function liveMcpInventory(threadId) {
    return Boolean(threadId && subscription === threadId && !state.sessionUnavailable &&
      historyAvailability(threadId) === "online" && daemonVersionAtLeast(daemonVersion, 135));
  }

  function sessionVisit(threadId, { allowOffline = false } = {}) {
    const peer = socket,
      account = catalogAccount,
      visit = selection,
      offline = allowOffline && state.connection !== "connected";
    return () =>
      account === catalogAccount &&
      visit === selection &&
      state.selectedId === threadId &&
      (offline
        ? historyAvailability(threadId) === "offline"
        : peer !== null && peer === socket && state.connection === "connected");
  }

  function historyAccess(
    threadId,
    changedMessage = "The open session changed. Search again.",
  ) {
    const current = sessionVisit(threadId);
    const verify = () => {
      if (
        !threadId ||
        !current() ||
        state.loadingThread ||
        state.thread?.id !== threadId
      )
        throw new Error(changedMessage);
    };
    verify();
    return verify;
  }

  function rememberSavedPage(page, cursor, sortDirection = "desc") {
    for (const [index, turn] of page.data.entries()) {
      const location = {
        cursor, sortDirection, anchor: page.backwardsCursor, index,
        inclusive: state.thread?.historyMode === "legacy" && index === 0 ? page.backwardsCursor : null,
      };
      if (Array.isArray(turn.items)) savedItemPages.set(turn.items, location);
      for (const item of turn.items ?? [])
        if (
          item.webOutputDeferred ||
          item.imageRef ||
          (item.type === "userMessage" &&
            item.content?.some((part) => part.imageRef))
        )
          savedItemPages.set(item, location);
    }
  }

  function searchTurnCursor(turn) {
    return savedItemPages.get(turn?.items)?.inclusive ?? undefined;
  }

  function keepSavedPage(before, items) {
    const location = savedItemPages.get(before);
    if (location) savedItemPages.set(items, location);
  }

  function mergeSavedTurn(before, update) {
    const merged = mergeTurn(before, update);
    keepSavedPage(before?.items, merged.items);
    return merged;
  }

  function loadedSearchTurn({ turnId, turnCursor }) {
    const matches = turn => turn?.id === turnId && (state.thread?.historyMode !== "legacy" ||
      (turnCursor && searchTurnCursor(turn) === turnCursor));
    return matches(state.historyTurn) ? state.historyTurn : state.turns.find(matches);
  }

  function searchHistoryKey(turns) {
    return searchHistoryRoots.get(turns) ?? turns;
  }

  function rememberUserEdits(projected, loaded = projected) {
    if (!projected || !loaded || loaded.type !== projected.type || loaded.id !== projected.id) return false;
    if (projected.type !== "userMessage") return true;
    const source = savedUserSource(projected);
    if (loaded !== projected && ((loaded.clientId ?? null) !== (projected.clientId ?? null) ||
        savedUserSource(loaded) !== source)) return false;
    const edits = projected.webUserSearchEdits;
    if (edits === undefined) {
      if (source.includes("](")) throw new Error("The server omitted the saved prompt link ranges.");
      return true;
    }
    const boundary = i => Number.isSafeInteger(i) && i >= 0 && i <= source.length &&
      !(i > 0 && i < source.length && /[\uD800-\uDBFF]/.test(source[i - 1]) && /[\uDC00-\uDFFF]/.test(source[i]));
    let previous = 0;
    const valid = Array.isArray(edits) &&
      (!edits.length || !loaded.content.some(part => part.text_elements?.length || part.textElements?.length)) &&
      edits.every(edit => {
        if (!edit || !boundary(edit.start) || !boundary(edit.end) ||
            edit.start < previous || edit.start >= edit.end || typeof edit.text !== "string") return false;
        previous = edit.end;
        return true;
      });
    if (!valid) throw new Error("The server returned invalid saved prompt link ranges.");
    userEdits.set(loaded, edits);
    return true;
  }

  async function loadIndexedUserEdits(threadId, turn, itemId, current) {
    const item = turn.items?.find(row => row.id === itemId);
    if (item?.type !== "userMessage" || userEdits.has(item) || !savedUserSource(item).includes("](")) return true;
    const params = { threadId, turnId: turn.id, itemIds: [itemId], webUserSearchItem: itemId };
    if (daemonVersionAtLeast(daemonVersion, 178)) params.deferImages = true;
    const result = await request("thread/items/read", params);
    if (!current() || result.data?.length !== 1) return false;
    const row = result.data[0];
    return row.turnId === turn.id && row.item?.type === "userMessage" && row.item.id === itemId &&
      (state.turns.includes(turn) || state.historyTurn === turn) && rememberUserEdits(row.item, item);
  }

  function rememberLegacyMatches(hits) {
    let discovered = false;
    function remember(id, anchor) {
      const previous = legacySearchAnchors.get(id);
      if (previous === undefined) legacySearchAnchors.set(id, anchor);
      else if (previous !== null && previous !== anchor) {
        legacySearchAnchors.set(id, null);
        discovered = true;
      }
    }
    for (const hit of hits) remember(hit.turnId, hit.turnCursor);
    const detached = state.historyTurn;
    if (detached && legacySearchAnchors.has(detached.id) && searchTurnCursor(detached))
      remember(detached.id, searchTurnCursor(detached));
    for (const turn of state.turns) {
      const anchor = searchTurnCursor(turn);
      if (anchor && legacySearchAnchors.has(turn.id)) remember(turn.id, anchor);
    }
    if (!discovered) return;
    const needsMarker = turn => turn && !repeatedTurn(turn) && legacySearchAnchors.get(turn.id) === null;
    if (state.turns.some(needsMarker)) {
      const previous = state.turns;
      state.turns = previous.map(turn => needsMarker(turn) ? { ...turn, [legacyAttempt]: 0 } : turn);
      searchHistoryRoots.set(state.turns, searchHistoryKey(previous));
    }
    if (needsMarker(state.historyTurn)) state.historyTurn = {
      ...state.historyTurn, [legacyAttempt]: searchTurnCursor(state.historyTurn) ?? 0,
    };
    changed();
  }

  function conversationPage(page, storage, deferOutput = true) {
    return storage !== "temporary" && daemonVersionAtLeast(daemonVersion, 178)
      ? {
          ...page,
          ...(deferOutput && { webToolOutput: true }),
          webSavedImages: true,
        }
      : page;
  }

  async function savedAttemptCursor(threadId, turnId, location, current) {
    let cursor = location.anchor;
    if (location.index) {
      const prefix = await request("thread/turns/list", {
        threadId, cursor, sortDirection: location.sortDirection, limit: location.index, ...navigationHeaders(),
      });
      if (current() === false || prefix.data?.length !== location.index || !prefix.nextCursor) return null;
      cursor = prefix.nextCursor;
    }
    const row = await request("thread/turns/list", {
      threadId, cursor, sortDirection: location.sortDirection, limit: 1, ...navigationHeaders(),
    });
    if (current() === false) return null;
    return row.data?.length === 1 && row.data[0].id === turnId ? row.backwardsCursor : null;
  }

  function sameSearchMessages(saved, loaded) {
    const messages = turn => turn.items.filter(i => i.type === "userMessage" || i.type === "agentMessage");
    const first = messages(saved), second = messages(loaded);
    return first.length === second.length && first.every((item, index) => {
      const other = second[index];
      return item.id === other.id && item.type === other.type && (item.type === "agentMessage"
        ? item.text === other.text && item.phase === other.phase
        : item.clientId === other.clientId && fullCatalogMessageText(item) === fullCatalogMessageText(other));
    });
  }

  async function findSavedAttempt(threadId, turns, target, cursor, current) {
    const known = turns.find(turn => turn.id === target.id && searchTurnCursor(turn) === cursor);
    if (known) return known;
    for (const turn of turns) {
      if (turn.id !== target.id) continue;
      const location = savedItemPages.get(turn.items);
      if (!location?.anchor || location.inclusive || !sameSearchMessages(target, turn)) continue;
      const anchor = await savedAttemptCursor(threadId, target.id, location, current);
      if (!current()) return;
      location.inclusive = anchor;
      if (anchor === cursor) return turn;
    }
  }

  async function readSavedTurn(threadId, turnId, projection, start, current) {
    const unavailable = "The daemon cannot distinguish this saved item’s turn. Reopen the session to refresh its history.";
    let selected = start?.inclusive;
    if (!selected && start?.anchor && !isRepeatedTurn(turnId))
      selected = await savedAttemptCursor(threadId, turnId, start, current);
    if (isRepeatedTurn(turnId)) {
      const cursors = new Set();
      for (const turn of state.turns.filter((turn) => turn.id === turnId)) {
        const location = savedItemPages.get(turn.items)
          ?? turn.items.map((item) => savedItemPages.get(item)).find(Boolean)
          ?? (turn === state.turns.at(-1) ? { index: 0, sortDirection: "desc" } : null);
        if (!location || (!location.anchor && turn !== state.turns.at(-1))) throw new Error(unavailable);
        const anchor = location.inclusive || await savedAttemptCursor(threadId, turnId, location, current);
        if (!anchor || cursors.has(anchor))
          throw new Error(unavailable);
        cursors.add(anchor);
        if (location === start) selected = anchor;
        else if (anchor === start?.inclusive) throw new Error(unavailable);
      }
      if (!selected) throw new Error(unavailable);
    }
    if (selected) {
      const page = await request("thread/turns/list", {
        threadId, cursor: selected, sortDirection: "asc", limit: 1, itemsView: "full", ...projection,
      });
      current();
      const echoed = page.backwardsCursor === undefined
        ? await savedAttemptCursor(threadId, turnId, {anchor: selected, sortDirection: "asc"}, current)
        : page.backwardsCursor;
      if (echoed !== selected) throw new Error(unavailable);
      if (page.matchedTurn === true) return page;
      if (page.matchedTurn === undefined && page.data?.length === 1 && page.data[0].id === turnId)
        return { turn: page.data[0] };
      throw new Error(unavailable);
    }
    // A saved legacy turn can move onto a different page while the conversation is open.
    async function scan(cursor, sortDirection = "desc") {
      const seen = new Set();
      do {
        current();
        const page = await request("thread/turns/list", {
          threadId,
          ...HISTORY,
          cursor,
          sortDirection,
          ...projection,
        });
        current();
        if (typeof page.matchedTurn === "boolean") {
          if (page.matchedTurn) return page;
        } else {
          const turn = page.data.find((row) => row.id === turnId);
          if (turn) return { turn };
        }
        seen.add(cursor);
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor))
          throw new Error("The session returned a repeated history cursor.");
      } while (cursor);
      return null;
    }
    let found;
    if (start) {
      try {
        found = await scan(start.cursor, start.sortDirection);
      } catch (error) {
        if (
          !/cursor/i.test(error.message) ||
          ![-32600, -32602].includes(error.code)
        )
          throw error;
        current();
      }
    }
    found ??= await scan(undefined);
    if (found) await requireUniqueTurn(threadId, turnId);
    current();
    return found;
  }

  async function savedTurnOutputs(threadId, turnId, ids, start, current) {
    const page = await readSavedTurn(
      threadId,
      turnId,
      { webToolOutput: { turnId, itemIds: ids } },
      start,
      current,
    );
    return page?.turn
      ? page.turn.items
          .filter((item) => ids.includes(item.id))
          .map((item) => ({ turnId, item }))
      : (page?.data ?? []);
  }

  function imageFromSavedItem(item, ref) {
    if (item?.id !== ref.itemId) return;
    if (
      item.type === "imageGeneration" &&
      ref.index === 0 &&
      ref.sourceKey == null
    )
      return { result: item.result };
    if (item.type !== "userMessage") return;
    const part = item.content?.[ref.index];
    if (part?.type !== "image") return;
    if (ref.sourceKey != null) {
      const position = item.content
        .slice(0, ref.index)
        .filter(
          (input) => input.type === "image" || input.type === "localImage",
        ).length;
      if (!item.clientId || ref.sourceKey !== `${item.clientId}:${position}`)
        return;
    }
    return { url: part.url };
  }

  async function readSavedImage(threadId, item, ref, refresh = false) {
    function checkItem() {
      const turn =
        state.turns.find((row) => row.id === ref.turnId && row.items.includes(item)) ??
        (state.historyTurn?.id === ref.turnId ? state.historyTurn : null);
      if (
        state.thread?.id !== threadId ||
        state.selectedId !== threadId ||
        state.loadingThread ||
        !turn?.items.includes(item) ||
        ref.itemId !== item.id ||
        !Number.isSafeInteger(ref.index) ||
        ref.index < 0 ||
        (item.type === "imageGeneration"
          ? item.imageRef !== ref || ref.index !== 0
          : item.content?.[ref.index]?.imageRef !== ref)
      )
        throw new Error(
          "The saved image changed. Reopen it in its conversation.",
        );
    }
    checkItem();
    const cached = savedImages.get(ref);
    if (cached?.value !== undefined && !refresh) return cached.value;
    if (cached?.job && cached.peer === socket && cached.visit === selection)
      return cached.job;
    if (state.connection !== "connected")
      throw new Error("Reconnect to load this saved image.");
    const current = historyAccess(
      threadId,
      "The session changed. Reopen its saved image.",
    );
    const { turnId, itemId, index, sourceKey } = ref;
    const image = {
      turnId,
      itemId,
      index,
      ...(sourceKey != null && { sourceKey }),
    };
    const job = (async () => {
      let response;
      if (state.thread.historyMode === "paginated") {
        try {
          response = await request("thread/images/read", { threadId, ...image });
        } catch (error) {
          if (error.code !== -32601) throw error;
          current();
          checkItem();
          const page = await request("thread/items/read", {
            threadId,
            turnId,
            itemIds: [itemId],
          });
          response = imageFromSavedItem(
            page.data.find(
              (row) => row.turnId === turnId && row.item?.id === itemId,
            )?.item,
            ref,
          );
        }
      } else {
        const page = await readSavedTurn(
          threadId,
          turnId,
          { webSavedImages: image },
          savedItemPages.get(item),
          current,
        );
        response = page?.turn
          ? imageFromSavedItem(
              page.turn.items.find((row) => row.id === itemId),
              ref,
            )
          : page?.image;
      }
      current();
      checkItem();
      const value =
        item.type === "imageGeneration" ? response?.result : response?.url;
      if (typeof value !== "string" || !value.length)
        throw new Error("This saved image is unavailable.");
      return value;
    })();
    const entry = { peer: socket, visit: selection, job };
    savedImages.set(ref, entry);
    try {
      const value = await job;
      if (savedImages.get(ref) === entry) savedImages.set(ref, { value });
      return value;
    } catch (error) {
      if (savedImages.get(ref) === entry) savedImages.delete(ref);
      throw error;
    }
  }

  async function readSavedToolOutputs(threadId, viewId, items) {
    const current = historyAccess(
      threadId,
      "The session changed. Reopen the saved output.",
    );
    const turn =
      state.turns.find((row) => (turnViewId(row) === viewId || row.id === viewId) && row.items.includes(items[0])) ??
      (turnViewId(state.historyTurn) === viewId ? state.historyTurn : null);
    if (!turn || items.some((item) => !turn.items.includes(item)))
      throw new Error("The saved item changed. Reopen its output.");
    const turnId = turn.id;
    const ids = items.map((item) => item.id);
    const rows =
      state.thread.historyMode === "paginated"
        ? (await request("thread/items/read", { threadId, turnId, itemIds: ids }))
            .data
        : await savedTurnOutputs(
            threadId,
            turnId,
            ids,
            savedItemPages.get(items[0]),
            current,
          );
    current();
    const replacements = new Map();
    for (const before of items) {
      const full = rows.find(
        (row) => row.turnId === turnId && row.item?.id === before.id,
      )?.item;
      if (
        full?.type !== before.type ||
        full.completedAtMs !== before.completedAtMs ||
        (full.type === "commandExecution"
          ? typeof full.aggregatedOutput !== "string"
          : !Array.isArray(full.result?.content))
      )
        throw new Error(
          "The saved output is unavailable. Reopen the session to refresh its history.",
        );
      const { webOutputDeferred, webOutputTail, ...after } = before;
      if (full.type === "commandExecution")
        after.aggregatedOutput = full.aggregatedOutput;
      else after.result = full.result;
      replacements.set(before, after);
    }
    function replace(turn) {
      if (
        turn?.id !== turnId ||
        !turn.items.some((item) => replacements.has(item))
      )
        return turn;
      const items = turn.items.map((item) => replacements.get(item) ?? item);
      keepSavedPage(turn.items, items);
      return { ...turn, items };
    }
    state.turns = state.turns.map(replace);
    state.historyTurn = replace(state.historyTurn);
    changed();
  }

  async function loadSavedToolOutputs(threadId, turnId, items) {
    const missing = items.filter(
      (item) => item.webOutputDeferred && !outputReads.has(item),
    );
    const jobs = new Set(
      items.map((item) => outputReads.get(item)).filter(Boolean),
    );
    for (let start = 0; start < missing.length; start += 100) {
      const page = missing.slice(start, start + 100);
      const job = readSavedToolOutputs(threadId, turnId, page).finally(() => {
        for (const item of page) outputReads.delete(item);
      });
      for (const item of page) outputReads.set(item, job);
      jobs.add(job);
    }
    await Promise.all(jobs);
  }

  async function beforeHeader(threadId, page, cursor, index, current, read) {
    if (index > 0) {
      const prefix = await read("thread/turns/list", {
        threadId, cursor, limit: index, sortDirection: "desc", ...navigationHeaders(),
      });
      if (!current() || !prefix.nextCursor || prefix.data.at(-1)?.id !== page.data[index - 1].id)
        return false;
      return prefix.nextCursor;
    }
    return cursor;
  }

  async function turnFromHeaders(threadId, page, cursor, index, current, read = request) {
    const turns = await turnsFromHeaders(threadId, page, cursor, index, 1, current, read);
    return turns?.[0] ?? null;
  }

  async function turnsFromHeaders(threadId, page, cursor, index, count, current, read) {
    cursor = await beforeHeader(threadId, page, cursor, index, current, read);
    if (cursor === false) return null;
    const full = await read("thread/turns/list", {
      threadId, cursor, limit: count, sortDirection: "desc",
      // Scans can inspect tool output before the turn is installed in the transcript.
      ...conversationPage({ itemsView: "full" }, activeSideStorage, read === request),
    });
    if (!current() || full.data.length !== count ||
        full.data.some((turn, offset) => turn.id !== page.data[index + offset].id)) return null;
    rememberSavedPage(full, cursor);
    return full.data.map(safeTurn);
  }

  function rememberCheckpointImpact(turn, { latest, later, completed }) {
    const counts = { later, completed };
    checkpointImpacts.set(turn, {
      latestId: latest.id,
      latestStatus: latest.status,
      counts,
    });
    return counts;
  }

  // Check available revisions and count later turns from the newest header.
  function savedHeaderScan(threadId, signal, current, changedMessage) {
    let revision, hasRevision = false;
    const read = async (method, params) => {
      current();
      const page = await readScanPage(method, params, signal);
      current();
      if (params.itemsView === "notLoaded" || page.itemsRevision != null) {
        const next = page.itemsRevision ?? null;
        if (hasRevision && next !== revision)
          throw changedHistory(changedMessage);
        revision = next;
        hasRevision = true;
      }
      return page;
    };
    async function* turns() {
      let cursor,
        latest,
        later = 0,
        completed = 0;
      const cursors = new Set(),
        ids = new Set();
      do {
        if (cursors.has(cursor))
          throw new Error("Codex returned a repeated turn cursor.");
        cursors.add(cursor);
        const page = await read("thread/turns/list", {
          threadId,
          cursor,
          limit: 32,
          itemsView: "notLoaded",
          sortDirection: "desc",
        });
        latest ??= page.data[0];
        for (const [index, turn] of page.data.entries()) {
          if (ids.has(turn.id)) throw new Error(changedMessage);
          ids.add(turn.id);
          yield { turn, page, cursor, index, latest, later, completed };
          later++;
          if (turn.status === "completed") completed++;
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    return { read, turns };
  }

  function changedHistory(message) {
    return Object.assign(new Error(message), { historyChanged: true });
  }

  function unavailableHistoryMethod(error, method) {
    if (error.code === -32601) return true;
    if (![-32600, -32602].includes(error.code)) return false;
    const reason = error.message.split(", expected", 1)[0];
    const rejected = reason.match(/\bunknown (?:method|variant)[:\s]+[`'"]?([\w./-]+)/);
    return rejected?.[1] === method;
  }

  async function savedOutcomeCounts(threadId, signal) {
    if (historyAvailability(threadId) !== "online" || state.thread.ephemeral || activeSideStorage === "temporary") return null;
    const current = historyAccess(threadId);
    const method = "thread/turns/countByStatus";
    let counts;
    try {
      counts = await request(method, { threadId }, undefined, signal);
    } catch (error) {
      current();
      if (unavailableHistoryMethod(error, method)) return null;
      throw error;
    }
    current();
    if (!["completed", "failed", "interrupted", "inProgress"].every(status =>
      Number.isSafeInteger(counts?.[status]) && counts[status] >= 0))
      throw new Error("The daemon returned invalid turn counts.");
    return counts;
  }

  function outlineOutcomeSource(threadId, outcome, signal) {
    if (!olderCursor || !supportsIndexedHistory() || historyAvailability(threadId) !== "online") return null;
    const visit = sessionVisit(threadId), start = olderCursor;
    const message = "The saved history changed. Search earlier turns again.";
    const current = () => {
      signal.throwIfAborted();
      if (!visit() || historyAvailability(threadId) !== "online" || !supportsIndexedHistory() || olderCursor !== start)
        throw changedHistory(message);
      return true;
    };
    const scan = savedHeaderScan(threadId, signal, current, message);
    const unsupported = new Error("This host does not support searching earlier turn headers.");
    async function read(method, params) {
      let page;
      try {
        page = await scan.read(method, params);
      } catch (error) {
        if (params.itemsView === "notLoaded" && (error.code === -32601 ||
            ([-32600, -32602].includes(error.code) && /notLoaded|itemsView/.test(error.message)))) throw unsupported;
        throw error;
      }
      if (params.itemsView === "notLoaded" && page.data.some(turn =>
        (turn.itemsView != null && turn.itemsView !== "notLoaded") || turn.items?.length)) throw unsupported;
      if (params.itemsView === "full" && page.data.some(turn => turn.itemsView != null && turn.itemsView !== "full"))
        throw changedHistory(message);
      return page;
    }
    let cursor = start;
    const locations = new WeakMap(), seenCursors = new Set([start]);
    const seenIds = new Set(state.turns.map(turn => turn.id));
    return {
      async next({ withItems = false } = {}) {
        current();
        if (!cursor) return { data: [], more: false };
        const from = cursor;
        let page, ids;
        const data = [];
        try {
          page = await read("thread/turns/list", { threadId, cursor: from, limit: 32, sortDirection: "desc", ...navigationHeaders() });
          ids = new Set(page.data.map(turn => turn.id));
          if (seenCursors.has(page.nextCursor) || ids.size !== page.data.length || page.data.some(turn => seenIds.has(turn.id)))
            throw changedHistory(message);
          for (let i = 0; i < page.data.length; i++) {
            if (page.data[i].status !== outcome) continue;
            let count = 1;
            if (withItems) {
              while (count < HISTORY.limit && page.data[i + count]?.status === outcome) count++;
            }
            const rows = withItems ? await turnsFromHeaders(threadId, page, from, i, count, current, read) : [page.data[i]];
            if (!rows || rows.some(turn => turn.status !== outcome)) throw changedHistory(message);
            for (const [offset, turn] of rows.entries()) {
              locations.set(turn, { page, cursor: from, index: i + offset, withItems });
              data.push(turn);
            }
            i += count - 1;
          }
        } catch (error) {
          if (error === unsupported) return null;
          throw error;
        }
        current();
        if (cursor !== from) throw changedHistory(message);
        for (const id of ids) seenIds.add(id);
        cursor = page.nextCursor;
        seenCursors.add(cursor);
        return { data, more: Boolean(cursor) };
      },
      async open(turn, isCurrent = () => true) {
        current();
        const location = locations.get(turn);
        if (!location) throw new Error("Choose a turn from this outline.");
        const valid = () => current() && isCurrent();
        if (!valid()) return false;
        const { page, cursor, index, withItems } = location;
        const anchor = await beforeHeader(threadId, page, cursor, index, valid, read);
        if (!valid()) return false;
        if (anchor === false) throw changedHistory(message);
        // Full turn pages can omit the revision. Recheck the selected header before revealing it.
        const header = await read("thread/turns/list", {
          threadId, cursor: anchor, limit: 1, sortDirection: "desc", ...navigationHeaders(),
        });
        if (!valid()) return false;
        if (header.data[0]?.id !== turn.id || header.data[0].status !== outcome) throw changedHistory(message);
        const fresh = withItems && page.itemsRevision != null ? turn :
          await turnFromHeaders(threadId, header, anchor, 0, valid, read);
        if (!valid()) return false;
        if (!fresh || fresh.status !== outcome) throw changedHistory(message);
        state.historyTurn = fresh;
        changed();
        return true;
      },
    };
  }

  function recoveryHistorySource(threadId) {
    const verify = historyAccess(threadId);
    const readTurns = new WeakSet();
    return {
      cursor: olderCursor,
      async firstBlocked(reportedId, signal) {
        const changed =
          "The saved history changed. Check the blocked attempts again.";
        const current = () => {
          verify();
          signal.throwIfAborted();
          return true;
        };
        const scan = savedHeaderScan(threadId, signal, current, changed);
        let first,
          count = 0;
        for await (const location of scan.turns()) {
          const { turn } = location;
          if (!count && turn.id !== reportedId) continue;
          if (turn.status !== "failed" || !conversationBlock(turn.error)) break;
          first = location;
          count++;
        }
        if (!first)
          throw new Error(
            "The reported blocked turn is no longer in the saved history.",
          );
        const id = first.turn.id;
        if (isRepeatedTurn(id)) throw new Error(repeatedTurnNotice + " Use the session outline to choose the attempt.");
        const turn =
          state.turns.find((item) => item.id === id) ??
          (state.historyTurn?.id === id ? state.historyTurn : null) ??
          (await turnFromHeaders(
            threadId,
            first.page,
            first.cursor,
            first.index,
            current,
            scan.read,
          ));
        current();
        if (turn?.status !== "failed" || !conversationBlock(turn.error))
          throw new Error(changed);
        readTurns.add(turn);
        rememberCheckpointImpact(turn, first);
        return { turn, count, order: first.later - state.turns.length };
      },
      async read(cursor, signal, throughTurnId) {
        verify();
        const params = throughTurnId
          ? { ...HISTORY, itemsView: "notLoaded", threadId, cursor }
          : { ...conversationPage(HISTORY, activeSideStorage, false), threadId, cursor };
        let page = await readScanPage("thread/turns/list", params, signal);
        verify();
        if (throughTurnId) {
          const index = page.data.findIndex((turn) => turn.id === throughTurnId);
          if (index >= 0 && index < page.data.length - 1) {
            // Get the opaque cursor immediately after the reported turn using headers alone.
            page = await readScanPage("thread/turns/list", { ...params, limit: index + 1 }, signal);
            verify();
            if (page.data.at(-1)?.id !== throughTurnId)
              throw new Error("The saved history changed. Search earlier turns again.");
          }
          signal.throwIfAborted();
          return { data: page.data, nextCursor: page.nextCursor };
        }
        signal.throwIfAborted();
        rememberSavedPage(page, cursor);
        const data = page.data.map((turn) => {
          const saved = safeTurn(turn);
          readTurns.add(saved);
          return saved;
        });
        return { data, nextCursor: page.nextCursor };
      },
      open(turn) {
        verify();
        if (!readTurns.has(turn))
          throw new Error("Choose a turn from this search.");
        if (isRepeatedTurn(turn.id)) throw new Error(repeatedTurnNotice + " Use the session outline to choose the attempt.");
        if (
          state.historyTurn?.id !== turn.id &&
          !state.turns.some((t) => t.id === turn.id)
        ) {
          state.historyTurn = turn;
          changed();
        }
      },
    };
  }

  async function worktreeRequest(method, params = {}) {
    const threadId = state.selectedId;
    const cwd = state.thread?.cwd;
    const current = historyAccess(
      threadId,
      "Reopen the session to view its worktrees.",
    );
    const result = await request(method, { threadId, ...params });
    current();
    if (state.thread.cwd !== cwd)
      throw new Error("The session directory changed. Refresh the diff.");
    return result;
  }

  function supportsIndexedHistory() {
    return (
      state.thread?.historyMode === "paginated" &&
      activeSideStorage !== "temporary"
    );
  }

  function supportsSavedMessageSearch() {
    return supportsIndexedHistory() || (state.thread?.historyMode === "legacy" &&
      !state.thread.ephemeral && activeSideStorage !== "temporary" && !legacySearchUnavailable);
  }

  async function searchMessages(threadId, searchTerm, cursor, role = "all", page, turnId, turnCursor, options) {
    if (!["all", "agentMessage", "userMessage"].includes(role))
      throw new Error("Unknown message author filter.");
    const current = historyAccess(threadId);
    if (!supportsSavedMessageSearch())
      throw new Error("This session supports search in loaded turns.");
    savedSearchVisit ??= new AbortController();
    const { signal } = savedSearchVisit;
    const read = (method, params) => request(method, params, undefined, signal);
    const params = { threadId, searchTerm, cursor, limit: 25, ...(turnId && acceptsSearchTurn && { turnId }) };
    if (options?.caseSensitive) params.caseSensitive = true;
    if (options?.wholeWord) params.wholeWord = true;
    const unconfirmedOptions = () => Object.assign(new Error("The daemon did not confirm the matching options."), { unconfirmedMessageOptions: true });
    const requestedRole = savedMessageRole(role);
    if (requestedRole && acceptsSearchRole) params.role = requestedRole;
    const legacy = state.thread.historyMode === "legacy";
    for (;;) {
      try {
        page ??= await read("thread/searchOccurrences", params);
        break;
      } catch (error) {
        current();
        if ((params.caseSensitive || params.wholeWord) && (
          (error.code === -32601 && error.message === "Unsupported browser request") ||
          ([-32600, -32602].includes(error.code) && /unknown field [`'"](?:caseSensitive|wholeWord)[`'"]/i.test(error.message))
        )) throw unconfirmedOptions();
        if (params.turnId && (
          (error.code === -32601 && error.message === "Unsupported browser request") ||
          ([-32600, -32602].includes(error.code) && /unknown field [`'"]turnId[`'"]/i.test(error.message))
        )) {
          // A generic rejection can also refer to the author filter.
          if (error.code !== -32601 || !params.role) acceptsSearchTurn = false;
          delete params.turnId;
          continue;
        }
        if (params.role && error.code === -32601 && error.message === "Unsupported browser request") {
          acceptsSearchRole = false;
          delete params.role;
          continue;
        }
        if (legacy && !cursor && (error.code === -32601 || (error.code === -32600 &&
            /unknown (variant|method)/i.test(error.message) && error.message.includes("thread/searchOccurrences")))) {
          legacySearchUnavailable = true;
          throw new Error("This daemon supports search in loaded turns for this session.");
        }
        throw error;
      }
    }
    current();
    if (turnId && (params.caseSensitive || params.wholeWord) && page?.appliedTurnId !== turnId)
      throw unconfirmedOptions();
    if ((params.caseSensitive && page?.appliedCaseSensitive !== true) ||
        (params.wholeWord && page?.appliedWholeWord !== true)) throw unconfirmedOptions();
    if ((!params.caseSensitive && page?.appliedCaseSensitive === true) ||
        (!params.wholeWord && page?.appliedWholeWord === true))
      throw new Error("Codex returned different matching options.");
    if (turnId) {
      if (!validMatchPage(page) || (page.appliedTurnId != null &&
          (page.appliedTurnId !== turnId || page.data.some(hit => hit.turnId !== turnId))))
        throw new Error("Codex returned an invalid turn search page.");
      // Older daemons can ignore the requested turn and return a conversation-wide cursor.
      page = { ...page, data: page.data.filter(hit => hit.turnId === turnId && (!turnCursor || hit.turnCursor === turnCursor)) };
    }
    if (legacy && (!Array.isArray(page?.data) || page.data.some(hit => !hit ||
        [hit.turnId, hit.itemId, hit.turnCursor].some(id => typeof id !== "string" || !id.length))))
      throw new Error("The daemon returned a saved match without its turn or message location.");
    if (legacy && page.data.length) rememberLegacyMatches(page.data);
    if (role === "all" || !page.data.length) return page;
    const types = new Map();
    for (const hit of page.data) {
      if (hit.role != null) continue;
      if (legacy) throw new Error("The daemon did not identify the author of this saved message.");
      if (!types.has(hit.turnId)) types.set(hit.turnId, new Map());
      const group = types.get(hit.turnId);
      if (group.has(hit.itemId)) continue;
      const loaded = state.turns
        .find((turn) => turn.id === hit.turnId)
        ?.items?.find((item) => item.id === hit.itemId);
      group.set(hit.itemId, loaded?.type ?? null);
    }
    let deferImages = daemonVersionAtLeast(daemonVersion, 178);
    for (const [turnId, group] of types) {
      const itemIds = [...group].filter(([, type]) => !type).map(([id]) => id);
      if (!itemIds.length) continue;
      current();
      const params = { threadId, turnId, itemIds };
      if (itemTypesSupported) params.webItemTypes = true;
      let reply;
      try {
        reply = await read(
          "thread/items/read",
          deferImages ? { ...params, deferImages: true } : params,
        );
      } catch (error) {
        if (
          !deferImages ||
          error.code !== -32601 ||
          error.message !== "Unsupported browser request"
        )
          throw error;
        // An open tab can reconnect to an older web gateway on the same daemon version.
        current();
        deferImages = false;
        reply = await read("thread/items/read", params);
      }
      current();
      for (const { item, turnId: owner } of reply.data)
        if (owner === turnId && group.has(item.id)) group.set(item.id, item.type);
    }
    return {
      ...page,
      data: page.data.filter((hit) => hit.role == null
        ? types.get(hit.turnId).get(hit.itemId) === role
        : hit.role === requestedRole),
    };
  }

  async function locateStart(threadId, isCurrent) {
    const current = historyAccess(threadId);
    if (!state.hasOlderTurns || activeSideStorage === "temporary")
      return state.turns[0]?.id;
    const page = await request("thread/turns/list", {
      threadId,
      sortDirection: "asc",
      ...conversationPage({ itemsView: "full" }, activeSideStorage),
      limit: 1,
    });
    current();
    if (!isCurrent() || !page.data[0]) return null;
    rememberSavedPage(page, undefined, "asc");
    const first = page.data[0];
    if (!state.turns.some((turn) => turn.id === first.id)) {
      state.historyTurn = safeTurn(first);
      changed();
    }
    return first.id;
  }

  async function locateTurn(
    threadId,
    turnId,
    turnCursor,
    isCurrent = () => true,
    itemId,
    role,
  ) {
    const prepared = linkedLocation;
    const savedLegacy = turnCursor && state.thread?.historyMode === "legacy";
    if (savedLegacy && state.connection !== "connected") {
      const turn = loadedSearchTurn({turnId, turnCursor});
      return hasLoadedHistory(threadId) && isCurrent() && Boolean(turn) &&
        hasSearchMessage(turn, itemId, role) && turnViewId(turn);
    }
    const earlier = turnId === state.historyTurn?.id || turnId === turnViewId(state.historyTurn);
    if (state.connection !== "connected")
      return Boolean(
        turnId &&
          hasLoadedHistory(threadId) &&
          isCurrent() &&
          (earlier ||
            state.turns.some((turn) => turnViewId(turn) === turnId)),
      );
    const verify = historyAccess(threadId);
    const current = () => {
      verify();
      return isCurrent();
    };
    if (!turnId || !current()) return false;
    const userItem = userSearchEditsSupported && turnCursor && role !== "assistant" ? itemId : undefined;
    if (savedLegacy) {
      if (!supportsSavedMessageSearch()) return false;
    } else {
      const recentTurn = state.turns.find((turn) => turnViewId(turn) === turnId);
      if (userItem && (recentTurn || earlier)) {
        const turn = recentTurn ?? state.historyTurn;
        if (!hasSearchMessage(turn, userItem, role) ||
            !await loadIndexedUserEdits(threadId, turn, userItem, current) || !current()) return false;
      }
      if (recentTurn) {
        if (prepared?.turnId === turnId && linkedLocation === prepared) linkedLocation = null;
        clearHistoryTurn();
        return true;
      }
      if (earlier) return true;
    }
    if (activeSideStorage === "temporary") return false;
    if (!turnCursor && olderCursor && turnLocationSupported && state.thread.historyMode === "paginated") {
      const method = "thread/turns/locate";
      try {
        const located = await request(method, { threadId, turnId });
        if (!current() || located?.turnCursor === null) return false;
        if (typeof located?.turnCursor !== "string" || !located.turnCursor)
          throw new Error("Codex returned an invalid turn location.");
        turnCursor = located.turnCursor;
      } catch (error) {
        if (!current()) return false;
        if (!unavailableHistoryMethod(error, method)) throw error;
        turnLocationSupported = false;
      }
    }
    if (!turnCursor) {
      // Receipts identify a turn but carry no page cursor. Check cheap turn headers first.
      let cursor = olderCursor;
      const seen = new Set();
      while (cursor && current()) {
        if (seen.has(cursor))
          throw new Error("Codex returned a repeated turn cursor.");
        seen.add(cursor);
        const page = await request("thread/turns/list", {
          threadId,
          cursor,
          limit: 32,
          itemsView: "notLoaded",
          sortDirection: "desc",
        });
        if (!current()) return false;
        const index = page.data.findIndex((turn) => turn.id === turnId);
        if (index >= 0) {
          const found = await turnFromHeaders(threadId, page, cursor, index, current);
          if (!found || !current()) return false;
          state.historyTurn = state.turns.some((turn) => turn.id === turnId) ? null : found;
          changed();
          return true;
        }
        cursor = page.nextCursor;
      }
      return false;
    }
    let page;
    if (!itemId && prepared?.page && prepared.turnId === turnId && prepared.turnCursor === turnCursor &&
        prepared.current() && linkedTurn?.(threadId, state.mainId) === turnId) {
      page = await prepared.page.catch(() => null);
      if (!current()) return false;
      if (linkedLocation !== prepared || page?.data?.length !== 1 || page.data[0]?.id !== turnId)
        page = null;
      if (linkedLocation === prepared) linkedLocation = null;
    }
    page ??= await request("thread/turns/list", {
      threadId,
      cursor: turnCursor,
      limit: 1,
      ...(userItem && { webUserSearchItem: userItem }),
      ...conversationPage({ itemsView: "full" }, activeSideStorage),
      sortDirection: "desc",
    });
    if (!current() || page.data?.[0]?.id !== turnId) return false;
    if (savedLegacy) return locateLegacySearchTurn(threadId, turnCursor, page, itemId, role, current, userItem);
    rememberSavedPage(page, turnCursor);
    const loaded = state.turns.find(turn => turn.id === turnId);
    if (userItem) {
      if (!hasSearchMessage(page.data[0], userItem, role)) return false;
      const item = page.data[0].items?.find(row => row.id === userItem);
      if (!rememberUserEdits(item, loaded ? loaded.items?.find(row => row.id === userItem) ?? null : item)) return false;
    }
    state.historyTurn = loaded ? null : safeTurn(page.data[0]);
    changed();
    return true;
  }

  function clearHistoryTurn() {
    if (state.historyTurn) {
      state.historyTurn = null;
      changed();
    }
  }

  function hasSearchMessage(turn, itemId, role) {
    if (!itemId) return true;
    const items = turn.items.filter(item => item.id === itemId);
    if (items.length !== 1) return false;
    const type = items[0].type;
    return (type === "userMessage" && (role == null || role === "user")) ||
      (type === "agentMessage" && (role == null || role === "assistant"));
  }

  async function locateLegacySearchTurn(threadId, turnCursor, page, itemId, role, current, userItem) {
    const target = page.data[0];
    if (page.backwardsCursor !== turnCursor || page.data.length !== 1 ||
        !Array.isArray(target.items) || (target.itemsView && target.itemsView !== "full") ||
        !hasSearchMessage(target, itemId, role)) return false;
    const loaded = await findSavedAttempt(threadId, state.turns, target, turnCursor, current);
    if (!current()) return false;
    if (loaded && state.turns.includes(loaded)) {
      // The inclusive cursor survives edits to a legacy turn's messages.
      if (!sameSearchMessages(target, loaded)) return false;
      if (userItem && !rememberUserEdits(target.items.find(row => row.id === userItem),
          loaded.items.find(row => row.id === userItem) ?? null)) return false;
      clearHistoryTurn();
      return turnViewId(loaded);
    }
    if (userItem) rememberUserEdits(target.items.find(row => row.id === userItem));
    rememberSavedPage(page, turnCursor);
    const saved = safeTurnWithQuestions(target, null);
    state.historyTurn = legacySearchAnchors.get(target.id) === null || state.turns.some(turn => turn.id === target.id)
      ? { ...saved, [legacyAttempt]: turnCursor } : saved;
    changed();
    return turnViewId(state.historyTurn);
  }

  function safeQuestionItem(item, turnId) {
    if (!isQuestionOutput(item)) return item;
    const observed = turnId && state.observedQuestions.find(
      (q) => q.turnId === turnId && q.callId === item.id,
    );
    if (observed) {
      const resolved = finishQuestion(observed, item);
      state.observedQuestions = state.observedQuestions.map((q) =>
        q === observed ? resolved : q,
      );
    }
    // An output without its typed prompt cannot distinguish secret answer fields.
    return { ...item, output: undefined };
  }

  function safeTurn(turn) {
    return safeTurnWithQuestions(turn, turn.id);
  }

  function safeTurnWithQuestions(turn, observedTurnId) {
    if (!turn.items?.some(isQuestionOutput)) return turn;
    const items = turn.items.map((item) => safeQuestionItem(item, observedTurnId));
    keepSavedPage(turn.items, items);
    return { ...turn, items };
  }

  function watchFilePreview({ path }, onChange) {
    previewWatch?.stop();
    const watch = { path, onChange, stop, watchId: null, registered: false };
    previewWatch = watch;
    subscribeFilePreview();
    return stop;

    function stop() {
      if (previewWatch !== watch) return;
      previewWatch = null;
      clearTimeout(watch.retry);
      if (watch.watchId && state.connection === "connected")
        request("web/filePreview/unwatch", { watchId: watch.watchId }).catch(
          () => {},
        );
    }
  }

  function subscribeFilePreview() {
    const watch = previewWatch;
    if (!watch || state.connection !== "connected") return;
    clearTimeout(watch.retry);
    const wasOpen = Boolean(watch.watchId);
    const watchId = crypto.randomUUID();
    watch.watchId = watchId;
    watch.registered = false;
    const current = () =>
      previewWatch === watch &&
      watch.watchId === watchId &&
      state.connection === "connected";
    request("web/filePreview/watch", { path: watch.path, watchId }).then(
      (result) => {
        if (
          current() &&
          result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          Object.keys(result).length === 0
        ) {
          // Recheck edits made between the first preview read and watch registration.
          watch.registered = true;
          watch.onChange();
        }
      },
      () => {
        if (wasOpen && current()) watch.onChange();
      },
    );
  }

  function restartBlocker(prepared = false) {
    const catalog = !singleThreadId && !state.selectedId && !state.mainId && !subscription &&
      !state.thread && state.catalogStatus === "ready";
    const saved = hasLoadedHistory(state.selectedId) && state.thread.ephemeral === false;
    if (state.selectedId !== state.mainId &&
        (!saved || !sideLinkOpenSupported || state.sideStorage !== "attached" || activeSideStorage !== "attached" ||
          state.thread.attachedToThreadId !== state.mainId || state.thread.threadSource !== "tui_side_chat" ||
          state.thread.canAcceptDirectInput !== true ||
          state.mainThread?.id !== state.mainId || !activeOriginSession(state.mainThread) ||
          state.mainThread.ephemeral !== false || !state.mainThread.path || subscription !== state.selectedId))
      return "side";
    if ((!catalog && !saved) || socket?.readyState !== 1 || state.connection !== "connected" ||
        state.loadingThread || state.sessionUnavailable || state.temporarySideId || state.creatingSide)
      return "session";
    const ui = restartUiBlocker();
    if (ui) return ui;
    if (state.requests.length) return "request";
    if (!prepared && (state.activeTurnId || state.waitingForResponse || (saved && state.thread.status?.type === "active")))
      return "turn";
    if (!prepared && (state.queued.length || state.queueStartingId)) return "queue";
    if (saved && state.thread.status?.type !== "idle" && !(prepared && state.thread.status?.type === "active")) return "session";
    for (const { method } of pending.values()) {
      if (method !== "thread/list" && method !== "thread/loaded/list" &&
          method !== "web/catalog/loadedMembership") return "session";
    }
    return "";
  }

  function voteOnRestart(round, blocker) {
    restartRound = blocker ? undefined : round;
    deferredRestartRound = blocker ? round : undefined;
    socket.send(JSON.stringify({ method: "web/restart/vote", params: {
      round, ready: !blocker, ...(blocker && { reason: blocker }),
    } }));
    if (state.restartWaiting !== blocker) {
      state.restartWaiting = blocker;
      changed();
    }
  }

  function recheckRestart() {
    if (deferredRestartRound === undefined) return;
    const blocker = restartBlocker(retryPrepareVisit?.() === true);
    if (blocker) {
      state.restartWaiting = blocker;
    } else {
      const round = deferredRestartRound;
      deferredRestartRound = undefined;
      state.restartWaiting = "";
      socket.send(JSON.stringify({ method: "web/restart/retry", params: { round } }));
    }
  }

  function setDaemonDrain(draining, id = null, canForce = false, {
    runningTurns = null, startedAt = null, pendingRequests = null, waitingForUser = null,
    childAgentTurns = null, pauseRequestedTurns = null, countsChangedAt = null,
  } = {}) {
    const previous = state.daemonDrain;
    if (draining) {
      if (drainingPeer !== socket || previous?.id !== id) {
        state.daemonDrain = { id, canForce, runningTurns, startedAt, pendingRequests, waitingForUser, childAgentTurns, pauseRequestedTurns, countsChangedAt };
        if (id && previous?.id === id && previous.force === "accepted")
          state.daemonDrain.force = "accepted";
      } else {
        const sameAction = previous.canForce === canForce;
        if (sameAction && previous.runningTurns === runningTurns && previous.startedAt === startedAt &&
            previous.pendingRequests === pendingRequests && previous.waitingForUser === waitingForUser &&
            previous.childAgentTurns === childAgentTurns && previous.pauseRequestedTurns === pauseRequestedTurns &&
            previous.countsChangedAt === countsChangedAt) return;
        Object.assign(previous, { canForce, runningTurns, startedAt, pendingRequests, waitingForUser, childAgentTurns, pauseRequestedTurns, countsChangedAt });
        if (sameAction && onDrainProgress) {
          onDrainProgress();
          return;
        }
      }
      drainingPeer = socket;
    } else {
      if (!previous) return;
      state.daemonDrain = null;
      drainingPeer = null;
      canCheckDrainWriter = false;
      leaveDrainQueue();
    }
    changed();
  }

  async function forceDaemonRestart(drain) {
    if (!daemonDrainSupported || !drain?.canForce || drain !== state.daemonDrain ||
        drain.force || drainingPeer !== socket || socket?.readyState !== 1) return;
    const peer = socket;
    drain.force = "sending";
    drain.error = "";
    changed();
    try {
      const result = await request("web/daemon/forceRestart", { drainId: drain.id });
      if (result?.accepted !== true) throw new Error("The daemon did not confirm the restart.");
      drain.force = "accepted";
    } catch (error) {
      drain.force = "";
      drain.error = error.message || "The daemon did not confirm the restart.";
    }
    if (peer === socket && drain === state.daemonDrain) changed();
  }

  function notify(method, p, local = false) {
    if (method === "web/session/writerWatch") {
      if (openingWriter?.id === p.threadId) openingWriter.watching = true;
      if (p.threadId === state.selectedId) writerRetry?.watching();
      return;
    }
    if (method === "web/session/writerReleased") {
      if (openingWriter?.id === p.threadId) {
        openingWriter.released = true;
        openingWriter.notify(openingWriter);
      }
      if (writerRetry && p.threadId === state.selectedId) {
        writerRetry.released = true;
        writerRetry.pendingRelease = true;
        writerRetry.poll();
      }
      return;
    }
    if (method === "web/daemon/drainState") {
      if (daemonDrainSupported && typeof p.draining === "boolean") {
        const id = typeof p.drainId === "string" && p.drainId.trim() ? p.drainId : null;
        const runningTurns = id && Number.isSafeInteger(p.runningTurns) && p.runningTurns >= 0 ? p.runningTurns : null;
        const startedAt = id && Number.isSafeInteger(p.startedAt) && p.startedAt > 0 &&
          Number.isSafeInteger(p.startedAt * 1000) ? p.startedAt : null;
        const pendingRequests = id && Number.isSafeInteger(p.pendingRequests) && p.pendingRequests >= 0 ? p.pendingRequests : null;
        const turnCount = value => runningTurns != null && Number.isSafeInteger(value) &&
          value >= 0 && value <= runningTurns ? value : null;
        const countsChangedAt = runningTurns != null && startedAt != null && Number.isSafeInteger(p.countsChangedAt) &&
          p.countsChangedAt >= startedAt && Number.isSafeInteger(p.countsChangedAt * 1000) ? p.countsChangedAt : null;
        setDaemonDrain(p.draining, id, Boolean(id) && p.canForce === true, {
          runningTurns, startedAt, pendingRequests, countsChangedAt,
          waitingForUser: turnCount(p.waitingForUser), childAgentTurns: turnCount(p.childAgentTurns),
          pauseRequestedTurns: turnCount(p.pauseRequestedTurns),
        });
      }
      return;
    }
    if (method === "web/restart/waiting") {
      if (["opening", "request", "side", "unsaved"].includes(p.reason) && state.restartWaiting !== p.reason) {
        state.restartWaiting = p.reason;
        changed();
      }
      return;
    }
    if (method === "web/restart/check" || method === "web/restart/close") {
      if (socket?.readyState !== 1 || !Number.isInteger(p.round)) return;
      const check = method === "web/restart/check";
      if (!check && restartRound !== p.round) return;
      if (!check) {
        restartRound = undefined;
        const blocker = restartBlocker(preparedRestartVisit?.() === true);
        retryPrepareVisit = preparedRestartVisit;
        preparedRestartVisit = undefined;
        if (!blocker) return socket.close();
        deferredRestartRound = p.round;
        state.restartWaiting = blocker;
        changed();
        return;
      }
      checkingRestartRound = p.round;
      preparedRestartVisit = undefined;
      restartRound = deferredRestartRound = undefined;
      retryPrepareVisit = p.canPrepareReconnect === true && subscription && subscription === state.selectedId
        ? sessionVisit(subscription) : undefined;
      const blocker = restartBlocker();
      if ((blocker === "turn" || blocker === "queue") && retryPrepareVisit && !restartBlocker(true)) {
        const current = retryPrepareVisit;
        // A declined preparation waits for the turn itself to become idle.
        retryPrepareVisit = undefined;
        const peer = socket;
        request("web/restart/prepare", {threadId:state.selectedId, round:p.round}).then(
          result => result?.ready === true, () => false,
        ).then(ready => {
          if (checkingRestartRound !== p.round || socket !== peer) return;
          if (ready && current()) retryPrepareVisit = preparedRestartVisit = current;
          voteOnRestart(p.round, restartBlocker(Boolean(preparedRestartVisit)));
        });
      } else {
        voteOnRestart(p.round, blocker);
      }
      return;
    }
    if (method === "web/filePreview/watchEnded") {
      if (previewWatch?.registered && previewWatch.watchId === p.watchId) {
        previewWatch.registered = false;
        previewWatch.retry = setTimeout(subscribeFilePreview, 1000);
      }
      return;
    }
    if (method === "web/filePreview/changed") {
      if (previewWatch?.registered && previewWatch.watchId === p.watchId)
        previewWatch.onChange();
      return;
    }
    if (method === "web/statusLine/changed") {
      state.statusLineRevision++;
      changed();
      return;
    }
    if (method === "web/preferences/changed") {
      try {
        applyPreferences(p);
      } catch (error) {
        preferencesError(error);
      }
      return;
    }
    if (
      filePreviewOnly &&
      method !== "account/updated" &&
      (!singleThreadId ||
        ![
          "thread/settings/updated",
          "thread/archived",
          "thread/unarchived",
          "thread/deleted",
        ].includes(method))
    )
      return;
    if (method === "account/rateLimits/updated") {
      quotas.update(p.rateLimits);
      return;
    }
    if (method === "account/updated") {
      if (p.reason === "workspaceRoutingReady") {
        resetPinScope();
        pinRevision++;
        changed();
        refresh(true).catch(report);
        return;
      }
      clearGoal();
      state.autoAnswer = null;
      state.requests = state.requests.filter(
        (r) =>
          r.method !== ELICITATION_REQUEST &&
          r.method !== "item/tool/requestUserInput",
      );
      state.observedQuestions = [];
      state.historyTurn = null;
      state.hookRuns = [];
      previousAttachedId = unavailableParent = null;
      cancelOriginLookup();
      catalogAccount++;
      catalogAgents = undefined;
      if (bootResume) {
        bootResume.resolve();
        bootResume = null;
      }
      bootOpening = null;
      const revisit = scopedDirect && state.mainId === scopedDirect && state.selectedId === scopedDirect;
      if (revisit) {
        state.mainThread = null;
        if (subscription) request("thread/unsubscribe", { threadId: subscription }).catch(() => {});
        subscription = null;
        clearThread();
      }
      attachedReadUntil = new Map();
      leaveDrainQueue();
      stopWriterRetry();
      state.waitingForResponse = false;
      respondingTurnId = null;
      syncHostProcessPolling();
      openingSettings = null;
      state.temporarySideId = null;
      resetRecentSides();
      resetSideChats();
      recentArchive = null;
      restoringArchives.clear();
      childAgentVisit = null;
      cancelSavedSearches();
      closeArchived();
      projectListing = null;
      resetProjectNames();
      stopDecisionCheck(true);
      clearUnreadSearch();
      unreadPages.clear();
      unreadOnlyRows.clear();
      unreadRows.clear();
      decisionRows.clear();
      confirmedCatalogIds = null;
      catalogSearch = null;
      catalogColor = "";
      catalogCandidateIds = null;
      catalogDirectory = "";
      filterPage = newFilterPage();
      if (creating?.generation === selection) state.loadingThread = false;
      creating = null;
      listing = null;
      receiptReads.clear();
      visible = THREAD_PAGE;
      pinOrder = [];
      resetPinScope();
      pinRevision++;
      state.threads = [];
      state.wakes = {};
      state.hasMoreThreads = false;
      state.catalogStatus = "loading";
      state.queued = [];
      state.queueReadFailed = false;
      if (!filePreviewOnly && state.selectedId && !revisit)
        void refreshQueue(state.selectedId);
      modelCatalogs.clear();
      modelSummaries.clear();
      trialEfforts.clear();
      catalogMarks.clear();
      holdUnread = false;
      catalogPeer = null;
      storedPages.clear();
      submissions.clear();
      unconfirmed.clear();
      sendingQuestions.clear();
      historyChanged = true;
      forgetPreviews();
      refreshDefaultEffort();
      if (revisit) {
        const id = scopedDirect;
        openThread(id, null, true).catch(error => {
          if (state.selectedId === id && state.threadLoadError === error.message) report(error);
        });
      } else changed();
      refresh().catch(report);
      return;
    }
    if (method === "model/list/changed") {
      modelCatalogs.delete(null);
      modelCatalogs.delete(p.modelProvider);
      modelSummaries.delete(null);
      modelSummaries.delete(p.modelProvider);
      if (
        state.thread &&
        (!state.thread.modelProvider || state.thread.modelProvider === p.modelProvider)
      ) {
        state.modelListRevision++;
        refreshDefaultEffort();
        changed();
      }
      return;
    }
    if (affectsProjectSessions(method, p)) {
      state.projectListRevision++;
      changed();
    }
    if (method === "project/changed") {
      const id = p.projectId;
      if (!projectNames.has(id) && !projectLookup?.has(id)) return;
      projectLookup?.delete(id);
      projectNames.set(
        id,
        p.changeType === "deleted"
          ? { name: "" }
          : { name: projectName(id), retryAt: 0 },
      );
      state.catalogMetadataRevision++;
      changed();
      return;
    }
    const id = p.threadId;
    if (checkingDirectSession(id) &&
        (method.startsWith("item/") || method.startsWith("turn/") || method.startsWith("hook/") ||
         method === "thread/tokenUsage/updated" || method === "thread/settings/updated"))
      return;
    if (focusedCheckout && id === focusedPreviewId) observeFocusedCheckout(method, p);
    if (method === "thread/closed" || method === "thread/unarchived" || method === "thread/deleted")
      attachedReadUntil.delete(id);
    if (method === "thread/started") attachedReadUntil.delete(p.thread?.id);
    recentSideEvent(method, p);
    if (id && method === "serverRequest/resolved") onRequestResolved?.(id, p.requestId);
    if (id && (method === "thread/archived" || method === "thread/deleted")) {
      if (savedSearchRenames) {
        (removedSavedSearchRows ??= new Map()).set(id, method);
        state.catalogMetadataRevision++;
      }
      catalogAgents?.removed.add(id);
      catalogAgents?.rows.delete(id);
      if (
        childAgentVisit?.current() &&
        (childAgentVisit.loading || childAgentVisit.rows.has(id))
      ) {
        childAgentVisit.removed.add(id);
        childAgentVisit.rows.delete(id);
        childAgentVisit.revision++;
      }
      if (id === sessionOrigin("parent")) unavailableParent = id;
      if (id === previousAttachedId) previousAttachedId = null;
    } else if (id && method === "thread/unarchived") {
      if (removedSavedSearchRows?.get(id) === "thread/archived") {
        removedSavedSearchRows.delete(id);
        state.catalogMetadataRevision++;
      }
      if (id === unavailableParent) unavailableParent = null;
      if (catalogAgents?.roots || catalogAgents?.removed.has(id)) {
        catalogAgents.expires = 0;
        void discoverCatalogAgents(socket);
      }
    }
    if (method === "thread/unarchived" || method === "thread/deleted")
      forgetArchived(id);
    else if (method === "thread/archived") invalidateArchiveRestores(id);
    if (method === "web/autoAnswer/changed") {
      applyAutoAnswer(p);
      return;
    }
    if (sessionBatch?.targets.has(id) && method === "thread/archived")
      sessionBatch.archived.add(id);
    if (method === "web/sideConversation/queuedResult") {
      if (temporaryDrafts.get(p.id)?.sideId === id)
        finishSideDraft(
          p.id,
          p.accepted ? "settled" : "recover",
          p.accepted
            ? undefined
            : "The daemon did not start this queued side message.",
        );
      return;
    }
    if (method === "thread/closed") {
      if (state.temporarySideId === id) {
        state.temporarySideId = null;
        changed();
      }
      if (openingOrigin?.id === id) openingOrigin.removed = true;
      for (const [key, draft] of temporaryDrafts)
        if (draft.sideId === id)
          finishSideDraft(
            key,
            "recover",
            "The temporary side disconnected before delivery was confirmed.",
          );
      if (
        state.sideStorage === "temporary" &&
        state.sideChats.some((chat) => chat.id === id)
      ) {
        state.sideChats = state.sideChats.filter((chat) => chat.id !== id);
        if (state.availableSideId === id) state.availableSideId = null;
        sideProbe?.removed.add(id);
        sideListUpdates?.removed.add(id);
        nextSideCheck = 0;
        changed();
      }
    }
    if (method === "skills/changed") {
      skillCatalogs.clear();
      state.skillsRevision = (state.skillsRevision ?? 0) + 1;
      changed();
      return;
    }
    if (method === "web/sideConversation/changed") {
      handshake.clearRecentSides?.();
      invalidateRecentSides(id);
      if (state.mainId === id) {
        nextSideCheck = 0;
        changed();
      }
      return;
    }
    const viewingSide = id === state.selectedId && id !== state.mainId;
    if (method === "thread/unarchived") {
      recentSideRequest?.removed.delete(id);
      if (archivedSides.delete(id)) {
        invalidateRecentSides(state.mainId);
        nextSideCheck = 0;
        changed();
      }
      sideProbe?.removed.delete(id);
      sideListUpdates?.removed.delete(id);
    }
    if (method === "thread/name/updated") {
      const name = p.threadName ?? null;
      sideListUpdates?.names.set(id, name);
      if (viewingSide || state.sideChats.some(chat => chat.id === id))
        state.sideChats = state.sideChats.map(chat => chat.id === id ? { ...chat, name } : chat);
    }
    if (method === "thread/archived" || method === "thread/deleted") {
      if (openingOrigin?.id === id) openingOrigin.removed = true;
      decisionRows.delete(id);
      unreadRows.delete(id);
      unreadOnlyRows.delete(id);
      unreadCheck?.removed.add(id);
      decisionCheck?.removed.add(id);
      decisionCheck?.checked.delete(id);
      removeCatalogSearchHit(id);
      sideProbe?.removed.add(id);
      sideListUpdates?.removed.add(id);
      const archive = sideArchives.get(id);
      if (archive) archive.confirmed = true;
      if (
        state.availableSideId === id ||
        viewingSide ||
        archive ||
        sideOpen?.id === id ||
        state.sideChats.some(chat => chat.id === id)
      ) {
        removeSide(id, method.slice("thread/".length));
        return;
      }
    }
    if (
      state.mainId === id &&
      activeSideStorage &&
      (method === "thread/archived" || method === "thread/deleted")
    ) {
      if (singleThreadId)
        unavailable(`This session was ${method.slice(7)}.`, method.slice(7));
      else openThread(null).catch(report);
      return;
    }
    if (singleThreadId) {
      if (
        id !== singleThreadId &&
        (id !== state.selectedId || !activeSideStorage)
      )
        return;
      if (method === "thread/archived" || method === "thread/deleted") {
        const removal = method.slice("thread/".length);
        unavailable(`This session was ${removal}.`, removal);
        return;
      }
      if (method === "thread/unarchived" && removed === "archived") {
        removed = null;
        openThread(id).catch(report);
        return;
      }
      if (state.sessionUnavailable) return;
    }
    if (method === "thread/readState/changed") {
      const readState = readReceipt(p.readState);
      if (id && readState) {
        if (state.thread?.id === id) {
          // Explicit marks from another client must survive the current visit.
          if (readState.firstUnread?.type !== "threadStart") holdUnread = false;
          else if (state.thread.readState?.firstUnread?.type !== "threadStart")
            holdUnread = true;
        }
        updateReceipt(id, readState, !frozenReceipt);
      }
      return;
    }
    if (method === "thread/closed" && state.selectedId === id) {
      if (subscription === id) subscription = null;
      state.waitingForResponse = false;
      respondingTurnId = null;
      state.autoAnswer = null;
      updateReceipt(id, undefined);
      return;
    }
    if (method === "thread/settings/updated") {
      const settings = p.threadSettings;
      if (!id || !settings) return;
      if (state.selectedId !== id) {
        if (updateCatalogModel(id, settings)) changed();
        return;
      }
      permissionsRevision++;
      if (settings.cwd && settings.cwd !== state.thread?.cwd)
        permissionCatalog = null;
      const snapshot = {
        cwd: settings.cwd,
        environments: settings.environments,
        runtimeWorkspaceRoots: settings.runtimeWorkspaceRoots,
        ...(Object.hasOwn(settings, "model") ? { model: settings.model } : {}),
        ...(Object.hasOwn(settings, "modelProvider")
          ? { modelProvider: settings.modelProvider }
          : {}),
        ...(Object.hasOwn(settings, "serviceTier") && {
          serviceTier: settings.serviceTier,
        }),
        reasoningEffort:
          settings.collaborationMode?.settings?.reasoning_effort ??
          settings.effort ??
          null,
        collaborationMode: settings.collaborationMode,
        ...permissionSnapshot(settings),
      };
      if (state.thread?.id === id) applySettings(snapshot);
      else {
        openingSettings = { ...openingSettings, ...snapshot };
        if (updateCatalogModel(id, settings)) changed();
      }
      return;
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      if (
        !id ||
        id !== goalOwner ||
        id !== state.selectedId ||
        id !== state.thread?.id ||
        state.connection !== "connected" ||
        (method === "thread/goal/updated" && p.goal?.threadId !== id)
      )
        return;
      if (setGoal(method === "thread/goal/updated" ? p.goal : null, id)) {
        goalRevision++;
        changed();
      }
      return;
    }
    if (method === "thread/tokenUsage/updated" && state.selectedId === id) {
      contextRevision++;
      state.tokenUsage = p.tokenUsage;
      changed();
      return;
    }
    if (!singleThreadId) {
      observeCatalogActivity(method, p);
      if (method === "thread/status/changed") invalidatePreview(id);
      const itemChanged =
        method === "item/completed" &&
        ["agentMessage", "userMessage"].includes(p.item?.type);
      if (itemChanged && p.turnId && p.item.id) {
        const saved = details.get(id);
        const row = catalogRow(id);
        if (
          row?.hasPendingAsyncQuestion &&
          saved?.questionSources &&
          (p.item.type === "userMessage" ||
            saved.questionSources.has(p.item.id))
        ) {
          const sources = saved.pendingSources ?? saved.questionSources;
          if (p.item.type === "userMessage") {
            const scan = catalogQuestionScan(row.historyMode === "legacy");
            scan.observe(p.item, p.turnId);
            if (!scan.complete) scan.useCached(sources);
            saved.pendingSources = scan.sources;
          } else {
            saved.pendingSources = new Map(sources);
            saved.pendingSources.delete(p.item.id);
          }
          updatePendingQuestions(id);
          changed();
        }
        // A completion may revise a historical item behind the cached head.
        if (saved?.head)
          (saved.changedItems ??= new Set()).add(
            JSON.stringify([p.turnId, p.item.id]),
          );
      }
      if (
        method === "turn/started" ||
        method === "turn/completed" ||
        method === "thread/reverted" ||
        itemChanged
      )
        invalidatePreview(id, true, method === "thread/reverted");
    }
    if (
      method === "thread/archived" ||
      method === "thread/deleted" ||
      method === "thread/name/updated" ||
      method === "thread/unarchived"
    ) {
      if (method === "thread/archived" || method === "thread/deleted") liveCatalogTurns.delete(id);
      historyChanged = true;
      if (method !== "thread/name/updated") filterPage.checked.delete(id);
    }
    if (
      method === "thread/status/changed" ||
      method === "thread/name/updated" ||
      method === "thread/project/updated" ||
      method === "thread/section/changed"
    ) {
      if (method === "thread/project/updated") {
        if (p.projectId !== null && typeof p.projectId !== "string") return;
        if (p.projectId && !projectName(p.projectId)) {
          projectLookup?.delete(p.projectId);
          projectNames.delete(p.projectId);
        }
        state.catalogMetadataRevision++;
      }
      const sharedPin = Boolean(pinnedSectionId && p.sectionId === pinnedSectionId);
      if (method === "thread/section/changed" && sharedPinIds) {
        if (sharedPin) sharedPinIds.add(id);
        else sharedPinIds.delete(id);
      }
      const fields =
        method === "thread/status/changed"
          ? { status: { ...p.status, [activityOrder]: ++nextActivityOrder } }
          : method === "thread/name/updated"
            ? { name: p.threadName ?? null }
            : method === "thread/project/updated"
              ? { projectId: p.projectId }
              : {
                  isPinned: sharedPin || Boolean(devicePins?.ready && devicePins.ids.has(id) && hasCatalogMembership(id)),
                };
      if (method === "thread/name/updated" && savedSearchRenames && savedSearchRenames.get(id) !== fields.name) {
        savedSearchRenames.set(id, fields.name);
        state.catalogMetadataRevision++;
      }
      patchCatalogAgent(id, fields);
      if (fields.status && childAgentVisit?.current()) {
        childAgentVisit.pendingStatuses?.set(id, fields.status);
        const child = childAgentVisit.rows.get(id);
        if (child) {
          childAgentVisit.rows.set(id, { ...child, status: fields.status });
          childAgentVisit.revision++;
          if (childPreviewParent === state.selectedId && !catalogRow(id)) {
            pendingChildPreviews.add(id);
            loadPreviews();
          }
        }
      }
      if (listing)
        listing.patches.set(id, { ...listing.patches.get(id), ...fields });
      const previous = state.threads;
      updateRow(id, fields);
      if (previous !== state.threads && (fields.status || method === "thread/name/updated"))
        onCatalogRowChange?.(previous, state.threads);
      if (state.mainThread?.id === id)
        state.mainThread = { ...state.mainThread, ...fields };
      if (method === "thread/section/changed") {
        // The targeted section move is committed before the final catalog read. Its broadcast
        // may arrive during that read and carries no additional ordering information.
        const expectedMove =
          !local &&
          sessionBatch?.peer === socket &&
          sessionBatch.account === catalogAccount &&
          sessionBatch.action === (sharedPin ? "pin" : "unpin") &&
          sessionBatch.deferredPinNotes.delete(id);
        if (!expectedMove || sessionBatch.deferRefresh) pinRevision++;
        if (!fields.isPinned) pinOrder = pinOrder.filter((pin) => pin !== id);
        else if (!pinOrder.includes(id)) pinOrder.push(id);
        state.threads = orderRows([...state.threads]);
        if (!singleThreadId && (!expectedMove || sessionBatch.deferRefresh))
          refresh(true).catch(report);
      }
      if (state.thread?.id === id)
        state.thread = { ...state.thread, ...fields };
      changed();
      return;
    }
    if (
      method === "thread/reverted" ||
      method === "thread/deleted" ||
      method === "thread/archived"
    )
      clearQuestionDelivery(id);
    if (method === "thread/deleted" || method === "thread/archived") {
      listing?.archived.add(id);
      replaceCatalogRows(state.threads.filter((row) => row.id !== id));
      changed();
    }
    if (
      ["thread/reverted", "thread/archived", "thread/deleted"].includes(method)
    )
      state.hookRuns = state.hookRuns.filter((run) => run.threadId !== id);
    if (!id || id !== state.selectedId) return;
    if (method === "item/completed" && p.item?.type === "commandExecution")
      onCommandCompleted?.(id, p.item);
    if (method === "hook/started" || method === "hook/completed") {
      const run = p.run,
        started = method === "hook/started";
      if (
        frozenReceipt ||
        run?.eventName !== "preToolUse" ||
        typeof run.id !== "string" ||
        !run.id.trim() ||
        (p.turnId != null && (typeof p.turnId !== "string" || !p.turnId)) ||
        (started
          ? run.status !== "running"
          : !["completed", "failed", "blocked", "stopped"].includes(run.status))
      )
        return;
      const owners = state.hookRuns.filter(
        (r) => r.threadId === id && r.id === run.id,
      );
      // Only an unambiguous start or completion can supply a missing turn ID.
      const prior =
        owners.find((r) => r.turnId === (p.turnId ?? null)) ??
        (owners.length === 1 && (!owners[0].turnId || !p.turnId)
          ? owners[0]
          : null);
      const finished = prior && prior.status !== "running";
      if (finished && (!p.turnId || prior.turnId)) return;
      const turnId = p.turnId ?? prior?.turnId ?? null;
      const turn = state.turns.findLast((t) => t.id === turnId);
      const after =
        turn || !turnId ? (turn?.items?.at(-1)?.id ?? null) : undefined;
      const item = finished
        ? { ...prior, turnId, after }
        : {
            type: "preToolCheck",
            id: run.id,
            threadId: id,
            turnId,
            after: prior?.turnId === turnId ? prior.after : after,
            status: run.status,
            statusMessage:
              typeof run.statusMessage === "string" ? run.statusMessage : "",
            durationMs: run.durationMs,
            entries: Array.isArray(run.entries)
              ? run.entries.filter(
                  (entry) =>
                    ["warning", "stop", "feedback", "error"].includes(
                      entry?.kind,
                    ) &&
                    typeof entry.text === "string" &&
                    entry.text.trim(),
                )
              : [],
            [activityOrder]: ++nextActivityOrder,
          };
      // Turn snapshots omit hook notifications. Keep the most recent runs in this tab.
      state.hookRuns = prior
        ? state.hookRuns.with(state.hookRuns.indexOf(prior), item)
        : [...state.hookRuns, item].slice(-256);
      const catalog = liveCatalogTurns.get(id);
      if (started && catalog?.lastCheck && catalog.turn.id === turnId) {
        delete catalog.lastCheck;
        state.catalogMetadataRevision++;
      }
      changed();
      return;
    }
    if (method === "thread/queue/changed") {
      refreshQueue(id);
      return;
    } else if (method === "serverRequest/resolved") {
      state.requests = state.requests.filter((req) => req.id !== p.requestId);
      state.observedQuestions = state.observedQuestions.map((q) =>
        q.requestId === p.requestId && q.status !== "resolved"
          ? finishQuestion(q)
          : q,
      );
    } else if (method === "thread/reverted") {
      refreshRevertedHistory(id, true);
    } else if (method === "thread/archived" || method === "thread/deleted") {
      openThread(null).catch(report);
      refresh().catch(report);
    } else if (
      frozenReceipt &&
      (method.startsWith("turn/") || method.startsWith("item/"))
    ) {
      return;
    } else if (!state.thread || state.loadingThread) {
      return;
    } else if (method === "model/safetyBuffering/updated") {
      if (
        frozenReceipt ||
        !p.turnId ||
        p.turnId !== attachedTurnId(id) ||
        typeof p.showBufferingUi !== "boolean" ||
        respondingTurnId === p.turnId ||
        state.waitingForResponse === p.showBufferingUi
      )
        return;
      state.waitingForResponse = p.showBufferingUi;
    } else if (method === "turn/started" || method === "turn/completed") {
      receivedTrialTurn = true;
      const turn = safeTurn(p.turn);
      const prior = state.turns.findLast((old) => old.id === turn.id);
      if (method === "turn/started" && state.thread.historyMode === "legacy" &&
          prior && prior.status !== "inProgress") {
        state.turns = markLegacyAttempts([...state.turns, turn], legacySearchAnchors);
      } else {
        state.turns = replaceById(state.turns, mergeSavedTurn(prior, turn));
      }
      if (state.turns.at(-1)?.id === turn.id && method === "turn/completed") {
        if (!worktreeScopeChanged && localWorktreeDirectory(state.thread.environments, state.thread.cwd) &&
            lastWorktreeCommand(turn)) {
          // A partial completion can repeat an earlier parallel command.
          rememberWorktreeCommand(turn.id, lastWorktreeCommand(state.turns.at(-1)));
        }
        worktreeRevision++;
      }
      if (state.historyTurn?.id === turn.id) {
        const anchor = searchTurnCursor(state.historyTurn);
        if (anchor && state.historyTurn[legacyAttempt] !== anchor)
          state.historyTurn = { ...state.historyTurn, [legacyAttempt]: anchor };
      }
      if (method === "turn/started" && state.activeTurnId !== turn.id) {
        state.activeTurnId = turn.id;
        state.mcpProgress = null;
        state.waitingForResponse = false;
        respondingTurnId = null;
      } else if (method === "turn/completed" && state.activeTurnId === turn.id) {
        state.activeTurnId = null;
        state.waitingForResponse = false;
        respondingTurnId = null;
      }
    } else if (method === "item/mcpToolCall/progress") {
      if (
        !p.turnId || p.turnId !== attachedTurnId(id) ||
        !p.itemId || typeof p.message !== "string" || !p.message.trim()
      ) return;
      const turn = state.turns.findLast((turn) => turn.id === p.turnId);
      const item = turn?.items?.find((item) => item.id === p.itemId);
      if (
        turn?.status !== "inProgress" || item?.type !== "mcpToolCall" ||
        !isExecutingTool(item) || state.mcpProgress?.get(item.id)?.message === p.message
      ) return;
      state.mcpProgress = new Map(state.mcpProgress).set(item.id, {
        message: p.message,
        [activityOrder]: ++nextActivityOrder,
      });
    } else if (
      (method === "turn/plan/updated" || method === "turn/diff/updated") &&
      p.turnId
    ) {
      const turn = state.turns.findLast((t) => t.id === p.turnId) ?? {
        id: p.turnId,
        status: "inProgress",
        items: [],
      };
      const change =
        method === "turn/plan/updated"
          ? { plan: { steps: p.plan, explanation: p.explanation } }
          : { diff: p.diff, [activityOrder]: ++nextActivityOrder };
      state.turns = replaceById(state.turns, { ...turn, ...change });
    } else if (
      method.startsWith("item/") &&
      p.turnId &&
      (p.itemId || p.item?.id)
    ) {
      const turnIndex = state.turns.findLastIndex((t) => t.id === p.turnId);
      const turn = state.turns[turnIndex] ?? { id: p.turnId, status: "inProgress", items: [] };
      const itemId = p.itemId ?? p.item?.id;
      const positions = turn.items.length > 1
        ? streamedItemPositions.get(turn.items) ?? indexTurnItems(turn.items)
        : null;
      const previous = positions
        ? turn.items[positions.get(itemId)?.first]
        : turn.items.find((old) => old.id === itemId);
      let item = updateItem(method, p, previous);
      if (!item) return;
      if (method === "item/completed" && p.turnId === state.activeTurnId)
        state.mcpProgress?.delete(item.id);
      if (
        state.waitingForResponse &&
        p.turnId === state.activeTurnId &&
        item.type === "agentMessage" &&
        (method === "item/started" ||
          (method === "item/agentMessage/delta" &&
            typeof p.delta === "string" &&
            p.delta.length > 0) ||
          (method === "item/completed" && item.text))
      ) {
        state.waitingForResponse = false;
        respondingTurnId = p.turnId;
      }
      if (isQuestionOutput(item)) {
        item =
          method === "item/completed"
            ? safeQuestionItem(item, p.turnId)
            : { ...item, output: undefined };
      }
      const before = state.turns;
      // Parallel tools can finish or stream output after a later row has appeared.
      item[activityOrder] = ++nextActivityOrder;
      const itemIndex = positions
        ? positions.get(item.id)?.last ?? -1
        : turn.items.findLastIndex((old) => old.id === item.id);
      const items = replaceAt(turn.items, itemIndex, item);
      keepSavedPage(turn.items, items);
      if (positions) {
        // Only the new snapshot can reuse the index after an append.
        streamedItemPositions.delete(turn.items);
        if (itemIndex === -1)
          positions.set(item.id, { first: turn.items.length, last: turn.items.length });
        streamedItemPositions.set(items, positions);
      }
      const commandOutput = method === "item/commandExecution/outputDelta" &&
        previous?.type === "commandExecution" && previous === turn.items[itemIndex];
      if (executingToolByItems.has(turn.items) && (
        commandOutput || (!executableTools.has(item.type) && !executableTools.has(previous?.type))
      )) {
        const latest = executingToolByItems.get(turn.items);
        executingToolByItems.set(items, commandOutput && latest === previous ? item : latest);
      }
      state.turns = replaceAt(state.turns, turnIndex, { ...turn, items });
      // An earlier parallel command can complete after the current checkout changed.
      if (item.type === "commandExecution" && (turnIndex === -1 || turnIndex === before.length - 1) &&
          (method === "item/started" || (method === "item/completed" && !worktreeScopeChanged)) &&
          item === items.findLast(entry => entry.type === "commandExecution"))
        rememberWorktreeCommand(turn.id, item);
      if (
        typeof p.delta === "string" && p.delta && turn === before.at(-1) &&
        turn.id === state.activeTurnId && turn.status === "inProgress" &&
        previous
      ) {
        if (
          method === "item/agentMessage/delta" && previous.type === "agentMessage" &&
          previous === turn.items.at(-1) &&
          previous[itemLifecycle] !== "item/completed" && !previous.questions?.length &&
          typeof previous.text === "string"
        ) {
          const hadText = replyHasText.get(previous) ?? /\S/.test(previous.text);
          replyHasText.set(item, hadText || /\S/.test(p.delta));
          if (hadText) recordOutputAppend(before, state.turns, itemIndex);
        } else if (commandOutput && isExecutingTool(previous)) {
          recordOutputAppend(before, state.turns, itemIndex);
        }
      }
      if (item.type === "agentMessage" && !previous?.text && item.text)
        onAgentMessage?.(id, turn.id, item.id);
    } else if (method === "error" && !p.willRetry) {
      if (
        isStreamRetryError(
          state.turns.findLast((turn) => turn.id === p.turnId),
          p.error.message,
        )
      )
        return;
      const failed = state.turns.findLast(turn => turn.id === p.turnId);
      if (failed && conversationBlock(p.error)) {
        state.turns = replaceById(state.turns, { ...failed, error: p.error });
      }
      state.error = p.error.message;
    } else {
      return;
    }
    changed();
  }

  function receive(message, replayed = false) {
    if (message.method && (bootCatalog || handshake.showingCatalog) && handshake.catalogNotice(message)) {
      bootCatalog = null;
      if (!handshake.applyCatalogStatus(message, replayed)) handshake.clearCatalog?.();
    }
    if (linkedLocation && (message.method?.startsWith("account/") ||
        (message.params?.threadId === state.selectedId && (
          ["turn/started", "turn/completed", "thread/reverted", "thread/archived", "thread/deleted", "thread/closed"].includes(message.method) ||
          (message.params.turnId === linkedLocation.turnId && message.method?.startsWith("item/")))))) linkedLocation = null;
    if (message.method === "web/sideConversation/attaching" && message.id === undefined) {
      const { requestId, threadId, sideThreadId } = message.params ?? {};
      if (sideOpen?.kind === "side" && sideOpen.requestId === requestId &&
          state.mainId === threadId && sideOpen.id === sideThreadId && sideOpen.current())
        sideOpen.checked = true;
      return;
    }
    if (message.method && message.id !== undefined) {
      if (
        !filePreviewOnly &&
        QUESTIONS.has(message.method) &&
        message.params?.threadId &&
        (message.method !== "item/tool/requestUserInput" ||
          message.params.questions == null ||
          validRequestQuestions(message.params.questions)) &&
        (message.method !== ELICITATION_REQUEST ||
          supportedElicitation(message.params)) &&
        !state.sessionUnavailable &&
        !checkingDirectSession(message.params.threadId) &&
        message.params.threadId === state.selectedId &&
        (state.selectedId === state.mainId ||
          state.thread?.id === state.selectedId)
      ) {
        if (message.method === "item/tool/requestUserInput") {
          const question = observeQuestion(message, state.turns);
          if (question) {
            const previous = state.observedQuestions.find(
              (q) =>
                q.turnId === question.turnId && q.callId === question.callId,
            );
            if (
              previous?.requestId === message.id &&
              previous.status !== "pending"
            )
              return;
            state.observedQuestions = [
              ...state.observedQuestions.filter((q) => q !== previous),
              { ...question, after: previous?.after ?? question.after },
            ];
          }
        }
        state.requests = replaceById(state.requests, message);
        changed();
      }
    } else if (message.method) {
      notify(message.method, message.params ?? {});
    } else if (pending.has(message.id)) {
      const waiter = pending.get(message.id);
      waiter.cleanup?.();
      pending.delete(message.id);
      if (message.error) {
        if (serverDraining(message.error)) {
          canCheckDrainWriter ||= message.error.data?.queueDuringDrain === true;
          if (drainingPeer !== socket) setDaemonDrain(true);
        }
        waiter.reject(
          Object.assign(new Error(message.error.message), {
            code: message.error.code,
            data: message.error.data,
            connectionClosed:
              message.error.code === -32000 &&
              message.error.message ===
                "The temporary side conversation disconnected.",
          }),
        );
      } else {
        try {
          waiter.applyResult?.(message.result);
          waiter.resolve(message.result);
        } catch (error) {
          waiter.reject(error);
        }
      }
      if (deferredRestartRound !== undefined) queueMicrotask(changed);
    }
  }

  function disconnected(peer) {
    if (peer !== socket) return;
    discardInitialPage();
    bootCatalog = linkedLocation = null;
    state.openingMessage = null;
    directAccount = null;
    if (bootResume) bootResume.resolve();
    bootResume = bootOpening = null;
    daemonDrainSupported = false;
    const drain = state.daemonDrain;
    state.daemonDrain = drain ? {
      ...drain, canForce: false, disconnectedAt: drain.disconnectedAt ?? Date.now(),
      force: drain.force === "sending" ? "unconfirmed" : drain.force,
    } : null;
    drainingPeer = null;
    canCheckDrainWriter = false;
    leaveDrainQueue();
    stopWriterRetry();
    restartRound = undefined;
    checkingRestartRound = preparedRestartVisit = retryPrepareVisit = undefined;
    deferredRestartRound = undefined;
    state.restartWaiting = "";
    if (state.connection === "connected") beforeDisconnect?.(state);
    previousAttachedId = unavailableParent = null;
    cancelOriginLookup();
    stopDecisionCheck(true);
    clearUnreadSearch();
    unreadPages.clear();
    unreadOnlyRows.clear();
    unreadRows.clear();
    decisionRows.clear();
    for (const { threadId, id } of sendingQuestions.values())
      rememberQuestion(unconfirmed, threadId, id);
    sendingQuestions.clear();
    socket = null;
    resetPinScope();
    syncHostProcessPolling();
    recentArchive = null;
    restoringArchives.clear();
    childAgentVisit = null;
    cancelSavedSearches();
    closeArchived();
    resetProjectNames();
    clearGoal();
    state.autoAnswer = null;
    goalsUnsupported = false;
    clearInterval(resourceTimer);
    resourceTimer = undefined;
    resourceJob = null;
    resourcesUnsupported = false;
    revertUnsupported = false;
    directoryContinuationUnsupported = false;
    acceptsListIds = true;
    scopedCatalogAgents = true;
    catalogAgents = undefined;
    verifyLoadedMembership = false;
    daemonVersion = null;
    state.runtimeBuilds = null;
    matchingBuilds = false;
    catalogMessageExcerptsSupported = false;
    itemTypesSupported = false;
    userSearchEditsSupported = false;
    ringingViewListsSupported = false;
    reverseOccurrenceSearchSupported = false;
    archiveOccurrencesSupported = false;
    catalogOccurrencesSupported = false;
    unsupportedCatalogThread = undefined;
    archivePreviewSupported = false;
    acceptsSearchRole = true;
    acceptsSearchTurn = true;
    legacySearchAnchors.clear();
    legacySearchUnavailable = false;
    projectListing = null;
    confirmedCatalogIds = null;
    attachedReadUntil = new Map();
    clearCatalogSearch(false);
    filterPage = newFilterPage(filterPage.ids);
    state.hostResources = null;
    skillCatalogs.clear();
    modelCatalogs.clear();
    modelSummaries.clear();
    modelSummarySupported = false;
    scopedModels = false;
    permissionCatalog = null;
    clearInterval(poll);
    for (const waiter of pending.values()) {
      waiter.cleanup?.();
      const error = new Error(
        "Connection closed before Codex confirmed the request.",
      );
      error.connectionClosed = true;
      error.deliveryUnconfirmed = [
        "turn/start",
        "turn/steer",
        "thread/queue/add",
        "review/start",
      ].includes(waiter.method);
      waiter.reject(error);
    }
    pending.clear();
    for (const id of temporaryDrafts.keys())
      finishSideDraft(
        id,
        "recover",
        "The connection closed before delivery was confirmed.",
      );
    receiptReads.clear();
    catalogMarks.clear();
    storedPages.clear();
    forgetPreviews();
    discardInitialCatalogPages(listing);
    state.threads = state.threads.map((row) => ({
      ...row,
      readState: undefined,
    }));
    if (state.thread) state.thread = { ...state.thread, readState: undefined };
    resetRecentSides();
    resetSideChats();
    creating = null;
    listing = null;
    subscription = null;
    if (!hasLoadedHistory(state.selectedId)) state.historyTurn = null;
    state.connection = "disconnected";
    state.temporarySideId = null;
    state.hookRuns = state.hookRuns.filter((run) => run.status !== "running");
    state.catalogStatus = "loading";
    state.requests = [];
    state.observedQuestions = [];
    state.activeTurnId = null;
    state.waitingForResponse = false;
    respondingTurnId = null;
    state.loadingThread = Boolean(state.selectedId) && running && !removed;
    changed();
    if (running) {
      retry = setTimeout(dial, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 2000);
    }
  }

  function dial() {
    state.connection = "connecting";
    state.error = state.sessionUnavailable;
    changed();
    const startupCatalog = !state.mainId && !singleThreadId && !filePreviewOnly && pinnedSectionId &&
      !catalogCreationOrder && visible === THREAD_PAGE;
    const catalogRoute = state.threads.length ? "catalog" : "catalog-prefix";
    try {
      socket = connect(startupCatalog ? catalogRoute : undefined);
    } catch (error) {
      report(error);
      disconnected(socket);
      return;
    }
    const peer = socket;
    const adopted = handshake.takeFrames(peer);
    const buffered = adopted?.frames;
    let resumeRegistered;
    const expectResume = (threadId) => {
      resumeRegistered = new Promise(resolve => { bootResume = { threadId, resolve }; });
    };
    if (adopted?.resume) {
      if (adopted.resume !== state.mainId || state.selectedId !== state.mainId || scopedDirect !== state.mainId) {
        peer.close();
        disconnected(peer);
        return;
      }
      expectResume(adopted.resume);
      if (adopted.locating) {
        const promise = request("thread/turns/locate", null, undefined, AbortSignal.timeout(READ_TIMEOUT_MS), handshake.locateId);
        promise.catch(() => {});
        bootResume.location = { turnId: adopted.locating, promise };
        if (adopted.turnCursor) {
          const page = request("thread/turns/list", null, undefined, AbortSignal.timeout(READ_TIMEOUT_MS), handshake.turnPageId);
          page.catch(() => {});
          Object.assign(bootResume.location, { turnCursor: adopted.turnCursor, page });
        }
      }
    }
    const adoptCatalog = (pages, bounded) => pages && ({
      patches: new Map(),
      pages: pages.filter(q => !q.deferred).map(q => {
        const promise = request(q.method, null, undefined, AbortSignal.timeout(READ_TIMEOUT_MS), q.id);
        promise.catch(() => {});
        return { ...q, promise, bounded };
      }),
    });
    // A buffered membership change can follow the lookup reply before the application takes over.
    const sideLink = adopted?.sideLink && !buffered.some(frame => frame.method && (handshake.catalogNotice(frame) ||
      frame.method === "web/sideConversation/changed" || frame.method === "web/daemon/drainState")) && adopted.sideLink;
    openingSidePages = adoptCatalog(adopted?.recentSides)?.pages ?? [];
    // The optional excerpt accompanies the same verified parent and child.
    if (sideLink && sideLink.params.preview === true) delete sideLink.params.preview;
    bootCatalog = adoptCatalog(sideLink ? [sideLink] : adopted?.catalog, adopted?.boundedCatalog);
    bootOpening = null;
    const expectOpening = (threadId, promise) => {
      const checked = promise.then(result => checkedOpeningMessage(threadId, result));
      checked.catch(() => {
        if (bootResume?.threadId === threadId && socket === peer) {
          bootResume.resolve();
          bootResume = null;
        }
      });
      bootOpening = { threadId, promise: checked };
    };
    if (adopted?.opening)
      expectOpening(adopted.opening, request("web/session/opening", null, undefined, undefined, handshake.openingId));
    peer.addEventListener("close", () => disconnected(peer));
    peer.addEventListener("message", event => {
      if (peer === socket) receive(event.catalogMessage ?? JSON.parse(event.data));
    });
    const initialize = async () => {
      try {
        // The gateway's combined resume returns one turn. An earlier reading position needs the wider window.
        const openingThread = !removed && !filePreviewOnly && scopedDirect && state.mainId === scopedDirect &&
          state.selectedId === scopedDirect && !restoringEarlierTurn?.(scopedDirect) ? scopedDirect : null;
        const started = buffered || (handshake.startupProtocol && peer.protocol === handshake.startupProtocol);
        const requestPages = !started && startupCatalog;
        let initParams = handshake.params;
        if (requestPages) initParams = {
          ...initParams, webCatalogPages: true,
          ...(catalogRoute === "catalog-prefix" && { webCatalogPagePrefix: true }),
        };
        else if (!started && openingThread)
          initParams = { ...initParams, webInitialOpening: { threadId: openingThread, preview: false } };
        const initialized = await request("initialize", initParams, result => {
          if (!adopted?.opening && result?.webInitialOpening && result.webSavedOpeningResume === true) {
            if (result.webInitialOpening !== openingThread || scopedDirect !== openingThread || state.selectedId !== openingThread) {
              peer.close();
              return;
            }
            expectResume(openingThread);
            expectOpening(openingThread, request("web/session/opening", null, undefined, undefined, handshake.openingId));
          }
          daemonDrainSupported = result?.webDaemonDrain === true;
          if ((started || requestPages) && adopted?.catalog === undefined && result?.webCatalogPages === true)
            bootCatalog = adoptCatalog(handshake.catalogPages(), result.webBoundedCatalogPages === true);
        }, undefined, started ? handshake.id : undefined);
        if (peer !== socket) return;
        if (!daemonDrainSupported && drainingPeer !== socket) state.daemonDrain = null;
        // Earlier daemons silently ignore these request filters.
        catalogMessageExcerptsSupported = initialized?.webCatalogMessageExcerpts === true;
        catalogItemPageSupported = initialized?.webCatalogItemPage === true;
        itemTypesSupported = initialized?.webItemTypes === true;
        userSearchEditsSupported = initialized?.webUserSearchEdits === true;
        ringingViewListsSupported = initialized?.webRingingTerminalViews === true;
        reverseOccurrenceSearchSupported = initialized?.webReverseOccurrenceSearch === true;
        archiveOccurrencesSupported = initialized?.webArchiveOccurrences === true;
        catalogOccurrencesSupported = initialized?.webCatalogOccurrenceSearch === true;
        archivePreviewSupported = initialized?.webArchivePreview === true;
        const agent = initialized?.userAgent ?? "";
        daemonVersion = /^\S+\/(\d+)\.(\d+)\.(\d+)(-[^\s(]+)?(?=\s|$)/.exec(agent);
        const daemonCommit = structuredCommit(initialized?.buildCommit);
        // Try the combined interactive group on the releases that introduced it.
        tryCombinedCatalog = Boolean(daemonVersion && (+daemonVersion[1] > 0 || +daemonVersion[2] >= 180));
        matchingBuilds = Boolean(daemonCommit && daemonCommit === structuredCommit(initialized?.webServerBuildCommit));
        turnLocationSupported = initialized?.webTurnLocation === true;
        sideLinkOpenSupported = initialized?.webSideLinkOpen === true;
        sideResumeSupported = initialized?.webSideResume === true;
        binaryPromptFiles = initialized?.webBinaryPromptFiles === true;
        queuePreviewSupported = initialized?.webQueuePreview === true;
        queueSupportsExpectedInput = false;
        queueRevisionEdits = queuePreviewSupported && initialized?.webQueueRevisionEdits === true;
        savedOpeningSupported = initialized?.webSavedOpening === true;
        state.runtimeBuilds = {
          daemon: reportedBuild(initialized?.serverVersion, initialized?.buildCommit, legacyDaemonVersion(agent)),
          web: reportedBuild(initialized?.webServerVersion, initialized?.webServerBuildCommit),
        };
        scopedModels = daemonVersionAtLeast(daemonVersion, 169);
        modelSummarySupported = initialized?.webModelSummary === true;
        verifyLoadedMembership = daemonVersionAtLeast(daemonVersion, 171);
        legacyReceiptPages = daemonVersion && !verifyLoadedMembership;
        archivedRoot =
          typeof initialized?.codexHome === "string"
            ? `${initialized.codexHome.replaceAll("\\", "/").replace(/\/+$/, "")}/archived_sessions/`
            : null;
        if (!adopted?.opening && !resumeRegistered && openingThread && state.selectedId === openingThread &&
            scopedDirect === openingThread && savedOpeningSupported && initialized.webSavedOpeningResume === true) {
          expectResume(scopedDirect);
          expectOpening(scopedDirect, request("web/session/opening", {
            threadId: scopedDirect, preview: false, resumeId: handshake.resumeId,
          }));
        } else if (!resumeRegistered) peer.send(JSON.stringify({ method: "initialized" }));
        reconnectDelay = 250;
        state.connection = "connected";
        onConnected?.(initialized?.webUiRevision);
        subscribeFilePreview();
        loadPreferences().catch(() => {});
        changed();
        const reportIfConnected = (error) => {
          if (socket === peer) report(error);
        };
        let opening;
        if (state.mainId && !removed) {
          // The gateway rechecks side-chat ownership independently of the resumed transcript.
          refreshRecentSides(true);
          const main = state.mainId;
          const side = state.selectedId !== main ? state.selectedId : null;
          opening = openThread(main, side, main === scopedDirect).catch(reportIfConnected);
        }
        if (sideLink) bootCatalog = null;
        if (filePreviewOnly) return;
        syncHostResourcePolling();
        if (singleThreadId) return;
        let listed = false;
        const catalog = () => {
          if (listed || !running || peer !== socket) return;
          listed = true;
          refresh().catch(reportIfConnected);
        };
        poll = setInterval(() => {
          if (!listed) catalog();
          else if (!globalThis.document?.hidden) {
            // Finish offscreen counts and search matches after the initial viewport.
            backgroundPreviews = true;
            loadPreviews();
            refresh(true).catch(reportIfConnected);
          }
        }, 4000);
        // Let the linked conversation paint before building its sidebar. Polling covers a stalled resume.
        if (opening) opening.then(() => scheduleHistory(catalog, "catalog"));
        else queueMicrotask(catalog);
      } catch (error) {
        if (peer === socket) {
          report(error);
          peer.close();
        }
      }
    };
    if (peer.readyState === 1) {
      void initialize();
      if (buffered) {
        // Let each reply run its continuation before replaying the next queued event.
        (async () => {
          for (const frame of buffered) {
            if (peer !== socket || peer.readyState !== 1) break;
            const message = typeof frame === "string" ? JSON.parse(frame) : frame;
            receive(message, true);
            // Register the early resume's snapshot callback before replaying its reply and later deltas.
            if (resumeRegistered && message.id === handshake.openingId)
              await resumeRegistered;
            else await Promise.resolve();
          }
        })().catch(() => peer.close());
      }
    } else peer.addEventListener("open", initialize, { once: true });
  }

  function listSkills() {
    const cwd = state.thread?.cwd;
    if (!cwd || state.connection !== "connected")
      return Promise.reject(
        new Error("Open a connected session to list skills."),
      );
    if (!skillCatalogs.has(cwd)) {
      const job = request("skills/list", { cwds: [cwd] })
        .then(({ data }) => {
          const entry =
            data.find((entry) => entry.cwd === cwd) ??
            (data.length === 1 ? data[0] : null);
          return (entry?.skills ?? []).filter((skill) => skill.enabled);
        })
        .catch((error) => {
          if (skillCatalogs.get(cwd) === job) skillCatalogs.delete(cwd);
          throw error;
        });
      skillCatalogs.set(cwd, job);
    }
    return skillCatalogs.get(cwd);
  }

  function listModels(model) {
    const provider = state.thread?.modelProvider || null;
    if (provider && !scopedModels)
      return Promise.reject(
        new Error(
          `Cannot verify the ${provider} model catalog on this daemon. Provider selection requires Codex 0.169.0 or later.`,
        ),
      );
    // A loaded picker catalog can answer either read.
    if (model && modelSummarySupported && !modelCatalogs.has(provider)) {
      const cached = modelSummaries.get(provider);
      if (cached?.model === model) return cached.promise;
      const entry = { model };
      const current = () => modelSummaries.get(provider) === entry;
      entry.promise = loadModels(provider, current, model).catch(error => {
        if (current()) modelSummaries.delete(provider);
        throw error;
      });
      modelSummaries.set(provider, entry);
      return entry.promise;
    }
    if (!modelCatalogs.has(provider)) {
      const entry = {};
      const current = () => modelCatalogs.get(provider) === entry;
      entry.promise = loadModels(provider, current).then(models => {
        entry.hasTiers = models.some(model => model.serviceTiers?.length);
        return models;
      }).catch((error) => {
        if (current()) modelCatalogs.delete(provider);
        throw error;
      });
      modelCatalogs.set(provider, entry);
    }
    return modelCatalogs.get(provider).promise;
  }

  async function loadModels(provider, current, model) {
    const models = [];
    const cursors = new Set();
    const peer = socket,
      account = catalogAccount;
    let cursor = null;
    do {
      const page = await request(model ? "web/model/summary" : "model/list", {
        cursor,
        limit: 50,
        ...(model ? { model } : {}),
        ...(provider ? { modelProvider: provider } : {}),
      });
      if (peer !== socket || account !== catalogAccount || !current())
        throw new Error("The model catalog changed. Reopen the model picker.");
      models.push(...page.data.filter((model) => !model.hidden));
      cursor = page.nextCursor;
      if (cursors.has(cursor))
        throw new Error("Codex returned a repeated model cursor.");
      cursors.add(cursor);
    } while (cursor);
    return models;
  }

  function isRepeatedTurn(id) {
    const matches = turn => repeatedTurn(turn) && (turn.id === id || turnViewId(turn) === id);
    return legacySearchAnchors.get(id) === null || matches(state.historyTurn) || state.turns.some(matches);
  }

  async function requireUniqueTurn(threadId, turnId, linked = false) {
    const prepared = linked && linkedLocation;
    const location = prepared?.turnId === turnId && prepared.current() &&
      linkedTurn?.(threadId, state.mainId) === turnId ? prepared.promise : null;
    if (linked && (!prepared?.page || !location)) linkedLocation = null;
    if (isRepeatedTurn(turnId)) throw new Error(repeatedTurnNotice + " Choose another turn.");
    if (state.thread?.historyMode !== "legacy" && !location) return;
    if (state.connection !== "connected") throw new Error("Reconnect to check whether this turn ID is unique.");
    const verify = historyAccess(threadId, "The session changed. Choose the turn again.");
    const current = () => { verify(); return true; };
    if (turnLocationSupported && matchingBuilds) {
      const method = "thread/turns/locate";
      try {
        const found = await (location ?? request(method, { threadId, turnId }));
        verify();
        if (found?.turnCursor === null) throw new Error("The turn is no longer in saved history.");
        if (typeof found?.turnCursor !== "string" || !found.turnCursor)
          throw new Error("Codex returned an invalid turn location.");
        if (isRepeatedTurn(turnId)) throw new Error(repeatedTurnNotice + " Choose another turn.");
        // Already rendered links only need the uniqueness check.
        if (state.historyTurn?.id !== turnId && !state.turns.some(turn => turn.id === turnId))
          return found.turnCursor;
        return;
      } catch (error) {
        verify();
        if (!unavailableHistoryMethod(error, method)) throw error;
      }
    }
    if (state.thread.historyMode !== "legacy") return;
    let count = 0;
    const reliable = (matchingBuilds || !legacyHasLiveTurn()) && await scanLegacyHeaders(threadId, current, turn => {
      if (turn.id === turnId) count++;
      return count < 2;
    });
    if (!reliable && !(matchingBuilds && count > 1)) {
      // An older ascending cursor can replay a segment, including a unique fork point.
      const full = await readLegacySnapshot(threadId, state.mainId, activeSideStorage, current);
      count = full.filter(turn => turn.id === turnId).length;
    }
    if (count > 1) throw new Error(repeatedTurnNotice + " Choose another turn.");
    if (!count) throw new Error("The turn is no longer in saved history.");
    if (isRepeatedTurn(turnId)) throw new Error(repeatedTurnNotice + " Choose another turn.");
  }

  async function drainQueueMember(id, peer, parent) {
    const indexed = await listIdPage([id], peer, CATALOG_SOURCES, undefined, request, false, parent);
    return indexed?.data?.some(row => row.id === id && !row.ephemeral &&
      row.archived !== true && (row.attachedToThreadId ?? null) === parent) === true;
  }

  function canQueueDuringDrain() {
    const id = state.selectedId;
    if (!drainingPeer || drainingPeer !== socket || filePreviewOnly || state.sessionUnavailable ||
        state.thread?.id !== id || state.thread?.ephemeral !== false || activeSideStorage === "temporary") return false;
    const verified = drainQueueVisit?.id === id && drainQueueVisit.account === catalogAccount;
    if (verified && drainQueueVisit.restoring) return state.connection === "connected";
    return historyAvailability(id) === "online" &&
      (verified || (subscription === id && !frozenReceipt && canAcceptCatalogInput(state.thread)));
  }

  function promptThread() {
    if (drainingPeer && drainingPeer === socket) {
      if (!canQueueDuringDrain()) throw new Error("This session is read-only during restart.");
      return state.selectedId;
    }
    return writableThread();
  }

  function writableThread() {
    if (state.sessionUnavailable) throw new Error(state.sessionUnavailable);
    if (
      state.connection !== "connected" ||
      state.loadingThread ||
      !state.thread
    )
      throw new Error("Wait for the session to connect.");
    if (state.thread.canAcceptDirectInput === false)
      throw new Error("This session is read-only.");
    return state.thread.id;
  }

  function canForkThroughTurn() {
    const id = state.selectedId;
    const mode = state.thread?.historyMode ?? "legacy";
    // Paginated storage gained inclusive fork boundaries after legacy storage.
    return (
      (mode === "legacy" || mode === "paginated") &&
      daemonVersionAtLeast(daemonVersion, mode === "paginated" ? 146 : 143) &&
      !singleThreadId &&
      !filePreviewOnly &&
      state.mainId === id &&
      subscription === id &&
      historyAvailability(id) === "online" &&
      state.thread.canAcceptDirectInput === true &&
      visibleThread(state.thread) &&
      !state.creatingSide &&
      !reverting.has(id)
    );
  }

  function canForkBeforeTurn() {
    return canForkThroughTurn() && daemonVersionAtLeast(daemonVersion, 145);
  }

  function directorySourceAttached(id) {
    return Boolean(id && !singleThreadId && !filePreviewOnly && !directoryContinuationUnsupported &&
      state.mainId === id && state.selectedId === id && subscription === id &&
      !state.loadingThread && !state.sessionUnavailable && state.thread?.id === id &&
      state.thread.canAcceptDirectInput === true && activeOriginSession(state.thread) &&
      !state.thread.source?.subAgent && state.thread.threadSource !== "subagent" &&
      historyAvailability(id) === "online");
  }

  function canContinueDirectory(id = state.selectedId) {
    return directorySourceAttached(id) && state.thread.status?.type === "idle" &&
      !state.activeTurnId && !state.creatingSide && !state.queued.length &&
      !state.queueStartingId && !state.requests.length && !reverting.has(id) && !creating;
  }

  function directoryScope(id) {
    if (!directorySourceAttached(id)) return null;
    const visit = sessionVisit(id);
    const sourceCwd = state.thread.cwd;
    const current = () => visit() && directorySourceAttached(id) && state.thread.cwd === sourceCwd;
    async function call(method, params) {
      if (!current() || (method !== "status" && !canContinueDirectory(id)))
        throw new Error("Return to the idle source session to continue.");
      let reply;
      try {
        reply = await request(`web/sessionDirectory/${method}`, { threadId: id, ...params });
      } catch (error) {
        if (error.code === -32601 && current()) {
          directoryContinuationUnsupported = true;
          changed();
          throw new Error("This host does not support continuing in another directory.");
        }
        throw error;
      }
      if (!current()) throw new Error("The source session changed. Reopen its directory request.");
      return reply;
    }
    return {
      current,
      prepare: (directory) => call("preview", { directory }),
      confirm: (operationId, trustDirectory) => call("confirm", { operationId, trustDirectory }),
      status: (operationId) => call("status", { operationId }),
      async open(replacement) {
        if (!current() || openingOrigin || !replacement || replacement.sourceThreadId !== id ||
            !uuid.test(replacement.threadId) || replacement.threadId === id ||
            !replacement.cwd || !["fork", "start"].includes(replacement.mode)) return false;
        const peer = socket;
        const staged = {
          kind: "continued", id: replacement.threadId, previous: id,
          current, removed: false, opened: false, wasAttached: true,
          destinationCwd: replacement.cwd,
        };
        openingOrigin = staged;
        try {
          await attach(staged.id, selection, peer, null, INITIAL_HISTORY, staged);
          return staged.opened && state.selectedId === staged.id;
        } finally {
          if (openingOrigin === staged) openingOrigin = null;
          if (!staged.opened && visit() && subscription === id)
            await restoreOriginChild(id, peer, visit, true);
        }
      },
    };
  }

  function canRevert() {
    const thread = state.thread;
    return Boolean(
      thread?.id === state.selectedId &&
        thread?.canAcceptDirectInput === true &&
        thread.historyMode === "paginated" &&
        !thread.ephemeral &&
        activeSideStorage !== "temporary" &&
        subscription === thread.id &&
        state.connection === "connected" &&
        !state.loadingThread &&
        !state.creatingSide &&
        !state.sessionUnavailable &&
        ["idle", "systemError"].includes(thread.status?.type) &&
        !state.activeTurnId &&
        !state.queued.length &&
        !state.queueStartingId &&
        !state.requests.length &&
        !reverting.has(thread.id) &&
        !revertUnsupported &&
        ["completed", "interrupted", "failed"].includes(
          state.turns.at(-1)?.status,
        ),
    );
  }

  // Scope the confirmation to the same visit and the same observed end of history.
  function checkpointScope({ includeToolTurns = false } = {}) {
    if (!canRevert()) return null;
    const threadId = state.selectedId,
      expectedLatestTurnId = state.turns.at(-1).id,
      peer = socket,
      account = catalogAccount,
      visit = selection;
    const current = () =>
      peer === socket &&
      account === catalogAccount &&
      state.selectedId === threadId;
    const valid = () =>
      current() &&
      visit === selection &&
      canRevert() &&
      state.turns.at(-1)?.id === expectedLatestTurnId;
    return {
      threadId,
      valid,
      async impact(turn, signal) {
        const changed = "Session history changed. Choose a checkpoint again.";
        const check = () => {
          signal.throwIfAborted();
          if (!valid()) throw new Error(changed);
        };
        check();
        const index = state.turns.findIndex((row) => row.id === turn.id);
        if (index >= 0) {
          const later = state.turns.slice(index + 1);
          return {
            later: later.length,
            completed: later.filter((row) => row.status === "completed").length,
          };
        }
        const saved = checkpointImpacts.get(turn);
        const latestStatus = state.turns.at(-1).status;
        if (
          saved?.latestId === expectedLatestTurnId &&
          saved.latestStatus === latestStatus
        ) {
          return saved.counts;
        }
        const scan = savedHeaderScan(threadId, signal, check, changed);
        for await (const location of scan.turns()) {
          if (
            location.latest.id !== expectedLatestTurnId ||
            location.latest.status !== latestStatus
          ) {
            throw new Error(changed);
          }
          if (location.turn.id === turn.id)
            return rememberCheckpointImpact(turn, location);
        }
        throw new Error(changed);
      },
      async revert(beforeTurnId) {
        const turn =
          state.historyTurn?.id === beforeTurnId
            ? state.historyTurn
            : state.turns.find((t) => t.id === beforeTurnId);
        const finished = ["completed", "failed", "interrupted"].includes(turn?.status);
        if (!valid() || !(includeToolTurns ? finished : checkpointPrompt(turn)))
          throw new Error(
            "Session history changed. Choose a checkpoint again.",
          );
        reverting.add(threadId);
        changed();
        try {
          const response = await request("web/thread/revert", {
            threadId,
            beforeTurnId,
            expectedLatestTurnId,
          });
          if (
            response?.threadId !== threadId ||
            response.beforeTurnId !== beforeTurnId
          )
            throw new Error(
              "Rollback was not confirmed. Check the session history.",
            );
          // The native notification also reloads history and can arrive before the response.
          if (current() && visit === selection)
            refreshRevertedHistory(threadId);
          return account === catalogAccount;
        } catch (error) {
          if (error.code === -32601 && socket === peer)
            revertUnsupported = true;
          if (error.connectionClosed)
            throw new Error(
              "Connection lost during rollback. Check the session history after reconnecting.",
            );
          throw error;
        } finally {
          reverting.delete(threadId);
          changed();
        }
      },
    };
  }

  async function answerAsyncQuestion(threadId, turnId, questionItemId, answer) {
    if (isRepeatedTurn(turnId) && turnId !== state.activeTurnId)
      throw new Error(repeatedTurnNotice + " Send your answer in a new message.");
    if (
      writableThread() !== threadId ||
      state.selectedId !== threadId ||
      (threadId !== state.mainId && !activeSideStorage)
    )
      throw new Error("Open the session that asked this question.");
    const active = state.activeTurnId;
    if (active && active !== turnId)
      throw new Error("Answer after the current turn.");
    const turn = state.turns.findLast((t) => t.id === turnId);
    const { sources } = questionProjection(state.turns);
    const row = turn?.items
      ?.flatMap((item) => sources.get(item) ?? [])
      .find((q) => q.questionItemId === questionItemId);
    const token = JSON.stringify([threadId, questionItemId]);
    if (
      !questionItemId ||
      !row ||
      sendingQuestions.has(token) ||
      submissions.get(threadId)?.has(questionItemId) ||
      unconfirmed.get(threadId)?.has(questionItemId)
    )
      throw new Error(
        "This question has already been submitted or is no longer available.",
      );
    const text = asyncAnswerText(row, answer);
    const delivery = { threadId, id: questionItemId };
    sendingQuestions.set(token, delivery);
    // Send literal user text. Suggestions that mention skills must not add tool bindings.
    const params = {
      threadId,
      webQuestionTurnId: turnId,
      input: [{ type: "text", text, text_elements: [] }],
      clientUserMessageId: crypto.randomUUID(),
    };
    function accepted() {
      if (sendingQuestions.get(token) !== delivery) return;
      sendingQuestions.delete(token);
      rememberQuestion(submissions, threadId, questionItemId);
      updatePendingQuestions(threadId);
      changed();
    }
    try {
      return active
        ? await request(
            "turn/steer",
            { ...params, expectedTurnId: active },
            accepted,
          )
        : await request("turn/start", params, accepted);
    } catch (error) {
      if (
        error.data?.reason === "asyncQuestionClaimed" &&
        sendingQuestions.get(token) === delivery
      ) {
        rememberQuestion(unconfirmed, threadId, questionItemId);
        updatePendingQuestions(threadId);
        changed();
      }
      throw error;
    } finally {
      if (sendingQuestions.get(token) === delivery)
        sendingQuestions.delete(token);
    }
  }

  async function deliver(
    text,
    queue,
    attachments = [],
    clientUserMessageId = crypto.randomUUID(),
    bindMentions = true,
    plugins = [],
  ) {
    const threadId = promptThread();
    const peer = socket,
      account = catalogAccount,
      generation = selection,
      activeTurn = state.activeTurnId;
    if (!text.trim() && !attachments.length)
      throw new Error("Enter a message or add an attachment first.");
    const parts = attachments.map((item) =>
      typeof item === "string" ? { type: "image", url: item } : item,
    );
    const { elements, mentions } = pluginInput(text, plugins);
    const skillText = plugins.length ? plugins.flatMap(b => b.start === null ? b.candidates : [b])
      .sort((a, b) => b.start-a.start).reduce((value, r) =>
        value.slice(0, r.start) + " ".repeat(r.end-r.start) + value.slice(r.end), text) : text;
    const refs = bindMentions ? unboundSkills(skillText, parts) : [];
    const skills = refs.length ? catalogSkills(refs, await listSkills()) : [];
    function checkDelivery() {
      if (
        peer !== socket || account !== catalogAccount || generation !== selection ||
        promptThread() !== threadId || (!canQueueDuringDrain() && activeTurn !== state.activeTurnId)
      ) throw new Error("The session changed before delivery. Check the current turn and send again.");
    }
    checkDelivery();
    if (parts.some(part => part?.type === "file")) {
      const nextId = `web-${serial + 1}`;
      for (const part of parts) {
        if (part?.type !== "file") continue;
        const blob = part.blob instanceof Blob;
        const binary = binaryPromptFiles && blob;
        if (!blob && (typeof part.url !== "string" || !part.url.startsWith(PROMPT_FILE_URL)))
          throw new Error(`Reattach “${part.name}” before sending.`);
        const bytes = blob
          ? (binary ? part.blob.size : 4 * Math.ceil(part.blob.size / 3))
          : part.url.length - PROMPT_FILE_URL.length;
        if (!promptFrameFits(nextId, threadId, part.name, bytes, binary))
          throw new Error(uploadLimit(part.name, binary));
      }
      const entries = parts.entries();
      let uploadError;
      async function uploadNext() {
        try {
          for (const [i, part] of entries) {
            if (uploadError) return;
            if (part?.type !== "file") continue;
            const params = { threadId, name: part.name };
            if (binaryPromptFiles && part.blob instanceof Blob) params.blob = part.blob;
            else {
              const url = part.blob instanceof Blob ? await fileDataUrl(part.blob) : part.url;
              if (!url?.startsWith(PROMPT_FILE_URL)) throw new Error(`Reattach “${part.name}” before sending.`);
              params.dataBase64 = url.slice(PROMPT_FILE_URL.length);
            }
            if (uploadError) return;
            checkDelivery();
            const { path } = await request(promptUploadMethod, params);
            checkDelivery();
            if (typeof path !== "string" || !absoluteHostPath.test(path))
              throw new Error(`CCX did not return a file path for “${part.name}”.`);
            parts[i] = { type: "text", text: attachedFilePrefix + JSON.stringify(path), text_elements: [] };
          }
        } catch (error) {
          uploadError ??= error;
        }
      }
      // Two workers bound the number of large encoded file bodies held during a send.
      await Promise.all([uploadNext(), uploadNext()]);
      if (uploadError) throw uploadError;
      checkDelivery();
    }
    const params = {
      threadId,
      input: [
        ...(text ? [{ type: "text", text, text_elements: elements }] : []),
        ...mentions,
        ...skills,
        ...parts,
      ],
      clientUserMessageId,
    };
    if (!queue && !canQueueDuringDrain()) {
      try {
        return activeTurn
          ? await request("turn/steer", { ...params, expectedTurnId: activeTurn })
          : await request("turn/start", params);
      } catch (error) {
        // A shutdown refusal confirms this prompt did not start or steer a turn.
        if (!serverDraining(error) || peer !== socket || account !== catalogAccount ||
            generation !== selection || threadId !== state.selectedId || !canQueueDuringDrain()) throw error;
      }
    }
    if (!activeTurn && !canQueueDuringDrain())
      throw new Error("The turn finished. Use Send to start a turn.");
    if (drainingPeer === peer && !canCheckDrainWriter && !hasCatalogMembership(threadId)) {
      const owner = activeSideStorage === "attached" ? state.mainId : null;
      const member = await drainQueueMember(threadId, peer, owner);
      if (!member || peer !== socket || generation !== selection || account !== catalogAccount ||
          !canQueueDuringDrain())
        throw new Error("Could not verify this saved session for the current account. Your prompt was not queued.");
    }
    const temporary = activeSideStorage === "temporary";
    const key = params.clientUserMessageId;
    if (temporary) {
      const draft = {
        mainId: state.mainId,
        sideId: threadId,
        id: key,
        text: params.input.filter(part => part.type === "text").map(part => part.text).join("\n\n"),
        images: attachments.filter(part => part?.type !== "file"),
        plugins,
      };
      temporaryDrafts.set(key, draft);
      onSideDraft({ ...draft, status: "queued" });
    }
    try {
      const result = await request("thread/queue/add", params);
      if (drainingPeer === peer && peer === socket && account === catalogAccount && generation === selection) {
        const confirmed = result?.queuedSubmission;
        const acknowledged = confirmed?.id && confirmed.clientUserMessageId === key;
        const present = rows => acknowledged &&
          rows?.some(row => row.id === confirmed.id && row.clientUserMessageId === key);
        refreshQueueUnless(threadId, sessionVisit(threadId), present);
        if (acknowledged) onDrainQueued?.();
      }
      return result;
    } catch (error) {
      if (error.deliveryUnconfirmed && !temporary) error.queueUnconfirmed = true;
      if (peer === socket && generation === selection && account === catalogAccount &&
          drainQueueVisit?.id === threadId && error.message === `thread ${threadId} already has an active writer`) {
        leaveDrainQueue();
        state.error = ACTIVE_WRITER_NOTICE;
        if (retrySessionWriter) waitForWriter(threadId);
        changed();
      }
      // A rejected add remains in the composer's draft. Loss of confirmation is recovered on disconnect.
      if (temporary && peer === socket) {
        finishSideDraft(key, error.connectionClosed ? "recover" : "settled");
      }
      throw error;
    }
  }

  return {
    state,
    get binaryPromptFiles() { return binaryPromptFiles; },
    recheckRestart,
    forceDaemonRestart,
    sessionVisit,
    resolveThreadLink,
    watchFilePreview,
    refresh,
    projectName,
    loadProjectNames,
    refreshQueue,
    findDeliveredPrompt,
    acknowledgeRead,
    markCatalogRead,
    answerAsyncQuestion,
    goalScope,
    setAutoAnswer,
    refreshAccountRateLimits: quotas.refresh,
    refreshHostResources,
    syncHostResourcePolling,
    loadPreferences,
    catalogViewOwner: () => requestCatalogViews("owner", {}),
    listCatalogViews: () => requestCatalogViews("list", {}),
    saveCatalogView: (owner, view) =>
      requestCatalogViews("save", { owner, view }),
    removeCatalogView: (owner, view) =>
      requestCatalogViews("remove", { owner, view }),
    renameCatalogView: (owner, view, newName) =>
      requestCatalogViews("rename", { owner, view, newName }),
    async updatePreferences(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (key === "fontFamilies") {
          if (!validFontFamilies(value, true))
            throw new Error("Choose a listed font family for each text role.");
          if (!state.preferences?.fontFamilies)
            throw new Error("Update the web server to save font families.");
        }
        if (
          (key === "desktopFontSizes" || key === "mobileFontSizes") &&
          !validFontSizes(value, true)
        )
          throw new Error(
            `Text sizes must be whole numbers between ${ccxBoot.MIN_FONT_SIZE} and ${ccxBoot.MAX_FONT_SIZE} pixels.`,
          );
        if (
          (key === "desktopKeepCurrentGroupCollapsed" ||
            key === "mobileKeepCurrentGroupCollapsed") &&
          typeof value !== "boolean"
        )
          throw new Error("Choose whether to keep the current activity group collapsed.");
        if (
          (key === "desktopPinTurnPrompt" || key === "mobilePinTurnPrompt") &&
          typeof value !== "boolean"
        )
          throw new Error("Choose whether to pin the current prompt.");
        if (key === "sessionColorStyle" && !sessionColorStyles.has(value))
          throw new Error("Choose a marker or background for session colors.");
        if (key === "sessionColors" && !validSessionColors(value, true))
          throw new Error("Choose a valid session and color.");
        if (
          (key === "desktopViewerWrap" || key === "mobileViewerWrap") &&
          typeof value !== "boolean"
        )
          throw new Error("Choose whether viewer lines should wrap.");
        if (
          (key === "desktopViewerFontSize" || key === "mobileViewerFontSize") &&
          !ccxBoot.validFontSize(value) &&
          !(value === null && state.preferences?.fontFamilies)
        )
          throw new Error(
            `Viewer font size must be a whole number between ${ccxBoot.MIN_FONT_SIZE} and ${ccxBoot.MAX_FONT_SIZE} pixels.`,
          );
      }
      if (Object.hasOwn(patch, "installationName"))
        patch = {
          ...patch,
          installationName: installationTitle(patch.installationName),
        };
      if (Object.hasOwn(patch, "slackRecipients"))
        patch = {
          ...patch,
          slackRecipients: slackRecipientList(patch.slackRecipients),
        };
      return request("web/preferences/update", patch, applyPreferences);
    },
    listProjectSessions,
    findProjectSession,
    closeProjectSessions() {
      projectListing = null;
    },
    listArchived(cursor = null, limit = THREAD_PAGE, sortKey = "recency_at", directory = "", range, gitBranch) {
      return loadArchivePage({ cursor, limit, sortKey }, directory, range, gitBranch);
    },
    async searchArchivedMessages(
      searchTerm,
      cursor = null,
      sortKey = "recency_at",
      directory = "",
      range,
      gitBranch,
      author,
    ) {
      if (typeof searchTerm !== "string" || !searchTerm.trim())
        throw new Error("Enter words to search saved messages.");
      return loadArchivePage({ cursor, sortKey, searchTerm, role: savedMessageRole(author) }, directory, range, gitBranch);
    },
    closeArchived,
    cancelSavedSearches,
    canCheckCatalogMessages,
    checkCatalogMessages,
    hasArchivedSession: (id) => archiveOrigins.has(id),
    readArchivedPage,
    searchArchivedOccurrences,
    readArchivedMatch,
    restoreSession,
    undoArchive,
    get recentArchive() {
      return recentArchive?.ready &&
        (recentArchive.ids.size || recentArchive.restoring)
        ? recentArchive
        : null;
    },
    dismissArchive(archive) {
      if (!archive || archive !== recentArchive || archive.restoring) return;
      recentArchive = null;
      changed();
    },
    savedSearchName(id) {
      return savedSearchRenames?.get(id);
    },
    savedSearchRowRemoved(id) {
      return removedSavedSearchRows?.has(id);
    },
    async searchSessions(searchTerm, cursor = null, sortKey = "recency_at", directory = "", bounds, gitBranch, author) {
      savedSearchRenames ??= new Map();
      const range = checkedSessionDateRange(bounds);
      const role = savedMessageRole(author);
      if (directory || range || gitBranch != null)
        return readSavedFinder({ searchTerm, cursor, sortKey, directory, range, gitBranch, role });
      if (cursor !== null && savedFinder?.gitBranch) throw new Error("Refresh the saved session search.");
      if (cursor === null && savedFinder?.gitBranch) {
        savedFinder.controller.abort();
        savedFinder = null;
      }
      return savedSearchPage({ cursor, sortKey, searchTerm, role }, false);
    },
    async listSavedSessions(cursor = null, sortKey = "recency_at", directory = "", bounds, gitBranch) {
      savedSearchRenames ??= new Map();
      return readSavedFinder({ cursor, sortKey, directory, range: checkedSessionDateRange(bounds), gitBranch });
    },
    async searchSavedTitles(query, cursor, sortKey) {
      if (typeof query !== "string" || !query.trim()) throw new Error("Enter a saved title.");
      savedSearchRenames ??= new Map();
      return readSavedFinder({ titleQuery: query, cursor, sortKey, directory: "" });
    },
    matchesSavedTitle,
    async listTmuxSessions() {
      const { sessions } = await request("web/tmux/list", {});
      return sessions;
    },
    get canListMcpServers() { return liveMcpInventory(state.selectedId); },
    async listMcpServers(threadId, cursor, signal) {
      const visit = sessionVisit(threadId);
      const check = () => {
        if (!visit() || !liveMcpInventory(threadId))
          throw new Error("Open a live session on a compatible daemon to inspect its MCP tools.");
      };
      check();
      const page = await request("web/mcp/list", { threadId, cursor }, undefined, signal);
      check();
      const name = (value) => typeof value === "string" && value.length > 0;
      const optional = (value) => value === null || typeof value === "string";
      if (!Array.isArray(page?.data) || (page.nextCursor !== null && !name(page.nextCursor)) ||
          !page.data.every(server => name(server?.name) && optional(server.environmentId) &&
            optional(server.runtimeStatus) && name(server.authStatus) &&
            typeof server.discoveryFailed === "boolean" && Array.isArray(server.tools) &&
            server.tools.every(tool => name(tool?.name) && optional(tool.description))))
        throw new Error("The host returned an invalid MCP server list.");
      return page;
    },
    async listBackgroundCommands(threadId, cursor = null, signal) {
      const current = historyAccess(threadId);
      const limit = 25;
      const result = await request(
        "thread/backgroundTerminals/list",
        { threadId, cursor, limit },
        undefined,
        signal,
      );
      current();
      if (
        !Array.isArray(result?.data) ||
        result.data.length > limit ||
        (result.nextCursor != null &&
          (typeof result.nextCursor !== "string" || !result.nextCursor)) ||
        !result.data.every(
          (row) =>
            typeof row?.itemId === "string" &&
            row.itemId &&
            typeof row.processId === "string" &&
            row.processId &&
            typeof row.command === "string" &&
            typeof row.cwd === "string",
        )
      )
        throw new Error(
          "The daemon returned an invalid background command list.",
        );
      return result;
    },
    get worktreeCommand() { return worktreeCommand; },
    get worktreeRevision() { return worktreeRevision; },
    get worktreeDirectory() {
      return localWorktreeDirectory(state.thread?.environments, state.thread?.cwd);
    },
    async currentWorktree() {
      const params = worktreeCommand ? { turnId: worktreeCommand.turnId, itemId: worktreeCommand.itemId } : {};
      return verifiedWorktree(await worktreeRequest("web/worktree/current", params));
    },
    get catalogWorktreeRevision() { return focusedCheckout?.revision; },
    async catalogWorktree(id) {
      const peer = socket;
      if (!catalogSessionById(id) || catalogWorktreeUnsupportedPeer === peer) return null;
      try {
        return verifiedWorktree(await request("web/catalog/worktree", { threadId: id }));
      } catch (error) {
        if (error.code !== -32601) throw error;
        if (peer === socket) catalogWorktreeUnsupportedPeer = peer;
        return null;
      }
    },
    async listWorktrees() {
      const { worktrees } = await worktreeRequest("web/worktree/list");
      if (
        !Array.isArray(worktrees) ||
        !worktrees.every(
          (entry) =>
            typeof entry?.path === "string" &&
            (entry.branch === null || typeof entry.branch === "string"),
        )
      )
        throw new Error("The host returned an invalid worktree list.");
      return worktrees;
    },
    readWorktreeDiff(path, mode) {
      return worktreeRequest("web/worktree/diff", { path, mode });
    },
    openInTmux,
    runSessionBatch,
    loadMoreThreads,
    loadMoreCatalogThreads,
    checkOlderDecisions,
    stopDecisionCheck,
    findOlderUnread,
    stopUnreadSearch,
    get unreadCoverage() {
      return unreadCheck
        ? { status: unreadCheck.status, checked: unreadCheck.checked.size }
        : unreadReceiptsUnavailable
          ? { status: "unavailable", checked: 0 }
          : null;
    },
    decisionCoverage(global = false) {
      const unfiltered =
        global ||
        (!catalogColor && !catalogDirectory && catalogCandidateIds === null);
      if (decisionCheck?.global === unfiltered)
        return {
          status: decisionCheck.status,
          checked: decisionCheck.checked.size,
        };
      const incomplete = state.threads.some((row) => {
        if (!global && catalogDirectory && catalogDirectory !== row.cwd)
          return false;
        if (!global && catalogColor) {
          const color = state.preferences?.sessionColors?.[row.id];
          if (!matchesSessionColor(catalogColor, color)) return false;
        }
        return details.get(row.id)?.failedDecisionRead;
      });
      return incomplete ? { status: "unreadable" } : null;
    },
    setCatalogFilter,
    narrowCatalogSearch,
    // Includes listed rows awaiting membership confirmation.
    catalogRow,
    catalogSessionById,
    openingCatalogPreview,
    catalogPreToolCheck,
    latestExecutingTool,
    catalogMessagePage,
    readCatalogMessage,
    catalogPendingQuestionKeys(row) {
      const saved = details.get(row.id);
      const sources = saved?.pendingSources ?? saved?.questionSources;
      const keys = [];
      if (!row.hasPendingAsyncQuestion || !sources || !canAcceptCatalogInput(row)) return keys;
      const active = row.latestTurn?.status === "inProgress" && row.latestTurn.id;
      const submitted = submissions.get(row.id);
      const unknown = unconfirmed.get(row.id);
      for (const source of sources.values()) {
        if (!source || (active && active !== source.turnId)) continue;
        for (const question of source.questions) {
          if (!submitted?.has(question.id) && !unknown?.has(question.id))
            keys.push({ id: question.id, title: question.title, turn: source.turnId });
        }
      }
      return keys;
    },
    hasCatalogMembership,
    get canVerifyCatalogIds() {
      return verifyLoadedMembership && acceptsListIds;
    },
    canFindChildAgents,
    beginChildAgents,
    sessionOrigin,
    catalogAgentParent,
    openSessionOrigin,
    findSessionById,
    findSessionIdPage,
    findSessionLink,
    searchCatalogById,
    searchCatalogLink,
    searchCatalogTitles,
    clearCatalogSearch,
    get catalogSearch() {
      return catalogSearch;
    },
    sessionInDirectory,
    recentDirectoryRows,
    get catalogAttentionRevision() {
      if (!attentionRevisions.has(state.threads))
        attentionRevisions.set(state.threads, ++nextAttentionRevision);
      return attentionRevisions.get(state.threads);
    },
    get catalogPageLimit() {
      return usesFilterPage() ? filterPage.limit : visible;
    },
    loadVisiblePreviews() {
      visiblePreviewFamily = undefined;
      loadPreviews();
    },
    setCatalogPreviewPriority(ids, scanAll = false) {
      preferredPreviewIds = ids;
      if (scanAll === scanAllPreviews) return;
      scanAllPreviews = scanAll;
      if (scanAll) loadPreviews();
    },
    setChildPreviewParent(id) {
      if (childPreviewParent === id) return;
      childPreviewParent = id;
      preferChildPreview = true;
      queueChildPreviews();
      if (id) loadPreviews();
    },
    setFocusedPreview(id) {
      if (id === focusedPreviewId) return;
      focusedPreviewId = id;
      const row = id && catalogRow(id);
      focusedCheckout = row && { cwd: localWorktreeDirectory(row.environments, row.cwd), revision: 0 };
      if (id) loadPreviews();
    },
    get adoptingRecentSides() { return openingSidePages.length > 0 || Boolean(recentSideRequest?.opening); },
    pendingRecentSides(parent) {
      if (recentSideRequest && (recentSideRequest.ids.has(parent) ||
          (hasCatalogMembership(parent) && (recentSideChecks.get(parent) ?? 0) <= Date.now())))
        return recentSideRequest.done;
    },
    get selectedRecentSide() {
      const chat = recentSideById.get(state.selectedId);
      return chat?.parentId === state.mainId ? chat : undefined;
    },
    waitingForInitialPreview(id) {
      return !details.has(id) && ((state.catalogStatus === "loading" && Boolean(listing?.initialRows)) ||
        previewQueue.has(id) || previewJobs.has(id));
    },
    get catalogPreviewsPending() {
      return previewJobs.size > 0 || previewQueue.size > 0;
    },
    get hasMoreCatalogThreads() {
      if (usesFilterPage()) return filterPage.status === "more";
      return state.hasMoreThreads;
    },
    get catalogFilterStatus() {
      return usesFilterPage() ? filterPage.status : null;
    },
    openThread,
    get serverDraining() { return drainingPeer != null && drainingPeer === socket; },
    get queueDuringDrain() { return canQueueDuringDrain(); },
    get showingSavedHistory() {
      return frozenReceipt && hasLoadedHistory(state.selectedId);
    },
    get openingSavedSide() {
      return state.loadingThread && !state.thread && activeSideStorage === "attached" &&
        sideOpen?.mode === "reuse" && sideOpen.childId === state.selectedId;
    },
    get waitingForWriter() {
      return writerRetry !== null;
    },
    get waitingForWriterRelease() { return waitingForWriterRelease(); },
    syncWriterPolling() {
      writerRetry?.poll();
    },
    reopenSavedHistory() {
      const id = state.selectedId;
      if (!frozenReceipt || historyAvailability(id) !== "online")
        throw new Error("Open a connected saved session first.");
      if (waitingForWriterRelease())
        return writerRetry.attempt ?? Promise.resolve();
      if (writerRetry) return writerRetry.poll(true) ?? Promise.resolve();
      beforeSavedHistoryReplaced?.();
      const generation = ++selection;
      state.loadingThread = true;
      changed();
      return attach(id, generation, socket, activeSideStorage, HISTORY);
    },
    openMain: () => openThread(state.mainId),
    openSideChat: (id = null) => openSide("reuse", id),
    createSideChat: (prompt = "", images = [], deliveryId) =>
      openSide("new", null, prompt, images, false, deliveryId),
    listSideChats,
    checkSideAvailability,
    archiveSideConversation,
    loadOlderTurns,
    outlineOutcomeSource,
    savedOutcomeCounts,
    recoveryHistorySource,
    isRepeatedTurn,
    requireUniqueTurn,
    loadSavedToolOutputs,
    readSavedImage,
    get canUseStatusLine() { return daemonVersionAtLeast(daemonVersion, 178); },
    listStatusLines(threadId) {
      historyAccess(threadId, "Reopen the session to choose its status line.");
      return request("web/statusLine/list", { threadId });
    },
    selectStatusLine(threadId, provider) {
      historyAccess(threadId, "Reopen the session to choose its status line.");
      return request("web/statusLine/select", { threadId, provider });
    },
    readStatusLine(threadId, snapshot) {
      historyAccess(threadId, "Reopen the session to read its status line.");
      return request("web/statusLine/read", { threadId, snapshot });
    },
    get initialHistory() {
      return initialHistory;
    },
    resumeVisibleHistory,
    readingPageCursors,
    restoreReadingPages,
    locateStart,
    historyAvailability,
    supportsIndexedHistory,
    supportsSavedMessageSearch,
    loadedSearchTurn,
    userSearchEdits: item => userEdits.get(item),
    searchHistoryKey,
    searchTurnCursor,
    searchMessages,
    locateTurn,
    clearHistoryTurn,
    createSession,
    prepareTerminalSession,
    canContinueDirectory,
    directoryScope,
    canForkThroughTurn,
    canForkBeforeTurn,
    sessionVisit,
    async forkBeforeTurn(beforeTurnId, threadId) {
      if (isRepeatedTurn(beforeTurnId)) throw new Error(repeatedTurnNotice + " Choose a different fork point.");
      if (writableThread() !== threadId || !canForkBeforeTurn() ||
          !beforeTurnId || ![state.historyTurn, ...state.turns].some(turn => turn?.id === beforeTurnId)) {
        throw new Error("Choose a turn in the open session to fork before.");
      }
      await requireUniqueTurn(threadId, beforeTurnId);
      return createSession(undefined, { forkFrom: threadId, beforeTurnId });
    },
    canRevert,
    checkpointScope,
    async forkSession(lastTurnId, threadId = state.selectedId) {
      if (singleThreadId) throw new Error(fixedWindow);
      const forkFrom = writableThread();
      if (lastTurnId !== undefined) {
        if (isRepeatedTurn(lastTurnId)) throw new Error(repeatedTurnNotice + " Choose a different fork point.");
        const turn =
          state.historyTurn?.id === lastTurnId
            ? state.historyTurn
            : state.turns.find((item) => item.id === lastTurnId);
        if (
          threadId !== forkFrom ||
          !canForkThroughTurn() ||
          typeof lastTurnId !== "string" ||
          !lastTurnId.trim() ||
          turn?.status !== "completed"
        )
          throw new Error(
            "Choose a completed turn in the open session to fork.",
          );
      }
      if (lastTurnId !== undefined) await requireUniqueTurn(forkFrom, lastTurnId);
      return createSession(undefined, { forkFrom, lastTurnId });
    },
    renameSession,
    setPinned,
    pinTarget,
    movePinned,
    pinnedEndpoints,
    archiveSession,
    start() {
      if (!running) {
        running = true;
        dial();
      }
    },
    retryConnection() {
      if (!running || socket !== null || state.connection !== "disconnected") return;
      clearTimeout(retry);
      dial();
    },
    close() {
      running = false;
      clearTimeout(retry);
      const peer = socket;
      peer?.close();
      disconnected(peer);
    },
    listSkills,
    modelSelection() {
      const threadId = writableThread(),
        { modelProvider, model, serviceTier, cwd, collaborationMode, daybreakEnabled } = state.thread,
        effort = sessionReasoningEffort(state.thread),
        catalogRevision = state.modelListRevision,
        peer = socket,
        visit = selection,
        account = catalogAccount;
      return () =>
        state.connection === "connected" &&
        socket === peer &&
        !state.loadingThread &&
        !state.sessionUnavailable &&
        state.selectedId === threadId &&
        state.thread?.canAcceptDirectInput !== false &&
        state.thread?.modelProvider === modelProvider &&
        state.thread?.model === model &&
        state.thread?.serviceTier === serviceTier &&
        state.thread?.daybreakEnabled === daybreakEnabled &&
        state.thread?.cwd === cwd &&
        state.thread?.collaborationMode?.mode === collaborationMode?.mode &&
        sessionReasoningEffort(state.thread) === effort &&
        state.modelListRevision === catalogRevision &&
        selection === visit &&
        account === catalogAccount;
    },
    canCheckModelTrial() {
      const thread = state.thread;
      return !receivedTrialTurn && daemonVersionAtLeast(daemonVersion, 178) && thread?.id === state.selectedId &&
        state.mainId === state.selectedId && /^gpt-\d/.test(thread?.model || "") &&
        !thread.parentThreadId && !thread.attachedToThreadId && thread.canAcceptDirectInput === true;
    },
    modelTrialSurface() {
      return selection === newThreadSelection ? "welcome" : "resume";
    },
    takeModelRestore() {
      if (modelRestoreSelection !== selection) return false;
      modelRestoreSelection = undefined;
      return state.thread?.modelProvider === "openai";
    },
    async readModelTrial({ restore = false } = {}) {
      const current = this.modelSelection();
      const thread = state.thread;
      const result = await request(
        restore ? "web/modelRestore/read" : "web/modelTrial/read",
        {
          threadId: thread.id,
          view: modelTrialView(thread),
        },
      );
      if (!current()) return null;
      if (restore && result?.action === "keep") return { action: "keep" };
      const offer = restore
        ? result?.action === "upgrade" && result.offer
        : result;
      if (
        !offer ||
        offer.source !== thread.model ||
        !offer.target ||
        !offer.name ||
        !offer.effort
      )
        return null;
      return restore ? { action: "upgrade", offer } : offer;
    },
    async readDefaultModelTrial(prepare = false) {
      const thread = state.thread;
      if (thread?.modelProvider !== "openai" || !this.canCheckModelTrial())
        return null;
      const current = this.modelSelection();
      const result = await request("web/modelTrial/defaultPreview", {
        threadId: thread.id,
        view: modelTrialView(thread),
        prepare,
      });
      const offer = result?.offer;
      if (
        !current() ||
        !offer ||
        offer.source !== thread.model ||
        !offer.target ||
        !offer.name ||
        !offer.effort ||
        (prepare && typeof result.ticket !== "string")
      )
        return null;
      return result;
    },
    async saveModelTrialDefault(threadId, ticket) {
      if (writableThread() !== threadId)
        throw new Error("The selected session changed before saving.");
      const response = await request("web/modelTrial/saveDefault", {
        threadId,
        ticket,
      });
      if (!["ok", "okOverridden"].includes(response?.status))
        throw new Error("The daemon did not confirm the saved default.");
      return response.status;
    },
    async applyModelTrial(offer) {
      const thread = state.thread;
      if (
        !thread ||
        thread.model !== offer.source ||
        state.activeTurnId ||
        state.queued.length
      )
        throw new Error(
          "The session changed. Check its model invitation again.",
        );
      const visit = this.sessionVisit(thread.id);
      const mode = thread.collaborationMode?.mode || "default";
      await this.setModel(offer.target, offer.effort);
      if (
        visit() &&
        state.thread.model === offer.target &&
        state.thread.modelProvider === thread.modelProvider &&
        (state.thread.collaborationMode?.mode || "default") === mode &&
        sessionReasoningEffort(state.thread) === offer.effort
      ) {
        trialEfforts.set(thread.id, {
          model: offer.target,
          provider: thread.modelProvider,
          [mode]: offer.effort,
          [mode === "plan" ? "default" : "plan"]: offer.otherEffort,
        });
        return true;
      }
      return false;
    },
    listModels,
    warmModelCatalog() {
      if (modelSummarySupported) listModels().catch(() => {});
    },
    get catalogMayHaveServiceTiers() {
      return modelCatalogs.get(state.thread?.modelProvider || null)?.hasTiers !== false;
    },
    async serviceTierModes() {
      const modes = await request("web/serviceTiers/read", {
        threadId: writableThread(),
      });
      if (typeof modes?.fast !== "boolean" || typeof modes.ultrafast !== "boolean")
        throw new Error("Could not read service tiers for this session.");
      return modes;
    },
    async searchFiles(query) {
      const threadId = writableThread();
      const { files } = await request("web/threadFileSearch", {
        threadId,
        query,
      });
      return files;
    },
    permissionMode: (thread = state.thread) => currentPermissionMode(thread),
    async listPermissionModes() {
      const threadId = writableThread(),
        generation = selection,
        peer = socket,
        cwd = state.thread.cwd;
      permissionCatalog = null;
      const { modes } = await request("web/permissionModes/list", { threadId });
      if (
        selection !== generation ||
        peer !== socket ||
        state.thread?.id !== threadId ||
        state.thread.cwd !== cwd
      )
        throw new Error(
          "The selected session changed while loading permissions.",
        );
      permissionCatalog = modes;
      return modes;
    },
    async setPermissionMode(id, threadId) {
      const generation = selection,
        peer = socket,
        before = permissionsRevision;
      if (threadId !== writableThread())
        throw new Error("The selected session changed.");
      const choice = permissionCatalog?.find((mode) => mode.id === id);
      if (!choice || choice.disabledReason)
        throw new Error(
          choice?.disabledReason || "Reload the available permission modes.",
        );
      await request("web/permissionModes/set", { threadId, id });
      const current = () =>
        selection === generation &&
        socket === peer &&
        state.thread?.id === threadId &&
        !state.loadingThread;
      if (!current()) throw new Error("The selected session changed.");
      if (
        permissionsRevision === before &&
        currentPermissionMode(state.thread).id !== id
      ) {
        // The daemon can acknowledge the write before it publishes the settings notification.
        const latest = await request("thread/resume", {
          threadId,
          excludeTurns: true,
        });
        if (!current() || latest.thread?.id !== threadId)
          throw new Error("The selected session changed.");
        if (permissionsRevision === before) {
          state.thread = { ...state.thread, ...permissionSnapshot(latest) };
          changed();
        }
      }
      return currentPermissionMode(state.thread);
    },
    async setModel(model, effort, serviceTier) {
      const threadId = writableThread(),
        peer = socket,
        account = catalogAccount,
        generation = selection,
        revision = settingsRevision;
      await request("thread/settings/update", {
        threadId,
        model,
        ...(effort ? { effort } : {}),
        ...(serviceTier !== undefined && { serviceTier }),
      });
      if (
        state.thread?.id === threadId &&
        socket === peer &&
        catalogAccount === account &&
        selection === generation &&
        settingsRevision === revision
      ) {
        const currentMode = state.thread.collaborationMode;
        const nextEffort = effort ?? sessionReasoningEffort(state.thread);
        applySettings({
          model,
          ...(currentMode?.settings && {
            collaborationMode: {
              ...currentMode,
              settings: { ...currentMode.settings, model, reasoning_effort: nextEffort },
            },
          }),
          ...(serviceTier !== undefined && {
            serviceTier: serviceTier ?? "default",
          }),
          reasoningEffort: nextEffort,
        });
      }
    },
    async startReview(target) {
      const threadId = writableThread();
      if (state.activeTurnId || state.queued.length)
        throw new Error(
          "Finish the active turn and queued messages before starting a review.",
        );
      return request("review/start", { threadId, target });
    },
    async setMode(kind) {
      const threadId = writableThread(),
        account = catalogAccount,
        generation = selection;
      if (state.activeTurnId)
        throw new Error(
          "Wait for the current turn to finish before switching modes.",
        );
      const { data } = await request("collaborationMode/list", {});
      const preset = data.find((entry) => entry.mode === kind);
      if (!preset)
        throw new Error(
          `${kind === "plan" ? "Plan" : "Default"} mode is unavailable on this daemon.`,
        );
      if (
        account !== catalogAccount ||
        generation !== selection ||
        writableThread() !== threadId ||
        state.activeTurnId
      )
        throw new Error("Session changed before switching modes.");
      const retained = rememberedTrialEfforts(state.thread);
      const model = retained?.model || preset.model || state.thread.model;
      if (!model)
        throw new Error("The daemon did not return a model for this session.");
      const collaborationMode = {
        mode: kind,
        settings: {
          model,
          reasoning_effort:
            retained?.[kind] ?? preset.reasoning_effort ?? state.thread.reasoningEffort ?? null,
          developer_instructions: null,
        },
      };
      const revision = settingsRevision;
      await request("thread/settings/update", { threadId, collaborationMode });
      if (
        state.thread?.id === threadId &&
        selection === generation &&
        settingsRevision === revision
      ) {
        applySettings({
          model,
          collaborationMode,
          reasoningEffort: collaborationMode.settings.reasoning_effort,
        });
      }
    },
    async compact() {
      const threadId = writableThread();
      if (state.activeTurnId)
        throw new Error(
          "Wait for the current turn to finish before compacting.",
        );
      return request("thread/compact/start", { threadId });
    },
    send: (text, attachments, id, plugins) => deliver(text, false, attachments, id, true, plugins),
    queue: (text, attachments, id, plugins) => deliver(text, true, attachments, id, true, plugins),
    async requestSlackShare(recipient, message, deliveryId) {
      const [destination] = slackRecipientList([recipient]);
      if (!destination) throw new Error("Choose a Slack recipient.");
      if (typeof message !== "string" || !message.trim())
        throw new Error("There is no text to share.");
      const text = [
        `Send to ${JSON.stringify(destination)} on Slack.`,
        "Send only the message below, exactly as written. If the recipient is unclear or delivery fails, tell me here.",
        "",
        message,
      ].join("\n");
      const queue = Boolean(state.activeTurnId);
      // Mentions in quoted content must not attach skills to the request.
      const result = await deliver(text, queue, [], deliveryId, false);
      return queue || result?.queuedSubmission ? "Slack request queued" : "Slack delivery requested";
    },
    moveQueued,
    editQueued,
    readQueuedInput,
    canEditQueued: () => daemonVersionAtLeast(daemonVersion, 170),
    async removeQueued(
      queuedSubmissionId,
      expectedThreadId = state.selectedId,
      beforeRemove,
    ) {
      const threadId = writableThread();
      if (threadId !== expectedThreadId || threadId !== state.selectedId)
        throw new Error(
          "The selected session changed before removing the queued message.",
        );
      const row = state.queued.find((item) => item.id === queuedSubmissionId);
      if (!row) return null;
      // The daemon confirms removal with a boolean. A concurrent notification can remove this row first.
      const input = row.webInputRevision === undefined ? row.input ?? row.content : await readQueuedInput(threadId, row);
      if (row.webInputRevision !== undefined &&
          (writableThread() !== threadId || !state.queued.includes(row) || state.queueStartingId === queuedSubmissionId))
        throw new Error("This queued message changed or has already started. Reopen it before removing it.");
      if (
        !Array.isArray(input) ||
        !input.length ||
        input.some((part) => typeof part?.type !== "string")
      )
        throw new Error("The queued message has no restorable input.");
      const peer = socket;
      const generation = selection;
      beforeRemove?.(input, temporaryDrafts.has(queuedSubmissionId));
      const result = await request("thread/queue/delete", {
        threadId,
        queuedSubmissionId,
      });
      if (typeof result?.deleted !== "boolean") {
        void refreshQueue(threadId);
        const error = new Error(
          "Codex did not confirm whether the queued message was removed.",
        );
        error.deliveryUnconfirmed = true;
        throw error;
      }
      if (
        result.deleted &&
        temporaryDrafts.get(queuedSubmissionId)?.sideId === threadId
      )
        finishSideDraft(queuedSubmissionId, "settled");
      if (
        socket === peer &&
        selection === generation &&
        state.selectedId === threadId
      ) {
        state.queued = state.queued.filter(
          (item) => item.id !== queuedSubmissionId,
        );
        changed();
        void refreshQueue(threadId);
      }
      return result.deleted ? { threadId, queuedSubmissionId, input } : null;
    },
    async interrupt() {
      const threadId = writableThread();
      if (!state.activeTurnId)
        throw new Error("The turn has already finished.");
      return request("turn/interrupt", {
        threadId,
        turnId: state.activeTurnId,
      });
    },
    async answer(id, result, expectedRequest) {
      const pending = state.requests.find((request) => request.id === id);
      if (!pending || (expectedRequest && pending !== expectedRequest))
        throw new Error("This request has already closed.");
      const threadId = writableThread();
      if (threadId !== state.selectedId || threadId !== pending.params.threadId)
        throw new Error("This request has already closed.");
      if (socket?.readyState !== 1) throw new Error("Disconnected from Codex.");
      socket.send(JSON.stringify({ id, result }));
      if (pending.method === "item/tool/requestUserInput")
        state.observedQuestions = state.observedQuestions.map((q) =>
          q.requestId === id &&
          q.turnId === pending.params.turnId &&
          q.callId === pending.params.itemId &&
          q.status === "pending"
            ? submitQuestion(q, result)
            : q,
        );
      state.requests = state.requests.filter((req) => req.id !== id);
      changed();
    },
  };
}
