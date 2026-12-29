const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { mockPreferences } = require("./preferences.browser.cjs");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [main, side, missing] = [1, 2, 3].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);

async function editName(page) {
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Preferences", exact: true });
  const header = dialog.locator("#header-preferences");
  if (!(await header.evaluate((node) => node.open)))
    await header.locator("summary").click();
  return {
    input: dialog.getByRole("textbox", {
      name: "Installation name",
      exact: true,
    }),
    finish: async (label) => {
      await dialog.getByRole("button", { name: label, exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    },
  };
}

async function multilineTitle(browser) {
  const page = await browser.newPage();
  const name = "Launch\n  plan\tfor Friday";
  let socket;
  try {
    await fixture([main], ({ peer, method, id }) => {
      socket = peer;
      if (method !== "thread/read" && method !== "thread/resume") return false;
      peer.send(JSON.stringify({ id, result: {
        thread: { id: main, name, cwd: "/project", historyMode: "paginated", status: { type: "idle" } },
        initialTurnsPage: { data: [], nextCursor: null },
      } }));
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + main + "#token=test");
    const heading = page.locator("#conversation-title");
    await page.waitForFunction(text => document.title === text, "Launch plan for Friday · Codex");
    assert.equal(await heading.textContent(), name);
    await page.evaluate(() => {
      window.titleWrites = 0;
      new MutationObserver(records => { window.titleWrites += records.length; })
        .observe(document.querySelector("title"), { subtree: true, characterData: true, childList: true });
    });
    for (const flag of ["waitingOnApproval", "waitingOnUserInput", "waitingOnApproval"]) {
      socket.send(JSON.stringify({ method: "thread/status/changed", params: {
        threadId: main, status: { type: "active", activeFlags: [flag] },
      } }));
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    }
    assert.equal(await page.evaluate(() => window.titleWrites), 0);
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: main, threadName: "New title" } }));
    await page.waitForFunction(() => document.title === "New title · Codex");
    assert.equal(await heading.textContent(), "New title");
  } finally { await page.close(); }
}

async function verify(browser) {
  const desktop = await browser.newContext({
    viewport: { width: 1300, height: 820 },
  });
  const phone = await browser.newContext({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  const host = mockPreferences();
  const serve = fixture([main], (frame) => {
    if (host.handle(frame)) return true;
    const { peer, id, method, params } = frame;
    let result;
    if (
      ["thread/read", "thread/resume"].includes(method) &&
      params.threadId === missing
    ) {
      peer.send(
        JSON.stringify({
          id,
          error: { code: -32000, message: "Session missing" },
        }),
      );
      return true;
    } else if (method === "web/sideConversation/list") {
      result = {
        storage: "attached",
        chats: [{ id: side, name: "Side notes" }],
      };
    } else if (method === "web/sideConversation/open") {
      assert.equal(params.threadId, main);
      assert.equal(params.sideThreadId, side);
      result = { storage: "attached", threadId: side };
    } else if (
      ["thread/read", "thread/resume"].includes(method) &&
      params.threadId === side
    ) {
      result = {
        thread: {
          id: side,
          name: "Side notes",
          attachedToThreadId: main,
          forkedFromId: main,
          status: { type: "idle" },
          historyMode: "paginated",
        },
        initialTurnsPage: { data: [], nextCursor: null },
      };
    } else return false;
    peer.send(JSON.stringify({ id, result }));
    return true;
  });
  async function visit(context, query, title, selector, defaultLabel = "") {
    const page = await context.newPage();
    await serve(page);
    await page.goto(`${origin}/${query}#token=test`);
    return { page, title, selector, defaultLabel };
  }
  async function check({ page, title, selector, defaultLabel }, name = "") {
    const tabTitle = name ? `${name} · ${title}` : `${title} · Codex`;
    await page.waitForFunction((text) => document.title === text, tabTitle);
    if (!selector) return;
    const label = page.locator(selector);
    if (!name && !defaultLabel) {
      await label.waitFor({ state: "hidden" });
      return;
    }
    await label.waitFor();
    assert.equal(await label.textContent(), name || defaultLabel);
    assert.equal(await label.locator("b").count(), 0);
    const box = await label.boundingBox();
    assert(
      box.width > 0 &&
        box.x >= 0 &&
        box.x + box.width <= page.viewportSize().width + 1,
    );
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  }
  try {
    const session = `?thread=${main}`;
    const [catalog, mobileSession, ...others] = await Promise.all([
      visit(desktop, "", "Agents", "#brand-title", "Codex"),
      visit(phone, session, "Fixture 0", "#session-installation-name"),
      visit(
        desktop,
        `${session}&side=${side}`,
        "Side notes",
        "#brand-title",
        "Codex",
      ),
      visit(desktop, `${session}&view=session`, "Fixture 0", "#brand-title"),
      visit(
        phone,
        `${session}&view=diff&diff=`,
        "Diff · Fixture 0",
        "#diff-installation-name",
      ),
      visit(desktop, "?view=session&thread=" + missing, "Session unavailable"),
      visit(phone, "", "Agents", "#brand-title", "Codex"),
    ]);
    const surfaces = [catalog, mobileSession, ...others];
    const checkAll = (name) =>
      Promise.all(surfaces.map((surface) => check(surface, name)));
    await checkAll();
    const preview = await editName(catalog.page);
    assert.equal(await preview.input.inputValue(), "");
    await preview.input.fill("Draft name");
    await check(catalog, "Draft name");
    await check(mobileSession);
    await preview.finish("Cancel");
    await checkAll();
    assert.deepEqual(host.updates, []);

    const editor = await editName(catalog.page);
    await editor.input.fill("Workshop");
    await editor.finish("Save");
    await checkAll("Workshop");
    await mobileSession.page.reload();
    await check(mobileSession, "Workshop");

    const mobileEditor = await editName(mobileSession.page);
    assert.equal(await mobileEditor.input.inputValue(), "Workshop");
    const literal = `Workshop ${"M".repeat(38)} <b>east</b>`;
    await mobileEditor.input.fill(literal);
    await check(mobileSession, literal);
    await check(catalog, "Workshop");
    await mobileEditor.finish("Save");
    await checkAll(literal);
    const reset = await editName(catalog.page);
    await reset.input.fill("");
    await reset.finish("Save");
    await checkAll();
    assert.deepEqual(host.updates, [
      { installationName: "Workshop" },
      { installationName: literal },
      { installationName: "" },
    ]);
  } finally {
    await desktop.close();
    await phone.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    await verify(browser);
    await multilineTitle(browser);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
