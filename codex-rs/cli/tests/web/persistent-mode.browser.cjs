const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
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
      errors = [];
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
      else if (method === "model/list")
        reply({ data: catalogs[params.modelProvider], nextCursor: null });
      else if (method === "thread/settings/update") {
        writes.push(params);
        assert.deepEqual(Object.keys(params).sort(), [
          "effort",
          "model",
          "threadId",
        ]);
        assert.equal(params.threadId, id);
        settings.model = params.model;
        settings.effort = params.effort;
        notify();
        reply({});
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
