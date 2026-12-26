const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1200, height: 740 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const page = await ctx.newPage();
    await fixture([])(page);
    await page.route(origin + "/list", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<meta name="viewport" content="width=device-width,initial-scale=1"><main class="catalog"><button id="select">Select</button><ul id="sessions"></ul></main>`,
      }),
    );
    await page.goto(origin + "/list");
    await page.evaluate(async () => {
      const { installSessionSelection, installSessionSwipes } = await import(
        "/row-actions.js"
      );
      const list = document.getElementById("sessions");
      window.changes = [];
      window.opened = [];
      window.swipes = [];
      window.paint = (ids, hidden = []) => {
        const heading = document.createElement("li");
        heading.className = "group-row";
        heading.innerHTML = "<h2>Sessions</h2>";
        list.replaceChildren(
          heading,
          ...ids.map((id) => {
            const li = document.createElement("li"),
              face = document.createElement("div"),
              row = document.createElement("button"),
              pin = document.createElement("button"),
              more = document.createElement("button");
            li.className = "session-entry";
            li.hidden = hidden.includes(id);
            face.className = "session-face";
            row.className = "session-row";
            row.textContent = id;
            row.dataset.threadId = id;
            if (id === "a") row.setAttribute("aria-current", "true");
            row.onclick = (e) => {
              if (window.selection.activate(e, id)) window.opened.push(id);
            };
            pin.className = "row-pin";
            pin.textContent = "Pin";
            pin.onclick = () => (window.pinned = id);
            more.className = "row-more";
            more.textContent = "Actions";
            more.onclick = () =>
              (window.menu = window.selection.targetsFor(id));
            face.append(row, pin, more);
            li.append(face);
            return li;
          }),
        );
        window.selection.sync();
      };
      window.selection = installSessionSelection(list, {
        onChange: (ids, mode) => window.changes.push([ids, mode]),
      });
      installSessionSwipes(list, {
        account: () => window.catalogAccount ?? 0,
        enabled: () => !selection.mode && selection.count < 2,
        actionsFor: () => [
          { key: "archive", label: "Archive" },
          { key: "pin", label: "Pin" },
        ],
        run: (...args) => window.swipes.push(args),
        icon: () => document.createElement("i"),
      });
      list.addEventListener("contextmenu", (e) => {
        const row = e.target.closest(".session-row");
        if (row) {
          e.preventDefault();
          window.menu = selection.targetsFor(row.dataset.threadId);
        }
      });
      document.querySelector("#select").onclick = () =>
        selection.setMode(!selection.mode);
      window.paint(["a", "b", "c", "d", "e"], ["c"]);
    });
    const row = (id) => page.locator(`.session-row[data-thread-id="${id}"]`);
    const current = () =>
      page.evaluate(() => ({
        ids: selection.selectedIds,
        count: selection.count,
        mode: selection.mode,
        opened: [...window.opened],
      }));
    async function expect(ids, mode, opened) {
      assert.deepEqual(await current(), {
        ids,
        count: ids.length,
        mode,
        opened,
      });
      assert.deepEqual(
        await page
          .locator(".session-row[aria-pressed=true][data-selected]")
          .evaluateAll((rows) => rows.map((r) => r.dataset.threadId)),
        ids,
      );
      assert.equal(
        await page.locator(".session-entry[data-selected]").count(),
        ids.length,
      );
    }
    // Only rows available in the current list order participate in endpoint ranges.
    await page.evaluate(() => {
      paint(["hidden", "a", "b", "c", "d", "e", "disabled"], ["hidden"]);
      document.querySelector('[data-thread-id="disabled"]').disabled = true;
      selection.sync();
    });
    await page.evaluate(() => {
      const row = document.querySelector('[data-thread-id="b"]');
      const entry = row.closest(".session-entry");
      entry.inert = true;
      if (selection.targetsFor("b").length) throw Error("An inert entry must not be selected");
      entry.inert = false;
      const face = row.parentElement;
      document.getElementById("sessions").append(row);
      if (selection.targetsFor("b").length) throw Error("A moved row must wait for its index to refresh");
      face.prepend(row);
    });
    const focused = () =>
      page.evaluate(() => document.activeElement.dataset.threadId);
    await row("c").focus();
    await page.keyboard.press("Shift+End");
    await expect(["c", "d", "e"], false, []);
    assert.equal(await focused(), "e");
    await page.keyboard.press("Shift+Home");
    await expect(["a", "b", "c"], false, []);
    assert.equal(await focused(), "a");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(["b", "c"], false, []);
    assert.equal(await focused(), "b");
    await page.keyboard.press("Control+Shift+End");
    await expect(["b", "c", "d", "e"], false, []);
    await page.keyboard.press("Meta+Shift+Home");
    await expect(["a", "b", "c", "d", "e"], false, []);
    assert.equal(await focused(), "a");
    await page.keyboard.press("Escape");
    const actions = row("c").locator("..").locator(".row-more");
    await actions.press("Shift+End");
    assert.ok(
      await actions.evaluate((button) => button === document.activeElement),
    );
    await expect([], false, []);
    const consumed = await row("c").evaluate((button) => {
      const event = new KeyboardEvent("keydown", {
        key: "End",
        shiftKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      return !button.dispatchEvent(event);
    });
    assert.equal(consumed, false);
    await expect([], false, []);
    await page.evaluate(() => paint(["a", "b", "c", "d", "e"], ["c"]));
    if (touch) {
      if (browser.browserType() === chromium) {
        const input = await ctx.newCDPSession(page);
        for (const [selector, change] of [
          [".session-row", "remove"], [".row-pin", "remove"], [".row-more", "remove"],
          [".row-more", "account"], [".row-pin", "unpin"],
        ]) {
          const control = row("a").locator("..").locator(selector);
          const { x, y, width, height } = await control.boundingBox();
          await input.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
          });
          await page.evaluate((change) => {
            if (change === "remove") paint(["b", "d", "e"]);
            else if (change === "account") window.catalogAccount = 1;
            else document.querySelector(".row-pin").setAttribute("aria-pressed", "true");
          }, change);
          await input.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(done)),
          );
          await expect([], false, []);
          assert(await page.evaluate(() => !window.pinned && !window.menu));
          await page.evaluate(() => paint(["a", "b", "c", "d", "e"], ["c"]));
        }
        await input.detach();
      }
      await row("a").tap();
      await page.locator("#select").tap();
      await expect([], true, ["a"]);
      await row("d").tap();
      await row("b").tap();
      await expect(["b", "d"], true, ["a"]);
      await row("b").evaluate((button) => {
        const { x, y, height } = button.getBoundingClientRect();
        const fire = (type, left) =>
          button.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              isPrimary: true,
              pointerType: "touch",
              pointerId: 7,
              button: 0,
              clientX: left,
              clientY: y + height / 2,
            }),
          );
        fire("pointerdown", x + 10);
        fire("pointermove", x + 135);
        fire("pointerup", x + 135);
      });
      assert.equal(await page.locator("[data-swipe-stage]").count(), 0);
      await expect(["b", "d"], true, ["a"]);
      const more = row("d").locator("..").locator(".row-more");
      await more.tap();
      assert.deepEqual(await page.evaluate(() => window.menu), ["b", "d"]);
      await row("d").tap();
      await expect(["b"], true, ["a"]);
      await page.locator("#select").tap();
      await expect([], false, ["a"]);
      assert.deepEqual(await page.evaluate(() => window.swipes), []);
      return;
    }
    await row("a").click();
    await expect(["a"], false, ["a"]);
    await row("d").click({ modifiers: ["Shift"] });
    await expect(["a", "b", "d"], false, ["a"]);
    await row("e").click({ modifiers: ["Meta"] });
    await expect(["a", "b", "d", "e"], false, ["a"]);
    await row("d").click({ modifiers: ["Control"] });
    await expect(["a", "b", "e"], false, ["a"]);
    await row("b").click({ modifiers: ["Control", "Shift"] });
    await expect(["a", "b", "d", "e"], false, ["a"]);
    await row("d").click({ button: "right" });
    assert.deepEqual(await page.evaluate(() => window.menu), [
      "a",
      "b",
      "d",
      "e",
    ]);
    const before = await page.evaluate(() => changes.length);
    await page.evaluate(() => paint(["a", "b", "c", "d", "e"], ["c"]));
    assert.equal(await page.evaluate(() => changes.length), before);
    await page.evaluate(() => paint(["e", "d", "c", "b", "a"], ["c", "b"]));
    await expect(["e", "d", "a"], false, ["a"]);
    assert.equal(await row("a").getAttribute("aria-current"), "true");
    await page.evaluate(() => {
      const catalog = document.querySelector(".catalog");
      catalog.hidden = true;
      selection.sync();
      catalog.hidden = false;
    });
    await expect(["e", "d", "a"], false, ["a"]);
    await page.evaluate(() => paint(["e", "c", "b", "a"], ["b"]));
    await row("c").click({ button: "right" });
    await expect(["c"], false, ["a"]);
    assert.deepEqual(await page.evaluate(() => selection.targetsFor("b")), []);
    await row("c").focus();
    await row("c").press("Shift+ArrowDown");
    await expect(["c", "a"], false, ["a"]);
    assert.equal(
      await page.evaluate(() => document.activeElement.dataset.threadId),
      "a",
    );
    await row("a").press("Shift+ArrowUp");
    await expect(["c"], false, ["a"]);
    await row("c").press("Control+a");
    await expect(["e", "c", "a"], false, ["a"]);
    await row("c").press("Escape");
    await expect([], false, ["a"]);
    await row("c").press("Enter");
    await expect(["c"], false, ["a", "c"]);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    for (const mobile of [false, true]) await check(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
