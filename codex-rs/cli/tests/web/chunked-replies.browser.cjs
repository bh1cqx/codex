const assert = require("node:assert/strict");
const { gzipSync } = require("node:zlib");
const { chromium, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const limit = 64 * 1024;
function start(size) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(size);
  return header;
}
function chunk(peer, data) {
  peer.send(start(data.length));
  for (let i = 0; i < data.length; i += limit) peer.send(data.subarray(i, i + limit));
}

async function check(browser, secure) {
  const page = await browser.newPage();
  const site = secure ? origin.replace("http:", "https:") : origin;
  const peers = [];
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await fixture([], ({ id, method, peer }) => {
    if (method !== "test/channel") return false;
    peers.push(peer);
    peer.send(JSON.stringify({id, result: {}}));
    return true;
  }, site)(page);
  const connect = async () => {
    const index = peers.length;
    await page.evaluate(() => new Promise(resolve => {
      const socket = ccxBoot.takeSocket("fixture");
      window.testSocket = socket;
      window.replyEvents = [];
      window.testClosed = new Promise(done => socket.addEventListener("close", () => done(window.replyEvents), { once: true }));
      socket.addEventListener("message", e => {
        const m = JSON.parse(e.data);
        if (m.id === "open") return resolve();
        window.replyEvents.push(m.result?.text ? {
          id: m.id, complete: m.result.text === window.expected, at: m.result.text.length,
        } : m);
      });
      socket.addEventListener("open", () => socket.send('{"id":"open","method":"test/channel"}'), { once: true });
    }));
    assert.equal(peers.length, index + 1);
    return peers[index];
  };
  try {
    await page.goto(site);
    const peer = await connect();
    const text = "a🌊".repeat(2_600_000);
    await page.evaluate(() => {window.expected="a🌊".repeat(2_600_000);});
    const wire = Buffer.from(JSON.stringify({ id: "large", result: { text } }));
    if (secure) {
      const reply = JSON.stringify({ data: [{ name: "Sky".repeat(5000) }], nextCursor: null });
      peer.send(JSON.stringify({ id: "before", result: { decodedBytes: Buffer.byteLength(reply), webCatalogGzip: gzipSync(reply).toString("base64") } }));
    }
    chunk(peer, wire);
    peer.send('{"method":"turn/completed","params":{"id":"last"}}');
    await page.waitForFunction(n => window.replyEvents.length === n, secure ? 3 : 2);
    const received = await page.evaluate(() => window.replyEvents.map(m => m.id === "before" ? {id:"before", name:m.result.data[0].name.length} : m));
    assert.deepEqual(received, [
      ...(secure ? [{ id: "before", name: 15000 }] : []),
      { id: "large", complete: true, at: text.length },
      { method: "turn/completed", params: { id: "last" } },
    ]);
    await page.evaluate(() => window.testSocket.close());
    for (const frames of [
      [start(0)], [start(128 * 1024 * 1024 + 1)],
      [start(limit + 5), Buffer.from("x")],
      [start(limit + 1), Buffer.alloc(limit), Buffer.from([0xff])],
      [start(limit + 7), '{"id":"interrupted"}'],
    ]) {
      const channel = await connect();
      for (const frame of frames) channel.send(frame);
      assert.deepEqual(await page.evaluate(() => window.testClosed), []);
    }
    const partial = await connect();
    partial.send(start(limit + 1));partial.send(Buffer.alloc(limit, 65));
    partial.close();
    assert.deepEqual(await page.evaluate(() => window.testClosed), []);
    const fresh = await connect();
    fresh.send('{"id":"fresh","result":{}}');
    await page.waitForFunction(()=>window.replyEvents[0]?.id==="fresh");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

if (require.main === module) (async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const secure of [false, true]) await check(browser, secure); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
