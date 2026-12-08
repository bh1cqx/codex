const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 768 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    page.setDefaultTimeout(5000);
    const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const reads = [],
      actions = [];
    const prompts = [
      "First question…",
      "界".repeat(240),
      "q".repeat(238) + "👩🏽‍💻 continues",
    ];
    const replies = [
      "First result",
      "Second result\n\nAnother paragraph",
      "Details ".repeat(60),
    ];
    const threads = ids.map((id, i) => ({
      id,
      name: "Similar report",
      cwd: "/fixture",
      status: { type: "idle" },
      updatedAt: 1700000000 - i,
      historyMode: "paginated",
      canAcceptDirectInput: true,
    }));
    const preferences = mockPreferences();
    preferences.replaceOnDisk({
      ...preferences.current,
      desktopFontSizes: { prompt: 24, reply: 16 },
      mobileFontSizes: { prompt: 16, reply: 24 },
    });
    let deliverFirst, peer;
    await fixture(ids, (request) => {
      if (preferences.handle(request)) return true;
      const { method, params, id } = request;
      peer = request.peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const i = ids.indexOf(params?.threadId);
      if (method === "thread/list") {
        const data =
          params.sectionId || params.sourceKinds?.length ? [] : threads;
        const readStates = Object.fromEntries(
          data.map((t) => [
            t.id,
            {
              revision: t.id,
              firstUnread: { type: "turn", turnId: t.id },
            },
          ]),
        );
        send({ data, readStates, nextCursor: null });
      } else if (method === "thread/turns/list") {
        reads.push([method, i]);
        send({
          data: [{ id: ids[i], status: "completed", items: [] }],
          nextCursor: null,
        });
      } else if (method === "thread/items/list") {
        reads.push([method, i]);
        const deliver = () =>
          send({
            data: [
              { item: { type: "agentMessage", id: "reply", text: replies[i] } },
              {
                item: {
                  type: "userMessage",
                  id: "prompt",
                  content: [{ type: "text", text: prompts[i] }],
                },
              },
            ],
            nextCursor: null,
          });
        if (i === 0) deliverFirst = deliver;
        else deliver();
      } else {
        if (method === "thread/resume" || method.endsWith("readState/update"))
          actions.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = (i) => page.locator(`#session-entry-${ids[i]} .session-row`);
    const preview = page.getByRole("dialog", { name: "Session preview" });
    const next = preview.getByRole("button", { name: "Next session" });
    const previous = preview.getByRole("button", { name: "Previous session" });
    await page
      .locator(`#session-entry-${ids[2]} .snippet-line.agent`)
      .waitFor();
    const originalReads = [...reads];
    assert(deliverFirst);
    if (phone) {
      await page.locator(`#session-entry-${ids[0]} .row-more`).tap();
      await page.getByRole("menuitem", { name: "Preview session" }).tap();
    } else await row(0).press("p");
    await preview.waitFor();
    await preview.getByText(/No excerpt/).waitFor();
    const position = preview.locator("#catalog-preview-position");
    const promptEnd = preview.locator("#catalog-preview-prompt-ending");
    const replyEnd = preview.locator("#catalog-preview-reply-ending");
    assert.equal(await position.innerText(), "1 of 3");
    await next.click();
    await preview.getByText(replies[1], { exact: true }).waitFor();
    assert.equal(await position.innerText(), "2 of 3");
    assert(await promptEnd.isHidden());
    assert.equal(
      await preview.locator("#catalog-preview-prompt").textContent(),
      prompts[1],
    );
    deliverFirst();
    await row(0).getByText(replies[0]).waitFor();
    assert(await preview.getByText(replies[1], { exact: true }).isVisible());
    await next.click();
    assert.equal(await position.innerText(), "3 of 3");
    assert.equal(
      await preview.locator("#catalog-preview-prompt").textContent(),
      "q".repeat(238),
    );
    assert.equal(
      await preview.locator(".preview-reply").textContent(),
      "Details ".repeat(30).trimEnd(),
    );
    assert(await promptEnd.isVisible());
    assert(await replyEnd.isVisible());
    for (const [role, size] of [
      ["prompt", phone ? 16 : 24],
      ["reply", phone ? 24 : 16],
    ]) {
      const sizes = await preview
        .locator(`#catalog-preview-${role}, #catalog-preview-${role}-ending`)
        .evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node).fontSize),
        );
      assert.deepEqual(sizes, [`${size}px`, `${size}px`]);
    }
    const accessible = await preview.ariaSnapshot();
    for (const label of [
      "Session 3 of 3",
      "Prompt continues in the conversation.",
      "Reply continues in the conversation.",
    ])
      assert(accessible.includes(label), label);
    assert(await next.isDisabled());
    await previous.click();
    await preview.press("ArrowLeft");
    await preview.getByText(prompts[0], { exact: true }).waitFor();
    assert(await promptEnd.isHidden());
    assert(await replyEnd.isHidden());
    await preview.press("Escape");
    await preview.waitFor({ state: "hidden" });
    assert.equal(await page.locator(".unread-dot").count(), ids.length);
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    await row(1).press("p");
    await preview.getByText(prompts[1], { exact: true }).waitFor();
    peer.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: ids[1] },
      }),
    );
    await preview.waitFor({ state: "hidden" });
    assert.equal(
      await page.locator("#catalog-preview-prompt").textContent(),
      "",
    );
    assert.deepEqual(reads, originalReads);
    assert.deepEqual(actions, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    await verify(browser, false);
    await verify(browser, true);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
