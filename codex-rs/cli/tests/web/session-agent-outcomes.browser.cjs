const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const names = ["", "Field notes", "Research", "Review", "Appendix", "Details", "Another project", "Second review"];
const parents = [null, null, 1, 1, 1, 2, null, 6];
const paths = ["", "", "/root/research", "/root/review", "/root/appendix", "/root/research/details", "", "/root/review"];

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: {width, height}, hasTouch: touch, isMobile: touch });
  const list = page.locator("#session-list");
  const entry = n => list.locator("#session-entry-" + id(n));
  const row = n => entry(n).locator(":scope > .session-face > .session-row");
  const rowIssue = n => row(n).locator(".agent-row-issue");
  const finder = page.locator("#navigator");
  const search = finder.locator("#navigator-search");
  const options = finder.locator(".navigator-option");
  async function find(term) {
    if (touch) await page.locator("#switch-session").tap();
    else await page.keyboard.press("Control+k");
    await search.fill(term);
  }
  const toggle = n => list.locator(`button[aria-controls="session-agent-children-${id(n)}"]`);
  const issues = n => toggle(n).locator(".agent-branch-issues");
  const results = n => toggle(n).locator(".agent-branch-results");
  const hit = control => touch ? control.tap() : control.click();
  const rows = names.slice(1).map((name, index) => {
    const n = index + 1, parent = parents[n];
    return {id:id(n),name,cwd:"/workspace",updatedAt:100-n,status:{type:"idle"},historyMode:"legacy",
      canAcceptDirectInput: !parent || n === 2,
      source:parent ? {subAgent:{thread_spawn:{parent_thread_id:id(parent),agent_path:paths[n]}}} : "cli",
      ...(parent && {parentThreadId:id(parent),threadSource:"subagent"})};
  });
  const turns = new Map(), writes = [], errors = [];
  let socket, foreign = false, savedReplies = 0;
  const send = (method, params) => socket.send(JSON.stringify({method,params}));
  function turn(n, status, sequence = 1) {
    const value = {id:"turn-"+n+"-"+sequence,status,items:[],startedAt:sequence*100};
    if (status !== "inProgress") value.completedAt = sequence*100+10;
    if (status === "failed") value.error = {message:"The example could not be read."};
    turns.set(id(n), value);
    return value;
  }
  function live(n, flags) {
    const row = rows.find(item => item.id === id(n));
    row.status = {type:"active",activeFlags:flags};
    send("thread/status/changed",{threadId:row.id,status:row.status});
  }
  for (const [n, status] of [[2,"completed"],[3,"failed"],[4,"interrupted"],[5,"failed"],[6,"interrupted"]]) turn(n,status);
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([], ({id:seq,method,params,peer}) => {
      const respond = result => peer.send(JSON.stringify({id:seq,result}));
      if (method === "initialize") {
        socket = peer;
        respond({webCatalogOccurrenceSearch: true, userAgent:"codex/0.177.4"});
      } else if (method === "web/preferences/get" && touch) {
        respond({palette:"github",mobileFontSizes:{other:24}});
      } else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        const data = rows.filter(row => (!foreign || row.id === id(6)) && !params.sectionId && !params.archived &&
          (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) &&
          (!params.parentThreadId || params.parentThreadId === row.parentThreadId) &&
          (kinds.length ? kinds.includes(row.parentThreadId ? "subAgent" : "cli") ||
            (row.parentThreadId && kinds.includes("subAgentThreadSpawn")) : row.source === "cli"));
        respond({data,nextCursor:null});
      } else if (method === "thread/search") {
        const hit = !foreign && params.searchTerm === "interrupted";
        if (hit) savedReplies++;
        respond({data:hit ? [{thread:{...rows[3],status:{type:"notLoaded"}},snippet:"An interrupted read."}] : [],nextCursor:null});
      } else if (method === "thread/turns/list") {
        respond({data:turns.has(params.threadId) ? [turns.get(params.threadId)] : [],nextCursor:null});
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") writes.push(method);
        respond({thread:rows.find(row => row.id === params.threadId),
          initialTurnsPage:{data:turns.has(params.threadId) ? [turns.get(params.threadId)] : [],nextCursor:null}});
      } else {
        if (["thread/start","thread/resume","thread/fork","turn/start","turn/steer"].includes(method)) writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    await expect(issues(1)).toHaveText("1 failed · 1 interrupted");
    await expect(toggle(1)).toHaveAccessibleName("1 of 3 agents completed, 1 failed · 1 interrupted · Field notes");
    await expect(issues(1)).toHaveAttribute("data-failed","");
    await expect(entry(3)).toHaveCount(0);
    await expect(issues(6)).toBeHidden();
    await hit(toggle(1));
    await expect(rowIssue(4)).toHaveText("Interrupted");
    await expect(row(4)).toHaveAccessibleName(/Interrupted/);
    await expect(row(4).locator(".pill")).toHaveText("Idle");
    await expect(rowIssue(2)).toHaveCount(0);
    await expect(rowIssue(3)).toHaveCount(0);
    await expect(row(3).locator(".row-last-failure")).toHaveText("Last turn failed");
    const failedTitle = await row(3).locator(".row-title").boundingBox();
    const failedLabel = await row(3).locator(".row-last-failure").boundingBox();
    assert(failedLabel.y >= failedTitle.y + failedTitle.height - 1);
    await expect(rowIssue(6)).toHaveCount(0);
    await expect(issues(2)).toHaveText("1 failed");
    await expect(issues(1)).toHaveText("1 failed · 1 interrupted");
    const markerBox = await rowIssue(4).boundingBox(), rowBox = await row(4).boundingBox();
    assert(markerBox.width > 0 && markerBox.x >= rowBox.x - 1 && markerBox.x + markerBox.width <= rowBox.x + rowBox.width + 1);
    const query = page.locator("#query");
    await query.fill("interrupted");
    await expect(rowIssue(4).locator("mark")).toHaveText("Interrupted");
    await expect(row(2)).toHaveCount(0);
    await expect(row(6)).toHaveCount(0);
    await expect(issues(1)).toHaveText("1 interrupted");
    await expect(results(1)).toHaveText("1 child in results");
    await expect(toggle(1)).toHaveAccessibleName("1 of 3 agents completed, 1 child in results, 1 interrupted · Field notes");
    const branchBox = await toggle(1).boundingBox(), countBox = await results(1).boundingBox();
    assert(countBox.width > 0 && countBox.x >= branchBox.x - 1 && countBox.x + countBox.width <= branchBox.x + branchBox.width + 1);
    // The completed sibling can start working again while the filter hides its row.
    live(2, []);
    await expect(toggle(1)).toHaveAccessibleName("0 of 3 agents completed, 1 child in results, 1 interrupted · Field notes");
    rows[1].status = {type:"idle"};
    send("thread/status/changed", {threadId:id(2),status:rows[1].status});
    await expect(toggle(1)).toHaveAccessibleName("1 of 3 agents completed, 1 child in results, 1 interrupted · Field notes");
    await query.fill("");
    await expect(results(1)).toBeHidden();
    await expect(rowIssue(4)).toHaveText("Interrupted");
    await expect(rowIssue(4).locator("mark")).toHaveCount(0);
    await hit(toggle(1));
    await toggle(1).focus();

    await find("inteRRupt");
    const appendix = options.filter({hasText: "Appendix"});
    await expect(options).toHaveCount(1);
    await expect(appendix.getByText("Agent outcome · Interrupted")).toBeVisible();
    await expect(appendix.locator("mark")).toHaveText("Interrupt");
    await expect(appendix.locator(".pill")).toHaveText("Idle");
    await search.fill("completed");
    await expect(options).toHaveCount(1);
    await expect(options.filter({hasText:"Research"}).locator("mark")).toHaveText("Completed");
    await search.fill("last turn failed");
    await expect(options).toHaveCount(2);
    await expect(options.locator("mark")).toHaveText(["Last turn failed", "Last turn failed"]);
    await search.fill("interrupted");
    await expect.poll(() => savedReplies).toBe(1);
    await expect(finder.getByRole("button", {name:"Find matches in Appendix"})).toBeVisible();
    await expect(options).toHaveCount(1);
    await expect(appendix.locator("mark")).toHaveText("Interrupted");
    await expect(appendix.locator(".pill")).toHaveText("Idle");

    // A new live request supersedes a previous turn's outcome in the same child.
    live(3,["waitingOnApproval"]);
    await expect(issues(1)).toHaveText("1 awaiting approval · 1 interrupted");
    await expect(issues(1)).not.toHaveAttribute("data-failed","");
    live(4,["waitingOnUserInput"]);
    await expect(appendix.getByText(/Agent outcome/)).toHaveCount(0);
    await expect(appendix.locator(".pill")).toHaveText("Needs input");
    await search.fill("inteRRupt");
    await expect(appendix).toHaveCount(0);
    await search.fill("needs input");
    await expect(appendix.locator(".pill mark")).toHaveText("Needs input");
    await expect(appendix.getByText(/Agent outcome/)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(issues(1)).toHaveText("1 needs input · 1 awaiting approval");
    await hit(toggle(1));
    await expect(rowIssue(4)).toHaveCount(0);
    await expect(row(4).locator(".pill")).toHaveText("Needs input");
    await expect(rowIssue(3)).toHaveCount(0);
    await hit(toggle(1));
    await toggle(1).focus();
    live(3,["waitingOnUserInput"]);
    await expect(issues(1)).toHaveText("2 need input");
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    await expect(toggle(1)).toBeFocused();
    const bounds = await toggle(1).boundingBox();
    const detail = await issues(1).boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= width+1 && (!touch || bounds.height >= 44));
    assert(detail.x >= bounds.x - 1 && detail.x + detail.width <= bounds.x + bounds.width + 1);
    assert(detail.y >= bounds.y - 1 && detail.y + detail.height <= bounds.y + bounds.height + 1);

    await page.locator("#query").fill("/root/research/details");
    await expect(entry(5)).toBeVisible();
    await expect(issues(2)).toHaveText("1 failed");
    await expect(issues(1)).toBeHidden();
    await expect(results(1)).toHaveText("1 child in results");
    await expect(results(2)).toBeHidden();
    await page.locator("#query").fill("");
    await expect(issues(1)).toHaveText("2 need input");
    for (const n of [3,4]) {
      live(n,[]);
      send("turn/started",{threadId:id(n),turn:turn(n,"inProgress",2)});
      send("turn/completed",{threadId:id(n),turn:turn(n,"completed",2)});
      const row = rows.find(item => item.id === id(n));
      row.status = {type:"idle"};
      send("thread/status/changed",{threadId:row.id,status:row.status});
    }
    await expect(toggle(1)).toHaveAccessibleName("3 of 3 agents completed · Field notes");
    await expect(issues(1)).toBeHidden();
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    assert.deepEqual(writes,[]);
    // The selected parent's newer observation also applies while the finder is open.
    const parentTurn = turn(1,"completed",5);
    parentTurn.items = [{id:"wait",type:"collabAgentToolCall",tool:"wait",status:"completed",senderThreadId:id(1),
      receiverThreadIds:[id(3)],agentsStates:{[id(3)]:{status:"errored"}},completedAtMs:510000}];
    await hit(row(1));
    await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(id(1));
    if (!touch) {
      await expect(issues(1)).toHaveText("1 failed");
      await hit(toggle(1));
      await expect(rowIssue(3)).toHaveText("Failed");
      await expect(row(3).locator(".row-last-failure")).toHaveCount(0);
      await hit(toggle(1));
      const question = {id:"review",type:"agentMessage",delivery:"async",phase:"final_answer",
        text:"Review both?",questions:[{title:"Review both?",options:["Both","One"]}]};
      for (const n of [2,4]) {
        send("turn/started",{threadId:id(n),turn:turn(n,"inProgress",6)});
        const ready = turn(n,"completed",6);
        ready.items = [question];
        send("turn/completed",{threadId:id(n),turn:ready});
      }
      await expect(issues(1)).toHaveText("1 needs input · 1 failed");
      await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    }
    const later = {id:"close-children",type:"collabAgentToolCall",tool:"wait",status:"completed",senderThreadId:id(1),
      receiverThreadIds:[id(3),id(4)],agentsStates:{[id(3)]:{status:"shutdown"},[id(4)]:{status:"notFound"}},
      completedAtMs:700000};
    await find("stopped");
    const stopped = options.filter({hasText: "Review"});
    await expect(stopped).toHaveCount(0);
    parentTurn.items.push(later);
    send("item/completed",{threadId:id(1),turnId:parentTurn.id,item:later});
    await expect(stopped.getByText("Agent outcome · Stopped")).toBeVisible();
    await search.fill("unavailable");
    await expect(appendix.locator("mark")).toHaveText("Unavailable");
    if (!touch) {
      await page.keyboard.press("Escape");
      await expect(issues(1)).toHaveText("1 needs input · 1 stopped · 1 unavailable");
      await hit(toggle(1));
      await expect(rowIssue(3)).toHaveText("Stopped");
      await expect(rowIssue(4)).toHaveText("Unavailable");
      await expect(row(4).locator(".pill")).toHaveText("Idle");
      assert.deepEqual(writes,["thread/resume"]);
      await find("unavailable");
      await expect(appendix).toBeVisible();
      foreign = true;
      send("account/updated",{});
      await expect(finder).toBeHidden();
      await find("Another project");
      await expect(options).toHaveCount(1);
      await search.fill("unavailable");
      await expect(finder.locator("#navigator-empty")).toHaveText("No matching sessions.");
      await expect(options).toHaveCount(0);
    } else {
      await expect(appendix).toBeInViewport({ ratio: 0.5 });
      await hit(appendix);
      await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(id(4));
    }
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const layout of [[1200,800,false],[320,500,true],[568,320,true]]) await check(browser,...layout); }
  finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
