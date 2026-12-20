const assert = require("node:assert/strict");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000082";
const owner = {
  id, name: "Field survey", cwd: "/workspace", source: "cli",
  historyMode: "paginated", status: { type: "idle" }, canAcceptDirectInput: true,
};
const turns = Array.from({ length: 77 }, (_, i) => {
  const status = i === 76 ? "inProgress" : [46, 67].includes(i) ? "failed"
    : [0, 50, 70].includes(i) ? "interrupted" : "completed";
  const prompt = i === 46 ? "Inspect basalt specimen" : i === 67 ? "Inspect sandstone specimen" : `Sample ${i}`;
  return {
    id: `survey-${i}`, status, startedAt: 1704103200 - i * 86400, durationMs: 6000,
    items: [
      { id: `user-${i}`, type: "userMessage", content: [{type: "text", text: prompt}] },
      { id: `reply-${i}`, type: "agentMessage", phase: "final_answer", text: `Observations for sample ${i}` },
    ],
  };
});

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1200, height: 650 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(8000);
  const calls = [];
  const hit = el => touch ? el.tap() : el.click();
  let failHeader = false;
  try {
    await fixture([id], ({id: request, method, params, peer}) => {
      const send = result => peer.send(JSON.stringify({id: request, result}));
      const rows = (p) => {
        const offset = p.cursor ? Number(p.cursor.slice("row/".length)) : 0;
        const limit = p.limit ?? 8, selected = turns.slice(offset, offset + limit);
        const full = p.itemsView !== "notLoaded";
        calls.push({full, ids: selected.map(t => t.id), cursor: p.cursor});
        return { data: selected.map(t => ({...t, items: full ? t.items : [], itemsView: full ? "full" : "notLoaded"})),
          nextCursor: offset + selected.length < turns.length ? `row/${offset + selected.length}` : null,
          itemsRevision: "unchanged" };
      };
      if (method === "initialize") send({ userAgent: "codex/0.180.0", webItemTypes: true });
      else if (method === "thread/read" || method === "thread/resume") {
        send({ thread: owner, initialTurnsPage: rows(params.initialTurnsPage ?? {}) });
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
    await open();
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
    await open();
    await expect(outcome).toHaveValue("failed");
    await expect(results.filter({hasText:"Inspect basalt specimen"})).toHaveAttribute("aria-selected","true");
    await query.fill("sandstone");
    const beforeSearch = calls.length;
    await hit(earlier);
    await expect(results).toHaveCount(1);
    await expect(results).toContainText("Inspect sandstone specimen");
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
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
