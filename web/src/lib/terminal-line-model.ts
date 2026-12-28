export type TerminalLineState = {
  text: string;
  cursor: number;
};

export type TerminalLineUpdate = {
  line: TerminalLineState;
  submitted: string[];
  resync: "history" | "completion" | null;
  suppressHints: boolean;
  entered: boolean;
};

const EMPTY_LINE: TerminalLineState = { text: "", cursor: 0 };

function normalizeLine(line: TerminalLineState): TerminalLineState {
  const text = line.text;
  return { text, cursor: Math.max(0, Math.min(line.cursor, text.length)) };
}

function insertText(line: TerminalLineState, value: string): TerminalLineState {
  return {
    text: line.text.slice(0, line.cursor) + value + line.text.slice(line.cursor),
    cursor: line.cursor + value.length,
  };
}

function deleteForward(line: TerminalLineState): TerminalLineState {
  if (line.cursor >= line.text.length) return line;
  let step = 1;
  if (line.cursor + 1 < line.text.length) {
    const high = line.text.charCodeAt(line.cursor);
    const low = line.text.charCodeAt(line.cursor + 1);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) step = 2;
  }
  return {
    text: line.text.slice(0, line.cursor) + line.text.slice(line.cursor + step),
    cursor: line.cursor,
  };
}

function deleteBackward(line: TerminalLineState): TerminalLineState {
  if (line.cursor <= 0) return line;
  let step = 1;
  if (line.cursor >= 2) {
    const low = line.text.charCodeAt(line.cursor - 1);
    const high = line.text.charCodeAt(line.cursor - 2);
    if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) step = 2;
  }
  return {
    text: line.text.slice(0, line.cursor - step) + line.text.slice(line.cursor),
    cursor: line.cursor - step,
  };
}

function deleteWord(line: TerminalLineState): TerminalLineState {
  let start = line.cursor;
  while (start > 0 && /\s/.test(line.text[start - 1])) start--;
  while (start > 0 && !/\s/.test(line.text[start - 1])) start--;
  return {
    text: line.text.slice(0, start) + line.text.slice(line.cursor),
    cursor: start,
  };
}

function deleteToEnd(line: TerminalLineState): TerminalLineState {
  return { text: line.text.slice(0, line.cursor), cursor: line.cursor };
}

function applyCsiSequence(line: TerminalLineState, params: string, final: string, onResync: (kind: "history" | "completion") => void): TerminalLineState {
  const first = params.split(";")[0];
  if (final === "A" || final === "B") {
    onResync("history");
    return line;
  }
  if (final === "C") return { text: line.text, cursor: Math.min(line.text.length, line.cursor + 1) };
  if (final === "D") return { text: line.text, cursor: Math.max(0, line.cursor - 1) };
  if (final === "H") return { text: line.text, cursor: 0 };
  if (final === "F") return { text: line.text, cursor: line.text.length };
  if (final === "Z") {
    onResync("completion");
    return line;
  }
  if (final !== "~") return line;
  if (first === "3") return deleteForward(line);
  if (first === "1" || first === "7") return { text: line.text, cursor: 0 };
  if (first === "4" || first === "8") return { text: line.text, cursor: line.text.length };
  return line;
}

function applySs3Sequence(line: TerminalLineState, final: string, onResync: (kind: "history" | "completion") => void): TerminalLineState {
  if (final === "A" || final === "B") {
    onResync("history");
    return line;
  }
  if (final === "C") return { text: line.text, cursor: Math.min(line.text.length, line.cursor + 1) };
  if (final === "D") return { text: line.text, cursor: Math.max(0, line.cursor - 1) };
  if (final === "H") return { text: line.text, cursor: 0 };
  if (final === "F") return { text: line.text, cursor: line.text.length };
  return line;
}

export function applyTerminalInput(input: TerminalLineState, data: string): TerminalLineUpdate {
  let line = normalizeLine(input);
  const submitted: string[] = [];
  let resync: TerminalLineUpdate["resync"] = null;
  let suppressHints = false;
  let entered = false;
  const markResync = (kind: "history" | "completion") => { resync = kind; };

  for (let index = 0; index < data.length;) {
    const csi = /^\x1b\[([0-9;]*)([A-Za-z~])/.exec(data.slice(index));
    if (csi) {
      line = applyCsiSequence(line, csi[1], csi[2], markResync);
      index += csi[0].length;
      continue;
    }
    const ss3 = /^\x1bO([A-Za-z])/.exec(data.slice(index));
    if (ss3) {
      line = applySs3Sequence(line, ss3[1], markResync);
      index += ss3[0].length;
      continue;
    }

    const char = data[index];
    if (char === "\x1b") {
      if (index + 1 >= data.length) suppressHints = true;
      index++;
      continue;
    }
    if (char === "\r" || char === "\n") {
      submitted.push(line.text);
      line = EMPTY_LINE;
      entered = true;
      index++;
      continue;
    }
    if (char === "\x7f" || char === "\b") {
      line = deleteBackward(line);
      index++;
      continue;
    }
    if (char === "\x03" || char === "\x15") {
      line = EMPTY_LINE;
      index++;
      continue;
    }
    if (char === "\x17") {
      line = deleteWord(line);
      index++;
      continue;
    }
    if (char === "\x0b") {
      line = deleteToEnd(line);
      index++;
      continue;
    }
    if (char === "\x01") {
      line = { text: line.text, cursor: 0 };
      index++;
      continue;
    }
    if (char === "\x05") {
      line = { text: line.text, cursor: line.text.length };
      index++;
      continue;
    }
    if (char === "\t") {
      markResync("completion");
      index++;
      continue;
    }
    if (char >= " ") {
      line = insertText(line, char);
    }
    index++;
  }

  return { line, submitted, resync, suppressHints, entered };
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index++;
  return index;
}

export function trustedResync(before: string, after: string, kind: "history" | "completion" = "completion"): boolean {
  if (!after) return false;
  if (!before || kind === "history") return true;
  return commonPrefixLength(before, after) > 0 || before.startsWith(after) || after.startsWith(before);
}

export function stripPrompt(rawLine: string): string | null {
  const winPrompt = /^(?:PS\s+)?[A-Za-z]:\\[^>\r\n]*>(?:\s+|$)/.exec(rawLine);
  if (winPrompt) {
    const text = rawLine.slice(winPrompt[0].length).trimStart();
    return text || null;
  }
  let marker = -1;
  for (let index = 0; index < rawLine.length; index++) {
    const char = rawLine[index];
    if (char !== "$" && char !== "#" && char !== ">" && char !== "❯" && char !== "%") continue;
    const next = rawLine[index + 1];
    if (next === undefined || /\s/.test(next)) {
      marker = index;
      break;
    }
  }
  if (marker < 0) return null;
  const text = rawLine.slice(marker + 1).trimStart();
  return text || null;
}

export function resyncTerminalLine(rawLine: string, before: TerminalLineState, options: {
  bufferType: "normal" | "alternate";
  isWrapped: boolean;
  kind?: "history" | "completion";
}): TerminalLineState | null {
  if (options.bufferType !== "normal" || options.isWrapped) return null;
  const text = stripPrompt(rawLine);
  if (!text || !trustedResync(before.text, text, options.kind)) return null;
  return { text, cursor: text.length };
}

export function candidateSuffix(candidate: string, line: TerminalLineState): string {
  if (line.cursor < line.text.length) return "";
  return candidate.slice(Math.max(0, Math.min(line.cursor, candidate.length)));
}
