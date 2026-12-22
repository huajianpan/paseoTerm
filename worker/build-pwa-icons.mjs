import { readFile, writeFile } from "node:fs/promises";

const assetDir = new URL("./assets/", import.meta.url);
const workerDir = new URL("./", import.meta.url);
const brandSvg = (await readFile(new URL("paseo-mesh.svg", assetDir), "utf8"))
  .trim()
  .replace('width="512" height="512"', 'width="32" height="32"')
  .replace("<svg ", '<svg class="logo" aria-hidden="true" ');
const icons = {
  "/icons/paseo-mesh-192.png": "paseo-mesh-192.png",
  "/icons/paseo-mesh-512.png": "paseo-mesh-512.png",
  "/icons/paseo-mesh-maskable-512.png": "paseo-mesh-maskable-512.png",
};
const encodedIcons = {};

for (const [route, filename] of Object.entries(icons)) {
  encodedIcons[route] = (await readFile(new URL(filename, assetDir))).toString("base64");
}

const output = [
  `export const BRAND_ICON_SVG = ${JSON.stringify(brandSvg)};`,
  `export const PWA_ICON_BASE64 = Object.freeze(${JSON.stringify(encodedIcons)});`,
  "",
].join("\n");

await writeFile(new URL("pwa-icons.js", workerDir), output);
