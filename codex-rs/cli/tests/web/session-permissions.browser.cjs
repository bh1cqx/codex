// Local, synthetic sessions cover mode selection and stale-event handling without executing commands.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const [a, b, readonly, unknown] = [1, 2, 3, 4].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const workspace = ":workspace",
  read = ":read-only",
  full = ":danger-full-access",
  custom = "team-fixture",
  disabled = "prohibited-fixture";
const modes = [
  { id: workspace, label: "Ask for approval" },
  { id: ":approve-for-me", label: "Approve for me" },
  { id: full, label: "Full Access", requiresConfirmation: true },
  { id: read, label: "Read Only" },
  { id: custom, label: "team-fixture" },
  {
    id: disabled,
    label: "prohibited-fixture",
    disabledReason: "Disabled by requirements",
  },
].map((m) => ({
  description: "Test permission mode",
  disabledReason: null,
  requiresConfirmation: false,
  ...m,
}));
function settings(id) {
  const normal = id !== full;
  return {
    cwd: "/project",
    model: "fixture",
    modelProvider: "fixture",
    effort: "medium",
    summary: null,
    collaborationMode: {
      mode: "default",
      settings: { model: "fixture", reasoning_effort: "medium" },
    },
    approvalPolicy: normal ? "on-request" : "never",
    approvalsReviewer: "user",
    activePermissionProfile: id ? { id, extends: null } : null,
    sandboxPolicy:
      id === workspace
        ? { type: "workspaceWrite", writableRoots: [], networkAccess: false }
        : id === read
          ? { type: "readOnly", networkAccess: false }
          : id === full
            ? { type: "dangerFullAccess" }
            : { type: "externalSandbox", networkAccess: "enabled" },
  };
}
function source() {
  const current = new Map([
      [a, read],
      [b, workspace],
      [readonly, read],
      [unknown, null],
    ]),
    calls = [],
    peers = new Set();
  const api = {
    calls,
    hold: null,
    reject: false,
    external(id, mode) {
      current.set(id, mode);
      for (const ws of peers)
        ws.send(
          JSON.stringify({
            method: "thread/settings/updated",
            params: { threadId: id, threadSettings: settings(mode) },
          }),
        );
    },
    handle({ peer, id, method, params }) {
      peers.add(peer);
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const fail = (message) =>
        peer.send(JSON.stringify({ id, error: { code: -32602, message } }));
      if (method === "thread/resume") {
        const model = settings(current.get(params.threadId));
        send({
          ...model,
          sandbox: model.sandboxPolicy,
          thread: {
            id: params.threadId,
            name: "Fixture " + params.threadId.slice(-1),
            status: { type: "idle" },
            cwd: "/project",
            canAcceptDirectInput: params.threadId !== readonly,
            parentThreadId: params.threadId === readonly ? a : null,
          },
          initialTurnsPage: { data: [], nextCursor: null },
        });
        return true;
      }
      if (method === "web/permissionModes/list") {
        calls.push({ method, params });
        send({ modes });
        return true;
      }
      if (method === "web/permissionModes/set") {
        calls.push({ method, params });
        if (api.reject) {
          fail("Policy rejected the selected preset");
          return true;
        }
        const finish = () => {
          api.external(params.threadId, params.id);
          send({});
        };
        if (api.hold) api.hold(finish);
        else finish();
        return true;
      }
      if (
        method === "config/write" ||
        method === "config/value/write" ||
        method === "thread/settings/update"
      )
        assert.fail("Browser wrote outside the permission-mode bridge");
      return false;
    },
  };
  return api;
}
const selector = (p) =>
  p.getByRole("combobox", { name: "Session permissions", exact: true });
const setCalls = (srv) =>
  srv.calls
    .filter((x) => x.method === "web/permissionModes/set")
    .map((x) => x.params);
const ensureMode = (p, value) =>
  p.waitForFunction(
    (mode) => document.getElementById("session-permissions")?.value === mode,
    value,
  );
async function select(p, value) {
  const s = selector(p);
  await s.focus();
  await s.locator(`option[value="${value}"]`).waitFor({ state: "attached" });
  await s.selectOption(value);
}
async function verify(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1380, height: 810 },
  });
  try {
    const srv = source();
    await fixture([a, b, readonly, unknown], (q) => srv.handle(q))(ctx);
    const page = await ctx.newPage();
    await page.goto(origin + "/#token=test");
    const row = (id) => page.locator(`[data-thread-id="${id}"]`);
    await row(a).click();
    const field = selector(page);
    await field.waitFor();
    await ensureMode(page, read);
    assert.equal(
      await field.locator("option:checked").textContent(),
      "Read Only",
    );
    await select(page, workspace);
    await ensureMode(page, workspace);
    assert.deepEqual(setCalls(srv), [{ threadId: a, id: workspace }]);
    srv.external(a, read);
    await ensureMode(page, read);
    await select(page, full);
    const dialog = page.getByRole("dialog", {
      name: "Enable full access?",
      exact: true,
    });
    await dialog.waitFor();
    assert.equal(setCalls(srv).length, 1);
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    assert(await cancel.evaluate((e) => document.activeElement === e));
    await cancel.click();
    await ensureMode(page, read);
    // Replacing the session's policy while confirmation is open invalidates the old decision.
    await select(page, full);
    await dialog.waitFor();
    srv.external(a, workspace);
    await ensureMode(page, workspace);
    if (await dialog.isVisible())
      await dialog
        .getByRole("button", { name: "Enable full access", exact: true })
        .click();
    assert.equal(setCalls(srv).length, 1);
    srv.external(a, read);
    await ensureMode(page, read);
    await select(page, full);
    await dialog
      .getByRole("button", { name: "Enable full access", exact: true })
      .click();
    await ensureMode(page, full);
    assert.deepEqual(setCalls(srv).at(-1), { threadId: a, id: full });
    await field.focus();
    await field
      .locator(`option[value="${disabled}"]`)
      .waitFor({ state: "attached" });
    assert(await field.locator(`option[value="${disabled}"]`).isDisabled());
    const before = setCalls(srv).length;
    await field.evaluate((node, id) => {
      node.value = id;
      node.dispatchEvent(new Event("change", { bubbles: true }));
    }, disabled);
    assert.equal(setCalls(srv).length, before);
    srv.reject = true;
    await select(page, workspace);
    await page
      .getByText(/Policy rejected the selected preset/)
      .first()
      .waitFor();
    await ensureMode(page, full);
    srv.reject = false;
    let release;
    const sent = new Promise(
      (ok) =>
        (srv.hold = (fn) => {
          release = fn;
          ok();
        }),
    );
    await select(page, custom);
    await sent;
    await row(b).click();
    await ensureMode(page, workspace);
    release();
    await page.waitForFunction(
      () =>
        document.getElementById("session-permissions").value === ":workspace",
    );
    await row(a).click();
    await ensureMode(page, custom);
    assert.deepEqual(setCalls(srv).at(-1), { threadId: a, id: custom });
    await row(readonly).click();
    await page.waitForFunction(
      () =>
        document.getElementById("session-permissions")?.disabled &&
        document.getElementById("session-permissions")?.value === ":read-only",
    );
    assert.equal(
      await field.locator("option:checked").textContent(),
      "Read Only",
    );
    const count = setCalls(srv).length;
    await row(unknown).click();
    await page.waitForFunction(
      () =>
        document.getElementById("session-permissions")?.value === "" &&
        !document.getElementById("session-permissions").disabled,
    );
    assert(
      !["Read Only", "Ask for approval", "Full Access"].includes(
        await field.locator("option:checked").textContent(),
      ),
    );
    assert.equal(setCalls(srv).length, count);
    const [pop] = await Promise.all([
      ctx.waitForEvent("page"),
      page
        .getByRole("button", { name: "Pop out session", exact: true })
        .click(),
    ]);
    await selector(pop).waitFor();
    assert.equal(new URL(pop.url()).searchParams.get("view"), "session");
    await pop.close();
  } finally {
    await ctx.close();
  }
}
async function smallScreen(browser) {
  const context = await browser.newContext({
    viewport: { width: 320, height: 710 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const srv = source();
    await fixture([a], (q) => srv.handle(q))(context);
    const page = await context.newPage();
    await page.goto(origin + "/#token=test");
    await page.locator(`[data-thread-id="${a}"]`).tap();
    await page.getByRole("button", { name: "Session details" }).tap();
    await ensureMode(page, read);
    const bounds = await selector(page).boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 321);
    await select(page, workspace);
    await ensureMode(page, workspace);
    assert.deepEqual(setCalls(srv), [{ threadId: a, id: workspace }]);
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      await verify(b);
      await smallScreen(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
