const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000041";
const GiB = 1024 ** 3,
  end = 1779984042000;
const disk = "/mnt/weekly-report-files";
function frame(offset = 0) {
  const samples = Array.from({ length: 21 }, (_, i) => ({
    atMs: end + (i - 20 + offset) * 3000,
    cpuPercent: i === 15 ? null : 3 + i,
    ramUsedBytes: 4 * GiB + i * 1024 ** 2,
    ramTotalBytes: 8 * GiB,
    rxBytesPerSec: i === 13 ? null : i * 1024,
    txBytesPerSec: i === 18 ? null : i * 128,
    disks: {
      "/": {
        usedBytes: 100 * GiB,
        totalBytes: 250 * GiB,
        readBytesPerSec: i ? 16384 : null,
        writeBytesPerSec: i ? 8192 : null,
      },
      [disk]: {
        usedBytes: 7 * GiB,
        totalBytes: 10 * GiB,
        readBytesPerSec: i ? 4096 : null,
        writeBytesPerSec: i ? 0 : null,
      },
    },
  }));
  // A brief spike two minutes ago belongs to the expanded history only.
  samples.unshift({
    ...samples[0],
    atMs: samples.at(-1).atMs - 120000,
    cpuPercent: 100,
  });
  return {
    intervalMs: 3000,
    mounts: ["/", disk],
    selectedMounts: ["/", disk],
    samples,
  };
}
async function check(browser, width, capture) {
  const ctx = await browser.newContext({
    viewport: { width, height: 840 },
    isMobile: width <= 760,
    hasTouch: width <= 760,
    colorScheme: "dark",
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    const record = {
      id,
      name: "Reconcile the weekly ledger export and review the latest report",
      cwd: "/sample/ledger",
      updatedAt: Math.floor(end / 1000),
      model: "sample",
      status: { type: "active" },
      historyMode: "paginated",
      canAcceptDirectInput: true,
    };
    let data = frame(),
      quotasAvailable = true,
      fullQuotas = false,
      socket,
      prefs = {
        palette: "aurora",
        colorScheme: "dark",
        installationName: "Workshop · Weekly ledger operations",
        resourceMounts: ["/", disk],
      };
    const changePrefs = (values) => {
      prefs = { ...prefs, ...values };
      socket.send(
        JSON.stringify({ method: "web/preferences/changed", params: prefs }),
      );
    };
    await fixture([id], ({ id: seq, method, peer, params }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "web/preferences/get") send(prefs);
      else if (method === "account/rateLimits/read")
        send({
          rateLimits: quotasAvailable
            ? {
                primary: {
                  usedPercent: fullQuotas ? 0 : 23,
                  windowDurationMins: 300,
                },
                secondary: {
                  usedPercent: fullQuotas ? 0 : 62,
                  windowDurationMins: 10080,
                },
              }
            : {},
        });
      else if (method === "thread/list")
        send({
          data: params.sectionId || params.sourceKinds.length ? [] : [record],
          nextCursor: null,
        });
      else if (method === "thread/resume" || method === "thread/read")
        send({
          thread: record,
          model: record.model,
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "web/resources/read") send(data);
      else return false;
      return true;
    })(p);
    const btn = p.getByRole("button", { name: "Host resources", exact: true });
    const detail = p.locator("#resource-details");
    const geometry = async (selector) =>
      await p.locator(selector).evaluate((n) => {
        const r = n.getBoundingClientRect(),
          hit = document.elementFromPoint(
            r.x + r.width / 2,
            r.y + r.height / 2,
          );
        return {
          x: r.x,
          w: r.width,
          h: r.height,
          right: r.right,
          hit: n.contains(hit),
          overflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
    for (const kind of ["catalog", "session", "fixed"]) {
      quotasAvailable = kind !== "catalog" || width !== 390;
      fullQuotas = kind === "catalog" && width === 320;
      data = frame();
      prefs = {
        ...prefs,
        resourceMounts: ["/", disk],
        desktopHeader: { resources: true },
        mobileHeader: { resources: true },
        mobileFontSizes: quotasAvailable ? {} : { other: 24 },
      };
      await p.goto(
        origin +
          "/" +
          (kind === "catalog"
            ? ""
            : `?thread=${id}${kind === "fixed" ? "&view=session" : ""}`) +
          "#token=sample",
      );
      await btn.waitFor();
      if (!quotasAvailable) {
        assert(await p.locator("#account-usage").isHidden());
        const actions = p.locator(
          "#host-resources, #switch-session, #preferences",
        );
        const tops = await actions.evaluateAll((nodes) =>
          nodes.map((n) => n.getBoundingClientRect().top),
        );
        assert.equal(
          new Set(tops).size,
          1,
          "Catalog actions share one row without quotas",
        );
      }
      const g = await geometry("#host-resources");
      assert(
        g.hit && g.x >= 0 && g.right <= width + 1 && !g.overflow,
        JSON.stringify({ width, kind, g }),
      );
      if (width <= 760) {
        assert(g.h >= 44 && g.w >= 44);
        const height = await p
          .locator(".appbar")
          .evaluate((n) => n.getBoundingClientRect().height);
        assert(height <= 75, JSON.stringify({ width, kind, height }));
      }
      if (fullQuotas) {
        changePrefs({ mobileFontSizes: { other: 24 } });
        const quota = p.locator("#account-usage");
        await quota.locator("#usage-weekly").getByText("100%").waitFor();
        await p.waitForFunction(
          () =>
            getComputedStyle(document.getElementById("account-usage")).fontSize === "24px",
        );
        assert.match(
          await quota.innerText(),
          /5h\s*100%\s*Weekly\s*100%\s*left/,
        );
        assert.equal(
          await p.evaluate(() => document.documentElement.scrollWidth),
          width,
        );
      }
      if (kind !== "fixed") {
        for (const other of ["#switch-session", "#preferences"]) {
          const b = await geometry(other);
          assert(
            b.hit && b.x >= 0 && b.right <= width + 1,
            JSON.stringify({ width, kind, other, b }),
          );
        }
      }
      if (width >= 1200) {
        assert(await btn.locator("[data-reading=cpu]").isVisible());
        assert.equal(await btn.locator("[data-metric=disk] svg").count(), 2);
        const last = await btn
          .locator("[data-metric=disk]")
          .last()
          .boundingBox();
        assert(
          last.x + last.width <= g.right + 1,
          JSON.stringify({ width, g, last }),
        );
      } else {
        assert(!(await btn.locator(".resource-miniature").isVisible()));
        assert.equal(
          await btn.locator(".resource-compact-reading").textContent(),
          "23%",
        );
      }
      if (capture) await capture(p, width, kind);
      if (kind === "catalog") {
        await btn.focus();
        await p.keyboard.press("Enter");
        await detail.waitFor();
        const anchored = await p.locator("#dialog").evaluate((d) => {
          const pane = d.getBoundingClientRect(),
            title = d.querySelector("h2").getBoundingClientRect(),
            actions = d
              .querySelector("#dialog-actions")
              .getBoundingClientRect();
          return title.top >= pane.top && actions.bottom <= pane.bottom;
        });
        assert(
          anchored,
          "Title and Close stay visible with a long list of mounted volumes",
        );
        const ram = detail.locator("[data-reading=ram]");
        assert.match(await ram.innerText(), /4 GiB \/ 8 GiB \(50%\)/);
        assert.equal(
          await detail.locator("[data-reading=rx]").innerText(),
          "20 KiB/s",
        );
        assert.equal(
          await detail
            .locator('[data-mount="/"] [data-reading=write]')
            .innerText(),
          "8 KiB/s",
        );
        assert.equal(
          await detail
            .locator(`[data-mount="${disk}"] [data-reading=write]`)
            .innerText(),
          "0 B/s",
        );
        const path = detail.locator("path[data-series=cpu]");
        const plotted = await path.getAttribute("d");
        assert.equal((plotted.match(/M/g) || []).length, 3);
        assert(
          plotted.startsWith("M33.33 1.00"),
          "A sample two minutes ago sits one third into the three-minute axis",
        );
        const miniD = await btn
          .locator("path[data-series=cpu]")
          .getAttribute("d");
        assert(
          miniD.startsWith("M0.00 29.13") && !miniD.includes("1.00l0 0"),
          "The toolbar uses only the most recent minute",
        );
        const cpuChart = path.locator("..");
        assert.equal(await cpuChart.getAttribute("aria-label"), "CPU used");
        const description = await cpuChart.evaluate((node) => node.getAttribute("aria-describedby")
          .split(" ").map((id) => document.getElementById(id).textContent).join(" "));
        assert.match(description, /Past 3 minutes.*100%/);
        assert.match(
          await detail.locator(".resource-note").innerText(),
          /Past 3 minutes/,
        );
        const peaks = (selector) => detail.locator(`${selector} .resource-peak`);
        assert.match(await peaks('[data-metric="cpu"]').innerText(), /Peak 100%/);
        assert.match(await peaks('[data-metric="network"]').innerText(), /Peak ↓ 20 KiB\/s · ↑ 2.5 KiB\/s/);
        assert.match(await peaks(`[data-mount="${disk}"]`).last().innerText(), /Peak R 4 KiB\/s · W 0 B\/s/);
        assert(await detail.locator(".resource-card").evaluateAll((cards) =>
          cards.every((card) => card.scrollWidth <= card.clientWidth + 1),
        ), "Readings and chart captions must fit in their own cards");
        const headerBoxes = () =>
          p
            .locator(
              "#host-resources, .resource-mini svg, .resource-mini .resource-direction, #preferences",
            )
            .evaluateAll((nodes) =>
              nodes.map((node) => node.getBoundingClientRect().toJSON()),
            );
        const initialBoxes = await headerBoxes();
        const busy = frame(1);
        const latest = busy.samples.at(-1);
        latest.cpuPercent = 100;
        latest.ramUsedBytes = latest.ramTotalBytes;
        latest.rxBytesPerSec = 1023.9 * 1024 ** 2;
        latest.txBytesPerSec = 1023.9 * GiB;
        for (const volume of Object.values(latest.disks))
          volume.usedBytes = volume.totalBytes;
        data = busy;
        await detail.getByText("1,023.9 MiB/s", { exact: true }).waitFor();
        assert.deepEqual(await headerBoxes(), initialBoxes);
        if (width >= 1200) {
          const network = btn.locator('[data-metric="network"]');
          assert.equal(
            await network.locator("[data-reading=rx]").innerText(),
            "1,023.9 MiB/s",
          );
          assert.equal(
            await network.locator("[data-reading=tx]").innerText(),
            "1,023.9 GiB/s",
          );
          assert(
            await network
              .locator("[data-reading]")
              .evaluateAll((readings) =>
                readings.every((node) => node.scrollWidth <= node.clientWidth),
              ),
            "Both full rates fit in their header slots",
          );
        }
        await path.evaluate((el) => (window.originalPath = el));
        const updated = frame(2);
        updated.samples.at(-1).cpuPercent = null;
        updated.samples.at(-1).rxBytesPerSec = null;
        updated.samples.at(-1).txBytesPerSec = 0;
        delete updated.samples.at(-1).disks[disk];
        data = updated;
        await detail
          .locator("[data-reading=cpu]")
          .getByText("—", { exact: true })
          .waitFor();
        assert.deepEqual(await headerBoxes(), initialBoxes);
        assert(await path.evaluate((el) => el === window.originalPath));
        assert.equal(
          await detail.locator("[data-reading=cpu]").innerText(),
          "—",
        );
        assert.equal(
          await detail.locator("[data-reading=rx]").innerText(),
          "—",
        );
        assert.equal(
          await detail
            .locator(`[data-mount="${disk}"] [data-reading=read]`)
            .innerText(),
          "—",
        );
        assert(
          await p
            .getByRole("button", { name: "Close", exact: true })
            .evaluate((el) => document.activeElement === el),
        );
        if (width <= 390) {
          await p
            .locator("#dialog-body")
            .evaluate((el) => (el.scrollTop = el.scrollHeight));
          await p.getByRole("button", { name: "Close", exact: true }).click();
          await btn.click();
          assert.equal(
            await p.locator("#dialog-body").evaluate((el) => el.scrollTop),
            0,
          );
        }
        if (capture) await capture(p, width, "details");
        changePrefs({ resourceMounts: [] });
        await detail
          .locator("[data-metric=disk]")
          .first()
          .waitFor({ state: "detached" });
        assert.equal(await detail.locator("[data-metric=disk]").count(), 0);
        data = null;
        await detail.getByText("Resource readings unavailable.").waitFor();
        assert((await detail.locator(".resource-peak").allTextContents()).every((text) => text === ""));
        await p.getByRole("button", { name: "Close", exact: true }).click();
        assert(!(await btn.isVisible()));
        changePrefs({
          desktopHeader: { resources: false },
          mobileHeader: { resources: false },
        });
        const good = frame(2);
        data = good;
        await p.waitForFunction(
          () => document.querySelector("#host-resources").hidden,
        );
        assert(!(await btn.isVisible()));
      }
    }
  } finally {
    await ctx.close();
  }
}
async function inspectSamples(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 800 },
    hasTouch: mobile, isMobile: mobile, timezoneId: "America/Los_Angeles", locale: "en-US",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const midnight = Date.UTC(2026, 11, 10, 8, 0, 3);
  const at = midnight - 9300;
  const localizedTime = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  }).format(at);
  const data = frame();
  const point = (atMs, cpu) => ({ ...data.samples.at(-1), atMs, cpuPercent: cpu });
  data.samples = [point(midnight - 174000, 95), { ...point(at, 37), rxBytesPerSec: null, txBytesPerSec: 0 }, point(midnight, 12)];
  try {
    await fixture([], ({ peer, id, method }) => {
      if (method !== "web/resources/read") return false;
      peer.send(JSON.stringify({ id, result: data }));
      return true;
    })(page);
    await page.goto(origin + "/#token=sample");
    const button = page.getByRole("button", { name: "Host resources", exact: true });
    await button.click();
    const detail = page.locator("#resource-details");
    const card = detail.locator('[data-metric="network"]');
    const slider = card.getByRole("slider", { name: "Received and Sent" });
    const readout = card.locator(".resource-sample");
    await slider.scrollIntoViewIfNeeded();
    const rect = await slider.boundingBox();
    const y = rect.y + rect.height / 2;
    const x = rect.x + rect.width * (1 - 9300 / 180000);
    if (mobile) await page.touchscreen.tap(x, y);
    else {
      const cpu = detail.locator('[data-metric="cpu"]').getByRole("slider");
      await cpu.press("Home");
      await page.mouse.move(x, y);
    }
    const actual = `${localizedTime} · Received — · Sent 0 B/s`;
    await readout.getByText(actual, { exact: true }).waitFor();
    assert.equal(await slider.getAttribute("aria-valuetext"), actual);
    assert.equal(await detail.locator(".resource-sample:visible").count(), 1);
    assert.equal(await slider.getAttribute("aria-valuenow"), "1");
    await slider.press("Home");
    assert.equal(await slider.getAttribute("aria-valuenow"), "0");
    await slider.press("ArrowRight");
    assert.equal(await readout.textContent(), actual);
    const held = await slider.getAttribute("aria-describedby");
    data.samples.push(point(midnight + 9000, 56));
    await detail.getByText("56%", { exact: true }).waitFor();
    assert.equal(await readout.textContent(), actual);
    assert.equal(await slider.getAttribute("aria-valuenow"), "0");
    assert.equal(await slider.getAttribute("aria-describedby"), held);
    if (mobile) await page.touchscreen.tap(rect.x + rect.width / 2, y);
    else await page.mouse.move(rect.x + rect.width / 2, y);
    await readout.waitFor({ state: "hidden" });
    assert(await card.locator(".resource-peak").isVisible());
    await slider.press("Home");
    assert.equal(await readout.textContent(), actual);
    data.samples = [point(midnight + 195000, 9)];
    await detail.getByText("9%", { exact: true }).waitFor();
    await readout.waitFor({ state: "hidden" });
    await slider.press("End");
    assert.match(await readout.innerText(), /Received.*Sent/);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await button.click();
    assert.equal(await detail.locator(".resource-sample:visible").count(), 0);
    assert.equal(await button.getByRole("slider").count(), 0);
  } finally {
    await context.close();
  }
}

if (require.main === module)
  (async () => {
    const b = process.argv.includes("--webkit")
      ? await webkit.launch()
      : await chromium.launch({
          executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
        });
    try {
      for (const width of [320, 390, 760, 820, 1100, 1200, 1320, 1600])
        await check(b, width);
      for (const mobile of [false, true]) await inspectSamples(b, mobile);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { check };
