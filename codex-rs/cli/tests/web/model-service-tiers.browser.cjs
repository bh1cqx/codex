const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000091";
const tier = (id, name) => ({ id, name, description: name + " routing" });
const fast = tier("priority", "Fast"),
  ultra = tier("ultrafast", "Ultra Fast"),
  flex = tier("flex", "Flex");
const model = (name, tiers, preferred, descriptions = {}) => ({
  id: name,
  model: name,
  displayName: name,
  supportedReasoningEfforts: ["low", "high"].map((reasoningEffort) => ({
    reasoningEffort,
    description: descriptions[reasoningEffort],
  })),
  defaultReasoningEffort: "low",
  serviceTiers: tiers,
  defaultServiceTier: preferred,
});
const catalog = [
  model("first", [fast, ultra, flex], "priority", {
    low: "Give a quick response.",
    high: "Spend more time checking details.",
  }),
  model("second", [flex], "flex", {
    low: "Start with a short review.",
    high: " ",
  }),
  model("plain", [], null),
];

async function check(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 820 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    let gates = { fast: false, ultrafast: true }, releaseCatalog, tierReads = 0, catalogReads = 0,
      peer;
    const writes = [];
    const settings = {
      model: "first",
      modelProvider: "sample",
      effort: "low",
      serviceTier: "fast",
    };
    const notify = () =>
      peer.send(
        JSON.stringify({
          method: "thread/settings/updated",
          params: {
            threadId: id,
            threadSettings: { ...settings, cwd: "/project" },
          },
        }),
      );
    await fixture([id], ({ peer: socket, id: seq, method, params }) => {
      peer = socket;
      const reply = (result) =>
        socket.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize")
        reply({ webModelSummary: true, userAgent: "workbench/0.177.3 (sample)" });
      else if (method === "thread/resume")
        reply({
          thread: {
            id,
            cwd: "/project",
            historyMode: "paginated",
            status: { type: "idle" },
            canAcceptDirectInput: true,
          },
          ...settings,
          reasoningEffort: settings.effort,
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "model/list") {
        catalogReads++;
        // The first picker visit holds the catalog until the independent tier read starts.
        releaseCatalog = () => reply({ data: catalog, nextCursor: null });
      } else if (method === "web/serviceTiers/read") {
        tierReads++;
        releaseCatalog?.();
        releaseCatalog = null;
        assert.deepEqual(params, { threadId: id });
        if (gates) reply(gates);
        else
          socket.send(
            JSON.stringify({
              id: seq,
              error: { code: -32000, message: "Unavailable" },
            }),
          );
      } else if (method === "thread/settings/update") {
        writes.push(params);
        settings.model = params.model;
        settings.effort = params.effort;
        if (Object.hasOwn(params, "serviceTier"))
          settings.serviceTier = params.serviceTier ?? "default";
        notify();
        reply({});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "&view=session#token=test");
    const composer = page.locator("#message");
    await composer.waitFor();
    const dialog = page.getByRole("dialog", { name: "Model and reasoning" });
    const models = dialog.getByRole("combobox", { name: "Model", exact: true });
    const effort = dialog.getByRole("combobox", { name: "Reasoning effort" });
    const tiers = dialog.getByRole("combobox", { name: "Service tier" });
    const open = async () => {
      if (touch) {
        await composer.fill("/model");
        await expect.poll(() => catalogReads).toBe(1);
        await composer.press("Enter");
      } else
        await page
          .getByRole("button", { name: "Choose model and reasoning effort" })
          .click();
      await dialog.waitFor();
    };
    const save = async () => {
      await dialog.getByRole("button", { name: "Use model" }).click();
      await dialog.waitFor({ state: "hidden" });
    };
    assert.equal(tierReads, 0);
    assert.equal(catalogReads, 0);
    if (!touch) {
      const trigger = page.getByRole("button", { name: "Choose model and reasoning effort" });
      await trigger.focus();
      await trigger.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(trigger).toBeFocused();
      await expect.poll(() => catalogReads).toBe(1);
      assert.equal(tierReads, 0);
    }
    await open();
    assert.equal(tierReads, 1);
    await expect(effort).toHaveAccessibleDescription("Give a quick response.");
    await dialog.getByText("Give a quick response.", { exact: true }).waitFor();
    assert.deepEqual(await tiers.locator("option").allTextContents(), [
      "Standard",
      "Ultra Fast",
      "Flex",
      "Fast (unavailable)",
    ]);
    assert.equal(await tiers.inputValue(), "priority");
    assert(await tiers.locator('option[value="priority"]').isDisabled());
    await effort.selectOption("high");
    await expect(effort).toHaveAccessibleDescription(
      "Spend more time checking details.",
    );
    await models.selectOption("second");
    await expect(effort).toHaveAccessibleDescription(
      "Start with a short review.",
    );
    await effort.selectOption("high");
    await expect(effort).toHaveAccessibleDescription("");
    await expect(dialog.getByText("Start with a short review.")).toBeHidden();
    assert.deepEqual(writes, []);
    await models.selectOption("first");
    await effort.selectOption("high");
    await save();
    assert.deepEqual(writes.at(-1), {
      threadId: id,
      model: "first",
      effort: "high",
    });

    await open();
    await tiers.selectOption("ultrafast");
    await dialog.getByText("Ultra Fast routing", { exact: true }).waitFor();
    gates = { fast: true, ultrafast: false };
    await dialog.getByRole("button", { name: "Use model" }).click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /no longer available/ })
      .waitFor();
    assert.equal(writes.length, 1);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await open();
    assert.deepEqual(await tiers.locator("option").allTextContents(), [
      "Standard",
      "Fast (model default)",
      "Flex",
    ]);
    assert.equal(await tiers.inputValue(), "priority");
    await tiers.selectOption("flex");
    await save();
    assert.equal(writes.at(-1).serviceTier, "flex");
    await open();
    assert.equal(await tiers.inputValue(), "flex");
    await models.selectOption("plain");
    await expect(effort).toHaveAccessibleDescription("");
    assert.equal(await tiers.inputValue(), "default");
    await save();
    assert.deepEqual(writes.at(-1), {
      threadId: id,
      model: "plain",
      effort: "low",
      serviceTier: null,
    });

    settings.serviceTier = null;
    notify();
    await composer.fill("/model second");
    if (touch) await page.locator("#send").tap();
    else await composer.press("Enter");
    await page.waitForFunction(
      () => document.getElementById("session-model").textContent === "second",
    );
    assert.deepEqual(writes.at(-1), {
      threadId: id,
      model: "second",
      effort: "low",
      serviceTier: "flex",
    });
    await open();
    settings.serviceTier = "default";
    notify();
    await dialog.waitFor({ state: "hidden" });
    await open();
    settings.effort = "high";
    notify();
    await dialog.waitFor({ state: "hidden" });
    gates = null;
    await open();
    await dialog
      .getByText("Could not verify service tiers for this session.")
      .waitFor();
    assert(!(await tiers.isVisible()));
    await effort.selectOption("low");
    await save();
    assert.deepEqual(writes.at(-1), { threadId: id, model: "second", effort: "low" });
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
