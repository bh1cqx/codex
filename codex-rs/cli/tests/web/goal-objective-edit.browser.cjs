const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1200, height: phone ? 620 : 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const threadId = "00000000-0000-4000-8000-000000000071";
  const reference =
    "Read the Codex goal objective file at /example/attachments/goal-objective.md before continuing.";
  const prefix = "\n  " + "🧭".repeat(4100) + "\n";
  const text = prefix + "مراجعة الملاحظات\n  \n";
  const revision = "fixture-revision";
  let goal = {
    threadId,
    objective: reference,
    status: "complete",
    createdAt: 12,
    tokensUsed: 7,
    tokenBudget: 18,
  };
  let peer,
    readOnly = false,
    deliver;
  const queue = [],
    calls = [],
    turns = [];
  const update = (patch) => {
    goal = { ...goal, ...patch };
    peer.send(
      JSON.stringify({
        method: "thread/goal/updated",
        params: { threadId, goal },
      }),
    );
  };
  async function request(action) {
    const q =
      queue.shift() ??
      (await new Promise((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(Error(`Expected ${action}`)),
          5000,
        );
        deliver = (value) => {
          clearTimeout(timeout);
          deliver = null;
          resolve(value);
        };
      }));
    assert.equal(q.params.action, action);
    return q;
  }
  try {
    await fixture([threadId], ({ method, params, id, peer: socket }) => {
      peer = socket;
      const respond = (result) => socket.send(JSON.stringify({ id, result }));
      const reject = (message) =>
        socket.send(JSON.stringify({ id, error: { code: -32000, message } }));
      if (method === "thread/goal/get") respond({ goal, canManage: !readOnly });
      else if (method === "web/goal/change") {
        calls.push(params);
        const q = { params, respond, reject };
        if (deliver) deliver(q);
        else queue.push(q);
      } else if (method === "web/preferences/get")
        respond({
          palette: "github",
          colorScheme: "light",
          mobileFontSizes: { other: 24 },
        });
      else {
        if (["turn/start", "turn/steer"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=fixture`);
    const panel = page.locator("#session-goal");
    const edit = panel.getByRole("button", {
      name: "Edit objective…",
      exact: true,
    });
    const dialog = page.getByRole("dialog", {
      name: "Edit goal objective",
      exact: true,
    });
    const field = dialog.getByRole("textbox", {
      name: "Objective",
      exact: true,
    });
    const save = dialog.getByRole("button", {
      name: "Save objective",
      exact: true,
    });
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    const hit = (node) => (phone ? node.tap() : node.press("Enter"));
    const expected = () => ({
      objective: goal.objective,
      status: goal.status,
      createdAt: goal.createdAt,
    });
    await panel
      .locator("#goal-status")
      .getByText("Complete", { exact: true })
      .waitFor();
    await hit(panel.locator("summary"));
    await edit.waitFor();
    assert.deepEqual(calls, []);
    await hit(edit);
    const canceled = await request("readObjective");
    assert.deepEqual(canceled.params, {
      threadId,
      action: "readObjective",
      expected: expected(),
    });
    assert(await save.isDisabled());
    assert.equal(await field.inputValue(), "");
    await hit(cancel);
    canceled.respond({
      objective: "A response from a closed editor.",
      revision,
    });
    await dialog.waitFor({ state: "hidden" });
    assert(await edit.evaluate((n) => n === document.activeElement));

    const editor = page.locator("#message");
    await editor.fill("/goal ed");
    await page
      .locator("#composer-options [role=option]")
      .getByText("edit", { exact: true })
      .waitFor();
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal edit");
    assert.equal(calls.length, 1);
    await editor.press(phone ? "Control+Enter" : "Enter");
    (await request("readObjective")).reject("The objective could not be read.");
    await dialog
      .getByRole("alert")
      .getByText(/could not be read/)
      .waitFor();
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await hit(retry);
    (await request("readObjective")).respond({ objective: text, revision });
    await page.waitForFunction(
      () => !document.getElementById("goal-input").readOnly,
    );
    assert.equal(await field.inputValue(), text);
    assert(await save.isDisabled());
    await field.fill("  \n ");
    assert(await save.isDisabled());
    await field.fill(text + "\n");
    assert(await save.isEnabled());
    await field.fill(text);
    assert(await save.isDisabled());
    await field.evaluate(
      (node, offset) => node.setSelectionRange(offset, offset),
      prefix.length,
    );
    const insertion = "Revised: ";
    await page.keyboard.insertText(insertion);
    const next = prefix + insertion + text.slice(prefix.length);
    assert.equal(await field.inputValue(), next);
    update({ tokensUsed: 11, tokenBudget: 24 });
    await panel
      .locator("#goal-usage")
      .getByText(/11 of 24/)
      .waitFor({ state: "attached" });
    await hit(save);
    const changed = await request("editObjective");
    assert.deepEqual(changed.params, {
      threadId,
      action: "editObjective",
      objective: next,
      revision,
      expected: expected(),
    });
    assert(await save.isDisabled());
    await page.locator("#dialog-form").evaluate((n) => n.requestSubmit());
    assert.equal(queue.length, 0);
    changed.reject("The saved objective changed. Review its current state.");
    await dialog
      .getByRole("alert")
      .getByText(/saved objective changed/)
      .waitFor();
    assert.equal(await field.inputValue(), next);
    update({ objective: "A replacement objective" });
    await page.waitForFunction(
      () => document.getElementById("goal-input").readOnly,
    );
    assert(await save.isDisabled());
    assert.equal(await field.inputValue(), next);
    await hit(cancel);
    await hit(edit);
    (await request("readObjective")).respond({
      objective: goal.objective,
      revision: "replacement-revision",
    });
    await page.waitForFunction(
      () => !document.getElementById("goal-input").readOnly,
    );
    const final = "A completed objective with an updated note.";
    await field.fill(final);
    await hit(save);
    const last = await request("editObjective");
    assert.equal(last.params.revision, "replacement-revision");
    goal = { ...goal, objective: final };
    last.respond({ goal });
    await dialog.waitFor({ state: "hidden" });
    await panel
      .locator("#goal-objective")
      .getByText(final, { exact: true })
      .waitFor();
    assert.equal(await panel.locator("#goal-status").innerText(), "Complete");
    assert.equal(goal.tokenBudget, 24);
    assert.deepEqual(turns, []);
    await hit(edit);
    (await request("readObjective")).respond({
      objective: final,
      revision: "offline-check",
    });
    await page.waitForFunction(
      () => !document.getElementById("goal-input").readOnly,
    );
    await field.fill("Keep this unsaved offline revision.");
    peer.close();
    await page.waitForFunction(
      () => document.getElementById("goal-input").readOnly,
    );
    assert(await save.isDisabled());
    assert.equal(
      await field.inputValue(),
      "Keep this unsaved offline revision.",
    );
    await hit(cancel);
    await panel
      .locator("#goal-status")
      .getByText("Complete", { exact: true })
      .waitFor();
    if (!(await panel.evaluate((node) => node.open)))
      await hit(panel.locator("summary"));
    await hit(edit);
    const revoked = await request("readObjective");
    readOnly = true;
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await dialog.waitFor({ state: "hidden" });
    revoked.respond({ objective: text, revision });
    await edit.waitFor({ state: "hidden" });
    assert.equal(await dialog.count(), 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
