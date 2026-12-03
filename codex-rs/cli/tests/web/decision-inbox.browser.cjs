const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { sample, ids } = require("./catalog-attention.browser.cjs");
const { origin } = require("./row-actions.browser.cjs");
async function check(browser, width) {
  const host = sample("aurora", "dark", true);
  const [q, a, other, async, failed] = ids;
  const ctx = await browser.newContext({
    viewport: { width, height: 820 },
    isMobile: width < 600,
    hasTouch: width < 600,
  });
  const observer = await browser.newContext();
  try {
    await host.setup(ctx);
    await host.setup(observer);
    const p = await ctx.newPage(),
      second = await observer.newPage();
    p.setDefaultTimeout(4500);
    second.setDefaultTimeout(4500);
    await p.goto(origin + "/#token=sample");
    await second.goto(`${origin}/?thread=${a}#token=sample`);
    const row = (id) => p.locator(`.session-row[data-thread-id="${id}"]`);
    await row(q).waitFor();
    await second
      .locator("#conversation-title")
      .getByText("Approve the report check")
      .waitFor();
    host.status(q, "waitingOnUserInput");
    host.status(a, "waitingOnApproval");
    assert(!(await p.locator("#decision-inbox").isVisible()));
    assert(!(await p.locator("#open-decision-inbox").isVisible()));
    await p.locator("[data-filter=attention]").click();
    await p
      .getByRole("button", { name: "Decision inbox", exact: true })
      .click();
    const box = p.getByRole("dialog", { name: "Decision inbox", exact: true });
    const pick = (id) => box.locator(`[data-inbox-thread="${id}"]`);
    await box.waitFor();
    await pick(a).waitFor();
    await pick(failed).waitFor();
    await box.getByRole("heading", { name: /^Errors/ }).waitFor();
    const choose = async (id) => {
      if (width < 600 && (await box.locator("#inbox-back").isVisible()))
        await box.locator("#inbox-back").click();
      await pick(id).click();
    };
    await choose(a);
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    host.request(a, 801, "item/commandExecution/requestApproval", {
      kind: "humanCommand",
      command: "wc -l sample.csv",
      availableDecisions: ["accept", "decline"],
    });
    const allow = box.getByRole("button", { name: "Allow once" });
    await allow.waitFor();
    assert.equal(
      await box.locator("pre.command").textContent(),
      "wc -l sample.csv",
    );
    await allow.evaluate((button) => (window.oldButton = button));
    await second
      .locator("#requests")
      .getByRole("button", { name: "Deny", exact: true })
      .click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    assert(!(await allow.isVisible()));
    await p.evaluate(() => window.oldButton.click());
    await p.waitForTimeout(25);
    assert.deepEqual(host.responses, [
      { threadId: a, response: { decision: "decline" } },
    ]);
    assert.equal(
      await box.locator("#inbox-owner").textContent(),
      "Approve the report check",
    );
    await choose(q);
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    host.request(q, 802, "item/tool/requestUserInput", {
      questions: [
        {
          id: "format",
          header: "Format",
          question: "Choose the layout?",
          options: [
            { label: "CSV", description: "Rows with headers" },
            { label: "JSON", description: "Objects" },
          ],
        },
      ],
    });
    const form = box.getByRole("form", { name: "Feedback", exact: true });
    await form.getByRole("radio", { name: /CSV/ }).check();
    await form
      .getByRole("button", { name: "Submit answer", exact: true })
      .click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    assert.equal(
      await box.locator("#inbox-owner").textContent(),
      "Choose a report format",
    );
    assert.deepEqual(host.responses.at(-1), {
      threadId: q,
      response: { answers: { format: { answers: ["CSV"] } } },
    });
    await box
      .getByRole("button", { name: "Next decision", exact: true })
      .click();
    await form
      .getByRole("group", {
        name: "Which regions should the report include?",
        exact: true,
      })
      .waitFor();
    await form.getByRole("radio", { name: /Both regions/ }).check();
    await form
      .getByRole("button", { name: "Submit answer", exact: true })
      .click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    await box
      .getByRole("button", { name: "Next decision", exact: true })
      .click();
    await form
      .getByRole("group", {
        name: "Which period should it cover?",
        exact: true,
      })
      .waitFor();
    await choose(failed);
    await box.getByText("This session reported an error.").waitFor();
    assert.equal(await box.locator("#inbox-decisions button").count(), 0);
    assert.equal(new URL(p.url()).searchParams.get("thread"), null);
    await box.getByRole("button", { name: "Close", exact: true }).click();
    await box.waitFor({ state: "hidden" });
    await p.locator("#catalog-title").waitFor();
    await p.locator("#conversation").waitFor({ state: "hidden" });
  } finally {
    await ctx.close();
    await observer.close();
  }
}
(async () => {
  const b = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    for (const w of [1280, 320]) await check(b, w);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
