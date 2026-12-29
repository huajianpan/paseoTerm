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
    const char = data[index];
    if (char === "\x1b") {
      // xterm onData 不只回传按键：程序查询/鼠标跟踪时终端自身的响应
      // （DA ESC[?1;2c、SGR 鼠标 ESC[<35;46;17M、OSC 颜色应答等）也走这里。
      // 必须整段吞掉转义序列，只认无私有标记的普通 CSI/SS3 按键；
      // 否则 ESC 被跳过后剩余字符会被当成用户输入拼进输入行并学进历史。
      const next = data[index + 1];
      if (next === undefined) {
        suppressHints = true;
        index++;
        continue;
      }
      if (next === "[") {
        const csi = /^\x1b\[([\x30-\x3f]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(data.slice(index));
        if (!csi) {
          // 序列被截断在本块末尾：整段丢弃，避免残片进输入行。
          suppressHints = true;
          break;
        }
        index += csi[0].length;
        if (!csi[2] && /^[0-9;]*$/.test(csi[1])) {
          // X10 鼠标报告 ESC[M 后还跟 3 个字节（按钮/x/y），一并吞掉。
          if (csi[3] === "M" && csi[1] === "") index = Math.min(data.length, index + 3);
          else line = applyCsiSequence(line, csi[1], csi[3], markResync);
        }
        continue;
      }
      if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
        // OSC/DCS/SOS/PM/APC 字符串序列：到 BEL（仅 OSC）或 ST（ESC \）为止整段吞掉。
        let end = -1;
        for (let scan = index + 2; scan < data.length; scan++) {
          if (next === "]" && data[scan] === "\x07") { end = scan + 1; break; }
          if (data[scan] === "\x1b" && data[scan + 1] === "\\") { end = scan + 2; break; }
        }
        if (end < 0) {
          suppressHints = true;
          break;
        }
        index = end;
        continue;
      }
      if (next === "O") {
        const ss3 = /^\x1bO([\x40-\x7e])/.exec(data.slice(index));
        if (!ss3) {
          suppressHints = true;
          break;
        }
        line = applySs3Sequence(line, ss3[1], markResync);
        index += ss3[0].length;
        continue;
      }
      // 其余 ESC 序列（字符集切换 ESC(B、DECKPAM ESC=、Alt+字符等）：
      // 中间字节 0x20-0x2f + 终结字节 0x30-0x7e，整段吞掉不进输入行。
      const esc = /^\x1b[\x20-\x2f]*[\x30-\x7e]/.exec(data.slice(index));
      if (esc) {
        index += esc[0].length;
        continue;
      }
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

// 终端响应序列残片（ESC 被剥掉后剩下的 [?1;2c、[<35;46;17M 等）不是命令：
// 不进历史、不作候选。已存进 localStorage 的污染条目靠它在加载时清掉。
export function isTerminalResponseGarbage(text: string): boolean {
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^\[+$/.test(trimmed)) return true;
  // 私有标记 CSI 残片：[?1;2c（DA）、[<35;46;17M（SGR 鼠标）、[>4;2m 等
  if (/\[[?<>=][0-9]+(?:;[0-9]+)*[A-Za-z~]/.test(trimmed)) return true;
  // 行首就是 CSI 残片：[35;46;17M、[200~ 等（正常命令以 [ 开头时后面是空格或 [）
  if (/^\[[0-9]+(?:;[0-9]+)*[A-Za-z~]/.test(trimmed)) return true;
  // 一行里出现两段以上 CSI 残片，基本只可能是响应序列串
  if ((trimmed.match(/\[[0-9]+(?:;[0-9]+)+[A-Za-z~]/g)?.length ?? 0) >= 2) return true;
  // OSC 应答残片：]11;rgb:0000/0000/0000
  if (/^\][0-9]+;/.test(trimmed)) return true;
  return false;
}

export function candidateSuffix(candidate: string, line: TerminalLineState): string {
  if (line.cursor < line.text.length) return "";
  return candidate.slice(Math.max(0, Math.min(line.cursor, candidate.length)));
}

// xterm onData 里混着终端自身的响应序列（对程序查询的应答、鼠标/焦点报告），
// 不是用户按键。切页签时新 xterm 实例回放历史输出，历史里的查询
// （ESC[6n CPR、DA、OSC 颜色、kitty flags 等）会被重新应答一遍；
// 若原样发回 PTY，前台已是 shell/新 Agent，这些应答就变成输入乱码
// （[6;36R…、^[[<51;82;24M…）。回放窗口内（replay=true）整类剥掉；
// 实时窗口只剥确定泄漏的：鼠标跟踪未开却出现的鼠标报告、焦点报告未开
// 却出现的焦点报告、以及普通缓冲区（shell/inline Agent）里的无按钮
// hover 移动报告——Agent 退出未关鼠标模式时 hover 移动会灌进 shell，
// 而点击/拖拽/滚轮是真实操作保留。alternate 缓冲区（vim/htop 等全屏
// TUI）鼠标报告全保留。实时 CPR/DA 等应答保留，正在运行的程序可能
// 真在等它。用户按键（方向键、F3 的 ESC[1;5R、kitty 按键 ESC[99;5u、
// bracketed paste 帧）不剥。
export type TerminalResponseFilterOptions = {
  replay?: boolean;
  mouseTracking?: boolean;
  alternate?: boolean;
  focusReporting?: boolean;
};

export function stripTerminalResponses(data: string, options: TerminalResponseFilterOptions = {}): string {
  if (!data.includes("\x1b")) return data;
  let out = "";
  for (let index = 0; index < data.length;) {
    if (data[index] !== "\x1b") {
      out += data[index];
      index++;
      continue;
    }
    const rest = data.slice(index);
    const csi = /^\x1b\[([\x30-\x3f]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(rest);
    if (csi) {
      const [whole, params, intermediates, final] = csi;
      index += whole.length;
      // X10 鼠标报告 ESC[M 后跟 3 字节（按钮+32/x/y）。
      if (final === "M" && params === "" && !intermediates) {
        const tail = data.slice(index, index + 3);
        index += tail.length;
        const button = tail.length ? tail.charCodeAt(0) - 32 : 0;
        if (keepMouseReport(button, options)) out += whole + tail;
        continue;
      }
      if (isResponseCsi(params, intermediates, final, options)) continue;
      out += whole;
      continue;
    }
    const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(rest);
    if (osc) {
      // OSC 应答（颜色/标题查询回复）只可能由终端生成；回放期剥掉。
      index += osc[0].length;
      if (!options.replay) out += osc[0];
      continue;
    }
    const dcs = /^\x1bP[^\x1b]*(?:\x1b\\)/.exec(rest);
    if (dcs) {
      index += dcs[0].length;
      if (!options.replay) out += dcs[0];
      continue;
    }
    // 其余 ESC 序列（SS3 按键、Alt+字符、字符集切换）原样保留。
    out += data[index];
    index++;
  }
  return out;
}

function keepMouseReport(button: number, options: TerminalResponseFilterOptions): boolean {
  if (options.replay || !options.mouseTracking) return false;
  if (options.alternate) return true;
  // 普通缓冲区只丢无按钮 hover 移动（motion 位 + 按钮码 3，滚轮 64+ 除外）：
  // 这是 Agent 退出后鼠标模式残留时灌进 shell 的乱码主体；
  // 点击/释放/拖拽/滚轮保留给 inline TUI。
  const hoverMotion = (button & 32) !== 0 && (button & 3) === 3 && button < 64;
  return !hoverMotion;
}

function isResponseCsi(params: string, intermediates: string, final: string, options: TerminalResponseFilterOptions): boolean {
  // SGR 鼠标报告 ESC[<b;x;yM/m
  const sgrMouse = /^<(\d+);\d+;\d+$/.exec(params);
  if (sgrMouse && (final === "M" || final === "m") && !intermediates) {
    return !keepMouseReport(Number(sgrMouse[1]), options);
  }
  // 焦点报告 ESC[I / ESC[O
  if ((final === "I" || final === "O") && params === "" && !intermediates) {
    return options.replay === true || !options.focusReporting;
  }
  if (!options.replay) return false;
  // 以下只在回放窗口剥：实时应答可能正是运行中程序在等的。
  if (final === "R" && /^\d+;\d+$/.test(params)) {
    // CPR 光标位置应答 ESC[row;colR；ESC[1;{2..8}R 是带修饰 F3 按键，保留。
    const [row, col] = params.split(";").map(Number);
    return !(row === 1 && col >= 2 && col <= 8);
  }
  if (final === "c" && /^[?>][0-9;]*$/.test(params)) return true; // DA 应答
  if (final === "n" && /^\??\d+$/.test(params)) return true; // DSR 应答
  if (final === "u" && /^\?\d+$/.test(params)) return true; // kitty flags 应答
  if (final === "y" && intermediates === "$" && /^\?\d+;\d+$/.test(params)) return true; // DECRPM
  if (final === "m" && /^>4;\d+$/.test(params)) return true; // modifyOtherKeys 应答
  return false;
}
