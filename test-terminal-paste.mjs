import assert from "node:assert/strict";
import test from "node:test";
import { absoluteRemotePath, bracketedPasteFrame, isImagePath } from "./web/src/lib/terminal-paste.ts";

test("image paste frame is exact bracketed paste bytes, bare path", () => {
  const frame = bracketedPasteFrame("/root/.paseo_term/upload_files/paste-20261229-094823.png");
  assert.equal(frame, "\x1b[200~/root/.paseo_term/upload_files/paste-20261229-094823.png\x1b[201~");
  assert.ok(!frame.includes("'") && !frame.endsWith(" ") && !frame.includes("\n"));
});

test("tilde and relative paths normalize to absolute (Claude rejects ~/relative)", () => {
  assert.equal(absoluteRemotePath("~/.paseo_term/upload_files/a.png", "/root", "/"), "/root/.paseo_term/upload_files/a.png");
  assert.equal(absoluteRemotePath(".paseo_term/upload_files/a.png", "/home/u", "/"), "/home/u/.paseo_term/upload_files/a.png");
  assert.equal(absoluteRemotePath("/root/a b.png", "/root", "/"), "/root/a b.png");
  assert.equal(absoluteRemotePath("C:\\Users\\a\\x.png", "C:\\Users\\a", "\\"), "C:\\Users\\a\\x.png");
});

test("image extension gate", () => {
  assert.ok(isImagePath("/x/a.PNG") && isImagePath("/x/a.jpeg") && !isImagePath("/x/a.txt"));
});
