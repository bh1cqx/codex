const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const [first, second, forked] = ids;
function server() {
  const sessions = ids.map((id, i) => ({
    id,
    name: ["First session", "Second session", "Forked session"][i],
    cwd: "/workspace/sample",
    updatedAt: 3 - i,
    historyMode: "paginated",
    canAcceptDirectInput: true,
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
    Math.abs(opener.right - dropdown.right) <= 1,
    "Align the menu to the button’s right edge",
  );
  assert(
    dropdown.top >= opener.bottom && dropdown.top - opener.bottom <= 12,
    "Place the menu directly below the button",
  );
  assert(dropdown.left >= 0 && dropdown.right <= vw && dropdown.bottom <= vh);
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
    assert.deepEqual(await panel.getByRole("menuitem").allInnerTexts(), [
      "Pin",
      "Rename",
      "Fork",
      "Archive",
    ]);
    assert.equal(await p.locator("dialog[open]").count(), 0);
    assert.equal(await panel.getByText("Cancel", { exact: true }).count(), 0);
    await geometry(p);
    await activate(button);
    await closed();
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
    await p.keyboard.press("f");
    await focus(p, "Fork");
    await p.keyboard.press("Escape");
    await closed();
    await open();
    await p.locator("#message").click();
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
    await activate(item(p, "Pin"));
    await closed();
    await open();
    await item(p, "Unpin").waitFor();
    await activate(item(p, "Unpin"));
    await closed();
    await open();
    await activate(item(p, "Rename"));
    const rename = p.getByRole("dialog", {
      name: "Rename session",
      exact: true,
    });
    await rename.waitFor();
    await closed();
    await rename.getByRole("textbox").fill("Renamed sample");
    await activate(
      rename.getByRole("button", { name: "Save name", exact: true }),
    );
    await rename.waitFor({ state: "hidden" });
    await p
      .locator("#conversation-title")
      .getByText("Renamed sample", { exact: true })
      .waitFor();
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
    rpc.disconnect();
    await closed();
    assert.deepEqual(errs, []);
    const diff = new URL(
      origin + `/?thread=${second}&view=diff&diff=#token=test`,
    );
    await p.goto(diff.href);
    await p.locator("#diff-panel[open]").waitFor();
    assert(!(await trigger(p).isVisible()));
    assert(!(await menu(p).isVisible()));
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mobile of [false, true]) await verify(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
