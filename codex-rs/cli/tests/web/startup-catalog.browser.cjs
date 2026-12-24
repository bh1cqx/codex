const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const section = "__CODEX_PINNED_SECTION_ID__";
const empty = { data: [], nextCursor: null };
async function verify(browser, accountChange) {
  const page = await browser.newPage();
  let releaseApp, gotReads, peer, generation = 0;
  const held = new Promise(resolve => { releaseApp = resolve; });
  const reads = new Promise(resolve => { gotReads = resolve; });
  const first = new Set(), fresh = new Set();
  try {
    await fixture([], msg => {
      const { method, params, id } = msg;
      peer = msg.peer;
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        reply({ userAgent: "codex/0.181.0", webCatalogBoot: true });
        return true;
      }
      let key = method, result;
      if (method === "thread/list" && !params.includedThreadIds && !params.ancestorThreadId &&
          params.sourceKinds.includes("interactive")) {
        assert.equal(params.currentAccountOnly, true);
        key = params.sectionId ? "pins" : "recent";
        const row = (n, pinned) => ({ id: ids[n], name: generation ? "New account" : n ? "Pinned" : "Recent",
          updatedAt: 100 - n, cwd: "/work", source: "cli", status: { type: "idle" },
          historyMode: "paginated", ...(pinned && { section: { id: section } }) });
        const data = key === "pins" ? generation ? [] : [row(1, true)] : [row(0)];
        result = { ...empty, data, readStates: {} };
      } else if (method === "thread/loaded/list") result = empty;
      else if (method === "web/scheduledWakes") result = { wakes: {} };
      else return false;
      (String(id).startsWith("web-boot-catalog-") ? first : fresh).add(key);
      reply(result);
      if (first.size === 4) gotReads();
      return true;
    })(page);
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    await Promise.race([reads, page.waitForTimeout(5000).then(() => { throw Error("Expected startup catalog reads"); })]);
    assert.equal(await page.locator(".session-row").count(), 0);
    if (accountChange) {
      generation++;
      peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
      await page.waitForTimeout(30);
    }
    releaseApp();
    const rows = page.locator("#session-list .session-row");
    await rows.getByText(accountChange ? "New account" : "Pinned", { exact: true }).waitFor();
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.dataset.threadId)),
      accountChange ? [ids[0]] : [ids[1], ids[0]]);
    assert.equal(fresh.size, accountChange ? 4 : 0);
  } finally {
    releaseApp();
    await page.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await verify(browser, false);
    await verify(browser, true);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
