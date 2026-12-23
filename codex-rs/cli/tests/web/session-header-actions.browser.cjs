const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const [first, second, forked] = ids;
function server(acceptsInput = true) {
  const sessions = ids.map((id, i) => ({
    id,
    name: ["First session", "Second session", "Forked session"][i],
    cwd: "/workspace/sample",
    updatedAt: 3 - i,
    historyMode: "paginated",
    canAcceptDirectInput: acceptsInput,
    status: { type: "idle" },
  }));
  const mutations = [];
  let socket,
    listed = [first, second],
    pin = null;
  return {
    mutations,
    disconnect: () => socket.close(),
    notify: (method, params) => socket.send(JSON.stringify({ method, params })),
    handle({ peer, id, method, params }) {
      socket = peer;
      let result;
      const target = sessions.find((row) => row.id === params?.threadId);
      if (method === "thread/list") {
        const data = params.sourceKinds?.length
          ? []
          : sessions.filter(
              (row) =>
                listed.includes(row.id) &&
                (!params.sectionId || row.id === pin),
            );
        result = { data, nextCursor: null };
      } else if (method === "thread/resume" || method === "thread/read") {
        result = {
          thread: { ...target },
          initialTurnsPage: {
            data: [
              {
                id: `turn-${target.id}`,
                status: "completed",
                items: [
                  {
                    id: "progress",
                    type: "agentMessage",
                    phase: "commentary",
                    text: "Reading the notes.",
                  },
                  {
                    id: "reply",
                    type: "agentMessage",
                    text: "Synthetic conversation text",
                  },
                ],
              },
            ],
            nextCursor: null,
          },
        };
      } else if (
        [
          "thread/section/move",
          "thread/name/set",
          "thread/fork",
          "thread/archive",
        ].includes(method)
      ) {
        mutations.push({ method, params });
        result = {};
        if (method === "thread/section/move")
          pin = params.sectionId ? target.id : null;
        else if (method === "thread/name/set") target.name = params.name;
        else if (method === "thread/fork") {
          listed.push(forked);
          result = { thread: sessions[2] };
        } else listed = listed.filter((id) => id !== target.id);
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    },
  };
}
async function readOnlyHeaders(browser) {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage(),
      rpc = server(false);
    await fixture(ids, rpc.handle)(p);
    await p.goto(`${origin}/?thread=${first}#token=test`);
    await p
      .locator("#messages")
      .getByText("Synthetic conversation text", { exact: true })
      .waitFor();
    assert(await p.locator("#message").isDisabled());
    const control = p.locator("#rename-title");
    await control.click();
    const dialog = p.getByRole("dialog", {
      name: "Rename session",
      exact: true,
    });
    await dialog.getByRole("textbox").fill("Named from catalog");
    await dialog
      .getByRole("button", { name: "Save name", exact: true })
      .click();
    await p
      .locator("#conversation-title")
      .getByText("Named from catalog", { exact: true })
      .waitFor();
    await p.goto(`${origin}/?thread=${first}&view=session#token=test`);
    await p
      .locator("#messages")
      .getByText("Synthetic conversation text", { exact: true })
      .waitFor();
    assert(await control.isDisabled());
    assert.deepEqual(
      rpc.mutations.map(({ method, params }) => [method, params.threadId]),
      [["thread/name/set", first]],
    );
  } finally {
    await ctx.close();
  }
}
const trigger = (p) => p.locator("#thread-actions");
const menu = (p) => p.locator("#thread-actions-menu");
const item = (p, name) => menu(p).getByRole("menuitem", { name, exact: true });
const row = (p, id) => p.locator(`.session-row[data-thread-id="${id}"]`);
async function focus(p, name) {
  await p.waitForFunction(
    (name) => document.activeElement?.textContent.trim() === name,
    name,
  );
}
async function titleAction(page, mobile) {
  const control = page
    .locator("header")
    .getByRole("button", { name: "Rename session", exact: true });
  await control.waitFor();
  assert.equal(await control.getAttribute("id"), "rename-title");
  const g = await control.evaluate((button) => {
    const heading = document.getElementById("conversation-title"),
      range = new Range();
    range.selectNodeContents(heading);
    const h = heading.getBoundingClientRect(),
      r = range.getBoundingClientRect(),
      b = button.getBoundingClientRect();
    return {
      textEnd:
        range.getClientRects().length === 1
          ? Math.min(r.right, h.right)
          : h.right,
      top: h.top,
      bottom: h.bottom,
      x: b.left,
      right: b.right,
      y: b.top,
      buttonBottom: b.bottom,
      width: b.width,
      height: b.height,
      viewport: innerWidth,
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  assert(
    g.x >= g.textEnd - 1 && g.x - g.textEnd <= 16,
    `The pencil follows the visible title ${JSON.stringify(g)}`,
  );
  assert(g.y < g.bottom && g.buttonBottom > g.top);
  assert(g.right <= g.viewport + 1 && !g.overflow);
  if (mobile) assert(g.height >= 44 && g.width >= 44);
  return control;
}
async function geometry(p) {
  const { opener, dropdown, vw, vh } = await p.evaluate(() => {
    const rect = (id) => {
      const { top, right, bottom, left, width } = document
        .getElementById(id)
        .getBoundingClientRect();
      return { top, right, bottom, left, width };
    };
    return {
      opener: rect("thread-actions"),
      dropdown: rect("thread-actions-menu"),
      vw: innerWidth,
      vh: innerHeight,
    };
  });
  assert(
    Math.abs(Math.min(opener.right, vw - 4) - dropdown.right) <= 1,
    `Align the menu to the button within the viewport (${opener.right}, ${dropdown.right}, ${vw})`,
  );
  assert(
    dropdown.top >= opener.bottom && dropdown.top - opener.bottom <= 12,
    "Place the menu directly below the button",
  );
  assert(dropdown.left >= 0 && dropdown.right <= vw && dropdown.bottom <= vh);
}
async function verifyRowKeys(browser, mobile) {
  const p = await browser.newPage({
    viewport: { width: mobile ? 320 : 1280, height: 750 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const rpc = server();
    await fixture(ids, rpc.handle)(p);
    await p.goto(origin + "/#token=test");
    const target = row(p, first),
      actions = p.locator("#row-menu");
    const open = async () => {
      if (mobile) await p.locator(`#session-entry-${first} .row-more`).tap();
      else await target.press("Shift+F10");
      await actions.waitFor();
    };
    const label = () =>
      actions
        .locator(":focus")
        .evaluate(
          (el) => el.getAttribute("aria-label") || el.textContent.trim(),
        );
    const typed = async (keys, expected) => {
      await p.keyboard.type(keys);
      assert.equal(
        await label(),
        expected,
        `Typing ${keys} should focus ${expected}`,
      );
    };
    await open();
    await typed("ar", "Archive");
    await p.keyboard.press("Home");
    await typed("a", "Amber");
    await p.keyboard.down("Shift");
    await p.keyboard.press("R");
    await p.keyboard.up("Shift");
    assert.equal(await label(), "Archive");
    assert.equal(await p.locator("dialog[open]").count(), 0);
    const visible = await actions.locator(":focus").evaluate((el) => {
      const b = el.getBoundingClientRect();
      return (
        el.matches(":focus-visible") &&
        el.contains(
          document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
        )
      );
    });
    assert(visible, "Typing should bring the focused command into view");
    await p.keyboard.press("Escape");
    await open();
    await typed("r", "Rename");
    await typed("c", "Copy session link");
    await typed("c", "Copy working directory");
    await typed("c", "Copy ID");
    await typed("c", "Copy session link");
    await typed("f", "Filter to this directory");
    await p.keyboard.press("Home");
    await typed("a", "Amber");
    await typed("a", "Archive");
    await typed("a", "Amber");
    await p.keyboard.press("Escape");
    await open();
    // Keep the prefix clock still while the native notification crosses the browser boundary.
    await p.evaluate(() => {
      const now = performance.now();
      Object.defineProperty(performance, "now", {
        configurable: true,
        value: () => now,
      });
    });
    await typed("c", "Copy session link");
    await p.keyboard.press("o");
    rpc.notify("thread/project/updated", {
      threadId: first,
      projectId: "sample-project",
    });
    await p.waitForFunction(
      () => document.querySelector('#row-menu [data-action="browse-project"]'),
      null,
      { polling: 10 },
    );
    await p.keyboard.press("p");
    await p.evaluate(() => {
      delete performance.now;
    });
    assert.equal(await label(), "Copy session link");
    assert(
      await actions.locator(":focus").evaluate((el) => {
        for (const flags of [
          { isComposing: true },
          { keyCode: 229 },
          { ctrlKey: true },
          { altKey: true },
          { metaKey: true },
        ]) {
          const event = new KeyboardEvent("keydown", {
            key: "a",
            bubbles: true,
            cancelable: true,
            ...flags,
          });
          if (!el.dispatchEvent(event) || document.activeElement !== el)
            return false;
        }
        return true;
      }),
      "Composing keys and modifier shortcuts stay with their owner",
    );
    for (const activation of ["Space", "Enter"]) {
      await typed("ren", "Rename");
      await p.keyboard.press(activation);
      const modal = p.getByRole("dialog", {
        name: "Rename session",
        exact: true,
      });
      await modal.waitFor();
      await p.keyboard.press("Escape");
      await modal.waitFor({ state: "hidden" });
      await open();
    }
    await p.keyboard.press("Escape");
    assert.deepEqual(rpc.mutations, []);
  } finally {
    await p.close();
  }
}
async function verify(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: mobile ? 715 : 850 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const p = await ctx.newPage(),
      rpc = server(),
      errs = [];
    p.on("pageerror", (e) => errs.push(e.message));
    await fixture(ids, rpc.handle)(p);
    await p.goto(`${origin}/?thread=${first}#token=test`);
    await p
      .locator("#conversation-title")
      .getByText("First session", { exact: true })
      .waitFor();
    const button = trigger(p),
      panel = menu(p);
    const quiet = await p.evaluateHandle(() => {
      let writes = 0;
      const monitor = new MutationObserver((records) => { writes += records.length; });
      monitor.observe(document.querySelector("#thread-actions-menu"), { subtree: true, attributes: true });
      for (const id of ["conversation-empty", "child-agents-more", "child-progress", "child-outcomes", "queued-count"])
        monitor.observe(document.getElementById(id), { childList: true });
      return () => {
        monitor.disconnect();
        return writes;
      };
    });
    rpc.notify("item/agentMessage/delta", { threadId: first, turnId: `turn-${first}`, itemId: "reply", delta: " More notes." });
    await p.locator('[data-item-id="reply"]').getByText(/More notes\./).waitFor();
    assert.equal(await quiet.evaluate(count => count()), 0, "An incoming reply leaves the closed menu and unchanged labels alone");
    const pencil = await titleAction(p, mobile);
    const rename = p.getByRole("dialog", {
      name: "Rename session",
      exact: true,
    });
    const field = rename.getByRole("textbox", {
      name: "Session name",
      exact: true,
    });
    const draft = p.locator("#message");
    await draft.fill("Keep the unsent message");
    if (mobile) await pencil.tap();
    else await pencil.press("Enter");
    await rename.waitFor();
    assert.equal(await field.inputValue(), "First session");
    assert.deepEqual(
      await field.evaluate((n) => [
        document.activeElement === n,
        n.selectionStart,
        n.selectionEnd,
      ]),
      [true, 0, "First session".length],
    );
    await field.fill("Discarded rename");
    await p.keyboard.press("Escape");
    await rename.waitFor({ state: "hidden" });
    assert(await pencil.evaluate((n) => n === document.activeElement));
    assert.equal(await draft.inputValue(), "Keep the unsent message");
    assert.deepEqual(rpc.mutations, []);
    assert.equal(await button.getAttribute("aria-haspopup"), "menu");
    assert.equal(
      await button.getAttribute("aria-controls"),
      "thread-actions-menu",
    );
    assert.equal(await button.getAttribute("aria-expanded"), "false");
    const activate = (loc) => (mobile ? loc.tap() : loc.click());
    const open = async () => {
      await activate(button);
      await panel.waitFor();
    };
    const closed = async () => {
      await panel.waitFor({ state: "hidden" });
      assert.equal(await button.getAttribute("aria-expanded"), "false");
    };
    await open();
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    assert.equal(await panel.getAttribute("role"), "menu");
    const answersOnly = panel.getByRole("menuitemcheckbox", {
      name: "Answers only",
      exact: true,
    });
    const checkmark = () => answersOnly.evaluate((node) => getComputedStyle(node, "::after").content);
    const fullHistory = p.getByRole("button", { name: "Show full history", exact: true });
    const progress = p.locator('#messages [data-item-id="progress"]');
    assert.deepEqual(await panel.getByRole("menuitem").or(answersOnly).allInnerTexts(), [
      "Pin",
      "Rename",
      "Copy session link",
      "Export conversation",
      "Turn outline",
      "Previous answer",
      "Next answer",
      "Answers only",
      "Terminal",
      "Background commands",
      "Review recovery points…",
      "Fork",
      "Continue in another directory…",
      "Archive",
    ]);
    assert.equal(await p.locator("dialog[open]").count(), 0);
    assert.equal(await panel.getByText("Cancel", { exact: true }).count(), 0);
    await geometry(p);
    assert.equal(await answersOnly.isChecked(), false);
    assert.equal(await checkmark(), "none");
    await p.keyboard.type("next");
    await focus(p, "Next answer");
    await p.keyboard.press("ArrowDown");
    await focus(p, "Answers only");
    if (mobile) await answersOnly.tap();
    else await p.keyboard.press("Space");
    await closed();
    await fullHistory.waitFor();
    assert(await progress.isHidden());
    await open();
    assert(await answersOnly.isChecked());
    assert.notEqual(await checkmark(), "none");
    await p.keyboard.type("ans");
    await focus(p, "Answers only");
    await p.keyboard.press("Enter");
    await closed();
    await progress.waitFor();
    assert(await fullHistory.isHidden());
    await open();
    const outline = panel.getByRole("menuitem", { name: "Turn outline" });
    if (mobile) await outline.tap();
    else {
      await p.keyboard.type("tu");
      await focus(p, "Turn outline");
      await p.keyboard.press("Enter");
    }
    const outlineDialog = p.getByRole("dialog", {
      name: "Turn outline",
      exact: true,
    });
    await outlineDialog.getByRole("listbox").getByRole("option").waitFor();
    await p.keyboard.press("Escape");
    await outlineDialog.waitFor({ state: "hidden" });
    assert(await button.evaluate((el) => document.activeElement === el));
    assert.equal(await draft.inputValue(), "Keep the unsent message");
    assert.deepEqual(rpc.mutations, []);
    for (const [key, initial] of [
      ["Enter", "Pin"],
      ["Space", "Pin"],
      ["ArrowDown", "Pin"],
      ["ArrowUp", "Archive"],
    ]) {
      await button.press(key);
      await panel.waitFor();
      await focus(p, initial);
      await p.keyboard.press("End");
      await focus(p, "Archive");
      await p.keyboard.press("ArrowDown");
      await focus(p, "Pin");
      await p.keyboard.press("ArrowDown");
      await focus(p, "Rename");
      await p.keyboard.press("Home");
      await focus(p, "Pin");
      await p.keyboard.press("ArrowUp");
      await focus(p, "Archive");
      await p.keyboard.press("Escape");
      await closed();
      assert(await button.evaluate((n) => n === document.activeElement));
    }
    await button.press("ArrowDown");
    await p.keyboard.press("r");
    await focus(p, "Rename");
    await p.keyboard.press("c");
    await focus(p, "Copy session link");
    await p.keyboard.press("f");
    await focus(p, "Fork");
    await p.keyboard.press("Escape");
    await closed();
    await open();
    if (mobile) {
      const box = await draft.boundingBox();
      const dropdown = await panel.boundingBox();
      assert(
        dropdown.y + dropdown.height <= box.y,
        "Keep the draft visible below the open menu",
      );
      await draft.tap();
    } else await draft.click();
    await closed();
    assert(
      await p.locator("#message").evaluate((n) => n === document.activeElement),
    );
    await button.press("ArrowDown");
    await p.keyboard.press("ArrowDown");
    await focus(p, "Rename");
    rpc.notify("thread/name/updated", {
      threadId: first,
      threadName: "First, refreshed",
    });
    await p
      .locator("#conversation-title")
      .getByText("First, refreshed", { exact: true })
      .waitFor();
    await focus(p, "Rename");
    await p.keyboard.press("Tab");
    await closed();
    if (!mobile) {
      await open();
      await row(p, second).click();
      await closed();
      await p
        .locator("#conversation-title")
        .getByText("Second session", { exact: true })
        .waitFor();
      assert.deepEqual(rpc.mutations, []);
      await row(p, first).click();
    }
    await open();
    await p.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert(await panel.isVisible());
    const pin = item(p, "Pin");
    await pin.hover();
    await p.mouse.down();
    // Focus changes before release must preserve the pressed action.
    await p.locator("#conversation-title").focus();
    assert(await panel.isVisible());
    await p.mouse.up();
    await closed();
    await open();
    await item(p, "Unpin").waitFor();
    await item(p, "Unpin").hover();
    await p.mouse.down();
    await draft.hover();
    await p.mouse.up();
    if (await panel.isVisible()) await p.keyboard.press("Escape");
    assert.equal(rpc.mutations.length, 1);
    await open();
    await p.evaluate(() =>
      window.addEventListener(
        "click",
        (event) => event.stopImmediatePropagation(),
        {
          capture: true,
          once: true,
        },
      ),
    );
    await activate(item(p, "Unpin"));
    await p.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await draft.focus();
    await closed();
    assert.equal(rpc.mutations.length, 1);
    await open();
    await activate(item(p, "Unpin"));
    await closed();
    await open();
    await activate(item(p, "Rename"));
    await rename.waitFor();
    await activate(rename.getByRole("button", { name: "Cancel", exact: true }));
    await rename.waitFor({ state: "hidden" });
    if (mobile) await pencil.tap();
    else await pencil.press("Space");
    await rename.waitFor();
    await closed();
    const longName = "A renamed session with a long descriptive title "
      .repeat(5)
      .trim();
    await field.fill(longName);
    rpc.notify("thread/name/updated", {
      threadId: second,
      threadName: "Another session changed",
    });
    assert.equal(await field.inputValue(), longName);
    await activate(
      rename.getByRole("button", { name: "Save name", exact: true }),
    );
    await rename.waitFor({ state: "hidden" });
    await p
      .locator("#conversation-title")
      .getByText(longName, { exact: true })
      .waitFor();
    assert.equal(await draft.inputValue(), "Keep the unsent message");
    await titleAction(p, mobile);
    assert.equal(
      rpc.mutations.find((m) => m.method === "thread/name/set").params.name,
      longName,
    );
    await open();
    await activate(item(p, "Archive"));
    const archive = p.getByRole("dialog", {
      name: "Archive session?",
      exact: true,
    });
    await archive.waitFor();
    await archive.getByRole("button", { name: "Cancel", exact: true }).click();
    assert(!rpc.mutations.some((m) => m.method === "thread/archive"));
    await open();
    await activate(item(p, "Fork"));
    await closed();
    await p.waitForFunction(
      (id) => new URL(location.href).searchParams.get("thread") === id,
      forked,
    );
    await p
      .locator("#conversation-title")
      .getByText("Forked session", { exact: true })
      .waitFor();
    await open();
    await activate(item(p, "Archive"));
    await archive.waitFor();
    await activate(
      archive.getByRole("button", { name: "Archive", exact: true }),
    );
    await archive.waitFor({ state: "hidden" });
    await row(p, second).waitFor();
    assert.deepEqual(
      rpc.mutations.map((m) => [m.method, m.params.threadId]),
      [
        ["thread/section/move", first],
        ["thread/section/move", first],
        ["thread/name/set", first],
        ["thread/fork", first],
        ["thread/archive", forked],
      ],
    );
    if (!mobile) {
      await row(p, second).click({ button: "right" });
      await p
        .locator("#row-menu")
        .getByRole("menuitem", { name: "Copy ID", exact: true })
        .waitFor();
      assert(!(await panel.isVisible()));
      await p.keyboard.press("Escape");
    }
    await activate(row(p, second));
    await open();
    await activate(answersOnly);
    await fullHistory.waitFor();
    await open();
    rpc.disconnect();
    await closed();
    assert(await button.isDisabled());
    assert(!(await pencil.isVisible()) || (await pencil.isDisabled()));
    await activate(fullHistory);
    await progress.waitFor();
    assert(await fullHistory.isHidden());
    assert.deepEqual(errs, []);
    const diff = new URL(
      origin + `/?thread=${second}&view=diff&diff=#token=test`,
    );
    await p.goto(diff.href);
    await p.locator("#diff-panel[open]").waitFor();
    assert(!(await trigger(p).isVisible()));
    assert(!(await menu(p).isVisible()));
    assert(!(await pencil.isVisible()));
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
    for (const mobile of [false, true]) {
      await verify(b, mobile);
      await verifyRowKeys(b, mobile);
    }
    await readOnlyHeaders(b);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
