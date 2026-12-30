const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000019";
async function test(b, action, detached = false) {
  const p = await b.newPage();
  p.setDefaultTimeout(5500);
  let peer,
    principal = true,
    block = false,
    failOwner = false,
    owner = "a",
    ownerChecks = 0,
    saveCalls = 0,
    holdPoint = "",
    releaseOwner,
    requestExpected,
    received,
    state = {
      palette: "github",
      colorScheme: "light",
      mobileFontSizes: { other: 14 },
      resourceMounts: ["/"],
    };
  const updates = [];
  const interruptedSave = action === "beforeAck" || action === "accepted";
  if (interruptedSave) {
    state.fontFamilies = {};
    state.desktopViewerFontSize = 14;
  }
  function expectRequest(method) {
    requestExpected = method;
    const promise = new Promise((resolve) => {
      received = resolve;
    });
    let timer;
    return () =>
      Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out waiting for ${method}`)),
            5500,
          );
        }),
      ]).finally(() => {
        clearTimeout(timer);
        requestExpected = received = undefined;
      });
  }
  await fixture([id], (q) => {
    peer = q.peer;
    if (requestExpected === q.method) received();
    const ans = (r) => q.peer.send(JSON.stringify({ id: q.id, result: r }));
    if (q.method === "initialize" && block) {
      peer.close({ code: 1001, reason: "Disconnected fixture" });
      return true;
    }
    if (q.method === "web/catalogViews/owner") {
      ownerChecks++;
      const unavailable =
        action === "freshMissing" ||
        failOwner ||
        action === "unverifiedFirstMissing";
      const delayed =
        action === "freshSlow" || action === "unverifiedFirstSlow";
      if (delayed) return true;
      if (unavailable) {
        q.peer.send(
          JSON.stringify({
            id: q.id,
            error: { code: -32601, message: "Owner lookup unavailable" },
          }),
        );
        return true;
      }
      const identity = {
        owner: owner.repeat(64),
        accountPrincipal:
          principal && !["weak", "peerWeak", "freshWeak"].includes(action),
      };
      if (holdPoint === "owner") {
        releaseOwner = () => {
          holdPoint = "";
          ans(identity);
        };
        return true;
      }
      ans(identity);
      return true;
    }
    if (q.method === "web/preferences/get") {
      if (holdPoint === "preferences") {
        return true;
      }
      ans(state);
      return true;
    }
    if (q.method === "web/preferences/update") {
      saveCalls++;
      if (action === "beforeAck" && saveCalls === 1) {
        return true;
      }
      updates.push(q.params);
      state = { ...state, ...q.params };
      if (q.params.desktopViewerFontSize === null) delete state.desktopViewerFontSize;
      if (action === "accepted") {
        return true;
      }
      ans(state);
      return true;
    }
    return false;
  })(p.context());
  async function openEditor() {
    if (detached) {
      await p.locator("#thread-actions").click();
      await p
        .getByRole("menuitem", { name: "Preferences…", exact: true })
        .click();
    } else await p.locator("#preferences").click();
  }
  try {
    await p.goto(
      `${origin}/?thread=${id}${detached ? "&view=session" : ""}#token=fixture`,
    );
    await p.locator("#message:enabled").waitFor();
    const identified = expectRequest("web/catalogViews/owner");
    await openEditor();
    await identified();
    const d = p.locator("#dialog"),
      theme = d.locator('select[name="palette"]'),
      name = d.locator('input[name="installationName"]');
    await theme.selectOption("nord");
    if (interruptedSave) {
      await d.getByRole("button", { name: "Restore default fonts" }).click();
      await d.getByRole("textbox", { name: "Slack recipients" }).fill(
        "  @Morgan  \n#project\n@Morgan",
      );
    }
    await d
      .locator('select[name="mobileFontSizes"][data-font-role="other"]')
      .selectOption("24");
    await d.locator("#header-preferences summary").click();
    await name.fill("Edited in this tab");
    assert(
      (await d
        .getByRole("button", { name: "Save", exact: true })
        .isEnabled()) && updates.length === 0,
    );
    if (action.startsWith("fresh")) {
      await d.getByRole("button", { name: "Save", exact: true }).click();
      await d.waitFor({ state: "hidden" });
      assert.equal(saveCalls, 1);
      assert.equal(state.installationName, "Edited in this tab");
      return;
    }
    if (action.startsWith("unverified")) {
      const missingOrigin =
        action === "unverifiedFirstMissing" || action === "unverifiedFirstSlow";
      if (!missingOrigin) failOwner = true;
      block = true;
      peer.close({ code: 1001, reason: "Reconnect fixture" });
      await p.waitForFunction(
        () =>
          document.getElementById("connection").dataset.state ===
          "disconnected",
      );
      block = false;
      await p.waitForFunction(
        () =>
          document.getElementById("connection").dataset.state === "connected",
      );
      const discard = d.getByRole("button", {
        name: "Discard edits",
        exact: true,
      });
      await discard.waitFor();
      await p.keyboard.press("Escape");
      assert(await d.isVisible());
      assert.equal(await name.isVisible(), false);
      assert.equal(
        await d.getByRole("button", { name: "Save", exact: true }).isEnabled(),
        false,
      );
      assert.equal(saveCalls, 0);
      const retry = d.getByRole("button", {
        name: "Retry account check",
        exact: true,
      });
      if (missingOrigin) {
        assert.equal(await retry.isVisible(), false);
        await discard.click();
      } else {
        failOwner = false;
        if (action === "unverifiedChanged") owner = "b";
        const read = expectRequest("web/catalogViews/owner");
        await retry.click();
        await read();
        if (action === "unverifiedRetry") {
          await name.waitFor();
          assert.equal(await name.inputValue(), "Edited in this tab");
          await d.getByRole("button", { name: "Save", exact: true }).click();
        }
      }
      await d.waitFor({ state: "hidden" });
      assert.equal(saveCalls, Number(action === "unverifiedRetry"));
      return;
    }
    if (action.startsWith("peer")) {
      const save = d.getByRole("button", { name: "Save", exact: true });
      async function lose() {
        block = true;
        peer.close({ code: 1001, reason: "Private connection interrupted" });
        await p.waitForFunction(
          () =>
            document.getElementById("connection").dataset.state ===
            "disconnected",
        );
      }
      async function reattach() {
        const held = expectRequest("web/catalogViews/owner");
        holdPoint = "owner";
        block = false;
        await p.waitForFunction(
          () =>
            document.getElementById("connection").dataset.state === "connected",
        );
        await held();
      }
      await lose();
      await reattach();
      if (action !== "peerHeldSave") {
        await lose();
        owner = action === "peerChanged" ? "b" : "a";
        if (action === "peerStrength") principal = false;
        await reattach();
      }
      const visibleWhileUnverified = await name.isVisible(),
        enabledWhileUnverified = await save.isEnabled();
      if (action === "peerHeldSave")
        await save.evaluate((button) => button.click());
      const earlyWrites = saveCalls;
      assert(!(await p.title()).includes("Edited in this tab"));
      releaseOwner();
      if (action === "peerChanged" || action === "peerStrength") {
        await d.waitFor({ state: "hidden" });
        const open = await d.isVisible();
        if (open) await save.evaluate((button) => button.click());
        assert.deepEqual(
          { oldEditorOpen: open, writes: saveCalls },
          { oldEditorOpen: false, writes: 0 },
        );
      } else if (action !== "peerHeldSave") {
        await name.waitFor();
        assert.equal(await name.inputValue(), "Edited in this tab");
        await save.click();
        await d.waitFor({ state: "hidden" });
        assert.equal(saveCalls, 1);
      }
      assert.deepEqual(
        {
          fieldVisible: visibleWhileUnverified,
          saveEnabled: enabledWhileUnverified,
          writes: earlyWrites,
        },
        { fieldVisible: false, saveEnabled: false, writes: 0 },
      );
      return;
    }
    if (interruptedSave) {
      const held = expectRequest("web/preferences/update");
      await d.getByRole("button", { name: "Save", exact: true }).click();
      await held();
      assert.equal(saveCalls, 1);
    }
    if (action === "quota")
      await p.evaluate(() => {
        const raw = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) {
          if (k === "codex-pending-preferences")
            throw new DOMException("Full", "QuotaExceededError");
          return raw.call(this, k, v);
        };
      });
    block = true;
    peer.close({ code: 1001, reason: "Host restart" });
    await p.waitForFunction(
      () =>
        document.querySelector("#connection").dataset.state === "disconnected",
    );
    if (action === "lateCancel") {
      await p.evaluate(() =>
        window.addEventListener(
          "codex:before-reconnect-reload",
          (event) => event.preventDefault(),
          { once: true },
        ),
      );
    }
    const ok = await p.evaluate(() =>
      window.dispatchEvent(
        new Event("codex:before-reconnect-reload", { cancelable: true }),
      ),
    );
    if (action === "quota" || action === "weak") {
      assert.equal(ok, false);
      await d
        .getByRole("alert")
        .filter({ hasText: "could not preserve" })
        .waitFor();
      assert.equal(await name.inputValue(), "Edited in this tab");
      await p.evaluate(() => {
        window.fixtureRetry = 0;
        window.addEventListener(
          "codex:retry-reconnect",
          () => window.fixtureRetry++,
        );
      });
      await p.keyboard.press("Escape");
      await d.waitFor({ state: "hidden" });
      await p.waitForFunction(() => window.fixtureRetry === 1);
      assert.equal(updates.length, 0);
      return;
    }
    if (action === "lateCancel" || action === "clone") {
      assert.equal(ok, action === "clone");
      block = false;
      if (action === "clone") {
        const next = p.context().waitForEvent("page");
        await p.evaluate(() => window.open(location.href, "_blank"));
        const other = await next;
        await other.waitForLoadState("domcontentloaded");
        await other.waitForTimeout(300);
        assert.equal(
          await other.locator("#dialog").isVisible(),
          false,
          "A cloned tab must not claim the editor",
        );
        await other.close();
      }
      await Promise.all([
        p.waitForNavigation(),
        p.evaluate(() => location.replace(location.href)),
      ]);
      await p.locator("#message:enabled").waitFor();
      if (action === "clone") await d.waitFor({ state: "visible" });
      else await p.waitForTimeout(250);
      assert.equal(
        await d.isVisible(),
        action === "clone",
        "Only a confirmed replacement of its own page restores the editor",
      );
      assert.equal(updates.length, 0);
      return;
    }
    if (action.endsWith("Interrupted") || action.endsWith("Rotated")) {
      holdPoint = action.startsWith("owner") ? "owner" : "preferences";
      const held = expectRequest(
        holdPoint === "owner"
          ? "web/catalogViews/owner"
          : "web/preferences/get",
      );
      block = false;
      await Promise.all([
        p.waitForNavigation(),
        p.evaluate(() => location.replace(location.href)),
      ]);
      await held();
      holdPoint = "";
      block = action.endsWith("Rotated");
      peer.close({ code: 1001, reason: "Second disconnect" });
      if (block) {
        await p.waitForFunction(
          () =>
            document.querySelector("#connection").dataset.state ===
            "disconnected",
        );
        if (action === "ownerQuotaRotated") {
          await p.evaluate(() => {
            const set = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
              if (key === "codex-pending-preferences")
                throw new DOMException("Full", "QuotaExceededError");
              return set.call(this, key, value);
            };
            window.fixtureRetry = 0;
            window.addEventListener(
              "codex:retry-reconnect",
              () => window.fixtureRetry++,
            );
          });
          assert.equal(
            await p.evaluate(() =>
              window.dispatchEvent(
                new Event("codex:before-reconnect-reload", {
                  cancelable: true,
                }),
              ),
            ),
            false,
          );
          assert.equal(await d.isVisible(), false);
          await p
            .getByRole("button", {
              name: "Discard unsaved preferences and reconnect",
            })
            .click();
          assert.equal(await p.evaluate(() => window.fixtureRetry), 1);
        }
        assert(
          await p.evaluate(() =>
            window.dispatchEvent(
              new Event("codex:before-reconnect-reload", { cancelable: true }),
            ),
          ),
        );
        if (action === "prefsAccountRotated") owner = "b";
        block = false;
        await Promise.all([
          p.waitForNavigation(),
          p.evaluate(() => location.replace(location.href)),
        ]);
        if (
          action === "ownerQuotaRotated" ||
          action === "prefsAccountRotated"
        ) {
          await p.locator("#message:enabled").waitFor();
          await p.waitForTimeout(150);
          assert.equal(await d.isVisible(), false);
          assert.equal(updates.length, 0);
          return;
        }
      }
      await d.getByRole("heading", { name: "Preferences" }).waitFor();
      assert.equal(await theme.inputValue(), "nord");
      assert.equal(await name.inputValue(), "Edited in this tab");
      assert.equal(updates.length, 0);
      return;
    }
    assert(ok);
    block = false;
    if (action === "account") owner = "b";
    if (action === "route") {
      const url = new URL(p.url());
      url.searchParams.set("thread", "00000000-0000-4000-8000-000000000029");
      await p.goto(url.href);
    } else
      await Promise.all([
        p.waitForNavigation(),
        p.evaluate(() => location.replace(location.href)),
      ]);
    if (action === "route") {
      await p.waitForFunction(
        () =>
          document.querySelector("#connection")?.dataset.state === "connected",
      );
      await p.waitForTimeout(200);
      assert(!(await d.isVisible()));
      assert.equal(updates.length, 0);
      return;
    }
    await p.locator("#message:enabled").waitFor();
    if (action === "account") {
      await p.waitForTimeout(250);
      assert(!(await d.isVisible()));
      return;
    }
    await d.getByRole("heading", { name: "Preferences" }).waitFor();
    assert.equal(await theme.inputValue(), "nord");
    assert.equal(
      await d
        .locator('select[name="mobileFontSizes"][data-font-role="other"]')
        .inputValue(),
      "24",
    );
    assert.equal(await name.inputValue(), "Edited in this tab");
    assert.equal(
      await d.locator("#header-preferences").evaluate((x) => x.open),
      true,
    );
    if (interruptedSave) {
      const saved = action === "accepted";
      assert.equal(
        await d.getByRole("textbox", { name: "Slack recipients" }).inputValue(),
        "@Morgan\n#project",
      );
      await d
        .getByRole("status")
        .filter({
          hasText: saved ? "already has these settings" : "not confirmed",
        })
        .waitFor();
      assert.equal(
        await d.getByRole("button", { name: "Save", exact: true }).isEnabled(),
        !saved,
      );
      assert.equal(saveCalls, 1);
      assert.equal(updates.length, Number(saved));
      await d.getByRole("button", { name: saved ? "Cancel" : "Save", exact: true }).click();
      await d.waitFor({ state: "hidden" });
      assert.equal(saveCalls, saved ? 1 : 2);
      assert.equal(updates[0].desktopViewerFontSize, null);
      assert(!Object.hasOwn(updates[0], "mobileViewerFontSize"));
      return;
    }
    assert.equal(updates.length, 0);
    if (action === "save") {
      await d.getByRole("button", { name: "Save", exact: true }).click();
      await d.waitFor({ state: "hidden" });
      assert.deepEqual(updates, [
        {
          palette: "nord",
          mobileFontSizes: { other: 24 },
          installationName: "Edited in this tab",
        },
      ]);
    } else {
      await d.getByRole("button", { name: "Cancel", exact: true }).click();
      assert.equal(updates.length, 0);
      await openEditor();
      assert.equal(await theme.inputValue(), "github");
    }
    assert(ownerChecks >= 2);
  } finally {
    await p.close();
  }
}
async function catalogBehindRestoredEditor(
  browser,
  phone,
  action,
  search = false,
) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1190, height: 780 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5500);
  try {
    const threads = Array.from({ length: 130 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: `${index >= 80 ? "Older " : ""}Inventory report ${index + 1}`,
      cwd: "/inventory",
      source: "cli",
      updatedAt: 1700000000 - index,
      status: { type: "idle" },
      historyMode: "paginated",
      canAcceptDirectInput: true,
    }));
    let peer,
      offline = false,
      replaced = false,
      writes = 0,
      preferences = { colorScheme: "light", palette: "github" };
    await fixture([], (request) => {
      peer = request.peer;
      const reply = (result) =>
        request.peer.send(JSON.stringify({ id: request.id, result }));
      if (offline && request.method === "initialize")
        peer.close({ code: 1001, reason: "Test host restart" });
      else if (request.method === "initialize")
        reply({ userAgent: "fixture/0.174.0" });
      else if (request.method === "web/catalogViews/owner")
        reply({ owner: "a".repeat(64), accountPrincipal: true });
      else if (request.method === "web/preferences/get") reply(preferences);
      else if (request.method === "web/preferences/update") {
        writes++;
        preferences = { ...preferences, ...request.params };
        reply(preferences);
      } else if (request.method === "thread/list") {
        const {
          archived,
          sectionId,
          sourceKinds,
          cursor,
          limit,
          searchTerm,
          includedThreadIds,
        } = request.params;
        const rows =
          archived || sectionId || sourceKinds?.length
            ? []
            : threads.filter(
                (row) =>
                  (!searchTerm ||
                    row.name
                      .toLowerCase()
                      .includes(searchTerm.toLowerCase())) &&
                  (!includedThreadIds || includedThreadIds.includes(row.id)),
              );
        const start = Number(cursor ?? 0),
          end = start + limit;
        const result = {
          data: rows.slice(start, end),
          nextCursor: end < rows.length ? String(end) : null,
        };
        if (replaced && rows.length && limit > 25)
          setTimeout(() => reply(result), 180);
        else reply(result);
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    const list = page.locator("#session-list .session-row"),
      more = page.locator("#more-sessions:not([aria-disabled])");
    await list.first().waitFor();
    if (search) {
      await page.locator("#query").fill("Older");
      const lookup = page.locator("#catalog-lookup");
      await lookup.click();
      await lookup.getByText("More title matches", { exact: true }).waitFor();
      await lookup.click();
    } else {
      for (const required of [50, 75]) {
        await more.evaluate((node) => node.click());
        await list.nth(required - 1).waitFor({ state: "attached" });
      }
    }
    const target = threads[search ? 113 : 54].id;
    await page
      .locator(`.session-row[data-thread-id="${target}"]`)
      .waitFor({ state: "attached" });
    await page.waitForFunction((id) => {
      const row = document.querySelector(
          `.session-row[data-thread-id="${id}"]`,
        ),
        catalog = document.getElementById("catalog");
      const distance =
        row.getBoundingClientRect().top -
        catalog.getBoundingClientRect().top -
        8;
      catalog.scrollTop += distance;
      window.alignedOnRow =
        Math.abs(distance) <= 1 ? (window.alignedOnRow || 0) + 1 : 0;
      return window.alignedOnRow >= 8;
    }, target);
    const row = page.locator(`.session-row[data-thread-id="${target}"]`);
    const offset = await row.evaluate(
      (node) =>
        node.getBoundingClientRect().top -
        document.getElementById("catalog").getBoundingClientRect().top,
    );
    const editor = page.locator("#dialog");
    await page.locator("#preferences").click();
    await editor.locator('select[name="palette"]').selectOption("nord");
    offline = true;
    peer.close({ code: 1001, reason: "Test host restart" });
    await page.waitForFunction(
      () =>
        document.getElementById("connection").dataset.state === "disconnected",
    );
    offline = false;
    replaced = true;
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
    await editor.getByRole("heading", { name: "Preferences" }).waitFor();
    const restored = () =>
      page.waitForFunction(
        ({ id, top }) => {
          const node = document.querySelector(
            `.session-row[data-thread-id="${id}"]`,
          );
          return (
            node &&
            Math.abs(
              node.getBoundingClientRect().top -
                document.getElementById("catalog").getBoundingClientRect().top -
                top,
            ) <= 2
          );
        },
        { id: target, top: offset },
      );
    if (action === "Cancel") await restored();
    assert(
      await editor.evaluate((node) => node.contains(document.activeElement)),
    );
    assert.equal(
      await editor.locator('select[name="palette"]').inputValue(),
      "nord",
    );
    await editor.getByRole("button", { name: action, exact: true }).click();
    await editor.waitFor({ state: "hidden" });
    await restored();
    assert.equal(
      await page.locator("#query").inputValue(),
      search ? "Older" : "",
    );
    assert.equal(writes, Number(action === "Save"));
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const a of [
        "unverifiedFirstMissing",
        "unverifiedFirstSlow",
        "unverifiedRetry",
        "unverifiedChanged",
        "freshWeak",
        "freshMissing",
        "freshSlow",
        "peerChanged",
        "peerHeldSave",
        "peerSame",
        "peerWeak",
        "peerStrength",
        "lateCancel",
        "clone",
        "ownerInterrupted",
        "prefsInterrupted",
        "ownerRotated",
        "prefsRotated",
        "ownerQuotaRotated",
        "prefsAccountRotated",
        "beforeAck",
        "accepted",
        "cancel",
        "save",
        "account",
        "quota",
        "route",
        "weak",
      ]) {
        await test(b, a);
        if (a === "cancel" || a === "save") await test(b, a, true);
      }
      for (const phone of [false, true]) {
        await catalogBehindRestoredEditor(b, phone, "Save");
        await catalogBehindRestoredEditor(b, phone, "Cancel");
        await catalogBehindRestoredEditor(b, phone, "Cancel", true);
      }
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
