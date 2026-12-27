const assert = require("node:assert/strict");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const names = [
  "photo-indexer",
  "preview-renderer",
  "media-library",
  "thumbnail-cache",
];
const sample = Date.now();
const rows = Array.from({ length: 25 }, (_, i) => ({
  pid: 4070 + i,
  name: names[i] ?? "catalog-job-" + i,
  cpuPercent: i === 0 ? 153.5 : 96 - i * 3,
  memoryBytes: (26 - i) * 32 * 1024 ** 2,
  networkRxBytesPerSec: (i + 1) * 16 * 1024,
  networkTxBytesPerSec: i === 2 ? null : i * 4 * 1024,
  networkPartial: false,
  diskReadBytesPerSec: (i + 1) * 8 * 1024,
  diskWriteBytesPerSec: 0,
}));
const overview = {
  intervalMs: 3000,
  mounts: ["/"],
  selectedMounts: ["/"],
  samples: [
    {
      atMs: sample,
      cpuPercent: 24,
      ramUsedBytes: 2 ** 31,
      ramTotalBytes: 2 ** 33,
      rxBytesPerSec: 8192,
      txBytesPerSec: 4096,
      disks: {
        "/": {
          usedBytes: 16 * 2 ** 30,
          totalBytes: 128 * 2 ** 30,
          readBytesPerSec: 8192,
          writeBytesPerSec: 0,
        },
      },
    },
  ],
};
function readings({ sort, query = "" }, inventory = rows) {
  const pair = (a, b) => (a == null || b == null ? null : a + b);
  const values = (r) =>
    ({
      cpu: r.cpuPercent,
      memory: r.memoryBytes,
      network: r.networkPartial
        ? (r.networkRxBytesPerSec ?? 0) + (r.networkTxBytesPerSec ?? 0)
        : pair(r.networkRxBytesPerSec, r.networkTxBytesPerSec),
      disk: pair(r.diskReadBytesPerSec, r.diskWriteBytesPerSec),
    })[sort];
  const filtered = inventory
    .filter((r) =>
      (r.name + " " + r.pid).toLowerCase().includes(query.toLowerCase()),
    )
    .sort((a, b) => values(b) - values(a) || a.pid - b.pid);
  return {
    supported: true,
    sampledAtMs: sample,
    warmingUp: false,
    processCount: inventory.length,
    matchedCount: filtered.length,
    networkScope: "tcp",
    rows: filtered.filter((r) => values(r) != null).slice(0, 20),
  };
}

async function profile(browser, engine, width, font, out) {
  const mobile = width < 600;
  const page = await browser.newPage({
    viewport: { width, height: 780 },
    hasTouch: mobile,
    isMobile: mobile,
    locale: "en-US",
    reducedMotion: "reduce",
  });
  const errors = [],
    requests = [],
    writes = [],
    waiting = [];
  const size = font ? { other: font } : {};
  page.on("pageerror", (e) => errors.push(e.message));
  let capture = true,
    socket;
  await fixture([], ({ method, id, peer, params }) => {
    socket = peer;
    if (!method) {
      writes.push("response");
      return true;
    }
    const reply = (result) => peer.send(JSON.stringify({ id, result }));
    if (method === "web/preferences/get")
      reply({
        palette: "aurora",
        colorScheme: "dark",
        desktopFontSizes: size,
        mobileFontSizes: size,
      });
    else if (method === "web/resources/read") reply(overview);
    else if (method === "web/resources/processes") {
      requests.push({ ...params });
      if (capture)
        waiting.push({
          params,
          reply,
          fail: () =>
            peer.send(
              JSON.stringify({
                id,
                error: {
                  code: -32000,
                  message: "Local process sample unavailable",
                },
              }),
            ),
        });
      else reply(readings(params));
    } else {
      if (/^(?:turn\/start|process\/|thread\/queue\/add)/.test(method))
        writes.push(method);
      return false;
    }
    return true;
  })(page);
  const take = async (predicate = () => true) => {
    await expect
      .poll(() => waiting.some(({ params }) => predicate(params)), {
        timeout: 9000,
      })
      .toBe(true);
    return waiting.splice(
      waiting.findIndex(({ params }) => predicate(params)),
      1,
    )[0];
  };
  const click = (loc) => (mobile ? loc.tap() : loc.click());
  const dialog = page.getByRole("dialog", { name: "Host resources" });
  const processes = dialog.getByRole("button", {
    name: "Top processes",
    exact: true,
  });
  const tabOverview = dialog.getByRole("button", {
    name: "Overview",
    exact: true,
  });
  const filter = dialog.getByRole("searchbox", {
    name: "Filter by name or PID",
  });
  const sort = dialog.getByRole("combobox", { name: "Rank by" });
  const table = dialog.getByRole("table", { name: "Process rankings" });
  const body = table.locator("tbody");
  const pause = dialog.getByRole("button", { name: "Pause updates", exact: true });
  const resume = dialog.getByRole("button", { name: "Resume updates", exact: true });
  const result = { width, font, engine };
  try {
    await page.goto(origin + "/#token=fixture");
    await click(
      page.getByRole("button", { name: "Host resources", exact: true }),
    );
    await expect(tabOverview).toHaveAttribute("aria-pressed", "true");
    await expect(dialog.locator(".resource-grid")).toBeVisible();
    await expect(dialog.locator("#resource-processes")).toBeEmpty();
    assert.equal(requests.length, 0);
    if (mobile) await processes.tap();
    else {
      await processes.focus();
      await page.keyboard.press("Enter");
    }
    await expect(dialog.getByRole("status")).toHaveText("Loading processes…");
    await expect(pause).toBeDisabled();
    const first = await take((p) => p.sort === "cpu" && !p.query);
    const initial = readings(first.params);
    first.reply({ ...initial, warmingUp: true, rows: [] });
    await expect(dialog.getByRole("status")).toHaveText(
      "Collecting initial rate readings…",
    );
    await expect(table).not.toBeVisible();
    let request = await take((p) => p.sort === "cpu");
    request.reply(readings(request.params));
    await expect(
      body.locator("tr").first().locator("[data-process-metric=cpu]"),
    ).toHaveText("154%");
    await expect(
      dialog.getByText("20 of 25 processes", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("100% equals one CPU core.", { exact: true }),
    ).toBeVisible();
    await expect(table.getByRole("button", { name: /^Rank by / })).toHaveCount(mobile ? 0 : 4);
    const geom = () =>
      dialog.evaluate((el) => {
        const wrapper = el.querySelector("#resource-processes"),
          current = wrapper.dataset.sort,
          source = wrapper.querySelector("tbody tr"),
          pane = el.querySelector("#dialog-body");
        const seen = [...source.querySelectorAll("[data-process-metric]")]
          .filter((n) => n.checkVisibility())
          .map((n) => n.dataset.processMetric);
        const box = wrapper
          .querySelector(".process-controls select")
          .getBoundingClientRect();
        const pressed = el
          .querySelector('button[aria-controls="resource-processes"]')
          .getBoundingClientRect();
        const preview = wrapper.querySelector('tr[data-pid="4071"]'),
          identity = preview?.querySelector("bdi"),
          range = new Range();
        if (identity) range.selectNodeContents(identity);
        const sampleName = identity
          ? {
              width: identity.clientWidth,
              lines: new Set(
                [...range.getClientRects()].map((r) => Math.round(r.top)),
              ).size,
              rowHeight: preview.clientHeight,
            }
          : null;
        const over = document.elementFromPoint(
          pressed.x + pressed.width / 2,
          pressed.y + pressed.height / 2,
        );
        return {
          seen,
          selected: current,
          preview: sampleName,
          tabHit: el
            .querySelector('button[aria-controls="resource-processes"]')
            .contains(over),
          tabHeight: pressed.height,
          overflow: pane.scrollWidth - pane.clientWidth,
          pageOverflow:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
          rankText: source.children[0].textContent,
          name: source.children[1].firstElementChild.textContent,
          rankHeight: source.clientHeight,
          controlHeight: box.height,
          fontPx: parseFloat(getComputedStyle(source).fontSize),
        };
      });
    result.initial = await geom();
    assert.deepEqual(
      result.initial.seen,
      mobile ? ["cpu"] : ["cpu", "memory", "network", "disk"],
    );
    if (mobile && font === 24) assert(result.initial.preview.lines <= 2);
    assert.equal(result.initial.fontPx, font || 12);
    assert.equal(result.initial.overflow, 0);
    assert.equal(result.initial.pageOverflow, 0);
    if (mobile)
      assert(
        result.initial.controlHeight >= 44 &&
          result.initial.tabHeight >= 44 &&
          result.initial.tabHit,
      );
    if (!mobile)
      await expect(
        body.locator("tr").nth(2).getByRole("img", { name: "Unavailable" }),
      ).toHaveText("—");
    if (out) {
      await page.screenshot({
        path: path.join(
          out,
          engine + "-" + width + "-" + (font || "default") + "-cpu.png",
        ),
      });
    }
    await filter.focus();
    const held = await take((p) => p.sort === "cpu");
    await body.evaluate((n) => {
      n._topRow = n.rows[0];
      const scroller = n.closest("#dialog-body");
      scroller.scrollTop = Math.min(
        100,
        scroller.scrollHeight - scroller.clientHeight,
      );
    });
    const scroll = await dialog
      .locator("#dialog-body")
      .evaluate((n) => n.scrollTop);
    await body
      .locator("bdi")
      .first()
      .evaluate((node) => {
        const range = new Range();
        range.selectNodeContents(node);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
    const chosen = await page.evaluate(() => getSelection().toString());
    assert.equal(chosen, "photo-indexer");
    const reordered = rows.map((r, i) => ({
      ...r,
      cpuPercent: i === 3 ? 255 : r.cpuPercent,
    }));
    held.reply(readings(held.params, reordered));
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(
      await page.evaluate(() => getSelection().toString()),
      chosen,
      "Rank changes preserve the selected process text",
    );
    await expect(dialog.getByRole("status")).toHaveText(
      "Updates paused while text is selected.",
    );
    await page.evaluate(() => getSelection().removeAllRanges());
    await expect(body.locator("tr").first().locator("bdi")).toHaveText(
      "thumbnail-cache",
    );
    assert(await body.evaluate((n) => n._topRow === n.rows[0]));
    await expect(filter).toBeFocused();
    result.rerank = {
      before: scroll,
      after: await dialog.locator("#dialog-body").evaluate((n) => n.scrollTop),
    };
    assert(Math.abs(result.rerank.after - scroll) <= 1);
    await filter.press("Enter");
    await expect(dialog).toBeVisible();
    for (const key of ["memory", "network", "disk"]) {
      if (!mobile && key === "memory") {
        await sort.focus();
        await page.keyboard.press("ArrowDown");
        if ((await sort.inputValue()) !== "memory")
          await page.keyboard.press("Enter");
        await expect(sort).toHaveValue("memory");
      } else if (!mobile) {
        const rank = table.getByRole("button", { name: key === "network" ? "Rank by Network" : "Rank by Disk" });
        if (key === "network") await rank.click();
        else await rank.press("Enter");
        await expect(rank).toBeFocused();
        await expect(sort).toHaveValue(key);
      } else await sort.selectOption(key);
      request = await take((p) => p.sort === key && !p.query);
      request.reply(readings(request.params));
      await expect(table.locator('th[aria-sort="descending"] .process-rank-label')).toHaveText(
        { memory: "Memory", network: "Network", disk: "Disk" }[key],
      );
      await expect(body.locator("tr")).toHaveCount(20);
      result[key] = await geom();
      if (key === "memory" && mobile && font === 24)
        assert(result.memory.preview.lines <= 2);
      assert(result[key].seen.includes(key));
      assert.equal(result[key].overflow, 0);
      if (key === "network") {
        await expect(
          dialog.getByText(
            "TCP connections observed across samples. ≥ marks a lower bound.",
            { exact: true },
          ),
        ).toBeVisible();
        const pair = body
          .locator("tr")
          .first()
          .locator("[data-process-metric=network]");
        await expect(pair).toContainText("Rx");
        await expect(pair).toContainText("Tx");
        if (out)
          await page.screenshot({
            path: path.join(
              out,
              engine + "-" + width + "-" + (font || "default") + "-network.png",
            ),
          });
        const partial = await take((p) => p.sort === "network" && !p.query);
        partial.reply(
          readings(partial.params, [
            {
              ...rows[0],
              networkRxBytesPerSec: 4096,
              networkTxBytesPerSec: null,
              networkPartial: true,
            },
            {
              ...rows[1],
              networkRxBytesPerSec: 1024,
              networkTxBytesPerSec: 1024,
              networkPartial: true,
            },
            { ...rows[2], networkRxBytesPerSec: 0, networkTxBytesPerSec: 0 },
          ]),
        );
        await expect(
          pair.getByRole("img", { name: "At least 4 KiB/s" }),
        ).toHaveText("≥4 KiB/s");
        await expect(pair.getByRole("img", { name: "Unavailable" })).toHaveText(
          "—",
        );
        const both = body
          .locator("tr")
          .nth(1)
          .locator("[data-process-metric=network]");
        await expect(
          both.getByRole("img", { name: "At least 1 KiB/s" }),
        ).toHaveCount(2);
        const idle = body
          .locator("tr")
          .nth(2)
          .locator("[data-process-metric=network]");
        await expect(
          idle.locator(".process-reading > span:last-child"),
        ).toHaveText(["0 B/s", "0 B/s"]);
        result.partialBars = await body
          .locator("tr")
          .evaluateAll((rs) =>
            rs.map((r) => r.style.getPropertyValue("--process-share")),
          );
        assert.deepEqual(result.partialBars, ["100%", "50%", "0%"]);
        if (out)
          await page.screenshot({
            path: path.join(
              out,
              engine +
                "-" +
                width +
                "-" +
                (font || "default") +
                "-network-partial.png",
            ),
          });
        const complete = await take((p) => p.sort === "network" && !p.query);
        complete.reply(
          readings(complete.params, [
            {
              ...rows[0],
              networkRxBytesPerSec: 4096,
              networkTxBytesPerSec: 0,
              networkPartial: false,
            },
          ]),
        );
        await expect(
          pair.locator(".process-reading > span:last-child"),
        ).toHaveText(["4 KiB/s", "0 B/s"]);
        assert.equal(
          await pair.getByRole("img", { name: /at least/i }).count(),
          0,
        );
      }
    }
    await filter.fill("4090");
    request = await take((p) => p.query === "4090");
    const literalName = "<img data-process-test=x> & inventory";
    request.reply(
      readings(request.params, [{ ...rows[20], name: literalName }]),
    );
    await expect(body.locator("bdi")).toHaveText(literalName);
    assert.equal(await table.locator("[data-process-test]").count(), 0);
    if (!mobile) {
      const cpu = table.getByRole("button", { name: "Rank by CPU" });
      await cpu.press("Space");
      request = await take((p) => p.sort === "cpu" && p.query === "4090");
      request.reply(readings(request.params, []));
      await expect(dialog.getByRole("status")).toHaveText("No matching processes.");
      await expect(cpu).toBeFocused();
      await table.getByRole("button", { name: "Rank by Disk" }).click();
      request = await take((p) => p.sort === "disk" && p.query === "4090");
      request.reply(readings(request.params, [rows[20]]));
      await expect(body.locator("tr")).toHaveCount(1);
    }
    await filter.fill("🌿".repeat(129));
    await expect(dialog.getByRole("status")).toHaveText(
      "Use 128 characters or fewer.",
    );
    assert(!requests.some((p) => p.query && [...p.query].length > 128));
    await filter.fill("not-a-process");
    request = await take((p) => p.query === "not-a-process");
    request.reply(readings(request.params));
    await expect(dialog.getByRole("status")).toHaveText(
      "No matching processes.",
    );
    await filter.fill("missing");
    request = await take((p) => p.query === "missing");
    request.reply({ ...readings(request.params), matchedCount: 2, rows: [] });
    await expect(dialog.getByRole("status")).toHaveText(
      "Disk readings unavailable for these processes.",
    );
    await filter.fill("partial");
    request = await take((p) => p.query === "partial");
    request.reply({
      ...readings(request.params),
      supported: false,
      networkScope: null,
      rows: [],
    });
    await expect(dialog.getByRole("status")).toHaveText(
      "Process readings unavailable on this host.",
    );
    await filter.fill("failure");
    request = await take((p) => p.query === "failure");
    request.fail();
    await expect(dialog.getByRole("status")).toHaveText(
      "Process readings unavailable.",
    );
    await click(tabOverview);
    await expect(dialog.locator(".resource-grid")).toBeVisible();
    await click(processes);
    request = await take((p) => p.sort === "cpu" && !p.query);
    request.reply(readings(request.params));
    await expect(filter).toHaveValue("");
    await expect(sort).toHaveValue("cpu");
    const pids = table.locator("tbody tr .process-identity");
    await expect(pids.first()).toContainText("PID 4070");
    const trap = (req, name) =>
      req.reply({
        ...readings(req.params),
        matchedCount: 1,
        rows: [{ ...rows[0], name }],
      });
    await filter.fill("old sort");
    const previousSort = await take(
      (p) => p.sort === "cpu" && p.query === "old sort",
    );
    await sort.selectOption("memory");
    const changedSort = await take(
      (p) => p.sort === "memory" && p.query === "old sort",
    );
    await filter.fill("new filter");
    const changedFilter = await take(
      (p) => p.sort === "memory" && p.query === "new filter",
    );
    trap(changedFilter, "current filter result");
    await expect(body.locator("bdi")).toHaveText("current filter result");
    trap(previousSort, "obsolete CPU result");
    trap(changedSort, "obsolete filter result");
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    await expect(body.locator("bdi")).toHaveText("current filter result");
    await expect(sort).toHaveValue("memory");
    await expect(filter).toHaveValue("new filter");
    await expect(filter).toBeFocused();
    const beforePause = await body.innerText();
    const timestamp = dialog.locator(".process-summary time");
    const sampledAt = await timestamp.getAttribute("datetime");
    assert.equal(sampledAt, new Date(sample).toISOString());
    const outstanding = await take((p) => p.query === "new filter" && p.sort === "memory");
    if (mobile) await pause.tap();
    else await pause.press("Space");
    await expect(resume).toBeEnabled();
    if (!mobile) await expect(resume).toBeFocused();
    await expect(sort).toBeDisabled();
    await expect(filter).toBeDisabled();
    if (!mobile) await expect(table.getByRole("button", { name: "Rank by CPU" })).toBeDisabled();
    await expect(timestamp).toHaveText(/^Sampled /);
    const pausedReads = requests.length;
    trap(outstanding, "late paused sample");
    await page.waitForTimeout(3250);
    assert.equal(requests.length, pausedReads);
    assert.equal(await body.innerText(), beforePause);
    await expect(timestamp).toHaveAttribute("datetime", sampledAt);
    if (mobile) await resume.tap();
    else await resume.press("Enter");
    const resumed = await take((p) => p.query === "new filter" && p.sort === "memory");
    assert.equal(requests.length, pausedReads + 1);
    await expect(body.locator("tr")).toHaveCount(0);
    await expect(pause).toBeDisabled();
    if (!mobile) await expect(pause).toBeFocused();
    trap(resumed, "fresh process sample");
    await expect(body.locator("bdi")).toHaveText("fresh process sample");
    await expect(pause).toBeEnabled();
    await expect(filter).toBeEnabled();
    if (!mobile) await expect(pause).toBeFocused();
    await filter.fill("closing");
    const closing = await take((p) => p.query === "closing");
    await dialog
      .getByRole("button", { name: "Close", exact: true })
      .press("Enter");
    await expect(dialog).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: "Host resources", exact: true }),
    ).toBeFocused();
    const closedCount = requests.length;
    trap(closing, "late closed result");
    await page.waitForTimeout(3250);
    assert.equal(requests.length, closedCount);
    assert(
      !(await page.locator("#resource-details").textContent()).includes(
        "late closed result",
      ),
    );
    await click(
      page.getByRole("button", { name: "Host resources", exact: true }),
    );
    await click(processes);
    const accountRead = await take((p) => p.sort === "cpu" && !p.query);
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(dialog).not.toBeVisible();
    const accountCount = requests.length;
    trap(accountRead, "former account process");
    await page.waitForTimeout(3250);
    assert.equal(requests.length, accountCount);
    assert(
      !(await page.locator("body").textContent()).includes(
        "former account process",
      ),
    );
    await click(
      page.getByRole("button", { name: "Host resources", exact: true }),
    );
    await click(processes);
    const replacement = await take((p) => p.sort === "cpu" && !p.query);
    trap(replacement, "new account process");
    await expect(body.locator("bdi")).toHaveText("new account process");
    await click(pause);
    await expect(resume).toBeVisible();
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(dialog).not.toBeVisible();
    assert(!(await page.locator("#resource-details").textContent()).includes("new account process"));
    capture = false;
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    result.boundaries = {
      lateSortDiscarded: true,
      lateFilterDiscarded: true,
      closedQuietMs: 3250,
      accountQuietMs: 3250,
      freshAccount: true,
    };
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    result.requestCount = requests.length;
    return result;
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
  const out = process.env.PROCESS_VIEW_CAPTURE;
  if (out) mkdirSync(out, { recursive: true });
  const browser = await { chromium, webkit }[engine].launch();
  try {
    const rows = [];
    for (const [width, font] of [
      [1360, 0],
      [320, 0],
      [320, 24],
    ]) {
      rows.push(await profile(browser, engine, width, font, out));
      if (out)
        writeFileSync(
          path.join(out, engine + ".json"),
          JSON.stringify(rows, null, 2) + "\n",
        );
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
