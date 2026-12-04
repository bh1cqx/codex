const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const [main, other, side] = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);
const item = (page) =>
  page.getByRole("menuitemcheckbox", { name: "Auto-answer questions" });
const active = (page) =>
  page.getByRole("button", { name: "Auto-answer on Turn off" });

async function verify(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 800 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const app = backend();
    const enabled = new Set(),
      peers = new Set(),
      writes = [],
      answers = [];
    let hold;
    const firstSet = new Promise((resolve) => (hold = resolve));
    function broadcast(method, params, id) {
      for (const peer of peers)
        peer.send(JSON.stringify({ method, params, id }));
    }
    await fixture([main, other], (q) => {
      if (!q.method) {
        answers.push(q);
        return true;
      }
      if (!q.method.startsWith("web/autoAnswer/")) return app.handle(q);
      peers.add(q.peer);
      const { threadId } = q.params;
      if (q.method === "web/autoAnswer/set") {
        if (hold) {
          hold(q);
          hold = null;
          return true;
        }
        writes.push(q.params);
        if (q.params.enabled) enabled.add(threadId);
        else enabled.delete(threadId);
        broadcast("web/autoAnswer/changed", q.params);
      }
      q.peer.send(
        JSON.stringify({
          id: q.id,
          result: { threadId, enabled: enabled.has(threadId) },
        }),
      );
      return true;
    })(ctx);
    const page = await ctx.newPage(),
      fixed = await ctx.newPage();
    const errors = [];
    for (const p of [page, fixed]) {
      p.setDefaultTimeout(5000);
      p.on("pageerror", (e) => errors.push(e.message));
    }
    const hit = (el) => (touch ? el.tap() : el.click());
    const openMenu = (p) => hit(p.locator("#thread-actions"));
    const screenshot = async (name) => {
      if (process.env.AUTO_ANSWER_SCREENSHOTS)
        await page.screenshot({
          path: `${process.env.AUTO_ANSWER_SCREENSHOTS}/${touch ? "phone" : "desktop"}-${name}.png`,
        });
    };
    await page.goto(`${origin}/?thread=${main}#token=test`);
    await fixed.goto(`${origin}/?view=session&thread=${main}#token=test`);
    await fixed.getByText("Parent reference only", { exact: true }).waitFor();
    await page.locator("#message").fill("Keep my draft");
    assert(await active(page).isHidden());
    await openMenu(page);
    await item(page).waitFor();
    assert.equal(await item(page).getAttribute("aria-checked"), "false");
    assert.match(
      await item(page).getAttribute("aria-describedby"),
      /auto-answer-help/,
    );
    await page.getByText(/You handle approvals and secrets/).waitFor();
    if (touch) {
      const bounds = await item(page).boundingBox();
      assert(
        bounds.height >= 44 && bounds.x >= 0 && bounds.x + bounds.width <= 320,
      );
    }
    await screenshot("menu");
    if (touch) await hit(item(page));
    else {
      await page.keyboard.press("a");
      assert(await item(page).evaluate((el) => el === document.activeElement));
      await page.keyboard.press("Enter");
    }
    const pending = page.getByRole("button", {
      name: "Turning auto-answer on…",
    });
    await pending.waitFor();
    assert(await pending.isDisabled());
    assert(await active(fixed).isHidden());
    const write = await firstSet;
    write.peer.send(
      JSON.stringify({
        id: write.id,
        error: { code: -32000, message: "Could not start auto-answer." },
      }),
    );
    await page
      .locator("#notice")
      .getByText("Could not start auto-answer.")
      .waitFor();
    await pending.waitFor({ state: "hidden" });
    await hit(page.locator("#notice button"));
    await openMenu(page);
    assert.equal(await item(page).getAttribute("aria-checked"), "false");
    await hit(item(page));
    await active(page).waitFor();
    await active(fixed).waitFor();
    assert.equal(await page.locator("#message").inputValue(), "Keep my draft");
    if (touch) assert((await active(page).boundingBox()).height >= 44);
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await screenshot("enabled");
    await openMenu(fixed);
    assert.equal(await item(fixed).getAttribute("aria-checked"), "true");
    await fixed.keyboard.press("Escape");
    broadcast(
      "item/commandExecution/requestApproval",
      { threadId: main, command: "pwd" },
      75,
    );
    await page.locator("#requests").getByText("pwd", { exact: true }).waitFor();
    assert.deepEqual(answers, []);
    broadcast("serverRequest/resolved", { threadId: main, requestId: 75 });

    await hit(page.locator("#side-conversations"));
    await hit(page.locator(`#side-chat-list [data-side-id="${side}"]`));
    await page.getByText("Saved side response", { exact: true }).waitFor();
    assert(await active(page).isHidden());
    await openMenu(page);
    await hit(item(page));
    await active(page).waitFor();
    await hit(active(fixed));
    await active(fixed).waitFor({ state: "hidden" });
    assert(await active(page).isVisible());
    await hit(page.getByRole("button", { name: "Back to main" }));
    await page.getByText("Parent reference only", { exact: true }).waitFor();
    assert(await active(page).isHidden());
    await fixed.goto(
      `${origin}/?view=session&thread=${main}&side=${side}#token=test`,
    );
    await active(fixed).waitFor();
    enabled.delete(side);
    broadcast("web/autoAnswer/changed", { threadId: side, enabled: false });
    await active(fixed).waitFor({ state: "hidden" });
    assert.deepEqual(writes, [
      { threadId: main, enabled: true },
      { threadId: side, enabled: true },
      { threadId: main, enabled: false },
    ]);
    assert.deepEqual(app.sends, []);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
