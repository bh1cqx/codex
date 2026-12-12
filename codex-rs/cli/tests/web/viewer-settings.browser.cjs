const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { openDiffControl } = require("./diff-mobile-controls.cjs");
const id = "00000000-0000-4000-8000-000000000002";
const path = "/workspace/sample/src/summary.py";
const label = "weekly_total_".repeat(50);
const source = `def summarize(rows):\n    ${label} = sum(rows)\n    return ${label}\n`;
const diff = `@@ -1,2 +1,3 @@\n def summarize(rows):\n-    return max(rows)\n+    ${label} = sum(rows)\n+    return ${label}\n`;
function host() {
  const peers = new Set(),
    updates = [];
  let prefs = {
    palette: "github",
    colorScheme: "system",
    diffLayout: "unified",
  };
  const session = {
    id,
    cwd: "/workspace/sample",
    name: "Review weekly totals",
    status: { type: "idle" },
    canAcceptDirectInput: true,
  };
  const turn = {
    id: "weekly",
    status: "completed",
    items: [
      {
        id: "edit",
        type: "fileChange",
        status: "completed",
        changes: [
          { path: "src/summary.py", kind: { type: "update" }, diff },
          {
            path: "zz/unparsed.patch",
            kind: { type: "update" },
            diff: `Raw patch: ${label}\n`,
          },
        ],
      },
      {
        id: "answer",
        type: "agentMessage",
        text: "The [weekly summary](src/summary.py#L2-L3) includes the regional totals.",
      },
    ],
  };
  function change(patch) {
    prefs = { ...prefs, ...patch };
    for (const p of peers)
      p.send(
        JSON.stringify({ method: "web/preferences/changed", params: prefs }),
      );
  }
  return {
    updates,
    change,
    async setup(context) {
      await fixture([id], ({ method, params, peer, id: request }) => {
        if (!peers.has(peer)) {
          peers.add(peer);
          peer.onClose(() => peers.delete(peer));
        }
        const respond = (result) =>
          peer.send(JSON.stringify({ id: request, result }));
        if (method === "web/preferences/get") respond(prefs);
        else if (method === "web/preferences/update") {
          updates.push(params);
          respond({ ...prefs, ...params });
          change(params);
        } else if (method === "thread/resume")
          respond({
            thread: session,
            initialTurnsPage: { data: [turn], nextCursor: null },
          });
        else return false;
        return true;
      })(context);
      await context.route("**/local-file/preview", (r) => {
        assert.equal(r.request().postDataJSON().path, path);
        return r.fulfill({
          json: {
            path,
            name: "summary.py",
            kind: "text",
            text: source,
            size: source.length,
            truncated: false,
          },
        });
      });
    },
    disconnect() {
      for (const p of [...peers]) p.close();
      peers.clear();
    },
  };
}
async function config(p, kind, on, size) {
  await p.waitForFunction(
    ({ kind, on, size }) => {
      const diff = kind === "diff",
        panel = document.getElementById(diff ? "diff-panel" : "file-preview"),
        wrap = document.getElementById(
          diff ? "diff-wrap" : "file-preview-wrap",
        ),
        code = panel?.querySelector(
          diff ? "pre.diff-patch" : ".preview-source code",
        );
      return (
        panel?.open &&
        wrap.getAttribute("aria-pressed") === String(on) &&
        code &&
        parseFloat(getComputedStyle(code).fontSize) === size
      );
    },
    { kind, on, size },
  );
}
async function geometry(p, kind, on, raw = false) {
  const box = await p.evaluate(
    ({ kind, token, raw }) => {
      const el =
        kind === "diff"
          ? document.querySelector(
              raw
                ? '#diff-panel pre.diff-patch[data-layout="raw"]'
                : '#diff-panel pre.diff-patch:not([data-layout="raw"])',
            )
          : document.getElementById("file-preview-content");
      const code =
        kind === "diff" ? el : el.querySelector("pre.preview-source");
      const w = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      let t;
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (n.textContent.includes(token)) {
          t = n;
          break;
        }
      }
      if (!t) throw Error("The sample source has not rendered");
      const range = new Range(),
        i = t.textContent.indexOf(token);
      range.setStart(t, i);
      range.setEnd(t, i + token.length);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0);
      return {
        extra: el.scrollWidth - el.clientWidth,
        lines: rects.length,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    },
    { kind, token: label, raw },
  );
  assert(box.pageOverflow <= 1);
  assert(
    on ? box.extra <= 2 : box.extra > 8,
    JSON.stringify({ kind, on, ...box }),
  );
  assert(
    on ? box.lines > 1 : box.lines === 1,
    JSON.stringify({ kind, on, ...box }),
  );
  return box;
}
async function toggle(page, kind, touch = false) {
  const panel = page.locator(kind === "diff" ? "#diff-panel" : "#file-preview"),
    button = panel.getByRole("button", { name: "Wrap lines", exact: true });
  await button.waitFor();
  if (touch) await button.tap();
  else {
    await button.focus();
    await page.keyboard.press("Enter");
  }
}
async function preferences(page) {
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Preferences", exact: true });
  const viewers = dialog.getByRole("group", {
    name: "Diff and file previews",
    exact: true,
  });
  await viewers.waitFor();
  return { dialog, viewers };
}
async function review(browser, capture = async () => {}) {
  const db = host(),
    desktop = await browser.newContext({
      viewport: { width: 1280, height: 820 },
    }),
    mobile = await browser.newContext({
      viewport: { width: 320, height: 740 },
      isMobile: true,
      hasTouch: true,
    });
  try {
    await db.setup(desktop);
    await db.setup(mobile);
    const d = await desktop.newPage(),
      m = await mobile.newPage(),
      f = await mobile.newPage(),
      settings = await mobile.newPage();
    for (const p of [d, m, f, settings]) p.setDefaultTimeout(6000);
    const route = `${origin}/?thread=${id}&diff=#token=test`;
    await Promise.all([
      d.goto(route),
      m.goto(route),
      settings.goto(`${origin}/#token=test`),
      f.goto(
        `${origin}/?thread=${id}&file=${encodeURIComponent(path)}&line=2&endLine=3#token=test`,
      ),
    ]);
    await config(d, "diff", false, 14);
    await config(m, "diff", true, 12);
    await config(f, "file", true, 12);
    await geometry(d, "diff", false);
    await geometry(m, "diff", true);
    await geometry(f, "file", true);
    await f.locator("[data-line-target]").waitFor();
    assert.match(
      await f.locator("[data-line-target]").textContent(),
      /sum\(rows\)/,
    );
    await capture(d, "desktop-default");
    await capture(m, "mobile-default");
    await capture(f, "mobile-source");
    await f.setViewportSize({ width: 1280, height: 820 });
    await config(f, "file", false, 14);
    await geometry(f, "file", false);
    await capture(f, "desktop-source");
    await f.setViewportSize({ width: 320, height: 740 });
    await config(f, "file", true, 12);
    let form = await preferences(settings);
    const field = (name) => form.viewers.getByLabel(name, { exact: true });
    assert(!(await field("Desktop wrap lines").isChecked()));
    assert(await field("Mobile wrap lines").isChecked());
    assert.equal(await field("Desktop font size").inputValue(), "14");
    assert.equal(await field("Mobile font size").inputValue(), "12");
    assert.deepEqual(
      await field("Desktop font size")
        .locator("option")
        .evaluateAll((choices) => choices.map((c) => Number(c.value))),
      Array.from({ length: 14 }, (_, i) => i + 11),
    );
    await field("Desktop wrap lines").check();
    await field("Mobile font size").selectOption("24");
    await form.dialog
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    assert.deepEqual(db.updates, []);
    const line = m.locator('#diff-panel .diff-code[data-new-line="2"]');
    await line.tap();
    await m.locator("#diff-panel .diff-code[data-line-selected]").waitFor();
    await toggle(d, "diff");
    await toggle(m, "diff", true);
    await config(d, "diff", true, 14);
    await config(m, "diff", false, 12);
    await config(f, "file", true, 12);
    assert.deepEqual(db.updates, []);
    assert((await line.getAttribute("data-line-selected")) !== null);
    form = await preferences(settings);
    assert(!(await field("Desktop wrap lines").isChecked()));
    assert.equal(await field("Mobile font size").inputValue(), "12");
    await field("Desktop font size").selectOption("22");
    await field("Mobile font size").selectOption("17");
    await field("Mobile wrap lines").uncheck();
    await form.dialog
      .getByRole("button", { name: "Save", exact: true })
      .click();
    const patch = {
      desktopViewerFontSize: 22,
      mobileViewerFontSize: 17,
      mobileViewerWrap: false,
    };
    assert.deepEqual(db.updates, [patch]);
    await config(d, "diff", true, 22);
    await config(m, "diff", false, 17);
    await config(f, "file", false, 17);
    await geometry(d, "diff", true);
    await geometry(f, "file", false);
    await toggle(f, "file", true);
    await config(f, "file", true, 17);
    await geometry(f, "file", true);
    assert.match(await f.locator("[data-line-target]").textContent(), /return/);
    db.disconnect();
    await Promise.all(
      [d, m, f].map((p) =>
        p.waitForFunction(
          () =>
            document.getElementById("connection").dataset.state !== "connected",
        ),
      ),
    );
    await config(m, "diff", false, 17);
    await config(f, "file", true, 17);
    await config(d, "diff", true, 22);
    await Promise.all(
      [d, m, f].map((p) =>
        p.waitForFunction(
          () =>
            document.getElementById("connection").dataset.state === "connected",
        ),
      ),
    );
    for (const layout of ["split", "unified"]) {
      await openDiffControl(d, "options");
      await d
        .getByRole("combobox", { name: "Diff layout" })
        .selectOption(layout);
      for (const p of [d, m])
        await p.locator(`pre.diff-patch[data-layout="${layout}"]`).waitFor();
      await geometry(d, "diff", true);
      await geometry(m, "diff", false);
      await geometry(m, "diff", false, true);
      await toggle(m, "diff", true);
      await geometry(m, "diff", true);
      await geometry(m, "diff", true, true);
      await capture(m, `mobile-${layout}`);
      await toggle(m, "diff", true);
    }
    assert.deepEqual(db.updates, [
      patch,
      { diffLayout: "split" },
      { diffLayout: "unified" },
    ]);
    await m.setViewportSize({ width: 1100, height: 740 });
    await config(m, "diff", false, 22);
    await m.setViewportSize({ width: 320, height: 740 });
    await config(m, "diff", false, 17);
    await d.locator("#diff-close").click();
    await d.locator("#show-diff").click();
    await config(d, "diff", false, 22);
    await f.locator("#file-preview-close").tap();
    await f
      .locator("[data-item-id=answer]")
      .getByRole("link", { name: "weekly summary" })
      .tap();
    await config(f, "file", false, 17);
  } finally {
    await desktop.close();
    await mobile.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await review(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { review };
