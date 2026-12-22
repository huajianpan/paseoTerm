import { readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const root = new URL("../", import.meta.url);
const demo = process.env.HINT_DEMO_DIR || join(homedir(), "workspace", "hint-demo");
const packsDir = join(demo, "packs");

function slimFlag(flag) {
  const out = {};
  if (flag.long) out.l = flag.long;
  if (flag.short) out.s = flag.short;
  if (flag.value) out.v = 1;
  if (flag.optional) out.o = 1;
  if (flag.repeatable) out.r = 1;
  if (flag.desc) out.d = flag.desc;
  if (Array.isArray(flag.values) && flag.values.length) {
    out.vs = flag.values.map((value) => value.desc ? { text: value.text, desc: value.desc } : { text: value.text });
  }
  return out;
}

function slimNode(node) {
  const out = { t: node.token };
  if (node.desc) out.d = node.desc;
  if (Array.isArray(node.aliases) && node.aliases.length) out.a = node.aliases;
  if (node.hidden) out.h = 1;
  if (Array.isArray(node.flags) && node.flags.length) out.f = node.flags.map(slimFlag);
  if (Array.isArray(node.persistent) && node.persistent.length) out.p = node.persistent.map(slimFlag);
  if (Array.isArray(node.children) && node.children.length) out.c = node.children.map(slimNode);
  return out;
}

const index = JSON.parse(await readFile(join(packsDir, "index.json"), "utf8"));
const files = index.map((entry) => entry.file);
for (const file of await readdir(packsDir)) {
  if (file.endsWith(".json") && file !== "index.json" && !files.includes(file)) files.push(file);
}

const seen = new Set();
const commands = [];
for (const file of files) {
  const pack = JSON.parse(await readFile(join(packsDir, file), "utf8"));
  if (!Array.isArray(pack)) throw new Error(`${file}: pack root must be an array`);
  for (const node of pack) {
    if (!node || typeof node.token !== "string" || !node.token || node.token === "claude" || seen.has(node.token)) continue;
    seen.add(node.token);
    commands.push(slimNode(node));
  }
}

const claude = JSON.parse(await readFile(join(demo, "claude-code.json"), "utf8"));
for (const node of claude.commands || []) {
  if (!node || typeof node.t !== "string" || !node.t || seen.has(node.t)) continue;
  seen.add(node.t);
  commands.push(node);
}

const text = JSON.stringify({ version: 1, commands });
await writeFile(new URL("web/public/hint-catalog.json", root), text);
console.log(`hint catalog: ${commands.length} roots, ${Buffer.byteLength(text)} bytes`);
