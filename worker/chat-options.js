const REPLY_OPTION_COUNT = 8;
const REPLY_OPTION_CONTENT_LIMIT = 1000;
const REPLY_OPTION_LABEL_LIMIT = 80;

export function normalizeChatOptions(value) {
  const lineList = typeof value === "string";
  const entries = lineList ? value.split(/\r\n?|\n/) : Array.isArray(value) ? value : [];
  const options = [];
  for (const entry of entries) {
    const plain = typeof entry === "string";
    const content = plain ? entry : entry?.content;
    if (typeof content !== "string" || !content.trim()) continue;
    const label = typeof entry?.label === "string" ? entry.label : "";
    const segments = plain || label === content ? content.split(/ \/(?= )/).map((segment) => segment.trim()) : [];
    const split = segments.length >= 3 && segments.every(Boolean);
    const choices = split ? segments : [lineList ? content.trim() : content];
    for (const choice of choices) {
      if (choice.length > REPLY_OPTION_CONTENT_LIMIT) continue;
      const display = split ? choice : label.trim() || choice.trim();
      options.push({ label: display.slice(0, REPLY_OPTION_LABEL_LIMIT), content: choice });
      if (options.length === REPLY_OPTION_COUNT) return options;
    }
  }
  return options;
}
