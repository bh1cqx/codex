import assert from "node:assert/strict";
import test from "node:test";
import { folderFilterChoice, folderRange, hostFolderPath, matchingFolders, parentFolders } from "../../src/agents_web/directory-picker.js";

test("go to folder keeps raw POSIX names and resolves relative input on the session host", () => {
  assert.equal(hostFolderPath("../Other set/列\n ", "/root/work", "/"), "/root/work/../Other set/列\n ");
  assert.equal(hostFolderPath("D:\\notes", "/work", "/"), "/work/D:\\notes");
  assert.equal(hostFolderPath("a\\b", "/", "/"), "/a\\b");
  assert.equal(hostFolderPath("/Other/ ", "/one", "/"), "/Other/ ");
  assert.equal(hostFolderPath("/project", null), "/project");
  assert.equal(hostFolderPath("project", null), null);
  assert.equal(hostFolderPath("bad\0name", "/work", "/"), null);
  assert.equal(hostFolderPath("", "/work", "/"), null);
});

test("go to folder uses the host drive or share even when the browser runs elsewhere", () => {
  assert.equal(hostFolderPath("D:\\Data", "C:\\work", "C:\\"), "D:\\Data");
  assert.equal(hostFolderPath("..\\Other", "C:\\work", "C:\\"), "C:\\work\\..\\Other");
  assert.equal(hostFolderPath("/Other", "C:\\work", "C:\\"), "C:\\Other");
  assert.equal(hostFolderPath("\\Other", "\\\\server\\share\\Work", undefined), "\\\\server\\share\\Other");
  assert.equal(hostFolderPath("\\\\second\\set\\Data", "C:\\", "C:\\"), "\\\\second\\set\\Data");
  assert.equal(hostFolderPath("D:Other", "C:\\work", "C:\\"), null);
  assert.equal(hostFolderPath("D:/Other", null), "D:/Other");
});

test("narrowing a folder filter scans only previous matches in the same directory listing", () => {
  const reads = [];
  const names = ["Cafe\u0301", "Café notes", "Cafeteria", "Notes"];
  const data = {
    directories: names.map(name => ({
      get name() {
        reads.push(name);
        return name;
      },
    })),
  };
  assert.equal(matchingFolders(data, ""), data.directories);
  assert.deepEqual(reads, []);

  const matches = matchingFolders(data, "café");
  assert.deepEqual(matches, data.directories.slice(0, 2));
  const previous = { data, query: "café", matches };
  reads.length = 0;
  assert.equal(matchingFolders(data, "café", previous), matches);
  assert.deepEqual(matchingFolders(data, "café n", previous), [data.directories[1]]);
  assert.deepEqual(reads, names.slice(0, 2));
  assert.deepEqual(matchingFolders(data, "caf", previous), data.directories.slice(0, 3));
  assert.deepEqual(matchingFolders(data, "notes", previous), [data.directories[1], data.directories[3]]);
  assert.equal(matchingFolders(data, "", previous), data.directories);

  const refreshed = { directories: [{ name: "New café" }] };
  assert.deepEqual(matchingFolders(refreshed, "café", previous), refreshed.directories);
});

test("filter Enter preserves exact host names and leaves ambiguous matches selectable", () => {
  const choose = (names, text) => folderFilterChoice(names.map(name => ({name})), text);
  assert.equal(choose([], "missing"), null);
  assert.equal(choose(["folder"], ""), null);
  assert.deepEqual(choose(["field notes"], "notes"), {index:0,open:true});
  assert.deepEqual(choose(["REVIEW", "Review notes", "Review"], "Review"), {index:2,open:true});
  assert.deepEqual(choose(["1-review", "Review", "Review notes"], "review"), {index:1,open:true});
  assert.deepEqual(choose(["1-report", "REPORT", "Report"], "report"), {index:1,open:false});
  assert.deepEqual(choose(["Café notes", "Cafe\u0301", "Café"], "Cafe\u0301"), {index:1,open:true});
  assert.deepEqual(choose(["  notes", "notes ", "notes"], "notes "), {index:1,open:true});
  assert.deepEqual(choose(["alpha notes", "beta notes"], "notes"), {index:0,open:false});
});

test("folder ranges retain an expanded prefix and restore a moved folder from a later batch", () => {
  assert.deepEqual(folderRange(0), {first:0, visible:100, end:0});
  assert.deepEqual(folderRange(245), {first:0, visible:100, end:100});
  assert.deepEqual(folderRange(245, 145), {first:145, visible:100, end:245});
  assert.deepEqual(folderRange(280, 0, 200, 267), {first:0, visible:300, end:280});
  assert.deepEqual(folderRange(1600, 1450, 100, 318), {first:300, visible:100, end:400});
  assert.deepEqual(folderRange(92, 145, 100, -1), {first:0, visible:100, end:92});
});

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
