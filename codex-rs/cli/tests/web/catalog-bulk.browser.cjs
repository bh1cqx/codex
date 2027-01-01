const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { fixture, origin } = require("./row-actions.browser.cjs");
const sessionIds = (length) =>
  Array.from(
    { length },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
const ids = sessionIds(6);
const names = [
  "North report",
  "South report",
  "West report",
  "East report",
  "Index notes",
  "Daily notes",
];
const [a, b, c, d, e, f] = ids;
function host(catalogIds = ids, loaded = []) {
  const pins = new Set([a]),
    archived = new Set(),
    peers = new Set(),
    requests = [];
  const records = catalogIds.map((id, i) => ({
    id,
    name: names[i] ?? `Sample ${i + 1}`,
    cwd: "/workspace/reports",
    model: "gpt-5.4",
    source: "cli",
    updatedAt: 1800000000 - i,
    status:
      i === 1 || i === 3
        ? { type: "active", activeFlags: [] }
        : { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const notify = (method, params) => {
    for (const peer of peers) peer.send(JSON.stringify({ method, params }));
  };
  let owner = "a".repeat(64), principal = true, ownerReply, catalogPage;
  let archiveFailure = null,
    held = null,
    listTmuxAfter = null,
    offline = false;
  return {
    records,
    requests,
    pins,
    archived,
    setPinned(id, value) {
      if (value) pins.add(id);
      else pins.delete(id);
      notify("thread/section/changed", { threadId: id, sectionId: value ? "01984de2-8f74-7c91-a3b2-5c5e937cf318" : null });
    },
    delayTmuxList() {
      let release;
      listTmuxAfter = new Promise((r) => (release = r));
      return release;
    },
    failArchive(id) {
      archiveFailure = id;
    },
    holdArchive(id) {
      let ready, release;
      const started = new Promise((r) => (ready = r)),
        wait = new Promise((r) => (release = r));
      held = { id, ready, wait };
      return { started, release };
    },
    holdCatalogPage() {
      let started, release;
      const requested = new Promise((resolve) => (started = resolve));
      const wait = new Promise((resolve) => (release = resolve));
      catalogPage = () => {
        catalogPage = null;
        started();
        return wait;
      };
      return { requested, release };
    },
    accountChanged() {
      notify("account/updated", {});
    },
    rename(id, name) {
      records.find(record => record.id === id).name = name;
      notify("thread/name/updated", { threadId: id, threadName: name });
    },
    remove(id) {
      archived.add(id);
      notify("thread/archived", { threadId: id });
    },
    reconnect(nextOwner = owner, accountPrincipal = true) {
      offline = false;
      owner = nextOwner;
      principal = accountPrincipal;
      for (const peer of peers) peer.close();
    },
    holdOwnerCheck() {
      let ready, release;
      const started = new Promise((resolve) => (ready = resolve));
      const held = new Promise((resolve) => (release = resolve));
      ownerReply = (reply) => {
        ready();
        held.then(reply);
      };
      return { started, release };
    },
    disconnect() {
      offline = true;
      for (const peer of peers) peer.close();
    },
    async setup(ctx) {
      await fixture(catalogIds, ({ id, method, params, peer }) => {
        if (offline) {
          peer.close();
          return true;
        }
        if (!peers.has(peer)) {
          peers.add(peer);
          peer.onClose(() => peers.delete(peer));
        }
        const send = (r) => peer.send(JSON.stringify({ id, result: r }));
        const fail = (message) =>
          peer.send(JSON.stringify({ id, error: { code: -32000, message } }));
        requests.push({ method, params });
        switch (method) {
          case "web/catalogViews/owner": {
            const reply = () => principal === "error"
              ? fail("Account unavailable")
              : send({ owner, ...(principal !== null && { accountPrincipal: principal }) });
            if (ownerReply) {
              const hold = ownerReply;
              ownerReply = null;
              hold(reply);
            } else reply();
            break;
          }
          case "thread/loaded/list":
            send({ data: loaded, nextCursor: null });
            break;
          case "thread/list": {
            const source = records.filter(
              (t) =>
                archived.has(t.id) === (params.archived === true) &&
                (!params.sectionId || pins.has(t.id)) &&
                (!params.cwd || t.cwd === params.cwd) &&
                (!params.includedThreadIds ||
                  params.includedThreadIds.includes(t.id)) &&
                (!params.sourceKinds?.length ||
                  params.sourceKinds.includes(t.source)),
            );
            const start = Number(params.cursor ?? 0),
              end = start + (params.limit ?? source.length);
            const result = {
              data: source.slice(start, end),
              nextCursor: end < source.length ? String(end) : null,
              readStates: {},
            };
            if (catalogPage) catalogPage().then(() => send(result));
            else send(result);
            break;
          }
          case "thread/read":
          case "thread/resume":
            send({
              thread: records.find((t) => t.id === params.threadId),
              initialTurnsPage: { data: [], nextCursor: null },
            });
            break;
          case "thread/section/move": {
            if (params.sectionId) pins.add(params.threadId);
            else pins.delete(params.threadId);
            send({});
            notify("thread/section/changed", {
              threadId: params.threadId,
              sectionId: params.sectionId,
            });
            break;
          }
          case "thread/archive": {
            const target = params.threadId;
            const act = () => {
              if (archiveFailure === target)
                fail("Sample storage is temporarily busy.");
              else {
                archived.add(target);
                send({});
                notify("thread/archived", { threadId: target });
              }
            };
            if (held?.id === target) {
              const { ready, wait } = held;
              held = null;
              ready();
              wait.then(act);
            } else act();
            break;
          }
          case "thread/unarchive": {
            const target = params.threadId;
            assert(archived.delete(target));
            send({ thread: records.find((record) => record.id === target) });
            notify("thread/unarchived", { threadId: target });
            break;
          }
          case "web/tmux/list": {
            const answer = () =>
              send({
                sessions: [
                  { id: "$9", name: "Review samples" },
                  { id: "$7", name: "Other work" },
                ],
              });
            if (listTmuxAfter) {
              listTmuxAfter.then(answer);
              listTmuxAfter = null;
            } else answer();
            break;
          }
          case "web/tmux/open":
            send({ reused: false });
            break;
          default:
            return false;
        }
        return true;
      })(ctx);
    },
  };
}
const row = (p, id) => p.locator(`.session-row[data-thread-id="${id}"]`),
  entry = (p, id) => row(p, id).locator("xpath=ancestor::li[1]"),
  menu = (p) => p.locator("#row-menu"),
  item = (p, label) =>
    menu(p).getByRole("menuitem", { name: label, exact: true });
async function expectSelection(p, ids) {
  await p.waitForFunction(
    (wanted) => {
      const selected = [
        ...document.querySelectorAll(
          "#session-list .session-row[data-selected]",
        ),
      ];
      return (
        selected.every(
          (r) =>
            r.getAttribute("aria-pressed") === "true" && !r.closest("[hidden]"),
        ) &&
        JSON.stringify(selected.map((r) => r.dataset.threadId).sort()) ===
          JSON.stringify(wanted)
      );
    },
    [...ids].sort(),
  );
}
function mockClipboard() {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (text) => {
        if (window.denyClipboard) throw new Error("Clipboard unavailable");
        window.copied = text;
      },
    },
  });
}
async function pendingCatalogMenu(browser, mobile, chooseAnother = false) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1280, height: 800 }, isMobile: mobile, hasTouch: mobile,
  });
  try {
    const api = host([a, b]);
    await api.setup(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#select-sessions").click();
    await row(page, b).click();
    await expectSelection(page, [b]);
    // The selected row remains on screen while its new catalog page is loading.
    const catalog = api.holdCatalogPage();
    const owner = api.holdOwnerCheck();
    api.reconnect();
    await catalog.requested;
    const target = chooseAnother ? a : b;
    const more = entry(page, target).locator(".row-more");
    if (mobile) await more.tap();
    else await more.click();
    const checking = menu(page).getByRole("status");
    await checking.waitFor({ timeout: 4500 });
    assert(await checking.evaluate((node) => node === document.activeElement));
    assert.equal(await menu(page).locator("button").count(), 0);
    catalog.release();
    await owner.started;
    assert(await checking.isVisible());
    assert.equal(await menu(page).locator("button").count(), 0);
    owner.release();
    const preview = item(page, "Preview session");
    await preview.waitFor();
    await expectSelection(page, [target]);
    assert(await page.locator("#catalog-preview").isHidden());
    if (mobile) await preview.tap();
    else await preview.press("Enter");
    await page.locator("#catalog-preview-title").getByText(chooseAnother ? names[0] : names[1], { exact: true }).waitFor();
  } finally {
    await page.close();
  }
}
async function pendingMenuDuringLayout(browser, mobile, reorder = false) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1280, height: 800 }, isMobile: mobile, hasTouch: mobile,
  });
  try {
    const api = host([a, b, c, d]);
    await api.setup(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#select-sessions").click();
    await row(page, b).click();
    await expectSelection(page, [b]);
    const catalog = api.holdCatalogPage(), owner = api.holdOwnerCheck();
    api.reconnect();
    await catalog.requested;
    const more = entry(page, c).locator(".row-more");
    if (mobile) await more.tap();
    else await more.click();
    const status = menu(page).getByRole("status");
    await status.waitFor();
    const before = await more.boundingBox();
    if (reorder) {
      api.records.find(record => record.id === c).updatedAt = 1800000001;
      api.rename(c, "Moved west report");
    }
    else await entry(page, b).evaluate(n => { n.style.minHeight = (n.offsetHeight + 36) + "px"; });
    const scroll = await page.locator("#catalog").evaluate(n => n.scrollTop);
    catalog.release();
    await owner.started;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await more.boundingBox();
    assert(after && before && Math.abs(after.y - before.y) >= 1);
    assert.equal(await page.locator("#catalog").evaluate(n => n.scrollTop), scroll);
    if (reorder) {
      await menu(page).waitFor({ state: "hidden" });
      assert(await entry(page, b).isVisible());
      assert(await more.isVisible());
      owner.release();
      assert(await menu(page).isHidden());
    } else {
      assert(await status.isVisible());
      assert(await status.evaluate(n => n === document.activeElement));
      assert.equal(await menu(page).locator("button").count(), 0);
      owner.release();
      const preview = item(page, "Preview session");
      await preview.waitFor();
      await entry(page, b).evaluate(n => { n.style.minHeight = ""; });
      api.rename(c, "Updated west report");
      await page.waitForFunction(id => document.getElementById("session-entry-" + id).textContent.includes("Updated west report"), c);
      if (mobile) await preview.tap();
      else await preview.press("Enter");
      await page.locator("#catalog-preview-title").getByText("Updated west report", { exact: true }).waitFor();
      await expectSelection(page, [c]);
    }
  } finally {
    await page.close();
  }
}
async function pendingRowMenu(browser, mobile) {
  const use = (control) => mobile ? control.tap() : control.press("Enter");
  for (const outcome of ["confirmed", "escape", "outside", "route", "removed", "account notice", "different", "weak", "failed"]) {
    const page = await browser.newPage({
      viewport: { width: mobile ? 320 : 1280, height: 800 }, isMobile: mobile, hasTouch: mobile,
    });
    page.setDefaultTimeout(4500);
    try {
      const api = host([a, b, c]);
      await api.setup(page);
      await page.goto(origin + "/#token=test");
      await row(page, b).waitFor();
      await use(page.locator("#select-sessions"));
      await use(row(page, b));
      await expectSelection(page, [b]);
      const more = row(page, b).locator("xpath=ancestor::li[1]").locator(".row-more");
      const check = api.holdOwnerCheck();
      api.reconnect((outcome === "different" ? "b" : "a").repeat(64),
        outcome === "weak" ? false : outcome === "failed" ? "error" : true);
      await check.started;
      if (mobile) await more.tap();
      else await row(page, b).press("Shift+F10");
      const status = menu(page).getByRole("status");
      await status.waitFor();
      assert(await status.evaluate((el) => el === document.activeElement));
      assert.equal(await menu(page).locator("button").count(), 0);
      const expanded = mobile ? more : row(page, b);
      assert.equal(await expanded.getAttribute("aria-expanded"), "true");
      const start = api.requests.length;
      if (outcome === "escape") await page.keyboard.press("Escape");
      if (outcome === "outside") await page.locator("#query").click();
      if (outcome === "removed") api.remove(b);
      if (outcome === "account notice") api.accountChanged();
      if (outcome === "route") await page.evaluate((id) => {
        history.pushState(null, "", `/?thread=${id}`);
        dispatchEvent(new PopStateEvent("popstate"));
      }, a);
      if (["escape", "outside", "removed", "account notice", "route"].includes(outcome))
        await menu(page).waitFor({ state: "hidden" });
      if (outcome === "confirmed") {
        await page.keyboard.down("Enter");
        await page.keyboard.down("Space");
      }
      check.release();
      await page.waitForFunction(() => !document.getElementById("selection-actions").title);
      if (outcome === "confirmed") {
        const preview = item(page, "Preview session");
        await preview.waitFor();
        await page.keyboard.down("Enter");
        await page.keyboard.down("Space");
        await page.keyboard.up("Enter");
        await page.keyboard.up("Space");
        assert(await preview.isVisible());
        assert(await page.locator("#catalog-preview").isHidden());
        assert.equal(new URL(page.url()).searchParams.get("thread"), null);
        await expectSelection(page, [b]);
        await use(preview);
        await page.locator("#catalog-preview-title").getByText(names[1], { exact: true }).waitFor();
      } else {
        assert(await menu(page).isHidden());
        if (outcome === "escape") assert(await expanded.evaluate((el) => el === document.activeElement));
      }
      assert(!api.requests.slice(start).some(({ method }) =>
        ["thread/archive", "thread/section/move", "thread/readState/update", "web/tmux/open", "turn/start"].includes(method)));
    } finally {
      await page.close();
    }
  }
}

async function reconnectSelection(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1280, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const api = host([a, b, c, d]);
    await api.setup(page);
    await page.goto(origin + "/#token=test");
    await row(page, d).waitFor();
    const queries = () =>
      api.requests.filter((r) => r.method === "web/catalogViews/owner").length;
    assert.equal(queries(), 0);
    if (mobile) await page.locator("#select-sessions").tap();
    for (const id of [b, c]) {
      if (mobile) await row(page, id).tap();
      else await row(page, id).click({ modifiers: ["Meta"] });
    }
    await expectSelection(page, [b, c]);
    const actions = page.locator("#selection-actions");
    await actions.focus();
    for (const outcome of ["same", "changed", "new selection"]) {
      const check = api.holdOwnerCheck();
      api.reconnect((outcome === "changed" ? "b" : "a").repeat(64));
      await check.started;
      const status = menu(page).getByRole("status");
      await page.waitForFunction(() => document.getElementById("selection-actions").title.includes("Checking"));
      if (mobile) await actions.tap();
      else await actions.press("Enter");
      await status.waitFor();
      assert.match(await status.textContent(), /Checking the account/);
      assert.equal(await menu(page).locator("button").count(), 0);
      assert(await status.evaluate((el) => el === document.activeElement));
      if (outcome === "new selection") {
        await page.locator("#clear-session-selection").click();
        await page.locator("#select-sessions").click();
        await row(page, d).click();
        await expectSelection(page, [d]);
        assert.equal(await actions.getAttribute("aria-disabled"), "true");
      }
      check.release();
      if (outcome === "same") {
        await item(page, "Preview selected sessions").waitFor();
        await expectSelection(page, [b, c]);
        assert(await menu(page).evaluate((el) => el.contains(document.activeElement)));
        await page.keyboard.press("Escape");
        assert(await actions.evaluate((el) => el === document.activeElement));
      } else if (outcome === "changed") {
        await expectSelection(page, []);
        assert(await menu(page).isHidden());
        const notice = page.locator("#row-feedback");
        assert.match(await notice.textContent(), /selections cleared/);
        const bounds = await notice.boundingBox();
        assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
        assert(await actions.isDisabled());
        await page.locator("#select-sessions").click();
        await row(page, b).click();
        await row(page, c).click();
        await actions.focus();
      } else {
        await expectSelection(page, [d]);
        await page.waitForFunction(
          () =>
            !document
              .getElementById("selection-actions")
              .hasAttribute("aria-disabled"),
        );
        assert(await page.locator("#row-menu").isHidden());
      }
    }
    await row(page, b).click();
    const pending = api.holdOwnerCheck();
    api.reconnect("b".repeat(64));
    await pending.started;
    await row(page, c).click();
    await expectSelection(page, [b, c, d]);
    const returning = api.holdOwnerCheck();
    api.reconnect("a".repeat(64));
    await returning.started;
    pending.release();
    assert.match(await actions.getAttribute("title"), /Checking the account/);
    returning.release();
    await page.waitForFunction(
      () =>
        !document.getElementById("selection-actions").title,
    );
    await expectSelection(page, [b, d]);
    await page.locator("#clear-session-selection").click();
    const offline = api.holdOwnerCheck();
    api.disconnect();
    await page.locator('#connection[data-state="disconnected"]').waitFor();
    await page.locator("#select-sessions").click();
    await row(page, a).click();
    await row(page, c).click();
    api.reconnect("b".repeat(64));
    await offline.started;
    assert.equal(await actions.getAttribute("aria-disabled"), "true");
    await actions.press("Enter");
    assert(await page.locator("#row-menu").isHidden());
    offline.release();
    await expectSelection(page, []);
    for (const principal of [false, null]) {
      await page.locator("#select-sessions").click();
      await row(page, b).click();
      await row(page, d).click();
      await expectSelection(page, [b, d]);
      const weakOwner = api.holdOwnerCheck();
      api.reconnect("b".repeat(64), principal);
      await weakOwner.started;
      await row(page, c).click();
      await expectSelection(page, [b, c, d]);
      weakOwner.release();
      await expectSelection(page, [c]);
      await page.locator("#clear-session-selection").click();
    }
    assert.equal(queries(), 9);
    assert(
      !api.requests.some((r) =>
        ["thread/archive", "thread/section/move", "web/tmux/open"].includes(
          r.method,
        ),
      ),
    );
  } finally {
    await page.close();
  }
}

async function selectionWork(browser, mobile) {
  const p = await browser.newPage({
    viewport: { width: mobile ? 320 : 1360, height: 810 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const catalog = sessionIds(400);
    await host(catalog, catalog).setup(p);
    await p.addInitScript(mockClipboard);
    await p.goto(origin + "/#token=test");
    await row(p, catalog.at(-1)).waitFor({ state: "attached" });
    if (mobile) await p.locator("#select-sessions").tap();
    await p.evaluate(() => {
      let gesture;
      for (const type of ["click", "keydown"])
        document.addEventListener(
          type,
          (event) => {
            if (
              !event.isTrusted ||
              (type === "keydown" && event.key !== "ArrowDown")
            )
              return;
            gesture = event;
            window.selectionVisits = new Set();
          },
          true,
        );
      // Reconciliations outside this gesture can visit the whole list.
      for (const [method, argument] of [
        ["closest", ".session-entry"],
        ["toggleAttribute", "data-selected"],
      ]) {
        const original = Element.prototype[method];
        Element.prototype[method] = function (name, ...args) {
          if (
            gesture?.eventPhase &&
            name === argument &&
            this.matches(".session-row")
          )
            window.selectionVisits.add(this.dataset.threadId);
          return original.call(this, name, ...args);
        };
      }
    });
    const add = (id) =>
      mobile ? row(p, id).tap() : row(p, id).click({ modifiers: ["Control"] });
    const check = async (expected) => {
      await expectSelection(p, expected);
      const visited = await p.evaluate(() => window.selectionVisits.size);
      assert(
        visited <= expected.length + 1,
        `Adding one session visited ${visited} of ${catalog.length} rows`,
      );
    };
    await add(d);
    await check([d]);
    await add(b);
    await check([b, d]);
    await row(p, b).press("Control+Shift+ArrowDown");
    await check([b, c, d]);
    assert(await row(p, c).evaluate((el) => el === document.activeElement));
    if (mobile)
      assert(
        await p
          .getByRole("checkbox", { name: /Recent/i })
          .evaluate((box) => box.indeterminate && !box.checked),
      );
    await p.locator("#selection-actions").click();
    await item(p, "Copy session links").click();
    assert.equal(
      await p.evaluate(() => window.copied),
      [b, c, d].map((id) => `${origin}/?thread=${id}`).join("\n"),
    );
  } finally {
    await p.close();
  }
}
async function copyDirectory(browser, mobile) {
  const p = await browser.newPage({
    viewport: { width: mobile ? 320 : 1320, height: 810 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const api = host();
    const cwd = "/work/shared/Design notes\tand\nplans\r\n2026 ";
    const title = `${"Quarterly distribution and inventory reporting. ".repeat(18)}Southern station`;
    const target = api.records.find((t) => t.id === b);
    target.cwd = cwd;
    target.name = title;
    const unnamed = api.records.find((t) => t.id === d);
    const promptTitle = "Review the quarterly report. ".repeat(14) + "Southern station";
    unnamed.name = null;
    unnamed.preview = promptTitle;
    delete api.records.find((t) => t.id === f).cwd;
    await api.setup(p);
    await p.addInitScript(mockClipboard);
    await p.goto(`${origin}/?thread=${a}#token=test`);
    const draft = "Keep the current draft";
    await p.locator("#message:enabled").fill(draft);
    const use = (el) => (mobile ? el.tap() : el.press("Enter"));
    if (mobile) await use(p.locator("#back"));
    await row(p, a).locator(".draft-marker").waitFor();
    if (mobile) {
      const name = (id) => row(p, id).locator(".row-title > bdi");
      const short = await name(c).boundingBox();
      const long = await name(b).boundingBox();
      assert(Math.abs(long.height - 2 * short.height) <= 1, "Long titles use two lines on phones");
    }
    const open = async (id) => {
      if (mobile) await entry(p, id).locator(".row-more").tap();
      else await row(p, id).click({ button: "right" });
      await menu(p).waitFor();
    };
    const copy = item(p, "Copy working directory");
    await open(b);
    const caption = menu(p).locator(".menu-session-title");
    assert.equal(await caption.innerText(), title);
    const rowFont = await row(p, b).locator(".row-title").evaluate(el => getComputedStyle(el).fontFamily);
    assert.equal(await caption.evaluate(el => getComputedStyle(el).fontFamily), rowFont);
    assert.equal(
      await menu(p).getAttribute("aria-label"),
      `Actions for ${title}`,
    );
    const firstAction = menu(p).getByRole("menuitem").first();
    const pages = await caption.evaluate((el) =>
      Math.ceil(el.scrollHeight / el.clientHeight),
    );
    assert(pages > 1);
    for (let i = 1; i < pages; i++) await p.keyboard.press("PageDown");
    assert(await firstAction.evaluate((el) => el === document.activeElement));
    const suffixVisible = await caption.evaluate((node) => {
      const range = document.createRange();
      range.setStart(node.firstChild, node.textContent.indexOf("Southern"));
      range.setEnd(node.firstChild, node.textContent.length);
      const box = node.getBoundingClientRect();
      const text = range.getBoundingClientRect();
      return (
        text.left >= box.left - 1 &&
        text.right <= box.right + 1 &&
        text.top >= box.top - 1 &&
        text.bottom <= box.bottom + 1
      );
    });
    assert(
      suffixVisible,
      "The action menu clipped the distinguishing part of the name",
    );
    assert(
      await copy.isVisible(),
      "A session with a cwd should offer to copy it",
    );
    await use(copy);
    assert.equal(await p.evaluate(() => window.copied), cwd);
    await open(d);
    assert.equal(await caption.textContent(), promptTitle);
    assert.equal(await menu(p).getAttribute("aria-label"), `Actions for ${promptTitle}`);
    await p.keyboard.press("Escape");
    await open(f);
    assert(await copy.isHidden());
    await p.keyboard.press("Escape");
    await open(b);
    await use(item(p, "Filter to this directory"));
    await p.locator("#clear-directory").waitFor();
    await open(b);
    await p.evaluate(() => (window.denyClipboard = true));
    await use(copy);
    const field = p.getByRole("textbox", {
      name: "Copy this working directory",
    });
    assert.equal(await field.inputValue(), cwd.replace("\r\n", "\n"));
    assert(await p.locator("#row-feedback").isHidden());
    assert(
      await field.evaluate(
        (n) =>
          n.readOnly &&
          n === document.activeElement &&
          n.selectionStart === 0 &&
          n.selectionEnd === n.value.length,
      ),
    );
    assert.equal(
      await field.evaluate((n) => {
        const clipboardData = new DataTransfer();
        n.dispatchEvent(
          new ClipboardEvent("copy", { clipboardData, cancelable: true }),
        );
        return clipboardData.getData("text/plain");
      }),
      cwd,
    );
    await use(p.getByRole("dialog").getByRole("button", { name: "Close" }));
    api.disconnect();
    await p.locator('#connection[data-state="disconnected"]').waitFor();
    await p.evaluate(() => {
      window.copied = null;
      window.denyClipboard = false;
    });
    await open(b);
    await use(copy);
    assert.equal(await p.evaluate(() => window.copied), cwd);
    assert.equal(
      await p.evaluate((id) => sessionStorage.getItem(`codex-draft:${id}`), a),
      draft,
    );
    assert.deepEqual(
      api.requests
        .filter((r) => r.method === "thread/resume")
        .map((r) => r.params.threadId),
      [a],
    );
  } finally {
    await p.close();
  }
}
async function copyLinks(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1320, height: 810 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const api = host();
    api.pins.add(b);
    const savedName = "Ledger [v2] &amp; \u2603\r\n*review*";
    api.records[0].name = api.records[1].name = savedName;
    api.records[2].name = null;
    api.records[2].preview = "Unsent or saved prompt text must stay private";
    api.records[3].name = `${savedName} · ${a.slice(-8)}`;
    api.records[4].name = `Session ${c.slice(-8)}`;
    api.records[5].name = `Session ${c}`;
    await api.setup(ctx);
    await ctx.addInitScript(mockClipboard);
    await ctx.addInitScript((draftId) => {
      sessionStorage.setItem(`codex-draft:${draftId}`, "Keep this draft");
    }, b);
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    await p.goto(origin + "/?filter=working#token=test");
    await row(p, c).waitFor();
    const use = (control) => (mobile ? control.tap() : control.press("Enter"));
    const actions = p.locator("#selection-actions");
    const links = item(p, "Copy session links");
    const markdown = item(p, "Copy links as Markdown");
    const expected = (ids) =>
      ids.map((id) => `${origin}/?thread=${id}`).join("\n");
    const check = (control) =>
      mobile ? control.tap() : control.press("Space");
    const groups = p.locator("#session-list").getByRole("checkbox");
    const pinGroup = p
      .locator('.group-toggle[data-group="pinned"]')
      .locator("xpath=ancestor::li[1]");
    const pins = pinGroup.getByRole("checkbox", { name: /Pinned/i });
    const recent = p.getByRole("checkbox", { name: /Recent/i });
    assert.equal(await groups.count(), 0);
    await use(p.locator("#select-sessions"));
    await use(row(p, c));
    await use(row(p, b));
    assert(
      await pins.evaluate((el) => el.type === "checkbox" && el.indeterminate),
    );
    if (!mobile) {
      await pins.focus();
      await p.keyboard.down("Space");
      api.setPinned(d, true);
      await p.waitForFunction((id) => document.querySelector('.group-toggle[data-group="pinned"]')
        .getAttribute("aria-controls").split(" ").includes("session-entry-" + id), d);
      await p.keyboard.up("Space");
      await expectSelection(p, [b, c]);
      assert(await pins.evaluate((el) => el.indeterminate && !el.checked));
      api.setPinned(d, false);
      await p.waitForFunction((id) => !document.querySelector('.group-toggle[data-group="pinned"]')
        .getAttribute("aria-controls").split(" ").includes("session-entry-" + id), d);
    }
    await check(pins);
    await expectSelection(p, [a, b, c]);
    assert(await pins.isChecked());
    if (!mobile)
      assert(await pins.evaluate((el) => document.activeElement === el));
    await check(pins);
    await expectSelection(p, [c]);
    const fold = pinGroup.locator(".group-toggle");
    await use(fold);
    assert(await pins.isHidden());
    assert(await recent.evaluate((el) => el.indeterminate));
    await use(fold);
    await check(pins);
    await expectSelection(p, [a, b, c]);
    await use(actions);
    await use(links);
    assert.equal(await p.evaluate(() => window.copied), expected([a, b, c]));
    await p.evaluate(() => {
      window.copied = null;
    });
    if (mobile) await entry(p, b).locator(".row-more").tap();
    else await row(p, b).press("Shift+F10");
    await links.waitFor();
    // Menu opening may list desktop tmux destinations; copying is entirely local.
    const requests = api.requests.length;
    await use(links);
    await p
      .locator("#row-feedback")
      .getByText("3 session links copied")
      .waitFor();
    assert.equal(await p.evaluate(() => window.copied), expected([a, b, c]));
    assert.equal(api.requests.length, requests);
    await p.evaluate(() =>
      history.replaceState(
        history.state,
        "",
        "/console(a)/?unused=discard#token=fixture",
      ),
    );
    const labeled = (id, label) =>
      `- [${label}](<${origin}/console(a)/?thread=${id}>)`;
    const duplicate = String.raw`Ledger \[v2\] \&amp; ☃ \*review\*`;
    const expectedMarkdown = [a, b, c].map((id, i) =>
      labeled(
        id,
        i < 2 ? `${duplicate} · ${id.slice(-8)}` : `Session ${id.slice(-8)}`,
      ),
    );
    await use(actions);
    await markdown.waitFor();
    const beforeMarkdown = api.requests.length;
    await use(markdown);
    await p
      .locator("#row-feedback")
      .getByText("3 session links copied as Markdown", { exact: true })
      .waitFor();
    assert.equal(
      await p.evaluate(() => window.copied),
      expectedMarkdown.join("\n"),
    );
    assert.equal(api.requests.length, beforeMarkdown);
    await expectSelection(p, [a, b, c]);

    for (const id of [d, e, f]) await use(row(p, id));
    await use(actions);
    await use(markdown);
    await p
      .getByText("6 session links copied as Markdown", { exact: true })
      .waitFor();
    const lines = (await p.evaluate(() => window.copied)).split("\n");
    assert.equal(lines.length, ids.length);
    const labels = lines.map((line, index) => {
      const destination = `](<${origin}/console(a)/?thread=${ids[index]}>)`;
      assert(line.startsWith("- [") && line.endsWith(destination));
      return line.slice(3, -destination.length);
    });
    assert.equal(
      new Set(labels).size,
      ids.length,
      "Generated labels must not reuse a saved name",
    );
    assert.equal(labels[3], `${duplicate} · ${a.slice(-8)}`);
    assert.equal(labels[4], `Session ${c.slice(-8)}`);
    assert.equal(labels[5].replaceAll("\\-", "-"), `Session ${c}`);
    for (const id of [d, e, f]) await use(row(p, id));
    await expectSelection(p, [a, b, c]);

    await use(actions);
    await links.waitFor();
    api.remove(c);
    await menu(p).waitFor({ state: "hidden" });
    await expectSelection(p, [a, b]);
    api.disconnect();
    await p.waitForFunction(
      () =>
        document.querySelector("#connection").dataset.state === "disconnected",
    );
    await use(actions);
    assert.deepEqual(await menu(p).getByRole("menuitem").allTextContents(), [
      "Copy session links",
      "Copy session IDs",
      "Copy links as Markdown",
    ]);
    await p.evaluate(() => (window.denyClipboard = true));
    await use(item(p, "Copy session IDs"));
    const idsDialog = p.getByRole("dialog", { name: "Clipboard unavailable" });
    const idsField = idsDialog.getByRole("textbox", { name: "Copy these session IDs" });
    assert.equal(await idsField.inputValue(), [a, b].join("\n"));
    assert(await idsField.evaluate(el => el.readOnly && el.selectionStart === 0 && el.selectionEnd === el.value.length));
    await use(idsDialog.getByRole("button", { name: "Close" }));
    await use(actions);
    await use(links);
    const dialog = p.getByRole("dialog", { name: "Clipboard unavailable" });
    const field = dialog.getByRole("textbox", {
      name: "Copy these session links",
    });
    assert.equal(
      await field.inputValue(),
      [a, b].map((id) => `${origin}/console(a)/?thread=${id}`).join("\n"),
    );
    assert(
      await field.evaluate(
        (e) =>
          e.readOnly && e.selectionEnd - e.selectionStart === e.value.length,
      ),
    );
    await use(dialog.getByRole("button", { name: "Close" }));
    await use(actions);
    await use(markdown);
    const markdownField = dialog.getByRole("textbox", {
      name: "Copy these Markdown links",
    });
    assert.equal(
      await markdownField.inputValue(),
      expectedMarkdown.slice(0, 2).join("\n"),
    );
    assert(
      await markdownField.evaluate(
        (el) =>
          el.readOnly &&
          el.selectionStart === 0 &&
          el.selectionEnd === el.value.length,
      ),
    );
    await use(dialog.getByRole("button", { name: "Close" }));
    await expectSelection(p, [a, b]);
    assert.equal(
      await p.evaluate((id) => sessionStorage.getItem(`codex-draft:${id}`), b),
      "Keep this draft",
    );
    assert(!api.requests.some((r) => r.method === "thread/resume"));
  } finally {
    await ctx.close();
  }
}

async function toolbar(browser, mobile) {
  const width = mobile ? 320 : 1320;
  const ctx = await browser.newContext({
    viewport: { width, height: 760 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const api = host(sessionIds(30));
    await api.setup(ctx);
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    await p.goto(origin + "/#token=test");
    await row(p, f).waitFor();
    const use = (loc) => (mobile ? loc.tap() : loc.press("Enter"));
    const actions = p.locator("#session-selection-bar").getByRole("button", {
      name: "Actions",
      exact: true,
    });
    const focused = (loc) =>
      loc.evaluate((el) => el === document.activeElement);
    await use(p.locator('#filters [data-filter="working"]'));
    await use(p.locator("#select-sessions"));
    assert(await actions.isDisabled());
    await use(p.locator("#select-all-sessions"));
    await expectSelection(p, [b, d]);
    if (!mobile) {
      await p.keyboard.press("Tab");
      assert(await focused(actions));
    }
    await use(actions);
    const pin = item(p, "Pin");
    await pin.waitFor();
    assert.equal(await actions.getAttribute("aria-expanded"), "true");
    assert(await focused(pin));
    assert.equal(await item(p, "Rename").count(), 0);
    assert.equal(await p.locator('.row-more[aria-expanded="true"]').count(), 0);
    const trigger = await actions.boundingBox(),
      box = await menu(p).boundingBox();
    assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= width);
    assert(
      box.y <= trigger.y + trigger.height + 1 && box.y + box.height <= 760,
    );
    if (mobile) {
      assert(trigger.height >= 44);
      assert.equal(
        await menu(p).getByRole("group", { name: "Open in tmux" }).count(),
        0,
      );
    }
    await p.keyboard.press("Escape");
    await menu(p).waitFor({ state: "hidden" });
    assert.equal(await actions.getAttribute("aria-expanded"), "false");
    assert(await focused(actions));
    if (mobile) await actions.tap();
    else await p.keyboard.press("ArrowDown");
    await use(pin);
    await p.locator("#row-feedback").getByText("Pinned 2 sessions").waitFor();
    assert.deepEqual(
      api.requests
        .filter((r) => r.method === "thread/section/move")
        .map((r) => r.params.threadId),
      [b, d],
    );
    await expectSelection(p, [b, d]);
    await use(actions);
    await item(p, "Unpin").waitFor();
    api.remove(b);
    await expectSelection(p, [d]);
    await menu(p).waitFor({ state: "hidden" });
    assert(await focused(actions));
    await use(actions);
    await item(p, "Rename").waitFor();
    await use(item(p, "Unpin"));
    await row(p, d)
      .locator("xpath=ancestor::li[1]")
      .locator('.row-pin[aria-pressed="false"]')
      .waitFor();
    assert.deepEqual([...api.pins].sort(), [a, b]);
    await use(p.locator('#filters [data-filter="all"]'));
    await row(p, f).waitFor();
    await use(p.locator("#select-all-sessions"));
    const rows = p.locator("#session-list .session-row");
    await p.waitForFunction(() => {
      const bar = document.querySelector("#session-selection-bar");
      const row = document.querySelector("#session-list .session-row");
      return (
        parseFloat(getComputedStyle(row).scrollMarginBlockStart) ===
        bar.offsetHeight
      );
    });
    await rows.nth(12).evaluate((row) => {
      const catalog = row.closest("#catalog");
      catalog.scrollTop +=
        row.getBoundingClientRect().top -
        catalog.getBoundingClientRect().top -
        2;
    });
    const catalog = p.locator("#catalog");
    const scroll = () => catalog.evaluate((el) => el.scrollTop);
    assert((await scroll()) > 500);
    assert((await actions.boundingBox()).y >= (await catalog.boundingBox()).y);
    await rows.nth(13).focus();
    await p.keyboard.press("ArrowUp");
    assert(await focused(rows.nth(12)));
    await p.waitForFunction(
      () =>
        document.activeElement.getBoundingClientRect().top >=
        document.querySelector("#session-selection-bar").getBoundingClientRect()
          .bottom -
          1,
    );
    const scrolled = await scroll();
    const sticky = await actions.boundingBox();
    const x = sticky.x + sticky.width / 2,
      y = sticky.y + sticky.height / 2;
    if (mobile) await p.touchscreen.tap(x, y);
    else await p.mouse.click(x, y);
    await menu(p).waitFor();
    assert.equal(await scroll(), scrolled);
    await p.keyboard.press("Escape");
    assert(await focused(actions));
    assert.equal(await scroll(), scrolled);
    if (!mobile) {
      await rows.nth(12).focus();
      await actions.press("Enter");
      await menu(p).waitFor();
      assert.equal(await scroll(), scrolled);
    }
    assert(!api.requests.some((r) => r.method === "thread/resume"));
  } finally {
    await ctx.close();
  }
}
async function review(browser, mobile, capture = async () => {}) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1320, height: mobile ? 760 : 810 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const api = host();
    await api.setup(ctx);
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    await p.goto(origin + "/#token=test");
    await row(p, f).waitFor();
    const pick = async (id, modifier = "Control") => {
      if (mobile) await row(p, id).tap();
      else await row(p, id).click({ modifiers: [modifier] });
    };
    const open = async (id) => {
      if (mobile) await entry(p, id).locator(".row-more").tap();
      else await row(p, id).click({ button: "right" });
      await menu(p).waitFor();
    };
    const click = async (loc) => (mobile ? loc.tap() : loc.click());
    const req = (method) =>
      api.requests.filter((r) => r.method === method).map((r) => r.params);
    const active = p.getByRole("button", {
      name: "Select sessions",
      exact: true,
    });
    if (!mobile) {
      await pick(b, "Meta");
      await expectSelection(p, [b]);
      await pick(d);
      await expectSelection(p, [b, d]);
      await pick(c, "Shift");
      await expectSelection(p, [c, d]);
      await pick(a, "Meta");
      await row(p, f).click({ modifiers: ["Meta", "Shift"] });
      await expectSelection(p, ids);
      await open(c);
      await expectSelection(p, ids);
      await p.keyboard.press("Escape");
      await pick(f, "Meta");
      await expectSelection(p, [a, b, c, d, e]);
      await open(f);
      await expectSelection(p, [f]);
      await item(p, "Rename").waitFor();
      await p.keyboard.press("Escape");
      await row(p, f).focus();
      await p.keyboard.press("Escape");
      await expectSelection(p, []);
      await pick(b);
      await pick(c);
      await p.locator("#refresh").click();
      await expectSelection(p, [b, c]);
      await p.locator("#grouping").selectOption("status");
      await expectSelection(p, [b, c]);
      await p.locator('#filters [data-filter="working"]').click();
      await expectSelection(p, [b]);
      await p.locator('#filters [data-filter="all"]').click();
      await row(p, c).waitFor();
      await pick(c);
      const ready = p
        .locator(".group-toggle")
        .filter({ has: p.getByText("Ready", { exact: true }) });
      await ready.click();
      await expectSelection(p, [b]);
      await ready.click();
      await p.locator("#grouping").selectOption("recent");
      await row(p, b).focus();
      await p.keyboard.press("Escape");
      await expectSelection(p, []);
      await pick(e);
      await pick(f);
      api.remove(e);
      await row(p, e).waitFor({ state: "hidden" });
      await expectSelection(p, [f]);
      await open(f);
      await item(p, "Rename").waitFor();
      await p.keyboard.press("Escape");
      await row(p, f).focus();
      await p.keyboard.press("Escape");
      await expectSelection(p, []);
    } else {
      await active.tap();
      await p
        .getByRole("button", { name: "Exit selection mode", exact: true })
        .waitFor();
    }
    for (const id of [a, b, c]) await pick(id);
    await expectSelection(p, [a, b, c]);
    assert(!new URL(p.url()).searchParams.has("thread"));
    assert.deepEqual(req("thread/resume"), []);
    await p
      .locator("#session-selection-count")
      .getByText("3 selected", { exact: true })
      .waitFor();
    await open(b);
    await item(p, "Pin").waitFor();
    await item(p, "Unpin").waitFor();
    assert.equal(await item(p, "Rename").count(), 0);
    assert.equal(await item(p, "Copy ID").count(), 0);
    assert.equal(await item(p, "Copy working directory").count(), 0);
    await capture(p, "menu");
    await click(item(p, "Pin"));
    await p.waitForFunction(
      (ids) =>
        ids.every((id) =>
          document
            .querySelector(`.session-row[data-thread-id="${id}"]`)
            .closest("li")
            .hasAttribute("data-pinned"),
        ),
      [a, b, c],
    );
    await expectSelection(p, [a, b, c]);
    assert.deepEqual(
      req("thread/section/move").map((v) => v.threadId),
      [b, c],
    );
    await open(a);
    await click(item(p, "Unpin"));
    await p.waitForFunction(
      () =>
        document.querySelectorAll("#session-list .session-entry[data-pinned]")
          .length === 0,
    );
    await expectSelection(p, [a, b, c]);
    const moves = req("thread/section/move");
    assert.deepEqual(
      moves.slice(2).map((v) => v.threadId),
      [a, b, c],
    );
    assert(moves.slice(2).every((m) => m.sectionId === null));
    if (!mobile) {
      const destinationsReady = api.delayTmuxList();
      await open(c);
      await menu(p).getByText("Loading sessions…", { exact: true }).waitFor();
      await expectSelection(p, [a, b, c]);
      destinationsReady();
      await item(p, "Open in tmux Review samples").click();
      await p.locator("#row-feedback").getByText(/tmux/i).waitFor();
      assert.deepEqual(
        req("web/tmux/open"),
        [a, b, c].map((threadId) => ({ threadId, sessionId: "$9" })),
      );
      await expectSelection(p, [a, b, c]);
    }
    const confirmation = p.getByRole("dialog", {
      name: "Archive 3 sessions?",
      exact: true,
    });
    const confirm = confirmation.getByRole("button", {
      name: "Archive",
      exact: true,
    });
    await open(b);
    await click(item(p, "Archive"));
    await confirmation.waitFor();
    for (const n of names.slice(0, 3))
      assert((await confirmation.innerText()).includes(n));
    await capture(p, "confirm");
    await click(
      confirmation.getByRole("button", { name: "Cancel", exact: true }),
    );
    await confirmation.waitFor({ state: "hidden" });
    assert.equal(req("thread/archive").length, 0);
    await expectSelection(p, [a, b, c]);
    api.failArchive(b);
    const operation = api.holdArchive(a);
    await open(b);
    await click(item(p, "Archive"));
    await click(confirm);
    await operation.started;
    assert(req("thread/archive").length === 1);
    await p.keyboard.press("Enter");
    operation.release();
    const errors = p.getByRole("dialog", {
      name: "Some sessions could not be updated",
      exact: true,
    });
    await errors.waitFor();
    assert((await errors.innerText()).includes(names[1]));
    assert.deepEqual(
      req("thread/archive").map((m) => m.threadId),
      [a, b, c],
    );
    await expectSelection(p, [b]);
    const routeBeforeUndo = p.url();
    const readsBeforeUndo = req("thread/resume").length;
    await click(
      errors.getByRole("button", { name: "Undo archive", exact: true }),
    );
    await row(p, a).waitFor();
    await row(p, c).waitFor();
    await expectSelection(p, [b]);
    assert.deepEqual(
      req("thread/unarchive").map((r) => r.threadId),
      [a, c],
    );
    assert.equal(p.url(), routeBeforeUndo);
    assert.equal(req("thread/resume").length, readsBeforeUndo);
    for (const id of [a, c]) await pick(id);
    await open(b);
    await click(item(p, "Archive"));
    await click(confirm);
    await errors.waitFor();
    api.failArchive(null);
    await click(
      errors.getByRole("button", { name: "Retry failed", exact: true }),
    );
    await errors.waitFor({ state: "hidden" });
    await row(p, b).waitFor({ state: "hidden" });
    await expectSelection(p, []);
    assert.deepEqual(
      req("thread/archive").map((m) => m.threadId),
      [a, b, c, a, b, c, b],
    );
    const undo = p.locator("#archive-notice").getByRole("button", {
      name: "Undo archive",
      exact: true,
    });
    await click(undo);
    for (const id of [a, b, c]) await row(p, id).waitFor();
    assert.deepEqual(
      req("thread/unarchive").slice(2).map((r) => r.threadId),
      [a, c, b],
    );
    assert(!new URL(p.url()).searchParams.has("thread"));
    await row(p, d).waitFor();
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium,
      b = await engine.launch();
    try {
      for (const mobile of [false, true]) {
        await reconnectSelection(b, mobile);
        await pendingCatalogMenu(b, mobile);
        await pendingCatalogMenu(b, mobile, true);
        await pendingMenuDuringLayout(b, mobile);
        await pendingMenuDuringLayout(b, mobile, true);
        await pendingRowMenu(b, mobile);
        await selectionWork(b, mobile);
        await copyDirectory(b, mobile);
        await review(b, mobile);
        await toolbar(b, mobile);
        await copyLinks(b, mobile);
      }
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { review };
