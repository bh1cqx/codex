const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { sample, ids } = require("./catalog-attention.browser.cjs");
const { origin } = require("./row-actions.browser.cjs");

const [owner, other] = ids;
const method = "mcpServer/elicitation/request";
const params = {
  mode: "form",
  serverName: "Sample tools",
  message: "Choose report settings.",
  requestedSchema: {
    type: "object",
    required: ["revision", "format"],
    properties: {
      revision: { type: "integer", title: "Revision", minimum: 0 },
      format: {
        type: "string",
        title: "Format",
        oneOf: [{ const: "full", title: "Full report" }],
      },
      ratio: { type: "number", title: "Ratio", minimum: 0, maximum: 1 },
      enabled: { type: "boolean", title: "Include charts", default: false },
      tags: {
        type: "array",
        title: "Tags",
        minItems: 1,
        maxItems: 2,
        items: { type: "string", enum: ["first", "second", "third"] },
      },
      note: { type: "string", title: "Note", maxLength: 1 },
      period: {
        type: "string",
        title: "Period",
        enum: ["week", "month"],
        enumNames: ["Last week", "Last month"],
      },
    },
  },
};
async function run(browser, mobile) {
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
    for (const p of [main, catalog]) p.setDefaultTimeout(4000);
    await main.goto(`${origin}/?thread=${owner}&view=session#token=test`);
    await main.locator("#message:not(:disabled)").waitFor();
    await catalog.goto(`${origin}/#token=test`);
    await catalog.locator(".session-row").first().waitFor();
    host.status(owner, "waitingOnUserInput");
    await catalog.locator("[data-filter=attention]").click();
    await catalog.getByRole("button", { name: "Decision inbox" }).click();
    const box = catalog.getByRole("dialog", { name: "Decision inbox" });
    await box.locator(`[data-inbox-thread="${owner}"]`).click();
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    const form = (root) =>
      root.getByRole("form", { name: "Questions from Sample tools" });
    const a = form(main.locator("#requests")),
      b = form(box);
    host.request(other, 80, method, params);
    host.request(owner, 81, method, {
      ...params,
      _meta: { codex_approval_kind: "mcp_tool_call" },
    });
    host.request(owner, 82, method, {
      ...params,
      mode: "openai/userVerification",
    });
    assert.equal(await b.count(), 0);
    host.request(owner, 90, method, params);
    await a.waitFor();
    await b.waitFor();
    for (const form of [a, b]) {
      const revision = form.locator(".mcp-form-field").filter({
        has: form.page().getByRole("textbox", { name: /^Revision/ }),
      });
      await revision.getByText("Question", { exact: true }).waitFor();
      await revision.getByText("Your answer", { exact: true }).waitFor();
    }
    const submit = b.getByRole("button", { name: "Submit", exact: true });
    await submit.click();
    assert.deepEqual(host.responses, []);
    await b.getByLabel("Revision").fill("9007199254740993");
    await b.getByLabel("Format").selectOption({ label: "Full report" });
    await b.getByLabel("Ratio").fill("1.1");
    await submit.click();
    assert.match(
      await b.getByLabel("Ratio").evaluate((e) => e.validationMessage),
      /at most 1/,
    );
    assert.deepEqual(host.responses, []);
    await b.getByLabel("Ratio").fill("0.125");
    await b.getByLabel("Note").fill("🌿");
    await b
      .getByLabel("Tags")
      .selectOption([{ label: "first" }, { label: "second" }]);
    await a
      .getByRole("button", { name: "Cancel" })
      .evaluate((e) => (window.staleFormButton = e));
    assert(
      await b.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    );
    await submit.click();
    await a.waitFor({ state: "hidden" });
    await b.waitFor({ state: "hidden" });
    await main.evaluate(() => window.staleFormButton.click());
    assert.deepEqual(host.responses, [
      {
        threadId: owner,
        response: {
          action: "accept",
          content: {
            revision: "9007199254740993",
            format: "full",
            ratio: "0.125",
            enabled: false,
            tags: ["first", "second"],
            note: "🌿",
          },
          _meta: null,
        },
      },
    ]);
    const exact = "9007199254740993";
    // The gateway encodes wide schema integers as decimal text on the browser connection.
    for (const [id, type] of [[83, "integer"], [84, "number"]]) {
      host.request(owner, id, method, {
        ...params,
        requestedSchema: {
          type: "object", required: ["revision"],
          properties: { revision: { type, title: "Revision", default: exact, minimum: exact, maximum: exact } },
        },
      });
      const input = a.getByLabel("Revision");
      await input.waitFor();
      assert.equal(await input.inputValue(), exact);
      for (const [text, boundary] of [["9007199254740992", "least"], ["9007199254740994", "most"]]) {
        await input.fill(text);
        await a.getByRole("button", { name: "Submit", exact: true }).click();
        assert.equal(await input.evaluate((field) => field.validationMessage), `Enter a value of at ${boundary} ${exact}.`);
      }
      await input.fill(exact);
      await a.getByRole("button", { name: "Submit", exact: true }).click();
      await a.waitFor({ state: "hidden" });
      assert.deepEqual(host.responses.at(-1).response.content, { revision: exact });
    }
    for (const [i, button, action] of [
      [91, "Decline", "decline"],
      [92, "Cancel", "cancel"],
    ]) {
      host.request(owner, i, method, params);
      await a.waitFor();
      await a.getByRole("button", { name: button, exact: true }).click();
      await a.waitFor({ state: "hidden" });
      assert.deepEqual(host.responses.at(-1).response, {
        action,
        content: null,
        _meta: null,
      });
    }
    host.status(owner, "waitingOnUserInput");
    const serverName = "Sample tools";
    host.request(owner, 93, method, { ...params, environmentId: "preview" });
    host.request(owner, 94, method, { ...params, environmentId: "local" });
    host.request(owner, 95, method, {
      mode: "url",
      serverName,
      environmentId: "preview",
      message: "Review the report",
      url: "https://example.org/review",
      elicitationId: "review-report",
    });
    host.request(owner, 96, method, params);
    const picker = box.getByRole("combobox", { name: "Pending decisions" });
    await picker
      .getByRole("option", {
        name: "4. Questions from Sample tools",
        exact: true,
      })
      .waitFor({ state: "attached" });
    assert.deepEqual(await picker.locator("option").allTextContents(), [
      "Choose a pending decision",
      "1. Questions from Sample tools · preview",
      "2. Questions from Sample tools · local",
      "3. External action · Sample tools · preview",
      "4. Questions from Sample tools",
    ]);
    await picker.selectOption({
      label: "2. Questions from Sample tools · local",
    });
    await b.getByText("Environment: local", { exact: true }).waitFor();
    await b.getByRole("button", { name: "Decline" }).click();
    await a
      .filter({ hasText: "Environment: local" })
      .waitFor({ state: "detached" });
    assert.equal(
      await a.filter({ hasText: "Environment: preview" }).count(),
      1,
    );
    await picker.selectOption({
      label: "2. External action · Sample tools · preview",
    });
    const external = box.getByRole("region", {
      name: "External action · Sample tools",
    });
    await external.getByText("Environment: preview", { exact: true }).waitFor();
    await external.getByText("Your decision", { exact: true }).waitFor();
    await external.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.deepEqual(
      host.responses.slice(-2).map((r) => r.response.action),
      ["decline", "cancel"],
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await run(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
