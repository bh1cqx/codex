const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { sample, ids } = require("./catalog-attention.browser.cjs");
const { origin } = require("./row-actions.browser.cjs");
const [owner, other] = ids,
  method = "mcpServer/elicitation/request";
async function check(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const host = sample();
  try {
    await host.setup(ctx);
    const main = await ctx.newPage(),
      catalog = await ctx.newPage();
    main.setDefaultTimeout(4000);
    catalog.setDefaultTimeout(4000);
    const url = "https://example.org:8443/confirm?id=sample",
      requests = [];
    await ctx.route("https://example.org:8443/**", async (route) => {
      requests.push(route.request().url());
      await route.fulfill({
        contentType: "text/html",
        body: "<title>Sample external page</title>",
      });
    });
    await main.goto(`${origin}/?thread=${owner}&view=session#token=test`);
    await main.locator("#message:not(:disabled)").waitFor();
    await catalog.goto(`${origin}/#token=test`);
    await catalog.locator(".session-row").first().waitFor();
    host.status(owner, "waitingOnApproval");
    await catalog.locator("[data-filter=attention]").click();
    await catalog.getByRole("button", { name: "Decision inbox" }).click();
    const box = catalog.getByRole("dialog", { name: "Decision inbox" });
    await box.locator(`[data-inbox-thread="${owner}"]`).click();
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    const p = {
      mode: "url",
      serverName: "sample server",
      message: "<b>Open the page</b> & finish in your browser.",
      url,
      elicitationId: "sample-action",
      turnId: null,
      _meta: null,
      environmentId: null,
    };
    for (const mode of [
      "form",
      "openai/form",
      "openaiForm",
      "openai/userVerification",
    ])
      host.request(owner, 9, method, { ...p, mode });
    host.request(other, 73, method, p);
    const card = (root) =>
      root.getByRole("region", {
        name: "External action · sample server",
        exact: true,
      });
    const c = card(box),
      r = card(main.locator("#requests"));
    assert.equal(await c.count(), 0);
    assert.equal(await r.count(), 0);
    host.request(owner, 85, method, p);
    await c.waitFor();
    await r.waitFor();
    await c.getByText(p.message, { exact: true }).waitFor();
    assert.equal(await c.locator("b").count(), 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(host.responses, []);
    const link = c.getByRole("link", {
      name: "Open https://example.org:8443",
      exact: true,
    });
    assert.equal(await link.getAttribute("href"), url);
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    assert.equal(await link.getAttribute("referrerpolicy"), "no-referrer");
    const pending = ctx.waitForEvent("page");
    await link.click();
    const dest = await pending;
    await dest.waitForLoadState("domcontentloaded");
    assert.equal(await dest.title(), "Sample external page");
    assert(
      await dest.evaluate(
        () => window.opener === null && document.referrer === "",
      ),
    );
    assert.deepEqual(requests, [url]);
    assert.deepEqual(host.responses, []);
    await dest.close();
    await c
      .getByRole("button", { name: "Mark complete" })
      .evaluate((el) => (window.obsolete = el));
    await r.getByRole("button", { name: "Mark complete" }).click();
    await c.waitFor({ state: "hidden" });
    await catalog.evaluate(() => window.obsolete.click());
    assert.deepEqual(host.responses, [
      {
        threadId: owner,
        response: { action: "accept", content: null, _meta: null },
      },
    ]);
    host.request(owner, 86, method, {
      ...p,
      turnId: "older-correlated-turn",
      url: "javascript:alert(1)",
    });
    await r
      .getByText("This request has no usable HTTPS link.", { exact: true })
      .waitFor();
    assert.equal(await r.getByRole("link").count(), 0);
    assert.equal(
      await r.getByRole("button", { name: "Mark complete" }).count(),
      0,
    );
    await r.getByRole("button", { name: "Cancel", exact: true }).click();
    await r.waitFor({ state: "hidden" });
    assert.deepEqual(host.responses[1].response, {
      action: "cancel",
      content: null,
      _meta: null,
    });
    host.request(owner, 87, method, p);
    await r.waitFor();
    await r.getByRole("button", { name: "Decline", exact: true }).click();
    await r.waitFor({ state: "hidden" });
    assert.deepEqual(host.responses[2].response, {
      action: "decline",
      content: null,
      _meta: null,
    });
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await check(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
