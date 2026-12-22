const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const paths = ["/root/research", "/root/review", "/root/research/" + "source_".repeat(14) + "storage_report"];

function thread(n, name, parent, agentPath) {
  return {
    id: id(n), name, cwd: "/workspace/repo", updatedAt: 100 - n,
    historyMode: "legacy", status: {type: "idle"},
    source: parent ? {subAgent: {thread_spawn: {parent_thread_id: id(parent), agent_path: agentPath}}} : "cli",
    ...(parent && {parentThreadId: id(parent), threadSource: "subagent"}),
  };
}

async function check(browser, width, touch) {
  const page = await browser.newPage({ viewport: {width, height: 760}, isMobile: touch, hasTouch: touch });
  const title = "Review findings";
  const rows = [
    thread(1, "Weekly planning"), thread(2, title, 1, paths[0]), thread(3, title, 1, paths[1]),
    thread(4, title, 2, paths[2]), {...thread(5, "Folder session"), cwd: paths[0]},
    {...thread(6, "Fork of review", 1, "/root/fork_only"), forkedFromId:id(3)},
    {...thread(7, "/root/analysis", 1, "/root/analysis")},
    {...thread(9, "Legacy saved", 1), source:"subAgent"},
    thread(10, "Legacy saved", 1, null),
    {...thread(11, "Legacy saved", 3), source:"subAgent"},
  ];
  const remote = thread(8, "Older review", 1, "/root/previous");
  const stale = thread(2, title, 1, "/root/stale_path");
  const lookup = new Map(rows.map(row => [row.id, row]));
  const turn = {id:"review-turn", status:"interrupted", items:[], startedAt:100, completedAt:101};
  const writes = [], errors = [];
  const older = [9,10,11].map(n => thread(n, "Legacy saved", 1, "/root/old_" + n));
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([], ({id:seq, method, params, peer}) => {
      const send = result => peer.send(JSON.stringify({id:seq, result}));
      if (method === "initialize") send({webCatalogOccurrenceSearch: true, userAgent:"codex/0.177.4"});
      else if (method === "web/preferences/get" && touch) send({mobileFontSizes:{other:24}});
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        send({data: rows.filter(row => !params.archived && !params.sectionId &&
          (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) &&
          (kinds.length ? kinds.includes(row.parentThreadId ? "subAgent" : "cli") ||
            (row.parentThreadId && kinds.includes("subAgentThreadSpawn")) : row.source === "cli")), nextCursor:null});
      } else if (method === "thread/search") {
        const query = params.searchTerm.toLowerCase();
        const result = query === title.toLowerCase() ? stale : query === "earlier message" ? remote : null;
        const data = query === "legacy saved" ? older.map(thread => ({thread, snippet:"Legacy saved message."}))
          : result ? [{thread:result, snippet:query === "earlier message" ? "An earlier message." : "Review findings from the last turn."}] : [];
        send({data, nextCursor:null});
      } else if (method === "thread/turns/list") {
        send({data: params.threadId === id(4) ? [turn] : [], nextCursor:null});
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") writes.push([method,params.threadId]);
        send({thread:lookup.get(params.threadId), initialTurnsPage:{data:params.threadId === id(4) ? [turn] : [],nextCursor:null}});
      } else {
        if (["thread/start", "thread/fork", "turn/start", "turn/steer"].includes(method)) writes.push([method,params.threadId]);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const branch = page.locator('button[aria-controls="session-agent-children-'+id(1)+'"]');
    await expect(branch).toHaveAttribute("aria-expanded", "false");
    if (touch) await page.locator("#switch-session").tap();
    else await page.keyboard.press("Control+k");
    const finder = page.locator("#navigator[open]"), input = finder.locator("#navigator-search");
    const result = n => finder.locator('.navigator-option[data-color-session="'+id(n)+'"]');
    const path = n => result(n).locator(".option-agent-path");
    await input.fill(title);
    await expect(finder.getByRole("button", {name:"Find matches in Review findings"})).toBeVisible();
    await expect(path(2)).toHaveText("Agent path · " + paths[0]);
    await expect(path(3)).toHaveText("Agent path · " + paths[1]);
    await expect(path(4)).toHaveText("Agent path · " + paths[2]);
    await expect(result(2)).toHaveAccessibleName(/Agent path.*\/root\/research/);
    await expect(result(3)).toContainText("/workspace/repo");
    await expect(finder.getByText("/root/stale_path")).toHaveCount(0);
    await input.fill(paths[0]);
    await expect(path(2).locator("mark")).toHaveText(paths[0]);
    await expect(path(4).locator("mark")).toHaveText(paths[0]);
    await expect(result(5).getByText("Directory · " + paths[0])).toBeVisible();
    await expect(path(5)).toHaveCount(0);
    await input.fill("earlier message");
    await expect(path(8)).toHaveText("Agent path · /root/previous");
    await expect(finder.getByRole("button",{name:"Find matches in Older review"})).toBeVisible();
    await input.fill("legacy saved");
    await expect(finder.getByRole("button",{name:"Find matches in Legacy saved"})).toHaveCount(3);
    await expect(path(9)).toHaveText("Agent path · /root/old_9");
    await expect(path(10)).toHaveCount(0);
    await expect(path(11)).toHaveCount(0);
    await input.fill("fork_only");
    await expect(finder.locator("#navigator-empty")).toHaveText("No matching sessions.");
    await input.fill("/root/analysis");
    await expect(result(7).locator("strong mark")).toHaveText("/root/analysis");
    await expect(path(7)).toHaveCount(0);
    await input.fill("interrupted");
    await expect(result(4).getByText("Agent outcome · Interrupted")).toBeVisible();
    await expect(path(4)).toHaveText("Agent path · " + paths[2]);
    await input.fill("STORAGE_REPORT");
    const mark = path(4).locator("mark");
    await expect(mark).toHaveText("storage_report");
    await expect(result(4)).toHaveAccessibleName(/storage_report/);
    const bounds = await result(4).boundingBox(), hit = await mark.boundingBox();
    assert(hit.width > 0 && hit.x >= bounds.x-1 && hit.x+hit.width <= bounds.x+bounds.width+1);
    const visibleText = await mark.evaluate(el => {
      const field = el.closest(".option-agent-path").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].every(rect => rect.top >= field.top-2 && rect.bottom <= field.bottom+2);
    });
    assert(visibleText);
    assert.deepEqual(writes,[]);
    if (touch) await result(4).tap(); else await input.press("Enter");
    await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(id(4));
    assert(writes.every(([method,threadId]) => method === "thread/resume" && threadId === id(4)));
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

async function checkAccountChange(browser) {
  const page = await browser.newPage();
  let account = "before", socket, finish;
  const parent = thread(20, "First project");
  const child = () => thread(21, "Shared task", 20, "/root/" + account);
  try {
    await fixture([], ({id:seq, method, params, peer}) => {
      const send = result => peer.send(JSON.stringify({id:seq, result}));
      if (method === "initialize") { socket=peer; send({userAgent:"codex/0.177.4"}); }
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        send({data: params.archived || params.sectionId ? [] :
          !kinds.length ? [parent] : kinds.some(k => k.startsWith("subAgent")) ? [child()] : [], nextCursor:null});
      } else if (method === "thread/search") {
        if (params.searchTerm === "delayed") {
          const old = child();
          finish = () => send({data:[{thread:old,snippet:"Delayed message"}],nextCursor:null});
        } else send({data:[],nextCursor:null});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(page.locator(".agent-branch-toggle")).toBeVisible();
    const button = page.locator("#switch-session"), finder = page.locator("#navigator[open]");
    const input = finder.locator("#navigator-search"), path = finder.locator(".option-agent-path");
    await button.click();
    await input.fill("Shared task");
    await expect(path).toHaveText("Agent path · /root/before");
    await expect(finder.locator(".option-agent-parent")).toHaveText("Parent · First project");
    await input.fill("delayed");
    await expect.poll(() => typeof finish).toBe("function");
    account = "after";
    parent.name = "Second project";
    socket.send(JSON.stringify({method:"account/updated",params:{}}));
    finish();
    await expect(finder).toHaveCount(0);
    await button.click();
    await input.fill("Shared task");
    await expect(path).toHaveText("Agent path · /root/after");
    await expect(finder.locator(".option-agent-parent")).toHaveText("Parent · Second project");
    await input.fill("/root/before");
    await expect(finder.locator("#navigator-empty")).toHaveText("No matching sessions.");
    await expect(finder.locator(".navigator-option")).toHaveCount(0);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width,touch] of [[1200,false],[320,true],[568,true]]) await check(browser,width,touch);
    await checkAccountChange(browser);
  }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
