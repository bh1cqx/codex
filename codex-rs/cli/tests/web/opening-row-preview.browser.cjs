const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0"));
const rows = ids.map((id, i) => ({
  id, name: i ? "Second catalog title" : "First catalog title",
  preview: i ? "Catalog text for the second session" : "Catalog text for the first session",
  cwd: i ? "/other" : "/work/" + "nested/".repeat(45) + "needle",
  source: "cli", updatedAt: 100 - i, status: { type: "idle" },
  historyMode: "paginated", canAcceptDirectInput: true,
}));
async function verify(browser, mode) {
  const phone = mode === "tap";
  const page = await browser.newPage({ viewport: { width: phone ? 390 : 1280, height: 850 }, hasTouch: phone, isMobile: phone });
  const gate = Promise.withResolvers(), writes = [], errors = [];
  let peer;
  page.on("pageerror", error => errors.push(error.message));
  try {
    await fixture(ids, msg => {
      peer = msg.peer;
      const { method, id, params } = msg, send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.177.4", webCatalogBoot: true });
      else if (method === "thread/list") send({ data: params.archived || params.sectionId ? [] : rows, nextCursor: null });
      else if (method === "thread/turns/list") send({ data: [{ id: "turn", status: "completed", items: [] }], nextCursor: null });
      else if (method === "thread/items/list") send({ data: [
        { turnId: "turn", item: { type: "agentMessage", id: "reply", text: "Latest reply" } },
        { turnId: "turn", item: { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Latest prompt" }] } },
      ], nextCursor: null });
      else {
        if (method === "thread/resume" || method.endsWith("readState/update")) writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route("**/app.js", async route => { await gate.promise; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    const entry = page.locator(".session-entry").filter({ has: page.locator('[data-thread-id="' + ids[0] + '"]') });
    const row = entry.locator(".session-row");
    const preview = page.locator("#catalog-preview");
    const close = preview.getByRole("button", { name: "Close", exact: true });
    const action = entry.getByRole("button", { name: "Preview session", exact: true });
    await expect(page.locator("#session-list[data-boot-rows] .session-row")).toHaveCount(2);
    if (mode === "search") {
      await page.locator("#query").fill("needle");
      await expect(page.locator("#session-list .session-row")).toHaveCount(1);
    }
    if (mode === "another-dialog") {
      await page.locator("#new-session").click();
      const create = page.getByRole("dialog", { name: "New session" });
      await create.getByRole("textbox").press("p");
      await expect(preview).toBeHidden();
      await create.getByRole("button", { name: "Cancel" }).click();
    }
    if (mode === "primary") {
      await row.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(ids[0]);
      await expect(preview).toBeHidden();
      return;
    }
    const held = mode === "held-pointer" || mode === "held-key";
    if (mode === "held-key") {
      await action.focus(); await page.keyboard.down("Space");
    } else if (mode === "held-pointer") {
      const box = await action.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
    } else if (phone) await action.tap();
    else await row.press("p");
    if (!held) {
      await expect(preview).toBeVisible();
      await expect(close).toBeFocused();
      await expect(preview.locator("#catalog-preview-title")).toHaveText(rows[0].name);
      await expect(preview.locator("#catalog-preview-opening-excerpt p")).toHaveText(rows[0].preview);
      await expect(preview.locator("#catalog-preview-directory")).toHaveText(rows[0].cwd);
      await expect(preview.locator("#catalog-preview-badge")).toHaveText("Idle");
      await expect(preview.locator(".catalog-preview-prompt")).toBeHidden();
      await expect(preview.getByRole("button", { name: "Open session" })).toBeHidden();
      assert.deepEqual(writes, []);
      if (mode === "cancel") {
        await close.press("Escape");
        await expect(preview).toBeHidden();
        await expect(row).toBeFocused();
      } else if (mode === "account" || mode === "discard") {
        if (mode === "account") peer.send(JSON.stringify({ method: "account/updated", params: {} }));
        else peer.close();
        await expect(preview).toBeHidden();
      } else if (mode === "route") {
        await page.evaluate(() => {
          history.pushState(null, "", "?open=another" + location.hash);
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await expect(preview).toBeHidden();
      } else if (mode === "selection") {
        await preview.locator("#catalog-preview-opening-excerpt p").evaluate(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          getSelection().removeAllRanges(); getSelection().addRange(range);
        });
      }
    }
    gate.resolve();
    await expect(page.locator("#connection-label")).toHaveText("Connected");
    await expect(page.locator("#session-list")).not.toHaveAttribute("data-boot-rows", "");
    if (["cancel", "account", "route", "discard"].includes(mode)) await expect(preview).toBeHidden();
    else {
      if (held) {
        await expect(action).toBeFocused();
        if (mode === "held-pointer") await page.mouse.up();
        else await page.keyboard.up("Space");
      } else if (mode === "selection") {
        assert.equal(await page.evaluate(() => getSelection().toString()), rows[0].preview);
        await page.evaluate(() => getSelection().removeAllRanges());
      }
      await expect(preview).toBeVisible();
      await expect(preview.locator("#catalog-preview-opening-excerpt")).toBeHidden();
      await expect(preview.locator("#catalog-preview-title")).toHaveText(rows[0].name);
      await expect(preview.locator("#catalog-preview-prompt")).toHaveText("Latest prompt");
      await expect(preview.locator("#catalog-preview-reply")).toHaveText("Latest reply");
      await expect(preview.getByRole("button", { name: "Open session" })).toBeVisible();
      await expect(close).toBeFocused();
      if (mode !== "search") {
        await preview.getByRole("button", { name: "Next session" }).click();
        await expect(preview.locator("#catalog-preview-title")).toHaveText(rows[1].name);
      }
      await close.click();
      await expect(preview).toBeHidden();
      await expect(page.locator('.session-row[data-thread-id="' + ids[mode === "search" ? 0 : 1] + '"]')).toBeFocused();
      if (mode === "key") {
        await entry.locator(".row-more").click();
        await page.getByRole("menuitem", { name: "Preview session", exact: true }).click();
        await expect(preview.locator("#catalog-preview-title")).toHaveText(rows[0].name);
        await close.click();
      }
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } catch (error) { throw new Error(mode, { cause: error }); }
  finally { gate.resolve(); await page.close(); }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    for (const mode of ["key", "tap", "search", "selection", "held-key", "held-pointer", "cancel", "account", "route", "discard", "another-dialog", "primary"]) await verify(browser, mode);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
