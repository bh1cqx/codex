import assert from "node:assert/strict";
import test from "node:test";
import { agentBellLabels, agentBranchSummary, agentOutcomeText, agentRowIssue, confirmedAgentOutcome, sessionForest as buildForest, spawnedSessionParent } from "../../src/agents_web/session-tree.js";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const row = (n, parent) => ({ id: id(n), ...(parent && { parentThreadId: id(parent) }) });
const entries = rows => rows.map(thread => ({ thread }));
const shape = nodes => nodes.map(n => [n.id, shape(n.children)]);

function sessionForest(matches, threads, includeHidden = false, ringingOwners, waitingAgents) {
  const known = new Map(threads.map(thread => [thread.id, thread]));
  const agentStates = new Map();
  for (const thread of known.values()) {
    const parent = spawnedSessionParent(thread);
    if (parent) agentStates.set(thread.id, { parent });
  }
  return buildForest(matches, id => known.get(id), { agentStates, ringingOwners, waitingAgents }, includeHidden);
}

test("filtered matches look up only their ancestry while counting direct hidden agents", () => {
  const threads = [row(3, 2), row(2, 1), row(1), row(4, 2), row(5, 1), row(6)];
  const known = new Map(threads.map(thread => [thread.id, thread]));
  const agentStates = new Map(threads.filter(thread => thread.parentThreadId)
    .map(thread => [thread.id, { parent: thread.parentThreadId }]));
  const visited = [];
  const [parent] = buildForest(entries([threads[0]]), id => {
    visited.push(id);
    return known.get(id);
  }, { agentStates }, true);
  assert.deepEqual(visited, [id(3), id(2), id(1)]);
  assert.deepEqual(parent.hiddenChildIds, [id(5)]);
  assert.deepEqual(parent.children[0].hiddenChildIds, [id(4)]);
});

test("duplicate terminal actions use directory labels and distinguish sessions in the same directory", () => {
  const name = "Open ringing terminal for /root/review in Release review";
  const action = (number, cwd, label = name) => ({ id: id(number), cwd, label });
  const folder = path => path.split("/").at(-1);
  assert.deepEqual(agentBellLabels([action(1,"/work/A"),action(2,"/work/B")],folder),[name+" · A",name+" · B"]);
  assert.deepEqual(agentBellLabels([action(1,"/work/A"),action(2,"/work/A"),action(3,"")],folder),[
    name+" · A · Session 00000001",name+" · A · Session 00000002",name+" · Session 00000003",
  ]);
  const literal = action(3,"/work/C",name+" · A");
  assert.deepEqual(agentBellLabels([action(1,"/work/A"),action(2,"/work/B"),literal],folder),[
    name+" · A · Session 00000001",name+" · B",literal.label,
  ]);
  assert.deepEqual(agentBellLabels([action(1,"/work/A")],() => assert.fail("unique label needs no directory")), [name]);
});

test("terminal labels handle matching spoken text and session ID suffixes", () => {
  const a = { id: "11111111-0000-4000-8000-0000deadbeef", label: "Open ringing terminal for Café in Review", cwd:"/work" };
  const b = { id: "22222222-0000-4000-8000-0000deadbeef", label: "Open ringing terminal for Cafe\u0301  in Review", cwd:"/work" };
  assert.deepEqual(agentBellLabels([a,b],() => "work"), ["Session "+a.id+" · "+a.label,"Session "+b.id+" · "+b.label]);
});

test("child rows show confirmed problems that their existing status and failure text do not cover", () => {
  assert.equal(agentRowIssue("Interrupted", "saved", false), "Interrupted");
  assert.equal(agentRowIssue("Stopped", "idle", false), "Stopped");
  assert.equal(agentRowIssue("Unavailable", "saved", false), "Unavailable");
  assert.equal(agentRowIssue("Failed", "idle", false), "Failed");
  assert.equal(agentRowIssue("Failed", "idle", true), "");
  assert.equal(agentRowIssue("Failed", "error", false), "");
  assert.equal(agentRowIssue("Waiting for approval", "working", false), "Awaiting approval");
  assert.equal(agentRowIssue("Waiting for approval", "approval", false), "");
  assert.equal(agentRowIssue("Needs input", "idle", false), "Needs input");
  assert.equal(agentRowIssue("Needs input", "input", false), "");
  for (const state of [null, "Running", "Completed", "Idle", "Saved", "Unknown"])
    assert.equal(agentRowIssue(state, "saved", false), "");
});

test("branch summaries count direct outcomes and pending requests", () => {
  assert.deepEqual(agentBranchSummary(["Completed", "Failed", "Interrupted"]), {
    progress: "1 of 3 agents completed", issues: "1 failed · 1 interrupted", failed: true,
  });
  assert.deepEqual(agentBranchSummary(["Needs input", "Needs input", "Waiting for approval", "Stopped", "Unavailable"]), {
    progress: "0 of 5 agents completed", issues: "2 need input · 1 awaiting approval · 1 stopped · 1 unavailable", failed: false,
  });
  assert.equal(agentBranchSummary(["Needs input"]).issues, "1 needs input");
  assert.equal(agentBranchSummary(["Waiting for approval", "Waiting for approval"]).issues, "2 awaiting approval");
});

test("unreported outcomes keep the ordinary count; healthy branches have no problem text", () => {
  assert.deepEqual([null, "Unknown", "Idle", "Saved", "Completed", "Interrupted"].map(confirmedAgentOutcome),
    ["", "", "", "", "Completed", "Interrupted"]);
  assert.deepEqual(agentBranchSummary([null, "Unknown", "Idle", "Saved"]), {
    progress: "4 agents", issues: "", failed: false,
  });
  assert.deepEqual(agentBranchSummary(["Completed"]), {progress:"1 of 1 agent completed",issues:"",failed:false});
  assert.equal(agentBranchSummary(["Starting", "Running"]).issues, "");
  assert.equal(agentOutcomeText(new Map([["Unknown",2],["Failed",1]])), "1 failed · 2 unknown");
});

test("filtered branches keep whole-family progress and count issues in their results", () => {
  assert.deepEqual(agentBranchSummary(["Interrupted"], ["Completed", "Failed", "Completed", "Completed"]), {
    progress: "3 of 5 agents completed", issues: "1 interrupted", failed: false,
  });
  assert.deepEqual(agentBranchSummary(["Saved"], ["Unknown"]), {progress: "2 agents", issues: "", failed: false});
  assert.deepEqual(agentBranchSummary([undefined], ["Failed"]), {progress: "0 of 2 agents completed", issues: "", failed: false});
});

test("hidden siblings count once for their direct parent without adding rows or cyclic edges", () => {
  const threads = [row(1, 2), row(2, 1), row(3, 1), row(4, 1), row(5, 3), row(6, 3), row(6, 3),
    { ...row(7, 1), forkedFromId: id(8) }];
  const roots = sessionForest(entries([threads[4]]), threads, true);
  assert.deepEqual(shape(roots), [[id(1), [[id(3), [[id(5), []]]]]], [id(2), []]]);
  assert.deepEqual(roots[0].hiddenChildIds, [id(4)]);
  assert.deepEqual(roots[0].children[0].hiddenChildIds, [id(6)]);
  assert.equal(roots[1].hiddenChildIds, undefined);
  assert.equal(sessionForest(entries([threads[4]]), threads)[0].hiddenChildIds, undefined);
});

test("a terminal bell marks each reachable ancestor and counts its owning agent once", () => {
  const threads = [row(1), row(2, 1), row(3, 2), row(4, 1), row(5)];
  const owners = new Set([id(1), id(2), id(3), id(4), id(5)]);
  const [root, unrelated] = sessionForest(entries(threads), threads, false, owners);
  assert.equal(root.agentsWithBells, 3);
  assert.equal(root.children[0].agentsWithBells, 1);
  assert.equal(unrelated.agentsWithBells, 0);
  const [filtered] = sessionForest(entries([threads[2]]), threads, true, owners);
  assert.equal(filtered.agentsWithBells, 1);
  assert.equal(filtered.children[0].agentsWithBells, 1);
  const cycle = [row(1, 2), row(2, 1), row(3, 1)];
  assert.deepEqual(sessionForest(entries(cycle), cycle, false, owners).map(node => node.agentsWithBells), [1, 0]);
});

test("a branch picks its oldest reachable descendant bell independently of other families and row order", () => {
  const threads = [row(1), row(2, 1), row(3, 2), row(4, 1), row(5), row(6, 5)];
  const bells = new Map([[1,1],[2,5],[3,4],[4,2],[6,3]].map(([thread, bellId]) =>
    [id(thread), {threadId:id(thread),bellId}]));
  const [root, other] = sessionForest(entries(threads), threads, false, bells);
  assert.equal(root.nextAgentBell, bells.get(id(4)));
  assert.equal(root.children[0].nextAgentBell, bells.get(id(3)));
  assert.equal(other.nextAgentBell, bells.get(id(6)));
  const [filtered] = sessionForest(entries([threads[2]]), threads, true, bells);
  assert.equal(filtered.nextAgentBell, bells.get(id(3)));
});

test("a parent-only match retains its direct agent identities for browsing", () => {
  const threads = [row(1), row(2, 1), row(3, 2), row(4, 1), row(5), { ...row(6, 1), archived: true }];
  const roots = sessionForest(entries([threads[0]]), threads, true);
  assert.deepEqual(shape(roots), [[id(1), []]]);
  assert.deepEqual(roots[0].hiddenChildIds, [id(2), id(4)]);
});

test("waiting agents are counted along their visible ancestry without changing the family shape", () => {
  const rows = [row(1), row(2, 1), row(3, 2), row(4, 3), row(5, 1), row(6)];
  const waiting = new Map([[id(4), "Waiting for approval"], [id(5), "Needs input"]]);
  const [parent, separate] = sessionForest(entries(rows), rows, false, null, waiting);
  assert.deepEqual(parent.waiting, {
    first: id(4), inputs: 1, approvals: 1, nestedInputs: 0, nestedApprovals: 1,
  });
  assert.equal(parent.children.length, 2);
  assert.equal(parent.children[0].waiting.approvals, 1);
  assert.equal(separate.waiting, undefined);
  const [filtered] = sessionForest(entries([rows[3]]), rows, true, null, waiting);
  assert.deepEqual(filtered.waiting, {
    first: id(4), inputs: 0, approvals: 1, nestedInputs: 0, nestedApprovals: 1,
  });
});

test("out-of-order children and matches retain their direct ancestors", () => {
  const threads = [row(3, 2), row(4, 1), row(2, 1), row(1), row(5)];
  const matches = entries(threads);
  const roots = sessionForest(matches, threads);
  assert.deepEqual(shape(roots), [[id(1), [[id(2), [[id(3), []]]], [id(4), []]]], [id(5), []]]);
  assert.equal(roots[0].representative, matches[0]);
  assert.equal(roots[0].match, matches[3]);
  assert.equal(roots[0].children[0].match, matches[2]);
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
