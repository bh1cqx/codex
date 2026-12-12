const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 760 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const threadId = "00000000-0000-4000-8000-000000000071";
  const previous = "9007199254740993",
    proposed = "9007199254740995",
    overCap = "9007199254740996";
  let goal = {
    threadId,
    objective: "Review the ledger",
    status: "paused",
    createdAt: 10,
    updatedAt: 11,
    tokensUsed: 200,
    timeUsedSeconds: 5,
    tokenBudget: previous,
  };
  let socket,
    pending,
    readOnly = false;
  const changes = [];
  const notify = (patch) => {
    goal = { ...goal, ...patch };
    socket.send(
      JSON.stringify({
        method: "thread/goal/updated",
        params: { threadId, goal },
      }),
    );
  };
  const expected = () => ({
    objective: goal.objective,
    status: goal.status,
    createdAt: goal.createdAt,
    tokenBudget: goal.tokenBudget === null ? null : String(goal.tokenBudget),
  });
  try {
    await fixture([threadId], ({ peer, method, id, params }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/preferences/get")
        send({
          colorScheme: "system",
          palette: "github",
          mobileFontSizes: { other: 24 },
        });
      else if (method === "thread/goal/get")
        send({ goal, canManage: !readOnly });
      else if (method === "web/goal/change") {
        changes.push(params);
        assert.equal(
          pending,
          undefined,
          "Only one goal update should be in flight",
        );
        assert.deepEqual(params, {
          threadId,
          action: params.action,
          expected: expected(),
          tokenBudget: params.tokenBudget,
        });
        if (params.tokenBudget === overCap)
          peer.send(
            JSON.stringify({
              id,
              error: {
                code: -32000,
                message: `goal token budget ${overCap} exceeds the maximum allowed goal token budget of ${proposed}`,
              },
            }),
          );
        else
          pending = (patch) => {
            goal = { ...goal, ...patch };
            pending = undefined;
            send({ goal });
          };
      } else return false;
      return true;
    })(page);
    const hit = (el) => (phone ? el.tap() : el.press("Enter"));
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const panel = page.locator("#session-goal");
    const status = (text) =>
      panel.locator("#goal-status").getByText(text, { exact: true }).waitFor();
    await status("Paused");
    await hit(panel.locator("summary"));
    const edit = panel.getByRole("button", { name: /^Edit budget/ });
    assert(
      await edit.isVisible(),
      "An existing writable goal should offer Edit budget",
    );
    const form = page.getByRole("dialog", {
      name: "Edit goal budget",
      exact: true,
    });
    const budget = form.getByLabel(/^Total token budget/i);
    const save = form.getByRole("button", { name: "Save budget", exact: true });
    const resume = form.getByRole("button", {
      name: "Save and resume",
      exact: true,
    });
    await hit(edit);
    assert.equal(await budget.inputValue(), previous);
    assert(await budget.evaluate((n) => n === document.activeElement));
    assert.match(await form.innerText(), /200/);
    assert(await resume.isHidden());
    await hit(form.getByRole("button", { name: "Cancel", exact: true }));
    await form.waitFor({ state: "hidden" });
    assert(await edit.evaluate((n) => n === document.activeElement));
    await hit(edit);
    for (const invalid of ["0", "-1", "2.5", "1e8", "9223372036854775808"]) {
      await budget.fill(invalid);
      await budget.press("Enter");
      assert.equal(changes.length, 0);
    }
    await budget.fill(overCap);
    await hit(save);
    await form
      .getByRole("alert")
      .getByText(/exceeds the maximum allowed/)
      .waitFor();
    assert.equal(await budget.inputValue(), overCap);
    if (phone) {
      await page.setViewportSize({ width: 320, height: 568 });
      for (const el of [
        save,
        form.getByRole("button", { name: "Cancel", exact: true }),
      ]) {
        assert(
          await el.evaluate((n) => {
            const b = n.getBoundingClientRect();
            return (
              b.height >= 44 &&
              b.bottom <= innerHeight &&
              n.contains(
                document.elementFromPoint(
                  b.x + b.width / 2,
                  b.y + b.height / 2,
                ),
              )
            );
          }),
        );
      }
    }
    async function confirm(action, value, patch, fromField = false) {
      const before = changes.length;
      const snapshot = expected();
      const button = action === "editBudget" ? save : resume;
      if (fromField) await budget.press("Enter");
      else await hit(button);
      assert.deepEqual(changes.slice(before), [
        { threadId, action, expected: snapshot, tokenBudget: value },
      ]);
      assert(await button.isDisabled());
      pending(patch);
      await form.waitFor({ state: "hidden" });
    }
    await budget.fill("00" + proposed);
    await confirm("editBudget", proposed, { tokenBudget: proposed });
    await status("Paused");
    assert.match(
      await panel.locator("#goal-usage").innerText(),
      /200 of 9,007,199,254,740,995 tokens/,
    );
    assert(
      await panel.evaluate((n) => n.open && n.contains(document.activeElement)),
    );
    await hit(edit);
    await budget.fill("");
    await confirm("editBudget", null, { tokenBudget: 500 });
    assert.match(
      await panel.locator("#goal-usage").innerText(),
      /200 of 500 tokens/,
    );
    notify({ status: "budgetLimited", tokenBudget: 200 });
    await status("Budget limited");
    await hit(
      page.getByRole("button", { name: "Session actions", exact: true }),
    );
    await hit(page.getByRole("menuitem", { name: "Manage goal", exact: true }));
    await hit(edit);
    for (const total of ["", "199", "200"]) {
      await budget.fill(total);
      assert(await resume.isDisabled());
    }
    await budget.fill("300");
    await confirm("editBudget", "300", { tokenBudget: 300 }, true);
    await status("Budget limited");
    await hit(edit);
    await confirm("resumeWithBudget", "300", {
      tokenBudget: 300,
      status: "budgetLimited",
      tokensUsed: 310,
    });
    await status("Budget limited");
    await page.getByText(/still budget limited/i).waitFor();
    await hit(edit);
    await budget.fill("400");
    await confirm("resumeWithBudget", "400", {
      tokenBudget: 400,
      status: "active",
    });
    await status("Active");
    assert.match(
      await panel.locator("#goal-usage").innerText(),
      /310 of 400 tokens/,
    );
    notify({ status: "complete" });
    await status("Complete");
    await hit(edit);
    await budget.fill("450");
    const stale = await save.elementHandle();
    notify({ tokenBudget: 420 });
    await form.getByRole("alert").waitFor();
    assert(await save.isDisabled());
    const unchanged = changes.length;
    await stale.evaluate((n) => n.click());
    assert.equal(changes.length, unchanged);
    await page.keyboard.press("Escape");
    await form.waitFor({ state: "hidden" });
    await hit(edit);
    assert.equal(await budget.inputValue(), "420");
    await budget.fill("450");
    await confirm("editBudget", "450", { tokenBudget: 450 });
    await status("Complete");
    assert.match(
      await panel.locator("#goal-usage").innerText(),
      /310 of 450 tokens/,
    );
    await hit(edit);
    readOnly = true;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await form.waitFor({ state: "hidden" });
    assert(await edit.isHidden());
    assert.equal(changes.length, unchanged + 1);
  } finally {
    await page.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(b, phone);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
