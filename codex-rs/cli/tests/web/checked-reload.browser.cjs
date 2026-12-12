const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
async function verify(browser, scenario, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 390 : 1150, height: 780 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const records = Array.from({ length: 120 }, (_, n) => ({
    id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
    name: `${n >= 60 ? "Review" : "Weekly"} report ${n}`,
    source: "cli",
    cwd: "/project/reports",
    updatedAt: 1800000000 - n,
    status: { type: n === 1 || n === 3 ? "active" : "idle", activeFlags: [] },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  let owner = "a".repeat(64),
    principal = true,
    revision = "a".repeat(64),
    hold = false,
    blocked = false,
    socket,
    release,
    seen,
    archived,
    ownerReads = 0;
  const writes = [],
    limits = [],
    attach = [];
  const ids = records.map((r) => r.id);
  const trigger = page.locator("#select-sessions");
  const row = (i) => page.locator(`.session-row[data-thread-id="${ids[i]}"]`);
  const selected = () =>
    page
      .locator("#session-list .session-row[data-selected]")
      .evaluateAll((rows) => rows.map((r) => r.dataset.threadId).sort());
  const expect = async (indices) =>
    page.waitForFunction(
      (ids) =>
        JSON.stringify(
          [
            ...document.querySelectorAll(
              "#session-list .session-row[data-selected]",
            ),
          ]
            .map((r) => r.dataset.threadId)
            .sort(),
        ) === JSON.stringify(ids),
      indices.map((i) => records[i].id).sort(),
    );
  const tick = () =>
    page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
  try {
    await fixture(ids, (q) => {
      socket = q.peer;
      const reply = (result) =>
        q.peer.send(JSON.stringify({ id: q.id, result }));
      if (q.method === "initialize") {
        if (blocked) q.peer.close({ code: 1001, reason: "Fixture stopped" });
        else reply({ userAgent: "fixture/0.174.0" });
      } else if (q.method === "web/catalogViews/owner") {
        ownerReads++;
        const value = { owner, accountPrincipal: principal };
        if (hold) {
          release = () => {
            hold = false;
            reply(value);
          };
          seen?.();
        } else reply(value);
      } else if (q.method === "thread/list") {
        const a = q.params,
          start = Number(a.cursor) || 0,
          end = start + a.limit;
        const rows =
          a.archived || a.sectionId || a.sourceKinds?.length
            ? []
            : records.filter(
                (r) =>
                  r.id !== archived &&
                  (!a.searchTerm || r.name.includes(a.searchTerm)) &&
                  (!a.includedThreadIds || a.includedThreadIds.includes(r.id)),
              );
        if (rows.length) limits.push(a.limit);
        reply({
          data: rows.slice(start, end),
          nextCursor: end < rows.length ? String(end) : null,
        });
      } else if (q.method === "thread/read" || q.method === "thread/resume") {
        attach.push(q.params.threadId);
        const t = records.find((t) => t.id === q.params.threadId);
        reply({ thread: t, initialTurnsPage: { data: [], nextCursor: null } });
      } else if (
        [
          "thread/archive",
          "thread/section/move",
          "thread/markRead",
          "thread/markUnread",
          "web/tmux/open",
          "web/preferences/update",
        ].includes(q.method)
      ) {
        writes.push(q.method);
        reply({});
      } else return false;
      return true;
    })(context);
    if (scenario === "update") {
      await page.route(`${origin}/style.css`, (route) =>
        route.request().method() === "HEAD"
          ? route.fulfill({
              body: "",
              headers: { "X-Codex-Web-Revision": revision },
            })
          : route.fallback(),
      );
      await page.addInitScript(() =>
        document.addEventListener("readystatechange", () => {
          const meta = document.querySelector(
            'meta[name="codex-web-revision"]',
          );
          if (meta) meta.content = "a".repeat(64);
        }),
      );
    }
    const sidebar = scenario === "sidebar" || scenario === "hiddenSidebar";
    const spec = sidebar
      ? `?thread=${ids[4]}`
      : scenario === "foreignQuery"
        ? "?sessionKey=private-do-not-retain"
        : "";
    await page.goto(`${origin}/${spec}#token=fixture`);
    await row(0).waitFor();
    if (sidebar) await page.locator("#message:enabled").waitFor();
    const ready = () =>
      page.waitForFunction(
        () =>
          document.getElementById("connection").dataset.state === "connected" &&
          document.querySelectorAll("#session-list .session-row").length > 0,
      );
    let choices = [0, 1, 3];
    if (scenario === "page" || scenario === "unloaded") {
      for (const limit of [50, 75]) {
        await page
          .locator("#more-sessions:not([aria-disabled])")
          .evaluate((e) => e.click());
        await row(limit - 1).waitFor({ state: "attached" });
      }
      choices = [0, 52, 55];
    } else if (scenario === "search") {
      await page.locator("#query").fill("Review");
      const search = page.locator("#catalog-lookup");
      await search.click();
      await search.getByText("More title matches", { exact: true }).waitFor();
      await search.click();
      await row(92).waitFor({ state: "attached" });
      choices = [64, 90, 92];
    } else if (scenario === "filter" || scenario === "filterRoundtrip") {
      await page.locator('#filters [data-filter="working"]').click();
      choices = [1, 3];
    }
    if (scenario === "folded")
      await page.locator("#grouping").selectOption("status");
    await trigger.click();
    for (const i of choices) await row(i).click();
    await expect(choices);
    await tick();
    if (scenario === "modifier") {
      await trigger.click();
      for (const i of choices) await row(i).click({ modifiers: ["Control"] });
      await expect(choices);
    }
    if (scenario === "folded") {
      await page
        .locator(".group-toggle")
        .filter({ hasText: "Working" })
        .click();
    }
    if (scenario === "hiddenSidebar")
      await page.setViewportSize({ width: 390, height: 780 });
    if (scenario === "picked") await page.locator("#selection-actions").click();
    if (scenario === "gateway") {
      await page.locator("#selection-actions").click();
      await page
        .getByRole("menuitem", { name: "Archive", exact: true })
        .click();
      await page.getByRole("dialog", { name: "Archive 3 sessions?" }).waitFor();
    }
    if (scenario === "empty")
      await page.locator("#clear-session-selection").click();
    if (scenario === "archived") archived = ids[1];
    if (scenario === "unloaded")
      await page.locator("#catalog").evaluate((e) => {
        e.scrollTop = 0;
      });
    let originalOffset;
    if (scenario === "page" || scenario === "search") {
      const last = choices.at(-1);
      await row(last).evaluate((row) => {
        const c = document.querySelector("#catalog");
        c.scrollTop +=
          row.getBoundingClientRect().top - c.getBoundingClientRect().top - 8;
      });
      await tick();
      originalOffset = await row(last).evaluate(
        (node) =>
          node.getBoundingClientRect().top -
          document.getElementById("catalog").getBoundingClientRect().top,
      );
    }
    if (scenario === "update") {
      revision = "b".repeat(64);
      socket.close({ code: 1001, reason: "New version" });
      await page.locator("#preferences[data-web-update]").waitFor();
      await page.locator("#preferences").click();
    }
    if (scenario === "weak") principal = false;
    if (scenario === "changed") owner = "b".repeat(64);
    const expectCheck = ![
      "fresh",
      "unrelated",
      "back",
      "empty",
      "hiddenSidebar",
      "foreignQuery",
      "duplicate",
      "noNavigation",
    ].includes(scenario);
    const originalReads = ownerReads;
    hold = expectCheck;
    const observed = new Promise((resolve) => {
      seen = resolve;
    });
    limits.length = 0;
    if (scenario === "fresh" || scenario === "duplicate") {
      if (scenario === "duplicate")
        await page.evaluate(() => {
          window.dispatchEvent(
            new PageTransitionEvent("pagehide", { persisted: true }),
          );
          window.dispatchEvent(
            new PageTransitionEvent("pageshow", { persisted: true }),
          );
          if (
            !JSON.parse(sessionStorage.getItem("codex-web-catalog-view"))
              .selection
          )
            throw new Error("The copied tab stored no checked IDs");
        });
      const next = context.waitForEvent("page");
      await page.evaluate(() => window.open(location.href, "_blank"));
      const other = await next;
      await other.locator(".session-row").first().waitFor();
      assert.equal(
        await other.locator(".session-row[data-selected]").count(),
        0,
      );
      assert.deepEqual(await selected(), choices.map((i) => ids[i]).sort());
      return;
    }
    if (scenario === "noNavigation")
      await page.addInitScript(() =>
        Object.defineProperty(window, "navigation", { value: undefined }),
      );
    if (scenario === "update") {
      await Promise.all([
        page.waitForNavigation(),
        page
          .getByRole("button", { name: "Reload for update", exact: true })
          .click(),
      ]);
    } else if (scenario === "back") {
      await page.goto(`${origin}/?other=1#token=fixture`);
      await ready();
      await page.goBack();
    } else if (scenario === "gateway") {
      blocked = true;
      socket.close({ code: 1001, reason: "Gateway restart" });
      await page.waitForFunction(
        () =>
          document.getElementById("connection").dataset.state ===
          "disconnected",
      );
      blocked = false;
      await Promise.all([
        page.waitForNavigation(),
        page.evaluate(() => {
          if (
            window.dispatchEvent(
              new Event("codex:before-reconnect-reload", { cancelable: true }),
            )
          )
            location.replace(location.href);
        }),
      ]);
    } else if (scenario === "unrelated") {
      await Promise.all([
        page.waitForNavigation(),
        page.evaluate(() => location.replace("/?unrelated=1#token=fixture")),
      ]);
    } else await page.reload();
    if (expectCheck) {
      await Promise.race([observed, page.waitForTimeout(6300)]);
      if (scenario === "secondReload") {
        const nextCheck = new Promise((resolve) => {
          seen = resolve;
        });
        release = undefined;
        await page.reload();
        await Promise.race([nextCheck, page.waitForTimeout(6300)]);
      }
      assert(release, "The reloaded page requested its catalog owner");
      await tick();
      assert.deepEqual(await selected(), []);
      if (scenario === "intent") {
        await trigger.click();
        await row(2).click();
      }
      if (scenario === "filterIntent")
        await page.locator('#filters [data-filter="working"]').click();
      if (scenario === "filterRoundtrip") {
        await page.locator('#filters [data-filter="all"]').click();
        await page.locator('#filters [data-filter="working"]').click();
      }
      release();
    }
    if (scenario === "hiddenSidebar") {
      await page.locator("#message:enabled").waitFor();
      await page.setViewportSize({ width: 1280, height: 780 });
    }
    await ready();
    const wanted = [
      "weak",
      "changed",
      "empty",
      "unrelated",
      "filterIntent",
      "filterRoundtrip",
      "hiddenSidebar",
      "foreignQuery",
      "noNavigation",
      "back",
    ].includes(scenario)
      ? []
      : scenario === "folded"
        ? [0]
        : scenario === "intent"
          ? [2]
          : scenario === "archived"
            ? [0, 3]
            : scenario === "unloaded"
              ? [0]
              : choices;
    await expect(wanted);
    await tick();
    assert.deepEqual(await selected(), wanted.map((i) => ids[i]).sort());
    assert(!(await page.locator("#row-menu").isVisible()));
    assert(
      !(await page
        .getByRole("dialog", { name: "Archive 3 sessions?" })
        .isVisible()),
    );
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    if (sidebar) {
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[4]);
      await page.locator("#message:enabled").waitFor();
    }
    if (scenario === "filter") {
      assert.equal(
        await page
          .locator('#filters [data-filter="working"]')
          .getAttribute("aria-pressed"),
        "true",
      );
    }
    if (scenario === "search") {
      assert.equal(await page.locator("#query").inputValue(), "Review");
    }
    if (originalOffset !== undefined) {
      await page.waitForFunction(
        ({ id, top }) => {
          const row = document.querySelector(
            `.session-row[data-thread-id="${id}"]`,
          );
          return (
            row &&
            Math.abs(
              row.getBoundingClientRect().top -
                document.getElementById("catalog").getBoundingClientRect().top -
                top,
            ) <= 2
          );
        },
        { id: ids[choices.at(-1)], top: originalOffset },
      );
      assert(
        !(await page.evaluate(() =>
          document.activeElement?.matches(".session-row"),
        )),
      );
    }
    if (scenario === "foreignQuery")
      assert(
        !(await page.evaluate(() =>
          sessionStorage
            .getItem("codex-web-catalog-view")
            .includes("private-do-not-retain"),
        )),
      );
    if (scenario === "unloaded") assert(limits.every((n) => n <= 25));
    if (scenario === "empty") assert.equal(ownerReads, originalReads);
  } catch (error) {
    throw new Error(
      `${scenario} (${mobile ? "touch" : "desktop"}): ${error.message}`,
      { cause: error },
    );
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const mode of [
        "default",
        "secondReload",
        "modifier",
        "picked",
        "gateway",
        "update",
        "fresh",
        "unrelated",
        "back",
        "empty",
        "weak",
        "changed",
        "archived",
        "folded",
        "intent",
        "filterIntent",
        "filterRoundtrip",
        "filter",
        "page",
        "unloaded",
        "search",
        "foreignQuery",
        "duplicate",
        "noNavigation",
        "sidebar",
        "hiddenSidebar",
      ]) {
        await verify(b, mode, false);
      }
      for (const mode of ["default", "gateway", "intent", "page"])
        await verify(b, mode, true);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
