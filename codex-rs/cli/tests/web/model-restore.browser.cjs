const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000081";
const source = "gpt-6.2-astra";
const target = "gpt-6.3-astra";
const offer = {
  source,
  target,
  name: "GPT-6.3 Astra",
  effort: "high",
  otherEffort: "low",
};

async function check(browser, touch, scenario) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  const writes = [],
    reads = [],
    invitations = [],
    other = [];
  let finish, peer;
  let model = source;
  let provider = scenario === "saved-draft" ? "sample" : "openai";
  const settings = () => ({
    model,
    modelProvider: provider,
    reasoningEffort: "high",
    serviceTier: "default",
  });
  try {
    await fixture([id], ({ id: seq, method, params, peer: socket }) => {
      peer = socket;
      const reply = (result) =>
        socket.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.178.0" });
      else if (method === "thread/resume")
        reply({
          thread: {
            id,
            cwd: "/notes",
            ...settings(),
            canAcceptDirectInput: true,
            historyMode: "paginated",
            status: { type: "idle" },
          },
          ...settings(),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "web/modelRestore/read") {
        reads.push(params);
        finish = () => {
          if (scenario === "older-gateway")
            socket.send(
              JSON.stringify({
                id: seq,
                error: { code: -32601, message: "Method unavailable" },
              }),
            );
          else
            reply(
              scenario === "retained"
                ? { action: "keep" }
                : scenario === "ineligible"
                  ? null
                  : { action: "upgrade", offer },
            );
        };
        if (
          ![
            "draft",
            "running",
            "settings",
            "dialog",
            "menu",
            "closed-menu",
          ].includes(scenario)
        )
          finish();
      } else if (method === "web/modelTrial/read") {
        invitations.push(params);
        reply(model === source ? offer : null);
      } else if (method === "thread/settings/update") {
        writes.push(params);
        model = params.model;
        reply({});
        socket.send(
          JSON.stringify({
            method: "thread/settings/updated",
            params: {
              threadId: id,
              threadSettings: { ...settings(), effort: "high" },
            },
          }),
        );
      } else if (
        [
          "config/batchWrite",
          "config/value/write",
          "turn/start",
          "turn/steer",
          "thread/queue/add",
        ].includes(method)
      ) {
        other.push(method);
        reply({});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "&view=session#token=test");
    const field = page.locator("#message"),
      trial = page.getByRole("button", {
        name: "Try in this thread",
        exact: true,
      });
    await expect(field).toBeEditable();
    if (scenario === "saved-draft") {
      await expect(trial).toBeVisible();
      await field.fill("Resume with this draft");
      provider = "openai";
      await page.reload();
      await expect(field).toHaveValue("Resume with this draft");
      await expect(trial).toBeVisible();
      assert.deepEqual(writes, []);
      assert.deepEqual(reads, []);
      return;
    }
    await expect.poll(() => reads.length, { timeout: 3500 }).toBe(1);
    assert.equal(reads[0].threadId, id);
    assert.equal(reads[0].view.resumed, true);
    if (scenario === "draft") await field.fill("Keep these notes");
    if (scenario === "running")
      peer.send(
        JSON.stringify({
          method: "turn/started",
          params: {
            threadId: id,
            turn: { id: "busy", items: [], status: "inProgress" },
          },
        }),
      );
    if (scenario === "settings")
      peer.send(
        JSON.stringify({
          method: "thread/settings/updated",
          params: {
            threadId: id,
            threadSettings: {
              model: "another-model",
              modelProvider: "openai",
              effort: "low",
            },
          },
        }),
      );
    if (scenario === "dialog") {
      const status = page.locator("#session-runtime");
      if (!(await status.isVisible()))
        await page
          .getByRole("button", { name: "Session details", exact: true })
          .click();
      await status.click();
      await expect(
        page.getByRole("dialog", { name: "Session status" }),
      ).toBeVisible();
    }
    if (["menu", "closed-menu"].includes(scenario)) {
      const menu = page.locator("#thread-actions-menu");
      await page.locator("#thread-actions").click();
      await expect(menu).toBeVisible();
      if (scenario === "closed-menu") {
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      }
      finish();
      await expect
        .poll(() => invitations.length + writes.length)
        .toBeGreaterThan(0);
      assert.deepEqual(writes, []);
      assert.deepEqual(other, []);
      assert.equal(reads.length, 1);
      return;
    }
    if (["draft", "running", "settings", "dialog"].includes(scenario)) finish();
    if (scenario === "upgrade") {
      await expect.poll(() => writes.length).toBe(1);
      assert.deepEqual(writes[0], {
        threadId: id,
        model: target,
        effort: "high",
      });
      await expect(page.locator("#session-model")).toHaveText(target);
      await expect(
        page.getByText(
          "Upgraded this thread to GPT-6.3 Astra. Use /model to change it.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(trial).toBeHidden();
    } else if (["older-gateway", "ineligible", "draft"].includes(scenario)) {
      await expect(trial).toBeVisible();
      assert.equal(writes.length, 0);
      if (scenario === "draft")
        await expect(field).toHaveValue("Keep these notes");
    } else {
      await expect(trial).toBeHidden();
      await page.waitForFunction(() => document.readyState === "complete");
      assert.equal(writes.length, 0);
      if (scenario === "retained") assert.equal(invitations.length, 0);
    }
    assert.deepEqual(other, []);
    assert.equal(reads.length, 1);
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
        "upgrade",
        "retained",
        "ineligible",
        "older-gateway",
        "draft",
        "running",
        "settings",
        "dialog",
        "saved-draft",
        "menu",
        "closed-menu",
      ])
        await check(browser, touch, scenario);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
