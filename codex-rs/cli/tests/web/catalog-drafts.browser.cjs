const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const row = (page, id) => page.locator(`.session-row[data-thread-id="${id}"]`);
const firstLine = "Finish the telescope diagram";
const text = `\n \n${firstLine}\nDouble-check the scale`;
const history = "Yesterday’s image is ready";
const draftCount = (page, count) =>
  page.waitForFunction(
    (n) =>
      document.querySelector('[data-filter="drafts"] .count').textContent ===
      String(n),
    count,
  );

async function check(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 830 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const rpc = [];
  let resumes = 0;
  let submissions = 0;
  let holdResume = false;
  let finishResume;
  let directInput = true;
  try {
    await fixture(ids.slice(0, 2), ({ id, method, params, peer }) => {
      if (["turn/start", "turn/steer", "thread/queue/add"].includes(method))
        submissions++;
      rpc.push(JSON.stringify(params));
      if (
        method === "thread/list" &&
        !directInput &&
        !params.sectionId &&
        !params.archived &&
        !params.sourceKinds?.length
      ) {
        const data = ids.slice(0, 2).map((threadId, i) => ({
          id: threadId,
          name: `Fixture ${i}`,
          cwd: "/project",
          updatedAt: 2 - i,
          status: { type: "idle" },
          historyMode: "paginated",
          canAcceptDirectInput: i !== 0,
        }));
        peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
        return true;
      }
      if (params?.threadId !== ids[0]) return false;
      if (method === "thread/resume") resumes++;
      if (holdResume && method === "thread/resume") {
        holdResume = false;
        finishResume = () =>
          peer.send(
            JSON.stringify({
              id,
              result: {
                thread: {
                  id: ids[0],
                  name: "Fixture 0",
                  cwd: "/project",
                  status: { type: "idle" },
                  canAcceptDirectInput: directInput,
                },
                initialTurnsPage: { data: [], nextCursor: null },
              },
            }),
          );
        return true;
      }
      let data;
      if (method === "thread/turns/list")
        data = [{ id: "last", status: "completed" }];
      else if (method === "thread/items/list")
        data = [
          {
            turnId: "last",
            item: { type: "agentMessage", id: "reply", text: history },
          },
        ];
      else return false;
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
    })(context);
    const page = await context.newPage();
    await page.goto(`${origin}/#token=test`);
    await row(page, ids[0]).waitFor();
    await page.evaluate(
      ({ ids, text }) => {
        sessionStorage.setItem(`codex-draft:${ids[0]}`, text);
        sessionStorage.setItem(`codex-draft:${ids[1]}`, " \n");
        sessionStorage.setItem(`codex-draft:${ids[2]}`, "Unlisted session");
      },
      { ids, text },
    );
    await page.reload();
    await draftCount(page, 1);
    await row(page, ids[0]).getByText("Draft", { exact: true }).waitFor();
    const preview = row(page, ids[0]).locator(".snippet");
    await preview.getByText(history, { exact: true }).waitFor();
    assert(!(await preview.textContent()).includes(firstLine));
    const selectDrafts = () =>
      mobile
        ? page.locator("#more-filters").selectOption("drafts")
        : page.locator('[data-filter="drafts"]').click();
    const clear = page.getByRole("button", {
      name: "Clear filters and search",
    });
    await selectDrafts();
    await row(page, ids[1]).waitFor({ state: "detached" });
    await preview.getByText("Unsent", { exact: true }).waitFor();
    assert(await clear.isVisible());
    assert((await preview.innerText()).includes(firstLine));
    assert(!(await preview.textContent()).includes("Double-check the scale"));
    assert(!(await preview.textContent()).includes(history));
    await page.locator("#query").fill("Yesterday");
    await preview
      .locator("mark")
      .getByText("Yesterday", { exact: true })
      .waitFor();
    await page.locator("#query").fill("telescope");
    await row(page, ids[0])
      .locator(".snippet mark")
      .getByText("telescope", { exact: true })
      .waitFor();
    if (mobile) await clear.tap();
    else await clear.press("Enter");
    assert.equal(await page.locator("#query").inputValue(), "");
    await draftCount(page, 1);
    await preview.getByText(history, { exact: true }).waitFor();
    const heading = page.locator("#session-preview-heading");
    if (!mobile) assert.equal(await heading.innerText(), "Preview");
    await selectDrafts();
    await preview
      .getByText(history, { exact: true })
      .waitFor({ state: "detached" });
    if (!mobile) assert.equal(await heading.innerText(), "Unsent draft");
    assert(await page.locator("#search-all-sessions").isHidden());
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );

    const noMatch = "unmatched draft phrase";
    await page.locator("#query").fill(noMatch);
    await row(page, ids[0]).waitFor({ state: "detached" });
    await page.locator("#query").press("Enter");
    assert(
      !(await page.locator("#navigator").evaluate((dialog) => dialog.open)),
    );

    const separate = await context.newPage();
    await separate.goto(`${origin}/#token=test`);
    await row(separate, ids[0]).waitFor();
    await draftCount(separate, 0);
    assert.equal(await separate.locator(".draft-marker").count(), 0);

    const first = row(page, ids[0]);
    const back = page.locator("#back");
    const composer = page.locator("#message");
    const isFocused = (node) =>
      node.evaluate((el) => el === document.activeElement);
    await page.locator("#query").fill("Fixture");
    await first.waitFor();
    if (!mobile) {
      await first.click({ modifiers: ["Control"] });
      assert.equal(await first.getAttribute("aria-pressed"), "true");
      assert(await composer.isHidden());
    }
    // A capability-only refresh can reuse the existing row element.
    directInput = false;
    await page.locator("#refresh").click();
    await page.locator("#refresh:enabled").waitFor();
    holdResume = true;
    await first.press("Enter");
    await page.locator("#workspace.reading").waitFor();
    assert(await isFocused(page.locator("#conversation-title")));
    finishResume();
    await page.locator("#message:disabled").waitFor();
    await back.click();
    directInput = true;
    await page.locator("#refresh").click();
    await page.locator("#refresh:enabled").waitFor();
    holdResume = true;
    await first.press("Enter");
    await page.keyboard.type("!");
    assert.equal(
      await composer.inputValue(),
      text + "!",
      "The next keystroke appends to the draft before the session finishes opening",
    );
    assert(await isFocused(composer));
    await back.focus();
    finishResume();
    await page.locator("#attach-image:enabled").waitFor();
    assert(await isFocused(back));
    await back.press("Enter");
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    assert(await isFocused(first));
    await page.locator("#query").focus();
    await page.keyboard.down("Enter");
    await composer.waitFor();
    assert(await isFocused(composer));
    await page.locator("#send:enabled").waitFor();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    assert.equal(
      submissions,
      0,
      "Holding Enter to open a draft must not send it",
    );
    assert.equal(await composer.inputValue(), text + "!");
    if (!mobile) {
      await page.locator("#attach-image:enabled").waitFor();
      const visits = resumes;
      await first.press("Enter");
      assert(await isFocused(composer));
      assert.equal(resumes, visits);
    }
    const changes = await page.evaluate(async () => {
      const frame = () =>
        new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      let changes = 0;
      const observer = new MutationObserver(
        (records) => (changes += records.length),
      );
      observer.observe(document.getElementById("filters"), {
        childList: true,
        subtree: true,
      });
      const field = document.getElementById("message");
      field.value += " tomorrow";
      field.dispatchEvent(new Event("input"));
      await frame();
      await frame();
      observer.disconnect();
      return changes;
    });
    assert.equal(
      changes,
      0,
      "Typing outside the search result leaves the catalog in place",
    );
    await composer.fill("Check the fixture diagram");
    await row(page, ids[0])
      .locator(".snippet mark")
      .getByText("fixture", { exact: true })
      .waitFor({ state: "attached" });
    await composer.fill("  ");
    await draftCount(page, 0);
    await page.locator("#image-files").setInputFiles({
      name: "star.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
    await draftCount(page, 1);
    await page.locator("#back").click();
    await first.getByText("Draft", { exact: true }).waitFor();
    await (mobile ? first.tap() : first.click());
    await page.locator("#attach-image:enabled").waitFor();
    assert(await isFocused(page.locator("#conversation-title")));
    await back.click();
    await page.locator('[data-filter="all"]').click();
    const queryField = page.locator("#query");
    assert.equal(await first.locator(".draft-attachment").count(), 0);
    await queryField.fill("STAR.PNG");
    await first
      .locator(".draft-attachment mark")
      .getByText("star.png", { exact: true })
      .waitFor();
    await row(page, ids[1]).waitFor({ state: "detached" });
    await queryField.fill("Fixture");
    await row(page, ids[1]).waitFor();
    assert.equal(await first.locator(".draft-attachment").count(), 0);
    await queryField.fill("");
    await first.press("Enter");
    await page.locator("#attach-image:enabled").waitFor();
    assert(await isFocused(page.locator("#conversation-title")));
    await back.click();
    await selectDrafts();
    const menu = page.getByRole("menuitem", {
      name: "Edit draft",
      exact: true,
    });
    if (mobile)
      await page.getByRole("button", { name: "Actions for Fixture 0" }).tap();
    else await first.click({ button: "right" });
    await (mobile ? menu.tap() : menu.click());
    await page.locator("#attach-image:enabled").waitFor();
    assert(await isFocused(composer));
    await page.getByRole("button", { name: "Remove star.png" }).click();
    await draftCount(page, 0);
    await page.locator("#back").click();
    await page.locator("#query").fill("");
    await page.locator('[data-filter="all"][aria-pressed="true"]').waitFor();
    assert(await page.locator('[data-filter="drafts"]').isHidden());
    await first.waitFor();
    await row(page, ids[1]).waitFor();
    assert(!rpc.some((request) => request?.includes(firstLine)));
    assert(!rpc.some((request) => request?.includes("telescope")));
    assert(!rpc.some((request) => request?.includes(noMatch)));
    assert(!rpc.some((request) => request?.toLowerCase().includes("star.png")));
    assert.equal(submissions, 0);
  } finally {
    await context.close();
  }
}

async function checkDraftPlacement(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 800, height: 830 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    let socket;
    const title = "مراجعة الإصدار";
    const thread = {
      id: ids[0],
      name: title,
      cwd: "/work/team/active/nested/releases",
      updatedAt: 1700000000,
      status: { type: "idle" },
      source: "cli",
      canAcceptDirectInput: true,
    };
    const preferences = {
      palette: "github",
      colorScheme: "light",
      desktopFontSizes: { other: 24 },
      mobileFontSizes: { other: 24 },
      sessionColors: { [thread.id]: "teal" },
    };
    await fixture([], ({ peer, id, method, params }) => {
      socket = peer;
      let result;
      if (method === "web/preferences/get") result = preferences;
      else if (method === "thread/list") {
        result = {
          data:
            params.archived || (params.sourceKinds?.length && !params.sectionId)
              ? []
              : [thread],
          nextCursor: null,
        };
      } else if (method === "thread/resume" || method === "thread/read") {
        result = { thread, initialTurnsPage: { data: [], nextCursor: null } };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    const session = row(page, thread.id);
    const chip = session.locator(".draft-marker");
    await page.goto(`${origin}/#token=test`);
    await session.waitFor();
    const date = await session.locator(".row-time").getAttribute("datetime");
    await session.press("Enter");
    const editor = page.locator("#message:enabled");
    await editor.fill("Prepare the release");
    await page.locator("#back").click();
    await draftCount(page, 1);
    await chip.waitFor();
    assert.equal(await chip.count(), 1);
    assert.equal(
      await session.locator(".row-time").getAttribute("datetime"),
      date,
    );
    const name = session.locator(".row-title bdi");
    assert.equal(
      await name.evaluate((n) => getComputedStyle(n).direction),
      "rtl",
    );
    const accessibleName = (await session.ariaSnapshot()).split("\n")[0];
    assert(accessibleName.includes(title));
    assert.equal((accessibleName.match(/\bDraft\b/g) || []).length, 1);
    if (mobile) {
      assert(
        await chip.evaluate((n) => {
          const text = n.parentElement.querySelector("bdi");
          return (
            text.getBoundingClientRect().bottom <=
            n.getBoundingClientRect().top + 1
          );
        }),
      );
    } else {
      const atDate = session.locator(".row-time-with-draft > .draft-marker");
      await atDate.waitFor({ timeout: 4000 });
      assert(
        await atDate.evaluate((n) => {
          const date = n.previousElementSibling.getBoundingClientRect();
          return date.bottom <= n.getBoundingClientRect().top + 1;
        }),
      );
      const original = await session.elementHandle();
      await session.press("Shift+F10");
      const menuItem = page.getByRole("menuitem", {
        name: "Edit draft",
        exact: true,
      });
      await menuItem.focus();
      await page.setViewportSize({ width: 1440, height: 830 });
      await session.locator(".row-title > .draft-marker").waitFor();
      assert(await original.evaluate((n) => n.isConnected));
      assert(await menuItem.evaluate((n) => n === document.activeElement));
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 800, height: 830 });
      await atDate.waitFor();
      socket.send(
        JSON.stringify({
          method: "web/preferences/changed",
          params: { ...preferences, desktopFontSizes: { other: 15 } },
        }),
      );
      await session.locator(".row-title > .draft-marker").waitFor();
    }
    await session.press("Enter");
    assert.equal(await editor.inputValue(), "Prepare the release");
    await editor.fill("");
    await page.locator("#back").click();
    await draftCount(page, 0);
    assert.equal(await chip.count(), 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await checkDraftPlacement(browser, false);
    await checkDraftPlacement(browser, true);
    await check(browser, false);
    await check(browser, true);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
