const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const blue = {
  name: "Blue notebook " + "x".repeat(50),
  filter: "working",
  color: "blue",
  directory: "/projects/alpha",
  draftsWithAttachments: false,
};
const rose = {
  name: "Rose notebook",
  filter: "attention",
  color: "rose",
  directory: "/projects/beta",
  draftsWithAttachments: false,
};
const drafts = {
  name: "Attachments",
  filter: "drafts",
  color: "",
  directory: "",
  draftsWithAttachments: true,
};
const owners = ["a".repeat(64), "b".repeat(64)];
const sessions = Array.from({ length: 8 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  name: `Notebook ${i}`,
  cwd: [2, 3, 6, 7].includes(i) ? rose.directory : blue.directory,
  status: { type: "active", activeFlags: i % 2 ? ["waitingOnUserInput"] : [] },
  updatedAt: 100 - i,
  historyMode: "paginated",
}));
const unusualDirectory = "/projects/lab\tnotes\nweek";
sessions[2].cwd = unusualDirectory;
const colors = Object.fromEntries(
  sessions.map((s, i) => [s.id, i >= 4 ? "rose" : "blue"]),
);
const secondWorkspace = { ...rose, name: "Other workspace" };

function host(supportsRename = false, appearance = {}) {
  let owner = owners[0],
    pending;
  let rejectSave = false;
  let reads = 0;
  const views = new Map([
    [owners[0], []],
    [owners[1], [secondWorkspace]],
  ]);
  const preferences = {
    colorScheme: "system",
    palette: "github",
    sessionColors: colors,
    ...appearance,
  };
  const peers = new Set();
  const pendingPeer = new Map();
  const setup = fixture([], ({ method, params, id, peer }) => {
    if (!peers.has(peer)) {
      peers.add(peer);
      peer.onClose(() => peers.delete(peer));
    }
    const reply = (data) => peer.send(JSON.stringify({ id, ...data }));
    const send = (result) => reply({ result });
    if (method === "initialize") send({ userAgent: "codex/0.174.0" });
    else if (method === "web/preferences/get") send(preferences);
    else if (method === "web/preferences/update")
      send(Object.assign(preferences, params));
    else if (method === "thread/list") {
      const records = owner === owners[0] ? sessions : [sessions[5]];
      const data =
        params.archived || params.sectionId || params.sourceKinds?.length
          ? []
          : records.filter(
              (s) =>
                (!params.cwd || s.cwd === params.cwd) &&
                (!params.includedThreadIds ||
                  params.includedThreadIds.includes(s.id)),
            );
      send({ data, nextCursor: null });
    } else if (method === "thread/resume" || method === "thread/read") {
      send({
        thread: sessions.find((s) => s.id === params.threadId),
        initialTurnsPage: { data: [], nextCursor: null },
      });
    } else if (method.startsWith("web/catalogViews/")) {
      const operation = method.split("/").at(-1);
      if (operation === "owner") {
        assert.deepEqual(params, {});
        send({ owner });
        return true;
      }
      if (pendingPeer.get(peer) === owner) {
        reply({
          error: {
            code: -32000,
            message: "Another saved views request is in progress.",
          },
        });
        return true;
      }
      const saved = views.get(owner);
      const view = params.view;
      const previous = saved.findIndex((item) => item.name === view?.name);
      let error;
      if (operation === "list") {
        if (params.includeNoColor && !supportsRename) {
          reply({ error: { code: -32602, message: "Invalid saved view request." } });
          return true;
        }
        reads++;
        assert.deepEqual(params, supportsRename ? { includeNoColor: true } : {});
      } else {
        assert.equal(params.owner, owner);
        if (operation === "save" && rejectSave) {
          error = "Could not save this view. Try again.";
          rejectSave = false;
        } else if (operation === "save") {
          assert.equal(previous, -1);
          saved.push(view);
        } else if (operation === "rename") {
          assert(supportsRename && params.includeNoColor);
          if (JSON.stringify(saved[previous]) !== JSON.stringify(view))
            error = "This saved view changed. Refresh views.";
          else if (saved.some((entry) => entry.name === params.newName))
            error = "A saved view already uses that name.";
          else saved[previous] = { ...view, name: params.newName };
        } else {
          assert.equal(operation, "remove");
          assert.deepEqual(saved[previous], view);
          saved.splice(previous, 1);
        }
      }
      const data = error
        ? { error: { code: -32000, message: error } }
        : {
            result: {
              owner,
              ...(supportsRename ? { supportsNoColor: true, supportsRename: true } : {}),
              views: [...saved].sort((a, b) =>
                a.name.localeCompare(b.name, "en"),
              ),
            },
          };
      if (pending?.operation === operation) {
        const heldOwner = owner;
        pendingPeer.set(peer, heldOwner);
        pending.ready.resolve(() => {
          if (pendingPeer.get(peer) === heldOwner) pendingPeer.delete(peer);
          reply(data);
        });
        pending = null;
      } else reply(data);
    } else return false;
    return true;
  });
  return {
    setup,
    saved: () => views.get(owner),
    reads: () => reads,
    failNextSave() {
      rejectSave = true;
    },
    hold(operation) {
      assert(!pending);
      pending = { operation, ready: Promise.withResolvers() };
      return pending.ready.promise;
    },
    switchOwner(next) {
      owner = next;
      for (const peer of peers)
        peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    },
  };
}

const button = (inView, name) =>
  inView.getByRole("button", { name, exact: true });
const savedButton = (page) => button(page, "Saved views");
const picker = (page) =>
  page.getByRole("dialog", { name: "Saved views", exact: true });
const choice = (page, view) => button(picker(page), view.name);
const closeButton = (page) => button(picker(page), "Close");
const act = (locator, touch) =>
  touch ? locator.tap() : locator.and(locator.page().locator(":enabled")).press("Enter");
const painted = (page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );

async function visibleRows(page, indices) {
  await page.waitForFunction(
    (expected) => {
      const actual = [
        ...document.querySelectorAll(
          ".session-entry:not([hidden]) .session-row",
        ),
      ]
        .map((node) => node.dataset.threadId)
        .sort();
      return JSON.stringify(actual) === JSON.stringify(expected);
    },
    indices.map((i) => sessions[i].id).sort(),
  );
}

async function ensureFits(page, open = false) {
  await painted(page);
  const measurement = await page.evaluate((open) => {
    const rect = (el) => el.getBoundingClientRect();
    const rects = (selector) =>
      [...document.querySelectorAll(selector)]
        .filter((el) => el.getClientRects().length)
        .map(rect);
    const inside = (r, box) =>
      r.left >= box.left - 1 && r.right <= box.right + 1;
    const bar = rect(document.getElementById("filters"));
    const controls = rects("#filters button, #more-filters");
    const dialog = document.querySelector("#dialog");
    const box = rect(dialog);
    const catalog = rect(document.getElementById("catalog"));
    const heading = rect(document.querySelector(".catalog-heading"));
    const title = rect(document.getElementById("catalog-title"));
    const buttons = rects(".catalog-heading button");
    const touch = matchMedia("(pointer: coarse)").matches;
    return {
      pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
      headingFits: buttons.every((r) => inside(r, catalog)),
      compactHeading:
        heading.height <=
          Math.max(...buttons.map((r) => r.height), title.height) + 1 &&
        buttons.every(
          (r, i) =>
            r.left >= (i ? buttons[i - 1].right : title.right) - 1 &&
            (!touch || (r.width >= 44 && r.height >= 44)),
        ),
      singleRow: controls.every(
        (r) =>
          r.top < controls[0].bottom &&
          r.bottom > controls[0].top &&
          inside(r, bar),
      ),
      dialogFits:
        !open ||
        (box.left >= 0 &&
          box.right <= innerWidth + 1 &&
          box.top >= 0 &&
          box.bottom <= innerHeight + 1 &&
          dialog.scrollWidth <= dialog.clientWidth + 1 &&
          rects("#dialog button, #dialog input").every((r) => inside(r, box))),
    };
  }, open);
  assert.deepEqual(measurement, {
    pageFits: true,
    headingFits: true,
    compactHeading: true,
    singleRow: true,
    dialogFits: true,
  });
}

async function filter(page, view, touch) {
  const status = page.locator(`#filters [data-filter="${view.filter}"]`);
  if (await status.isVisible()) await act(status, touch);
  else await page.locator("#more-filters").selectOption(view.filter);
  if (view.color) {
    await act(page.locator("#filter-color"), touch);
    await act(
      page.getByRole("menuitemradio", {
        name: new RegExp(`^${view.color}$`, "i"),
      }),
      touch,
    );
  }
  if (view.directory) {
    await act(page.locator("#filter-directory"), touch);
    await act(
      page.getByRole("button", {
        name: view.directory.replaceAll("\t", "\\t").replaceAll("\n", "\\n"),
        exact: true,
      }),
      touch,
    );
  }
  if (view.draftsWithAttachments)
    await act(page.locator("#filter-draft-attachments"), touch);
}

const nameField = (page) =>
  picker(page).getByRole("textbox", { name: "View name" });
const saveButton = (page) => button(picker(page), "Save view");
const removeButton = (page, view) =>
  button(picker(page), `Remove ${view.name}`);

async function save(page, view, touch) {
  await act(savedButton(page), touch);
  await nameField(page).fill(view.name);
  await act(saveButton(page), touch);
  await removeButton(page, view).waitFor();
  await act(closeButton(page), touch);
}

async function apply(page, view, touch) {
  await act(savedButton(page), touch);
  const selected = choice(page, view);
  await selected.waitFor();
  if (view.directory) {
    const descriptionPath = view.directory
      .replaceAll("\t", "\\t")
      .replaceAll("\n", "\\n");
    assert(
      (await selected.getAttribute("aria-description")).includes(
        descriptionPath,
      ),
    );
    const label = await selected.innerText();
    assert(label.includes(descriptionPath.split("/").at(-1)));
    assert(!label.includes(descriptionPath));
  }
  await ensureFits(page, true);
  await act(choice(page, view), touch);
  await picker(page).waitFor({ state: "hidden" });
  assert(
    await savedButton(page).evaluate((el) => el === document.activeElement),
  );
  assert.equal(await page.locator("#query").inputValue(), "");
  assert.equal(
    await page
      .locator(`#filters [data-filter="${view.filter}"]`)
      .getAttribute("aria-pressed"),
    "true",
  );
  await ensureFits(page);
}

async function exercise(browser, width) {
  const touch = width < 480;
  const profile = {
    viewport: { width, height: 820 },
    hasTouch: touch,
    isMobile: touch,
  };
  const service = host();
  const ctx = await browser.newContext(profile);
  const fresh = await browser.newContext(profile);
  try {
    await service.setup(ctx);
    await service.setup(fresh);
    const page = await ctx.newPage();
    if (!touch)
      await page.addInitScript(() => {
        const schedule = window.requestAnimationFrame.bind(window);
        let paused = false;
        const callbacks = [];
        window.requestAnimationFrame = (callback) =>
          schedule((time) => {
            if (paused && callback.name === "render") callbacks.push(callback);
            else callback(time);
          });
        window.catalogFrameHeld = () => callbacks.length > 0;
        window.holdCatalogRender = (hold) => {
          paused = hold;
          if (!paused)
            callbacks.splice(0).forEach((callback) => schedule(callback));
        };
      });
    const browserErrors = [];
    const observedPage = (page) => {
      page.on("pageerror", (error) => browserErrors.push(error.message));
      page.setDefaultTimeout(5000);
    };
    observedPage(page);
    await page.goto(`${origin}/#token=test`);
    await visibleRows(page, [0, 1, 2, 3, 4, 5, 6, 7]);
    await filter(page, blue, touch);
    await visibleRows(page, [0]);
    await save(page, blue, touch);
    await filter(page, rose, touch);
    await visibleRows(page, [7]);
    await save(page, rose, touch);
    assert.deepEqual(service.saved(), [blue, rose]);

    await page.locator("#grouping").selectOption("directory");
    await page.locator("#query").fill("No such notebook");
    await visibleRows(page, []);
    await apply(page, blue, touch);
    await visibleRows(page, [0]);
    await apply(page, rose, touch);
    await visibleRows(page, [7]);
    assert.equal(await page.locator("#grouping").inputValue(), "directory");

    const tab = await fresh.newPage();
    observedPage(tab);
    await tab.goto(`${origin}/#token=test`);
    await visibleRows(tab, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(
      await tab.locator('[data-filter="all"]').getAttribute("aria-pressed"),
      "true",
    );
    await apply(tab, blue, touch);
    await visibleRows(tab, [0]);
    await visibleRows(page, [7]);
    if (width === 1360) await collisions(page, tab, service);
    else if (width === 320) {
      await page.evaluate(
        (id) =>
          sessionStorage.setItem(
            `codex-attachments:${id}`,
            JSON.stringify([
              {
                id: "image",
                name: "memo.png",
                part: { type: "image" },
                body: true,
              },
            ]),
          ),
        sessions[1].id,
      );
      await page.reload();
      await visibleRows(page, [7]);
      await act(
        page.getByRole("button", { name: "Clear filters and search" }),
        touch,
      );
      await filter(page, drafts, touch);
      await visibleRows(page, [1]);
      await save(page, drafts, touch);
      assert.deepEqual(service.saved().at(-1), drafts);
      await apply(tab, drafts, touch);
      await visibleRows(tab, []);
      await tab
        .locator("#list-empty")
        .getByText(/No drafts with attachments/)
        .waitFor();
      assert.equal(
        await tab
          .locator("#filter-draft-attachments")
          .getAttribute("aria-pressed"),
        "true",
      );
    } else {
      const view = {
        ...blue,
        name: "Field notes",
        directory: unusualDirectory,
      };
      await act(
        page.getByRole("button", { name: "Clear filters and search" }),
        touch,
      );
      await filter(page, view, touch);
      await visibleRows(page, [2]);
      await save(page, view, touch);
      assert.deepEqual(service.saved().at(-1), view);
      await apply(tab, view, touch);
      await visibleRows(tab, [2]);
    }
    assert.deepEqual(browserErrors, []);
  } finally {
    await fresh.close();
    await ctx.close();
  }
}

async function collisions(page, tab, service) {
  service.failNextSave();
  const retry = { ...rose, name: "Weekly queue" };
  await savedButton(page).press("Enter");
  await nameField(page).fill(retry.name);
  await saveButton(page).press("Enter");
  await picker(page)
    .getByText(/Could not save this view/)
    .waitFor();
  assert.equal(await nameField(page).inputValue(), retry.name);
  assert.deepEqual(service.saved(), [blue, rose]);
  await visibleRows(page, [7]);
  await saveButton(page).press("Enter");
  await removeButton(page, retry).waitFor();
  assert.deepEqual(service.saved().at(-1), retry);

  const replacement = { ...blue, name: rose.name };
  const renamed = { ...rose, name: "Saved while closing" };
  const waiting = service.hold("save");
  await nameField(page).fill(renamed.name);
  await saveButton(page).press("Enter");
  const completeSave = await waiting;
  await closeButton(page).press("Enter");
  await savedButton(page).press("Enter");
  await painted(page);
  completeSave();
  await choice(page, renamed).waitFor();
  assert(
    await picker(page)
      .getByText(/Another saved views request/)
      .isHidden(),
  );
  const removing = service.hold("remove");
  await removeButton(page, renamed).press("Enter");
  const completeRemoval = await removing;
  await closeButton(page).focus();
  completeRemoval();
  await choice(page, renamed).waitFor({ state: "hidden" });
  assert(
    await closeButton(page).evaluate((node) => node === document.activeElement),
    "Finishing removal stole focus from Close",
  );

  await tab.bringToFront();
  await savedButton(tab).press("Enter");
  await removeButton(tab, blue).press("Enter");
  await choice(tab, blue).waitFor({ state: "hidden" });
  await removeButton(tab, rose).press("Enter");
  await choice(tab, rose).waitFor({ state: "hidden" });
  await nameField(tab).fill(rose.name);
  await saveButton(tab).press("Enter");
  await removeButton(tab, replacement).waitFor();
  assert.deepEqual(service.saved().at(-1), replacement);
  await tab.keyboard.press("Escape");
  await page.bringToFront();
  await choice(page, rose).press("Enter");
  await painted(page);
  assert(
    await picker(page).isVisible(),
    "Confirm a changed filter definition before applying it",
  );
  await visibleRows(page, [7]);
  assert(
    await choice(page, replacement).evaluate(
      (node) => node === document.activeElement,
    ),
    "A changed choice must keep focus on its name after an earlier row disappears",
  );
  await page.keyboard.press("Enter");
  await picker(page).waitFor({ state: "hidden" });
  await visibleRows(page, [0]);
  await page.locator("#session-list .session-row").press("Enter");
  const splitter = page.getByRole("separator", { name: "Session list width" });
  await splitter.press("Home");
  await page.waitForFunction(
    () => document.getElementById("catalog").clientWidth < 300,
  );
  await ensureFits(page);
  await apply(page, replacement, false);
  await page.locator("#back").press("Enter");

  const once = service.hold("list");
  const before = service.reads();
  await savedButton(page).press("Enter");
  const releaseList = await once;
  for (let i = 0; i < 2; i++) {
    await closeButton(page).press("Enter");
    await savedButton(page).press("Enter");
  }
  releaseList();
  await choice(page, replacement).waitFor();
  assert.equal(
    service.reads() - before,
    1,
    "Reopening a pending list must share the first lookup",
  );

  const dropped = service.hold("save");
  service.failNextSave();
  await nameField(page).fill("Closing with a pending save");
  await saveButton(page).press("Enter");
  const decline = await dropped;
  await closeButton(page).press("Enter");
  decline();
  await painted(page);
  await savedButton(page).press("Enter");
  await choice(page, replacement).waitFor();
  await page
    .getByText(/Could not save this view/)
    .filter({ visible: true })
    .first()
    .waitFor();
  await page.keyboard.press("Escape");

  const stale = service.hold("list");
  await savedButton(page).press("Enter");
  const deliver = await stale;
  await page.evaluate(() => window.holdCatalogRender(true));
  service.switchOwner(owners[1]);
  await page.waitForFunction(() => window.catalogFrameHeld());
  await picker(page).waitFor({ state: "hidden" });
  // Account notifications precede the frame which repaints the old filters.
  await savedButton(page).evaluate((button) => button.click());
  assert(await choice(page, replacement).isHidden());
  deliver();
  await choice(page, secondWorkspace).waitFor();
  assert.equal(
    await picker(page).locator(".saved-view-scope").innerText(),
    "All sessions",
  );
  await page.evaluate(() => window.holdCatalogRender(false));
  await visibleRows(page, [5]);
  assert(
    await picker(page)
      .getByText(/Could not save this view/)
      .isHidden(),
  );
  const workspaceView = {
    name: "Fresh workspace",
    filter: "all",
    color: "",
    directory: "",
    draftsWithAttachments: false,
  };
  await nameField(page).fill(workspaceView.name);
  await saveButton(page).press("Enter");
  await choice(page, workspaceView).waitFor();
  assert.deepEqual(service.saved().at(-1), workspaceView);
  await painted(page);
  assert(await choice(page, secondWorkspace).isVisible());
  assert(await choice(page, replacement).isHidden());
  await page.keyboard.press("Escape");

  const delayed = service.hold("save");
  await page.locator('[data-filter="working"]').press("Enter");
  await savedButton(page).press("Enter");
  await nameField(page).fill("Owner-specific view");
  await saveButton(page).press("Enter");
  const finish = await delayed;
  service.switchOwner(owners[0]);
  await picker(page).waitFor({ state: "hidden" });
  await savedButton(page).press("Enter");
  assert(await choice(page, workspaceView).isHidden());
  finish();
  await choice(page, replacement).waitFor();
  await painted(page);
  assert(await choice(page, replacement).isVisible());
  assert(
    await picker(page)
      .getByText("Owner-specific view", { exact: true })
      .isHidden(),
  );
  await page.keyboard.press("Escape");
  for (let i = 0; i < 24; i++)
    service.saved().push({ ...blue, name: `Case ${i}` });
  const last = { ...retry, name: "Zebra" };
  await savedButton(page).press("Enter");
  await nameField(page).fill(last.name);
  await saveButton(page).press("Enter");
  await choice(page, last).waitFor();
  assert(
    await picker(page).evaluate((dialog) => {
      const focus = document.activeElement;
      if (!dialog.contains(focus)) return false;
      const bounds = focus.getBoundingClientRect();
      return focus.contains(
        document.elementFromPoint(
          bounds.x + bounds.width / 2,
          bounds.y + bounds.height / 2,
        ),
      );
    }),
    "Keyboard focus must remain visible after saving the last view in a long list",
  );
}

async function renameView(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1360, height: phone ? 568 : 800 }, hasTouch: phone, isMobile: phone,
  });
  const service = host(true, { mobileFontSizes: { other: 24 } });
  const target = { ...drafts, name: "Attachments weekly", color: "none", directory: unusualDirectory };
  const renamed = { ...target, name: "Attachments today" };
  const first = await context.newPage(), second = await context.newPage();
  service.saved().push(target, rose);
  try {
    for (const page of [first, second]) {
      await service.setup(page);
      await page.goto(origin + "/#token=test");
      await page.locator(".session-row").first().waitFor();
      await page.locator("#query").fill("Notebook");
      await act(savedButton(page), phone);
      await nameField(page).fill("Unsaved draft name");
      if (phone) await button(picker(page), `Rename ${target.name}`).tap();
      else await choice(page, target).press("F2");
      await painted(page);
      const field = picker(page).getByRole("textbox", { name: "New view name" });
      assert.equal(await field.inputValue(), target.name);
      assert(await field.evaluate((el) => el === document.activeElement && el.selectionStart === 0 && el.selectionEnd === el.value.length));
      await ensureFits(page, true);
      if (phone) {
        const cancel = await button(picker(page), "Cancel rename").boundingBox();
        const confirm = await button(picker(page), "Rename view").boundingBox();
        assert(confirm.y >= cancel.y + cancel.height - 1, "Large-text rename actions need separate rows");
      }
    }
    const freshName = (page) => picker(page).getByRole("textbox", { name: "New view name" });
    await freshName(first).fill(rose.name);
    await act(button(picker(first), "Rename view"), phone);
    await picker(first).getByText("A saved view already uses that name.").waitFor();
    assert.equal(await freshName(first).inputValue(), rose.name);
    await freshName(first).fill(renamed.name);
    await act(button(picker(first), "Rename view"), phone);
    await choice(first, renamed).waitFor();
    assert.equal(await nameField(first).inputValue(), "Unsaved draft name");
    assert.deepEqual(service.saved(), [renamed, rose]);
    assert(await choice(first, renamed).evaluate((el) => el === document.activeElement));
    assert(await choice(first, renamed).locator("bdi").evaluate((title) => {
      const range = document.createRange();
      range.setStart(title.firstChild, 0);
      range.setEnd(title.firstChild, 1);
      const firstGlyph = range.getBoundingClientRect();
      const hit = document.elementFromPoint(
        firstGlyph.x + firstGlyph.width / 2,
        firstGlyph.y + firstGlyph.height / 2,
      );
      return title.closest("button").contains(hit);
    }), "The renamed title must be visible after focus moves");
    await freshName(second).fill("Stale rename");
    await act(button(picker(second), "Rename view"), phone);
    await picker(second).getByText("This saved view changed. Refresh views.").waitFor();
    assert.deepEqual(service.saved(), [renamed, rose]);
    await act(button(picker(second), "Refresh views"), phone);
    await choice(second, renamed).waitFor();
    assert.equal(await freshName(second).count(), 0);
    assert.equal(await nameField(second).inputValue(), "Unsaved draft name");
    await picker(second).getByText("The saved view you were renaming changed or was removed.").waitFor();
    for (const page of [first, second]) {
      await act(closeButton(page), phone);
      await page.locator(".saved-view-picker").waitFor({ state: "detached" });
      assert.equal(await page.locator("#query").inputValue(), "Notebook");
      assert.equal(await page.locator('#filters [data-filter="all"]').getAttribute("aria-pressed"), "true");
    }
  } finally {
    await context.close();
  }
}

async function keyboardNavigation(browser, width) {
  const phone = width === 320;
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  await context.addInitScript(() => {
    document.addEventListener("focusin", ({ target }) => {
      if (window.savedViewLanding || !target.matches(".saved-view-row > .directory-choice")) return;
      const list = target.closest(".saved-view-list");
      const body = target.closest("#dialog-body");
      const item = target.offsetHeight > Math.min(list.clientHeight, body.clientHeight)
        ? target.querySelector("bdi") : target;
      const bounds = item.getBoundingClientRect();
      const choices = list.getBoundingClientRect();
      const dialog = body.getBoundingClientRect();
      window.savedViewLanding = {
        name: target.getAttribute("aria-label"),
        visible:
          bounds.top >= Math.max(choices.top, dialog.top) - 1 &&
          bounds.bottom <= Math.min(choices.bottom, dialog.bottom) + 1,
      };
    }, true);
  });
  const page = await context.newPage();
  const service = host();
  const views = Array.from({ length: 25 }, (_, i) => ({
    ...blue,
    name: `${String(i + 1).padStart(2, "0")} ${i % 3 ? "Notes" : "Regional inventory reconciliation and monthly field notes"}`,
    directory: i === 24 ? blue.directory : `/reports/${i}/draft`,
  }));
  service.saved().push(...views);
  try {
    await service.setup(page);
    await page.goto(`${origin}/#token=test`);
    await visibleRows(page, [0, 1, 2, 3, 4, 5, 6, 7]);
    await act(savedButton(page), phone);
    await choice(page, views[0]).waitFor();
    assert.equal(await picker(page).getByRole("button", { name: /^Rename / }).count(), 0);
    const name = nameField(page),
      draft = "Unsubmitted saved view";
    await name.fill(draft);
    await name.press("Home");
    assert(
      await name.evaluate(
        (n) => n === document.activeElement && n.selectionStart === 0,
      ),
    );
    const list = picker(page).locator(".saved-view-list");
    const rows = list.locator(".saved-view-row");
    const focused = (el) => el.evaluate((n) => n === document.activeElement);
    const position = () =>
      rows.evaluateAll((ns) =>
        ns.findIndex((n) => n.contains(document.activeElement)),
      );
    await choice(page, views[0]).focus();
    await page.keyboard.press("End");
    assert(
      await focused(choice(page, views.at(-1))),
      "End should focus the last saved view's Apply button",
    );
    await page.keyboard.press("Home");
    assert(await focused(choice(page, views[0])));
    await page.keyboard.press("ArrowDown");
    assert(await focused(choice(page, views[1])));
    await page.keyboard.press("Tab");
    assert(await focused(removeButton(page, views[1])));
    async function checkPage(key, direction) {
      const from = await position();
      const tops = await rows.evaluateAll((ns) =>
        ns.map((n) => n.getBoundingClientRect().top),
      );
      const height = await list.evaluate((n) => n.clientHeight);
      await page.keyboard.press(key);
      const to = await position();
      assert((to - from) * direction > 0);
      assert(await focused(removeButton(page, views[to])));
      assert(Math.abs(tops[to] - tops[from]) < height);
      if (tops[to + direction] !== undefined)
        assert(Math.abs(tops[to + direction] - tops[from]) >= height);
    }
    await checkPage("PageDown", 1);
    await checkPage("PageUp", -1);
    await page.keyboard.press("End");
    assert(await focused(removeButton(page, views.at(-1))));
    await page.keyboard.press("ArrowUp");
    const previous = removeButton(page, views.at(-2));
    assert(await focused(previous));
    assert(
      await previous.evaluate((el) =>
        [
          { key: "Home", ctrlKey: true },
          { key: "End", isComposing: true },
        ].every(
          (init) =>
            el.dispatchEvent(
              new KeyboardEvent("keydown", {
                ...init,
                bubbles: true,
                cancelable: true,
              }),
            ) && document.activeElement === el,
        ),
      ),
    );
    assert.deepEqual(service.saved(), views);
    assert.equal(await name.inputValue(), draft);
    const search = picker(page).getByRole("searchbox", { name: "Filter saved views" });
    const reads = service.reads();
    await page.keyboard.down("/");
    await page.keyboard.down("/");
    await page.keyboard.up("/");
    assert(await focused(search));
    assert.equal(await search.inputValue(), "");
    await page.keyboard.down("/");
    await page.keyboard.down("/");
    await page.keyboard.up("/");
    assert.equal(await search.inputValue(), "//");
    await search.fill("no such saved view");
    await picker(page).getByText("No matching saved views.").waitFor();
    await search.press("Enter");
    assert(await picker(page).isVisible());
    await search.fill("/PROJECTS/ALPHA");
    assert.equal(await rows.count(), 1);
    await search.press("ArrowDown");
    assert(await focused(choice(page, views.at(-1))));
    await page.keyboard.press("/");
    await search.press("Escape");
    assert.equal(await search.inputValue(), "");
    assert.equal(await rows.count(), views.length);
    assert.equal(await name.inputValue(), draft);
    assert.deepEqual(service.saved(), views);
    assert.equal(service.reads(), reads);
    await previous.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await picker(page).waitFor({ state: "hidden" });
    await visibleRows(page, [0]);
    assert.equal(
      await page.locator("#clear-directory").getAttribute("title"),
      `Show all directories · ${blue.directory}`,
    );
    const saved = service.saved();
    const applied = saved.at(-1);
    const open = async () => {
      await page.evaluate(() => { window.savedViewLanding = null; });
      await act(savedButton(page), phone);
    };
    const close = () => act(closeButton(page), phone);
    async function checkOpening(view, isCurrent = true) {
      await open();
      const expected = choice(page, view);
      await expected.waitFor();
      await painted(page);
      assert(
        await focused(expected),
        "Saved views should reopen at the matching Apply button",
      );
      assert.deepEqual(await page.evaluate(() => window.savedViewLanding), { name: view.name, visible: true });
      assert.equal(
        await expected.getAttribute("aria-current"),
        isCurrent ? "true" : null,
      );
      const visible = await expected.evaluate((button) => {
        const bounds = button.getBoundingClientRect();
        const list = button.closest(".saved-view-list").getBoundingClientRect();
        const body = button.closest("#dialog-body").getBoundingClientRect();
        return {
          top: bounds.top >= Math.max(list.top, body.top) - 1,
          bottom: bounds.bottom <= Math.min(list.bottom, body.bottom) + 1,
          hit: button.contains(document.elementFromPoint(
            bounds.x + bounds.width / 2, bounds.y + bounds.height / 2,
          )),
        };
      });
      assert.deepEqual(visible, { top: true, bottom: true, hit: true },
        "Reopening Saved views should reveal the entire focused Apply button");
      await close();
    }
    await checkOpening(applied);
    const other = { ...applied, name: saved[20].name };
    saved[20] = other;
    await checkOpening(applied);
    await page.reload();
    await visibleRows(page, [0]);
    await checkOpening(applied);
    const fresh = await context.newPage();
    try {
      await service.setup(fresh);
      await fresh.goto(`${origin}/#token=test`);
      await visibleRows(fresh, [0, 1, 2, 3, 4, 5, 6, 7]);
      await filter(fresh, blue, phone);
      await visibleRows(fresh, [0]);
      await act(savedButton(fresh), phone);
      await choice(fresh, other).waitFor();
      assert(await focused(choice(fresh, other)));
      assert.deepEqual(await fresh.evaluate(() => window.savedViewLanding), { name: other.name, visible: true });
    } finally {
      await fresh.close();
    }
    saved[saved.length - 1] = { ...applied, directory: "/changed" };
    await checkOpening(other);
    saved.pop();
    await checkOpening(other);
    await page.locator("#query").fill("Notebook");
    await checkOpening(saved[0], false);
    await page.locator("#query").fill("");
    const pending = service.hold("list");
    await open();
    const finish = await pending;
    const heading = picker(page).getByRole("heading", {
      name: "Saved views",
      exact: true,
    });
    await picker(page)
      .getByRole("status")
      .getByText("Loading saved views…")
      .waitFor();
    assert(
      await focused(heading),
      "Loading saved views should focus the persistent dialog title",
    );
    await closeButton(page).focus();
    finish();
    await choice(page, other).waitFor();
    assert(await heading.isVisible());
    assert(await focused(closeButton(page)));
    assert.equal(await page.evaluate(() => window.savedViewLanding), null);
    await close();
    await act(page.locator("#filter-color"), phone);
    await act(
      page.getByRole("menuitemradio", { name: "No color", exact: true }),
      phone,
    );
    await open();
    await picker(page)
      .getByText(/This host remembers No color in this tab/)
      .waitFor();
    assert(await nameField(page).isDisabled());
    assert(await saveButton(page).isDisabled());
    await act(choice(page, other), phone);
    await picker(page).waitFor({ state: "hidden" });
    assert.match(
      await page.locator("#filter-color").getAttribute("title"),
      /Blue/,
    );
    saved.splice(0);
    await open();
    await picker(page).getByText("No saved views yet.").waitFor();
    assert(await focused(name));
  } finally {
    await context.close();
  }
}

async function loadEditor(browser, action) {
  const page = await browser.newPage();
  const service = host();
  const release = Promise.withResolvers();
  const requests = [];
  try {
    await service.setup(page);
    await page.route("**/saved-views.js*", async route => {
      requests.push(new URL(route.request().url()).search);
      if (requests.length === 1) {
        await release.promise;
        if (action === "retry") return route.abort();
      }
      return route.fallback();
    });
    await page.goto(origin + "/#token=test");
    await page.locator("#session-list .session-row").first().waitFor();
    assert.deepEqual(requests, []);
    await savedButton(page).click();
    await picker(page).getByText("Loading controls…").waitFor();
    await Promise.all([
      expect.poll(() => requests.length).toBe(1),
      expect.poll(() => service.reads()).toBe(1),
    ]);
    if (action === "retry") {
      release.resolve();
      await picker(page).getByRole("button", { name: "Retry", exact: true }).click();
      await picker(page).getByText("No saved views yet.").waitFor();
      assert.deepEqual(requests, ["", "?retry=1"]);
      assert.equal(service.reads(), 2);
    } else {
      service.switchOwner(owners[1]);
      await picker(page).waitFor({ state: "hidden" });
      release.resolve();
      await savedButton(page).click();
      await choice(page, secondWorkspace).waitFor();
      assert.deepEqual(requests, [""]);
      assert.equal(service.reads(), 2);
    }
  } finally {
    release.resolve();
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const action of ["retry", "switch"]) await loadEditor(browser, action);
    for (const width of [1360, 320]) {
      await keyboardNavigation(browser, width);
      await renameView(browser, width === 320);
    }
    for (const width of [1360, 320, 390]) await exercise(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
