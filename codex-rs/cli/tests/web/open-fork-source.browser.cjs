const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const fork = id(1),
  source = id(131),
  lookalike = id(2);
const actionName = "Open source session";

function setup(
  page,
  {
    version = "0.174.0",
    recorded = source,
    archived = false,
    removed = false,
    holdResume,
    size = 14,
  } = {},
) {
  const sessions = Array.from({ length: 131 }, (_, i) => ({
    id: id(i + 1),
    name: i < 2 || id(i + 1) === source ? "Weekly report" : `Review ${i}`,
    cwd: "/work/reports",
    source: "cli",
    updatedAt: 1800000000 - i,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
    ephemeral: false,
  }));
  const calls = [];
  return fixture([], ({ id: requestId, method, peer, params }) => {
    const send = (result) =>
      peer.send(JSON.stringify({ id: requestId, result }));
    calls.push({ method, params });
    if (method === "initialize") send({ userAgent: `codex/${version}` });
    else if (method === "web/preferences/get")
      send({
        palette: "github",
        colorScheme: "light",
        desktopFontSizes: { other: size },
        mobileFontSizes: { other: size },
      });
    else if (method === "thread/list") {
      const all = sessions.filter(
        (s) =>
          !params.sectionId &&
          Boolean(params.archived) === (archived && s.id === source) &&
          (!params.includedThreadIds ||
            params.includedThreadIds.includes(s.id)) &&
          (!params.sourceKinds?.length ||
            params.sourceKinds.includes(s.source)),
      );
      const start = Number(params.cursor) || 0,
        end = start + params.limit;
      send({
        data: all.slice(start, end),
        nextCursor: end < all.length ? String(end) : null,
      });
    } else if (method === "thread/resume" || method === "thread/read") {
      if (removed && params.threadId === source) {
        peer.send(
          JSON.stringify({
            id: requestId,
            error: { code: -32602, message: "Source session was removed." },
          }),
        );
        return true;
      }
      const row = sessions.find((s) => s.id === params.threadId);
      const finish = () =>
        send({
          thread: {
            ...row,
            ...(row.id === fork && recorded ? { forkedFromId: recorded } : {}),
          },
          initialTurnsPage: {
            data: [
              {
                id: `turn-${row.id}`,
                status: "completed",
                itemsView: "full",
                items: [
                  {
                    id: `reply-${row.id}`,
                    type: "agentMessage",
                    phase: "final_answer",
                    text: row.id === fork ? "Fork notes" : "Original notes",
                  },
                ],
              },
            ],
            nextCursor: null,
          },
        });
      if (holdResume && method === "thread/resume" && row.id === source) {
        holdResume(finish);
        holdResume = null;
      } else finish();
    } else if (method === "thread/turns/list" || method === "thread/items/list")
      send({ data: [], nextCursor: null });
    else return false;
    return true;
  })(page).then(() => calls);
}

async function verify(
  browser,
  {
    phone = false,
    version,
    recorded,
    archived = false,
    removed = false,
    openPreferences = false,
    fixed = false,
  } = {},
) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 780 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  try {
    const held = Promise.withResolvers();
    const calls = await setup(page, {
      version,
      recorded,
      archived,
      removed,
      holdResume: openPreferences ? held.resolve : null,
      size: phone ? 24 : 14,
    });
    const activate = (node) => (phone ? node.tap() : node.press("Enter"));
    const item = page.getByRole("menuitem", { name: actionName, exact: true });
    await page.goto(
      `${origin}/?thread=${fork}${fixed ? "&view=session" : ""}#token=test`,
    );
    await page
      .locator("#conversation-title")
      .getByText("Weekly report", { exact: true })
      .waitFor();
    const draft = page.locator("#message");
    await draft.fill("Keep the fork draft.");
    const before = calls.length;
    const historyLength = await page.evaluate(() => history.length);
    await activate(page.locator("#thread-actions"));
    if (
      fixed ||
      recorded === null ||
      recorded === fork ||
      recorded === "not-a-session"
    ) {
      assert(await item.isHidden());
      return;
    }
    await assert.doesNotReject(
      item.waitFor(),
      "A saved fork should offer Open source session",
    );
    assert(
      !calls
        .slice(before)
        .some(
          ({ method, params }) =>
            method === "thread/list" &&
            (params.cursor || params.includedThreadIds?.includes(source)),
        ),
    );
    await activate(item);
    if (openPreferences) {
      const release = await held.promise;
      const dialog = page.getByRole("dialog", {
        name: "Preferences",
        exact: true,
      });
      await activate(
        page.getByRole("button", { name: "Preferences", exact: true }),
      );
      await dialog.waitFor();
      release();
      await page.waitForFunction(
        () =>
          !document.querySelector(
            '#thread-actions-menu [data-action="fork-source"]',
          ).disabled,
      );
      assert(await dialog.isVisible());
      await activate(
        dialog.getByRole("button", { name: "Cancel", exact: true }),
      );
      assert.equal(new URL(page.url()).searchParams.get("thread"), fork);
      await page.locator(`[data-item-id="reply-${fork}"]`).waitFor();
      assert.equal(await draft.inputValue(), "Keep the fork draft.");
      await activate(page.locator("#thread-actions"));
      await activate(item);
    }
    if (archived || removed) {
      const notice = page.locator("#notice");
      await notice.waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), fork);
      assert.equal(await draft.inputValue(), "Keep the fork draft.");
      assert.equal(await page.evaluate(() => history.length), historyLength);
    } else {
      await page.waitForURL((url) => url.searchParams.get("thread") === source);
      await page.waitForFunction(
        () => document.querySelector("#message")?.value === "",
      );
      const visits = calls
        .filter(({ method }) => method === "thread/resume")
        .map(({ params }) => params.threadId);
      assert.deepEqual(
        visits,
        openPreferences ? [fork, source, fork, source] : [fork, source],
      );
      assert(!visits.includes(lookalike));
      await page.goBack();
      await page.waitForURL((url) => url.searchParams.get("thread") === fork);
      await page.waitForFunction(
        () =>
          document.querySelector("#message")?.value === "Keep the fork draft.",
      );
    }
    const reads = calls
      .slice(before)
      .filter(({ method }) => method === "thread/list")
      .map(({ params }) => params);
    if (version === "0.170.0")
      assert(
        reads.some(
          (read) =>
            read.cursor && read.currentAccountOnly && !read.includedThreadIds,
        ),
      );
    else
      assert(
        reads.some(
          (read) =>
            read.includedThreadIds?.length === 1 &&
            read.includedThreadIds[0] === source &&
            read.currentAccountOnly &&
            read.archived === false,
        ),
      );
    assert(
      !calls.some(({ method }) =>
        [
          "thread/fork",
          "thread/unarchive",
          "thread/rollback",
          "turn/start",
          "turn/steer",
        ].includes(method),
      ),
    );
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
      await verify(browser);
      await verify(browser, { phone: true, version: "0.170.0" });
      await verify(browser, { archived: true });
      await verify(browser, { removed: true, phone: true });
      await verify(browser, { openPreferences: true });
      for (const recorded of [null, fork, "not-a-session"])
        await verify(browser, { recorded });
      await verify(browser, { fixed: true });
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
