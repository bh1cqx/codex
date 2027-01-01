const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [parent, working, idle, saved, foreign, older] = [1, 2, 3, 4, 5, 6].map(n => "00000000-0000-4000-8000-00000000000" + n);
const root = { id: parent, name: "Studio", cwd: "/studio", source: "cli", historyMode: "paginated",
  updatedAt: 20, status: { type: "notLoaded" } };
const now = Math.floor(Date.now() / 1000);
const chats = [
  { id: working, name: "Type samples", active: true, idle: false },
  { id: idle, name: "Page spacing", active: false, idle: true },
  { id: saved, name: "Saved ideas", active: false },
].map(fields => ({ parentId: parent, storage: "attached", updatedAt: now, preview: "", ...fields }));

async function verify(browser, openChild) {
  const page = await browser.newPage();
  let releaseApp, peer;
  const gate = new Promise(resolve => { releaseApp = resolve; });
  const reads = [], opens = [], resumes = [];
  try {
    await fixture([parent], request => {
      const { id, method, params } = request;
      peer = request.peer;
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ webCatalogBoot: true, webSideLinkOpen: true });
      else if (method === "thread/list" && !params.archived && !params.includedThreadIds && !params.ancestorThreadId)
        send({ data: params.sectionId ? [] : [root], nextCursor: null });
      else if (method === "web/sideConversation/recent") {
        reads.push(params.threadIds);
        send({ chats: [...chats, { ...chats[0], id: foreign, parentId: foreign }], idleChats: [
          { ...chats[1], id: older, name: "Earlier sketches", updatedAt: now - 2 * 86400 },
          { ...chats[1], id: foreign, parentId: foreign },
        ] });
      } else if (method === "web/catalog/linkedSide") {
        opens.push(params);
        send({ side: { id: params.sideThreadId, attachedToThreadId: parent, parentThread: root } });
      } else {
        if (method === "thread/resume") resumes.push(params.threadId);
        return false;
      }
      return true;
    })(page);
    await page.route("**/app.js", async route => { await gate; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    const list = page.locator("#session-list");
    const child = id => list.locator('.catalog-side-chat[data-side-id="' + id + '"]');
    const badge = id => child(id).locator(".pill");
    const count = page.locator('#filters [data-filter="working"] .count');
    await expect(list).toHaveAttribute("data-boot-rows", "");
    await expect(child(working)).toHaveAccessibleName("Type samples Active");
    await expect(child(idle).locator("bdi")).toHaveCSS("font-family", /Palatino/);
    await expect(badge(idle)).toHaveText("Idle");
    await expect(badge(idle)).toBeVisible();
    await expect(badge(saved)).toBeHidden();
    await expect(child(foreign)).toHaveCount(0);
    await expect(count).toHaveText("1");
    assert.deepEqual(reads, [[parent]]);
    const ready = page.locator('#filters [data-filter="idle"]');
    await expect(ready.locator(".count")).toHaveText("2");
    await expect(child(older)).toHaveCount(0);
    if (openChild) {
      await page.locator(openChild === working ? '#filters [data-filter="working"]' : '#filters [data-filter="idle"]').click();
      await expect(child(openChild === working ? idle : working)).toHaveCount(0);
      await expect(child(saved)).toHaveCount(0);
      await expect(list.locator(".session-row .pill")).toHaveText("Saved");
      await page.locator("#query").fill(openChild === working ? "Type samples" : "Earlier sketches");
      await page.locator("#query").press("Enter");
      await expect.poll(() => opens).toEqual([{ threadId: parent, sideThreadId: openChild, forOpen: true }]);
      assert.equal(new URL(page.url()).searchParams.get("side"), openChild);
    } else {
      await ready.click();
      await expect(child(working)).toHaveCount(0);
      await expect(child(saved)).toHaveCount(0);
      await expect(child(older)).toBeVisible();
      await child(idle).focus();
      releaseApp();
      await expect(list).not.toHaveAttribute("data-boot-rows", "");
      await expect(child(idle)).toBeFocused();
      await expect(badge(idle)).toHaveAttribute("data-status", "idle");
      await expect(badge(idle)).toBeVisible();
      assert.deepEqual(reads, [[parent]]);
      const status = type => peer.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: idle, status: { type } } }));
      status("notLoaded");
      await expect(child(idle)).toHaveCount(0);
      await expect(ready.locator(".count")).toHaveText("1");
      await expect(child(older)).toBeVisible();
      status("idle");
      await expect(badge(idle)).toBeVisible();
      await expect(ready.locator(".count")).toHaveText("2");
    }
    assert.deepEqual(resumes, []);
  } finally {
    releaseApp();
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(engine === chromium ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
  try {
    await verify(browser);
    await verify(browser, working);
    await verify(browser, older);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
