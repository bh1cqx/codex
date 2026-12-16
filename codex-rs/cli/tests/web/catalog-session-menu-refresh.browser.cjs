const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 810 },
    hasTouch: touch,
    isMobile: touch,
  });
  const [owner, neighbor] = [1, 2].map((n) => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    name: `Session ${n}`,
    cwd: "/project",
    status: { type: "idle" },
    updatedAt: n,
  }));
  let rows = [owner];
  try {
    await fixture([], ({ id, peer, method, params }) => {
      if (method !== "thread/list") return false;
      const data = params.archived || params.sectionId || params.sourceKinds?.length ? [] : rows;
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
    })(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (value) => { window.copied = value; } },
      });
    });
    await page.goto(origin + "/#token=test");
    // Make the height change from a newly formatted timestamp visible in either browser engine.
    await page.addStyleTag({
      content: `#session-entry-${neighbor.id}:has(.row-time:not(:empty)) { padding-bottom: 3px; }`,
    });
    const more = page.locator(`#session-entry-${owner.id} .row-more`);
    const other = page.locator(`#session-entry-${neighbor.id}`);
    const menu = page.locator("#row-menu");
    const action = menu.getByRole("menuitem", { name: "Copy session link", exact: true });
    for (const adding of [true, false]) {
      await (touch ? more.tap() : more.click());
      await expect(action).toBeVisible();
      await action.focus();
      await action.scrollIntoViewIfNeeded();
      const before = await action.boundingBox();
      const y = (await more.boundingBox()).y;
      if (!touch) {
        await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
        await page.mouse.down();
      }
      rows = adding ? [neighbor, owner] : [owner];
      await other.waitFor({ state: adding ? "visible" : "detached", timeout: 9000 });
      assert(Math.abs((await more.boundingBox()).y - y) > 1);
      assert(await action.isVisible(), "The original session must keep its open menu when a neighboring row changes.");
      await expect(action).toBeFocused();
      const after = await action.boundingBox();
      assert(Math.abs(after.y - before.y) <= 1 && Math.abs(after.x - before.x) <= 1);
      if (touch) await action.tap();
      else await page.mouse.up();
      await expect.poll(() => page.evaluate(() => window.copied)).toBe(origin + "/?thread=" + owner.id);
      await expect(menu).toBeHidden();
      await page.evaluate(() => { window.copied = null; });
    }
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
