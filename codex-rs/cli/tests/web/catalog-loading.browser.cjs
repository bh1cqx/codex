const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 750 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  page.setDefaultTimeout(4000);
  const id = "00000000-0000-4000-8000-000000000001";
  const thread = {
    id,
    name: "A saved session",
    cwd: "/project",
    updatedAt: 1,
    status: { type: "idle" },
  };
  let rows = [],
    fail = false,
    pending;
  try {
    await fixture([id], ({ method, peer, params, id: seq }) => {
      if (method !== "thread/list") return false;
      const answer = (result) =>
        peer.send(JSON.stringify({ id: seq, ...result }));
      if (params.sectionId || params.sourceKinds?.length)
        answer({ result: { data: [], nextCursor: null } });
      else
        pending = () =>
          answer(
            fail
              ? { error: { code: -32000, message: "Example read failed" } }
              : { result: { data: rows, nextCursor: null } },
          );
      return true;
    })(page);
    const finishRead = async () => {
      for (let i = 0; !pending && i < 80; i++)
        await new Promise((r) => setTimeout(r, 25));
      assert(pending, "A session list read is pending");
      const reply = pending;
      pending = undefined;
      reply();
    };
    await page.goto(origin + "/#token=test");
    await page.locator('#connection[data-state="connected"]').waitFor();
    const notice = page.locator("#list-empty");
    const row = page.locator(".session-row");
    const refresh = page.getByRole("button", { name: "Refresh sessions" });
    await notice.filter({ hasText: /^Loading sessions/ }).waitFor();
    fail = true;
    await finishRead();
    await notice.filter({ hasText: "Could not load sessions" }).waitFor();
    assert.equal(await row.count(), 0);
    fail = false;
    await page.getByRole("button", { name: "Retry loading sessions" }).click();
    await notice.filter({ hasText: /^Loading sessions/ }).waitFor();
    await finishRead();
    await notice.filter({ hasText: /^No sessions yet/ }).waitFor();
    rows = [thread];
    await refresh.click();
    await finishRead();
    await row.getByText("A saved session").waitFor();
    fail = true;
    await refresh.click();
    await finishRead();
    await page.locator("#notice").getByText("Example read failed").waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await notice.isVisible(), false);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) await verify(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
