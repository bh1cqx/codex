const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const parent = uuid(1),
  child = uuid(2);
const raw =
  '{"error":{"message":"this conversation cannot be continued","type":"invalid_request_error","param":null,"code":"conversation_blocked"}}';
function history() {
  return ["Original request", "Read the build report", "Follow up"].map(
    (text, i) => ({
      id: uuid(10 + i),
      status: i === 2 ? "failed" : "completed",
      itemsView: "full",
      items: [
        {
          id: "user-" + i,
          type: "userMessage",
          content: [{ type: "text", text }],
        },
      ],
      ...(i === 2 ? { error: { message: raw } } : {}),
      startedAt: 1740000000 + i,
    }),
  );
}
async function actionPositions(dialog) {
  return dialog.evaluate((node) => {
    const box = node.getBoundingClientRect(),
      footer = node.querySelector("#dialog-actions");
    const controls = [
      ...footer.querySelectorAll("button:not([hidden])"),
    ].filter((el) => !el.disabled);
    const exposed = (el) => {
      const r = el.getBoundingClientRect(),
        x = r.left + r.width / 2,
        y = r.top + r.height / 2;
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.left >= Math.max(box.left, 0) - 1 &&
        r.right <= Math.min(box.right, innerWidth) + 1 &&
        r.top >= Math.max(box.top, 0) - 1 &&
        r.bottom <= Math.min(box.bottom, innerHeight) + 1 &&
        el.contains(document.elementFromPoint(x, y))
      );
    };
    return {
      visible: controls.length > 0 && controls.every(exposed),
      title: exposed(node.querySelector("h2")),
      footer: footer.getBoundingClientRect().top,
      body: node.querySelector("#dialog-body").scrollTop,
      outer: node.scrollTop,
      minTarget: Math.min(
        ...controls.map((el) => el.getBoundingClientRect().height),
      ),
    };
  });
}

async function check(
  browser,
  width,
  action,
  height = 780,
  touch = width < 500,
) {
  const page = await browser.newPage({
    viewport: { width, height },
    hasTouch: touch,
    isMobile: touch,
  });
  const turns = history(),
    sessions = new Map([[parent, turns]]),
    calls = [],
    errors = [];
  if (action === "blocked-run") {
    turns[1].status = "failed";
    turns[1].error = { ...turns[2].error };
  }
  turns[1].items.push({
    id: "command-result",
    type: "commandExecution",
    command: "read report",
    status: "completed",
    exitCode: 0,
    aggregatedOutput:
      "Earlier output ".repeat(200) + "Distinctive report excerpt",
  });
  if (action === "full-text") {
    turns[1].items[0].content[0].text += " Review the recorded change.".repeat(100) + " Last <entry> in the request.";
    turns[1].items.push({
      id: "short-reply",
      type: "agentMessage",
      text: "Notice one. NOTICE two.",
    });
  }
  if (action === "item-filter") {
    turns[1].items[1].aggregatedOutput =
      "Review [A] <draft>\n" + "Saved line. ".repeat(180) + "Review [A] <draft>";
    turns[1].items.push(
      { id: "note", type: "agentMessage", text: "Context for the report." },
      { id: "summary", type: "agentMessage", text: "See REVIEW [A] <DRAFT>." },
    );
  }
  if (action === "layout") {
    turns[1].items[0].content[0].text +=
      " Review the next entry in the report.".repeat(110);
  }
  if (action === "tool-only")
    turns[1].items = turns[1].items.filter(
      (item) => item.type !== "userMessage",
    );
  if (action === "menu")
    turns[2].error = { message: "Different request error" };
  if (action === "details") {
    turns[2].error = {
      message:
        "HTTP 400: " +
        JSON.stringify({
          error: {
            code: "conversation_blocked",
            type: "invalid_request_error",
            param: "input[2]",
            message: "A previously included item is unavailable.",
          },
        }),
    };
    turns[1].items.push({
      id: "tool-reply",
      type: "mcpToolCall",
      server: "test",
      tool: "read",
      status: "completed",
      arguments: {},
      result: {
        content: [{ type: "text", text: "A distinctive tool response." }],
      },
    });
  }
  let earlierLoaded = false,
    socket;
  const earlier = Promise.withResolvers();
  const hit = (el) => (touch ? el.tap() : el.press("Enter"));
  const thread = (id) => ({
    id,
    name: id === parent ? "Build review" : "Recovered review",
    source: "cli",
    status: { type: "idle" },
    cwd: "/project",
    historyMode: "paginated",
    ephemeral: false,
    canAcceptDirectInput: true,
  });
  try {
    await fixture([parent], ({ id, method, params, peer }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        socket = peer;
        reply({ userAgent: "codex/0.177.4" });
      } else if (method === "thread/read" || method === "thread/resume") {
        const data = sessions.get(params.threadId) || [],
          partial =
            action === "first" && params.threadId === parent && !earlierLoaded;
        reply({
          thread: thread(params.threadId),
          initialTurnsPage: {
            data: (partial ? data.slice(-2) : data).toReversed(),
            nextCursor: partial ? "older" : null,
          },
        });
      } else if (method === "thread/turns/list") {
        const data = sessions.get(params.threadId) || [];
        if (params.cursor === "older")
          earlier.promise.then(() => {
            earlierLoaded = true;
            reply({ data: [turns[0]], nextCursor: null });
          });
        else {
          const partial =
            action === "first" && params.threadId === parent && !earlierLoaded;
          reply({
            data: (partial ? data.slice(-2) : data).toReversed(),
            nextCursor: partial ? "older" : null,
          });
        }
      } else if (method === "thread/items/list") {
        const turn = sessions
          .get(params.threadId)
          ?.find((t) => params.turnId === t.id);
        reply({
          data: turn?.items.toReversed().map((item) => ({ item })) || [],
          nextCursor: null,
        });
      } else if (method === "thread/fork" || method === "web/thread/revert") {
        calls.push({ method, params });
        assert.equal(params.threadId, parent);
        const i = turns.findIndex((t) => t.id === params.beforeTurnId);
        assert(i >= 0);
        if (method === "thread/fork") {
          assert(!("lastTurnId" in params));
          sessions.set(child, turns.slice(0, i));
          reply({ thread: thread(child) });
        } else {
          assert.equal(params.expectedLatestTurnId, turns.at(-1).id);
          sessions.set(parent, turns.slice(0, i));
          reply({ threadId: parent, beforeTurnId: params.beforeTurnId });
          peer.send(
            JSON.stringify({
              method: "thread/reverted",
              params: { threadId: parent },
            }),
          );
        }
      } else if (
        ["turn/start", "turn/steer", "thread/start"].includes(method)
      ) {
        calls.push({ method });
        reply({});
      } else return false;
      return true;
    })(page);
    page.on("pageerror", (e) => errors.push(e.name));
    await page.goto(
      origin +
        "/?thread=" +
        parent +
        (action === "popout" ? "&view=session" : "") +
        "#token=test",
    );
    const recoveryActions = page.getByRole("button", {
      name: "Review history and recover…",
    });
    const open = action === "blocked-run" ? recoveryActions.last() : recoveryActions;
    if (action === "fork") {
      await open.waitFor();
      await page.locator("#history").focus();
      await page.keyboard.press("Alt+a");
      await expect(page.locator("#full-history")).toBeVisible();
    }
    if (action === "menu") {
      await expect(page.locator("#messages .turn-error")).toHaveText(
        "Different request error",
      );
      await expect(
        page.getByRole("button", { name: "Session actions", exact: true }),
      ).toBeEnabled();
      await expect(open).toHaveCount(0);
      await hit(
        page.getByRole("button", { name: "Session actions", exact: true }),
      );
      await hit(
        page.getByRole("menuitem", { name: "Review recovery points…" }),
      );
      const generic = page.getByRole("dialog", {
        name: "Review recovery points",
        exact: true,
      });
      await generic.getByRole("searchbox").fill(turns[1].id);
      await expect(generic.getByLabel("First turn to exclude")).toHaveValue(
        turns[1].id,
      );
      await expect(generic.locator(".recovery-preview")).toContainText(
        turns[1].id,
      );
      await expect(generic).not.toContainText("conversation_blocked");
      await hit(generic.getByRole("button", { name: "Cancel" }));
      assert.deepEqual(calls, []);
      assert.deepEqual(errors, []);
      return;
    }
    await expect(open).toBeVisible();
    await hit(open);
    const dialog = page.getByRole("dialog", {
        name: "Recover blocked conversation",
      }),
      select = dialog.getByLabel("First turn to exclude"),
      search = dialog.getByRole("searchbox");
    await expect(select).toHaveValue(turns[2].id);
    if (action === "blocked-run") {
      const first = dialog.getByRole("button", { name: "Select first blocked attempt", exact: true });
      await expect(select).toHaveValue(turns[2].id);
      await hit(first);
      await expect(select).toHaveValue(turns[1].id);
      await expect(dialog.getByRole("status")).toContainText("first of 2 consecutive blocked attempts");
      await expect(dialog.locator(".recovery-preview")).toContainText("Read the build report");
      await search.fill("No matching recovery item");
      await expect(select.locator("option")).toHaveCount(0);
      await search.fill("");
      await expect(select).toHaveValue(turns[1].id);
      await expect(dialog.locator(".recovery-preview")).toContainText("Read the build report");
      assert.deepEqual(calls, []);
      await hit(dialog.getByRole("button", { name: "Fork before this turn", exact: true }));
      await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(child);
      assert.deepEqual(sessions.get(child), [turns[0]]);
      assert.equal(sessions.get(parent).length, 3);
      return;
    }
    if (action === "item-filter") {
      const preview = dialog.locator(".recovery-preview");
      const only = dialog.getByRole("checkbox", { name: /Show only matching items/ });
      const labels = preview.locator("strong:visible");
      await search.fill("review [a] <draft>");
      await expect(select).toHaveValue(turns[1].id);
      await expect(only).toHaveAccessibleName("Show only matching items (2 of 4)");
      await expect(only).toBeChecked();
      await expect(labels).toHaveText(["Command", "Assistant", "Turn ID"]);
      await expect(preview).not.toContainText("Context for the report.", { useInnerText: true });
      assert.equal(await preview.locator("draft").count(), 0);
      const command = preview.getByRole("group", { name: "Command", exact: true });
      await hit(command.getByRole("button", { name: "Show full text" }));
      await hit(command.getByRole("button", { name: "Next match" }));
      await expect(command.getByRole("status")).toHaveText("2 of 2");
      if (touch) {
        const label = only.locator("xpath=..");
        assert((await label.boundingBox()).height >= 44);
        await hit(label);
      } else {
        await only.focus();
        await page.keyboard.press("Space");
      }
      await expect(only).not.toBeChecked();
      await expect(labels).toHaveText(["You", "Command", "Assistant", "Assistant", "Turn ID"]);
      await expect(command.getByRole("status")).toHaveText("2 of 2");
      await search.fill("assistant");
      await expect(only).not.toBeChecked();
      if (touch) await only.tap();
      else await only.press("Space");
      await expect(only).toBeChecked();
      await expect(labels).toHaveText(["Assistant", "Assistant", "Turn ID"]);
      await expect(preview.locator("strong mark:visible")).toHaveCount(2);
      await search.fill(turns[1].id);
      await expect(only).toBeHidden();
      await expect(labels).toHaveCount(5);
      await search.fill("No such saved content");
      await expect(only).toBeHidden();
      await expect(select.locator("option")).toHaveCount(0);
      await search.fill("review [a] <draft>");
      await expect(only).toBeChecked();
      await expect(select).toHaveValue(turns[1].id);
      await hit(dialog.getByRole("button", { name: "Roll back before this turn…" }));
      const confirm = page.getByRole("dialog", { name: "Roll back session?", exact: true });
      await expect(confirm).toContainText("Read the build report");
      await hit(confirm.getByRole("button", { name: "Cancel" }));
      assert.deepEqual(calls, []);
      assert.deepEqual(errors, []);
      return;
    }
    if (action === "full-text") {
      await select.selectOption(turns[1].id);
      await search.fill(turns[0].id);
      await expect(select).toHaveValue(turns[0].id);
      await search.fill("");
      await expect(select).toHaveValue(turns[0].id);
      await search.fill(turns[0].id.slice(0, -2));
      await select.selectOption(turns[1].id);
      await search.fill("No matching recovery item");
      await expect(select.locator("option")).toHaveCount(0);
      await search.fill("");
      await expect(select).toHaveValue(turns[1].id);
      assert.deepEqual(calls, []);
      const prompt = dialog.getByRole("group", { name: "You", exact: true });
      const command = dialog.getByRole("group", { name: "Command", exact: true });
      const promptText = turns[1].items[0].content[0].text;
      const commandText = "read report\n" + turns[1].items[1].aggregatedOutput;
      const expand = (group) => group.getByRole("button", { name: "Show full text" });
      const collapse = (group) => group.getByRole("button", { name: "Show excerpt" });
      await expect(prompt.locator("pre")).not.toContainText("Last <entry>");
      await expect(expand(prompt)).toHaveAttribute("aria-expanded", "false");
      if (touch) assert((await expand(prompt).boundingBox()).height >= 44);
      await hit(expand(prompt));
      assert.equal(await prompt.locator("pre").textContent(), promptText);
      if (!touch) await expect(collapse(prompt)).toBeFocused();
      assert.equal(await prompt.locator("entry").count(), 0);
      await expect(collapse(prompt)).toHaveAttribute("aria-expanded", "true");
      await expect(expand(command)).toHaveAttribute("aria-expanded", "false");
      assert((await actionPositions(dialog)).visible);
      await hit(collapse(prompt));
      await expect(prompt.locator("pre")).not.toContainText("Last <entry>");
      await search.fill("Distinctive report");
      await expect(command.locator("mark")).toHaveText("Distinctive report");
      await hit(expand(command));
      assert.equal(await command.locator("pre").textContent(), commandText);
      const match = command.locator("mark");
      await expect(match).toHaveText("Distinctive report");
      await expect
        .poll(() =>
          match.evaluate((node) => {
            const box = node.getBoundingClientRect();
            const panel = document.getElementById("dialog-body").getBoundingClientRect();
            return box.bottom > panel.top && box.top < panel.bottom;
          }),
        )
        .toBe(true);
      await expect(search).toHaveValue("Distinctive report");
      await expect(select).toHaveValue(turns[1].id);
      await expect(
        command.getByRole("button", { name: "Next match" }),
      ).toHaveCount(0);
      await search.fill("EARLIER OUTPUT");
      await hit(expand(command));
      const matches = command.getByRole("group", {
        name: "Search matches (Command)",
      });
      const position = matches.getByRole("status");
      const previous = matches.getByRole("button", { name: "Previous match" });
      const next = matches.getByRole("button", { name: "Next match" });
      const fullText = command.getByRole("region", {
        name: "Full text (Command)",
      });
      await expect(position).toHaveText("1 of 200");
      if (touch && width === 390) {
        await page.setViewportSize({ width: 568, height: 320 });
        await expect
          .poll(() =>
            command.evaluate(
              (group) =>
                group.getBoundingClientRect().height <=
                document.getElementById("dialog-body").clientHeight + 1,
            ),
          )
          .toBe(true);
      }
      await hit(previous);
      await expect(position).toHaveText("200 of 200");
      await expect(fullText.locator("mark")).toHaveText("Earlier output");
      assert.equal(
        await fullText
          .locator("mark")
          .evaluate((mark) => mark.previousSibling.textContent.length),
        commandText.lastIndexOf("Earlier output"),
      );
      assert.equal(await fullText.textContent(), commandText);
      const layout = await fullText.evaluate((pre) => {
        const box = pre.getBoundingClientRect(),
          panel = document
            .getElementById("dialog-body")
            .getBoundingClientRect(),
          hit = pre.querySelector("mark").getBoundingClientRect();
        return {
          scroll: pre.scrollTop,
          maxScroll: pre.scrollHeight - pre.clientHeight,
          top: Math.max(box.top, panel.top),
          bottom: Math.min(box.bottom, panel.bottom),
          hitTop: hit.top,
          hitBottom: hit.bottom,
        };
      });
      assert(
        layout.scroll > 0 &&
          layout.hitTop >= layout.top - 1 &&
          layout.hitBottom <= layout.bottom + 1,
        JSON.stringify({ width, height, layout }),
      );
      await hit(next);
      await expect(position).toHaveText("1 of 200");
      await hit(next);
      await expect(position).toHaveText("2 of 200");
      await expect(select).toHaveValue(turns[1].id);
      await hit(collapse(command));
      await expect(matches).toHaveCount(0);
      await expect(search).toHaveValue("EARLIER OUTPUT");
      await search.fill("notice");
      const shortReply = dialog
        .locator(".recovery-preview pre")
        .filter({ hasText: "Notice one. NOTICE two." });
      await expect(shortReply.locator("mark")).toHaveText(["Notice", "NOTICE"]);
      await expect(
        dialog.getByRole("button", { name: "Next match" }),
      ).toHaveCount(0);
      assert.deepEqual(calls, []);
      await search.fill("");
      await select.selectOption(turns[2].id);
      await expect(dialog.getByRole("button", { name: "Show full text" })).toHaveCount(0);
      await select.selectOption(turns[1].id);
      await expect(expand(prompt)).toHaveAttribute("aria-expanded", "false");
      await hit(expand(prompt));
      await hit(dialog.getByRole("button", { name: "Fork before this turn" }));
      await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(child);
      assert.deepEqual(sessions.get(child), [turns[0]]);
      assert.equal(sessions.get(parent).length, 3);
      assert.equal(calls.length, 1);
      assert.deepEqual(errors, []);
      return;
    }
    if (action === "layout") {
      const initial = await actionPositions(dialog);
      assert(initial.visible && initial.title);
      if (touch) assert(initial.minTarget >= 44);
      await search.fill("distinctive report");
      await expect(select).toHaveValue(turns[1].id);
      if (width === 390) {
        await page.setViewportSize({ width, height: 360 });
        await expect(search).toBeFocused();
      }
      assert((await actionPositions(dialog)).visible);
      await search.fill("");
      await expect(select).toHaveValue(turns[1].id);
      const before = await actionPositions(dialog);
      await dialog
        .getByRole("button", { name: "View full turn in conversation" })
        .scrollIntoViewIfNeeded();
      const after = await actionPositions(dialog);
      assert(
        after.visible &&
          after.title &&
          after.body > before.body &&
          after.outer === before.outer,
      );
      assert(Math.abs(after.footer - before.footer) <= 1);
      const rollback = dialog.getByRole("button", {
        name: "Roll back before this turn…",
      });
      if (touch) {
        const rect = await rollback.boundingBox();
        await page.touchscreen.tap(
          rect.x + rect.width / 2,
          rect.y + rect.height / 2,
        );
      } else await rollback.press("Enter");
      const confirm = page.getByRole("dialog", { name: "Roll back session?" });
      await expect(confirm.locator(".checkpoint-quote")).toContainText(
        "Review the next entry",
      );
      const waiting = await actionPositions(confirm);
      assert(waiting.visible && waiting.title);
      await confirm.getByRole("checkbox").scrollIntoViewIfNeeded();
      const reviewed = await actionPositions(confirm);
      assert(
        reviewed.body > waiting.body &&
          reviewed.visible &&
          reviewed.title &&
          reviewed.outer === waiting.outer,
        JSON.stringify({width,height,waiting,reviewed}),
      );
      assert(Math.abs(reviewed.footer - waiting.footer) <= 1);
      await hit(confirm.getByRole("button", { name: "Cancel" }));
      assert.deepEqual(calls, []);
      return;
    }
    if (action === "popout") {
      const main = dialog.getByRole("link", { name: "Open in main console" });
      await expect(main).toHaveAttribute("href", origin + "/?thread=" + parent);
      await main.click();
      await expect
        .poll(() => new URL(page.url()).searchParams.get("view"))
        .toBe(null);
      await hit(open);
      await expect(
        dialog.getByRole("button", { name: "Fork before this turn" }),
      ).toBeVisible();
      assert.deepEqual(calls, []);
      assert.deepEqual(errors, []);
      return;
    }
    if (action === "details") {
      await expect(dialog).toContainText("input[2]");
      await expect(dialog).toContainText(
        "A previously included item is unavailable.",
      );
      await search.fill("distinctive tool response");
      await expect(select).toHaveValue(turns[1].id);
      await expect(dialog.locator(".recovery-preview mark")).toHaveText(
        "distinctive tool response",
      );
      await hit(dialog.getByRole("button", { name: "Cancel" }));
      assert.deepEqual(calls, []);
      assert.deepEqual(errors, []);
      return;
    }
    await expect(dialog).toContainText("did not identify a specific message");
    await expect(dialog.locator("option:checked")).toContainText(
      "Reported here",
    );
    await search.fill("distinctive report");
    await expect(select).toHaveValue(turns[1].id);
    await expect(dialog.locator(".recovery-preview mark")).toHaveText(
      /distinctive report/i,
    );
    await search.fill("");
    await expect(select).toHaveValue(turns[1].id);
    if (action === "tool-only") {
      await hit(
        dialog.getByRole("button", { name: "Roll back before this turn…" }),
      );
      const confirm = page.getByRole("dialog", { name: "Roll back session?" });
      await expect(confirm).toContainText(turns[1].id);
      await expect(confirm.getByRole("checkbox")).toHaveCount(0);
      await hit(
        confirm.getByRole("button", { name: "Roll back session", exact: true }),
      );
      await expect.poll(() => calls.length).toBe(1);
      assert.deepEqual(sessions.get(parent), [turns[0]]);
    } else if (action === "first") {
      await hit(dialog.getByRole("button", { name: "Load earlier turns" }));
      earlier.resolve();
      await select.selectOption(turns[0].id);
      await hit(dialog.getByRole("button", { name: "Fork before this turn" }));
      await expect
        .poll(() => new URL(page.url()).searchParams.get("thread"))
        .toBe(child);
      assert.deepEqual(sessions.get(child), []);
      assert.equal(sessions.get(parent).length, 3);
    } else if (action === "fork") {
      await hit(
        dialog.getByRole("button", { name: "View full turn in conversation" }),
      );
      await expect(dialog).toBeHidden();
      await expect(
        page.locator('[data-turn-start="' + turns[1].id + '"]'),
      ).toBeFocused();
      await expect(page.locator("#full-history")).toBeHidden();
      await hit(open);
      await select.selectOption(turns[1].id);
      await hit(dialog.getByRole("button", { name: "Fork before this turn" }));
      await expect
        .poll(() => new URL(page.url()).searchParams.get("thread"))
        .toBe(child);
      assert.deepEqual(sessions.get(child), [turns[0]]);
      assert.equal(sessions.get(parent).length, 3);
    } else {
      await hit(
        dialog.getByRole("button", { name: "Roll back before this turn…" }),
      );
      const confirm = page.getByRole("dialog", { name: "Roll back session?" });
      await expect(confirm).toContainText("Read the build report");
      assert.deepEqual(calls, []);
      await hit(confirm.getByRole("button", { name: "Cancel" }));
      assert.equal(sessions.get(parent).length, 3);
      socket.send(
        JSON.stringify({
          method: "error",
          params: {
            threadId: parent,
            turnId: turns[2].id,
            willRetry: false,
            error: { message: raw },
          },
        }),
      );
      const notice = page.locator("#notice");
      await expect(
        notice.getByRole("button", { name: "Review history" }),
      ).toBeVisible();
      await hit(notice.getByRole("button", { name: "Review history" }));
      await search.fill("Distinctive report");
      await expect(select).toHaveValue(turns[1].id);
      await search.press("Enter");
      await expect(search).toBeFocused();
      await expect(dialog).toBeVisible();
      assert.deepEqual(calls, []);
      assert.equal(sessions.get(parent).length, 3);
      await hit(
        dialog.getByRole("button", { name: "Roll back before this turn…" }),
      );
      await hit(
        confirm.getByRole("button", { name: "Roll back session", exact: true }),
      );
      await expect.poll(() => calls.length).toBe(1);
      assert.deepEqual(sessions.get(parent), [turns[0]]);
      assert(!sessions.has(child));
    }
    assert.equal(calls.length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1200, 390])
      for (const action of [
        "item-filter",
        "blocked-run",
        "fork",
        "rollback",
        "first",
        "details",
        "menu",
        "tool-only",
        "full-text",
        "popout",
      ])
        await check(b, width, action);
    await check(b, 568, "full-text", 320, true);
    for (const [width, height, touch] of [
      [1200, 800, false],
      [390, 790, true],
      [320, 640, true],
      [568, 320, true],
    ])
      await check(b, width, "layout", height, touch);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
