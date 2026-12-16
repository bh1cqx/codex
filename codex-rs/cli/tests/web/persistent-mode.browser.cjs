const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000090";
function model(name, levels, hidden = false) {
  return {
    id: name,
    model: name,
    displayName: name,
    hidden,
    supportedReasoningEfforts: levels.map((reasoningEffort) => ({
      reasoningEffort,
    })),
    defaultReasoningEffort: levels[0],
  };
}

async function check(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const calls = [],
      writes = [],
      prompts = [],
      goalChanges = [],
      errors = [];
    let delayedCatalog,
      delayedSetting,
      holdSetting = false;
    let peer;
    const settings = {
      model: "first",
      modelProvider: "one",
      effort: "high",
      serviceTier: "flex",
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
    const catalogs = {
      one: [
        model("plain", ["low"]),
        model("first", ["low", "high", "persistent"]),
        model("second", ["medium", "persistent"]),
        model("hidden", ["high", "persistent"], true),
        model("gpt-reserve", ["high", "persistent"]),
      ],
      two: [model("first", ["medium", "high", "persistent"])],
      three: [model("plain", ["low"])],
    };
    page.on("pageerror", (error) => errors.push(error.message));
    await fixture([id], ({ peer: socket, id: seq, method, params }) => {
      peer = socket;
      calls.push(method);
      const reply = (result) =>
        socket.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize")
        reply({ userAgent: "workbench/0.178.0 (sample)" });
      else if (method === "thread/resume")
        reply({
          thread: {
            id,
            cwd: "/project",
            canAcceptDirectInput: true,
            historyMode: "paginated",
            status: { type: "idle" },
          },
          ...settings,
          reasoningEffort: settings.effort,
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "model/list") {
        const answer = () =>
          reply({
            data: catalogs[params.modelProvider] || catalogs.one,
            nextCursor: null,
          });
        if (params.modelProvider.startsWith("late")) delayedCatalog = answer;
        else answer();
      } else if (method === "thread/goal/get") {
        reply({ goal: null, canManage: true });
      } else if (method === "web/goal/change") {
        goalChanges.push(params);
        reply({});
      } else if (method === "turn/start") {
        prompts.push(params);
        reply({
          turn: {
            id: "test-turn",
            items: [],
            status: "inProgress",
            error: null,
          },
        });
      } else if (method === "thread/settings/update") {
        writes.push(params);
        assert.deepEqual(Object.keys(params).sort(), [
          "effort",
          "model",
          "threadId",
        ]);
        assert.equal(params.threadId, id);
        const apply = () => {
          settings.model = params.model;
          settings.effort = params.effort;
          notify();
          reply({});
        };
        if (holdSetting) delayedSetting = apply;
        else apply();
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "&view=session#token=test");
    const box = page.locator("#message");
    const trigger = page.locator("#model-trigger");
    const waitSettings = (name, effort) =>
      trigger
        .filter({ hasText: name + " · " + effort })
        .waitFor({ state: "attached" });
    const send = async (cmd) => {
      await box.fill(cmd);
      await page.locator("#send").click();
    };
    await waitSettings("first", "high");
    await box.fill("/pers");
    await page.getByRole("option", { name: /\/persistent/ }).click();
    await waitSettings("first", "persistent");
    await send("/persistent");
    await waitSettings("first", "high");
    assert.deepEqual(
      writes.map((p) => p.effort),
      ["persistent", "high"],
    );

    settings.model = "plain";
    settings.effort = "low";
    notify();
    await waitSettings("plain", "low");
    const dialog = page.getByRole("dialog", {
      name: "Choose a model for Persistent mode",
    });
    await send("/persistent");
    const models = dialog.getByRole("combobox", { name: "Model", exact: true });
    await dialog.waitFor();
    assert.deepEqual(await models.locator("option").allTextContents(), [
      "first",
      "second",
    ]);
    assert.equal(await dialog.getByRole("combobox").count(), 1);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.equal(writes.length, 2);
    await send("/persistent");
    await models.selectOption("second");
    await dialog.getByRole("button", { name: "Use Persistent mode" }).click();
    await waitSettings("second", "persistent");
    await send("/persistent");
    await waitSettings("second", "medium");

    settings.model = "plain";
    settings.effort = "low";
    notify();
    await waitSettings("plain", "low");
    await send("/persistent");
    await dialog.waitFor();
    settings.collaborationMode = {
      mode: "plan",
      settings: { model: "plain", reasoning_effort: "low" },
    };
    notify();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(writes.length, 4);

    delete settings.collaborationMode;
    settings.model = "first";
    settings.effort = "high";
    notify();
    await waitSettings("first", "high");
    await send("/persistent");
    await waitSettings("first", "persistent");
    settings.modelProvider = "two";
    settings.model = "provider-check";
    notify();
    await waitSettings("provider-check", "persistent");
    settings.model = "first";
    notify();
    await waitSettings("first", "persistent");
    await send("/persistent");
    await waitSettings("first", "medium");
    assert.equal(writes.length, 6);

    settings.modelProvider = "three";
    settings.model = "plain";
    settings.effort = "low";
    notify();
    await waitSettings("plain", "low");
    await box.fill("/persistent");
    await page
      .locator("#picker-empty")
      .getByText("No matching commands")
      .waitFor();
    assert.equal(
      await page.getByRole("option", { name: /\/persistent/ }).count(),
      0,
    );
    await send("/persistent");
    await page
      .locator("#notice")
      .getByText(/no models with Persistent reasoning/)
      .waitFor();
    assert.equal(writes.length, 6);
    assert(
      !calls.some((method) =>
        [
          "turn/start",
          "turn/steer",
          "config/value/write",
          "thread/goal/set",
        ].includes(method),
      ),
    );
    const createGoal = page.getByRole("dialog", { name: "Create goal" });
    await send("/goal");
    await expect(createGoal).toBeVisible();
    await createGoal.getByRole("button", { name: "Cancel" }).click();
    assert.equal(writes.length, 6);

    settings.modelProvider = "one";
    settings.model = "first";
    settings.effort = "high";
    notify();
    await waitSettings("first", "high");
    await box.fill("/go");
    const enable = page.getByRole("option", {
      name: /^\/goal.*Enable Persistent/,
    });
    await enable.click();
    await waitSettings("first", "persistent");
    await send("/GOAL");
    await expect(box).toHaveValue("");
    await expect(createGoal).toBeHidden();
    assert.equal(writes.length, 7);
    await send("/persistent");
    await waitSettings("first", "high");

    settings.model = "plain";
    settings.effort = "low";
    notify();
    await waitSettings("plain", "low");
    await send("/goal");
    await expect(dialog).toBeVisible();
    await expect(models.locator("option")).toHaveCount(2);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.equal(writes.length, 8);
    await send("/goal");
    await models.selectOption("second");
    await dialog.getByRole("button", { name: "Use Persistent mode" }).click();
    await waitSettings("second", "persistent");
    await send("/goal");
    await expect(box).toHaveValue("");
    assert.equal(writes.length, 9);
    await page
      .getByRole("button", { name: "Session actions", exact: true })
      .click();
    await page.locator('#thread-actions-menu [data-action="goal"]').click();
    await expect(createGoal.getByLabel("Objective")).toBeEditable();
    await createGoal.getByRole("button", { name: "Cancel" }).click();

    settings.model = "first";
    settings.effort = "high";
    notify();
    await waitSettings("first", "high");
    holdSetting = true;
    await box.fill("/go Prepare notes");
    await box.evaluate((n) => {
      n.setSelectionRange(3, 3);
      n.dispatchEvent(new Event("select"));
    });
    await enable.click();
    await expect.poll(() => typeof delayedSetting).toBe("function");
    await expect(box).toHaveValue(" Prepare notes");
    await expect(page.locator("#send")).toBeDisabled();
    holdSetting = false;
    delayedSetting();
    await waitSettings("first", "persistent");
    await expect(page.locator("#send")).toBeEnabled();
    assert.deepEqual(prompts, []);
    assert.deepEqual(goalChanges, []);

    settings.modelProvider = "late-menu";
    settings.effort = "high";
    notify();
    await waitSettings("first", "high");
    await box.fill("/go Keep this draft");
    await box.evaluate((node) => {
      node.setSelectionRange(3, 3);
      node.dispatchEvent(new Event("select"));
    });
    await page
      .getByRole("option", { name: /^\/goal.*Create or manage/ })
      .click();
    await expect.poll(() => typeof delayedCatalog).toBe("function");
    assert.deepEqual(prompts, []);
    delayedCatalog();
    await waitSettings("first", "persistent");
    await expect(box).toHaveValue(" Keep this draft");
    assert.deepEqual(prompts, []);
    assert.deepEqual(goalChanges, []);
    delayedCatalog = undefined;

    settings.modelProvider = "late";
    settings.effort = "high";
    notify();
    await waitSettings("first", "high");
    await send("/goal review the comment");
    await expect.poll(() => typeof delayedCatalog).toBe("function");
    await box.fill("A later draft");
    delayedCatalog();
    await expect(page.locator("#send")).toBeEnabled();
    await expect(box).toHaveValue("A later draft");
    assert.deepEqual(prompts, []);
    assert.deepEqual(goalChanges, []);

    const task = "/goal review the comment";
    await send(task);
    await expect.poll(() => prompts.length).toBe(1);
    assert.equal(prompts[0].threadId, id);
    assert.deepEqual(
      prompts[0].input
        .filter((item) => item.type === "text")
        .map((item) => item.text),
      [task],
    );
    assert.deepEqual(goalChanges, []);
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
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
