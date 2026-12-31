const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

async function checkProgressHierarchy(entry, touch) {
  const layout = await entry.evaluate((element) => {
    const title = element.querySelector(":scope > .session-face .row-title > bdi");
    const toggle = element.querySelector(":scope > .agent-branch > button");
    const progress = toggle.querySelector(".agent-branch-label > span");
    const icon = toggle.querySelector(".icon");
    const dir = getComputedStyle(element).direction;
    const start = (node) => {
      const bounds = node.getBoundingClientRect();
      return dir === "rtl" ? -bounds.right : bounds.left;
    };
    return {
      title: start(title),
      icon: start(icon),
      progress: start(progress),
      titleSize: parseFloat(getComputedStyle(title).fontSize),
      progressSize: parseFloat(getComputedStyle(progress).fontSize),
      titleWeight: Number(getComputedStyle(title).fontWeight),
      progressWeight: Number(getComputedStyle(progress).fontWeight),
      targetHeight: toggle.getBoundingClientRect().height,
      fits: element.scrollWidth <= element.clientWidth + 1,
    };
  });
  assert(layout.icon >= layout.title - 1 && layout.progress > layout.icon);
  assert(layout.progressSize <= layout.titleSize * 0.85);
  assert(layout.progressWeight < layout.titleWeight);
  assert(layout.fits);
  if (touch) assert(layout.targetHeight >= 44);
}

async function check(browser, width, touch) {
  const page = await browser.newPage({ viewport: { width, height: 780 }, hasTouch: touch, isMobile: touch });
  const rows = [], writes = [], errors = [], scans = [];
  const turns = new Map();
  let socket;
  function session(n, name, parent, agentPath) {
    rows.push({ id: id(n), name, cwd: "/workspace", updatedAt: 100 - n, historyMode: "paginated", status: { type: "idle" },
      source: parent ? { subAgent: { thread_spawn: { parent_thread_id: id(parent), agent_path: agentPath } } } : "cli",
      ...(parent && { parentThreadId: id(parent), threadSource: "subagent" }) });
  }
  session(1, "Release notes");
  session(2, "Research", 1, "/root/research");
  session(3, "Review", 1, "/root/review");
  session(4, "Details", 2, "/root/research/details");
  session(5, "Independent session");
  session(6, "Older notes", 1, "/root/notes");
  session(7, "Earlier detail", 6, "/root/notes/appendix");
  const hit = node => touch ? node.tap() : node.click();
  const list = page.locator("#session-list"), entry = n => list.locator("#session-entry-" + id(n));
  const row = n => entry(n).locator(":scope > .session-face > .session-row");
  const toggle = n => entry(n).locator(":scope > .agent-branch > .agent-branch-toggle");
  const top = list.locator(":scope > .session-entry"), query = page.locator("#query");
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([], ({ id: seq, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") { socket = peer; send({ userAgent: "codex/0.177.4" }); }
      else if (method === "web/preferences/get") {
        send({
          sessionColorStyle: "marker",
          sessionColors: { [id(1)]: "rose" },
          ...(width === 320 && { mobileFontSizes: { other: 22 } }),
        });
      }
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        if (kinds.includes("subAgentThreadSpawn")) {
          assert(params.currentAccountOnly && params.useStateDbOnly && params.archived === false);
          scans.push(params.cursor || null);
          send({ data: rows.filter(row => row.parentThreadId && (params.cursor ? row.id === id(7) : row.id !== id(7))),
            nextCursor: params.cursor ? null : "older-agents" });
          return true;
        }
        const data = rows.filter(row => row.id !== id(6) && row.id !== id(7) &&
          !params.sectionId && !params.archived && (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) &&
          (!params.parentThreadId || row.parentThreadId === params.parentThreadId) &&
          (kinds.length ? kinds.includes(row.source === "cli" ? "cli" : "subAgent") || (kinds.includes("subAgentThreadSpawn") && row.parentThreadId) : row.source === "cli"));
        send({ data, nextCursor: null });
      } else if (method === "thread/turns/list") {
        send({ data: turns.has(params.threadId) ? [turns.get(params.threadId)] : [], nextCursor: null });
      } else if (method === "thread/read" || method === "thread/resume") {
        const thread = rows.find(row => row.id === params.threadId);
        if (method === "thread/resume") writes.push(thread.id);
        send({ thread, initialTurnsPage: { data: [], nextCursor: null } });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(toggle(1)).toBeVisible();
    await expect(top).toHaveCount(2);
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await expect(toggle(1)).toContainText("3 agents");
    await checkProgressHierarchy(entry(1), touch);
    assert(scans.includes("older-agents"));
    await expect(entry(2)).toHaveCount(0);
    // Horizontal arrows navigate the family from session rows without opening a conversation.
    const handled = (control, key, flags = {}) => control.evaluate((el, init) =>
      !el.dispatchEvent(new KeyboardEvent("keydown", { bubbles:true, cancelable:true, ...init })), {key, ...flags});
    await row(5).focus();
    await expect(row(5)).toHaveAttribute("aria-keyshortcuts", "F2 P");
    assert.equal(await handled(row(5), "ArrowLeft"), false);
    assert.equal(await handled(row(5), "ArrowRight"), false);
    await row(1).focus();
    await expect(row(1)).toHaveAttribute("aria-keyshortcuts", "F2 P ArrowRight");
    for (const flag of ["altKey", "shiftKey", "ctrlKey", "metaKey", "isComposing"])
      assert.equal(await handled(row(1), "ArrowRight", {[flag]:true}), false);
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.down("ArrowRight");
    await page.keyboard.down("ArrowRight");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "true");
    await expect(row(1)).toBeFocused();
    await expect(row(1)).toHaveAttribute("aria-keyshortcuts", "F2 P ArrowLeft ArrowRight");
    await page.keyboard.up("ArrowRight");
    await row(1).press("ArrowRight");
    await expect(row(2)).toBeFocused();
    await row(2).press("ArrowRight");
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "true");
    await expect(row(2)).toBeFocused();
    if (touch) {
      await hit(entry(2).locator(":scope > .session-face > .row-more"));
      await hit(page.getByRole("menuitem", { name: "Preview session", exact: true }));
    } else {
      await row(2).press("p");
    }
    const preview = page.getByRole("dialog", { name: "Session preview" });
    const title = preview.locator("#catalog-preview-title");
    await expect(title).toHaveText("Research");
    await hit(preview.getByRole("button", { name: "Previous session" }));
    await expect(title).toHaveText("Release notes");
    const next = preview.getByRole("button", { name: "Next session" });
    await hit(next);
    await expect(title).toHaveText("Research");
    await hit(next);
    await expect(title).toHaveText("Details");
    await hit(preview.getByRole("button", { name: "Close", exact: true }));
    await expect(row(4)).toBeFocused();
    await row(2).focus();
    await row(2).press("ArrowRight");
    await expect(row(4)).toBeFocused();
    await row(4).press("ArrowLeft");
    await expect(toggle(2)).toBeFocused();
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "true");
    await row(3).focus();
    await expect(row(3)).toHaveAttribute("aria-keyshortcuts", /\bArrowLeft$/);
    await row(3).press("ArrowLeft");
    await expect(toggle(1)).toBeFocused();
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "true");
    await row(2).press("ArrowLeft");
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "false");
    await expect(row(2)).toBeFocused();
    await row(2).press("ArrowLeft");
    await expect(toggle(1)).toBeFocused();
    const more = entry(3).locator(":scope > .session-face > .row-more");
    await more.focus();
    assert.equal(await handled(more,"ArrowLeft"), false);
    await expect(more).toBeFocused();
    const select = page.locator("#select-sessions");
    await hit(select);
    await hit(row(3));
    await expect(row(3)).toHaveAttribute("aria-pressed", "true");
    await row(3).press("ArrowLeft");
    await expect(toggle(1)).toBeFocused();
    await expect(row(3)).toHaveAttribute("aria-pressed", "true");
    await hit(row(2));
    await hit(page.locator("#selection-actions"));
    await hit(page.getByRole("menuitem", { name: "Preview selected sessions", exact: true }));
    const selected = page.getByRole("dialog", { name: "Selected sessions", exact: true });
    await expect(selected.locator("#catalog-preview-position")).toHaveText("1 of 2");
    const first = await selected.locator("#catalog-preview-title").innerText();
    await hit(selected.getByRole("button", { name: "Next session" }));
    const second = await selected.locator("#catalog-preview-title").innerText();
    assert.deepEqual([first, second].sort(), ["Research", "Review"]);
    await hit(selected.getByRole("button", { name: "Close", exact: true }));
    await hit(select);
    await row(1).press("ArrowLeft");
    await expect(row(1)).toBeFocused();
    await expect(entry(2)).toHaveCount(0);
    assert.deepEqual(writes, []);
    if (touch) assert((await toggle(1).boundingBox()).height >= 44);
    if (touch) await hit(toggle(1)); else await toggle(1).press("Enter");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "true");
    await expect(entry(1).locator(":scope > .agent-branch > ul > .session-entry")).toHaveCount(3);
    await expect(entry(2).locator(".row-title").first()).toHaveText("/root/research");
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "false");
    await checkProgressHierarchy(entry(2), touch);
    await expect(toggle(6)).toHaveAttribute("aria-expanded", "false");
    await toggle(6).press("ArrowRight");
    await expect(entry(7)).toBeVisible();
    await toggle(6).press("ArrowLeft");
    await expect(entry(7)).toHaveCount(0);
    const visits = await row(5).evaluateHandle(node => {
      let count = 0;
      node.toggleAttribute = function (key, ...args) {
        if (key === "data-query-result") count++;
        return Element.prototype.toggleAttribute.call(this, key, ...args);
      };
      return () => { delete node.toggleAttribute; return count; };
    });
    socket.send(JSON.stringify({ method: "thread/status/changed",
      params: { threadId: id(3), status: { type: "active", activeFlags: ["waitingOnApproval"] } } }));
    await expect(toggle(1)).toContainText("1 awaiting approval");
    await expect(row(3).locator(".pill")).toHaveAttribute("data-status", "approval");
    assert.equal(await visits.evaluate(restore => restore()), 0, "A child status change should leave unrelated rows alone");
    await visits.dispose();
    socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: id(3), status: { type: "idle" } } }));
    await expect(row(3).locator(".pill")).toHaveAttribute("data-status", "idle");
    const finished = {id:"review-turn",status:"completed",items:[],startedAt:120,completedAt:125};
    turns.set(id(3), finished);
    socket.send(JSON.stringify({method:"turn/completed", params:{threadId:id(3), turn:finished}}));
    await expect(toggle(1)).toContainText("1 of 3 agents completed");
    await expect(entry(4)).toHaveCount(0);
    await hit(toggle(2));
    await expect(entry(2).locator(":scope > .agent-branch > ul > .session-entry")).toHaveCount(1);
    await page.locator("#grouping").selectOption("project");
    await expect(entry(4)).toBeVisible();
    await expect(top).toHaveCount(2);
    await page.locator("#grouping").selectOption("recent");
    await hit(toggle(1));
    await expect(entry(4)).toHaveCount(0);
    await query.fill("/root/research/details");
    await expect(entry(4)).toBeVisible();
    await expect(top).toHaveCount(0); // Unmatched ancestors provide context for the result.
    await expect(entry(4).locator(".row-title")).toContainText("/root/research/details");
    const contextParent = list.locator(`button[aria-controls="session-agent-children-${id(2)}"]`);
    await row(4).press("ArrowLeft");
    await expect(contextParent).toBeFocused();
    await contextParent.press("ArrowRight");
    await expect(row(4)).toBeFocused();
    await query.fill("");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await expect(entry(4)).toHaveCount(0);
    await page.reload();
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await hit(toggle(1));
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "false");
    rows.splice(rows.findIndex(row => row.id === id(7)), 1);
    socket.send(JSON.stringify({method:"thread/archived",params:{threadId:id(7)}}));
    await expect(toggle(6)).toHaveCount(0);
    assert.deepEqual(writes, []);
    await hit(entry(3).locator(".session-row"));
    await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(id(3));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function accountChange(browser) {
  const page = await browser.newPage();
  const parent = {id:id(21),name:"Planning",cwd:"/workspace",source:"cli",updatedAt:9,status:{type:"idle"}};
  const saved = n => ({...parent,id:id(n),source:{subAgent:{thread_spawn:{parent_thread_id:parent.id,agent_path:"/root/agent-"+n}}}});
  const agents = [saved(23)];
  let scope = 1, socket, finish;
  const scanning = Promise.withResolvers();
  try {
    await fixture([], ({id:seq, method, params, peer}) => {
      const send = result => peer.send(JSON.stringify({id:seq,result}));
      if (method === "initialize") { socket = peer; send({userAgent:"codex/0.177.4"}); }
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        if (kinds.includes("subAgentThreadSpawn") && scope === 1) {
          if (!finish) { finish = () => send({data:[saved(22)],nextCursor:null}); scanning.resolve(); }
          else send({data:[],nextCursor:null});
        } else {
          const data = params.archived || params.sectionId ? [] : !kinds.length ? [parent]
            : kinds.includes("subAgentThreadSpawn") ? agents : [];
          send({data,nextCursor:null});
        }
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await scanning.promise;
    scope = 2;
    socket.send(JSON.stringify({method:"account/updated",params:{}}));
    const toggle = page.locator(`button[aria-controls="session-agent-children-${parent.id}"]`);
    await expect(toggle).toHaveAttribute("aria-expanded","false");
    await toggle.click();
    await expect(page.locator("#session-entry-"+id(23))).toBeVisible();
    finish();
    await expect(toggle).toHaveText("1 agent");
    await expect(page.locator("#session-entry-"+id(22))).toHaveCount(0);
    const collapse = page.locator("#collapse-agent-branches");
    await expect(collapse).toBeEnabled();
    const parentRow = page.locator(`.session-row[data-thread-id="${parent.id}"]`);
    await parentRow.focus();
    agents.length = 0;
    socket.send(JSON.stringify({ method: "thread/archived", params: { threadId: id(23) } }));
    await expect(toggle).toHaveCount(0);
    await expect(parentRow).toBeFocused();
    await expect(collapse).toBeDisabled();
  } finally { await page.close(); }
}

async function sideChats(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 390 : 1200, height: 780 }, hasTouch: touch, isMobile: touch });
  const parents = [31, 32].map(n => ({
    id: id(n), name: n === 32 ? "Release planning" : "Session " + n, cwd: "/workspace", updatedAt: 100, source: "cli",
    historyMode: "paginated", status: { type: "idle" }, canAcceptDirectInput: true,
  }));
  const sides = [
    { parentId: id(31), id: id(33), name: "Index notes", active: true },
    { parentId: id(31), id: id(34), preview: "Index notes\nSecond line" },
    { parentId: id(31), id: id(35) },
    { parentId: id(32), id: id(36), preview: "Release checklist\nSecond line" },
  ].map((chat, index) => ({ active: false, storage: "attached", preview: "", updatedAt: Math.floor(Date.now() / 1000) - index, ...chat }));
  const opens = [];
  // Hold startup preview replies through the side-name render check.
  let pendingPreviews = [];
  let peerSocket, holdRecent = false, releaseRecent;
  const draft = "Review the agenda.";
  try {
    await page.addInitScript(({ parent, draft }) => sessionStorage.setItem("codex-draft:" + parent, draft), { parent: id(31), draft });
    await fixture([], ({ id: seq, method, params, peer }) => {
      peerSocket = peer;
      const send = result => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") send({ userAgent: "codex/0.178.0" });
      else if (method === "thread/turns/list" && pendingPreviews && parents.some(p => p.id === params.threadId))
        pendingPreviews.push(() => send({ data: [], nextCursor: null }));
      else if (method === "web/catalogViews/owner") send({ owner: "a".repeat(64) });
      else if (method === "thread/list") {
        const data = params.archived || params.sectionId || params.sourceKinds?.length ? [] : parents;
        send({ data, nextCursor: null });
      } else if (method === "web/sideConversation/recent") {
        const reply = () => send({ chats: sides.filter(chat => params.threadIds.includes(chat.parentId)) });
        if (holdRecent) releaseRecent = reply;
        else reply();
      } else if (method === "web/sideConversation/open") {
        opens.push(params);
        assert(sides.some(chat => chat.parentId === params.threadId && chat.id === params.sideThreadId));
        send({ threadId: params.sideThreadId, storage: "attached" });
      } else if (method === "thread/read" || method === "thread/resume") {
        const side = sides.find(chat => chat.id === params.threadId);
        const thread = parents.find(parent => parent.id === params.threadId) ||
          { ...parents[0], ...side, attachedToThreadId: side?.parentId, threadSource: "tui_side_chat" };
        send({ thread, initialTurnsPage: { data: [], nextCursor: null } });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const list = page.locator("#session-list"), entry = n => list.locator("#session-entry-" + id(n));
    const row = entry(31).locator(":scope > .session-face > .session-row");
    const recent = entry(31).getByRole("list", { name: "Recent side chats for Session 31" });
    const pick = n => recent.locator(`button[data-side-id="${id(n)}"]`);
    await expect(recent.getByRole("button")).toHaveCount(3);
    await expect(pick(33)).toHaveAccessibleName(/Index notes · 00000033 Active/);
    await expect(pick(34)).toHaveAccessibleName("Index notes · 00000034");
    await expect(pick(35)).toHaveAccessibleName("Side chat · 00000035");
    const rename = (child, name) => peerSocket.send(JSON.stringify({
      method: "thread/name/updated", params: { threadId: id(child), threadName: name },
    }));
    await pick(34).focus();
    await page.evaluate(() => {
      const toggle = Element.prototype.toggleAttribute;
      window.parentUpdates = 0;
      Element.prototype.toggleAttribute = function(name, ...rest) {
        if (name === "data-query-result" && this.matches(".session-row")) window.parentUpdates++;
        return toggle.call(this, name, ...rest);
      };
      window.finishRowCheck = () => { Element.prototype.toggleAttribute = toggle; return window.parentUpdates; };
    });
    rename(33, "Renamed child");
    await expect(pick(33)).toHaveAccessibleName("Renamed child Active");
    await expect(pick(34)).toHaveAccessibleName("Index notes");
    await expect(pick(34)).toBeFocused();
    assert.equal(await page.evaluate(() => window.finishRowCheck()), 0);
    for (const reply of pendingPreviews) reply();
    pendingPreviews = null;
    rename(33, "Index notes");
    await expect(pick(33)).toHaveAccessibleName(/Index notes · 00000033 Active/);
    const releaseChat = entry(32).getByRole("button", { name: "Release checklist", exact: true });
    await expect(releaseChat).toBeVisible();
    assert.deepEqual(opens, []);
    if (touch) assert((await pick(33).boundingBox()).height >= 44);
    await row.press("ArrowRight");
    await expect(pick(33)).toBeFocused();
    await pick(33).press("ArrowDown");
    await expect(pick(34)).toBeFocused();
    await pick(34).press("ArrowLeft");
    await expect(row).toBeFocused();
    const query = page.locator("#query"), count = page.locator("#catalog-match-count:visible");
    const oneMatch = /^1 (match|found)$/, twoMatches = /^2 (matches|found)$/;
    await query.fill("Index notes");
    await expect(count).toHaveText(twoMatches);
    await expect(pick(34).locator("mark")).toHaveText("Index notes");
    await expect(pick(35)).toHaveCount(0);
    await expect(entry(32)).toHaveCount(0);
    const selectSessions = page.locator("#select-sessions");
    await selectSessions.click();
    await expect(count).toHaveText(oneMatch);
    await query.press("ArrowDown");
    await expect(row).toBeFocused();
    await query.press("ArrowUp");
    await expect(row).toBeFocused();
    await query.press("Enter");
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#session-selection-count")).toHaveText("1 selected");
    assert.deepEqual(opens, []);
    await selectSessions.click();
    await expect(count).toHaveText(twoMatches);

    const drafts = page.locator('[data-filter="drafts"]');
    if (await drafts.isVisible()) await drafts.click();
    else await page.locator("#more-filters").selectOption("drafts");
    await expect(count).toHaveText(oneMatch);
    await query.press("ArrowDown");
    await expect(row).toBeFocused();
    await query.press("Enter");
    const composer = page.locator("#message");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(draft);
    assert.equal(new URL(page.url()).searchParams.get("side"), null);
    assert.deepEqual(opens, []);
    await page.locator("#back").click();
    await page.locator('[data-filter="all"]').click();
    await expect(count).toHaveText(twoMatches);

    await list.evaluate(el => {
      const scan = el.querySelectorAll;
      el.querySelectorAll = function(selector) {
        if (selector.startsWith("[data-query-result]")) throw Error("An endpoint key enumerated every match");
        return scan.call(this, selector);
      };
    });
    await query.press("ArrowDown");
    await expect(pick(33)).toBeFocused();
    await query.press("ArrowUp");
    await expect(pick(34)).toBeFocused();
    await list.evaluate(el => { delete el.querySelectorAll; });
    if (touch) await pick(34).tap(); else await pick(34).press("Enter");
    await expect(page.locator("#side-context")).toBeVisible();
    assert.deepEqual(opens, [{ threadId: id(31), mode: "reuse", sideThreadId: id(34) }]);
    const route = new URL(page.url()).searchParams;
    assert.equal(route.get("thread"), id(31));
    assert.equal(route.get("side"), id(34));

    const bookmark = await page.evaluate(() => history.state.catalogReturn);
    assert.equal(bookmark.sideId, id(34));
    holdRecent = true;
    await page.reload();
    await expect(page.locator("#side-context")).toBeVisible();
    await expect.poll(() => Boolean(releaseRecent)).toBe(true);
    await page.locator("#back").click();
    await expect(page.locator("#workspace")).not.toHaveClass(/reading/);
    holdRecent = false;
    releaseRecent();

    await expect(pick(34)).toBeFocused();
    await expect(query).toHaveValue("Index notes");
    await pick(34).press("Enter");
    await expect(page.locator("#side-context")).toBeVisible();
    rename(34, "Another subject");
    await page.goBack();
    await expect(row).toBeFocused();
    await expect(pick(34)).toHaveCount(0);
    await query.fill("Release");
    await expect(count).toHaveText(twoMatches);
    const releaseRow = entry(32).locator(".session-row");
    await query.press("ArrowDown");
    await expect(releaseRow).toBeFocused();
    await releaseRow.press("ArrowDown");
    await expect(releaseChat).toBeFocused();
    await query.press("Enter");
    await expect(page.locator("#conversation-title")).toHaveText("Release planning");
    assert.equal(new URL(page.url()).searchParams.get("thread"), id(32));
    assert.equal(new URL(page.url()).searchParams.get("side"), null);

    await page.locator("#back").click();
    await query.fill("checklist");
    await expect(count).toHaveText(oneMatch);
    await page.locator("#grouping").selectOption("directory");
    await list.locator(".group-toggle").click();
    await expect(releaseChat).toBeHidden();
    await query.press("Enter");
    await expect(releaseChat).toBeFocused();
    await query.press("Enter");
    await expect(page.locator("#side-context")).toBeVisible();
    const sideRoute = new URL(page.url()).searchParams;
    assert.equal(sideRoute.get("thread"), id(32));
    assert.equal(sideRoute.get("side"), id(36));
    assert.deepEqual(opens, [
      { threadId: id(31), mode: "reuse", sideThreadId: id(34) },
      { threadId: id(31), mode: "reuse", sideThreadId: id(34) },
      { threadId: id(31), mode: "reuse", sideThreadId: id(34) },
      { threadId: id(32), mode: "reuse", sideThreadId: id(36) },
    ]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width, touch] of [[1200, false], [390, true], [320, true]]) await check(browser, width, touch);
    await accountChange(browser);
    for (const touch of [false, true]) await sideChats(browser, touch);
  }
  finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
