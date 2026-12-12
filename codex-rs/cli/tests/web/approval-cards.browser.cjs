const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turnId = "review";
const file = {
  type: "fileChange",
  id: "edit",
  changes: [
    {
      path: "notes.txt",
      kind: { type: "update" },
      diff: "@@ -1 +1 @@\n-old\n+new\n",
    },
  ],
};
const profile = {
  network: { enabled: true },
  fileSystem: {
    read: null,
    write: ["/sample/report"],
    entries: [
      { access: "write", path: { type: "path", path: "/sample/report" } },
      {
        access: "read",
        path: {
          type: "special",
          value: { kind: "project_roots", subpath: "data" },
        },
      },
      {
        access: "deny",
        path: { type: "glob_pattern", pattern: "**/private/*" },
      },
    ],
  },
};

async function verify(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await ctx.newPage();
  const responses = [];
  const received = [];
  let socket;
  let readOnly = false;
  const turn = { id: turnId, status: "inProgress", items: [file] };
  await fixture([threadId], ({ peer, id, method, response }) => {
    socket = peer;
    if (!method) {
      received.push({ id, result: response });
      return true;
    }
    if (method !== "thread/resume") return false;
    peer.send(
      JSON.stringify({
        id,
        result: {
          thread: {
            id: threadId,
            name: "Review fixture",
            status: { type: "active" },
            canAcceptDirectInput: !readOnly,
          },
          initialTurnsPage: { data: [turn], nextCursor: null },
        },
      }),
    );
    return true;
  })(page);
  let id = 71;
  const card = page.locator(".approval-request");
  const actions = card.locator(".approval-actions button");
  async function open(tool, params, expected) {
    id++;
    socket.send(
      JSON.stringify({
        id,
        method: `item/${tool}/requestApproval`,
        params: { threadId, turnId, itemId: "edit", ...params },
      }),
    );
    await card.waitFor();
    assert.equal(
      await card.getByText("Your decision", { exact: true }).isVisible(),
      expected.length > 0,
    );
    assert.deepEqual(await actions.allTextContents(), expected);
    assert.equal(await card.locator('button:not([type="button"])').count(), 0);
    await card.evaluate((form) => form.requestSubmit());
    assert.deepEqual(received, responses);
  }
  async function answer(label, result) {
    await card.getByRole("button", { name: label, exact: true }).tap();
    await card.waitFor({ state: "detached" });
    responses.push({ id, result });
    assert.deepEqual(received, responses);
  }
  async function elsewhere() {
    socket.send(
      JSON.stringify({
        method: "serverRequest/resolved",
        params: { threadId, requestId: id },
      }),
    );
    await card.waitFor({ state: "detached" });
    assert.deepEqual(received, responses);
  }
  try {
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await page
      .getByRole("heading", { name: "Review fixture", exact: true })
      .waitFor();
    const command = {
      kind: "humanCommand",
      command: "echo '<sample>'",
      cwd: "/sample",
      reason: "Check the example",
    };
    const decisions = [
      "acceptForSession",
      "accept",
      "decline",
      "cancel",
      "accept",
    ];
    await open(
      "commandExecution",
      { ...command, availableDecisions: decisions },
      ["Allow once", "Deny", "Cancel turn"],
    );
    assert.equal(
      await card.locator("pre.command").textContent(),
      command.command,
    );
    const wrap = card.getByRole("button", { name: "Wrap lines", exact: true });
    assert.equal(await wrap.count(), 0);
    await answer("Allow once", { decision: "accept" });
    const commandText = 'wc -l  "North Hall.csv" \\\n\t' + "gallery-notes.csv ".repeat(20);
    await open("commandExecution", { ...command, command: commandText }, [
      "Allow once", "Deny", "Cancel turn",
    ]);
    const pre = card.locator("pre.command");
    assert(await pre.evaluate((node) => node.scrollWidth > node.clientWidth));
    await expect(wrap, "An overflowing command offers Wrap lines").toBeVisible();
    const tokens = await pre.locator("span").allTextContents();
    assert(tokens.length > 0);
    await wrap.tap();
    assert.equal(await wrap.getAttribute("aria-pressed"), "true");
    assert(await pre.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    assert.equal(await pre.textContent(), commandText);
    assert.deepEqual(await pre.locator("span").allTextContents(), tokens);
    await wrap.press("Space");
    assert.equal(await wrap.getAttribute("aria-pressed"), "false");
    assert.deepEqual(received, responses);
    await elsewhere();
    await open(
      "commandExecution",
      { ...command, command: "", availableDecisions: decisions },
      ["Deny", "Cancel turn"],
    );
    await card.getByText("The exact command is unavailable.").waitFor();
    await answer("Deny", { decision: "decline" });
    await open(
      "commandExecution",
      { ...command, kind: "writeStdin", availableDecisions: ["cancel"] },
      ["Deny and stop turn"],
    );
    await card
      .getByRole("heading", { name: "Review terminal input" })
      .waitFor();
    await answer("Deny and stop turn", { decision: "cancel" });
    await open("commandExecution", { command: "pwd" }, [
      "Allow once",
      "Deny and stop turn",
    ]);
    await elsewhere();
    await open(
      "commandExecution",
      {
        networkApprovalContext: { host: "example.test", protocol: "https" },
        availableDecisions: ["acceptForSession", "decline"],
      },
      ["Allow this host for this session", "Deny"],
    );
    await card.getByText("https · example.test").waitFor();
    await answer("Allow this host for this session", {
      decision: "acceptForSession",
    });
    for (const availableDecisions of [
      [],
      ["futureDecision"],
      [
        {
          applyNetworkPolicyAmendment: {
            network_policy_amendment: { host: "example.test", action: "deny" },
          },
        },
      ],
    ]) {
      await open(
        "commandExecution",
        { command: "pwd", availableDecisions },
        [],
      );
      await elsewhere();
    }
    await open("fileChange", { grantRoot: "/sample" }, [
      "Allow once",
      "Deny",
      "Cancel turn",
    ]);
    await card.getByText("Requested session write access: /sample").waitFor();
    await card.getByText("notes.txt", { exact: true }).waitFor();
    assert.equal(
      await card.locator("pre.diff").textContent(),
      file.changes[0].diff,
    );
    await answer("Deny", { decision: "decline" });
    const sides = ["Allow for this turn", "Deny"];
    await open(
      "permissions",
      { permissions: profile, reason: "Update the sample" },
      sides,
    );
    for (const text of [
      "Network access",
      "Write files",
      "/sample/report",
      ":workspace_roots/data",
      "Pattern: **/private/*",
    ])
      await card
        .locator(".approval-context")
        .getByText(text, { exact: true })
        .waitFor();
    await answer(sides[0], { permissions: profile, scope: "turn" });
    await open("permissions", { permissions: profile }, sides);
    await answer("Deny", { permissions: {}, scope: "turn" });
    const legacy = { fileSystem: { read: ["/sample/input"], write: null } };
    await open("permissions", { permissions: legacy }, sides);
    await card
      .locator("dd")
      .getByText("/sample/input", { exact: true })
      .waitFor();
    await answer(sides[0], { permissions: legacy, scope: "turn" });
    readOnly = true;
    await page.reload();
    await page
      .locator("#composer-status")
      .getByText(/read.only/i)
      .waitFor();
    await open("permissions", { permissions: profile }, []);
    await card
      .getByText("This session is read-only.", { exact: true })
      .waitFor();
    await elsewhere();
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    await verify(browser);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
