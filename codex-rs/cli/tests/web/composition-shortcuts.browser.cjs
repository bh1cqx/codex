const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

// Browsers can clear isComposing before delivering the IME's last keydown.
async function composing(target, key, modifiers = {}) {
  for (const marker of [{ isComposing: true }, { keyCode: 229 }]) {
    const observed = await target.evaluate(
      (el, init) => {
        const event = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ...init,
        });
        const accepted = el.dispatchEvent(event);
        return { accepted, focused: el === document.activeElement };
      },
      { key, ...marker, ...modifiers },
    );
    assert.deepEqual(
      observed,
      { accepted: true, focused: true },
      `${key} ${JSON.stringify({ ...marker, ...modifiers })}`,
    );
  }
}

async function check(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 760 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  try {
    const rows = ["/notes/東京/原稿", "/notes/東京/図表"].map((cwd, i) => ({
      id: `00000000-0000-4000-8000-00000000000${i}`,
      name: `Notebook ${i}`,
      cwd,
      updatedAt: 20 - i,
      status: { type: "idle" },
      canAcceptDirectInput: true,
      historyMode: "paginated",
    }));
    const writes = [];
    const earlier = "Start with an earlier notebook.";
    const needle = "Copper.[Case]+7";
    const prompt = `${"Keep this context. ".repeat(24)}\nUse ${needle} in the reply.`;
    const item = (id, value) => ({
      type: "userMessage",
      id,
      content: [{ type: "text", text: value }],
    });
    const reply = {
      questionItemId: "reply-marker",
      question: "Which notebook?",
      answer: "The blue one",
    };
    const envelope = (value) =>
      `<send_user_message_question_reply>${JSON.stringify(value)}</send_user_message_question_reply>`;
    const quoted = `Explain this example: ${envelope(reply)}`;
    const turns = Array.from({ length: 9 }, (_, i) => ({
      id: `turn-${i}`,
      status: "completed",
      items: [item(`p-${i}`, i ? `Note ${i}` : earlier)],
    }));
    const followUps = turns.at(-1).items;
    followUps.push(
      item("legacy-answer", envelope(reply)),
      item(
        "ide-answer",
        `# Context from my IDE setup:\nNotebook\n## My request for Codex:\n${envelope([reply])}`,
      ),
      item("quoted", quoted),
      item("steer", prompt),
    );
    await fixture(
      rows.map((row) => row.id),
      ({ id, method, params, peer }) => {
        const respond = (result) => {
          peer.send(JSON.stringify({ id, result }));
          return true;
        };
        if (method === "thread/resume")
          return respond({
            thread: rows.find((row) => row.id === params.threadId),
            initialTurnsPage: {
              data: turns.slice(1).toReversed(),
              nextCursor: "earlier",
            },
          });
        if (method === "thread/turns/list" && params.cursor === "earlier")
          return respond({ data: [turns[0]], nextCursor: null });
        if (method === "thread/list") {
          const data =
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : rows;
          return respond({ data, nextCursor: null });
        }
        if (
          [
            "thread/start",
            "turn/start",
            "turn/steer",
            "thread/queue/add",
            "web/sideConversation/open",
          ].includes(method)
        ) {
          writes.push(method);
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Fixture received the shortcut" },
            }),
          );
          return true;
        }
        return false;
      },
    )(page);
    await page.goto(origin + "/#token=test");
    const first = page.locator(".session-row").first();
    await first.waitFor();
    const search = page.locator("#query");
    const finder = page.locator("#navigator-search");
    await search.focus();
    for (const modifier of ["ctrlKey", "metaKey"]) {
      await composing(search, "k", { [modifier]: true });
      assert(await finder.isHidden());
      await search.press(modifier === "ctrlKey" ? "Control+k" : "Meta+k");
      await finder.waitFor();
      await composing(finder, "k", { [modifier]: true });
      await finder.press("Escape");
    }

    const dialog = page.locator("#dialog");
    for (const creating of [true, false]) {
      await page
        .locator(creating ? "#new-session" : "#filter-directory")
        .click();
      const field = dialog.getByLabel(
        creating ? "Working directory (optional)" : "Find a directory",
      );
      const choices = dialog.locator(".directory-choice");
      await field.fill("東京");
      await choices.nth(1).waitFor();
      await composing(field, "ArrowDown");
      await field.press("ArrowDown");
      await composing(choices.first(), "ArrowDown");
      await page.keyboard.press("ArrowDown");
      await composing(choices.nth(1), "ArrowUp");
      await page.keyboard.press("Enter");
      if (creating) {
        assert.equal(await field.inputValue(), rows[1].cwd);
        await dialog.getByRole("button", { name: "Cancel" }).click();
      } else {
        await dialog.waitFor({ state: "hidden" });
        assert(
          (
            await page.locator("#clear-directory").getAttribute("title")
          ).endsWith(rows[1].cwd),
        );
      }
    }

    await first.click();
    const editor = page.locator("#message");
    await editor.fill("東京");
    await composing(editor, "r", { ctrlKey: true });
    await composing(editor, "/", { ctrlKey: true });
    assert.deepEqual(writes, []);
    assert.equal(await editor.inputValue(), "東京");
    await editor.press("Control+r");
    await page.getByRole("heading", { name: "Recall a prompt" }).waitFor();
    const prompts = page.locator("#navigator-list").getByRole("option");
    await finder.fill("reply-marker");
    assert.equal(
      await prompts.count(),
      1,
      "Only the user's quoted example can be recalled",
    );
    await finder.press("Enter");
    assert.equal(await editor.inputValue(), quoted);
    await editor.press("Control+r");
    await finder.fill(needle.toLowerCase());
    const match = prompts.locator("mark");
    await match.waitFor();
    assert.equal(await match.textContent(), needle);
    assert(
      await match.evaluate((node) => {
        const hit = node.getBoundingClientRect(),
          box = node.parentElement.getBoundingClientRect();
        return (
          hit.width > 0 &&
          hit.left >= box.left - 1 &&
          hit.right <= box.right + 1 &&
          hit.bottom <= box.bottom + 1
        );
      }),
      "The matching words should be visible in the result",
    );
    if (width === 320) await prompts.first().tap();
    else await finder.press("Enter");
    assert.equal(await editor.inputValue(), prompt);
    assert(
      await editor.evaluate(
        (field) =>
          document.activeElement === field &&
          field.selectionStart === field.value.length &&
          field.selectionEnd === field.value.length,
      ),
    );
    await editor.press("Control+r");
    await finder.fill(earlier);
    await page
      .getByText("No matching prompts in the loaded turns.", { exact: true })
      .waitFor();
    await page
      .locator("#navigator")
      .getByRole("button", { name: "Load earlier turns", exact: true })
      .click();
    await prompts.getByText(earlier, { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await editor.inputValue(), prompt);
    assert.deepEqual(writes, []);
    await editor.press("Control+/");
    await page
      .getByText("Fixture received the shortcut", { exact: true })
      .waitFor();
    assert.deepEqual(writes, ["web/sideConversation/open"]);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) await check(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
