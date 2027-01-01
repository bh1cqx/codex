const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({ viewport: { width: phone ? 320 : 1280, height: 800 }, isMobile: phone, hasTouch: phone });
  const ids = [1, 2].map(n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  const rows = ids.map((id, i) => ({ id, name: "Survey " + i, cwd: "/survey", updatedAt: 20 - i,
    status: {type: "idle"}, historyMode: "paginated", gitInfo: {branch: "survey"} }));
  const reads = [], writes = [];
  const path = "/survey/" + "long trail/".repeat(16) + "field-notes";
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({id, result}));
      if (method === "thread/list") reply({data: params.sectionId || params.sourceKinds?.length ? [] : rows, nextCursor: null});
      else if (method === "web/catalog/worktree") reads.push({
        id: params.threadId, reply: tree => reply({worktree: tree}), peer,
        unsupported: () => peer.send(JSON.stringify({id, error: {code: -32601, message: "Unsupported browser request"}})),
      });
      else {
        if (method === "thread/resume" || method.endsWith("readState/update")) writes.push(method);
        return;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = page.locator(`#session-entry-${ids[0]}`);
    const preview = page.locator("#catalog-preview");
    const tree = preview.locator("#catalog-preview-worktree");
    const open = async () => {
      if (phone) {
        await row.locator(".row-more").tap();
        await page.getByRole("menuitem", {name: "Preview session"}).tap();
      } else await row.locator(".session-row").press("p");
      await expect(preview).toBeVisible();
    };
    const close = () => preview.getByRole("button", {name: "Close", exact: true}).click();
    const next = () => preview.getByRole("button", {name: "Next session"}).click();
    const waits = n => expect.poll(() => reads.length).toBe(n);
    await expect(row).toBeVisible();
    assert.deepEqual(reads, []);
    await open();
    await waits(1);
    await next();
    await waits(2);
    assert.deepEqual(reads.map(q => q.id), ids);
    reads[1].reply({path, branch: null, source: "command"});
    await expect(tree).toContainText("detached HEAD");
    reads[0].reply({path: "/outdated", branch: "old", source: "session"});
    await expect(tree).toHaveText("Command worktree · " + path + " · detached HEAD");
    await expect(preview.getByText("Recorded directory", {exact: true})).toBeVisible();
    await expect(preview.locator("#catalog-preview-branch")).toHaveText("Recorded branch · survey");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {value: {
      writeText: async text => {window.copiedDirectory = text;},
    }}));
    await tree.getByRole("button", {name: "Copy worktree path " + path}).click();
    assert.equal(await page.evaluate(() => window.copiedDirectory), path);
    await preview.getByRole("button", {name: "Copy working directory /survey"}).click();
    assert.equal(await page.evaluate(() => window.copiedDirectory), "/survey");
    assert(await preview.locator(".catalog-preview-body").evaluate(body => body.scrollWidth <= body.clientWidth + 1));
    await preview.getByRole("button", {name: "Previous session"}).click();
    await waits(3);
    await expect(tree).toBeHidden();
    reads[2].reply({path: "/survey", branch: "survey", source: "session"});
    await expect(tree).toHaveText("Working directory and worktree · /survey · survey");
    await expect(preview.locator(".catalog-preview-path")).toBeHidden();
    await expect(preview.locator("#catalog-preview-branch")).toBeHidden();
    await next();
    await waits(4);
    await close();
    reads[3].reply({path, branch: null, source: "command"});
    await expect(tree).toHaveText("");
    await open();
    await waits(5);
    rows[0].name = "Other survey";
    reads[4].peer.send(JSON.stringify({method:"account/updated", params:{}}));
    await expect(preview).toBeHidden();
    await expect(row.locator(".row-title")).toHaveText(rows[0].name);
    reads[4].reply({path: "/old-account", branch: "old", source: "session"});
    await expect(tree).toHaveText("");
    await open();
    await waits(6);
    reads[5].unsupported();
    await next();
    await expect(preview.locator("#catalog-preview-title")).toHaveText(rows[1].name);
    await expect(preview.locator("#catalog-preview-branch")).toHaveText("survey");
    await expect(tree).toBeHidden();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(reads.length, 6);
    rows[0].name = "Reconnected survey";
    await reads[5].peer.close();
    await expect(preview).toBeHidden();
    await expect(row.locator(".row-title")).toHaveText(rows[0].name, {timeout: 12000});
    await open();
    await waits(7);
    reads[6].reply(null);
    await expect(tree).toBeHidden();

    const notice = (method, threadId, data) => reads[6].peer.send(JSON.stringify({method, params: {threadId, ...data}}));
    const settled = {turn: {id: "survey-turn", status: "completed", items: []}};
    const delta = {turnId: "survey-turn", itemId: "map", delta: "more output"};
    const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    notice("turn/completed", ids[1], settled);
    notice("item/commandExecution/outputDelta", ids[0], delta);
    await frames();
    assert.equal(reads.length, 7);
    notice("turn/completed", ids[0], settled);
    await waits(8);
    const currentBranch = "survey/" + "north-ridge/".repeat(10) + "field";
    reads[7].reply({path, branch: currentBranch, source: "command"});
    await tree.getByRole("button", {name: "Copy Git branch " + currentBranch, exact: true}).click();
    assert.equal(await page.evaluate(() => window.copiedDirectory), currentBranch);
    assert(await preview.locator(".catalog-preview-body").evaluate(body => body.scrollWidth <= body.clientWidth + 1));
    await expect(preview.locator("#catalog-preview-branch")).toHaveText("Recorded branch · survey");
    const settings = {threadSettings: {cwd: "/survey", environments: [{environmentId:"local", cwd: "/lake"}]}};
    notice("thread/settings/updated", ids[0], settings);
    await waits(9);
    reads[8].reply({path:"/lake", branch:"shore", source:"session"});
    await expect(tree).toHaveText("Worktree · /lake · shore");
    const cmd = {turnId: "field-turn", item: {type: "commandExecution", id: "map", cwd: "/survey"}};
    notice("item/started", ids[0], cmd);
    await waits(10);
    reads[9].reply({path:"/survey", branch:"field", source:"command"});
    await expect(tree).toHaveText("Command worktree (recorded directory) · /survey · field");
    await expect(preview.locator(".catalog-preview-path")).toBeHidden();
    await tree.getByRole("button", {name:"Copy worktree path /survey", exact:true}).click();
    assert.equal(await page.evaluate(() => window.copiedDirectory), "/survey");
    notice("thread/settings/updated", ids[0], settings);
    notice("item/started", ids[0], {...cmd, item:{...cmd.item, id:"next"}});
    notice("item/commandExecution/outputDelta", ids[0], delta);
    await frames();
    assert.equal(reads.length, 10);
    await close();
    assert.deepEqual(writes, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { await verify(browser, false); await verify(browser, true); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
