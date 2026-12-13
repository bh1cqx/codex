const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { sample, ids } = require("./catalog-attention.browser.cjs");
const { origin } = require("./row-actions.browser.cjs");

const [owner, companion] = ids;
const method = "mcpServer/elicitation/request";
const proposal = {
  mode: "form",
  serverName: "codex_settings",
  message: "Update my settings?\n\nReasoning effort · medium → high\nMaximum concurrent subagents · 4 → 8",
  requestedSchema: {
    type: "object",
    properties: {
      max_concurrent_subagents: { type: "integer", title: "Maximum concurrent subagents", minimum: 1, default: 8 },
      reasoning_effort: { type: "string", title: "Reasoning effort", enum: ["low", "medium", "high"], default: "high" },
      scope: { type: "string", title: "Your choice", oneOf: [
        { const: "no", title: "Keep current settings" },
        { const: "now", title: "Apply for this session" },
        { const: "save", title: "Apply and save as defaults" },
      ] },
    },
    required: ["max_concurrent_subagents", "reasoning_effort", "scope"],
  },
};
const report = {
  mode: "form", serverName: "Reports", message: "Choose report details.",
  requestedSchema: { type: "object", properties: {
    title: { type: "string", title: "Report title" },
    sections: { type: "array", title: "Sections", items: { type: "string", enum: ["Changes", "Tests", "Notes"] } },
    reference: { type: "string", title: "Private reference", writeOnly: true },
  }, required: [] },
};

async function check(browser, touch) {
  const host = sample();
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 760 }, isMobile: touch, hasTouch: touch,
  });
  try {
    await host.setup(context);
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    const hit = button => touch ? button.tap() : button.click();
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    host.status(owner, "waitingOnUserInput");
    await hit(page.locator('[data-filter="attention"]'));
    const inbox = page.getByRole("button", { name: "Decision inbox" });
    const box = page.getByRole("dialog", { name: "Decision inbox" });
    const open = async () => {
      await hit(inbox);
      await hit(box.locator('[data-inbox-thread="' + owner + '"]'));
    };
    await open();
    await expect(box.getByText("Waiting for a confirmed request from this session.")).toBeVisible();
    host.request(owner, 91, method, proposal);
    const form = box.getByRole("form", { name: "Questions from codex_settings" });
    const limit = form.getByRole("textbox", { name: /Maximum concurrent subagents/ });
    const effort = form.getByRole("combobox", { name: /Reasoning effort/ });
    const scope = form.getByRole("combobox", { name: /Your choice/ });
    const chosen = field => field.locator("option:checked");
    const choose = (field, label) => field.selectOption({ label });
    const selectRequest = id => box.getByRole("combobox", { name: "Pending decisions" })
      .selectOption(JSON.stringify(["request", id]));
    const defaults = async () => {
      await expect(limit).toHaveValue("8");
      await expect(chosen(effort)).toHaveText("high");
      await expect(scope).toHaveValue("");
      await expect(form).not.toHaveAttribute("data-unsent-response");
    };
    await defaults();
    await hit(form.getByRole("button", { name: "Submit", exact: true }));
    assert.equal(host.responses.length, 0);
    await choose(effort, "low");
    await limit.fill("3");
    await choose(scope, "Apply for this session");
    const previousForm = await form.elementHandle();
    host.request(owner, 92, method, report);
    await selectRequest(92);
    // A submit queued for the previous card cannot clear its saved edits.
    await previousForm.evaluate(node => node.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await previousForm.dispose();
    const other = box.getByRole("form", { name: "Questions from Reports" });
    const title = other.getByRole("textbox", { name: "Report title" });
    const sections = other.getByRole("listbox", { name: "Sections" });
    const ref = other.getByRole("textbox", { name: "Private reference" });
    await title.fill("Weekly review");
    await sections.selectOption([{ label: "Changes" }, { label: "Notes" }]);
    await ref.fill("sample reference");
    await selectRequest(91);
    await expect(limit).toHaveValue("3");
    await expect(chosen(effort)).toHaveText("low");
    await expect(chosen(scope)).toHaveText("Apply for this session");
    await expect(form).toHaveAttribute("data-unsent-response", "");
    assert.equal(host.responses.length, 0);
    await selectRequest(92);
    await expect(title).toHaveValue("Weekly review");
    assert.deepEqual(await chosen(sections).allTextContents(), ["Changes", "Notes"]);
    await expect(ref).toHaveValue("");
    host.status(companion, "waitingOnUserInput");
    const openOwner = async id => {
      if (touch) await hit(box.locator("#inbox-back"));
      await hit(box.locator('[data-inbox-thread="' + id + '"]'));
      await expect(box.getByText("Waiting for a confirmed request from this session.")).toBeVisible();
    };
    await openOwner(companion);
    host.request(companion, 93, method, report);
    await expect(other).toBeVisible();
    await expect(title).toHaveValue("");
    await openOwner(owner);
    // The daemon replays still-pending requests to the newly resumed session.
    host.request(owner, 91, method, proposal);
    host.request(owner, 92, method, report);
    await selectRequest(91);
    await expect(limit).toHaveValue("3");
    await expect(chosen(scope)).toHaveText("Apply for this session");
    await hit(form.getByRole("button", { name: "Submit", exact: true }));
    await expect(form).toBeHidden();
    assert.deepEqual(host.responses.at(-1).response, {
      action: "accept",
      content: { max_concurrent_subagents: "3", reasoning_effort: "low", scope: "now" },
      _meta: null,
    });

    host.status(owner, "waitingOnUserInput");
    host.request(owner, 91, method, proposal);
    await selectRequest(91);
    await defaults();
    await choose(scope, "Apply and save as defaults");
    await selectRequest(92);
    const popout = await context.newPage();
    await popout.goto(origin + "/?view=session&thread=" + owner + "#token=test");
    await popout.locator("#message:not(:disabled)").waitFor();
    host.request(owner, 91, method, proposal);
    const external = popout.getByRole("form", { name: "Questions from codex_settings" });
    await hit(external.getByRole("button", { name: "Cancel", exact: true }));
    await expect(external).toBeHidden();
    host.status(owner, "waitingOnUserInput");
    host.request(owner, 91, method, proposal);
    await selectRequest(91);
    await defaults();
    await choose(scope, "Apply and save as defaults");
    await selectRequest(92);
    await hit(box.getByRole("button", { name: "Close", exact: true }));
    await open();
    await expect(box.getByText("Waiting for a confirmed request from this session.")).toBeVisible();
    host.request(owner, 91, method, proposal);
    host.request(owner, 92, method, report);
    await selectRequest(91);
    await defaults();
    await selectRequest(92);
    await expect(title).toHaveValue("");
    assert.deepEqual(await chosen(sections).allTextContents(), []);
    await selectRequest(91);
    await hit(form.getByRole("button", { name: "Decline", exact: true }));
    await expect(form).toBeHidden();
    assert.equal(host.responses.length, 3);
    assert.deepEqual(host.responses.at(-1).response, { action: "decline", content: null, _meta: null });
  } finally {
    await context.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
