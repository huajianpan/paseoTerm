import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const skill = await readFile(new URL("skills/mesh-platform/SKILL.md", root), "utf8");
const moduleSource = "export default " + JSON.stringify(skill) + ";\n";
await writeFile(new URL("worker/platform-skill.js", root), moduleSource);
