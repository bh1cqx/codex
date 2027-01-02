const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [main, side, readonly] = [1, 2, 3].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const scope = "/sample";
const settings = (model) => ({
  id: model,
  model,
  supportedReasoningEfforts: [
    { reasoningEffort: "low" },
    { reasoningEffort: "high" },
  ],
  defaultReasoningEffort: "low",
});

async function verifyTyping(page) {
  const box = page.locator("#message");
  await box.fill("Read  next");
  const result = await box.evaluate((field) => {
    const observer = new MutationObserver(() => {});
    observer.observe(field.form, {
      childList: true,
      attributes: true,
      subtree: true,
    });
    field.setSelectionRange(5, 5);
    for (const word of ["these ", "project ", "notes"]) {
      field.setRangeText(word, field.selectionStart, field.selectionEnd, "end");
      field.dispatchEvent(
        new InputEvent("input", {
          data: word,
          inputType: "insertText",
          bubbles: true,
        }),
      );
    }
    const mutations = observer.takeRecords().map((record) => record.target.id);
    observer.disconnect();
    return {
      mutations,
      text: field.value,
      caret: [field.selectionStart, field.selectionEnd],
      composingEnter: field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    };
  });
  assert.equal(result.text, "Read these project notes next");
  assert.deepEqual(result.caret, [24, 24]);
  assert(result.composingEnter);
  assert.deepEqual(result.mutations, []);
  assert(await page.locator("#queue-message").isEnabled());
  await box.fill(" ");
  assert(await page.locator("#queue-message").isDisabled());
  assert(await page.locator("#send").isDisabled());
  await box.fill("/btw A question");
  assert.equal(await page.locator("#send-label").textContent(), "Side chat");
  await box.fill("Continue working");
  assert.equal(await page.locator("#send-label").textContent(), "Steer");
  await page.reload();
  await page.getByText("Plan mode", { exact: true }).waitFor();
  assert.equal(await box.inputValue(), "Continue working");
}

async function verify(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 900 },
  });
  const p = await ctx.newPage();
  const writes = [],
    searches = [],
    turns = [];
  let socket;
  await fixture([main, readonly], ({ method, params, peer, id }) => {
    const reply = (result) => peer.send(JSON.stringify({ id, result }));
    if (method === "thread/resume" || method === "thread/read") {
      socket = peer;
      reply({
        thread: {
          id: params.threadId,
          cwd: scope,
          name: "Sample planning",
          model: "sample-small",
          canAcceptDirectInput: params.threadId !== readonly,
          historyMode: "paginated",
          status: { type: "active" },
          ...(params.threadId === side ? { attachedToThreadId: main } : {}),
        },
        model: "sample-small",
        collaborationMode: { mode: "plan" },
        reasoningEffort: "low",
        initialTurnsPage: {
          data: [{ id: "active", status: "inProgress", items: [] }],
          nextCursor: null,
        },
      });
    } else if (method === "model/list")
      reply({
        data: [
          settings("sample-small"),
          settings("sample-large"),
          { ...settings("retired"), hidden: true },
        ],
        nextCursor: null,
      });
    else if (method === "thread/settings/update") {
      writes.push(params);
      reply({});
    } else if (method === "web/threadFileSearch") {
      searches.push(params);
      reply({ files: [{ path: "docs/plan draft.md", match_type: "file" }] });
    } else if (method === "web/sideConversation/list")
      reply({
        storage: "attached",
        chats: [{ id: side, name: "Sample side" }],
      });
    else if (method === "web/sideConversation/open")
      reply({ storage: "attached", threadId: side });
    else if (
      method === "turn/start" ||
      method === "turn/steer" ||
      method === "thread/queue/add"
    ) {
      turns.push(method);
      reply({});
    } else return false;
    return true;
  })(p);
  const visit = async (threadId, query = "") => {
    await p.goto(`${origin}/?thread=${threadId}${query}#token=test`);
    await p
      .locator("#conversation-title")
      .getByText("Sample planning", { exact: true })
      .waitFor();
  };
  const model = p.getByRole("button", {
    name: "Choose model and reasoning effort",
  });
  const files = p.getByRole("button", { name: "Files", exact: true });
  const draft = p.locator("#message");
  const dialog = p.getByRole("dialog", { name: "Model and reasoning" });
  const selection = () =>
    draft.evaluate((e) => [
      e.value,
      e.selectionStart,
      e.selectionEnd,
      e.selectionDirection,
    ]);
  async function choose(label, start, end = start, backward = false) {
    await draft.fill(label);
    await draft.evaluate(
      (e, [start, end, back]) =>
        e.setSelectionRange(start, end, back ? "backward" : "forward"),
      [start, end, backward],
    );
  }
  async function insertFile(threadId, text, start, end, expected) {
    await choose(text, start, end);
    await files.click();
    await p.locator("#picker-title").getByText("Workspace files").waitFor();
    assert.equal(await files.getAttribute("aria-expanded"), "true");
    await draft.pressSequentially("plan");
    await p.getByRole("option", { name: /docs\/plan draft\.md/ }).waitFor();
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), expected);
    assert.deepEqual(searches.at(-1), { threadId, query: "plan" });
    assert.equal(await files.getAttribute("aria-expanded"), "false");
  }
  try {
    await visit(main);
    await model.waitFor();
    await files.waitFor();
    await verifyTyping(p);
    const hint = await p
      .locator("#composer-status")
      .evaluateHandle((e) => e.firstChild);
    socket.send(
      JSON.stringify({
        method: "item/started",
        params: {
          threadId: main,
          turnId: "active",
          item: {
            type: "agentMessage",
            id: "response",
            text: "Checking the project.",
          },
        },
      }),
    );
    await p
      .locator('#messages [data-item-id="response"]')
      .getByText("Checking the project.")
      .waitFor();
    assert(
      await hint.evaluate(
        (node) =>
          node === document.getElementById("composer-status").firstChild,
      ),
    );
    await hint.dispose();
    assert.match(await model.innerText(), /sample-small.*low/);
    await choose("Keep this draft ready", 5, 9, true);
    const original = await selection();
    await model.click();
    await dialog.waitFor();
    assert.equal(
      await dialog
        .getByRole("combobox", { name: "Model", exact: true })
        .locator("option")
        .count(),
      2,
    );
    await dialog
      .getByRole("combobox", { name: "Model", exact: true })
      .selectOption("sample-large");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(await selection(), original);
    assert.deepEqual(writes, []);
    await model.click();
    await dialog
      .getByRole("combobox", { name: "Model", exact: true })
      .selectOption("sample-large");
    await dialog
      .getByRole("combobox", { name: "Reasoning effort", exact: true })
      .selectOption("high");
    await dialog.getByRole("button", { name: "Use model" }).click();
    await model.getByText(/sample-large.*high/).waitFor();
    assert.deepEqual(await selection(), original);
    assert.deepEqual(writes, [
      { threadId: main, model: "sample-large", effort: "high" },
    ]);
    const paragraphs = "Earlier instructions.\n".repeat(128);
    await draft.fill(paragraphs + "Keep these notes.");
    await p.evaluate(() => {
      const original = RegExp.prototype.exec;
      const mention = /\$([\w:-]*)$/.source;
      window.draftScans = 0;
      RegExp.prototype.exec = function (text) {
        if (this.source === mention) window.draftScans++;
        return original.call(this, text);
      };
    });
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: main, threadName: "Updated planning" } }));
    await p.locator("#conversation-title").getByText("Updated planning", { exact: true }).waitFor();
    assert.equal(await p.evaluate(() => window.draftScans), 0, "an unchanged draft must not be searched again on a thread update");
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: main, threadName: "Sample planning" } }));
    await p.locator("#conversation-title").getByText("Sample planning", { exact: true }).waitFor();
    await draft.fill(paragraphs + "/goal ");
    assert(await p.locator("#composer-picker").isHidden(), "slash commands begin at the start of the draft");
    await draft.fill(paragraphs + "@plan");
    await p.getByRole("option", { name: /docs\/plan draft\.md/ }).waitFor();
    await draft.press("Tab");
    assert.equal(await draft.inputValue(), paragraphs + '"docs/plan draft.md" ');
    await insertFile(main, "See tail", 4, 4, 'See "docs/plan draft.md" tail');
    await insertFile(
      main,
      "Ask NAME next",
      4,
      8,
      'Ask "docs/plan draft.md" next',
    );
    await p.locator("#skill-trigger").click();
    await p.locator("#picker-title").getByText("Workspace skills").waitFor();
    await draft.press("Escape");
    await p.locator("#command-trigger").click();
    await p.locator("#picker-title").getByText("Commands").waitFor();
    await draft.press("Escape");
    await p.setViewportSize({ width: 1050, height: 900 });
    await files.waitFor({ state: "hidden" });
    assert(!(await model.isVisible()));
    await visit(main, "&view=session");
    await files.waitFor();
    await model.waitFor();
    await p.setViewportSize({ width: 390, height: 844 });
    await files.waitFor({ state: "hidden" });
    assert(!(await model.isVisible()));
    assert.equal((await p.locator("#skill-trigger").boundingBox()).height, 44);
    await p.setViewportSize({ width: 1600, height: 900 });
    await visit(main, `&side=${side}`);
    await files.waitFor();
    assert(!(await model.isVisible()));
    await insertFile(side, "See ", 4, 4, 'See "docs/plan draft.md" ');
    await visit(readonly, "&view=session");
    await p.getByText("Read-only session", { exact: true }).waitFor();
    assert(!(await model.isVisible()) && !(await files.isVisible()));
    assert.deepEqual(turns, []);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    await verify(b);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
