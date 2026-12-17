const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000037";
const source = "gpt-6.2-astra";
const target = "gpt-6.3-astra";
const offer = { source, target, name: "GPT-6.3 Astra", effort: "high", otherEffort: "low" };

async function check(browser, touch, scenario) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: 810 }, isMobile: touch, hasTouch: touch,
  });
  const writes = [], invitations = [], configWrites = [];
  const savedModel = scenario === "preset" ? undefined : source;
  let hold, release, peer;
  try {
    await fixture([id], ({ peer: socket, method, id: request, params }) => {
      peer = socket;
      const reply = result => socket.send(JSON.stringify({ id: request, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.178.0" });
      else if (method === "thread/resume") reply({
        thread: { id, cwd: "/project", modelProvider: "sample", model: savedModel,
          reasoningEffort: "high", canAcceptDirectInput: true, historyMode: "paginated", status: { type: "idle" } },
        modelProvider: "sample", model: savedModel, reasoningEffort: "high", serviceTier: "default",
        collaborationMode: savedModel && { mode: "plan", settings: { model: savedModel, reasoning_effort: "high" } },
        initialTurnsPage: { data: [], nextCursor: null },
      });
      else if (method === "model/list") {
        assert.equal(params.modelProvider, "sample");
        reply({ data: [{ model: source }, { model: target, availabilityNux: { message: "Available" } }], nextCursor: null });
      } else if (method === "web/modelTrial/read") {
        invitations.push(params);
        if (hold) release = reply;
        else reply(offer);
      } else if (method === "collaborationMode/list") {
        reply({ data: [{ mode: "plan", model: "plan-model", reasoning_effort: "medium" }] });
      } else if (method === "thread/settings/update") {
        writes.push(params);
        reply({});
      } else if (method.startsWith("config/") && method !== "config/read") {
        configWrites.push(method);
        reply({});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "&view=session#token=test");
    const button = page.getByRole("button", { name: "Try in this thread", exact: true });
    const composer = page.locator("#message");
    if (scenario === "preset") {
      await expect(composer).toBeEditable();
      await composer.fill("/plan");
      if (touch) await page.locator("#send").tap(); else await composer.press("Enter");
      await expect.poll(() => writes.length).toBe(1);
      assert.deepEqual(writes[0].collaborationMode, {
        mode: "plan", settings: { model: "plan-model", reasoning_effort: "medium", developer_instructions: null },
      });
      assert.deepEqual(invitations, []);
      return;
    }
    await expect(button).toBeVisible();
    const invitation = page.getByRole("group", { name: offer.name, exact: true });
    const fits = await invitation.evaluate(group => group.scrollWidth <= group.clientWidth + 1);
    assert(fits);
    if (touch) {
      for (const control of await invitation.getByRole("button").all()) {
        assert((await control.boundingBox()).height >= 44);
      }
    }
    assert.equal(invitations.length, 1);
    assert.equal(invitations[0].threadId, id);
    assert.equal(invitations[0].view.resumed, true);
    assert.equal(invitations[0].view.mode, "plan");
    await composer.fill("Review the current notes");
    assert.deepEqual(writes, []);
    const activate = async node => {
      if (touch) await node.tap();
      else { await node.focus(); await node.press("Enter"); }
    };
    if (scenario === "dismiss") {
      await activate(page.getByRole("button", { name: "Dismiss model invitation" }));
      await expect(button).toBeHidden();
      assert.equal(invitations.length, 1);
    } else {
      hold = true;
      await activate(button);
      await expect.poll(() => Boolean(release)).toBe(true);
      assert.deepEqual(writes, []);
      if (scenario === "changed") {
        peer.send(JSON.stringify({ method: "thread/settings/updated", params: { threadId: id,
          threadSettings: { model: "another-model", modelProvider: "sample", effort: "low" } } }));
        await expect(button).toBeHidden();
      }
      if (scenario === "running") {
        peer.send(JSON.stringify({ method: "turn/started", params: { threadId: id,
          turn: { id: "next", items: [], status: "inProgress" } } }));
        await expect(button).toBeHidden();
      }
      release(scenario === "retired" ? null : offer);
      await expect(button).toBeHidden();
      if (scenario === "accept") {
        await expect.poll(() => writes.length).toBe(1);
        assert.deepEqual(writes[0], { threadId: id, model: target, effort: "high" });
      }
    }
    if (scenario !== "accept") assert.deepEqual(writes, []);
    assert.deepEqual(configWrites, []);
    await expect(composer).toHaveValue("Review the current notes");
    if (!touch && ["accept", "dismiss"].includes(scenario)) await expect(composer).toBeFocused();
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false, true]) {
      for (const scenario of ["accept", "retired", "changed", "running", "dismiss", "preset"]) await check(browser, touch, scenario);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
