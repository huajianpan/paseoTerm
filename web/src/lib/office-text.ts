import i18n from "@/lib/i18n";

const DIRECTORY_BYTES = 2 * 1024 * 1024;
const PART_BYTES = 4 * 1024 * 1024;
const SHEET_LIMIT = 8;
const COLUMN_LIMIT = 64;

type Entry = { method: number; compressed: number; expanded: number; offset: number; encrypted: boolean };

class OfficeTextError extends Error {}

function invalidOffice() {
  return new OfficeTextError(i18n.t("Office 文档损坏或使用了不支持的 ZIP/XML 格式"));
}

async function openZip(file: File) {
  const tailStart = Math.max(0, file.size - 65557);
  const tail = new DataView(await file.slice(tailStart).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 || end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength)) end--;
  if (end < 0 || tail.getUint16(end + 4, true) || tail.getUint16(end + 6, true)) throw invalidOffice();
  const count = tail.getUint16(end + 10, true);
  const length = tail.getUint32(end + 12, true);
  const offset = tail.getUint32(end + 16, true);
  if (count > 4096 || length > DIRECTORY_BYTES || offset + length > tailStart + end) throw invalidOffice();

  const central = new DataView(await file.slice(offset, offset + length).arrayBuffer());
  const entries = new Map<string, Entry>();
  const decoder = new TextDecoder();
  for (let index = 0, cursor = 0; index < count; index++) {
    if (cursor + 46 > length || central.getUint32(cursor, true) !== 0x02014b50) throw invalidOffice();
    const nameLength = central.getUint16(cursor + 28, true);
    const next = cursor + 46 + nameLength + central.getUint16(cursor + 30, true) + central.getUint16(cursor + 32, true);
    if (next > length) throw invalidOffice();
    const name = decoder.decode(new Uint8Array(central.buffer, cursor + 46, nameLength));
    entries.set(name, {
      method: central.getUint16(cursor + 10, true),
      compressed: central.getUint32(cursor + 20, true),
      expanded: central.getUint32(cursor + 24, true),
      offset: central.getUint32(cursor + 42, true),
      encrypted: !!(central.getUint16(cursor + 8, true) & 1),
    });
    cursor = next;
  }

  return {
    has: (name: string) => entries.has(name),
    async xml(name: string) {
      const entry = entries.get(name);
      if (!entry || entry.encrypted || ![0, 8].includes(entry.method) || entry.offset + 30 > offset) throw invalidOffice();
      if (entry.expanded > PART_BYTES || entry.compressed > PART_BYTES) {
        throw new OfficeTextError(i18n.t("Office 文档的单个 XML 部件超过 4 MiB，请拆分文档后再试"));
      }
      const header = new DataView(await file.slice(entry.offset, entry.offset + 30).arrayBuffer());
      if (header.getUint32(0, true) !== 0x04034b50) throw invalidOffice();
      const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
      if (start + entry.compressed > offset) throw invalidOffice();
      let stream = file.slice(start, start + entry.compressed).stream();
      if (entry.method === 8) {
        try { stream = stream.pipeThrough(new DecompressionStream("deflate-raw")); }
        catch { throw new OfficeTextError(i18n.t("当前浏览器不支持 Office ZIP 解压")); }
      }
      const reader = stream.getReader();
      const bytes = new Uint8Array(entry.expanded);
      let written = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (written + value.length > bytes.length) throw invalidOffice();
          bytes.set(value, written);
          written += value.length;
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (written !== bytes.length) throw invalidOffice();
      const xml = decoder.decode(bytes);
      if (/<!DOCTYPE\b/i.test(xml)) throw invalidOffice();
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      if (doc.getElementsByTagNameNS("*", "parsererror").length) throw invalidOffice();
      return doc;
    },
  };
}

function hasAncestor(node: Element, localName: string, stopAt?: Element) {
  let parent = node.parentElement;
  while (parent && parent !== stopAt) {
    if (parent.localName === localName) return true;
    parent = parent.parentElement;
  }
  return false;
}

function runs(node: Element) {
  return Array.from(node.getElementsByTagNameNS("*", "t"), (text) => (
    hasAncestor(text, "rPh", node) ? "" : text.textContent
  )).join("");
}

function columnOf(reference: string | null, fallback: number) {
  const letters = reference?.match(/^[A-Z]{1,3}(?=\d)/)?.[0];
  if (!letters) return fallback;
  let column = 0;
  for (const letter of letters) column = column * 26 + letter.charCodeAt(0) - 64;
  return column - 1;
}

export async function extractOfficeText(file: File, kind: "docx" | "xlsx", limit: number) {
  try { return await officeExcerpt(file, kind, limit); }
  catch (error) {
    if (error instanceof OfficeTextError) throw error;
    throw invalidOffice();
  }
}

async function officeExcerpt(file: File, kind: "docx" | "xlsx", limit: number) {
  const zip = await openZip(file);
  let content = "";
  let truncated = false;
  function append(line: string) {
    const next = content ? `\n${line}` : line;
    const available = limit - content.length;
    if (next.length > available) truncated = true;
    content += next.slice(0, available).replace(/[\uD800-\uDBFF]$/, "");
    return next.length <= available;
  }

  if (kind === "docx") {
    const doc = await zip.xml("word/document.xml");
    for (const paragraph of doc.getElementsByTagNameNS("*", "p")) {
      if (hasAncestor(paragraph, "txbxContent") || hasAncestor(paragraph, "p")) continue;
      const line = Array.from(paragraph.getElementsByTagName("*"), (node) => {
        if (hasAncestor(node, "Fallback", paragraph)) return "";
        if (node.localName === "t") return node.textContent;
        if (node.localName === "tab") return "\t";
        if (node.localName === "br" || node.localName === "cr") return "\n";
        return "";
      }).join("");
      if (!append(line)) break;
    }
  } else {
    const workbook = await zip.xml("xl/workbook.xml");
    const sheets = Array.from(workbook.getElementsByTagNameNS("*", "sheet"));
    if (sheets.length > SHEET_LIMIT) truncated = true;
    const relationships = await zip.xml("xl/_rels/workbook.xml.rels");
    const paths = new Map(Array.from(relationships.getElementsByTagNameNS("*", "Relationship"), (node) => [node.getAttribute("Id"), node]));
    const strings = zip.has("xl/sharedStrings.xml")
      ? Array.from((await zip.xml("xl/sharedStrings.xml")).getElementsByTagNameNS("*", "si"), runs) : [];

    for (const [index, sheet] of sheets.slice(0, SHEET_LIMIT).entries()) {
      const id = Array.from(sheet.attributes).find((attribute) => attribute.localName === "id")?.value;
      const relation = id ? paths.get(id) : undefined;
      const target = relation?.getAttribute("Target");
      if (!target || relation?.getAttribute("TargetMode") === "External") { truncated = true; continue; }
      const base = "https://office.invalid";
      const path = new URL(target, `${base}/xl/workbook.xml`);
      if (path.origin !== base || !path.pathname.startsWith("/xl/")) { truncated = true; continue; }
      const doc = await zip.xml(decodeURIComponent(path.pathname.slice(1)));
      if (!append(`[${sheet.getAttribute("name") || `Sheet ${index + 1}`}]`)) break;
      for (const row of doc.getElementsByTagNameNS("*", "row")) {
        const cells: string[] = [];
        for (const cell of row.getElementsByTagNameNS("*", "c")) {
          const column = columnOf(cell.getAttribute("r"), cells.length);
          if (column >= COLUMN_LIMIT) { truncated = true; continue; }
          const value = cell.getElementsByTagNameNS("*", "v")[0]?.textContent ?? "";
          const formula = cell.getElementsByTagNameNS("*", "f")[0]?.textContent;
          const type = cell.getAttribute("t");
          const text = type === "s" ? strings[Number(value)] ?? "" : type === "inlineStr" ? runs(cell)
            : type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value || (formula ? `=${formula}` : "");
          cells[column] = text.replace(/\t/g, "\\t").replace(/\r?\n/g, "\\n");
        }
        if (!append(cells.join("\t"))) break;
      }
      if (content.length >= limit) {
        if (index + 1 < sheets.length) truncated = true;
        break;
      }
    }
  }
  if (!content.trim()) throw new OfficeTextError(i18n.t("Office 文档没有可提取的文本"));
  return { content, truncated };
}
