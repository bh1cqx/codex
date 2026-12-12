const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");
const [main, other, side] = [1, 2, 3].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const rawPrompt = '/review "quarterly items" & draft only';
const followup =
  ':codex-followup[Inspect **items**]{prompt="/review \\"quarterly items\\" & draft only"}';
const plain = "First inspect the report. Then Inspect **items**.";
const initial = "First inspect the report. Then " + followup + ".";
const wireName = "thread/resume";
async function verify(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    await ctx.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (s) => (window.copied = s) },
        configurable: true,
      }),
    );
    const base = backend(),
      mutations = [],
      errors = [];
    let peer;
    await fixture([main, other], (req) => {
      if (
        [
          "turn/start",
          "turn/steer",
          "thread/sample",
          "thread/sample/cancel",
          "thread/queue/add",
          "thread/queue/set",
          "thread/compact/start",
          "review/start",
        ].includes(req.method)
      )
        mutations.push(req.method);
      if (req.method !== wireName) return base.handle(req);
      peer = req.peer;
      const id = req.params.threadId;
      let text =
        id === side
          ? ':codex-followup[Side suggestion]{prompt="Side draft text"}'
          : initial;
      req.peer.send(
        JSON.stringify({
          id: req.id,
          result: {
            thread: {
              id,
              name: id === side ? "Saved side" : "Parent",
              cwd: "/fixture",
              canAcceptDirectInput: id !== other,
              historyMode: "paginated",
              status: { type: "idle" },
              ...(id === side
                ? {
                    attachedToThreadId: main,
                    forkedFromId: main,
                    threadSource: "tui_side_chat",
                  }
                : {}),
            },
            initialTurnsPage: {
              data: [
                {
                  id: "first",
                  status: "completed",
                  items: [
                    {
                      id: "prompt",
                      type: "userMessage",
                      content: [{ type: "text", text: followup }],
                    },
                    {
                      id: "plan",
                      type: "plan",
                      text: ':codex-followup[Inspect plan]{prompt="Explain the plan"}',
                    },
                    {
                      id: "example",
                      type: "agentMessage",
                      text:
                        "`" + followup + "`\n\n:codex-followup[Label only]{}",
                    },
                    { id: "answer", type: "agentMessage", text },
                  ],
                },
              ],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(5500);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${origin}/?thread=${main}#token=test`);
    const reply = page.locator('[data-item-id="answer"] .rich'),
      field = page.locator("#message"),
      modal = page.getByRole("dialog", { name: "Suggested follow-up" });
    const tap = (el) => (touch ? el.tap() : el.click());
    const offer = reply.getByRole("button", {
      name: "Inspect items",
      exact: true,
    });
    await offer.waitFor();
    assert.equal(await offer.locator("strong").textContent(), "items");
    assert.equal(
      await reply.textContent(),
      "First inspect the report. Then Inspect items.",
    );
    assert.equal(await offer.getAttribute("aria-haspopup"), "dialog");
    assert(!(await reply.evaluate((e) => e.innerText.includes("prompt="))));
    await page
      .locator('[data-item-id="plan"]')
      .getByRole("button", { name: "Inspect plan" })
      .waitFor();
    assert.equal(
      await page
        .locator(
          '[data-item-id="prompt"] .rich button,[data-item-id="example"] .rich button',
        )
        .count(),
      0,
    );
    const copied = await reply.evaluate(async (root) => {
      const range = new Range();
      range.selectNodeContents(root);
      const { selectionMarkdown } = await import("/copy-markdown.js");
      return selectionMarkdown(root, range);
    });
    assert.equal(copied, plain);
    const message = page.locator('[data-item-id="answer"]');
    if (!touch) await message.hover();
    await tap(message.getByRole("button", { name: "Copy reply" }));
    await page.waitForFunction(
      () => window.copied === "First inspect the report. Then Inspect items.",
    );
    await field.fill("/copy");
    await field.press("Enter");
    await page.waitForFunction((expected) => window.copied === expected, plain);
    await field.fill("My existing draft");
    if (touch) await tap(offer);
    else await offer.press("Enter");
    await modal.waitFor();
    assert.equal(
      await modal.locator(".followup-prompt").textContent(),
      rawPrompt,
    );
    assert.equal(await field.inputValue(), "My existing draft");
    await tap(modal.getByRole("button", { name: "Cancel", exact: true }));
    assert.equal(await field.inputValue(), "My existing draft");
    await tap(offer);
    await tap(modal.getByRole("button", { name: "Add to draft", exact: true }));
    assert.equal(await field.inputValue(), "My existing draft\n\n" + rawPrompt);
    assert.deepEqual(mutations, []);
    // A suggestion that was opened in the parent cannot write into the side after navigation.
    await tap(offer);
    await page.evaluate(
      ({ main, side }) => {
        history.pushState(null, "", `?thread=${main}&side=${side}`);
        dispatchEvent(new PopStateEvent("popstate"));
      },
      { main, side },
    );
    const sideOffer = reply.getByRole("button", { name: "Side suggestion" });
    await sideOffer.waitFor();
    await modal.waitFor({ state: "hidden" });
    assert.equal(await field.inputValue(), "");
    await field.fill("Side notes");
    await tap(sideOffer);
    await tap(modal.getByRole("button", { name: "Add to draft", exact: true }));
    assert.equal(await field.inputValue(), "Side notes\n\nSide draft text");
    await tap(page.getByRole("button", { name: "Back to main", exact: true }));
    await offer.waitFor();
    assert.equal(await field.inputValue(), "My existing draft\n\n" + rawPrompt);
    const send = (method, params) =>
      peer.send(JSON.stringify({ method, params }));
    send("turn/started", {
      threadId: main,
      turn: { id: "live", status: "inProgress", items: [] },
    });
    send("item/started", {
      threadId: main,
      turnId: "live",
      item: { type: "agentMessage", id: "live-reply", text: "" },
    });
    const tail = page.locator('[data-item-id="live-reply"] .rich');
    send("item/agentMessage/delta", {
      threadId: main,
      turnId: "live",
      itemId: "live-reply",
      delta: 'Result. :codex-followup[Review]{prompt="not yet complete',
    });
    await tail.getByText("Result.", { exact: true }).waitFor();
    assert(!(await tail.innerText()).includes("not yet complete"));
    send("item/agentMessage/delta", {
      threadId: main,
      turnId: "live",
      itemId: "live-reply",
      delta: '"}',
    });
    await tail.getByRole("button", { name: "Review", exact: true }).waitFor();
    send("item/started", {
      threadId: main,
      turnId: "live",
      item: {
        type: "agentMessage",
        id: "broken",
        text: 'Final. :codex-followup[Partial]{prompt="unfinished',
      },
    });
    const broken = page.locator('[data-item-id="broken"] .rich');
    await broken.getByText("Final.", { exact: true }).waitFor();
    send("turn/completed", {
      threadId: main,
      turn: { id: "live", status: "interrupted", items: [] },
    });
    await broken.getByText(/prompt="unfinished/).waitFor();
    await tap(
      page
        .locator('[data-item-id="broken"]')
        .getByRole("button", { name: "Copy reply" }),
    );
    assert.equal(
      await page.evaluate(() => window.copied),
      await broken.innerText(),
    );
    await page.goto(`${origin}/?thread=${other}`);
    await offer.waitFor();
    await tap(offer);
    await modal.waitFor();
    assert.equal(
      await modal.locator(".followup-prompt").textContent(),
      rawPrompt,
    );
    assert(
      await modal
        .getByRole("button", { name: "Add to draft", exact: true })
        .isDisabled(),
    );
    assert.deepEqual(mutations, []);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(b, touch);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
