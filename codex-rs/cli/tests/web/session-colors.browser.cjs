const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const ids = [1, 2, 3].map(
  (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
);

async function verify(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1280, height: 760 },
    hasTouch: phone,
    isMobile: phone,
  });
  let colors = { [ids[2]]: "teal" },
    reject = false;
  const writes = [],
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
          reject = false;
        } else {
          colors = { ...colors, ...params.sessionColors };
          for (const key of Object.keys(colors))
            if (colors[key] === null) delete colors[key];
          peer.send(JSON.stringify({ id, result: prefs() }));
          push();
        }
      } else return false;
      return true;
    })(page);
    const dialog = page.getByRole("dialog", {
      name: "Session color",
      exact: true,
    });
    const choice = (name) => dialog.getByRole("button", { name, exact: true });
    const action = page.getByRole("menuitem", {
      name: "Session color",
      exact: true,
    });
    const row = (i) => page.locator(`.session-row[data-thread-id="${ids[i]}"]`);
    const tap = (el) => (phone ? el.tap() : el.click());
    const open = async (i) => {
      if (phone) await row(i).locator("..").locator(".row-more").tap();
      else await row(i).click({ button: "right" });
      await tap(action);
      await dialog.waitFor();
    };
    await page.goto(origin + "/#token=test");
    await open(0);
    assert.equal(await choice("None").getAttribute("aria-pressed"), "true");
    assert.equal(await dialog.locator("button[data-color]").count(), 8);
    const paletteWidth = await dialog
      .locator(".session-color-options")
      .evaluate((n) => n.scrollWidth - n.clientWidth);
    assert(paletteWidth <= 1);
    if (phone) assert((await choice("Blue").boundingBox()).height >= 44);
    await choice("None").press("Tab");
    assert(await choice("Blue").evaluate((n) => n === document.activeElement));
    reject = true;
    await choice("Blue").press("Enter");
    await dialog
      .getByRole("alert")
      .getByText("Could not save the session color.")
      .waitFor();
    assert.equal(await choice("None").getAttribute("aria-pressed"), "true");
    await tap(choice("Blue"));
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [{ [ids[0]]: "blue" }, { [ids[0]]: "blue" }]);
    await open(0);
    assert.equal(await choice("Blue").getAttribute("aria-pressed"), "true");
    colors = { ...colors, [ids[0]]: "violet" };
    push();
    await dialog
      .locator('[data-color="violet"][aria-pressed="true"]')
      .waitFor();
    await choice("Cancel").press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: "Select sessions", exact: true })
      .click();
    await tap(row(0));
    await tap(row(1));
    await open(0);
    await dialog.getByText("2 selected sessions · Mixed colors").waitFor();
    assert.equal(await dialog.locator('[aria-pressed="true"]').count(), 0);
    await tap(choice("Rose"));
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes[2], { [ids[0]]: "rose", [ids[1]]: "rose" });
    assert.equal(colors[ids[2]], "teal");
    await open(1);
    assert.equal(await choice("Rose").getAttribute("aria-pressed"), "true");
    await tap(choice("None"));
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes[3], { [ids[0]]: null, [ids[1]]: null });
    await page.goto(`${origin}/?thread=${ids[2]}&view=session#token=test`);
    const header = page.locator("#thread-actions");
    await tap(header);
    await tap(action);
    assert.equal(await choice("Teal").getAttribute("aria-pressed"), "true");
    await tap(choice("Amber"));
    await dialog.waitFor({ state: "hidden" });
    assert(await header.evaluate((n) => n === document.activeElement));
    assert.deepEqual(writes[4], { [ids[2]]: "amber" });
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
