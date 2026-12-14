import assert from "node:assert/strict";
import test from "node:test";
import { sessionForest, spawnedSessionParent } from "../../src/agents_web/session-tree.js";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const row = (n, parent) => ({ id: id(n), ...(parent && { parentThreadId: id(parent) }) });
const entries = rows => rows.map(thread => ({ thread }));
const shape = nodes => nodes.map(n => [n.id, shape(n.children)]);

test("out-of-order children and matches retain their direct ancestors", () => {
  const threads = [row(3, 2), row(4, 1), row(2, 1), row(1), row(5)];
  assert.deepEqual(shape(sessionForest(entries(threads), threads)), [[id(1), [[id(2), [[id(3), []]]], [id(4), []]]], [id(5), []]]);
  const [filtered] = sessionForest(entries([threads[0]]), threads);
  assert.equal(filtered.match, undefined);
  assert.deepEqual(shape([filtered]), [[id(1), [[id(2), [[id(3), []]]]]]]);
  const [missing] = sessionForest(entries([threads[0]]), [threads[0]]);
  assert.equal(missing.thread, undefined);
  assert.deepEqual(shape([missing]), [[id(2), [[id(3), []]]]]);
});

test("forks, side conversations and conflicting records do not become spawned agents", () => {
  const spawn = { ...row(2, 1), source: { subAgent: { thread_spawn: { parent_thread_id: id(1) } } } };
  assert.equal(spawnedSessionParent(spawn), id(1));
  assert.equal(spawnedSessionParent({ ...row(2, 1), threadSource: "subagent" }), id(1));
  for (const change of [{ forkedFromId: id(9) }, { attachedToThreadId: id(9) }, { archived: true },
    { ephemeral: true }, { source: "cli" }, { threadSource: "user" }, { parentThreadId: id(8) }])
    assert.equal(spawnedSessionParent({ ...spawn, ...change }), null);
  const cycle = [row(1, 2), row(2, 1), row(3, 1)];
  assert.deepEqual(shape(sessionForest(entries(cycle), cycle)), [[id(1), [[id(3), []]]], [id(2), []]]);
});
