const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const ids = Array.from(
  { length: 25 },
  (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
);

async function verify(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1280, height: 760 },
    hasTouch: phone,
    isMobile: phone,
  });
  let colors = { [ids[2]]: "teal" },
    reject = false,
    hold = false,
    finish;
  const writes = [],
    resumes = [],
    peers = new Set();
  const prefs = () => ({
    palette: "aurora",
    colorScheme: phone ? "dark" : "light",
    sessionColors: colors,
  });
  function push() {
    for (const peer of peers)
      peer.send(
        JSON.stringify({ method: "web/preferences/changed", params: prefs() }),
      );
  }
  try {
    const page = await context.newPage();
    await fixture(ids, ({ id, method, peer, params }) => {
      if (method === "thread/resume") resumes.push(params.threadId);
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      if (method === "web/preferences/get")
        peer.send(JSON.stringify({ id, result: prefs() }));
      else if (method === "web/preferences/update") {
        assert.deepEqual(Object.keys(params), ["sessionColors"]);
        writes.push(params.sessionColors);
        if (reject) {
          peer.send(
            JSON.stringify({
              id,
              error: {
                code: -32000,
                message: "Could not save the session color.",
              },
            }),
          );
          (reject = false), (hold = false), finish;
        } else {
          const complete = () => {
            colors = { ...colors, ...params.sessionColors };
            for (const key of Object.keys(colors))
              if (colors[key] === null) delete colors[key];
            peer.send(JSON.stringify({ id, result: prefs() }));
            push();
          };
          if (hold) finish = complete;
          else complete();
        }
      } else return false;
      return true;
    })(page);
    const rowMenu = page.locator("#row-menu");
    const headerMenu = page.locator("#thread-actions-menu");
    let menu = rowMenu;
    const palette = () =>
      menu.getByRole("group", { name: "Session color", exact: true });
    const choice = (name) =>
      palette().getByRole("menuitemradio", { name, exact: true });
    const row = (i) => page.locator(`.session-row[data-thread-id="${ids[i]}"]`);
    const tap = (el) => (phone ? el.tap() : el.click());
    const open = async (i) => {
      if (phone) await row(i).locator("..").locator(".row-more").tap();
      else await row(i).click({ button: "right" });
      await palette().waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 0);
    };
    const pressed = (name) => choice(name).getAttribute("aria-checked");
    const hasFocus = (locator) =>
      locator.evaluate((n) => n === document.activeElement);
    const target = row(2);
    for (const [part, nextColor] of [
      [".row-title bdi", "rose"],
      [".session-color-swatch", null],
      ["keyboard", "teal"],
    ]) {
      await page.goto(origin + "/#token=test");
      await target.waitFor();
      resumes.length = 0;
      if (part === "keyboard") {
        await target.focus();
        await page.keyboard.down("Space");
      } else {
        const label = target.locator(part);
        await label.scrollIntoViewIfNeeded();
        const box = await label.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
      }
      if (nextColor) colors[ids[2]] = nextColor;
      else delete colors[ids[2]];
      push();
      if (nextColor)
        await target
          .getByRole("img", { name: "Session color: " + nextColor })
          .waitFor();
      else
        await target.locator(".session-color-swatch").waitFor({ state: "detached" });
      if (part === "keyboard") await page.keyboard.up("Space");
      else await page.mouse.up();
      await page.waitForURL((url) => url.searchParams.get("thread") === ids[2], {
        timeout: 5000,
      });
      await page.locator("#message:enabled").waitFor();
      assert.deepEqual(resumes, [ids[2]]);
    }
    await page.goto(origin + "/#token=test");
    await open(0);
    assert.equal(await pressed("None"), "true");
    assert.equal(await palette().getByRole("menuitemradio").count(), 8);
    assert(
      await menu
        .getByRole("menuitem", { name: "Rename", exact: true })
        .isVisible(),
    );
    const width = await menu.evaluate((n) => n.scrollWidth - n.clientWidth);
    assert(width <= 1);
    const swatch = await choice("Blue")
      .locator(".session-color-swatch")
      .boundingBox();
    assert(swatch.width > swatch.height && swatch.height >= 16);
    if (phone) {
      const box = await choice("Blue").boundingBox();
      assert(box.height >= 44 && box.width >= 44);
    }
    await choice("None").press("ArrowRight");
    assert(await hasFocus(choice("Blue")));
    await choice("Blue").press("ArrowDown");
    if (phone) assert(await hasFocus(choice("Orange")));
    else
      assert(
        await hasFocus(
          menu.getByRole("menuitem", { name: "Copy ID", exact: true }),
        ),
      );
    await page.keyboard.press("v");
    assert(await hasFocus(choice("Violet")));
    reject = true;
    await choice("Blue").press("Enter");
    await palette()
      .getByRole("alert")
      .getByText("Could not save the session color.")
      .waitFor();
    assert.equal(await pressed("None"), "true");
    await tap(choice("Blue"));
    await menu.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [{ [ids[0]]: "blue" }, { [ids[0]]: "blue" }]);
    await open(0);
    assert.equal(await pressed("Blue"), "true");
    colors = { ...colors, [ids[0]]: "violet" };
    push();
    await choice("Violet").filter({ visible: true }).waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('#row-menu button[data-color="violet"]')
          ?.getAttribute("aria-checked") === "true",
    );
    // A late acknowledgement from a dismissed menu must not dismiss the next menu.
    hold = true;
    await tap(choice("Green"));
    await choice("Green").press("Escape");
    await open(2);
    assert.equal(await pressed("Teal"), "true");
    assert(finish);
    hold = false;
    finish();
    await row(0).getByRole("img", { name: "Session color: green" }).waitFor();
    assert(await palette().isVisible());
    await choice("Teal").press("Escape");
    await menu.waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: "Select sessions", exact: true })
      .click();
    await tap(row(0));
    await tap(row(1));
    await open(0);
    await palette()
      .getByText(/Mixed colors/)
      .waitFor();
    assert.equal(await palette().locator('[aria-checked="true"]').count(), 0);
    await tap(choice("Rose"));
    await menu.waitFor({ state: "hidden" });
    assert.deepEqual(writes.at(-1), { [ids[0]]: "rose", [ids[1]]: "rose" });
    assert.equal(colors[ids[2]], "teal");
    await open(1);
    assert.equal(await pressed("Rose"), "true");
    await tap(choice("None"));
    await menu.waitFor({ state: "hidden" });
    assert.deepEqual(writes.at(-1), { [ids[0]]: null, [ids[1]]: null });
    await tap(page.locator("#clear-session-selection"));
    const filterMenu = page.getByRole("menu", { name: "Session color filter" });
    const savedColors = { ...colors };
    for (const opener of ["toolbar", "row", "moved-focus"]) {
      colors = Object.fromEntries(ids.map((id) => [id, "blue"]));
      push();
      await tap(page.locator("#filter-color"));
      await tap(filterMenu.getByRole("menuitemradio", { name: "Blue" }));
      await row(2).getByRole("img", { name: "Session color: blue" }).waitFor();
      if (
        (await page
          .locator("#select-sessions")
          .getAttribute("aria-pressed")) !== "true"
      )
        await tap(page.locator("#select-sessions"));
      await tap(row(15));
      await tap(row(16));
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".session-row[data-selected]").length === 2,
      );
      await row(16).evaluate((n) => n.scrollIntoView({ block: "center" }));
      if (opener === "row") await open(15);
      else if (phone) await page.locator("#selection-actions").tap();
      else await page.locator("#selection-actions").press("Enter");
      hold = true;
      finish = undefined;
      const waiting = choice("Rose");
      if (phone) await waiting.tap();
      else await waiting.press("Enter");
      await page.waitForFunction(
        () =>
          document
            .querySelector('#row-menu button[data-color="rose"]')
            ?.getAttribute("aria-disabled") === "true",
      );
      assert.equal(typeof finish, "function");
      if (opener === "moved-focus") await page.locator("#query").focus();
      finish();
      hold = false;
      await menu.waitFor({ state: "hidden" });
      await row(15).waitFor({ state: "detached" });
      assert.equal(await page.locator(".session-row").count(), ids.length - 2);
      assert.deepEqual(writes.at(-1), { [ids[15]]: "rose", [ids[16]]: "rose" });
      if (opener === "moved-focus")
        assert(await hasFocus(page.locator("#query")));
      else {
        const valid = await page.evaluate(
          ({ opener, survivor }) => {
            const focused = document.activeElement;
            const toolbarFallback = focused.matches(
              "#select-sessions, #session-selection-bar button",
            );
            const remainingRow = focused
              ?.closest(".session-entry")
              ?.querySelector(".session-row");
            const focusedRow = remainingRow?.dataset.threadId === survivor;
            const expected =
              opener === "toolbar" ? toolbarFallback || focusedRow : focusedRow;
            const box = focused.getBoundingClientRect();
            const hit = document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            );
            return expected && !focused.disabled && focused.contains(hit);
          },
          { opener, survivor: ids[17] },
        );
        assert(
          valid,
          "Bulk color changes must return focus to a visible control",
        );
      }
    }
    colors = savedColors;
    push();
    await page.goto(`${origin}/?thread=${ids[2]}&view=session#token=test`);
    const header = page.locator("#thread-actions");
    menu = headerMenu;
    await tap(header);
    assert.equal(await pressed("Teal"), "true");
    await tap(choice("Amber"));
    await menu.waitFor({ state: "hidden" });
    assert(await hasFocus(header));
    assert.deepEqual(writes.at(-1), { [ids[2]]: "amber" });
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const phone of [false, true]) await verify(b, phone);
    } finally {
      await b.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
