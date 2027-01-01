const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 740 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const paths = [
      "/left/Studio",
      "/right/Studio",
      "/left/Studio",
      "/",
      "/left/Studio/sub",
    ];
    const sessions = paths.map((cwd, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      name: `Session ${i}`,
      cwd,
      updatedAt: 30 - i,
      status:
        i < 2
          ? { type: "active", activeFlags: ["waitingOnUserInput"] }
          : { type: "idle" },
    }));
    const starts = [];
    const page = await context.newPage();
    await fixture(
      sessions.map((t) => t.id),
      ({ method, params, peer, id }) => {
        let result;
        if (method === "thread/list") {
          result = {
            data: params.sourceKinds?.length
              ? []
              : params.sectionId
                ? [sessions[1]]
                : sessions,
            nextCursor: null,
          };
        } else if (method === "thread/start") {
          starts.push(params);
          result = { thread: sessions[1] };
        } else return false;
        peer.send(JSON.stringify({ id, result }));
        return true;
      },
    )(context);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const launch = page.locator("#new-session");
    const field = page.getByLabel("Working directory (optional)");
    const options = page.locator(".directory-choice");
    const cancel = page.locator("#dialog-actions").getByText("Cancel");
    await launch.click();
    assert.equal(await field.inputValue(), "");
    assert.deepEqual(
      await options.evaluateAll((nodes) =>
        nodes.map((n) => n.getAttribute("aria-label")),
      ),
      [paths[0], paths[1], "/", paths[4]],
    );
    await field.fill("studio");
    assert.equal(await options.count(), 3);
    assert.deepEqual(await options.locator("strong").allTextContents(), [
      "left/Studio",
      "right/Studio",
      "sub",
    ]);
    await field.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await field.inputValue(), paths[1]);
    assert.equal(starts.length, 0);
    await cancel.click();
    const scope = page.getByRole("button", {
      name: "Filter by working directory",
    });
    await scope.click();
    const find = page.getByRole("searchbox", { name: "Find a directory" });
    await find.fill("absent");
    await page
      .getByText("No matching directories in the loaded sessions.")
      .waitFor();
    await find.fill("right/Stu");
    await find.press("Enter");
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.equal(
      await page.locator("#clear-directory").getAttribute("title"),
      `Show all directories · ${paths[1]}`,
    );
    await scope.click();
    await find.fill("/");
    await find.press("Enter");
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator(".session-row:visible").count(), 1);
    assert.equal(
      await page.locator(".session-row:visible").getAttribute("data-thread-id"),
      sessions[3].id,
    );
    await scope.click();
    await find.fill("Studio");
    await page.getByRole("button", { name: paths[0], exact: true }).click();
    assert.equal(await page.locator(".session-row:visible").count(), 2);
    const localCount = page.locator('#filters [data-filter="attention"]');
    assert.equal(await localCount.locator(".count").textContent(), "1");
    assert.equal(
      await page
        .locator('#session-activity [data-scope="attention"] .count')
        .textContent(),
      "2",
    );
    assert.equal(await page.locator(".session-entry[data-pinned]").count(), 0);
    await localCount.click();
    await page.locator("#grouping").selectOption("status");
    await page.locator("#query").fill("Session");
    const heading = page.locator("#session-list .group-toggle").first();
    await heading.click();
    await page.reload();
    await heading.waitFor();
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    assert.equal(await localCount.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#query").inputValue(), "Session");
    assert.equal(await page.locator("#grouping").inputValue(), "status");
    assert.equal(
      await page.locator("#clear-directory span").first().textContent(),
      "left/Studio",
    );
    await scope.click();
    assert.equal(
      await options
        .filter({ has: page.locator("strong", { hasText: "left/Studio" }) })
        .getAttribute("aria-current"),
      "true",
    );
    await cancel.click();
    await heading.click();
    assert.equal(
      await page.locator(".session-row:visible mark").first().textContent(),
      "Session",
    );
    const fresh = await context.newPage();
    await fresh.goto(origin + "/#token=test");
    await fresh.locator(".session-row").first().waitFor();
    assert.equal(await fresh.locator("#query").inputValue(), "");
    assert.equal(await fresh.locator("#grouping").inputValue(), "recent");
    assert(await fresh.locator("#clear-directory").isHidden());
    assert.equal(await fresh.locator(".session-row").count(), sessions.length);
    await fresh.close();
    await page.locator("#query").fill("");
    await page.locator("#open-decision-inbox").click();
    await expect(page.locator("#inbox-list .inbox-entry")).toHaveCount(1);
    await page.locator("#inbox-close").click();
    if (!mobile) {
      await page.locator('#session-activity [data-scope="attention"]').click();
      await page.locator("#open-inbox-from-switcher").click();
      await expect(page.locator("#inbox-list .inbox-entry")).toHaveCount(2);
      await page.locator("#inbox-close").click();
    }
    await launch.click();
    assert.equal(await field.inputValue(), paths[0]);
    await cancel.click();
    await page.locator("#query").fill("absent");
    await page
      .getByText("No sessions in this directory match the current filters.")
      .waitFor();
    await expect(page.locator("#search-all-sessions")).toHaveAccessibleName("Search messages in this directory");
    await expect(page.locator("#search-all-sessions")).toBeVisible();
    await page.locator("#query").fill("");
    await page.getByRole("button", { name: "Show all directories" }).click();
    await page.locator('#filters [data-filter="all"]').click();
    const entry = page
      .locator(".session-entry")
      .filter({ hasText: "Session 1" });
    if (mobile) await entry.locator(".row-more").tap();
    else await entry.locator(".session-row").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New session here…" }).click();
    assert.equal(await field.inputValue(), paths[1]);
    await field.fill("/new directory/新");
    assert.equal(await options.count(), 0);
    await page.getByRole("button", { name: "Create session" }).click();
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.deepEqual(starts, [{ cwd: "/new directory/新" }]);
    await page.locator("#back").click();
    await launch.click();
    const advanced = page
      .locator("#dialog details > summary")
      .filter({ hasText: "Advanced options" });
    const summary = page.getByRole("combobox", { name: "Reasoning summaries" });
    assert(await summary.isHidden());
    await advanced.click();
    assert.equal(await summary.inputValue(), "");
    assert.deepEqual(await summary.locator("option").allTextContents(), [
      "Use configured default",
      "Auto",
      "Concise",
      "Detailed",
      "None",
    ]);
    await summary.selectOption("detailed");
    await page.getByRole("button", { name: "Create session" }).click();
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.deepEqual(starts[1], {
      config: { model_reasoning_summary: "detailed" },
    });
    await page.locator("#back").click();
    await launch.click();
    await advanced.click();
    assert.equal(await summary.inputValue(), "");
    await cancel.click();
  } finally {
    await context.close();
  }
}

async function exactDirectory(browser, mobile) {
  const parent = "/design notes/灯";
  const sibling = "/recent/灯";
  const child = `${parent}/sub`;
  const windows = "C:\\Notes\\Old sketches";
  const sessions = Array.from({ length: 53 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Study ${i}`,
    cwd: i === 0 ? child : i < 25 ? sibling : i === 52 ? windows : parent,
    updatedAt: 100 - i,
    status: { type: "notLoaded" },
  }));
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 740 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  const lists = [];
  let catalog = sessions;
  let socket;
  try {
    const page = await context.newPage();
    await fixture(
      sessions.map((t) => t.id),
      ({ method, id, params, peer }) => {
        socket = peer;
        let result;
        if (method === "initialize") result = { userAgent: "codex/0.174.0" };
        else if (method === "thread/list") {
          lists.push(params);
          const rows =
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : catalog.filter(
                  (t) =>
                    (!params.cwd || t.cwd === params.cwd) &&
                    (!params.includedThreadIds ||
                      params.includedThreadIds.includes(t.id)),
                );
          const start = Number(params.cursor ?? 0),
            end = start + params.limit;
          result = {
            data: rows.slice(start, end),
            nextCursor: end < rows.length ? String(end) : null,
          };
        } else return false;
        peer.send(JSON.stringify({ id, result }));
        return true;
      },
    )(context);
    const expectRows = (sessions) =>
      page.waitForFunction(
        (ids) => {
          const rows = document.querySelectorAll("#session-list .session-row");
          return (
            rows.length === ids.length &&
            [...rows].every((row, i) => row.dataset.threadId === ids[i])
          );
        },
        sessions.map((t) => t.id),
      );
    const scope = page.getByRole("button", {
      name: "Filter by working directory",
    });
    const find = page.getByRole("searchbox", { name: "Find a directory" });
    const apply = page.getByRole("button", { name: "Filter", exact: true });
    const recent = sessions.slice(0, 25),
      matches = sessions.slice(25, 52);
    await page.goto(origin + "/#token=test");
    await expectRows(recent);
    await scope.click();
    await find.fill(parent);
    assert.equal(await page.locator(".directory-choice").count(), 1);
    assert(
      !lists.some((p) => p.cwd),
      "Typing only searches recent directories",
    );
    await find.press("Enter");
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.equal(
      await page.locator("#clear-directory").getAttribute("title"),
      `Show all directories · ${parent}`,
      "Enter applies the exact path even when a loaded child is the only suggestion",
    );
    await expectRows(matches.slice(0, 25));
    assert(await scope.evaluate((node) => node === document.activeElement));
    await page.locator("#more-sessions").click();
    await expectRows(matches);
    assert(
      !lists.some((p) => p.cursor && !p.cwd),
      "Directory paging must not traverse unrelated history",
    );
    await scope.click();
    await find.fill(windows + "\\unused\\..\\.");
    assert(!lists.some((p) => p.cwd === windows));
    await (mobile ? apply.tap() : apply.click());
    await expectRows(sessions.slice(-1));
    await page.reload();
    await expectRows(sessions.slice(-1));
    const scoped = lists.filter((p) => p.cwd);
    assert(scoped.some((p) => p.cwd === parent && p.cursor));
    assert(scoped.some((p) => p.cwd === windows));
    for (const p of scoped) {
      assert.equal(p.currentAccountOnly, true);
      assert.equal(p.useStateDbOnly, true);
      assert.notEqual(p.archived, true);
    }
    const clear = page.getByRole("button", { name: /Show all directories/ });
    const choices = page.locator(".directory-choice");
    const paths = () =>
      choices.evaluateAll((rows) =>
        rows.map((r) => r.getAttribute("aria-label")),
      );
    const cancel = page.getByRole("button", { name: "Cancel", exact: true });
    await clear.click();
    await expectRows(recent);
    await scope.click();
    await page.getByRole("button", { name: parent, exact: true }).waitFor({
      timeout: 5_000,
    });
    assert.deepEqual(await paths(), [windows, parent, child, sibling]);
    const visibleNames = await choices.locator("strong").allTextContents();
    assert.equal(new Set(visibleNames).size, visibleNames.length);
    await find.fill("灯");
    if (mobile)
      await page.getByRole("button", { name: parent, exact: true }).tap();
    else {
      await find.press("ArrowDown");
      await page.keyboard.press("Enter");
    }
    await expectRows(matches.slice(0, 25));
    await clear.click();
    await expectRows(recent);
    await scope.click();
    await find.fill("/unsubmitted draft");
    await cancel.click();
    await scope.click();
    assert.deepEqual(await paths(), [parent, windows, child, sibling]);
    await find.fill("/no sessions here");
    await find.press("Enter");
    await page
      .getByText("No sessions in this directory match the current filters.")
      .waitFor();
    await clear.click();
    await expectRows(recent);
    await scope.click();
    assert.deepEqual(await paths(), [parent, windows, child, sibling]);
    await page.getByRole("button", { name: sibling, exact: true }).click();
    await expectRows(recent.slice(1));
    await clear.click();
    await expectRows(recent);
    await scope.click();
    assert.deepEqual(await paths(), [sibling, parent, windows, child]);
    await cancel.click();

    await page.locator("#new-session").click();
    assert.equal(
      await page.getByLabel("Working directory (optional)").inputValue(),
      "",
    );
    assert.deepEqual(await paths(), [child, sibling]);
    await cancel.click();
    await page.reload();
    await expectRows(recent);
    await scope.click();
    await page.getByRole("button", { name: windows, exact: true }).waitFor();
    assert.deepEqual(await paths(), [sibling, parent, windows, child]);
    await cancel.click();
    const saved = await page.evaluate(() => JSON.stringify(sessionStorage));
    assert(!saved.includes(parent) && !saved.includes("Old sketches"));

    const currentPeer = socket;
    const fresh = await context.newPage();
    await fresh.goto(origin + "/#token=test");
    await fresh.locator(".session-row").first().waitFor();
    await fresh
      .getByRole("button", { name: "Filter by working directory" })
      .click();
    assert.equal(
      await fresh.getByRole("button", { name: windows, exact: true }).count(),
      0,
    );
    await fresh.close();
    await scope.click();
    catalog = recent;
    currentPeer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await page.locator("#dialog").waitFor({ state: "hidden" });
    await expectRows(recent);
    await scope.click();
    assert.deepEqual(await paths(), [child, sibling]);
  } finally {
    await context.close();
  }
}

async function inspectLongPaths(browser, width) {
  const mobile = width < 480;
  const page = await browser.newPage({
    viewport: { width, height: 820 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const prefix = `/projects/${"long-checkout-name-".repeat(5)}`;
    const rows = Array.from({ length: 24 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `Checkout ${i}`,
      cwd: `${prefix}/${i === 8 ? "x".repeat(100) : `topic-${i}`}/notes`,
      updatedAt: 100 - i,
      status: { type: "idle" },
    }));
    const unusual = rows.at(-1);
    unusual.cwd = `${prefix}/draft\nnotes `;
    const escaped = `${prefix}/draft\\nnotes\\x20`;
    const literal = {
      ...unusual,
      id: "00000000-0000-4000-8000-000000000025",
      cwd: escaped,
    };
    const writes = [];
    await fixture(
      rows.map((r) => r.id),
      ({ id, method, params, peer }) => {
        if (method === "initialize") {
          peer.send(
            JSON.stringify({ id, result: { userAgent: "codex/0.174.0" } }),
          );
          return true;
        }
        if (method === "thread/start") writes.push(params);
        if (method !== "thread/list") return false;
        const data =
          params.archived || params.sectionId || params.sourceKinds?.length
            ? []
            : params.cwd === literal.cwd
              ? [literal]
              : rows.filter((r) => !params.cwd || params.cwd === r.cwd);
        peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
        return true;
      },
    )(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const dialog = page.locator("#dialog");
    const choices = dialog.locator(".directory-choices");
    const paths = dialog.getByRole("checkbox", { name: "Full paths" });
    const target = dialog.getByRole("button", {
      name: rows[8].cwd,
      exact: true,
    });
    const toggle = (key = "Space") => (mobile ? paths.tap() : paths.press(key));
    const scrollIntoTarget = (offset) =>
      target.evaluate((row, offset) => {
        const list = row.parentElement;
        list.scrollTop +=
          row.getBoundingClientRect().top -
          list.getBoundingClientRect().top +
          offset;
      }, offset);
    const layout = () =>
      choices.evaluate((list) => {
        const bounds = list.getBoundingClientRect();
        const rows = [...list.children].map((row) => ({
          path: row.title,
          top: row.getBoundingClientRect().top,
          bottom: row.getBoundingClientRect().bottom,
        }));
        return {
          first: rows.find((r) => r.bottom > bounds.top + 1)?.path,
          visible: rows.filter(
            (r) => r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1,
          ).length,
          fits:
            list.scrollWidth <= list.clientWidth + 1 &&
            document.documentElement.scrollWidth <= innerWidth + 1,
        };
      });
    async function checkPaging(field) {
      await field.focus();
      await field.press("Home");
      assert(
        await field.evaluate(
          (el) => el === document.activeElement && el.selectionStart === 0,
        ),
      );
      await field.press("End");
      await field.press("ArrowDown");
      const position = () =>
        choices.evaluate((list) => {
          const buttons = [...list.children],
            active = document.activeElement,
            box = active.getBoundingClientRect();
          return {
            index: buttons.indexOf(active),
            tops: buttons.map((n) => n.getBoundingClientRect().top),
            height: list.clientHeight,
            visible: active.contains(
              document.elementFromPoint(
                box.x + box.width / 2,
                Math.min(
                  box.y + box.height / 2,
                  list.getBoundingClientRect().bottom - 2,
                ),
              ),
            ),
          };
        });
      let before = await position();
      assert.equal(before.index, 0);
      for (const [key, step] of [
        ["PageDown", 1],
        ["PageDown", 1],
        ["PageUp", -1],
      ]) {
        await page.keyboard.press(key);
        const after = await position();
        assert(
          (after.index - before.index) * step > 0,
          `${key} should focus a ${step > 0 ? "later" : "previous"} directory`,
        );
        const distance =
          (before.tops[after.index] - before.tops[before.index]) * step;
        const span = Math.abs(
          before.tops[after.index + step] - before.tops[after.index],
        );
        assert(
          distance + span >= before.height - 1 &&
            (distance <= before.height + 1 ||
              Math.abs(after.index - before.index) === 1),
        );
        assert(after.visible);
        before = after;
      }
      await page.keyboard.press("End");
      assert.equal((await position()).index, before.tops.length - 1);
      await page.keyboard.press("Home");
      assert.equal((await position()).index, 0);
      assert(
        await choices.evaluate((list) => {
          const first = list.firstElementChild;
          for (const flags of [
            { isComposing: true },
            { keyCode: 229 },
            { shiftKey: true },
            { altKey: true },
            { metaKey: true },
            { ctrlKey: true },
          ]) {
            const event = new KeyboardEvent("keydown", {
              key: "End",
              bubbles: true,
              cancelable: true,
              ...flags,
            });
            if (!first.dispatchEvent(event) || document.activeElement !== first)
              return false;
          }
          return true;
        }),
      );
      assert.deepEqual(
        await field.evaluate((el) => [
          el.value,
          el.selectionStart,
          el.selectionEnd,
        ]),
        ["notes", 5, 5],
      );
      assert.deepEqual(writes, []);
    }
    for (const creating of [true, false]) {
      const trigger = page.locator(
        creating ? "#new-session" : "#filter-directory",
      );
      await (mobile ? trigger.tap() : trigger.click());
      await target.waitFor();
      const field = creating
        ? dialog.getByLabel("Working directory (optional)")
        : dialog.getByRole("searchbox");
      const original = await choices.evaluateHandle(
        (list) =>
          new Map([...list.children].map((button) => [button.value, button])),
      );
      async function sameChoices() {
        return choices.evaluate(
          (list, old) =>
            [...list.children].every(
              (button) => old.get(button.value) === button,
            ),
          original,
        );
      }
      await field.pressSequentially("long");
      assert(
        await sameChoices(),
        "Matching directory choices should survive a keystroke",
      );
      const survivor = await target.elementHandle();
      await field.fill("xxxxx");
      assert.equal(await choices.locator("button").count(), 1);
      assert(await sameChoices());
      await field.press("Backspace");
      await field.fill("notes");
      assert(await target.evaluate((button, old) => button === old, survivor));
      await field.fill(escaped);
      const unusualChoice = dialog.getByRole("button", {
        name: escaped,
        exact: true,
      });
      assert.equal(
        await unusualChoice.evaluate((button) => button.value),
        unusual.cwd,
      );
      assert.equal(
        await unusualChoice.getAttribute("aria-current"),
        creating ? "true" : null,
      );
      await field.press("Backspace");
      assert.equal(await unusualChoice.getAttribute("aria-current"), null);
      await field.fill("notes");
      assert(
        await paths.isVisible(),
        "A full path can be inspected before choosing it",
      );
      await checkPaging(field);
      assert(!(await paths.isChecked()));
      const compact = await layout();
      assert(
        compact.fits && compact.visible >= 5,
        "Five compact paths fit without horizontal scrolling",
      );
      assert.equal(await target.getAttribute("title"), rows[8].cwd);
      const compactHeight = (await target.boundingBox()).height;
      await scrollIntoTarget(6);
      const first = (await layout()).first;
      await toggle("Enter");
      const full = await layout();
      assert(full.fits);
      assert.equal(full.first, first);
      await paths.dispatchEvent("keydown", { key: "Enter", repeat: true });
      await paths.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
      assert(await paths.isChecked());
      assert.equal(await field.inputValue(), "notes");
      assert.equal(await target.locator("small").innerText(), rows[8].cwd);
      const fullHeight = (await target.boundingBox()).height;
      assert(fullHeight > compactHeight);
      await checkPaging(field);
      await scrollIntoTarget(fullHeight - 5);
      await toggle();
      assert.equal((await layout()).first, first);
      assert(
        Math.abs(
          (await target.boundingBox()).y - (await choices.boundingBox()).y,
        ) <= 1,
      );
      assert.deepEqual(writes, []);
      await field.fill("no matching directory");
      assert(await paths.isHidden());
      await field.fill("notes");
      await toggle();
      await (mobile ? target.tap() : target.press("Enter"));
      if (creating) {
        assert.equal(await field.inputValue(), rows[8].cwd);
        assert.deepEqual(writes, []);
        await dialog.getByRole("button", { name: "Cancel" }).click();
      } else {
        await dialog.waitFor({ state: "hidden" });
        await page
          .locator(`.session-row[data-thread-id="${rows[8].id}"]`)
          .waitFor();
        assert.equal(
          await page.locator("#clear-directory").getAttribute("title"),
          `Show all directories · ${rows[8].cwd}`,
        );
      }
    }
    for (const [query, pick, expected] of [
      ["draft\\nnotes", false, unusual],
      [escaped, true, unusual],
      [escaped, false, literal],
    ]) {
      await page.locator("#clear-directory").click();
      await page.locator("#filter-directory").click();
      const find = dialog.getByRole("searchbox");
      await find.fill(query);
      if (pick) {
        const result = dialog.getByRole("button", {
          name: escaped,
          exact: true,
        });
        await (mobile ? result.tap() : result.press("Enter"));
      } else await find.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await page
        .locator(`.session-row[data-thread-id="${expected.id}"]`)
        .waitFor();
      assert.equal(await page.locator(".session-row:visible").count(), 1);
    }
  } finally {
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(
    engine === chromium
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  try {
    for (const width of [1360, 320, 390])
      await inspectLongPaths(browser, width);
    for (const mobile of [false, true]) {
      await exactDirectory(browser, mobile);
      await verify(browser, mobile);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
