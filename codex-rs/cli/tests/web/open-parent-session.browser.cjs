const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [child, root, lookalike, parent] = [1, 2, 3, 4].map(id);
const spawn = (parentId) => ({
  subAgent: {
    thread_spawn: {
      parent_thread_id: parentId,
      depth: parentId === root ? 1 : 2,
    },
  },
});
const menuLabel = "Open parent session";

async function expandChild(page, missingParent = false) {
  for (const id of missingParent ? [parent] : [root, parent])
    await page.locator(`button[aria-controls="session-agent-children-${id}"]`).click();
}

function host({ readOnly, conflict, unavailable, holdInitialPage, version = "0.174.0" }) {
  const sessions = [child, root, lookalike, parent].map((threadId, i) => ({
    id: threadId,
    name: "Field report",
    cwd: "/workspace/reports",
    updatedAt: 1800000000 - i,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: !(readOnly && threadId === child),
    source:
      threadId === child
        ? spawn(parent)
        : threadId === parent
          ? spawn(root)
          : "cli",
  }));
  const calls = [];
  return {
    calls,
    sessions,
    setup: fixture([], ({ id: requestId, method, params, peer }) => {
      const send = (result) =>
        peer.send(JSON.stringify({ id: requestId, result }));
      if (method === "initialize") send({ userAgent: `codex/${version}` });
      else if (method === "web/preferences/get")
        send({ palette: "github", mobileFontSizes: { other: 24 } });
      else if (method === "thread/list") {
        const rows = sessions.filter((s) => {
          const kind = s.source?.subAgent ? "subAgent" : s.source;
          return (
            !params.sectionId &&
            !params.archived &&
            !(unavailable && s.id === parent) &&
            (!params.includedThreadIds ||
              params.includedThreadIds.includes(s.id)) &&
            (params.sourceKinds?.length
              ? params.sourceKinds.includes(kind)
              : kind === "cli")
          );
        });
        const reply = () => send({ data: rows, nextCursor: null });
        if (
          holdInitialPage &&
          !params.sourceKinds?.length &&
          !params.archived &&
          !params.sectionId &&
          !params.includedThreadIds &&
          !params.cursor
        ) {
          holdInitialPage(reply);
          holdInitialPage = null;
        } else reply();
      } else if (method === "thread/resume" || method === "thread/read") {
        const thread = sessions.find((s) => s.id === params.threadId);
        send({
          thread: {
            ...thread,
            ...(thread.id === child &&
              !readOnly && {
                parentThreadId: conflict ? root : parent,
              }),
          },
          initialTurnsPage: {
            data: [
              {
                id: `turn-${thread.id}`,
                status: "completed",
                items: [
                  {
                    id: `item-${thread.id}`,
                    type: "agentMessage",
                    text: `Notes for ${thread.id}`,
                  },
                ],
              },
            ],
            nextCursor: null,
          },
        });
      } else return false;
      calls.push({ method, params });
      return true;
    }),
  };
}

async function check(
  browser,
  {
    phone = false,
    readOnly = false,
    conflict = false,
    unavailable = false,
  } = {},
) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 760 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const api = host({ readOnly, conflict, unavailable });
  try {
    await api.setup(page);
    await page.goto(`${origin}/#token=test`);
    await expandChild(page, unavailable);
    const row = page.locator(`.session-row[data-thread-id="${child}"]`);
    if (phone) await row.tap();
    else await row.click();
    const content = (sessionId) =>
      page.locator(`[data-item-id="item-${sessionId}"]`);
    await content(child).first().waitFor();
    const draft = page.locator("#message");
    if (!readOnly) await draft.fill("Keep the child’s draft.");
    const click = (node) => (phone ? node.tap() : node.press("Enter"));
    const menu = page.locator("#thread-actions-menu");
    const action = menu.getByRole("menuitem", { name: menuLabel, exact: true });
    const composer = page.getByRole("button", {
      name: "Open parent",
      exact: true,
    });
    const before = api.calls.length;
    await click(page.locator("#thread-actions"));
    await menu.waitFor();
    if (conflict) {
      assert(await action.isHidden());
      assert(await composer.isHidden());
      return;
    }
    await assert.doesNotReject(
      action.waitFor(),
      "A saved agent should offer Open parent session",
    );
    assert(
      await menu
        .getByRole("menuitem", { name: "Open source session", exact: true })
        .isHidden(),
    );
    assert(
      !api.calls
        .slice(before)
        .some(
          ({ method, params }) =>
            method === "thread/list" &&
            params.includedThreadIds?.includes(parent),
        ),
    );
    if (readOnly) {
      await page.keyboard.press("Escape");
      assert(await draft.isDisabled());
      await click(composer);
    } else {
      assert(await composer.isHidden());
      await click(action);
    }
    if (unavailable) {
      await page.locator("#notice").waitFor();
      await content(child).first().waitFor();
      assert.equal(await draft.inputValue(), "Keep the child’s draft.");
      assert.equal(new URL(page.url()).searchParams.get("thread"), child);
      assert(
        !api.calls.some(
          ({ method, params }) =>
            method === "thread/resume" && params.threadId === parent,
        ),
      );
    } else {
      await content(parent).first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
      assert.deepEqual(
        api.calls
          .filter(({ method }) => method === "thread/resume")
          .map(({ params }) => params.threadId),
        [child, parent],
      );
      await page.goBack();
      await content(child).first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), child);
      if (!readOnly)
        await page.waitForFunction(
          () =>
            document.getElementById("message").value ===
            "Keep the child’s draft.",
        );
    }
    assert(
      api.calls
        .slice(before)
        .some(
          ({ method, params }) =>
            method === "thread/list" &&
            params.archived === false &&
            params.currentAccountOnly &&
            params.includedThreadIds?.length === 1 &&
            params.includedThreadIds[0] === parent,
        ),
    );
  } finally {
    await page.close();
  }
}

async function checkLoadingCatalog(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    const held = Promise.withResolvers();
    const api = host({ readOnly: true, holdInitialPage: held.resolve });
    await api.setup(page);
    await page.goto(`${origin}/?thread=${child}#token=test`);
    await page.locator(`[data-item-id="item-${child}"]`).first().waitFor();
    const release = await held.promise;
    const shortcut = page.getByRole("button", {
      name: "Open parent",
      exact: true,
    });
    await shortcut.click();
    assert.equal(new URL(page.url()).searchParams.get("thread"), child);
    assert(
      !api.calls.some(
        ({ method, params }) =>
          method === "thread/resume" && params.threadId === parent,
      ),
    );
    release();
    await page.locator(`[data-item-id="item-${parent}"]`).first().waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
    assert.deepEqual(
      api.calls
        .filter(({ method }) => method === "thread/resume")
        .map(({ params }) => params.threadId),
      [child, parent],
    );
  } finally {
    await page.close();
  }
}

async function fromCatalog(browser, phone) {
  const api = host({ version: phone ? "0.170.0" : "0.174.0" });
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  try {
    await api.setup(page);
    await page.goto(origin + "/#token=fixture");
    const entry = page.locator(`[id="session-entry-${child}"]`);
    const row = entry.locator(".session-row");
    const more = entry.locator(".row-more");
    const action = page.locator("#row-menu").getByRole("menuitem", { name: menuLabel, exact: true });
    async function menu() {
      if (phone) await more.tap();
      else await row.press("Shift+F10");
      await action.waitFor();
    }
    const activate = () => phone ? action.tap() : action.press("Enter");
    await expandChild(page);
    await menu();
    await activate();
    await page.waitForURL((url) => url.searchParams.get("thread") === parent);
    await page.locator(`[data-item-id="item-${parent}"]`).first().waitFor();
    assert.deepEqual(api.calls.filter((q) => q.method === "thread/resume").map((q) => q.params.threadId), [parent]);
    const draft = page.locator("#message");
    await draft.fill("Keep the parent draft.");
    await page.goBack();
    await page.waitForFunction((id) => document.activeElement?.dataset.threadId === id, child);
    await menu();
    // The displayed catalog still has the original relationship when the host changes it.
    api.sessions.find((t) => t.id === child).source = spawn(root);
    await activate();
    await page.getByText("The agent’s parent could not be verified. Refresh the session list.", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    assert.deepEqual(api.calls.filter((q) => q.method === "thread/resume").map((q) => q.params.threadId), [parent]);
    await page.locator(`[data-thread-id="${parent}"].session-row`).click();
    await page.waitForFunction(() => document.getElementById("message").value === "Keep the parent draft.");
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await check(browser);
      await check(browser, { phone: true });
      await check(browser, { phone: true, readOnly: true });
      await check(browser, { conflict: true });
      await check(browser, { unavailable: true });
      await checkLoadingCatalog(browser);
      await fromCatalog(browser, false);
      await fromCatalog(browser, true);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
