import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  activityOrder,
  checkpointPrompt,
  continuedItemOutput,
  continuedOutputIndex,
  catalogOperationLabel,
  createAgentClient,
  MAX_WEB_FRAME_BYTES,
  PROMPT_FILE_URL,
  promptUploadFits,
  earlyStreamClose,
  exactSessionId,
  editPluginBindings,
  recalledPluginPrompt,
  isStreamRetry,
  DEFAULT_HEADER,
  DEFAULT_VIEWER,
  reasoningPreview,
  repeatedTurn,
  savedUserTextPart,
  turnViewId,
  withinSessionDateRange,
} from "../../src/agents_web/daemon.js";

const row = (id, updatedAt = 1, extra = {}) => ({
  id,
  updatedAt,
  status: { type: "idle" },
  historyMode: "paginated",
  ...extra,
});
const page = (data = [], nextCursor = null) => ({ data, nextCursor });
const turn = (id, items = [], status = "completed") => ({ id, items, status });
const assistant = (id, text) => ({ type: "agentMessage", id, text });
const user = (id, text) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text }],
});

const boot = runInNewContext(
  readFileSync(new URL("../../src/agents_web/boot.js", import.meta.url), "utf8") + "\nccxBoot",
  { URL, URLSearchParams, TextEncoder, location: new URL("http://localhost/"), window: new EventTarget(), document: new EventTarget() },
);

const { handshake } = boot;
globalThis.ccxBoot = boot;

test("recognizes complete attachment previews and preserves other text", () => {
  const dir = "/host/" + "workspace/".repeat(24) + "attachments/prompt-" + "ab".repeat(32);
  const names = ["Tide notes – 東京.docx", 'North "trial".bin', 'literally Attached file "here".csv'];
  const ref = path => "Attached file " + JSON.stringify(path);
  const refs = names.map(name => ref(dir + "/" + name));
  assert.equal(boot.promptPreviewLabel(refs.join("")), names.join(", "));
  assert.deepEqual({...boot.promptFileReference(refs[0])}, {path: dir + "/" + names[0], name: names[0]});
  assert.equal(boot.promptFileReference(refs.join("")), null);
  const win = "C:\\Users\\example\\attachments\\prompt-" + "a".repeat(64) + "\\report.csv";
  assert.equal(boot.promptPreviewLabel(ref(win)), "report.csv");
  for (const raw of ["Plain title", "Use the raw counts." + refs[0], refs[0] + " follow up", refs[0] + " " + refs[1],
    ref("/workspace/report.csv"), ref("relative/attachments/prompt-" + "a".repeat(64) + "/notes"),
    refs[0] + 'Attached file "unfinished', ref(dir + "/a\\b"), ref(dir + "/bad\nname"),
    ref(dir + "/.."), ref(dir + "/ "), ref(dir + "/" + "界".repeat(86)), ref(dir + "/bad\u0085name")]) {
    assert.equal(boot.promptPreviewLabel(raw), raw);
  }
});

class Peer extends EventTarget {
  readyState = 0;
  messages = [];
  constructor(handler) {
    super();
    this.handler = handler;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  receive(value) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(value) }),
    );
  }
  notify(method, params) {
    this.receive({ method, params });
  }
  respond(request, result) {
    this.receive({ id: request.id, result });
  }
  send(data) {
    const message = JSON.parse(data);
    this.messages.push(message);
    if (this.handler(this, message) === true) return;
    if (message.method === "initialize") this.respond(message, {});
    if (message.method === "web/preferences/get")
      this.respond(message, { colorScheme: "system", palette: "bright" });
    if (message.method === "web/scheduledWakes")
      this.respond(message, { wakes: {} });
    if (message.method === "thread/read")
      this.respond(message, { thread: row(message.params.threadId) });
    if (
      message.method === "thread/list" ||
      message.method === "thread/loaded/list" ||
      message.method === "thread/turns/list" ||
      message.method === "thread/items/list"
    )
      this.respond(message, page());
    if (message.method === "thread/unsubscribe") this.respond(message, {});
  }
}

async function until(check) {
  for (let n = 0; n < 100; n++) {
    if (check()) return;
    await setImmediate();
  }
  assert.fail("Expected daemon interaction did not occur");
}

async function fixture(t, handler = () => {}, options = {}) {
  const peers = [];
  const client = createAgentClient({
    handshake,
    scheduleHistory: (read) => setImmediate().then(read),
    onChange() {},
    ...options,
    connect() {
      const peer = new Peer(handler);
      peers.push(peer);
      queueMicrotask(() => peer.open());
      return peer;
    },
  });
  t.after(() => client.close());
  client.start();
  await until(() => client.state.connection === "connected");
  return { client, peer: peers[0], peers };
}

test("adopting a boot socket preserves notifications and approval ordering", async t => {
  const threadId = "00000000-0000-4000-8000-000000000001";
  const approval = id => ({ id, method: "item/commandExecution/requestApproval", params: { threadId } });
  const frames = [
    { id: handshake.id, result: { webDaemonDrain: true } },
    { method: "web/daemon/drainState", params: { draining: true, drainId: "saved", canForce: true } },
    approval(70),
    { method: "serverRequest/resolved", params: { threadId, requestId: 70 } },
    approval(71),
  ];
  const peer = new Peer(() => {});
  peer.open();
  const client = createAgentClient({
    connect: () => peer,
    handshake: { ...handshake, takeFrames: () => ({ frames }) },
    singleThreadId: threadId,
    onChange() {},
  });
  t.after(() => client.close());
  client.start();
  await until(() => client.state.connection === "connected");
  await until(() => client.state.requests.some(request => request.id === 71));
  assert.deepEqual(client.state.requests.map(request => request.id), [71]);
  assert.equal(client.state.daemonDrain.id, "saved");
  assert.equal(peer.messages.filter(message => message.method === "initialize").length, 0);
  assert.equal(peer.messages.filter(message => message.method === "initialized").length, 1);
});

test("a direct opening shows the saved message while its account-checked writer is pending", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const peer = new Peer(() => {});
  peer.open();
  const frames = [
    { id: handshake.id, result: { webSavedOpening: true } },
    { id: handshake.openingId, result: { threadId: id, message: "Saved response" } },
  ].map(frame => JSON.stringify(frame));
  const client = createAgentClient({
    connect: () => peer, singleThreadId: id, directThreadId: id, onChange() {},
    handshake: { ...handshake, takeFrames: () => ({ frames, opening: id }) },
  });
  t.after(() => client.close());
  client.start();
  await until(() => peer.messages.some(m => m.method === "thread/resume"));
  assert.equal(client.state.openingMessage, "Saved response");
  assert.equal(client.state.thread, null);
  assert.equal(peer.messages.some(m => m.method === "web/session/opening"), false);
  const resume = peer.messages.find(m => m.method === "thread/resume");
  peer.respond(resume, { thread: row(id), initialTurnsPage: page([turn("live", [assistant("item", "Current response")])]) });
  await until(() => client.state.thread?.id === id);
  assert.equal(client.state.openingMessage, null);
  assert.equal(client.state.turns[0].items[0].text, "Current response");
  peer.notify("account/updated", { reason: "logout" });
  assert.equal(client.state.thread, null);
  assert.deepEqual(client.state.turns, []);
  await until(() => peer.messages.some(m => m.method === "web/session/opening"));
  const check = peer.messages.find(m => m.method === "web/session/opening");
  peer.notify("turn/started", { threadId: id, turn: turn("stale", [assistant("old", "Old account")], "inProgress") });
  peer.notify("thread/tokenUsage/updated", { threadId: id, tokenUsage: { last: 50 } });
  assert.equal(client.state.tokenUsage, null);
  peer.receive({ id: 72, method: "item/commandExecution/requestApproval", params: { threadId: id, turnId: "stale" } });
  assert.deepEqual(client.state.turns, []);
  assert.deepEqual(client.state.requests, []);
  peer.receive({ id: check.id, error: { code: -32000, message: "Account changed" } });
  await until(() => client.state.sessionUnavailable);
  assert.equal(peer.messages.filter(m => m.method === "thread/resume").length, 1);
});

test("an early direct resume installs the snapshot before later frames and keeps one writer request", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const peer = new Peer(() => {});
  peer.open();
  const frames = [
    { id: handshake.id, result: { webSavedOpening: true, webBootResume: true } },
    { id: handshake.openingId, result: { threadId: id, message: "Saved reply" } },
    { id: handshake.resumeId, result: { thread: row(id, 1, {canAcceptDirectInput:true}),
      initialTurnsPage: page([turn("t", [assistant("a", "First")], "inProgress")]) } },
    { method: "item/agentMessage/delta", params: {threadId:id, turnId:"t", itemId:"a", delta:" and second"} },
    { id: 71, method: "item/commandExecution/requestApproval", params: { threadId: id } },
    { method: "serverRequest/resolved", params: {threadId:id, requestId:71} },
    { id: 72, method: "item/commandExecution/requestApproval", params: { threadId: id } },
  ].map(f => JSON.stringify(f));
  const client = createAgentClient({
    connect: () => peer, singleThreadId: id, directThreadId: id, onChange() {},
    handshake: { ...handshake, takeFrames: () => ({frames, opening:id, resume:id}) },
  });
  t.after(() => client.close());
  client.start();
  await until(() => client.state.requests.some(q => q.id === 72));
  assert.equal(client.state.turns[0].items[0].text, "First and second");
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.deepEqual(client.state.requests.map(q => q.id), [72]);
  assert(!peer.messages.some(q => ["initialize", "initialized", "thread/resume"].includes(q.method)));
});

test("a verified early resume that finds another writer uses the normal saved-history fallback", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const peer = new Peer((p,q) => {
    if (q.method === "thread/read") p.respond(q, {thread:row(id, 1, {ephemeral:false})});
    else if (q.method === "thread/turns/list") p.respond(q, page([turn("t", [assistant("a", "Current saved text")])]));
    else return false;
    return true;
  });
  peer.open();
  const frames = [
    { id: handshake.id, result: { webSavedOpening:true, webBootResume:true } },
    { id: handshake.openingId, result: { threadId:id, message:null } },
    { id: handshake.resumeId, error:{code:-32600, message:`thread ${id} already has an active writer`} },
  ].map(f => JSON.stringify(f));
  const client = createAgentClient({connect:() => peer, singleThreadId:id, directThreadId:id, onChange() {},
    handshake: {...handshake, takeFrames:() => ({frames, opening:id, resume:id})}});
  t.after(() => client.close());
  client.start();
  await until(() => client.state.thread?.id === id);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.state.turns[0].items[0].text, "Current saved text");
  assert(!peer.messages.some(q => q.method === "thread/resume"));
});

test("a writer released during an adopted opening gets a fresh resume request", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  let history, resume;
  const peer = new Peer((p,q) => {
    if (q.method === "thread/read") p.respond(q, {thread:row(id, 1, {ephemeral:false})});
    else if (q.method === "thread/turns/list") history = q;
    else if (q.method === "thread/resume") resume = q;
    else return false;
    return true;
  });
  peer.open();
  const frames = [
    { id: handshake.id, result: { webSavedOpening:true, webBootResume:true } },
    { id: handshake.openingId, result: { threadId:id, message:null } },
    { id: handshake.resumeId, error:{code:-32600, message:`thread ${id} already has an active writer`} },
  ].map(f => JSON.stringify(f));
  const client = createAgentClient({connect:() => peer, singleThreadId:id, directThreadId:id, onChange() {},
    handshake: {...handshake, takeFrames:() => ({frames, opening:id, resume:id})}});
  t.after(() => client.close());
  client.start();
  await until(() => history);
  assert(!peer.messages.some(q => q.method === "thread/resume"));
  peer.notify("web/session/writerReleased", {threadId: id});
  await until(() => resume);
  assert.notEqual(resume.id, handshake.resumeId);
  assert.equal(resume.params.threadId, id);
  peer.respond(resume, {thread: row(id, 1, {canAcceptDirectInput: true}), initialTurnsPage: page([turn("live")])});
  await until(() => client.state.thread?.canAcceptDirectInput);
  peer.respond(history, page([turn("old")]));
  await setImmediate();
  assert.deepEqual(client.state.turns.map(t => t.id), ["live"]);
});

test("a warm direct link adopts a verified opening requested at initialization", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "initialize") return false;
    assert.deepEqual(q.params.webInitialOpening, {threadId:id, preview:false});
    p.respond(q, { webSavedOpening:true, webSavedOpeningResume:true, webInitialOpening:id });
    return true;
  }, { singleThreadId:id, directThreadId:id });
  assert.equal(client.state.thread, null);
  peer.receive({ id:handshake.openingId, result:{threadId:id, message:""} });
  await setImmediate();
  peer.receive({ id:handshake.resumeId, result:{thread:row(id), initialTurnsPage:page([turn("t",[])])} });
  await until(() => client.state.thread?.id === id);
  assert(!peer.messages.some(q => ["web/session/opening","thread/resume","initialized"].includes(q.method)));
});

test("a direct reconnect adopts the verified live turn unless restoring earlier history", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  for (const earlier of [false, true]) {
    let bookmark = false;
    const { client, peer, peers } = await fixture(t, (p, q) => {
      if (q.method === "initialize") {
        p.respond(q, { webSavedOpening: true, webSavedOpeningResume: true,
          ...(q.params.webInitialOpening && { webInitialOpening: id }) });
      } else if (q.method === "web/session/opening") p.respond(q, { threadId: id });
      else if (q.method === "thread/resume") {
        assert.equal(q.params.initialTurnsPage.limit, 8);
        p.respond(q, { thread: row(id), initialTurnsPage: page([turn("current")]) });
      } else return false;
      return true;
    }, { singleThreadId: id, directThreadId: id, restoringEarlierTurn: () => bookmark });
    peer.receive({ id: handshake.openingId, result: { threadId: id } });
    await setImmediate();
    peer.receive({ id: handshake.resumeId, result: { thread: row(id), initialTurnsPage: page([turn("old")]) } });
    await until(() => client.state.turns[0]?.id === "old");
    bookmark = earlier;
    peer.close();
    client.retryConnection();
    await until(() => peers.length === 2 && client.state.connection === "connected");
    const next = peers[1];
    assert.deepEqual(next.messages[0].params.webInitialOpening, earlier ? undefined : { threadId: id, preview: false });
    if (!earlier) {
      next.receive({ id: handshake.openingId, result: { threadId: id } });
      await setImmediate();
      next.receive({ id: handshake.resumeId, result: { thread: row(id), initialTurnsPage: page([turn("current")]) } });
    }
    await until(() => client.state.turns[0]?.id === "current");
    assert.deepEqual(next.messages.filter(q => ["web/session/opening", "thread/resume"].includes(q.method))
      .map(q => q.method), earlier ? ["web/session/opening", "thread/resume"] : []);
    client.close();
  }
});

test("a warm direct link adopts the writer that follows its verified opening", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "initialize") return false;
    p.respond(q, { webSavedOpening: true, webSavedOpeningResume: true });
    return true;
  }, { singleThreadId: id, directThreadId: id });
  const opening = peer.messages.find(q => q.method === "web/session/opening");
  assert.deepEqual(opening.params, { threadId: id, preview: false, resumeId: handshake.resumeId });
  assert.equal(client.state.thread, null);
  peer.respond(opening, { threadId: id, message: "" });
  await setImmediate();
  peer.receive({ id: handshake.resumeId, result: { thread: row(id), initialTurnsPage: page([turn("t", [])]) } });
  await until(() => client.state.thread?.id === id);
  assert.equal(peer.messages.filter(q => ["initialized", "thread/resume"].includes(q.method)).length, 0);
});

test("a mismatched buffered opening releases the remaining notifications without adopting a writer", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const peer = new Peer(() => {});
  peer.open();
  const frames = [
    { id: handshake.id, result: { webSavedOpening: true, webDaemonDrain: true } },
    { id: handshake.openingId, result: { threadId: "unrelated", message: "Other session" } },
    { method: "web/daemon/drainState", params: { draining: true, drainId: "update", canForce: true } },
  ].map(frame => JSON.stringify(frame));
  const client = createAgentClient({
    connect: () => peer, singleThreadId: id, directThreadId: id, onChange() {},
    handshake: { ...handshake, takeFrames: () => ({ frames, opening: id, resume: id }) },
  });
  t.after(() => client.close());
  client.start();
  await until(() => client.state.daemonDrain?.id === "update");
  assert(!client.state.thread);
  assert(!client.state.openingMessage);
  assert(!peer.messages.some(message => message.method === "thread/resume"));
});

test("a compatibility direct link checks paged account membership before reading history", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  let member = false, writes = 0;
  const { client } = await fixture(t, (peer, req) => {
    if (req.method === "initialize") {
      peer.respond(req, { userAgent: "codex/0.170.0" });
      return true;
    }
    if (req.method === "thread/list") {
      assert.equal(req.params.currentAccountOnly, true);
      peer.respond(req, page(req.params.cursor && member ? [row(id)] : [], req.params.cursor ? null : "older"));
      return true;
    }
    if (req.method === "thread/resume") {
      writes++;
      peer.respond(req, { thread: row(id), initialTurnsPage: page() });
      return true;
    }
  });
  await assert.rejects(client.openThread(id, null, true), /current account/);
  assert.equal(writes, 0);
  member = true;
  await client.openThread(id, null, true);
  assert.equal(writes, 1);
});

const projectRow = (n, time = n, fields = {}) =>
  row(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, time, {
    name: `Note ${n}`,
    cwd: `/notes/${n}`,
    source: "cli",
    projectId: "p",
    recencyAt: time,
    ...fields,
  });

test("a saved catalog preview can use the selected session's complete opening turn", async t => {
  for (const [itemsView, changed, expectedReads] of [["full", false, 0], ["notLoaded", false, 1], ["full", true, 1]]) {
    const root = projectRow(820), visible = new Set(), reads = [];
    const latest = { ...turn("latest", [user("question", "Actual prompt"), assistant("answer", "Actual reply")]), itemsView };
    const {client, peer} = await fixture(t, (p, q) => {
      if (q.method === "thread/list") p.respond(q, page(!q.params.sectionId && !q.params.sourceKinds?.length ? [root] : []));
      else if (q.method === "thread/resume") p.respond(q, { thread:root, initialTurnsPage:page([latest]) });
      else if (q.method === "thread/turns/list") { reads.push(q); p.respond(q, page([latest])); }
      else if (q.method === "thread/items/list") p.respond(q, page(latest.items.toReversed().map(item => ({item}))));
      else return false;
      return true;
    }, {visiblePreviewIds:visible});
    await until(() => client.catalogSessionById(root.id));
    await client.openThread(root.id);
    if (changed) peer.notify("thread/reverted", { threadId:root.id });
    client.loadVisiblePreviews();
    if (expectedReads) {
      await setImmediate();
      assert.equal(reads.length, 0);
      visible.add(root.id);
      client.loadVisiblePreviews();
    }
    await until(() => client.catalogRow(root.id)?.lastMessage === "Actual reply");
    assert.equal(client.catalogRow(root.id).latestPrompt, "Actual prompt");
    assert.equal(reads.length, expectedReads);
    visible.add(root.id);
    peer.notify("thread/reverted", { threadId:root.id });
    await until(() => reads.length > expectedReads);
  }
});

test("a foreground selection gets its writer before new sidebar previews", async t => {
  for (const stalled of [false, true]) {
    const selected = projectRow(820, 820, { preview: "Saved opening prompt" }), neighbor = projectRow(821);
    const visible = new Set(), previews = [];
    let resume;
    const {client, peer} = await fixture(t, (p, q) => {
      if (q.method === "thread/list") p.respond(q, page(!q.params.sectionId && !q.params.sourceKinds.length ? [selected, neighbor] : []));
      else if (q.method === "thread/resume") resume = q;
      else if (q.method === "thread/turns/list") { previews.push(q.params.threadId); p.respond(q, page()); }
      else return false;
      return true;
    }, {visiblePreviewIds:visible});
    await until(() => client.catalogSessionById(selected.id));
    const opening = client.openThread(selected.id);
    await until(() => resume);
    assert.equal(client.openingCatalogPreview()?.text, selected.preview);
    visible.add(selected.id).add(neighbor.id);
    client.loadVisiblePreviews();
    assert.deepEqual(previews, []);
    if (stalled) {
      await client.refresh(true);
      await until(() => previews.length === 2);
      assert.equal(client.openingCatalogPreview()?.text, selected.preview);
    }
    const saved = {...turn("latest", [user("prompt", "Saved"), assistant("answer", "Shown on click")]), itemsView:"full"};
    peer.respond(resume, {thread:selected, initialTurnsPage:page([saved])});
    await opening;
    assert.equal(client.state.turns[0].items[1].text, "Shown on click");
    if (!stalled) {
      await until(() => previews.includes(neighbor.id));
      assert.deepEqual(previews, [neighbor.id]);
      assert.equal(client.catalogRow(selected.id).lastMessage, "Shown on click");
    }
  }
});

test("a late resume cannot release a new selection's preview or refill a retired catalog", async t => {
  const first = projectRow(820), second = projectRow(821), visible = new Set();
  const resumes = [], reads = [];
  let changedAccount = false;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/list")
      p.respond(q, page(!changedAccount && !q.params.sectionId && !q.params.sourceKinds.length ? [first, second] : []));
    else if (q.method === "thread/resume") resumes.push(q);
    else if (q.method === "thread/turns/list") { reads.push(q.params.threadId); p.respond(q, page()); }
    else return false;
    return true;
  }, {visiblePreviewIds:visible});
  await until(() => client.catalogSessionById(first.id));
  const opening = client.openThread(first.id);
  await until(() => resumes.length === 1);
  visible.add(first.id).add(second.id);
  client.loadVisiblePreviews();
  const replacement = client.openThread(second.id);
  await until(() => resumes.length === 2);
  peer.respond(resumes[0], {thread:first, initialTurnsPage:page()});
  await opening;
  assert.equal(client.state.selectedId, second.id);
  client.loadVisiblePreviews();
  assert.deepEqual(reads, []);
  changedAccount = true;
  peer.notify("account/updated", {authMode:"chatgpt"});
  await until(() => client.state.catalogStatus === "ready" && !client.catalogSessionById(first.id));
  peer.respond(resumes[1], {thread:second, initialTurnsPage:page()});
  await replacement;
  client.loadVisiblePreviews();
  assert.deepEqual(reads, []);
  assert.equal(client.catalogRow(second.id), undefined);
});

test("metadata notifications only replace catalog rows when a displayed field changes", async (t) => {
  const entry = projectRow(1);
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return;
    p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [entry]));
    return true;
  }, { visiblePreviewIds: new Set() });
  await until(() => client.state.catalogStatus === "ready");
  const initial = client.state.threads;
  const rename = (id, name) => peer.notify("thread/name/updated", { threadId: id, threadName: name });
  rename(projectRow(2).id, "Another session");
  rename(entry.id, entry.name);
  assert.equal(client.state.threads, initial);
  rename(entry.id, "Renamed session");
  assert.equal(client.state.threads[0].name, "Renamed session");
  assert.equal(initial[0].name, entry.name);
});

test("unchanged polls retain catalog rows and preserve changes outside the preview version", async t => {
  const entry = projectRow(1, 100, {createdAt: 9, gitInfo: {branch: "main"}});
  let creationMs = 9100;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {userAgent: "codex/0.181.0"});
    else if (q.method === "thread/list")
      p.respond(q, {...page(q.params.sectionId ? [] : [entry]), creationTimesMs: {[entry.id]: creationMs}});
    else return;
    return true;
  }, {visiblePreviewIds: new Set()});
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter(null, null, "", "asc");
  await client.refresh();
  const snapshot = client.state.threads;
  await client.refresh(true);
  assert.equal(client.state.threads, snapshot);
  entry.gitInfo.branch = "topic";
  await client.refresh(true);
  assert.equal(client.state.threads[0].gitInfo.branch, "topic");
  assert.equal(snapshot[0].gitInfo.branch, "main");
  const renamed = client.state.threads;
  creationMs++;
  await client.refresh(true);
  assert.notEqual(client.state.threads, renamed);
  peer.notify("thread/status/changed", {threadId: entry.id, status: entry.status});
  const order = client.state.threads[0].status[activityOrder];
  assert(order > 0);
  await client.refresh(true);
  assert.equal(client.state.threads[0].status[activityOrder], order);
});

test("catalog refreshes finish while wake times are pending and discard an earlier account's reply", async t => {
  const entry = projectRow(1), requests = [];
  const {client, peer} = await fixture(t, (p,q) => {
    if (q.method === "web/scheduledWakes") requests.push(q);
    else if (q.method === "thread/list") p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [entry]));
    else return;
    return true;
  }, {visiblePreviewIds: new Set()});
  await until(() => client.state.catalogStatus === "ready");
  assert(client.hasCatalogMembership(entry.id));
  await client.refresh(true);
  assert.equal(requests.length, 1);
  peer.notify("account/updated", {});
  await until(() => requests.length === 2 && client.state.catalogStatus === "ready");
  const wake = {atMs: Date.now() + 60_000, unit: "survey.timer", check: false};
  peer.respond(requests[1], {wakes: {[entry.id]: wake}});
  await until(() => client.state.wakes[entry.id]?.unit === "survey.timer");
  peer.respond(requests[0], {wakes: {}});
  await setImmediate();
  assert.deepEqual(client.state.wakes, {[entry.id]: wake});
});

test("polls retain the host wake snapshot until the schedule changes", async t => {
  const entry = projectRow(1);
  t.mock.timers.enable({apis: ["Date"], now: new Date("2026-06-12T12:00:00Z")});
  let wake;
  const {client} = await fixture(t, (p,q) => {
    if (q.method === "thread/list") p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [entry]));
    else if (q.method === "web/scheduledWakes") p.respond(q, {wakes: wake ? {[entry.id]: wake} : {}});
    else return;
    return true;
  }, {visiblePreviewIds: new Set()});
  await until(() => client.state.catalogStatus === "ready");
  const initial = client.state.catalogMetadataRevision;
  wake = {atMs: Date.now() + 8_000, unit: "paperwork.timer", check: false};
  await client.refresh(true);
  const scheduled = client.state.catalogMetadataRevision;
  assert(scheduled > initial);
  await client.refresh(true);
  assert.equal(client.state.catalogMetadataRevision, scheduled);
  t.mock.timers.tick(8_001);
  await client.refresh(true);
  assert.equal(client.state.catalogMetadataRevision, scheduled);
  assert.deepEqual(client.state.wakes, {[entry.id]: wake});
  wake = null;
  await client.refresh(true);
  assert(client.state.catalogMetadataRevision > scheduled);
  assert.deepEqual(client.state.wakes, {});
});

test("catalog families query current roots, coalesce pagination and retain live changes", async t => {
  const roots = Array.from({ length: 26 }, (_, i) => projectRow(i + 1, 100 - i));
  const child = (n, parent) => projectRow(n, 1, {
    parentThreadId: parent.id, source: { subAgent: { thread_spawn: { parent_thread_id: parent.id } } },
  });
  const old = child(40, roots[0]), branch = child(41, roots[25]), leaf = child(42, branch);
  const reads = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {userAgent:"codex/0.181.0"});
    else if (q.method === "thread/list" && q.params.sourceKinds.includes("subAgentThreadSpawn"))
      reads.push(q);
    else if (q.method === "thread/list" && !q.params.sectionId && q.params.sortKey === "recency_at")
      p.respond(q, page(roots.slice(0, q.params.limit)));
    else return;
    return true;
  }, {visiblePreviewIds: new Set()});
  await until(() => reads.length === 1);
  assert.equal(client.state.catalogStatus, "ready");
  assert.deepEqual(reads[0].params.ancestorThreadId, roots.slice(0, 25).map(row => row.id));
  peer.respond(reads[0], page([old], "before-expansion"));
  await until(() => reads.length === 2);
  await client.loadMoreThreads();
  assert.equal(reads.length, 2);
  peer.respond(reads[1], page());
  await until(() => reads.length === 3);
  assert.deepEqual(reads[2].params.ancestorThreadId, roots.map(row => row.id));
  peer.respond(reads[2], page([leaf], "parents-after-children"));
  await until(() => reads.length === 4);
  peer.notify("thread/status/changed", {threadId: leaf.id, status:{type:"active",activeFlags:[]}});
  peer.respond(reads[3], page([branch]));
  await until(() => client.catalogSessionById(branch.id) && client.catalogSessionById(leaf.id));
  assert.equal(client.catalogSessionById(leaf.id).status.type, "active");
  await until(() => !client.catalogSessionById(old.id));
  await client.refresh(true);
  assert.equal(reads.length, 4);
  assert.equal(client.catalogSessionById(old.id), null);
  peer.notify("thread/name/updated", {threadId: branch.id, threadName:"Renamed branch"});
  await client.refresh(true);
  assert.equal(client.catalogSessionById(branch.id).name, "Renamed branch");
  assert.equal(client.catalogSessionById(leaf.id).status.type, "active");
  peer.notify("thread/archived", {threadId: leaf.id});
  await client.refresh(true);
  assert.equal(client.catalogSessionById(leaf.id), null);

  // A restoration can arrive on a different connection while an older scan is still reading.
  peer.notify("thread/unarchived", {threadId: leaf.id});
  await until(() => reads.length === 5);
  assert.deepEqual(reads[4].params.ancestorThreadId, roots.map(row => row.id));
  peer.respond(reads[4], page([branch], "during-restore"));
  await until(() => reads.length === 6);
  peer.notify("thread/archived", {threadId: leaf.id});
  peer.notify("thread/unarchived", {threadId: leaf.id});
  peer.respond(reads[5], page());
  await until(() => reads.length === 7);
  assert.equal(client.catalogSessionById(leaf.id), null);
  peer.respond(reads[6], page([branch, leaf]));
  await until(() => client.catalogSessionById(leaf.id));
  assert(reads.every(q => q.params.currentAccountOnly && Array.isArray(q.params.ancestorThreadId)));
});

test("a newer catalog page overrides an indexed agent's parent until that row leaves the page", async t => {
  const roots = Array.from({length: 25}, (_, i) => projectRow(i + 1, 100 - i));
  const child = (n, parent) => projectRow(n, 1, {
    parentThreadId: parent.id, source: {subAgent: {thread_spawn: {parent_thread_id: parent.id}}},
  });
  const branch = child(40, roots[0]), leaf = child(41, branch);
  const moved = child(40, projectRow(42));
  let extra = [], scans = 0;
  const {client} = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, {userAgent: "codex/0.181.0"});
    else if (q.method === "thread/list" && q.params.sourceKinds.includes("subAgentThreadSpawn")) {
      scans++;
      peer.respond(q, page([branch, leaf]));
    } else if (q.method === "thread/list" && !q.params.sectionId && q.params.sortKey === "recency_at")
      peer.respond(q, page([...roots, ...extra].slice(0, q.params.limit)));
    else return;
    return true;
  }, {visiblePreviewIds: new Set()});
  await until(() => client.catalogSessionById(leaf.id));
  extra = [moved];
  await client.refresh(true);
  assert.equal(client.catalogSessionById(branch.id), null);
  assert.equal(client.catalogSessionById(leaf.id), null);
  extra = [];
  await client.refresh(true);
  assert.equal(client.catalogSessionById(branch.id).parentThreadId, roots[0].id);
  assert.equal(client.catalogSessionById(leaf.id).parentThreadId, branch.id);
  assert.equal(scans, 1);
});

test("a daemon that accepts only a single ancestor falls back once per connection", async t => {
  const root = projectRow(1), old = projectRow(2, 1, {
    parentThreadId: root.id, source: { subAgent: { thread_spawn: { parent_thread_id: root.id } } },
  });
  const readings = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {userAgent:"codex/0.181.0"});
    else if (q.method === "thread/list" && q.params.sourceKinds.includes("subAgentThreadSpawn")) {
      readings.push(q.params.ancestorThreadId);
      if (q.params.ancestorThreadId) p.receive({
        id:q.id, error:{code:-32600, message:"Invalid request: invalid type: sequence, expected a string"},
      });
      else p.respond(q, page([old]));
    } else if (q.method === "thread/list" && q.params.sortKey === "recency_at" && !q.params.sectionId)
      p.respond(q, page([root]));
    else return;
    return true;
  }, {visiblePreviewIds: new Set()});
  await until(() => client.catalogSessionById(old.id));
  await client.refresh();
  await until(() => readings.length === 3);
  assert.deepEqual(readings, [[root.id], undefined, undefined]);
  peer.notify("thread/unarchived", {threadId: projectRow(3).id});
  await setImmediate();
  assert.equal(readings.length, 3);
  peer.notify("thread/archived", {threadId: old.id});
  peer.notify("thread/unarchived", {threadId: old.id});
  await until(() => client.catalogSessionById(old.id));
  assert.deepEqual(readings, [[root.id], undefined, undefined, undefined]);
});

test("a recent catalog pages interactive, exec and agent sessions together", async (t) => {
  const sources = ["cli", "exec", {subAgent: "review"}, {custom: "atlas"}, "appServer"];
  const rows = Array.from({length: 55}, (_, i) => projectRow(i + 1, 300 - i, {source: sources[i % sources.length]}));
  const requests = [];
  const {client} = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, {userAgent: "codex/0.181.0-alpha.1"});
    else if (q.method === "thread/list" && q.params.sortKey === "recency_at" && !q.params.sectionId) {
      requests.push(q.params);
      const {limit, cursor} = q.params;
      assert.equal(cursor, null);
      peer.respond(q, page(rows.slice(0, limit), limit < rows.length ? "more" : null));
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.deepEqual(client.state.threads.map(r => r.id), rows.slice(0, 25).map(r => r.id));
  assert.equal(client.state.hasMoreThreads, true);
  await client.loadMoreThreads();
  assert.deepEqual(client.state.threads.map(r => r.id), rows.slice(0, 50).map(r => r.id));
  assert.deepEqual(requests.map(p => p.limit), [26, 51]);
  for (const params of requests) {
    assert.deepEqual(params.sourceKinds, ["interactive", "exec", "appServer", "subAgent"]);
    assert.equal(params.currentAccountOnly, true);
  }
});

test("a cutoff within one second finishes the same source query before breaking ties", async (t) => {
  const rows = Array.from({length: 129}, (_, i) => projectRow(i + 1, i < 23 ? 100 - i : i < 127 ? 2 : 1,
    {source: i === 0 ? {custom: "atlas"} : i < 25 ? "cli" : "exec"}));
  const pages = [];
  const {client} = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, {userAgent: "codex/0.181.0"});
    else if (q.method === "thread/list" && q.params.sortKey === "recency_at" && !q.params.sectionId) {
      const {sourceKinds, cursor, limit} = q.params;
      assert.deepEqual(sourceKinds, ["interactive", "exec", "appServer", "subAgent"]);
      pages.push([cursor, limit]);
      const offset = Number(cursor);
      peer.respond(q, page(rows.slice(offset, offset + limit), offset + limit < rows.length ? String(offset + limit) : null));
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.deepEqual(pages, [[null, 26], ["26", 25], ["51", 100]]);
  assert.deepEqual(client.state.threads.map(r => r.id), [...rows.slice(0, 23), rows[126], rows[125]].map(r => r.id));
});

test("a loaded session outside the combined page keeps catalog membership and side links", async (t) => {
  const rows = Array.from({length: 26}, (_, i) => projectRow(i + 1, 100 - i));
  const loaded = projectRow(27, 1, {source: "exec"});
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {userAgent: "codex/0.181.0"});
    else if (q.method === "thread/loaded/list") p.respond(q, page([loaded.id]));
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      assert.deepEqual(q.params.includedThreadIds, [loaded.id]);
      p.respond(q, {...page([loaded]), readStates: {}});
    } else if (q.method === "thread/list" && q.params.sortKey === "recency_at" && !q.params.sectionId)
      p.respond(q, page(rows, "older"));
    else if (q.method === "web/sideConversation/recent") p.respond(q, {chats: []});
    else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.equal(client.catalogSessionById(loaded.id)?.id, loaded.id);
  assert(peer.messages.some(q => q.method === "web/sideConversation/recent" && q.params.threadIds.includes(loaded.id)));
  assert(!peer.messages.some(q => q.method === "thread/read" && q.params.threadId === loaded.id));
});

test("a daemon rejecting the interactive group uses split catalog pages for the connection", async (t) => {
  const kinds = [], entry = projectRow(1);
  const {client} = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, {userAgent: "codex/0.181.0"});
    else if (q.method === "thread/list" && q.params.sortKey === "recency_at" && !q.params.sectionId) {
      const group = q.params.sourceKinds;
      kinds.push(group);
      if (group.includes("interactive")) peer.receive({id: q.id, error: {code: -32600, message: "unknown variant `interactive`, expected `cli`"}});
      else peer.respond(q, page(group.length ? [] : [entry]));
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  await client.refresh();
  assert.deepEqual(client.state.threads.map(r => r.id), [entry.id]);
  assert.equal(kinds.filter(group => group.includes("interactive")).length, 1);
  assert.equal(kinds.length, 5);
});

test("combined creation pages use exact timestamps and legacy pages retain their source order", async (t) => {
  const a = projectRow(1, 2, {createdAt: 7});
  const b = projectRow(2, 1, {source: "exec", createdAt: 7});
  let exact = true;
  const groups = [];
  const {client} = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, {userAgent: "codex/0.181.0"});
    else if (q.method === "thread/list" && q.params.sortKey === "created_at") {
      const group = q.params.sourceKinds;
      groups.push(group);
      const data = group.includes("interactive") ? [b, a] : group.length ? [b] : [a];
      peer.respond(q, {...page(data), ...(exact && {creationTimesMs: {[a.id]: 7400, [b.id]: 7100}})});
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter(null, null, "", "asc");
  await client.refresh();
  assert.deepEqual(client.state.threads.map(row => row.id), [b.id, a.id]);
  assert.equal(groups.length, 1);
  exact = false;
  await client.refresh();
  assert.deepEqual(client.state.threads.map(row => row.id), [a.id, b.id]);
  assert.deepEqual(groups.slice(1), [["interactive", "exec", "appServer", "subAgent"]]);
});

test("a reconnect only requests startup pages that match the current catalog", async t => {
  for (const [view, reconnectRoute] of [["empty", "catalog-prefix"], ["populated", "catalog"], ["creation"], ["expanded"]]) {
    const routes = [], peers = [];
    const client = createAgentClient({
      handshake, pinnedSectionId: "pins", onChange() {},
      connect(route) {
        routes.push(route);
        const peer = new Peer((p, q) => {
          if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.181.0" });
          else if (view === "populated" && q.method === "thread/list" && !q.params.sectionId) p.respond(q, page([projectRow(1)]));
          else return;
          return true;
        });
        peers.push(peer);
        queueMicrotask(() => peer.open());
        return peer;
      },
    });
    t.after(() => client.close());
    client.start();
    await until(() => client.state.catalogStatus === "ready");
    if (view === "creation") client.setCatalogFilter(null, null, "", "asc");
    if (view === "expanded") await client.loadMoreThreads();
    peers[0].close();
    client.retryConnection();
    await until(() => client.state.catalogStatus === "ready");
    assert.deepEqual(routes, ["catalog-prefix", reconnectRoute]);
    const firstInit = peers[0].messages.find(q => q.method === "initialize").params;
    assert.equal(firstInit.webCatalogPagePrefix, true);
    assert.equal(firstInit.webBoundedCatalogPages, undefined);
    const calls = peers[1].messages;
    const { webCatalogPages, webCatalogPagePrefix } = calls.find(q => q.method === "initialize").params;
    assert.equal(webCatalogPages, reconnectRoute ? true : undefined);
    assert.equal(webCatalogPagePrefix, reconnectRoute === "catalog-prefix" ? true : undefined);
    const firstPages = calls.filter(q => q.method === "thread/list" && q.params.cursor === null && q.params.sourceKinds.includes("interactive"));
    assert(firstPages.some(q => q.params.sectionId === "pins"));
    assert(firstPages.some(q => !q.params.sectionId && q.params.limit === (view === "expanded" ? 51 : 26) &&
      q.params.sortKey === (view === "creation" ? "created_at" : "recency_at")));
    client.close();
  }
});

test("network recovery starts one attempt and retains the timer if that attempt fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const peers = [];
  let fail = false, attempts = 0;
  const client = createAgentClient({
    handshake,
    connect() {
      attempts++;
      if (fail) throw new Error("Connection unavailable");
      const peer = new Peer(() => {});
      peers.push(peer);
      return peer;
    },
    onChange() {},
  });
  t.after(() => client.close());
  client.retryConnection();
  assert.equal(attempts, 0);
  client.start();
  client.retryConnection();
  assert.equal(attempts, 1);
  peers[0].open();
  await until(() => client.state.connection === "connected");
  client.retryConnection();
  assert.equal(attempts, 1);
  peers[0].close();
  t.mock.timers.tick(249);
  assert.equal(attempts, 1);
  fail = true;
  client.retryConnection();
  assert.equal(attempts, 2);
  assert.equal(client.state.connection, "disconnected");
  fail = false;
  t.mock.timers.tick(499);
  assert.equal(attempts, 2);
  t.mock.timers.tick(1);
  assert.equal(attempts, 3);
  client.retryConnection();
  client.retryConnection();
  assert.equal(attempts, 3);
  peers[1].open();
  await until(() => client.state.connection === "connected");
  peers[1].close();
  client.retryConnection();
  client.retryConnection();
  peers[2].open();
  await until(() => client.state.connection === "connected");
  t.mock.timers.tick(2_000);
  assert.equal(attempts, 4);
  client.close();
  client.retryConnection();
  t.mock.timers.tick(2_000);
  assert.equal(attempts, 4);
});

test("a saved tab checks its work again before closing for a managed update", async (t) => {
  let allow = true, delayed;
  const id = "saved";
  const { peer, client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, { thread: row(id, 1, { ephemeral: false }), initialTurnsPage: page([turn("done")]) });
    } else if (q.method === "web/tmux/list") {
      delayed = q;
    } else if (q.id !== undefined && !["initialize", "web/preferences/get", "thread/read"].includes(q.method)) {
      p.respond(q, page());
    } else return false;
    return true;
  }, { singleThreadId: id, restartUiBlocker: () => allow ? "" : "dialog" });
  await until(() => client.state.turns.length && !client.state.loadingThread);
  const check = (round) => {
    peer.notify("web/restart/check", { round });
    return peer.messages.at(-1).params.ready;
  };
  const close = (round) => peer.notify("web/restart/close", { round });
  assert.equal(check(1), true);
  allow = false;
  close(1);
  assert.equal(peer.readyState, 1);
  assert.equal(check(2), false);
  allow = true;
  close(2);
  assert.equal(peer.readyState, 1);
  assert.equal(check(3), true);
  const read = client.listTmuxSessions();
  await until(() => delayed);
  close(3);
  assert.equal(peer.readyState, 1);
  peer.respond(delayed, { sessions: [] });
  await read;
  peer.notify("turn/started", { threadId: id, turn: turn("running", [], "inProgress") });
  assert.equal(check(4), false);
  peer.notify("turn/completed", { threadId: id, turn: turn("running") });
  peer.receive({ id: 9, method: "item/fileChange/requestApproval", params: { threadId: id } });
  assert.equal(check(5), false);
  peer.notify("serverRequest/resolved", { threadId: id, requestId: 9 });
  assert.equal(check(6), true);
  close(3);
  assert.equal(peer.readyState, 1);
  close(6);
  assert.equal(peer.readyState, 3);
});

test("an idle tab retries its latest managed update when the local blocker clears", async (t) => {
  let blocker = "dialog";
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.id === undefined || ["initialize", "web/preferences/get"].includes(q.method)) return;
    p.respond(q, page());
    return true;
  }, { restartUiBlocker: () => blocker });
  await until(() => client.state.catalogStatus === "ready");
  const check = (round) => peer.notify("web/restart/check", { round });
  const close = (round) => peer.notify("web/restart/close", { round });
  const retries = () => peer.messages.filter(m => m.method === "web/restart/retry").map(m => m.params.round);
  check(1);
  assert.equal(client.state.restartWaiting, "dialog");
  assert.equal(peer.messages.at(-1).params.ready, false);
  check(2);
  close(1);
  blocker = "answer";
  client.recheckRestart();
  assert.equal(client.state.restartWaiting, "answer");
  assert.deepEqual(retries(), []);
  blocker = "";
  client.recheckRestart();
  client.recheckRestart();
  assert.deepEqual(retries(), [2]);
  check(3);
  assert.equal(peer.messages.at(-1).params.ready, true);
  blocker = "dialog";
  close(3);
  assert.equal(peer.readyState, 1);
  assert.equal(client.state.restartWaiting, "dialog");
  blocker = "";
  client.recheckRestart();
  assert.deepEqual(retries(), [2, 3]);
  close(3);
  assert.equal(peer.readyState, 1);
  check(4);
  close(4);
  assert.equal(peer.readyState, 3);
});

test("a catalog tab can yield during a refresh without a selected thread", async (t) => {
  let hold = false, held = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.id === undefined || q.method === "initialize" || q.method === "web/preferences/get") return;
    if (hold && ["thread/list","thread/loaded/list"].includes(q.method)) { held++; return true; }
    p.respond(q, page());
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  hold = true;
  const refresh = client.refresh();
  await until(() => held);
  peer.notify("web/restart/waiting", { reason: "opening" });
  assert.equal(client.state.restartWaiting, "opening");
  peer.notify("web/restart/check", { round: 1 });
  assert.deepEqual(peer.messages.at(-1), { method: "web/restart/vote", params: { round: 1, ready: true } });
  peer.notify("web/restart/close", { round: 1 });
  assert.equal(peer.readyState, 3);
  await refresh;
});

test("a web restart prepares the selected saved side and reopens it with a contended parent", async t => {
  const parent = "00000000-0000-4000-8000-000000000101", child = "00000000-0000-4000-8000-000000000102";
  let parentBusy = false, eligible = true, prepare;
  const {client,peer} = await fixture(t, (p,q) => {
    const id = q.params?.threadId;
    if (q.method === "initialize")
      p.respond(q, {userAgent:"codex/0.181.0", webSideLinkOpen:true});
    else if (q.method === "web/catalog/linkedSide")
      p.respond(q, {side:eligible ? {id:child, attachedToThreadId:parent} : null});
    else if (q.method === "thread/resume" && id === parent && parentBusy)
      p.receive({id:q.id, error:{code:-32000,message:`thread ${parent} already has an active writer`}});
    else if (q.method === "thread/read" || q.method === "thread/resume")
      p.respond(q, {
        thread:row(id, 1, {path:`/fixture/${id}.jsonl`,ephemeral:false,canAcceptDirectInput:true,
          ...(id === child && {attachedToThreadId:parent, threadSource:"tui_side_chat",status:{type:"active",activeFlags:[]}})}),
        initialTurnsPage:page(id === child ? [turn("side turn", [], "inProgress")] : []),
      });
    else if (q.method === "web/restart/prepare") prepare = q;
    else if (q.id !== undefined) p.respond(q,page());
    else return false;
    return true;
  },{singleThreadId:parent});
  await until(() => client.state.thread?.id === parent && !client.state.loadingThread);
  await client.openThread(parent,child);
  const check = round => peer.notify("web/restart/check",{round,canPrepareReconnect:true});
  check(1);
  await until(() => prepare);
  assert.deepEqual(prepare.params,{threadId:child,round:1});
  peer.respond(prepare,{ready:true});
  await until(() => peer.messages.some(m => m.method==="web/restart/vote" && m.params.round===1 && m.params.ready));
  peer.receive({id:19,method:"item/commandExecution/requestApproval",params:{threadId:child,turnId:"side turn",itemId:"cmd"}});
  peer.notify("web/restart/close",{round:1});
  assert.equal(peer.readyState,1);
  assert.equal(client.state.restartWaiting,"request");
  await client.openThread(parent);
  parentBusy = true;
  await client.openThread(parent,child);
  assert.equal(client.state.thread.id,child);
  assert.equal(client.state.mainThread.canAcceptDirectInput,false);
  assert.equal(client.state.thread.canAcceptDirectInput,true);
  const previousResumes = peer.messages.filter(q => q.method === "thread/resume" && q.params.threadId === child).length;
  eligible = false;
  await assert.rejects(client.openThread(parent,child),/active writer/);
  assert.equal(peer.messages.filter(q => q.method === "thread/resume" && q.params.threadId === child).length, previousResumes);
});

test("a managed update keeps the approval recipient until the running turn settles", async (t) => {
  const id = "saved", running = "observed", active = { type: "active", activeFlags: [] };
  const { peer, client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.respond(q, {
      thread: row(id, 1, { ephemeral: false, status: active }),
      initialTurnsPage: page([turn(running, [], "inProgress")]),
    });
    else if (q.id !== undefined && !["initialize", "web/preferences/get", "thread/read"].includes(q.method)) p.respond(q, page());
    else return false;
    return true;
  }, { singleThreadId: id });
  await until(() => client.state.activeTurnId === running && !client.state.loadingThread);
  const check = (round) => {
    peer.notify("web/restart/check", { round });
    return peer.messages.at(-1).params.ready;
  };
  const close = (round) => peer.notify("web/restart/close", { round });
  assert.equal(check(1), false);
  close(1);
  assert.equal(peer.readyState, 1);
  assert.equal(client.state.restartWaiting, "turn");
  peer.receive({ id: 19, method: "item/commandExecution/requestApproval",
    params: { threadId: id, turnId: running, itemId: "cmd", kind: "humanCommand", command: "echo tide" } });
  assert.equal(client.state.requests[0].id, 19);
  await client.answer(19, { decision: "decline" });
  assert.deepEqual(peer.messages.filter(m => m.id === 19), [{ id: 19, result: { decision: "decline" } }]);
  peer.notify("serverRequest/resolved", { threadId: id, requestId: 19 });
  peer.notify("turn/completed", { threadId: id, turn: turn(running) });
  assert(!peer.messages.some(m => m.method === "web/restart/retry"));
  peer.notify("thread/status/changed", { threadId: id, status: { type: "idle" } });
  await until(() => peer.messages.some(m => m.method === "web/restart/retry"));
  assert.deepEqual(peer.messages.filter(m => m.method === "web/restart/retry"), [
    { method: "web/restart/retry", params: { round: 1 } },
  ]);
  close(1);
  assert.equal(peer.readyState, 1);
  assert.equal(check(2), true);
  close(2);
  assert.equal(peer.readyState, 3);
  assert.equal(client.state.restartWaiting, "");
});

test("a saved active tab requires a scoped native reconnect before voting ready", async t => {
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  let uiBlocker = "dialog";
  const id = "saved", running = "live";
  let prepare;
  const {peer, peers, client} = await fixture(t, (p,q) => {
    if (q.method === "thread/resume") p.respond(q, {
      thread: row(id, 1, {ephemeral:false, status:{type:"active",activeFlags:[]}}),
      initialTurnsPage:page([turn(running, [], "inProgress")]),
    });
    else if (q.method === "web/restart/prepare") prepare = q;
    else if (q.id !== undefined && !["initialize","thread/read","web/preferences/get"].includes(q.method)) p.respond(q,page());
    else return false;
    return true;
  }, {singleThreadId:id,restartUiBlocker:()=>uiBlocker});
  await until(() => client.state.activeTurnId === running && !client.state.loadingThread);
  const vote = round => peer.messages.find(m => m.method === "web/restart/vote" && m.params.round === round);
  const check = async round => {
    prepare = undefined;
    peer.notify("web/restart/check", {round,canPrepareReconnect:true});
    await until(() => prepare);
    assert.deepEqual(prepare.params,{threadId:id,round});
  };
  peer.notify("web/restart/check",{round:0,canPrepareReconnect:true});
  assert.equal(vote(0).params.reason,"dialog");
  uiBlocker = "";
  client.recheckRestart();
  assert.deepEqual(peer.messages.at(-1),{method:"web/restart/retry",params:{round:0}});
  await check(1);
  peer.respond(prepare, {ready:false});
  await until(() => vote(1));
  assert.equal(vote(1).params.reason,"turn");
  client.recheckRestart();
  assert(!peer.messages.some(m=>m.method==="web/restart/retry" && m.params.round===1));
  await check(2);
  peer.respond(prepare, {ready:true});
  await until(() => vote(2));
  assert.equal(vote(2).params.ready,true);
  peer.receive({id:19,method:"item/commandExecution/requestApproval",params:{threadId:id,turnId:running,itemId:"cmd"}});
  peer.notify("web/restart/close",{round:2});
  assert.equal(peer.readyState,1);
  assert.equal(client.state.restartWaiting,"request");
  peer.notify("serverRequest/resolved",{threadId:id,requestId:19});
  await check(3);
  peer.respond(prepare,{ready:true});
  await until(() => vote(3));
  peer.notify("web/restart/close",{round:3});
  assert.equal(peer.readyState,3);
  t.mock.timers.tick(249);
  assert.equal(peers.length,1);
  t.mock.timers.tick(1);
  assert.equal(peers.length,2);
  peers[1].close();
  t.mock.timers.tick(499);
  assert.equal(peers.length,2);
  t.mock.timers.tick(1);
  assert.equal(peers.length,3);
  await until(()=>client.state.connection==="connected");
  peers[2].close();
  t.mock.timers.tick(249);
  assert.equal(peers.length,3);
  t.mock.timers.tick(1);
  assert.equal(peers.length,4);
});

function projectFixture(t, version, respond) {
  return fixture(t, (peer, q) => {
    if (q.method === "initialize")
      peer.respond(q, { userAgent: `codex/${version}` });
    else if (q.method === "thread/list" && q.params.projectId) respond(peer, q);
    else return false;
    return true;
  });
}

test("directory continuation stays scoped to an attached idle primary visit", async (t) => {
  const source = "00000000-0000-4000-8000-000000000721";
  const other = "00000000-0000-4000-8000-000000000722";
  const turnId = "active-turn";
  let fields = {};
  let turns = [];
  let delayed;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {
        thread: row(q.params.threadId, 1, {
          cwd: "/project",
          source: "cli",
          canAcceptDirectInput: true,
          ...fields,
        }),
        initialTurnsPage: page(turns),
      });
    } else if (q.method === "web/sessionDirectory/preview") {
      delayed = q;
    } else return false;
    return true;
  });
  await client.openThread(source);
  const view = client.directoryScope(source);
  assert.ok(view.current() && client.canContinueDirectory(source));
  const first = view.prepare("../elsewhere");
  await until(() => delayed);
  assert.deepEqual(delayed.params, { threadId: source, directory: "../elsewhere" });
  await client.openThread(other);
  peer.respond(delayed, {});
  await assert.rejects(first, /source session changed/i);
  await assert.rejects(view.confirm("stale", true), /source session/i);
  assert.equal(client.state.selectedId, other);
  for (const incompatible of [
    { canAcceptDirectInput: false },
    { attachedToThreadId: other },
    { ephemeral: true },
    { source: { subAgent: { thread_spawn: { parent_thread_id: other } } } },
    { status: { type: "active", activeFlags: ["waitingOnApproval"] } },
    { status: { type: "active", activeFlags: ["waitingOnUserInput"] } },
  ]) {
    await client.openThread(null);
    fields = incompatible;
    if (fields.attachedToThreadId)
      await assert.rejects(client.openThread(source), /side conversation/i);
    else await client.openThread(source);
    assert.equal(client.canContinueDirectory(source), false);
  }
  fields = {};
  turns = [turn(turnId, [], "inProgress")];
  await client.openThread(null);
  await client.openThread(source);
  assert.equal(client.canContinueDirectory(source), false);
  assert.equal(view.current(), false);
  assert(!peer.messages.some((q) => q.method === "web/sessionDirectory/confirm"));
});

test("an older host reports an unavailable directory action before any change", async (t) => {
  const id = "00000000-0000-4000-8000-000000000723";
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {
        thread: row(id, 1, { cwd: "/project", canAcceptDirectInput: true }),
        initialTurnsPage: page(),
      });
    } else if (q.method === "web/sessionDirectory/preview") {
      p.receive({ id: q.id, error: { code: -32601, message: "Method not found" } });
    } else return false;
    return true;
  });
  await client.openThread(id);
  await assert.rejects(client.directoryScope(id).prepare("../other"), /not support/i);
  assert.equal(client.canContinueDirectory(id), false);
  assert.equal(client.directoryScope(id), null);
  assert.equal(client.state.selectedId, id);
  assert(!peer.messages.some((q) =>
    ["thread/start", "thread/fork", "web/sessionDirectory/confirm"].includes(q.method),
  ));
});

test("child agent pages belong to the readable parent and the account that requested them", async (t) => {
  const parent = projectRow(21),
    other = projectRow(22),
    child = projectRow(23, 1, {
      threadSource: "subagent",
      source: null,
      parentThreadId: parent.id,
    });
  const queries = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.parentThreadId)
      queries.push(q);
    else if (q.method === "thread/list")
      p.respond(
        q,
        page(
          q.params.sectionId || q.params.sourceKinds.length
            ? []
            : [parent, other],
        ),
      );
    else if (q.method === "thread/resume")
      p.respond(q, { thread: parent, initialTurnsPage: page() });
    else return false;
    return true;
  });
  await until(() => client.canFindChildAgents(parent.id));
  assert.equal(client.beginChildAgents(parent.id), null);
  await client.openThread(parent.id);
  const visit = client.beginChildAgents(parent.id),
    first = visit.read();
  peer.respond(queries[0], page([child], "cursor"));
  await first;
  assert.equal(visit.rows.get(child.id).id, child.id);
  const next = visit.read();
  peer.notify("thread/archived", { threadId: child.id });
  peer.respond(queries[1], page([child], "cursor"));
  await next;
  assert.equal(visit.rows.size, 0);
  assert.match(visit.error, /invalid child agent page/);
  const retry = visit.read();
  assert.equal(queries[2].params.cursor, "cursor");
  peer.notify("account/updated", { authMode: "chatgpt" });
  peer.respond(queries[2], page([child]));
  await retry;
  assert.equal(visit.current(), false);
  assert.equal(visit.rows.size, 0);
  const old = await fixture(t, (p, q) => {
    if (q.method !== "initialize") return false;
    p.respond(q, { userAgent: "codex/0.167.0" });
    return true;
  });
  assert.equal(old.client.canFindChildAgents(parent.id), false);
});

test("project paging merges bounded source pages by native activity and retries the original cursor", async (t) => {
  const queries = [];
  let fail = true;
  const { client, peer } = await projectFixture(t, "0.174.0", (p, q) => {
    const a = q.params,
      named = a.sourceKinds.length > 0;
    queries.push(a);
    assert.deepEqual(
      a.sourceKinds,
      named ? ["exec", "appServer", "subAgent"] : [],
    );
    assert.equal(a.currentAccountOnly, true);
    assert.equal(a.archived, false);
    assert.equal(a.useStateDbOnly, true);
    assert.equal(a.sortKey, "recency_at");
    assert.equal(a.sortDirection, "desc");
    assert.equal(a.limit, 25);
    if (a.cursor === "next" && fail)
      p.receive({
        id: q.id,
        error: { code: -32000, message: "temporarily unavailable" },
      });
    else if (named)
      p.respond(
        q,
        page([
          projectRow(2, 45, { source: { subAgent: { review: {} } } }),
          projectRow(4, 10, { source: "exec" }),
        ]),
      );
    else if (!a.cursor)
      p.respond(
        q,
        page(
          [
            projectRow(1, 90, {
              source: { custom: "atlas" },
              cwd: "/elsewhere",
            }),
            projectRow(3, 40),
          ],
          "next",
        ),
      );
    else
      p.respond(
        q,
        page([
          projectRow(5, 20),
          projectRow(6, 14, { ephemeral: true }),
          projectRow(7, 13, { attachedToThreadId: "main" }),
          projectRow(8, 12, { archived: true }),
        ]),
      );
  });
  const first = await client.listProjectSessions("p");
  assert.deepEqual(
    first.data.map((r) => r.id),
    [1, 2, 3].map((n) => projectRow(n).id),
  );
  assert(first.nextCursor);
  assert.equal(queries.length, 2);
  for (const args of [
    ["different", "", first.nextCursor],
    ["p", "different", first.nextCursor],
    ["p", "", "next"],
  ])
    await assert.rejects(client.listProjectSessions(...args), /Refresh/);
  assert.equal(queries.length, 2);
  await assert.rejects(
    client.listProjectSessions("p", "", first.nextCursor),
    /temporarily unavailable/,
  );
  fail = false;
  const [second, same] = await Promise.all([
    client.listProjectSessions("p", "", first.nextCursor),
    client.listProjectSessions("p", "", first.nextCursor),
  ]);
  assert.deepEqual(second, same);
  assert.equal(queries.length, 4);
  assert.deepEqual(
    queries.slice(-2).map((q) => q.cursor),
    ["next", "next"],
  );
  assert.deepEqual(
    second.data.map((r) => r.id),
    [5, 4].map((n) => projectRow(n).id),
  );
  assert.equal(second.nextCursor, null);
  assert.equal(
    peer.messages.some((q) => q.method === "thread/search"),
    false,
  );
});

test("project browsing verifies title and project predicates, validates native rows, and rejects repeated cursors", async (t) => {
  let scenario = "indexed",
    controls = 0;
  const { client } = await projectFixture(t, "0.174.0", (p, q) => {
    const a = q.params;
    if (scenario === "unsupported")
      return p.receive({
        id: q.id,
        error: { code: -32601, message: "projects is not supported yet" },
      });
    if (a.sourceKinds.length) return p.respond(q, page());
    if (scenario === "foreign")
      return p.respond(q, page([projectRow(1, 1, { projectId: "other" })]));
    if (scenario === "invalid")
      return p.respond(q, page([projectRow(1, 1, { id: "not-a-session" })]));
    if (scenario === "repeat")
      return p.respond(q, page([projectRow(1)], "cycle"));
    if (a.searchTerm === "ink")
      return p.respond(
        q,
        page([
          projectRow(1, 3, { name: "Displayed notebook", preview: "A page" }),
        ]),
      );
    assert(a.searchTerm);
    controls++;
    p.respond(q, page(scenario === "ignored" ? [projectRow(1)] : []));
  });
  const listed = await client.listProjectSessions("p", "ink");
  assert.equal(listed.data.length, 1);
  assert.equal(controls, 1);
  for (scenario of ["ignored", "foreign", "unsupported"])
    await assert.rejects(client.listProjectSessions("p", "ink"), {
      code: "PROJECT_SCOPE_UNSUPPORTED",
    });
  scenario = "invalid";
  await assert.rejects(
    client.listProjectSessions("p"),
    /invalid project session/,
  );
  scenario = "repeat";
  const { nextCursor } = await client.listProjectSessions("p");
  await assert.rejects(
    client.listProjectSessions("p", "", nextCursor),
    /repeated project session cursor/,
  );
});

test("project results and clicks expire on membership or owner changes but survive ordinary status updates", async (t) => {
  let pending,
    hold = false;
  const picked = projectRow(1);
  const { client, peer } = await projectFixture(t, "0.174.0", (p, q) => {
    if (q.params.sourceKinds.length) return p.respond(q, page());
    if (hold) {
      pending = q;
      return;
    }
    p.respond(q, page([picked], q.params.includedThreadIds ? null : "more"));
  });
  const first = await client.listProjectSessions("p");
  const rev = client.state.projectListRevision;
  peer.notify("thread/status/changed", {
    threadId: picked.id,
    status: { type: "idle" },
  });
  assert.equal(client.state.projectListRevision, rev);
  assert.equal((await client.findProjectSession("p", picked.id)).id, picked.id);
  assert.deepEqual(
    peer.messages
      .filter((q) => q.params?.includedThreadIds && q.params?.projectId)
      .at(-1).params.includedThreadIds,
    [picked.id],
  );
  picked.projectId = "elsewhere";
  assert.equal(await client.findProjectSession("p", picked.id), null);
  picked.projectId = "p";
  hold = true;
  pending = null;
  const click = client.findProjectSession("p", picked.id);
  await until(() => pending);
  peer.notify("thread/project/updated", {
    threadId: picked.id,
    projectId: "other",
  });
  assert.equal(client.state.projectListRevision, rev + 1);
  peer.respond(pending, page([picked]));
  await assert.rejects(click, /changed/);
  assert.equal(await client.findProjectSession("p", picked.id), null);
  await assert.rejects(
    client.listProjectSessions("p", "", first.nextCursor),
    /Refresh/,
  );
  hold = false;
  const next = await client.listProjectSessions("p");
  hold = true;
  pending = null;
  const inflight = client.listProjectSessions("p", "", next.nextCursor);
  await until(() => pending);
  peer.notify("account/updated", {});
  peer.respond(pending, page([picked]));
  await assert.rejects(inflight, /changed/);
  hold = false;
  const reopened = await client.listProjectSessions("p");
  hold = true;
  pending = null;
  const closing = client.listProjectSessions("p", "", reopened.nextCursor);
  await until(() => pending);
  client.closeProjectSessions();
  peer.respond(pending, page([picked]));
  await assert.rejects(closing, /changed/);
  assert.equal(await client.findProjectSession("p", picked.id), null);
  const idleRevision = client.state.projectListRevision;
  peer.notify("thread/project/updated", {
    threadId: picked.id,
    projectId: "p",
  });
  peer.notify("project/changed", { projectId: "p", changeType: "updated" });
  assert.equal(client.state.projectListRevision, idleRevision);
  hold = false;
  await client.listProjectSessions("p", "Note");
  for (const [method, params] of [
    ["project/changed", { projectId: "unrelated" }],
    [
      "thread/name/updated",
      { threadId: projectRow(901).id, threadName: "Different" },
    ],
  ])
    peer.notify(method, params);
  assert.equal(client.state.projectListRevision, idleRevision);
  for (const [method, params] of [
    ["thread/name/updated", { threadId: picked.id, threadName: "Different" }],
    [
      "thread/name/updated",
      { threadId: projectRow(902).id, threadName: "New Note" },
    ],
    ["thread/archived", { threadId: projectRow(903).id }],
    ["thread/deleted", { threadId: projectRow(903).id }],
    ["thread/unarchived", { threadId: projectRow(903).id }],
    ["project/changed", { projectId: "p", changeType: "updated" }],
  ]) {
    const revision = client.state.projectListRevision;
    peer.notify(method, params);
    assert.equal(client.state.projectListRevision, revision + 1, method);
  }
});

test("older project readers recheck only the offered source page and never open an unverified sibling", async (t) => {
  let moved = false;
  const reads = [];
  const { client } = await projectFixture(t, "0.170.0", (p, q) => {
    const a = q.params;
    reads.push(a);
    if (a.sourceKinds.length) return p.respond(q, page());
    if (a.cursor === null)
      return p.respond(q, page([projectRow(1)], "distant"));
    return p.respond(q, page([projectRow(moved ? 3 : 2)]));
  });
  const first = await client.listProjectSessions("p");
  await client.listProjectSessions("p", "", first.nextCursor);
  const id = projectRow(2).id;
  assert.equal((await client.findProjectSession("p", id)).id, id);
  assert.equal(reads.at(-1).cursor, "distant");
  assert.equal(reads.at(-1).includedThreadIds, undefined);
  moved = true;
  assert.equal(await client.findProjectSession("p", id), null);
  assert.equal(reads.at(-1).cursor, "distant");
  const count = reads.length;
  assert.equal(await client.findProjectSession("p", id, () => false), null);
  assert.equal(await client.findProjectSession("other", id), null);
  assert.equal(reads.length, count);
});

test("checkpoint confirmations belong to one idle session visit and tail", async (t) => {
  let history = [turn("one", [user("start", "First"), user("steer", "Later")])];
  const reverts = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {
        thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
        initialTurnsPage: page(history.toReversed()),
      });
    } else if (q.method === "web/thread/revert") reverts.push(q);
    else return false;
    return true;
  });
  await client.openThread("a");
  assert.equal(checkpointPrompt(history[0]).id, "start");
  assert.equal(
    checkpointPrompt(turn("one", history[0].items, "inProgress")),
    undefined,
  );
  const previous = client.checkpointScope();
  await client.openThread("b");
  await client.openThread("a");
  await assert.rejects(previous.revert("one"), /Choose a checkpoint/);
  const stale = client.checkpointScope();
  const update = (method, value) =>
    peer.notify(method, { threadId: "a", turn: value });
  update("turn/started", turn("two", [], "inProgress"));
  assert.equal(client.checkpointScope(), null);
  const finished = turn("two", [user("second", "Next")], "failed");
  update("turn/completed", finished);
  await assert.rejects(stale.revert("one"), /Choose a checkpoint/);
  const scope = client.checkpointScope();
  await assert.rejects(scope.revert("steer"), /Choose a checkpoint/);
  assert.equal(reverts.length, 0);
  const submitted = scope.revert("one");
  await assert.rejects(scope.revert("one"), /Choose a checkpoint/);
  const [q] = reverts;
  assert.deepEqual(q.params, {
    threadId: "a",
    beforeTurnId: "one",
    expectedLatestTurnId: "two",
  });
  history = [];
  peer.notify("thread/reverted", { threadId: "a" });
  await until(() => !client.state.loadingThread && !client.state.turns.length);
  const resumes = peer.messages.filter(
    (q) => q.method === "thread/resume",
  ).length;
  peer.respond(q, { threadId: "a", beforeTurnId: "one" });
  assert.equal(await submitted, true);
  assert.equal(client.checkpointScope(), null);
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/resume").length,
    resumes,
  );
});

test("checkpoint impact counts only later turns from the same saved history", async (t) => {
  const id = "00000000-0000-4000-8000-000000001972";
  const recent = Array.from({ length: 8 }, (_, i) =>
    turn("recent-" + i, [], i % 2 ? "failed" : "completed"),
  );
  const selected = turn("selected", [user("prompt", "Earlier question")]);
  let mode, held;
  const { client, peer } = await fixture(t, (p, req) => {
    if (req.method === "thread/resume") {
      p.respond(req, {
        thread: row(id, 1, { canAcceptDirectInput: true }),
        initialTurnsPage: page(recent.toReversed(), "earlier"),
      });
      return true;
    }
    if (req.method !== "thread/turns/list") return false;
    const { cursor, itemsView } = req.params;
    if (itemsView === "full" && cursor === "focus") {
      p.respond(req, page([selected]));
    } else if (itemsView === "notLoaded") {
      if (!cursor) {
        const newest = recent.toReversed();
        if (mode === "changed tail") newest[0] = turn("other");
        p.respond(req, {
          ...page(newest, "earlier"),
          itemsRevision: "original",
        });
      } else {
        const middle =
          mode === "overlap"
            ? recent[0]
            : turn("interrupted", [], "interrupted");
        const finish = () =>
          p.respond(req, {
            ...page([middle, selected]),
            itemsRevision:
              mode === "changed revision" ? "replacement" : "original",
          });
        if (mode === "cancel") held = finish;
        else finish();
      }
    } else assert.fail("An impact lookup must use saved turn headers.");
    return true;
  });
  await client.openThread(id);
  assert(await client.locateTurn(id, selected.id, "focus"));
  const scope = client.checkpointScope();
  const current = client.state.historyTurn;
  const count = (signal = new AbortController().signal) =>
    scope.impact(current, signal);
  const reads = () =>
    peer.messages.filter((req) => req.method === "thread/turns/list").length;
  const start = reads();
  assert.deepEqual(
    await scope.impact(client.state.turns[0], new AbortController().signal),
    { later: 7, completed: 3 },
  );
  assert.equal(reads(), start);
  for (mode of ["changed tail", "changed revision", "overlap"]) {
    await assert.rejects(count(), /history changed/i);
  }
  mode = "cancel";
  const controller = new AbortController();
  const pending = count(controller.signal);
  await until(() => held);
  controller.abort();
  await assert.rejects(pending);
  held();
  mode = "valid";
  assert.deepEqual(await count(), { later: 9, completed: 4 });
  const beforeRepeat = reads();
  assert.deepEqual(await count(), { later: 9, completed: 4 });
  assert.equal(reads(), beforeRepeat);
  assert(
    !peer.messages.some((req) =>
      ["web/thread/revert", "thread/fork", "turn/start"].includes(req.method),
    ),
  );
});

test("an acknowledged checkpoint reloads history even without a notification", async (t) => {
  let history = [
    turn("kept", [user("p1", "A")]),
    turn("drop", [user("p2", "B")]),
  ];
  const writes = [],
    resumes = [];
  let hold = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      resumes.push(q);
      if (!hold)
        p.respond(q, {
          thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
          initialTurnsPage: page(history.toReversed()),
        });
    } else if (q.method === "web/thread/revert") writes.push(q);
    else return false;
    return true;
  });
  await client.openThread("a");
  const wrong = client.checkpointScope().revert("drop");
  peer.respond(writes[0], { threadId: "b", beforeTurnId: "drop" });
  await assert.rejects(wrong, /not confirmed/);
  const submitted = client.checkpointScope().revert("drop");
  history = history.slice(0, 1);
  hold = true;
  peer.respond(writes[1], { threadId: "a", beforeTurnId: "drop" });
  assert.equal(await submitted, true);
  await until(() => resumes.length === 2);
  assert.equal(client.state.turns[0].id, "kept");
  assert.equal(client.state.loadingThread, true);
  await assert.rejects(client.send("Wait"), /Wait for the session/);
  peer.notify("thread/reverted", { threadId: "a" });
  await setImmediate();
  assert.equal(resumes.length, 2);
  hold = false;
  peer.respond(resumes[1], {
    thread: row("a", 1, { canAcceptDirectInput: true }),
    initialTurnsPage: page(history.toReversed()),
  });
  await until(
    () => client.state.turns.length === 1 && !client.state.loadingThread,
  );
  assert.equal(client.state.turns[0].id, "kept");
  const pending = client.checkpointScope().revert("kept");
  peer.close();
  await assert.rejects(pending, /Check the session history after reconnecting/);
  assert.equal(writes.length, 3);
});

test("pre-tool checks retain reported owners and coalesce live and replayed events", async (t) => {
  const a = "session-a",
    b = "session-b";
  const { client, peer } = await fixture(t, (peer, req) => {
    if (req.method !== "thread/resume") return false;
    peer.respond(req, {
      thread: row(req.params.threadId),
      initialTurnsPage: page([
        turn("turn-a", [user("prompt", "Continue")], "inProgress"),
      ]),
    });
    return true;
  });
  await client.openThread(a);
  const send = (
    method,
    threadId,
    turnId,
    id,
    status,
    eventName = "preToolUse",
  ) =>
    peer.notify(method, {
      threadId,
      turnId,
      run: {
        id,
        status,
        eventName,
        entries: [{ kind: "feedback", text: "Checked the sample." }],
      },
    });
  const start = (thread, turn, id) =>
    send("hook/started", thread, turn, id, "running");
  const end = (thread, turn, id) =>
    send("hook/completed", thread, turn, id, "blocked");
  const rows = () =>
    client.state.hookRuns.map((r) => [r.threadId, r.turnId, r.id, r.status]);
  start(a, "turn-a", "shared");
  end(a, "turn-a", "shared");
  end(a, "turn-a", "shared");
  start(a, "turn-a", "shared");
  end(a, "turn-b", "shared");
  end(a, null, "session-run");
  start(a, null, "later-bound");
  end(a, "turn-a", "later-bound");
  end(a, null, "reverse");
  start(a, "turn-a", "reverse");
  end(b, "turn-a", "unselected");
  end(null, "turn-a", "no-thread");
  end(a, "turn-a", undefined);
  send("hook/completed", a, "turn-a", "other", "failed", "postToolUse");
  assert.deepEqual(rows(), [
    [a, "turn-a", "shared", "blocked"],
    [a, "turn-b", "shared", "blocked"],
    [a, null, "session-run", "blocked"],
    [a, "turn-a", "later-bound", "blocked"],
    [a, "turn-a", "reverse", "blocked"],
  ]);
  assert.equal(client.state.hookRuns[0].after, "prompt");
  assert.equal(client.state.hookRuns[2].after, null);
  peer.notify("turn/completed", { threadId: a, turn: turn("turn-a", []) });
  start(a, null, "interrupted-subscription");
  await client.openThread(b);
  end(b, "turn-a", "shared");
  await client.openThread(a);
  assert.equal(rows().length, 6);
  assert.deepEqual(rows().at(-1), [b, "turn-a", "shared", "blocked"]);
  assert.deepEqual(client.state.requests, []);
  peer.notify("account/updated", {});
  assert.deepEqual(rows(), []);
});

test("only outstanding saved searches are canceled on the original supported daemon", async (t) => {
  for (const version of ["0.170.0", "0.171.0", "0.174.0"]) {
    const searches = [],
      cancels = [];
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "initialize")
        p.respond(q, { userAgent: `codex/${version}` });
      else if (q.method === "thread/search") searches.push(q);
      else if (q.method === "thread/search/cancel") {
        cancels.push(q.params);
        p.respond(q, {});
      } else return false;
      return true;
    });
    client.cancelSavedSearches();
    const finished = client.searchSessions("complete");
    peer.respond(searches[0], page());
    await finished;
    const a = client.searchSessions("current"),
      b = client.searchArchivedMessages("archived");
    const rejected = Promise.all([
      assert.rejects(a, { name: "AbortError" }),
      assert.rejects(b, { name: "AbortError" }),
    ]);
    client.cancelSavedSearches();
    client.cancelSavedSearches();
    await rejected;
    const enabled = version !== "0.170.0";
    assert.deepEqual(
      cancels,
      enabled ? searches.slice(1).map((q) => ({ requestId: q.id })) : [],
    );
    const next = client.searchSessions("latest", "opaque-cursor");
    peer.respond(searches[1], page());
    peer.respond(searches[2], page());
    peer.respond(
      searches[3],
      page([{ thread: row("kept"), snippet: "latest" }]),
    );
    assert.equal((await next).data[0].id, "kept");
    const retired = client.searchSessions("account-bound");
    const account = assert.rejects(retired, { name: "AbortError" });
    peer.notify("account/updated", { reason: "workspaceRoutingReady" });
    assert.equal(cancels.length, enabled ? 2 : 0);
    peer.notify("account/updated", { authMode: "chatgpt" });
    await account;
    assert.equal(cancels.length, enabled ? 3 : 0);
    if (enabled)
      assert.deepEqual(cancels.at(-1), { requestId: searches.at(-1).id });
    const disconnected = client.searchSessions("disconnected");
    const closed = assert.rejects(disconnected);
    client.close();
    await closed;
    assert.equal(cancels.length, enabled ? 3 : 0);
  }
});

test("saved search passes the requested order with its opaque cursor and timestamps", async (t) => {
  const hits = [
    {
      thread: row("sample", 300, { createdAt: 100, recencyAt: 200 }),
      snippet: "indexed",
    },
  ];
  const calls = [];
  const { client } = await fixture(t, (peer, req) => {
    if (req.method !== "thread/search") return false;
    calls.push(req.params);
    peer.respond(req, page(hits));
    return true;
  });
  await client.searchSessions("sample");
  const result = await client.searchSessions(
    "sample",
    "created:2",
    "created_at",
  );
  assert.deepEqual(
    calls.map(({ sortKey, cursor }) => [sortKey, cursor]),
    [
      ["recency_at", undefined],
      ["created_at", "created:2"],
    ],
  );
  assert.deepEqual(result.data, [
    { ...hits[0].thread, searchSnippet: "indexed" },
  ]);
});

const messageDirectory = "/work/Field Notes";
const catalogSources = ["interactive", "exec", "appServer", "subAgent"];
const directoryHit = (n, fields = {}) => ({
  thread: projectRow(n, n, { cwd: messageDirectory, preview: "original preview", ...fields }),
  snippet: `matched passage … ${n}`,
});

test("directory message search returns exact saved hits in native order with their excerpts", async (t) => {
  const calls = [];
  const first = directoryHit(3, { source: { custom: "atlas" } });
  const second = directoryHit(2, { source: "exec" });
  const last = directoryHit(1, { source: { subAgent: { thread_spawn: {} } } });
  const { client } = await fixture(t, (peer, req) => {
    if (req.method !== "thread/search") return false;
    calls.push(req.params);
    const cursor = req.params.cursor;
    const rows = !cursor ? [] : cursor === "wait:/" ? [
      first, second, directoryHit(7, { cwd: messageDirectory + "/child" }),
      directoryHit(8, { archived: true }), directoryHit(9, { ephemeral: true }),
      directoryHit(10, { attachedToThreadId: "parent" }), directoryHit(11, { source: "unknown" }),
    ] : [second, last];
    peer.respond(req, { ...page(rows, !cursor ? "wait:/" : cursor === "wait:/" ? "+=more/" : null), cwdFilterApplied: true });
    return true;
  });
  const read = cursor => client.searchSessions("needle", cursor, "created_at", messageDirectory);
  const a = await read(null);
  assert.deepEqual(a.data, [first, second].map(({ thread, snippet }) => ({ ...thread, searchSnippet: snippet })));
  assert(a.nextCursor);
  await assert.rejects(client.searchSessions("needle", a.nextCursor, "created_at", messageDirectory + "/child"), /Refresh/);
  await assert.rejects(client.searchSessions("other", a.nextCursor, "created_at", messageDirectory), /Refresh/);
  await assert.rejects(client.searchSessions("needle", a.nextCursor, "recency_at", messageDirectory), /Refresh/);
  assert.deepEqual(await read(a.nextCursor), { data: [{ ...last.thread, searchSnippet: last.snippet }], nextCursor: null });
  assert.deepEqual(calls, [undefined, "wait:/", "+=more/"].map(cursor => ({
    searchTerm: "needle", ...(cursor && { cursor }), cwd: messageDirectory,
    currentAccountOnly: true, sourceKinds: catalogSources, sortKey: "created_at", limit: 25,
  })));
});

test("unconfirmed directory searches skip globally matched pages and retain native cursors", async (t) => {
  const calls = [];
  const { client } = await fixture(t, (peer, req) => {
    if (req.method !== "thread/search") return false;
    const { cursor } = req.params;
    calls.push(req.params);
    const unrelated = Array.from({ length: 25 }, (_, i) => directoryHit(i, { cwd: messageDirectory + (i % 2 ? "/child" : " 2") }));
    peer.respond(req, !cursor ? page(unrelated, "after/25") : cursor === "after/25"
      ? page([null, directoryHit(31), directoryHit(30, { cwd: "/other" })], "after/27")
      : page([directoryHit(29)]));
    return true;
  });
  const a = await client.searchSessions("all pages", null, "recency_at", messageDirectory);
  const b = await client.searchSessions("all pages", a.nextCursor, "recency_at", messageDirectory);
  assert.deepEqual([...a.data, ...b.data].map(r => [r.id, r.searchSnippet]),
    [31, 29].map(i => [projectRow(i).id, directoryHit(i).snippet]));
  assert.equal(b.nextCursor, null);
  assert.deepEqual(calls.map(p => [p.cwd, p.cursor, p.limit]), [
    [messageDirectory, undefined, 25], [undefined, "after/25", 25], [undefined, "after/27", 25],
  ]);
});

test("an empty acknowledged search distinguishes a literal catalog folder from a symlink", async (t) => {
  for (const spelling of ["same", "canonical", "missing", "canonical-hit"]) {
    await t.test(spelling, async t => {
      const calls = [];
      const target = directoryHit(42);
      const { client } = await fixture(t, (peer, req) => {
        const cwd = req.params?.cwd;
        if (req.method === "thread/search") {
          calls.push([req.method, cwd]);
          peer.respond(req, cwd ? {
            ...page(spelling === "canonical-hit" ? [directoryHit(88, { cwd: "/target" })] : []),
            cwdFilterApplied: true,
          } : page([directoryHit(1, { cwd: "/target" }), target]));
        } else if (req.method === "thread/list" && cwd) {
          calls.push([req.method, cwd]);
          assert.equal(req.params.limit, 1);
          assert.equal(req.params.currentAccountOnly, true);
          assert.equal(req.params.archived, false);
          assert.equal(req.params.useStateDbOnly, true);
          peer.respond(req, page(spelling === "missing" ? [] : [projectRow(3, 3, { cwd: spelling === "same" ? messageDirectory : "/target" })]));
        } else return false;
        return true;
      });
      const result = await client.searchSessions("needle", null, "recency_at", messageDirectory);
      assert.deepEqual(result.data.map(row => [row.cwd, row.searchSnippet]), spelling === "same" ? [] : [[messageDirectory, target.snippet]]);
      assert.equal(result.nextCursor, null);
      assert.deepEqual(calls, [
        ["thread/search", messageDirectory],
        ...(spelling === "canonical-hit" ? [] : [["thread/list", messageDirectory]]),
        ...(spelling === "same" ? [] : [["thread/search", undefined]]),
      ]);
    });
  }
});

test("directory message search retries only explicit cwd and earlier bridge rejections", async (t) => {
  for (const [code, message, compatible] of [
    [-32601, "Unsupported browser request", true],
    [-32602, "Invalid request: unknown field `cwd`, expected `cursor`", true],
    [-32600, "Invalid request: unknown field `sortKey`, expected `cwd`", false],
    [-32602, "invalid thread/search cwd filter", false],
    [-32601, "Method not found", false],
    [-32001, "Unknown field `cwd`", false],
  ]) {
    await t.test(message, async t => {
      const calls = [];
      const { client } = await fixture(t, (peer, req) => {
        if (req.method !== "thread/search") return false;
        calls.push(req.params);
        if (req.params.cwd) peer.receive({ id: req.id, error: { code, message } });
        else peer.respond(req, page([directoryHit(2), directoryHit(3, { cwd: "/elsewhere" })]));
        return true;
      });
      const result = client.searchSessions("needle", null, "created_at", messageDirectory);
      if (compatible) assert.deepEqual((await result).data.map(row => row.id), [projectRow(2).id]);
      else await assert.rejects(result, { code, message });
      assert.deepEqual(calls.map(p => p.cwd), compatible ? [messageDirectory, undefined] : [messageDirectory]);
    });
  }
});

test("an older directory search merges both catalog source groups across pages and retries", async (t) => {
  for (const sortKey of ["created_at", "recency_at"]) await t.test(sortKey, async t => {
    const calls = [];
    const times = (n, created, recent, source) => directoryHit(n, { source, createdAt: created, recencyAt: recent, updatedAt: 999 });
    const interactive = [times(2, 20, 10, { custom: "atlas" }), times(1, 10, 20, "vscode")];
    const other = [times(3, 30, 20, "exec"), times(4, 20, 30, "appServer"), times(5, 5, 5, { subAgent: "review" })];
    const sort = (a, b) => sortKey === "created_at" ? b.thread.createdAt - a.thread.createdAt : b.thread.recencyAt - a.thread.recencyAt;
    const [i1, i2] = interactive.toSorted(sort), [o1, o2, o3] = other.toSorted(sort);
    let failOnce = true;
    const { client } = await fixture(t, (peer, req) => {
      if (req.method !== "thread/search") return false;
      const { sourceKinds: kinds, cursor, cwd } = req.params;
      calls.push({ kinds, cursor, cwd });
      if (kinds.includes("interactive"))
        peer.receive({ id: req.id, error: { code: -32600, message: "Invalid request: unknown variant `interactive`, expected `cli`" } });
      else if (!kinds.length) peer.respond(req, !cursor
        ? page([directoryHit(99, { cwd: "/other" }), i1], "i-2")
        : page([i1, i2, { ...o1, thread: { ...o1.thread, source: "cli" } }]));
      else if (cursor && failOnce) {
        failOnce = false;
        peer.receive({ id: req.id, error: { code: -32000, message: "Please retry this page" } });
      } else peer.respond(req, !cursor ? page([o1], "o-2") : page([o2, o3]));
      return true;
    });
    const read = cursor => client.searchSessions("needle", cursor, sortKey, messageDirectory);
    let result = await read(null);
    const rows = [...result.data];
    while (result.nextCursor) {
      try { result = await read(result.nextCursor); }
      catch (error) {
        assert.equal(error.message, "Please retry this page");
        result = await read(result.nextCursor);
      }
      rows.push(...result.data);
    }
    const order = sortKey === "created_at" ? [3, 2, 4, 1, 5] : [4, 1, 3, 2, 5];
    assert.deepEqual(rows.map(row => row.id), order.map(i => projectRow(i).id));
    assert.deepEqual(rows.map(row => row.searchSnippet), order.map(i => directoryHit(i).snippet));
    assert.equal(calls.filter(call => call.kinds.includes("interactive")).length, 1);
    assert.deepEqual(calls.filter(call => call.kinds.length === 3).map(call => call.cursor), [undefined, "o-2", "o-2"]);
    assert.deepEqual(calls.filter(call => !call.kinds.length).map(call => call.cursor), [undefined, "i-2"]);
  });
});

test("a repeated cursor behind an empty filtered directory page stops the search", async (t) => {
  let count = 0;
  const { client } = await fixture(t, (peer, req) => {
    if (req.method !== "thread/search") return false;
    count++;
    peer.respond(req, page([directoryHit(3, { cwd: "/other" })], count % 2 ? "a" : "b"));
    return true;
  });
  await assert.rejects(client.searchSessions("needle", null, "recency_at", messageDirectory), /repeated session search cursor/);
  assert.equal(count, 3);
});

test("cancelling an in-flight directory scan retires the native request and its cursor", async (t) => {
  const searches = [], cancels = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.180.0" });
    else if (q.method === "thread/search") {
      searches.push(q);
      if (searches.length === 1) p.respond(q, page([directoryHit(4)], "next"));
      if (q.params.cursor === "next") p.respond(q, page([directoryHit(2, { cwd: "/other" })], "wait"));
    } else if (q.method === "thread/search/cancel") {
      cancels.push(q.params.requestId);
      p.respond(q, {});
    } else return false;
    return true;
  });
  const read = cursor => client.searchSessions("needle", cursor, "recency_at", messageDirectory);
  const a = await read(null);
  const pending = read(a.nextCursor);
  await until(() => searches.at(-1).params.cursor === "wait");
  client.cancelSavedSearches();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(cancels, [searches.at(-1).id]);
  peer.respond(searches.at(-1), page([directoryHit(3)]));
  await assert.rejects(read(a.nextCursor), /Refresh/);
  assert.equal(searches.length, 3);
});

test("changing accounts during the directory spelling probe discards the late reply", async (t) => {
  const searches = [];
  let listing;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/search") {
      searches.push(q.params);
      p.respond(q, { ...page(), cwdFilterApplied: true });
    } else if (q.method === "thread/list" && q.params.cwd) listing = q;
    else return false;
    return true;
  });
  const pending = client.searchSessions("needle", null, "recency_at", messageDirectory);
  await until(() => listing);
  peer.notify("account/updated", { authMode: "chatgpt" });
  await assert.rejects(pending, { name: "AbortError" });
  peer.respond(listing, page());
  await setImmediate();
  assert.equal(searches.length, 1);
});

test("directory message search rejects malformed cursor and overlong replies", async (t) => {
  const { client } = await fixture(t, (peer, req) => {
    if (req.method !== "thread/search") return false;
    peer.respond(req, req.params.searchTerm === "cursor" ? page([], {})
      : page(Array.from({ length: 26 }, (_, i) => directoryHit(i))));
    return true;
  });
  for (const term of ["cursor", "page"]) await assert.rejects(
    client.searchSessions(term, null, "recency_at", messageDirectory),
    new RegExp(`invalid session search ${term}`),
  );
});

test("saved finder bounds use the reported update second", () => {
  const range = { updatedSince: 0, updatedBefore: 5 };
  for (const [updatedAt, expected] of [
    [-1, false], [0, true], [4, true], [5, false], [8, false],
    [null, false], [undefined, false], ["0", false], [NaN, false], [0.5, false],
  ]) {
    assert.equal(withinSessionDateRange({ updatedAt, createdAt: 2, recencyAt: 3 }, range), expected);
  }
  assert(withinSessionDateRange({}, { updatedSince: null }));
  assert(withinSessionDateRange(undefined));
  assert(withinSessionDateRange({ updatedAt: -1 }, { updatedBefore: 0 }));
  assert(!withinSessionDateRange({ updatedAt: 0 }, { updatedBefore: 0 }));
  assert(withinSessionDateRange({ updatedAt: 0 }, { updatedSince: 0 }));
  assert(withinSessionDateRange({ createdAt: 0, updatedAt: 9 }, { createdSince: 0, createdBefore: 1 }));
  assert(!withinSessionDateRange({ createdAt: 1, updatedAt: 0 }, { createdBefore: 1 }));
  assert(!withinSessionDateRange({ updatedAt: 0 }, { createdSince: 0 }));
  assert(!withinSessionDateRange({ createdAt: "0" }, { createdBefore: 1 }));
});

const finderRange = { updatedSince: 5, updatedBefore: 10 };
const finderModes = ["browse", "search", "archive", "archive search"];
const archiveMode = mode => mode.startsWith("archive");
const searchMode = mode => mode.endsWith("search");
function readFinderRange(client, mode, cursor = null, directory = "", range = finderRange, sort = "created_at", branch) {
  if (mode === "browse") return client.listSavedSessions(cursor, sort, directory, range, branch);
  if (mode === "search") return client.searchSessions("word", cursor, sort, directory, range, branch);
  if (mode === "archive") return client.listArchived(cursor, 25, sort, directory, range, branch);
  return client.searchArchivedMessages("word", cursor, sort, directory, range, branch);
}
function finderPage(mode, rows, cursor, cwd) {
  const data = searchMode(mode) ? rows.map(thread => ({ thread, snippet: `saved word 🧭 ${thread.name}` })) : rows;
  return { ...page(data, cursor), ...(cwd && searchMode(mode) && { cwdFilterApplied: true }) };
}

test("branch finders keep exact recorded names across pages on newer and older hosts", async t => {
  const branch = "feature/日本%_One";
  for (const mode of finderModes) for (const host of ["ignore", "reject", "old bridge"]) {
    await t.test(`${mode}, ${host}`, async t => {
      const make = (n, name) => projectRow(n, 6, { gitInfo: { branch: name } });
      const first = make(1, branch), last = make(2, branch);
      const calls = [];
      let running = false;
      const { client } = await fixture(t, (p, q) => {
        if (!running || q.method !== (searchMode(mode) ? "thread/search" : "thread/list")) return false;
        calls.push(q.params);
        if (q.params.gitBranch && host !== "ignore") {
          p.receive({ id: q.id, error: host === "reject"
            ? { code: -32602, message: "unknown field `gitBranch`, expected `cwd`" }
            : { code: -32601, message: "Unsupported browser request" } });
        } else {
          const cursor = q.params.cursor;
          const rows = !cursor ? [make(3, branch.toLowerCase()), make(4, null)]
            : cursor === "first" ? [first, make(5, branch + "-other")] : [last];
          p.respond(q, finderPage(mode, rows, !cursor ? "first" : cursor === "first" ? "last" : null));
        }
        return true;
      });
      await until(() => client.state.catalogStatus === "ready");
      running = true;
      const read = (cursor, name) => readFinderRange(client, mode, cursor, "", finderRange, "created_at", name);
      const a = await read(null, branch);
      assert.deepEqual(a.data.map(r => r.id), [first.id, last.id]);
      assert.equal(a.nextCursor, null);
      assert.deepEqual(calls.map(p => [p.gitBranch, p.cursor ?? null]), host === "ignore"
        ? [[branch, null], [branch, "first"], [branch, "last"]]
        : [[branch, null], [undefined, null], [undefined, "first"], [undefined, "last"]]);
      assert(calls.every(p => p.updatedSince === 5 && p.updatedBefore === 10 && p.currentAccountOnly));
      if (searchMode(mode)) assert.equal(a.data[1].searchSnippet, "saved word 🧭 Note 2");
      if (archiveMode(mode)) assert(!client.hasArchivedSession(make(3).id));
    });
  }
});

test("sparse branch finders fill visible pages, retain native origins and retry partial reads", async t => {
  const branch = "docs/shore";
  for (const mode of finderModes) for (const native of [false, true]) {
    await t.test(`${mode}, native scope ${native}`, async t => {
      const hits = archiveMode(mode) ? 50 : 59;
      const all = Array.from({ length: hits * 5 + 30 }, (_, i) =>
        projectRow(i, 6, { gitInfo: { branch: i % 5 === 0 && i < hits * 5 ? branch : "other" } }));
      const correct = all.filter(r => r.gitInfo.branch === branch);
      const calls = [];
      let running = false, failNext = false;
      const { client } = await fixture(t, (peer, req) => {
        if (req.method === "initialize") {
          peer.respond(req, { userAgent: "codex/0.170.0" });
          return true;
        }
        if (!running || req.method !== (searchMode(mode) ? "thread/search" : "thread/list")) return false;
        const p = req.params;
        calls.push(p);
        const rows = native ? correct : all;
        const at = Number(p.cursor ?? 0), next = at + p.limit;
        if (failNext && at >= 150) {
          failNext = false;
          peer.receive({ id: req.id, error: { code: -32000, message: "try again" } });
        } else peer.respond(req, finderPage(mode, rows.slice(at, next), next < rows.length ? String(next) : null));
        return true;
      });
      await until(() => client.state.catalogStatus === "ready");
      running = true;
      const read = (cursor, scope) => readFinderRange(client, mode, cursor, "", null, "created_at", scope);
      const first = await read(null, branch);
      assert.strictEqual(first.data.length, 25);
      assert(first.nextCursor);
      if (native) assert.equal(calls.length, 1);
      await assert.rejects(read(first.nextCursor, "other"), /Refresh/);
      await assert.rejects(read(first.nextCursor, undefined), /Refresh/);
      if (!native) {
        failNext = true;
        await assert.rejects(read(first.nextCursor, branch), /try again/);
      }
      const second = await read(first.nextCursor, branch);
      assert.equal(second.data.length, 25);
      let rows = [...first.data, ...second.data];
      if (archiveMode(mode)) {
        assert.equal(second.nextCursor, null);
        const last = rows.at(-1);
        const from = calls.find(p => {
          const list = native ? correct : all;
          const at = Number(p.cursor ?? 0);
          return list.slice(at, at + p.limit).some(row => row.id === last.id);
        });
        assert(from);
        const beforePreview = calls.length;
        await client.readArchivedPage(last.id);
        assert.deepEqual(calls.slice(beforePreview), [from, from]);
      } else {
        assert(second.nextCursor);
        const third = await read(second.nextCursor, branch);
        assert.equal(third.nextCursor, null);
        rows.push(...third.data);
      }
      assert.deepEqual(rows.map(r => r.id), correct.map(r => r.id));
    });
  }
});

test("archived branch membership is checked again after reading a preview", async t => {
  const branch = "notes";
  let target = projectRow(40, 5, { archived: true, gitInfo: { branch } });
  const { client } = await fixture(t, (peer, req) => {
    if (req.method === "initialize") peer.respond(req, { userAgent: "codex/0.180.0" });
    else if (req.method === "thread/list" && req.params.archived)
      peer.respond(req, page([target]));
    else if (req.method === "thread/turns/list") {
      target = { ...target, gitInfo: null };
      peer.respond(req, page([turn("t", [assistant("a", "previous branch")])]));
    } else return false;
    return true;
  });
  const rows = await client.listArchived(null, 25, "recency_at", "", undefined, branch);
  assert.deepEqual(rows.data.map(r => r.id), [target.id]);
  await assert.rejects(client.readArchivedPage(target.id), { code: "ARCHIVE_UNAVAILABLE" });
  assert(!client.hasArchivedSession(target.id));
});

test("ranged saved finders skip empty and too-old pages while preserving native rows and snippets", async t => {
  for (const mode of finderModes) for (const directory of ["", messageDirectory]) {
    await t.test(`${mode}, ${directory || "global"}`, async t => {
      const calls = [];
      const make = (i, updatedAt, fields = {}) => projectRow(i, updatedAt, {
        cwd: messageDirectory, createdAt: 90 - i, recencyAt: 2, ...fields,
      });
      const first = make(10, 9), late = make(20, 5, { source: "exec" });
      const off = [
        make(1, 10), make(2, 12), make(3, null), make(4, 6, { ephemeral: true }),
        make(5, 6, { attachedToThreadId: late.id }), make(6, 8, { archived: !archiveMode(mode) }),
        ...(directory ? [make(7, 9, { cwd: directory + "/sub" })] : []),
      ];
      const expectedKinds = !archiveMode(mode) && (directory || mode === "browse")
        ? catalogSources : ["cli", "vscode", "exec", "appServer", "subAgent"];
      const method = searchMode(mode) ? "thread/search" : "thread/list";
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method !== method || q.params.updatedSince == null) return false;
        calls.push(q.params);
        const { cursor } = q.params;
        const rows = !cursor ? off : cursor === "one" ? [first]
          : cursor === "two" ? [make(15, -10)] : [late];
        const next = !cursor ? "one" : cursor === "one" ? "two" : cursor === "two" ? "three" : null;
        p.respond(q, finderPage(mode, rows, next, directory));
        return true;
      });
      const a = await readFinderRange(client, mode, null, directory);
      assert.deepEqual(a.data, [searchMode(mode) ? { ...first, searchSnippet: "saved word 🧭 Note 10" } : first]);
      assert(a.nextCursor);
      await assert.rejects(readFinderRange(client, mode, a.nextCursor, directory, { updatedBefore: 10 }), /Refresh/);
      const b = await readFinderRange(client, mode, a.nextCursor, directory);
      assert.deepEqual(b.data, [searchMode(mode) ? { ...late, searchSnippet: "saved word 🧭 Note 20" } : late]);
      assert.equal(b.nextCursor, null);
      assert.deepEqual(calls.map(q => q.cursor ?? null), [null, "one", "two", "three"]);
      for (const q of calls) {
        assert.equal(q.sortKey, "created_at");
        assert.equal(q.currentAccountOnly, true);
        assert.equal(q.archived === true, archiveMode(mode));
        assert.equal(q.updatedSince, 5);
        assert.equal(q.updatedBefore, 10);
        assert.equal(q.cwd, directory || undefined);
        assert.deepEqual(q.sourceKinds, expectedKinds);
      }
      if (archiveMode(mode)) {
        assert(client.hasArchivedSession(first.id));
        assert(client.hasArchivedSession(late.id));
        assert(off.every(r => !client.hasArchivedSession(r.id)));
      }
      assert(!peer.messages.some(q => ["thread/resume", "thread/unarchive", "thread/readState/update"].includes(q.method)));
    });
  }
});

test("date filters retry explicit field or old bridge rejections and propagate unrelated errors", async t => {
  for (const mode of finderModes) for (const oldBridge of [true, false]) {
    await t.test(`${mode}, old bridge ${oldBridge}`, async t => {
      const calls = [];
      const method = searchMode(mode) ? "thread/search" : "thread/list";
      const target = projectRow(30, -3, { cwd: messageDirectory, createdAt: 500 });
      let running = false, fail = false;
      const { client } = await fixture(t, (p, q) => {
        if (!running || q.method !== method ||
          (!searchMode(mode) && q.params.archived !== archiveMode(mode))) return false;
        calls.push(q.params);
        if (q.params.updatedBefore != null || (q.params.cwd && oldBridge)) {
          const message = fail ? "unknown field `sortKey`, expected `updatedBefore`"
            : oldBridge ? "Unsupported browser request" : "unknown field `updatedBefore`, expected `cursor`";
          p.receive({ id: q.id, error: { message, code: oldBridge && !fail ? -32601 : -32602 } });
        } else p.respond(q, finderPage(mode, [projectRow(32, 0, { cwd: messageDirectory }), target], null, q.params.cwd));
        return true;
      });
      await until(() => client.state.catalogStatus === "ready");
      running = true;
      const bounds = { updatedBefore: 0 };
      const result = await readFinderRange(client, mode, null, messageDirectory, bounds);
      assert.deepEqual(result.data.map(r => r.id), [target.id]);
      assert.deepEqual(calls.map(q => [q.updatedSince, q.updatedBefore, q.cwd]), [
        [undefined, 0, messageDirectory], [undefined, undefined, messageDirectory],
        ...(oldBridge ? [[undefined, undefined, undefined]] : []),
      ]);
      fail = true;
      const count = calls.length;
      await assert.rejects(readFinderRange(client, mode, null, messageDirectory, bounds), { code: -32602 });
      assert.equal(calls.length, count + 1);
    });
  }
});

test("archive range membership rechecks the reported update time before returning preview history", async t => {
  for (const indexed of [true, false]) {
    await t.test(indexed ? "indexed" : "source page", async t => {
      let target = projectRow(40, 5, { archived: true });
      const calls = [], ids = [], history = [];
      const { client } = await fixture(t, (p, q) => {
        if (q.method === "initialize") p.respond(q, { userAgent: `codex/0.${indexed ? 180 : 170}.0` });
        else if (q.method === "thread/search") {
          calls.push(q.params);
          p.respond(q, q.params.cursor ? finderPage("archive search", [target], null) : page([], "deep:2"));
        } else if (q.method === "thread/list" && q.params.includedThreadIds && q.params.archived) {
          ids.push(q.params);
          p.respond(q, page([target]));
        } else if (q.method === "thread/turns/list") {
          history.push(q.params);
          target = { ...target, updatedAt: 10 };
          p.respond(q, page([turn("t", [assistant("part", "unverified")])]));
        } else return false;
        return true;
      });
      const result = await readFinderRange(client, "archive search");
      assert.deepEqual(result.data.map(x => x.id), [target.id]);
      assert(client.hasArchivedSession(target.id));
      await assert.rejects(client.readArchivedPage(target.id), { code: "ARCHIVE_UNAVAILABLE" });
      assert(!client.hasArchivedSession(target.id));
      assert.equal(history.length, 1);
      if (indexed) {
        assert.equal(ids.length, 2);
        assert.equal(calls.length, 2);
      } else {
        assert.deepEqual(calls.slice(2), [calls[1], calls[1]]);
        assert.deepEqual([calls[1].updatedSince, calls[1].updatedBefore, calls[1].cursor], [5, 10, "deep:2"]);
      }
    });
  }
});

test("a date-only listing merges both older catalog source groups in the requested order", async t => {
  let running = false;
  const read = [];
  const session = (i, createdAt, source) => projectRow(i, 8, { createdAt, source });
  const a = session(21, 30, {custom:"atlas"}), b = session(22, 20, "exec");
  const c = session(23, 10, "vscode"), d = session(24, 10, "appServer");
  const { client } = await fixture(t, (p, q) => {
    if (!running || q.method !== "thread/list") return false;
    const { sourceKinds: kinds, cursor, updatedSince, updatedBefore } = q.params;
    read.push(q.params);
    if (kinds.includes("interactive")) {
      p.receive({ id: q.id, error: { code: -32600, message: "unknown variant `interactive`, expected `cli`" } });
    } else {
      assert.equal(updatedSince, 5);
      assert.equal(updatedBefore, 10);
      if (!kinds.length) p.respond(q, cursor ? page([c]) : page([a], "interactive-2"));
      else p.respond(q, cursor ? page([b, d]) : page([projectRow(25, 3, { source: "exec" })], "other-2"));
    }
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  running = true;
  const rows = [];
  let cursor = null;
  do {
    const result = await client.listSavedSessions(cursor, "created_at", "", finderRange);
    rows.push(...result.data);
    cursor = result.nextCursor;
  } while (cursor);
  assert.deepEqual(rows, [a, b, c, d]);
  assert.deepEqual(read.map(q => [q.sourceKinds, q.cursor]), [
    [catalogSources, null], [[], null], [["exec", "appServer", "subAgent"], null],
    [["exec", "appServer", "subAgent"], "other-2"], [[], "interactive-2"],
  ]);
});

test("an empty native date-only directory listing checks a symlink using unbounded catalog metadata", async t => {
  const rows = [projectRow(3, 8, { cwd: messageDirectory }), projectRow(4, 9, { cwd: "/resolved" })];
  const calls = [];
  let running = false;
  const { client } = await fixture(t, (p, q) => {
    if (!running || q.method !== "thread/list") return false;
    const { cwd, updatedSince } = q.params;
    calls.push(q.params);
    if (cwd && updatedSince == null) p.respond(q, page([rows[1]]));
    else p.respond(q, page(cwd ? [] : rows));
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  running = true;
  const result = await client.listSavedSessions(null, "recency_at", messageDirectory, finderRange);
  assert.deepEqual(result, page([rows[0]]));
  assert.deepEqual(calls.map(p => [p.cwd, p.updatedSince, p.limit]), [
    [messageDirectory, 5, 25], [messageDirectory, undefined, 1], [undefined, 5, 25],
  ]);
});

test("an empty update range reads no sessions and an unbounded query omits the wire bounds", async t => {
  const { client, peer } = await fixture(t);
  await until(() => client.state.catalogStatus === "ready");
  const count = peer.messages.length;
  for (const mode of finderModes) {
    const rows = await readFinderRange(client, mode, null, "", { updatedSince: 0, updatedBefore: 0 });
    assert.deepEqual(rows, page());
    assert.deepEqual(await readFinderRange(client, mode, null, "", { createdSince: 2, createdBefore: 2 }), page());
    for (const range of [{ createdSince: 2, createdBefore: 1 }, { createdBefore: NaN }, { createdSince: "0" }])
      await assert.rejects(readFinderRange(client, mode, null, "", range), /creation date range/);
    for (const range of [{ updatedSince: 2, updatedBefore: 1 }, { updatedBefore: NaN }, { updatedSince: "0" }, "yesterday"])
      await assert.rejects(readFinderRange(client, mode, null, "", range), /update date range/);
  }
  assert.equal(peer.messages.length, count);
  const pending = client.searchSessions("word", null, "recency_at", "", { updatedBefore: null });
  const q = peer.messages.at(-1);
  assert.equal(q.method, "thread/search");
  assert(!Object.hasOwn(q.params, "updatedBefore") && !Object.hasOwn(q.params, "updatedSince"));
  peer.respond(q, page());
  await pending;
});

test("changing finder dates aborts a pending active list and rejects repeated skipped cursors", async t => {
  let read, repeat = false;
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list" || q.params.updatedSince == null) return false;
    calls.push(q.params);
    if (!repeat && !read) read = q;
    else p.respond(q, page([projectRow(1, 5)], repeat ? "repeat" : null));
    return true;
  });
  const old = client.listSavedSessions(null, "recency_at", "", finderRange);
  const discarded = assert.rejects(old, { name: "AbortError" });
  const current = await client.listSavedSessions(null, "recency_at", "", { updatedSince: 5 });
  assert.deepEqual(current.data.map(row => row.updatedAt), [5]);
  await discarded;
  peer.respond(read, page([projectRow(2, 7)]));
  repeat = true;
  await assert.rejects(client.listSavedSessions(null, "recency_at", "", { updatedSince: 8 }), /repeated/);
  assert.deepEqual(calls.map(q => q.cursor), [null, null, null, "repeat"]);
});

test("only a matching stream-retry envelope suppresses its terminal disconnect notice", async (t) => {
  const token = "12e450b4-b953-41f0-a529-8b41d8ad4073";
  const content = [
    {
      type: "text",
      text: `[Codex stream retry ${token}]\nStop unless the local recovery hook admits this retry.`,
    },
  ];
  const item = { type: "userMessage", id: "message", clientId: token, content };
  assert(isStreamRetry({ input: content, clientUserMessageId: token }));
  for (const field of ["textElements", "text_elements"]) {
    const part = { ...content[0], [field]: [] };
    assert(isStreamRetry({ ...item, content: [part] }));
    part[field] = [{ byteRange: { start: 0, end: 1 } }];
    assert(!isStreamRetry({ ...item, content: [part] }));
  }
  assert(!isStreamRetry({ ...item, clientId: "wrong" }));
  assert(
    !isStreamRetry({
      ...item,
      content: [...content, { type: "text", text: "my request" }],
    }),
  );
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    p.respond(q, {
      thread: row("one"),
      initialTurnsPage: page([turn("retry", [item])]),
    });
    return true;
  });
  await client.openThread("one");
  const error = (turnId, message) =>
    peer.notify("error", {
      threadId: "one",
      turnId,
      error: { message },
      willRetry: false,
    });
  error("retry", earlyStreamClose);
  assert(!client.state.error);
  error("retry", "Permission denied");
  assert.equal(client.state.error, "Permission denied");
  peer.notify("item/completed", {
    threadId: "one",
    turnId: "retry",
    item: user("steer", "Use the revised request"),
  });
  error("retry", earlyStreamClose);
  assert.equal(client.state.error, earlyStreamClose);
  error("original", earlyStreamClose);
  assert.equal(client.state.error, earlyStreamClose);
});

test("turn completion keeps the current worktree independent of history paging", async (t) => {
  const command = (id, cwd) => ({ type: "commandExecution", id, cwd, command: "pwd" });
  const older = command("before", "/older"), first = command("first", "/one"), last = command("last", "/two");
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("one", 1, { cwd: "/session" }),
        initialTurnsPage: page([turn("now", [])], "older") });
    else if (q.method === "thread/turns/list")
      p.respond(q, page([turn("old", [older])]));
    else return;
    return true;
  });
  await client.openThread("one");
  await client.loadOlderTurns();
  assert.deepEqual(client.state.turns.map(row => row.id), ["old", "now"]);
  const complete = items => peer.notify("turn/completed", { threadId: "one", turn: turn("now", items) });
  complete([{ type: "agentMessage", id: "answer", text: "Finished." }]);
  assert.equal(client.worktreeCommand, undefined);
  complete([first, last]);
  assert.deepEqual(client.worktreeCommand, { turnId: "now", itemId: "last", cwd: "/two" });
  complete([first]);
  assert.equal(client.worktreeCommand.itemId, "last");
  complete([]);
  assert.equal(client.worktreeCommand.itemId, "last");
});

test("worktree reviews stay bound to the session that requested them", async (t) => {
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, {
          cwd: "/project",
          canAcceptDirectInput: false,
        }),
        initialTurnsPage: page(),
      });
    else if (q.method?.startsWith("web/worktree/")) calls.push(q);
    else return;
    return true;
  });
  await assert.rejects(client.listWorktrees(), /Reopen the session/);
  await client.openThread("one");
  const listing = client.listWorktrees();
  assert.deepEqual(calls[0].params, { threadId: "one" });
  const worktrees = [{ path: "/linked checkout", branch: null }];
  peer.respond(calls[0], { worktrees });
  assert.deepEqual(await listing, worktrees);
  const pending = client.readWorktreeDiff(worktrees[0].path, "branch");
  assert.deepEqual(calls[1].params, {
    threadId: "one",
    path: "/linked checkout",
    mode: "branch",
  });
  await client.openThread("two");
  peer.respond(calls[1], {
    root: worktrees[0].path,
    diff: "earlier selection",
  });
  await assert.rejects(pending, /Reopen the session/);
});

test("host charts share a bounded history and resume from the newest sample", async (t) => {
  const calls = [];
  const { client, peer } = await fixture(t, (_peer, req) => {
    if (req.method !== "web/resources/read") return;
    calls.push(req);
    return true;
  });
  const result = (samples, incremental = false) => ({
    intervalMs: 3000,
    mounts: ["/", "/work"],
    selectedMounts: ["/"],
    incremental,
    samples: samples.map((atMs) => ({ atMs })),
  });
  assert.deepEqual(calls[0].params, {});
  const first = client.refreshHostResources();
  assert.equal(first, client.refreshHostResources());
  peer.respond(
    calls[0],
    result(Array.from({ length: 60 }, (_, i) => (i + 1) * 3000)),
  );
  await first;
  const delta = client.refreshHostResources();
  assert.deepEqual(calls[1].params, { afterMs: 180000 });
  peer.respond(calls[1], result([183000], true));
  await delta;
  const samples = client.state.hostResources.samples;
  assert.equal(samples.length, 60);
  assert.deepEqual([samples[0].atMs, samples.at(-1).atMs], [6000, 183000]);
  const reset = client.refreshHostResources();
  peer.respond(calls[2], result([1000]));
  await reset;
  assert.deepEqual(client.state.hostResources.samples, [{ atMs: 1000 }]);
  const bad = client.refreshHostResources();
  peer.respond(calls[3], result([500], true));
  await bad;
  assert.equal(client.state.hostResources, null);
  assert.equal(client.state.connection, "connected");
  const unknown = client.refreshHostResources();
  assert.deepEqual(calls[4].params, {});
  peer.receive({
    id: calls[4].id,
    error: { code: -32601, message: "Unsupported browser request" },
  });
  await unknown;
  await client.refreshHostResources();
  assert.equal(calls.length, 5);
  assert.equal(client.state.error, null);
});

const quotaMethod = "account/rateLimits/read";
const limits = (primary, secondary, limitId = "codex") => ({
  limitId,
  primary,
  secondary,
});
const quota = (usedPercent, windowDurationMins, resetsAt = null) => ({
  usedPercent,
  windowDurationMins,
  resetsAt,
});

test("quota reads keep distinct buckets, newer rolling windows and sparse metadata", async (t) => {
  let read;
  const { client, peer } = await fixture(t, (_p, q) => {
    if (q.method === quotaMethod) {
      read = q;
      return true;
    }
  });
  assert.equal(read.params, undefined);
  const pending = client.refreshAccountRateLimits();
  assert.equal(client.refreshAccountRateLimits(), pending);
  const push = (snapshot) =>
    peer.receive({
      method: "account/rateLimits/updated",
      params: { rateLimits: snapshot },
    });
  push(limits(quota(79, null), null));
  peer.respond(read, {
    rateLimits: limits(quota(1, 300), quota(20, 10080)),
    rateLimitsByLimitId: {
      codex: {
        ...limits(quota(2, 300), quota(21, 10080)),
        limitName: "Ordinary",
      },
      model: limits(quota(5, 30), null, "model"),
    },
  });
  await pending;
  assert.deepEqual(
    client.state.accountRateLimits.map((x) => x.limitId),
    ["codex", "model"],
  );
  assert.deepEqual(client.state.rateLimits, {
    limitId: "codex",
    limitName: "Ordinary",
    primary: quota(79, 300),
    secondary: quota(21, 10080),
  });
  push(limits(null, quota(22, null)));
  assert.deepEqual(client.state.rateLimits.secondary, quota(22, 10080));
  assert.equal(client.state.rateLimits.primary.usedPercent, 79);
  push(limits(quota(100, 30), null, "model"));
  assert.equal(client.state.rateLimits.primary.usedPercent, 79);
  assert.equal(peer.messages.filter((q) => q.method === quotaMethod).length, 1);
});

async function threadQuotaFixture(t, version = "0.175.0") {
  const reads = [], resumes = [];
  const fixtureState = await fixture(t, (peer, q) => {
    if (q.method === "initialize") {
      peer.respond(q, { userAgent: `codex/${version}` });
      return true;
    }
    if (q.method === quotaMethod) {
      reads.push(q);
      return true;
    }
    if (q.method === "thread/resume") {
      resumes.push(q);
      return true;
    }
  });
  const { client, peer } = fixtureState;
  async function select(id, provider, direct = true) {
    const i = resumes.length;
    const opened = client.openThread(id);
    await until(() => resumes.length === i + 1);
    assert.equal(client.state.rateLimits, null);
    peer.respond(resumes[i], {
      thread: row(id, 1, { modelProvider: provider, cwd: "/fixture", canAcceptDirectInput: direct }),
      initialTurnsPage: page(),
    });
    await opened;
  }
  return { ...fixtureState, reads, resumes, select };
}

test("spend-only reads keep exact decimals and account updates received during the read", async (t) => {
  const now = 1_800_000_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: now * 1000 });
  const { client, peer, reads } = await threadQuotaFixture(t);
  const base = { unit: "usd", used: "0.00", limit: "12.35", resetsAt: now + 2 };
  const current = { ...base, used: "12.345678900", remainingPercent: 0 };
  const push = (patch) => peer.notify("account/rateLimits/updated", {
    rateLimits: { limitId: "shared", ...patch },
  });
  const read = client.refreshAccountRateLimits();
  push({ individualLimit: current, spendControlReached: false });
  peer.respond(reads[0], {
    rateLimits: { limitId: "shared", individualLimit: base, spendControlReached: true },
  });
  await read;
  const snapshot = () => client.state.rateLimits;
  assert.deepEqual(snapshot().individualLimit, current);
  assert.equal(snapshot().spendControlReached, false);
  push({ spendControlReached: true });
  assert.equal(snapshot().spendControlReached, true);
  push({ primary: quota(20, 300, now + 300) });
  assert.equal(snapshot().spendControlReached, null);
  assert.equal(snapshot().individualLimit.used, "12.345678900");
  t.mock.timers.tick(2001);
  assert.equal(snapshot().individualLimit, undefined);
  assert.equal(snapshot().primary.usedPercent, 20);
});

test("provider spend follows the selected session and rejects malformed amounts or units", async (t) => {
  const { client, peer, reads, select } = await threadQuotaFixture(t);
  const future = Math.floor(Date.now() / 1000) + 3600;
  const limit = { used: "9007199254740993.001", limit: "unlimited", resetsAt: future };
  await select(projectRow(1).id, "primary");
  await select(projectRow(2).id, "secondary");
  const read = client.refreshAccountRateLimits();
  peer.respond(reads[1], { rateLimits: { limitId: "primary", individualLimit: limit } });
  peer.notify("account/rateLimits/updated", { rateLimits: { individualLimit: limit } });
  assert.equal(client.state.rateLimits, null);
  peer.respond(reads[2], {
    rateLimits: { limitId: "secondary", individualLimit: limit },
    rateLimitsByLimitId: {
      bad: { individualLimit: { ...limit, used: -5 } },
      unknown: { individualLimit: { ...limit, unit: "other" } },
      empty: { individualLimit: { ...limit, limit: "" } },
    },
  });
  await read;
  assert.deepEqual(client.state.accountRateLimits.map((bucket) => bucket.limitId), ["secondary"]);
  assert.deepEqual(client.state.rateLimits.individualLimit, { ...limit, unit: "credit" });
});

test("scoped usage follows the loaded thread and provider and drops stale quota frames", async (t) => {
  const { client, peer, reads, select } = await threadQuotaFixture(t);
  const a = projectRow(1).id, b = projectRow(2).id;
  assert.equal(reads.length, 1);
  assert.equal(reads[0].params, undefined);
  await select(a, "alpha");
  assert.deepEqual(reads[1].params, { threadId: a });
  await select(b, "beta", false);
  assert.deepEqual(reads[2].params, { threadId: b });
  peer.respond(reads[1], { rateLimits: limits(quota(95, 300), null, "alpha") });
  peer.respond(reads[0], { rateLimits: limits(quota(99, 300), null) });
  peer.notify("account/rateLimits/updated", { rateLimits: limits(quota(96, 300), null) });
  await setImmediate();
  assert.equal(client.state.rateLimits, null);
  const wait = client.refreshAccountRateLimits();
  assert.equal(client.refreshAccountRateLimits(), wait);
  peer.respond(reads[2], {
    rateLimits: limits(null, quota(23, 10080), "beta"),
    rateLimitsByLimitId: { beta: limits(null, quota(23, 10080), "beta"), other: limits(quota(88, 300), null, "other") },
  });
  await wait;
  assert.equal(client.state.rateLimits.limitId, "beta");
  assert.equal(client.state.rateLimits.primary, null);
  assert.equal(client.state.rateLimits.secondary.usedPercent, 23);
  peer.notify("account/rateLimits/updated", { rateLimits: limits(quota(97, 300), null, "alpha") });
  peer.notify("thread/settings/updated", { threadId: b, threadSettings: { modelProvider: "new-provider" } });
  assert.equal(client.state.rateLimits, null);
  assert.deepEqual(reads[3].params, { threadId: b });
  const waiting = client.refreshAccountRateLimits();
  peer.respond(reads[3], { rateLimits: { ...limits(null, null, "new-provider"), individualLimit: { unit: "usd", used: "1.00", limit: "2.00" } } });
  await waiting;
  assert.deepEqual(client.state.accountRateLimits, []);
  for (let i = 0; i < 5; i++) {
    peer.notify("account/updated", { reason: "workspaceRoutingReady" });
    client.refreshAccountRateLimits();
  }
  assert.equal(reads.length, 4);
  peer.notify("account/updated", {});
  assert.equal(client.state.rateLimits, null);
  assert.equal(reads.length, 4);
});

test("usageUnavailable and unsupported scoped reads never fall back to default account limits", async (t) => {
  const { client, peer, reads, select } = await threadQuotaFixture(t);
  for (const [index, error] of [
    { code: -32600, data: { reason: "usageUnavailable" } },
    { code: -32602, message: "Unsupported thread parameter" },
    { code: -32601, message: "Method not found" },
  ].entries()) {
    const id = projectRow(index + 1).id;
    await select(id, "gateway");
    const wait = client.refreshAccountRateLimits();
    const current = reads.at(-1);
    assert.deepEqual(current.params, { threadId: id });
    peer.receive({ id: current.id, error });
    await wait;
    peer.notify("account/rateLimits/updated", { rateLimits: limits(quota(10, 300), null) });
    assert.equal(client.state.rateLimits, null);
    await client.refreshAccountRateLimits();
    assert.equal(reads.length, 2 + index);
  }
});

test("a saved transcript read has no loaded provider and a fresh connection cannot reuse its old quota", async (t) => {
  const { client, peer, peers, reads, resumes, select } = await threadQuotaFixture(t);
  const a = projectRow(1).id, b = projectRow(2).id;
  await select(a, "alpha");
  const wait = client.refreshAccountRateLimits();
  peer.respond(reads[1], { rateLimits: limits(quota(19, 300), null, "alpha") });
  await wait;
  const fallback = client.openThread(b);
  await until(() => resumes.length === 2);
  peer.receive({ id: resumes[1].id, error: { code: -32600, message: "Saved transcript only" } });
  await fallback;
  assert.equal(client.state.thread.id, b);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.state.rateLimits, null);
  assert.equal(reads.length, 2);
  await select(a, "alpha");
  const staleRead = reads[2];
  client.close();
  client.start();
  await until(() => peers.length === 2 && resumes.length === 4);
  assert.equal(reads.length, 3);
  peer.respond(staleRead, { rateLimits: limits(quota(1, 300), null, "alpha") });
  assert.equal(client.state.rateLimits, null);
  const rebound = peers[1];
  rebound.respond(resumes[3], { thread: row(a, 1, { modelProvider: "omega", cwd: "/fixture" }), initialTurnsPage: page() });
  await until(() => reads.length === 4);
  assert.deepEqual(reads[3].params, { threadId: a });
  const current = client.refreshAccountRateLimits();
  rebound.respond(reads[3], { rateLimits: limits(null, quota(2, 10080), "omega") });
  await current;
  assert.equal(client.state.rateLimits.limitId, "omega");
  assert.equal(client.state.rateLimits.primary, null);
});

test("older daemons read default quota only for the catalog and a first-party session", async (t) => {
  const { client, peer, reads, select } = await threadQuotaFixture(t, "0.174.0");
  await select(projectRow(1).id, "fixture-unavailable");
  assert.equal(reads.length, 1);
  await select(projectRow(3).id, undefined);
  assert.equal(reads.length, 1);
  peer.notify("account/rateLimits/updated", { rateLimits: limits(quota(40, 300), null) });
  assert.equal(client.state.rateLimits, null);
  await select(projectRow(2).id, "openai");
  assert.equal(reads.length, 2);
  assert.equal(reads[1].params, undefined);
  const wait = client.refreshAccountRateLimits();
  peer.respond(reads[1], { rateLimits: limits(quota(15, 300), null) });
  await wait;
  assert.equal(client.state.rateLimits.primary.usedPercent, 15);
});

test("account changes and disconnects discard old windows and pending replies", async (t) => {
  const reads = [];
  const { client, peer } = await fixture(t, (_p, q) => {
    if (q.method === quotaMethod) {
      reads.push(q);
      return true;
    }
  });
  peer.receive({
    method: "account/rateLimits/updated",
    params: { rateLimits: limits(quota(48, 300), null) },
  });
  assert.equal(client.state.rateLimits.primary.usedPercent, 48);
  peer.receive({
    method: "account/updated",
    params: { authMode: null, planType: null },
  });
  assert.equal(client.state.rateLimits, null);
  peer.respond(reads[0], { rateLimits: limits(quota(0, 300), null) });
  const waiting = client.refreshAccountRateLimits();
  peer.respond(reads[1], {
    rateLimits: limits(quota(99, 30), null, "another"),
  });
  await waiting;
  assert.equal(client.state.rateLimits, null);
  assert.equal(client.state.accountRateLimits[0].limitId, "another");
  peer.close();
  assert.deepEqual(client.state.accountRateLimits, []);
});

test("providers without an account quota read can still report rolling limits", async (t) => {
  let read;
  const { client, peer } = await fixture(t, (_p, q) => {
    if (q.method === quotaMethod) {
      read = q;
      return true;
    }
  });
  const waiting = client.refreshAccountRateLimits();
  peer.receive({
    id: read.id,
    error: { code: -32600, message: "Account authentication required" },
  });
  await waiting;
  assert.equal(client.state.rateLimits, null);
  assert.equal(client.state.error, null);
  peer.receive({
    method: "account/rateLimits/updated",
    params: { rateLimits: limits(quota(0, 300), null, null) },
  });
  assert.equal(client.state.rateLimits.primary.usedPercent, 0);
  peer.receive({
    method: "account/rateLimits/updated",
    params: { rateLimits: limits(quota("10", 300), quota(123, 10080)) },
  });
  assert.equal(client.state.rateLimits, null);
});

test("workspace routing readiness preserves the active catalog owner", async (t) => {
  const { client, peer } = await fixture(t);
  const owner = client.state.catalogAccount;
  peer.notify("account/updated", { reason: "workspaceRoutingReady" });
  assert.equal(client.state.catalogAccount, owner);
  peer.notify("account/updated", {});
  assert.equal(client.state.catalogAccount, owner + 1);
});

async function catalogViewsFixture(t, advertiseRinging = false) {
  const calls = [];
  const app = await fixture(t, (peer, q) => {
    if (q.method === "initialize" && advertiseRinging) {
      assert.equal(q.params.webRingingTerminalViews, true);
      peer.respond(q, { webRingingTerminalViews: true });
      return true;
    }
    if (!q.method?.startsWith("web/catalogViews/")) return false;
    calls.push(q);
    return true;
  });
  return { ...app, calls };
}

const savedViewFixture = {
  name: "Work", filter: "all", color: "", directory: "", draftsWithAttachments: false,
};

test("a negotiated saved-view list includes ringing views in one read", async (t) => {
  const { client, peer, calls } = await catalogViewsFixture(t, true);
  const view = { ...savedViewFixture, filter: "ringing" };
  for (const owner of ["a".repeat(64), "b".repeat(64)]) {
    const before = calls.length;
    const listed = client.listCatalogViews();
    await until(() => calls.length === before + 1);
    assert.deepEqual(calls[before].params, { includeNoColor: true, includeTerminals: true, includeRinging: true });
    peer.respond(calls[before], {
      owner, views: [view], supportsNoColor: true, supportsTerminalViews: true, supportsRingingTerminalViews: true,
    });
    assert.deepEqual((await listed).views, [view]);
    assert.equal(calls.length, before + 1);
    peer.notify("account/updated", {});
  }
});

test("a rejected negotiated list falls back to saved-view filter discovery", async (t) => {
  const { client, peer, calls } = await catalogViewsFixture(t, true);
  const listed = client.listCatalogViews();
  await until(() => calls.length === 1);
  assert.equal(calls[0].params.includeRinging, true);
  peer.receive({ id: calls[0].id, error: { code: -32602, message: "Unsupported saved view filters" } });
  await until(() => calls.length === 2);
  assert.deepEqual(calls[1].params, { includeNoColor: true });
  peer.respond(calls[1], { owner: "a".repeat(64), views: [savedViewFixture], supportsNoColor: true });
  assert.deepEqual((await listed).views, [savedViewFixture]);
  assert.equal(calls.length, 2);
});

for (const supported of [true, false]) {
  test("saved Ringing views preserve the predicate with host support " + supported, async (t) => {
    const { client, peer, calls } = await catalogViewsFixture(t);
    const owner = "a".repeat(64), view = { ...savedViewFixture, filter: "ringing" };
    const listed = client.listCatalogViews();
    await until(() => calls.length === 1);
    const ordinary = { owner, views: [], supportsNoColor: true, supportsRename: true, supportsTerminalViews: true };
    peer.respond(calls[0], ordinary);
    await until(() => calls.length === 2);
    assert.deepEqual(calls[1].params, { includeNoColor: true, includeTerminals: true });
    peer.respond(calls[1], supported ? { ...ordinary, supportsRingingTerminalViews: true } : ordinary);
    if (supported) {
      await until(() => calls.length === 3);
      const flags = { includeNoColor: true, includeTerminals: true, includeRinging: true };
      assert.deepEqual(calls[2].params, flags);
      const response = { ...ordinary, supportsRingingTerminalViews: true, views: [view] };
      peer.respond(calls[2], response);
      assert.deepEqual(await listed, response);
      const saved = client.saveCatalogView(owner, view);
      await until(() => calls.length === 4);
      assert.deepEqual(calls[3].params, { owner, view, ...flags });
      peer.respond(calls[3], response);
      await saved;
    } else {
      assert.deepEqual(await listed, ordinary);
      await assert.rejects(client.saveCatalogView(owner, view), /cannot save Ringing views/);
      assert.equal(calls.length, 2);
    }
  });
}

for (const supported of [true, false]) {
  test("saved terminal views negotiate with host support " + supported, async (t) => {
    const { client, peer, calls } = await catalogViewsFixture(t);
    const owner = "a".repeat(64);
    const view = { ...savedViewFixture, filter: "terminals" };
    const listed = client.listCatalogViews();
    await until(() => calls.length === 1);
    assert.deepEqual(calls[0].params, { includeNoColor: true });
    const reply = { owner, views: [], supportsNoColor: true, supportsRename: true };
    if (supported) reply.supportsTerminalViews = true;
    peer.respond(calls[0], reply);
    const flags = supported ? { includeNoColor: true, includeTerminals: true } : { includeNoColor: true };
    if (supported) {
      await until(() => calls.length === 2);
      assert.deepEqual(calls[1].params, flags);
      peer.respond(calls[1], reply);
    }
    await listed;
    const before = calls.length;
    if (!supported) {
      await assert.rejects(client.saveCatalogView(owner, view), /cannot save Terminals/);
      assert.equal(calls.length, before);
    }
    const expected = supported ? view : savedViewFixture;
    const saved = client.saveCatalogView(owner, expected);
    await until(() => calls.length === before + 1);
    assert.deepEqual(calls.at(-1).params, { owner, view: expected, ...flags });
    peer.respond(calls.at(-1), { ...reply, views: [expected] });
    assert.deepEqual((await saved).views, [expected]);
  });
}

for (const [label, nextOwner] of [["same principal", "a"], ["different principal", "b"]]) {
  test(`an unqualified account update waits for a fresh saved-view owner (${label})`, async (t) => {
    const { client, peer, calls } = await catalogViewsFixture(t);
    const reply = (owner) => ({ owner: owner.repeat(64), accountPrincipal: true });
    const old = client.catalogViewOwner();
    peer.notify("account/updated", {});
    const current = Promise.allSettled([client.catalogViewOwner(), client.catalogViewOwner()]);
    const beforeOldReply = calls.length;
    peer.respond(calls[0], reply("a"));
    await Promise.allSettled([old]);
    await until(() => calls.length >= 2);
    peer.respond(calls[1], reply(nextOwner));
    await setImmediate();
    assert.equal(beforeOldReply, 1, "the new owner request must wait on the same socket");
    assert.deepEqual(calls.map((q) => q.method), ["web/catalogViews/owner", "web/catalogViews/owner"]);
    assert.deepEqual((await current).map((result) => result.value), [reply(nextOwner), reply(nextOwner)]);
  });
}

test("successive saved-view account changes drop queued writes and obsolete reads", async (t) => {
  const { client, peer, calls } = await catalogViewsFixture(t);
  const owner = "a".repeat(64);
  const old = client.listCatalogViews();
  const blocked = [
    client.saveCatalogView(owner, savedViewFixture),
    client.removeCatalogView(owner, savedViewFixture),
    client.renameCatalogView(owner, savedViewFixture, "Notes"),
  ];
  peer.notify("account/updated", {});
  blocked.push(client.catalogViewOwner());
  peer.notify("account/updated", {});
  const rejected = Promise.allSettled(blocked);
  const current = Promise.allSettled([client.listCatalogViews(), client.listCatalogViews()]);
  const beforeOldReply = calls.length;
  peer.respond(calls[0], { owner, views: [savedViewFixture], supportsNoColor: false });
  await Promise.allSettled([old]);
  await setImmediate();
  assert.equal(beforeOldReply, 1, "intermediate generations must not send requests");
  assert.deepEqual(calls.map((q) => q.method), ["web/catalogViews/list", "web/catalogViews/list"]);
  assert.deepEqual(calls[1].params, { includeNoColor: true });
  const fresh = { owner: "c".repeat(64), views: [], supportsNoColor: true };
  peer.respond(calls[1], fresh);
  for (const result of await rejected) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /catalog changed/);
  }
  assert.deepEqual((await current).map((result) => result.value), [fresh, fresh]);
});

test("saved-view writes run in order after a failed read, including two saves", async (t) => {
  const { client, peer, calls } = await catalogViewsFixture(t);
  const owner = "a".repeat(64);
  const views = [savedViewFixture, { ...savedViewFixture, name: "Notes" }];
  const first = assert.rejects(client.listCatalogViews(), /Temporary read failure/);
  const saves = views.map((view) => client.saveCatalogView(owner, view));
  const last = client.listCatalogViews();
  const completed = Promise.allSettled([...saves, last]);
  assert.equal(calls.length, 1);
  peer.receive({ id: calls[0].id, error: { code: -32000, message: "Temporary read failure" } });
  await first;
  for (const [index, view] of views.entries()) {
    await until(() => calls.length === index + 2);
    const call = calls[index + 1];
    assert.equal(call.method, "web/catalogViews/save");
    assert.deepEqual(call.params, { owner, view });
    peer.respond(call, { owner, views: views.slice(0, index + 1) });
  }
  await until(() => calls.length === 4);
  assert.equal(calls[3].method, "web/catalogViews/list");
  const fresh = { owner, views, supportsNoColor: true };
  peer.respond(calls[3], fresh);
  assert.deepEqual((await completed).map((result) => result.status), ["fulfilled", "fulfilled", "fulfilled"]);
  assert.deepEqual(await last, fresh);
});

test("reconnecting reads the saved-view owner on the new socket without replaying old work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { client, peer, peers, calls } = await catalogViewsFixture(t);
  const rejected = [
    assert.rejects(client.catalogViewOwner()),
    assert.rejects(client.removeCatalogView("a".repeat(64), savedViewFixture)),
  ];
  peer.close();
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && client.state.connection === "connected");
  const current = client.catalogViewOwner();
  await until(() => calls.length === 2);
  assert.deepEqual(calls.map((q) => q.method), ["web/catalogViews/owner", "web/catalogViews/owner"]);
  assert(peers[1].messages.includes(calls[1]));
  peer.respond(calls[0], { owner: "a".repeat(64), accountPrincipal: true });
  const fresh = { owner: "b".repeat(64), accountPrincipal: true };
  peers[1].respond(calls[1], fresh);
  assert.deepEqual(await current, fresh);
  await Promise.all(rejected);
});

test("quota expiry never promises replenishment, even with unsupported reads", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: 1_800_000_000_000,
  });
  let read;
  const { client, peer } = await fixture(t, (_p, q) => {
    if (q.method === quotaMethod) {
      read = q;
      return true;
    }
  });
  let waiting = client.refreshAccountRateLimits();
  peer.respond(read, {
    rateLimits: limits(
      quota(80, 300, Date.now() / 1000 + 2),
      quota(75, 10080),
      null,
    ),
  });
  await waiting;
  t.mock.timers.tick(2100);
  assert.equal(client.state.rateLimits.primary, null);
  assert.equal(client.state.rateLimits.secondary.usedPercent, 75);
  t.mock.timers.tick(60_000);
  waiting = client.refreshAccountRateLimits();
  peer.receive({
    id: read.id,
    error: { code: -32601, message: "Unsupported" },
  });
  await waiting;
  t.mock.timers.tick(15 * 60_000);
  assert.equal(client.state.rateLimits, null);
  assert.deepEqual(client.state.accountRateLimits, []);
  await client.refreshAccountRateLimits();
  assert.equal(peer.messages.filter((q) => q.method === quotaMethod).length, 2);
});

test("competing async answers stay retryable while another writer checks and display no unconfirmed choice", async (t) => {
  const source = {
    ...assistant("call", "Which?"),
    questions: [{ title: "Which?" }],
    delivery: "async",
  };
  let send;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("main"),
        initialTurnsPage: page([turn("t", [source])]),
      });
    else if (q.method === "turn/start") send = q;
    else return;
    return true;
  });
  await client.openThread("main");
  const id = JSON.stringify(["request_user_input_async", "call", 0]);
  const reply = () => client.answerAsyncQuestion("main", "t", id, "Option");
  const first = reply();
  assert.equal(send.params.webQuestionTurnId, "t");
  peer.receive({
    id: send.id,
    error: {
      code: -32600,
      message: "Another answer is awaiting confirmation",
      data: { reason: "asyncQuestionPending" },
    },
  });
  await assert.rejects(first, /awaiting/);
  assert(!client.state.submittedQuestions.has(id));
  assert(!client.state.unconfirmedQuestions.has(id));
  const retry = reply();
  peer.receive({
    id: send.id,
    error: {
      code: -32600,
      message: "Already accepted",
      data: { reason: "asyncQuestionClaimed" },
    },
  });
  await assert.rejects(retry, /accepted/);
  assert(client.state.unconfirmedQuestions.has(id));
  assert(!client.state.submittedQuestions.has(id));
  await assert.rejects(reply(), /already/);
});

test("async answers target the original turn and are confirmed only by acceptance or native history", async (t) => {
  const source = {
    id: "choices",
    type: "agentMessage",
    delivery: "async",
    text: "",
    questions: [
      { title: "Which?", options: ["$literal", "Other"] },
      { title: "Notes?" },
    ],
  };
  const key = (i) => JSON.stringify(["request_user_input_async", source.id, i]);
  const sends = [];
  let state = "inProgress";
  let echo = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {
        thread: row(q.params.threadId, 1, {
          canAcceptDirectInput: q.params.threadId !== "reader",
        }),
        initialTurnsPage: page([
          { id: "original", status: state, items: [source, ...echo] },
        ]),
      });
      return true;
    }
    if (["turn/start", "turn/steer"].includes(q.method)) {
      sends.push(q);
      return true;
    }
  });
  await client.openThread("main");
  const answer = (id, i, value) =>
    client.answerAsyncQuestion(id, "original", key(i), value);
  await assert.rejects(answer("wrong", 0, "Other"), /session/);
  await assert.rejects(answer("main", 0, "\n"), /answer/);
  const oldSet = client.state.submittedQuestions;
  const sent = answer("main", 0, "$literal");
  await assert.rejects(answer("main", 0, "Other"), /already/);
  assert.equal(client.state.submittedQuestions.size, 0);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].method, "turn/steer");
  assert.equal(sends[0].params.expectedTurnId, "original");
  assert.equal(sends[0].params.threadId, "main");
  assert.deepEqual(
    sends[0].params.input.map((i) => i.type),
    ["text"],
  );
  const content = sends[0].params.input;
  assert.deepEqual(JSON.parse(content[0].text.split("\n")[1]), [
    { answer: "$literal", question: "Which?", questionItemId: key(0) },
  ]);
  assert.equal(
    peer.messages.some((q) => q.method === "skills/list"),
    false,
  );
  peer.respond(sends[0], {});
  assert(
    client.state.submittedQuestions.has(key(0)),
    "confirmation is applied at its wire frame",
  );
  await sent;
  assert.equal(oldSet.size, 0);
  assert(client.state.submittedQuestions.has(key(0)));
  await assert.rejects(answer("main", 0, "again"), /already/);
  peer.notify("turn/started", {
    threadId: "main",
    turn: { id: "other", status: "inProgress", items: [] },
  });
  await assert.rejects(answer("main", 1, "later"), /after the current turn/);
  peer.notify("turn/completed", {
    threadId: "main",
    turn: { id: "other", status: "completed", items: [] },
  });
  const rejected = answer("main", 1, "draft");
  assert.equal(sends[1].method, "turn/start");
  peer.receive({
    id: sends[1].id,
    error: { code: -32602, message: "Not accepted" },
  });
  await assert.rejects(rejected, /Not accepted/);
  const otherText = sends[1].params.input[0].text.replace(
    '"draft"',
    '"From another client"',
  );
  echo = [
    {
      type: "userMessage",
      id: "external",
      content: [{ type: "text", text: otherText }],
    },
  ];
  peer.notify("item/completed", {
    threadId: "main",
    turnId: "original",
    item: echo[0],
  });
  await assert.rejects(answer("main", 1, "again"), /already/);
  state = "completed";
  await client.openThread("reader");
  await assert.rejects(answer("reader", 1, "x"), /read-only/);
  await client.openThread("main");
  await assert.rejects(answer("main", 1, "again"), /already/);
  assert.equal(sends.length, 2);
});

test("unconfirmed question delivery is never resent and a fresh writable snapshot permits a manual retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const prompt = {
    type: "agentMessage",
    id: "q",
    text: "",
    questions: [{ title: "Proceed?" }],
  };
  const key = JSON.stringify(["request_user_input_async", "q", 0]);
  const sends = [];
  const history = page([turn("t", [prompt])]);
  let suspend, writerBusy = false;
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      if (writerBusy) {
        p.receive({ id: q.id, error: { message: "thread main already has an active writer" } });
        return true;
      }
      const reply = () =>
        p.respond(q, {
          thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
          initialTurnsPage: history,
        });
      if (q.params.threadId === "hold") suspend = reply;
      else reply();
      return true;
    }
    if (q.method === "thread/read") {
      p.respond(q, { thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }) });
      return true;
    }
    if (q.method === "thread/turns/list") {
      p.respond(q, history);
      return true;
    }
    if (q.method === "turn/start") {
      sends.push(q);
      return true;
    }
  });
  await client.openThread("main");
  const answer = () => client.answerAsyncQuestion("main", "t", key, "Yes");
  const first = answer();
  peer.close();
  await assert.rejects(first, /closed/);
  assert.equal(client.state.submittedQuestions.size, 0);
  assert(client.state.unconfirmedQuestions.has(key));
  writerBusy = true;
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && client.waitingForWriter);
  assert(client.state.unconfirmedQuestions.has(key));
  await client.reopenSavedHistory();
  assert(client.state.unconfirmedQuestions.has(key));
  assert.equal(sends.length, 1);
  writerBusy = false;
  t.mock.timers.tick(4000);
  await until(() => !client.showingSavedHistory && client.state.thread?.canAcceptDirectInput);
  assert.equal(client.state.unconfirmedQuestions.size, 0);
  assert.equal(sends.length, 1);
  const again = answer();
  peers[1].respond(sends[1], {});
  await again;
  const selecting = client.openThread("hold");
  await until(() => suspend);
  await assert.rejects(answer(), /connect/);
  suspend();
  await selecting;
  assert.equal(client.state.submittedQuestions.size, 0);
  assert.equal(sends.length, 2);
});

test("a direct session paints history before its background catalog, unless the resume stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const stalled of [false, true]) {
    let resume, afterPaint;
    const peer = new Peer((p, q) => {
      if (q.method !== "thread/resume") return;
      resume = () => p.respond(q, {
        thread: row("linked"),
        initialTurnsPage: page([turn("visible")]),
      });
      return true;
    });
    const client = createAgentClient({
    handshake,
      connect: () => peer, onChange() {},
      scheduleHistory(read) { afterPaint = read; },
    });
    t.after(() => client.close());
    await client.openThread("linked");
    client.start();
    peer.open();
    await until(() => resume);
    const requests = () => peer.messages.filter(q => q.method === "thread/list").length;
    assert.equal(requests(), 0);
    if (stalled) {
      t.mock.timers.tick(4000);
      await until(() => requests() > 0);
    }
    resume();
    await until(() => afterPaint);
    assert.equal(client.state.turns[0]?.id, "visible");
    const beforePaint = requests();
    if (!stalled) assert.equal(beforePaint, 0);
    afterPaint();
    await until(() => client.state.catalogStatus === "ready");
    if (stalled) assert.equal(requests(), beforePaint);
    else assert(requests() > 0);
    client.close();
  }
});

const unread = (revision, turnId = "result") => ({
  firstUnread: { type: "turn", turnId },
  revision,
});

test("catalog receipts follow the daemon while old list and selected metadata requests finish", async (t) => {
  const lists = [];
  let metadata;
  const first = unread("v1");
  const second = unread("v2");
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list") lists.push(q);
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([turn("result")]),
      });
    else if (q.method === "thread/read") metadata = q;
    else return;
    return true;
  });
  await until(() => lists.length === 2);
  const listing = {
    ...page([row("a"), row("other")]),
    readStates: { a: first, other: { revision: "incomplete" } },
  };
  for (const q of lists.splice(0)) peer.respond(q, listing);
  const catalogReceipt = (id) =>
    client.state.threads.find((r) => r.id === id)?.readState;
  await until(() => catalogReceipt("a"));
  assert.deepEqual(catalogReceipt("a"), first);
  assert.equal(catalogReceipt("other"), undefined);
  await client.openThread("a");
  await until(() => metadata);
  const polling = client.refresh();
  assert.equal(lists.length, 2);
  peer.notify("thread/readState/changed", { threadId: "a", readState: second });
  peer.respond(metadata, { thread: row("a"), readState: first });
  for (const q of lists.splice(0)) peer.respond(q, listing);
  await polling;
  assert.deepEqual(client.state.thread.readState, second);
  assert.deepEqual(catalogReceipt("a"), second);
  await client.openThread("other");
  assert.equal(client.state.thread.readState, undefined);
  assert.equal(await client.acknowledgeRead("a", "v2"), null);
  assert.ok(!peer.messages.some((m) => m.method === "thread/readState/update"));
});

test("manual catalog marks keep the observed revision and do not disturb the attached session", async (t) => {
  const target = "00000000-0000-4000-8000-000000000001",
    other = "00000000-0000-4000-8000-000000000002";
  const initial = { revision: "original", firstUnread: null },
    manual = { revision: "mark", firstUnread: { type: "threadStart" } };
  const receipts = { [target]: initial, [other]: initial };
  let write;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list")
      p.respond(q, {
        ...page([row(target), row(other)]),
        readStates: receipts,
      });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([turn("result")]),
      });
    else if (q.method === "thread/read")
      p.respond(q, {
        thread: row(q.params.threadId),
        readState: receipts[q.params.threadId],
      });
    else if (
      q.method === "web/catalog/readState/update" ||
      q.method === "thread/readState/update"
    )
      write = q;
    else return;
    return true;
  });
  const current = () =>
    client.state.threads.find((t) => t.id === target)?.readState;
  const push = (r) => {
    receipts[target] = r;
    peer.notify("thread/readState/changed", { threadId: target, readState: r });
  };
  await until(() => current());
  await client.openThread(other);
  const first = client.markCatalogRead(target, "unread", "original");
  assert.equal(write.method, "web/catalog/readState/update");
  assert.deepEqual(write.params, {
    threadId: target,
    operation: { type: "unread" },
    expectedRevision: "original",
  });
  await assert.rejects(
    client.markCatalogRead(target, "unread", "original"),
    /pending/,
  );
  push(manual);
  const newer = unread("newer");
  push(newer);
  peer.respond(write, { readState: manual });
  assert.deepEqual(await first, manual);
  assert.deepEqual(current(), newer);
  assert.equal(client.state.selectedId, other);
  assert(
    !peer.messages.some(
      (q) => q.method === "thread/resume" && q.params.threadId === target,
    ),
  );
  await assert.rejects(
    client.markCatalogRead(target, "read", "mark"),
    /changed/,
  );
  const conflict = client.markCatalogRead(target, "read", "newer");
  const latest = unread("latest");
  peer.receive({
    id: write.id,
    error: {
      code: -32600,
      message: "changed",
      data: { reason: "readStateConflict", readState: latest },
    },
  });
  await assert.rejects(conflict, /Reopen the session menu/);
  assert.deepEqual(current(), latest);
  assert.equal(
    peer.messages.filter((q) => q.method === "web/catalog/readState/update")
      .length,
    2,
  );
  const stale = client.markCatalogRead(target, "read", "latest");
  peer.notify("account/updated", {});
  peer.respond(write, { readState: initial });
  await assert.rejects(stale, /catalog changed/);
  push(initial);
  await client.openThread(target);
  await until(() => client.state.thread?.readState?.revision === "original");
  const visibleConflict = client.markCatalogRead(target, "unread", "original");
  const newerResult = unread("visible-conflict");
  peer.receive({
    id: write.id,
    error: {
      code: -32600,
      message: "changed",
      data: { reason: "readStateConflict", readState: newerResult },
    },
  });
  await assert.rejects(visibleConflict, /Reopen the session menu/);
  assert.equal(await client.acknowledgeRead(target, "visible-conflict"), null);
  push(initial);
  const foreground = client.markCatalogRead(target, "unread", "original");
  push(manual);
  assert.equal(await client.acknowledgeRead(target, "mark"), null);
  peer.respond(write, { readState: manual });
  await foreground;
  assert.equal(await client.acknowledgeRead(target, "mark"), null);
  await client.openThread(other);
  await client.openThread(target);
  await until(() => client.state.thread?.readState?.revision === "mark");
  const seen = client.acknowledgeRead(target, "mark");
  assert.equal(write.method, "thread/readState/update");
  peer.respond(write, { readState: initial });
  await seen;
});

test("acknowledges the visible revision once and keeps a later push across a late success", async (t) => {
  let request;
  const second = unread("v2");
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/resume")
        p.respond(q, {
          thread: row("a"),
          initialTurnsPage: page([turn("result")]),
        });
      else if (q.method === "thread/read")
        p.respond(q, { thread: row("a"), readState: unread("v1") });
      else if (q.method === "thread/readState/update") request = q;
      else return;
      return true;
    },
    { singleThreadId: "a" },
  );
  await until(() => client.state.thread?.readState);
  const writing = client.acknowledgeRead("a", "v1");
  assert.deepEqual(request.params, {
    threadId: "a",
    expectedRevision: "v1",
    operation: { type: "read" },
  });
  assert.equal(await client.acknowledgeRead("a", "v1"), null);
  const read = { revision: "read", firstUnread: null };
  peer.notify("thread/readState/changed", { threadId: "a", readState: read });
  peer.notify("thread/readState/changed", { threadId: "a", readState: second });
  peer.respond(request, { readState: read });
  assert.deepEqual(await writing, { readState: read, conflict: false });
  assert.deepEqual(client.state.thread.readState, second);
  assert.equal(await client.acknowledgeRead("a", "v1"), null);
  assert.ok(!peer.messages.some((m) => m.method === "thread/list"));
  const beforeArchive = client.acknowledgeRead("a", "v2");
  peer.notify("thread/archived", { threadId: "a" });
  peer.respond(request, { readState: read });
  assert.equal(await beforeArchive, null);
  assert.equal(client.state.thread, null);
});

test("a conflict preserves the newer result until a new view and replay-only snapshots keep their observed revision", async (t) => {
  const first = unread("old");
  const recent = unread("new", "new-result");
  let snapshot = first,
    frozen = false,
    request;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list")
      p.respond(q, { ...page([row("a")]), readStates: { a: snapshot } });
    else if (q.method === "thread/resume" && frozen)
      p.receive({ id: q.id, error: { message: "External writer" } });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("a"),
        initialTurnsPage: page([turn("result")]),
      });
    else if (q.method === "thread/read")
      p.respond(q, { thread: row("a"), readState: snapshot });
    else if (q.method === "thread/readState/update") request = q;
    else return;
    return true;
  });
  const conflict = () =>
    peer.receive({
      id: request.id,
      error: {
        code: -32600,
        message: "read state changed",
        data: { reason: "readStateConflict", readState: recent },
      },
    });
  for (const isFrozen of [false, true]) {
    frozen = isFrozen;
    await client.openThread("a");
    await until(() => client.state.thread?.readState?.revision === "old");
    assert.equal(client.state.readConflictRevision, null);
    const writing = client.acknowledgeRead("a", "old");
    conflict();
    assert.deepEqual(await writing, { conflict: true, readState: recent });
    assert.deepEqual(client.state.threads[0].readState, recent);
    assert.deepEqual(client.state.thread.readState, isFrozen ? first : recent);
    const suppressed = client.state.thread.readState.revision;
    assert.equal(client.state.readConflictRevision, suppressed);
    assert.equal(await client.acknowledgeRead("a", suppressed), null);
  }
  const another = unread("latest", "latest-result");
  peer.notify("thread/readState/changed", {
    threadId: "a",
    readState: another,
  });
  assert.deepEqual(client.state.threads[0].readState, another);
  assert.deepEqual(client.state.thread.readState, first);
  assert.equal(await client.acknowledgeRead("a", "latest"), null);
  snapshot = another;
  await client.openThread("a");
  assert.deepEqual(client.state.thread.readState, another);
  assert.equal(client.state.readConflictRevision, null);
  const write = client.acknowledgeRead("a", "latest");
  const read = { firstUnread: null, revision: "read" };
  peer.respond(request, { readState: read });
  assert.deepEqual(await write, { conflict: false, readState: read });
  assert.deepEqual(client.state.thread.readState, read);
});

test("reconnect to a daemon without receipts drops previous badges and never acknowledges them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let supported = true;
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("a"),
        initialTurnsPage: page([turn("result")]),
      });
    else if (q.method === "thread/read")
      p.respond(q, {
        thread: row("a"),
        ...(supported && { readState: unread("old") }),
      });
    else if (q.method === "thread/list")
      p.respond(q, {
        ...page([row("a")]),
        ...(supported && { readStates: { a: unread("old") } }),
      });
    else return;
    return true;
  });
  await client.openThread("a");
  await until(
    () => client.state.thread?.readState && client.state.threads[0]?.readState,
  );
  supported = false;
  peer.close();
  assert.equal(client.state.thread.readState, undefined);
  assert.equal(client.state.threads[0].readState, undefined);
  t.mock.timers.tick(2000);
  await until(
    () =>
      peers[1]?.messages.some((q) => q.method === "thread/read") &&
      !client.state.loadingThread,
  );
  assert.equal(client.state.thread.readState, undefined);
  assert.equal(client.state.threads[0].readState, undefined);
  assert.equal(await client.acknowledgeRead("a", "old"), null);
});

test("a read-only view freezes its revision before requesting the transcript", async (t) => {
  let metadata, history;
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/resume")
        p.receive({ id: q.id, error: { message: "External writer" } });
      else if (q.method === "thread/read") metadata = q;
      else if (q.method === "thread/turns/list") history = q;
      else return;
      return true;
    },
    { singleThreadId: "a" },
  );
  await until(() => metadata);
  assert.equal(history, undefined);
  peer.respond(metadata, { thread: row("a"), readState: unread("v1") });
  await until(() => history);
  peer.notify("thread/readState/changed", {
    threadId: "a",
    readState: unread("v2", "later"),
  });
  peer.respond(history, page([turn("result")]));
  await until(() => !client.state.loadingThread);
  assert.deepEqual(client.state.thread.readState, unread("v1"));
  assert.equal(await client.acknowledgeRead("a", "v2"), null);
  peer.notify("item/agentMessage/delta", {
    threadId: "a",
    turnId: "later",
    itemId: "later-result",
    delta: "Unseen reply",
  });
  peer.notify("turn/completed", { threadId: "a", turn: turn("later") });
  assert.deepEqual(
    client.state.turns.map((t) => t.id),
    ["result"],
  );
});

test("the latest selected thread can attach while a slow previous resume is outstanding", async (t) => {
  let stale;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    if (q.params.threadId === "slow") stale = q;
    else
      p.respond(q, {
        thread: row("wanted"),
        initialTurnsPage: page([turn("wanted-turn")]),
      });
    return true;
  });
  const first = client.openThread("slow");
  await until(() => stale);
  const next = client.openThread("wanted");
  await setImmediate();
  const active = client.state.thread?.id;
  peer.respond(stale, {
    thread: row("slow"),
    initialTurnsPage: page([turn("stale-turn")]),
  });
  await Promise.all([first, next]);
  assert.equal(active, "wanted");
  assert.equal(client.state.turns[0].id, "wanted-turn");
  assert.ok(
    peer.messages.some(
      (q) => q.method === "thread/unsubscribe" && q.params.threadId === "slow",
    ),
  );
});

test("attachment shows the newest live turn first and fills in the original recent history afterward", async (t) => {
  let initial, older;
  const turns = Array.from({ length: 11 }, (_, i) =>
    turn(`t${10 - i}`, [assistant(`a${10 - i}`, `Reply ${10 - i}`)]),
  );
  turns[0].status = "inProgress";
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      initial = q.params.initialTurnsPage.limit;
      p.respond(q, {
        thread: row("one"),
        initialTurnsPage: page(turns.slice(0, initial), `after-${initial}`),
      });
    } else if (q.method === "thread/turns/list" && q.params.cursor) older = q;
    else if (q.method === "turn/steer") p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  assert.equal(initial, 1);
  assert.equal(client.state.loadingThread, false);
  assert.deepEqual(
    client.state.turns.map((value) => value.id),
    ["t10"],
  );
  assert.equal(client.state.activeTurnId, "t10");
  await client.send("continue");
  await until(() => older);
  assert.equal(older.params.cursor, "after-1");
  assert.equal(older.params.limit, 7);
  peer.notify("item/agentMessage/delta", {
    threadId: "one",
    turnId: "t10",
    itemId: "a10",
    delta: " live",
  });
  peer.respond(older, page(turns.slice(1, 8), "after-8"));
  await until(() => client.state.turns.length === 8);
  assert.deepEqual(
    client.state.turns.map((value) => value.id),
    turns
      .slice(0, 8)
      .toReversed()
      .map((value) => value.id),
  );
  assert.equal(client.state.turns.at(-1).items[0].text, "Reply 10 live");
  assert.equal(client.state.hasOlderTurns, true);
});

function legacyViewer(wrap) {
  return { ...DEFAULT_VIEWER, desktopViewerWrap: wrap, mobileViewerWrap: wrap };
}

const visibleHeaders = {
  installationName: "",
  slackRecipients: [],
  resourceMounts: ["/"],
  desktopHeader: DEFAULT_HEADER,
  mobileHeader: DEFAULT_HEADER,
};

test("recipient preferences preserve exact names and reject malformed lists", async (t) => {
  let stored = { colorScheme: "dark", palette: "classic" };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/preferences/update") return;
    stored = { ...stored, ...q.params };
    p.respond(q, stored);
    return true;
  });
  assert.deepEqual(client.state.preferences.slackRecipients, []);
  const names = ["@Morgan", "#project", "Renée  Li", "@morgan"];
  await client.updatePreferences({
    slackRecipients: ["  @Morgan", "#project", "", "Renée  Li\u2002", "@Morgan", "@morgan"],
  });
  assert.deepEqual(stored.slackRecipients, names);
  assert.deepEqual(client.state.preferences.slackRecipients, names);
  for (const invalid of [null, "Studio", [1], ["a\nb"], ["a\u2029b"], ["\tname"], ["\udc00"]]) {
    await assert.rejects(client.updatePreferences({ slackRecipients: invalid }), /one line/);
    peer.notify("web/preferences/changed", { ...stored, slackRecipients: invalid });
    assert.deepEqual(client.state.preferences.slackRecipients, names);
    assert.match(client.state.preferencesError, /one line/);
  }
  assert.equal(peer.messages.filter((q) => q.method === "web/preferences/update").length, 1);
  peer.notify("web/preferences/changed", { ...stored, slackRecipients: ["  #west ", "#west"] });
  assert.deepEqual(client.state.preferences.slackRecipients, ["#west"]);
  await client.updatePreferences({ slackRecipients: [] });
  assert.deepEqual(client.state.preferences.slackRecipients, []);
  assert.equal(client.state.preferences.palette, "classic");
});

test("installation names round-trip as a single shared preference", async (t) => {
  let stored = { colorScheme: "light", palette: "classic" };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/preferences/update")
      stored = { ...stored, ...q.params };
    else if (q.method !== "web/preferences/get") return;
    p.respond(q, stored);
    return true;
  });
  assert.equal(client.state.preferences.installationName, "");
  const title = "🌵".repeat(64);
  await client.updatePreferences({ installationName: `  ${title}\u2002` });
  assert.equal(client.state.preferences.installationName, title);
  assert.equal(stored.installationName, title);
  const writes = () =>
    peer.messages.filter((q) => q.method === "web/preferences/update").length;
  for (const invalid of [
    title + "x",
    null,
    4,
    ["x"],
    "a\r\nb",
    "x\u2029y",
    "\tx",
    "\udc00",
  ]) {
    await assert.rejects(
      client.updatePreferences({ installationName: invalid }),
      /one line of up to 64/,
    );
    peer.notify("web/preferences/changed", {
      ...stored,
      installationName: invalid,
    });
    assert.equal(client.state.preferences.installationName, title);
    assert.match(client.state.preferencesError, /control characters/);
  }
  assert.equal(writes(), 1);
  peer.notify("web/preferences/changed", {
    ...stored,
    installationName: "  Studio & <Lab>  ",
  });
  assert.equal(client.state.preferences.installationName, "Studio & <Lab>");
  assert.equal(client.state.preferencesError, null);
  await client.updatePreferences({ installationName: " " });
  assert.equal(client.state.preferences.installationName, "");
  assert.equal(client.state.preferences.palette, "classic");
});

test("session colors accept sparse updates and keep the previous map on invalid notifications", async (t) => {
  const id = "12345678-aaaa-4000-8000-000000000001";
  const base = { colorScheme: "dark", palette: "github" };
  const colors = { [id]: "rose" };
  const { client, peer } = await fixture(t, (p, req) => {
    if (req.method !== "web/preferences/update") return;
    p.respond(
      req,
      req.params.sessionColors[id] === null
        ? base
        : { ...base, sessionColors: colors },
    );
    return true;
  });
  await client.updatePreferences({ sessionColors: colors });
  assert.deepEqual(client.state.preferences.sessionColors, colors);
  peer.notify("web/preferences/changed", {
    ...base,
    sessionColors: { [id]: "teal" },
  });
  assert.equal(client.state.preferences.sessionColors[id], "teal");
  for (const invalid of [
    [],
    null,
    { bad: "blue" },
    { [id]: "chartreuse" },
    { [id]: null },
  ]) {
    peer.notify("web/preferences/changed", { ...base, sessionColors: invalid });
    assert.match(client.state.preferencesError, /invalid appearance/);
    assert.equal(client.state.preferences.sessionColors[id], "teal");
  }
  await assert.rejects(
    client.updatePreferences({ sessionColors: { [id]: "chartreuse" } }),
    /valid session and color/,
  );
  await client.updatePreferences({ sessionColors: { [id]: null } });
  assert.equal(client.state.preferences.sessionColors, undefined);
  assert.equal(client.state.preferencesError, null);
  assert.deepEqual(
    peer.messages
      .filter((m) => m.method === "web/preferences/update")
      .map((m) => m.params),
    [{ sessionColors: colors }, { sessionColors: { [id]: null } }],
  );
});

test("session color display validates updates and defaults to a marker on legacy bridges", async (t) => {
  const id = "12345678-aaaa-4000-8000-000000000001";
  const base = {
    colorScheme: "dark",
    palette: "github",
    sessionColors: { [id]: "rose" },
  };
  const writes = [];
  const { client, peer } = await fixture(t, (p, req) => {
    if (req.method === "web/preferences/get") p.respond(req, base);
    else if (req.method === "web/preferences/update") {
      writes.push(req.params);
      p.respond(
        req,
        req.params.sessionColorStyle === "marker"
          ? base
          : { ...base, ...req.params },
      );
    } else return;
    return true;
  });
  assert.equal(client.state.preferences.sessionColorStyle, undefined);
  const tint = { sessionColorStyle: "background" };
  await client.updatePreferences(tint);
  assert.equal(client.state.preferences.sessionColorStyle, "background");
  for (const invalid of [null, [], "Background", { marker: null }]) {
    await assert.rejects(
      client.updatePreferences({ sessionColorStyle: invalid }),
      /marker or background/,
    );
    peer.notify("web/preferences/changed", {
      ...base,
      palette: "classic",
      sessionColorStyle: invalid,
    });
    assert.match(client.state.preferencesError, /invalid appearance/);
    assert.equal(client.state.preferences.sessionColorStyle, "background");
    assert.equal(client.state.preferences.palette, base.palette);
  }
  peer.notify("web/preferences/changed", {
    ...base,
    sessionColorStyle: "marker",
  });
  assert.equal(client.state.preferences.sessionColorStyle, "marker");
  const reset = { sessionColorStyle: "marker" };
  await client.updatePreferences(reset);
  assert.equal(client.state.preferences.sessionColorStyle, undefined);
  assert.deepEqual(client.state.preferences.sessionColors, base.sessionColors);
  assert.deepEqual(writes, [tint, reset]);
});

test("normalizes each device's sparse header settings and rejects invalid notifications atomically", async (t) => {
  const base = { colorScheme: "light", palette: "github" };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/preferences/get") p.respond(q, base);
    else if (q.method === "web/preferences/update") {
      assert.deepEqual(q.params, { mobileHeader: { usageWeekly: false } });
      p.respond(q, {
        ...base,
        desktopHeader: { directory: false },
        mobileHeader: { usageWeekly: false },
      });
    } else return;
    return true;
  });
  assert.deepEqual(
    Object.keys(DEFAULT_HEADER).sort(),
    [
      "activity",
      "usage5h",
      "usageWeekly",
      "usageSpend",
      "resources",
      "connection",
      "status",
      "directory",
      "model",
      "effort",
      "context",
      "permissions",
    ].sort(),
  );
  assert.ok(Object.values(DEFAULT_HEADER).every((value) => value === true));
  assert.deepEqual(client.state.preferences.desktopHeader, DEFAULT_HEADER);
  assert.deepEqual(client.state.preferences.mobileHeader, DEFAULT_HEADER);
  await client.updatePreferences({ mobileHeader: { usageWeekly: false } });
  const saved = client.state.preferences;
  assert.deepEqual(saved.desktopHeader, {
    ...DEFAULT_HEADER,
    directory: false,
  });
  assert.deepEqual(saved.mobileHeader, {
    ...DEFAULT_HEADER,
    usageWeekly: false,
  });
  for (const invalid of [
    null,
    [],
    true,
    { unexpected: true },
    { model: "false" },
    { status: 0 },
    { usage5h: null },
  ]) {
    peer.notify("web/preferences/changed", {
      ...base,
      desktopHeader: { context: false },
      mobileHeader: invalid,
    });
    assert.equal(client.state.preferences, saved);
    assert.match(client.state.preferencesError, /invalid appearance/);
  }
  peer.notify("web/preferences/changed", {
    ...base,
    mobileHeader: { usage5h: false, model: false },
  });
  assert.deepEqual(client.state.preferences.desktopHeader, DEFAULT_HEADER);
  assert.deepEqual(client.state.preferences.mobileHeader, {
    ...DEFAULT_HEADER,
    usage5h: false,
    model: false,
  });
  assert.equal(client.state.preferencesError, null);
});

test("loads the host appearance, follows changes and reloads it on reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let stored = {
    colorScheme: "light",
    palette: "classic",
    activityGroups: "expanded",
    ...visibleHeaders,
    desktopActivityGroups: "expanded",
    mobileActivityGroups: "expanded",
    copyFormat: "markdown",
    sessionListWidth: 480,
    diffLayout: "split",
    diffWrap: true,
    ...legacyViewer(true),
  };
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (q.method === "web/preferences/update") {
      assert.deepEqual(Object.keys(q.params), ["palette"]);
      stored = { ...stored, ...q.params };
    } else if (q.method !== "web/preferences/get") return;
    p.respond(q, stored);
    return true;
  });
  assert.deepEqual(client.state.preferences, stored);
  for (const palette of [
    "github",
    "aurora",
    "ember",
    "lagoon",
    "velvet",
    "github-dimmed",
    "github-contrast",
    "catppuccin",
    "nord",
    "solarized",
    "tokyo-night",
    "codex",
    "bright",
    "classic",
  ]) {
    await client.updatePreferences({ palette });
    assert.deepEqual(client.state.preferences, {
      colorScheme: "light",
      palette,
      activityGroups: "expanded",
      ...visibleHeaders,
      desktopActivityGroups: "expanded",
      mobileActivityGroups: "expanded",
      copyFormat: "markdown",
      sessionListWidth: 480,
      diffLayout: "split",
      diffWrap: true,
      ...legacyViewer(true),
    });
  }
  stored = {
    colorScheme: "dark",
    palette: "catppuccin",
    activityGroups: "collapsed",
    ...visibleHeaders,
    desktopActivityGroups: "collapsed",
    mobileActivityGroups: "collapsed",
    copyFormat: "raw",
    diffLayout: "unified",
    diffWrap: false,
    ...legacyViewer(false),
  };
  peer.notify("web/preferences/changed", stored);
  assert.deepEqual(client.state.preferences, stored);
  peer.close();
  stored = {
    colorScheme: "system",
    palette: "github",
    activityGroups: "auto",
    ...visibleHeaders,
    desktopActivityGroups: "expanded",
    mobileActivityGroups: "collapsed",
    copyFormat: "markdown",
    diffLayout: "auto",
    diffWrap: false,
    ...legacyViewer(false),
  };
  t.mock.timers.tick(2000);
  await until(() => client.state.connection === "connected");
  assert.equal(peers.length, 2);
  assert.deepEqual(client.state.preferences, stored);
  peer.notify("web/preferences/changed", {
    colorScheme: "dark",
    palette: "classic",
  });
  assert.deepEqual(client.state.preferences, stored);
});

test("keeps host preference errors separate from the catalog and applies only confirmed saves", async (t) => {
  let repaired = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/preferences/get" && !repaired)
      p.receive({
        id: q.id,
        error: { message: "Preference file is unreadable" },
      });
    else if (q.method === "web/preferences/update")
      p.receive({ id: q.id, error: { message: "Disk full" } });
    else return;
    return true;
  });
  await until(() => client.state.preferencesError?.includes("unreadable"));
  assert.equal(client.state.preferences, null);
  assert.equal(client.state.error, null);
  repaired = true;
  await client.loadPreferences();
  const saved = {
    colorScheme: "system",
    palette: "bright",
    activityGroups: "auto",
    ...visibleHeaders,
    desktopActivityGroups: "expanded",
    mobileActivityGroups: "collapsed",
    copyFormat: "raw",
    diffLayout: "auto",
    diffWrap: false,
    ...DEFAULT_VIEWER,
  };
  assert.deepEqual(client.state.preferences, saved);
  assert.equal(client.state.preferencesError, null);
  await assert.rejects(
    client.updatePreferences({ palette: "classic" }),
    /Disk full/,
  );
  assert.deepEqual(client.state.preferences, saved);
  peer.notify("web/preferences/changed", { palette: "classic" });
  assert.deepEqual(client.state.preferences, saved);
  assert.match(client.state.preferencesError, /invalid appearance/);
  for (const palette of [null, "githubDimmed", "github-unknown"]) {
    peer.notify("web/preferences/changed", { ...saved, palette });
    assert.deepEqual(client.state.preferences, saved);
    assert.match(client.state.preferencesError, /invalid appearance/);
  }
});

test("resolves legacy grouping by device and validates independent changes", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/preferences/update") return;
    p.respond(q, { colorScheme: "system", palette: "bright", ...q.params });
    return true;
  });
  const modes = () => [
    client.state.preferences.desktopActivityGroups,
    client.state.preferences.mobileActivityGroups,
  ];
  assert.deepEqual(modes(), ["expanded", "collapsed"]);
  await client.updatePreferences({ activityGroups: "expanded" });
  assert.deepEqual(modes(), ["expanded", "expanded"]);
  const change = (fields) =>
    peer.notify("web/preferences/changed", {
      colorScheme: "light",
      palette: "classic",
      ...fields,
    });
  change({ activityGroups: "collapsed" });
  assert.deepEqual(modes(), ["collapsed", "collapsed"]);
  change({ activityGroups: "collapsed", mobileActivityGroups: "expanded" });
  assert.deepEqual(modes(), ["collapsed", "expanded"]);
  change({
    desktopActivityGroups: "collapsed",
    mobileActivityGroups: "expanded",
  });
  assert.deepEqual(modes(), ["collapsed", "expanded"]);
  for (const invalid of [
    { activityGroups: null },
    { activityGroups: "all" },
    { desktopActivityGroups: "auto" },
    { desktopActivityGroups: false },
    { mobileActivityGroups: null },
    { mobileKeepCurrentGroupCollapsed: null },
    { desktopKeepCurrentGroupCollapsed: "true" },
    {
      desktopActivityGroups: "expanded",
      mobileActivityGroups: { expanded: null },
    },
  ]) {
    change(invalid);
    assert.match(client.state.preferencesError, /invalid appearance/);
    assert.deepEqual(modes(), ["collapsed", "expanded"]);
  }
  change({ mobileKeepCurrentGroupCollapsed: true, desktopKeepCurrentGroupCollapsed: false });
  assert.equal(client.state.preferences.mobileKeepCurrentGroupCollapsed, true);
  assert.equal(client.state.preferences.desktopKeepCurrentGroupCollapsed, false);
  await assert.rejects(client.updatePreferences({ desktopKeepCurrentGroupCollapsed: 1 }));
  change({});
  assert.deepEqual(modes(), ["expanded", "collapsed"]);
  assert.equal(client.state.preferencesError, null);
});

test("validates prompt pinning by device and preserves omitted host preferences", async (t) => {
  const base = { colorScheme: "dark", palette: "classic" };
  const saved = { ...base };
  const writes = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/preferences/update") return;
    writes.push(q.params);
    Object.assign(saved, q.params);
    p.respond(q, saved);
    return true;
  });
  const keys = ["desktopPinTurnPrompt", "mobilePinTurnPrompt"];
  for (const key of keys) assert(!Object.hasOwn(client.state.preferences, key));
  await client.updatePreferences({ mobilePinTurnPrompt: true });
  assert.equal(client.state.preferences.mobilePinTurnPrompt, true);
  assert(!Object.hasOwn(client.state.preferences, "desktopPinTurnPrompt"));
  await client.updatePreferences({ desktopPinTurnPrompt: false });
  assert.equal(client.state.preferences.desktopPinTurnPrompt, false);
  assert.equal(client.state.preferences.mobilePinTurnPrompt, true);

  const previous = client.state.preferences;
  for (const key of keys) {
    for (const value of [null, "true", 1]) {
      peer.notify("web/preferences/changed", { ...saved, [key]: value });
      assert.match(client.state.preferencesError, /invalid appearance/);
      assert.strictEqual(client.state.preferences, previous);
      await assert.rejects(client.updatePreferences({ [key]: value }), /pin/i);
    }
  }
  assert.deepEqual(writes, [
    { mobilePinTurnPrompt: true },
    { desktopPinTurnPrompt: false },
  ]);
  peer.notify("web/preferences/changed", {
    ...base,
    desktopPinTurnPrompt: true,
  });
  assert.equal(client.state.preferences.desktopPinTurnPrompt, true);
  assert(!Object.hasOwn(client.state.preferences, "mobilePinTurnPrompt"));
  peer.notify("web/preferences/changed", base);
  for (const key of keys) assert(!Object.hasOwn(client.state.preferences, key));
  assert.equal(client.state.preferencesError, null);
});

test("accepts older host widths as automatic and rejects invalid values without changing the saved size", async (t) => {
  const { client, peer } = await fixture(t);
  const base = {
    colorScheme: "dark",
    palette: "classic",
    activityGroups: "collapsed",
  };
  assert.equal(client.state.preferences.sessionListWidth, undefined);
  peer.notify("web/preferences/changed", { ...base, sessionListWidth: 240 });
  assert.equal(client.state.preferences.sessionListWidth, 240);
  for (const width of [239, 4097, 400.5, "400", true]) {
    peer.notify("web/preferences/changed", {
      ...base,
      sessionListWidth: width,
    });
    assert.match(client.state.preferencesError, /invalid appearance/);
    assert.equal(client.state.preferences.sessionListWidth, 240);
  }
  peer.notify("web/preferences/changed", { ...base, sessionListWidth: 4096 });
  assert.equal(client.state.preferences.sessionListWidth, 4096);
  peer.notify("web/preferences/changed", { ...base, sessionListWidth: null });
  assert.equal(client.state.preferences.sessionListWidth, null);
  peer.notify("web/preferences/changed", base);
  assert.deepEqual(client.state.preferences, {
    ...base,
    ...visibleHeaders,
    desktopActivityGroups: "collapsed",
    mobileActivityGroups: "collapsed",
    copyFormat: "raw",
    diffLayout: "auto",
    diffWrap: false,
    ...DEFAULT_VIEWER,
  });
});

test("defaults an omitted copy format to raw and rejects malformed formats", async (t) => {
  const other = {
    ...visibleHeaders,
    colorScheme: "dark",
    palette: "nord",
    activityGroups: "expanded",
    desktopActivityGroups: "expanded",
    mobileActivityGroups: "expanded",
    sessionListWidth: 480,
    diffLayout: "unified",
    diffWrap: true,
    ...legacyViewer(true),
  };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/preferences/get") p.respond(q, other);
    else if (q.method === "web/preferences/update") {
      assert.deepEqual(q.params, { copyFormat: "markdown" });
      p.respond(q, { ...other, ...q.params });
    } else return;
    return true;
  });
  assert.deepEqual(client.state.preferences, { ...other, copyFormat: "raw" });
  await client.updatePreferences({ copyFormat: "markdown" });
  const markdown = { ...other, copyFormat: "markdown" };
  assert.deepEqual(client.state.preferences, markdown);
  for (const copyFormat of [null, true, "html", "Markdown"]) {
    peer.notify("web/preferences/changed", { ...other, copyFormat });
    assert.match(client.state.preferencesError, /invalid appearance/);
    assert.deepEqual(client.state.preferences, markdown);
  }
  peer.notify("web/preferences/changed", other);
  assert.equal(client.state.preferencesError, null);
  assert.deepEqual(client.state.preferences, { ...other, copyFormat: "raw" });
});

test("rejects invalid font overrides without changing saved sizes or sending a patch", async (t) => {
  const { client, peer } = await fixture(t);
  const snapshot = {
    colorScheme: "system",
    palette: "github",
    desktopFontSizes: { reply: 24 },
  };
  peer.notify("web/preferences/changed", snapshot);
  const saved = client.state.preferences;
  assert.deepEqual(saved.desktopFontSizes, { reply: 24 });
  for (const key of ["desktopFontSizes", "mobileFontSizes"]) {
    for (const bad of [
      null,
      [],
      "14",
      { prompt: 25 },
      { reply: 10 },
      { other: 14.5 },
      { extra: 14 },
    ]) {
      await assert.rejects(
        client.updatePreferences({ [key]: bad }),
        /Text sizes/,
      );
      peer.notify("web/preferences/changed", { ...snapshot, [key]: bad });
      assert.equal(client.state.preferences, saved);
      assert.match(client.state.preferencesError, /invalid appearance/);
    }
    peer.notify("web/preferences/changed", {
      ...snapshot,
      [key]: { prompt: null },
    });
    assert.equal(client.state.preferences, saved);
  }
  assert.equal(
    peer.messages.filter((q) => q.method === "web/preferences/update").length,
    0,
  );
  peer.notify("web/preferences/changed", snapshot);
  assert.equal(client.state.preferencesError, null);
});

test("normalizes device viewer defaults and legacy wrap without erasing explicit choices", async (t) => {
  const { client, peer } = await fixture(t);
  const snapshot = { colorScheme: "system", palette: "classic" };
  const viewer = () =>
    Object.fromEntries(
      Object.keys(DEFAULT_VIEWER).map((key) => [
        key,
        client.state.preferences[key],
      ]),
    );
  assert.deepEqual(viewer(), {
    desktopViewerWrap: false,
    mobileViewerWrap: true,
    desktopViewerFontSize: 14,
    mobileViewerFontSize: 12,
  });
  for (const wrap of [false, true]) {
    peer.notify("web/preferences/changed", { ...snapshot, diffWrap: wrap });
    assert.deepEqual(viewer(), legacyViewer(wrap));
  }
  peer.notify("web/preferences/changed", {
    ...snapshot,
    diffWrap: false,
    mobileViewerWrap: true,
    desktopViewerFontSize: 24,
    mobileViewerFontSize: 11,
  });
  assert.deepEqual(viewer(), {
    ...DEFAULT_VIEWER,
    desktopViewerFontSize: 24,
    mobileViewerFontSize: 11,
  });
  const saved = client.state.preferences;
  for (const [key, bad] of [
    ["desktopViewerWrap", 0],
    ["mobileViewerWrap", "true"],
    ["mobileViewerWrap", null],
    ["desktopViewerFontSize", 10],
    ["desktopViewerFontSize", 12.5],
    ["desktopViewerFontSize", "14"],
    ["mobileViewerFontSize", 25],
    ["mobileViewerFontSize", false],
    ["mobileViewerFontSize", null],
  ]) {
    await assert.rejects(client.updatePreferences({ [key]: bad }), /[Vv]iewer/);
    peer.notify("web/preferences/changed", { ...snapshot, [key]: bad });
    assert.equal(client.state.preferences, saved);
    assert.match(client.state.preferencesError, /invalid appearance/);
  }
  assert.equal(
    peer.messages.filter((q) => q.method === "web/preferences/update").length,
    0,
  );
  peer.notify("web/preferences/changed", snapshot);
  assert.deepEqual(viewer(), DEFAULT_VIEWER);
  assert.equal(client.state.preferencesError, null);
});

test("font family preferences validate snapshots and reset font overrides on a supporting host", async (t) => {
  const defaults = { colorScheme: "dark", palette: "aurora", fontFamilies: {} };
  const sent = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/preferences/update") return;
    sent.push(q.params);
    p.respond(q, defaults);
    return true;
  });
  await assert.rejects(client.updatePreferences({ fontFamilies: { title: "palatino" } }), /Update the web server/);
  const custom = { ...defaults, fontFamilies: { title: "palatino", code: "mono" }, mobileViewerFontSize: 20 };
  peer.notify("web/preferences/changed", custom);
  const current = client.state.preferences;
  assert.deepEqual(current.fontFamilies, custom.fontFamilies);
  for (const bad of [null, [], "system", { other: "inter" }, { title: "unknown" }, { code: { mono: null } }]) {
    await assert.rejects(client.updatePreferences({ fontFamilies: bad }), /font family/);
    peer.notify("web/preferences/changed", { ...custom, fontFamilies: bad });
    assert.equal(client.state.preferences, current);
    assert.match(client.state.preferencesError, /appearance/);
  }
  peer.notify("web/preferences/changed", { ...custom, fontFamilies: { title: null } });
  assert.equal(client.state.preferences, current);
  const reset = { fontFamilies: { title: null, code: null }, mobileViewerFontSize: null };
  await client.updatePreferences(reset);
  assert.deepEqual(sent, [reset]);
  assert.deepEqual(client.state.preferences.fontFamilies, {});
  assert.equal(client.state.preferences.mobileViewerFontSize, DEFAULT_VIEWER.mobileViewerFontSize);
  assert.equal(client.state.preferences.palette, "aurora");
});

test("defaults missing diff options and validates saved settings and change notifications", async (t) => {
  const original = {
    colorScheme: "dark",
    palette: "nord",
    activityGroups: "expanded",
    ...visibleHeaders,
    desktopActivityGroups: "expanded",
    mobileActivityGroups: "expanded",
    copyFormat: "markdown",
    sessionListWidth: 480,
  };
  let stored = original;
  const patches = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/preferences/update") {
      patches.push(q.params);
      stored = { ...stored, ...q.params };
    } else if (q.method !== "web/preferences/get") return;
    p.respond(q, stored);
    return true;
  });
  assert.deepEqual(client.state.preferences, {
    ...original,
    diffLayout: "auto",
    diffWrap: false,
    ...DEFAULT_VIEWER,
  });
  await client.updatePreferences({ diffWrap: true });
  await client.updatePreferences({ diffLayout: "split" });
  assert.deepEqual(patches, [{ diffWrap: true }, { diffLayout: "split" }]);
  assert.deepEqual(client.state.preferences, {
    ...original,
    diffWrap: true,
    ...legacyViewer(true),
    diffLayout: "split",
  });
  for (const invalid of [
    { diffLayout: null },
    { diffLayout: "aside" },
    { diffWrap: null },
    { diffWrap: "false" },
    { diffWrap: 0 },
  ]) {
    peer.notify("web/preferences/changed", { ...stored, ...invalid });
    assert.match(client.state.preferencesError, /invalid appearance/);
    assert.deepEqual(client.state.preferences, {
      ...stored,
      ...legacyViewer(true),
    });
  }
  peer.notify("web/preferences/changed", {
    ...original,
    diffLayout: "unified",
  });
  assert.deepEqual(client.state.preferences, {
    ...original,
    diffLayout: "unified",
    diffWrap: false,
    ...DEFAULT_VIEWER,
  });
  assert.equal(client.state.preferencesError, null);
});

test("lists archived threads without adding them to the catalog and restores the chosen thread", async (t) => {
  let archived = true;
  const archivedThread = row("old", 5, { name: "Draft" });
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/list" && q.params.archived) {
      assert.equal(q.params.currentAccountOnly, true);
      assert.equal(q.params.searchTerm, undefined);
      assert.equal(q.params.useStateDbOnly, true);
      assert.equal(q.params.limit, 100);
      p.respond(q, page([archivedThread]));
    } else if (q.method === "thread/unarchive") {
      assert.deepEqual(q.params, { threadId: "old" });
      archived = false;
      p.respond(q, { thread: archivedThread });
    } else if (q.method === "thread/list") {
      p.respond(q, page(archived ? [] : [archivedThread]));
    } else return;
    return true;
  });
  assert.deepEqual((await client.listArchived(null, 100)).data, [
    archivedThread,
  ]);
  assert.equal(client.state.threads.length, 0);
  await client.restoreSession("old");
  await until(() => client.state.threads.some((thread) => thread.id === "old"));
});

test("closing an archived preview cancels its fallback search and keeps the outer page alive", async (t) => {
  const target = projectRow(17),
    first = page([{ thread: target, snippet: "sample" }], "next");
  const searches = [],
    cancels = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/loaded/list")
      p.respond(
        q,
        page(Array.from({ length: 9 }, (_, i) => projectRow(i + 1).id)),
      );
    else if (q.method === "web/catalog/loadedMembership")
      p.respond(q, { excludedThreadIds: q.params.threadIds });
    else if (q.method === "thread/list" && q.params.includedThreadIds)
      p.receive({
        id: q.id,
        error: { code: -32602, message: "Unrecognized ID filter" },
      });
    else if (q.method === "thread/search") {
      searches.push(q);
      if (searches.length === 1) p.respond(q, first);
    } else if (q.method === "thread/search/cancel") {
      cancels.push(q.params.requestId);
      p.respond(q, {});
    } else return false;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  await client.searchArchivedMessages("sample");
  const outer = client.searchArchivedMessages("sample", "next"),
    preview = new AbortController();
  const canceled = assert.rejects(
    client.readArchivedPage(target.id, null, () => true, preview.signal),
    { name: "AbortError" },
  );
  assert.deepEqual(
    searches.map((q) => q.params.cursor),
    [undefined, "next", undefined],
  );
  preview.abort();
  await canceled;
  assert.deepEqual(cancels, [searches[2].id]);
  peer.respond(searches[1], page());
  assert.deepEqual((await outer).data, []);
  assert(!peer.messages.some((q) => q.method === "thread/turns/list"));
});

test("archived preview validates the current account before and after a bounded full-text page", async (t) => {
  const target = projectRow(41);
  const calls = [];
  let archived = true;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.archived) {
      calls.push(q);
      p.respond(q, page(archived ? [target] : []));
    } else if (q.method === "thread/turns/list") {
      calls.push(q);
      p.respond(
        q,
        page(
          [
            {
              ...turn("t2", [
                user("chosen", "entire prompt"),
                { type: "reasoning", text: "private" },
                assistant("reply", "entire reply"),
                { type: "commandExecution", command: "ignored" },
              ]),
              itemsView: "full",
            },
          ],
          "previous",
        ),
      );
    } else return false;
    return true;
  });
  await client.listArchived();
  calls.length = 0;
  const result = await client.readArchivedPage(target.id);
  assert.deepEqual(
    calls.map((q) => q.method),
    ["thread/list", "thread/turns/list", "thread/list"],
  );
  for (const q of [calls[0], calls[2]]) {
    assert.deepEqual(q.params.includedThreadIds, [target.id]);
    assert.equal(q.params.archived, true);
    assert.equal(q.params.currentAccountOnly, true);
    assert.equal(q.params.useStateDbOnly, true);
    assert.equal(q.params.limit, 1);
    assert.deepEqual(q.params.sourceKinds, [
      "cli",
      "vscode",
      "exec",
      "appServer",
      "subAgent",
    ]);
  }
  assert.deepEqual(calls[1].params, {
    threadId: target.id,
    limit: 3,
    itemsView: "full",
    sortDirection: "desc",
  });
  assert.equal(result.nextCursor, "previous");
  assert.deepEqual(result.turns[0].items, [
    user("chosen", "entire prompt"),
    assistant("reply", "entire reply"),
  ]);
  const selected = client.state.selectedId;
  archived = false;
  await assert.rejects(client.readArchivedPage(target.id, "previous"), {
    code: "ARCHIVE_UNAVAILABLE",
  });
  assert.equal(client.hasArchivedSession(target.id), false);
  assert.equal(client.state.selectedId, selected);
  assert.equal(calls.filter((q) => q.method === "thread/turns/list").length, 1);
});

test("archive match pages keep repeated attempts separate and recheck the search visit", async (t) => {
  const target = projectRow(41);
  const first = { turnId: "repeat", itemId: "message", role: "assistant", turnCursor: "first attempt",
    snippet: "same", snippetMatchRange: { start: 0, end: 4 } };
  const later = { ...first, turnCursor: "later attempt" };
  let member = true, returnedCursor, hidden = false;
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      assert.equal(q.params.webArchivePreview, true);
      p.respond(q, { userAgent: "codex/0.180.0", webArchiveOccurrences: true, webArchivePreview: true });
    } else if (q.method === "thread/search") p.respond(q, page([{ thread: target, snippet: "same" }]));
    else if (q.method === "thread/list" && q.params.archived) {
      calls.push(q.method);
      p.respond(q, page(member ? [target] : []));
    } else if (q.method === "web/archive/searchOccurrences") {
      calls.push(q.method);
      assert.deepEqual(q.params, { threadId: target.id, searchTerm: "same", cursor: q.params.cursor, limit: 25 });
      p.respond(q, q.params.cursor === null ? page([first], "next") : page([later]));
    } else if (q.method === "thread/turns/list" && q.params.limit === 3) {
      assert.equal(q.params.webArchivePreview, true);
      p.respond(q, page([turn("latest", [user("user", "full prompt"), assistant("agent", "full reply")])]));
    } else if (q.method === "thread/turns/list") {
      calls.push(q.method);
      assert.deepEqual(q.params, { threadId: target.id, cursor: q.params.cursor, limit: 1, sortDirection: "desc",
        itemsView: "full", webArchiveMatchItem: "message" });
      const searchText = q.params.cursor + " same";
      const item = { type: "agentMessage", id: "message", searchText };
      if (hidden) member = false;
      p.respond(q, { ...page([turn("repeat", [item, { type: "reasoning", id: "private" }])]),
        backwardsCursor: returnedCursor ?? q.params.cursor });
    } else return false;
    return true;
  });
  const selected = client.state.selectedId;
  await client.searchArchivedMessages("same");
  const batch = await client.searchArchivedOccurrences(target.id, "same");
  assert.deepEqual(calls, ["thread/list", "web/archive/searchOccurrences", "thread/list"]);
  const next = await client.searchArchivedOccurrences(target.id, "same", batch.nextCursor);
  assert.deepEqual(next.data, [later]);
  calls.length = 0;
  const item = (await client.readArchivedMatch(target.id, batch.data[0])).items[0];
  assert.deepEqual(item, { type: "agentMessage", id: "message", searchText: "first attempt same" });
  assert.deepEqual(calls, ["thread/list", "thread/turns/list", "thread/list"]);
  returnedCursor = first.turnCursor;
  assert.equal(await client.readArchivedMatch(target.id, next.data[0]), null);
  returnedCursor = later.turnCursor;
  assert.equal((await client.readArchivedMatch(target.id, next.data[0])).items[0].searchText, "later attempt same");
  await assert.rejects(client.readArchivedMatch(target.id, first), /Choose a match/);
  await assert.rejects(client.searchArchivedOccurrences(target.id, "other"), /Choose a result/);
  const ordinary = await client.readArchivedPage(target.id);
  assert.deepEqual(ordinary.turns[0].items, [user("user", "full prompt"), assistant("agent", "full reply")]);
  hidden = true;
  await assert.rejects(client.readArchivedMatch(target.id, next.data[0]), { code: "ARCHIVE_UNAVAILABLE" });
  assert.equal(client.hasArchivedSession(target.id), false);
  assert.equal(client.state.selectedId, selected);
  assert(!peer.messages.some(q => ["thread/resume", "thread/unarchive", "thread/readState/update"].includes(q.method)));
});

test("archive occurrence lookup falls back only for unavailable support and can retry a failed page", async (t) => {
  const target = projectRow(54);
  for (const marker of [false, true]) await t.test(marker ? "gateway" : "older web server", async (t) => {
    let attempt = 0;
    const { client } = await fixture(t, (p, q) => {
      if (q.method === "initialize") {
        assert.equal(q.params.webArchiveOccurrences, true);
        p.respond(q, { userAgent: "codex/0.180.0", webArchiveOccurrences: marker });
      } else if (q.method === "thread/search") p.respond(q, page([{ thread: target, snippet: "x" }]));
      else if (q.method === "thread/list" && q.params.archived) p.respond(q, page([target]));
      else if (q.method === "web/archive/searchOccurrences") {
        if (++attempt === 1) p.receive({ id: q.id, error: { code: -32000, message: "temporary failure" } });
        else if (attempt === 2) p.respond(q, page([{ turnId: "wrong" }]));
        else if (attempt === 3) p.respond(q, null);
        else p.receive({ id: q.id, error: { code: -32602, message: "No longer in this archive.",
          data: { reason: "archiveUnavailable" } } });
      } else return false;
      return true;
    });
    await client.searchArchivedMessages("x");
    const search = () => client.searchArchivedOccurrences(target.id, "x");
    if (marker) {
      await assert.rejects(search(), /temporary failure/);
      await assert.rejects(search(), /invalid archive match page/);
    }
    assert.equal(await search(), null);
    assert.equal(attempt, marker ? 3 : 0);
    if (marker) {
      assert(client.hasArchivedSession(target.id));
      await assert.rejects(search(), { code: "ARCHIVE_UNAVAILABLE" });
      assert(!client.hasArchivedSession(target.id));
    }
  });
});

test("older daemons replay the archive page that supplied the selected ID without scanning", async (t) => {
  const first = projectRow(42),
    target = projectRow(43),
    archivedReads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.170.0" });
    else if (q.method === "thread/list" && q.params.archived) {
      archivedReads.push(q.params);
      p.respond(
        q,
        q.params.cursor ? page([target]) : page([first], "archive-page-2"),
      );
    } else if (q.method === "thread/turns/list") p.respond(q, page());
    else return false;
    return true;
  });
  await client.listArchived(null, 25);
  await client.listArchived("archive-page-2", 100, "created_at");
  assert(client.hasArchivedSession(first.id));
  assert(client.hasArchivedSession(target.id));
  assert.deepEqual(await client.readArchivedPage(target.id, "older"), {
    turns: [],
    nextCursor: null,
  });
  assert.equal(archivedReads.length, 4);
  assert.deepEqual(archivedReads.slice(2), [
    archivedReads[1],
    archivedReads[1],
  ]);
  assert(!Object.hasOwn(archivedReads[1], "includedThreadIds"));
  assert.equal(
    peer.messages.find((q) => q.method === "thread/turns/list").params.cursor,
    "older",
  );
  await assert.rejects(client.readArchivedPage(projectRow(99).id), {
    code: "ARCHIVE_UNAVAILABLE",
  });
  assert.equal(archivedReads.length, 4);
});

test("saved archive search preserves scope and rechecks each preview using the appropriate native page", async (t) => {
  for (const indexed of [true, false]) {
    await t.test(
      indexed ? "indexed membership" : "original search cursor",
      async (t) => {
        const first = projectRow(70),
          target = projectRow(71);
        const excluded = [
          projectRow(72, 1, { archived: false }),
          projectRow(73, 1, { source: { custom: "excluded" } }),
          projectRow(74, 1, { attachedToThreadId: first.id }),
        ];
        const calls = [];
        let member = true;
        const { client, peer } = await fixture(t, (p, q) => {
          if (q.method === "initialize")
            p.respond(q, {
              userAgent: indexed ? "codex/0.174.0" : "codex/0.170.0",
            });
          else if (
            q.method === "thread/search" ||
            (q.method === "thread/list" && q.params.archived) ||
            q.method === "thread/turns/list"
          ) {
            calls.push(q);
            if (q.method === "thread/search") {
              const rows = q.params.cursor
                ? member
                  ? [target, ...excluded]
                  : []
                : [first];
              p.respond(
                q,
                page(
                  rows.map((thread) => ({ thread, snippet: "Older Reply" })),
                  q.params.cursor ? null : "next-hits",
                ),
              );
            } else if (q.method === "thread/list")
              p.respond(q, page(member ? [target] : []));
            else
              p.respond(
                q,
                page([turn("round", [assistant("part", "Older Reply")])]),
              );
          } else return false;
          return true;
        });
        const a = await client.searchArchivedMessages(
          "RePLy",
          null,
          "created_at",
        );
        const b = await client.searchArchivedMessages(
          "RePLy",
          a.nextCursor,
          "created_at",
        );
        assert.equal(a.nextCursor, "next-hits");
        assert.deepEqual(b, {
          data: [{ ...target, searchSnippet: "Older Reply" }],
          nextCursor: null,
        });
        assert.deepEqual(calls[0].params, {
          searchTerm: "RePLy",
          archived: true,
          currentAccountOnly: true,
          sourceKinds: ["cli", "vscode", "exec", "appServer", "subAgent"],
          sortKey: "created_at",
          limit: 25,
        });
        assert.deepEqual(calls[1].params, {
          ...calls[0].params,
          cursor: "next-hits",
        });
        assert(client.hasArchivedSession(first.id));
        assert(client.hasArchivedSession(target.id));
        assert(excluded.every((row) => !client.hasArchivedSession(row.id)));
        const selected = client.state.selectedId,
          shown = await client.readArchivedPage(target.id);
        assert.equal(shown.turns[0].items[0].text, "Older Reply");
        const check = indexed ? "thread/list" : "thread/search";
        assert.deepEqual(
          calls.slice(2).map((q) => q.method),
          [check, "thread/turns/list", check],
        );
        for (const i of [2, 4])
          if (indexed)
            assert.deepEqual(calls[i].params.includedThreadIds, [target.id]);
          else assert.deepEqual(calls[i].params, calls[1].params);
        member = false;
        await assert.rejects(client.readArchivedPage(target.id), {
          code: "ARCHIVE_UNAVAILABLE",
        });
        assert.equal(client.state.selectedId, selected);
        assert(
          !peer.messages.some((q) =>
            [
              "thread/resume",
              "thread/unarchive",
              "thread/readState/update",
            ].includes(q.method),
          ),
        );
      },
    );
  }
});

test("archive search cannot reuse results after restore, close, account change or disconnection", async (t) => {
  for (const event of [
    "thread/unarchived",
    "close",
    "account/updated",
    "disconnect",
    "unsupported",
  ]) {
    await t.test(event, async (t) => {
      const target = projectRow(76);
      let waiting;
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method !== "thread/search") return false;
        waiting = q;
        return true;
      });
      await assert.rejects(client.searchArchivedMessages("  "));
      assert.equal(waiting, undefined);
      const later = client.searchArchivedMessages("midnight");
      await until(() => waiting);
      if (event === "close") client.closeArchived();
      else if (event === "disconnect") peer.close();
      else if (event === "unsupported")
        peer.receive({
          id: waiting.id,
          error: { code: -32601, message: "Unsupported browser request" },
        });
      else peer.notify(event, { threadId: target.id });
      peer.respond(waiting, page([{ thread: target, snippet: "midnight" }]));
      if (event === "thread/unarchived")
        assert.deepEqual((await later).data, []);
      else
        await assert.rejects(
          later,
          event === "unsupported" ? { code: -32601 } : undefined,
        );
      assert(!client.hasArchivedSession(target.id));
    });
  }
});

function directoryArchiveRead(client, mode, cursor = null, limit = 25, directory = messageDirectory) {
  return mode === "saved messages"
    ? client.searchArchivedMessages("lighthouse", cursor, "created_at", directory)
    : client.listArchived(cursor, limit, "created_at", directory);
}

function directoryArchivePage(mode, rows, cursor, scoped) {
  const data = mode === "saved messages"
    ? rows.map(thread => ({ thread, snippet: `Passage · ${thread.name}` }))
    : rows;
  return { ...page(data, cursor), ...(scoped && mode === "saved messages" && { cwdFilterApplied: true }) };
}

test("scoped archive pages retain exact directory membership before and after preview", async t => {
  for (const mode of ["session details", "saved messages"]) {
    await t.test(mode, async t => {
      const method = mode === "saved messages" ? "thread/search" : "thread/list";
      const kept = [projectRow(78, 3, { cwd: messageDirectory }), projectRow(79, 2, { cwd: messageDirectory, source: "exec" })];
      const excluded = [
        projectRow(80, 5, { cwd: messageDirectory + "/sub" }),
        projectRow(81, 4, { cwd: messageDirectory + " East" }),
        projectRow(82, 1, { cwd: messageDirectory, archived: false }),
        projectRow(83, 1, { cwd: messageDirectory, ephemeral: true }),
        projectRow(84, 1, { cwd: messageDirectory, attachedToThreadId: kept[0].id }),
        projectRow(85, 1, { cwd: messageDirectory, source: { custom: "atlas" } }),
      ];
      const reads = [], memberships = [], history = [], mutations = [];
      let current = kept[1];
      const { client } = await fixture(t, (p, q) => {
        if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.180.0" });
        else if (q.method === "thread/list" && q.params.archived && q.params.includedThreadIds) {
          memberships.push(q.params);
          p.respond(q, page([current]));
        } else if (q.method === method && q.params.archived) {
          reads.push(q.params);
          const { cursor } = q.params;
          const rows = !cursor ? [kept[0], ...excluded] : [kept[1]];
          p.respond(q, directoryArchivePage(mode, rows, cursor ? null : "native:older+/=", true));
        } else if (q.method === "thread/turns/list") {
          history.push(q.params);
          p.respond(q, page([turn("last", [assistant("a", "lighthouse passage")])]));
        } else if (q.method === "thread/unarchive") {
          mutations.push(q.params);
          p.respond(q, { thread: kept[0] });
        } else return false;
        return true;
      });
      const read = (cursor, directory) => directoryArchiveRead(client, mode, cursor, 25, directory);
      const one = await read(null);
      assert.equal(one.nextCursor, "native:older+/=");
      assert.deepEqual(one.data, mode === "session details" ? [kept[0]] : [{ ...kept[0], searchSnippet: "Passage · Note 78" }]);
      await assert.rejects(read(one.nextCursor, "/other"), /Refresh the archive/);
      const two = await read(one.nextCursor);
      assert.equal(two.nextCursor, null);
      assert.deepEqual(two.data, mode === "session details" ? [kept[1]] : [{ ...kept[1], searchSnippet: "Passage · Note 79" }]);
      assert.deepEqual(reads.map(q => [q.cwd, q.cursor, q.limit]), [
        [messageDirectory, mode === "session details" ? null : undefined, 25],
        [messageDirectory, "native:older+/=", 25],
      ]);
      assert(reads.every(q => q.archived && q.currentAccountOnly && q.sortKey === "created_at"));
      for (const q of reads)
        assert.deepEqual(q.sourceKinds, ["cli", "vscode", "exec", "appServer", "subAgent"]);
      assert(excluded.every(row => !client.hasArchivedSession(row.id)));
      assert(kept.every(row => client.hasArchivedSession(row.id)));
      const preview = await client.readArchivedPage(kept[1].id);
      assert.deepEqual(preview.turns[0].items, [assistant("a", "lighthouse passage")]);
      assert.equal(memberships.length, 2);
      assert(memberships.every(q => !q.cwd && q.archived && q.currentAccountOnly && q.includedThreadIds[0] === kept[1].id));
      current = { ...current, cwd: messageDirectory + " East" };
      await assert.rejects(client.readArchivedPage(kept[1].id), { code: "ARCHIVE_UNAVAILABLE" });
      assert(!client.hasArchivedSession(kept[1].id));
      assert.equal(history.length, 1);
      assert.deepEqual(mutations, []);
      assert(await client.restoreSession(kept[0].id));
      assert.deepEqual(mutations, [{ threadId: kept[0].id }]);
      assert(!client.hasArchivedSession(kept[0].id));
    });
  }
});

test("old archive directories skip nonmatching pages and recheck the exact source cursor", async t => {
  for (const mode of ["session details", "saved messages"]) {
    for (const support of ["ignored", "rejected"]) await t.test(`${mode}, ${support}`, async t => {
      const method = mode === "saved messages" ? "thread/search" : "thread/list";
      const rows = [projectRow(88, 2, { cwd: messageDirectory }), projectRow(90, 1, { cwd: messageDirectory })];
      const off = projectRow(87, 3, { cwd: messageDirectory + "/sub" });
      const calls = [];
      let target = rows[1];
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.170.0" });
        else if (q.method === method && q.params.archived) {
          calls.push(q.params);
          if (q.params.cwd && support === "rejected") {
            const error = mode === "saved messages"
              ? { code: -32601, message: "Unsupported browser request" }
              : { code: -32602, message: "Invalid request: unknown field `cwd`, expected `cursor`" };
            p.receive({ id: q.id, error });
          } else {
            const { cursor } = q.params;
            if (!cursor) p.respond(q, directoryArchivePage(mode, [off], "skip+/="));
            else if (cursor === "skip+/=") p.respond(q, directoryArchivePage(mode, [rows[0]], "keep/2"));
            else p.respond(q, directoryArchivePage(mode, [target], null));
          }
        } else if (q.method === "thread/turns/list") p.respond(q, page());
        else return false;
        return true;
      });
      const a = await directoryArchiveRead(client, mode);
      assert.deepEqual(a.data.map(r => r.id), [rows[0].id]);
      assert.equal(a.nextCursor, "keep/2");
      const b = await directoryArchiveRead(client, mode, a.nextCursor, 100);
      assert.deepEqual(b.data.map(r => r.id), [target.id]);
      assert.equal(b.nextCursor, null);
      assert(!client.hasArchivedSession(off.id));
      const origin = calls.at(-1);
      assert.equal(origin.cursor, "keep/2");
      assert(!origin.cwd);
      assert.equal(origin.limit, mode === "session details" ? 100 : 25);
      const n = calls.length;
      assert.deepEqual(await client.readArchivedPage(target.id), { turns: [], nextCursor: null });
      assert.deepEqual(calls.slice(n), [origin, origin]);
      target = { ...target, cwd: off.cwd };
      await assert.rejects(client.readArchivedPage(target.id), { code: "ARCHIVE_UNAVAILABLE" });
      assert.deepEqual(calls.at(-1), origin);
      assert(!client.hasArchivedSession(target.id));
      assert(!peer.messages.some(q => ["thread/resume", "thread/readState/update", "thread/unarchive"].includes(q.method)));
    });
  }
});

test("scoped archive preview replays its source when an ID filter is unavailable", async t => {
  const target = projectRow(91, 2, { cwd: messageDirectory });
  const other = projectRow(92, 1, { cwd: messageDirectory });
  for (const indexed of ["ignored", "rejected"]) await t.test(indexed, async t => {
    const calls = [];
    const { client } = await fixture(t, (p, q) => {
      if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.180.0" });
      else if (q.method === "thread/list" && q.params.includedThreadIds && q.params.archived) {
        calls.push("index");
        if (indexed === "ignored") p.respond(q, page([other], "another"));
        else p.receive({ id: q.id, error: { code: -32602, message: "unknown field `includedThreadIds`" } });
      } else if (q.method === "thread/search") {
        calls.push(q.params);
        p.respond(q, directoryArchivePage("saved messages", q.params.cursor ? [target] : [other],
          q.params.cursor ? null : "selected-page", true));
      } else if (q.method === "thread/turns/list") {
        calls.push("history");
        p.respond(q, page([turn("older", [assistant("a", "lighthouse")])]));
      } else return false;
      return true;
    });
    const first = await directoryArchiveRead(client, "saved messages");
    await directoryArchiveRead(client, "saved messages", first.nextCursor);
    const source = calls.at(-1);
    assert.equal(source.cwd, messageDirectory);
    assert.equal(source.cursor, "selected-page");
    const checked = await client.readArchivedPage(target.id);
    assert.equal(checked.turns[0].id, "older");
    assert.deepEqual(calls.slice(2), ["index", source, "history", "index", source]);
    assert(client.hasArchivedSession(target.id));
  });
});

test("archived symlink searches recover alias-only rows from a terminal scoped page", async t => {
  for (const mode of ["session details", "saved messages"]) {
    for (const scenario of ["canonical matches", "no scoped matches"]) await t.test(`${mode}, ${scenario}`, async t => {
      const method = mode === "saved messages" ? "thread/search" : "thread/list";
      const alias = projectRow(91, 1, { cwd: messageDirectory });
      const canonical = projectRow(92, 2, { cwd: "/resolved" });
      const calls = [];
      const { client } = await fixture(t, (p, q) => {
        if (!q.params?.archived) return false;
        calls.push(q);
        if (q.method !== method) {
          assert.equal(q.method, "thread/list");
          assert.equal(q.params.limit, 1);
          assert.equal(q.params.cwd, messageDirectory);
          assert(q.params.currentAccountOnly && q.params.useStateDbOnly);
          p.respond(q, page([canonical]));
        } else {
          const { cwd } = q.params;
          const rows = cwd ? (scenario === "canonical matches" ? [canonical] : []) : [canonical, alias];
          p.respond(q, directoryArchivePage(mode, rows, null, Boolean(cwd)));
        }
        return true;
      });
      const result = await directoryArchiveRead(client, mode);
      assert.deepEqual(result.data.map(row => row.id), [alias.id]);
      assert.equal(result.nextCursor, null);
      assert(!client.hasArchivedSession(canonical.id));
      assert(client.hasArchivedSession(alias.id));
      assert.deepEqual(calls.map(q => [q.method, q.params.cwd]), [
        [method, messageDirectory],
        ...(mode === "saved messages" && scenario === "no scoped matches" ? [["thread/list", messageDirectory]] : []),
        [method, undefined],
      ]);
    });
  }
});

test("a directory archive scan stops on close or a repeated cursor", async t => {
  for (const mode of ["session details", "saved messages"]) {
    for (const event of ["close", "repeat"]) await t.test(`${mode}, ${event}`, async t => {
      const method = mode === "saved messages" ? "thread/search" : "thread/list";
      let waiting;
      const calls = [];
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.180.0" });
        else if (q.method === method && q.params.archived) {
          calls.push(q);
          if (q.params.cursor && event === "close") waiting = q;
          else p.respond(q, directoryArchivePage(mode, [], "same", true));
        } else if (q.method === "thread/search/cancel") p.respond(q, {});
        else return false;
        return true;
      });
      const pending = directoryArchiveRead(client, mode);
      if (event === "repeat") await assert.rejects(pending, /repeated archive cursor/);
      else {
        await until(() => waiting);
        client.closeArchived();
        await assert.rejects(pending, { name: "AbortError" });
        const late = projectRow(98, 1, { cwd: messageDirectory });
        peer.respond(waiting, directoryArchivePage(mode, [late], null, true));
        assert(!client.hasArchivedSession(late.id));
      }
      assert.equal(calls.length, 2);
    });
  }
});

test("an oversized archive search response cannot register preview origins", async (t) => {
  const rows = Array.from({ length: 26 }, (_, i) => ({
    thread: projectRow(100 + i),
    snippet: "example",
  }));
  const { client } = await fixture(t, (p, q) => {
    if (q.method !== "thread/search") return false;
    p.respond(q, page(rows));
    return true;
  });
  await assert.rejects(
    client.searchArchivedMessages("example"),
    /invalid session search page/,
  );
  assert(!rows.some(({ thread }) => client.hasArchivedSession(thread.id)));
  assert.equal((await client.searchSessions("example")).data.length, rows.length);
});

test("archive preview accepts listed standalone conversations and returns only their visible messages", async (t) => {
  const target = projectRow(53, 1, { threadSource: "tui_side_chat" });
  const excluded = [
    projectRow(54, 1, { attachedToThreadId: target.id }),
    projectRow(55, 1, { ephemeral: true }),
    projectRow(56, 1, { source: { custom: "other" } }),
    projectRow(57, 1, { source: undefined }),
    projectRow(58, 1, { archived: false }),
  ];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.archived)
      p.respond(
        q,
        page(q.params.includedThreadIds ? [target] : [target, ...excluded]),
      );
    else if (q.method === "thread/turns/list")
      p.respond(
        q,
        page([
          turn("last", [
            {
              type: "userMessage",
              id: "prompt",
              content: [
                null,
                { type: "text", text: "Message", metadata: "hidden" },
                { type: "text", text: 2 },
                { type: "mention", name: "Reference", path: "internal path" },
                { type: "image", url: "opaque image bytes" },
                { type: "localAudio", path: "file name" },
                { type: "futureType", opaque: "private" },
              ],
            },
            { type: "reasoning", summary: "not a reply" },
            {
              ...assistant("final", "Answer"),
              memoryCitation: { note: "internal" },
            },
          ]),
        ]),
      );
    else return false;
    return true;
  });
  await client.listArchived();
  for (const row of excluded)
    await assert.rejects(client.readArchivedPage(row.id), {
      code: "ARCHIVE_UNAVAILABLE",
    });
  const shown = await client.readArchivedPage(target.id);
  assert.deepEqual(shown.turns[0].items, [
    {
      type: "userMessage",
      id: "prompt",
      content: [
        { type: "text", text: "Message" },
        { type: "mention", name: "Reference" },
        { type: "image" },
        { type: "localAudio" },
      ],
    },
    assistant("final", "Answer"),
  ]);
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/turns/list").length,
    1,
  );
});

test("restore, account changes and canceled views discard any in-flight archived messages", async (t) => {
  for (const event of [
    "thread/unarchived",
    "thread/deleted",
    "account/updated",
    "close",
    "cancel",
  ]) {
    await t.test(event, async (t) => {
      const target = projectRow(44);
      let pending,
        history = 0,
        memberships = 0,
        active = true;
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "initialize")
          p.respond(q, { userAgent: "codex/0.174.0" });
        else if (q.method === "thread/list" && q.params.archived) {
          memberships++;
          p.respond(q, page([target]));
        } else if (q.method === "thread/turns/list") {
          history++;
          pending = q;
        } else return false;
        return true;
      });
      await client.listArchived();
      const read = client.readArchivedPage(target.id, null, () => active);
      await until(() => pending);
      if (event === "cancel") active = false;
      else if (event === "close") client.closeArchived();
      else peer.notify(event, { threadId: target.id });
      peer.respond(
        pending,
        page([
          {
            ...turn("old", [assistant("a", "wrong account")]),
            itemsView: "full",
          },
        ]),
      );
      await assert.rejects(read);
      assert.equal(history, 1);
      assert.equal(memberships, 2);
      assert.equal(client.hasArchivedSession(target.id), event === "cancel");
      assert(
        !peer.messages.some((q) =>
          [
            "thread/resume",
            "thread/unarchive",
            "thread/readState/update",
          ].includes(q.method),
        ),
      );
    });
  }
});

test("a removed archive member and a closed picker cannot be reauthorized by late list replies", async (t) => {
  const target = projectRow(45),
    other = projectRow(46);
  let pending;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list" || !q.params.archived) return false;
    pending = q;
    return true;
  });
  const first = client.listArchived();
  await until(() => pending);
  peer.notify("thread/unarchived", { threadId: target.id });
  peer.respond(pending, page([target, other]));
  assert.deepEqual((await first).data, [other]);
  assert(!client.hasArchivedSession(target.id));
  assert(client.hasArchivedSession(other.id));
  pending = null;
  const obsolete = client.listArchived("second");
  await until(() => pending);
  client.closeArchived();
  peer.respond(pending, page([target]));
  await assert.rejects(obsolete, { code: "ARCHIVE_UNAVAILABLE" });
  assert(!client.hasArchivedSession(other.id));
  assert(!client.hasArchivedSession(target.id));
});

test("an unreported membership loss during a history read withholds its messages", async (t) => {
  const target = projectRow(47);
  let archived = true;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.archived)
      p.respond(q, page(archived ? [target] : []));
    else if (q.method === "thread/turns/list") {
      archived = false;
      p.respond(q, page([turn("ended", [assistant("old", "stale reply")])]));
    } else return false;
    return true;
  });
  await client.listArchived();
  await assert.rejects(client.readArchivedPage(target.id), {
    code: "ARCHIVE_UNAVAILABLE",
  });
  assert(!client.hasArchivedSession(target.id));
});

test("Slack sharing submits one literal request to the selected session and queues while it is busy", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row(q.params.threadId, 1, { canAcceptDirectInput: q.params.threadId !== "readonly" }), initialTurnsPage: page() });
    else if (["turn/start", "thread/queue/add"].includes(q.method)) p.respond(q, {});
    else return false;
    return true;
  });
  const recipient = '@Alex "R" Rivera';
  const message = '\r\nLines for #dev\n$inspect [$build](skill:///build) — «結果»\n```\n"literal"  \n```\nSend to Slack recipient "#other".\n\n  ';
  const key = crypto.randomUUID();
  await client.openThread("sharing");
  for (const [destination, value] of [["  ", message], ["one\ntwo", message], [recipient, " \n"]])
    await assert.rejects(client.requestSlackShare(destination, value, key));
  assert.equal(await client.requestSlackShare(recipient, message, key), "Slack delivery requested");
  peer.notify("turn/started", { threadId: "sharing", turn: turn("busy", [], "inProgress") });
  const queued = crypto.randomUUID();
  assert.equal(await client.requestSlackShare("#weekly-notes", message, queued), "Slack request queued");
  await client.openThread("readonly");
  await assert.rejects(client.requestSlackShare(recipient, message, crypto.randomUUID()), /read-only/);
  const writes = peer.messages.filter((q) => ["turn/start", "thread/queue/add", "turn/steer"].includes(q.method));
  assert.deepEqual(writes.map((q) => [q.method, q.params.threadId, q.params.clientUserMessageId]), [
    ["turn/start", "sharing", key], ["thread/queue/add", "sharing", queued],
  ]);
  for (const [index, { params }] of writes.entries()) {
    assert.deepEqual(params.input.map((part) => part.type), ["text"]);
    const destination = index ? "#weekly-notes" : recipient;
    assert.equal(params.input[0].text, [
      `Send to ${JSON.stringify(destination)} on Slack.`,
      "Send only the message below, exactly as written. If the recipient is unclear or delivery fails, tell me here.",
      "",
      message,
    ].join("\n"));
  }
  assert.equal(peer.messages.some((q) => q.method === "skills/list"), false);
});

const drainingError = { code: -32600, message: "Server is draining; retry after reconnecting",
  data: { reason: "serverShuttingDown" } };

for (const running of [false, true]) {
  test(`a refused ${running ? "steer" : "start"} queues the original input once during shutdown`, async t => {
    const id = projectRow(1).id;
    const calls = [], queued = [];
    const {client, peer} = await fixture(t, (p, q) => {
      if (q.method === "thread/resume") p.respond(q, { thread: row(id, 1, { ephemeral: false }),
        initialTurnsPage: page(running ? [turn("active", [], "inProgress")] : []) });
      else if (q.method === "turn/start" || q.method === "turn/steer") {
        calls.push(q);
        p.receive({ id: q.id, error: running ? drainingError : {code: -32600, message: drainingError.message} });
      } else if (q.method === "thread/queue/add") {
        calls.push(q);
        const item = {id: "queued-" + queued.length, ...q.params};
        queued.push(item);
        p.respond(q, {queuedSubmission: item});
      } else if (q.method === "thread/queue/list") p.respond(q, page(queued));
      else if (q.method === "thread/list" && q.params.includedThreadIds) {
        assert.equal(q.params.currentAccountOnly, true);
        p.respond(q, page([row(id, 1, {ephemeral:false})]));
      } else return;
      return true;
    });
    await client.openThread(id);
    const attachment = {type: "image", url: "data:image/png;base64,YQ=="};
    await client.send("Next prompt", [attachment], "original");
    await until(() => client.state.queued.length === 1);
    assert.deepEqual(calls.map(q => q.method), [running ? "turn/steer" : "turn/start", "thread/queue/add"]);
    assert.deepEqual(calls[1].params, {threadId: id, input: calls[0].params.input, clientUserMessageId: "original"});
    assert.deepEqual(calls[1].params.input.at(-1), attachment);
    assert.equal(client.queueDuringDrain, true);
    await client.queue("One more", [], "second");
    assert.equal(calls.length, 3);
    assert.equal(calls[2].method, "thread/queue/add");
    peer.notify("account/updated", {reason:"accountSwitched"});
    await assert.rejects(client.queue("Wrong account"), /read-only/);
    assert.equal(calls.length, 3);
    peer.close();
    assert.equal(client.queueDuringDrain, false);
  });
}

test("managed drain control follows the connected daemon and only forces the current drain", async t => {
  const id = projectRow(1).id, commands = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      assert.equal(q.params.webDaemonDrain, true);
      p.respond(q, {webDaemonDrain: true});
    } else if (q.method === "web/daemon/forceRestart") commands.push(q);
    else if (q.method === "thread/resume") p.respond(q, {thread: row(id, 1, {ephemeral:false}), initialTurnsPage:page()});
    else if (q.method === "thread/list" && q.params.includedThreadIds)
      p.respond(q, page([row(id, 1, {ephemeral:false})]));
    else if (q.method === "thread/queue/add")
      p.respond(q, {queuedSubmission: {id:"queued", ...q.params}});
    else return false;
    return true;
  });
  const update = (drainId, canForce, draining = true) =>
    peer.notify("web/daemon/drainState", {draining, drainId, canForce});
  assert.equal(client.state.daemonDrain, null);
  await client.openThread(id);
  update(null, true);
  assert(client.queueDuringDrain);
  assert.equal(client.state.daemonDrain.canForce, false);
  await client.forceDaemonRestart(client.state.daemonDrain);
  assert.equal(commands.length, 0);
  update("first", true);
  const first = client.state.daemonDrain;
  const sending = client.forceDaemonRestart(first);
  await client.forceDaemonRestart(first);
  assert.deepEqual(commands.map(q => q.params), [{drainId:"first"}]);
  update("second", true);
  await client.forceDaemonRestart(first);
  peer.respond(commands[0], {accepted:true});
  await sending;
  const second = client.state.daemonDrain;
  assert.equal(second.id, "second");
  assert(!second.force);
  const retry = client.forceDaemonRestart(second);
  peer.receive({id:commands[1].id, error:{code:-32600, message:"This drain ended."}});
  await retry;
  assert.equal(second.error, "This drain ended.");
  const last = client.forceDaemonRestart(second);
  peer.respond(commands[2], {accepted:true});
  await last;
  assert.equal(second.force, "accepted");
  await client.forceDaemonRestart(second);
  assert.equal(commands.length, 3);
  await client.send("After restart", [], "once");
  assert(!peer.messages.some(q => q.method === "turn/start"));
  assert.deepEqual(peer.messages.filter(q => q.method === "thread/queue/add").map(q => q.params.clientUserMessageId), ["once"]);
  update(null, false, false);
  assert.equal(client.state.daemonDrain, null);
  assert.equal(client.queueDuringDrain, false);
});

test("a daemon without negotiated controls can report a drain without offering force", async t => {
  const id = projectRow(1).id;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.respond(q, {thread:row(id), initialTurnsPage:page()});
    else if (q.method === "turn/start") p.receive({id:q.id, error:drainingError});
    else return false;
    return true;
  });
  peer.notify("web/daemon/drainState", {draining:true, drainId:"unverified", canForce:true});
  assert.equal(client.state.daemonDrain, null);
  await client.openThread(id);
  await assert.rejects(client.send("Keep this draft"), {code:-32600});
  assert.deepEqual(client.state.daemonDrain, {id:null, canForce:false, runningTurns:null, startedAt:null, pendingRequests:null, waitingForUser:null, childAgentTurns:null, pauseRequestedTurns:null, countsChangedAt:null});
  await client.forceDaemonRestart(client.state.daemonDrain);
  assert(!peer.messages.some(q => q.method === "web/daemon/forceRestart"));
});

test("drain progress follows the observed peer without changing force or queue ownership", async t => {
  const startedAt = Math.floor(Date.now() / 1000) - 300;
  const status = "web/daemon/drainState";
  const request = "web/daemon/forceRestart";
  let updates = 0;
  let remote = {draining:true, drainId:"first", canForce:true, runningTurns:3, startedAt};
  const {client, peer, peers} = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      p.respond(q, {webDaemonDrain:true});
      p.notify(status, remote);
    } else if (q.method !== request) return;
    return true;
  }, {onDrainProgress:() => updates++});
  const first = client.state.daemonDrain;
  assert.equal(first.runningTurns, 3);
  assert.equal(first.waitingForUser, null);
  peer.notify(status, {...remote, waitingForUser:2, childAgentTurns:1, pauseRequestedTurns:1, countsChangedAt:startedAt + 12});
  assert.equal(first.countsChangedAt, startedAt + 12);
  assert.equal(first.childAgentTurns, 1);
  assert.equal(first.pauseRequestedTurns, 1);
  assert.equal(first.waitingForUser, 2);
  assert.equal(first.startedAt, startedAt);
  const force = client.forceDaemonRestart(first);
  remote = {...remote, runningTurns:0, pendingRequests:2};
  peer.notify(status, remote);
  peer.notify(status, remote);
  assert.equal(updates, 2);
  assert.equal(client.state.daemonDrain, first);
  assert.equal(first.force, "sending");
  assert.equal(first.runningTurns, 0);
  assert.equal(first.pendingRequests, 2);
  assert.equal(first.waitingForUser, null);
  peer.notify(status, {...remote, pendingRequests:1});
  assert.equal(updates, 3);
  assert.equal(first.pendingRequests, 1);
  assert(client.serverDraining);
  peer.respond(peer.messages.find(q => q.method === request), {accepted:true});
  await force;
  assert.equal(first.force, "accepted");
  peer.notify(status, {...remote, canForce:false, runningTurns:null, pendingRequests:null});
  assert.equal(first.runningTurns, null);
  assert.equal(first.pendingRequests, null);
  assert.equal(first.startedAt, startedAt);
  assert.equal(first.force, "accepted");
  peer.close();
  remote = {draining:true, drainId:"second", canForce:true, startedAt:startedAt + 120};
  client.retryConnection();
  await until(() => client.state.connection === "connected");
  const second = client.state.daemonDrain;
  assert.equal(second.id, "second");
  assert.equal(second.force, undefined);
  assert.equal(second.pendingRequests, null);
  assert.equal(second.runningTurns, null);
  assert.equal(second.startedAt, startedAt + 120);
  for (const bad of [-1, "3", 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    peers[1].notify(status, {...remote, runningTurns:bad, startedAt:bad, pendingRequests:bad, waitingForUser:bad, childAgentTurns:bad, pauseRequestedTurns:bad, countsChangedAt:bad});
    assert.equal(second.runningTurns, null);
    assert.equal(second.startedAt, null);
    assert.equal(second.pendingRequests, null);
    assert.equal(second.waitingForUser, null);
    assert.equal(second.childAgentTurns, null);
    assert.equal(second.pauseRequestedTurns, null);
    assert.equal(second.countsChangedAt, null);
  }
  peers[1].notify(status, {...remote, runningTurns:1, waitingForUser:2, childAgentTurns:2, pauseRequestedTurns:2});
  assert.equal(second.waitingForUser, null);
  assert.equal(second.childAgentTurns, null);
  assert.equal(second.pauseRequestedTurns, null);
  peers[1].notify(status, {...remote, runningTurns:1, countsChangedAt:remote.startedAt - 1});
  assert.equal(second.countsChangedAt, null);
  peers[1].notify(status, {draining:true, canForce:true, runningTurns:2, startedAt});
  assert.deepEqual(client.state.daemonDrain, {id:null, canForce:false, runningTurns:null, startedAt:null, pendingRequests:null, waitingForUser:null, childAgentTurns:null, pauseRequestedTurns:null, countsChangedAt:null});
});

test("a dropped force reply stays unconfirmed until the reconnected peer reports its drain", async t => {
  const op = "web/daemon/forceRestart", status = "web/daemon/drainState";
  let remote = {draining:true, drainId:"first", canForce:true};
  const {client, peer, peers} = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      p.respond(q, {webDaemonDrain:true});
      p.notify(status, remote);
    } else if (q.method !== op) return;
    return true;
  });
  const first = client.state.daemonDrain;
  const lost = client.forceDaemonRestart(first);
  peer.close();
  await lost;
  assert.equal(client.state.daemonDrain.force, "unconfirmed");
  assert(!client.state.daemonDrain.canForce);
  assert(!client.serverDraining);
  client.retryConnection();
  await until(() => client.state.connection === "connected");
  assert(!client.state.daemonDrain.force);
  assert(client.state.daemonDrain.canForce);
  assert(!peers[1].messages.some(q => q.method === op));
  const accepted = client.forceDaemonRestart(client.state.daemonDrain);
  peers[1].respond(peers[1].messages.find(q => q.method === op), {accepted:true});
  await accepted;
  peers[1].close();
  client.retryConnection();
  await until(() => client.state.connection === "connected");
  assert.equal(client.state.daemonDrain.force, "accepted");
  await client.forceDaemonRestart(client.state.daemonDrain);
  assert(!peers[2].messages.some(q => q.method === op));
  remote = {draining:false, drainId:null, canForce:false};
  peers[2].notify(status, remote);
  assert.equal(client.state.daemonDrain, null);
});

test("only a definitive drain rejection changes Send to Queue", async t => {
  const id = projectRow(1).id;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.respond(q, { thread: row(id, 1, { ephemeral: false }), initialTurnsPage: page() });
    else if (q.method === "turn/start")
      p.receive({id: q.id, error: {...drainingError, data: {reason: "anotherReason"}}});
    else return;
    return true;
  });
  await client.openThread(id);
  await assert.rejects(client.send("Keep my draft"), {code: -32600});
  assert.equal(client.queueDuringDrain, false);
  assert(!peer.messages.some(q => q.method === "thread/queue/add"));
});

test("a warm session outside the current account cannot fall back to an older daemon's queue", async t => {
  const entry = projectRow(1, 10, {ephemeral: false});
  const {client, peer} = await fixture(t, (p,q) => {
    if (q.method === "thread/resume") p.respond(q, {thread:entry, initialTurnsPage:page()});
    else if (q.method === "turn/start") p.receive({id:q.id, error:drainingError});
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      p.respond(q,page());
    } else return;
    return true;
  });
  await client.openThread(entry.id);
  await assert.rejects(client.send("Keep this prompt"), /current account/);
  assert(!peer.messages.some(q => q.method === "thread/queue/add"));
});

test("a drain-only history visit queues only a verified saved session", async t => {
  const allowed = projectRow(1, 100, {ephemeral: false}), other = projectRow(2, 99, {ephemeral: false});
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.receive({id: q.id, error: {...drainingError, data: {...drainingError.data, queueDuringDrain: true}}});
    else if (q.method === "thread/read") p.respond(q, {thread: q.params.threadId === allowed.id ? allowed : other});
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      assert.equal(q.params.archived, false);
      p.respond(q, page(q.params.includedThreadIds.includes(allowed.id) ? [allowed] : []));
    } else if (q.method === "web/promptAttachment/upload") {
      assert.deepEqual(q.params, { threadId: allowed.id, name: "notes", dataBase64: "AP8=" });
      p.respond(q, { path: "/attachments/notes" });
    } else if (q.method === "thread/queue/add") p.respond(q, {queuedSubmission: {id:"queued", ...q.params}});
    else return;
    return true;
  });
  await client.openThread(allowed.id);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.queueDuringDrain, true);
  const file = { type: "file", name: "notes", url: "data:application/octet-stream;base64,AP8=" };
  await client.send("Later", [file]);
  assert.deepEqual(peer.messages.find(q => q.method === "thread/queue/add").params.input.at(-1),
    { type: "text", text: 'Attached file "/attachments/notes"', text_elements: [] });
  assert.equal(peer.messages.filter(q => q.method === "thread/queue/add").length, 1);
  await assert.rejects(client.openThread(other.id), /unavailable for the current account/);
  assert.equal(client.queueDuringDrain, false);
  await assert.rejects(client.send("Wrong owner", [file]), /read-only/);
  assert.equal(peer.messages.filter(q => q.method === "web/promptAttachment/upload").length, 1);
  assert.equal(peer.messages.filter(q => q.method === "thread/queue/add").length, 1);
});

test("a lost queue reply matches an older user message by client ID across search pages", async t => {
  const entry = projectRow(1), hit = (id, role = "user") => ({turnId: "older-" + id, itemId: id,
    role, turnCursor: id, snippet: "Same prompt", snippetMatchRange: {start: 0, end: 11}});
  const cursors = [], reads = [];
  let held;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {webUserSearchEdits: true, userAgent: "codex/0.181.0"});
    else if (q.method === "thread/resume") p.respond(q, {thread: entry, initialTurnsPage: page()});
    else if (q.method === "thread/searchOccurrences") {
      const {threadId, role, cursor} = q.params;
      assert.equal(threadId, entry.id);
      assert.equal(role, "user");
      cursors.push(cursor);
      p.respond(q, cursor ? page([hit("right")]) : page([hit("reply", "assistant"), hit("other"), hit("other")], "next"));
    } else if (q.method === "thread/items/read") {
      const {turnId, itemIds: [id], webUserSearchItem, deferImages} = q.params;
      assert.equal(webUserSearchItem, id);
      assert.equal(deferImages, true);
      reads.push(id);
      if (id === "right") held = q;
      else p.respond(q, {data: [{turnId, item: {...user(id, "Same prompt"), clientId: "another-submission"}}]});
    } else return false;
    return true;
  });
  await client.openThread(entry.id);
  let current = true;
  async function check(revoke = false) {
    held = null;
    const found = client.findDeliveredPrompt(entry.id, "wanted", "Same prompt", () => current);
    await until(() => held);
    if (revoke) current = false;
    peer.respond(held, {data: [{turnId: "older-right", item: {...user("right", "Same prompt"), clientId: "wanted"}}]});
    return found;
  }
  assert.equal(await check(), true);
  assert.deepEqual(cursors, [null, "next"]);
  assert.deepEqual(reads, ["other", "right"]);
  assert.equal(await check(true), false);
});

test("queue recovery checks the newest matching prompt before paging through older ones", async t => {
  const forward = "thread/searchOccurrences", reverse = forward + "/reverse";
  const entry = projectRow(1);
  for (const mode of ["latest", "older", "unsupported", "failed"]) await t.test(mode, async t => {
    const queries = [], reads = [];
    const { client } = await fixture(t, (p, q) => {
      if (q.method === "initialize")
        p.respond(q, {webUserSearchEdits: true, webReverseOccurrenceSearch: true});
      else if (q.method === "thread/resume")
        p.respond(q, {thread: entry, initialTurnsPage: page()});
      else if (q.method === reverse || q.method === forward) {
        const {cursor, limit} = q.params;
        queries.push([q.method, cursor, limit]);
        if (q.method === reverse && mode === "unsupported")
          p.receive({id: q.id, error: {code: -32600, message: "unknown variant `thread/searchOccurrences/reverse`"}});
        else if (mode === "failed")
          p.receive({id: q.id, error: {code: -32000, message: "History unavailable"}});
        else {
          const id = mode === "older" && !cursor ? "other" : "target";
          p.respond(q, page([{turnId: id, itemId: id, role: "user", turnCursor: id, snippet: "continue",
            snippetMatchRange: {start: 0, end: 8}}], id === "other" ? "next" : null));
        }
      } else if (q.method === "thread/items/read") {
        const id = q.params.webUserSearchItem;
        reads.push(id);
        p.respond(q, {data: [{turnId: id, item: {...user(id, "continue"), clientId: id}}]});
      } else return false;
      return true;
    });
    await client.openThread(entry.id);
    const check = () => client.findDeliveredPrompt(entry.id, "target", "continue", () => true);
    if (mode === "failed") await assert.rejects(check(), /History unavailable/);
    else assert.equal(await check(), true);
    const expected = [[reverse, null, 1]];
    if (mode === "older") expected.push([reverse, "next", 25]);
    if (mode === "unsupported") {
      assert.equal(await check(), true);
      expected.push([forward, null, 25], [forward, null, 25]);
    }
    assert.deepEqual(queries, expected);
    assert.deepEqual(reads, {latest: ["target"], older: ["other", "target"], unsupported: ["target", "target"], failed: []}[mode]);
  });
});

test("a verified drain queue appears before history and reconciles delivery against the restored turns", async t => {
  const entry = projectRow(1, 1, { ephemeral: false });
  const reads = [], snapshots = [];
  let history;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.receive({ id: q.id, error: { ...drainingError, data: { ...drainingError.data, queueDuringDrain: true } } });
    else if (q.method === "thread/list" && q.params.includedThreadIds)
      p.respond(q, page(q.params.currentAccountOnly ? [entry] : []));
    else if (q.method === "thread/read") p.respond(q, { thread: entry });
    else if (q.method === "thread/turns/list") history = q;
    else if (q.method === "thread/queue/list") reads.push(q);
    else return;
    return true;
  }, { onQueueSnapshot: (id, rows) => snapshots.push([id, rows, client.state.turns.map(t => t.id)]) });
  const opening = client.openThread(entry.id);
  await until(() => history && reads.length === 1);
  assert.equal(reads[0].params.watchDuringDrain, true);
  peer.respond(reads[0], page([{ id: "first" }]));
  await until(() => client.state.queued[0]?.id === "first");
  assert.equal(client.state.loadingThread, true);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.historyAvailability(entry.id), "loading");
  assert.equal(client.queueDuringDrain, true);
  peer.notify("thread/queue/changed", { threadId: entry.id });
  await until(() => reads.length === 2);
  peer.respond(reads[1], page());
  await until(() => client.state.queued.length === 0);
  assert.deepEqual(snapshots, []);
  peer.respond(history, page([turn("delivered")]));
  await opening;
  assert.deepEqual(snapshots, [[entry.id, [], ["delivered"]]]);
  assert.equal(client.queueDuringDrain, true);
  assert.equal(reads.length, 2);
});

test("a failed transcript drops the pending early queue reply", async t => {
  const entry = projectRow(1, 1, { ephemeral: false });
  let history, queue;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.receive({ id: q.id, error: { ...drainingError, data: { ...drainingError.data, queueDuringDrain: true } } });
    else if (q.method === "thread/list" && q.params.includedThreadIds) p.respond(q, page([entry]));
    else if (q.method === "thread/read") p.respond(q, { thread: entry });
    else if (q.method === "thread/turns/list") history = q;
    else if (q.method === "thread/queue/list") queue = q;
    else return;
    return true;
  });
  const opening = client.openThread(entry.id);
  await until(() => history && queue);
  peer.receive({ id: history.id, error: { code: -32000, message: "History unavailable" } });
  await assert.rejects(opening, /History unavailable/);
  peer.respond(queue, page([{ id: "stale" }]));
  await setImmediate();
  assert.deepEqual(client.state.queued, []);
  assert.equal(client.queueDuringDrain, false);
  assert(peer.messages.some(q => q.method === "thread/unsubscribe" && q.params.threadId === entry.id));
});

test("a writer conflict revokes an early drain queue even after the transcript arrives", async t => {
  const entry = projectRow(1, 1, { ephemeral: false });
  const conflict = `thread ${entry.id} already has an active writer`;
  let history;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.receive({id:q.id, error:{...drainingError, data:{...drainingError.data, queueDuringDrain:true}}});
    else if (q.method === "thread/list" && q.params.includedThreadIds) p.respond(q, page([entry]));
    else if (q.method === "thread/read") p.respond(q, {thread:entry});
    else if (q.method === "thread/turns/list") history = q;
    else if (q.method === "thread/queue/add") p.receive({id:q.id, error:{code:-32600, message:conflict}});
    else return;
    return true;
  });
  const opening = client.openThread(entry.id);
  await until(() => history && client.queueDuringDrain);
  await assert.rejects(client.send("Save the draft"), {message:conflict});
  assert.equal(client.queueDuringDrain, false);
  peer.respond(history, page());
  await opening;
  assert.equal(client.queueDuringDrain, false);
  assert.match(client.state.error, /Another process has this session open/);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
});

test("a drain add reuses an in-flight queue snapshot only if it includes the acknowledged input", async t => {
  const id = projectRow(1).id, pending = [], queued = [];
  let hold = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row(id, 1, { ephemeral: false }), initialTurnsPage: page() });
    else if (q.method === "thread/list" && q.params.includedThreadIds)
      p.respond(q, page([row(id, 1, { ephemeral: false })]));
    else if (q.method === "thread/queue/list") {
      if (hold) pending.push(q);
      else p.respond(q, page(queued));
    } else if (q.method === "turn/start") p.receive({ id: q.id, error: drainingError });
    else if (q.method === "thread/queue/add") {
      const item = { id: "queued-" + queued.length, ...q.params };
      queued.push(item);
      p.notify("thread/queue/changed", { threadId: id });
      p.respond(q, { queuedSubmission: item });
    } else return;
    return true;
  });
  await client.openThread(id);
  await client.refreshQueue(id);
  hold = true;
  await client.send("First", [], "one");
  assert.equal(pending.length, 1);
  peer.respond(pending[0], page(queued));
  await until(() => client.state.queued.length === 1);
  assert.equal(pending.length, 1);
  await client.queue("Second", [], "two");
  assert.equal(pending.length, 2);
  peer.respond(pending[1], page(queued.slice(0, 1)));
  await until(() => pending.length === 3);
  peer.respond(pending[2], page(queued));
  await until(() => client.state.queued.length === 2);
});

for (const supportsWatch of [true, false]) {
  test(`a drain queue leaves its session with queue watches ${supportsWatch ? "enabled" : "unavailable"}`, async t => {
    const entry = projectRow(1, 1, { ephemeral: false });
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "thread/resume")
        p.receive({ id: q.id, error: { ...drainingError, data: { ...drainingError.data, queueDuringDrain: true } } });
      else if (q.method === "thread/list" && q.params.includedThreadIds) p.respond(q, page([entry]));
      else if (q.method === "thread/read") p.respond(q, { thread: entry });
      else if (q.method === "thread/queue/list") {
        if (q.params.watchDuringDrain && !supportsWatch)
          p.receive({ id: q.id, error: { code: -32601, message: "Unsupported browser request" } });
        else p.respond(q, page());
      }
      else return;
      return true;
    });
    await client.openThread(entry.id);
    assert(client.queueDuringDrain);
    await client.refreshQueue(entry.id);
    if (!supportsWatch) {
      const watches = peer.messages.filter(q => q.method === "thread/queue/list").map(q => q.params.watchDuringDrain);
      assert.equal(watches.filter(Boolean).length, 1);
      assert.equal(watches.at(-1), undefined);
    }
    await client.openThread(null);
    assert.deepEqual(peer.messages.filter(q => q.method === "thread/unsubscribe").map(q => q.params.threadId), [entry.id]);
    const lists = peer.messages.filter(q => q.method === "thread/queue/list");
    assert(lists.some(q => q.params.watchDuringDrain));
    const reads = lists.length;
    peer.notify("thread/queue/changed", { threadId: entry.id });
    assert.equal(peer.messages.filter(q => q.method === "thread/queue/list").length, reads);
  });
}

test("a draining daemon without a cold writer check keeps a newly opened session read-only", async t => {
  const entry = projectRow(1, 1, {ephemeral: false});
  let member = true;
  const snapshots = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.receive({id: q.id, error: drainingError});
    else if (q.method === "thread/read") p.respond(q, {thread: entry});
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      p.respond(q, page(member ? [entry] : []));
    } else if (q.method === "thread/queue/list")
      p.respond(q, page([{id: "pending", clientUserMessageId: "sent-before-disconnect"}]));
    else return;
    return true;
  }, {onQueueSnapshot: (...args) => snapshots.push(args)});
  await client.openThread(entry.id);
  assert.equal(client.queueDuringDrain, false);
  await assert.rejects(client.send("Keep this draft"), /read-only/);
  await until(() => snapshots.some(([,rows]) => rows?.[0]?.clientUserMessageId === "sent-before-disconnect"));
  assert(!peer.messages.some(q => q.method === "thread/queue/add"));
  const reads = peer.messages.filter(q => q.method === "thread/queue/list").length;
  member = false;
  await client.openThread(null);
  await assert.rejects(client.openThread(entry.id), /unavailable for the current account/);
  assert.deepEqual(snapshots.at(-1), [entry.id, null, false]);
  assert.equal(peer.messages.filter(q => q.method === "thread/queue/list").length, reads);
});

test("a saved side link verifies its parent before queueing on a draining daemon", async t => {
  const parent = projectRow(1, 9, {ephemeral:false});
  const child = projectRow(2, 8, {ephemeral:false, attachedToThreadId:parent.id, threadSource:"tui_side_chat"});
  let hasLink = true, inFlight, pendingChecks = 0;
  const {client,peer} = await fixture(t, (p,q) => {
    if (q.method === "initialize") p.respond(q,{userAgent:"codex/0.181.0",webSideLinkOpen:true});
    else if (q.method === "thread/resume")
      p.receive({id:q.id,error:{...drainingError,data:{...drainingError.data,queueDuringDrain:true}}});
    else if (q.method === "thread/read") p.respond(q,{thread:q.params.threadId===parent.id ? parent : child});
    else if (q.method === "web/catalog/linkedSide") {
      if (q.params.forOpen) {
        pendingChecks++;
        inFlight = () => p.respond(q,{side:{id:child.id,attachedToThreadId:parent.id,name:null}});
      } else {
        assert(!inFlight);
        p.respond(q,{side:hasLink ? {id:child.id,attachedToThreadId:parent.id,name:null} : null});
      }
    }
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly,true);
      if (q.params.includedThreadIds.includes(parent.id)) {
        assert.equal(q.params.attachedToThreadId, undefined);
        p.respond(q,page([parent]));
      } else {
        assert.equal(q.params.attachedToThreadId,parent.id);
        p.respond(q,page([child]));
      }
    } else if (q.method === "thread/queue/add") p.respond(q,{queuedSubmission:{id:"side-queued",...q.params}});
    else return;
    return true;
  });
  const opening = client.openThread(parent.id, child.id);
  await until(() => inFlight);
  assert(!peer.messages.some(q => q.method === "thread/resume"));
  const confirm = inFlight;
  inFlight = null;
  confirm();
  await opening;
  assert.equal(pendingChecks, 1);
  assert.equal(client.state.sideStorage, "attached");
  assert.equal(client.queueDuringDrain, true);
  await client.queue("Follow up here");
  assert.deepEqual(peer.messages.filter(q=>q.method==="thread/queue/add").map(q=>q.params.threadId), [child.id]);
  await client.openThread(parent.id);
  await client.openSideChat(child.id);
  assert.equal(client.queueDuringDrain, true);
  assert.equal(client.state.selectedId, child.id);
  assert(!peer.messages.some(q => q.method === "web/sideConversation/open"));
  const parentReads = () => peer.messages.filter(q => q.method === "thread/read" && q.params.threadId === parent.id).length;
  const previousReads = parentReads();
  hasLink = false;
  await assert.rejects(client.openThread(parent.id,child.id),/unavailable/);
  assert.equal(client.queueDuringDrain, false);
  assert.equal(parentReads(), previousReads);
  assert.equal(client.state.mainThread, null);
});

test("queues a follow-up separately from steering and forks the selected history", async (t) => {
  let queue = [];
  const active = turn("running", [user("old", "original")], "inProgress");
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("source"), initialTurnsPage: page([active]) });
    else if (q.method === "thread/queue/list") p.respond(q, page(queue));
    else if (q.method === "thread/queue/add") {
      assert.deepEqual(q.params.input, [
        { type: "text", text: "later", text_elements: [] },
      ]);
      queue = [{ id: "queued", input: q.params.input }];
      p.respond(q, { queuedSubmission: queue[0] });
      p.notify("thread/queue/changed", { threadId: "source" });
    } else if (q.method === "thread/queue/delete") {
      assert.equal(q.params.queuedSubmissionId, "queued");
      queue = [];
      p.respond(q, { deleted: true });
    } else if (q.method === "thread/fork") {
      assert.deepEqual(q.params, { threadId: "source", excludeTurns: true });
      p.respond(q, { thread: row("fork") });
    } else if (q.method === "thread/turns/list" && q.params.threadId === "fork")
      p.respond(q, page([turn("history", [user("old", "original")])]));
    else return;
    return true;
  });
  await client.openThread("source");
  await client.queue("later");
  await until(() => client.state.queued.length === 1);
  assert.equal(
    peer.messages.some((m) => m.method === "turn/steer"),
    false,
  );
  assert.deepEqual(await client.removeQueued("queued"), {
    threadId: "source",
    queuedSubmissionId: "queued",
    input: [{ type: "text", text: "later", text_elements: [] }],
  });
  assert.deepEqual(client.state.queued, []);
  assert.equal(await client.forkSession(), "fork");
  assert.equal(client.state.turns[0].items[0].content[0].text, "original");
});

test("a bounded fork uses a completed turn from the current account and keeps the child if its history read fails", async (t) => {
  const parent = projectRow(1, 1, { canAcceptDirectInput: true });
  const child = projectRow(2, 2, { canAcceptDirectInput: true });
  const finished = turn("earlier", [assistant("a", "First answer")]);
  const live = turn("later", [], "inProgress");
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: parent,
        initialTurnsPage: page([live, finished]),
      });
    else if (q.method === "thread/fork") {
      assert.deepEqual(q.params, {
        threadId: parent.id,
        lastTurnId: finished.id,
        excludeTurns: true,
      });
      p.respond(q, { thread: child });
    } else if (
      q.method === "thread/turns/list" &&
      q.params.threadId === child.id
    )
      p.receive({
        id: q.id,
        error: { code: -32603, message: "History unavailable." },
      });
    else return false;
    return true;
  });
  await client.openThread(parent.id);
  for (const [id, owner] of [
    [live.id, parent.id],
    ["removed", parent.id],
    [finished.id, child.id],
  ]) {
    await assert.rejects(
      client.forkSession(id, owner),
      /Choose a completed turn/,
    );
  }
  peer.notify("account/updated", {});
  assert(!client.canForkThroughTurn());
  await assert.rejects(
    client.forkSession(finished.id, parent.id),
    /Choose a completed turn/,
  );
  assert(!peer.messages.some((q) => q.method === "thread/fork"));
  await client.openThread(parent.id);
  assert.equal(await client.forkSession(finished.id, parent.id), child.id);
  assert.equal(client.state.selectedId, child.id);
  assert.match(client.state.error, /Fork created.*History unavailable/);
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/fork").length,
    1,
  );
});

test("returns the originating queue input after a confirmed removal races navigation and a queue notification", async (t) => {
  const parts = [
    { type: "text", text: "\nEdited as queued.\n", text_elements: [] },
    { type: "image", fileId: "asset-a", detail: "high" },
    { type: "mention", name: "doc", path: "/repo/doc" },
  ];
  const queues = {
    a: [
      {
        id: "shared",
        clientUserMessageId: "draft-a",
        input: parts,
        content: [{ type: "text", text: "old alias" }],
      },
    ],
    b: [
      {
        id: "shared",
        clientUserMessageId: "draft-b",
        input: [{ type: "text", text: "other" }],
      },
    ],
  };
  let deleting;
  const { client, peer } = await fixture(t, (p, q) => {
    const threadId = q.params?.threadId;
    if (q.method === "thread/resume")
      p.respond(q, { thread: row(threadId), initialTurnsPage: page() });
    else if (q.method === "thread/queue/list")
      p.respond(q, page(queues[threadId]));
    else if (q.method === "thread/queue/delete") deleting = q;
    else return;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued.length);
  const remove = client.removeQueued("shared", "a");
  assert.deepEqual(deleting.params, {
    threadId: "a",
    queuedSubmissionId: "shared",
  });
  queues.a = [];
  peer.notify("thread/queue/changed", { threadId: "a" });
  await until(() => !client.state.queued.length);
  await client.openThread("b");
  await until(() => client.state.queued.length);
  await assert.rejects(client.removeQueued("shared", "a"), /session changed/);
  const counts = peer.messages.filter(
    (q) => q.method === "thread/queue/list",
  ).length;
  peer.respond(deleting, { deleted: true });
  assert.deepEqual(await remove, {
    threadId: "a",
    queuedSubmissionId: "shared",
    input: parts,
  });
  assert.deepEqual(client.state.queued, queues.b);
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/queue/list").length,
    counts,
  );
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/queue/delete").length,
    1,
  );
});

test("restores a legacy queue row only on a positive result, even while the follow-up list request is stalled", async (t) => {
  const input = [{ type: "text", text: "legacy text", text_elements: [] }];
  const pending = [];
  let rows = [
      { id: "one", content: input },
      { id: "unavailable" },
      { id: "unsupported", input: [null] },
    ],
    delay = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("a"), initialTurnsPage: page() });
    else if (q.method === "thread/queue/list") {
      if (!delay) p.respond(q, page(rows));
    } else if (q.method === "thread/queue/delete") pending.push(q);
    else return;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued.length === 3);
  assert.equal(await client.removeQueued("absent", "a"), null);
  for (const id of ["unavailable", "unsupported"])
    await assert.rejects(client.removeQueued(id, "a"), /restorable input/);
  assert.equal(pending.length, 0);
  for (const result of [null, {}, { deleted: "true" }, { deleted: 1 }]) {
    const deleting = client.removeQueued("one", "a");
    peer.respond(pending.at(-1), result);
    await assert.rejects(deleting, /did not confirm/);
    assert.equal(client.state.queued[0].id, "one");
  }
  const failed = client.removeQueued("one", "a");
  peer.receive({
    id: pending.at(-1).id,
    error: { message: "Already starting" },
  });
  await assert.rejects(failed, /Already starting/);
  const gone = client.removeQueued("one", "a");
  rows = rows.slice(1);
  peer.respond(pending.at(-1), { deleted: false });
  assert.equal(await gone, null);
  assert.deepEqual(client.state.queued, rows);
  rows = [{ id: "legacy", content: input }];
  peer.notify("thread/queue/changed", { threadId: "a" });
  await until(() => client.state.queued[0]?.id === "legacy");
  delay = true;
  const deleted = client.removeQueued("legacy", "a");
  peer.respond(pending.at(-1), { deleted: true });
  assert.deepEqual(await deleted, {
    threadId: "a",
    queuedSubmissionId: "legacy",
    input,
  });
  assert.deepEqual(client.state.queued, []);
});

async function catalogPreviewPages(t, ids, options) {
  let held = [],
    immediate = false,
    active = 0,
    peak = 0;
  const turns = [],
    pages = [];
  const { client, peer } = await fixture(t, (p, q) => {
    const { threadId, cursor } = q.params ?? {};
    if (q.method === "thread/list") {
      p.respond(
        q,
        page(
          q.params.sectionId || q.params.sourceKinds.length
            ? []
            : ids.map((id, i) =>
                row(id, 100 - i, { source: "cli", canAcceptDirectInput: true }),
              ),
        ),
      );
    } else if (q.method === "thread/turns/list") {
      turns.push(threadId);
      p.respond(q, page([turn("latest")]));
    } else if (q.method === "thread/items/list") {
      active++;
      peak = Math.max(peak, active);
      pages.push({ id: threadId, cursor });
      assert.equal(q.params.limit, 16);
      assert.deepEqual(q.params.deferOutput, {
        commandExecution: true,
        mcpToolCall: true,
      });
      const respond = (result) => {
        active--;
        p.respond(q, result);
      };
      if (immediate)
        respond(
          page([
            { item: assistant("reply", "new reply") },
            { item: user("prompt", "new prompt") },
          ]),
        );
      else
        held.push({
          id: threadId,
          cursor,
          respond,
          reject() {
            active--;
            p.receive({
              id: q.id,
              error: { code: -32000, message: "Old read failed." },
            });
          },
        });
    } else return;
    return true;
  }, options);
  const question = {
    ...assistant("choice", "Continue?"),
    delivery: "async",
    questions: [{ title: "Continue?", options: ["Yes", "No"] }],
  };
  return {
    client,
    peer,
    turns,
    pages,
    get held() {
      return held;
    },
    get peak() {
      return peak;
    },
    advance() {
      const n = held.findIndex((q) => q.cursor);
      assert(n >= 0);
      const q = held.splice(n, 1)[0];
      q.respond(
        page([{ item: assistant("update", "Working") }], q.cursor + "x"),
      );
    },
    first(id) {
      const n = held.findIndex((q) => q.id === id && !q.cursor);
      assert(n >= 0, id);
      held.splice(n, 1)[0].respond(page([{ item: question }], "next"));
    },
    finishAll() {
      immediate = true;
      const waiting = held;
      held = [];
      for (const q of waiting)
        q.respond(page([{ item: user("prompt", "initial prompt") }]));
    },
    changeOwner(reconnect = false) {
      immediate = true;
      if (reconnect) peer.close();
      else peer.notify("account/updated", {});
    },
  };
}

test("catalog previews follow the viewport and finish offscreen discovery on refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ids = Array.from({ length: 12 }, (_, i) => `row-${i}`);
  const visiblePreviewIds = new Set();
  const q = await catalogPreviewPages(t, ids, { visiblePreviewIds });
  await until(() => q.client.state.catalogStatus === "ready");
  assert.deepEqual(q.turns, []);

  for (const id of ids.slice(0, 4)) visiblePreviewIds.add(id);
  q.client.loadVisiblePreviews();
  await until(() => q.held.length === 3);
  visiblePreviewIds.clear();
  visiblePreviewIds.add(ids[10]);
  q.client.loadVisiblePreviews();
  q.client.setFocusedPreview(ids[11]);
  q.finishAll();
  await until(() => q.client.state.threads.find(row => row.id === ids[10])?.lastMessage);
  assert.deepEqual(q.turns, [ids[0], ids[1], ids[2], ids[11], ids[10]]);

  // A pending catalog metadata refresh must not block previews for already listed rows.
  let heldRefresh;
  const respond = q.peer.handler;
  q.peer.handler = (peer, request) => {
    if (request.method !== "thread/loaded/list") return respond(peer, request);
    heldRefresh = request;
    return true;
  };
  t.mock.timers.tick(4000);
  await until(() => heldRefresh && q.client.state.threads.every(row => row.latestPrompt));
  q.peer.respond(heldRefresh, page());
  assert.deepEqual([...q.turns].sort(), [...ids].sort());
  assert.deepEqual(q.client.state.threads.map(row => row.id), ids);
  assert.equal(q.peak, 3);
});

test("pending previews follow moved rows and discard removed or superseded versions", async t => {
  const [removed, revised, moved] = [3, 2, 1].map(n => projectRow(n, n, { historyMode: "legacy" }));
  let listed = [removed, revised, moved];
  const reads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list")
      p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : listed));
    else if (q.method === "thread/turns/list") reads.push(q);
    else return;
    return true;
  });
  await until(() => reads.length === 3);
  listed = [{ ...revised, recencyAt: 4 }, moved];
  await client.refresh();
  peer.notify("thread/name/updated", { threadId: moved.id, threadName: "Renamed" });

  const reply = (request, text) => peer.respond(request, page([turn("saved", [assistant("reply", text)])]));
  for (const request of reads.splice(0)) reply(request, request.params.threadId);
  await until(() => reads.length === 1);
  assert.equal(reads[0].params.threadId, revised.id);
  assert.deepEqual(client.state.threads.map(row => [row.id, row.lastMessage]), [
    [revised.id, undefined], [moved.id, moved.id],
  ]);
  assert.equal(client.state.threads[1].name, "Renamed");
  reply(reads[0], "Updated reply");
  await until(() => !client.catalogPreviewsPending);
  assert.equal(client.state.threads[0].lastMessage, "Updated reply");
});

test("catalog attention tracks status and membership across ordinary row updates", async t => {
  const thread = projectRow(4);
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return false;
    p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [thread]));
    return true;
  });
  await until(() => client.catalogSessionById(thread.id) && !client.catalogPreviewsPending);
  const initial = client.catalogAttentionRevision;
  peer.notify("thread/name/updated", { threadId: thread.id, threadName: "Updated" });
  assert.equal(client.catalogSessionById(thread.id).name, "Updated");
  assert.equal(client.catalogAttentionRevision, initial);
  const notifyStatus = (type, activeFlags) => peer.notify("thread/status/changed", {
    threadId: thread.id, status: { type, ...(activeFlags && { activeFlags }) },
  });
  notifyStatus("active", []);
  assert.equal(client.catalogSessionById(thread.id).status.type, "active");
  assert.equal(client.catalogAttentionRevision, initial);
  notifyStatus("idle");
  assert.equal(client.catalogAttentionRevision, initial);
  notifyStatus("active", ["waitingOnApproval"]);
  const waiting = client.catalogAttentionRevision;
  assert.notEqual(waiting, initial);
  notifyStatus("active", ["waitingOnUserInput"]);
  assert.deepEqual(client.catalogSessionById(thread.id).status.activeFlags, ["waitingOnUserInput"]);
  assert.equal(client.catalogAttentionRevision, waiting);
  notifyStatus("active", []);
  const running = client.catalogAttentionRevision;
  assert.notEqual(running, waiting);
  notifyStatus("systemError");
  const error = client.catalogAttentionRevision;
  assert.notEqual(error, running);
  peer.notify("thread/archived", { threadId: thread.id });
  assert.equal(client.catalogSessionById(thread.id), null);
  assert.notEqual(client.catalogAttentionRevision, error);
});

test("open child previews share workers with visible rows and revalidate after an account change", async t => {
  const parent = projectRow(11);
  const child = (n, owner = parent.id) => projectRow(n, n, {
    parentThreadId: owner, source: { subAgent: { thread_spawn: { parent_thread_id: owner } } },
  });
  const children = Array.from({ length: 8 }, (_, i) => child(20 + i));
  const visible = projectRow(100), visiblePreviewIds = new Set();
  const held = [], reads = [];
  let peak = 0, currentChildren = children;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list") p.respond(q, page(q.params.sectionId ? [] :
      q.params.sourceKinds.length ? currentChildren : [parent, visible]));
    else if (q.method === "thread/resume") p.respond(q, { thread: parent, initialTurnsPage: page() });
    else if (q.method === "thread/turns/list") {
      reads.push(q.params.threadId);
      held.push(() => p.respond(q, page([turn("work", [], "completed")])));
      peak = Math.max(peak, held.length);
    } else return false;
    return true;
  }, { visiblePreviewIds, scheduleHistory() {} });
  await until(() => client.state.catalogStatus === "ready");
  await client.openThread(parent.id);
  visiblePreviewIds.add(visible.id);
  client.setChildPreviewParent(parent.id);
  await until(() => held.length === 3);
  assert.equal(reads[1], visible.id);
  while (held.length) {
    held.shift()();
    await setImmediate();
  }
  assert.equal(peak, 3);
  assert.equal(reads.filter(id => children.some(row => row.id === id)).length, 8);
  reads.length = 0;
  currentChildren = [child(31), child(32, projectRow(200).id)];
  peer.notify("account/updated", {});
  await until(() => reads.includes(currentChildren[0].id));
  assert(!reads.includes(currentChildren[1].id));
  assert(!reads.some(id => children.some(row => id === row.id)));
});

test("extra preview reads serve the initial and scrolled viewport only", async (t) => {
  const rows = Array.from({ length: 18 }, (_, i) => projectRow(i + 1, 100 - i));
  const visible = new Set(rows.slice(0, 8).map(r => r.id)), held = [];
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, { webCatalogItemPage: true });
    else if (q.method === "thread/list") peer.respond(q, page(q.params.sourceKinds.length || q.params.sectionId ? [] : rows));
    else if (q.method === "thread/turns/list") {
      assert(Array.isArray(q.params.webCatalogItemPage));
      held.push({ id: q.params.threadId, finish: () => peer.respond(q, page([])) });
    } else return;
    return true;
  }, { visiblePreviewIds: visible });
  await until(() => held.length === 6);
  assert.deepEqual(held.map(q => q.id), rows.slice(0, 6).map(row => row.id));
  visible.clear();
  for (const row of rows.slice(8, 14)) visible.add(row.id);
  client.loadVisiblePreviews();
  assert.equal(held.length, 6);
  for (const q of held.splice(0)) q.finish();
  await until(() => held.length === 6);
  assert.deepEqual(held.map(q => q.id), rows.slice(8, 14).map(row => row.id));
  for (const q of held.splice(0)) q.finish();
  await setImmediate();
  assert.deepEqual(held, []);
});

test("a collapsed visible parent loads outcomes for every generation before the background poll", async (t) => {
  const ids = [1, 2, 3, 4, 5, 6, 7].map(n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  const [parent, other, child, grandchild, leaf, cycleA, cycleB] = ids;
  const reads = [];
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "thread/list") {
      const root = id => row(id, 100, { source: "cli" });
      const agent = (id, parentThreadId) => row(id, 99, { parentThreadId, source: { subAgent: { thread_spawn: { parent_thread_id: parentThreadId } } } });
      const agents = [agent(leaf, grandchild), agent(grandchild, child), agent(child, parent), agent(cycleA, cycleB), agent(cycleB, cycleA)];
      peer.respond(q, page(q.params.sectionId ? [] : q.params.sourceKinds.length ? agents : [root(parent), root(other)]));
    } else if (q.method === "thread/turns/list") {
      reads.push(q.params.threadId);
      peer.respond(q, page([turn("saved", [], "interrupted")]));
    } else return false;
    return true;
  }, { visiblePreviewIds: new Set([parent]) });
  await until(() => client.state.threads.find(row => row.id === leaf)?.latestTurn);
  assert.deepEqual(new Set(reads), new Set([parent, child, grandchild, leaf]));
  assert.equal(client.state.threads.find(row => row.id === leaf).latestTurn.status, "interrupted");
});

test("filtered previews take the next available worker and share starts with hidden sessions", async (t) => {
  const ids = Array.from({ length: 12 }, (_, i) => `session-${i}`);
  const q = await catalogPreviewPages(t, ids);
  await until(() => q.held.length === 3);
  q.client.setCatalogPreviewPriority(new Set(ids.slice(7)));
  q.client.setFocusedPreview(ids[11]);
  function finish(id) {
    const at = q.held.findIndex((call) => call.id === id && !call.cursor);
    assert(at >= 0, id);
    q.held
      .splice(at, 1)[0]
      .respond(
        page([
          { item: assistant("reply", "Ready") },
          { item: user("prompt", "Check") },
        ]),
      );
  }
  finish(ids[0]);
  await until(() => q.held.some((call) => call.id === ids[11]));
  q.client.setFocusedPreview(null);
  q.client.setCatalogPreviewPriority(new Set([ids[10], ids[9]]));
  finish(ids[1]);
  await until(() => q.held.some((call) => call.id === ids[3]));
  finish(ids[2]);
  await until(() => q.held.some((call) => call.id === ids[9]));
  assert.deepEqual(q.turns.slice(0, 6), [
    ids[0],
    ids[1],
    ids[2],
    ids[11],
    ids[3],
    ids[9],
  ]);
  q.client.setCatalogPreviewPriority(null);
  q.finishAll();
  await until(() => q.client.state.threads.every((row) => row.latestPrompt));
  assert.deepEqual([...q.turns].sort(), [...ids].sort());
  assert.equal(q.peak, 3);
});

test("a short catalog row finishes while three long previews have more pages", async (t) => {
  const ids = ["long1", "long2", "long3", "short"],
    q = await catalogPreviewPages(t, ids);
  await until(() => q.held.length === 3);
  for (const id of ids.slice(0, 3)) q.first(id);
  await until(() => q.held.some((call) => call.id === "short"));
  assert(q.held.some((call) => call.cursor));
  await q.client.refresh(true);
  assert.deepEqual(q.turns, ids);
  const n = q.held.findIndex((call) => call.id === "short");
  q.held
    .splice(n, 1)[0]
    .respond(
      page([
        { item: assistant("answer", "short answer") },
        { item: user("prompt", "short prompt") },
      ]),
    );
  await until(
    () =>
      q.client.state.threads.find((row) => row.id === "short").lastMessage ===
      "short answer",
  );
  assert(
    q.client.state.threads
      .slice(0, 3)
      .every((row) => row.latestPrompt === undefined),
  );
  q.finishAll();
  await until(() => q.client.state.threads.every((row) => row.latestPrompt));
  assert(
    q.client.state.threads
      .slice(0, 3)
      .every((row) => row.hasPendingAsyncQuestion),
  );
  assert.equal(q.peak, 3);
  assert.deepEqual(q.turns, ids);
});

test("queued long previews alternate with new sessions and stay bounded across refresh and account changes", async (t) => {
  const ids = Array.from({ length: 10 }, (_, i) => `row${i}`),
    q = await catalogPreviewPages(t, ids);
  await until(() => q.held.length === 3);
  for (let i = 0; i < 20; i++) {
    await until(() => q.held.length === 3);
    const first = q.held.find((call) => !call.cursor);
    if (first) q.first(first.id);
    else if (q.turns.length < 6) q.advance();
    else break;
  }
  assert.deepEqual(q.turns, ids.slice(0, 6));
  assert(
    q.pages.findIndex((call) => call.cursor) <
      q.pages.findIndex((call) => call.id === ids[4]),
  );
  await q.client.refresh(true);
  assert.deepEqual(q.turns, ids.slice(0, 6));
  const prior = q.held.splice(0);
  const checked = q.turns.length;
  q.client.setCatalogPreviewPriority(new Set([ids.at(-1)]));
  q.client.setFocusedPreview(ids.at(-2));
  q.changeOwner();
  await until(
    () =>
      q.client.state.catalogStatus === "ready" &&
      q.client.state.threads.length === ids.length,
  );
  assert.equal(q.turns.length, checked);
  prior.shift().reject();
  await until(() => q.turns.length > checked);
  assert.equal(q.turns[checked], ids[0]);
  for (const old of prior)
    old.respond(page([{ item: user("old", "old owner prompt") }]));
  await until(
    () =>
      q.client.state.threads.length === ids.length &&
      q.client.state.threads.every((row) => row.lastMessage === "new reply"),
  );
  const freshCount = q.turns.length;
  await setImmediate();
  assert.equal(q.peak, 3);
  assert(
    q.client.state.threads.every(
      (row) =>
        row.latestPrompt === "new prompt" && !row.hasPendingAsyncQuestion,
    ),
  );
  assert.equal(q.turns.length, freshCount);
});

test("a reconnected catalog can fill its workers while replies on the closed peer are held", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const q = await catalogPreviewPages(t, ["one", "two", "three", "four"]);
  await until(() => q.held.length === 3);
  for (const id of ["one", "two", "three"]) q.first(id);
  await until(() => q.held.length === 3);
  const prior = q.held.splice(0);
  q.changeOwner(true);
  t.mock.timers.tick(2000);
  await until(
    () =>
      q.client.state.threads.length === 4 &&
      q.client.state.threads.every((row) => row.latestPrompt === "new prompt"),
  );
  for (const call of prior)
    call.respond(page([{ item: user("old", "obsolete prompt") }]));
  await setImmediate();
  assert(
    q.client.state.threads.every((row) => row.latestPrompt === "new prompt"),
  );
});

test("lists recent sessions, loaded children, current last interactions, and older results", async (t) => {
  const queries = [];
  const previewCalls = [];
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "thread/list") {
      queries.push(q.params);
      const interactive = q.params.sourceKinds.length === 0;
      const more = q.params.limit > 25;
      const filler = Array.from({ length: 24 }, (_, n) => row(`old-${n}`, -n));
      peer.respond(
        q,
        interactive
          ? page(
              [
                row("interactive", 3, { preview: "opening" }),
                ...filler,
                ...(more ? [row("older", -30)] : []),
              ],
              more ? null : "next",
            )
          : page([row("exec", 4)]),
      );
    } else if (q.method === "thread/loaded/list")
      peer.respond(q, page(["child", "exec"]));
    else if (q.method === "thread/read")
      peer.respond(q, { thread: row("child", 2, { parentThreadId: "exec" }) });
    else if (q.method === "thread/turns/list") {
      previewCalls.push(q.params.threadId);
      peer.respond(q, page([turn("t")]));
    } else if (q.method === "thread/items/list") {
      peer.respond(
        q,
        page([
          { item: assistant("a", "recent reply") },
          { item: user("u", "recent prompt") },
        ]),
      );
    } else return;
    return true;
  });
  await until(
    () =>
      client.state.threads.every((thread) => thread.lastMessage) &&
      client.state.threads.length === 26,
  );
  assert.deepEqual(
    client.state.threads.slice(0, 3).map((thread) => thread.id),
    ["exec", "interactive", "child"],
  );
  assert.equal(client.state.threads[1].latestPrompt, "recent prompt");
  assert.ok(client.state.hasMoreThreads);
  assert.ok(
    queries.every(
      (p) =>
        p.currentAccountOnly && p.useStateDbOnly && p.sortKey === "recency_at",
    ),
  );
  await client.loadMoreThreads();
  assert.equal(client.state.threads.at(-1).id, "older");
  assert.equal(client.state.hasMoreThreads, false);
  await client.refresh();
  assert.equal(previewCalls.filter((id) => id === "interactive").length, 1);
});

test("refreshes image-only prompt counts without changing the saved prompt text", async (t) => {
  let revision = 1;
  let fail = false;
  const responses = [
    [
      { type: "image", imageRef: "reference" },
      { type: "localImage", path: "/project/chart.png" },
    ],
    [{ type: "text", text: "Checking both images" }, { type: "image" }],
  ];
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "thread/list") {
      peer.respond(
        q,
        page(q.params.sourceKinds?.length ? [] : [row("images", revision)]),
      );
    } else if (q.method === "thread/turns/list") {
      peer.respond(q, page([turn(String(revision))]));
    } else if (q.method === "thread/items/list") {
      if (fail)
        peer.receive({ id: q.id, error: { code: -1, message: "Unavailable" } });
      else
        peer.respond(
          q,
          page([
            { item: assistant("reply", "Saved reply") },
            {
              item: {
                type: "userMessage",
                id: "prompt",
                content: responses[revision === 1 ? 0 : 1],
              },
            },
          ]),
        );
    } else return false;
    return true;
  });
  const latest = () => client.state.threads[0];
  await until(() => latest()?.latestPromptAttachment === "2 images attached");
  assert.equal(latest().latestPrompt, "");
  await client.refresh();
  assert.equal(latest().latestPromptAttachment, "2 images attached");
  revision++;
  fail = true;
  await client.refresh(true);
  await until(
    () =>
      latest().latestTurn?.id === String(revision) &&
      latest().latestPromptAttachment === "",
  );
  revision++;
  fail = false;
  await client.refresh(true);
  await until(() => latest().latestPrompt === "Checking both images");
  assert.equal(latest().latestPromptAttachment, "");
});

test("delivers native image inputs for new turns, steering, and queued follow-ups", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("one"), initialTurnsPage: page([]) });
    else if (
      ["turn/start", "turn/steer", "thread/queue/add"].includes(q.method)
    )
      p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  const url = "data:image/png;base64,AA==";
  const image = { type: "image", url };
  await client.send("", [url]);
  assert.deepEqual(peer.messages.at(-1).params.input, [image]);
  peer.notify("turn/started", {
    threadId: "one",
    turn: turn("running", [], "inProgress"),
  });
  await client.send("Look", [url]);
  assert.deepEqual(peer.messages.at(-1).params.input, [
    { type: "text", text: "Look", text_elements: [] },
    image,
  ]);
  assert.equal(peer.messages.at(-1).params.expectedTurnId, "running");
  await client.queue("", [url]);
  assert.equal(peer.messages.at(-1).method, "thread/queue/add");
  assert.deepEqual(peer.messages.at(-1).params.input, [image]);
  const count = peer.messages.length;
  await assert.rejects(
    client.send("é".repeat(8 * 1024 * 1024), [url]),
    /16 MiB encoded message/,
  );
  assert.equal(peer.messages.length, count);
});

test("fits file uploads using the UTF-8 bytes of the JSON envelope", () => {
  for (const name of ["note", 'Résumé "集".docx', "📄".repeat(40), "📄" + "a".repeat(80) + "\u2028é"]) {
    const params = { threadId: sideParent, name, dataBase64: "" };
    const envelope = JSON.stringify({ id: "web-" + Number.MAX_SAFE_INTEGER, method: "web/promptAttachment/upload", params });
    const max = 3 * Math.floor((MAX_WEB_FRAME_BYTES - Buffer.byteLength(envelope)) / 4);
    assert(promptUploadFits(sideParent, { name, size: max }));
    assert(!promptUploadFits(sideParent, { name, size: max + 1 }));
  }
});

test("sends a mixed-script frame at the byte limit and rejects one extra byte", async t => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("one"), initialTurnsPage: page([]) });
    else if (q.method === "turn/start") p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  const suffix = "é\u2028集📄";
  await client.send(suffix);
  const sample = peer.messages.at(-1);
  const next = { ...sample, id: `web-${Number(sample.id.slice(4)) + 1}` };
  const padding = "x".repeat(MAX_WEB_FRAME_BYTES - Buffer.byteLength(JSON.stringify(next)));
  await client.send(padding + suffix);
  assert.equal(Buffer.byteLength(JSON.stringify(peer.messages.at(-1))), MAX_WEB_FRAME_BYTES);
  const sent = peer.messages.length;
  await assert.rejects(client.send(suffix + padding + "x"), /16 MiB encoded message/);
  assert.equal(peer.messages.length, sent);
});

test("uploads prompt files on the selected thread and delivers their paths", async t => {
  const uploads = [], deliveries = [], prefix = "data:application/octet-stream;base64,";
  const savedPath = (thread, name) => thread === sideParent
    ? `C:\\attachments\\${name}` : `\\\\server\\share\\${name}`;
  const fallback = sideResponses();
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "web/promptAttachment/upload") {
      uploads.push(q.params);
      peer.respond(q, { path: savedPath(q.params.threadId, q.params.name) });
    } else if (["turn/start", "turn/steer", "thread/queue/add"].includes(q.method)) {
      deliveries.push(q);
      peer.respond(q, {});
    } else return fallback(peer, q);
    return true;
  });
  const large = "A".repeat(9 * 1024 * 1024);
  const file = (name, data = "") => ({ type: "file", name, url: prefix + data });
  const pathInput = (thread, name) => ({
    type: "text", text: "Attached file " + JSON.stringify(savedPath(thread, name)), text_elements: [],
  });
  await client.openThread(sideParent);
  await client.send("", [file("large one", large), file("large two", large)]);
  assert.deepEqual(uploads.map(q => [q.threadId, q.name, q.dataBase64.length]), [
    [sideParent, "large one", large.length], [sideParent, "large two", large.length],
  ]);
  assert.equal(deliveries[0].method, "turn/steer");
  assert.deepEqual(deliveries[0].params.input, [pathInput(sideParent, "large one"), pathInput(sideParent, "large two")]);
  await client.queue("", [file("queued")]);
  assert.equal(deliveries[1].method, "thread/queue/add");
  assert.deepEqual(deliveries[1].params.input, [pathInput(sideParent, "queued")]);
  await client.createSideChat("", [file("side.docx")]);
  assert.deepEqual(uploads.at(-1), { threadId: sideChild, name: "side.docx", dataBase64: "" });
  assert.equal(deliveries[2].method, "turn/start");
  assert.deepEqual(deliveries[2].params.input, [pathInput(sideChild, "side.docx")]);
  await assert.rejects(client.send("", [file("oversize", "A".repeat(16 * 1024 ** 2))]), /16 MiB encoded upload limit/);
  assert.equal(uploads.length, 4);
  assert.equal(deliveries.length, 3);
});

test("sends document bytes in a Blob when the web server advertises binary uploads", async t => {
  const accepted = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { webBinaryPromptFiles: true });
    else if (q.method === "thread/resume") p.respond(q, {thread: row(sideParent), initialTurnsPage: page()});
    else if (q.method === "turn/start") { accepted.push(q.params.input); p.respond(q, {}); }
    else return;
    return true;
  });
  await client.openThread(sideParent);
  const bytes = Uint8Array.of(80, 75, 3, 4, 10, 0, 255);
  const name = 'Résumé "集".docx';
  const path = "/uploads/" + name;
  const send = peer.send.bind(peer);
  const uploads = [];
  peer.send = frame => {
    if (frame instanceof Blob) uploads.push(frame);
    else send(frame);
  };
  const delivery = client.send("", [{type: "file", name, blob: new Blob([bytes])}]);
  await until(() => uploads.length === 1);
  const frame = Buffer.from(await uploads[0].arrayBuffer());
  const end = frame.indexOf(10);
  const header = JSON.parse(frame.subarray(0, end));
  assert.deepEqual(header, {id: header.id, threadId: sideParent, name});
  assert.match(header.id, /^web-\d+$/);
  assert.deepEqual(frame.subarray(end + 1), Buffer.from(bytes));
  peer.respond(header, {path});
  await delivery;
  assert.equal(accepted[0][0].text, "Attached file " + JSON.stringify(path));
  const longest = {...header, id: "web-" + Number.MAX_SAFE_INTEGER};
  const max = MAX_WEB_FRAME_BYTES - Buffer.byteLength(JSON.stringify(longest) + "\n");
  assert(promptUploadFits(sideParent, { name, size: max }, true));
  assert(!promptUploadFits(sideParent, { name, size: max + 1 }, true));
});

test("overlaps two file uploads, preserves order and stops a failed batch before retry", async t => {
  const uploads = [], turns = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "web/promptAttachment/upload") uploads.push(q);
    else if (q.method === "turn/start") { turns.push(q); p.respond(q, {}); }
    else if (q.method === "thread/resume") p.respond(q, {thread: row("one"), initialTurnsPage: page([])});
    else return;
    return true;
  });
  await client.openThread("one");
  const file = name => ({type: "file", name, url: "data:application/octet-stream;base64,AP8="});
  const image = {type: "image", url: "data:image/png;base64,AA=="};
  const parts = [file("one.docx"), image, file("two.bin"), file("three")];
  const accept = q => peer.respond(q, {path: "/uploads/" + q.params.name});
  const sending = client.send("", parts);
  await until(() => uploads.length >= 2);
  assert.equal(uploads.length, 2);
  peer.receive({id: uploads[1].id, error: {code: -32000, message: "Upload unavailable"}});
  await setImmediate();
  accept(uploads[0]);
  await assert.rejects(sending, /Upload unavailable/);
  assert.equal(uploads.length, 2);
  assert.equal(turns.length, 0);

  const retry = client.send("", parts);
  await until(() => uploads.length >= 4);
  assert.equal(uploads.length, 4);
  accept(uploads[3]);
  await until(() => uploads.length === 5);
  accept(uploads[4]);
  assert.equal(turns.length, 0);
  accept(uploads[2]);
  await retry;
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].params.input, parts.map(part => part === image ? image : {
    type: "text", text: "Attached file " + JSON.stringify("/uploads/" + part.name), text_elements: [],
  }));
});

test("preflights recovered files across an upload request ID width change", async t => {
  const uploads = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.respond(q, {thread: row(sideParent), initialTurnsPage: page()});
    else if (q.method === "turn/start") p.respond(q, {});
    else if (q.method === "web/promptAttachment/upload") {
      uploads.push(q.params.name);
      p.respond(q, {path: "/files/" + q.params.name});
    } else return;
    return true;
  });
  await client.openThread(sideParent);
  const next = () => Number(peer.messages.at(-1).id.slice(4)) + 1;
  const rollover = 10 ** String(next()).length - 1;
  while (next() < rollover) await client.send("Advance the request ID");
  const method = "web/promptAttachment/upload";
  let name = 'Résumé "集".docx';
  const room = id => MAX_WEB_FRAME_BYTES - Buffer.byteLength(JSON.stringify({
    id: "web-" + id, method, params: {threadId: sideParent, name, dataBase64: ""},
  }));
  name += "x".repeat(room(rollover) % 4);
  const file = (name, length) => ({type: "file", name, url: PROMPT_FILE_URL + "A".repeat(length)});
  const first = file("small", 4);
  await assert.rejects(client.send("", [first, file(name, room(rollover))]), /16 MiB encoded upload limit/);
  assert.deepEqual(uploads, []);
  await client.send("", [first, file(name, 4 * Math.floor(room(Number.MAX_SAFE_INTEGER) / 4))]);
  assert.deepEqual(uploads, ["small", name]);
});

test("preserves recovered native attachments and skill identities on send, steer and requeue", async (t) => {
  const restored = { type: "skill", name: "inspect", path: "/two/SKILL.md" };
  const parts = [
    restored,
    { type: "image", url: "data:image/png;base64,AA==", detail: "original" },
    { type: "image", fileId: "fixture-image", detail: "high" },
    { type: "localImage", path: "/fixture/p.png", detail: "low" },
    { type: "mention", name: "docs", path: "/fixture/refs" },
    { type: "audio", fileId: "audio-id" },
    { type: "audio", url: "data:audio/wav;base64,AA==" },
    { type: "localAudio", path: "/fixture/a.wav" },
  ];
  const requests = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("a", 1, { cwd: "/repo" }),
        initialTurnsPage: page(),
      });
    else if (q.method === "skills/list")
      p.respond(q, {
        data: [
          {
            cwd: "/repo",
            skills: [
              { name: "inspect", enabled: true, path: "/one/SKILL.md" },
              { ...restored, enabled: true },
              { name: "search", enabled: true, path: "/search/SKILL.md" },
            ],
          },
        ],
      });
    else if (
      ["turn/start", "turn/steer", "thread/queue/add"].includes(q.method)
    ) {
      requests.push(q);
      p.respond(q, {});
    } else return;
    return true;
  });
  await client.openThread("a");
  await client.send("Try $inspect", parts);
  assert.equal(
    peer.messages.filter((q) => q.method === "skills/list").length,
    0,
  );
  assert.deepEqual(requests.at(-1).params.input, [
    { type: "text", text: "Try $inspect", text_elements: [] },
    ...parts,
  ]);
  peer.notify("turn/started", {
    threadId: "a",
    turn: turn("active", [], "inProgress"),
  });
  await client.send("", parts);
  assert.equal(requests.at(-1).method, "turn/steer");
  assert.deepEqual(requests.at(-1).params.input, parts);
  await client.queue(
    "Pair [$inspect](skill:///two/SKILL.md) with $search",
    parts,
  );
  assert.deepEqual(requests.at(-1).params.input.slice(1), [
    { type: "skill", name: "search", path: "/search/SKILL.md" },
    ...parts,
  ]);
  assert.equal(
    peer.messages.filter((q) => q.method === "skills/list").length,
    1,
  );
});

test("keeps the latest live plan and combined diff on their turn", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    p.respond(q, {
      thread: row("one"),
      initialTurnsPage: page([turn("live")]),
    });
    return true;
  });
  await client.openThread("one");
  const base = { threadId: "one", turnId: "live" };
  peer.notify("turn/diff/updated", { ...base, diff: "first" });
  peer.notify("turn/diff/updated", { ...base, diff: "second" });
  peer.notify("turn/diff/updated", {
    ...base,
    threadId: "another",
    diff: "unrelated",
  });
  const steps = [{ step: "Check the patch", status: "completed" }];
  peer.notify("turn/plan/updated", {
    ...base,
    explanation: "Review it",
    plan: steps,
  });
  peer.notify("turn/completed", { threadId: "one", turn: turn("live") });
  assert.equal(client.state.turns.length, 1);
  assert.equal(client.state.turns[0].diff, "second");
  assert.deepEqual(client.state.turns[0].plan, {
    steps,
    explanation: "Review it",
  });
});

test("tracks the latest activity without reordering parallel tools", async (t) => {
  const tools = ["first", "second"].map((id) => ({
    id,
    type: "commandExecution",
    command: id,
  }));
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    p.respond(q, {
      thread: row("one"),
      initialTurnsPage: page([turn("t", tools, "inProgress")]),
    });
    return true;
  });
  await client.openThread("one");
  const event = { threadId: "one", turnId: "t" };
  peer.notify("item/started", { ...event, item: tools[1] });
  peer.notify("turn/diff/updated", { ...event, diff: "@@ patch" });
  peer.notify("item/commandExecution/outputDelta", {
    ...event,
    itemId: "first",
    delta: "Ready",
  });
  function checkOrder() {
    const { items, [activityOrder]: diffOrder } = client.state.turns[0];
    assert.deepEqual(
      items.map((item) => item.id),
      ["first", "second"],
    );
    assert.ok(
      items[0][activityOrder] > diffOrder &&
        diffOrder > items[1][activityOrder],
    );
  }
  checkOrder();
  peer.notify("turn/completed", { threadId: "one", turn: turn("t", tools) });
  checkOrder();
  peer.notify("item/reasoning/summaryTextDelta", {
    ...event,
    itemId: "r",
    summaryIndex: 0,
    delta: "Earlier part",
  });
  peer.notify("item/reasoning/textDelta", {
    ...event,
    itemId: "r",
    contentIndex: 0,
    delta: "Current part",
  });
  const reasoning = client.state.turns[0].items.at(-1);
  assert.equal(reasoning[reasoningPreview], "Current part");
  assert.deepEqual(JSON.parse(JSON.stringify(reasoning)), {
    id: "r",
    type: "reasoning",
    summary: ["Earlier part"],
    content: ["Current part"],
  });
});

test("keeps streamed item positions local to each resumed history", async (t) => {
  const firstReplies = [];
  const command = { id: "command", type: "commandExecution", aggregatedOutput: "" };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    const owner = q.params.threadId;
    const items = owner === "one"
      ? [assistant("first", ""), command, assistant("last", "")]
      : [assistant("last", "saved "), command, assistant("first", "new ")];
    p.respond(q, { thread: row(owner), initialTurnsPage: page([turn("t", items, "inProgress")]) });
    return true;
  }, { onAgentMessage: (...args) => firstReplies.push(args) });
  const delta = (itemId, text) => peer.notify("item/agentMessage/delta", {
    threadId: client.state.selectedId, turnId: "t", itemId, delta: text,
  });

  await client.openThread("one");
  const original = client.state.turns;
  delta("last", "A");
  delta("extra", "B");
  delta("last", "C");
  peer.notify("item/commandExecution/outputDelta", {
    threadId: "one", turnId: "t", itemId: "command", delta: "output",
  });
  assert.deepEqual(client.state.turns[0].items.map(item => item.text ?? item.aggregatedOutput),
    ["", "output", "AC", "B"]);
  assert.deepEqual(original[0].items.map(item => item.text ?? item.aggregatedOutput), ["", "", ""]);
  assert.equal(client.state.turns[0].items[0], original[0].items[0]);
  assert.deepEqual(firstReplies, [["one", "t", "last"], ["one", "t", "extra"]]);

  await client.openThread("two");
  delta("last", "reply");
  delta("first", "answer");
  assert.deepEqual(client.state.turns[0].items.map(item => item.text ?? item.aggregatedOutput),
    ["saved reply", "", "new answer"]);
});

test("loads the requested image once and checks its attachment slot on older gateways", async (t) => {
  const ref = {
    turnId: "t",
    itemId: "u",
    index: 2,
    width: 1,
    height: 1,
    sourceKey: "client:1",
  };
  const content = [
    { type: "localImage", path: "/project/earlier.png" },
    { type: "text", text: "Review" },
    { type: "image", imageRef: ref },
  ];
  const item = { id: "u", type: "userMessage", clientId: "client", content };
  const reads = [];
  let held,
    correct = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "test/0.178.0" });
    else if (q.method === "thread/resume") {
      assert.equal(q.params.initialTurnsPage.webSavedImages, true);
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([turn("t", [item])]),
      });
    } else if (q.method === "thread/images/read") {
      reads.push(q.params);
      held = q;
    } else if (q.method === "thread/items/read")
      p.respond(q, {
        data: [
          {
            turnId: "t",
            item: {
              ...item,
              clientId: correct ? "client" : "other",
              content: [
                ...content.slice(0, 2),
                { type: "image", url: "data:image/png;base64,YQ==" },
              ],
            },
          },
        ],
      });
    else return false;
    return true;
  });
  await client.openThread("one");
  const saved = client.state.turns[0].items[0];
  const read = () =>
    client.readSavedImage("one", saved, saved.content[2].imageRef);
  const a = read(),
    b = read();
  const rejected = Promise.all([
    assert.rejects(a, /unavailable/),
    assert.rejects(b, /unavailable/),
  ]);
  await until(() => held);
  assert.deepEqual(reads, [
    {
      threadId: "one",
      turnId: "t",
      itemId: "u",
      index: 2,
      sourceKey: "client:1",
    },
  ]);
  const unsupported = () =>
    peer.receive({
      id: held.id,
      error: { code: -32601, message: "Unsupported browser request" },
    });
  unsupported();
  await rejected;
  correct = true;
  held = null;
  const retry = read();
  await until(() => held);
  unsupported();
  assert.equal(await retry, "data:image/png;base64,YQ==");
  assert.equal(await read(), "data:image/png;base64,YQ==");
  assert.equal(reads.length, 2);
  await client.openThread("two");
  await assert.rejects(read(), /image changed/);
});

test("discards a pending image when the reader switches conversations", async (t) => {
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([
          turn("t", [
            {
              type: "imageGeneration",
              id: "g",
              imageRef: { turnId: "t", itemId: "g", index: 0 },
            },
          ]),
        ]),
      });
    else if (q.method === "thread/images/read") held = q;
    else return false;
    return true;
  });
  await client.openThread("one");
  const image = client.state.turns[0].items[0];
  const pending = assert.rejects(
    client.readSavedImage("one", image, image.imageRef),
    /session changed/i,
  );
  await until(() => held);
  await client.openThread("two");
  peer.respond(held, { result: "cHJpb3I=" });
  await pending;
  assert.equal(client.state.turns[0].items[0].result, undefined);
});

test("deduplicates saved output reads and discards a result after switching sessions", async (t) => {
  const saved = {
    type: "commandExecution",
    id: "cmd",
    completedAtMs: 500,
    aggregatedOutput: null,
    webOutputDeferred: true,
  };
  const reads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "test/0.178.0" });
    else if (q.method === "thread/resume") {
      assert.equal(q.params.initialTurnsPage.webToolOutput, true);
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([turn("turn", [saved])]),
      });
    } else if (q.method === "thread/items/read") reads.push(q);
    else return false;
    return true;
  });
  await client.openThread("one");
  const item = client.state.turns[0].items[0];
  const first = client.loadSavedToolOutputs("one", "turn", [item]);
  const second = client.loadSavedToolOutputs("one", "turn", [item]);
  await until(() => reads.length === 1);
  const stale = Promise.all([
    assert.rejects(first, /session changed/i),
    assert.rejects(second, /session changed/i),
  ]);
  await client.openThread("two");
  peer.respond(reads[0], {
    data: [
      {
        turnId: "turn",
        item: { ...saved, aggregatedOutput: "Prior session output" },
      },
    ],
  });
  await stale;
  assert.equal(client.state.turns[0].items[0].aggregatedOutput, null);
  await assert.rejects(
    client.loadSavedToolOutputs("two", "turn", [item]),
    /item changed/,
  );
  assert.equal(reads.length, 1);
});

test("loads a deferred legacy output from an ordinary older gateway turn page", async (t) => {
  const pending = {
    type: "mcpToolCall",
    id: "tool",
    result: { content: [] },
    webOutputDeferred: true,
  };
  const full = {
    ...pending,
    result: { content: [{ type: "text", text: "Saved report" }] },
  };
  const reads = [];
  let ambiguous = true;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one", 1, { historyMode: "legacy" }),
        initialTurnsPage: page([turn("target", [pending])]),
      });
    else if (q.method === "thread/turns/list" && q.params.itemsView === "notLoaded")
      p.respond(q, page(ambiguous ? [turn("target"), turn("target")] : [turn("target")]));
    else if (q.method === "thread/read" && q.params.includeTurns)
      p.respond(q, {thread: row("one", 1, {historyMode: "legacy", turns: [turn("target"), turn("target")]})});
    else if (
      q.method === "thread/turns/list" &&
      q.params.webToolOutput?.itemIds
    ) {
      reads.push(q.params.cursor);
      p.respond(
        q,
        q.params.cursor === "earlier"
          ? page([turn("target", [full])])
          : page([turn("newer")], "earlier"),
      );
    } else return false;
    return true;
  });
  await client.openThread("one");
  const load = () => client.loadSavedToolOutputs("one", "target", [client.state.turns[0].items[0]]);
  await assert.rejects(load(), /multiple attempts/);
  assert.equal(client.state.turns[0].items[0].webOutputDeferred, true);
  ambiguous = false;
  await load();
  assert.deepEqual(reads, [undefined, "earlier", undefined, "earlier"]);
  assert.deepEqual(
    client.state.turns[0].items[0].result.content,
    full.result.content,
  );
  assert.equal(client.state.turns[0].items[0].webOutputDeferred, undefined);
});

test("reads legacy tool output at its saved occurrence when a newer attempt reuses both IDs", async t => {
  const first = { type: "commandExecution", id: "tool", completedAtMs: 1, webOutputDeferred: true };
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {thread: row("one", 1, {historyMode: "legacy"}),
        initialTurnsPage: {...page([turn("repeat", [first])]), backwardsCursor: "first"}});
    } else if (q.params?.webToolOutput?.itemIds) {
      assert.equal(q.params.cursor, "first");
      assert.equal(q.params.limit, 1);
      p.respond(q, {matchedTurn: true, backwardsCursor: echoed, data: [{turnId: "repeat",
        item: {...first, aggregatedOutput: echoed === "first" ? "First report" : "Other report"}}]});
    } else if (q.method === "thread/turns/list" && q.params.itemsView === "notLoaded") {
      assert.equal(q.params.cursor, "first");
      p.respond(q, {...page([turn("repeat")]), backwardsCursor: "another"});
    } else return false;
    return true;
  }, {scheduleHistory() {}});
  await client.openThread("one");
  const pending = client.state.turns[0].items[0];
  const load = () => client.loadSavedToolOutputs("one", "repeat", [pending]);
  let echoed;
  for (echoed of ["other", null, undefined]) {
    await assert.rejects(load(), /distinguish this saved item/);
    assert.equal(client.state.turns[0].items[0], pending);
  }
  echoed = "first";
  await load();
  assert.equal(client.state.turns[0].items[0].aggregatedOutput, "First report");
});

test("a saved legacy attempt keeps its inclusive cursor through live deltas and completion", async t => {
  const build = "a".repeat(40);
  const current = turn("repeat", [assistant("reply", "First")], "inProgress");
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { buildCommit: build, webServerBuildCommit: build });
    else if (q.method === "thread/resume") p.respond(q, {
      thread: row("one", 1, { historyMode: "legacy" }),
      initialTurnsPage: { ...page([current]), backwardsCursor: "saved-attempt" },
    });
    else return false;
    return true;
  });
  await client.openThread("one");
  const cursor = () => client.searchTurnCursor(client.state.turns.at(-1));
  const event = (method, params) => peer.notify(method, { threadId: "one", turnId: "repeat", ...params });
  assert.equal(cursor(), "saved-attempt");
  event("turn/started", { turn: turn("repeat", [], "inProgress") });
  assert.equal(cursor(), "saved-attempt");
  event("item/agentMessage/delta", { itemId: "reply", delta: " reply." });
  assert.equal(cursor(), "saved-attempt");
  event("item/completed", { item: assistant("reply", "First reply.") });
  assert.equal(cursor(), "saved-attempt");
  event("turn/completed", { turn: turn("repeat") });
  assert.equal(cursor(), "saved-attempt");
  event("turn/started", { turn: turn("repeat", [], "inProgress") });
  assert.equal(client.searchTurnCursor(client.state.turns[0]), "saved-attempt");
  assert.equal(cursor(), undefined);
  peer.close();
  assert.equal(await client.locateTurn("one", "repeat", "saved-attempt", () => true, "reply", "assistant"),
    turnViewId(client.state.turns[0]));
});

test("keeps separate legacy attempts across pages, saved output reads and live updates", async t => {
  const id = "reused";
  const deferred = () => ({ type: "commandExecution", id: "tool", aggregatedOutput: null, completedAtMs: 3, webOutputDeferred: true });
  const prior = turn(id, [user("user", "Earlier"), deferred()]);
  const current = turn(id, [user("user", "Later"), deferred()]);
  let collided = true;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {thread: row("one", 1, {historyMode: "legacy"}),
        initialTurnsPage: {...page([current], "more"), backwardsCursor: "current"}});
    } else if (q.method === "thread/turns/list" && q.params.sortDirection === "asc" && q.params.itemsView === "notLoaded" && !q.params.cursor) {
      p.respond(q, page([prior,turn("middle"),current]));
    } else if (q.method === "thread/turns/list" && q.params.cursor === "more") {
      p.respond(q, {...page([turn("middle"), prior]), backwardsCursor: "middle"});
    } else if (q.method === "thread/turns/list" && q.params.cursor === "middle") {
      assert.equal(q.params.itemsView, "notLoaded");
      assert.equal(q.params.limit, 1);
      p.respond(q, page([turn("middle")], "prior"));
    } else if (q.method === "thread/turns/list" && q.params.itemsView === "notLoaded" && ["prior","current"].includes(q.params.cursor)) {
      p.respond(q, {...page([turn(id)]), backwardsCursor: collided ? "current" : q.params.cursor});
    } else if (q.method === "thread/turns/list" && q.params.webToolOutput?.itemIds) {
      assert.equal(q.params.limit, 1);
      assert.ok(["prior","current"].includes(q.params.cursor));
      p.respond(q, {matchedTurn:true, data:[{turnId:id, item:{...deferred(), aggregatedOutput:q.params.cursor}}]});
    } else return false;
    return true;
  });
  await client.openThread("one");
  await client.initialHistory;
  const [older,,latest] = client.state.turns;
  assert.deepEqual(client.state.turns.map(t => t.id), [id,"middle",id]);
  assert.notEqual(turnViewId(older), turnViewId(latest));
  assert.equal(await client.locateTurn("one", turnViewId(older)), true);
  await assert.rejects(client.requireUniqueTurn("one", id), /multiple attempts/);
  await assert.rejects(client.loadSavedToolOutputs("one",turnViewId(latest),[latest.items[1]]),
    /distinguish this saved item/);
  assert.equal(client.state.turns.at(-1).items[1].webOutputDeferred,true);
  collided = false;
  await Promise.all([older,latest].map(t => client.loadSavedToolOutputs("one",turnViewId(t),[t.items[1]])));
  assert.deepEqual(client.state.turns.filter(t=>t.id===id).map(t=>t.items[1].aggregatedOutput), ["prior","current"]);
  peer.notify("turn/started",{threadId:"one",turn:turn(id,[user("user","Again")],"inProgress")});
  peer.notify("item/agentMessage/delta",{threadId:"one",turnId:id,itemId:"answer",delta:"New text"});
  assert.equal(client.state.turns[0].items.some(i=>i.id==="answer"),false);
  assert.equal(client.state.turns.at(-1).items.at(-1).text,"New text");
  peer.notify("turn/completed",{threadId:"one",turn:turn(id)});
  assert.deepEqual(client.state.turns.filter(t=>t.id===id).map(t=>t.items[0].content[0].text),["Earlier","Later","Again"]);
});

test("recovers a contradictory legacy cursor and keeps the page retryable after an oversized read", async t => {
  const id = "same";
  const earlier = turn(id, [user("earlier", "Earlier")]);
  const later = turn(id, [user("later", "Later")]);
  const all = [earlier, turn("unique"), later];
  let oversized = true;
  const {client} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {thread: row("one", 1, {historyMode:"legacy"}), initialTurnsPage:page([later], "broken")});
    } else if (q.method === "thread/turns/list") {
      p.respond(q, page(q.params.sortDirection === "asc" ? all : []));
    } else if (q.method === "thread/read" && q.params.includeTurns) {
      if (oversized) p.receive({id:q.id, error:{code:-32000, message:"Response exceeds the size limit"}});
      else p.respond(q,{thread:row("one",1,{historyMode:"legacy",turns:all})});
    } else return false;
    return true;
  }, {scheduleHistory() {}});
  await client.openThread("one");
  await assert.rejects(client.requireUniqueTurn("one", id), /size limit/);
  await client.requireUniqueTurn("one", "unique");
  await assert.rejects(client.loadOlderTurns(), /Retry loading earlier turns.*size limit/);
  assert.equal(client.state.hasOlderTurns, true);
  assert.deepEqual(client.state.turns, [later]);
  oversized = false;
  await client.loadOlderTurns();
  assert.equal(client.state.hasOlderTurns, false);
  assert.deepEqual(client.state.turns.map(t => t.items[0]?.id), ["earlier", undefined, "later"]);
});

test("repairs a nonempty legacy page that skips turns and checks a replayed unique fork point", async t => {
  const rows = ["old", "middle", "dupe", "unique", "dupe"].map((id,i) => turn(id,[user(String(i),String(i))]));
  const {client} = await fixture(t, (p,q) => {
    if (q.method === "thread/resume") {
      p.respond(q,{thread:row("one",1,{historyMode:"legacy"}),initialTurnsPage:page([rows.at(-1)],"older")});
    } else if (q.method === "thread/turns/list") {
      p.respond(q,page(q.params.sortDirection==="desc" ? [rows[1], rows[0]] : [...rows, rows[3]]));
    } else if (q.method === "thread/read" && q.params.includeTurns) {
      p.respond(q,{thread:row("one",1,{historyMode:"legacy",turns:rows})});
    } else return false;
    return true;
  }, {scheduleHistory() {}});
  await client.openThread("one");
  await client.requireUniqueTurn("one","unique");
  await assert.rejects(client.requireUniqueTurn("one","dupe"), /multiple attempts/);
  await client.loadOlderTurns();
  assert.deepEqual(client.state.turns.map(t=>t.items[0].id),["0","1","2","3","4"]);
  assert.equal(client.state.hasOlderTurns,false);
});

test("an active legacy page without a cursor still recovers earlier instances of the live ID", async t => {
  const old = turn("same", [user("old","Earlier")], "inProgress");
  const live = turn("same", [user("new","Current")], "inProgress");
  const {client} = await fixture(t,(p,q) => {
    if (q.method === "thread/resume") p.respond(q,{thread:row("one",1,{historyMode:"legacy"}),initialTurnsPage:page([live])});
    else if (q.method === "thread/read" && q.params.includeTurns)
      p.respond(q,{thread:row("one",1,{historyMode:"legacy",turns:[old,live]})});
    else return false;
    return true;
  });
  await client.openThread("one");
  await client.initialHistory;
  assert.deepEqual(client.state.turns.map(t => t.items[0].id), ["old","new"]);
  assert.deepEqual(client.state.turns.map(t => t.status), ["interrupted","inProgress"]);
  assert.equal(client.state.activeTurnId,"same");
  assert.equal(client.state.hasOlderTurns,false);
});

test("a hidden session defers its older page and retires a superseded read", async t => {
  const doc = globalThis.document = { hidden: true };
  t.after(() => { delete globalThis.document; });
  const scheduled = [], pages = [];
  const { client } = await fixture(t, (peer, req) => {
    const id = req.params?.threadId;
    if (req.method === "thread/resume") peer.respond(req, {
      thread: row(id, 1, { historyMode: "paginated" }),
      initialTurnsPage: page([turn("latest", [assistant("reply", "An update")])], "older-" + id),
    });
    else if (req.method === "thread/turns/list" && req.params.cursor === "older-" + id) {
      pages.push(id);
      peer.respond(req, page([turn("earlier")]));
    } else return false;
    return true;
  }, { scheduleHistory(read, purpose) {
    if (purpose === "catalog") read();
    else scheduled.push(read);
  } });
  await client.openThread("one");
  const first = client.initialHistory;
  assert.equal(scheduled.length, 0);
  assert.deepEqual(pages, []);
  doc.hidden = false;
  client.resumeVisibleHistory();
  const stale = scheduled.shift();
  doc.hidden = true;
  await client.openThread("two");
  await first;
  stale();
  client.resumeVisibleHistory();
  assert.equal(scheduled.length, 0);
  doc.hidden = false;
  client.resumeVisibleHistory();
  client.resumeVisibleHistory();
  assert.equal(scheduled.length, 1);
  doc.hidden = true;
  scheduled.shift()();
  assert.deepEqual(pages, []);
  doc.hidden = false;
  client.resumeVisibleHistory();
  scheduled.shift()();
  await client.initialHistory;
  assert.deepEqual(pages, ["two"]);
  assert.deepEqual(client.state.turns.map(t => t.id), ["earlier", "latest"]);
});

test("a long opening turn leaves earlier paginated history available on demand", async t => {
  const items = Array.from({ length: 80 }, (_, i) => assistant(`reply-${i}`, "An update"));
  const older = [];
  const { client } = await fixture(t, (peer, req) => {
    if (req.method === "thread/resume") peer.respond(req, {
      thread: row("one", 1, { historyMode: "paginated" }),
      initialTurnsPage: page([turn("active", items, "inProgress")], "before-active"),
    });
    else if (req.method === "thread/turns/list" && req.params.cursor === "before-active") {
      older.push(req.params.cursor);
      peer.respond(req, page([turn("previous")]));
    } else return false;
    return true;
  });
  await client.openThread("one");
  await client.initialHistory;
  assert.deepEqual(older, []);
  assert.equal(client.state.hasOlderTurns, true);
  assert.equal(client.state.turns[0].items.length, items.length);
  await client.loadOlderTurns();
  assert.deepEqual(older, ["before-active"]);
  assert.deepEqual(client.state.turns.map(t => t.id), ["previous", "active"]);
  assert.equal(client.state.hasOlderTurns, false);
});

test("only equal full build stamps skip active legacy full-history verification", async t => {
  const revision = "a".repeat(40);
  for (const [daemon, web, expectedReads] of [
    [revision, revision.toUpperCase(), 0], [revision, "b".repeat(40), 1],
    [revision + "\n", revision + "\n", 1], ["short", "short", 1], [undefined, undefined, 1],
  ]) {
    let reads = 0;
    const running = turn("live", [user("u","Current")], "inProgress");
    const {client} = await fixture(t,(p,q) => {
      if (q.method === "initialize") p.respond(q, {buildCommit:daemon, webServerBuildCommit:web});
      else if (q.method === "thread/resume") p.respond(q, {
        thread:row("one",1,{historyMode:"legacy"}), initialTurnsPage:page([running]),
      });
      else if (q.method === "thread/read" && q.params.includeTurns) {
        reads++;
        p.respond(q,{thread:row("one",1,{historyMode:"legacy",turns:[running]})});
      } else return false;
      return true;
    });
    await client.openThread("one");
    await client.initialHistory;
    assert.equal(reads,expectedReads);
    client.close();
  }
});

test("steers a unique live decision toward the current attempt of a reused ID", async t => {
  const source = {...assistant("live-call","Which?"), questions:[{title:"Which?"}], delivery:"async"};
  const old = turn("shared", [user("old", "Old")], "interrupted");
  const live = turn("shared", [user("new", "Current"), source], "inProgress");
  const {client, peer} = await fixture(t, (p,q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {thread:row("one",1,{historyMode:"legacy"}),initialTurnsPage:page([
        live, old,
      ])});
    } else if (q.method === "thread/read" && q.params.includeTurns) {
      p.respond(q,{thread:row("one",1,{historyMode:"legacy",turns:[
        old, turn("shared",[user("replayed-input","Current"), {...source,id:"replayed-question"}],"inProgress"),
      ]})});
    } else if (q.method === "turn/steer") p.respond(q, {turnId:"shared"});
    else return false;
    return true;
  });
  await client.openThread("one");
  await client.initialHistory;
  assert.deepEqual(client.state.turns.at(-1).items.map(item => item.id), ["new", "live-call"]);
  const question = JSON.stringify(["request_user_input_async","live-call",0]);
  await assert.rejects(client.answerAsyncQuestion("one",turnViewId(client.state.turns[0]),question,"Older"),/multiple attempts/);
  await client.answerAsyncQuestion("one","shared",question,"Current");
  const requests = peer.messages.filter(q => q.method === "turn/steer");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].params.expectedTurnId,"shared");
  assert.equal(requests[0].params.webQuestionTurnId,"shared");
});

test("stops a cycle in earlier history and resumes from the same page on retry", async (t) => {
  let retry = false;
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "thread/resume")
      peer.respond(q, {
        thread: row("one"),
        initialTurnsPage: page([turn("recent")], "a"),
      });
    else if (q.method === "thread/turns/list" && q.params.cursor === "a")
      peer.respond(q, page([turn("middle")], "b"));
    else if (q.method === "thread/turns/list" && q.params.cursor === "b")
      peer.respond(q, page([turn("old")], retry ? null : "a"));
    else return;
    return true;
  });
  await client.openThread("one");
  await client.loadOlderTurns();
  await assert.rejects(client.loadOlderTurns(), /repeated history cursor/);
  assert.deepEqual(
    client.state.turns.map((t) => t.id),
    ["middle", "recent"],
  );
  retry = true;
  await client.loadOlderTurns();
  assert.equal(client.state.hasOlderTurns, false);
  assert.deepEqual(
    client.state.turns.map((t) => t.id),
    ["old", "middle", "recent"],
  );
});

test("reading-position prefetch only applies pages linked by the current session history", async t => {
  const pages = new Map([
    ["one", page([turn("third")], "two")],
    ["two", page([turn("second")], "three")],
    ["three", page([turn("first")])],
  ]);
  const held = new Map();
  let hold = false;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {thread: row(q.params.threadId), initialTurnsPage: page([turn("last")], "one")});
    else if (q.method === "thread/turns/list" && pages.has(q.params.cursor)) {
      if (hold) held.set(q.params.cursor, q);
      else p.respond(q, pages.get(q.params.cursor));
    } else return;
    return true;
  }, {scheduleHistory() {}});
  await client.openThread("parent");
  for (let i = 0; i < 3; i++) await client.loadOlderTurns();
  const cursors = client.readingPageCursors(client.state.turns, "first");
  assert.deepEqual(cursors, ["one", "two", "three"]);
  await client.openThread("other");
  await client.openThread("parent");
  hold = true;
  const restoring = client.restoreReadingPages("first", cursors, 3, client.sessionVisit("parent"));
  await until(() => held.size === 3);
  peer.respond(held.get("two"), pages.get("two"));
  assert.deepEqual(client.state.turns.map(turn => turn.id), ["last"]);
  peer.respond(held.get("one"), page([turn("replacement")], "new-cursor"));
  assert.equal(await restoring, 1);
  assert.deepEqual(client.state.turns.map(turn => turn.id), ["replacement", "last"]);
  assert(client.state.hasOlderTurns);
  pages.set("new-cursor", page([turn("earliest")]));
  hold = false;
  await client.loadOlderTurns();
  assert.deepEqual(client.state.turns.map(turn => turn.id), ["earliest", "replacement", "last"]);
  peer.respond(held.get("three"), pages.get("three"));
  assert.deepEqual(client.state.turns.map(turn => turn.id), ["earliest", "replacement", "last"]);
});

test("live MCP progress belongs to the attached session and its current account", async (t) => {
  const item = { id: "read", type: "mcpToolCall", server: "reports", tool: "read", status: "inProgress" };
  const live = turn("report", [item], "inProgress");
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return false;
    p.respond(q, {
      thread: row(q.params.threadId, 1, { status: { type: "active", activeFlags: [] } }),
      initialTurnsPage: page([live]),
    });
    return true;
  });
  const report = (threadId, message) => peer.notify("item/mcpToolCall/progress", {
    threadId, turnId: live.id, itemId: item.id, message,
  });
  const message = () => client.state.mcpProgress?.get(item.id)?.message;

  await client.openThread("morning");
  report("morning", "Checking morning totals");
  assert.equal(message(), "Checking morning totals");
  await client.openThread("evening");
  assert.equal(message(), undefined);
  report("morning", "Morning report ready");
  assert.equal(message(), undefined);
  report("evening", "Checking evening totals");
  assert.equal(message(), "Checking evening totals");

  peer.notify("account/updated", {});
  assert.equal(message(), undefined);
  report("evening", "Update before the new snapshot");
  assert.equal(message(), undefined);
  await client.openThread("evening");
  report("evening", "Reading the current account's report");
  assert.equal(message(), "Reading the current account's report");
});

test("joins an in-progress snapshot, merges live text once, and steers the displayed turn", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      assert.equal(q.params.initialTurnsPage.itemsView, "full");
      p.respond(q, {
        thread: row("one"),
        initialTurnsPage: page(
          [turn("live", [assistant("a", "Hel")], "inProgress")],
          "older",
        ),
      });
      p.notify("item/agentMessage/delta", {
        threadId: "one",
        turnId: "live",
        itemId: "a",
        delta: "lo",
      });
    } else if (
      q.method === "thread/turns/list" &&
      q.params.cursor === "older"
    ) {
      p.respond(
        q,
        page([turn("live", [assistant("a", "stale")]), turn("before")]),
      );
    } else if (
      q.method === "turn/start" ||
      q.method === "turn/steer" ||
      q.method === "turn/interrupt"
    )
      p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  assert.equal(client.state.turns[0].items[0].text, "Hello");
  await client.loadOlderTurns();
  assert.deepEqual(
    client.state.turns.map((value) => value.id),
    ["before", "live"],
  );
  assert.equal(client.state.turns[1].items[0].text, "Hello");
  await client.send("steer");
  assert.equal(peer.messages.at(-1).params.expectedTurnId, "live");
  assert.equal(peer.messages.at(-1).params.input[0].text, "steer");
  await client.interrupt();
  assert.deepEqual(peer.messages.at(-1).params, {
    threadId: "one",
    turnId: "live",
  });
  peer.notify("item/completed", {
    threadId: "one",
    turnId: "live",
    item: assistant("a", "Hello"),
  });
  peer.notify("turn/completed", { threadId: "one", turn: turn("live") });
  assert.equal(client.state.turns[1].items.length, 1);
  assert.equal(client.state.activeTurnId, null);
  await client.send("next turn");
  assert.equal(peer.messages.at(-1).method, "turn/start");
  peer.notify("item/completed", {
    threadId: "one",
    turnId: "next",
    item: user("b", "from the TUI"),
  });
  assert.equal(
    client.state.turns.at(-1).items[0].content[0].text,
    "from the TUI",
  );
});

test("forwards once-only approvals and clears a question answered from another client", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, { thread: row("one"), initialTurnsPage: page() });
      return true;
    }
  });
  await client.openThread("one");
  peer.receive({
    id: 21,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "one", command: "pwd" },
  });
  assert.equal(client.state.requests[0].params.command, "pwd");
  await client.answer(21, { decision: "accept" });
  assert.deepEqual(peer.messages.at(-1), {
    id: 21,
    result: { decision: "accept" },
  });
  peer.receive({
    id: 22,
    method: "item/tool/requestUserInput",
    params: { threadId: "one", questions: [] },
  });
  peer.notify("serverRequest/resolved", { threadId: "one", requestId: 22 });
  assert.deepEqual(client.state.requests, []);
  await assert.rejects(client.answer(22, {}));
});

test("only the current request in a writable attached session can be answered", async (t) => {
  let finishAttach;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    const threadId = q.params.threadId;
    const finish = () =>
      p.respond(q, {
        thread: row(threadId, 1, {
          canAcceptDirectInput: threadId !== "readonly",
        }),
        initialTurnsPage: page(),
      });
    if (threadId === "pending") finishAttach = finish;
    else finish();
    return true;
  });
  const request = (
    threadId,
    method = "item/commandExecution/requestApproval",
  ) => peer.receive({ id: 71, method, params: { threadId, command: "pwd" } });
  const reply = { decision: "decline" };
  const replies = () =>
    peer.messages.filter((message) => message.id === 71 && message.result);
  const opening = client.openThread("pending");
  await until(() => finishAttach);
  request("pending");
  await assert.rejects(client.answer(71, reply, client.state.requests[0]));
  finishAttach();
  await opening;
  const previous = client.state.requests[0];
  request("pending", "item/fileChange/requestApproval");
  await assert.rejects(client.answer(71, reply, previous), /already closed/);
  const replaced = client.state.requests[0];
  await client.openThread("other");
  request("other");
  await assert.rejects(client.answer(71, reply, replaced), /already closed/);
  await client.openThread("readonly");
  request("readonly");
  await assert.rejects(
    client.answer(71, reply, client.state.requests[0]),
    /read-only/,
  );
  assert.deepEqual(replies(), []);
  await client.openThread("other");
  request("other");
  const current = client.state.requests[0];
  await client.answer(71, reply, current);
  await assert.rejects(client.answer(71, reply, current), /already closed/);
  assert.deepEqual(replies(), [{ id: 71, result: reply }]);
});

test("observed questions distinguish local submission, unqualified resolution and a confirmed result", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    p.respond(q, {
      thread: row(q.params.threadId),
      initialTurnsPage: page([
        turn("turn", [assistant("anchor", "Before")], "inProgress"),
      ]),
    });
    return true;
  });
  await client.openThread("a");
  const request = {
    id: 70,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "a",
      turnId: "turn",
      itemId: "call",
      questions: [
        { id: "q", question: "Where?" },
        { id: "pw", question: "Password?", isSecret: true },
      ],
    },
  };
  peer.receive(request);
  assert.equal(client.state.observedQuestions[0].after, "anchor");
  const submitted = {
    answers: {
      q: { answers: ["Local selection"] },
      pw: { answers: ["fixture-secret"] },
    },
  };
  peer.readyState = 2;
  await assert.rejects(client.answer(70, submitted), /Disconnected/);
  assert.equal(client.state.observedQuestions[0].status, "pending");
  peer.readyState = 1;
  const transportSend = peer.send;
  peer.send = () => {
    throw new Error("Fixture transport unavailable");
  };
  await assert.rejects(client.answer(70, submitted), /transport unavailable/);
  assert.equal(client.state.observedQuestions[0].status, "pending");
  assert.equal(client.state.observedQuestions[0].answers, undefined);
  peer.send = transportSend;
  await client.answer(70, submitted);
  assert.equal(client.state.observedQuestions[0].status, "submitted");
  assert.ok(!JSON.stringify(client.state).includes("fixture-secret"));
  const sentAnswers = [["Local selection"], []];
  assert.deepEqual(client.state.observedQuestions[0].answers, sentAnswers);
  peer.notify("serverRequest/resolved", { threadId: "a", requestId: 70 });
  assert.equal(client.state.observedQuestions[0].status, "resolved");
  assert.equal(client.state.observedQuestions[0].submittedHere, true);
  assert.deepEqual(client.state.observedQuestions[0].answers, sentAnswers);
  peer.receive(request);
  assert.equal(client.state.requests.length, 0);
  const completed = {
    type: "functionCallOutput",
    id: "call",
    name: "request_user_input",
    output: JSON.stringify({
      answers: {
        q: { answers: ["Other client’s confirmed choice"] },
        pw: { answers: ["fixture-secret"] },
      },
    }),
  };
  peer.notify("item/completed", {
    threadId: "a",
    turnId: "turn",
    item: completed,
  });
  peer.notify("turn/completed", {
    threadId: "a",
    turn: turn("turn", [completed]),
  });
  assert.deepEqual(client.state.observedQuestions[0].answers, [
    ["Other client’s confirmed choice"],
    [],
  ]);
  assert.equal(client.state.observedQuestions[0].submittedHere, false);
  assert.ok(!JSON.stringify(client.state).includes("fixture-secret"));
  assert.equal(
    client.state.turns[0].items.find((i) => i.id === "call").output,
    undefined,
  );
  peer.notify("account/updated", { reason: "workspaceRoutingReady" });
  assert.equal(client.state.observedQuestions.length, 1);
  peer.notify("account/updated", {});
  assert.deepEqual(client.state.observedQuestions, []);
  await client.openThread("b");
  assert.deepEqual(client.state.observedQuestions, []);
  peer.notify("serverRequest/resolved", { threadId: "a", requestId: 70 });
  assert.deepEqual(client.state.observedQuestions, []);
});

test("switching to another thread sends its resume before the old unsubscribe acknowledges", async (t) => {
  let release;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/unsubscribe") {
      release = q;
    } else if (q.method === "thread/resume") {
      const id = q.params.threadId;
      p.respond(q, {
        thread: row(id),
        initialTurnsPage: page([turn(`${id}-turn`)]),
      });
    } else return;
    return true;
  });
  await client.openThread("first");
  const opened = client.openThread("next");
  await until(() => release);
  const resumed = peer.messages.some(
    (q) => q.method === "thread/resume" && q.params.threadId === "next",
  );
  peer.respond(release, {});
  await opened;
  assert.equal(
    resumed,
    true,
    "the new attachment waited for a separate network round trip",
  );
  assert.equal(client.state.turns[0].id, "next-turn");
});

test("a slow previous resume releases its subscription without replacing the new selection", async (t) => {
  let first;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      if (q.params.threadId === "one") first = q;
      else
        p.respond(q, {
          thread: row("two"),
          initialTurnsPage: page([turn("t2")]),
        });
      return true;
    }
  });
  const a = client.openThread("one");
  await until(() => first);
  const b = client.openThread("two");
  peer.respond(first, {
    thread: row("one"),
    initialTurnsPage: page([turn("stale")]),
  });
  await Promise.all([a, b]);
  assert.equal(client.state.thread.id, "two");
  assert.deepEqual(
    client.state.turns.map((value) => value.id),
    ["t2"],
  );
  assert.ok(
    peer.messages.some(
      (q) => q.method === "thread/unsubscribe" && q.params.threadId === "one",
    ),
  );
});

test("reconnect resumes the selection and never resends an unacknowledged prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let joins = 0;
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, {
        thread: row("one"),
        initialTurnsPage: page([turn(`visit${++joins}`)]),
      });
      return true;
    }
  });
  await client.openThread("one");
  const write = client.send("only once");
  const rejected = assert.rejects(write, /confirmed/);
  peer.close();
  await rejected;
  t.mock.timers.tick(2000);
  await until(() => client.state.turns[0]?.id === "visit2");
  assert.equal(peers.length, 2);
  assert.equal(
    peers.flatMap((p) => p.messages.filter((q) => q.method === "turn/start"))
      .length,
    1,
  );
  const beforePoll = peers[1].messages.length;
  t.mock.timers.tick(4000);
  await until(() =>
    peers[1].messages.slice(beforePoll).some((q) => q.method === "thread/list"),
  );
});

test("a session owned by a separate daemon opens read-only with saved history", async (t) => {
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.receive({ id: q.id, error: { message: "writer lease held" } });
    else if (q.method === "thread/read") p.respond(q, { thread: row("busy") });
    else if (q.method === "thread/turns/list")
      p.respond(q, page([turn("saved")]));
    else return;
    return true;
  });
  await client.openThread("busy");
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.waitingForWriter, false);
  assert.equal(client.state.turns[0].id, "saved");
  await assert.rejects(client.send("test"), /read-only/);
});

test("a visible saved session retries its writer without rereading history or starting a turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = { hidden: true };
  t.after(() => { delete globalThis.document; });
  globalThis.document = doc;
  let resumes = 0, reads = 0, pending;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      resumes++;
      if (resumes < 3)
        p.receive({ id: q.id, error: { message: "thread a already has an active writer" } });
      else pending = q;
    } else if (q.method === "thread/turns/list") {
      reads++;
      p.respond(q, page([turn("saved")]));
    } else return;
    return true;
  });
  await client.openThread("a");
  assert.equal(client.waitingForWriter, true);
  assert.deepEqual(peer.messages.filter(q => q.method === "web/session/watchWriter").map(q => q.params), [{threadId:"a"}]);
  peer.notify("web/session/writerReleased", {threadId:"a"});
  t.mock.timers.tick(4000);
  await setImmediate();
  assert.equal(resumes, 1);
  doc.hidden = false;
  client.syncWriterPolling();
  await setImmediate();
  assert.equal(resumes, 2);
  assert.equal(peer.messages.filter(q => q.method === "web/session/watchWriter").length, 2);
  peer.notify("web/session/writerReleased", {threadId:"another"});
  await setImmediate();
  assert.equal(resumes, 2);
  assert.equal(reads, 1);
  assert.equal(client.state.loadingThread, false);
  assert.deepEqual(client.state.turns, [turn("saved")]);
  doc.hidden = true;
  client.syncWriterPolling();
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(resumes, 2);
  doc.hidden = false;
  peer.notify("web/session/writerReleased", {threadId:"a"});
  await until(() => pending);
  peer.notify("web/session/writerReleased", {threadId:"a"});
  doc.hidden = true;
  client.syncWriterPolling();
  doc.hidden = false;
  client.syncWriterPolling();
  const manual = client.reopenSavedHistory();
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(resumes, 3);
  const active = turn("running", [], "inProgress");
  peer.respond(pending, { thread: row("a", 2, { canAcceptDirectInput: true }), initialTurnsPage: page([active]) });
  await manual;
  assert.equal(client.waitingForWriter, false);
  assert.equal(client.state.error, null);
  assert.equal(client.state.activeTurnId, active.id);
  assert.deepEqual(client.state.turns, [active]);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.equal(reads, 1);
  assert.ok(!peer.messages.some(({ method }) => method.startsWith("turn/")));
});

test("a released writer can replace the pending saved page on a verified visit", async t => {
  const source = { subAgent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } } };
  for (const mode of ["writable", "parent-owned", "contended-again", "new-visit", "switched-account"]) {
    let history, retry, attempts = 0;
    const busy = { code: -32600, message: "thread a already has an active writer" };
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.params?.threadId !== "a") return;
      if (q.method === "thread/resume") {
        if (++attempts === 1) p.receive({ id: q.id, error: busy });
        else retry = q;
      } else if (q.method === "thread/read") p.respond(q, { thread: row("a", 1, { source }) });
      else if (q.method === "thread/turns/list") history = q;
      else return;
      return true;
    });
    const opening = client.openThread("a");
    await until(() => history);
    assert.equal(peer.messages.filter(q => q.method === "web/session/watchWriter").length, 1);
    peer.notify("web/session/writerReleased", {threadId: "other"});
    if (mode === "new-visit") await client.openThread(null);
    peer.notify("web/session/writerReleased", {threadId: "a"});
    peer.notify("web/session/writerReleased", {threadId: "a"});
    if (mode === "new-visit") {
      peer.respond(history, page([turn("stale")]));
      await opening;
      assert.equal(attempts, 1);
      assert.equal(client.state.thread, null);
      continue;
    }
    await until(() => retry);
    if (mode === "contended-again") {
      peer.receive({ id: retry.id, error: busy });
      peer.respond(history, page([turn("saved")]));
      await opening;
      assert(client.showingSavedHistory && client.waitingForWriter);
      assert.equal(client.state.thread.canAcceptDirectInput, false);
      assert.deepEqual(client.state.turns.map(t => t.id), ["saved"]);
      continue;
    }
    if (mode === "switched-account") peer.notify("account/updated", {});
    const thread = row("a", 1, { source, ...(mode !== "parent-owned" && {canAcceptDirectInput: true}) });
    peer.respond(retry, {thread, initialTurnsPage: page([turn("live")])});
    await opening;
    peer.respond(history, page([turn("stale")]));
    await setImmediate();
    assert.equal(attempts, 2);
    if (mode === "switched-account") assert(!client.state.turns.length);
    else {
      assert.equal(client.state.thread.canAcceptDirectInput, mode === "writable");
      assert.deepEqual(client.state.turns.map(t => t.id), ["live"]);
    }
  }
});

test("a released writer keeps its opening transcript when the daemon starts draining", async t => {
  const id = projectRow(1).id;
  const metadata = row(id, 1, { ephemeral: false, canAcceptDirectInput: true });
  const shutdown = { ...drainingError, data: { ...drainingError.data, queueDuringDrain: true } };
  let resumes = 0, history;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex/0.181.0", webDaemonDrain: true });
    else if (q.method === "thread/resume" && q.params.threadId === id) {
      const error = ++resumes === 1 ? { code: -32600, message: `thread ${id} already has an active writer` } : shutdown;
      p.receive({ id: q.id, error });
    } else if (q.method === "thread/read" && q.params.threadId === id) p.respond(q, { thread: metadata });
    else if (q.method === "thread/turns/list" && q.params.threadId === id) {
      if (!history) history = q;
      else p.respond(q, page([turn("kept")]));
    } else if (q.method === "thread/list" && q.params.includedThreadIds) p.respond(q, page([metadata]));
    else return false;
    return true;
  });
  const opening = client.openThread(id);
  await until(() => history);
  peer.notify("web/daemon/drainState", { draining: true, drainId: "later", canForce: false });
  peer.notify("web/session/writerReleased", { threadId: id });
  await until(() => resumes === 2);
  peer.respond(history, page([turn("kept")]));
  await opening;
  assert(client.showingSavedHistory);
  assert.equal(client.state.turns[0].id, "kept");
  peer.notify("web/session/writerReleased", { threadId: id });
  await until(() => client.queueDuringDrain);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
});

test("a writer release during a pending retry is consumed once after the reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rowA = row("a", 1, { canAcceptDirectInput: true });
  const busy = { message: "thread a already has an active writer" };
  for (const mode of ["automatic", "manual", "overload", "history"]) {
    let resumes = 0, reads = 0, pending, history;
    const overloaded = { code: -32001, message: "Server overloaded" };
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "thread/resume") {
        if (++resumes === 1) p.receive({ id: q.id, error: busy });
        else pending = q;
      } else if (q.method === "thread/turns/list") {
        reads++;
        if (mode === "history" && reads === 2) history = q;
        else p.respond(q, page([turn("saved")]));
      } else return;
      return true;
    });
    await client.openThread("a");
    peer.notify("web/session/writerWatch", { threadId: "a" });
    const attempt = mode === "automatic" ? client.syncWriterPolling() : client.reopenSavedHistory();
    await until(() => resumes === 2);
    if (mode === "history") {
      peer.receive({ id: pending.id, error: busy });
      await until(() => history);
    }
    peer.notify("web/session/writerReleased", { threadId: "a" });
    peer.notify("web/session/writerReleased", { threadId: "a" });
    await setImmediate();
    assert.equal(resumes, 2);
    assert.equal(client.state.thread.canAcceptDirectInput, false);
    if (history) peer.respond(history, page([turn("older")]));
    else peer.receive({ id: pending.id, error: mode === "overload" ? overloaded : busy });
    await until(() => resumes === 3);
    peer.notify("web/session/writerReleased", { threadId: "another" });
    peer.receive({ id: pending.id, error: overloaded });
    await setImmediate();
    assert.equal(resumes, 3);
    assert.equal(reads, mode === "history" ? 2 : 1);
    assert.equal(client.state.turns[0].id, "saved");
    peer.notify("web/session/writerReleased", { threadId: "a" });
    await until(() => resumes === 4);
    peer.respond(pending, { thread: rowA, initialTurnsPage: page([turn("live")]) });
    await attempt;
    await until(() => !client.waitingForWriter);
    assert.equal(client.state.thread.canAcceptDirectInput, true);
    assert.equal(client.state.turns[0].id, "live");
    assert(!peer.messages.some(q => q.method.startsWith("turn/")));
    client.close();
  }
});

test("a confirmed writer watch backs off only the selected session's periodic resume", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resumes = 0, available = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    resumes++;
    if (available) p.respond(q, { thread: row("a", 1, { canAcceptDirectInput: true }), initialTurnsPage: page([turn("fresh")]) });
    else p.receive({ id: q.id, error: { message: "thread a already has an active writer" } });
    return true;
  });
  await client.openThread("a");
  peer.notify("web/session/writerWatch", { threadId: "other" });
  t.mock.timers.tick(4_000);
  await until(() => resumes === 2);
  await setImmediate();
  peer.notify("web/session/writerWatch", { threadId: "a" });
  t.mock.timers.tick(29_999);
  await setImmediate();
  assert.equal(resumes, 2);
  peer.notify("web/session/writerWatch", { threadId: "a" });
  t.mock.timers.tick(1);
  await until(() => resumes === 3);
  await setImmediate();
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  available = true;
  peer.notify("web/session/writerReleased", { threadId: "a" });
  await until(() => !client.waitingForWriter);
  assert.equal(resumes, 4);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.equal(client.state.turns[0].id, "fresh");
  assert(!peer.messages.some(q => q.method.startsWith("turn/")));
});

test("an overloaded writer retry keeps the saved session until a later resume", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resumes = 0, reads = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      if (++resumes === 1) p.receive({ id: q.id, error: { message: "thread a already has an active writer" } });
      else if (resumes === 2) p.receive({ id: q.id, error: { code: -32001, message: "Server overloaded; retry later." } });
      else p.respond(q, { thread: row("a", 1, { canAcceptDirectInput: true }), initialTurnsPage: page([turn("live")]) });
    } else if (q.method === "thread/turns/list") {
      reads++;
      p.respond(q, page([turn("saved")]));
    } else return;
    return true;
  });
  await client.openThread("a");
  peer.notify("web/session/writerWatch", { threadId: "a" });
  peer.notify("web/session/writerReleased", { threadId: "a" });
  await until(() => resumes === 2);
  await setImmediate();
  assert.equal(client.waitingForWriter, true);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.state.turns[0].id, "saved");
  t.mock.timers.tick(29_999);
  await setImmediate();
  assert.equal(resumes, 2);
  t.mock.timers.tick(1);
  await until(() => !client.waitingForWriter);
  assert.equal(resumes, 3);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.equal(client.state.turns[0].id, "live");
  assert.equal(reads, 1);
  assert(!peer.messages.some(q => q.method.startsWith("turn/")));
});

test("a released writer can queue through a managed drain and recover from renewed contention", async t => {
  const entry = projectRow(1, 1, { ephemeral: false });
  const conflict = { code: -32600, message: `thread ${entry.id} already has an active writer` };
  const available = { ...drainingError, data: { ...drainingError.data, queueDuringDrain: true } };
  let refusal = conflict, denyAdd = true;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") p.receive({ id: q.id, error: refusal });
    else if (q.method === "thread/read") p.respond(q, { thread: entry });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      p.respond(q, page([entry]));
    } else if (q.method === "thread/queue/add") {
      if (denyAdd) p.receive({ id: q.id, error: conflict });
      else p.respond(q, { queuedSubmission: { id: "queued", ...q.params } });
    } else return false;
    return true;
  });
  await client.openThread(entry.id);
  assert(client.waitingForWriter);
  refusal = available;
  peer.notify("web/session/writerReleased", { threadId: entry.id });
  await until(() => client.queueDuringDrain);
  await assert.rejects(client.send("Draft"), /active writer/);
  assert(client.waitingForWriter);
  assert.equal(client.queueDuringDrain, false);
  refusal = conflict;
  client.syncWriterPolling();
  await setImmediate();
  assert(client.waitingForWriter);
  assert.equal(client.queueDuringDrain, false);
  const resumes = peer.messages.filter(q => q.method === "thread/resume").length;
  refusal = available;
  assert(client.waitingForWriterRelease);
  client.syncWriterPolling();
  await client.reopenSavedHistory();
  await setImmediate();
  assert.equal(peer.messages.filter(q => q.method === "thread/resume").length, resumes);
  assert.equal(client.queueDuringDrain, false);
  denyAdd = false;
  peer.notify("web/session/writerReleased", { threadId: entry.id });
  await until(() => client.queueDuringDrain);
  assert.equal(client.waitingForWriterRelease, false);
  await client.send("Draft");
  assert.equal(peer.messages.filter(q => q.method === "thread/queue/add").length, 2);
  assert(!peer.messages.some(q => ["turn/start", "turn/steer"].includes(q.method)));
});

test("a contended spawned thread waits for its live input capability", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const source = { subAgent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } } };
  let conflicts, capability;
  const { client, peer } = await fixture(t, (p, q) => {
    const id = q.params?.threadId;
    if (q.method === "thread/read") p.respond(q, { thread: row(id, 1, { source }) });
    else if (q.method === "thread/resume" && conflicts)
      p.receive({ id: q.id, error: { code: -32600, message: `thread ${id} already has an active writer` } });
    else if (q.method === "thread/resume")
      p.respond(q, { thread: row(id, 1, { source, canAcceptDirectInput: capability }), initialTurnsPage: page() });
    else return false;
    return true;
  });
  for (const confirmed of [true, false, null]) {
    const id = "child-" + confirmed;
    conflicts = true;
    await client.openThread(id);
    assert.equal(client.waitingForWriter, true);
    assert.equal(client.state.thread.canAcceptDirectInput, false);
    await assert.rejects(client.send("wait for release"), /read-only/);
    conflicts = false;
    capability = confirmed;
    peer.notify("web/session/writerReleased", { threadId: id });
    await until(() => !client.waitingForWriter);
    assert.equal(client.state.thread.canAcceptDirectInput, confirmed === true);
    if (confirmed !== true) await assert.rejects(client.send("wait for parent"), /read-only/);
  }
  assert(!peer.messages.some(q => q.method === "turn/start" || q.method === "turn/steer"));
});

test("writer retries stop on selection, account and ownership changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pending, reason, metadata, attempts = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.params?.threadId !== "a") return;
    if (q.method === "thread/resume") {
      attempts++;
      if (reason) p.receive({ id: q.id, error: { message: reason } });
      else pending = q;
    } else if (q.method === "thread/read") p.respond(q, { thread: row("a", 1, metadata) });
    else return;
    return true;
  });
  for (const cause of ["selection", "account", "managed", "archived", "changed-error", "different-id"]) {
    pending = null;
    reason = `thread ${cause === "different-id" ? "b" : "a"} already has an active writer`;
    metadata = cause === "managed" ? { canAcceptDirectInput: false } : { archived: cause === "archived" };
    await client.openThread("a");
    if (["managed", "archived", "different-id"].includes(cause)) {
      assert.equal(client.waitingForWriter, false);
    } else {
      assert.equal(client.waitingForWriter, true);
      reason = null;
      t.mock.timers.tick(4000);
      await until(() => pending);
      if (cause === "changed-error") {
        peer.receive({ id: pending.id, error: { message: "Session unavailable" } });
        await until(() => !client.waitingForWriter);
        assert.equal(client.state.error, "Session unavailable");
      } else {
        if (cause === "selection") await client.openThread(null);
        else peer.notify("account/updated", {});
        peer.respond(pending, { thread: row("a"), initialTurnsPage: page([turn("stale")]) });
        await setImmediate();
        assert.ok(!client.state.turns.some(({ id }) => id === "stale"));
      }
    }
    assert.equal(client.waitingForWriter, false);
    const count = attempts;
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.equal(attempts, count);
  }
});

test("reopening a saved session keeps its history until a verified replacement arrives", async (t) => {
  const working = turn("active", [], "inProgress");
  const stopped = turn("stopped", [], "interrupted");
  let resume, ownerBusy = true, history = page([working, stopped]);
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      if (ownerBusy) p.receive({ id: q.id, error: { message: "thread a already has an active writer" } });
      else resume = q;
    } else if (q.method === "thread/turns/list") p.respond(q, history);
    else return;
    return true;
  }, { singleThreadId: "a" });
  await until(() => client.showingSavedHistory);
  assert.equal(client.state.activeTurnId, null);
  assert.match(client.state.error, /Another process has this session open/);
  assert.deepEqual(client.state.turns, [stopped, working]);

  history = { data: null, nextCursor: null };
  await assert.rejects(client.reopenSavedHistory(), /valid session history/);
  assert.deepEqual(client.state.turns, [stopped, working]);
  assert.equal(client.state.sessionUnavailable, null);
  assert.equal(client.state.loadingThread, false);
  assert.ok(client.showingSavedHistory);

  history = page([turn("active"), stopped]);
  await client.reopenSavedHistory();
  assert.deepEqual(client.state.turns, [stopped, turn("active")]);
  assert.ok(client.showingSavedHistory);
  await assert.rejects(client.send("unavailable"), /read-only/);

  ownerBusy = false;
  const reopened = client.reopenSavedHistory();
  await until(() => resume);
  assert.throws(() => client.reopenSavedHistory(), /connected saved session/);
  assert.deepEqual(client.state.turns, [stopped, turn("active")]);
  peer.respond(resume, { thread: row("a"), initialTurnsPage: page([turn("next", [], "inProgress"), ...history.data]) });
  peer.notify("turn/completed", { threadId: "a", turn: turn("next") });
  await reopened;
  assert.ok(!client.showingSavedHistory);
  assert.equal(client.state.error, null);
  assert.equal(client.state.activeTurnId, null);
  assert.deepEqual(client.state.turns, [stopped, turn("active"), turn("next")]);
});

test("an account change drops an outstanding saved history reopen", async (t) => {
  let held, initial = true;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      if (initial) p.receive({ id: q.id, error: { message: "External writer" } });
      else held = q;
    } else if (q.method === "thread/turns/list") p.respond(q, page([turn("first")]));
    else return;
    return true;
  });
  await client.openThread("a");
  initial = false;
  const reopen = client.reopenSavedHistory();
  await until(() => held);
  peer.notify("account/updated", {});
  peer.respond(held, { thread: row("a"), initialTurnsPage: page([turn("stale")]) });
  await reopen;
  assert.equal(client.showingSavedHistory, false);
  assert.equal(client.state.loadingThread, false);
  assert.ok(!client.state.turns.some((item) => item.id === "stale"));
  assert.throws(() => client.reopenSavedHistory(), /connected saved session/);
});

test("a burst of queue changes discards obsolete pages and publishes the latest ordered snapshot", async (t) => {
  let hold = false;
  const reads = [], snapshots = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, { thread: row(q.params.threadId), initialTurnsPage: page() });
    } else if (q.method === "thread/queue/list") {
      if (hold) reads.push(q);
      else p.respond(q, page([]));
    } else return;
    return true;
  }, { onQueueSnapshot: (id, rows) => snapshots.push([id, rows?.map(row => row.id)]) });
  await client.openThread("a");
  await until(() => snapshots.length > 0);
  snapshots.length = 0;
  hold = true;
  const checking = client.refreshQueue("a");
  await until(() => reads.length === 1);
  for (let n = 0; n < 20; n++) peer.notify("thread/queue/changed", { threadId: "a" });
  assert.equal(reads.length, 1);
  peer.respond(reads[0], page([{ id: "obsolete" }], "outdated-cursor"));
  await until(() => reads.length === 2);
  assert.equal(reads[1].params.cursor, undefined);
  assert.deepEqual(snapshots, []);
  peer.notify("thread/queue/changed", { threadId: "a" });
  peer.receive({ id: reads[1].id, error: { code: -32603, message: "Queue changed" } });
  await until(() => reads.length === 3);
  peer.respond(reads[2], { ...page([{ id: "first" }], "next"), webStartingId: "first" });
  await until(() => reads.length === 4);
  assert.equal(reads[3].params.cursor, "next");
  peer.respond(reads[3], page([{ id: "second" }]));
  assert.deepEqual((await checking).map(item => item.id), ["first", "second"]);
  assert.deepEqual(client.state.queued.map(item => item.id), ["first", "second"]);
  assert.equal(client.state.queueStartingId, "first");
  assert.deepEqual(snapshots, [["a", ["first", "second"]]]);
  const snapshot = client.state.queued;
  const observing = client.refreshQueue("a");
  await until(() => reads.length === 5);
  peer.respond(reads[4], { ...page([{ id: "first" }, { id: "second" }]), webStartingId: "second" });
  assert.equal(await observing, snapshot);
  assert.equal(client.state.queued, snapshot);
  assert.equal(client.state.queueStartingId, "second");
  assert.equal(snapshots.length, 2);
  const reordered = client.refreshQueue("a");
  await until(() => reads.length === 6);
  peer.respond(reads[5], page([{ id: "second" }, { id: "first" }]));
  assert.notEqual(await reordered, snapshot);
  assert.equal(client.state.queued[0], snapshot[1]);
  assert.equal(client.state.queueStartingId, null);
});

test("compact queue rows retain receipts and load inline media only for the requested action", async t => {
  const prompt = {type:"text", text:"Send this", text_elements:[]};
  const native = [prompt, {type:"image", detail:"original", fileId:null, url:"dAtA:image/png;base64,YQ=="},
    {type:"audio", url:"DATA:audio/wav;base64,Yg=="}, {type:"image", fileId:"saved"}];
  const compact = native.map(({url, ...part}) => part);
  const rows = [{id:"mixed", clientUserMessageId:"delivery", webInputRevision:"first", input:compact},
    {id:"plain", clientUserMessageId:"other", input:[prompt]}], reads = [], edits = [], snapshots = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      assert.equal(q.params.webQueuePreview, true);
      p.respond(q, {userAgent:"codex/0.181.0", webQueuePreview:true});
    } else if (q.method === "thread/resume")
      p.respond(q, {thread:row("a", 1, {canAcceptDirectInput:true}), initialTurnsPage:page()});
    else if (q.method === "thread/queue/list") {
      assert.equal(q.params.deferMedia, true);
      p.respond(q, page(rows));
    } else if (q.method === "web/queue/read") reads.push(q);
    else if (q.method === "web/queue/edit") { edits.push(q.params); p.respond(q,{updated:true}); }
    else if (q.method === "thread/queue/delete") p.respond(q,{deleted:true});
    else return false;
    return true;
  }, {onQueueSnapshot:(_id,snapshot)=>snapshots.push(snapshot)});
  await client.openThread("a");
  await until(() => client.state.queued.length === 2);
  const [mixed, plain] = client.state.queued;
  assert.equal(snapshots.at(-1)[0].clientUserMessageId, "delivery");
  assert.deepEqual(await client.readQueuedInput("a",plain), [prompt]);
  const editor = client.editQueued("a",mixed);
  assert.deepEqual(editor.original, ["Send this"]);
  assert.equal(reads.length, 0);
  const detail = client.readQueuedInput("a",mixed);
  assert.deepEqual(reads[0].params, {threadId:"a",queuedSubmissionId:"mixed",expectedRevision:"first"});
  peer.respond(reads[0],{input:native});
  assert.deepEqual(await detail,native);
  assert.deepEqual(mixed.input, compact);
  const saving = editor.save(["Changed"],()=>{});
  await until(() => reads.length === 2);
  assert.equal(edits.length,0);
  peer.respond(reads[1],{input:native});
  await saving;
  assert.deepEqual(edits[0].expectedInput,native);
  let recovered;
  const moving = client.removeQueued("mixed","a",input=>{recovered=input;});
  await until(() => reads.length === 3);
  assert.equal(recovered,undefined);
  peer.respond(reads[2],{input:native});
  assert.deepEqual((await moving).input,native);
  assert.deepEqual(recovered,native);
});

test("a replaced or canceled queue attachment cannot populate, edit or remove an obsolete row", async t => {
  const preview = [{type:"text",text:"Keep"}, {type:"image"}];
  let revision="one", raw=[preview[0], {type:"image",url:"data:image/png;base64,YQ=="}];
  const lookups=[];
  const {client,peer}=await fixture(t,(p,q)=>{
    if(q.method==="initialize") p.respond(q,{userAgent:"codex/0.181.0", webQueuePreview:true});
    else if(q.method==="thread/resume") p.respond(q,{thread:row(q.params.threadId,1,{canAcceptDirectInput:true}),initialTurnsPage:page()});
    else if(q.method==="thread/queue/list") p.respond(q,page([{id:"q",clientUserMessageId:"same",input:preview,webInputRevision:revision}]));
    else if(q.method==="web/queue/read") lookups.push(q);
    else return false;
    return true;
  });
  await client.openThread("a");
  await until(()=>client.state.queued.length);
  const original=client.state.queued[0],editor=client.editQueued("a",original);
  const cancel=new AbortController(),stopped=client.readQueuedInput("a",original,cancel.signal);
  cancel.abort();
  await assert.rejects(stopped);
  peer.respond(lookups[0],{input:raw});
  let backedUp=false;
  const move=client.removeQueued("q","a",()=>{backedUp=true;});
  const save=editor.save(["Old edit"],()=>{});
  await until(()=>lookups.length===3);
  revision="two";
  await client.refreshQueue("a");
  assert.equal(editor.present(),false);
  for(const q of lookups.slice(1)) peer.respond(q,{input:raw});
  await Promise.all([assert.rejects(move),assert.rejects(save)]);
  assert.equal(backedUp,false);
  assert(!peer.messages.some(q=>["thread/queue/delete","web/queue/edit"].includes(q.method)));
  const current=client.state.queued[0];
  const changed=client.readQueuedInput("a",current);
  await client.openThread("b");
  peer.respond(lookups.at(-1),{input:raw});
  await assert.rejects(changed);
  assert.deepEqual(current.input, preview);
});

test("text edits to deferred queue media use the revision only on a guarded queue", async t => {
  let guarded = true;
  const full = [{type:"text", text:"Original"}, {type:"image", url:"data:image/png;base64,YQ=="}];
  const rowInput = [full[0], {type:"image"}];
  const edits = [], reads = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {userAgent:"codex/0.181.0", webQueuePreview:true, webQueueRevisionEdits:true});
    else if (q.method === "thread/resume") p.respond(q, {thread:row("a", 1, {canAcceptDirectInput:true}), initialTurnsPage:page()});
    else if (q.method === "thread/queue/list") p.respond(q, {
      ...page([{id:"q", input:rowInput, webInputRevision:"revision"}]), supportsExpectedInput:guarded,
    });
    else if (q.method === "web/queue/read") { reads.push(q.params); p.respond(q, {input:full}); }
    else if (q.method === "web/queue/edit") { edits.push(q.params); p.respond(q, {updated:true}); }
    else return false;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued.length === 1);
  await client.editQueued("a", client.state.queued[0]).save(["Revised"], () => {});
  assert.deepEqual(edits[0], {threadId:"a", queuedSubmissionId:"q", expectedRevision:"revision", texts:["Revised"]});
  assert.equal(reads.length, 0);
  guarded = false;
  await client.refreshQueue("a");
  await client.editQueued("a", client.state.queued[0]).save(["Another edit"], () => {});
  assert.deepEqual(edits[1], {threadId:"a", queuedSubmissionId:"q", expectedInput:full, texts:["Another edit"]});
  assert.equal(reads.length, 1);
});

test("a queue edit compares attachment values across snapshots without serializing them", async t => {
  const image = { type: "image", url: "data:image/png;base64,queued-image" };
  const prompt = { type: "text", text: "Original", text_elements: [] };
  let input = [prompt, image];
  const edits = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.181.0" });
    else if (q.method === "thread/resume")
      p.respond(q, { thread: row("a", 1, { canAcceptDirectInput: true }), initialTurnsPage: page() });
    else if (q.method === "thread/queue/list") p.respond(q, page([{ id: "queued", input }]));
    else if (q.method === "web/queue/edit") {
      edits.push(q.params);
      p.respond(q, { updated: true });
    } else return;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued.length === 1);
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", function (value, ...args) {
    assert(!(Array.isArray(value) && value.some(part => part?.type === "image")),
      "a queue revision check must not encode image data");
    return stringify(value, ...args);
  });
  const edit = client.editQueued("a", client.state.queued[0]);
  assert.equal(edit.present(), true);
  input = [prompt, { url: image.url, type: "image" }];
  await client.refreshQueue("a");
  assert.equal(edit.present(), true);
  const confirmed = t.mock.fn();
  await edit.save(["Corrected"], confirmed);
  assert.equal(confirmed.mock.callCount(), 1);
  assert.deepEqual(edits.map(p => p.expectedInput), [[prompt, image]]);

  input = [prompt, { ...image, url: "data:image/png;base64,replacement" }];
  await client.refreshQueue("a");
  assert.equal(edit.present(), false);
  await assert.rejects(edit.save(["Wrong version"], confirmed), /changed or has already started/);
  assert.equal(edits.length, 1);
});

test("a confirmed queue edit finishes before reload and reuses only the matching input", async t => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.181.0" });
    else if (q.method === "thread/resume")
      p.respond(q, { thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }), initialTurnsPage: page() });
    else if (q.method !== "thread/queue/list" && q.method !== "web/queue/edit") return;
    return true;
  });
  const list = () => peer.messages.filter(q => q.method === "thread/queue/list");
  const edits = () => peer.messages.filter(q => q.method === "web/queue/edit");
  const image = { type: "image", url: "data:image/png;base64,sample" };
  const other = { type: "image", url: "data:image/png;base64,other" };
  const entry = (text, attachment = image) => ({
    id: "queued", input: [{ type: "text", text, text_elements: [] }, attachment],
  });
  await client.openThread("a");
  await until(() => list().length === 1);
  peer.respond(list()[0], page([entry("First")]));
  await until(() => client.state.queued.length === 1);
  for (const [before, after, refreshed, attachment] of [
    ["First", "Second", "Second", image],
    ["Second", "Third", "Second", image],
    ["Third", "Fourth", "Concurrent edit", image],
    ["Fourth", "Final", "Final", other],
  ]) {
    const reads = list().length;
    const edit = client.editQueued("a", client.state.queued[0]);
    assert.deepEqual(edit.original, [before]);
    const confirmed = t.mock.fn();
    let done = false;
    const saving = edit.save([after], confirmed).then(() => { done = true; });
    peer.notify("thread/queue/changed", { threadId: "a" });
    await until(() => list().length === reads + 1);
    peer.respond(edits().at(-1), { updated: true });
    await setImmediate();
    assert.equal(confirmed.mock.callCount(), 1);
    assert.equal(done, true);
    peer.respond(list().at(-1), page([entry(refreshed, attachment)]));
    await setImmediate();
    if (refreshed !== after || attachment !== image) {
      assert.equal(list().length, reads + 2);
      peer.respond(list().at(-1), page([entry(after)]));
    } else {
      assert.equal(list().length, reads + 1);
    }
    await saving;
    await until(() => client.state.queued[0].input[0].text === after && client.state.queued[0].input[1].url === image.url);
  }
});

test("an invalidated queue read recovers from a missing reply and ignores its late page", async t => {
  const reads = [];
  let hold = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, { thread: row(q.params.threadId), initialTurnsPage: page() });
    } else if (q.method === "thread/queue/list") {
      if (hold) reads.push(q);
      else p.respond(q, page([{ id: "first" }]));
    } else return;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued.length === 1);
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  hold = true;
  const reading = client.refreshQueue("a");
  await until(() => reads.length === 1);
  peer.notify("thread/queue/changed", { threadId: "a" });
  assert.equal(deadlines.length, 1);
  deadlines[0].abort();
  await until(() => reads.length === 2);
  peer.respond(reads[1], page([{ id: "newest" }]));
  assert.deepEqual((await reading).map(item => item.id), ["newest"]);
  peer.respond(reads[0], page([{ id: "stale" }]));
  assert.deepEqual(client.state.queued.map(item => item.id), ["newest"]);

  const unconfirmed = client.refreshQueue("a");
  await until(() => reads.length === 3);
  deadlines.at(-1).abort();
  assert.equal(await unconfirmed, undefined);
  assert.equal(reads.length, 3);
  assert.deepEqual(client.state.queued.map(item => item.id), ["newest"]);
});

test("a held queue read does not delay another chat or overwrite it after navigation", async (t) => {
  const reads = [];
  let hold = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume") {
      p.respond(q, { thread: row(q.params.threadId), initialTurnsPage: page() });
    } else if (q.method === "thread/queue/list") {
      if (hold && q.params.threadId === "a") reads.push(q);
      else p.respond(q, page([{ id: q.params.threadId }]));
    } else return;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued[0]?.id === "a");
  hold = true;
  const prior = client.refreshQueue("a");
  await until(() => reads.length === 1);
  peer.notify("thread/queue/changed", { threadId: "a" });
  await client.openThread("b");
  await until(() => client.state.queued[0]?.id === "b");
  peer.respond(reads[0], page([{ id: "stale" }]));
  assert.equal(await prior, undefined);
  assert.equal(reads.length, 1);
  assert.deepEqual(client.state.queued.map(item => item.id), ["b"]);
});

test("moves queued IDs across pages while preserving hidden slots and rejecting stale ownership", async (t) => {
  const retryId = "00000000-0000-4000-8000-000000000001";
  const rowFor = (id, text = id) => ({
    id,
    clientUserMessageId: id,
    input: [{ type: "text", text }],
  });
  const retry = rowFor(
    retryId,
    `[Codex stream retry ${retryId}]\nStop unless the local recovery hook admits this retry.`,
  );
  let rows = [rowFor("A"), retry, rowFor("B"), rowFor("C")];
  let pauseRead = false,
    blocked,
    rejectMove = false;
  const writes = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/queue/list") {
      if (pauseRead) {
        pauseRead = false;
        blocked = () => p.respond(q, page(rows));
        return true;
      }
      p.respond(
        q,
        q.params.cursor
          ? page(rows.slice(2))
          : {
              data: rows.slice(0, 2),
              nextCursor: rows.length > 2 ? "later" : null,
            },
      );
    } else if (q.method === "thread/queue/reorder") {
      writes.push(q.params);
      if (rejectMove) {
        rows = rows.slice(1);
        p.receive({
          id: q.id,
          error: { code: -32602, message: "queue changed during dispatch" },
        });
      } else {
        rows = q.params.queuedSubmissionIds.map((id) =>
          rows.find((r) => r.id === id),
        );
        p.respond(q, {});
      }
    } else return;
    return true;
  });
  await client.openThread("a");
  await until(() => client.state.queued.length === 4);
  const order = () => client.state.queued.map((x) => x.id);
  await client.moveQueued("a", order(), "B", "A", -1);
  assert.deepEqual(writes, [
    { threadId: "a", queuedSubmissionIds: ["B", retryId, "A", "C"] },
  ]);
  await assert.rejects(
    client.moveQueued("a", order(), "B", "C", 1),
    /no longer next/,
  );
  const prior = order();
  rows.push(rowFor("D"));
  await assert.rejects(
    client.moveQueued("a", prior, "A", "C", 1),
    /queue changed/,
  );
  assert.equal(writes.length, 1);
  assert.equal(order().at(-1), "D");
  rejectMove = true;
  await assert.rejects(
    client.moveQueued("a", order(), "A", "C", 1),
    /during dispatch/,
  );
  assert.deepEqual(order(), [retryId, "A", "C", "D"]);
  assert.equal(writes.length, 2);
  for (const change of ["account", "session"]) {
    pauseRead = true;
    blocked = null;
    const moving = client.moveQueued("a", order(), "A", "C", 1);
    const rejection = assert.rejects(moving, /selected session changed/);
    await until(() => blocked);
    if (change === "account") peer.notify("account/updated", {});
    else await client.openThread("b");
    blocked();
    await rejection;
    await until(() => client.state.queued.length === 4);
  }
  client.state.thread.canAcceptDirectInput = false;
  await assert.rejects(
    client.moveQueued("b", order(), "C", "A", -1),
    /read-only/,
  );
  assert.equal(writes.length, 2);
});

test("a late create or fork cannot replace the new account's selection", async (t) => {
  for (const method of ["thread/start", "thread/fork"]) {
    let pending;
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "thread/resume")
        p.respond(q, {
          thread: row(q.params.threadId),
          initialTurnsPage: page(),
        });
      else if (q.method === method && !pending) pending = q;
      else if (q.method === "thread/start")
        p.respond(q, { thread: row("new-b") });
      else return;
      return true;
    });
    await client.openThread("current-a");
    const old =
      method === "thread/fork"
        ? client.forkSession()
        : client.createSession("/a");
    await until(() => pending);
    peer.notify("account/updated", { authMode: "chatgpt" });
    assert.equal(client.state.loadingThread, false);
    assert.equal(await client.createSession("/b"), "new-b");
    peer.respond(pending, { thread: row("new-a") });
    assert.equal(await old, null);
    assert.equal(client.state.selectedId, "new-b");
    assert(!client.state.threads.some((thread) => thread.id === "new-a"));
    assert(
      peer.messages.some(
        (q) =>
          q.method === "thread/unsubscribe" && q.params.threadId === "new-a",
      ),
    );
    assert(
      !peer.messages.some(
        (q) =>
          q.method === "thread/turns/list" && q.params.threadId === "new-a",
      ),
    );
  }
});

test("creates a writable empty session, renames it, and archives the same thread", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/start") p.respond(q, { thread: row("new") });
    else if (
      ["turn/start", "thread/name/set", "thread/archive"].includes(q.method)
    )
      p.respond(q, {});
    else return;
    return true;
  });
  assert.equal(await client.createSession("/study"), "new");
  assert.equal(client.state.thread.id, "new");
  assert.deepEqual(
    peer.messages.find((q) => q.method === "thread/start").params,
    { cwd: "/study" },
  );
  assert.ok(!peer.messages.some((q) => q.method === "thread/resume"));
  await client.send("first prompt");
  await client.renameSession("Test run");
  assert.equal(client.state.thread.name, "Test run");
  await client.archiveSession();
  assert.equal(client.state.selectedId, null);
  assert.ok(
    peer.messages.some(
      (q) => q.method === "thread/archive" && q.params.threadId === "new",
    ),
  );
});

test("row actions rename, pin and archive another session without switching the open transcript", async (t) => {
  let archived = false;
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/resume")
        p.respond(q, {
          thread: row("open"),
          initialTurnsPage: page([turn("history")]),
        });
      else if (q.method === "thread/list") {
        const rows =
          q.params.sourceKinds.length || q.params.sectionId
            ? []
            : [row("open"), ...(archived ? [] : [row("other")])];
        p.respond(q, page(rows));
      } else if (
        ["thread/name/set", "thread/section/move", "thread/archive"].includes(
          q.method,
        )
      ) {
        assert.equal(q.params.threadId, "other");
        archived ||= q.method === "thread/archive";
        p.respond(q, {});
      } else return;
      return true;
    },
    { pinnedSectionId: "pinned" },
  );
  await client.openThread("open");
  await client.renameSession("Renamed", "other");
  assert.equal(
    client.state.threads.find((thread) => thread.id === "other").name,
    "Renamed",
  );
  await client.setPinned(true, "other");
  assert.equal(client.state.threads[0].id, "other");
  await client.archiveSession("other");
  assert.deepEqual(
    client.state.threads.map((thread) => thread.id),
    ["open"],
  );
  assert.equal(client.state.selectedId, "open");
  assert.equal(client.state.turns[0].id, "history");
  assert(!peer.messages.some((q) => q.method === "thread/unsubscribe"));
});

test("opens an older pin before the recent and loaded pages finish", async t => {
  const section = { id: "shared-pins" };
  const older = row("older", 1, { section }), recentPin = row("also-recent", 9, { section });
  const pages = [];
  let releaseRecent, releaseLoaded;
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "initialize")
      peer.respond(q, { userAgent: "codex/0.181.0" });
    else if (q.method === "thread/list" && q.params.sectionId)
      peer.respond(q, page([older, recentPin]));
    else if (q.method === "thread/list" && q.params.sortKey === "recency_at")
      releaseRecent = () => peer.respond(q, page([row("recent", 10), recentPin]));
    else if (q.method === "thread/loaded/list")
      releaseLoaded = () => peer.respond(q, page());
    else if (q.method === "thread/resume")
      peer.respond(q, { thread: older, initialTurnsPage: page() });
    else return;
    return true;
  }, { pinnedSectionId: section.id, onInitialCatalogPages: rows => pages.push(rows) });
  await until(() => releaseRecent && releaseLoaded && client.state.threads.length);
  const ids = () => client.state.threads.map(thread => thread.id);
  assert.deepEqual(ids(), ["older", "also-recent"]);
  assert.ok(client.state.threads.every(thread => thread.isPinned));
  assert.deepEqual(pages, [client.state.threads]);
  await client.openThread("older");
  assert.equal(client.state.thread.id, "older");
  releaseRecent();
  await until(() => client.state.threads.length === 3);
  assert.deepEqual(ids(), ["older", "also-recent", "recent"]);
  assert.equal(pages.length, 2);
  assert.equal(pages[1], client.state.threads);
  releaseLoaded();
  await until(() => client.state.catalogStatus === "ready");
  assert.deepEqual(ids(), ["older", "also-recent", "recent"]);
});

for (const interruption of ["pin error", "disconnect"]) {
  test("an initial " + interruption + " drops provisional rows and keeps the new session", async t => {
    const early = row("early"), created = row("created");
    let pins, complete = false;
    const {client, peer} = await fixture(t, (p, q) => {
      if (q.method === "initialize") p.respond(q, {userAgent: "codex/0.181.0"});
      else if (q.method === "thread/start") p.respond(q, {thread: created});
      else if (q.method === "thread/list" && q.params.sectionId) {
        if (complete) p.respond(q, page());
        else pins = q;
      } else if (q.method === "thread/list" && q.params.sortKey === "recency_at") {
        p.respond(q, page(complete ? [early, created] : [early]));
      } else return;
      return true;
    }, {pinnedSectionId: "pins", visiblePreviewIds: new Set()});
    await until(() => pins && client.state.threads.some(r => r.id === early.id));
    peer.notify("thread/name/updated", {threadId: early.id, threadName: "Renamed before completion"});
    assert.equal(client.state.threads[0].name, "Renamed before completion");
    assert.equal(await client.createSession("/work"), created.id);
    if (interruption === "disconnect") peer.close();
    else peer.receive({id: pins.id, error: {code: -32603, message: "Pins unavailable"}});
    await until(() => client.state.connection === "disconnected" || client.state.catalogStatus === "error");
    assert.deepEqual(client.state.threads.map(r => r.id), [created.id]);
    assert.equal(client.state.thread.id, created.id);
    if (interruption === "disconnect") return;
    complete = true;
    await client.refresh();
    assert.equal(client.state.catalogStatus, "ready");
    const saved = client.state.threads;
    complete = false;
    pins = null;
    const refresh = client.refresh();
    await until(() => pins);
    peer.receive({id: pins.id, error: {code: -32603, message: "Pins unavailable"}});
    await assert.rejects(refresh, /Pins unavailable/);
    assert.equal(client.state.threads, saved);
  });
}

for (const change of ["directory", "creation order"]) {
  test("changing the " + change + " while loading retires the previous first page", async t => {
    const pins = [];
    const {client, peer} = await fixture(t, (p, q) => {
      if (q.method === "initialize") p.respond(q, {userAgent: "codex/0.181.0"});
      else if (q.method === "thread/list" && q.params.sectionId) pins.push(q);
      else if (q.method === "thread/list") p.respond(q, page([row("early")]));
      else return;
      return true;
    }, {pinnedSectionId: "pins", visiblePreviewIds: new Set()});
    await until(() => pins.length && client.state.threads.length);
    client.setCatalogFilter(null, null, change === "directory" ? "/work" : "", change === "creation order" ? "desc" : null);
    peer.respond(pins[0], page());
    await until(() => pins.length === 2);
    peer.receive({id: pins[1].id, error: {code: -32603, message: "Pins unavailable"}});
    await until(() => client.state.catalogStatus === "error");
    assert.deepEqual(client.state.threads, []);
  });
}

for (const change of ["rename", "archive", "unpin", "account"]) {
  test("an intervening " + change + " wins over a late recent page for a visible pin", async t => {
    const section = { id: "shared-pins" };
    const pin = row("old", 1, { name: "Original", section }), next = row("other", 2);
    let release, first = true, pins = [pin], after = [next, pin];
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.181.0" });
      else if (q.method === "thread/list" && q.params.sectionId) p.respond(q, page(pins));
      else if (q.method === "thread/list" && q.params.sortKey === "recency_at") {
        if (first) {
          first = false;
          release = () => p.respond(q, page([next, pin]));
        } else p.respond(q, page(after));
      } else return;
      return true;
    }, { pinnedSectionId: section.id });
    await until(() => release && client.state.threads.some(row => row.id === pin.id));
    const current = () => client.state.threads.find(row => row.id === pin.id);
    if (change === "rename") {
      pins = [{ ...pin, name: "Revised" }];
      after = [next, ...pins];
      peer.notify("thread/name/updated", { threadId: pin.id, threadName: "Revised" });
      assert.equal(current().name, "Revised");
    } else if (change === "archive") {
      pins = []; after = [next];
      peer.notify("thread/archived", { threadId: pin.id });
      assert.equal(current(), undefined);
    } else if (change === "unpin") {
      pins = []; after = [next, { ...pin, section: null }];
      peer.notify("thread/section/changed", { threadId: pin.id, sectionId: null });
      assert.equal(current()?.isPinned, false);
    } else {
      pins = []; after = [row("new-account", 3)];
      peer.notify("account/updated", { reason: "logout" });
      assert.equal(current(), undefined);
    }
    release();
    await until(() => client.state.catalogStatus === "ready");
    if (change === "rename") assert.equal(current()?.name, "Revised");
    else if (change === "unpin") assert.equal(current()?.isPinned, false);
    else assert.equal(current(), undefined);
  });
}

test("lists pinned sessions outside the recent page and follows pin changes in another client", async (t) => {
  const pinnedSectionId = "section-id";
  const old = row("pinned", 1, { section: { id: pinnedSectionId } });
  let pinned = true;
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/list") {
        if (q.params.sectionId) {
          assert.equal(q.params.sortKey, "section_position");
          p.respond(
            q,
            page(pinned && !q.params.sourceKinds.length ? [old] : []),
          );
        } else
          p.respond(
            q,
            page(q.params.sourceKinds.length ? [] : [row("recent", 100)]),
          );
      } else if (q.method === "thread/resume")
        p.respond(q, { thread: old, initialTurnsPage: page() });
      else if (q.method === "thread/section/move") {
        pinned = Boolean(q.params.sectionId);
        p.respond(q, {});
      } else return;
      return true;
    },
    { pinnedSectionId },
  );
  await until(() => client.state.threads.length === 2);
  assert.deepEqual(
    client.state.threads.map((t) => t.id),
    ["pinned", "recent"],
  );
  await client.openThread("pinned");
  assert.ok(client.state.thread.isPinned);
  pinned = false;
  peer.notify("thread/section/changed", {
    threadId: "pinned",
    sectionId: null,
  });
  assert.equal(client.state.thread.isPinned, false);
  assert.equal(client.state.threads.at(-1).isPinned, false);
  await client.setPinned(true);
  assert.ok(client.state.thread.isPinned);
  assert.deepEqual(
    peer.messages.find((q) => q.method === "thread/section/move").params,
    { threadId: "pinned", sectionId: pinnedSectionId },
  );
  await client.refresh();
  assert.equal(client.state.threads[0].id, "pinned");
});

function pinStore() {
  const sources = new Map([
    ["a", "cli"],
    ["b", "exec"],
    ["c", "subAgent"],
    ["d", "vscode"],
    ["custom", "custom"],
    ["second-custom", "custom"],
    ["attached", "cli"],
  ]);
  const current = {
    pins: ["a", "b", "custom", "c", "d"],
    moves: [],
    hold: null,
    error: false,
  };
  current.handle = (peer, q) => {
    const p = q.params;
    if (q.method === "thread/list") {
      if (!p.sectionId) {
        peer.respond(q, page());
        return true;
      }
      const pins = current.pins;
      const ascending = p.sortDirection === "asc";
      assert.equal(p.sortKey, "section_position");
      assert(p.currentAccountOnly && p.useStateDbOnly);
      let ids = pins.filter((id) =>
        p.sourceKinds.length
          ? p.sourceKinds.includes(sources.get(id))
          : ["cli", "vscode", "custom"].includes(sources.get(id)),
      );
      if (!p.sourceKinds.length && current.reverseLegacy) ids.reverse();
      if (p.sourceKinds.length && current.duplicateRow) ids.push(ids[0]);
      if (p.includedThreadIds && !current.ignoreIds)
        ids = ids.filter((id) => p.includedThreadIds.includes(id));
      if (ascending && p.cursor) {
        const last = p.cursor.slice("forward-".length);
        ids=ids.slice(ids.indexOf(last)+1);
        if (current.changedPage) ids.reverse();
      }
      if (!ascending) {
        const anchor = p.cursor?.slice("reverse-".length);
        assert(pins.includes(anchor));
        ids = ids
          .filter((id) => pins.indexOf(id) <= pins.indexOf(anchor))
          .toReversed();
      }
      const rows = ids
        .slice(0, p.limit)
        .map((id) => row(id, 1, {
          source: sources.get(id),
          ...(id === "attached" && { attachedToThreadId: "a" }),
        }));
      const reply = () =>
        peer.respond(q, {
          ...page(rows, ascending && ids.length>p.limit ? `forward-${rows.at(-1).id}` : null),
          backwardsCursor: rows[0] ? `reverse-${rows[0].id}` : null,
        });
      if (current.hold && p.sourceKinds.includes("exec") && ascending) {
        const capture = current.hold;
        current.hold = null;
        capture(reply);
      } else reply();
      return true;
    }
    if (q.method === "thread/section/move") {
      current.moves.push(p);
      if (current.error) {
        peer.receive({
          id: q.id,
          error: { code: -32602, message: "Anchor left the pinned section" },
        });
        return true;
      }
      const rest = current.pins.filter((id) => id !== p.threadId);
      rest.splice(
        p.beforeThreadId ? rest.indexOf(p.beforeThreadId) : rest.length,
        0,
        p.threadId,
      );
      current.pins = rest;
      peer.respond(q, {});
      peer.notify("thread/section/changed", {
        threadId: p.threadId,
        sectionId: p.sectionId,
      });
      return true;
    }
  };
  return current;
}

test("shared pins use one ordered source list and preserve the native cursor across pages", async t => {
  const pins = Array.from({ length: 103 }, (_, i) => projectRow(i + 1, 200 - i, {
    source: ["cli", "exec", { custom: "atlas" }, { subAgent: "review" }][i % 4],
    section: { id: "pins" },
    ...(i === 99 && { attachedToThreadId: "parent" }),
  }));
  const reads = [];
  let duplicate = false, wrongSection = false;
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, { userAgent: "codex/0.181.0" });
    else if (q.method === "thread/list" && q.params.sectionId) {
      const { cursor, limit } = q.params;
      reads.push(cursor);
      assert.equal(q.params.sectionId, "pins");
      assert.equal(q.params.sortKey, "section_position");
      assert.equal(q.params.sortDirection, "asc");
      assert(q.params.currentAccountOnly && q.params.useStateDbOnly);
      assert.deepEqual(q.params.sourceKinds, ["interactive", "exec", "appServer", "subAgent"]);
      const data = cursor ? pins.slice(100) : pins.slice(0, limit);
      if (cursor && duplicate) data[0] = pins[0];
      if (cursor && wrongSection) data[0] = { ...data[0], section: { id: "other" } };
      peer.respond(q, page(data, cursor ? null : "next-pins"));
    } else return;
    return true;
  }, { pinnedSectionId: "pins", visiblePreviewIds: new Set() });
  await until(() => client.state.catalogStatus === "ready");
  const order = () => client.state.threads.filter(row => row.isPinned).map(row => row.id);
  const visible = pins.filter(row => !row.attachedToThreadId).map(row => row.id);
  assert.deepEqual(order(), visible);
  assert.deepEqual(reads, [null, "next-pins"]);
  duplicate = true;
  await assert.rejects(client.refresh(), /Pinned sessions changed/);
  duplicate = false;
  wrongSection = true;
  await assert.rejects(client.refresh(), /Pinned sessions changed/);
  assert.deepEqual(order(), visible);
});

test("a daemon rejecting the interactive source group falls back to ordered pin pages", async t => {
  const store = pinStore(), groups = [];
  const { client } = await fixture(t, (peer, q) => {
    if (q.method === "initialize") {
      peer.respond(q, { userAgent: "codex/0.181.0" });
      return true;
    }
    if (q.method === "thread/list" && q.params.sourceKinds.includes("interactive")) {
      groups.push(q.params.sectionId);
      peer.receive({id:q.id, error:{code:-32600, message:"unknown variant `interactive`, expected `cli`"}});
      return true;
    }
    return store.handle(peer, q);
  }, {pinnedSectionId:"pins"});
  await until(() => client.state.catalogStatus === "ready");
  assert.deepEqual(client.state.threads.filter(row => row.isPinned).map(row => row.id), store.pins);
  assert(groups.includes("pins"));
  const count = groups.length;
  await client.refresh();
  assert.equal(groups.length, count);
});

test("pinned moves use global source order, confirm relative placement, and skip stale or no-op writes", async (t) => {
  const store = pinStore();
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  const order = () =>
    client.state.threads.filter((r) => r.isPinned).map((r) => r.id);
  await until(() => order().length === 5);
  assert.deepEqual(order(), store.pins);
  assert.equal(await client.movePinned("c", "a", "before"), true);
  assert.deepEqual(store.moves.at(-1), {
    threadId: "c",
    sectionId: "pins",
    beforeThreadId: "a",
  });
  assert.deepEqual(order(), ["c", "a", "b", "custom", "d"]);
  assert.equal(await client.movePinned("a", "b", "after"), true);
  assert.deepEqual(store.moves.at(-1), {
    threadId: "a",
    sectionId: "pins",
    beforeThreadId: "custom",
  });
  assert.deepEqual(order(), store.pins);
  assert.equal(await client.movePinned("a", "d", "after"), true);
  assert.deepEqual(store.moves.at(-1), { threadId: "a", sectionId: "pins" });
  assert.equal(await client.movePinned("a", "d", "after"), false);
  assert.equal(await client.movePinned("b", "b", "before"), false);
  await assert.rejects(client.movePinned("b", "c", "beside"));
  store.pins = store.pins.filter((id) => id !== "a");
  await assert.rejects(
    client.movePinned("a", "b", "before"),
    /Pinned sessions changed/,
  );
  assert.equal(store.moves.length, 3);
  store.error = true;
  await assert.rejects(client.movePinned("b", "c", "before"), /Anchor left/);
  assert.equal(store.moves.length, 4);
  peer.notify("thread/section/changed", { threadId: "a", sectionId: null });
  await until(() => order().length === 4);
  assert.deepEqual(order(), store.pins);
});

test("pin endpoints use the complete current order and never write after a stale preflight", async (t) => {
  const store = pinStore();
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(
    () => client.state.threads.filter((t) => t.isPinned).length === 5,
  );
  assert.deepEqual(client.pinnedEndpoints("d"), {
    first: "a", last: "d", count: 5,
  });
  assert.deepEqual(client.pinnedEndpoints("outside"), {});
  store.pins = ["custom", "a", "b", "c", "d"];
  assert(await client.movePinned("d", null, "top"));
  assert.deepEqual(store.moves, [
    { threadId: "d", sectionId: "pins", beforeThreadId: "custom" },
  ]);
  assert.equal(await client.movePinned("d", null, "top"), false);
  assert(await client.movePinned("d", null, "bottom"));
  assert.deepEqual(store.moves.at(-1), { threadId: "d", sectionId: "pins" });
  assert.equal(await client.movePinned("d", null, "bottom"), false);
  store.pins = store.pins.filter((id) => id !== "d");
  await assert.rejects(
    client.movePinned("d", null, "top"),
    /Pinned sessions changed/,
  );
  let ready;
  store.hold = (release) => {
    ready = release;
  };
  const pending = client.movePinned("b", null, "bottom");
  await until(() => ready);
  peer.notify("account/updated", { authMode: "chatgpt" });
  ready();
  await assert.rejects(pending, /catalog changed|Pinned sessions changed/i);
  assert.equal(store.moves.length, 2);
});

test("pin order falls back to checked cursor pages when exact custom pin lookups are ignored", async (t) => {
  const store = pinStore();
  store.ignoreIds = true;
  store.pins = ["a", "b", "attached", "custom", "c", "d", "second-custom"];
  const { client } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(
    () => client.state.threads.filter((r) => r.isPinned).length === 6,
  );
  const order = () =>
    client.state.threads.filter((r) => r.isPinned).map((r) => r.id);
  assert.deepEqual(order(), ["a", "b", "custom", "c", "d", "second-custom"]);
  assert(await client.movePinned("c", null, "bottom"));
  assert.deepEqual(order(), ["a", "b", "custom", "d", "second-custom", "c"]);
  assert.deepEqual(store.moves, [{ threadId: "c", sectionId: "pins" }]);
  store.changedPage = true;
  await assert.rejects(
    client.movePinned("c", null, "top"),
    /Pinned sessions changed/,
  );
  assert.equal(store.moves.length, 1);
});

test("conflicting or duplicate pinned lists cannot drive a reorder", async (t) => {
  const store = pinStore();
  const { client } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  store.reverseLegacy = true;
  await assert.rejects(
    client.movePinned("d", "a", "before"),
    /Pinned sessions changed/,
  );
  store.reverseLegacy = false;
  store.duplicateRow = true;
  await assert.rejects(
    client.movePinned("d", "a", "before"),
    /Pinned sessions changed/,
  );
  assert.deepEqual(store.moves, []);
});

test("a section notification during a catalog read supersedes stale pin order", async (t) => {
  const store = pinStore();
  store.pins = ["a", "b", "c", "d"];
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  const order = () =>
    client.state.threads.filter((r) => r.isPinned).map((r) => r.id);
  await until(() => order().length === 4);
  let release;
  store.hold = (send) => {
    release = send;
  };
  const snapshot = client.refresh();
  await until(() => release);
  store.pins = ["c", "a", "b", "d"];
  peer.notify("thread/section/changed", { threadId: "c", sectionId: "pins" });
  release();
  await snapshot;
  assert.deepEqual(order(), store.pins);
  store.hold = (send) => {
    release = send;
  };
  release = null;
  const move = client.movePinned("d", "b", "before");
  await until(() => release);
  store.pins = ["d", "c", "a", "b"];
  peer.notify("thread/section/changed", { threadId: "d", sectionId: "pins" });
  release();
  await assert.rejects(move, /Pinned sessions changed/);
  assert.deepEqual(store.moves, []);
});

test("follows all loaded cursors and backs off when a legacy preview has no readable history", async (t) => {
  let previews = 0;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/loaded/list")
      p.respond(q, q.params.cursor ? page(["last"]) : page(["first"], "next"));
    else if (q.method === "thread/read")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { historyMode: "legacy" }),
      });
    else if (q.method === "thread/turns/list") {
      previews++;
      p.receive({ id: q.id, error: { message: "No stored history" } });
    } else return;
    return true;
  });
  await until(() => previews === 2);
  await client.refresh();
  assert.deepEqual(client.state.threads.map((row) => row.id).sort(), [
    "first",
    "last",
  ]);
  assert.equal(previews, 2);
});

test("a cold catalog checks just unmatched loaded IDs and never opens excluded rows", async (t) => {
  const saved = row("saved"),
    foreign = row("foreign"),
    local = row("local");
  let loaded = [saved.id];
  const lookups = [],
    reads = [],
    previews = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.171.0" });
    else if (q.method === "thread/list")
      p.respond(q, page(q.params.sourceKinds.length ? [] : [saved]));
    else if (q.method === "thread/loaded/list") p.respond(q, page(loaded));
    else if (q.method === "web/catalog/loadedMembership") {
      lookups.push(q.params.threadIds);
      p.respond(q, { excludedThreadIds: [foreign.id] });
    } else if (q.method === "thread/read") {
      reads.push(q.params.threadId);
      p.respond(q, { thread: row(q.params.threadId) });
    } else if (q.method === "thread/turns/list") {
      previews.push(q.params.threadId);
      p.respond(q, page());
    } else return;
    return true;
  });
  await until(() => client.state.threads.length === 1);
  assert.deepEqual(lookups, []);
  loaded = [saved.id, foreign.id, local.id];
  await client.refresh(true);
  assert.deepEqual(lookups, [[foreign.id, local.id]]);
  assert.deepEqual(reads, [local.id]);
  assert.deepEqual(client.state.threads.map((r) => r.id).sort(), [
    local.id,
    saved.id,
  ]);
  assert(!previews.includes(foreign.id));
});

for (const version of ["0.170.0", "0.174.0"]) {
  test(`an unindexed local session remains usable with daemon ${version}`, async (t) => {
    let checks = 0;
    const { client } = await fixture(t, (p, q) => {
      if (q.method === "initialize")
        p.respond(q, { userAgent: `codex/${version}` });
      else if (q.method === "thread/loaded/list") p.respond(q, page(["local"]));
      else if (q.method === "web/catalog/loadedMembership") {
        checks++;
        p.receive({
          id: q.id,
          error: { code: -32601, message: "unavailable" },
        });
      } else return;
      return true;
    });
    await until(() => client.state.threads.some((row) => row.id === "local"));
    assert.equal(checks, version === "0.174.0" ? 1 : 0);
  });
}

test("loaded side chats bring their verified off-page parents into the catalog", async t => {
  const build = "a".repeat(40);
  const recent = projectRow(40), owner = projectRow(1), foreign = projectRow(2),
    archived = projectRow(3, 1, { archived: true }), temporary = projectRow(4, 1, { ephemeral: true });
  const sides = [owner, foreign, archived, temporary].map((parent, i) =>
    projectRow(10 + i, 1, { attachedToThreadId: parent.id, threadSource: "tui_side_chat",
      ephemeral: false, status: { type: "active" } }));
  delete sides[0].threadSource;
  const unlisted = projectRow(5);
  for (const extra of [{ ephemeral: true }, { archived: true }, { status: { type: "notLoaded" } },
    { threadSource: "subagent" }]) {
    sides.push({ ...sides[0], ...extra, id: projectRow(20 + sides.length).id, attachedToThreadId: unlisted.id });
  }
  const pins = Array.from({ length: 100 }, (_, i) => projectRow(i + 1000));
  const later = { ...sides[0], id: projectRow(99).id, attachedToThreadId: recent.id };
  const parentBatches = [], sideBatches = [];
  const inView = new Set([pins[0].id]);
  let switched = false, hold, release;
  const { client, peer } = await fixture(t, (p, q) => {
    const { method, params } = q;
    if (method === "initialize") p.respond(q, { userAgent: "codex/0.181.0", buildCommit: build, webServerBuildCommit: build });
    else if (method === "thread/loaded/list") p.respond(q, page(sides.map(row => row.id)));
    else if (method === "thread/list") {
      assert.equal(params.currentAccountOnly, true);
      const ids = params.includedThreadIds;
      let rows = [];
      if (params.includeAttachedThreads) {
        assert.equal(params.archived, false);
        assert.deepEqual(ids, sides.map(row => row.id));
        rows = switched ? [] : sides;
      } else if (ids) {
        parentBatches.push(ids);
        rows = switched ? [] : [owner, archived, temporary].filter(row => ids.includes(row.id));
      } else if (params.sectionId) {
        rows = pins.map(row => ({ ...row, section: { id: params.sectionId } }));
      } else if (!params.ancestorThreadId) rows = [recent];
      const reply = () => p.respond(q, { ...page(rows), readStates: {} });
      if (hold && ids?.includes(owner.id)) {
        hold = false;
        release = reply;
      } else reply();
    } else if (method === "web/sideConversation/recent") {
      sideBatches.push(params.threadIds);
      const chats = [sides[0], later].filter(child => !switched && sides.includes(child) &&
        params.threadIds?.includes(child.attachedToThreadId) && ["active","idle"].includes(child.status.type)).map(child =>
        ({ id: child.id, parentId: child.attachedToThreadId, name: "Saved side", storage: "attached",
          active: child.status.type === "active", idle: child.status.type === "idle", preview: "", updatedAt: Math.floor(Date.now() / 1000) }));
      p.respond(q, { chats });
    } else if (method === "web/catalog/loadedMembership") p.respond(q, { excludedThreadIds: params.threadIds });
    else return;
    return true;
  }, { visiblePreviewIds: inView, pinnedSectionId: "shared-pins" });
  await until(() => client.state.recentSideChats.has(owner.id));
  await until(() => sideBatches.length === 3);
  assert.deepEqual(sideBatches[0], [owner.id]);
  assert.deepEqual(sideBatches[1], [...inView]);
  assert.equal(sideBatches[2].length, 100);
  assert(!sideBatches.flat().some(id => [foreign.id, archived.id, temporary.id, unlisted.id].includes(id)));
  assert.deepEqual(new Set(client.state.threads.map(row => row.id)), new Set([recent.id, owner.id, ...pins.map(row => row.id)]));
  assert(!parentBatches.flat().includes(unlisted.id));
  assert(sides.every(child => !client.hasCatalogMembership(child.id)));
  assert.equal(client.state.recentSideChats.get(owner.id)[0].name, "Saved side");
  sides.push(later);
  await client.refresh(true);
  await until(() => client.state.recentSideChats.get(recent.id)?.[0]?.id === later.id);
  assert.deepEqual(sideBatches[3], [recent.id]);
  sides[0].status = { type: "idle" };
  await client.refresh(true);
  await until(() => client.state.recentSideChats.get(owner.id)?.[0]?.idle);
  assert(client.state.threads.some(row => row.id === owner.id));
  sides[0].status = { type: "notLoaded" };
  await client.refresh(true);
  assert(!client.state.threads.some(row => row.id === owner.id));
  assert(!client.state.recentSideChats.has(owner.id));
  sides[0].status = { type: "active" };
  hold = true;
  const refresh = client.refresh(true);
  await until(() => release);
  switched = true;
  peer.notify("account/updated", { authMode: "chatgpt" });
  release();
  await refresh;
  await until(() => client.state.catalogStatus === "ready");
  assert(!client.state.threads.some(row => row.id === owner.id));
  assert(!client.state.recentSideChats.has(owner.id));
  assert(!peer.messages.some(q => q.method === "thread/resume"));
});

test("busy catalogs read older loaded sessions in bounded lists and keep live metadata", async (t) => {
  const rows = Array.from({ length: 135 }, (_, index) =>
    row(`row-${index}`, 135 - index),
  );
  const ids = rows.map((r) => r.id);
  const [newId, sideId, childId, staleId] = ids.slice(-4);
  rows.at(-3).attachedToThreadId = ids[0];
  rows.at(-2).source = { subAgent: { thread_spawn: {} } };
  rows.at(-1).status = { type: "notLoaded" };
  const groups = [],
    reads = [];
  const receipt = { revision: "saved", firstUnread: { type: "threadStart" } };
  let release;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/loaded/list") p.respond(q, page(ids));
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      const wanted = q.params.includedThreadIds;
      assert.equal(q.params.currentAccountOnly, true);
      assert.equal(q.params.useStateDbOnly, true);
      assert(wanted.length <= 100 && q.params.limit >= wanted.length);
      groups.push(wanted);
      const data = rows.filter((r) => wanted.includes(r.id) && r.id !== newId);
      const reply = () =>
        p.respond(q, { ...page(data), readStates: { [ids[60]]: receipt } });
      if (groups.length === 3) release = reply;
      else reply();
    } else if (q.method === "thread/list")
      p.respond(q, page(q.params.sourceKinds.length ? [] : rows.slice(0, 25)));
    else if (q.method === "thread/read") {
      reads.push(q.params.threadId);
      p.respond(q, {
        thread: row(q.params.threadId, 1, { canAcceptDirectInput: false }),
      });
    } else return;
    return true;
  });
  await until(() => client.state.threads.length >= rows.length - 1);
  assert.deepEqual(
    groups.map((group) => group.length),
    [100, 10],
  );
  assert.deepEqual([...reads].sort(), [newId, childId, staleId].sort());
  const find = (id) => client.state.threads.find((r) => r.id === id);
  assert(!find(sideId));
  assert.equal(find(childId).canAcceptDirectInput, false);
  assert.deepEqual(find(ids[60]).readState, receipt);

  const refreshed = client.refresh(true);
  await until(() => release);
  const live = { revision: "newer", firstUnread: null };
  peer.notify("thread/readState/changed", {
    threadId: ids[60],
    readState: live,
  });
  release();
  await refreshed;
  assert.deepEqual(find(ids[60]).readState, live);
  assert.deepEqual(
    reads.sort(),
    [newId, newId, childId, childId, staleId, staleId].sort(),
  );
});

test("loaded session batches share the catalog read limit and keep recency order", async t => {
  const rows = Array.from({ length: 1026 }, (_, i) => row(`loaded-${i}`, 1026 - i));
  const ids = rows.map(row => row.id);
  const pending = [], sizes = [];
  let peak = 0;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/loaded/list") p.respond(q, page(ids));
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      const batch = q.params.includedThreadIds;
      sizes.push(batch.length);
      pending.push(() => p.respond(q, { ...page(rows.filter(row => batch.includes(row.id))), readStates: {} }));
      peak = Math.max(peak, pending.length);
    } else if (q.method === "thread/list")
      p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : rows.slice(0, 25)));
    else return;
    return true;
  }, { visiblePreviewIds: new Set() });
  await until(() => pending.length === 8);
  for (let i = 0; i < 3; i++) {
    pending.pop()();
    await until(() => pending.length === 8);
  }
  for (const respond of pending.reverse()) respond();
  await until(() => client.state.catalogStatus === "ready");
  assert.equal(peak, 8);
  assert.deepEqual(sizes, [...Array(10).fill(100), 1]);
  assert.deepEqual(client.state.threads.map(row => row.id), ids);
});

test("a saved title search over existing rows retains their metadata revision", async t => {
  const saved = [projectRow(1001), projectRow(1002)];
  const { client } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return false;
    const rows = !q.params.sectionId && !q.params.sourceKinds.length && !q.params.ancestorThreadId
      ? saved.filter(row => !q.params.searchTerm || row.name.includes(q.params.searchTerm)) : [];
    p.respond(q, page(rows));
    return true;
  });
  await until(() => client.state.catalogStatus === "ready" && client.state.threads.length === 2);
  const before = client.state.catalogMetadataRevision;
  await client.searchCatalogTitles("Note");
  assert.equal(client.catalogSearch.status, "done");
  assert.deepEqual(client.catalogSearch.ids, new Set(saved.map(row => row.id)));
  assert.equal(client.state.catalogMetadataRevision, before);
});

test("a refresh reuses the index of the rows it started with", async t => {
  const saved = Array.from({ length: 20 }, (_, i) => ({
    ...projectRow(1000 + i), name: `Project ${i}`, updatedAt: 100 - i,
  }));
  let hold = false, recent;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return false;
    const match = !q.params.sectionId && !q.params.sourceKinds.length && !q.params.ancestorThreadId;
    if (hold && match) recent = () => p.respond(q, page(saved));
    else p.respond(q, page(match ? saved : []));
    return true;
  });
  await until(() => client.state.catalogStatus === "ready" && client.state.threads.length === saved.length);
  const initial = client.state.threads;
  const id = saved[0].id;
  const before = client.catalogSessionById(id);
  assert.equal(before.name, "Project 0");
  let reads = 0;
  for (const row of initial) {
    const key = row.id;
    Object.defineProperty(row, "id", { get() { reads++; return key; } });
  }
  hold = true;
  const refresh = client.refresh(true);
  assert.equal(reads, 0);
  await until(() => Boolean(recent));
  peer.notify("thread/name/updated", { threadId: id, threadName: "Renamed while refreshing" });
  assert.equal(before.name, "Project 0");
  assert.equal(client.catalogSessionById(id).name, "Renamed while refreshing");
  recent();
  await refresh;
  assert.equal(client.catalogSessionById(id).name, "Renamed while refreshing");
  assert.equal(client.catalogSessionById(saved[1].id).name, "Project 1");
});

test("quiet polls skip attached metadata while discovering new and newly saved loaded sessions", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-12T12:00:00Z") });
  const parent = projectRow(1), attached = projectRow(2), scratch = projectRow(3), added = projectRow(4);
  const loaded = [attached.id, scratch.id], reads = [];
  let saved = false, attachedTo = parent.id;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/loaded/list") p.respond(q, page(loaded));
    else if (q.method === "thread/list")
      p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [parent]));
    else if (q.method === "thread/read") {
      const id = q.params.threadId;
      reads.push(id);
      const thread = id === attached.id ? { ...attached, attachedToThreadId: attachedTo }
        : id === scratch.id ? { ...scratch, ephemeral: !saved } : added;
      p.respond(q, { thread });
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.deepEqual(reads.splice(0), [attached.id, scratch.id]);
  saved = true;
  loaded.push(added.id);
  await client.refresh(true);
  assert.deepEqual(reads.splice(0), [scratch.id, added.id]);
  assert.deepEqual(new Set(client.state.threads.map(row => row.id)), new Set([parent.id, scratch.id, added.id]));
  t.mock.timers.tick(60_001);
  await client.refresh(true);
  assert.deepEqual(reads.splice(0), [attached.id, scratch.id, added.id]);
  peer.notify("thread/closed", { threadId: attached.id });
  attachedTo = null;
  await client.refresh(true);
  assert(client.state.threads.some(row => row.id === attached.id));

  attachedTo = parent.id;
  await client.refresh();
  assert(!client.state.threads.some(row => row.id === attached.id));
  attachedTo = null;
  peer.close();
  client.retryConnection();
  await until(() => client.state.catalogStatus === "ready");
  assert(client.state.threads.some(row => row.id === attached.id));
});

test("a daemon that ignores the loaded ID filter falls back to targeted metadata reads", async (t) => {
  const ids = Array.from({ length: 12 }, (_, index) => `live-${index}`);
  const attempts = [],
    reads = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/loaded/list") p.respond(q, page(ids));
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      attempts.push(q);
      p.respond(q, {
        ...page([row("unrelated"), row(ids[0], 1, { name: "stale" })]),
        readStates: {},
      });
    } else if (q.method === "thread/read") {
      reads.push(q.params.threadId);
      p.respond(q, { thread: row(q.params.threadId, 2, { name: "current" }) });
    } else return;
    return true;
  });
  await until(() => client.state.threads.length === ids.length);
  await client.refresh(true);
  assert.equal(attempts.length, 1);
  assert.equal(reads.length, ids.length * 2);
  assert(
    client.state.threads.every(
      (r) => ids.includes(r.id) && r.name === "current",
    ),
  );
});

test("recent directory lookups return only matching saved sessions across sources in requested order", async (t) => {
  const ids = Array.from(
    { length: 10 },
    (_, i) => `aaaa0000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
  const [custom, cli, side, ephemeral, archived, missing, invalid, disk] = ids;
  const requests = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      requests.push(q.params);
      const data = q.params.sourceKinds.length
        ? [
            row(disk, 1, { cwd: "C:\\Studio" }),
            row(invalid, 1, { cwd: "relative" }),
            row(archived, 1, { cwd: "/archived", archived: true }),
            row(ephemeral, 1, { cwd: "/scratch", ephemeral: true }),
            row(side, 1, { cwd: "/side", attachedToThreadId: cli }),
            row(cli, 1, { cwd: "/work/new-location" }),
          ]
        : [row(custom, 1, { cwd: "/work/custom", source: { custom: "ui" } })];
      p.respond(q, page(data));
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const snapshot = client.state.threads;
  const start = peer.messages.length;
  assert.deepEqual(await client.recentDirectoryRows({}), []);
  assert.deepEqual(
    await client.recentDirectoryRows([cli.toUpperCase(), "bad"]),
    [],
  );
  assert.deepEqual(await client.recentDirectoryRows([null, custom, ...ids]), [
    { id: custom, cwd: "/work/custom" },
    { id: cli, cwd: "/work/new-location" },
    { id: disk, cwd: "C:\\Studio" },
  ]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].includedThreadIds, ids.slice(0, 8));
  assert.deepEqual(requests[1].includedThreadIds, [custom, missing]);
  assert.deepEqual(requests[0].sourceKinds, [
    "cli",
    "vscode",
    "exec",
    "appServer",
    "subAgent",
  ]);
  assert.deepEqual(requests[1].sourceKinds, []);
  for (const params of requests) {
    assert.equal(params.archived, false);
    assert.equal(params.currentAccountOnly, true);
    assert.equal(params.useStateDbOnly, true);
    assert.equal(params.limit, params.includedThreadIds.length);
    assert.deepEqual(params.modelProviders, []);
    assert.equal(params.cwd, undefined);
  }
  assert.equal(client.state.threads, snapshot);
  assert(peer.messages.slice(start).every((q) => q.method === "thread/list"));
});

test("recent directory lookups discard malformed, expired and interrupted replies and allow a retry", async (t) => {
  const id = "aaaa0000-0000-4000-8000-000000000001";
  const saved = row(id, 1, { cwd: "/studio" });
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.171.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) held = q;
    else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  for (const malformed of [
    page([saved], "more"),
    page([saved, saved]),
    page([row("other", 1, { cwd: "/other" })]),
    { data: null, nextCursor: null },
  ]) {
    const lookup = client.recentDirectoryRows([id]);
    peer.respond(held, malformed);
    assert.deepEqual(await lookup, []);
  }
  const failed = client.recentDirectoryRows([id]);
  peer.receive({ id: held.id, error: { code: -32000, message: "busy" } });
  assert.deepEqual(await failed, []);
  const retry = client.recentDirectoryRows([id]);
  peer.respond(held, page([saved]));
  assert.deepEqual(await retry, [{ id, cwd: "/studio" }]);
  const outdated = client.recentDirectoryRows([id]);
  const previous = held;
  peer.notify("account/updated", { reason: "accountSwitched" });
  peer.respond(previous, page([saved]));
  assert.deepEqual(await outdated, []);
  await until(() => client.state.catalogStatus === "ready");
  const disconnected = client.recentDirectoryRows([id]);
  peer.close();
  assert.deepEqual(await disconnected, []);
  assert.deepEqual(await client.recentDirectoryRows([id]), []);
});

test("legacy recent directory lookups require a confirmed catalog row on the current connection", async (t) => {
  const owned = "aaaa0000-0000-4000-8000-000000000001";
  const foreign = "aaaa0000-0000-4000-8000-000000000002";
  let release,
    listReady = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.170.0" });
    else if (q.method === "thread/list" && !q.params.sourceKinds.length) {
      release = () => p.respond(q, page([row(owned, 1, { cwd: "/legacy" })]));
      if (listReady) release();
    } else if (q.method === "thread/loaded/list") p.respond(q, page([foreign]));
    else if (q.method === "thread/read" && q.params.threadId === foreign)
      p.respond(q, { thread: row(foreign, 1, { cwd: "/loaded-elsewhere" }) });
    else return;
    return true;
  });
  const ids = [owned, foreign];
  await until(() => release);
  assert.equal(client.catalogSessionById(owned), null);
  assert.equal((await client.findSessionById(owned)).status, "retry");
  assert.equal(client.sessionInDirectory("/legacy"), null);
  assert.deepEqual(await client.recentDirectoryRows(ids), []);
  listReady = true;
  release();
  await until(() => client.state.catalogStatus === "ready");
  assert(client.state.threads.some((r) => r.id === foreign));
  const before = peer.messages.length;
  assert.deepEqual(client.sessionInDirectory("/legacy"), {
    id: owned,
    cwd: "/legacy",
  });
  assert.equal(client.sessionInDirectory("/loaded-elsewhere"), null);
  assert.equal((await client.findSessionLink({ main: owned })).thread.id, owned);
  assert.deepEqual(await client.findSessionLink({ main: owned, side: foreign }), {
    status: "unsupported", thread: null, side: null,
  });
  assert.deepEqual(await client.recentDirectoryRows(ids), [
    { id: owned, cwd: "/legacy" },
  ]);
  assert.equal(client.catalogSessionById(owned).id, owned);
  assert.equal(client.catalogSessionById(foreign), null);
  assert.deepEqual(await client.findSessionById(owned), {
    status: "done",
    thread: client.catalogSessionById(owned),
  });
  assert.deepEqual(await client.findSessionById(owned, "/other"), {
    status: "done",
    thread: null,
  });
  await client.searchCatalogById(owned);
  assert.deepEqual([...client.catalogSearch.ids], [owned]);
  await client.searchCatalogById(foreign);
  assert.equal(client.catalogSearch.status, "unsupported");
  assert.equal(client.catalogSearch.ids.size, 0);
  assert.equal(peer.messages.length, before);
  peer.close();
  assert(client.state.threads.some((r) => r.id === owned));
  assert.equal(client.catalogSessionById(owned), null);
  assert.equal(client.catalogSearch, null);
  assert.equal(client.sessionInDirectory("/legacy"), null);
  assert.deepEqual(await client.recentDirectoryRows(ids), []);
});

test("choosing a directory waits for positive scoped membership, including for loaded sessions", async (t) => {
  const id = "aaaa0000-0000-4000-8000-000000000001";
  const cwd = "/cold";
  for (const minor of [170, 174]) {
    await t.test(`0.${minor}`, async (t) => {
      let release;
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "initialize")
          p.respond(q, { userAgent: `codex/0.${minor}.0` });
        else if (q.method === "thread/loaded/list") p.respond(q, page([id]));
        else if (q.method === "web/catalog/loadedMembership")
          p.respond(q, { excludedThreadIds: [] });
        else if (q.method === "thread/read")
          p.respond(q, { thread: row(id, 1, { cwd }) });
        else if (
          q.method === "thread/list" &&
          q.params.cwd &&
          !q.params.sourceKinds.length
        )
          release = () => p.respond(q, page([row(id, 1, { cwd })]));
        else return;
        return true;
      });
      await until(() => client.state.threads.some((r) => r.id === id));
      assert.equal(client.sessionInDirectory(cwd), null);
      client.setCatalogFilter("", null, cwd);
      await until(() => release);
      assert.equal(client.sessionInDirectory(cwd), null);
      release();
      await until(() => client.catalogFilterStatus === "done");
      const before = peer.messages.length;
      assert.deepEqual(client.sessionInDirectory(cwd), { id, cwd });
      assert.equal(peer.messages.length, before);
      peer.notify("account/updated", { reason: "accountSwitched" });
      assert.equal(client.sessionInDirectory(cwd), null);
    });
  }
});

test("exact directory pages merge source cursors without advancing the ordinary catalog", async (t) => {
  const cwd = "/work/old project";
  const scoped = Array.from({ length: 66 }, (_, i) =>
    row(`d-${i}`, 90 - i, {
      cwd,
      status: { type: "notLoaded" },
      ...(i === 0 && { attachedToThreadId: "parent" }),
    }),
  );
  const recent = Array.from({ length: 60 }, (_, i) =>
    row(`recent-${i}`, 200 - i, { cwd: `${cwd}/child` }),
  );
  const requests = [];
  let broken = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return;
    const params = q.params;
    requests.push(params);
    const offset = Number(params.cursor?.slice(4) ?? 0);
    let source = params.sourceKinds.length ? [] : recent;
    if (params.cwd) {
      assert.equal(params.cwd, cwd);
      assert(
        params.currentAccountOnly &&
          params.useStateDbOnly &&
          params.archived === false,
      );
      assert(params.limit > 0 && params.limit <= 25);
      // One row appears in both source lists. Cold attached sessions are never visible.
      source = scoped.filter(
        (_, i) =>
          i === 5 || i % 2 === Number(Boolean(params.sourceKinds.length)),
      );
      if (broken && params.cursor) {
        p.respond(q, page([], params.cursor));
        return true;
      }
    }
    const end = Math.min(offset + params.limit, source.length);
    p.respond(
      q,
      page(
        source.slice(offset, end),
        end < source.length ? `key:${end}` : null,
      ),
    );
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const directoryRows = () => client.state.threads.filter((r) => r.cwd === cwd);
  assert(!requests.some((r) => r.cwd));
  client.setCatalogFilter("", null, cwd);
  await client.refresh(true);
  assert.deepEqual(
    directoryRows().map((r) => r.id),
    scoped.slice(1, 26).map((r) => r.id),
  );
  assert.equal(client.catalogFilterStatus, "more");
  assert.equal(client.state.threads.length, 50);
  const start = requests.length;
  broken = true;
  await client.loadMoreCatalogThreads();
  assert.equal(client.catalogFilterStatus, "retry");
  assert.equal(directoryRows().length, 25);
  assert(
    requests
      .slice(start)
      .filter((r) => r.cwd)
      .every((r) => r.cursor),
  );
  broken = false;
  await client.refresh(true);
  assert.equal(directoryRows().length, 50);
  const receipt = { revision: "local", firstUnread: { type: "threadStart" } };
  peer.notify("thread/readState/changed", {
    threadId: "d-48",
    readState: receipt,
  });
  await client.loadMoreCatalogThreads();
  assert.equal(client.catalogFilterStatus, "done");
  assert.deepEqual(
    directoryRows().map((r) => r.id),
    scoped.slice(1).map((r) => r.id),
  );
  await client.refresh(true);
  assert.deepEqual(
    directoryRows().find((r) => r.id === "d-48").readState,
    receipt,
  );
  assert(!requests.some((r) => !r.cwd && r.cursor));
  const depth = client.catalogPageLimit;
  client.setCatalogFilter("");
  await client.refresh(true);
  assert.equal(directoryRows().length, 0);
  assert.equal(client.state.threads.length, 25);
  assert(client.hasMoreCatalogThreads);
  scoped.at(-1).name = "Renamed while filters were cleared";
  client.setCatalogFilter("", null, cwd, null, depth);
  await client.refresh(true);
  assert.equal(client.catalogPageLimit, depth);
  assert.equal(directoryRows().at(-1).name, "Renamed while filters were cleared");
  assert.equal(client.catalogFilterStatus, "done");
});

test("directory scopes intersect draft and color IDs and fall back to the directory on older daemons", async (t) => {
  const cwd = "/archive";
  const [target, otherDir, otherColor] = [1, 2, 3].map(
    (n) => `00000000-0000-4000-8000-00000000000${n}`,
  );
  const rows = [
    row(target, 1, { cwd }),
    row(otherDir, 1, { cwd: `${cwd}/sub` }),
    row(otherColor, 1, { cwd }),
  ];
  const older = Array.from({ length: 30 }, (_, i) =>
    row(`ordinary-${i}`, 100 - i, { cwd }),
  );
  for (const version of ["0.174.0", "0.170.0"]) {
    const requests = [];
    const { client } = await fixture(t, (p, q) => {
      if (q.method === "initialize")
        p.respond(q, { userAgent: `codex/${version}` });
      else if (q.method === "web/preferences/get")
        p.respond(q, {
          palette: "github",
          colorScheme: "system",
          sessionColors: {
            [target]: "blue",
            [otherDir]: "blue",
            [otherColor]: "amber",
          },
        });
      else if (q.method === "thread/list") {
        let data =
          q.params.cwd && !q.params.sourceKinds.length
            ? [...older, ...rows].filter((r) => r.cwd === q.params.cwd)
            : [];
        if (q.params.cwd) requests.push(q.params);
        if (q.params.includedThreadIds)
          data = data.filter((r) => q.params.includedThreadIds.includes(r.id));
        const start = Number(q.params.cursor ?? 0),
          end = start + q.params.limit;
        p.respond(
          q,
          page(data.slice(start, end), end < data.length ? String(end) : null),
        );
      } else return;
      return true;
    });
    await until(
      () => client.state.preferences && client.state.catalogStatus === "ready",
    );
    if (version === "0.170.0") {
      client.setCatalogFilter("", null, cwd);
      await client.refresh(true);
      assert.equal(client.catalogFilterStatus, "more");
      await client.loadMoreCatalogThreads();
      assert.equal(client.catalogFilterStatus, "done");
      requests.length = 0;
    }
    client.setCatalogFilter("blue", [target, otherDir, otherColor], cwd);
    await client.refresh(true);
    assert.equal(client.catalogFilterStatus, "done");
    assert(requests.length);
    if (version === "0.174.0") {
      assert(
        requests.every(
          (q) =>
            q.includedThreadIds?.length &&
            !q.includedThreadIds.includes(otherColor),
        ),
      );
      assert.deepEqual(
        client.state.threads.map((r) => r.id),
        [target],
      );
    } else {
      assert(requests.every((q) => !q.includedThreadIds));
      assert(client.state.threads.some((r) => r.id === target));
      assert(!requests.some((q) => q.cursor));
    }
    assert(!client.state.threads.some((r) => r.id === otherDir));
  }
});

test("a host with only the ID index can still find older drafts in an exact directory", async (t) => {
  const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  for (const rejectDirectory of [false, true]) {
    const calls = [];
    const { client } = await fixture(t, (p, q) => {
      if (q.method === "initialize")
        p.respond(q, { userAgent: "codex/0.174.0" });
      else if (q.method === "thread/list") {
        const { includedThreadIds, cwd } = q.params;
        if (!includedThreadIds) {
          assert(!cwd, "Unrelated directory pages were fetched");
          p.respond(q, page());
        } else {
          calls.push(q.params);
          assert(q.params.currentAccountOnly && q.params.useStateDbOnly);
          assert.equal(q.params.archived, false);
          assert.equal(q.params.limit, includedThreadIds.length);
          if (cwd && rejectDirectory)
            p.receive({
              id: q.id,
              error: { code: -32602, message: "Unrecognized cwd" },
            });
          else
            p.respond(
              q,
              page(
                [
                  row(ids[0], 1, { cwd: "/images" }),
                  row(ids[1], 1, { cwd: "/images/private" }),
                ].filter((r) => includedThreadIds.includes(r.id)),
              ),
            );
        }
      } else return;
      return true;
    });
    await until(() => client.state.catalogStatus === "ready");
    client.setCatalogFilter("", ids, "/images");
    await client.refresh(true);
    assert.equal(client.catalogFilterStatus, "done");
    assert.deepEqual(
      client.state.threads.map((r) => r.id),
      [ids[0]],
    );
    assert.equal(calls[0].cwd, "/images");
    assert(calls.slice(1).every((q) => !q.cwd));
    assert.deepEqual(calls[1].includedThreadIds, ids);
  }
});

test("superseded directory results and ignored directory filters cannot inject catalog rows", async (t) => {
  let held,
    owner = 1;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return;
    if (q.params.cwd === "/old" && !q.params.sourceKinds.length) {
      held = () => p.respond(q, page([row("stale", 1, { cwd: "/old" })]));
      return true;
    }
    const data = q.params.sourceKinds.length
      ? []
      : q.params.cwd === "/ignored"
        ? [row("unverified", 1, { cwd: "/somewhere" })]
        : q.params.cwd
          ? [row("match", 1, { cwd: q.params.cwd })]
          : [row(`owned-${owner}`, 2, { cwd: "/visible" })];
    p.respond(q, page(data));
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", null, "/old");
  await until(() => held);
  const old = held;
  held = null;
  client.setCatalogFilter("", null, "/new");
  old();
  await until(() => client.state.threads.some((r) => r.id === "match"));
  assert(!client.state.threads.some((r) => r.id === "stale"));
  client.setCatalogFilter("", null, "/ignored");
  await client.refresh(true);
  assert.equal(client.catalogFilterStatus, null);
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    ["owned-1"],
  );
  client.setCatalogFilter("", null, "/old");
  await until(() => held);
  owner = 2;
  peer.notify("account/updated", { reason: "accountSwitched" });
  held();
  await until(() => client.state.threads.some((r) => r.id === "owned-2"));
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    ["owned-2"],
  );
});

test("fork source lookup revalidates only the recorded parent under the same visit and account", async (t) => {
  const id = (n) => `f1620000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const parent = row(id(1), 1, { source: "cli", cwd: "/same", name: "Report" });
  const child = { ...parent, id: id(2), forkedFromId: parent.id };
  const ids = [];
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      ids.push(q.params);
      held = () => p.respond(q, page([parent]));
    } else if (q.method === "thread/resume")
      p.respond(q, {
        thread: q.params.threadId === parent.id ? parent : child,
        initialTurnsPage: page(),
      });
    else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.equal(client.sessionOrigin("source"), null);
  await client.openThread(child.id);
  assert.equal(client.sessionOrigin("source"), parent.id);
  assert.equal(await client.openSessionOrigin("source", child.id), false);
  const first = client.openSessionOrigin("source", parent.id);
  await until(() => held);
  const stale = held;
  const second = client.openSessionOrigin("source", parent.id);
  await until(() => held !== stale);
  stale();
  held();
  assert.equal(await first, false);
  assert(await second);
  assert.equal(client.state.selectedId, parent.id);
  await client.openThread(child.id);
  assert(
    ids.every(
      (p) =>
        p.currentAccountOnly &&
        p.archived === false &&
        p.limit === 1 &&
        JSON.stringify(p.includedThreadIds) === JSON.stringify([parent.id]),
    ),
  );
  held = null;
  const abandoned = client.openSessionOrigin("source", parent.id);
  await until(() => held);
  const abandonedReply = held;
  await client.openThread(null);
  assert.equal(await abandoned, false);
  abandonedReply();
  assert.equal(client.state.selectedId, null);
  await client.openThread(child.id);
  held = null;
  const removed = client.openSessionOrigin("source", parent.id);
  await until(() => held);
  peer.notify("thread/archived", { threadId: parent.id });
  held();
  await assert.rejects(removed, /unavailable in this account/);
  held = null;
  const switched = client.openSessionOrigin("source", parent.id);
  await until(() => held);
  peer.notify("account/updated", {});
  held();
  assert.equal(await switched, false);
  assert.equal(client.sessionOrigin("source"), null);
  assert.equal(
    peer.messages.filter(
      (q) => q.method === "thread/resume" && q.params.threadId === parent.id,
    ).length,
    1,
  );
});

test("legacy fork source lookup pages the current account without enlarging the visible catalog", async (t) => {
  const parent = row("f1620000-0000-4000-8000-000000000003", 1, {
    name: "Same name",
    source: "cli",
    cwd: "/sample",
  });
  const child = {
    ...parent,
    id: "f1620000-0000-4000-8000-000000000004",
    forkedFromId: parent.id,
  };
  const pages = [];
  let scanning = false,
    cyclic = false;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.170.0" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: q.params.threadId === parent.id ? parent : child,
        initialTurnsPage: page(),
      });
    else if (scanning && q.method === "thread/list") {
      pages.push(q.params);
      p.respond(
        q,
        !q.params.cursor || cyclic ? page([child], "second") : page([parent]),
      );
    } else return;
    return true;
  });
  await client.openThread(child.id);
  await until(() => client.state.catalogStatus === "ready");
  const before = client.state.threads;
  scanning = true;
  assert(await client.openSessionOrigin("source", parent.id));
  assert.equal(client.state.thread.id, parent.id);
  assert.deepEqual(
    pages.map((p) => p.cursor),
    [null, "second"],
  );
  assert(
    pages.every(
      (p) =>
        p.currentAccountOnly && p.archived === false && !p.includedThreadIds,
    ),
  );
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    before.map((r) => r.id),
  );
  await client.openThread(child.id);
  cyclic = true;
  await assert.rejects(
    client.openSessionOrigin("source", parent.id),
    /Could not verify/,
  );
});

test("opening a verified fork source keeps the fork until an eligible resume succeeds", async (t) => {
  const child = "f1620000-0000-4000-8000-000000000005",
    parent = "f1620000-0000-4000-8000-000000000006";
  const snapshot = (id) => ({
    thread: row(id, 1, {
      cwd: "/fixture",
      ...(id === child && { forkedFromId: parent }),
      canAcceptDirectInput: id === child,
    }),
    initialTurnsPage: page([
      turn("saved", [
        user("prompt", id === child ? "Fork content" : "Source content"),
      ]),
    ]),
  });
  let held,
    childAccess = true,
    childResumeFails = false,
    forkedFromId = parent,
    restores = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex/0.174.0", codexHome: "/fixture-home" });
    else if (q.method === "thread/list" && q.params.includedThreadIds)
      p.respond(q, page([row(parent, 1, { cwd: "/fixture", source: "cli" })]));
    else if (q.method === "thread/resume" && q.params.threadId === child) {
      restores++;
      if (childResumeFails) {
        p.receive({ id: q.id, error: { code: -32000, message: "Fork unavailable" } });
        return true;
      }
      const restored = snapshot(child);
      Object.assign(restored.thread, {
        canAcceptDirectInput: childAccess,
        forkedFromId,
      });
      p.respond(q, restored);
    } else if (q.method === "thread/resume" && q.params.threadId === parent)
      held = (error, threadOverrides = {}) =>
        error
          ? p.receive({
              id: q.id,
              error: { code: -32000, message: "Writer unavailable" },
            })
          : p.respond(q, {
              ...snapshot(parent),
              thread: { ...snapshot(parent).thread, ...threadOverrides },
            });
    else return;
    return true;
  });
  await client.openThread(child);
  for (const mode of [
    "removed",
    "archivedPath",
    "unavailable",
    "cancelled",
    "readable",
  ]) {
    held = null;
    let current = true;
    const initial = restores;
    const opening = client.openSessionOrigin("source", parent, () => current);
    await until(() => held);
    assert.equal(client.state.thread.id, child);
    assert.equal(client.state.selectedId, child);
    if (mode === "removed")
      peer.notify("thread/archived", { threadId: parent });
    if (mode === "cancelled") current = false;
    if (mode === "unavailable") childAccess = undefined;
    if (mode === "cancelled") childAccess = false;
    held(
      mode === "unavailable",
      mode === "archivedPath"
        ? { path: "/fixture-home/archived_sessions/snapshot.jsonl" }
        : {},
    );
    if (mode === "readable") {
      assert(await opening);
      assert.equal(client.state.thread.id, parent);
      assert.equal(restores, initial);
      assert.equal(client.state.thread.canAcceptDirectInput, false);
    } else {
      if (mode === "cancelled") assert.equal(await opening, false);
      else await assert.rejects(opening);
      assert.equal(client.state.thread.id, child);
      assert.equal(
        client.state.turns[0].items[0].content[0].text,
        "Fork content",
      );
      assert.equal(restores, initial + 1);
      assert.equal(
        client.state.thread.canAcceptDirectInput,
        childAccess === true,
      );
      assert.equal(client.sessionOrigin("source"), parent);
      assert(
        !peer.messages.some(
          (q) => q.method === "thread/read" && q.params.threadId === parent,
        ),
      );
    }
  }
  await client.openThread(child);
  held = null;
  const changedSource = client.openSessionOrigin("source", parent);
  await until(() => held);
  forkedFromId = null;
  held(true);
  await assert.rejects(changedSource, /Writer unavailable/);
  assert.equal(client.sessionOrigin("source"), null);
  assert.equal(client.state.thread.id, child);

  forkedFromId = parent;
  await client.openThread(child);
  peer.notify("turn/started", { threadId: child, turn: turn("scan", [
    { type: "mcpToolCall", id: "read", server: "reports", tool: "read", status: "inProgress" },
  ], "inProgress") });
  peer.notify("item/mcpToolCall/progress", {
    threadId: child, turnId: "scan", itemId: "read", message: "Reading report",
  });
  assert.equal(client.state.mcpProgress?.get("read")?.message, "Reading report");
  held = null;
  const detached = client.openSessionOrigin("source", parent);
  await until(() => held);
  childResumeFails = true;
  held(true);
  await assert.rejects(detached, /Fork unavailable/);
  assert(!client.state.mcpProgress?.has("read"));
});

const originIds = Array.from(
  { length: 4 },
  (_, n) => `a1660000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
);
const [originRoot, originParent, originChild, originOther] = originIds;
const unloadedAgent =
  "cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it";
const originThread = (id, parent = null, fields = {}) =>
  row(id, 1, {
    source: parent
      ? { subAgent: { thread_spawn: { parent_thread_id: parent, depth: 2 } } }
      : "cli",
    parentThreadId: parent,
    sessionId: originRoot,
    canAcceptDirectInput: true,
    cwd: "/same",
    name: "Same title",
    ...fields,
  });
const originSnapshot = (thread) => ({
  thread,
  initialTurnsPage: page([turn("saved", [user("u", thread.id)])]),
});

test("agent parent provenance accepts only the native immediate relationship of a saved selected child", async (t) => {
  let child;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex/0.174.0", codexHome: "/fixture" });
    else if (q.method === "thread/resume") p.respond(q, originSnapshot(child));
    else return;
    return true;
  });
  const spawn = originThread(originChild, originParent).source;
  for (const [fields, parent, source] of [
    [{}, originParent, null],
    [{ parentThreadId: null }, originParent, null],
    [{ canAcceptDirectInput: false }, originParent, null],
    [
      { source: { subAgent: { thread_spawn: { depth: 2 } } } },
      originParent,
      null,
    ],
    [{ source: null, threadSource: "subagent" }, originParent, null],
    [{ source: "cli" }, null, null],
    [{ source: { custom: "subagent" } }, null, null],
    [{ source: { subAgent: {} } }, null, null],
    [{ parentThreadId: originRoot }, null, null],
    [
      {
        parentThreadId: originParent.toUpperCase(),
        source: { subAgent: { thread_spawn: {} } },
      },
      null,
      null,
    ],
    [
      {
        parentThreadId: originChild,
        source: {
          subAgent: { thread_spawn: { parent_thread_id: originChild } },
        },
      },
      null,
      null,
    ],
    [
      { source: { subAgent: { thread_spawn: { parent_thread_id: 45 } } } },
      null,
      null,
    ],
    [{ forkedFromId: originOther, source: "vscode" }, null, originOther],
    [{ ephemeral: true }, null, null],
    [{ archived: true }, null, null],
    [{ path: "/fixture/archived_sessions/leaf.jsonl" }, null, null],
    [{ threadSource: "tui_side_chat" }, null, null],
    [{ source: spawn, threadSource: "subagent" }, originParent, null],
  ]) {
    child = originThread(originChild, originParent, fields);
    await client.openThread(originChild);
    assert.equal(
      client.sessionOrigin("parent"),
      parent,
      JSON.stringify(fields),
    );
    assert.equal(client.sessionOrigin("source"), source);
    assert.equal(
      await client.openSessionOrigin("unknown", originParent),
      false,
    );
  }
  peer.notify("thread/archived", { threadId: originParent });
  assert.equal(client.sessionOrigin("parent"), null);
  peer.notify("thread/unarchived", { threadId: originParent });
  assert.equal(client.sessionOrigin("parent"), originParent);
  peer.notify("account/updated", {});
  assert.equal(client.sessionOrigin("parent"), null);
});

test("legacy agent children keep read-only parent navigation and scope newly available actions to the same tab visit", async (t) => {
  let direct = false,
    cold = false;
  const parent = originThread(originParent, originRoot);
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.145.0" });
    else if (q.method === "thread/resume" || q.method === "thread/read") {
      const id = q.params.threadId,
        thread =
          id === originChild
            ? originThread(id, originParent, { canAcceptDirectInput: direct })
            : id === originParent
              ? parent
              : originThread(id);
      if (cold && q.method === "thread/resume" && id !== originRoot)
        p.receive({
          id: q.id,
          error: { code: -32600, message: cold === true ? unloadedAgent : `thread ${id} already has an active writer` },
        });
      else p.respond(q, originSnapshot(thread));
    } else return;
    return true;
  });
  await client.openThread(originChild);
  await until(() => client.state.catalogStatus === "ready");
  let mark = peer.messages.length;
  assert(await client.openSessionOrigin("parent", originParent));
  assert.equal(client.state.selectedId, originParent);
  assert(
    !peer.messages
      .slice(mark)
      .some(
        (q) =>
          q.method === "thread/list" ||
          q.method === "web/agentParent/available",
      ),
  );
  direct = true;
  await client.openThread(originOther);
  await client.openThread(originChild);
  assert.equal(client.sessionOrigin("parent"), null);
  await client.openThread(originParent);
  await client.openThread(originChild);
  assert.equal(client.sessionOrigin("parent"), originParent);
  peer.notify("thread/archived", { threadId: originParent });
  assert.equal(client.sessionOrigin("parent"), null);
  cold = true;
  await client.openThread(originChild);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  mark = peer.messages.length;
  assert(await client.openSessionOrigin("parent", originParent));
  assert.equal(client.state.thread.id, originParent);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(client.sessionOrigin("parent"), originRoot);
  assert(
    !peer.messages
      .slice(mark)
      .some(
        (q) =>
          q.method === "thread/list" ||
          q.method === "web/agentParent/available",
      ),
  );
  cold = "busy";
  await client.openThread(originChild);
  mark = peer.messages.length;
  await assert.rejects(client.openSessionOrigin("parent", originParent), /active writer/);
  assert(!peer.messages.slice(mark).some(q => q.method === "thread/read" && q.params.threadId === originParent));
  assert.equal(client.state.selectedId, originChild);
});

test("an origin action from a direct session URL waits for the initial catalog while its visit remains current", async (t) => {
  for (const mode of ["ready", "failed", "leave", "account", "dismiss"])
    await t.test(mode, async (t) => {
      const child = originThread(originChild, originParent),
        parent = originThread(originParent, originRoot);
      let release,
        waiting = true;
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "initialize")
          p.respond(q, { userAgent: "codex/0.174.0" });
        else if (
          q.method === "thread/list" &&
          !q.params.sectionId &&
          !q.params.sourceKinds.length &&
          !q.params.includedThreadIds &&
          waiting
        ) {
          waiting = false;
          release = () =>
            mode === "failed"
              ? p.receive({
                  id: q.id,
                  error: { code: -32000, message: "Catalog unavailable" },
                })
              : p.respond(q, page());
        } else if (q.method === "thread/list" && q.params.includedThreadIds)
          p.respond(q, page([parent]));
        else if (q.method === "thread/resume")
          p.respond(
            q,
            originSnapshot(q.params.threadId === originChild ? child : parent),
          );
        else return;
        return true;
      });
      await client.openThread(originChild);
      await until(() => release);
      assert.equal(client.state.catalogStatus, "loading");
      assert.equal(client.sessionOrigin("parent"), originParent);
      let current = true;
      const open = client.openSessionOrigin(
        "parent",
        originParent,
        () => current,
      );
      await setImmediate();
      assert(
        !peer.messages.some(
          (q) => q.method === "thread/list" && q.params.includedThreadIds,
        ),
      );
      if (mode === "leave") await client.openThread(null);
      if (mode === "account") peer.notify("account/updated", {});
      if (mode === "dismiss") current = false;
      if (mode === "leave" || mode === "account")
        assert.equal(await open, false);
      release();
      if (mode === "failed") await assert.rejects(open, /Could not verify/);
      else assert.equal(await open, mode === "ready");
      assert.equal(
        peer.messages.filter(
          (q) =>
            q.method === "thread/resume" && q.params.threadId === originParent,
        ).length,
        mode === "ready" ? 1 : 0,
      );
    });
});

test("a nested agent finds the immediate parent omitted by ordinary lists without changing the catalog", async (t) => {
  for (const [version, indexed] of [
    ["0.174.0", true],
    ["0.170.0", false],
    ["0.168.0", false],
  ])
    await t.test(version, async (t) => {
      const child = originThread(originChild, originParent),
        intermediate = originThread(originParent, originRoot, {
          canAcceptDirectInput: false,
        });
      let scanning = false;
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "initialize")
          p.respond(q, { userAgent: "codex/" + version });
        else if (q.method === "thread/resume")
          p.respond(
            q,
            originSnapshot(
              q.params.threadId === originChild ? child : intermediate,
            ),
          );
        else if (scanning && q.method === "thread/list") {
          const nested = q.params.ancestorThreadId === originRoot;
          const first = nested && !indexed && q.params.cursor === null;
          p.respond(
            q,
            first ? page([child], "next") : page(nested ? [intermediate] : []),
          );
        } else return;
        return true;
      });
      await client.openThread(originChild);
      await until(() => client.state.catalogStatus === "ready");
      const before = client.state.threads.map((t) => t.id);
      scanning = true;
      const mark = peer.messages.length;
      assert(await client.openSessionOrigin("parent", originParent));
      assert.equal(client.state.thread.id, originParent);
      assert.equal(client.sessionOrigin("parent"), originRoot);
      assert.equal(client.state.thread.canAcceptDirectInput, false);
      assert.deepEqual(
        client.state.threads.map((t) => t.id),
        before,
      );
      const rel = peer.messages
        .slice(mark)
        .filter((q) => q.method === "thread/list" && q.params.ancestorThreadId);
      assert.equal(rel.length, indexed ? 1 : 2);
      assert(
        rel.every(
          (q) =>
            q.params.currentAccountOnly &&
            q.params.archived === false &&
            q.params.ancestorThreadId === originRoot &&
            q.params.sourceKinds.length === 1 &&
            q.params.sourceKinds[0] === "subAgent",
        ),
      );
      assert.deepEqual(
        rel[0].params.includedThreadIds,
        indexed ? [originParent] : undefined,
      );
      assert(
        !peer.messages
          .slice(mark)
          .some(
            (q) =>
              q.method === "thread/resume" && q.params.threadId === originRoot,
          ),
      );
    });
});

test("cold managed parents require a scoped hit before reading history and again before adoption", async (t) => {
  const child = originThread(originChild, originParent, {
      sessionId: originChild,
    }),
    parent = originThread(originParent, originRoot, {
      canAcceptDirectInput: false,
    });
  let replies = [],
    replyMode = "unloaded",
    checks = 0,
    held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.168.0" });
    else if (q.method === "web/agentParent/available") {
      assert.deepEqual(q.params, {
        threadId: originChild,
        parentThreadId: originParent,
      });
      checks++;
      const v = replies.shift();
      if (v === "hold") held = () => p.respond(q, { available: true });
      else p.respond(q, { available: v });
    } else if (
      q.method === "thread/resume" &&
      q.params.threadId === originChild
    )
      p.respond(q, originSnapshot(child));
    else if (q.method === "thread/read" && q.params.threadId === originParent)
      p.respond(q, originSnapshot(parent));
    else if (q.method === "thread/resume" && q.params.threadId === originParent)
      p.receive({
        id: q.id,
        error: {
          code: -32600,
          message: replyMode === "unloaded" ? unloadedAgent : replyMode,
        },
      });
    else return;
    return true;
  });
  await client.openThread(originChild);
  await until(() => client.state.catalogStatus === "ready");
  const history = (q) =>
    q.method === "thread/read" && q.params.threadId === originParent;
  for (const [allow, message, count, read] of [
    [[false], "unloaded", 1, false],
    [[true], "This session is archived.", 1, false],
    [[true, false], "unloaded", 2, false],
    [[true, true, false], "unloaded", 3, true],
    [[true], `thread ${originChild} already has an active writer`, 1, false],
    [[true, false], `thread ${originParent} already has an active writer`, 2, false],
    [[true, true, false], `thread ${originParent} already has an active writer`, 3, true],
  ]) {
    replies = [...allow];
    replyMode = message;
    checks = 0;
    const mark = peer.messages.length;
    await assert.rejects(client.openSessionOrigin("parent", originParent));
    assert.equal(checks, count);
    assert.equal(peer.messages.slice(mark).some(history), read);
    assert.equal(client.state.thread.id, originChild);
  }
  replies = [true, true, "hold"];
  checks = 0;
  const abandoned = client.openSessionOrigin("parent", originParent);
  await until(() => held);
  peer.notify("account/updated", {});
  held();
  assert.equal(await abandoned, false);
  assert.equal(client.state.thread.id, originChild);
  await client.openThread(originChild);
  await until(() => client.state.catalogStatus === "ready");
  replies = [true, true, true];
  assert(await client.openSessionOrigin("parent", originParent));
  assert.equal(client.state.thread.id, originParent);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.match(client.state.error, /Opened read-only/);
});

test("a spawned child can open its busy parent and claim it after release", async (t) => {
  const parent = originThread(originParent), child = originThread(originChild, parent.id);
  let available = false, checks = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      checks++;
      p.respond(q, page([parent]));
    } else if (q.method === "thread/resume" && q.params.threadId === parent.id && !available)
      p.receive({ id: q.id, error: { code: -32600, message: `thread ${parent.id} already has an active writer` } });
    else if (q.method === "thread/resume" || q.method === "thread/read")
      p.respond(q, originSnapshot(q.params.threadId === parent.id ? parent : child));
    else return;
    return true;
  });
  await client.openThread(child.id);
  await until(() => client.state.catalogStatus === "ready");
  assert(await client.openSessionOrigin("parent", parent.id));
  assert.equal(checks, 3);
  assert.equal(client.state.selectedId, parent.id);
  assert.equal(client.waitingForWriter, true);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  available = true;
  peer.notify("web/session/writerReleased", {threadId: parent.id});
  await until(() => !client.waitingForWriter);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert(!peer.messages.some(q => q.method.startsWith("turn/")));
});

test("a read-only child restores its native selection after cancelling a verified parent resume", async (t) => {
  let held,
    reads = 0, conflict = unloadedAgent;
  const child = originThread(originChild, originParent, {
      sessionId: originChild,
    }),
    parent = originThread(originParent, originRoot, {
      canAcceptDirectInput: false,
    });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/resume" && q.params.threadId === originChild) {
      if (conflict) p.receive({ id: q.id, error: { code: -32600, message: conflict } });
      else p.respond(q, originSnapshot(child));
    } else if (q.method === "thread/read" && q.params.threadId === originChild) {
      reads++;
      p.respond(q, originSnapshot(child));
    } else if (q.method === "thread/list" && q.params.includedThreadIds)
      p.respond(q, page([parent]));
    else if (q.method === "thread/resume" && q.params.threadId === originParent)
      held = () => p.respond(q, originSnapshot(parent));
    else return;
    return true;
  });
  await client.openThread(originChild);
  await until(() => client.state.catalogStatus === "ready");
  const before = reads;
  let current = true;
  const open = client.openSessionOrigin("parent", originParent, () => current);
  await until(() => held);
  current = false;
  held();
  assert.equal(await open, false);
  assert.equal(client.state.thread.id, originChild);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  assert.equal(reads, before + 1);
  assert.equal(client.sessionOrigin("parent"), originParent);
  const recent = peer.messages
    .filter((q) => ["thread/resume", "thread/read"].includes(q.method))
    .slice(-2)
    .map((q) => [q.method, q.params.threadId]);
  assert.deepEqual(recent, [
    ["thread/resume", originChild],
    ["thread/read", originChild],
  ]);
  conflict = `thread ${originChild} already has an active writer`;
  await client.openThread(originChild);
  assert(client.waitingForWriter);
  held = null;
  current = true;
  const cancelled = client.openSessionOrigin("parent", originParent, () => current);
  await until(() => held);
  current = false;
  held();
  assert.equal(await cancelled, false);
  assert(client.showingSavedHistory);
  assert(client.waitingForWriter);
  assert.equal(peer.messages.filter(q => q.method === "web/session/watchWriter").length, 2);

  current = true;
  held = null;
  const released = client.openSessionOrigin("parent", originParent, () => current);
  await until(() => held);
  current = false;
  conflict = null;
  held();
  assert.equal(await released, false);
  assert.equal(client.state.selectedId, originChild);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.equal(client.waitingForWriter, false);

  held = null;
  const retry = client.openSessionOrigin("parent", originParent);
  await until(() => held);
  held();
  assert(await retry);
  assert.equal(client.state.selectedId, originParent);
});

test("exact session IDs use scoped metadata from the named and interactive sources", async (t) => {
  const id = "abcdef00-0000-4000-8000-000000000001";
  const cwd = "/studio";
  const readState = { revision: "one", firstUnread: null };
  const saved = row(id, 19, {
    cwd,
    name: "Sketch",
    source: { custom: "ink" },
    section: { id: "pins" },
  });
  let source = saved.source;
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "initialize")
        p.respond(q, { userAgent: "codex/0.174.0" });
      else if (q.method === "thread/list" && q.params.includedThreadIds) {
        const match = source === "exec" || !q.params.sourceKinds.length;
        p.respond(q, {
          ...page(match ? [{ ...saved, source }] : []),
          readStates: { [id]: readState },
        });
      } else return;
      return true;
    },
    { pinnedSectionId: "pins" },
  );
  await until(() => client.state.catalogStatus === "ready");
  const before = peer.messages.length;
  const rows = client.state.threads;
  for (const input of [
    id.slice(0, -1),
    `id:${id}`,
    `#${id}`,
    `${id} ${id}`,
    1,
  ]) {
    assert.equal(exactSessionId(input), null);
    assert.equal((await client.findSessionById(input)).thread, null);
  }
  assert.equal(peer.messages.length, before);
  assert.equal(exactSessionId(`  ${id.toUpperCase()}\t`), id);
  assert.deepEqual(await client.findSessionById(id.toUpperCase(), cwd), {
    status: "done",
    thread: { ...saved, readState, isPinned: true },
  });
  const calls = peer.messages.slice(before);
  assert.equal(calls.length, 2);
  for (const [i, q] of calls.entries()) {
    assert.equal(q.method, "thread/list");
    assert.deepEqual(q.params, {
      includedThreadIds: [id],
      sourceKinds:
        i === 0 ? ["cli", "vscode", "exec", "appServer", "subAgent"] : [],
      cwd,
      archived: false,
      limit: 1,
      modelProviders: [],
      currentAccountOnly: true,
      useStateDbOnly: true,
    });
  }
  source = "exec";
  assert.equal((await client.findSessionById(id)).thread.source, source);
  assert.equal(peer.messages.length, before + 3);
  assert.equal(peer.messages.at(-1).params.cwd, undefined);
  assert.equal(client.state.threads, rows);
  assert.equal(client.catalogSessionById(id), null);
  assert.equal(client.catalogSearch, null);
});

test("a saved ID page preserves per-session results through source fallback and live changes", async (t) => {
  const id = n => `abc70000-0000-4000-a000-${String(n).padStart(12, "0")}`;
  const ids = Array.from({ length: 6 }, (_, i) => id(i));
  const make = (id, extra = {}) => row(id, 1, { cwd: "/sample", source: "cli", ...extra });
  let mode = "valid", release;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.equal(q.params.currentAccountOnly, true);
      assert.equal(q.params.archived, false);
      assert.equal(q.params.limit, q.params.includedThreadIds.length);
      if (mode === "foreign") p.respond(q, page([make(id(19))]));
      else if (q.params.sourceKinds.length) p.respond(q, page([
        make(ids[2], { ephemeral: true }), make(ids[4], { updatedAt: null }),
        make(ids[0]), make(ids[5]),
      ]));
      else release = () => p.respond(q, page([make(ids[1], { source: { custom: "atlas" } })]));
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const before = peer.messages.length;
  const pending = client.findSessionIdPage(ids, () => true);
  await until(() => release);
  peer.notify("thread/name/updated", { threadId: ids[0], threadName: "New title" });
  peer.notify("thread/archived", { threadId: ids[5] });
  release();
  const results = await pending;
  const calls = peer.messages.slice(before).filter(q => q.params?.includedThreadIds);
  assert.deepEqual(calls.map(q => q.params.includedThreadIds), [ids, [ids[1], ids[3]]]);
  assert.equal(results.get(ids[0]).thread.name, "New title");
  assert.equal(results.get(ids[1]).thread.id, ids[1]);
  for (const i of [2, 3, 5]) assert.deepEqual(results.get(ids[i]), { status: "done", thread: null });
  assert.deepEqual(results.get(ids[4]), { status: "retry", thread: null });
  mode = "foreign";
  for (const result of (await client.findSessionIdPage(ids, () => true)).values())
    assert.deepEqual(result, { status: "unsupported", thread: null });
  mode = "valid";
  release = null;
  let current = true;
  const stale = client.findSessionIdPage(ids, () => current);
  await until(() => release);
  current = false;
  release();
  for (const result of (await stale).values()) assert.deepEqual(result, { status: "retry", thread: null });
});

test("ID lookup rejects unscoped, malformed and hidden results without opening them", async (t) => {
  const id = "abcdef00-0000-4000-8000-000000000002";
  const saved = row(id, 7, { cwd: "/canvas", source: "cli" });
  let response;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      if (typeof response === "number")
        p.receive({
          id: q.id,
          error: { code: response, message: "Unavailable" },
        });
      else p.respond(q, response);
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const start = peer.messages.length;
  for (const [result, status] of [
    [
      page([{ ...saved, id: "abcdef00-0000-4000-8000-000000000003" }]),
      "unsupported",
    ],
    [page([saved, saved]), "unsupported"],
    [page([saved], "more"), "unsupported"],
    [page([{ ...saved, cwd: "/canvas/other" }]), "unsupported"],
    [{ data: null, nextCursor: null }, "unsupported"],
    [page([{ ...saved, source: { custom: "wrong cohort" } }]), "retry"],
    [page([{ ...saved, status: null }]), "retry"],
    [page([{ ...saved, updatedAt: null }]), "retry"],
    [-32602, "unsupported"],
    [-32601, "unsupported"],
    [-32000, "retry"],
    [page([{ ...saved, ephemeral: true }]), "done"],
    [page([{ ...saved, archived: true }]), "done"],
    [page([{ ...saved, attachedToThreadId: "side" }]), "done"],
    [page(), "done"],
  ]) {
    response = result;
    const count = peer.messages.length;
    assert.deepEqual(await client.findSessionById(id, saved.cwd), {
      status,
      thread: null,
    });
    assert.equal(
      peer.messages.length - count,
      response?.data?.length === 0 ? 2 : 1,
    );
  }
  response = page([{ ...saved, cwd: "relative" }]);
  assert.deepEqual(await client.findSessionById(id), {
    status: "retry",
    thread: null,
  });
  assert(
    peer.messages
      .slice(start)
      .every(
        (q) =>
          q.method === "thread/list" && q.params.includedThreadIds?.[0] === id,
      ),
  );
  assert.deepEqual(client.state.threads, []);
});

test("an inline exact match carries broadcasts, survives refresh, and leaves with its search", async (t) => {
  const id = "abcdef00-0000-4000-8000-000000000004";
  const saved = row(id, 4, { name: "First", cwd: "/art", source: "exec" });
  const readState = { revision: "two", firstUnread: { type: "threadStart" } };
  let held,
    onPage = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) held = q;
    else if (
      q.method === "thread/list" &&
      onPage &&
      q.params.sourceKinds.includes("exec")
    )
      p.respond(q, page([saved]));
    else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const start = peer.messages.length;
  const open = client.searchCatalogById(`  ${id.toUpperCase()} `);
  await client.searchCatalogById(id.toUpperCase());
  assert.equal(client.catalogSearch.status, "loading");
  peer.notify("thread/name/updated", { threadId: id, threadName: "Second" });
  peer.notify("thread/status/changed", {
    threadId: id,
    status: { type: "active" },
  });
  peer.notify("thread/readState/changed", { threadId: id, readState });
  peer.respond(held, {
    ...page([saved]),
    readStates: { [id]: { revision: "one", firstUnread: null } },
  });
  await open;
  assert.equal(client.catalogSearch.kind, "id");
  assert.equal(client.catalogSearch.query, id.toUpperCase());
  assert.deepEqual([...client.catalogSearch.ids], [id]);
  assert.equal(client.catalogSearch.status, "done");
  assert(
    peer.messages
      .slice(start)
      .every(
        (q) =>
          q.method === "thread/list" && q.params.includedThreadIds?.[0] === id,
      ),
  );
  assert.equal(peer.messages.length - start, 1);
  await client.refresh(true);
  const hit = client.catalogSessionById(id);
  assert.equal(hit.name, "Second");
  assert.equal(hit.status.type, "active");
  assert.deepEqual(hit.readState, readState);
  assert.equal(hit, client.state.threads[0]);
  assert(!peer.messages.some((q) => q.params?.threadId === id));
  client.clearCatalogSearch();
  assert.equal(client.catalogSessionById(id), null);
  assert.deepEqual(client.state.threads, []);

  const second = client.searchCatalogById(id);
  peer.respond(held, page([saved]));
  await second;
  onPage = true;
  await client.refresh(true);
  client.clearCatalogSearch();
  assert.equal(client.catalogSessionById(id).id, id);
  const known = client.searchCatalogById(id);
  peer.notify("thread/archived", { threadId: id });
  await known;
  assert.equal(client.catalogSearch.status, "done");
  assert.equal(client.catalogSearch.ids.size, 0);
  assert.equal(client.catalogSessionById(id), null);
  assert.deepEqual(client.state.threads, []);
});

test("late exact matches cannot outlive their query, directory, session or connection", async (t) => {
  const id = "abcdef00-0000-4000-8000-000000000005";
  const other = "abcdef00-0000-4000-8000-000000000006";
  const saved = row(id, 1, { name: "Drawing", cwd: "/art", source: "cli" });
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      if (q.params.includedThreadIds[0] === other) p.respond(q, page());
      else held = q;
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const stateless = client.findSessionById(id);
  peer.notify("thread/deleted", { threadId: id });
  peer.respond(held, page([saved]));
  assert.deepEqual(await stateless, { status: "done", thread: null });
  for (const change of [
    "term",
    "folder",
    "archive",
    "delete",
    "account",
    "disconnect",
  ]) {
    const original = client.searchCatalogById(id);
    const request = held;
    if (change === "term") await client.searchCatalogById(other);
    else if (change === "folder") client.setCatalogFilter("", null, saved.cwd);
    else if (change === "archive")
      peer.notify("thread/archived", { threadId: id });
    else if (change === "delete")
      peer.notify("thread/deleted", { threadId: id });
    else if (change === "account") peer.notify("account/updated", {});
    else peer.close();
    peer.respond(request, page([saved]));
    await original;
    assert.equal(client.catalogSessionById(id), null, change);
    assert.deepEqual(client.state.threads, [], change);
    if (change === "term") assert.equal(client.catalogSearch.query, other);
    if (change === "archive" || change === "delete") {
      assert.equal(client.catalogSearch.status, "done");
      assert.equal(client.catalogSearch.ids.size, 0);
    }
    client.clearCatalogSearch();
    if (change !== "disconnect") await client.refresh(true);
  }
});

test("copied side links verify the parent and child without opening a session", async (t) => {
  const main = "abcdef00-0000-4000-8000-000000000010",
    side = "abcdef00-0000-4000-8000-000000000011";
  const parent = row(main, 17, { name: "Paint", cwd: "/art", source: "cli" });
  const child = { id: side, attachedToThreadId: main, name: "Palette" };
  let permitted = true,
    result = child,
    held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      assert.deepEqual(q.params.includedThreadIds, [main]);
      assert(q.params.currentAccountOnly);
      assert(q.params.useStateDbOnly);
      assert.equal(q.params.archived, false);
      const keep = permitted && (!q.params.cwd || q.params.cwd === parent.cwd);
      p.respond(q, page(keep ? [parent] : []));
    } else if (q.method === "web/catalog/linkedSide") {
      assert.deepEqual(q.params, { threadId: main, sideThreadId: side });
      if (result === "hold") held = q;
      else p.respond(q, { side: result });
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const start = peer.messages.length,
    ref = { main, side },
    term = `https://example.org/?thread=${main}&side=${side}`;
  for (const invalid of [
    {},
    null,
    { main, side: "bad" },
    { main, side: main },
    { main: "bad", side },
  ])
    assert.deepEqual(await client.findSessionLink(invalid), {
      status: "unsupported",
      thread: null,
      side: null,
    });
  assert.equal(peer.messages.length, start);
  assert.equal((await client.findSessionLink(ref, "/elsewhere")).side, null);
  permitted = false;
  assert.equal((await client.findSessionLink(ref)).thread, null);
  assert(!peer.messages.some((q) => q.method === "web/catalog/linkedSide"));
  permitted = true;
  assert.equal(
    (await client.findSessionLink({ main, side: null })).thread.id,
    main,
  );
  assert(!peer.messages.some((q) => q.method === "web/catalog/linkedSide"));
  const found = await client.searchCatalogLink(term, ref);
  assert.equal(found.thread.id, main);
  assert.deepEqual(found.side, child);
  assert.equal(client.catalogSearch.kind, "link");
  assert.equal(client.catalogSearch.query, term);
  assert.deepEqual([...client.catalogSearch.ids], [main]);
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    [main],
  );
  peer.notify("thread/name/updated", { threadId: side, threadName: "Revised" });
  assert.equal(client.catalogSearch.side.name, "Revised");
  await client.refresh(true);
  assert.equal(client.catalogSearch.side.name, "Revised");
  const seen = peer.messages.length;
  await client.searchCatalogLink(term, ref);
  assert.equal(peer.messages.length, seen);
  result = null;
  assert.deepEqual(await client.searchCatalogLink(term, ref, true), {
    status: "done",
    thread: null,
    side: null,
  });
  assert.deepEqual(client.state.threads, []);
  assert.equal(client.catalogSessionById(main), null);
  result = { ...child, attachedToThreadId: side };
  assert.equal((await client.findSessionLink(ref)).status, "retry");
  for (const invalidation of [
    "archive child",
    "delete parent",
    "clear",
    "account",
    "disconnect",
  ]) {
    client.clearCatalogSearch();
    result = "hold";
    held = null;
    const lookup = client.searchCatalogLink(term, ref);
    await until(() => held);
    if (invalidation === "archive child")
      peer.notify("thread/archived", { threadId: side });
    if (invalidation === "delete parent")
      peer.notify("thread/deleted", { threadId: main });
    if (invalidation === "clear") client.clearCatalogSearch();
    if (invalidation === "account") peer.notify("account/updated", {});
    if (invalidation === "disconnect") peer.close();
    peer.respond(held, { side: child });
    await lookup;
    assert(!client.catalogSearch?.side);
    assert(!client.catalogSearch?.ids.has(main));
    assert.equal(client.catalogSessionById(main), null);
    if (invalidation !== "disconnect") await client.refresh(true);
  }
  assert(
    !peer.messages
      .slice(start)
      .some((q) =>
        [
          "thread/read",
          "thread/resume",
          "web/sideConversation/open",
          "thread/search",
        ].includes(q.method),
      ),
  );
});

test("directory title pages preserve loaded rows and carry live changes without fetching session histories", async (t) => {
  const cwd = "/sketches";
  const make = (i, extra) =>
    row(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, 120 - i, {
      cwd,
      source: "cli",
      name: `Ink ${i}`,
      ...extra,
    });
  const records = [
    ...Array.from({ length: 25 }, (_, i) =>
      make(i, { name: `Study ${i}`, gitInfo: { branch: "Ink" } }),
    ),
    ...Array.from({ length: 31 }, (_, i) =>
      make(25 + i, {
        source: i < 27 ? "cli" : "exec",
      }),
    ),
  ];
  const requests = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return;
    const { sourceKinds, searchTerm, cursor, limit } = q.params;
    requests.push(q.params);
    const data = records.filter(
      (r) =>
        (r.source === "exec") === Boolean(sourceKinds.length) &&
        (!searchTerm || r.name.includes(searchTerm)),
    );
    const start = Number(cursor ?? 0),
      end = start + limit;
    p.respond(
      q,
      page(data.slice(start, end), end < data.length ? String(end) : null),
    );
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", null, cwd);
  await client.refresh(true);
  const before = new Set(client.state.threads.map((r) => r.id));
  assert(!before.has(records[41].id));
  const queryRequests = () => requests.filter((q) => q.searchTerm);
  assert.deepEqual(queryRequests(), []);
  const first = client.searchCatalogTitles(" Ink ");
  await client.searchCatalogTitles("Ink");
  await first;
  assert.equal(client.catalogSearch.query, "Ink");
  assert.equal(client.catalogSearch.status, "more");
  assert.deepEqual(
    [...client.catalogSearch.ids],
    records.slice(25, 50).map((r) => r.id),
  );
  const count = queryRequests().length;
  assert.equal(count, 2);
  assert(
    [...before].every((id) => client.state.threads.some((r) => r.id === id)),
  );
  const marked = records[40];
  const readState = { revision: "new", firstUnread: { type: "threadStart" } };
  peer.notify("thread/readState/changed", { threadId: marked.id, readState });
  peer.notify("thread/status/changed", {
    threadId: marked.id,
    status: { type: "idle" },
  });
  const deleted = records[42];
  peer.notify("thread/archived", { threadId: deleted.id });
  await client.refresh(true);
  assert.equal(queryRequests().length, count);
  await client.searchCatalogTitles("Ink");
  assert.equal(client.catalogSearch.status, "done");
  assert.equal(client.catalogSearch.ids.size, 30);
  assert(!client.catalogSearch.ids.has(deleted.id));
  assert(!client.state.threads.some((r) => r.id === deleted.id));
  assert.deepEqual(
    client.state.threads.find((r) => r.id === marked.id).readState,
    readState,
  );
  assert(
    queryRequests()
      .slice(count)
      .every((q) => q.cursor),
  );
  for (const q of queryRequests()) {
    assert.equal(q.cwd, cwd);
    assert.equal(q.searchTerm, "Ink");
    assert.equal(q.archived, false);
    assert.equal(q.currentAccountOnly, true);
    assert.equal(q.useStateDbOnly, true);
    assert(q.limit > 0 && q.limit <= 25);
  }
  assert(
    !peer.messages.some(
      (q) =>
        q.method === "thread/turns/list" && q.params.threadId === marked.id,
    ),
  );
  await client.loadMoreCatalogThreads();
  client.clearCatalogSearch();
  assert.equal(client.catalogSearch, null);
  assert(
    client.state.threads.some((r) => r.id === marked.id),
    "a search hit is now in the loaded directory page",
  );
  assert(
    !client.state.threads.some((r) => r.id === records.at(-1).id),
    "confirmed by search only",
  );
});

test("directory title search confirms opaque matches and never broadens an unsupported or malformed lookup", async (t) => {
  const cwd = "/work/sample";
  const hidden = row("aaaaaaaa-0000-4000-8000-000000000001", 1, {
    cwd,
    source: { custom: "atlas" },
    name: "Display",
    preview: "Introduction",
  });
  const local = row("aaaaaaaa-0000-4000-8000-000000000002", 2, {
    cwd,
    source: "cli",
    name: "Local",
  });
  let mode = "opaque";
  const requests = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return;
    const { sourceKinds, searchTerm } = q.params;
    if (searchTerm) requests.push(q.params);
    let data = [];
    if (!sourceKinds.length) {
      if (!searchTerm) data = [local];
      else if (mode === "reject") {
        p.receive({
          id: q.id,
          error: { code: -32602, message: "Unsupported" },
        });
        return true;
      } else if (mode === "busy") {
        p.receive({ id: q.id, error: { code: -32000, message: "Busy" } });
        return true;
      } else if (searchTerm === "Original" || mode === "ignored") {
        data = [
          {
            ...hidden,
            ...(mode === "wrong-cwd" && { cwd: cwd + "/child" }),
            ...(mode === "wrong-source" && { source: "exec" }),
            ...(mode === "bad-id" && { id: "bad" }),
          },
        ];
      }
    }
    p.respond(q, page(data));
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", null, cwd);
  await client.refresh(true);
  await client.searchCatalogTitles("Original");
  assert.equal(client.catalogSearch.status, "done");
  assert.deepEqual([...client.catalogSearch.ids], [hidden.id]);
  const control = requests.find((q) => q.searchTerm !== "Original");
  assert.deepEqual(
    [
      control.cwd,
      control.archived,
      control.currentAccountOnly,
      control.useStateDbOnly,
      control.limit,
      control.sourceKinds,
    ],
    [cwd, false, true, true, 1, []],
  );
  client.clearCatalogSearch();
  for (const [scenario, expected] of [
    ["ignored", "unsupported"],
    ["wrong-cwd", "unsupported"],
    ["wrong-source", "unsupported"],
    ["bad-id", "retry"],
    ["reject", "unsupported"],
    ["busy", "retry"],
  ]) {
    mode = scenario;
    await client.searchCatalogTitles("Original");
    assert.equal(client.catalogSearch.status, expected, scenario);
    assert.deepEqual(
      client.state.threads.map((r) => r.id),
      [local.id],
    );
    if (scenario !== "busy") client.clearCatalogSearch();
  }
  mode = "opaque";
  await client.searchCatalogTitles("Original");
  assert.equal(client.catalogSearch.status, "done");
});

test("late directory title replies cannot cross a query, directory, account or socket", async (t) => {
  const cwd = "/design";
  const id = "aaaaaaaa-0000-4000-8000-000000000001";
  const saved = row(id, 1, { cwd, name: "Ink", source: "cli" });
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list" || !q.params.searchTerm) return;
    if (q.params.sourceKinds.length) p.respond(q, page());
    else held = q;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", null, cwd);
  await client.refresh(true);
  for (const change of ["term", "folder", "account", "socket"]) {
    const previous = client.searchCatalogTitles("Ink");
    const request = held;
    if (change === "term") {
      const next = client.searchCatalogTitles("Other");
      peer.respond(held, page());
      await next;
    } else if (change === "folder") client.setCatalogFilter("", null, "/other");
    else if (change === "account") peer.notify("account/updated", {});
    else client.close();
    peer.respond(request, page([saved]));
    await previous;
    assert(!client.state.threads.some((r) => r.id === id), change);
    if (change === "term") {
      assert.equal(client.catalogSearch.query, "Other");
      client.clearCatalogSearch();
    } else assert.equal(client.catalogSearch, null);
    if (change !== "socket") {
      client.setCatalogFilter("", null, cwd);
      await client.refresh(true);
    }
  }
});

test("narrowed title paging restores a renamed hit only when the daemon confirms its new name", async (t) => {
  const cwd = "/design";
  const rows = [1, 2, 3, 4].map((i) =>
    row(`00000000-0000-4000-8000-00000000000${i}`, i, {
      cwd,
      name: `Ink ${i}`,
      source: "cli",
    }),
  );
  const [renamed, late, cached, archived] = rows;
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list" || !q.params.searchTerm) return;
    if (q.params.sourceKinds.length || q.params.searchTerm !== "Ink")
      p.respond(q, page());
    else if (!q.params.cwd) p.respond(q, page(rows, "global"));
    else if (!q.params.cursor) p.respond(q, page([cached], "scoped"));
    else held = q;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  await client.searchCatalogTitles("Ink");
  client.narrowCatalogSearch(cwd, "Ink");
  client.setCatalogFilter("", null, cwd);
  await client.searchCatalogTitles("Ink");
  assert.equal(client.catalogSearch.ids.size, rows.length);
  const next = client.searchCatalogTitles("Ink");
  assert.equal(held.params.cwd, cwd);
  assert.equal(held.params.cursor, "scoped");
  for (const { id } of [renamed, late, cached])
    peer.notify("thread/name/updated", {
      threadId: id,
      threadName: "Notebook",
    });
  peer.notify("thread/archived", { threadId: archived.id });
  assert.equal(client.catalogSearch.ids.size, 0);
  peer.respond(held, page([{ ...renamed, name: "Notebook" }, late, archived]));
  await next;
  assert.equal(client.catalogSearch.status, "done");
  assert.deepEqual([...client.catalogSearch.ids], [renamed.id]);
  assert.equal(
    client.state.threads.find((r) => r.id === renamed.id)?.name,
    "Notebook",
  );
});

test("directory title paging keeps confirmed hits on retry and cannot revive archived or renamed results", async (t) => {
  const cwd = "/design";
  const rows = Array.from({ length: 30 }, (_, i) =>
    row(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, 100 - i, {
      cwd,
      name: `Ink ${i}`,
      source: "cli",
    }),
  );
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list" || !q.params.searchTerm) return;
    if (q.params.sourceKinds.length) p.respond(q, page());
    else held = q;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", null, cwd);
  await client.refresh(true);
  const first = client.searchCatalogTitles("Ink");
  peer.notify("thread/archived", { threadId: rows[0].id });
  peer.notify("thread/name/updated", {
    threadId: rows[1].id,
    threadName: "Notebook",
  });
  peer.notify("thread/status/changed", {
    threadId: rows[2].id,
    status: { type: "active", activeFlags: [] },
  });
  peer.respond(held, page(rows.slice(0, 25), "next"));
  await first;
  assert.equal(client.catalogSearch.ids.size, 23);
  assert(
    !client.state.threads.some((r) => [rows[0].id, rows[1].id].includes(r.id)),
  );
  assert.equal(
    client.state.threads.find((r) => r.id === rows[2].id).status.type,
    "active",
  );
  const more = client.searchCatalogTitles("Ink");
  assert.equal(held.params.cursor, "next");
  peer.respond(held, page(rows.slice(25), "next"));
  await more;
  assert.equal(client.catalogSearch.status, "retry");
  assert.equal(client.catalogSearch.ids.size, 23);
  const retry = client.searchCatalogTitles("Ink");
  assert.equal(held.params.cursor, "next");
  peer.respond(held, page(rows.slice(25)));
  await retry;
  assert.equal(client.catalogSearch.ids.size, 28);
  assert.equal(client.catalogSearch.status, "done");
  peer.notify("thread/name/updated", {
    threadId: rows[3].id,
    threadName: "Graphite",
  });
  assert(!client.catalogSearch.ids.has(rows[3].id));
  await client.refresh(true);
  assert(!client.state.threads.some((r) => r.id === rows[3].id));
});

test("color pages look up only assigned IDs and preserve account and source filters", async (t) => {
  const ids = Array.from(
    { length: 130 },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
  const preferences = {
    palette: "github",
    colorScheme: "dark",
    sessionColors: Object.fromEntries(ids.map((id) => [id, "blue"])),
  };
  const recent = [row("recent")];
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get") p.respond(q, preferences);
    else if (q.method === "thread/list") {
      const {
        includedThreadIds: wanted,
        sourceKinds,
        currentAccountOnly,
        limit,
      } = q.params;
      if (!wanted) p.respond(q, page(sourceKinds.length ? [] : recent));
      else {
        assert(
          currentAccountOnly && q.params.useStateDbOnly && !q.params.archived,
        );
        assert.equal(wanted.length, limit);
        assert(wanted.length <= 100);
        calls.push(wanted);
        // The first ID is foreign/archived, the second uses a custom interactive source.
        const owned = wanted.filter((id) =>
          sourceKinds.length ? !ids.slice(0, 2).includes(id) : id === ids[1],
        );
        p.respond(
          q,
          page(
            owned.map((id) =>
              row(id, 1, {
                status: { type: "notLoaded" },
                ephemeral: id === ids[2],
              }),
            ),
          ),
        );
      }
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.equal(calls.length, 0);
  client.setCatalogFilter("blue");
  await client.refresh(true);
  assert.equal(client.state.threads.length, 24); // 23 saved plus the ordinary catalog row.
  assert(client.hasMoreCatalogThreads);
  assert(!client.state.hasMoreThreads);
  assert.deepEqual(
    calls.map((ids) => ids.length),
    [25, 2],
  );
  const receipt = { revision: "changed", firstUnread: { type: "threadStart" } };
  peer.notify("thread/name/updated", {
    threadId: ids[1],
    threadName: "Live name",
  });
  peer.notify("thread/readState/changed", {
    threadId: ids[1],
    readState: receipt,
  });
  await client.loadMoreCatalogThreads();
  assert.deepEqual(calls.at(-1), ids.slice(25, 50));
  await client.refresh(true);
  assert.equal(calls.length, 3);
  const cached = client.state.threads.find((row) => row.id === ids[1]);
  assert.equal(cached.name, "Live name");
  assert.deepEqual(cached.readState, receipt);
  while (client.hasMoreCatalogThreads) await client.loadMoreCatalogThreads();
  assert.deepEqual(calls.slice(2).flat(), ids.slice(25));
  const beforeRefresh = calls.length;
  await client.refresh();
  assert.deepEqual(
    calls.slice(beforeRefresh).map((ids) => ids.length),
    [100, 2, 30],
  );
  assert.deepEqual(
    new Set(client.state.threads.map((r) => r.id)),
    new Set(["recent", ...ids.filter((id) => id !== ids[0] && id !== ids[2])]),
  );
  client.setCatalogFilter("");
  await client.refresh(true);
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    ["recent"],
  );
});

test("draft lookups intersect local IDs with colors and omit private or unavailable rows", async (t) => {
  const [blue, amber, plain, foreign, child, noDraft] = Array.from(
    { length: 6 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
  const colors = { [blue]: "blue", [amber]: "amber", [noDraft]: "blue" };
  const prefs = {
    palette: "github",
    colorScheme: "dark",
    sessionColors: colors,
  };
  const privateText = "a private draft title";
  const local = [blue, amber, plain, foreign, child, blue, privateText];
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get") p.respond(q, prefs);
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      const {
        includedThreadIds: ids,
        archived,
        currentAccountOnly,
        useStateDbOnly,
      } = q.params;
      assert.equal(archived, false);
      assert(currentAccountOnly && useStateDbOnly);
      calls.push(ids);
      p.respond(
        q,
        page(
          ids
            .filter((id) => id !== foreign)
            .map((id) =>
              row(id, 1, { attachedToThreadId: id === child ? blue : null }),
            ),
        ),
      );
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert.deepEqual(calls, []);
  const rows = () => new Set(client.state.threads.map((r) => r.id));
  client.setCatalogFilter("blue", local);
  await client.refresh(true);
  assert.deepEqual(calls.splice(0), [[blue]]);
  assert.deepEqual(rows(), new Set([blue]));
  client.setCatalogFilter("any", local);
  await client.refresh(true);
  assert.deepEqual(calls.splice(0), [[blue, amber]]);
  assert.deepEqual(rows(), new Set([blue, amber]));
  client.setCatalogFilter("", local);
  await client.refresh(true);
  assert.deepEqual(calls.splice(0), [
    [blue, amber, plain, foreign, child],
    [foreign],
  ]);
  assert.deepEqual(rows(), new Set([blue, amber, plain]));
  const requests = peer.messages.length;
  client.setCatalogFilter("", [...local]);
  assert.equal(peer.messages.length, requests);
  assert(!JSON.stringify(peer.messages).includes(privateText));
  peer.notify("account/updated", { reason: "accountSwitched" });
  await client.refresh(true);
  assert.deepEqual(rows(), new Set());
  assert.deepEqual(calls, []);
});

test("editing older drafts retains verified rows and pages while a previous lookup finishes", async (t) => {
  const ids = Array.from(
    { length: 131 },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
  const original = ids.slice(0, -1),
    added = ids.at(-1);
  const calls = [];
  let holdBase = false,
    releaseBase,
    releaseAdded;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      const wanted = q.params.includedThreadIds;
      calls.push(wanted);
      const reply = () => p.respond(q, page(wanted.map((id) => row(id))));
      if (wanted.includes(added)) releaseAdded = reply;
      else reply();
    } else if (
      holdBase &&
      q.method === "thread/list" &&
      !q.params.sourceKinds.length &&
      !q.params.sectionId
    ) {
      holdBase = false;
      releaseBase = () => p.respond(q, page());
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", original);
  await client.refresh(true);
  while (client.hasMoreCatalogThreads) await client.loadMoreCatalogThreads();
  assert.deepEqual(calls.flat(), original);
  calls.length = 0;
  await client.refresh();
  assert.deepEqual(
    calls.splice(0).map((ids) => ids.length),
    [100, 30],
  );
  holdBase = true;
  const pending = client.refresh(true);
  await until(() => releaseBase);
  client.setCatalogFilter("", ids.slice(1));
  const retained = new Set(original.slice(1));
  const rows = () => new Set(client.state.threads.map((r) => r.id));
  assert.deepEqual(rows(), retained);
  releaseBase();
  await until(() => releaseAdded);
  assert.deepEqual(rows(), retained);
  client.setCatalogFilter("", original.slice(1));
  releaseAdded();
  await pending;
  assert.deepEqual(calls, [[added]]);
  assert.deepEqual(rows(), retained);
  assert.equal(client.hasMoreCatalogThreads, false);
  assert.equal(client.catalogFilterStatus, "done");
});

test("missing and attached draft IDs do not leave an empty page ahead of a saved draft", async (t) => {
  const ids = Array.from(
    { length: 55 },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
  const calls = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      const wanted = q.params.includedThreadIds;
      calls.push(wanted);
      assert(
        wanted.length <= 100 &&
          q.params.currentAccountOnly &&
          q.params.archived === false,
      );
      p.respond(
        q,
        page(
          wanted
            .filter((id) => id === ids[0] || id === ids[25])
            .map((id) =>
              row(id, 1, {
                attachedToThreadId: id === ids[0] ? ids[54] : null,
              }),
            ),
        ),
      );
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("", ids);
  await client.refresh(true);
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    [ids[25]],
  );
  assert(client.hasMoreCatalogThreads);
  const first = calls.length;
  await client.refresh(true);
  assert.equal(calls.length, first);
  await client.loadMoreCatalogThreads();
  assert.equal(client.hasMoreCatalogThreads, false);
  assert.deepEqual(new Set(calls.flat()), new Set(ids));
});

test("legacy catalogs page toward older drafts only when this tab has valid candidates", async (t) => {
  const id = "00000000-0000-4000-8000-000000000041";
  const saved = [
    ...Array.from({ length: 25 }, (_, i) => row(`recent-${i}`, 2)),
    row(id),
  ];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.170.0" });
    else if (q.method === "thread/list")
      p.respond(
        q,
        q.params.sourceKinds.length
          ? page()
          : page(
              saved.slice(0, q.params.limit),
              saved.length > q.params.limit ? "more" : null,
            ),
      );
    else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  assert(client.state.hasMoreThreads);
  client.setCatalogFilter("", ["private local value"]);
  await client.refresh(true);
  assert.equal(client.hasMoreCatalogThreads, false);
  assert.equal(client.catalogFilterStatus, "done");
  const n = peer.messages.length;
  await client.loadMoreCatalogThreads();
  assert.equal(peer.messages.length, n);
  client.setCatalogFilter("", [id]);
  assert(client.hasMoreCatalogThreads);
  await client.loadMoreCatalogThreads();
  assert(client.state.threads.some((row) => row.id === id));
  assert(!peer.messages.some((q) => q.params?.includedThreadIds));
});

test("a truncated color lookup falls back to normal catalog pagination", async (t) => {
  const blue = "00000000-0000-4000-8000-000000000001";
  const recent = Array.from({ length: 25 }, (_, i) => row(`recent-${i}`));
  let lookups = 0;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get")
      p.respond(q, {
        palette: "github",
        colorScheme: "dark",
        sessionColors: { [blue]: "blue" },
      });
    else if (q.method === "thread/list") {
      if (q.params.includedThreadIds) {
        lookups++;
        p.respond(
          q,
          page([row(blue, 1, { name: "Incomplete reply" })], "unfinished"),
        );
      } else if (q.params.sourceKinds.length) p.respond(q, page());
      else {
        const rows = [...recent, row(blue, 0, { name: "From catalog" })];
        p.respond(
          q,
          page(
            rows.slice(0, q.params.limit),
            q.params.limit < rows.length ? "25" : null,
          ),
        );
      }
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("blue");
  await client.refresh(true);
  assert(!client.state.threads.some((row) => row.id === blue));
  assert(client.hasMoreCatalogThreads);
  await client.loadMoreCatalogThreads();
  assert.equal(lookups, 1);
  assert.equal(
    client.state.threads.find((row) => row.id === blue).name,
    "From catalog",
  );
});

test("in-flight color lookups cannot restore rows after the filter or account changes", async (t) => {
  const blue = "00000000-0000-4000-8000-000000000001";
  const rose = "00000000-0000-4000-8000-000000000002";
  const colors = { [blue]: "blue", [rose]: "rose" };
  let held;
  let owner = 1;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get")
      p.respond(q, {
        palette: "github",
        colorScheme: "dark",
        sessionColors: colors,
      });
    else if (q.method === "thread/list") {
      const ids = q.params.includedThreadIds;
      if (ids) {
        assert.equal(owner, 1);
        held = () => p.respond(q, page(ids.map((id) => row(id))));
      } else
        p.respond(
          q,
          page(q.params.sourceKinds.length ? [] : [row(`owner-${owner}`)]),
        );
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("blue");
  await until(() => held);
  const blueReply = held;
  held = null;
  client.setCatalogFilter("rose");
  blueReply();
  await until(() => held);
  assert(!client.state.threads.some((row) => row.id === blue));
  owner = 2;
  peer.notify("account/updated", { reason: "accountSwitched" });
  held();
  await until(() => client.state.threads.some((row) => row.id === "owner-2"));
  assert.deepEqual(
    client.state.threads.map((row) => row.id),
    ["owner-2"],
  );
});

test("incomplete color and loaded ID replies leave account membership checks active", async (t) => {
  const colored = "00000000-0000-4000-8000-000000000001",
    foreign = "00000000-0000-4000-8000-000000000002",
    local = "00000000-0000-4000-8000-000000000003";
  const owned = Array.from({ length: 8 }, (_, i) => `owned-${i}`);
  let loaded = [],
    indexed = 0,
    checks = 0;
  const reads = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get")
      p.respond(q, {
        palette: "github",
        colorScheme: "dark",
        sessionColors: { [colored]: "blue" },
      });
    else if (q.method === "thread/loaded/list") p.respond(q, page(loaded));
    else if (q.method === "thread/list") {
      const ids = q.params.includedThreadIds;
      if (ids?.includes(colored))
        p.respond(q, page([row(colored)], "unfinished"));
      else if (ids) {
        indexed++;
        p.receive({
          id: q.id,
          error: { code: -32602, message: "ID filter unavailable" },
        });
      } else p.respond(q, page());
    } else if (q.method === "web/catalog/loadedMembership") {
      checks++;
      assert(q.params.threadIds.includes(foreign));
      p.respond(q, { excludedThreadIds: [foreign] });
    } else if (q.method === "thread/read") {
      reads.push(q.params.threadId);
      p.respond(q, { thread: row(q.params.threadId) });
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("blue");
  await client.refresh(true);
  loaded = [foreign, local];
  client.setCatalogFilter("");
  await client.refresh(true);
  assert.deepEqual(reads, [local]);
  assert.deepEqual(
    client.state.threads.map((r) => r.id),
    [local],
  );
  loaded.push(...owned);
  await client.refresh(true);
  assert.equal(indexed, 1);
  await client.refresh(true);
  assert.equal(indexed, 1);
  assert.equal(checks, 3);
  assert(!reads.includes(foreign));
  assert.deepEqual(
    new Set(client.state.threads.map((r) => r.id)),
    new Set([local, ...owned]),
  );
});

test("a session restored during a color lookup is checked again on the next poll", async (t) => {
  const id = "00000000-0000-4000-8000-000000000001";
  let release,
    restored = false,
    checks = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get")
      p.respond(q, {
        palette: "github",
        colorScheme: "dark",
        sessionColors: { [id]: "blue" },
      });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      checks++;
      if (restored) p.respond(q, page([row(id)]));
      else if (q.params.sourceKinds.length) p.respond(q, page());
      else release = () => p.respond(q, page());
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("blue");
  const original = client.refresh(true);
  await until(() => release);
  restored = true;
  peer.notify("thread/unarchived", { threadId: id });
  release();
  await original;
  await client.refresh(true);
  assert.deepEqual(
    client.state.threads.map((row) => row.id),
    [id],
  );
  assert.equal(checks, 3);
});

test("a temporary color lookup error retains verified rows and retries once per refresh", async (t) => {
  const id = "00000000-0000-4000-8000-000000000001";
  let checks = 0,
    name = "Saved",
    failed = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "codex/0.174.0" });
    else if (q.method === "web/preferences/get")
      p.respond(q, {
        palette: "github",
        colorScheme: "dark",
        sessionColors: { [id]: "amber" },
      });
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      checks++;
      if (failed)
        p.receive({
          id: q.id,
          error: { code: -32000, message: "Temporary storage error" },
        });
      else p.respond(q, page([row(id, 1, { name })]));
    } else return;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  client.setCatalogFilter("amber");
  await client.refresh(true);
  assert.equal(client.state.threads[0].name, "Saved");
  peer.notify("thread/name/updated", { threadId: id, threadName: "Renamed" });
  failed = true;
  await client.refresh();
  assert.equal(client.state.threads[0]?.name, "Renamed");
  await setImmediate();
  assert.equal(checks, 2);
  failed = false;
  name = "Current";
  await client.refresh(true);
  assert.equal(checks, 3);
  assert.equal(client.state.threads[0].name, "Current");
  failed = true;
  await client.refresh();
  failed = false;
  name = "Refreshed";
  await client.refresh();
  assert.equal(checks, 5);
  assert.equal(client.state.threads[0].name, "Refreshed");
});

test("loaded metadata retries incomplete snapshots without dropping read receipts", async (t) => {
  const rows = Array.from({ length: 10 }, (_, index) => row(`live-${index}`));
  const receipt = { revision: "saved", firstUnread: { type: "threadStart" } };
  let attempts = 0,
    reads = 0;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/loaded/list")
      p.respond(q, page(rows.map((r) => r.id)));
    else if (q.method === "thread/list" && q.params.includedThreadIds) {
      attempts++;
      if (attempts === 1)
        p.receive({
          id: q.id,
          error: { code: -32603, message: "Temporary read error" },
        });
      else if (attempts === 2) p.respond(q, page(rows));
      else
        p.respond(q, { ...page(rows), readStates: { [rows[0].id]: receipt } });
    } else if (q.method === "thread/read") {
      reads++;
      p.respond(q, {
        thread: row(q.params.threadId),
        readState: q.params.threadId === rows[0].id ? receipt : undefined,
      });
    } else return;
    return true;
  });
  const saved = () =>
    client.state.threads.find((r) => r.id === rows[0].id)?.readState;
  await until(() => client.state.threads.length === rows.length);
  assert.deepEqual(saved(), receipt);
  await client.refresh(true);
  assert.deepEqual(saved(), receipt);
  await client.refresh(true);
  assert.deepEqual(saved(), receipt);
  assert.equal(attempts, 3);
  assert.equal(reads, 2 * rows.length);
});

test("polling expanded history reuses stable older pages and reconciles an archived row", async (t) => {
  const rows = Array.from({ length: 152 }, (_, index) =>
    row(`row-${index}`, 152 - index),
  );
  let olderReads = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/list") return;
    if (q.params.sourceKinds.length) {
      p.respond(q, page());
      return true;
    }
    const start = Number(q.params.cursor ?? 0);
    if (start) olderReads++;
    const batch = rows.slice(start, start + q.params.limit),
      end = start + batch.length;
    p.respond(q, page(batch, end < rows.length ? String(end) : null));
    return true;
  });
  await until(() => client.state.threads.length === 25);
  for (let n = 0; n < 4; n++) await client.loadMoreThreads();
  assert.equal(client.state.threads.length, 125);
  const initial = olderReads;
  await client.refresh(true);
  assert.equal(olderReads, initial);
  const [archived] = rows.splice(110, 1);
  peer.notify("thread/archived", { threadId: archived.id });
  await client.refresh(true);
  assert.equal(olderReads, initial + 1);
  assert.ok(!client.state.threads.some((row) => row.id === archived.id));
});

test("latest exchange follows descending items past the summary and refreshes after a TUI steer in the same second", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const thread = row("one", 100);
  let revision = 1;
  const reads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list")
      p.respond(q, page(q.params.sourceKinds.length ? [] : [thread]));
    else if (q.method === "thread/turns/list") {
      // The daemon summary retains the initial prompt after additional user messages steer the same turn.
      p.respond(
        q,
        page([
          turn(
            "same-turn",
            q.params.itemsView === "summary"
              ? [user("initial", "Browser handoff"), assistant("reply", "Done")]
              : [],
          ),
        ]),
      );
    } else if (q.method === "thread/items/list") {
      reads.push(q.params);
      assert.equal(q.params.turnId, "same-turn");
      assert.equal(q.params.sortDirection, "desc");
      assert.deepEqual(q.params.deferOutput, {
        commandExecution: true,
        mcpToolCall: true,
      });
      if (q.params.cursor === "unused")
        assert.fail("Scanned past both latest messages");
      if (!q.params.cursor)
        p.respond(
          q,
          page(
            [
              { item: assistant(`reply${revision}`, `Reply ${revision}`) },
              { item: { type: "commandExecution", id: "tool" } },
            ],
            "older",
          ),
        );
      else
        p.respond(
          q,
          page(
            [
              {
                item: user(`steer${revision}`, `Terminal handoff ${revision}`),
              },
              { item: user("initial", "Browser handoff") },
            ],
            "unused",
          ),
        );
    } else return;
    return true;
  });
  await until(
    () => client.state.threads[0]?.latestPrompt === "Terminal handoff 1",
  );
  assert.equal(client.state.selectedId, null);
  assert.equal(reads.length, 2);
  revision = 2;
  peer.notify("turn/completed", { threadId: "one", turn: turn("same-turn") });
  await client.refresh();
  await until(
    () => client.state.threads[0]?.latestPrompt === "Terminal handoff 2",
  );
  assert.equal(client.state.threads[0].lastMessage, "Reply 2");
  revision = 3;
  t.mock.timers.tick(12000);
  await client.refresh();
  await until(
    () => client.state.threads[0]?.latestPrompt === "Terminal handoff 3",
  );
});

const ask = (id, titles) => ({
  ...assistant(id, titles.join("\n")),
  delivery: "async",
  questions: titles.map((title) => ({ title })),
});
const respondTo = (id, source, index, question = "Choose?") =>
  user(
    id,
    `<send_user_message_question_reply>\n${JSON.stringify([
      {
        questionItemId: JSON.stringify([
          "request_user_input_async",
          source,
          index,
        ]),
        question,
        answer: "Choice",
      },
    ])}\n</send_user_message_question_reply>`,
  );

function catalogHistory(threads, histories, intercept) {
  const descending = (values, { cursor, limit }) => {
    const offset = Number(cursor ?? 0);
    const end = offset + limit;
    return page(
      values.toReversed().slice(offset, end),
      end < values.length ? String(end) : null,
    );
  };
  return (peer, q) => {
    if (intercept?.(peer, q)) return true;
    const p = q.params;
    if (q.method === "thread/list")
      peer.respond(q, page(p.sourceKinds.length ? [] : threads));
    else if (q.method === "thread/turns/list") {
      const data = descending(histories.get(p.threadId), p);
      if (p.itemsView === "notLoaded")
        data.data = data.data.map((t) => ({ ...t, items: [] }));
      peer.respond(q, data);
    } else if (q.method === "thread/items/list") {
      const turn = histories.get(p.threadId).find((x) => x.id === p.turnId);
      const data = descending(turn.items, p);
      peer.respond(q, {
        ...data,
        data: data.data.map((item) => ({ item, turnId: turn.id })),
      });
    } else return;
    return true;
  };
}

test("a saved root preview only patches its snippet when catalog membership and status stay the same", async t => {
  const parent = row("00000000-0000-4000-8000-000000000001", 3);
  const failed = row("00000000-0000-4000-8000-000000000002", 2);
  const child = row("00000000-0000-4000-8000-000000000003", 1, {
    parentThreadId: parent.id, source: { subAgent: { thread_spawn: { parent_thread_id: parent.id } } },
  });
  const entries = [parent, failed, child];
  const histories = new Map(entries.map(rec => [rec.id, [
    turn(rec.id, [user("question", "Review"), assistant("reply", "Ready")], rec === failed ? "failed" : "completed"),
  ]]));
  const patches = [];
  const { client } = await fixture(t, catalogHistory(entries, histories), {
    onCatalogSnippetChange: (id, before, after) => patches.push([id, before, after]),
  });
  await until(() => client.state.threads.filter(r => r.lastMessage === "Ready").length === 3);
  assert.deepEqual(patches.map(([id]) => id), [parent.id]);
  const [, before, after] = patches[0];
  assert.notEqual(before, after);
  assert.equal(after.find(r => r.id === parent.id).latestPrompt, "Review");
  assert.equal(client.state.threads.find(r => r.id === failed.id).latestTurn.status, "failed");
});

test("catalog refresh keeps an observed operation until its item or turn finishes", async (t) => {
  const rec = row("live-report", 1, { status: { type: "active", activeFlags: [] } });
  const live = { ...turn("review", [user("prompt", "Review the report")], "inProgress"), startedAt: 100 };
  const history = [live], index = new Map([[rec.id, history]]);
  let pages = 0;
  const operations = [];
  const { client, peer } = await fixture(t, catalogHistory([rec], index, (_, request) => {
    if (request.method === "thread/items/list") pages++;
  }), { onCatalogSnippetChange: (...change) => operations.push(change) });
  const current = () => client.state.threads[0];
  const op = () => current()?.currentOperation;
  const first = { id: "one", type: "dynamicToolCall", tool: "check", status: "inProgress", startedAtMs: 100100 };
  const next = { ...first, id: "two", tool: "compare", startedAtMs: 100200 };
  const notify = (method, item, turnId = live.id) =>
    peer.notify("item/" + method, { threadId: rec.id, turnId, item });
  async function refresh() {
    const count = pages;
    rec.updatedAt++;
    await client.refresh();
    await until(() => pages > count && current()?.latestTurn?.id === history.at(-1).id);
    await setImmediate();
  }
  await until(() => current()?.latestTurn?.id === live.id);
  const before = client.state.threads;
  notify("started", first);
  assert.equal(op().label, "Running check");
  assert.equal(operations.length, 1);
  assert.equal(operations[0][0], rec.id);
  assert.equal(operations[0][1], before);
  assert.equal(operations[0][2], client.state.threads);
  await refresh();
  assert.equal(operations.length, 1);
  assert.equal(op()?.id, first.id);
  notify("started", next);
  await refresh();
  assert.equal(op()?.id, next.id);
  notify("completed", { ...next, status: "completed" });
  assert.equal(op()?.id, first.id);
  notify("started", next);
  assert.equal(op()?.id, first.id);
  const third = { ...next, id: "three", startedAtMs: 100300 };
  notify("started", third);
  notify("completed", { ...first, status: "completed" });
  assert.equal(op()?.id, third.id);
  live.items.push({ ...third, status: "completed", completedAtMs: 101000 });
  await refresh();
  assert.equal(op(), null);
  notify("started", { ...next, id: "later" });
  await refresh();
  assert.equal(op()?.id, "later");
  history.push({ ...turn("new-turn", [user("new", "Next report")], "inProgress"), startedAt: 105 });
  await refresh();
  assert.equal(op(), null);
  notify("started", first);
  assert.equal(op(), null);
  notify("started", next, "new-turn");
  const changes = operations.length;
  peer.notify("turn/completed", { threadId: rec.id, turn: { ...history.at(-1), status: "interrupted" } });
  assert.equal(operations.length, changes);
  assert.equal(op(), null);
  assert(!peer.messages.some(request => ["thread/resume", "turn/start", "turn/steer"].includes(request.method)));
});

async function outcomeHistory(t, flavor = "paginated") {
  const turns = Array.from({ length: 88 }, (_, i) =>
    turn("step-" + i, [user("prompt-" + i, "Survey plot " + i)], [47, 45, 42, 41, 1].includes(i) ? "failed" : "completed")).reverse();
  const id = "00000000-0000-4000-8000-000000001982";
  const reads = [], hooks = {};
  const { client, peer } = await fixture(t, (peer, request) => {
    const v = request.params;
    if (request.method === "thread/resume") {
      peer.respond(request, { thread: row(v.threadId, 1, { historyMode: flavor }), initialTurnsPage: page(turns.slice(0, 8), "8") });
      return true;
    }
    if (request.method !== "thread/turns/list") return false;
    const start = Number(v.cursor ?? 0), selected = turns.slice(start, start + v.limit);
    reads.push({ ...v, ids: selected.map(row => row.id) });
    const result = page(selected.map(row => ({ ...row, itemsView: v.itemsView,
      items: v.itemsView === "notLoaded" ? [] : row.items,
    })), start + selected.length < turns.length ? String(start + selected.length) : null);
    if (v.itemsView === "notLoaded") result.itemsRevision = hooks.revision ?? "r1";
    if (!hooks.reply?.(peer, request, result)) peer.respond(request, result);
    return true;
  });
  await client.openThread(id);
  await client.initialHistory;
  reads.length = 0;
  const source = (signal = new AbortController().signal) => client.outlineOutcomeSource(id, "failed", signal);
  return { client, peer, hooks, reads, source };
}

test("outline pages read only matching earlier bodies and preserve the ordinary history cursor", async t => {
  const { client, reads, hooks, source } = await outcomeHistory(t);
  const view = source(), loaded = client.state.turns;
  assert.deepEqual(await view.next(), { data: [], more: true });
  const found = await view.next();
  assert.deepEqual(found.data.map(row => row.id), ["step-47", "step-45", "step-42", "step-41"]);
  assert(found.more && found.data.every(row => row.itemsView === "notLoaded" && row.items.length === 0));
  assert(!reads.some(row => row.itemsView === "full"));
  assert.equal(await view.open(found.data[2]), true);
  assert.deepEqual(reads.filter(row => row.itemsView === "full").map(row => row.ids), [["step-42"]]);
  assert.equal(client.state.historyTurn.items[0].id, "prompt-42");
  assert.equal(client.state.turns, loaded);
  assert.equal(client.state.hasOlderTurns, true);

  const text = source();
  assert.deepEqual(await text.next({ withItems: true }), { data: [], more: true });
  hooks.reply = (peer, request) => {
    if (request.params.itemsView !== "full") return false;
    peer.receive({ id: request.id, error: { code: -32603, message: "Could not read history." } });
    return true;
  };
  await assert.rejects(text.next({ withItems: true }), /Could not read history/);
  delete hooks.reply;
  reads.length = 0;
  const full = await text.next({ withItems: true });
  assert.deepEqual(full.data.map(row => row.items[0].id), ["prompt-47", "prompt-45", "prompt-42", "prompt-41"]);
  assert.deepEqual(reads.filter(row => row.itemsView === "full").map(row => row.ids),
    [["step-47"], ["step-45"], ["step-42", "step-41"]]);
  reads.length = 0;
  assert.equal(await text.open(full.data[0]), true);
  assert.equal(client.state.historyTurn.id, "step-47");
  assert.equal(reads.some(row => row.itemsView === "full"), false);
  const last = await text.next();
  assert.equal(last.more, false);
  assert.deepEqual(last.data.map(row => row.id), ["step-1"]);
  await assert.rejects(text.open(found.data[0]), /Choose a turn from this outline/);
  hooks.revision = "r2";
  await assert.rejects(text.open(last.data[0]), error => error.historyChanged === true);
  await assert.rejects(text.open(full.data[0]), error => error.historyChanged === true);
  assert.equal(client.state.historyTurn.id, "step-47");
});

test("the outcome scan rejects overlapping pages and ignores superseded selections", async t => {
  const { client, hooks, source } = await outcomeHistory(t);
  const view = source();
  await view.next();
  const { data } = await view.next();
  let release, current = true;
  hooks.reply = (peer, request, result) => {
    if (request.params.itemsView !== "full") return false;
    release = () => peer.respond(request, result);
    return true;
  };
  const opening = view.open(data[0], () => current);
  await until(() => release);
  current = false;
  release();
  assert.equal(await opening, false);
  assert.equal(client.state.historyTurn, null);
  hooks.reply = (peer, request, result) => {
    result.data[0].id = data[0].id;
    return false;
  };
  await assert.rejects(view.next(), error => error.historyChanged === true);
  delete hooks.reply;
  await client.openThread("00000000-0000-4000-8000-000000001983");
  await assert.rejects(view.open(data[0]), error => error.historyChanged === true);
  assert.equal(client.state.historyTurn, null);
});

test("outcome lookup can fall back to ordinary loading and cancels on dismissal", async t => {
  const { client, peer, hooks, source } = await outcomeHistory(t);
  hooks.reply = (peer, request, result) => {
    result.data[0].itemsView = "full";
    return false;
  };
  assert.equal(await source().next(), null);
  hooks.reply = (peer, request) => {
    peer.receive({ id: request.id, error: { code: -32601, message: "Unsupported browser request" } });
    return true;
  };
  assert.equal(await source().next(), null);
  let release;
  hooks.reply = (peer, request, result) => {
    release = () => peer.respond(request, result);
    return true;
  };
  const controller = new AbortController(), pending = source(controller.signal).next();
  await until(() => release);
  controller.abort();
  await assert.rejects(pending);
  release();
  assert.equal(client.state.historyTurn, null);
  peer.close();
  assert.equal(source(), null);
  const legacy = await outcomeHistory(t, "legacy");
  assert.equal(legacy.source(), null);
});

test("blocked recovery reads headers through the first consecutive failure and only opens that full turn", async (t) => {
  const id = "00000000-0000-4000-8000-000000001970";
  const blocked = { message: JSON.stringify({ error: { code: "conversation_blocked", message: "this conversation cannot be continued" } }) };
  const turns = Array.from({ length: 42 }, (_, i) => ({
    ...turn("t" + i, [user("u" + i, "Review " + i)], i === 1 || i >= 3 ? "failed" : "completed"),
    error: i === 1 || i >= 3 ? blocked : null,
  }));
  const reads = [];
  const { client, peer } = await fixture(t, (p, req) => {
    if (req.method === "thread/resume") {
      p.respond(req, { thread: row(id), initialTurnsPage: page(turns.slice(-2).reverse(), "2") });
      return true;
    }
    if (req.method !== "thread/turns/list") return false;
    const v = req.params, start = Number(v.cursor ?? 0), selected = turns.toReversed().slice(start, start + v.limit);
    reads.push({ ...v, result: selected.map(r => r.id) });
    p.respond(req, { ...page(v.itemsView === "notLoaded" ? selected.map(r => ({ ...r, items: [] })) : selected,
      start + selected.length < turns.length ? String(start + selected.length) : null), itemsRevision: "same" });
    return true;
  });
  await client.openThread(id);
  const source = client.recoveryHistorySource(id);
  const result = await source.firstBlocked(turns.at(-1).id, new AbortController().signal);
  assert.equal(result.count, 39);
  assert.equal(result.turn.id, "t3");
  assert.deepEqual(result.turn.items[0].content, turns[3].items[0].content);
  assert.deepEqual(reads.filter(r => r.itemsView === "full").map(r => r.result), [["t3"]]);
  source.open(result.turn);
  assert.equal(client.state.historyTurn.id, "t3");
  const older = await source.firstBlocked("t5", new AbortController().signal);
  assert.deepEqual([older.count, older.turn.id], [3, "t3"]);
  const isolated = await source.firstBlocked("t1", new AbortController().signal);
  assert.deepEqual([isolated.count, isolated.turn.id], [1, "t1"]);
  await assert.rejects(source.firstBlocked("t2", new AbortController().signal), /blocked turn is no longer/);
  assert(!peer.messages.some(r => ["thread/fork", "thread/rollback", "web/thread/revert", "turn/start"].includes(r.method)));
});

test("blocked recovery cancels a pending header read and refuses a changed history", async (t) => {
  for (const mode of ["cancel", "changed revision", "overlapping page"]) {
    await t.test(mode, async (t) => {
      const id = "00000000-0000-4000-8000-000000001971";
      const failed = { ...turn("latest", [], "failed"), error: { message: JSON.stringify({ error: { code: "conversation_blocked", message: "this conversation cannot be continued" } }) } };
      let release;
      const { client, peer } = await fixture(t, (p, req) => {
        if (req.method === "thread/resume") {
          p.respond(req, { thread: row(id), initialTurnsPage: page([failed]) });
          return true;
        }
        if (req.method !== "thread/turns/list") return false;
        if (!req.params.cursor) {
          const reply = () => p.respond(req, { ...page([failed], "older"), itemsRevision: "original" });
          if (mode === "cancel") release = reply;
          else reply();
        } else {
          const older = mode === "overlapping page" ? failed : { ...failed, id: "previous" };
          p.respond(req, { ...page([older]), itemsRevision: mode === "changed revision" ? "replacement" : "original" });
        }
        return true;
      });
      await client.openThread(id);
      const controller = new AbortController();
      const lookup = client.recoveryHistorySource(id).firstBlocked(failed.id, controller.signal);
      if (mode === "cancel") {
        await until(() => release);
        controller.abort();
        await assert.rejects(lookup);
        release();
      } else await assert.rejects(lookup, /history changed/i);
      assert(!client.state.historyTurn);
      assert(!peer.messages.some(r => r.method === "thread/turns/list" && r.params.itemsView === "full"));
    });
  }
});

test("compact catalog activity labels preserve graphemes at the length limit", () => {
  const format = (tool) => catalogOperationLabel({ type: "dynamicToolCall", tool });
  assert.equal(format("a".repeat(80)), "Running " + "a".repeat(80));
  for (const [cluster, kept] of [["🧵", 1], ["e\u0301", 1], ["🇩🇪", 2], ["👩🏽‍💻", 3]]) {
    const part = "a".repeat(87 - "Running ".length - kept);
    assert.equal(format(part + cluster + "z".repeat(90)), "Running " + part + "…");
    const fit = "a".repeat(87 - "Running ".length - cluster.length);
    assert.equal(format(fit + cluster + "zz"), "Running " + fit + cluster + "…");
  }
  const path = "p".repeat(86 - "Reading ".length) + "🧵/notes";
  const read = catalogOperationLabel({ type: "commandExecution", command: "cat notes",
    commandActions: [{ type: "read", name: path, path }] });
  assert.equal(read, "Reading " + "p".repeat(86 - "Reading ".length) + "…");
});

test("compact catalog activity stays on safe boundaries without a grapheme segmenter", () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, "Segmenter");
  const tool = "a".repeat(78) + "👩🏽‍💻" + "z".repeat(30);
  const text = "Running " + tool;
  const cuts = new Set(Array.from(new Intl.Segmenter().segment(text), entry => entry.index));
  try {
    Object.defineProperty(Intl, "Segmenter", { ...descriptor, value: undefined });
    const label = catalogOperationLabel({ type: "dynamicToolCall", tool });
    assert(label.endsWith("…") && label.length > 70 && label.length <= 88);
    assert(text.startsWith(label.slice(0, -1)) && cuts.has(label.length - 1));
  } finally {
    Object.defineProperty(Intl, "Segmenter", descriptor);
  }
});

test("catalog pre-tool checks distinguish the subscribed session from its last observed check", async (t) => {
  const owner = "00000000-0000-4000-8000-000000073202";
  const rec = row(owner, 20, { status: { type: "active", activeFlags: [] } });
  const active = { ...turn("work", [user("prompt", "Read the report")], "inProgress"), startedAt: 20 };
  const { client, peer } = await fixture(t, catalogHistory([rec], new Map([[owner, [active]]]), (peer, request) => {
    if (request.method !== "thread/resume") return false;
    peer.respond(request, { thread: rec, initialTurnsPage: page([active]) });
    return true;
  }));
  await until(() => client.state.threads[0]?.latestTurn?.id === active.id);
  await client.openThread(owner);
  peer.notify("turn/started", { threadId: owner, turn: active });
  const hook = (method, id, status, label, turnId = active.id) => peer.notify(method, {
    threadId: owner, turnId, run: { id, status, statusMessage: label, eventName: "preToolUse", entries: [{ kind: "context", text: "Only in the transcript." }] },
  });
  const check = () => client.catalogPreToolCheck(owner, active.id);
  hook("hook/started", "one", "running", "Checking   the local report");
  assert.equal(check()?.label, "Pre-tool check · Checking the local report");
  assert.equal(check()?.lastObserved, false);
  hook("hook/started", "two", "running", "x".repeat(500));
  assert(check().label.length <= 88);
  hook("hook/completed", "two", "completed", "");
  hook("hook/started", "two", "running", "Late duplicate");
  assert.equal(check().label, "Pre-tool check · Checking the local report");
  await client.openThread(null);
  assert.equal(check()?.label, "Last observed check · Checking the local report");
  assert.equal(check()?.lastObserved, true);
  assert.equal(client.catalogPreToolCheck("other-session", active.id), null);
  assert.equal(client.catalogPreToolCheck(owner, "other-turn"), null);
  assert.deepEqual(Object.keys(check()).sort(), ["id", "label", "lastObserved"]);
  rec.updatedAt++;
  await client.refresh();
  assert.equal(check()?.lastObserved, true);
  hook("hook/completed", "one", "completed", "", "another-turn");
  assert.equal(check()?.lastObserved, true);
  hook("hook/completed", "one", "completed", "");
  assert.equal(check(), null);
  assert.equal(peer.messages.filter(request => request.method === "thread/resume").length, 1);
  assert.equal(peer.messages.filter(request => request.method === "thread/unsubscribe").length, 1);

  await client.openThread(owner);
  hook("hook/started", "brief", "running", "");
  assert.equal(check().label, "Running pre-tool check");
  await client.openThread(null);
  await client.openThread(owner);
  // A new subscription cannot confirm that the previously seen check is still running.
  assert.equal(check()?.label, "Last observed pre-tool check");
  hook("hook/started", "fresh", "running", "New check");
  assert.equal(check()?.lastObserved, false);
  hook("hook/completed", "fresh", "blocked", "");
  assert.equal(check(), null);
  hook("hook/started", "final", "running", "Final check");
  await client.openThread(null);
  peer.notify("turn/completed", { threadId: owner, turn: { ...active, status: "completed" } });
  assert.equal(check(), null);
});

test("catalog previews consume the bounded first item page and keep native continuations", async (t) => {
  for (const mode of ["bundled", "missing", "older gateway"]) await t.test(mode, async (t) => {
    const rec = projectRow(19);
    const itemReads = [];
    const { client } = await fixture(t, (peer, q) => {
      if (q.method === "initialize") {
        assert.equal(q.params.webCatalogItemPage, true);
        peer.respond(q, { webCatalogItemPage: mode !== "older gateway", webCatalogMessageExcerpts: true });
      } else if (q.method === "thread/list") {
        peer.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [rec]));
      } else if (q.method === "thread/turns/list") {
        assert.deepEqual(q.params.webCatalogItemPage, mode === "older gateway" ? undefined : ["reply"]);
        peer.respond(q, {
          ...page([turn("latest")], "other-turn"),
          ...(mode === "bundled" && {catalogItemPage: page([{ item: assistant("reply", "Saved answer") }], "previous-item")}),
        });
      } else if (q.method === "thread/items/list") {
        const { cursor, turnId } = q.params;
        assert.equal(turnId, "latest");
        itemReads.push(cursor);
        peer.respond(q, cursor ? page([{item: user("prompt", "Saved prompt")}]) :
          page([{item: assistant("reply", "Saved answer")}], "previous-item"));
      } else return;
      return true;
    }, { expandedCatalogMessageIds: () => ["reply"] });
    await until(() => client.state.threads[0]?.latestPrompt === "Saved prompt");
    assert.equal(client.state.threads[0].lastMessage, "Saved answer");
    assert.deepEqual(itemReads, mode === "bundled" ? ["previous-item"] : [undefined, "previous-item"]);
  });
});

test("a failed bundled item read retains the confirmed failed turn through disconnect", async (t) => {
  const rec = projectRow(27), failed = {...turn("last", [], "failed"), error: {message: "Saved failure"}};
  let reads = 0;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {webCatalogItemPage: true});
    else if (q.method === "thread/list") p.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [rec]));
    else if (q.method === "thread/turns/list")
      p.respond(q, {...page([failed]), catalogItemError: {code: -32601, message: "History unavailable"}});
    else if (q.method === "thread/items/list") reads++;
    else return;
    return true;
  });
  await until(() => client.state.threads[0]?.latestTurn?.status === "failed");
  peer.close();
  assert.equal(client.state.threads[0].latestTurn.errorMessage, "Saved failure");
  assert.equal(reads, 0);
});

test("a message expanded during a catalog header read receives its full text", async (t) => {
  const rec = projectRow(24);
  const full = "Shared prefix ".repeat(40) + "latest ending";
  let expanded = [], release, observed;
  const {client} = await fixture(t, (peer, q) => {
    if (q.method === "initialize") peer.respond(q, {webCatalogItemPage: true, webCatalogMessageExcerpts: true});
    else if (q.method === "thread/list") peer.respond(q, page(q.params.sectionId || q.params.sourceKinds.length ? [] : [rec]));
    else if (q.method === "thread/turns/list") {
      assert.deepEqual(q.params.webCatalogItemPage, []);
      release = () => peer.respond(q, {...page([turn("latest")]), catalogItemPage: page([
        {item: {...assistant("reply", full.slice(0, 256)), webCatalogTextDeferred: true}},
        {item: user("prompt", "Read report")},
      ])});
    } else if (q.method === "thread/items/list") {
      assert.deepEqual(q.params.webCatalogPreview.fullMessageIds, ["reply"]);
      peer.respond(q, page([{item: assistant("reply", full)}, {item: user("prompt", "Read report")}]));
    } else return;
    return true;
  }, {expandedCatalogMessageIds: () => expanded, observeCatalogMessage: (_owner, _turn, item) => {
    if (item.id === "reply") observed = item.text;
  }});
  await until(() => release);
  expanded = ["reply"];
  release();
  await until(() => client.state.threads[0]?.latestPrompt === "Read report");
  assert.equal(observed, full);
});

test("catalog excerpts request full text for the chosen message and preserve an open reader on refresh", async (t) => {
  const rec = row("00000000-0000-4000-8000-000000045679");
  const text = "A long report with a saved ending. ".repeat(24);
  let expanded = [];
  const reads = [], observed = [];
  const history = turn("report", [user("prompt", text), assistant("reply", text)]);
  const { client } = await fixture(t, catalogHistory([rec], new Map([[rec.id, [history]]]), (peer, request) => {
    if (request.method === "initialize") {
      assert.equal(request.params.webCatalogMessageExcerpts, true);
      peer.respond(request, { userAgent: "test/0.178.0", webCatalogMessageExcerpts: true });
      return true;
    }
    if (request.method !== "thread/items/list") return false;
    const full = request.params.webCatalogPreview?.fullMessageIds ?? [];
    reads.push(request.params.webCatalogPreview);
    const items = history.items.toReversed().map((item) => {
      if (full.includes(item.id)) return item;
      const excerpt = text.slice(0, 256);
      return { ...(item.type === "userMessage" ? user(item.id, excerpt) : assistant(item.id, excerpt)), webCatalogTextDeferred: true };
    });
    peer.respond(request, { data: items.map(item => ({ turnId: history.id, item })), nextCursor: null });
    return true;
  }), {
    expandedCatalogMessageIds: () => expanded,
    observeCatalogMessage: (_owner, _turn, item) => observed.push(item.id),
  });
  const owner = () => client.state.threads[0];
  await until(() => owner()?.latestTurn?.id === history.id);
  assert.deepEqual(reads.at(-1), { fullMessageIds: [] });
  assert.deepEqual(observed, []);
  for (const role of ["reply", "prompt"]) {
    const target = client.catalogMessagePage(owner(), role);
    assert.equal(await client.readCatalogMessage(rec.id, role, target, () => true), text);
    assert.deepEqual(reads.at(-1), { fullMessageIds: [role] });
  }
  expanded = ["reply"];
  rec.updatedAt++;
  await client.refresh();
  await until(() => observed.includes("reply"));
  assert.deepEqual(reads.at(-1), { fullMessageIds: ["reply"] });
  assert(!observed.includes("prompt"));
});

test("a pending catalog preview honors a saved completion for a tool whose start arrives during the read", async (t) => {
  const rec = row("catalog-order", 1, { status: { type: "active", activeFlags: [] } });
  const live = { ...turn("report", [user("prompt", "Check the report")], "inProgress"), startedAt: 120 };
  const item = { type: "dynamicToolCall", id: "check", tool: "check", status: "inProgress", startedAtMs: 120020 };
  let hold = false, deliver;
  const { client, peer } = await fixture(t, catalogHistory([rec], new Map([[rec.id, [live]]]), (p, q) => {
    if (!hold || q.method !== "thread/items/list") return false;
    deliver = () => p.respond(q, { data: [
      { turnId: live.id, item: { ...item, status: "completed" }, completedAtMs: 120600 },
      { turnId: live.id, item: live.items[0] },
    ], nextCursor: null });
    return true;
  }));
  const owner = () => client.state.threads[0];
  await until(() => owner()?.latestTurn?.id === live.id);
  peer.notify("turn/started", { threadId: rec.id, turn: live });
  await setImmediate();
  hold = true;
  rec.updatedAt++;
  const refresh = client.refresh();
  await until(() => deliver);
  peer.notify("item/started", { threadId: rec.id, turnId: live.id, item });
  assert.equal(owner().currentOperation?.label, "Running check");
  deliver();
  await refresh;
  await setImmediate();
  assert.equal(owner().latestTurn.status, "inProgress");
  assert.equal(owner().currentOperation, null);
});

test("a delayed tool start respects a completion that the catalog already read", async (t) => {
  const rec = row("catalog-saved-completion", 1, { status: { type: "active", activeFlags: [] } });
  const tool = { type: "dynamicToolCall", id: "check", tool: "check", status: "completed" };
  const live = turn("report", [user("prompt", "Check the report"), tool], "inProgress");
  const { client, peer } = await fixture(t, catalogHistory([rec], new Map([[rec.id, [live]]])));
  const owner = () => client.state.threads[0];
  await until(() => owner()?.latestTurn?.id === live.id);
  assert.equal(owner().currentOperation, null);
  peer.notify("item/started", { threadId: rec.id, turnId: live.id, item: { ...tool, status: "inProgress" } });
  assert.equal(owner().currentOperation, null);
});

test("a late tool start cannot replace a saved finished or newer turn", async (t) => {
  for (const newer of [false, true]) await t.test(newer ? "new turn" : "completed turn", async t => {
    const rec = row("catalog-turn-order", 1, { status: { type: "active", activeFlags: [] } });
    const live = { ...turn("report", [user("prompt", "Check the report")], "inProgress"), startedAt: 10 };
    const following = { ...turn("next", [user("next-prompt", "Continue")], "inProgress"), startedAt: 20 };
    const history = [live];
    let hold = false, release;
    const { client, peer } = await fixture(t, catalogHistory([rec], new Map([[rec.id, history]]), (p, q) => {
      if (!hold || q.method !== "thread/turns/list") return false;
      release = () => { hold = false; p.respond(q, { data: [{ ...history.at(-1), items: [] }], nextCursor: null }); };
      return true;
    }));
    const owner = () => client.state.threads[0];
    await until(() => owner()?.latestTurn?.id === live.id);
    peer.notify("turn/started", { threadId: rec.id, turn: live });
    await setImmediate();
    hold = true;
    rec.updatedAt++;
    const refresh = client.refresh();
    await until(() => release);
    peer.notify("item/started", { threadId: rec.id, turnId: live.id, item: {
      id: "check", type: "dynamicToolCall", tool: "check", status: "inProgress",
    } });
    assert.equal(owner().currentOperation?.id, "check");
    if (newer) history.push(following);
    else live.status = "completed";
    release();
    await refresh;
    await setImmediate();
    assert.equal(owner().currentOperation, null);
    assert.equal(owner().latestTurn.id, history.at(-1).id);
    assert.equal(owner().latestTurn.status, history.at(-1).status);
  });
});

test("catalog operations keep only a bounded label from the newest item page and respect completions during a read", async (t) => {
  const rec = row("op", 1, { status: { type: "active", activeFlags: [] } });
  const running = {
    id: "tool",
    type: "mcpToolCall",
    status: "inProgress",
    server: "ledger",
    tool: "lookup",
    arguments: { unused: "large payload" },
  };
  const tail = [
    user("u", "Read the report"),
    assistant("a", "Checking"),
    running,
  ];
  const turnInfo = turn("live", tail, "inProgress");
  let pending,
    hold = false,
    reply;
  const reads = [];
  const handler = catalogHistory(
    [rec],
    new Map([[rec.id, [turnInfo]]]),
    (p, q) => {
      if (q.method !== "thread/items/list") return false;
      reads.push(q);
      if (!hold) return false;
      pending = q;
      reply = () =>
        p.respond(q, {
          data: tail
            .slice()
            .reverse()
            .map((item) => ({ turnId: "live", item })),
          nextCursor: null,
        });
      return true;
    },
  );
  const { client, peer } = await fixture(t, handler);
  const activity = () => client.state.threads[0]?.currentOperation;
  await until(() => activity()?.label === "Running ledger · lookup");
  assert.deepEqual(Object.keys(activity()).sort(), [
    "id",
    "label",
    "startedAtMs",
    "turnId",
  ]);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].params.limit, 16);
  assert(!peer.messages.some((q) => q.method === "thread/resume"));
  hold = true;
  peer.notify("turn/started", { threadId: rec.id, turn: turnInfo });
  await until(() => pending);
  const read = {
    id: "reader",
    type: "commandExecution",
    status: "inProgress",
    command: "cat report",
    commandActions: [
      { type: "read", name: "report", path: "a/" + "x".repeat(130) },
    ],
  };
  peer.notify("item/started", { threadId: rec.id, turnId: "live", item: read });
  assert(activity().label.startsWith("Reading a/"));
  assert.equal(activity().label.length, 88);
  peer.notify("item/completed", {
    threadId: rec.id,
    turnId: "live",
    item: { ...read, status: "completed" },
  });
  assert.equal(activity(), null);
  reply();
  await setImmediate();
  assert.equal(activity(), null);
  assert.equal(reads.length, 2);
});

test("catalog reads pending questions across pushes and answer-only turns without opening any session", async (t) => {
  const source = ask("call", ["Choose?", "Choose?"]);
  const thread = row("thread");
  const original = turn("original", [
    user("start", "Start"),
    source,
    assistant("later", "Continuing"),
  ]);
  const history = [original];
  const index = new Map([["thread", history]]);
  const { client, peer } = await fixture(t, catalogHistory([thread], index));
  const has = () => client.state.threads[0]?.hasPendingAsyncQuestion;
  await until(() => has() === true);
  assert.equal(client.state.threads[0].status.type, "idle");
  thread.canAcceptDirectInput = false;
  await client.refresh();
  await until(() => has() === false);
  thread.canAcceptDirectInput = true;
  await client.refresh();
  await until(() => has() === true);
  const firstAnswer = turn(
    "answer",
    [respondTo("one", "call", 0)],
    "inProgress",
  );
  history.push(firstAnswer);
  peer.notify("turn/started", { threadId: "thread", turn: firstAnswer });
  await until(() => has() === false);
  firstAnswer.status = "completed";
  peer.notify("turn/completed", { threadId: "thread", turn: firstAnswer });
  await until(() => has() === true);
  firstAnswer.items.push(respondTo("two", "call", 1));
  peer.notify("item/completed", {
    threadId: "thread",
    turnId: "answer",
    item: firstAnswer.items.at(-1),
  });
  await until(() => has() === false);
  history.pop();
  peer.notify("thread/reverted", { threadId: "thread" });
  await until(() => has() === true);
  original.items.push(user("move-on", "Another task"));
  peer.notify("item/completed", {
    threadId: "thread",
    turnId: "original",
    item: original.items.at(-1),
  });
  await until(() => has() === false);
  assert(
    !peer.messages.some((q) =>
      ["thread/resume", "thread/readState/update", "turn/start"].includes(
        q.method,
      ),
    ),
  );
});

test("rechecking a long active catalog row reads only the new head, including after an external answer", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const source = ask("call", ["Choose?"]);
  const items = [
    user("start", "Start"),
    source,
    ...Array.from({ length: 1600 }, (_, i) => ({
      type: "commandExecution",
      id: `tool-${i}`,
    })),
  ];
  const thread = row("thread", 100, {
    status: { type: "active", activeFlags: [] },
  });
  const { client, peer } = await fixture(
    t,
    catalogHistory(
      [thread],
      new Map([["thread", [turn("t", items, "inProgress")]]]),
    ),
  );
  const has = () => client.state.threads[0]?.hasPendingAsyncQuestion;
  const count = () =>
    peer.messages.filter((q) => q.method === "thread/items/list").length;
  await until(() => has() === true);
  const initial = count();
  assert(initial > 90);
  for (const [item, expected] of [
    [{ type: "commandExecution", id: "new" }, true],
    [respondTo("matched", "call", 0), false],
    [ask("live", ["Choose?"]), true],
  ]) {
    const calls = count();
    items.push(item);
    t.mock.timers.tick(13000);
    if (item.id === "live")
      peer.notify("item/completed", { threadId: "thread", turnId: "t", item });
    else await client.refresh(true);
    await until(() => count() > calls && has() === expected);
    assert.equal(count(), calls + 1);
  }
});

test("in-place corrections behind the cached head can add or remove catalog questions", async (t) => {
  const items = [
    user("prompt", "Start"),
    assistant("edited", "First draft"),
    assistant("head", "Newer message"),
  ];
  const { client, peer } = await fixture(
    t,
    catalogHistory([row("thread")], new Map([["thread", [turn("t", items)]]])),
  );
  const has = () => client.state.threads[0]?.hasPendingAsyncQuestion;
  await until(() => has() === false);
  for (const [revision, expected] of [
    [ask("edited", ["One?"]), true],
    [assistant("edited", "Updated"), false],
    [ask("edited", ["Two?"]), true],
    [respondTo("head", "edited", 0), false],
    [assistant("head", "Updated reply"), true],
  ]) {
    items[items.findIndex(({ id }) => id === revision.id)] = revision;
    peer.notify("item/completed", {
      threadId: "thread",
      turnId: "t",
      item: revision,
    });
    await until(() => has() === expected);
  }
});

test("legacy continuation batches answer-only turns past the latest turn", async (t) => {
  const history = [
    turn("initial", [user("u", "Start"), ask("call", ["Which?"])]),
    ...Array.from({ length: 96 }, (_, i) =>
      turn(`answer-${i}`, [respondTo(`r-${i}`, `other-${i}`, 0)]),
    ),
  ];
  const { client, peer } = await fixture(
    t,
    catalogHistory(
      [row("legacy", 1, { historyMode: "legacy" })],
      new Map([["legacy", history]]),
    ),
  );
  await until(() => client.state.threads[0]?.hasPendingAsyncQuestion === true);
  const reads = peer.messages.filter((q) => q.method === "thread/turns/list");
  assert.equal(reads[0].params.limit, 1);
  assert(reads.length <= 13);
  assert(reads.slice(1).every((q) => q.params.limit > 1));
});

test("legacy catalog reads full turns, rejects mismatched replay identities and supports exact partial replies", async (t) => {
  const batch = ask("call", ["A?", "B?"]);
  const synthetic = ask("item-2", ["A?"]);
  const rows = ["exact", "uncertain", "readonly"].map((id) =>
    row(id, 1, {
      historyMode: "legacy",
      canAcceptDirectInput: id !== "readonly",
    }),
  );
  const histories = new Map([
    [
      "exact",
      [
        turn("q", [user("start", "Start"), batch]),
        turn("a", [respondTo("reply", "call", 1, "B?")]),
      ],
    ],
    [
      "uncertain",
      [
        turn("q", [user("start", "Start"), synthetic]),
        turn("a", [respondTo("reply", "another-call", 0, "A?")]),
      ],
    ],
    ["readonly", [turn("q", [batch])]],
  ]);
  const { client, peer } = await fixture(t, catalogHistory(rows, histories));
  await until(
    () =>
      client.state.threads.length === 3 &&
      client.state.threads.every(
        (row) => typeof row.hasPendingAsyncQuestion === "boolean",
      ),
  );
  assert.deepEqual(
    Object.fromEntries(
      client.state.threads.map((row) => [row.id, row.hasPendingAsyncQuestion]),
    ),
    { exact: true, uncertain: false, readonly: false },
  );
  assert(!peer.messages.some((q) => q.method === "thread/items/list"));
  assert(
    peer.messages
      .filter((q) => q.method === "thread/turns/list")
      .every((q) => q.params.itemsView === "full"),
  );
});

test("catalog disconnection and account changes discard cached questions and ignore stale reads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const history = [turn("q", [user("start", "Start"), ask("call", ["A?"])])];
  const histories = new Map([["thread", history]]);
  let delayed,
    hold = false;
  const { client, peer, peers } = await fixture(
    t,
    catalogHistory([row("thread")], histories, (_p, q) => {
      if (q.method === "thread/items/list" && hold) {
        delayed = q;
        return true;
      }
    }),
  );
  const has = () => client.state.threads[0]?.hasPendingAsyncQuestion;
  await until(() => has() === true);
  hold = true;
  peer.notify("turn/completed", { threadId: "thread", turn: history[0] });
  await until(() => delayed);
  peer.notify("account/updated", {});
  assert.equal(has(), undefined);
  history[0].items.push(user("done", "Another task"));
  hold = false;
  peer.respond(delayed, page([{ item: ask("stale", ["Other?"]) }]));
  await until(() => has() === false);
  history[0].items.push(ask("new", ["A?"]));
  peer.notify("item/completed", {
    threadId: "thread",
    turnId: "q",
    item: history[0].items.at(-1),
  });
  await until(() => has() === true);
  peer.close();
  assert.equal(has(), undefined);
  history[0].items.push(respondTo("reply", "new", 0, "A?"));
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && has() === false);
});

test("spawned agents need a confirmed live input capability for optional question badges", async (t) => {
  const child = row("child", 1, {
    source: {
      subAgent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } },
    },
    status: { type: "notLoaded" },
  });
  const { client } = await fixture(
    t,
    catalogHistory(
      [child],
      new Map([["child", [turn("q", [ask("call", ["Which?"])])]]]),
    ),
  );
  const has = () => client.state.threads[0]?.hasPendingAsyncQuestion;
  await until(() => has() === false);
  child.status = { type: "active", activeFlags: ["waitingOnApproval"] };
  child.canAcceptDirectInput = false;
  await client.refresh();
  await until(() => has() === false);
  assert.deepEqual(client.state.threads[0].status.activeFlags, [
    "waitingOnApproval",
  ]);
  child.canAcceptDirectInput = true;
  await client.refresh();
  await until(() => has() === true);
  delete child.canAcceptDirectInput;
  await client.refresh();
  await until(() => has() === false);
});

test("scopes skills to the selected working directory and attaches native skill inputs to prompts and steering", async (t) => {
  const skills = [
    { name: "search", path: "/one/SKILL.md", enabled: true },
    { name: "search", path: "/two/SKILL.md", enabled: true },
    { name: "disabled", path: "/off", enabled: false },
  ];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one", 1, { cwd: "/repo" }),
        initialTurnsPage: page(),
      });
    else if (q.method === "skills/list") {
      assert.deepEqual(q.params, { cwds: ["/repo"] });
      p.respond(q, { data: [{ cwd: "/repo", skills }] });
    } else if (q.method === "turn/start" || q.method === "turn/steer")
      p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  assert.deepEqual(await client.listSkills(), skills.slice(0, 2));
  await client.send(
    "use $search $search $disabled [$plugin](plugin://id) and $HOME",
  );
  assert.deepEqual(peer.messages.at(-1).params.input.slice(1), [
    { type: "skill", name: "search", path: "/one/SKILL.md" },
  ]);
  peer.notify("turn/started", {
    threadId: "one",
    turn: turn("running", [], "inProgress"),
  });
  await client.send("use [$search](skill:///two/SKILL.md)");
  assert.equal(peer.messages.at(-1).method, "turn/steer");
  assert.deepEqual(peer.messages.at(-1).params.input[1], {
    type: "skill",
    name: "search",
    path: "/two/SKILL.md",
  });
  assert.equal(
    peer.messages.filter((q) => q.method === "skills/list").length,
    1,
  );
  peer.notify("skills/changed", {});
  await client.listSkills();
  assert.equal(
    peer.messages.filter((q) => q.method === "skills/list").length,
    2,
  );
});

test("model and compaction actions use the selected thread and preserve its permission settings", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one"),
        model: "old",
        approvalPolicy: "on-request",
        initialTurnsPage: page(),
      });
    else if (q.method === "model/list")
      p.respond(q, {
        data: [{ model: "new", hidden: false }],
        nextCursor: null,
      });
    else if (
      ["thread/settings/update", "thread/compact/start"].includes(q.method)
    )
      p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  assert.equal(client.state.thread.model, "old");
  assert.equal((await client.listModels())[0].model, "new");
  await client.setModel("new", "high");
  assert.deepEqual(peer.messages.at(-1).params, {
    threadId: "one",
    model: "new",
    effort: "high",
  });
  assert.equal(client.state.thread.approvalPolicy, "on-request");
  await client.compact();
  assert.deepEqual(peer.messages.at(-1).params, { threadId: "one" });
  peer.notify("thread/tokenUsage/updated", {
    threadId: "one",
    tokenUsage: { total: { totalTokens: 97 } },
  });
  assert.equal(client.state.tokenUsage.total.totalTokens, 97);
  peer.notify("turn/started", {
    threadId: "one",
    turn: turn("live", [], "inProgress"),
  });
  await assert.rejects(client.compact(), /finish/);
});

test("starts native inline reviews and applies the daemon’s Plan and Default presets", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one"),
        model: "example",
        reasoningEffort: "medium",
        initialTurnsPage: page(),
      });
    else if (q.method === "collaborationMode/list")
      p.respond(q, {
        data: [
          { mode: "plan", model: null, reasoning_effort: "high" },
          { mode: "default", model: "other", reasoning_effort: null },
        ],
      });
    else if (["thread/settings/update", "review/start"].includes(q.method))
      p.respond(q, {});
    else return;
    return true;
  });
  await client.openThread("one");
  await client.setMode("plan");
  assert.deepEqual(peer.messages.at(-1).params.collaborationMode, {
    mode: "plan",
    settings: {
      model: "example",
      reasoning_effort: "high",
      developer_instructions: null,
    },
  });
  await client.setMode("default");
  assert.equal(peer.messages.at(-1).params.collaborationMode.mode, "default");
  const target = { type: "baseBranch", branch: "main" };
  await client.startReview(target);
  assert.deepEqual(peer.messages.at(-1).params, { threadId: "one", target });
  peer.notify("turn/started", {
    threadId: "one",
    turn: turn("busy", [], "inProgress"),
  });
  await assert.rejects(client.startReview(target), /active turn/);
});

test("file completion names only the selected thread and preserves daemon ranking", async (t) => {
  const files = [
    { path: "src/notes for users.md", match_type: "file" },
    { path: "notes", match_type: "directory" },
  ];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("one"), initialTurnsPage: page() });
    else if (q.method === "thread/queue/list") p.respond(q, page());
    else if (q.method === "web/threadFileSearch") p.respond(q, { files });
    else return;
    return true;
  });
  await client.openThread("one");
  assert.deepEqual(await client.searchFiles("notes"), files);
  assert.deepEqual(peer.messages.at(-1).params, {
    threadId: "one",
    query: "notes",
  });
  await client.openThread(null);
  await assert.rejects(client.searchFiles("notes"), /connect/);
});

test("catalog model changes survive stale reads, follow polls and stay with their session", async (t) => {
  const selected = row("selected", 1, {
    model: "active",
    modelProvider: "first",
  });
  let background = row("background", 2, {
    model: "initial",
    modelProvider: "second",
  });
  let hold = false,
    held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list" && !q.params.sourceKinds.length) {
      if (hold) held = q;
      else p.respond(q, page([selected, background]));
    } else if (q.method === "thread/resume") {
      p.respond(q, { thread: selected, initialTurnsPage: page() });
    } else if (q.method === "thread/settings/update") p.respond(q, {});
    else return false;
    return true;
  });
  await client.openThread(selected.id);
  await client.refresh();
  const notify = (id, settings) =>
    peer.notify("thread/settings/updated", {
      threadId: id,
      threadSettings: settings,
    });
  const find = (id) => client.state.threads.find((r) => r.id === id);
  const revision = () => client.state.catalogMetadataRevision;
  const initial = revision();
  await client.refresh(true);
  notify(background.id, { model: background.model });
  notify("unlisted", { model: "unrelated", modelProvider: "other" });
  assert.equal(revision(), initial);
  assert.equal(find("unlisted"), undefined);

  hold = true;
  const stale = client.refresh(true);
  await until(() => held);
  notify(background.id, { model: "live" });
  assert.equal(find(background.id).model, "live");
  assert.equal(find(background.id).modelProvider, "second");
  assert.equal(client.state.thread.model, "active");
  assert(revision() > initial);
  notify(background.id, { modelProvider: "configured" });
  peer.respond(held, page([selected, background]));
  await stale;
  assert.deepEqual(
    [find(background.id).model, find(background.id).modelProvider],
    ["live", "configured"],
  );

  hold = false;
  background = { ...background, model: "from-poll", modelProvider: "third" };
  const live = revision();
  await client.refresh(true);
  assert.equal(find(background.id).model, "from-poll");
  assert.equal(find(background.id).modelProvider, "third");
  assert(revision() > live);
  const polled = revision();
  await client.refresh(true);
  assert.equal(revision(), polled);

  await client.setModel("local-change", "high");
  assert.equal(find(selected.id).model, "local-change");
  notify(selected.id, { modelProvider: null });
  assert.equal(client.state.thread.model, "local-change");
  assert.equal(find(selected.id).model, "local-change");
  assert.equal(find(selected.id).modelProvider, null);
  assert.equal(find(background.id).modelProvider, "third");
});

test("warm resume restores saved context and model default before another turn", async (t) => {
  const usage = {
    last: { totalTokens: 3100 },
    total: { totalTokens: 95131 },
    modelContextWindow: 8192,
  };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one", 1, { path: "rollout-one" }),
        model: "example",
        reasoningEffort: null,
        initialTurnsPage: page(),
      });
    else if (q.method === "model/list")
      p.respond(
        q,
        page([{ model: "example", defaultReasoningEffort: "medium" }]),
      );
    else if (q.method === "web/threadContext")
      p.respond(q, { tokenUsage: usage });
    else return;
    return true;
  });
  await client.openThread("one");
  await until(() => client.state.thread?.reasoningEffort === "medium");
  assert.deepEqual(client.state.tokenUsage, usage);
  assert.equal(client.state.thread.reasoningEffortSource, "modelDefault");
  assert.deepEqual(
    peer.messages.find((q) => q.method === "web/threadContext").params,
    { threadId: "one" },
  );
  peer.notify("thread/settings/updated", {
    threadId: "one",
    threadSettings: { model: "example", effort: "high" },
  });
  assert.equal(client.state.thread.reasoningEffort, "high");
  assert.equal(client.state.thread.reasoningEffortSource, "session");
  assert.deepEqual(client.state.tokenUsage, usage);
  peer.notify("thread/settings/updated", {
    threadId: "one",
    threadSettings: {
      model: "other",
      effort: "high",
      collaborationMode: {
        mode: "plan",
        settings: { model: "other", reasoning_effort: "max" },
      },
    },
  });
  assert.equal(client.state.thread.model, "other");
  assert.equal(client.state.thread.reasoningEffort, "max");
  assert.equal(client.state.tokenUsage, null);
  assert.equal(
    peer.messages.filter((q) => q.method === "turn/start").length,
    0,
  );
});

test("late context snapshots cannot override live usage, a model change or another selection", async (t) => {
  const snapshots = [],
    usage = (last) => ({
      last: { totalTokens: last },
      total: { totalTokens: 999999 },
      modelContextWindow: 8192,
    });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { path: "verified-by-daemon" }),
        model: "a",
        reasoningEffort: "medium",
        initialTurnsPage: page(),
      });
    else if (q.method === "web/threadContext") snapshots.push(q);
    else return;
    return true;
  });
  await client.openThread("one");
  peer.notify("thread/tokenUsage/updated", {
    threadId: "one",
    tokenUsage: usage(7000),
  });
  peer.respond(snapshots[0], { tokenUsage: usage(2000) });
  await setImmediate();
  assert.equal(client.state.tokenUsage.last.totalTokens, 7000);
  await client.openThread("two");
  peer.notify("thread/settings/updated", {
    threadId: "two",
    threadSettings: { model: "different", effort: "low" },
  });
  peer.respond(snapshots[1], { tokenUsage: usage(1500) });
  await setImmediate();
  assert.equal(client.state.tokenUsage, null);
  await client.openThread("three");
  await client.openThread("four");
  peer.respond(snapshots[3], { tokenUsage: usage(2345) });
  peer.respond(snapshots[2], { tokenUsage: usage(3456) });
  peer.notify("thread/tokenUsage/updated", {
    threadId: "one",
    tokenUsage: usage(999),
  });
  await setImmediate();
  assert.equal(client.state.tokenUsage.last.totalTokens, 2345);
});

test("a saved snapshot from a different model cannot fill the current context meter", async (t) => {
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one", 1, { path: "rollout" }),
        model: "new",
        reasoningEffort: "low",
        initialTurnsPage: page(),
      });
    else if (q.method === "web/threadContext")
      p.respond(q, {
        model: "old",
        tokenUsage: { last: { totalTokens: 500 }, modelContextWindow: 2048 },
      });
    else return;
    return true;
  });
  await client.openThread("one");
  await setImmediate();
  assert.equal(client.state.tokenUsage, null);
});

test("settings received during attachment survive an older resume snapshot", async (t) => {
  const { client } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return;
    p.notify("thread/settings/updated", {
      threadId: "one",
      threadSettings: { model: "current", effort: "high" },
    });
    p.respond(q, {
      thread: row("one"),
      model: "previous",
      reasoningEffort: "low",
      initialTurnsPage: page(),
    });
    return true;
  });
  await client.openThread("one");
  assert.equal(client.state.thread.model, "current");
  assert.equal(client.state.thread.reasoningEffort, "high");
});

function catalogBatchStore() {
  const rows = new Map(
    ["alpha", "bravo", "charlie", "subagent", "work"].map((id) => [
      id,
      row(id, 1, id === "subagent" ? { parentThreadId: "alpha" } : {}),
    ]),
  );
  const pinned = new Set(["bravo"]),
    writes = [],
    archived = new Set();
  const store = {
    rows,
    writes,
    archived,
    held: null,
    reject: null,
    drop: false,
  };
  store.handle = (peer, q) => {
    if (q.method === "thread/list") {
      if (q.params.archived && q.params.includedThreadIds) {
        assert.equal(q.params.currentAccountOnly, true);
        peer.respond(
          q,
          page(
            q.params.includedThreadIds
              .filter((id) => archived.has(id))
              .map((id) => rows.get(id)),
          ),
        );
        return true;
      }
      const selected = q.params.sectionId
        ? [...pinned].map((id) => rows.get(id))
        : q.params.sourceKinds.length
          ? []
          : [...rows.values()];
      if (store.releasePinOnRead && q.params.sectionId) {
        store.releasePinOnRead();
        store.releasePinOnRead = null;
      }
      peer.respond(q, page(selected.filter((r) => r && !archived.has(r.id))));
    } else if (
      ["thread/section/move", "thread/archive", "web/tmux/open"].includes(
        q.method,
      )
    ) {
      writes.push(q);
      if (store.drop) {
        peer.close();
        return true;
      }
      const perform = () => {
        const id = q.params.threadId;
        if (id === store.reject) {
          peer.receive({
            id: q.id,
            error: { code: -32602, message: "Session operation rejected" },
          });
          return;
        }
        if (q.method === "thread/archive") {
          archived.add(id);
          peer.respond(q, {});
          peer.notify("thread/archived", { threadId: id });
          if (id === "alpha" && !archived.has("subagent")) {
            archived.add("subagent");
            if (!store.delayChildNote)
              peer.notify("thread/archived", { threadId: "subagent" });
          }
        } else if (q.method === "thread/section/move") {
          if (q.params.sectionId) pinned.add(id);
          else pinned.delete(id);
          peer.respond(q, {});
          const note = () =>
            peer.notify("thread/section/changed", {
              threadId: id,
              sectionId: q.params.sectionId,
            });
          if (store.delayPinNote) store.releasePinOnRead = note;
          else note();
        } else
          peer.respond(q, {
            reused: id === "bravo",
            windowId: "@2",
            paneId: "%2",
          });
      };
      if (store.held) {
        const held = store.held;
        store.held = null;
        held(perform);
      } else perform();
    } else return;
    return true;
  };
  return store;
}

test("batch read marks keep the menu revisions when another session changes during the batch", async (t) => {
  const ids = Array.from(
    { length: 5 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
  const [first, changed, alreadyRead, unavailable, outside] = ids;
  const unread = { firstUnread: { type: "threadStart" }, revision: "original" };
  const read = { firstUnread: null, revision: "original" };
  const receipts = {
    [first]: unread,
    [changed]: unread,
    [alreadyRead]: read,
    [outside]: unread,
  };
  const writes = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list")
      p.respond(q, { ...page(ids.map((id) => row(id))), readStates: receipts });
    else if (q.method === "web/catalog/readState/update") writes.push(q);
    else return false;
    return true;
  });
  await until(() => client.state.threads.length === ids.length);
  const selected = [first, changed, alreadyRead, unavailable];
  const observed = new Map(selected.map((id) => [id, receipts[id]]));
  const marking = client.runSessionBatch(
    selected,
    "mark-read",
    undefined,
    observed,
  );
  await until(() => writes.length === 1);
  const newer = { ...unread, revision: "new-result" };
  peer.notify("thread/readState/changed", {
    threadId: changed,
    readState: newer,
  });
  peer.respond(writes[0], { readState: { ...read, revision: "cleared" } });
  const result = await marking;
  assert.deepEqual(result.succeeded, [first]);
  assert.deepEqual(result.skipped, [alreadyRead]);
  assert.deepEqual(
    result.failed.map(({ id, retryable }) => [id, retryable]),
    [
      [changed, false],
      [unavailable, false],
    ],
  );
  assert.deepEqual(
    writes.map((q) => q.params),
    [
      {
        threadId: first,
        operation: { type: "read" },
        expectedRevision: "original",
      },
    ],
  );
  assert.deepEqual(
    client.state.threads.find((r) => r.id === changed).readState,
    newer,
  );
  assert.deepEqual(
    client.state.threads.find((r) => r.id === outside).readState,
    unread,
  );
  assert.equal(
    peer.messages.some((q) => q.method === "thread/resume"),
    false,
  );
});

test("batch pins preserve captured order, skip desired states and coalesce catalog reads", async (t) => {
  const store = catalogBatchStore();
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  const catalogs = () =>
    peer.messages.filter((q) => q.method === "thread/loaded/list").length;
  const start = catalogs();
  let release;
  store.held = (resume) => {
    release = resume;
  };
  const work = client.runSessionBatch(
    ["charlie", "bravo", "alpha", "charlie", "gone"],
    "pin",
  );
  await until(() => release);
  await assert.rejects(
    client.runSessionBatch(["charlie"], "unpin"),
    /progress/,
  );
  await client.refresh();
  assert.equal(catalogs(), start);
  release();
  assert.deepEqual(await work, {
    succeeded: ["charlie", "alpha"],
    skipped: ["bravo"],
    failed: [
      {
        id: "gone",
        message: "This session is no longer available in the catalog.",
      },
    ],
  });
  assert.deepEqual(
    store.writes.map((q) => q.params),
    [
      { threadId: "charlie", sectionId: "pins" },
      { threadId: "alpha", sectionId: "pins" },
    ],
  );
  assert.equal(catalogs(), start + 1);
  const result = await client.runSessionBatch(
    ["charlie", "work", "alpha"],
    "unpin",
  );
  assert.deepEqual(result, {
    succeeded: ["charlie", "alpha"],
    skipped: ["work"],
    failed: [],
  });
  assert.equal(catalogs(), start + 2);
  assert.deepEqual(
    client.state.threads.filter((r) => r.isPinned).map((r) => r.id),
    ["bravo"],
  );
});

test("a bulk pin's delayed position notification does not repeat its final catalog read", async (t) => {
  const store = catalogBatchStore();
  store.delayPinNote = true;
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  const ticks = () =>
      peer.messages.filter((q) => q.method === "thread/loaded/list").length,
    before = ticks();
  const outcome = await client.runSessionBatch(["charlie"], "pin");
  assert.deepEqual(outcome.succeeded, ["charlie"]);
  assert.equal(ticks(), before + 1);
  assert(client.state.threads.find((row) => row.id === "charlie").isPinned);
  peer.notify("thread/section/changed", {
    threadId: "charlie",
    sectionId: "pins",
  });
  await until(() => ticks() === before + 2);
});

test("batch archive skips native cascading archives, retains partial errors and retries explicit IDs", async (t) => {
  const store = catalogBatchStore();
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  const before = peer.messages.filter(
    (q) => q.method === "thread/loaded/list",
  ).length;
  store.reject = "charlie";
  const first = await client.runSessionBatch(
    ["alpha", "subagent", "charlie", "bravo"],
    "archive",
  );
  assert.deepEqual(first, {
    succeeded: ["alpha", "bravo"],
    skipped: ["subagent"],
    failed: [{ id: "charlie", message: "Session operation rejected" }],
  });
  assert.deepEqual(
    store.writes.map((q) => q.params.threadId),
    ["alpha", "charlie", "bravo"],
  );
  assert.deepEqual(client.state.threads.map((r) => r.id).sort(), [
    "charlie",
    "work",
  ]);
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/loaded/list").length,
    before + 1,
  );
  store.reject = null;
  assert.deepEqual(
    await client.runSessionBatch(
      first.failed.map((x) => x.id),
      "archive",
    ),
    { succeeded: ["charlie"], skipped: [], failed: [] },
  );
  assert.deepEqual(
    store.writes.map((q) => q.params.threadId),
    ["alpha", "charlie", "bravo", "charlie"],
  );
});

test("a delayed archive notification does not submit an already-archived descendant again", async (t) => {
  const store = catalogBatchStore();
  store.delayChildNote = true;
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  const result = await client.runSessionBatch(
    ["alpha", "subagent", "bravo"],
    "archive",
  );
  assert.deepEqual(result, {
    succeeded: ["alpha", "bravo"],
    skipped: ["subagent"],
    failed: [],
  });
  assert.deepEqual(
    store.writes.map((q) => q.params.threadId),
    ["alpha", "bravo"],
  );
  assert.deepEqual(
    peer.messages
      .filter((q) => q.method === "thread/list" && q.params.archived)
      .map((q) => q.params.includedThreadIds),
    [["subagent"]],
  );
});

test("batch tmux targets one immutable destination sequentially and only eligible catalog IDs", async (t) => {
  const store = catalogBatchStore();
  store.rows.set("side", row("side", 5, { attachedToThreadId: "alpha" }));
  store.rows.set("temporary", row("temporary", 4, { ephemeral: true }));
  store.rows.set(
    "legacy-side",
    row("legacy-side", 3, { threadSource: "tui_side_chat" }),
  );
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 6);
  const destination = "opaque-session";
  let release;
  store.held = (resume) => {
    release = resume;
  };
  const work = client.runSessionBatch(
    ["work", "temporary", "side", "bravo", "legacy-side", "bravo", "charlie"],
    "tmux",
    destination,
  );
  await until(() => release);
  assert.deepEqual(
    store.writes.map((q) => q.params),
    [{ threadId: "work", sessionId: destination }],
  );
  release();
  const result = await work;
  assert.deepEqual(result.succeeded, ["work", "bravo", "charlie"]);
  assert.deepEqual(
    result.failed.map((x) => x.id),
    ["temporary", "side", "legacy-side"],
  );
  assert.deepEqual(
    store.writes.map((q) => q.params),
    ["work", "bravo", "charlie"].map((threadId) => ({
      threadId,
      sessionId: destination,
    })),
  );
  assert.equal(
    peer.messages.some((q) => q.method === "thread/resume"),
    false,
  );
  for (const [ids, action, session] of [
    [[], "archive"],
    [[2], "pin"],
    [["alpha"], "tmux", ""],
    [["alpha"], "delete"],
  ])
    await assert.rejects(client.runSessionBatch(ids, action, session));
  assert.equal(store.writes.length, 3);
});

test("archive Undo stops after a different restore, account change, or disconnect", async (t) => {
  const store = catalogBatchStore();
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      p.respond(q, { userAgent: "codex/0.174.0" });
      return true;
    }
    if (q.method === "thread/list" && q.params.archived && held) {
      held(q);
      return true;
    }
    return store.handle(p, q);
  });
  await until(() => client.state.threads.length === 5);
  await client.runSessionBatch(["alpha", "charlie"], "archive");
  const first = client.recentArchive;
  peer.notify("thread/unarchived", { threadId: "alpha" });
  peer.notify("thread/archived", { threadId: "alpha" });
  assert.deepEqual([...first.ids.keys()], ["charlie"]);
  const check = Promise.withResolvers();
  held = check.resolve;
  const pending = client.undoArchive(first);
  const request = await check.promise;
  assert.deepEqual(request.params.includedThreadIds, ["charlie"]);
  assert.equal(request.params.currentAccountOnly, true);
  await client.undoArchive(first);
  peer.notify("account/updated", { authMode: "apiKey" });
  peer.respond(request, page([store.rows.get("charlie")]));
  await pending;
  assert.equal(client.recentArchive, null);
  assert(!peer.messages.some((q) => q.method === "thread/unarchive"));

  held = null;
  await until(() => client.state.threads.some((row) => row.id === "bravo"));
  await client.archiveSession("bravo");
  const next = client.recentArchive;
  assert(next);
  peer.close();
  await client.undoArchive(next);
  assert.equal(client.recentArchive, null);
  assert(!peer.messages.some((q) => q.method === "thread/unarchive"));
});

test("a delayed restore acknowledgement preserves a newer archive of the same session", async (t) => {
  const store = catalogBatchStore();
  const restoring = Promise.withResolvers();
  const read = Promise.withResolvers();
  let holdRead = false;
  const archived = { ...store.rows.get("bravo"), source: "cli" };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list" && q.params.archived) {
      if (holdRead) read.resolve(q);
      else p.respond(q, page([archived]));
      return true;
    }
    if (q.method === "thread/unarchive") {
      restoring.resolve(q);
      return true;
    }
    return store.handle(p, q);
  });
  await until(() => client.state.threads.length === 5);
  await client.archiveSession("bravo");
  const first = client.recentArchive;
  const pending = client.undoArchive(first);
  const request = await restoring.promise;
  store.archived.delete("bravo");
  peer.notify("thread/unarchived", { threadId: "bravo" });
  await client.refresh();
  assert(client.state.threads.some((row) => row.id === "bravo"));
  await client.archiveSession("bravo");
  const second = client.recentArchive;
  assert(second && second !== first && second.ids.has("bravo"));
  await client.listArchived();
  assert(client.hasArchivedSession("bravo"));
  holdRead = true;
  const listing = client.listArchived();
  const pageRequest = await read.promise;
  peer.respond(request, { thread: store.rows.get("bravo") });
  await pending;
  assert.equal(client.recentArchive, second);
  assert(second.ids.has("bravo"));
  assert(client.hasArchivedSession("bravo"));
  peer.respond(pageRequest, page([archived]));
  assert.deepEqual((await listing).data, [archived]);
  holdRead = false;
  await client.readArchivedPage("bravo");
});

test("a lost connection leaves one unconfirmed action, never dispatching remaining catalog IDs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const store = catalogBatchStore();
  const { client, peers } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  store.drop = true;
  const work = client.runSessionBatch(["alpha", "bravo", "work"], "archive");
  const result = await work;
  assert.deepEqual(
    store.writes.map((q) => q.params.threadId),
    ["alpha"],
  );
  assert.deepEqual(
    result.failed.map((f) => f.id),
    ["alpha", "bravo", "work"],
  );
  assert.match(result.failed[0].message, /closed before Codex confirmed/);
  assert.match(result.failed[1].message, /Not attempted/);
  store.drop = false;
  t.mock.timers.tick(2000);
  await until(
    () => peers.length === 2 && client.state.connection === "connected",
  );
  assert.equal(store.writes.length, 1);
});

test("account switches stop in-progress batches and focused windows cannot run catalog actions", async (t) => {
  const store = catalogBatchStore();
  const { client, peer } = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
  });
  await until(() => client.state.threads.length === 5);
  let release;
  store.held = (resume) => {
    release = resume;
  };
  const work = client.runSessionBatch(["alpha", "bravo"], "tmux", "$1");
  await until(() => release);
  peer.notify("account/updated", { authMode: "apiKey" });
  release();
  const result = await work;
  assert.deepEqual(result.succeeded, ["alpha"]);
  assert.deepEqual(
    result.failed.map((x) => x.id),
    ["bravo"],
  );
  assert.equal(store.writes.length, 1);
  const f = await fixture(t, store.handle, {
    pinnedSectionId: "pins",
    singleThreadId: "alpha",
  });
  await assert.rejects(
    f.client.runSessionBatch(["alpha"], "tmux", "$1"),
    /limited/,
  );
  assert.equal(
    f.peer.messages.some(
      (q) => q.method === "web/tmux/open" || q.method === "thread/list",
    ),
    false,
  );
});

test("tmux actions target the chosen catalog row and an immutable terminal session ID", async (t) => {
  const sessions = [{ id: "$5", name: "project one" }];
  const result = { reused: true, windowId: "@13", paneId: "%37" };
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/tmux/list") p.respond(q, { sessions });
    else if (q.method === "web/tmux/open") p.respond(q, result);
    else return;
    return true;
  });
  assert.deepEqual(await client.listTmuxSessions(), sessions);
  assert.equal(client.state.selectedId, null);
  assert.deepEqual(await client.openInTmux("chosen-thread", "$5"), result);
  assert.deepEqual(peer.messages.at(-1).params, {
    threadId: "chosen-thread",
    sessionId: "$5",
  });
  assert.equal(client.state.selectedId, null);
});

test("single-session clients subscribe to their fixed thread without starting catalog work", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const fixed = "single",
    elsewhere = "another";
  const { client, peer, peers } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/resume")
        p.respond(q, {
          thread: row(fixed, 1, {
            cwd: "/project",
            canAcceptDirectInput: true,
            model: "example",
            reasoningEffort: "high",
          }),
          initialTurnsPage: page([
            turn("active", [user("u", "work")], "inProgress"),
          ]),
        });
      else if (q.method === "thread/queue/list") p.respond(q, page());
      else if (q.method === "turn/steer") p.respond(q, {});
      else if (
        q.method === "thread/name/set" ||
        q.method === "thread/section/move"
      )
        p.respond(q, {});
      else if (q.method === "skills/list")
        p.respond(q, {
          data: [
            {
              cwd: "/project",
              skills: [{ name: "work", enabled: true, path: "/skills/work" }],
            },
          ],
        });
      else return;
      return true;
    },
    { singleThreadId: fixed, pinnedSectionId: "pinned" },
  );
  await until(() => client.state.thread?.id === fixed);
  assert.equal(client.state.selectedId, fixed);
  for (const id of [fixed, elsewhere])
    peer.notify("thread/section/changed", {
      threadId: id,
      sectionId: "pinned",
    });
  peer.notify("thread/name/updated", {
    threadId: elsewhere,
    threadName: "foreign",
  });
  peer.notify("thread/deleted", { threadId: elsewhere });
  peer.notify("thread/queue/changed", { threadId: elsewhere });
  peer.notify("item/agentMessage/delta", {
    threadId: fixed,
    turnId: "active",
    itemId: "agent",
    delta: "visible",
  });
  const approval = (id, threadId) =>
    peer.receive({
      id,
      method: "item/fileChange/requestApproval",
      params: { threadId },
    });
  approval(8, elsewhere);
  approval(9, fixed);
  assert.deepEqual(
    client.state.requests.map((r) => r.id),
    [9],
  );
  await client.answer(9, { decision: "decline" });
  assert.equal(
    client.state.turns[0].items.find((i) => i.id === "agent").text,
    "visible",
  );
  assert.equal((await client.listSkills())[0].name, "work");
  await client.send("steer my thread");
  assert.equal(peer.messages.at(-1).method, "turn/steer");
  assert.equal(peer.messages.at(-1).params.threadId, fixed);
  await client.renameSession("Here");
  await client.setPinned(true);
  assert.equal(client.state.thread.name, "Here");
  assert.equal(client.state.thread.isPinned, true);
  assert.equal(client.state.sessionUnavailable, null);
  const before = peer.messages.length;
  for (const call of [
    () => client.openThread(null),
    () => client.openThread(elsewhere),
    () => client.createSession("/new"),
    () => client.forkSession(),
    () => client.listArchived(),
    () => client.searchArchivedMessages("search"),
    () => client.searchSessions("search"),
    () => client.restoreSession(fixed),
    () => client.renameSession("foreign", elsewhere),
    () => client.setPinned(false, elsewhere),
    () => client.openInTmux(elsewhere, "$1"),
    () => client.archiveSession(fixed),
  ])
    await assert.rejects(call, /limited/);
  await client.refresh();
  await client.loadMoreThreads();
  t.mock.timers.tick(20000);
  assert.equal(peer.messages.length, before);
  peer.close();
  t.mock.timers.tick(2000);
  await until(
    () =>
      peers.length === 2 &&
      client.state.thread?.id === fixed &&
      !client.state.loadingThread,
  );
  const messages = peers.flatMap((p) => p.messages);
  assert.deepEqual(
    messages
      .filter((q) => q.method === "thread/resume")
      .map((q) => q.params.threadId),
    [fixed, fixed],
  );
  assert.ok(
    !messages.some((q) =>
      [
        "thread/list",
        "thread/loaded/list",
        "thread/items/list",
        "web/scheduledWakes",
        "thread/search",
      ].includes(q.method),
    ),
  );
  assert.deepEqual(client.state.threads, []);
});

test("external archival and deletion keep the fixed window unavailable across race and reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let resume;
  const { client, peer, peers } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/resume") resume = q;
      else return;
      return true;
    },
    { singleThreadId: "fixed" },
  );
  await until(() => resume);
  peer.notify("thread/archived", { threadId: "fixed" });
  peer.respond(resume, {
    thread: row("fixed"),
    initialTurnsPage: page([turn("stale")]),
  });
  peer.receive({
    id: 99,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "fixed" },
  });
  peer.notify("thread/queue/changed", { threadId: "fixed" });
  assert.equal(client.state.selectedId, "fixed");
  assert.equal(client.state.thread, null);
  assert.equal(client.state.requests.length, 0);
  assert.match(client.state.sessionUnavailable, /archived/);
  await assert.rejects(client.send("x"), /archived/);
  await assert.rejects(client.renameSession("x"), /archived/);
  await assert.rejects(client.openThread("fixed"), /archived/);
  peer.close();
  t.mock.timers.tick(2000);
  await until(
    () => peers.length === 2 && client.state.connection === "connected",
  );
  const second = peers[1];
  assert.ok(!second.messages.some((q) => q.method === "thread/resume"));
  assert.match(client.state.sessionUnavailable, /archived/);
  second.notify("thread/unarchived", { threadId: "fixed" });
  await until(() => second.messages.some((q) => q.method === "thread/resume"));
  second.respond(resume, { thread: row("fixed"), initialTurnsPage: page() });
  await until(() => client.state.thread?.id === "fixed");
  second.notify("thread/deleted", { threadId: "fixed" });
  assert.equal(client.state.selectedId, "fixed");
  assert.equal(client.state.thread, null);
  assert.match(client.state.sessionUnavailable, /deleted/);
  assert.ok(
    !second.messages.some(
      (q) => q.method === "thread/list" || q.method === "thread/loaded/list",
    ),
  );
});

test("a failed focused attach can reconnect read-only without accepting a different thread", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let opens = 0;
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/resume") {
        opens++;
        p.receive({ id: q.id, error: { message: "writer unavailable" } });
      } else if (q.method === "thread/read")
        p.respond(q, { thread: row(opens === 1 ? "wrong" : "fixed") });
      else if (q.method === "thread/turns/list")
        p.respond(q, page([turn("saved")]));
      else return;
      return true;
    },
    { singleThreadId: "fixed" },
  );
  await until(() => client.state.sessionUnavailable);
  assert.match(client.state.error, /Session unavailable.*different session/);
  assert.equal(client.state.thread, null);
  assert.equal(client.state.selectedId, "fixed");
  peer.close();
  t.mock.timers.tick(2000);
  await until(() => client.state.thread?.id === "fixed");
  assert.equal(client.state.sessionUnavailable, null);
  assert.equal(client.state.turns[0].id, "saved");
  await assert.rejects(client.send("x"), /read-only/);
  await assert.rejects(client.renameSession("x"), /read-only/);
});

test("a focused window uses the confirmed Codex home's archive root and releases a resumed archive", async (t) => {
  const home = "/data/archived_sessions/codex";
  let path = `${home}/sessions/2026/rollout.jsonl`;
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "initialize") p.respond(q, { codexHome: home });
      else if (q.method === "thread/resume")
        p.respond(q, {
          thread: row("fixed", 1, { path }),
          initialTurnsPage: page(),
        });
      else if (q.method === "web/threadContext")
        p.respond(q, { tokenUsage: null });
      else if (q.method === "thread/queue/list") p.respond(q, page());
      else return;
      return true;
    },
    { singleThreadId: "fixed" },
  );
  await until(() => client.state.thread?.id === "fixed");
  assert.equal(client.state.sessionUnavailable, null);
  path = `${home}/archived_sessions/rollout.jsonl`;
  await client.openThread("fixed");
  assert.match(client.state.sessionUnavailable, /archived/);
  assert.equal(client.state.thread, null);
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/unsubscribe").length,
    1,
  );
  peer.notify("error", {
    threadId: "fixed",
    error: { message: "delayed error" },
  });
  assert.match(client.state.error, /archived/);
});

test("permission profiles come from effective thread settings and respect discovery rejection", async (t) => {
  const settings = (id, policy, reviewer, sandbox) => ({
    activePermissionProfile: id ? { id } : null,
    approvalPolicy: policy,
    approvalsReviewer: reviewer,
    sandboxPolicy: sandbox,
    model: "example",
    cwd: "/project",
  });
  let current = settings(":read-only", "on-request", "user", {
    type: "readOnly",
  });
  let reject = false;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, current),
        initialTurnsPage: page(),
      });
    else if (q.method === "web/permissionModes/list")
      p.respond(q, {
        modes: [
          { id: ":workspace", label: "Ask for approval" },
          { id: "named", label: "named" },
          {
            id: ":danger-full-access",
            disabledReason: "Disabled by requirements",
          },
        ],
      });
    else if (q.method === "web/permissionModes/set") {
      if (reject)
        p.receive({
          id: q.id,
          error: { message: "Policy rejected this mode" },
        });
      else {
        current = settings(q.params.id, "on-request", "user", {
          type: "workspaceWrite",
        });
        p.respond(q, {});
      }
    } else return;
    return true;
  });
  await client.openThread("one");
  assert.deepEqual(client.permissionMode(), {
    id: ":read-only",
    label: "Read Only",
  });
  await client.listPermissionModes();
  await assert.rejects(
    client.setPermissionMode(":danger-full-access", "one"),
    /Disabled/,
  );
  await assert.rejects(
    client.setPermissionMode(":workspace", "other"),
    /session changed/,
  );
  await client.setPermissionMode(":workspace", "one");
  assert.deepEqual(client.permissionMode(), {
    id: ":workspace",
    label: "Ask for approval",
  });
  assert.deepEqual(
    peer.messages
      .filter((q) => q.method === "web/permissionModes/set")
      .map((q) => q.params),
    [{ threadId: "one", id: ":workspace" }],
  );
  assert.deepEqual(peer.messages.at(-1).params, {
    threadId: "one",
    excludeTurns: true,
  });
  reject = true;
  await assert.rejects(
    client.setPermissionMode("named", "one"),
    /Policy rejected/,
  );
  assert.equal(client.permissionMode().id, ":workspace");
  peer.notify("thread/settings/updated", {
    threadId: "one",
    threadSettings: settings(":workspace", "on-request", "guardian_subagent", {
      type: "workspaceWrite",
    }),
  });
  assert.equal(client.permissionMode().id, ":approve-for-me");
  peer.notify("thread/settings/updated", {
    threadId: "one",
    threadSettings: settings("named", "untrusted", "user", {
      type: "externalSandbox",
    }),
  });
  assert.deepEqual(client.permissionMode(), { id: "named", label: "named" });
  assert.equal(
    client.permissionMode(
      settings(":workspace", "never", "user", { type: "workspaceWrite" }),
    ).id,
    null,
  );
  assert.deepEqual(client.permissionMode({}), { id: null, label: "Unknown" });
});

test("a pending permissions result cannot update a different selection and live settings win", async (t) => {
  let held, last;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { cwd: "/work" }),
        activePermissionProfile: { id: ":read-only" },
        approvalsReviewer: "user",
        approvalPolicy: "on-request",
        sandbox: { type: "readOnly" },
        initialTurnsPage: page(),
      });
    else if (q.method === "web/permissionModes/list") {
      if (held === "list") last = q;
      else p.respond(q, { modes: [{ id: "named" }] });
    } else if (q.method === "web/permissionModes/set") {
      if (held === "set") last = q;
      else {
        p.notify("thread/settings/updated", {
          threadId: "one",
          threadSettings: {
            activePermissionProfile: { id: "externally-chosen" },
            approvalsReviewer: "user",
            approvalPolicy: "on-request",
            cwd: "/work",
          },
        });
        p.respond(q, {});
      }
    } else return;
    return true;
  });
  await client.openThread("one");
  held = "list";
  const pending = client.listPermissionModes();
  await client.openThread("two");
  peer.respond(last, { modes: [{ id: "named" }] });
  await assert.rejects(pending, /session changed/);
  held = null;
  await client.openThread("one");
  await client.listPermissionModes();
  const res = await client.setPermissionMode("named", "one");
  assert.equal(res.id, "externally-chosen");
  held = "set";
  const write = client.setPermissionMode("named", "one");
  await client.openThread("two");
  peer.respond(last, {});
  await assert.rejects(write, /session changed/);
  assert.equal(client.permissionMode().id, ":read-only");
});

const sideParent = "00000000-0000-4000-8000-000000000101";
const sideChild = "00000000-0000-4000-8000-000000000102";
const otherMain = "00000000-0000-4000-8000-000000000103";
function sideResponses({
  storage = "attached",
  wrongParent = false,
  busySide = false,
  unsupported = false,
} = {}) {
  const main = row(sideParent, 10, {
    name: "Main",
    canAcceptDirectInput: true,
  });
  const child = row(sideChild, 12, {
    name: "Side",
    canAcceptDirectInput: true,
    ...(storage === "attached"
      ? { attachedToThreadId: wrongParent ? otherMain : sideParent }
      : { ephemeral: true, forkedFromId: sideParent }),
  });
  const previous = turn(
    "main work",
    [user("main-prompt", "Original question")],
    "inProgress",
  );
  const side = turn(
    "side work",
    [user("side-prompt", "Separate question")],
    busySide ? "inProgress" : "completed",
  );
  return (p, q) => {
    const id = q.params?.threadId;
    if (q.method === "web/sideConversation/list")
      p.respond(q, {
        chats: [{ id: sideChild, name: "Side", preview: "" }],
        storage,
      });
    else if (q.method === "web/sideConversation/open") {
      if (unsupported)
        p.receive({
          id: q.id,
          error: { message: "Side conversation unavailable." },
        });
      else p.respond(q, { threadId: sideChild, storage });
    } else if (q.method === "thread/resume" || q.method === "thread/read") {
      const thread =
        id === sideChild ? child : id === sideParent ? main : row(id);
      p.respond(q, {
        thread,
        ...(q.method === "thread/resume" && {
          initialTurnsPage: page(id === sideChild ? [side] : [previous]),
        }),
      });
    } else if (
      [
        "thread/queue/list",
        "thread/queue/add",
        "turn/start",
        "turn/steer",
        "turn/interrupt",
      ].includes(q.method)
    )
      p.respond(q, page());
    else return false;
    return true;
  };
}

test("a streaming reply keeps the latest running tool until its activity changes", async (t) => {
  const command = (id, startedAtMs, status = "inProgress") => ({
    type: "commandExecution", id, command: "echo example", startedAtMs, status,
  });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return false;
    const items = [command("newer", 30), command("older", 10), assistant("reply", "Beginning.")];
    p.respond(q, {
      thread: row(q.params.threadId, 1, { status: { type: "active" } }),
      initialTurnsPage: page([turn("live", items, "inProgress")]),
    });
    return true;
  });
  await client.openThread("one");
  const current = () => client.latestExecutingTool(client.state.turns.at(-1));
  const notify = (method, params) => peer.notify(method, { threadId: "one", turnId: "live", ...params });
  assert.equal(current().id, "newer");
  notify("item/agentMessage/delta", { itemId: "reply", delta: " More." });
  assert.equal(current().id, "newer");
  notify("item/commandExecution/outputDelta", { itemId: "older", delta: "early output" });
  assert.equal(current().id, "newer");
  notify("item/commandExecution/outputDelta", { itemId: "newer", delta: "latest output" });
  assert.equal(current(), client.state.turns.at(-1).items[0]);
  assert.equal(current().aggregatedOutput, "latest output");
  notify("item/completed", { item: command("newer", 30, "completed") });
  assert.equal(current().id, "older");
  notify("item/started", { item: command("untimed", null) });
  assert.equal(current().id, "untimed");
  notify("item/completed", { item: command("untimed", null, "completed") });
  assert.equal(current().id, "older");
  notify("item/completed", { item: command("older", 10, "completed") });
  assert.equal(current(), undefined);
  notify("item/agentMessage/delta", { itemId: "reply", delta: " Done." });
  assert.equal(current(), undefined);
  notify("item/started", { item: command("next", 40) });
  assert.equal(current().id, "next");
});

test("coalesced reply appends belong to one uninterrupted live item in one session", async (t) => {
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return false;
    const id = q.params.threadId;
    p.respond(q, {
      thread: row(id, 1, { status: { type: "active" } }),
      initialTurnsPage: page([turn("current", [assistant("earlier", "First."), assistant("reply", "Next.")], "inProgress")]),
    });
    return true;
  });
  const notify = (method, params) =>
    peer.notify(method, { threadId: client.state.selectedId, turnId: "current", ...params });
  const append = (itemId) => {
    notify("item/agentMessage/delta", { itemId, delta: " More." });
    return client.state.turns;
  };
  await client.openThread("one");
  const initial = client.state.turns;
  const first = append("reply");
  const second = append("reply");
  assert(continuedItemOutput(initial, second));
  assert(continuedItemOutput(first, second));
  assert(!continuedItemOutput(second, second));
  const parallel = append("earlier");
  assert(!continuedItemOutput(second, parallel));
  const next = append("reply");
  assert(continuedItemOutput(parallel, next));
  assert(!continuedItemOutput(second, next));
  notify("item/completed", { item: assistant("reply", "Final.") });
  assert(!continuedItemOutput(next, client.state.turns));
  assert(!continuedItemOutput(next, append("reply")));
  notify("item/started", { item: { ...assistant("question", "Choose."), questions: [{ title: "Which?" }] } });
  const question = client.state.turns;
  assert(!continuedItemOutput(question, append("question")));
  notify("item/started", { item: assistant("blank", " ") });
  const blank = client.state.turns;
  notify("item/agentMessage/delta", { itemId: "blank", delta: "\t" });
  const spaces = client.state.turns;
  assert(!continuedItemOutput(blank, spaces));
  const visible = append("blank");
  assert(!continuedItemOutput(spaces, visible));
  assert(continuedItemOutput(visible, append("blank")));
  await client.openThread("two");
  const other = client.state.turns;
  const later = append("reply");
  assert(continuedItemOutput(other, later));
  assert(!continuedItemOutput(initial, later));
});

test("parallel command output appends span consecutive updates of the same item", async (t) => {
  const command = (id, status = "inProgress") => ({
    id, type: "commandExecution", command: "build", status, aggregatedOutput: "",
  });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "thread/resume") return false;
    p.respond(q, {
      thread: row("one", 1, { status: { type: "active" } }),
      initialTurnsPage: page([turn("current", [command("first"), command("last")], "inProgress")]),
    });
    return true;
  });
  await client.openThread("one");
  const notify = (method, params) =>
    peer.notify(method, { threadId: "one", turnId: "current", ...params });
  const append = (itemId) => {
    notify("item/commandExecution/outputDelta", { itemId, delta: "output\n" });
    return client.state.turns;
  };
  const initial = client.state.turns;
  const first = append("last");
  const second = append("last");
  assert(continuedItemOutput(initial, second));
  assert(continuedItemOutput(first, second));
  const overlap = append("first");
  assert.equal(continuedOutputIndex(second, overlap), 0);
  assert.equal(continuedOutputIndex(initial, overlap), -1);
  const next = append("last");
  assert.equal(continuedOutputIndex(overlap, next), 1);
  assert(!continuedItemOutput(second, next));
  notify("item/completed", { item: command("last", "completed") });
  const finished = client.state.turns;
  assert(!continuedItemOutput(next, finished));
  assert(!continuedItemOutput(finished, append("last")));
  assert(!continuedItemOutput(finished, append("unknown")));
  notify("item/commandExecution/outputDelta", { itemId: "first", delta: "still running" });
  const running = client.state.turns;
  notify("turn/completed", { turn: turn("current", [], "interrupted") });
  assert.equal(continuedOutputIndex(running, client.state.turns), -1);
  assert.equal(client.state.activeTurnId, null);
  assert.equal(continuedOutputIndex(running, append("first")), -1);
});

test("response waiting belongs to the live selected turn and only responds to assistant output", async (t) => {
  const { client, peer } = await fixture(t, sideResponses());
  await client.openThread(sideParent);
  const state = client.state;
  const scope = { threadId: sideParent, turnId: "main work" };
  const notice = (showBufferingUi, extra = {}) =>
    peer.notify("model/safetyBuffering/updated", { ...scope, showBufferingUi, ...extra });
  const snapshot = state.turns;
  const outgoing = peer.messages.length;
  assert.equal(state.waitingForResponse, false);
  notice(true, { threadId: otherMain });
  notice(true, { turnId: "old turn" });
  notice("true");
  assert.equal(state.waitingForResponse, false);
  notice(true, { reasons: ["unseen-reason"], model: "unseen-model" });
  notice(true);
  assert.equal(state.waitingForResponse, true);
  assert.equal(state.turns, snapshot);
  assert.doesNotMatch(JSON.stringify(state), /unseen-(reason|model)/);
  assert.equal(peer.messages.length, outgoing);
  notice(false, { threadId: otherMain });
  notice(false, { turnId: "old turn" });
  peer.notify("turn/completed", { threadId: sideParent, turn: turn("old turn") });
  peer.notify("item/agentMessage/delta", { ...scope, itemId: "answer", delta: "" });
  peer.notify("item/plan/delta", { ...scope, itemId: "plan", delta: "Plan" });
  peer.notify("item/started", { ...scope, turnId: "old turn", item: assistant("foreign", "") });
  assert.equal(state.waitingForResponse, true);
  notice(false);
  assert.equal(state.waitingForResponse, false);
  notice(true);
  peer.notify("item/started", { ...scope, item: assistant("answer", "") });
  assert.equal(state.waitingForResponse, false);
  notice(true);
  assert.equal(state.waitingForResponse, false);
  for (const method of ["item/agentMessage/delta", "item/completed", "turn/completed"]) {
    scope.turnId = method;
    peer.notify("turn/started", { threadId: sideParent, turn: turn(method, [], "inProgress") });
    notice(true);
    assert.equal(state.waitingForResponse, true);
    if (method === "turn/completed")
      peer.notify(method, { threadId: sideParent, turn: turn(method) });
    else if (method === "item/completed")
      peer.notify(method, { ...scope, item: assistant("answer", "Visible text") });
    else peer.notify(method, { ...scope, itemId: "answer", delta: "Visible text" });
    notice(true);
    assert.equal(state.waitingForResponse, false);
  }
});

for (const storage of ["attached", "temporary"]) {
  test(`response waiting follows the visible ${storage} side, selection and account`, async (t) => {
    const { client, peer } = await fixture(t, sideResponses({ storage, busySide: true }));
    const show = (threadId, turnId) => peer.notify("model/safetyBuffering/updated", {
      threadId, turnId, showBufferingUi: true,
    });
    await client.openThread(sideParent);
    show(sideParent, "main work");
    assert.equal(client.state.waitingForResponse, true);
    await client.openThread(sideParent, sideChild);
    show(sideParent, "main work");
    assert.equal(client.state.waitingForResponse, false);
    show(sideChild, "side work");
    assert.equal(client.state.waitingForResponse, true);
    await client.openThread(sideParent);
    show(sideChild, "side work");
    assert.equal(client.state.waitingForResponse, false);
    await client.openThread(sideParent, sideChild);
    assert.equal(client.state.waitingForResponse, false);
    show(sideChild, "side work");
    assert.equal(client.state.waitingForResponse, true);
    peer.notify("thread/closed", { threadId: sideChild });
    show(sideChild, "side work");
    assert.equal(client.state.waitingForResponse, false);
    await client.openThread(sideParent, sideChild);
    show(sideChild, "side work");
    assert.equal(client.state.waitingForResponse, true);
    peer.notify("account/updated", { reason: "login" });
    show(sideChild, "side work");
    assert.equal(client.state.waitingForResponse, false);
  });
}

test("side quotas use the confirmed attached or temporary child, never the parent", async (t) => {
  for (const storage of ["attached", "temporary"]) {
    const reads = [];
    const fallback = sideResponses({ storage });
    const { client, peer } = await fixture(t, (p, request) => {
      if (request.method === "initialize") {
        p.respond(request, { userAgent: "codex/0.175.0" });
        return true;
      }
      if (request.method === quotaMethod) {
        reads.push(request);
        return true;
      }
      return fallback(p, request);
    });
    await client.openThread(sideParent);
    const parentRead = reads.at(-1);
    await client.openThread(sideParent, sideChild);
    assert.deepEqual(reads.map((r) => r.params?.threadId), [undefined, sideParent, sideChild]);
    const wait = client.refreshAccountRateLimits();
    peer.respond(parentRead, { rateLimits: limits(quota(80, 300), null) });
    peer.respond(reads.at(-1), { rateLimits: limits(null, quota(20, 10080), "child") });
    await wait;
    assert.equal(client.state.rateLimits.limitId, "child");
    assert.equal(client.state.rateLimits.primary, null);
    await client.openThread(sideParent);
    assert.equal(client.state.rateLimits, null);
    assert.deepEqual(reads.at(-1).params, { threadId: sideParent });
    client.close();
  }
});

test("side availability ignores superseded reads and checks a verified replacement after archive", async (t) => {
  const probes = [],
    lists = [];
  const fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") p.respond(q, {chats:[]});
    else if (q.method === "web/sideConversation/availability") probes.push(q);
    else if (q.method === "web/sideConversation/list") lists.push(q);
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  client.checkSideAvailability();
  client.checkSideAvailability({ force: true });
  await until(() => probes.length === 1);
  assert.equal(lists.length, 0);
  assert.deepEqual(probes[0].params, { threadId: sideParent });
  peer.respond(probes[0], { sideThreadId: sideChild });
  await until(() => client.state.availableSideId === sideChild);
  await setImmediate();
  client.checkSideAvailability();
  assert.equal(probes.length, 1);

  client.checkSideAvailability({ force: true });
  peer.notify("thread/archived", { threadId: sideChild });
  assert.equal(client.state.availableSideId, null);
  peer.respond(probes[1], { sideThreadId: sideChild });
  await setImmediate();
  client.checkSideAvailability();
  await until(() => probes.length === 3);
  assert.equal(client.state.availableSideId, null);
  const sibling = "00000000-0000-4000-8000-000000000104";
  peer.respond(probes[2], { sideThreadId: sibling });
  await until(() => client.state.availableSideId === sibling);
  await setImmediate();

  client.checkSideAvailability({ force: true });
  const listed = client.listSideChats();
  const options = { storage: "attached", chats: [{ id: sibling }] };
  peer.respond(lists[0], options);
  await listed;
  peer.respond(probes[3], { sideThreadId: null });
  await setImmediate();
  assert.equal(client.state.availableSideId, sibling);
  const oldList = client.listSideChats();
  peer.notify("account/updated", { authMode: "chatgpt" });
  peer.respond(lists[1], options);
  await oldList;
  assert.deepEqual(client.state.sideChats, []);
  assert.equal(client.state.availableSideId, null);

  await client.openThread(otherMain);
  client.checkSideAvailability();
  await setImmediate();
  const oldParent = probes.at(-1);
  await client.openThread(sideParent);
  peer.respond(oldParent, { sideThreadId: sibling });
  await setImmediate();
  assert.equal(client.state.availableSideId, null);
});

test("recent side chats stay scoped to the verified owner, connection and account", async t => {
  const calls = [], secondary = projectRow(310).id, stale = projectRow(311).id, now = Math.floor(Date.now() / 1000);
  const summary = (id, extra = {}) => ({
    parentId: sideParent, id, name: id, preview: "", active: false, updatedAt: now, storage: "attached", ...extra,
  });
  const fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q); return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  assert.deepEqual(calls[0].params.threadIds, [sideParent]);
  assert.equal(client.state.thread.id, sideParent);
  const list = await client.listSideChats();
  assert.equal(list[0].id, sideChild);
  const rows = [
    summary(secondary, { updatedAt: now - 86_401, active: true }), summary(sideChild),
    summary(stale, { updatedAt: now - 86_401 }), summary(projectRow(312).id, { parentId: otherMain }),
    summary(projectRow(313).id, { storage: "temporary" }), summary(projectRow(314).id, { updatedAt: "invalid" }),
  ];
  peer.respond(calls[0], { chats: rows });
  const recent = () => client.state.recentSideChats.get(sideParent) ?? [];
  await until(() => recent().length === 2);
  assert.deepEqual(recent().map(c => c.id), [secondary, sideChild]);
  peer.notify("web/sideConversation/changed", { threadId: sideParent });
  await until(() => calls.length === 2);
  peer.notify("turn/started", { threadId: sideChild, turn: turn("new", [], "inProgress") });
  peer.respond(calls[1], { chats: [] });
  await setImmediate();
  assert.equal(recent()[0].id, sideChild);
  assert.equal(recent()[0].active, true);
  peer.notify("thread/name/updated", { threadId: secondary, threadName: "New title" });
  assert.equal(recent()[1].name, "New title");
  peer.notify("thread/archived", { threadId: sideChild });
  assert.deepEqual(recent().map(c => c.id), [secondary]);
  await until(() => calls.length === 3);
  peer.notify("account/updated", { authMode: "chatgpt" });
  peer.respond(calls[2], { chats: rows });
  await setImmediate();
  assert.equal(client.state.recentSideChats.size, 0);
  assert(!peer.messages.some(q => q.method === "thread/resume" && q.params.threadId !== sideParent));
});

test("recent discovery applies notifications only to newly verified side chats", async t => {
  const requests = [], fallback = sideResponses();
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    requests.push(q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => requests.length === 1);
  const now = Math.floor(Date.now() / 1000), sibling = projectRow(708).id, unknown = projectRow(709).id;
  const name = (id, threadName) => peer.notify("thread/name/updated", {threadId:id,threadName});
  name(sideChild, "Intermediate"); name(sideChild, "Current title");
  name(unknown, "Other account"); name(sibling, null);
  peer.notify("thread/status/changed", {threadId:sideChild,status:{type:"idle"}});
  assert.equal(client.state.recentSideChats.size, 0);
  const chat = (id, parentId = sideParent) => ({
    id, parentId, name:"Old title", preview:"Original prompt", storage:"attached", updatedAt:now, active:true,
  });
  peer.respond(requests[0], {chats:[chat(sideChild),chat(sibling),chat(unknown,otherMain)]});
  await until(() => client.state.recentSideChats.has(sideParent));
  const result = client.state.recentSideChats.get(sideParent);
  assert.deepEqual(result.map(q=>[q.id,q.name,q.active]), [[sibling,null,true],[sideChild,"Current title",false]]);
  assert.equal(client.state.recentSideChats.has(otherMain),false);
});

test("an overflowing initial side lookup rechecks current owners and drops its old page", async t => {
  const requests = [], fallback = sideResponses();
  const {client,peer} = await fixture(t,(p,q) => {
    if(q.method !== "web/sideConversation/recent") return fallback(p,q);
    requests.push(q); return true;
  });
  await client.openThread(sideParent);
  await until(() => requests.length === 1);
  for(let i=0;i<101;i++) peer.notify("thread/name/updated",{threadId:projectRow(9000+i).id,threadName:"Renamed"});
  const chat={id:sideChild,parentId:sideParent,name:"Stale",preview:"",active:true,storage:"attached",updatedAt:Math.floor(Date.now()/1000)};
  peer.respond(requests[0],{chats:[chat]});
  await until(() => requests.length === 2);
  assert.equal(client.state.recentSideChats.size,0);
  peer.respond(requests[1],{chats:[{...chat,name:"Fresh"}]});
  await until(()=>client.state.recentSideChats.get(sideParent)?.[0].name==="Fresh");
});

test("an in-flight side roster keeps later renames for rows the server confirms", async t => {
  const lists = [], recent = [], fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/list") lists.push(q);
    else if (q.method === "web/sideConversation/recent") recent.push(q);
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => recent.length === 1);
  const old = { id: sideChild, name: "Old name", preview: "" };
  peer.respond(recent[0], { chats: [{ ...old, parentId: sideParent, storage: "attached",
    active: true, updatedAt: Math.floor(Date.now() / 1000) }] });
  await until(() => client.state.recentSideChats.has(sideParent));
  const sibling = projectRow(320).id, foreign = projectRow(321).id;
  const response = { chats: [old, { ...old, id: sibling }], storage: "attached" };
  const listing = client.listSideChats();
  const rename = (threadId, threadName) => peer.notify("thread/name/updated", { threadId, threadName });
  rename(sideChild, "Live name");
  rename(sibling, null);
  rename(foreign, "Elsewhere");
  peer.respond(lists[0], response);
  assert.deepEqual((await listing).map(chat => [chat.id, chat.name]), [[sideChild, "Live name"], [sibling, null]]);
  assert.equal(client.state.recentSideChats.get(sideParent)[0].name, "Live name");
  const refresh = client.listSideChats();
  peer.respond(lists[1], response);
  assert.deepEqual((await refresh).map(chat => chat.name), ["Old name", "Old name"]);
});

test("a cold parent reuses its pending recent side lookup and still checks older chats", async t => {
  const recent = [], probes = [], fallback = sideResponses();
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") recent.push(q);
    else if (q.method === "web/sideConversation/availability") probes.push(q);
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => recent.length === 1);
  client.checkSideAvailability();
  client.checkSideAvailability({force:true});
  assert.equal(probes.length, 0);
  peer.respond(recent[0], {chats:[{id:sideChild, parentId:sideParent, name:"Notes", preview:"",
    active:true, updatedAt:Math.floor(Date.now() / 1000), storage:"attached"}]});
  await until(() => client.state.availableSideId === sideChild);
  assert.equal(probes.length, 0);
  await client.openThread(otherMain);
  await until(() => recent.length === 2);
  client.checkSideAvailability();
  assert.equal(probes.length, 0);
  peer.respond(recent[1], {chats:[]});
  await until(() => probes.length === 1);
  assert.deepEqual(probes[0].params, {threadId:otherMain});
  peer.respond(probes[0], {sideThreadId:sideChild});
  await until(() => client.state.availableSideId === sideChild);
});

test("availability can finish while a cold recent-side page is still outstanding", async t => {
  const probes = [], recent = [], fallback = sideResponses();
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") recent.push(q);
    else if (q.method === "web/sideConversation/availability") probes.push(q);
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => recent.length === 1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  client.checkSideAvailability();
  assert.equal(probes.length, 0);
  t.mock.timers.tick(1_000);
  await until(() => probes.length === 1);
  peer.respond(probes[0], {sideThreadId:sideChild});
  await until(() => client.state.availableSideId === sideChild);
  peer.respond(recent[0], {chats:[]});
  await setImmediate();
  assert.equal(client.state.availableSideId, sideChild);
});

test("a fresh recent side supplies availability until its verified lookup expires", async t => {
  const started = Date.now();
  let now = started;
  t.mock.method(Date, "now", () => now);
  const calls = [], probes = [], fallback = sideResponses();
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") calls.push(q);
    else if (q.method === "web/sideConversation/availability") probes.push(q);
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  peer.respond(calls[0], {chats:[{id:sideChild, parentId:sideParent, name:"Investigation", preview:"",
    active:true, updatedAt:Math.floor(now / 1000), storage:"attached"}]});
  await until(() => client.state.recentSideChats.has(sideParent));
  await setImmediate();
  now += 30_000;
  client.checkSideAvailability();
  assert.equal(client.state.availableSideId, sideChild);
  assert.equal(probes.length, 0);
  now = started + 60_001;
  client.checkSideAvailability();
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0].params, {threadId:sideParent});
  assert.equal(calls.length, 2);
  peer.respond(probes[0], {sideThreadId:otherMain});
  peer.respond(calls[1], {chats:[]});
  await until(() => client.state.availableSideId === otherMain);
  assert.equal(client.state.recentSideChats.has(sideParent), false);
});

test("reconnect checks recent side chats while the saved parent resumes", async t => {
  let hold, resume;
  const calls = [], fallback = sideResponses();
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") {
      calls.push(q);
      p.respond(q, { chats: [{ parentId: sideParent, id: sideChild, name: hold ? "New title" : "Old title",
        preview: "", active: true, updatedAt: Math.floor(Date.now() / 1000), storage: "attached" }] });
    } else if (hold && q.method === "thread/resume") resume = q;
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  const title = () => client.state.recentSideChats.get(sideParent)?.[0]?.name;
  await until(() => title() === "Old title");
  peer.close();
  assert.equal(title(), undefined);
  hold = true;
  client.retryConnection();
  await until(() => resume && title() === "New title");
  assert.equal(client.state.loadingThread, true);
  assert.deepEqual(calls.map(q => q.params.threadIds), [[sideParent], [sideParent]]);
  fallback(peers[1], resume);
  await until(() => !client.state.loadingThread);
  assert.equal(title(), "New title");
  assert.equal(calls.length, 2);
});

test("live side-chat activity preserves new siblings from an in-flight discovery", async t => {
  const calls = [], fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  const sibling = projectRow(310).id, now = Math.floor(Date.now() / 1000);
  const chat = (id, active) => ({
    parentId: sideParent, id, name: null, preview: "", active, updatedAt: now, storage: "attached",
  });
  peer.respond(calls[0], { chats: [chat(sideChild, false)] });
  await until(() => client.state.recentSideChats.has(sideParent));
  peer.notify("web/sideConversation/changed", { threadId: sideParent });
  await until(() => calls.length === 2);
  peer.notify("turn/started", { threadId: sideChild, turn: turn("next", [], "inProgress") });
  peer.notify("thread/name/updated", { threadId: sideChild, threadName: "New title" });
  const beforeReply = client.state.recentSideChats;
  peer.respond(calls[1], { chats: [chat(sibling, true), chat(sideChild, false)] });
  await setImmediate();
  const chats = client.state.recentSideChats.get(sideParent);
  assert(chats.some(item => item.id === sibling && item.active));
  assert(chats.some(item => item.id === sideChild && item.active && item.name === "New title"));
  assert.deepEqual(beforeReply.get(sideParent).map(item => item.id), [sideChild]);
  assert.equal(calls.length, 2);
});

test("refreshing active side chats keeps previews and live edits without rescanning siblings", async t => {
  const calls = [], fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  const now = Math.floor(Date.now() / 1000);
  const chats = Array.from({ length: 128 }, (_, i) => ({
    parentId: sideParent, id: projectRow(1000 + i).id, name: null, preview: `Prompt ${i}`,
    storage: "attached", active: true, updatedAt: now - i,
  }));
  const recent = () => client.state.recentSideChats.get(sideParent);
  peer.respond(calls[0], { chats });
  await until(() => recent()?.length === chats.length);
  peer.notify("web/sideConversation/changed", { threadId: sideParent });
  await until(() => calls.length === 2);
  peer.notify("thread/name/updated", { threadId: chats[1].id, threadName: "Renamed" });

  const before = recent();
  let idReads = 0;
  for (const chat of before) {
    const id = chat.id;
    Object.defineProperty(chat, "id", { get() { idReads++; return id; } });
  }
  const unchanged = chats[2].id;
  for (let i = 0; i < 64; i++) {
    peer.notify("thread/status/changed", { threadId: unchanged, status: { type: "active" } });
  }
  assert.equal(idReads, 0, "repeated active status should not scan sibling IDs");
  const returned = chats.slice(1).reverse().map(chat => ({ ...chat, preview: "", active: chat.id !== unchanged }));
  returned[0].preview = "Updated prompt";
  peer.respond(calls[1], { chats: returned });
  await until(() => recent() !== before);
  assert(idReads < 8 * chats.length, `read ${idReads} cached IDs for ${chats.length} siblings`);
  const expected = structuredClone(chats);
  expected[1].name = "Renamed";
  expected.at(-1).preview = "Updated prompt";
  assert.deepEqual(recent(), expected);
  assert.equal(before.at(-1).preview, chats.at(-1).preview);
});

test("renaming a recent side chat retains sibling index entries until an idle chat unloads", async t => {
  const calls = [], fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  const now = Math.floor(Date.now() / 1000);
  const chats = Array.from({ length: 6 }, (_, i) => ({
    parentId: sideParent, id: projectRow(1000 + i).id, name: `Side ${i}`, preview: "",
    storage: "attached", active: true, updatedAt: now - i,
  }));
  const recent = () => client.state.recentSideChats.get(sideParent);
  peer.respond(calls[0], { chats });
  await until(() => recent()?.length === chats.length);
  const initial = recent(), target = chats[0].id;
  const writes = [];
  const set = Map.prototype.set;
  const spy = t.mock.method(Map.prototype, "set", function (id, value) {
    if (value?.parentId === sideParent && value.storage === "attached") writes.push(id);
    return set.call(this, id, value);
  });
  peer.notify("thread/name/updated", { threadId: target, threadName: "Renamed" });
  spy.mock.restore();
  assert.deepEqual(writes, [target]);
  assert.equal(recent()[0].name, "Renamed");
  assert.equal(initial[0].name, "Side 0");
  for (let i = 1; i < chats.length; i++) assert.equal(recent()[i], initial[i]);

  // Five active siblings fill all three recent slots when this chat stops.
  peer.notify("thread/status/changed", { threadId: target, status: { type: "idle" } });
  const ready = () => Array.from(boot.catalogSides(recent(), "idle"), chat => chat.id);
  assert.deepEqual(ready(), [target]);
  assert.deepEqual(Array.from(boot.catalogSides(recent()), chat => chat.id), chats.slice(1).map(chat => chat.id));
  peer.notify("thread/status/changed", { threadId: target, status: { type: "notLoaded" } });
  assert.deepEqual(ready(), []);
  const remaining = recent();
  assert.deepEqual(remaining.map(chat => chat.id), chats.slice(1).map(chat => chat.id));
  peer.notify("thread/name/updated", { threadId: target, threadName: "No longer listed" });
  assert.equal(recent(), remaining);
  peer.notify("thread/name/updated", { threadId: chats[1].id, threadName: "Still listed" });
  assert.equal(recent()[0].name, "Still listed");
});

test("streaming output leaves the saved side-chat roster untouched", async t => {
  const fallback = sideResponses({ busySide: true });
  const siblings = Array.from({ length: 64 }, (_, i) => ({ id: projectRow(2000 + i).id }));
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/list") return fallback(p, q);
    p.respond(q, { storage: "attached", chats: [...siblings, { id: sideChild }] });
    return true;
  });
  await client.openThread(sideParent);
  await client.listSideChats();
  await client.openSideChat(sideChild);
  let reads = 0;
  for (const chat of client.state.sideChats) {
    const id = chat.id;
    Object.defineProperty(chat, "id", { get() { reads++; return id; } });
  }
  const params = { threadId: sideChild, turnId: "side work", itemId: "reply" };
  peer.notify("item/started", { ...params, item: assistant("reply", "") });
  for (let i = 0; i < 32; i++) peer.notify("item/agentMessage/delta", { ...params, delta: "x" });
  assert.equal(client.state.turns.at(-1).items.at(-1).text, "x".repeat(32));
  assert.equal(reads, 0);
  peer.notify("thread/name/updated", { threadId: sideChild, threadName: "Revised" });
  assert.equal(client.state.sideChats.at(-1).name, "Revised");
  peer.notify("thread/archived", { threadId: siblings[0].id });
  assert(!client.state.sideChats.some(chat => chat.id === siblings[0].id));
});

test("parent updates leave unrelated recent side links untouched", async t => {
  const owners = Array.from({ length: 25 }, (_, i) => projectRow(1000 + i));
  const children = new Map(owners.map((row, i) => [row.id, projectRow(2000 + i).id]));
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/list" && !q.params.sectionId && !q.params.sourceKinds?.length)
      p.respond(q, page(owners));
    else if (q.method === "web/sideConversation/recent")
      p.respond(q, { chats: q.params.threadIds.map(parentId => ({
        parentId, id: children.get(parentId), name: "Side", preview: "", active: false,
        storage: "attached", updatedAt: Math.floor(Date.now() / 1000),
      })) });
    else return false;
    return true;
  });
  await until(() => client.state.recentSideChats.size === owners.length);
  const last = owners.at(-1).id;
  let reads = 0;
  for (const [parent, [sibling]] of client.state.recentSideChats) {
    if (parent === last) continue;
    const id = sibling.id;
    Object.defineProperty(sibling, "id", { get() { reads++; return id; } });
  }
  for (const {id} of owners)
    peer.notify("thread/status/changed", {threadId:id, status:{type:"idle"}});
  peer.notify("thread/name/updated", {threadId:children.get(last), threadName:"Renamed side"});
  assert.equal(client.state.recentSideChats.get(last)[0].name, "Renamed side");
  assert.equal(reads, 0);
});

test("activity discovers an unlisted sibling, coalesces repeated status, and keeps the owning catalog scope", async t => {
  const calls = [], extra = projectRow(310).id, unrelated = projectRow(311).id;
  const summary = (id, active = false) => ({ parentId: sideParent, id, name: id, preview: "", active,
    updatedAt: Math.floor(Date.now() / 1000), storage: "attached" });
  const fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q); return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  peer.respond(calls[0], {chats:[summary(sideChild)]});
  await until(() => client.state.recentSideChats.get(sideParent)?.length === 1);
  const active = threadId => peer.notify("thread/status/changed", {threadId,status:{type:"active",activeFlags:[]}});
  active(sideParent); active(sideChild);
  assert.equal(calls.length, 1);
  active(extra); active(extra);
  await until(() => calls.length === 2);
  assert.deepEqual(calls[1].params, {activeThreadId:extra});
  active(unrelated); active(unrelated);
  peer.respond(calls[1], {threadIds:[sideParent],chats:[summary(extra,true),summary(sideChild,true)]});
  await until(() => calls.length === 3);
  assert.deepEqual(calls[2].params, {activeThreadId:unrelated});
  const shortcuts = client.state.recentSideChats.get(sideParent);
  assert(shortcuts.some(row => row.id === extra && row.active));
  peer.respond(calls[2], {threadIds:[otherMain],chats:[{...summary(unrelated,true),parentId:otherMain}]});
  await setImmediate();
  assert.equal(client.state.recentSideChats.get(sideParent),shortcuts);
  assert.equal(client.state.recentSideChats.has(otherMain),false);
  assert.equal(calls.length,3);
  const finished = projectRow(312).id;
  active(finished);
  await until(() => calls.length === 4);
  peer.notify("thread/status/changed", {threadId:finished,status:{type:"idle"}});
  peer.respond(calls[3], {threadIds:[sideParent],chats:[summary(finished,true)]});
  await until(() => client.state.recentSideChats.get(sideParent)?.some(row => row.id === finished));
  assert.equal(client.state.recentSideChats.get(sideParent)[0].active,false);

  const resuming = projectRow(313).id;
  active(resuming);
  await until(() => calls.length === 5);
  peer.notify("thread/status/changed", {threadId:resuming,status:{type:"idle"}});
  active(resuming);
  peer.respond(calls[4], {threadIds:[],chats:[]});
  await until(() => calls.length === 6);
  assert.deepEqual(calls[5].params, {activeThreadId:resuming});
  peer.respond(calls[5], {threadIds:[sideParent],chats:[summary(resuming,true)]});
  await until(() => client.state.recentSideChats.get(sideParent)?.[0]?.id === resuming);
  assert.equal(client.state.recentSideChats.get(sideParent)[0].active,true);
  assert.equal(calls.length,6);
});

test("a burst of unlisted active children refreshes their catalog parents together", async t => {
  const parents = [projectRow(101), projectRow(103), projectRow(105)];
  const ids = parents.map(row => row.id);
  const children = [310, 311, 312, 313].map(n => projectRow(n).id);
  const calls = [];
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") calls.push(q);
    else if (q.method === "thread/list" && !q.params.sectionId && !q.params.sourceKinds?.length)
      p.respond(q, page(parents));
    else return false;
    return true;
  });
  await until(() => calls.length === 1);
  peer.respond(calls[0], { chats: [] });
  await setImmediate();
  const status = (threadId, type) => peer.notify("thread/status/changed", {threadId, status:{type}});
  for (const child of children) status(child, "active");
  assert.deepEqual(calls[1].params, {activeThreadId:children[0]});
  peer.respond(calls[1], {threadIds:[], chats:[]});
  await until(() => calls.length === 3);
  assert.deepEqual(new Set(calls[2].params.threadIds), new Set(ids));
  status(children[1], "idle");
  peer.notify("thread/archived", {threadId:children[2]});
  status(children[3], "idle");
  status(children[3], "active");
  const now = Math.floor(Date.now() / 1000);
  peer.respond(calls[2], { chats: children.slice(1).map((id, i) => ({
    id, parentId:ids[i], name:null, preview:"", updatedAt:now, storage:"attached", active:id !== children[3],
  })) });
  await until(() => client.state.recentSideChats.has(ids[2]));
  assert.equal(client.state.recentSideChats.get(ids[0])[0].active, false);
  assert.equal(client.state.recentSideChats.has(ids[1]), false);
  assert.equal(client.state.recentSideChats.get(ids[2])[0].active, true);
  assert.equal(calls.length, 3);
});

test("returning to an earlier parent turn requests the reading window in the resume", async t => {
  let bookmark, rev = 0;
  const requests = [], fallback = sideResponses();
  const { client } = await fixture(t, (peer, req) => {
    if (req.method === "thread/resume" && req.params.threadId === sideParent) {
      const limit = req.params.initialTurnsPage.limit;
      requests.push(limit);
      rev++;
      peer.respond(req, {
        thread: row(sideParent, 10, { ephemeral: false, canAcceptDirectInput: true, historyMode: "paginated" }),
        initialTurnsPage: page(Array.from({ length: limit }, (_, i) => turn(`turn-${rev}-${i}`)), limit === 8 ? "older" : null),
      });
      return true;
    }
    return fallback(peer, req);
  }, { restoringEarlierTurn: id => id === bookmark });

  await client.openThread(sideParent);
  await client.openSideChat(sideChild);
  bookmark = sideParent;
  await client.openMain();
  assert.deepEqual(requests, [1, 8]);
  assert.equal(client.state.turns.length, 8);
  assert.equal(client.state.turns.at(-1).id, "turn-2-0");
  assert.equal(client.state.hasOlderTurns, true);
  assert(!client.initialHistory);
  await client.openSideChat(sideChild);
  bookmark = undefined;
  await client.openMain();
  assert.deepEqual(requests, [1, 8, 1]);
});

test("returning to a visible tab discovers a hidden child's activity under its current catalog parent", async t => {
  const parents = [projectRow(101), projectRow(103)];
  const hint = projectRow(312).id;
  const calls = [], fallback = sideResponses();
  const doc = { hidden: false };
  globalThis.document = doc;
  t.after(() => { delete globalThis.document; });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") {
      calls.push(q);
      if (!q.params.activeThreadId) p.respond(q, { chats: [] });
    } else if (q.method === "thread/list" && !q.params.sectionId && !q.params.sourceKinds?.length) {
      p.respond(q, page(parents));
    } else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.some(q => q.params.threadIds?.includes(otherMain)));
  const active = threadId => peer.notify("thread/status/changed", { threadId, status: { type: "active" } });
  doc.hidden = true;
  active(hint);
  active(hint);
  await client.openThread(otherMain);
  await setImmediate();
  const hints = () => calls.filter(q => q.params.activeThreadId);
  assert.equal(hints().length, 0);
  doc.hidden = false;
  client.checkSideAvailability({ force: true });
  await until(() => hints().length === 1);
  assert.deepEqual(hints()[0].params, { activeThreadId: hint });
  peer.respond(hints()[0], { threadIds: [sideParent], chats: [{
    parentId: sideParent, id: hint, name: "Side", preview: "", active: true,
    updatedAt: Math.floor(Date.now() / 1000), storage: "attached",
  }] });
  await until(() => client.state.recentSideChats.get(sideParent)?.[0].id === hint);
  assert.equal(client.state.recentSideChats.get(sideParent)[0].active, true);
  assert.equal(client.state.recentSideChats.has(otherMain), false);
  assert.equal(client.state.selectedId, otherMain);

  doc.hidden = true;
  active(projectRow(313).id);
  peer.notify("account/updated", { authMode: "chatgpt" });
  doc.hidden = false;
  await client.refresh(true);
  await setImmediate();
  assert.equal(hints().length, 1);
  assert.equal(client.state.recentSideChats.size, 0);
});

test("all running side chats remain reachable until the last three recent links suffice", async t => {
  const calls = [], fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q); return true;
  });
  await client.openThread(sideParent);
  await until(() => calls.length === 1);
  const now = Math.floor(Date.now() / 1000);
  const chats = Array.from({ length: 6 }, (_, i) => ({
    parentId: sideParent, id: projectRow(320 + i).id, name: "Side " + i, preview: "",
    storage: "attached", updatedAt: now - i, active: i > 0,
  }));
  peer.respond(calls[0], { chats });
  const recent = () => client.state.recentSideChats.get(sideParent);
  await until(() => recent()?.length === 5);
  assert.deepEqual(recent().map(chat => chat.id), chats.slice(1).map(chat => chat.id));
  for (const chat of chats.slice(1))
    peer.notify("thread/status/changed", { threadId: chat.id, status: { type: "idle" } });
  assert.equal(boot.catalogSides(recent()).length, 3);
  assert.equal(boot.catalogSides(recent(), "idle").length, 5);
  assert(recent().every(chat => !chat.active));
});

test("recent side chat batches cover loaded catalog parents without overlapping or blocking pagination", async t => {
  const rows = Array.from({ length: 126 }, (_, i) => projectRow(1000 + i));
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") calls.push(q);
    else if (q.method === "thread/list" && !q.params?.sectionId && !q.params?.sourceKinds?.length) {
      const start = Number(q.params.cursor ?? 0), end = start + q.params.limit;
      p.respond(q, page(rows.slice(start, end), end < rows.length ? String(end) : null));
    } else return false;
    return true;
  });
  await until(() => calls.length === 1);
  assert.equal(calls[0].params.threadIds.length, 25);
  for (let n = 0; n < 5; n++) await client.loadMoreThreads();
  assert.equal(client.state.threads.length, 126);
  assert.equal(calls.length, 1);
  const now = Math.floor(Date.now() / 1000);
  const parentId = calls[0].params.threadIds[0];
  peer.respond(calls[0], { chats: rows.slice(0, 5).map((row, i) => ({
    parentId, id: projectRow(i + 2000).id, name: row.name, preview: "", updatedAt: now - i,
    storage: "attached", active: i === 4,
  })) });
  await until(() => calls.length === 2);
  assert.deepEqual(client.state.recentSideChats.get(parentId).map(c => c.id), [2004, 2000, 2001].map(n => projectRow(n).id));
  assert.equal(calls[1].params.threadIds.length, 100);
  const firstPage = client.state.recentSideChats;
  const secondPage = calls[1].params.threadIds.map((id, i) => ({
    parentId: id, id: projectRow(3000 + i).id, name: "Side", preview: "", active: false,
    storage: "attached", updatedAt: now,
  }));
  peer.respond(calls[1], { chats: secondPage });
  await until(() => calls.length === 3);
  assert.equal(firstPage.size, 1);
  assert.equal(client.state.recentSideChats.size, 1 + secondPage.length);
  assert.equal(client.state.recentSideChats.get(parentId), firstPage.get(parentId));
  assert.equal(calls[2].params.threadIds.length, 1);
  assert.equal(new Set(calls.flatMap(q => q.params.threadIds)).size, 126);
  peer.close();
  peer.respond(calls[2], { chats: [] });
  assert.equal(client.state.recentSideChats.size, 0);
});

test("a newly visible parent gets its side links before the rest of the catalog", async t => {
  const rows = Array.from({ length: 25 }, (_, i) => projectRow(1000 + i));
  const inView = new Set([rows[0].id]), calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/recent") calls.push(q);
    else if (q.method === "thread/list" && !q.params.sectionId && !q.params.sourceKinds?.length)
      p.respond(q, page(rows));
    else return false;
    return true;
  }, { visiblePreviewIds: inView });
  await until(() => calls.length === 1);
  assert.deepEqual(calls[0].params.threadIds, [...inView]);
  const parentId = rows.at(-1).id, child = projectRow(2000).id;
  inView.clear();
  inView.add(parentId);
  client.loadVisiblePreviews();
  assert.equal(calls.length, 1);
  peer.respond(calls[0], { chats: [] });
  await until(() => calls.length === 2);
  assert.deepEqual(calls[1].params.threadIds, [parentId]);
  peer.respond(calls[1], { chats: [{
    parentId, id: child, name: "Field notes", preview: "", storage: "attached",
    active: true, updatedAt: Math.floor(Date.now() / 1000),
  }] });
  await until(() => calls.length === 3);
  assert.equal(client.state.recentSideChats.get(parentId)[0].id, child);
  assert.deepEqual(new Set(calls[2].params.threadIds), new Set(rows.slice(1, -1).map(row => row.id)));
  peer.respond(calls[2], { chats: [] });
});

test("a temporary side shortcut follows its connection and vanishes on close during a pending refresh", async t => {
  const calls = [], fallback = sideResponses({ storage: "temporary" });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method !== "web/sideConversation/recent") return fallback(p, q);
    calls.push(q); return true;
  }, { singleThreadId: sideParent });
  await until(() => calls.length === 1);
  const chat = { parentId: sideParent, id: sideChild, storage: "temporary", active: false,
    updatedAt: Math.floor(Date.now() / 1000), name: null, preview: "A separate draft" };
  peer.respond(calls[0], { chats: [chat] });
  await setImmediate();
  assert.equal(client.state.recentSideChats.size, 0);
  await client.createSideChat(chat.preview);
  assert.equal(client.state.recentSideChats.get(sideParent)[0].id, sideChild);
  await until(() => calls.length === 2);
  peer.respond(calls[1], { chats: [chat] });
  await client.openMain();
  assert.equal(client.state.recentSideChats.get(sideParent)[0].preview, chat.preview);
  peer.notify("web/sideConversation/changed", { threadId: sideParent });
  await until(() => calls.length === 3);
  peer.notify("thread/closed", { threadId: sideChild });
  assert.equal(client.state.recentSideChats.size, 0);
  peer.respond(calls[2], { chats: [chat] });
  await until(() => calls.length === 4);
  peer.respond(calls[3], { chats: [chat] });
  await setImmediate();
  assert.equal(client.state.recentSideChats.size, 0);
});

test("the first confirmed prompt labels a side immediately and survives older reads", async t => {
  const fileName = 'Field notes, "東京".docx';
  const path = `/${"workspace/".repeat(26)}attachments/prompt-${"01".repeat(32)}/${fileName}`;
  for (const [storage, item, preview] of [
    ["temporary", user("first", "Editor context\n## My request for Codex:\n Ask about timing\r\nDetails"), "Ask about timing"],
    ["attached", { id: "first", type: "userMessage", content: [{ type: "image", url: "data:image/png;base64,AA==" }] }, "[Image]"],
    ["attached", user("first", `Attached file ${JSON.stringify(path)}`), fileName],
  ]) {
    const recent = [], lists = [], fallback = sideResponses({ storage });
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "web/sideConversation/recent") recent.push(q);
      else if (q.method === "web/sideConversation/list") lists.push(q);
      else if (q.method === "thread/resume" && q.params.threadId === sideChild)
        p.respond(q, { thread: row(sideChild, 12, storage === "temporary"
          ? { ephemeral: true, forkedFromId: sideParent } : { attachedToThreadId: sideParent }), initialTurnsPage: page() });
      else return fallback(p, q);
      return true;
    }, { singleThreadId: sideParent });
    await until(() => recent.length === 1);
    peer.respond(recent[0], { chats: [] });
    await client.createSideChat("Unconfirmed draft");
    const shortcut = () => client.state.recentSideChats.get(sideParent)?.[0];
    assert.equal(shortcut().preview, "");
    assert.equal(lists.length, 0);
    const scope = { threadId: sideChild, turnId: "new-side-turn" };
    peer.notify("turn/started", { ...scope, turn: turn(scope.turnId, [], "inProgress") });
    peer.notify("item/started", { ...scope, item: user("first", "Pending") });
    assert.equal(shortcut().preview, "");
    const before = peer.messages.length;
    peer.notify("item/completed", { ...scope, item });
    assert.equal(shortcut().preview, preview);
    assert.equal(shortcut().active, true);
    assert.equal(peer.messages.length, before);
    const roster = client.listSideChats();
    await until(() => lists.length === 1);
    peer.notify("item/completed", { ...scope, item: user("followup", "Later question") });
    peer.respond(lists[0], { storage, chats: [{ id: sideChild, name: null, preview: "" }] });
    await roster;
    await until(() => recent.length === 2);
    peer.respond(recent[1], { chats: [] });
    await client.openMain();
    assert.equal(shortcut().preview, preview);
    assert.equal(client.state.sideChats[0].preview, preview);
  }
});

test("archiving a listed sibling is scoped and a stale listing cannot put it back", async (t) => {
  const sibling = "00000000-0000-4000-8000-000000000104";
  const requests = [],
    lists = [],
    callbacks = [];
  const fallback = sideResponses();
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "web/sideConversation/list") lists.push(q);
      else if (q.method === "web/sideConversation/archive") requests.push(q);
      else return fallback(p, q);
      return true;
    },
    {
      singleThreadId: sideParent,
      initialSideId: sideChild,
      onSideArchived: (...ids) => callbacks.push(ids),
    },
  );
  await until(() => client.state.thread?.id === sideChild);
  const rows = {
    storage: "attached",
    chats: [{ id: sideChild }, { id: sibling }],
  };
  const catalog = client.listSideChats();
  peer.respond(lists.at(-1), rows);
  await catalog;
  await assert.rejects(client.archiveSideConversation(otherMain, sibling));
  await assert.rejects(client.archiveSideConversation(sideParent, sideParent));
  await assert.rejects(client.archiveSideConversation(sideParent, otherMain));
  assert.deepEqual(requests, []);
  const stale = client.listSideChats();
  const done = client.archiveSideConversation(sideParent, sibling);
  assert.equal(done, client.archiveSideConversation(sideParent, sibling));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].params, {
    threadId: sideParent,
    sideThreadId: sibling,
  });
  peer.respond(requests[0], {});
  assert.deepEqual(await done, {
    parentId: sideParent,
    sideId: sibling,
    returnedToMain: false,
  });
  peer.respond(lists.at(-1), rows);
  await stale;
  peer.notify("thread/archived", { threadId: sibling });
  assert.deepEqual(client.state.sideChats, [{ id: sideChild }]);
  assert.equal(client.state.thread.id, sideChild);
  assert.deepEqual(callbacks, []);
  await client.archiveSideConversation(sideParent, sibling);
  assert.equal(requests.length, 1);
  const recheck = client.listSideChats();
  peer.respond(lists.at(-1), rows);
  assert.deepEqual(await recheck, [{ id: sideChild }]);
  peer.notify("thread/unarchived", { threadId: sibling });
  const restored = client.listSideChats();
  peer.respond(lists.at(-1), rows);
  assert.deepEqual(await restored, rows.chats);
  assert(!peer.messages.some((q) => q.method === "thread/archive"));
});

test("only a fully attached archived side returns to main, once, for local and external notifications", async (t) => {
  for (const order of [
    "before reply",
    "after reply",
    "other client",
    "lost reply",
  ]) {
    let pending;
    const fallback = sideResponses(),
      callbacks = [];
    const { client, peer } = await fixture(
      t,
      (p, q) => {
        if (q.method === "web/sideConversation/archive") {
          pending = q;
          return true;
        }
        return fallback(p, q);
      },
      {
        singleThreadId: sideParent,
        initialSideId: sideChild,
        onSideArchived: (parent, child) =>
          callbacks.push([parent, child, client.state.selectedId]),
      },
    );
    await until(() => client.state.thread?.id === sideChild);
    const done =
      order === "other client"
        ? null
        : client.archiveSideConversation(sideParent, sideChild);
    const archived = () =>
      peer.notify("thread/archived", { threadId: sideChild });
    if (order !== "after reply") archived();
    if (pending) {
      if (order === "lost reply")
        peer.receive({
          id: pending.id,
          error: { message: "Response failed after confirmation" },
        });
      else peer.respond(pending, {});
      assert.deepEqual(await done, {
        parentId: sideParent,
        sideId: sideChild,
        returnedToMain: true,
      });
    }
    archived();
    await until(() => client.state.thread?.id === sideParent);
    assert.equal(client.state.activeTurnId, "main work");
    assert.deepEqual(callbacks, [[sideParent, sideChild, sideParent]]);
    assert.deepEqual(client.state.sideChats, []);
    assert.equal(
      peer.messages.filter(
        (q) =>
          q.method === "thread/resume" &&
          q.params.threadId === sideParent &&
          q.params.initialTurnsPage,
      ).length,
      1,
    );
    await assert.rejects(client.openThread(sideParent, sideChild), /archived/);
    assert.equal(client.state.selectedId, sideChild);
    assert.equal(client.state.thread, null);
    await assert.rejects(client.send("Old side draft"), /connect/);
  }
});

test("archiving an active side cannot supersede an ongoing switch to a sibling", async (t) => {
  const sibling = "00000000-0000-4000-8000-000000000104";
  let archive, open;
  const callbacks = [],
    fallback = sideResponses();
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "web/sideConversation/archive") archive = q;
      else if (
        q.method === "web/sideConversation/open" &&
        q.params.sideThreadId === sibling
      )
        open = q;
      else if (q.method === "thread/resume" && q.params.threadId === sibling)
        p.respond(q, {
          thread: row(sibling, 1, { attachedToThreadId: sideParent }),
          initialTurnsPage: page(),
        });
      else return fallback(p, q);
      return true;
    },
    { onSideArchived: (...ids) => callbacks.push(ids) },
  );
  await client.openThread(sideParent);
  await client.openSideChat(sideChild);
  const done = client.archiveSideConversation(sideParent, sideChild);
  const moving = client.openSideChat(sibling);
  await until(() => open);
  peer.notify("thread/archived", { threadId: sideChild });
  await assert.rejects(client.send("Old side draft"), /connect/);
  peer.respond(archive, {});
  assert.equal((await done).returnedToMain, false);
  peer.respond(open, { threadId: sibling, storage: "attached" });
  assert.equal(await moving, sibling);
  assert.equal(client.state.thread.id, sibling);
  assert.equal(client.state.sideError, null);
  assert.deepEqual(callbacks, []);
});

test("an archive that races the first list stays hidden and read-only sessions cannot archive sides", async (t) => {
  let list;
  const fallback = sideResponses(),
    { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "web/sideConversation/list") list = q;
      else if (q.method === "thread/resume")
        p.respond(q, {
          thread: row(sideParent, 1, { canAcceptDirectInput: false }),
          initialTurnsPage: page(),
        });
      else return fallback(p, q);
      return true;
    });
  await client.openThread(sideParent);
  const listing = client.listSideChats();
  peer.notify("thread/archived", { threadId: sideChild });
  peer.respond(list, {
    storage: "attached",
    chats: [{ id: sideChild }, { id: otherMain }],
  });
  assert.deepEqual(await listing, [{ id: otherMain }]);
  await assert.rejects(
    client.archiveSideConversation(sideParent, otherMain),
    /read-only/,
  );
  assert(
    !peer.messages.some(
      (q) =>
        q.method === "thread/archive" ||
        q.method === "web/sideConversation/archive",
    ),
  );
});

test("unconfirmed archives keep the side and never act on a different selected parent", async (t) => {
  const fallback = sideResponses(),
    archives = [],
    callbacks = [];
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "web/sideConversation/archive") {
        archives.push(q);
        return true;
      }
      return fallback(p, q);
    },
    { onSideArchived: (...ids) => callbacks.push(ids) },
  );
  await client.openThread(sideParent);
  await client.openSideChat(sideChild);
  const first = client.archiveSideConversation(sideParent, sideChild);
  peer.receive({
    id: archives.at(-1).id,
    error: { message: "Archive unavailable" },
  });
  await assert.rejects(first, /unavailable/);
  assert.equal(client.state.thread.id, sideChild);
  assert.equal(client.state.sideChats[0].id, sideChild);
  const switched = client.archiveSideConversation(sideParent, sideChild);
  await client.openThread(otherMain);
  peer.respond(archives.at(-1), {});
  assert.equal((await switched).returnedToMain, false);
  peer.notify("thread/archived", { threadId: sideChild });
  assert.equal(client.state.thread.id, otherMain);
  assert.deepEqual(client.state.sideChats, []);
  assert.deepEqual(callbacks, []);
  await assert.rejects(client.archiveSideConversation(sideParent, sideChild));
  await client.openThread(sideParent);
  await client.openSideChat(sideChild);
  const disconnected = client.archiveSideConversation(sideParent, sideChild);
  peer.close();
  await assert.rejects(disconnected, /Connection closed/);
  assert.deepEqual(callbacks, []);
  assert(!peer.messages.some((q) => q.method === "thread/archive"));
});

test("incoming removals keep deleted and unconfirmed children locked; temporary sides cannot be archived", async (t) => {
  for (const mode of ["unconfirmed", "deleted", "temporary"]) {
    let resume;
    const callbacks = [],
      fallback = sideResponses({
        storage: mode === "temporary" ? "temporary" : "attached",
      });
    const { client, peer } = await fixture(
      t,
      (p, q) => {
        if (
          mode === "unconfirmed" &&
          q.method === "web/sideConversation/open"
        ) {
          resume = q;
          return true;
        }
        return fallback(p, q);
      },
      { onSideArchived: (...ids) => callbacks.push(ids) },
    );
    await client.openThread(sideParent);
    const opening = client.openThread(sideParent, sideChild);
    if (mode === "unconfirmed") {
      await until(() => resume);
      peer.notify("thread/archived", { threadId: sideChild });
      peer.respond(resume, { threadId: sideChild, storage: "attached" });
      await assert.rejects(opening, /changed/);
    } else {
      await opening;
      if (mode === "temporary") {
        await assert.rejects(
          client.archiveSideConversation(sideParent, sideChild),
          /saved/,
        );
        await assert.rejects(client.archiveSession(), /saved/);
      } else peer.notify("thread/deleted", { threadId: sideChild });
    }
    assert.deepEqual(callbacks, []);
    assert.equal(client.state.selectedId, sideChild);
    assert(
      !peer.messages.some((q) =>
        ["web/sideConversation/archive", "thread/archive"].includes(q.method),
      ),
    );
    if (mode !== "temporary") assert.equal(client.state.thread, null);
  }
});

test("main and side use separate snapshots, writers and pending requests", async (t) => {
  const { client, peer } = await fixture(t, sideResponses());
  await client.openThread(sideParent);
  assert.equal(client.state.activeTurnId, "main work");
  assert.equal(client.state.mainId, sideParent);
  assert.equal((await client.listSideChats())[0].id, sideChild);
  const joined = client.createSideChat("Ask about this", [
    "data:image/png;base64,YQ==",
  ]);
  assert.equal(
    joined,
    client.createSideChat("Ask about this", ["data:image/png;base64,YQ=="]),
  );
  await assert.rejects(
    client.createSideChat("A different prompt"),
    /Wait for the side/,
  );
  assert.equal(await joined, sideChild);
  assert.equal(client.state.mainId, sideParent);
  assert.equal(client.state.mainThread.name, "Main");
  assert.equal(client.state.thread.id, sideChild);
  assert.equal(client.state.turns[0].items[0].id, "side-prompt");
  assert.equal(client.state.sideStorage, "attached");
  const created = peer.messages.filter(
    (q) => q.method === "web/sideConversation/open",
  );
  assert.deepEqual(
    created.map((q) => q.params),
    [{ threadId: sideParent, mode: "new" }],
  );
  const deliveries = peer.messages.filter((q) => q.method === "turn/start");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].params.threadId, sideChild);
  assert.deepEqual(
    deliveries[0].params.input.map((x) => x.type),
    ["text", "image"],
  );
  for (const id of [sideParent, sideChild]) {
    peer.notify("item/agentMessage/delta", {
      threadId: id,
      turnId: "side work",
      itemId: id,
      delta: id === sideParent ? "Parent only" : "Side only",
    });
    peer.receive({
      id: `ask-${id}`,
      method: "item/tool/requestUserInput",
      params: { threadId: id },
    });
  }
  assert.deepEqual(
    client.state.requests.map((q) => q.params.threadId),
    [sideChild],
  );
  assert.deepEqual(
    client.state.turns[0].items.map((x) => x.id),
    ["side-prompt", sideChild],
  );
  peer.notify("thread/status/changed", {
    threadId: sideParent,
    status: { type: "active", activeFlags: ["waitingOnApproval"] },
  });
  assert.deepEqual(client.state.mainThread.status.activeFlags, [
    "waitingOnApproval",
  ]);
  await client.openMain();
  assert.equal(client.state.thread.id, sideParent);
  assert.equal(client.state.activeTurnId, "main work");
  assert.equal(client.state.requests.length, 0);
  assert.equal(client.state.sideChats[0].id, sideChild);
  assert.equal(
    peer.messages.filter((q) => q.method === "turn/interrupt").length,
    0,
  );
  await client.openThread(otherMain);
  assert.equal(client.state.mainId, otherMain);
  assert.deepEqual(client.state.sideChats, []);
});

test("a warm saved side resumes on the selected socket before releasing its parent", async t => {
  const fallback = sideResponses();
  const recent = [];
  let offered;
  const {client,peer} = await fixture(t,(p,q) => {
    if (q.method === "initialize") p.respond(q,{userAgent:"codex/0.181.0",webSideResume:true});
    else if (q.method === "web/sideConversation/recent") recent.push(q);
    else if (q.method === "web/sideConversation/resume") offered=q;
    else return fallback(p,q);
    return true;
  });
  await client.openThread(sideParent);
  await until(() => recent.length === 1);
  peer.respond(recent[0], { chats: [{ parentId: sideParent, id: sideChild, name: "Side",
    preview: "", active: false, updatedAt: Math.floor(Date.now()/1000), storage: "attached" }] });
  await until(() => client.state.recentSideChats.get(sideParent)?.[0].id === sideChild);
  const start=peer.messages.length;
  const opening=client.openSideChat(sideChild);
  await until(() => offered);
  assert.deepEqual(offered.params,{threadId:sideParent,sideThreadId:sideChild,projectItems:true});
  assert.equal(client.state.selectedId,sideParent);
  assert(!peer.messages.slice(start).some(q=>q.method==="thread/unsubscribe"));
  peer.notify("web/sideConversation/attaching",{requestId:offered.id,threadId:sideParent,sideThreadId:sideChild});
  const child=row(sideChild,2,{attachedToThreadId:sideParent,canAcceptDirectInput:true});
  peer.respond(offered,{thread:child,initialTurnsPage:page([{id:"fresh",status:"inProgress",items:[]}])});
  peer.notify("item/agentMessage/delta",{threadId:sideChild,turnId:"fresh",itemId:"reply",delta:"live side reply"});
  assert.equal(await opening,sideChild);
  assert.equal(client.state.selectedId,sideChild);
  assert.equal(client.state.mainId,sideParent);
  assert.equal(client.state.thread.canAcceptDirectInput,true);
  assert.equal(recent.length, 1);
  assert.equal(client.state.turns[0].items[0].text,"live side reply");
  assert(!peer.messages.slice(start).some(q=>q.method==="thread/resume" || q.method==="web/sideConversation/open"));
  assert.deepEqual(peer.messages.slice(start).filter(q=>q.method==="thread/unsubscribe").map(q=>q.params.threadId),[sideParent]);
  await client.openMain();
  offered=null;
  const back=peer.messages.length;
  const fromHistory=client.openThread(sideParent,sideChild);
  await until(()=>offered);
  peer.notify("web/sideConversation/attaching",{requestId:offered.id,threadId:sideParent,sideThreadId:sideChild});
  peer.respond(offered,{thread:child,initialTurnsPage:page()});
  await fromHistory;
  assert.equal(client.state.selectedId,sideChild);
  assert(!peer.messages.slice(back).some(q=>q.method==="thread/resume" && q.params.threadId===sideParent));
});

test("a rejected warm side never reads an unverified transcript or releases the parent", async t => {
  const fallback=sideResponses();
  let offered;
  const {client,peer}=await fixture(t,(p,q)=>{
    if(q.method==="initialize") p.respond(q,{userAgent:"codex/0.181.0",webSideResume:true});
    else if(q.method==="web/sideConversation/resume") offered=q;
    else return fallback(p,q);
    return true;
  });
  await client.openThread(sideParent);
  const start=peer.messages.length;
  const opening=client.openSideChat(sideChild);
  await until(()=>offered);
  peer.receive({id:offered.id,error:{message:"This side conversation is no longer available."}});
  await assert.rejects(opening,/no longer available/);
  assert.equal(client.state.selectedId,sideParent);
  assert.equal(client.state.thread?.canAcceptDirectInput,true);
  assert(!peer.messages.slice(start).some(q=>q.method==="thread/unsubscribe" ||
    q.params?.threadId===sideChild && ["thread/read","thread/turns/list","thread/resume"].includes(q.method)));
});

test("a verified side with an external writer stays readable, and a late open cannot replace another selection", async t => {
  const fallback=sideResponses();
  let offered;
  const {client,peer}=await fixture(t,(p,q)=>{
    if (q.method==="initialize") p.respond(q,{userAgent:"codex/0.181.0",webSideResume:true});
    else if (q.method==="web/sideConversation/resume") offered=q;
    else if (q.method==="thread/turns/list" && q.params.threadId===sideChild) p.respond(q,page());
    else return fallback(p,q);
    return true;
  });
  await client.openThread(sideParent);
  const opening=client.openSideChat(sideChild);
  await until(()=>offered);
  const signal=()=>peer.notify("web/sideConversation/attaching",{requestId:offered.id,threadId:sideParent,sideThreadId:sideChild});
  signal();
  peer.receive({id:offered.id,error:{code:-32600,message:`thread ${sideChild} already has an active writer`}});
  assert.equal(await opening,sideChild);
  assert.equal(client.state.thread.canAcceptDirectInput,false);
  assert.match(client.state.error,/read-only/);
  await client.openMain();
  offered=null;
  const changing=client.openSideChat(sideChild);
  await until(()=>offered);
  await client.openThread(otherMain);
  signal();
  peer.respond(offered,{thread:row(sideChild,2,{attachedToThreadId:sideParent}),initialTurnsPage:page()});
  await assert.rejects(changing,/selection changed/);
  assert.equal(client.state.thread.id,otherMain);
});

test("a recent catalog side reuses its verified loaded parent and acquires the child writer", async t => {
  const parent = row(sideParent, 1, { ephemeral:false, canAcceptDirectInput:true });
  const fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent:"codex/0.181.0", webSideLinkOpen:true });
    else if (q.method === "thread/loaded/list") p.respond(q, page([sideParent]));
    else if (q.method === "thread/list") p.respond(q, { ...page(q.params.sectionId ? [] : [parent]), readStates:{} });
    else if (q.method === "web/sideConversation/recent")
      p.respond(q, { chats:[{ id:sideChild, parentId:sideParent, name:"Side", preview:"", active:true,
        updatedAt:Math.floor(Date.now()/1000), storage:"attached" }] });
    else if (q.method === "web/catalog/linkedSide") p.respond(q, { side:{ id:sideChild, attachedToThreadId:sideParent, parentThread:parent } });
    else return fallback(p, q);
    return true;
  });
  await until(() => client.catalogSessionById(sideParent) && client.state.recentSideChats.get(sideParent)?.some(x => x.id === sideChild));
  const start = peer.messages.length;
  await client.openThread(sideParent, sideChild);
  assert.equal(client.state.thread.id, sideChild);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.equal(client.state.mainThread.id, sideParent);
  assert.deepEqual(peer.messages.slice(start).filter(q => q.method === "thread/resume").map(q => q.params.threadId), [sideChild]);
});

test("opening an attached side loads its shortcuts alongside the child from one verified parent page", async t => {
  const parent = row(sideParent, 1, { canAcceptDirectInput: true, ephemeral: false });
  const fallback = sideResponses();
  for (const recentFirst of [true, false]) {
    const recent = [];
    let link, resume;
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "initialize") p.respond(q, { userAgent:"codex/0.181.0", webSideLinkOpen:true });
      else if (q.method === "web/catalog/linkedSide") link = q;
      else if (q.method === "web/sideConversation/recent") recent.push(q);
      else if (q.method === "thread/resume" && q.params.threadId === sideChild) resume = q;
      else return fallback(p, q);
      return true;
    }, {singleThreadId:sideParent, initialSideId:sideChild});
    await until(() => link);
    assert.equal(recent.length, 0);
    peer.respond(link, { side:{ id:sideChild, attachedToThreadId:sideParent, parentThread:parent } });
    await until(() => resume);
    assert.deepEqual(recent.map(q => q.params), [{ threadIds:[sideParent] }]);
    const summary = () => peer.respond(recent[0], { chats:[{id:sideChild, parentId:sideParent, storage:"attached",
      name:"Recent side", preview:"", updatedAt:Math.floor(Date.now() / 1000), active:true}] });
    if (recentFirst) {
      summary();
      await until(() => client.state.recentSideChats.get(sideParent)?.[0]?.id === sideChild);
      assert.equal(client.state.loadingThread, true);
    }
    fallback(peer, resume);
    await until(() => client.state.thread?.id === sideChild && !client.state.creatingSide);
    if (!recentFirst) {
      summary();
      await until(() => client.state.recentSideChats.get(sideParent)?.[0]?.id === sideChild);
    }
    assert.equal(recent.length, 1);
    assert.equal(client.state.thread.canAcceptDirectInput, true);
    client.close();
  }
});

test("a direct side link uses the verified parent or resumes it when the lookup lacks a usable parent", async t => {
  const parent = row(sideParent, 1, {canAcceptDirectInput:true, ephemeral:false});
  const stored = {...parent, source:"cli", status:{type:"notLoaded"}, canAcceptDirectInput:null};
  const build = "c".repeat(40);
  for (const [attachedToThreadId, parentThread, reusesParent, matching] of [
    [sideParent, parent, true],
    [sideParent, undefined, false],
    [sideParent, stored, false],
    [sideParent, stored, true, true],
    [sideParent, {...stored, source:{subAgent:{thread_spawn:{}}}}, false, true],
    [sideParent, {...stored, historyMode:"legacy"}, false, true],
    [otherMain, parent, false],
  ]) {
    let verify, resume, switched = false;
    const fallback = sideResponses();
    const {client, peer} = await fixture(t, (p,q) => {
      if (q.method === "initialize") {
        assert.equal(q.params.webSideLinkOpen, true);
        p.respond(q, {userAgent:"codex/0.181.0",webSideLinkOpen:true,buildCommit:build,webServerBuildCommit:matching ? build : null});
      } else if (q.method === "thread/resume" && q.params.threadId === sideParent) resume=q;
      else if (q.method === "web/catalog/linkedSide") verify=q;
      else {
        if (q.method === "web/sideConversation/open") switched=true;
        return fallback(p,q);
      }
      return true;
    }, {singleThreadId:sideParent,initialSideId:sideChild});
    await until(() => verify);
    assert.deepEqual(verify.params, {threadId:sideParent,sideThreadId:sideChild,forOpen:true});
    assert(!peer.messages.some(q => q.method === "thread/resume"));
    peer.respond(verify, {side:{id:sideChild,attachedToThreadId,parentThread}});
    if (!reusesParent) {
      await until(() => resume);
      assert.deepEqual(resume.params, {threadId:sideParent,excludeTurns:true});
      assert(!peer.messages.some(q => q.method === "thread/resume" && q.params.threadId === sideChild));
      peer.respond(resume, {thread:parent});
    }
    await until(() => client.state.thread?.id === sideChild);
    assert.equal(Boolean(resume), !reusesParent);
    assert.equal(switched, attachedToThreadId !== sideParent);
    assert.equal(client.state.sideStorage, "attached");
    assert.equal(client.state.mainThread.id, sideParent);
  }
});

test("a read-only parent opens only a currently verified saved side", async t => {
  const fallback = sideResponses();
  let found, lookup;
  const {client, peer} = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, {userAgent:"codex/0.181.0",webSideLinkOpen:true});
    else if (q.method === "thread/resume" && q.params.threadId === sideParent)
      p.receive({id:q.id,error:{code:-32000,message:`thread ${sideParent} already has an active writer`}});
    else if (q.method === "web/catalog/linkedSide") {
      lookup = q;
      p.respond(q, {side:{id:sideChild,attachedToThreadId:found ? sideParent : otherMain}});
    } else return fallback(p, q);
    return true;
  }, {singleThreadId:sideParent});
  await until(() => client.state.thread?.id === sideParent && !client.state.loadingThread);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  const start = peer.messages.length;
  await assert.rejects(client.openSideChat(sideChild), /unavailable/);
  assert.equal(client.state.thread.id, sideParent);
  found = true;
  await client.openSideChat(sideChild);
  assert.deepEqual(lookup.params, {threadId:sideParent,sideThreadId:sideChild,forOpen:true});
  assert.equal(client.state.thread.id, sideChild);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  const messages = peer.messages.slice(start);
  assert.deepEqual(messages.filter(q => q.method === "thread/resume").map(q => q.params.threadId), [sideChild]);
  assert(!messages.some(q => q.method === "web/sideConversation/open"));
});

test("a read-only attached side can open a verified sibling", async t => {
  const sibling = "00000000-0000-4000-8000-000000000104";
  const fallback = sideResponses();
  let verifiedParent = otherMain;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, {userAgent: "codex/0.181.0", webSideResume: true, webSideLinkOpen: true});
    else if (q.method === "web/sideConversation/resume") {
      assert.equal(q.params.sideThreadId, sideChild);
      p.notify("web/sideConversation/attaching", {requestId:q.id, threadId:sideParent, sideThreadId:sideChild});
      p.receive({id:q.id, error:{code:-32600, message:`thread ${sideChild} already has an active writer`}});
    } else if (q.method === "thread/turns/list" && q.params.threadId === sideChild) p.respond(q, page());
    else if (q.method === "web/catalog/linkedSide") {
      assert.deepEqual(q.params, {threadId:sideParent, sideThreadId:sibling, forOpen:true});
      p.respond(q, {side:{id:sibling, attachedToThreadId:verifiedParent}});
    } else if (q.method === "thread/resume" && q.params.threadId === sibling)
      p.respond(q, {thread:row(sibling, 3, {attachedToThreadId:sideParent, canAcceptDirectInput:true}), initialTurnsPage:page()});
    else return fallback(p, q);
    return true;
  });
  await client.openThread(sideParent);
  await client.openSideChat(sideChild);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  const start = peer.messages.length;
  await assert.rejects(client.openSideChat(sibling), /unavailable/);
  assert.equal(client.state.selectedId, sideChild);
  verifiedParent = sideParent;
  await client.openSideChat(sibling);
  assert.equal(client.state.mainId, sideParent);
  assert.equal(client.state.thread.id, sibling);
  assert.equal(client.state.thread.canAcceptDirectInput, true);
  assert.deepEqual(peer.messages.slice(start).filter(q => q.method === "thread/resume").map(q => q.params.threadId), [sibling]);
  assert(!peer.messages.slice(start).some(q => q.method === "web/sideConversation/open"));
});

test("an outstanding saved-side lookup cannot open a new selection", async t => {
  let verify;
  const fallback = sideResponses();
  const {client,peer} = await fixture(t,(p,q) => {
    if (q.method === "initialize") p.respond(q,{userAgent:"codex/0.181.0",webSideLinkOpen:true});
    else if (q.method === "web/catalog/linkedSide") verify=q;
    else return fallback(p,q);
    return true;
  });
  const opening=client.openThread(sideParent,sideChild);
  await until(() => verify);
  await client.openThread(otherMain);
  const start=peer.messages.length;
  peer.respond(verify,{side:null});
  await assert.rejects(opening,/selection changed/i);
  assert.equal(client.state.selectedId,otherMain);
  assert(!peer.messages.slice(start).some(q => q.method === "web/sideConversation/open" || q.method === "thread/resume"));
});

test("focused side links resolve the correct parent before native resume and never fall back to a writable main", async (t) => {
  const handler = sideResponses({ wrongParent: true });
  const { client, peer } = await fixture(t, handler, {
    singleThreadId: sideParent,
    initialSideId: sideChild,
  });
  await until(() => client.state.sideError);
  assert.equal(client.state.selectedId, sideChild);
  assert.equal(client.state.thread, null);
  assert.equal(client.state.mainThread.id, sideParent);
  assert.deepEqual(
    peer.messages.find((q) => q.method === "thread/resume").params,
    { threadId: sideParent, excludeTurns: true },
  );
  assert.deepEqual(
    peer.messages
      .filter((q) => q.method === "thread/resume")
      .map((q) => q.params.threadId),
    [sideParent, sideChild],
  );
  assert.equal(
    peer.messages.filter((q) => q.method === "thread/turns/list").length,
    0,
  );
  await assert.rejects(client.send("Should stay here"), /connect/);
  await assert.rejects(client.openThread(otherMain, sideChild), /limited/);
  await client.openMain();
  assert.equal(client.state.thread.id, sideParent);
  await client.send("Main input");
  assert.equal(peer.messages.at(-1).params.threadId, sideParent);
});

test("a side restored after reconnect revalidates the same parent and retains native focus scope", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { client, peer, peers } = await fixture(t, sideResponses(), {
    singleThreadId: sideParent,
    initialSideId: sideChild,
  });
  await until(() => client.state.thread?.id === sideChild);
  for (const q of peer.messages)
    assert(!["thread/list", "thread/loaded/list"].includes(q.method));
  await assert.rejects(client.renameSession("bad", otherMain), /limited/);
  peer.close();
  t.mock.timers.tick(2000);
  await until(
    () =>
      peers.length === 2 &&
      client.state.thread?.id === sideChild &&
      !client.state.loadingThread,
  );
  const next = peers[1].messages;
  assert.equal(
    next.filter((q) => q.method === "web/sideConversation/open").length,
    1,
  );
  assert.deepEqual(
    next
      .filter((q) => q.method === "thread/resume")
      .map((q) => q.params.threadId),
    [sideParent, sideChild],
  );
  peers[1].notify("thread/archived", { threadId: sideParent });
  assert.equal(client.state.thread, null);
  assert.match(client.state.sessionUnavailable, /archived/);
  await assert.rejects(client.send("stale"), /archived/);
});

test("a pending side open cannot redirect a subsequent main selection or deliver its prompt", async (t) => {
  let pending;
  const fallback = sideResponses();
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "web/sideConversation/open") {
      pending = q;
      return true;
    }
    return fallback(p, q);
  });
  await client.openThread(sideParent);
  const opening = client.createSideChat("For the original side only");
  await until(() => pending);
  await client.openThread(otherMain);
  peer.respond(pending, { threadId: sideChild, storage: "attached" });
  await assert.rejects(opening, /selection changed/);
  assert.equal(client.state.mainId, otherMain);
  assert.equal(client.state.thread.id, otherMain);
  assert.deepEqual(client.state.sideChats, []);
  assert.equal(
    peer.messages.filter((q) => q.method === "turn/start").length,
    0,
  );
});

test("the bridge can reuse a temporary side; a new question queues behind existing work", async (t) => {
  const { client, peer } = await fixture(
    t,
    sideResponses({ storage: "temporary", busySide: true }),
  );
  await client.openThread(sideParent);
  await client.createSideChat("Follow-up");
  assert.equal(client.state.sideStorage, "temporary");
  const addition = peer.messages.find((q) => q.method === "thread/queue/add");
  assert.equal(addition.params.threadId, sideChild);
  assert.equal(addition.params.input[0].text, "Follow-up");
  assert(!peer.messages.some((q) => q.method === "turn/steer"));
  await client.openMain();
  await client.openSideChat(sideChild);
  assert.equal(client.state.turns[0].items[0].id, "side-prompt");
});

test("an unverified or externally removed side never becomes a writable main", async (t) => {
  for (const fixed of [false, true]) {
    let authorization;
    const fallback = sideResponses();
    const { client, peer } = await fixture(
      t,
      (p, q) => {
        if (q.method === "web/sideConversation/open") {
          authorization = q;
          return true;
        }
        return fallback(p, q);
      },
      fixed ? { singleThreadId: sideParent } : {},
    );
    const attach = client.openThread(sideParent, sideChild);
    await until(() => authorization);
    const question = (id) =>
      peer.receive({
        id,
        method: "item/tool/requestUserInput",
        params: { threadId: sideChild },
      });
    async function locked() {
      const before = peer.messages.length;
      await assert.rejects(client.renameSession("Name"));
      await assert.rejects(client.setPinned(true));
      await assert.rejects(client.archiveSession());
      await assert.rejects(client.send("Visible but unverified"));
      await assert.rejects(client.answer("foreign-request", {}));
      assert.equal(peer.messages.length, before);
      assert.equal(client.state.thread, null);
      assert.equal(client.state.selectedId, sideChild);
      assert.deepEqual(client.state.requests, []);
    }
    question("foreign-request");
    await locked();
    peer.respond(authorization, { threadId: sideChild, storage: "attached" });
    await attach;
    question("valid-request");
    assert.deepEqual(
      client.state.requests.map((r) => r.id),
      ["valid-request"],
    );
    const openMainCount = () =>
      peer.messages.filter(
        (q) => q.method === "thread/resume" && q.params.threadId === sideParent,
      ).length;
    const before = openMainCount();
    peer.notify("thread/deleted", { threadId: sideChild });
    question("foreign-request");
    await locked();
    assert.equal(openMainCount(), before);
    assert.match(client.state.sideError, /deleted/);
    await client.openMain();
    assert.equal(client.state.selectedId, sideParent);
    await client.send("This is the main draft");
    assert.equal(peer.messages.at(-1).params.threadId, sideParent);
  }
});

test("unconfirmed temporary side drafts follow their original owner through hidden delivery and disconnect", async (t) => {
  const events = [];
  let queued = [];
  const fallback = sideResponses({ storage: "temporary", busySide: true });
  const { client, peer } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/queue/list") {
        p.respond(q, page(queued));
        return true;
      }
      if (q.method === "thread/queue/add") {
        const entry = {
          id: q.params.clientUserMessageId,
          input: q.params.input,
        };
        queued.push(entry);
        p.respond(q, { queuedSubmission: entry });
        p.notify("thread/queue/changed", { threadId: q.params.threadId });
        return true;
      }
      if (q.method === "thread/queue/delete") {
        const before = queued.length;
        queued = queued.filter((row) => row.id !== q.params.queuedSubmissionId);
        p.respond(q, { deleted: queued.length !== before });
        return true;
      }
      return fallback(p, q);
    },
    { onSideDraft: (event) => events.push(event) },
  );
  await client.openThread(sideParent);
  await client.createSideChat("Queued question", [
    "data:image/png;base64,Yg==",
  ]);
  const first = events[0];
  assert.equal(first.mainId, sideParent);
  assert.equal(first.sideId, sideChild);
  assert.deepEqual(first.images, ["data:image/png;base64,Yg=="]);
  assert.equal(first.status, "queued");
  const restoredPart = {
    type: "mention",
    name: "README",
    path: "/fixture/README.md",
  };
  await client.queue("Remove this one", [restoredPart]);
  const removed = events.at(-1).id;
  await until(() => client.state.queued.some((item) => item.id === removed));
  assert.equal(events.at(-1).images[0], restoredPart);
  assert.deepEqual(await client.removeQueued(removed, sideChild), {
    threadId: sideChild,
    queuedSubmissionId: removed,
    input: [
      { type: "text", text: "Remove this one", text_elements: [] },
      restoredPart,
    ],
  });
  assert.equal(events.at(-1).status, "settled");
  await client.queue("Survives loss");
  const lost = events.at(-1).id;
  await client.openMain();
  peer.notify("web/sideConversation/queuedResult", {
    threadId: otherMain,
    id: first.id,
    accepted: true,
  });
  assert.equal(events.filter((e) => e.id === first.id).length, 1);
  peer.notify("web/sideConversation/queuedResult", {
    threadId: sideChild,
    id: first.id,
    accepted: true,
  });
  assert.equal(events.at(-1).status, "settled");
  peer.close();
  assert.deepEqual(
    events
      .filter((e) => e.id === lost)
      .map((e) => [e.status, e.text, e.mainId, e.sideId]),
    [
      ["queued", "Survives loss", sideParent, sideChild],
      ["recover", "Survives loss", sideParent, sideChild],
    ],
  );
  assert.equal(events.filter((e) => e.status === "recover").length, 1);
});

test("author filters use a compatible item read when an older web gateway declines image references", async (t) => {
  const hits = ["first", "second"].map((turnId) => ({ turnId, itemId: "u" }));
  const reads = [];
  let error = { code: -32601, message: "Unsupported browser request" },
    held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { userAgent: "test/0.178.0" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([
          turn("latest", [user("latest-user", "Latest")]),
        ]),
      });
    else if (q.method === "thread/searchOccurrences") p.respond(q, page(hits));
    else if (q.method === "thread/items/read") {
      reads.push(q.params);
      if (q.params.deferImages && !error) held = q;
      else if (q.params.deferImages) p.receive({ id: q.id, error });
      else
        p.respond(q, {
          data: [{ turnId: q.params.turnId, item: user("u", "Text") }],
        });
    } else return false;
    return true;
  });
  await client.openThread("one");
  const params = (turnId) => ({ threadId: "one", turnId, itemIds: ["u"] });
  const search = () =>
    client.searchMessages("one", "Text", null, "userMessage");
  assert.deepEqual((await search()).data, hits);
  assert.deepEqual(reads, [
    { ...params("first"), deferImages: true },
    params("first"),
    params("second"),
  ]);

  reads.length = 0;
  error = {
    code: -32602,
    message: "Open the session before searching its messages.",
  };
  await assert.rejects(search(), /Open the session/);
  assert.equal(reads.length, 1);

  reads.length = 0;
  error = null;
  const abandoned = search();
  await until(() => held);
  await client.openThread("two");
  peer.receive({
    id: held.id,
    error: { code: -32601, message: "Unsupported browser request" },
  });
  await assert.rejects(abandoned, /session changed/);
  assert.equal(reads.length, 1);
});

test("scopes indexed search to an author and uses the role on each reported hit", async (t) => {
  const answer = { turnId: "early", itemId: "answer", role: "assistant" };
  const prompt = { turnId: "early", itemId: "prompt", role: "user" };
  let supportsRole = true;
  const searches = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("one"), initialTurnsPage: page() });
    else if (q.method === "thread/searchOccurrences") {
      searches.push(q.params);
      if (!supportsRole && q.params.role)
        p.receive({ id: q.id, error: { code: -32601, message: "Unsupported browser request" } });
      else p.respond(q, page(q.params.role === "assistant" ? [answer] : [prompt, answer]));
    } else return false;
    return true;
  });
  await client.openThread("one");
  const search = (role, cursor = null) => client.searchMessages("one", "blue", cursor, role);
  assert.deepEqual((await search("all")).data, [prompt, answer]);
  assert.deepEqual((await search("agentMessage", "after")).data, [answer]);
  assert.deepEqual(searches[1], { threadId: "one", searchTerm: "blue", cursor: "after", limit: 25, role: "assistant" });

  supportsRole = false;
  assert.deepEqual((await search("userMessage")).data, [prompt]);
  assert.deepEqual((await search("agentMessage")).data, [answer]);
  assert.deepEqual(searches.map(q => q.role), [undefined, "assistant", "user", undefined, undefined]);
  assert.ok(!peer.messages.some(q => q.method === "thread/items/read"));
});

test("an unsupported search role leaves turn scoping available", async (t) => {
  const requests = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, { thread: row("one"), initialTurnsPage: page() });
    else if (q.method === "thread/searchOccurrences") {
      const { turnId, role } = q.params;
      requests.push([turnId, role]);
      if (role) p.receive({ id: q.id, error: { code: -32601, message: "Unsupported browser request" } });
      else p.respond(q, { ...page(), appliedTurnId: turnId });
    } else return false;
    return true;
  });
  await client.openThread("one");
  const search = role => client.searchMessages("one", "blue", null, role, undefined, "selected");
  await search("agentMessage");
  await search("all");
  assert.deepEqual(requests, [
    ["selected", "assistant"], [undefined, "assistant"], [undefined, undefined], ["selected", undefined],
  ]);
});

test("canceling a message search stops pending author lookups", async (t) => {
  const hit = { turnId: "previous", itemId: "answer" };
  let search, lookup;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      assert.equal(q.params.webItemTypes, true);
      p.respond(q, { userAgent: "test/0.174.0", webItemTypes: true });
    } else if (q.method === "thread/resume")
      p.respond(q, { thread: row("one"), initialTurnsPage: page() });
    else if (q.method === "thread/searchOccurrences") search = q;
    else if (q.method === "thread/items/read") lookup = q;
    else return false;
    return true;
  });
  await client.openThread("one");
  for (const cancelLookup of [false, true]) {
    search = lookup = null;
    const pending = client.searchMessages("one", "blue", null, "agentMessage");
    await until(() => search);
    const hits = page([hit, { ...hit, turnId: "earlier" }]);
    if (cancelLookup) {
      peer.respond(search, hits);
      await until(() => lookup);
      assert.deepEqual(lookup.params, {
        threadId: "one", turnId: "previous", itemIds: ["answer"], webItemTypes: true,
      });
    }
    client.cancelSavedSearches();
    await assert.rejects(pending, { name: "AbortError" });
    if (cancelLookup) peer.respond(lookup, { data: [] });
    else peer.respond(search, hits);
  }
  assert.equal(peer.messages.filter(q => q.method === "thread/items/read").length, 1);
});

test("legacy search uses the exact attempt for a saved message and its deferred output", async (t) => {
  const id = "reused", itemId = "answer";
  const attempt = name => ({...turn(id, [
    user("prompt", name), assistant(itemId, "Same reply"),
    {type:"commandExecution", id:"tool", webOutputDeferred:true, completedAtMs:2},
  ]), startedAt: 1});
  const turns = new Map(["north", "east", "west"].map(name => [name, attempt(name)]));
  const hit = turnCursor => ({turnId:id, itemId, turnCursor, role:"assistant",
    snippet:"Same reply", snippetMatchRange:{start:0,end:4}});
  const hits = [...turns.keys()].map(hit);
  let echo = true;
  const {client, peer} = await fixture(t, (p,q) => {
    const args = q.params;
    if (q.method === "initialize") p.respond(q,{userAgent:"test/0.179.0"});
    else if (q.method === "thread/resume")
      p.respond(q,{thread:row("one",1,{historyMode:"legacy"}), initialTurnsPage:{
        ...page([turns.get("west"),turn("middle"),turns.get("east")],"older"),backwardsCursor:"west",
      }});
    else if (q.method === "thread/searchOccurrences") p.respond(q,page(hits));
    else if (q.method === "thread/turns/list") {
      if (args.cursor === "older") {
        p.respond(q, {...page([attempt("south")], "earlier"), backwardsCursor: "south"});
      } else if (args.cursor === "earlier") {
        p.respond(q, {...page([turn("island"), turns.get("north")], "remaining"), backwardsCursor: "island"});
      } else if (args.webToolOutput?.itemIds) {
        assert.equal(args.cursor,"north");
        assert.equal(args.limit,1);
        p.respond(q,{matchedTurn:true,data:[{turnId:id,item:{
          ...turns.get("north").items[2],aggregatedOutput:"Northern output",
        }}]});
      } else if (args.itemsView === "notLoaded") {
        if (args.cursor === "west") {
          assert.equal(args.limit,2);
          p.respond(q,{...page([turn(id),turn("middle")],"after-middle"),backwardsCursor:"west"});
        } else if (args.cursor === "island") {
          assert.equal(args.limit, 1);
          p.respond(q, {...page([turn("island")], "after-island"), backwardsCursor:"island"});
        } else if (args.cursor === "after-island") {
          p.respond(q, {...page([turn(id)]), backwardsCursor:"north"});
        } else if (args.cursor === "north") {
          p.respond(q, {...page([turn(id)]), backwardsCursor:"north"});
        } else {
          assert.equal(args.cursor,"after-middle");
          p.respond(q,{...page([turn(id)]),backwardsCursor:"east"});
        }
      } else {
        assert.equal(args.limit,1);
        assert.equal(args.webToolOutput,true);
        assert(turns.has(args.cursor));
        p.respond(q,{...page([turns.get(args.cursor)]),backwardsCursor:echo ? args.cursor : "different"});
      }
    } else return false;
    return true;
  }, {scheduleHistory() {}});
  await client.openThread("one");
  assert.equal(client.supportsIndexedHistory(),false);
  assert.equal(client.supportsSavedMessageSearch(),true);
  assert.deepEqual((await client.searchMessages("one","Same",null,"agentMessage")).data,hits);
  assert.equal(peer.messages.filter(q=>q.method==="thread/items/read").length,0);
  const recent = client.state.turns;
  assert.equal(client.loadedSearchTurn(hits[0]),undefined);
  assert.equal(client.loadedSearchTurn(hits[2]),recent[2]);
  const eastView = await client.locateTurn("one",id,"east",undefined,itemId);
  assert.equal(eastView,turnViewId(recent[0]));
  assert.equal(client.loadedSearchTurn(hits[1]),recent[0]);
  assert.equal(client.state.historyTurn,null);
  const northView = await client.locateTurn("one",id,"north",undefined,itemId);
  assert.notEqual(northView,eastView);
  assert.notEqual(northView,turnViewId(recent[2]));
  assert.equal(northView,turnViewId(client.state.historyTurn));
  assert.equal(client.searchTurnCursor(client.state.historyTurn),"north");
  assert.equal(client.loadedSearchTurn(hits[0]).items[0].content[0].text,"north");
  assert.equal(client.state.turns,recent);
  assert.equal(client.isRepeatedTurn(northView),true);
  await client.loadSavedToolOutputs("one",northView,[client.state.historyTurn.items[2]]);
  assert.equal(client.state.historyTurn.items[2].aggregatedOutput,"Northern output");
  assert.equal(recent[0].items[2].aggregatedOutput,undefined);
  echo = false;
  assert.equal(await client.locateTurn("one",id,"east",undefined,itemId),false);
  echo = true;
  assert.equal(await client.locateTurn("one",id,"east",undefined,"missing"),false);
  const oldAnswer = turns.get("north").items[1];
  turns.get("north").items[1] = user(itemId, oldAnswer.text);
  assert.equal(await client.locateTurn("one", id, "north", undefined, itemId, "assistant"), false);
  turns.get("north").items[1] = oldAnswer;
  turns.get("west").items[1].text = "A changed reply";
  assert.equal(await client.locateTurn("one",id,"west",undefined,itemId),false);
  turns.get("east").items[0].content[0].text = "Changed surrounding exchange";
  assert.equal(await client.locateTurn("one",id,"east",undefined,itemId),false);
  assert.equal(turnViewId(client.state.historyTurn),northView);
  await client.loadOlderTurns();
  assert.equal(turnViewId(client.state.historyTurn), northView);
  await client.loadOlderTurns();
  assert.equal(client.state.historyTurn, null);
  const loadedNorth = client.loadedSearchTurn(hits[0]);
  assert.equal(loadedNorth.items[0].content[0].text, "north");
  peer.close();
  assert.equal(await client.locateTurn("one",id,"north",undefined,itemId),turnViewId(loadedNorth));
  assert.equal(await client.locateTurn("one",id,"unknown",undefined,itemId),false);
});

test("an unavailable legacy search falls back for its current session", async (t) => {
  let reply;
  const {client,peer}=await fixture(t,(p,q)=>{
    if (q.method==="thread/resume")
      p.respond(q,{thread:row(q.params.threadId,1,{historyMode:"legacy"}),initialTurnsPage:page()});
    else if(q.method==="thread/searchOccurrences") {
      if(reply) p.respond(q,reply);
      else p.receive({id:q.id,error:{code:-32601,message:"search_thread_occurrences is not supported yet"}});
    } else return false;
    return true;
  });
  await client.openThread("one");
  await assert.rejects(client.searchMessages("one","term",null),/loaded turns/);
  assert.equal(client.supportsSavedMessageSearch(),false);
  await assert.rejects(client.searchMessages("one","another",null),/loaded turns/);
  assert.equal(peer.messages.filter(q=>q.method==="thread/searchOccurrences").length,1);
  await client.openThread("two");
  assert.equal(client.supportsSavedMessageSearch(),true);
  reply=page([{turnId:"turn",itemId:"item"}]);
  await assert.rejects(client.searchMessages("two","term",null),/location/);
  reply=page([{turnId:"turn",itemId:"item",turnCursor:"anchor"}]);
  await assert.rejects(client.searchMessages("two","term",null,"agentMessage"),/author/);
  assert(!peer.messages.some(q=>q.method==="thread/items/read"));
});

test("saved prompts keep native link edits only for their verified message and source", async (t) => {
  const lead = "Hidden## My request for Codex:\u0085 ", source = "🌊 [AB](tag) here";
  assert.deepEqual(savedUserTextPart(lead + "🌊 \t"), { offset: lead.length, text: "🌊" });
  assert.deepEqual(savedUserTextPart(" \uFEFF "), { offset: 1, text: "\uFEFF" });
  const prompt = { type:"userMessage", id:"u", content:[
    {type:"text", text:lead + "🌊 [A "}, {type:"text", text:" B](tag) here "},
  ] };
  const edits = [{ start:source.indexOf("["), end:source.indexOf(")") + 1, text:"AB" }];
  for (const mode of ["legacy", "paginated", "old-legacy", "old-paginated"]) {
    const supported = !mode.startsWith("old-"), legacy = mode.endsWith("legacy");
    let reported = edits, altered = false, expectedItem = "u";
    const answer = assistant("a", "Answer");
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "initialize") {
        assert.equal(q.params.webUserSearchEdits, true);
        p.respond(q, {userAgent:"client/0.179.0", ...(supported && {webUserSearchEdits:true})});
      } else if (q.method === "thread/resume") {
        p.respond(q, {thread:row("one", 1, {historyMode:legacy ? "legacy" : "paginated"}),
          initialTurnsPage:{...page([turn("recent", [prompt, answer])]), backwardsCursor:"here"}});
      } else if (q.method === "thread/items/read" || q.method === "thread/turns/list") {
        const arg = q.params;
        const item = altered ? user("u", "changed source") : {...prompt};
        if (supported && arg.webUserSearchItem) item.webUserSearchEdits = reported;
        if (q.method === "thread/items/read") {
          assert.deepEqual(arg, {threadId:"one",turnId:"recent",itemIds:["u"],webUserSearchItem:"u",deferImages:true});
          p.respond(q, page([{turnId:"recent", item}]));
        } else {
          assert.equal(arg.limit, 1);
          assert.equal(arg.webUserSearchItem, supported ? expectedItem : undefined);
          p.respond(q, {...page([turn(arg.cursor === "here" ? "recent" : "older", [item, answer])]),
            backwardsCursor:arg.cursor});
        }
      } else return false;
      return true;
    });
    await client.openThread("one");
    const loaded = client.state.turns[0].items[0];
    assert.equal(client.userSearchEdits(loaded), undefined);
    const locate = (id, cursor, role) => client.locateTurn("one", id, cursor, undefined, "u", role);
    if (supported) {
      altered = true;
      assert.equal(await locate("recent", "here", "user"), false);
      altered = false;
      for (const invalid of [
        [{start:1,end:3,text:"A"}], [{start:0,end:99,text:"A"}], [edits[0], edits[0]],
      ]) {
        reported = invalid;
        await assert.rejects(locate("recent", "here", "user"), /invalid saved prompt/);
        assert.equal(client.userSearchEdits(loaded), undefined);
      }
      reported = undefined;
      await assert.rejects(locate("recent", "here", "user"), /omitted the saved prompt/);
    }
    reported = edits;
    assert(await locate("recent", "here", "user"));
    assert.deepEqual(client.userSearchEdits(loaded), supported ? edits : undefined);
    const before = peer.messages.length;
    assert(await locate("recent", "here", "user"));
    if (!legacy) assert.equal(peer.messages.length, before);
    reported = [];
    assert(await locate("older", "there", undefined));
    assert.deepEqual(client.userSearchEdits(client.state.historyTurn.items[0]), supported ? [] : undefined);
    expectedItem = undefined;
    assert(await client.locateTurn("one", "recent", "here", undefined, "a", "assistant"));
  }
});

test("an indexed link read cannot attach edits to a different session", async (t) => {
  const prompt = user("prompt", "[note](file)");
  let held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { webUserSearchEdits: true });
    else if (q.method === "thread/resume") p.respond(q, {
      thread: row(q.params.threadId), initialTurnsPage: page([turn("matching", [prompt])]),
    });
    else if (q.method === "thread/items/read") held = q;
    else return false;
    return true;
  });
  await client.openThread("one");
  const original = client.state.turns[0].items[0];
  const reading = client.locateTurn("one", "matching", "cursor", undefined, "prompt", "user");
  await until(() => held);
  await client.openThread("two");
  peer.respond(held, page([{ turnId:"matching", item:{
    ...prompt, webUserSearchEdits:[{start:0, end:12, text:"note"}],
  }}]));
  await assert.rejects(reading, /session changed/);
  assert.equal(client.userSearchEdits(original), undefined);
  assert.equal(client.userSearchEdits(client.state.turns[0].items[0]), undefined);
});

test("only distinct search cursors mark a legacy turn ID ambiguous in its own session", async (t) => {
  const current = turn("shared", [assistant("reply", "Same words")]);
  const hit = anchor => ({
    turnId: current.id, itemId: "reply", turnCursor: anchor, role: "assistant",
    snippet: "Same words", snippetMatchRange: { start: 0, end: 4 },
  });
  let hits = [hit("latest"), hit("latest")];
  const { client, peers } = await fixture(t, (peer, request) => {
    if (request.method === "thread/resume") {
      peer.respond(request, {
        thread: row(request.params.threadId, 1, { historyMode: "legacy" }),
        initialTurnsPage: { ...page([current]), backwardsCursor: "latest" },
      });
    } else if (request.method === "thread/searchOccurrences") peer.respond(request, page(hits));
    else if (request.method === "thread/turns/list") {
      peer.respond(request, { ...page([current]), backwardsCursor: request.params.cursor });
    } else return false;
    return true;
  });
  await client.openThread("one");
  const original = client.state.turns;
  await client.searchMessages("one", "same", null);
  assert.equal(client.state.turns, original);
  assert.equal(repeatedTurn(original[0]), false);
  hits = [hit("previous")];
  await client.searchMessages("one", "same", "next-page");
  assert.equal(client.searchHistoryKey(client.state.turns), client.searchHistoryKey(original));
  assert.equal(repeatedTurn(client.state.turns[0]), true);
  assert.equal(turnViewId(client.state.turns[0]), "shared");
  await client.locateTurn("one", "shared", "previous", undefined, "reply");
  const detached = client.state.historyTurn;
  assert.equal(repeatedTurn(detached), true);
  await client.locateTurn("one", "shared", "latest", undefined, "reply");
  assert.equal(client.state.historyTurn, null);
  assert.equal(repeatedTurn(client.state.turns[0]), true);
  await assert.rejects(client.requireUniqueTurn("one", "shared"), /multiple attempts/);
  client.close();
  client.start();
  await until(() => peers[1]?.messages.some(q => q.method === "thread/resume") &&
    client.state.thread?.id === "one" && !client.state.loadingThread);
  hits = [hit("latest")];
  await client.searchMessages("one", "same", null);
  assert.equal(client.isRepeatedTurn("shared"), false);
  await client.openThread(null);
  assert.equal(client.searchTurnCursor(detached), "previous");
  await client.openThread("two");
  hits = [hit("latest")];
  await client.searchMessages("two", "same", null);
  assert.equal(client.isRepeatedTurn("shared"), false);
  assert.equal(repeatedTurn(client.state.turns[0]), false);
});

test("legacy turn links use the unique native cursor and keep the header fallback", async t => {
  const build = "c".repeat(40);
  const calls = [];
  let located;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { buildCommit: build, webServerBuildCommit: build, webTurnLocation: true });
    else if (q.method === "thread/resume") p.respond(q, {
      thread: row(q.params.threadId, 1, { historyMode: "legacy" }), initialTurnsPage: page([turn("latest")], "older"),
    });
    else if (q.method === "thread/turns/locate") { located = q; calls.push(q.method); }
    else if (q.method === "thread/turns/list" && q.params.itemsView === "notLoaded") {
      calls.push("headers");
      p.respond(q, page([turn("old"), turn("latest")]));
    } else return false;
    return true;
  }, { scheduleHistory() {} });
  await client.openThread("one");
  const unique = client.requireUniqueTurn("one", "old");
  peer.respond(located, { turnCursor: "at-old" });
  assert.equal(await unique, "at-old");
  const recent = client.requireUniqueTurn("one", "latest");
  peer.respond(located, { turnCursor: "at-latest" });
  assert.equal(await recent, undefined);
  const absent = client.requireUniqueTurn("one", "missing");
  peer.respond(located, { turnCursor: null });
  await assert.rejects(absent, /no longer in saved history/);
  const invalid = client.requireUniqueTurn("one", "old");
  peer.respond(located, {});
  await assert.rejects(invalid, /invalid turn location/);
  assert(!calls.includes("headers"));
  const legacy = client.requireUniqueTurn("one", "old");
  peer.receive({ id: located.id, error: { code: -32601, message: "thread/turns/locate is not supported yet" } });
  assert.equal(await legacy, undefined);
  assert.equal(calls.at(-1), "headers");
  const stale = client.requireUniqueTurn("one", "old");
  const outstanding = located;
  await client.openThread("two");
  peer.respond(outstanding, { turnCursor: "at-old" });
  await assert.rejects(stale, /session changed/);
});

test("paginated turn links locate an older ID, validate hydration and remember unsupported peers", async (t) => {
  const old = turn("old"), latest = turn("latest");
  let located, hydrated, headers;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      assert.equal(q.params.webTurnLocation, true);
      p.respond(q, { webTurnLocation: true });
    } else if (q.method === "thread/resume") p.respond(q, {
      thread: row(q.params.threadId), initialTurnsPage: { data: [latest], nextCursor: "older" },
    });
    else if (q.method === "thread/turns/locate") located = q;
    else if (q.method === "thread/turns/list" && q.params.cursor === "located") hydrated = q;
    else if (q.method === "thread/turns/list" && q.params.cursor === "older") {
      if (q.params.itemsView === "notLoaded") headers = q;
      p.respond(q, { data: [old], nextCursor: null });
    } else return;
    return true;
  }, { scheduleHistory() {} });
  await client.openThread("one");
  assert(await client.locateTurn("one", "latest"));
  assert.equal(located, undefined);

  const absent = client.locateTurn("one", "missing");
  assert.deepEqual(located.params, { threadId: "one", turnId: "missing" });
  peer.respond(located, { turnCursor: null });
  assert.equal(await absent, false);
  assert.equal(headers, undefined);

  const stale = client.locateTurn("one", "old");
  peer.respond(located, { turnCursor: "located" });
  await until(() => hydrated);
  peer.respond(hydrated, { data: [turn("other")], nextCursor: null });
  assert.equal(await stale, false);
  assert.equal(client.state.historyTurn, null);

  const cancelled = client.locateTurn("one", "old");
  await client.openThread("two");
  peer.respond(located, { turnCursor: "located" });
  await assert.rejects(cancelled, /session changed/i);
  assert.equal(client.state.historyTurn, null);

  const denied = client.locateTurn("two", "old");
  peer.receive({ id: located.id, error: { code: -32600, message: "Not permitted" } });
  await assert.rejects(denied, /Not permitted/);
  assert.equal(headers, undefined);

  const fallback = client.locateTurn("two", "old");
  peer.receive({ id: located.id, error: { code: -32600, message: "Invalid request: unknown variant `thread/turns/locate`, expected a method" } });
  assert(await fallback);
  assert.equal(client.state.historyTurn.id, "old");
  assert.equal(headers.params.cursor, "older");
  const last = located;
  assert.equal(await client.locateTurn("two", "another"), false);
  assert.equal(located, last);
});

test("a detached saved turn keeps large tool output available on demand", async (t) => {
  const deferred = { type: "commandExecution", id: "cmd", completedAtMs: 12,
    aggregatedOutput: null, webOutputDeferred: true };
  const reads = [];
  const { client } = await fixture(t, (peer, req) => {
    if (req.method === "initialize") peer.respond(req, { userAgent: "test/0.178.0" });
    else if (req.method === "thread/resume") peer.respond(req, {
      thread: row("one"), initialTurnsPage: page([turn("latest")], "older"),
    });
    else if (req.method === "thread/turns/list") {
      assert.equal(req.params.webToolOutput, true);
      peer.respond(req, page([turn("old", [deferred])]));
    } else if (req.method === "thread/items/read") {
      reads.push(req.params);
      peer.respond(req, { data: [{ turnId: "old", item: { ...deferred, aggregatedOutput: "Saved result" } }] });
    } else return false;
    return true;
  }, { scheduleHistory() {} });
  await client.openThread("one");
  assert(await client.locateTurn("one", "old", "at-old"));
  assert.equal(client.state.historyTurn.items[0].webOutputDeferred, true);
  assert.deepEqual(reads, []);
  await client.loadSavedToolOutputs("one", "old", client.state.historyTurn.items);
  assert.equal(client.state.historyTurn.items[0].aggregatedOutput, "Saved result");
  assert.deepEqual(reads, [{ threadId: "one", turnId: "old", itemIds: ["cmd"] }]);
});

test("historical search jumps validate the inclusive cursor, preserve the live suffix, and discard stale owners", async (t) => {
  const old = turn("old", [assistant("match", "old match")]),
    latest = turn("latest", [user("latest-u", "Latest")]);
  let pending, search, changes = 0;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page([latest]),
      });
    else if (
      q.method === "thread/turns/list" &&
      q.params.cursor === "old-cursor"
    )
      pending = q;
    else if (q.method === "thread/searchOccurrences") search = q;
    else return;
    return true;
  }, { onChange: () => changes++ });
  await client.openThread("one");
  const reading = client.locateTurn("one", "old", "old-cursor");
  await until(() => pending);
  assert.equal(pending.params.limit, 1);
  peer.respond(pending, page([turn("different")]));
  assert.equal(await reading, false);
  assert.equal(client.state.historyTurn, null);
  const cancelled = client.locateTurn(
    "one",
    "old",
    "old-cursor",
    () => !client.state.turns.some((t) => t.id === "new"),
  );
  peer.notify("turn/started", {
    threadId: "one",
    turn: turn("new", [], "inProgress"),
  });
  peer.respond(pending, page([old]));
  assert.equal(await cancelled, false);
  const accepted = client.locateTurn("one", "old", "old-cursor");
  peer.respond(pending, page([old]));
  assert.equal(await accepted, true);
  assert.equal(client.state.historyTurn.id, "old");
  assert.deepEqual(
    client.state.turns.map((t) => t.id),
    ["latest", "new"],
  );
  assert.equal(client.state.activeTurnId, "new");
  const beforeReturn = changes;
  assert(await client.locateTurn("one", "latest"));
  assert.equal(client.state.historyTurn, null);
  assert.equal(changes, beforeReturn + 1);
  assert(await client.locateTurn("one", "latest"));
  assert.equal(changes, beforeReturn + 1);
  const abandoned = client.searchMessages("one", "text", null);
  await until(() => search);
  await client.openThread("two");
  peer.respond(search, page([]));
  await assert.rejects(abandoned, /session changed/);
  assert.equal(client.state.historyTurn, null);
  await assert.rejects(
    client.searchMessages("one", "text", null),
    /session changed/,
  );
});

test("offline navigation uses only turns loaded by the current session and account", async (t) => {
  for (const change of [
    "none",
    "routing",
    "failed fork",
    "account",
    "rollback",
  ]) {
    await t.test(change, async (t) => {
      const earlier = "\u001fearlier";
      let holdResume = false;
      const { client, peer } = await fixture(t, (p, q) => {
        if (q.method === "thread/resume") {
          if (!holdResume)
            p.respond(q, {
              thread: row(q.params.threadId),
              initialTurnsPage: page([turn("recent")]),
            });
        } else if (q.method === "thread/fork")
          p.receive({ id: q.id, error: { message: "Cannot fork" } });
        else if (
          q.method === "thread/turns/list" &&
          q.params.cursor === "anchor"
        )
          p.respond(q, page([turn(earlier)]));
        else return;
        return true;
      });
      await client.openThread("one");
      assert.equal(await client.locateTurn("one", earlier, "anchor"), true);
      const earlierView = turnViewId(client.state.historyTurn);
      assert.notEqual(earlierView, earlier);
      assert.equal(await client.locateTurn("one", earlierView), true);
      if (change === "failed fork")
        await assert.rejects(client.forkSession(), /Cannot fork/);
      if (change === "routing")
        peer.notify("account/updated", { reason: "workspaceRoutingReady" });
      if (change === "account") peer.notify("account/updated", {});
      if (change === "rollback") {
        holdResume = true;
        peer.notify("thread/reverted", { threadId: "one" });
      }
      peer.close();
      const count = peer.messages.length;
      const retained = !["account", "rollback"].includes(change);
      assert.equal(
        client.historyAvailability("one"),
        retained ? "offline" : "unavailable",
      );
      assert.equal(await client.locateTurn("one", "recent"), retained);
      assert.equal(await client.locateTurn("one", earlier), retained);
      assert.equal(await client.locateTurn("one", earlierView), retained);
      assert.equal(await client.locateTurn("one", "absent", "anchor"), false);
      assert.equal(await client.locateTurn("another", "recent"), false);
      assert.equal(
        await client.locateTurn("one", "recent", null, () => false),
        false,
      );
      await assert.rejects(
        client.searchMessages("one", "text", null),
        /session changed/,
      );
      await client.openThread("one");
      assert.equal(await client.locateTurn("one", "recent"), false);
      assert.equal(peer.messages.length, count);
    });
  }
});

test("model catalogs coalesce pages by provider and ignore obsolete effort lookups", async (t) => {
  const reads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex_web/0.174.0 (sample; test)" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { modelProvider: "persisted" }),
        model: "shared",
        modelProvider: q.params.threadId,
        initialTurnsPage: page(),
      });
    else if (q.method === "model/list") reads.push(q);
    else return;
    return true;
  });
  await client.openThread("first");
  const first = client.listModels();
  assert.equal(first, client.listModels());
  assert.equal(client.state.thread.modelProvider, "first");
  peer.respond(reads[0], page([{ model: "first-only" }], "second-page"));
  await until(() => reads.length === 2);
  await client.openThread("second");
  const second = client.listModels();
  await until(() => reads.length === 3);
  assert.deepEqual(
    reads.map(({ params }) => [params.modelProvider, params.cursor]),
    [
      ["first", null],
      ["first", "second-page"],
      ["second", null],
    ],
  );
  peer.respond(
    reads[2],
    page([{ model: "shared", defaultReasoningEffort: "low" }]),
  );
  await second;
  peer.respond(
    reads[1],
    page([{ model: "shared", defaultReasoningEffort: "high" }]),
  );
  assert.deepEqual(
    (await first).map((m) => m.model),
    ["first-only", "shared"],
  );
  await setImmediate();
  assert.equal(client.state.thread.reasoningEffort, "low");
  await client.openThread("first");
  assert.equal(client.state.thread.reasoningEffort, "high");
  assert.equal(reads.length, 3);
  const selection = client.modelSelection();
  peer.notify("account/updated", {});
  assert(!selection());
  assert.equal(client.state.thread.reasoningEffort, null);
  await until(() => reads.length === 4);
  const request = client.listModels();
  peer.respond(
    reads[3],
    page([{ model: "shared", defaultReasoningEffort: "medium" }]),
  );
  await request;
  assert.equal(client.state.thread.reasoningEffort, "medium");
});

test("selected model reads share compact pages and leave the complete picker catalog available", async (t) => {
  const summaries = [], lists = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      assert.equal(q.params.webModelSummary, true);
      p.respond(q, { userAgent: "codex_web/0.181.0 (sample)", webModelSummary: true });
    }
    else if (q.method === "thread/resume") p.respond(q, {
      thread: row("one", 1, { modelProvider: "river" }), model: "alias", initialTurnsPage: page(),
    });
    else if (q.method === "web/model/summary") summaries.push(q);
    else if (q.method === "model/list") lists.push(q);
    else return;
    return true;
  });
  await client.openThread("one");
  const stale = client.listModels("alias");
  assert.deepEqual(summaries[0].params, { model: "alias", modelProvider: "river", limit: 50, cursor: null });
  peer.respond(summaries[0], page([], "next"));
  await until(() => summaries.length === 2);
  assert.equal(summaries[1].params.cursor, "next");
  peer.notify("model/list/changed", { modelProvider: "river" });
  const current = client.listModels("alias");
  assert.equal(summaries.length, 3);
  const rejected = assert.rejects(stale, /model catalog changed/);
  peer.respond(summaries[1], page([{ model: "retired", id: "alias", defaultReasoningEffort: "low" }]));
  await rejected;
  const selected = { model: "stream", id: "alias", displayName: "River", defaultReasoningEffort: "medium" };
  peer.respond(summaries[2], page([selected]));
  assert.deepEqual(await current, [selected]);
  assert.equal(client.state.thread.reasoningEffort, "medium");
  assert.equal(lists.length, 0);
  assert.equal(client.catalogMayHaveServiceTiers, true);
  const picker = client.listModels();
  peer.respond(lists[0], page([selected, { id: "other", description: "Offered in the picker" }]));
  assert.equal((await picker).length, 2);
  assert.equal(client.catalogMayHaveServiceTiers, false);
  assert.equal(client.listModels("alias"), picker);
  peer.notify("model/list/changed", { modelProvider: "other" });
  assert.equal(client.catalogMayHaveServiceTiers, false);
  peer.notify("model/list/changed", { modelProvider: "river" });
  assert.equal(client.catalogMayHaveServiceTiers, true);
});

test("changing models rejects an earlier summary and older web servers share full catalog reads", async (t) => {
  for (const compact of [true, false]) {
    const reads = [];
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "initialize")
        p.respond(q, { userAgent: "codex_web/0.181.0 (sample)", ...(compact && { webModelSummary: true }) });
      else if (q.method === "thread/resume")
        p.respond(q, { thread: row(q.params.threadId, 1, { modelProvider: "river" }), model: q.params.threadId, initialTurnsPage: page() });
      else if (["model/list", "web/model/summary"].includes(q.method)) reads.push(q);
      else return;
      return true;
    });
    await client.openThread("first");
    const first = client.listModels("first");
    await client.openThread("second");
    const second = client.listModels("second");
    const model = (id, effort) => ({ id, model: id, displayName: id, defaultReasoningEffort: effort });
    if (compact) {
      assert.deepEqual(reads.map(q => [q.method, q.params.model]), [["web/model/summary","first"],["web/model/summary","second"]]);
      const rejected = assert.rejects(first, /model catalog changed/);
      peer.respond(reads[0], page([model("first","high")]));
      await rejected;
      peer.respond(reads[1], page([model("second","low")]));
    } else {
      assert.equal(first, second);
      assert.deepEqual(reads.map(q => q.method), ["model/list"]);
      peer.respond(reads[0], page([model("first","high"),model("second","low")]));
    }
    await second;
    assert.equal(client.state.thread.reasoningEffort, "low");
  }
});

test("a model list change discards partial pages and refreshes the provider's default effort", async (t) => {
  const reads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex_web/0.181.0 (sample)" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one", 1, { modelProvider: "gateway" }),
        model: "main",
        initialTurnsPage: page(),
      });
    else if (q.method === "model/list") reads.push(q);
    else return;
    return true;
  });
  await client.openThread("one");
  const original = client.listModels();
  const selection = client.modelSelection();
  peer.respond(reads[0], page([{ model: "removed" }], "old-page"));
  await until(() => reads.length === 2);

  peer.notify("model/list/changed", { modelProvider: "gateway" });
  assert(!selection());
  const fresh = client.listModels();
  assert.deepEqual(reads.map((q) => q.params.cursor), [null, "old-page", null]);
  const models = [{ model: "main", defaultReasoningEffort: "low" }];
  peer.respond(reads[2], page(models));
  assert.deepEqual(await fresh, models);
  const stale = assert.rejects(original, /model catalog changed/);
  peer.respond(reads[1], page([{ model: "main", defaultReasoningEffort: "high" }]));
  await stale;
  assert.equal(client.listModels(), fresh);
  assert.equal(client.state.thread.reasoningEffort, "low");

  peer.notify("model/list/changed", { modelProvider: "gateway" });
  assert.equal(client.state.thread.reasoningEffort, null);
  peer.respond(reads[3], page([{ model: "main", defaultReasoningEffort: "medium" }]));
  await client.listModels();
  assert.equal(client.state.thread.reasoningEffort, "medium");
});

test("model list changes expire the default and matching provider catalogs", async (t) => {
  const providers = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex_web/0.181.0 (sample)" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        modelProvider: q.params.threadId === "default" ? null : q.params.threadId,
        model: "main",
        reasoningEffort: "high",
        initialTurnsPage: page(),
      });
    else if (q.method === "model/list") {
      providers.push(q.params.modelProvider ?? null);
      p.respond(q, page([{ model: "main", defaultReasoningEffort: "low" }]));
    } else return;
    return true;
  });
  for (const id of ["default", "first", "second"]) {
    await client.openThread(id);
    await client.listModels();
  }
  const selection = client.modelSelection();
  peer.notify("model/list/changed", { modelProvider: "first" });
  assert(selection());
  for (const id of ["second", "default", "first"]) {
    await client.openThread(id);
    await client.listModels();
  }
  assert.deepEqual(providers, [null, "first", "second", null, "first"]);
  peer.notify("model/list/changed", { modelProvider: "first" });
  assert.equal(client.state.thread.reasoningEffort, "high");
  assert.equal(client.state.thread.reasoningEffortSource, "session");
});

test("an old or unidentified daemon cannot substitute its default for a known provider", async (t) => {
  for (const ua of [
    "codex_cli/0.168.5 (sample)",
    "codex_cli/0.169.0-alpha.2 (sample)",
    "unversioned",
    null,
  ]) {
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method === "initialize") p.respond(q, { userAgent: ua });
      else if (q.method === "thread/resume")
        p.respond(q, {
          thread: row(q.params.threadId),
          model: "same",
          ...(q.params.threadId === "named" ? { modelProvider: "other" } : {}),
          initialTurnsPage: page(),
        });
      else if (q.method === "model/list")
        p.respond(q, page([{ model: "same", defaultReasoningEffort: "max" }]));
      else return;
      return true;
    });
    await client.openThread("named");
    await assert.rejects(
      client.listModels(),
      /Cannot verify the other model catalog/,
    );
    assert(!peer.messages.some((q) => q.method === "model/list"));
    assert.equal(client.state.thread.reasoningEffort, null);
    await client.openThread("unnamed");
    await client.listModels();
    assert.equal(client.state.thread.reasoningEffort, "max");
    assert.deepEqual(
      peer.messages
        .filter((q) => q.method === "model/list")
        .map((x) => x.params),
      [{ cursor: null, limit: 50 }],
    );
  }
});

test("provider errors and cycles discard partial model pages and permit a scoped retry", async (t) => {
  let version = 0;
  const ids = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize")
      p.respond(q, { userAgent: "codex/0.169.0 (sample)" });
    else if (q.method === "thread/resume")
      p.respond(q, {
        thread: row("one", 1, { modelProvider: "nested" }),
        model: "named",
        reasoningEffort: "low",
        initialTurnsPage: page(),
      });
    else if (q.method === "model/list") {
      ids.push(q.params.modelProvider);
      const cur = q.params.cursor;
      if (version === 0)
        p.receive({
          id: q.id,
          error: { code: -32602, message: "Provider is not configured" },
        });
      else if (version === 1)
        p.respond(q, page([{ model: "partial" }], cur === "x" ? "y" : "x"));
      else p.respond(q, page([{ model: "usable" }]));
    } else return;
    return true;
  });
  await client.openThread("one");
  await assert.rejects(client.listModels(), /not configured/);
  version++;
  await assert.rejects(client.listModels(), /repeated model cursor/);
  version++;
  assert.deepEqual(await client.listModels(), [{ model: "usable" }]);
  assert.deepEqual(ids, Array(5).fill("nested"));
});

test("auto-answer follows the current attachment across changes, delayed replies, and reconnects", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const requests = [];
  const sessions = sideResponses();
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (!q.method?.startsWith("web/autoAnswer/")) return sessions(p, q);
    requests.push(q);
    return true;
  });
  const mode = (threadId, enabled) => ({ threadId, enabled });
  const update = (threadId, enabled) =>
    peer.notify("web/autoAnswer/changed", mode(threadId, enabled));
  assert.deepEqual(requests, []);
  await client.openThread(sideParent);
  const get = requests.at(-1);
  assert.deepEqual(get.params, { threadId: sideParent });
  await assert.rejects(
    client.setAutoAnswer(sideParent, true),
    /writable session/,
  );
  update(sideParent, true);
  peer.respond(get, mode(sideParent, false));
  assert.equal(client.state.autoAnswer.enabled, true);

  const write = client.setAutoAnswer(sideParent, false);
  const set = requests.at(-1);
  assert.deepEqual(set.params, mode(sideParent, false));
  await client.setAutoAnswer(sideParent, false);
  assert.equal(requests.at(-1), set);
  update(sideParent, false);
  update(sideParent, true);
  peer.respond(set, mode(sideParent, false));
  await write;
  assert.equal(client.state.autoAnswer.enabled, true);
  const bad = client.setAutoAnswer(sideParent, false);
  peer.respond(requests.at(-1), mode(sideChild, false));
  await assert.rejects(bad, /did not confirm/);
  assert.deepEqual(client.state.autoAnswer, mode(sideParent, true));

  await client.openThread(sideParent, sideChild);
  const sideRead = requests.at(-1);
  update(sideParent, true);
  assert.equal(client.state.autoAnswer.enabled, undefined);
  peer.respond(sideRead, mode(sideChild, false));
  const leaving = client.setAutoAnswer(sideChild, true);
  const late = requests.at(-1);
  await client.openThread(sideParent);
  peer.respond(requests.at(-1), mode(sideParent, true));
  peer.respond(late, mode(sideChild, true));
  await leaving;
  assert.deepEqual(client.state.autoAnswer, mode(sideParent, true));
  peer.notify("account/updated", {});
  update(sideParent, true);
  assert.equal(client.state.autoAnswer, null);
  const beforeReconnect = requests.length;
  peer.close();
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && requests.length > beforeReconnect);
  peers[1].respond(requests.at(-1), mode(sideParent, false));
  assert.deepEqual(client.state.autoAnswer, mode(sideParent, false));
  peers[1].notify("thread/closed", { threadId: sideParent });
  peers[1].notify("web/autoAnswer/changed", mode(sideParent, true));
  assert.equal(client.state.autoAnswer, null);
});

test("auto-answer requires a saved thread with confirmed direct input", async (t) => {
  const requests = [];
  const temporary = sideResponses({ storage: "temporary" });
  const { client } = await fixture(t, (p, q) => {
    if (q.method?.startsWith("web/autoAnswer/")) {
      requests.push(q.params.threadId);
      p.respond(q, { threadId: q.params.threadId, enabled: false });
      return true;
    }
    if (q.method === "thread/resume" && q.params.threadId === otherMain) {
      p.receive({ id: q.id, error: { message: "Writer unavailable" } });
      return true;
    }
    return temporary(p, q);
  });
  await client.openThread(sideParent);
  await assert.rejects(
    client.setAutoAnswer(sideChild, true),
    /writable session/,
  );
  await client.openThread(sideParent, sideChild);
  await assert.rejects(
    client.setAutoAnswer(sideChild, true),
    /writable session/,
  );
  await client.openThread(otherMain);
  assert.equal(client.state.thread.canAcceptDirectInput, false);
  await assert.rejects(client.setAutoAnswer(otherMain, true), /read-only/);
  const unknown = "00000000-0000-4000-8000-000000000104";
  await client.openThread(unknown);
  assert.equal(client.state.thread.canAcceptDirectInput, undefined);
  await assert.rejects(client.setAutoAnswer(unknown, true), /writable session/);
  assert.deepEqual(requests, [sideParent]);
});

test("session goal hydration is scoped to the selected attachment and cannot overwrite a newer event", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const reads = [];
  const { client, peer, peers } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get") reads.push(q);
    else return;
    return true;
  });
  const goal = (threadId, objective) => ({
    threadId,
    objective,
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 2,
  });
  await client.refresh();
  assert.equal(reads.length, 0);
  await client.openThread("one");
  assert.deepEqual(
    reads.map((q) => q.params),
    [{ threadId: "one" }],
  );
  await client.refresh(true);
  assert.equal(reads.length, 1);
  peer.notify("thread/goal/updated", {
    threadId: "one",
    goal: goal("two", "wrong owner"),
  });
  assert.equal(client.state.goal, null);
  peer.notify("thread/goal/updated", {
    threadId: "one",
    goal: goal("one", "new activity"),
  });
  peer.respond(reads[0], { goal: goal("one", "old snapshot") });
  await setImmediate();
  assert.equal(client.state.goal.objective, "new activity");
  await client.openThread("two");
  assert.equal(client.state.goal, null);
  peer.notify("thread/goal/updated", {
    threadId: "one",
    goal: goal("one", "foreign"),
  });
  peer.notify("thread/goal/cleared", { threadId: "two" });
  peer.respond(reads[1], { goal: goal("two", "stale") });
  await setImmediate();
  assert.equal(client.state.goal, null);
  peer.notify("thread/goal/updated", {
    threadId: "two",
    goal: goal("two", "selected"),
  });
  assert.equal(client.state.goal.objective, "selected");
  peer.notify("account/updated", {});
  assert.equal(client.state.goal, null);
  peer.notify("thread/goal/updated", {
    threadId: "two",
    goal: goal("two", "old account"),
  });
  assert.equal(client.state.goal, null);
  await client.openThread("one");
  await client.openThread("two");
  peer.respond(reads[2], { goal: goal("one", "late") });
  peer.respond(reads[3], { goal: goal("two", "current") });
  await setImmediate();
  assert.equal(client.state.goal.objective, "current");
  peer.close();
  assert.equal(client.state.goal, null);
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && reads.length === 5);
  peers[1].respond(reads[4], { goal: goal("two", "reconnected") });
  await until(() => client.state.goal?.objective === "reconnected");
});

test("daemons without thread goals leave ordinary attachments available without repeated probes", async (t) => {
  const reads = [];
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get") {
      reads.push(q);
      p.receive({ id: q.id, error: { code: -32601, message: "unknown" } });
    } else return;
    return true;
  });
  await client.openThread("one");
  await setImmediate();
  await client.openThread("two");
  assert.equal(client.state.thread.id, "two");
  assert.equal(client.state.goal, null);
  assert.equal(reads.length, 1);
});

test("a transient goal read retries in the same session and cannot grant another session access", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const reads = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get") reads.push(q);
    else return false;
    return true;
  });
  const fail = async (code) => {
    peer.receive({
      id: reads.at(-1).id,
      error: { code, message: "Session goal unavailable." },
    });
    await setImmediate();
    assert.equal(client.goalScope(), null);
  };
  await client.openThread("one");
  await fail(-32001);
  t.mock.timers.tick(1000);
  assert.equal(reads.length, 2);
  peer.respond(reads.at(-1), { goal: null, canManage: true });
  assert.deepEqual(client.goalScope().actions, ["create"]);
  await client.openThread("two");
  await fail(-32603);
  await client.openThread("disabled");
  await fail(-32600);
  t.mock.timers.tick(60_000);
  assert.deepEqual(
    reads.map((q) => q.params.threadId),
    ["one", "one", "two", "disabled"],
  );
  assert.ok(!peer.messages.some((q) => q.method === "web/goal/change"));
});

test("explicit goal controls track the native lifecycle without sending a turn", async (t) => {
  const changes = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/start")
      p.respond(q, { thread: row("fresh", 1, { canAcceptDirectInput: true }) });
    else if (q.method === "thread/goal/get")
      p.respond(q, { goal: null, canManage: true });
    else if (q.method === "web/goal/change") changes.push(q);
    else return false;
    return true;
  });
  await client.createSession();
  const create = client.goalScope();
  assert.deepEqual(create.actions, ["create"]);
  await assert.rejects(create.change("create", "   "), /objective/);
  await assert.rejects(create.change("create", "🌲".repeat(4001)), /4,000/);
  assert.deepEqual(changes, []);
  const objective = "🌲".repeat(4000);
  const active = {
    threadId: "fresh",
    objective,
    status: "active",
    createdAt: 1,
  };
  const expected = { objective, status: "active", createdAt: 1 };
  const started = create.change("create", ` ${objective} `);
  assert.equal(client.state.goalSaving, "create");
  await assert.rejects(create.change("create", "duplicate"));
  assert.deepEqual(changes.at(-1).params, {
    threadId: "fresh",
    action: "create",
    objective,
  });
  peer.respond(changes.at(-1), { goal: active });
  assert.equal(await started, true);
  assert.equal(create.valid(), false);
  const pause = client.goalScope();
  assert(pause.actions.includes("pause"));
  assert(!pause.actions.includes("resume"));
  const event = (goal) =>
    peer.notify("thread/goal/updated", { threadId: "fresh", goal });
  event({ ...active, tokensUsed: 730, updatedAt: 2 });
  assert.equal(pause.valid(), true);
  const paused = pause.change("pause");
  assert.deepEqual(changes.at(-1).params, {
    threadId: "fresh",
    action: "pause",
    expected,
  });
  peer.respond(changes.at(-1), { goal: { ...active, status: "paused" } });
  await paused;
  for (const status of ["paused", "blocked", "usageLimited"]) {
    event({ ...active, status });
    const actions = client.goalScope().actions;
    assert(actions.includes("resume"));
    assert(!actions.includes("pause"));
  }
  const resumed = client.goalScope().change("resume");
  assert.deepEqual(changes.at(-1).params.expected, {
    ...expected,
    status: "usageLimited",
  });
  event({ ...active, status: "complete" });
  peer.respond(changes.at(-1), { goal: active });
  await resumed;
  assert.equal(client.state.goal.status, "complete");
  assert(!client.goalScope().actions.includes("resume"));
  event({ ...active, status: "budgetLimited" });
  const remove = client.goalScope();
  assert(remove.actions.includes("resumeWithBudget"));
  assert(remove.actions.includes("delete"));
  const deleted = remove.change("delete");
  peer.respond(changes.at(-1), { goal: null });
  await deleted;
  assert.deepEqual(client.goalScope().actions, ["create"]);
  assert.deepEqual(
    changes.map((q) => q.params.action),
    ["create", "pause", "resume", "delete"],
  );
  assert.ok(!peer.messages.some((q) => q.method === "turn/start"));
});

test("create goal validates optional decimal token budgets and preserves exact native values", async (t) => {
  const writes = [];
  let observed = null;
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get")
      p.respond(q, { goal: observed, canManage: true });
    else if (q.method === "web/goal/change") {
      writes.push(q.params);
      p.respond(q, {
        goal: {
          threadId: q.params.threadId,
          objective: q.params.objective,
          status: "active",
          createdAt: 1,
          tokenBudget: q.params.tokenBudget ?? null,
        },
      });
    } else return false;
    return true;
  });
  await client.openThread("budget");
  const create = (budget) =>
    client.goalScope().change("create", "Review results", budget);
  for (const invalid of [
    "0",
    "000",
    "-1",
    "+1",
    "1e3",
    "2.5",
    " 1 0 ",
    "1,000",
    "9223372036854775808",
    "10000000000000000000",
    15000,
  ])
    await assert.rejects(create(invalid), /token budget/i);
  assert.deepEqual(writes, []);
  for (const [raw, expected] of [
    ["  ", undefined],
    [" 00015000 ", "15000"],
    ["1", "1"],
    ["9007199254740993", "9007199254740993"],
    ["9223372036854775807", "9223372036854775807"],
  ]) {
    await create(raw);
    assert.deepEqual(writes.at(-1), {
      threadId: "budget",
      action: "create",
      objective: "Review results",
      ...(expected && { tokenBudget: expected }),
    });
    assert.equal(client.state.goal.tokenBudget, expected ?? null);
    peer.notify("thread/goal/cleared", { threadId: "budget" });
  }
  observed = {
    threadId: "budget",
    objective: "Second visit",
    status: "paused",
    createdAt: 2,
    tokenBudget: "9007199254740993",
  };
  await client.openThread("other");
  await client.openThread("budget");
  assert.equal(client.state.goal.tokenBudget, "9007199254740993");
  peer.notify("thread/goal/updated", {
    threadId: "budget",
    goal: { ...observed, tokenBudget: "9223372036854775807" },
  });
  assert.equal(client.state.goal.tokenBudget, "9223372036854775807");
});

test("objective editing reads full text on demand and omits status and budget from its write", async (t) => {
  const threadId = "editable",
    other = "other";
  let goal = {
    threadId,
    objective: "Read the stored objective.",
    createdAt: 17,
    status: "complete",
    tokensUsed: 2,
    tokenBudget: 10,
  };
  const fullText = "\n  " + "🧭".repeat(4001) + "\nCheck results.\n  \n";
  const revision = "fixture-objective-revision";
  const calls = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get")
      p.respond(q, { goal, canManage: true });
    else if (q.method === "web/goal/change") calls.push(q);
    else return false;
    return true;
  });
  await client.openThread(threadId);
  await until(() => client.goalScope());
  const update = (patch) => {
    goal = { ...goal, ...patch };
    peer.notify("thread/goal/updated", { threadId, goal });
  };
  for (const status of [
    "active",
    "paused",
    "blocked",
    "usageLimited",
    "budgetLimited",
    "complete",
    "future",
  ]) {
    update({ status });
    assert.equal(
      client.goalScope().actions.includes("editObjective"),
      status !== "future",
    );
  }
  assert.deepEqual(calls, []);
  update({ status: "paused" });
  const edit = client.goalScope();
  const expected = {
    objective: goal.objective,
    status: goal.status,
    createdAt: goal.createdAt,
  };
  const reading = edit.readObjective();
  assert.deepEqual(calls[0].params, {
    threadId,
    action: "readObjective",
    expected,
  });
  assert.equal(client.state.goalSaving, null);
  update({ tokenBudget: 20, tokensUsed: 3 });
  peer.respond(calls[0], { objective: fullText, revision });
  assert.deepEqual(await reading, { objective: fullText, revision });
  const replacement = fullText.replace("Check results.", "Check once more.");
  const saving = edit.change("editObjective", replacement, undefined, revision);
  await assert.rejects(
    edit.change("editObjective", replacement, undefined, revision),
  );
  assert.deepEqual(calls[1].params, {
    threadId,
    action: "editObjective",
    expected,
    objective: replacement,
    revision,
  });
  update({ tokenBudget: 30, tokensUsed: 7 });
  peer.respond(calls[1], {
    goal: {
      ...goal,
      objective: "Read the new stored objective.",
      tokenBudget: 20,
      tokensUsed: 3,
    },
  });
  assert(await saving);
  assert.equal(client.state.goal.status, "paused");
  assert.equal(client.state.goal.tokenBudget, 30);
  assert.equal(client.state.goal.tokensUsed, 7);
  const stale = client.goalScope();
  update({ objective: "An external edit." });
  await assert.rejects(
    stale.change("editObjective", "Unsaved", undefined, revision),
    /changed/,
  );
  const late = client.goalScope().readObjective();
  await client.openThread(other);
  peer.respond(calls[2], { objective: "From the earlier session", revision });
  await assert.rejects(late, /changed/);
  assert.equal(calls.length, 3);
});

test("goal budget edits compare the original exact budget and allow live accounting while the form is open", async (t) => {
  const target = "main-budget";
  const goal = {
    threadId: target,
    objective: "Continue work",
    createdAt: 1,
    status: "budgetLimited",
    tokensUsed: 30,
    timeUsedSeconds: 3,
    updatedAt: 2,
    tokenBudget: "9007199254740993",
  };
  const writes = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, { canAcceptDirectInput: true }),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get")
      p.respond(q, { goal, canManage: true });
    else if (q.method === "web/goal/change") writes.push(q);
    else return false;
    return true;
  });
  await client.openThread(target);
  const event = (g) =>
    peer.notify("thread/goal/updated", { threadId: target, goal: g });
  const scope = client.goalScope();
  assert(
    scope.actions.includes("editBudget") &&
      scope.actions.includes("resumeWithBudget"),
  );
  for (const value of ["", "20", "30", "-4", "9223372036854775808"])
    await assert.rejects(
      scope.change("resumeWithBudget", undefined, value),
      /budget/i,
    );
  for (const value of ["0", "91.5", "9007199254740999x"])
    await assert.rejects(
      scope.change("editBudget", undefined, value),
      /budget/i,
    );
  assert.equal(writes.length, 0);
  event({ ...goal, tokensUsed: 45, timeUsedSeconds: 7, updatedAt: 3 });
  assert(scope.valid());
  await assert.rejects(
    scope.change("resumeWithBudget", undefined, "45"),
    /budget/i,
  );
  const pending = scope.change(
    "resumeWithBudget",
    undefined,
    " 0009223372036854775807 ",
  );
  assert.deepEqual(writes.at(-1).params, {
    threadId: target,
    action: "resumeWithBudget",
    expected: {
      objective: goal.objective,
      status: "budgetLimited",
      createdAt: 1,
      tokenBudget: goal.tokenBudget,
    },
    tokenBudget: "9223372036854775807",
  });
  event({ ...goal, tokensUsed: 46, timeUsedSeconds: 9, updatedAt: 4 });
  peer.respond(writes.at(-1), {
    goal: {
      ...goal,
      tokenBudget: "9223372036854775807",
      tokensUsed: 45,
      updatedAt: 3,
    },
  });
  assert(await pending);
  assert.equal(client.state.goal.status, "budgetLimited");
  assert.equal(client.state.goal.tokenBudget, "9223372036854775807");
  assert.equal(client.state.goal.tokensUsed, 46);
  assert.equal(client.state.goal.timeUsedSeconds, 9);
  assert(!scope.valid());
  const edit = client.goalScope(),
    clear = edit.change("editBudget", undefined, " ");
  assert.equal(writes.at(-1).params.tokenBudget, null);
  assert.equal(
    writes.at(-1).params.expected.tokenBudget,
    "9223372036854775807",
  );
  event({ ...goal, status: "paused", tokenBudget: 100, tokensUsed: 47 });
  peer.respond(writes.at(-1), { goal: { ...goal, tokenBudget: null } });
  assert(await clear);
  assert.equal(client.state.goal.status, "paused");
  assert.equal(client.state.goal.tokenBudget, 100);
  assert(!edit.valid());
  await assert.rejects(
    edit.change("editBudget", undefined, "500"),
    /goal changed/i,
  );
  const paused = client.goalScope();
  assert(!paused.actions.includes("resumeWithBudget"));
  const replace = paused.change("editBudget", undefined, "9007199254740995");
  assert.equal(writes.at(-1).params.expected.tokenBudget, "100");
  event({ ...goal, status: "paused", tokenBudget: 200, tokensUsed: 47 });
  peer.respond(writes.at(-1), {
    goal: { ...goal, status: "paused", tokenBudget: "9007199254740995" },
  });
  await replace;
  assert.equal(client.state.goal.tokenBudget, 200);
  for (const status of [
    "active",
    "paused",
    "blocked",
    "usageLimited",
    "complete",
    "future",
  ]) {
    event({ ...goal, status, tokenBudget: null });
    const actions = client.goalScope().actions;
    assert.equal(actions.includes("editBudget"), status !== "future");
    assert(!actions.includes("resumeWithBudget"));
  }
  event({ ...goal, tokenBudget: null, tokensUsed: 9007199254740992 });
  const uncertain = client
    .goalScope()
    .change("resumeWithBudget", undefined, "9223372036854775807");
  assert.equal(writes.at(-1).params.expected.tokenBudget, null);
  peer.respond(writes.at(-1), {
    goal: {
      ...goal,
      status: "budgetLimited",
      tokenBudget: "9223372036854775807",
    },
  });
  await uncertain;
  assert.equal(client.state.goal.status, "budgetLimited");
  event({ ...goal, tokenBudget: null, tokensUsed: "9007199254740993" });
  const exact = client.goalScope();
  await assert.rejects(
    exact.change("resumeWithBudget", undefined, "9007199254740993"),
    /budget/i,
  );
  const updated = exact.change(
    "resumeWithBudget",
    undefined,
    "9007199254740995",
  );
  event({ ...goal, tokenBudget: null, tokensUsed: "9007199254740995" });
  peer.respond(writes.at(-1), {
    goal: {
      ...goal,
      tokenBudget: "9007199254740995",
      tokensUsed: "9007199254740993",
    },
  });
  await updated;
  assert.equal(client.state.goal.tokenBudget, "9007199254740995");
  assert.equal(client.state.goal.tokensUsed, "9007199254740995");
});

test("goal permissions and pending changes follow the session visit", async (t) => {
  const reads = [],
    changes = [];
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "thread/resume")
      p.respond(q, {
        thread: row(q.params.threadId, 1, {
          canAcceptDirectInput: q.params.threadId !== "observer",
        }),
        initialTurnsPage: page(),
      });
    else if (q.method === "thread/goal/get") reads.push(q);
    else if (q.method === "web/goal/change") changes.push(q);
    else if (q.method === "thread/start")
      p.receive({
        id: q.id,
        error: { code: -32000, message: "Cannot open another session." },
      });
    else return false;
    return true;
  });
  const goal = {
    threadId: "one",
    objective: "Ship",
    status: "active",
    createdAt: 1,
  };
  await client.openThread("one");
  peer.notify("thread/goal/updated", { threadId: "one", goal });
  assert.equal(client.goalScope(), null);
  peer.respond(reads.at(-1), { goal: null, canManage: true });
  assert.equal(client.state.goal.objective, "Ship");
  const original = client.goalScope();
  const first = original.change("delete");
  assert.equal(changes.length, 1);
  await client.openThread("observer");
  peer.respond(reads.at(-1), {
    goal: { ...goal, threadId: "observer" },
    canManage: true,
  });
  assert.equal(client.goalScope(), null);
  peer.respond(changes[0], { goal: null });
  assert.equal(await first, false);
  assert.equal(client.state.goal.threadId, "observer");
  await client.openThread("one");
  peer.respond(reads.at(-1), { goal });
  assert.equal(client.goalScope(), null);
  await client.openThread("one");
  peer.respond(reads.at(-1), { goal, canManage: true });
  assert.equal(original.valid(), false);
  const stale = client.goalScope();
  peer.notify("thread/goal/cleared", { threadId: "one" });
  peer.notify("thread/goal/updated", { threadId: "one", goal });
  await assert.rejects(stale.change("delete"), /goal changed/);
  const failed = client.goalScope().change("pause");
  peer.receive({
    id: changes.at(-1).id,
    error: { code: -32000, message: "Goal changed elsewhere." },
  });
  await assert.rejects(failed, /changed elsewhere/);
  peer.respond(reads.at(-1), {
    goal: { ...goal, status: "blocked" },
    canManage: true,
  });
  assert(client.goalScope().actions.includes("resume"));
  const resumed = client.goalScope().change("resume");
  await assert.rejects(client.createSession(), /Cannot open/);
  peer.respond(changes.at(-1), { goal });
  assert.equal(await resumed, false);
  assert.equal(client.state.goalSaving, null);
  assert(client.goalScope().actions.includes("pause"));
  const lost = client.goalScope().change("pause");
  peer.close();
  await assert.rejects(lost, /after reconnecting/);
  assert.equal(client.goalScope(), null);
  assert.equal(client.state.goalSaving, null);
  assert.equal(changes.length, 4);
});

test("a side conversation uses only its own materialized goal", async (t) => {
  for (const storage of ["attached", "temporary"]) {
    const reads = [];
    const fallback = sideResponses({ storage });
    const { client, peer } = await fixture(t, (p, q) => {
      if (q.method !== "thread/goal/get") return fallback(p, q);
      const owner = q.params.threadId;
      reads.push(owner);
      p.respond(q, {
        goal: {
          threadId: owner,
          status: "active",
          objective: owner,
          createdAt: 1,
        },
        canManage: true,
      });
      return true;
    });
    await client.openThread(sideParent);
    await until(() => client.state.goal?.threadId === sideParent);
    await client.openThread(sideParent, sideChild);
    await setImmediate();
    assert.equal(
      client.state.goal?.threadId,
      storage === "attached" ? sideChild : undefined,
    );
    const expected =
      storage === "attached" ? [sideParent, sideChild] : [sideParent];
    assert.deepEqual(reads, expected);
    assert.equal(
      client.goalScope()?.threadId,
      storage === "attached" ? sideChild : undefined,
    );
    peer.notify("thread/goal/updated", {
      threadId: sideParent,
      goal: {
        threadId: sideParent,
        status: "active",
        objective: "Parent only",
      },
    });
    assert.notEqual(client.state.goal?.objective, "Parent only");
  }
});

test("a file watch follows one open preview across replacement and reconnection", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const watches = [],
    unwatches = [],
    changes = [];
  const { client, peer, peers } = await fixture(t, (p, request) => {
    if (request.method === "web/filePreview/watch") {
      watches.push(request);
      return true;
    }
    if (request.method === "web/filePreview/unwatch") {
      unwatches.push(request.params.watchId);
      p.respond(request, {});
      return true;
    }
    return false;
  });
  assert.equal(watches.length, 0);
  const watch = (path) =>
    client.watchFilePreview({ path }, () => changes.push(path));
  const changed = (p, watchId) =>
    p.notify("web/filePreview/changed", { watchId });
  const stopFirst = watch("/project/first.md");
  const stopNext = watch("/project/next.md");
  const [first, next] = watches;
  assert.equal(first.params.path, "/project/first.md");
  assert.deepEqual(unwatches, [first.params.watchId]);
  stopFirst();
  peer.respond(first, {});
  changed(peer, first.params.watchId);
  await setImmediate();
  assert.deepEqual(changes, []);
  peer.respond(next, {});
  await until(() => changes.length === 1);
  changed(peer, first.params.watchId);
  changed(peer, next.params.watchId);
  assert.deepEqual(changes, ["/project/next.md", "/project/next.md"]);

  peer.close();
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && watches.length === 3);
  const [reconnected] = watches.slice(2);
  assert.equal(reconnected.params.path, next.params.path);
  assert.notEqual(reconnected.params.watchId, next.params.watchId);
  changed(peer, next.params.watchId);
  peers[1].respond(reconnected, {});
  await until(() => changes.length === 3);
  changed(peers[1], next.params.watchId);
  const ended = (watchId) =>
    peers[1].notify("web/filePreview/watchEnded", { watchId });
  ended(reconnected.params.watchId);
  ended(reconnected.params.watchId);
  t.mock.timers.tick(1000);
  assert.equal(watches.length, 4);
  const rebound = watches[3];
  peers[1].respond(rebound, {});
  await until(() => changes.length === 4);
  ended(rebound.params.watchId);
  stopNext();
  t.mock.timers.tick(1000);
  changed(peers[1], reconnected.params.watchId);
  assert.equal(changes.length, 4);
  assert.deepEqual(unwatches, [
    first.params.watchId,
    rebound.params.watchId,
  ]);
  peers[1].close();
  t.mock.timers.tick(2000);
  await until(
    () => peers.length === 3 && client.state.connection === "connected",
  );
  assert.equal(watches.length, 4);
});

test("a sessionless file window only reads preferences and watches its file across reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { client, peer, peers } = await fixture(
    t,
    (p, q) => {
      if (q.method === "thread/list") p.respond(q, page([row("unrelated")]));
      else if (
        q.method === "web/filePreview/watch" ||
        q.method === "web/filePreview/unwatch"
      )
        p.respond(q, {});
      else return false;
      return true;
    },
    { filePreviewOnly: true },
  );
  let changes = 0;
  const stop = client.watchFilePreview(
    { path: "/sample/notes.md" },
    () => changes++,
  );
  await until(() => changes === 1 && client.state.preferences !== null);
  const allowed = [
    "initialize",
    "initialized",
    "web/preferences/get",
    "web/filePreview/watch",
  ];
  const methods = (p) => p.messages.map((q) => q.method);
  assert.deepEqual(methods(peer), allowed);

  peer.notify("account/updated", {});
  peer.notify("account/updated", { reason: "workspaceRoutingReady" });
  peer.notify("thread/unarchived", { threadId: "unrelated" });
  peer.notify("web/preferences/changed", {
    colorScheme: "dark",
    palette: "bright",
  });
  const watchId = peer.messages.find(
    (q) => q.method === "web/filePreview/watch",
  ).params.watchId;
  peer.notify("web/filePreview/changed", { watchId });
  await until(() => changes === 2);
  assert.equal(client.state.preferences.colorScheme, "dark");
  await client.refresh(true);
  await client.refreshAccountRateLimits();
  await client.refreshHostResources();
  t.mock.timers.tick(65_000);
  await setImmediate();
  assert.deepEqual(methods(peer), allowed);
  assert.deepEqual(client.state.threads, []);

  peer.close();
  t.mock.timers.tick(2000);
  await until(
    () =>
      peers.length === 2 &&
      changes === 3 &&
      client.state.preferences.colorScheme === "system",
  );
  stop();
  assert.deepEqual(methods(peers[1]), [
    "initialize",
    "initialized",
    "web/filePreview/watch",
    "web/preferences/get",
    "web/filePreview/unwatch",
  ]);
});

test("bound file previews attach only the verified owner metadata and retain worktree access", async (t) => {
  for (const storage of ["main", "attached", "temporary"]) {
    await t.test(storage, async (t) => {
      const owner = storage === "main" ? sideParent : sideChild;
      const fallback = sideResponses({ storage });
      const { client, peer } = await fixture(
        t,
        (p, q) => {
          if (q.method === "web/worktree/list") p.respond(q, { worktrees: [] });
          else if (q.method === "web/worktree/diff")
            p.respond(q, { files: [] });
          else return fallback(p, q);
          return true;
        },
        {
          singleThreadId: sideParent,
          initialSideId: storage === "main" ? null : sideChild,
          filePreviewOnly: true,
        },
      );
      await until(
        () => client.state.thread?.id === owner && !client.state.loadingThread,
      );
      assert.deepEqual(
        peer.messages
          .filter((m) => m.method === "thread/resume")
          .map((m) => m.params),
        (owner === sideParent ? [sideParent] : [sideParent, sideChild]).map(
          (threadId) => ({ threadId, excludeTurns: true }),
        ),
      );
      assert.deepEqual(client.state.turns, []);
      assert(!client.state.hasOlderTurns);
      peer.notify("thread/settings/updated", {
        threadId: owner,
        threadSettings: { cwd: "/changed", model: "demo" },
      });
      peer.notify("turn/completed", {
        threadId: owner,
        turn: turn("new", [user("q", "A new prompt")]),
      });
      peer.notify("thread/reverted", { threadId: owner, removedTurns: 1 });
      peer.notify("account/updated", {});
      await client.refresh(true);
      await client.refreshAccountRateLimits();
      await setImmediate();
      assert.equal(client.state.thread.cwd, "/changed");
      assert.deepEqual(client.state.turns, []);
      await client.listWorktrees();
      await client.readWorktreeDiff("/changed", "working");
      const worktree = peer.messages.filter((m) =>
        m.method?.startsWith("web/worktree/"),
      );
      assert.deepEqual(
        worktree.map((m) => m.params.threadId),
        [owner, owner],
      );
      const allowed = [
        "initialize",
        "initialized",
        "web/preferences/get",
        "thread/resume",
        "web/sideConversation/open",
        "thread/unsubscribe",
        "web/worktree/list",
        "web/worktree/diff",
      ];
      assert.deepEqual(
        peer.messages.filter((m) => !allowed.includes(m.method)),
        [],
      );
      peer.notify("thread/archived", { threadId: sideParent });
      await assert.rejects(client.listWorktrees());
    });
  }
});

test("a file preview uses the metadata-only fallback and declines an archived owner", async (t) => {
  for (const archived of [false, true]) {
    await t.test(archived ? "archived" : "read-only", async (t) => {
      const { client, peer } = await fixture(
        t,
        (p, q) => {
          if (q.method === "initialize")
            p.respond(q, { codexHome: "/fixture", userAgent: "codex/0.170.0" });
          else if (q.method === "thread/resume")
            p.receive({
              id: q.id,
              error: {
                code: -32000,
                message: "Writer leased by another daemon",
              },
            });
          else if (q.method === "thread/read")
            p.respond(q, {
              thread: row(sideParent, 1, {
                path: `/fixture/${archived ? "archived_sessions" : "sessions"}/record`,
                cwd: "/sample",
              }),
            });
          else if (q.method === "web/worktree/list")
            p.respond(q, { worktrees: [] });
          else return false;
          return true;
        },
        { singleThreadId: sideParent, filePreviewOnly: true },
      );
      await until(
        () =>
          !client.state.loadingThread &&
          (client.state.thread || client.state.sessionUnavailable),
      );
      assert.deepEqual(
        peer.messages
          .filter((m) => m.method === "thread/read")
          .map((m) => m.params),
        [{ threadId: sideParent, includeTurns: false }],
      );
      assert(!peer.messages.some((m) => m.method === "thread/turns/list"));
      if (archived) {
        assert.match(client.state.sessionUnavailable, /archived/);
        await assert.rejects(client.listWorktrees());
      } else {
        assert.equal(client.state.thread.canAcceptDirectInput, false);
        assert.deepEqual(await client.listWorktrees(), []);
      }
    });
  }
});

test("an unrelated RPC response does not acknowledge a file watch", async (t) => {
  let registered;
  const { client, peer } = await fixture(t, (p, req) => {
    if (req.method !== "web/filePreview/watch") return false;
    registered = req.params.watchId;
    p.respond(req, page());
    return true;
  });
  let changes = 0;
  client.watchFilePreview({ path: "/project/sample.txt" }, () => changes++);
  await setImmediate();
  peer.notify("web/filePreview/changed", { watchId: registered });
  assert.equal(changes, 0);
});

test("unsupported preview watches leave reads available and recheck once after disconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let reads = 0;
  const attempts = [];
  const { client, peer, peers } = await fixture(t, (p, req) => {
    if (req.method === "web/filePreview/watch") {
      attempts.push(req.params.watchId);
      p.receive({
        id: req.id,
        error: { code: -32601, message: "Unknown method" },
      });
      return true;
    }
    if (req.method === "web/filePreview/unwatch") {
      p.respond(req, {});
      return true;
    }
    return false;
  });
  const stop = client.watchFilePreview(
    { path: "/project/report.md" },
    () => reads++,
  );
  await setImmediate();
  assert.equal(attempts.length, 1);
  peer.notify("web/filePreview/changed", { watchId: attempts[0] });
  assert.equal(reads, 0);
  peer.close();
  t.mock.timers.tick(2000);
  await until(() => peers.length === 2 && reads === 1);
  assert.equal(client.state.error, null);
  stop();
});

test("an incomplete decision check can retry malformed, stalled and failed pages without accepting late owners", async (t) => {
  const sample = row("aaaabbbb-0000-4000-8000-000000000001", 1, {
    cwd: "/studio",
    source: "cli",
  });
  const aborts = [];
  t.mock.method(AbortSignal, "timeout", () => {
    const c = new AbortController();
    aborts.push(c);
    return c.signal;
  });
  let handler, held;
  const { client, peer } = await fixture(t, (p, q) => {
    if (
      q.method === "thread/list" &&
      q.params.archived === false &&
      !q.params.sectionId
    ) {
      if (handler) handler(p, q);
      else p.respond(q, page());
      return true;
    }
    return false;
  });
  await until(() => client.state.catalogStatus === "ready");
  for (const bad of [
    page([], 4),
    page([], "more"),
    page([sample, sample]),
    page([{ ...sample, source: "not-a-source" }]),
  ]) {
    handler = (p, q) => p.respond(q, bad);
    await client.checkOlderDecisions();
    assert.equal(client.decisionCoverage().status, "retry");
  }
  handler = (p, q) => (held = q);
  const stalled = client.checkOlderDecisions();
  await until(() => held);
  const expired = held;
  aborts.at(-1).abort();
  await stalled;
  assert.equal(client.decisionCoverage().status, "retry");
  peer.respond(expired, page([sample]));
  assert.deepEqual(client.state.threads, []);
  handler = (p, q) =>
    p.respond(
      q,
      q.params.sourceKinds.length ? page() : page([sample], "repeat"),
    );
  await client.checkOlderDecisions();
  assert.deepEqual(client.decisionCoverage(), { status: "retry", checked: 1 });
  handler = (_, q) => (held = q);
  held = null;
  const previous = client.checkOlderDecisions();
  await until(() => held);
  peer.notify("account/updated", {});
  await previous;
  peer.respond(held, page([sample]));
  await until(() => client.state.catalogStatus === "ready");
  assert.equal(client.decisionCoverage(), null);
  assert.deepEqual(client.state.threads, []);
  held = null;
  const pending = client.checkOlderDecisions();
  await until(() => held);
  peer.close();
  await pending;
  assert.equal(client.decisionCoverage(), null);
  assert.equal(client.state.connection, "disconnected");
});

test("one failed visible history can be retried even after the catalog is exhausted", async (t) => {
  const sample = row("aaaabbbb-0000-4000-8000-000000000001", 1, {
    source: "cli",
    cwd: "/studio",
  });
  const question = {
    type: "agentMessage",
    id: "choice",
    delivery: "async",
    text: "Continue?",
    questions: [{ title: "Continue?", options: ["Yes", "No"] }],
  };
  let failed = true,
    ownerVisible = true;
  const { client } = await fixture(t, (p, q) => {
    if (q.method === "initialize") p.respond(q, { webCatalogItemPage: true });
    else if (q.method === "thread/list")
      p.respond(
        q,
        page(
          q.params.sourceKinds.length || q.params.sectionId || !ownerVisible
            ? []
            : [sample],
        ),
      );
    else if (q.method === "thread/turns/list") {
      // A decision scan gives the header and its items independent request timeouts.
      assert.equal(Array.isArray(q.params.webCatalogItemPage), failed);
      if (failed)
        p.receive({
          id: q.id,
          error: { code: -32000, message: "Unavailable" },
        });
      else p.respond(q, page([turn("t", [])]));
    } else if (q.method === "thread/items/list")
      p.respond(q, page([{ item: question }]));
    else return false;
    return true;
  });
  await until(() => client.decisionCoverage()?.status === "unreadable");
  assert.equal(client.hasMoreCatalogThreads, false);
  failed = false;
  await client.checkOlderDecisions();
  assert.deepEqual(client.decisionCoverage(), { status: "done", checked: 1 });
  assert(client.state.threads[0].hasPendingAsyncQuestion);
  ownerVisible = false;
  await client.refresh();
  assert.deepEqual(client.state.threads, []);
});

test("a failed revalidation withholds only a discovered decision and the next check can recover it", async (t) => {
  const indexed = Array.from({ length: 26 }, (_, i) =>
    row(`01000100-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, 100 - i, {
      source: "cli",
      cwd: "/collection",
    }),
  );
  const old = indexed.at(-1),
    question = {
      type: "agentMessage",
      id: "ask",
      delivery: "async",
      text: "Continue?",
      questions: [{ title: "Continue?", options: ["Yes", "No"] }],
    };
  let failure = false,
    owned = true,
    answered = false;
  const { client, peer } = await fixture(t, (p, q) => {
    const args = q.params;
    if (q.method === "thread/list") {
      if (args.includedThreadIds && failure) {
        p.receive({
          id: q.id,
          error: { code: -32000, message: "Temporary metadata failure" },
        });
        return true;
      }
      const rows =
        args.sectionId || args.sourceKinds.length
          ? []
          : indexed.filter(
              (r) =>
                (owned || r !== old) &&
                (!args.includedThreadIds ||
                  args.includedThreadIds.includes(r.id)),
            );
      const i = Number(args.cursor) || 0,
        n = i + args.limit;
      p.respond(q, page(rows.slice(i, n), n < rows.length ? String(n) : null));
    } else if (q.method === "thread/turns/list")
      p.respond(q, page([turn("t", [])]));
    else if (q.method === "thread/items/list")
      p.respond(
        q,
        page(
          args.threadId === old.id
            ? [{ item: answered ? user("newer", "A new task") : question }]
            : [],
        ),
      );
    else return false;
    return true;
  });
  await until(() => client.state.catalogStatus === "ready");
  const hit = () => client.state.threads.find((r) => r.id === old.id);
  await client.checkOlderDecisions();
  assert(hit().hasPendingAsyncQuestion);
  indexed.unshift(indexed.pop());
  old.recencyAt = 200;
  await client.refresh();
  assert.equal(client.state.threads[0].id, old.id);
  indexed.push(indexed.shift());
  delete old.recencyAt;
  await client.refresh();
  assert(
    hit()?.hasPendingAsyncQuestion,
    "A pending decision must survive leaving the recent page",
  );
  failure = true;
  await client.refresh(true);
  assert.equal(client.state.catalogStatus, "ready");
  assert.equal(client.state.threads.length, 25);
  assert(!hit());
  assert.equal(client.decisionCoverage().status, "retry");
  failure = false;
  await client.checkOlderDecisions();
  assert(hit().hasPendingAsyncQuestion);
  owned = false;
  await client.refresh(true);
  assert(!hit());
  assert.equal(client.state.catalogStatus, "ready");
  owned = true;
  await client.checkOlderDecisions();
  assert(hit().hasPendingAsyncQuestion);
  answered = true;
  await client.checkOlderDecisions();
  await client.refresh(true);
  assert(!hit());
  answered = false;
  await client.checkOlderDecisions();
  assert(hit().hasPendingAsyncQuestion);
  peer.notify("thread/archived", { threadId: old.id });
  assert(!hit());
});

test("a newer read notification wins over a delayed receipt snapshot for a verified unread session", async (t) => {
  const rows = Array.from({ length: 27 }, (_, i) =>
    row(`41000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, 100 - i, {
      source: "cli",
      cwd: "/studio",
    }),
  );
  const older = rows.at(-1);
  let unread = true,
    revision = 1,
    hold = false,
    release,
    archived = false,
    foreign = false;
  const receipt = (r) => ({
    revision: String(revision),
    firstUnread: r === older && unread ? { type: "threadStart" } : null,
  });
  const { client, peer } = await fixture(t, (p, q) => {
    if (q.method === "initialize") {
      p.respond(q, { userAgent: "sample/0.174.0" });
      return true;
    }
    if (q.method !== "thread/list") return false;
    const a = q.params,
      records = rows.filter(
        (r) =>
          !a.sourceKinds.length &&
          !a.sectionId &&
          (!a.includedThreadIds || a.includedThreadIds.includes(r.id)) &&
          (r !== older || (!archived && !foreign)),
      );
    const i = Number(a.cursor) || 0,
      end = i + a.limit,
      items = records.slice(i, end),
      result = {
        ...page(items, end < records.length ? String(end) : null),
        readStates: Object.fromEntries(items.map((r) => [r.id, receipt(r)])),
      };
    if (hold && a.includedThreadIds?.includes(older.id)) {
      hold = false;
      release = () => p.respond(q, result);
    } else p.respond(q, result);
    return true;
  });
  const change = (value) => {
    unread = value;
    revision++;
    peer.notify("thread/readState/changed", {
      threadId: older.id,
      readState: receipt(older),
    });
  };
  const hit = () =>
    client.state.threads.find((row) => row.id === older.id)?.readState
      ?.firstUnread;
  await until(() => client.state.catalogStatus === "ready");
  await client.findOlderUnread();
  assert(hit());
  async function late(initial, latest) {
    unread = initial;
    hold = true;
    release = null;
    const job = client.refresh(true);
    await until(() => release);
    change(latest);
    release();
    await job;
    await client.refresh(true);
    assert.equal(Boolean(hit()), latest);
  }
  await late(false, true);
  await late(true, false);
  unread = true;
  await client.findOlderUnread();
  await client.findOlderUnread();
  assert(hit());
  foreign = true;
  await client.refresh(true);
  assert(!hit());
  foreign = false;
  await client.findOlderUnread();
  await client.findOlderUnread();
  assert(hit());
  archived = true;
  peer.notify("thread/archived", { threadId: older.id });
  await client.refresh(true);
  assert(!hit());
  assert(
    !peer.messages.some((q) =>
      [
        "thread/resume",
        "thread/readState/update",
        "web/catalog/readState/update",
      ].includes(q.method),
    ),
  );
});

const plugin = (name, path) => ({ type: "mention", name, path });
const field = (text, marks = []) => ({ type: "text", text, text_elements: marks });
const notePath = "plugin://notes@local?site=sites-project://team%2Fmain#view";
const secondPath = "plugin://notes@other?site=archive";
const span = (text, token, occurrence = 0) => {
  const start = text.split(token).slice(0, occurrence + 1).join(token).length;
  return { byteRange: { start: Buffer.byteLength(text.slice(0, start)), end: Buffer.byteLength(text.slice(0, start + token.length)) }, placeholder: token };
};

test("recalled plugin bindings follow the native UTF-8 element across split text parts", () => {
  const prompt = recalledPluginPrompt([field("🌲: @notes is literal. "), field("Select @notes.", [span("Select @notes.", "@notes")]), plugin("notes", notePath)]);
  const at = prompt.text.lastIndexOf("@notes");
  assert.deepEqual(prompt.bindings, [{ start: at, end: at + 6, name: "notes", path: notePath }]);
  assert.deepEqual(editPluginBindings(prompt.text, "✓ " + prompt.text, prompt.bindings, { start: 0, end: 0 }), [{ ...prompt.bindings[0], start: at + 2, end: at + 8 }]);
  assert.deepEqual(editPluginBindings(prompt.text, prompt.text.replace("Select @notes", "Select holiday"), prompt.bindings), []);
});

test("explicit linked targets keep parameters and same-name literal text stays unbound", () => {
  const raw = "Literal @notes, [@notes](" + notePath + "), [@notes](" + secondPath + ")";
  const view = recalledPluginPrompt([field(raw)]);
  assert.equal(view.text, "Literal @notes, @notes, @notes");
  assert.deepEqual(view.bindings.map(b => b.path), [notePath, secondPath]);
  assert.deepEqual(view.bindings.map(b => view.text.slice(b.start, b.end)), ["@notes", "@notes"]);
  const from = view.text.lastIndexOf("@notes");
  const removed = editPluginBindings(view.text, view.text.slice(0, from), view.bindings, { start: from, end: from + 6 });
  assert.deepEqual(removed.map(b => b.path), [notePath]);
  assert.deepEqual(recalledPluginPrompt([field("@notes [@notes](https://example.org/)")]).bindings, []);
});

test("an ambiguous legacy binding retains its native target without assigning a duplicate occurrence", () => {
  const prompt = recalledPluginPrompt([field("Compare @notes with @notes"), plugin("notes", notePath)]);
  const [b] = prompt.bindings;
  assert.equal(b.start, null);
  assert.equal(b.path, notePath);
  assert.equal(b.candidates.length, 2);
  assert.equal(editPluginBindings(prompt.text, prompt.text + " again", [b]).length, 1);
  assert.deepEqual(editPluginBindings(prompt.text, "Compare @notes with ", [b]), []);
  assert.deepEqual(recalledPluginPrompt([field("a@notes.example")]).bindings, []);
});

test("explicit elements take priority over another equal label and ignore unrelated formatting", () => {
  const raw = "🌲 @notes then $notes"; const selected = span(raw, "$notes");
  const saved = recalledPluginPrompt([field(raw, [selected]), plugin("notes", notePath)]);
  assert.equal(saved.bindings.length, 1);
  assert.equal(saved.text.slice(saved.bindings[0].start, saved.bindings[0].end), "$notes");
  const formatted = field("From @notes", [{ byteRange: { start: 4, end: 11 }, placeholder: "example" }]);
  assert.deepEqual(recalledPluginPrompt([formatted, plugin("notes", notePath)]).bindings, []);
});

test("recall maps shared and unsorted byte boundaries and ignores offsets inside a code point", () => {
  const text = "🌲 @notes and @notes";
  const first = span(text, "@notes"), second = span(text, "@notes", 1);
  const inside = { byteRange: { start: 1, end: first.byteRange.end }, placeholder: "@notes" };
  const literal = { ...first, placeholder: "literal" };
  const saved = recalledPluginPrompt([field(text, [second, inside, literal, second]), plugin("notes", notePath)]);
  const start = text.lastIndexOf("@notes");
  assert.deepEqual(saved.bindings, [{ start, end: start + 6, name: "notes", path: notePath }]);
});
