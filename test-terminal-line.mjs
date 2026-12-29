import assert from "node:assert/strict";
import test from "node:test";
import { applyTerminalInput, isTerminalResponseGarbage } from "./web/src/lib/terminal-line-model.ts";

const empty = { text: "", cursor: 0 };
const apply = (data, line = empty) => applyTerminalInput(line, data);

test("DA and SGR mouse responses do not enter the input line", () => {
  const update = apply("\x1b[?1;2c\x1b[<35;46;17M\x1b[<35;47;17M\x1b[<0;10;5m");
  assert.equal(update.line.text, "");
  assert.deepEqual(update.submitted, []);
});

test("responses mixed with typing only keep the typed text", () => {
  const update = apply("cl\x1b[?62;22caude\x1b[<35;1;2M\r");
  assert.deepEqual(update.submitted, ["claude"]);
  assert.equal(update.line.text, "");
});

test("OSC/DCS string responses are swallowed whole", () => {
  assert.equal(apply("\x1b]11;rgb:0000/0000/0000\x07ls").line.text, "ls");
  assert.equal(apply("\x1b]11;rgb:0000/0000/0000\x1b\\ls").line.text, "ls");
  assert.equal(apply("\x1bP1$r0m\x1b\\ls").line.text, "ls");
});

test("X10 mouse report trailing bytes are swallowed", () => {
  assert.equal(apply("\x1b[M !!ls").line.text, "ls");
});

test("plain CSI keys still work: arrows, home/end, delete", () => {
  assert.equal(apply("abc\x1b[D\x1b[D").line.cursor, 1);
  assert.equal(apply("abc\x1b[H").line.cursor, 0);
  assert.equal(apply("abc\x1b[H\x1b[3~").line.text, "bc");
  assert.equal(apply("abc\x1b[A").resync, "history");
  assert.equal(apply("abc\x1bOA").resync, "history");
});

test("kitty/modifyOtherKeys/focus sequences are ignored, not typed", () => {
  assert.equal(apply("\x1b[27;5;99~\x1b[99;5u\x1b[I\x1b[Ols").line.text, "ls");
});

test("charset and Alt+char escapes do not insert", () => {
  assert.equal(apply("\x1b(B\x1b=ls\x1bb").line.text, "ls");
});

test("truncated sequence at chunk end is dropped with hints suppressed", () => {
  const update = apply("ls\x1b[?1;");
  assert.equal(update.line.text, "ls");
  assert.equal(update.suppressHints, true);
});

test("response garbage is rejected as history, real commands pass", () => {
  for (const bad of [
    "[?1;2c[<35;46;17M[<35;47;17M",
    "[",
    "[[",
    "[35;46;17M",
    "]11;rgb:0000/0000/0000",
    "echo [0;31m[1;32m",
  ]) assert.equal(isTerminalResponseGarbage(bad), true, bad);
  for (const good of [
    "claude",
    "[ -f ~/.bashrc ] && echo ok",
    "[[ -d /tmp ]] && ls",
    "awk '{print $1}' file",
    "grep -rn 'a[0-9]' .",
    "ls -la /root/xx",
  ]) assert.equal(isTerminalResponseGarbage(good), false, good);
});

import { stripTerminalResponses } from "./web/src/lib/terminal-line-model.ts";

test("replay window strips CPR/DA/DSR/kitty/OSC/mouse/focus responses, keeps typing", () => {
  const garble = "\x1b[6;36R\x1b[7;36R\x1b[?62;22c\x1b[0n\x1b[?0u\x1b]11;rgb:0000/0000/0000\x07\x1b[<51;82;24M\x1b[<35;46;17M\x1b[I\x1b[O";
  assert.equal(stripTerminalResponses(garble, { replay: true, mouseTracking: true, focusReporting: true }), "");
  assert.equal(stripTerminalResponses(`ls${garble}\r`, { replay: true }), "ls\r");
  assert.equal(stripTerminalResponses("\x1b[?2026;2$y\x1b[>4;2m\x1bP1$r0m\x1b\\x", { replay: true }), "x");
});

test("live window keeps query answers and real keys", () => {
  const live = { mouseTracking: true, focusReporting: true };
  assert.equal(stripTerminalResponses("\x1b[6;36R", live), "\x1b[6;36R");
  assert.equal(stripTerminalResponses("\x1b[?62;22c", live), "\x1b[?62;22c");
  assert.equal(stripTerminalResponses("\x1b[1;5R\x1b[99;5u\x1b[A\x1b[1;5A\x1b[3~\x1bOA\x1bb", { replay: true }), "\x1b[1;5R\x1b[99;5u\x1b[A\x1b[1;5A\x1b[3~\x1bOA\x1bb");
  assert.equal(stripTerminalResponses("\x1b[200~/tmp/a.png\x1b[201~", { replay: true }), "\x1b[200~/tmp/a.png\x1b[201~");
});

test("mouse: hover motion dropped in normal buffer, click/drag/wheel kept, alternate keeps all", () => {
  const normal = { mouseTracking: true, alternate: false };
  assert.equal(stripTerminalResponses("\x1b[<35;46;17M\x1b[<51;82;24M", normal), "");
  assert.equal(
    stripTerminalResponses("\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<32;11;5M\x1b[<64;10;5M\x1b[<65;10;5M", normal),
    "\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<32;11;5M\x1b[<64;10;5M\x1b[<65;10;5M",
  );
  assert.equal(stripTerminalResponses("\x1b[<35;46;17M", { mouseTracking: true, alternate: true }), "\x1b[<35;46;17M");
  assert.equal(stripTerminalResponses("\x1b[<0;10;5M", { mouseTracking: false }), "");
  assert.equal(stripTerminalResponses("\x1b[MC!!", normal), "");
  assert.equal(stripTerminalResponses("\x1b[M !!", normal), "\x1b[M !!");
  assert.equal(stripTerminalResponses("\x1b[I\x1b[O", { focusReporting: false }), "");
  assert.equal(stripTerminalResponses("\x1b[I", { focusReporting: true }), "\x1b[I");
});
