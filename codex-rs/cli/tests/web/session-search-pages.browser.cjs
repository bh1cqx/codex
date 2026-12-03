const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1100, height: 750 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const local = "00000000-0000-4000-8000-000000000001";
  const opaque = "page+/=two";
  const requests = [];
  let retry = false,
    delayed,
    accountReply,
    socket;
  const rows = (...ids) =>
    ids.map((id) => ({
      thread: {
        id,
        name: `Fixture ${id}`,
        cwd: "/example",
        status: { type: "idle" },
      },
      snippet: `Indexed text from ${id}`,
    }));
  try {
    await fixture([local], ({ peer, id, method, params }) => {
      if (method !== "thread/search") return false;
      socket = peer;
      requests.push(params);
      assert.equal(params.currentAccountOnly, true);
      assert.equal(params.limit, 25);
      const send = (data, nextCursor = null) =>
        peer.send(JSON.stringify({ id, result: { data, nextCursor } }));
      if (params.searchTerm === "replacement") send(rows("replacement"));
      else if (params.searchTerm === "wait" && params.cursor)
        delayed = () => send(rows("obsolete"));
      else if (params.searchTerm === "account" && params.cursor)
        accountReply = () => send(rows("old-account"));
      else if (!params.cursor)
        send(
          [
            ...rows(local, "first", "first"),
            { thread: { id: "side", attachedToThreadId: local } },
          ],
          opaque,
        );
      else if (params.cursor === opaque && !retry) {
        retry = true;
        peer.send(
          JSON.stringify({
            id,
            error: { code: -32000, message: "Temporary read error" },
          }),
        );
      } else if (params.cursor === opaque)
        send(rows("first", "second", "second"), "third");
      else if (params.cursor === "third") send(rows("third"), opaque);
      else throw Error("Unexpected search cursor");
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page.locator(".session-row").first().waitFor();
    await page.locator("#switch-session").click();
    const dialog = page.locator("#navigator[open]");
    const input = dialog.getByRole("combobox");
    const results = dialog.getByRole("option");
    const more = dialog.getByRole("button", { name: "More matches" });
    const note = dialog.locator("#navigator-empty");
    await input.fill("fixture");
    await more.waitFor();
    assert.equal(await results.count(), 2);
    assert.deepEqual(
      requests.map((q) => q.cursor),
      [undefined],
    );
    await input.press("ArrowDown");
    if (phone) await more.tap();
    else await more.click();
    await note.filter({ hasText: "Temporary read error" }).waitFor();
    assert.equal(await results.count(), 2);
    await dialog.getByRole("button", { name: "Retry more matches" }).click();
    await results.filter({ hasText: "Indexed text from second" }).waitFor();
    assert.equal(await results.count(), 3);
    assert(
      (await results
        .filter({ hasText: "Indexed text from first" })
        .getAttribute("aria-selected")) === "true",
    );
    await more.click();
    await note.filter({ hasText: "repeated search cursor" }).waitFor();
    assert.equal(await results.count(), 4);
    assert(!(await more.isVisible()));
    assert.deepEqual(
      requests.map((q) => q.cursor),
      [undefined, opaque, opaque, "third"],
    );

    await input.fill("wait");
    await more.click();
    await input.fill("replacement");
    await results
      .filter({ hasText: "Indexed text from replacement" })
      .waitFor();
    assert(delayed);
    delayed();
    assert(!(await results.filter({ hasText: "obsolete" }).count()));
    await input.fill("account");
    await more.click();
    await page.waitForFunction(
      () => document.getElementById("navigator-more").disabled,
    );
    assert(accountReply);
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    accountReply();
    await dialog.waitFor({ state: "hidden" });
    await page.locator("#switch-session").click();
    assert(!(await results.filter({ hasText: "old-account" }).count()));
    await input.fill("replacement");
    await results
      .filter({ hasText: "Indexed text from replacement" })
      .waitFor();
    assert(!(await more.isVisible()));
    await socket.close();
    await dialog.waitFor({ state: "hidden" });
  } finally {
    await page.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const phone of [false, true]) await verify(browser, phone);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
