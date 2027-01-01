const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [thread, other, child] = [1, 2, 3].map(n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0"));
const root = { id: thread, name: "Notes ".repeat(55) + "Orchid [42]", cwd: "/studio/palettes",
  preview: "Earlier ".repeat(75) + "Cobalt sample", updatedAt: 4, source: "cli", status: { type: "idle" } };
const next = { ...root, id: other, name: "Mosaic satchel", cwd: "/studio/layout", preview: "", updatedAt: 3 };

async function check(browser) {
  const page = await browser.newPage();
  const reads = [], opens = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await fixture([thread, other], ({ id, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ webCatalogBoot: true, webSideLinkOpen: true });
      else if (method === "thread/list" && !params.archived && !params.includedThreadIds && !params.ancestorThreadId)
        send({ data: params.sectionId ? [] : [root, next], readStates: {}, nextCursor: null });
      else if (method === "web/sideConversation/recent") {
        reads.push(params.threadIds);
        send({ chats: [{ id: child, parentId: thread, name: "Color 🎨 notes", active: true, idle: false,
          storage: "attached", preview: "", updatedAt: Math.floor(Date.now() / 1000) }] });
      } else {
        if (method === "thread/resume" || method === "turn/start") opens.push(params);
        return false;
      }
      return true;
    })(page);
    await page.route("**/app.js", async route => { await gate; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    const list = page.locator("#session-list"), row = list.locator('.session-row[data-thread-id="' + thread + '"]');
    const search = page.locator("#query"), title = row.locator(".row-title > bdi"), preview = row.locator(".snippet");
    await expect(title).toBeVisible();
    const original = await title.textContent();
    assert(original.endsWith("…") && !original.includes("Orchid"));
    await search.fill("satchel");
    await expect(list.locator(".row-title bdi")).toHaveText("Mosaic satchel");
    await expect(list.locator(".row-title mark")).toHaveText("satchel");
    await search.fill("oRchid [42]");
    await expect(title.locator("mark")).toHaveText("Orchid [42]");
    assert((await title.textContent()).length < 150);
    await search.fill("PALETTES");
    await expect(row.locator(".row-project mark")).toHaveText("palettes");
    await search.fill("🎨");
    const side = list.locator('.catalog-side-chat[data-side-id="' + child + '"]');
    await expect(side.locator("mark")).toHaveText("🎨");
    await search.press("ArrowDown");
    await expect(side).toBeFocused();
    await search.fill("");
    await expect(title).toHaveText(original);
    await expect(list.locator("mark")).toHaveCount(0);
    await search.fill("coBAlt");
    await expect(preview.locator("mark")).toHaveText("Cobalt");
    await expect(preview.locator("mark")).toBeVisible();
    await expect(search).toBeFocused();
    release();
    await expect(list).not.toHaveAttribute("data-boot-rows", "");
    await expect(preview.locator("mark").first()).toBeVisible();
    await expect(preview.locator("mark").first()).toHaveText("Cobalt");
    await expect(search).toBeFocused();
    assert.deepEqual(reads.flat().sort(), [thread, other]);
    assert.deepEqual(opens, []);
  } finally { release(); await page.close(); }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(engine === chromium ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
  try { await check(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
