const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const first = { id: "archive-a", name: "Amber first", cwd: "/notes" };
  const second = { id: "archive-b", name: "Amber second", cwd: "/notes" };
  const current = { id: "archive-c", name: "New notebook", cwd: "/notes" };
  const dialog = page.locator("#navigator[open]");
  const field = dialog.locator("#navigator-search");
  const options = dialog.getByRole("gridcell", { name: /^Restore and open / });
  const cursors = [],
    restored = [],
    sortReads = [];
  let loadPage, browsePage, peer;
  const restoreRequest = Promise.withResolvers();
  function holdPage() {
    const ready = Promise.withResolvers();
    loadPage = (_, send) =>
      ready.resolve(() => send({ data: [first], nextCursor: "old" }));
    return ready.promise;
  }
  const render = () =>
    page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
  const open = async () => {
    await page.locator("#switch-session").click();
    await dialog.locator("#navigator-archive").click();
    await options.first().waitFor();
  };
  try {
    await fixture([], ({ id, method, params, peer: connection }) => {
      peer = connection;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/list" && params.archived) {
        assert(params.currentAccountOnly && params.useStateDbOnly);
        const reject = (code = -32000, message = "Archive read failed") =>
          peer.send(JSON.stringify({ id, error: { code, message } }));
        if (params.limit === 25) {
          sortReads.push([params.sortKey, params.cursor]);
          if (browsePage) browsePage(params, send, reject);
          else send({ data: [current], nextCursor: null });
        } else {
          assert.equal(params.limit, 100);
          cursors.push(params.cursor);
          loadPage(params.cursor, send, reject);
        }
      } else if (method === "thread/unarchive") {
        restored.push(params.threadId);
        restoreRequest.resolve(() => send({}));
      } else if (method === "thread/resume" || method === "thread/read") {
        assert.equal(params.threadId, current.id);
        send({
          thread: current,
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await open();
    const sort = dialog.locator("#navigator-sort");
    const selected = dialog.getByRole("gridcell", { selected: true });
    const fail = { code: -32602, message: "Unrecognized created_at sort key" };
    browsePage = ({ sortKey, cursor }, send, reject) => {
      if (sortKey === "recency_at") send({ data: [current], nextCursor: null });
      else if (fail.message) reject(fail.code, fail.message);
      else
        send({
          data: cursor ? [current] : [first, second],
          nextCursor: cursor ? null : "created-more",
        });
    };
    await sort.press("Enter");
    await selected.filter({ hasText: current.name }).waitFor();
    await render();
    assert.equal(await sort.getAttribute("aria-pressed"), "false");
    assert.deepEqual(sortReads.slice(-2), [
      ["created_at", null],
      ["recency_at", null],
    ]);
    fail.message = "Invalid archive cursor";
    await sort.press("Enter");
    await dialog.getByText(fail.message, { exact: true }).waitFor();
    assert.equal(await sort.getAttribute("aria-pressed"), "true");
    assert.deepEqual(sortReads.at(-1), ["created_at", null]);
    fail.message = "";
    await dialog
      .getByRole("button", { name: "Retry archive search" })
      .press("Enter");
    await selected.filter({ hasText: first.name }).waitFor();
    await field.press("Enter");
    await render();
    assert.deepEqual(
      restored,
      [],
      "The preferred session is still on a later page",
    );
    await field.press("ArrowDown");
    await selected.filter({ hasText: second.name }).waitFor();
    await dialog
      .getByRole("button", { name: "Load more archived sessions" })
      .press("Enter");
    await options.filter({ hasText: current.name }).waitFor();
    assert((await selected.getAttribute("aria-label")).includes(second.id));
    assert.deepEqual(sortReads.at(-1), ["created_at", "created-more"]);
    await sort.press("Enter");
    await selected.filter({ hasText: current.name }).waitFor();
    await dialog.getByText(/previous selection unavailable/i).waitFor();
    await field.press("Enter");
    await render();
    assert.deepEqual(
      restored,
      [],
      "A disappeared session cannot restore its sibling",
    );
    browsePage = null;

    loadPage = (cursor, send) => {
      const index = Number(cursor);
      send({
        data: index === 3 ? [first] : [],
        nextCursor: String(index === 6 ? 1 : index + 1),
      });
    };
    await field.fill("Amber");
    const more = dialog.getByRole("button", {
      name: "Search more archived sessions",
    });
    await more.waitFor();
    assert.deepEqual(cursors, [null, "1", "2", "3", "4"]);
    await more.focus();
    await more.press("Enter");
    await dialog.getByText(/repeated archive cursor/i).waitFor();
    assert(await more.isHidden());
    assert(await field.evaluate((node) => node === document.activeElement));
    assert.equal(await options.count(), 1);
    assert.deepEqual(cursors, [null, "1", "2", "3", "4", "5", "6"]);

    // Keep successful pages and retry only the cursor whose request failed.
    cursors.length = 0;
    let failed = false;
    loadPage = (cursor, send, reject) => {
      if (!cursor) send({ data: [first], nextCursor: "next" });
      else if (!failed) {
        failed = true;
        reject();
      } else send({ data: [second], nextCursor: null });
    };
    await field.fill("AMBER");
    const retry = dialog.getByRole("button", { name: "Retry archive search" });
    await retry.waitFor();
    await options.filter({ hasText: first.name }).waitFor();
    assert.equal(await options.count(), 1);
    await retry.focus();
    await retry.press("Enter");
    await options.filter({ hasText: second.name }).waitFor();
    assert.equal(await options.count(), 2);
    assert(await field.evaluate((node) => node === document.activeElement));
    assert.deepEqual(cursors, [null, "next", "next"]);

    const pendingQuery = holdPage();
    await field.fill("first");
    const releaseQuery = await pendingQuery;
    loadPage = (_, send) => send({ data: [second], nextCursor: null });
    await field.fill("second");
    await options.filter({ hasText: second.name }).waitFor();
    releaseQuery();
    await render();
    assert.equal(await options.count(), 1);
    assert(await more.isHidden());
    assert(
      (await options.first().getAttribute("aria-label")).includes(second.id),
    );

    const pendingOwner = holdPage();
    await field.fill("Amber first");
    const releaseOwner = await pendingOwner;
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await dialog.waitFor({ state: "hidden" });
    await open();
    releaseOwner();
    await render();
    assert.equal(await options.count(), 1);
    assert(
      (await options.first().getAttribute("aria-label")).includes(current.id),
    );
    await field.press("Enter");
    const releaseRestore = await restoreRequest.promise;
    await field.press("Enter");
    assert.deepEqual(restored, [current.id]);
    releaseRestore();
    await page.waitForURL(
      (url) => url.searchParams.get("thread") === current.id,
    );
  } finally {
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    await verify(browser);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
