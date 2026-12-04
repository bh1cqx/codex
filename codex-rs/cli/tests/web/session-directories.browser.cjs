const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 740 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const paths = ["/left/Studio", "/right/Studio", "/left/Studio", "/"];
    const sessions = paths.map((cwd, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      name: `Session ${i}`,
      cwd,
      updatedAt: 30 - i,
      status: { type: "idle" },
    }));
    const starts = [];
    const page = await context.newPage();
    await fixture(
      sessions.map((t) => t.id),
      ({ method, params, peer, id }) => {
        let result;
        if (method === "thread/list") {
          result = {
            data:
              params.sourceKinds?.length || params.sectionId ? [] : sessions,
            nextCursor: null,
          };
        } else if (method === "thread/start") {
          starts.push(params);
          result = { thread: sessions[1] };
        } else return false;
        peer.send(JSON.stringify({ id, result }));
        return true;
      },
    )(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const launch = page.locator("#new-session");
    const field = page.getByLabel("Working directory (optional)");
    const options = page.locator(".directory-choice");
    const cancel = page.locator("#dialog-actions").getByText("Cancel");
    await launch.click();
    assert.equal(await field.inputValue(), "");
    assert.deepEqual(
      await options.evaluateAll((nodes) =>
        nodes.map((n) => n.getAttribute("aria-label")),
      ),
      [paths[0], paths[1], "/"],
    );
    await field.fill("studio");
    assert.equal(await options.count(), 2);
    await page.getByRole("button", { name: paths[1], exact: true }).click();
    assert.equal(await field.inputValue(), paths[1]);
    assert.equal(starts.length, 0);
    await cancel.click();
    const entry = page
      .locator(".session-entry")
      .filter({ hasText: "Session 1" });
    if (mobile) await entry.locator(".row-more").tap();
    else await entry.locator(".session-row").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New session here…" }).click();
    assert.equal(await field.inputValue(), paths[1]);
    await field.fill("/new directory/新");
    assert.equal(await options.count(), 0);
    await page.getByRole("button", { name: "Create session" }).click();
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.deepEqual(starts, [{ cwd: "/new directory/新" }]);
  } finally {
    await context.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(
    engine === chromium
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  try {
    for (const mobile of [false, true]) await verify(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
