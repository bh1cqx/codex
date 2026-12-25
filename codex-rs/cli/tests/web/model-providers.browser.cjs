const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000023";
function model(name, effort, isDefault) {
  return {
    id: name,
    model: name,
    displayName: name,
    defaultReasoningEffort: effort,
    supportedReasoningEfforts: [{ reasoningEffort: effort }],
    isDefault,
  };
}
async function check(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 820 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(4000);
    let peer,
      provider = "first",
      firstEffort = "low";
    const reads = [],
      writes = [];
    const settings = (effort = "low") => ({
      model: "shared",
      modelProvider: provider,
      effort,
    });
    await fixture([id], ({ peer: server, id: seq, method, params }) => {
      peer = server;
      const reply = (r) => server.send(JSON.stringify({ id: seq, result: r }));
      if (method === "initialize")
        reply({ userAgent: "workbench/0.174.0 (sample)" });
      else if (method === "thread/resume")
        reply({
          thread: {
            id,
            name: "Shared model session",
            cwd: "/project",
            modelProvider: "old",
            historyMode: "paginated",
            status: { type: "idle" },
            canAcceptDirectInput: true,
          },
          ...settings(),
          reasoningEffort: "low",
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "model/list") {
        const name = params.modelProvider;
        reads.push(name);
        if (!["first", "second", "unmarked"].includes(name))
          server.send(
            JSON.stringify({
              id: seq,
              error: { code: -32602, message: "Provider not configured" },
            }),
          );
        else {
          const effort = name === "first" ? firstEffort : "high";
          reply({
            data: [
              model("shared", effort, name === "first"),
              model(`${name}-only`, effort, name === "second"),
              { ...model("hidden", effort, name === "unmarked"), hidden: true },
            ],
            nextCursor: null,
          });
        }
      } else if (method === "thread/settings/update") {
        writes.push(params);
        reply({});
      } else return false;
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${id}&view=session#token=test`);
    await p.locator("#message").waitFor();
    const dlg = p.getByRole("dialog", { name: "Model and reasoning" }),
      models = dlg.getByRole("combobox", { name: "Model", exact: true }),
      effort = dlg.getByRole("combobox", { name: "Reasoning effort", exact: true });
    const open = async () => {
      if (mobile) {
        await p.locator("#message").fill("/model");
        await p.locator("#message").press("Enter");
      } else
        await p
          .getByRole("button", { name: "Choose model and reasoning effort" })
          .click();
    };
    await open();
    await dlg.waitFor();
    assert.deepEqual(await models.locator("option").allTextContents(), [
      "shared (provider default)",
      "first-only",
    ]);
    assert.equal(await models.inputValue(), "shared");
    assert.deepEqual(writes, []);
    assert.deepEqual(await effort.locator("option").allTextContents(), ["low"]);
    firstEffort = "medium";
    peer.send(JSON.stringify({ method: "model/list/changed", params: { modelProvider: "first" } }));
    await dlg.waitFor({ state: "hidden" });
    await open();
    await dlg.waitFor();
    assert.deepEqual(await effort.locator("option").allTextContents(), ["medium"]);
    assert.deepEqual(writes, []);
    provider = "second";
    peer.send(
      JSON.stringify({
        method: "thread/settings/updated",
        params: { threadId: id, threadSettings: settings(null) },
      }),
    );
    await dlg.waitFor({ state: "hidden" });
    await open();
    await dlg.waitFor();
    assert.deepEqual(await models.locator("option").allTextContents(), [
      "shared",
      "second-only (provider default)",
    ]);
    assert.equal(await models.inputValue(), "shared");
    assert.deepEqual(writes, []);
    assert.deepEqual(await effort.locator("option").allTextContents(), [
      "high",
    ]);
    await models.selectOption("second-only");
    await dlg.getByRole("button", { name: "Use model" }).click();
    await dlg.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [
      { threadId: id, model: "second-only", effort: "high" },
    ]);
    provider = "unmarked";
    peer.send(
      JSON.stringify({
        method: "thread/settings/updated",
        params: { threadId: id, threadSettings: settings("low") },
      }),
    );
    await p
      .locator("#session-model")
      .filter({ hasText: "shared" })
      .waitFor({ state: "attached" });
    await open();
    await dlg.waitFor();
    assert.deepEqual(await models.locator("option").allTextContents(), [
      "shared",
      "unmarked-only",
    ]);
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await dlg.waitFor({ state: "hidden" });
    provider = "unconfigured";
    peer.send(
      JSON.stringify({
        method: "thread/settings/updated",
        params: { threadId: id, threadSettings: settings("low") },
      }),
    );
    await p
      .locator("#session-model")
      .filter({ hasText: "shared" })
      .waitFor({ state: "attached" });
    await open();
    await p
      .locator("#notice")
      .getByText(/Provider not configured/)
      .waitFor();
    assert(!(await dlg.isVisible()));
    assert.equal(writes.length, 1);
    assert.deepEqual(reads, ["first", "first", "second", "unmarked", "unconfigured"]);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mob of [false, true]) await check(b, mob);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
