import assert from "node:assert/strict";
import test from "node:test";
import { hintPathCandidates, hintPathQuery } from "./web/src/lib/hint-path.ts";

const unix = { platform: "unix", separator: "/", cwd: "/work/project", home: "/home/me" };
const windows = { platform: "windows", separator: "\\", cwd: "C:\\work", home: "C:\\Users\\me" };
const entries = [
  { name: "src", kind: "directory" },
  { name: "script.sh", kind: "file" },
  { name: "other.txt", kind: "file" },
  { name: ".hidden", kind: "file" },
];

test("path command lists cwd and appends a directory separator", () => {
  const query = hintPathQuery("cd sr", 5, unix);
  assert.equal(query?.listPath, "/work/project");
  assert.equal(query?.namePrefix, "sr");
  const candidates = hintPathCandidates(query, entries);
  assert.equal(candidates[0].text, "cd src/");
  assert.equal(candidates[0].insert, "c/");
  assert.equal(candidates[0].kind, "目录");
});

test("path-looking words complete without a known path command", () => {
  const query = hintPathQuery("echo src/fi", 11, unix);
  assert.equal(query?.listPath, "/work/project/src");
  const candidate = hintPathCandidates(query, [{ name: "file.txt", kind: "file" }])[0];
  assert.equal(candidate.text, "echo src/file.txt");
  assert.equal(candidate.insert, "le.txt");
});

test("tilde paths keep the typed prefix and expand from home", () => {
  const query = hintPathQuery("cat ~/Doc", 9, unix);
  assert.equal(query?.listPath, "/home/me");
  assert.equal(hintPathCandidates(query, [{ name: "Documents", kind: "directory" }])[0].text, "cat ~/Documents/");
  const bare = hintPathQuery("cd ~", 4, unix);
  assert.equal(bare?.listPath, "/home/me");
  assert.equal(hintPathCandidates(bare, [{ name: "Documents", kind: "directory" }])[0].insert, "/Documents/");
});

test("relative and absolute directory listings stay relative to cwd", () => {
  const relative = hintPathQuery("cat ../fi", 9, unix);
  assert.equal(relative?.listPath, "/work/project/..");
  assert.equal(hintPathCandidates(relative, [{ name: "file.txt", kind: "file" }])[0].text, "cat ../file.txt");
  const absolute = hintPathQuery("ls /us", 6, unix);
  assert.equal(absolute?.listPath, "/");
  assert.equal(hintPathCandidates(absolute, [{ name: "usr", kind: "directory" }])[0].text, "ls /usr/");
});

test("empty words complete for commands that expect paths", () => {
  const line = "sudo -u root cd ";
  const query = hintPathQuery(line, line.length, unix);
  assert.equal(query?.listPath, "/work/project");
  assert.equal(hintPathCandidates(query, [{ name: "src", kind: "directory" }])[0].text, "sudo -u root cd src/");
  assert.equal(hintPathQuery("git show ", 9, unix)?.listPath, "/work/project");
});

test("unrelated commands, flags and quoted lines do not request paths", () => {
  assert.equal(hintPathQuery("echo hello", 10, unix), null);
  assert.equal(hintPathQuery("ls -l", 5, unix), null);
  assert.equal(hintPathQuery("cat \"src/fi\"", 12, unix), null);
});

test("Windows drive paths use the peer separator", () => {
  const query = hintPathQuery("dir C:\\Us", 9, windows);
  assert.equal(query?.listPath, "C:\\");
  const candidate = hintPathCandidates(query, [{ name: "Users", kind: "directory" }])[0];
  assert.equal(candidate.text, "dir C:\\Users\\");
  assert.equal(candidate.insert, "ers\\");
});

test("dot entries are hidden unless the prefix asks for them", () => {
  const query = hintPathQuery("ls ", 3, unix);
  assert.equal(hintPathCandidates(query, entries).some((candidate) => candidate.text.includes(".hidden")), false);
  const hidden = hintPathQuery("ls .h", 5, unix);
  assert.equal(hintPathCandidates(hidden, entries)[0].text, "ls .hidden");
});

