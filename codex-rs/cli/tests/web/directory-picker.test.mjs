import assert from "node:assert/strict";
import test from "node:test";
import { parentFolders } from "../../src/agents_web/directory-picker.js";

test("parent folder choices preserve raw POSIX names and stop at the host root", () => {
  const outer = "/report\\set";
  const inner = outer + "/列\n ";
  assert.deepEqual(parentFolders(inner, "/"), [
    { path: inner, name: "列\n " }, { path: outer, name: "report\\set" }, { path: "/", name: "/" },
  ]);
  assert.deepEqual(parentFolders("/", "/"), [{ path: "/", name: "/" }]);
  assert.deepEqual(parentFolders(null, "/"), []);
  assert.deepEqual(parentFolders("/work", undefined), []);
});

test("parent folder choices use the host drive or share boundary", () => {
  const drive = "D:\\";
  assert.deepEqual(parentFolders(drive + "Studies\\Plots", drive), [
    { path: drive + "Studies\\Plots", name: "Plots" },
    { path: drive + "Studies", name: "Studies" },
    { path: drive, name: drive },
  ]);
  const share = "\\\\server\\workspace\\";
  assert.deepEqual(parentFolders(share + "One/Two", share), [
    { path: share + "One/Two", name: "Two" }, { path: share + "One", name: "One" },
    { path: share, name: share },
  ]);
  assert.deepEqual(parentFolders("C:\\Elsewhere", drive), []);
});
