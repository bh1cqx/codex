const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000001";
const url = `${origin}/?thread=${thread}`;
const report = "/project/report.md";
const paragraph = "The report covers all seven days.";
const turn = {
  id: "weekly",
  status: "completed",
  items: [
    {
      id: "prompt",
      type: "userMessage",
      content: [
        { type: "text", text: "Does the report cover the whole week?" },
      ],
    },
    {
      id: "update",
      type: "agentMessage",
      phase: "commentary",
      text: "I’ll count the daily entries.",
    },
    {
      id: "thought",
      type: "reasoning",
      summary: ["Compare the dates with the weekly total."],
      content: [],
    },
    {
      id: "edit",
      type: "fileChange",
      status: "completed",
      changes: [
        {
          path: "report.md",
          kind: { type: "update" },
          diff: "@@ -1 +1 @@\n-Six days.\n+Seven days.\n",
        },
      ],
    },
    {
      id: "final",
      type: "agentMessage",
      phase: "final_answer",
      text: "All seven days appear in the [weekly report](report.md).",
    },
  ],
};
const roles = { prompt: "prompt", reply: "reply", other: "other text" };
const desktop = { prompt: 22, reply: 18, other: 16 };
const mobile = { prompt: 24, reply: 19, other: 14 };
const defaults = { prompt: 14, reply: 15, other: 13 };
const profiles = [
  ["Desktop", desktop],
  ["Mobile", mobile],
];

function host() {
  const shared = mockPreferences();
  shared.replaceOnDisk({
    ...shared.current,
    desktopViewerFontSize: 23,
    mobileViewerFontSize: 12,
  });
  const patches = [];
  const peers = new Set();
  async function setup(context) {
    await fixture([thread], (req) => {
      peers.add(req.peer);
      if (req.method === "web/preferences/update") {
        const patch = { ...req.params };
        patches.push(req.params);
        for (const name of ["desktopFontSizes", "mobileFontSizes"]) {
          if (!patch[name]) continue;
          const sizes = { ...shared.current[name], ...patch[name] };
          for (const role of Object.keys(sizes))
            if (sizes[role] === null) delete sizes[role];
          patch[name] = sizes;
        }
        return shared.handle({ ...req, params: patch });
      }
      if (shared.handle(req)) return true;
      if (req.method !== "thread/resume") return false;
      req.peer.send(
        JSON.stringify({
          id: req.id,
          result: {
            thread: {
              id: thread,
              name: "Weekly report",
              cwd: "/project",
              status: { type: "idle" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: { data: [turn], nextCursor: null },
          },
        }),
      );
      return true;
    })(context);
    await context.route("**/local-file/preview", (route) => {
      assert.equal(route.request().postDataJSON().path, report);
      return route.fulfill({
        json: {
          path: report,
          name: "report.md",
          kind: "text",
          size: paragraph.length,
          text: paragraph,
          truncated: false,
        },
      });
    });
  }
  return {
    patches, setup,
    rename(name) {
      for (const peer of peers)
        peer.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: thread, threadName: name } }));
    },
  };
}

const font = (element, px) => expect(element).toHaveCSS("font-size", `${px}px`);

async function rendered(page, { prompt, reply, other }) {
  for (const [selector, px] of [
    ['[data-item-id="prompt"] .plain', prompt],
    ['[data-item-id="update"] .rich p', reply],
    ['[data-item-id="final"] .rich p', reply],
    [".activity-count", other],
  ])
    await font(page.locator(selector), px);
}
async function preview(dialog, { prompt, reply }) {
  await font(dialog.locator(".theme-preview-user > :last-child"), prompt);
  await font(
    dialog.locator(".theme-preview-row:last-child > :last-child"),
    reply,
  );
}
async function preferences(page) {
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  return page.getByRole("dialog", { name: "Preferences", exact: true });
}
function field(dialog, device, role) {
  return dialog
    .getByRole("group", { name: "Text sizes", exact: true })
    .getByRole("combobox", {
      name: `${device} ${roles[role]} size`,
      exact: true,
    });
}
async function finish(dialog, action) {
  await dialog.getByRole("button", { name: action, exact: true }).click();
  await expect(dialog).toBeHidden();
}
async function touchTarget(select) {
  await select.scrollIntoViewIfNeeded();
  const target = await select.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const probe = el.cloneNode(false);
    probe.append(el.selectedOptions[0].cloneNode(true));
    Object.assign(probe.style, {
      position: "fixed",
      visibility: "hidden",
      width: "max-content",
      maxWidth: "none",
    });
    el.after(probe);
    const labelWidth = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      name: el.getAttribute("aria-label"),
      label: el.selectedOptions[0].textContent,
      width: r.width,
      labelWidth,
      reachable:
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
          el &&
        r.left >= 0 &&
        r.right <= innerWidth + 1,
    };
  });
  assert(
    target.reachable && target.width + 1 >= target.labelWidth,
    JSON.stringify(target),
  );
}

async function verify(browser, capture = async () => {}) {
  const shared = host();
  const wide = await browser.newContext({
    viewport: { width: 1280, height: 840 },
  });
  const narrow = await browser.newContext({
    viewport: { width: 320, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await Promise.all([shared.setup(wide), shared.setup(narrow)]);
    const [d, m] = await Promise.all([wide.newPage(), narrow.newPage()]);
    const errors = [];
    for (const p of [d, m]) {
      p.on("pageerror", (e) => errors.push(e.message));
      await p.goto(`${url}#token=test`);
      await rendered(p, defaults);
      await font(p.locator("#message"), 16);
      if (p === m) await p.locator("#back").tap();
      const first = p.locator(".session-row").first();
      await font(first.locator(".row-title"), 18);
      await expect(first.locator(".row-title")).toHaveCSS("font-weight", "800");
      if (p === m) {
        await first.tap();
        await rendered(p, defaults);
      }
    }
    await capture(d, "desktop-default");
    await capture(m, "mobile-default");

    await d.evaluate(() => {
      const style = document.documentElement.style;
      const get = style.getPropertyValue;
      window.fontSizeReads = 0;
      style.getPropertyValue = function(name) {
        if (/^--(?:desktop|mobile)-(?:prompt|reply|other)-font-size$/.test(name))
          window.fontSizeReads++;
        return get.call(this, name);
      };
    });
    shared.rename("Updated weekly report");
    await expect(d.locator("#conversation-title")).toHaveText("Updated weekly report");
    assert.equal(await d.evaluate(() => {
      delete document.documentElement.style.getPropertyValue;
      return window.fontSizeReads;
    }), 0);

    const draft = await preferences(m);
    await preview(draft, defaults);
    await capture(m, "mobile-default-preferences");
    const choices = [
      "",
      ...Array.from({ length: 14 }, (_, i) => String(11 + i)),
    ];
    for (const device of ["Desktop", "Mobile"]) {
      for (const role of Object.keys(roles)) {
        const select = field(draft, device, role);
        await expect(select).toHaveValue("");
        assert.deepEqual(
          await select
            .locator("option")
            .evaluateAll((xs) => xs.map((o) => o.value)),
          choices,
        );
        assert.equal(
          await select.locator("option:checked").textContent(),
          "Theme default",
        );
        await touchTarget(select);
      }
    }
    const smallPrompt = field(draft, "Mobile", "prompt");
    await smallPrompt.focus();
    await expect(smallPrompt).toBeFocused();
    await smallPrompt.press("ArrowDown");
    await expect(smallPrompt).toHaveValue("11");
    await touchTarget(smallPrompt);
    await rendered(m, { ...defaults, prompt: 11 });
    await font(m.locator("#message"), 16);
    await field(draft, "Mobile", "other").selectOption("24");
    await rendered(m, { ...defaults, prompt: 11, other: 24 });
    await preview(draft, { ...defaults, prompt: 11 });
    await capture(m, "mobile-preferences-limits");
    const system = draft.getByRole("radio", { name: "System", exact: true });
    const labelFits = await system.evaluate((input) => {
      const label = input.labels[0];
      const bounds = label.getBoundingClientRect();
      const word = new Range();
      word.selectNodeContents(label.lastChild);
      const lines = [...word.getClientRects()].filter((r) => r.width);
      return (
        lines.length === 1 &&
        lines[0].left >= bounds.left - 1 &&
        lines[0].right <= bounds.right + 1 &&
        document.documentElement.scrollWidth <= innerWidth + 1
      );
    });
    assert(labelFits, "System fits on one line inside its radio label at 24px");
    await touchTarget(field(draft, "Mobile", "other"));
    await touchTarget(field(draft, "Desktop", "prompt"));
    await rendered(d, defaults);
    await finish(draft, "Cancel");
    await rendered(m, defaults);
    assert.deepEqual(shared.patches, []);

    const thought = d.locator('[data-item-id="thought"] > summary');
    const thoughtText = d.locator(".thought .rich p");
    await thought.click();
    const editor = await preferences(d);
    const theme = editor.getByRole("combobox", { name: "Theme", exact: true });
    await theme.selectOption("codex");
    await rendered(d, { prompt: 13, reply: 14, other: 13 });
    await preview(editor, { prompt: 13, reply: 14 });
    await field(editor, "Desktop", "reply").selectOption(String(desktop.reply));
    await rendered(d, { prompt: 13, reply: desktop.reply, other: 13 });
    await font(thoughtText, 14);
    await theme.selectOption("github");
    for (const [device, sizes] of profiles)
      for (const [role, size] of Object.entries(sizes))
        await field(editor, device, role).selectOption(String(size));
    await rendered(d, desktop);
    await preview(editor, desktop);
    await rendered(m, defaults);
    await capture(d, "desktop-preferences");
    await finish(editor, "Save");
    await thought.click();
    assert.deepEqual(shared.patches, [
      { desktopFontSizes: desktop, mobileFontSizes: mobile },
    ]);
    await rendered(m, mobile);
    await capture(d, "desktop-custom");
    await capture(m, "mobile-custom");
    for (const [p, sizes] of [
      [d, desktop],
      [m, mobile],
    ]) {
      await font(p.locator("#message"), sizes.prompt);
      await p.locator("#back").click();
      const row = p.locator(".session-row").first();
      await font(row.locator(".row-title"), Math.min(sizes.other + 4, 26));
      await row.click();
      await rendered(p, sizes);
    }
    for (const [width, sizes] of [
      [760, mobile],
      [761, desktop],
    ]) {
      await d.setViewportSize({ width, height: 840 });
      await rendered(d, sizes);
    }
    await d.setViewportSize({ width: 1280, height: 840 });
    await m.reload();
    await rendered(m, mobile);
    const phoneForm = await preferences(m);
    for (const [device, sizes] of profiles)
      for (const [role, size] of Object.entries(sizes)) {
        const select = field(phoneForm, device, role);
        await expect(select).toHaveValue(String(size));
        await touchTarget(select);
      }
    await capture(m, "mobile-preferences");

    const reset = await preferences(d);
    await field(reset, "Desktop", "prompt").selectOption("");
    await field(phoneForm, "Desktop", "reply").selectOption("20");
    await phoneForm
      .getByRole("combobox", { name: "Theme", exact: true })
      .selectOption("codex");
    await finish(phoneForm, "Save");
    await expect(field(reset, "Desktop", "prompt")).toHaveValue("");
    await expect(field(reset, "Desktop", "reply")).toHaveValue("20");
    await rendered(d, { prompt: 13, reply: 20, other: desktop.other });
    await finish(reset, "Save");
    assert.deepEqual(shared.patches.slice(1), [
      { desktopFontSizes: { reply: 20 }, palette: "codex" },
      { desktopFontSizes: { prompt: null } },
    ]);
    await d.reload();
    await rendered(d, { prompt: 13, reply: 20, other: desktop.other });
    await rendered(m, mobile);
    await thought.click();
    await font(thoughtText, desktop.other);

    for (const [p, size] of [
      [d, 23],
      [m, 12],
    ]) {
      await p.getByRole("link", { name: "weekly report", exact: true }).click();
      await font(p.locator("#file-preview-content .rich p"), size);
      await p.locator("#file-preview-source").click();
      await font(p.locator(".preview-source code"), size);
      await p.goto(`${url}&diff=#token=test`);
      await font(p.locator("#diff-panel pre.diff-patch").first(), size);
    }
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all([wide.close(), narrow.close()]);
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await verify(browser);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { verify };
