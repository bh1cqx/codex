const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000085";
const source = "gpt-6.2-astra",
  target = "gpt-6.3-astra";
const offer = {
  source,
  target,
  name: "GPT-6.3 Astra",
  effort: "high",
  otherEffort: "low",
};
async function verify(browser, touch, scenario) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  const changes = [],
    preferences = [],
    rawWrites = [],
    grants = [];
  let model = source,
    peer,
    unlock;
  try {
    await fixture([id], ({ id: seq, method, params, peer: socket }) => {
      peer = socket;
      const ok = (result) => socket.send(JSON.stringify({ id: seq, result })),
        fail = (message) =>
          socket.send(
            JSON.stringify({ id: seq, error: { code: -32000, message } }),
          );
      if (method === "initialize") ok({ userAgent: "codex/0.178.0" });
      else if (method === "thread/resume")
        ok({
          thread: {
            id,
            cwd: "/project",
            modelProvider: "openai",
            model,
            reasoningEffort: "high",
            status: { type: "idle" },
            historyMode: "paginated",
            canAcceptDirectInput: true,
          },
          modelProvider: "openai",
          model,
          reasoningEffort: "high",
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "web/modelRestore/read") ok(null);
      else if (method === "web/modelTrial/read")
        ok(model === source ? offer : null);
      else if (method === "web/modelTrial/defaultPreview") {
        grants.push(params.prepare);
        if (scenario === "older-gateway")
          socket.send(
            JSON.stringify({
              id: seq,
              error: { code: -32601, message: "Unavailable" },
            }),
          );
        else if (
          scenario === "ineligible" ||
          (scenario === "expired" && params.prepare)
        )
          ok(null);
        else if (scenario === "switch" && params.prepare)
          unlock = () => ok({ offer, ticket: "choice" });
        else ok({ offer, ...(params.prepare && { ticket: "choice" }) });
      } else if (method === "thread/settings/update") {
        changes.push(params);
        if (scenario === "session-error") fail("The selected session is busy.");
        else {
          const apply = () => {
            model = params.model;
            ok({});
            socket.send(
              JSON.stringify({
                method: "thread/settings/updated",
                params: {
                  threadId: id,
                  threadSettings: {
                    model,
                    modelProvider: "openai",
                    effort: "high",
                  },
                },
              }),
            );
          };
          if (scenario === "ordered") unlock = apply;
          else apply();
        }
      } else if (method === "web/modelTrial/saveDefault") {
        preferences.push(params);
        if (scenario === "save-error") fail("The model preferences changed.");
        else ok({ status: scenario === "overridden" ? "okOverridden" : "ok" });
      } else if (
        ["config/batchWrite", "config/value/write", "turn/start"].includes(
          method,
        )
      ) {
        rawWrites.push(method);
        ok({});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "&view=session#token=test");
    const field = page.locator("#message"),
      trial = page.getByRole("button", {
        name: "Try in this thread",
        exact: true,
      }),
      save = page.getByRole("button", {
        name: "Use and set as default",
        exact: true,
      });
    await expect(field).toBeEditable();
    await expect(trial).toBeVisible();
    await expect.poll(() => grants.length, { timeout: 3500 }).toBe(1);
    if (["ineligible", "older-gateway"].includes(scenario)) {
      await expect(save).toBeHidden();
      await expect(trial).toBeEnabled();
      assert.deepEqual(changes, []);
      return;
    }
    await expect(save).toBeVisible();
    await field.fill("Keep this draft");
    assert(
      await save
        .locator("..")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    if (touch) {
      assert((await save.boundingBox()).height >= 44);
      assert((await trial.boundingBox()).height >= 44);
    }
    const hit = async (e) => {
      if (touch) await e.tap();
      else {
        await e.focus();
        await e.press("Enter");
      }
    };
    await hit(scenario === "try" ? trial : save);
    if (scenario === "switch") {
      await expect.poll(() => typeof unlock).toBe("function");
      peer.send(
        JSON.stringify({
          method: "thread/settings/updated",
          params: {
            threadId: id,
            threadSettings: {
              model: "different",
              modelProvider: "openai",
              effort: "low",
            },
          },
        }),
      );
      await expect(save).toBeHidden();
      unlock();
      assert.deepEqual(changes, []);
      assert.deepEqual(preferences, []);
      return;
    }
    if (scenario === "expired") {
      await expect(save).toBeHidden();
      assert.deepEqual(changes, []);
      assert.deepEqual(preferences, []);
      return;
    }
    await expect.poll(() => changes.length).toBe(1);
    assert.deepEqual(changes[0], {
      threadId: id,
      model: target,
      effort: "high",
    });
    if (scenario === "ordered") {
      assert.deepEqual(preferences, []);
      unlock();
    }
    if (scenario === "try" || scenario === "session-error") {
      await expect.poll(() => model).toBe(scenario === "try" ? target : source);
      assert.deepEqual(preferences, []);
    } else {
      await expect.poll(() => preferences.length).toBe(1);
      assert.deepEqual(preferences[0], { threadId: id, ticket: "choice" });
      assert.equal(model, target);
      const feedback = page.locator("#row-feedback");
      if (scenario === "save-error")
        await expect(feedback).toContainText(/session.*sav.*failed/i);
      if (scenario === "overridden")
        await expect(feedback).toContainText(/higher-priority/i);
      if (["save", "ordered"].includes(scenario))
        await expect(feedback).toContainText(/saved.*default/i);
    }
    assert.deepEqual(rawWrites, []);
    await expect(field).toHaveValue("Keep this draft");
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true])
      for (const scenario of [
        "save",
        "ordered",
        "try",
        "save-error",
        "overridden",
        "session-error",
        "expired",
        "switch",
        "ineligible",
        "older-gateway",
      ])
        await verify(browser, touch, scenario);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
