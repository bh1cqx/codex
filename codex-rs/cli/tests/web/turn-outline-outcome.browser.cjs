const assert = require("node:assert/strict");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000082";
const owner = {
  id, name: "Field survey", cwd: "/workspace", source: "cli",
  historyMode: "paginated", status: { type: "idle" }, canAcceptDirectInput: true,
};
const uploadDirectory = "/" + "workspace/".repeat(20) + "attachments/prompt-" + "ab".repeat(32);
const upload = name => "Attached file " + JSON.stringify(uploadDirectory + "/" + name);
const reportName = 'Ship notes “Q4”.docx';
const longName = "x".repeat(119) + "🔬 findings.log";
const turns = Array.from({ length: 77 }, (_, i) => {
  const status = i === 76 ? "inProgress" : [46, 67].includes(i) ? "failed"
    : [0, 50, 70].includes(i) ? "interrupted" : "completed";
  const prompt = i === 46 ? "Inspect basalt specimen" : i === 67 ? "Inspect sandstone specimen" : `Sample ${i}`;
  const texts = i === 4 ? [upload(reportName), upload("readings.bin")] : i === 5 ? [upload(longName)] : [prompt];
  return {
    id: `survey-${i}`, status, startedAt: 1704103200 - i * 86400, durationMs: 6000,
    items: [
      { id: `user-${i}`, type: "userMessage", content: texts.map(text => ({type:"text", text, text_elements:[]})) },
      { id: `reply-${i}`, type: "agentMessage", phase: "final_answer", text: `Observations for sample ${i}` },
    ],
  };
});

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1200, height: 650 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(8000);
  const calls = [];
  const hit = el => touch ? el.tap() : el.click();
  let failHeader = false, socket;
  let countMode = "native", countRequests = 0, countError, releaseCount;
  const savedCounts = { completed: 71, failed: 2, interrupted: 3, inProgress: 1 };
  try {
    await fixture([id], ({id: request, method, params, peer}) => {
      socket = peer;
      const send = result => peer.send(JSON.stringify({id: request, result}));
      const rows = (p) => {
        const offset = p.cursor ? Number(p.cursor.slice("row/".length)) : 0;
        const limit = p.limit ?? 8, selected = turns.slice(offset, offset + limit);
        const full = p.itemsView !== "notLoaded";
        calls.push({full, ids: selected.map(t => t.id), cursor: p.cursor, omitErrors: p.omitErrors});
        return { data: selected.map(t => ({...t, items: full ? t.items : [], itemsView: full ? "full" : "notLoaded"})),
          nextCursor: offset + selected.length < turns.length ? `row/${offset + selected.length}` : null,
          itemsRevision: "unchanged" };
      };
      if (method === "initialize") send({ userAgent: "codex/0.180.0", webItemTypes: true,
        buildCommit: "a".repeat(40), webServerBuildCommit: (touch ? "b" : "a").repeat(40) });
      else if (method === "thread/read" || method === "thread/resume") {
        send({ thread: owner, initialTurnsPage: rows(params.initialTurnsPage ?? {}) });
      } else if (method === "thread/turns/countByStatus") {
        assert.deepEqual(params, {threadId: id});
        countRequests++;
        if (countMode === "wait") releaseCount = () => send(savedCounts);
        else if (countMode === "invalid") send({...savedCounts, failed: -1});
        else if (countError) peer.send(JSON.stringify({id: request, error: countError}));
        else send(savedCounts);
      } else if (method === "thread/turns/list") {
        if (failHeader && params.itemsView === "notLoaded" && params.limit === 32 && params.cursor === "row/8") {
          failHeader = false;
          peer.send(JSON.stringify({id: request, error:{code:-32000, message:"Temporary outline read failure"}}));
        } else send(rows(params));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "#token=test");
    await page.getByText("Observations for sample 7", {exact:true}).waitFor();
    async function open() {
      await hit(page.locator("#thread-actions"));
      await hit(page.getByRole("menuitem", {name:"Turn outline",exact:true}));
    }
    const outline = page.getByRole("dialog", {name:"Turn outline"});
    const query = outline.getByRole("combobox", {name:"Turn outline",exact:true});
    const outcome = outline.getByRole("combobox", {name:"Outcome",exact:true});
    const earlier = outline.getByRole("button", {name:"Find earlier turns"});
    const results = outline.getByRole("listbox").getByRole("option");
    const markUnread = (turnId) => socket.send(JSON.stringify({
      method: "thread/readState/changed", params: {
        threadId: id, readState: { revision: turnId, firstUnread: { type: "turn", turnId } },
      },
    }));
    await open();
    const fileTitle = reportName + " readings.bin";
    await expect(results.getByText(fileTitle, {exact:true})).toBeVisible();
    await expect(results.getByText("x".repeat(119), {exact:true})).toBeVisible({timeout:2500});
    await query.fill("findings.log");
    await expect(results.locator("mark")).toHaveText("findings.log");
    await query.fill("readings.bin");
    await expect(results).toHaveCount(1);
    await expect(results.locator("strong")).toHaveText(fileTitle);
    await expect(results.locator("mark")).toHaveText("readings.bin");
    await query.fill("attachments/prompt-");
    await expect(results).toHaveCount(2);
    await expect(results.locator("mark")).toHaveText(["attachments/prompt-", "attachments/prompt-"]);
    await query.fill("Sample");
    await query.press("ArrowDown");
    const activeOption = await query.getAttribute("aria-activedescendant");
    markUnread("survey-2");
    await expect(results.filter({hasText: "Sample 2"})).toContainText("First unread");
    markUnread("survey-3");
    await expect(results.filter({hasText: "Sample 3"})).toContainText("First unread");
    await expect(results.filter({hasText: "Sample 2"})).not.toContainText("First unread");
    await expect(query).toBeFocused();
    await expect(query).toHaveAttribute("aria-activedescendant", activeOption);
    await expect(query).toHaveValue("Sample");
    await query.fill("");
    const count = page.locator("#navigator-count-outcomes"), totals = page.locator("#navigator-outcome-counts");
    assert.equal(countRequests, 0);
    await hit(count);
    await expect(totals).toHaveText("All saved turns · 2 failed · 3 interrupted · 71 completed · 1 in progress");
    await expect(count).toHaveText("Refresh counts");
    if (touch) {
      await page.setViewportSize({width: 320, height: 390});
      await expect.poll(() => page.locator("#navigator-list").evaluate(node => node.clientHeight))
        .toBeGreaterThanOrEqual(44);
      assert((await count.boundingBox()).height >= 44);
      await page.setViewportSize({width: 320, height: 650});
    }
    const pageCount = calls.length;
    for (const [code, message] of [
      [-32601, "Method not found"],
      [-32600, "unknown variant `thread/turns/countByStatus`, expected another method"],
      [-32600, "unknown method thread/turns/countByStatus"],
      [-32602, "unknown method `thread/turns/countByStatus`"],
    ]) {
      countError = {code, message};
      await hit(count);
      await expect(totals).toHaveText("Loaded turns · 0 failed · 1 interrupted · 7 completed · 0 in progress");
    }
    assert.equal(calls.length, pageCount);
    for (const [code, message] of [
      [-32000, "Turn count is temporarily unavailable."],
      [-32602, "unknown method summary, expected `thread/turns/countByStatus`"],
    ]) {
      countError = {code, message};
      await hit(count);
      await expect(totals).toHaveText(message);
    }
    countError = undefined;
    countMode = "invalid";
    await hit(count);
    await expect(totals).toHaveText("The daemon returned invalid turn counts.");
    countMode = "wait";
    await hit(count);
    await expect.poll(() => Boolean(releaseCount)).toBe(true);
    const requestsBeforeEdit = countRequests;
    await query.fill("changed");
    releaseCount();
    await expect(totals).toBeHidden();
    await query.fill("");
    assert.equal(countRequests, requestsBeforeEdit);
    await outcome.selectOption("interrupted");
    await expect(results).toHaveCount(1);
    await expect(results).toContainText("Sample 0");
    await outcome.selectOption("completed");
    await expect(results).toHaveCount(7);
    await outcome.selectOption("failed");
    const box = await outcome.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= (touch ? 320 : 1200));
    if (touch) assert(box.height >= 44);
    const baseline = calls.length;
    failHeader = true;
    await hit(earlier);
    await expect(outline.getByRole("status")).toHaveText("Temporary outline read failure");
    await hit(earlier);
    await expect(results.first()).toContainText("Failed");
    assert(calls.slice(baseline).some(q => !q.full));
    assert(!calls.slice(baseline).some(q => q.full));
    const failed = results.first();
    await hit(failed);
    await expect(outline).toBeHidden();
    await expect(page.locator("#messages").getByText("Inspect basalt specimen", {exact:true})).toBeVisible();
    assert.deepEqual(calls.slice(baseline).filter(q => q.full).flatMap(q => q.ids), ["survey-46"]);
    assert(calls.slice(baseline).every(q => q.omitErrors === (!q.full && !touch ? true : undefined)));
    await open();
    await expect(outcome).toHaveValue("failed");
    await expect(results.filter({hasText:"Inspect basalt specimen"})).toHaveAttribute("aria-selected","true");
    await query.fill("sandstone");
    const beforeSearch = calls.length;
    await hit(earlier);
    await expect(results).toHaveCount(1);
    await expect(results).toContainText("Inspect sandstone specimen");
    markUnread("survey-67");
    await expect(results).toContainText("First unread");
    await expect(query).toHaveValue("sandstone");
    assert(calls.slice(beforeSearch).filter(q => q.full).flatMap(q => q.ids)
      .every(turn => ["survey-46","survey-67"].includes(turn)));
    await query.press("Enter");
    await expect(outline).toBeHidden();
    await expect(page.locator("#messages").getByText("Inspect sandstone specimen", {exact:true})).toBeVisible();
    await open();
    await expect(outcome).toHaveValue("failed");
    await expect(query).toHaveValue("sandstone");
    await expect(results.first()).toHaveAttribute("aria-selected","true");
    await query.fill("");
    await outcome.selectOption("inProgress");
    await hit(earlier);
    await expect(results).toHaveCount(1);
    await expect(results.first()).toContainText("Working");
    await outcome.selectOption("");
    await expect(outline.getByRole("button", {name:"Load earlier turns"})).toBeVisible();
    await expect(results.filter({hasText:"Working"})).toHaveCount(0);
    await query.fill("Sample");
    await query.press("ArrowDown");
    const latest = results.filter({hasText: "Sample 76"});
    const notify = (method, params) => socket.send(JSON.stringify({method, params: {
      threadId: id, turnId: "survey-76", ...params,
    }}));
    notify("turn/started", {turn: turns[76]});
    await expect(latest).toContainText("Working");
    const currentOption = await query.getAttribute("aria-activedescendant");
    await page.evaluate(() => {
      const draw = Array.prototype.flatMap;
      window.outlinedTurns = 0;
      Array.prototype.flatMap = function(callback, ...rest) {
        if (this[0]?.id?.startsWith?.("survey-")) window.outlinedTurns += this.length;
        return draw.call(this, callback, ...rest);
      };
    });
    notify("item/agentMessage/delta", {itemId:"reply-76", delta:" · new observation"});
    await expect(page.locator("#messages")).toContainText("new observation");
    assert.equal(await page.evaluate(() => window.outlinedTurns), 0);
    notify("turn/completed", {turn:{id:"survey-76",status:"completed"}});
    await expect(latest).not.toContainText("Working");
    await expect(query).toBeFocused();
    await expect(query).toHaveValue("Sample");
    await expect(query).toHaveAttribute("aria-activedescendant", currentOption);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
