const MIME_EXTENSIONS = {
  "text/plain": "txt log ini cfg conf env properties diff patch",
  "text/markdown": "md markdown mdown mkd mdx",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "application/json": "json jsonl ndjson jsonc",
  "text/javascript": "js mjs cjs jsx",
  "text/typescript": "ts mts cts tsx",
  "text/x-python": "py pyi",
  "text/x-shellscript": "sh bash zsh fish",
  "text/css": "css scss sass less",
  "text/html": "html htm vue svelte",
  "application/xml": "xml xsl xslt",
  "application/yaml": "yaml yml",
  "application/toml": "toml",
  "application/sql": "sql",
  "text/x-java-source": "java",
  "text/x-c": "c h",
  "text/x-c++": "cc cpp cxx hh hpp hxx",
  "text/x-go": "go",
  "text/x-rust": "rs",
  "text/x-php": "php",
  "text/x-ruby": "rb",
  "application/rtf": "rtf",
  "image/png": "png",
  "image/apng": "apng",
  "image/jpeg": "jpg jpeg jfif",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "image/tiff": "tif tiff",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-word.document.macroenabled.12": "docm",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsm",
};
const MIME_BY_EXTENSION = new Map(Object.entries(MIME_EXTENSIONS).flatMap(([mime, extensions]) =>
  extensions.split(" ").map((extension) => [extension, mime])));
const TEXT_APPLICATIONS = new Set([
  "application/javascript", "application/x-javascript", "application/ecmascript", "application/typescript",
  "application/x-sh", "application/x-shellscript", "application/x-httpd-php",
  "application/yaml", "application/x-yaml", "application/toml", "application/sql", "application/rtf",
  "application/x-ndjson", "application/jsonl",
]);

export function inferFileMime(name) {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : MIME_BY_EXTENSION.get(name.slice(dot + 1).toLowerCase()) || "";
}

export function normalizeFileMime(value) {
  const mime = typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";
  return mime.length <= 100 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) ? mime : "";
}

function previewKind(mime) {
  if (mime === "image/svg+xml") return "svg";
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("text/") || TEXT_APPLICATIONS.has(mime) || /[/+](?:json|xml)$/.test(mime)) return "text";
  return "binary";
}

export function classifyFile(name, mime, hasText = false) {
  const inferred = inferFileMime(name);
  const reported = normalizeFileMime(mime);
  const inferredKind = previewKind(inferred);
  const reportedKind = previewKind(reported);
  if (inferredKind !== "binary") {
    return { kind: inferredKind, mime: reportedKind === inferredKind && reported !== "text/plain" ? reported : inferred };
  }
  if (reportedKind !== "binary") return { kind: reportedKind, mime: reported };
  if (hasText) return { kind: "text", mime: "text/plain" };
  const specificMime = reported !== "application/octet-stream" ? reported : "";
  return { kind: "binary", mime: specificMime || inferred || "application/octet-stream" };
}
