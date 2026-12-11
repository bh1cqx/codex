const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rows = Array.from({ length: 128 }, (_, i) => ({
  id: id(i + 1),
  name: `Notebook ${i + 1}`,
  cwd: i === 126 ? "/images" : "/notes",
  updatedAt: 300 - i,
  status: { type: "idle" },
  canAcceptDirectInput: true,
  historyMode: "paginated",
}));
const [imageRow, textRow] = rows.slice(-2);
const text = "Finish the vaportrail diagram";
const fileName = "private-comet.png";
const bytes =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==";

async function check(browser, touch, indexed) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 830 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    let catalog = [textRow, imageRow];
    let unavailable = false;
    const rpc = [];
    await fixture(
      rows.map((row) => row.id),
      ({ id: seq, peer, method, params }) => {
        rpc.push({ method, params });
        let result;
        if (method === "initialize") {
          result = { userAgent: indexed ? "codex/0.174.0" : "codex/0.170.0" };
        } else if (method === "web/preferences/get") {
          result = {
            palette: "github",
            colorScheme: "system",
            sessionColors: { [textRow.id]: "rose", [rows[0].id]: "blue" },
          };
        } else if (method === "thread/list") {
          let source =
            params.sectionId || params.sourceKinds?.length ? [] : catalog;
          if (params.includedThreadIds) {
            assert.equal(params.currentAccountOnly, true);
            assert.equal(params.useStateDbOnly, true);
            assert.notEqual(params.archived, true);
            if (unavailable) {
              peer.send(
                JSON.stringify({
                  id: seq,
                  error: { code: -32000, message: "Try again" },
                }),
              );
              return true;
            }
            source = source.filter((row) =>
              params.includedThreadIds.includes(row.id),
            );
          }
          const start = Number(params.cursor ?? 0);
          const end = start + params.limit;
          result = {
            data: source.slice(start, end),
            nextCursor: end < source.length ? String(end) : null,
          };
        } else if (method === "thread/read" || method === "thread/resume") {
          const thread = catalog.find((row) => row.id === params.threadId);
          assert(thread, "Only catalogued sessions may be opened");
          result = { thread, initialTurnsPage: { data: [], nextCursor: null } };
        } else return false;
        peer.send(JSON.stringify({ id: seq, result }));
        return true;
      },
    )(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const hit = (node) => (touch ? node.tap() : node.click());
    const row = (thread) =>
      page.locator(`.session-row[data-thread-id="${thread.id}"]`);
    const selectDrafts = () =>
      touch
        ? page.locator("#more-filters").selectOption("drafts")
        : hit(page.locator('[data-filter="drafts"]'));
    const color = async (name) => {
      await hit(
        page.getByRole("button", { name: /^Filter by session color/i }),
      );
      await hit(page.getByRole("menuitemradio", { name, exact: true }));
    };
    const expectRows = (...threads) =>
      page.waitForFunction(
        (ids) => {
          const visible = [
            ...document.querySelectorAll("#session-list .session-row"),
          ]
            .map((node) => node.dataset.threadId)
            .sort();
          return (
            visible.length === ids.length &&
            visible.every((value, i) => value === ids[i])
          );
        },
        threads.map((t) => t.id).sort(),
      );
    const filterCount = (value) =>
      page.waitForFunction(
        (v) =>
          document.querySelector('[data-filter="drafts"] .count')
            .textContent === v,
        value,
      );
    const lookups = () => rpc.filter((r) => r.params?.includedThreadIds);
    await page.goto(origin + "/#token=test");
    await hit(row(textRow));
    await page.locator("#message").fill(text);
    await hit(page.locator("#back"));
    await hit(row(imageRow));
    await page.locator("#image-files").setInputFiles({
      name: fileName,
      mimeType: "image/png",
      buffer: Buffer.from(bytes, "base64"),
    });
    await page
      .getByRole("button", { name: `Remove ${fileName}`, exact: true })
      .waitFor();
    await hit(page.locator("#back"));
    await filterCount("2");
    await page.evaluate(
      ({ missing, whitespace }) => {
        sessionStorage.setItem(
          `codex-draft:${missing}`,
          "unlisted private draft",
        );
        sessionStorage.setItem(`codex-draft:${whitespace}`, " \n");
      },
      { missing: id(150), whitespace: id(126) },
    );

    catalog = rows;
    await page.reload();
    await row(rows[0]).waitFor();
    await filterCount("0+");
    if (touch)
      assert.match(
        await page
          .locator('#more-filters option[value="drafts"]')
          .textContent(),
        /0\+/,
      );
    else assert(await page.locator('[data-filter="drafts"]').isVisible());
    assert(
      !lookups().some((r) => r.params.includedThreadIds.includes(textRow.id)),
    );
    await selectDrafts();
    if (!indexed) {
      await expectRows();
      for (let i = 0; i < 5; i++) {
        await hit(page.locator("#more-sessions"));
        await page.waitForFunction(
          () =>
            !document
              .querySelector("#more-sessions")
              .hasAttribute("aria-disabled"),
        );
      }
    }
    await expectRows(textRow, imageRow);
    await filterCount("2");
    assert(await page.locator("#more-sessions").isHidden());
    assert.equal(
      lookups().some((r) => r.params.includedThreadIds.includes(imageRow.id)),
      indexed,
    );
    assert(
      !lookups().some((r) => r.params.includedThreadIds.includes(id(126))),
    );

    const withFiles = page.getByRole("button", { name: "With attachments" });
    await hit(withFiles);
    await expectRows(imageRow);
    await filterCount("1");
    if (indexed) {
      const start = lookups().length;
      await page.reload();
      await expectRows(imageRow);
      assert.equal(await withFiles.getAttribute("aria-pressed"), "true");
      const ids = lookups()
        .slice(start)
        .flatMap((r) => r.params.includedThreadIds);
      assert(ids.includes(imageRow.id));
      assert(!ids.includes(textRow.id));
    }
    await hit(withFiles);
    await expectRows(textRow, imageRow);
    await filterCount("2");

    const beforeSearch = lookups().length;
    await page.locator("#query").fill("vaportrail");
    await expectRows(textRow);
    await row(textRow)
      .locator(".snippet mark")
      .getByText("vaportrail", { exact: true })
      .waitFor();
    assert(await page.locator("#search-all-sessions").isHidden());
    await page.locator("#query").fill("");
    await expectRows(textRow, imageRow);
    assert.equal(lookups().length, beforeSearch);
    if (!indexed) return;
    unavailable = true;
    await hit(page.locator("#refresh"));
    const retry = page.locator("#retry-catalog");
    await retry.waitFor();
    await expectRows(textRow, imageRow);
    unavailable = false;
    await hit(retry);
    await retry.waitFor({ state: "hidden" });
    await expectRows(textRow, imageRow);
    await color("Any color");
    await expectRows(textRow);
    await color("Blue");
    await expectRows();
    await color("Rose");
    await expectRows(textRow);
    await color("All sessions");
    await expectRows(textRow, imageRow);
    await hit(page.locator("#filter-directory"));
    await hit(page.getByRole("button", { name: "/images", exact: true }));
    await expectRows(imageRow);
    await page.reload();
    await expectRows(imageRow);
    await hit(page.locator("#clear-directory"));
    await expectRows(imageRow, textRow);

    const fresh = await ctx.newPage();
    await fresh.goto(origin + "/#token=test");
    await fresh.locator(".session-row").first().waitFor();
    assert.equal(
      await fresh.locator('[data-filter="drafts"] .count').textContent(),
      "0",
    );
    assert.equal(await fresh.locator(".draft-marker").count(), 0);
    await fresh.close();

    await hit(row(imageRow));
    await hit(
      page.getByRole("button", { name: `Remove ${fileName}`, exact: true }),
    );
    await hit(page.locator("#back"));
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    await expectRows(textRow);
    assert(await row(textRow).evaluate((el) => el === document.activeElement));
    await hit(row(textRow));
    const composer = page.locator("#message");
    assert.equal(await composer.inputValue(), text);
    await composer.fill("");
    await hit(page.locator("#back"));
    await page.locator('[data-filter="all"][aria-pressed="true"]').waitFor();
    await row(rows[0]).waitFor();
    assert.equal(await row(textRow).locator(".draft-marker").count(), 0);
    const sent = JSON.stringify(rpc);
    for (const privateContent of [
      text,
      "vaportrail",
      fileName,
      bytes,
      "unlisted private draft",
    ])
      assert(!sent.includes(privateContent));
  } finally {
    await ctx.close();
  }
}

async function recentEdits(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1360, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  page.setDefaultTimeout(5000);
  const [pinned, legacy, typed, attached] = rows
    .slice(0, 4)
    .map((row, i) => ({ ...row, name: "Same title", updatedAt: 400 - i }));
  const catalog = [pinned, legacy, typed, attached];
  let owner = catalog,
    peer,
    sent = 0;
  const order = async (...expected) => {
    await page.waitForFunction(
      (ids) =>
        [...document.querySelectorAll("#session-list .session-row")]
          .map((r) => r.dataset.threadId)
          .join() === ids.join(),
      expected.map((t) => t.id),
    );
  };
  try {
    await fixture(
      catalog.map((t) => t.id),
      ({ peer: socket, method, id, params }) => {
        peer = socket;
        const reply = (result) => peer.send(JSON.stringify({ id, result }));
        if (method === "initialize") reply({ userAgent: "codex/0.174.0" });
        else if (method === "thread/list")
          reply({
            data:
              params.archived || params.sourceKinds?.length
                ? []
                : params.sectionId
                  ? owner.filter((t) => t === pinned)
                  : owner.filter(
                      (t) =>
                        !params.includedThreadIds ||
                        params.includedThreadIds.includes(t.id),
                    ),
            nextCursor: null,
          });
        else if (method === "web/preferences/get")
          reply({ palette: "github", sessionListWidth: 240 });
        else if (method === "thread/resume" || method === "thread/read")
          reply({
            thread: owner.find((t) => t.id === params.threadId),
            initialTurnsPage: { data: [], nextCursor: null },
          });
        else {
          if (method === "turn/start") sent++;
          return false;
        }
        return true;
      },
    )(page);
    await page.goto(origin + "/#token=fixture");
    const row = (t) => page.locator(`.session-row[data-thread-id="${t.id}"]`),
      field = page.locator("#message"),
      back = page.locator("#back");
    const hit = (loc) => (touch ? loc.tap() : loc.click());
    async function status(key) {
      const button = page.locator(`#filters [data-filter="${key}"]`);
      if ((await button.getAttribute("aria-pressed")) === "true") return;
      if (touch && key === "drafts")
        await page.locator("#more-filters").selectOption(key);
      else await hit(button);
    }
    await page.evaluate(
      (ids) =>
        ids.forEach((id) =>
          sessionStorage.setItem(`codex-draft:${id}`, "Same first line"),
        ),
      [pinned.id, legacy.id, typed.id],
    );
    await page.reload();
    await order(...catalog);
    const date = await row(typed).locator(".row-time").getAttribute("datetime");
    await status("drafts");
    await order(pinned, legacy, typed);
    if (touch) {
      await hit(row(typed));
      await field.tap();
    } else await row(typed).press("Enter");
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      let failOnce = true;
      Storage.prototype.setItem = function (key, value) {
        if (key === "codex-draft-edit-order" && failOnce) {
          failOnce = false;
          throw new DOMException("Test quota", "QuotaExceededError");
        }
        return save.call(this, key, value);
      };
    });
    await field.press("End");
    await field.press("Shift+Enter");
    await page.keyboard.type("Edited second line");
    if (!touch) {
      await order(pinned, typed, legacy);
      assert(await field.evaluate((n) => n === document.activeElement));
    }
    await hit(back);
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    await order(pinned, typed, legacy);
    assert.equal(
      await row(typed).locator(".row-time").getAttribute("datetime"),
      date,
    );
    await page.reload();
    await order(pinned, typed, legacy);
    await status("all");
    await order(...catalog);
    await hit(row(attached));
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (blob) {
        window.finishDraftRead = () => read.call(this, blob);
      };
    });
    await page.locator("#image-files").setInputFiles({
      name: fileName,
      mimeType: "image/png",
      buffer: Buffer.from(bytes, "base64"),
    });
    await page
      .getByRole("button", { name: `Remove ${fileName}`, exact: true })
      .waitFor();
    const firstFilters = await page.evaluateHandle(() => {
      const workspace = document.getElementById("workspace");
      const result = Promise.withResolvers();
      const observer = new MutationObserver(() => {
        if (workspace.classList.contains("reading")) return;
        observer.disconnect();
        const hit = (node) => {
          const bounds = node.getBoundingClientRect();
          return bounds.width > 0 && node.contains(document.elementFromPoint(
            bounds.left + bounds.width / 2, bounds.top + bounds.height / 2,
          ));
        };
        const direct = document.querySelector('#filters [data-filter="drafts"]');
        const more = document.getElementById("more-filters");
        result.resolve({
          direct: hit(direct), overflow: hit(more),
          offered: !more.querySelector('[value="drafts"]').disabled,
        });
      });
      observer.observe(workspace, { attributes: true, attributeFilter: ["class"] });
      return { readingEnded: result.promise };
    });
    await hit(back);
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    const first = await firstFilters.evaluate((capture) => capture.readingEnded);
    await firstFilters.dispose();
    assert.deepEqual(first, { direct: !touch, overflow: touch, offered: touch });
    await status("drafts");
    await order(pinned, attached, typed, legacy);
    await hit(row(typed));
    await field.waitFor();
    await page.waitForFunction(
      () => !document.getElementById("message").disabled,
    );
    await field.fill((await field.inputValue()) + "!");
    await hit(back);
    await order(pinned, typed, attached, legacy);
    await page.evaluate(() => window.finishDraftRead());
    await hit(row(attached));
    await page.locator("#attachments img").waitFor();
    await hit(back);
    await order(pinned, typed, attached, legacy);
    await hit(row(attached));
    const remove = page.getByRole("button", {
      name: `Remove ${fileName}`,
      exact: true,
    });
    await hit(remove);
    await hit(
      page.getByRole("button", {
        name: `Undo removal of ${fileName}`,
        exact: true,
      }),
    );
    await remove.waitFor();
    await hit(back);
    await order(pinned, attached, typed, legacy);
    await page.reload();
    await order(pinned, attached, typed, legacy);
    await page.locator("#grouping").selectOption("directory");
    await order(...catalog);
    await page.locator("#grouping").selectOption("recent");
    await order(pinned, attached, typed, legacy);
    await hit(row(typed));
    await field.evaluate((n) =>
      n.dispatchEvent(new Event("input", { bubbles: true })),
    );
    await hit(back);
    await order(pinned, attached, typed, legacy);
    await hit(row(attached));
    await hit(
      page.getByRole("button", { name: `Remove ${fileName}`, exact: true }),
    );
    await hit(back);
    await order(pinned, typed, legacy);
    owner = [legacy];
    peer.send(
      JSON.stringify({
        method: "account/updated",
        params: { authMode: "chatgpt" },
      }),
    );
    await order(legacy);
    await status("drafts");
    await order(legacy);
    assert.equal(sent, 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true])
      for (const indexed of [true, false]) await check(browser, touch, indexed);
    for (const touch of [false, true]) await recentEdits(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
