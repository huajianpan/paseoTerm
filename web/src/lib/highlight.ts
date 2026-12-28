// Ported verbatim from the classic page's fmHl* highlighters
// (worker.js) so the /v2 code preview colors match classic exactly.
// Returns one HTML string per line; tokens use the tk-* classes.
function esc(text: unknown): string {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
const FM_BT = String.fromCharCode(96);
const FM_KW_JS: Record<string, number> = { "const": 1, "let": 1, "var": 1, "function": 1, "return": 1, "if": 1, "else": 1, "for": 1, "while": 1, "do": 1, "switch": 1, "case": 1, "break": 1, "continue": 1, "new": 1, "class": 1, "extends": 1, "super": 1, "this": 1, "typeof": 1, "instanceof": 1, "in": 1, "of": 1, "try": 1, "catch": 1, "finally": 1, "throw": 1, "async": 1, "await": 1, "import": 1, "from": 1, "export": 1, "default": 1, "void": 1, "delete": 1, "yield": 1, "static": 1, "get": 1, "set": 1, "public": 1, "private": 1, "protected": 1, "interface": 1, "type": 1, "enum": 1, "implements": 1, "package": 1, "func": 1, "go": 1, "defer": 1, "chan": 1, "map": 1, "struct": 1, "fn": 1, "mut": 1, "pub": 1, "impl": 1, "match": 1, "echo": 1, "include": 1, "require": 1, "namespace": 1, "use": 1, "int": 1, "char": 1, "long": 1, "short": 1, "unsigned": 1, "float": 1, "double": 1, "bool": 1, "extern": 1, "typedef": 1, "sizeof": 1 };
const FM_KW_PY: Record<string, number> = { "def": 1, "class": 1, "return": 1, "if": 1, "elif": 1, "else": 1, "for": 1, "while": 1, "try": 1, "except": 1, "finally": 1, "with": 1, "as": 1, "import": 1, "from": 1, "lambda": 1, "pass": 1, "break": 1, "continue": 1, "raise": 1, "yield": 1, "async": 1, "await": 1, "global": 1, "nonlocal": 1, "assert": 1, "del": 1, "in": 1, "is": 1, "not": 1, "and": 1, "or": 1, "print": 1 };
const FM_KW_SH: Record<string, number> = { "if": 1, "then": 1, "else": 1, "elif": 1, "fi": 1, "for": 1, "while": 1, "until": 1, "do": 1, "done": 1, "case": 1, "esac": 1, "function": 1, "return": 1, "in": 1, "echo": 1, "export": 1, "local": 1, "readonly": 1, "set": 1, "unset": 1, "shift": 1, "exit": 1, "source": 1, "eval": 1, "exec": 1, "test": 1, "declare": 1, "typeset": 1 };
function fmTok(cls: string, text: string) { return cls ? '<span class="' + cls + '">' + esc(text) + "</span>" : esc(text); }
function fmIsWordCh(c: any) { return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "$"; }
function fmHighlightLines(text: any, name: any) {
  var ext = String(name || "").split(".").pop()?.toLowerCase() ?? "";
  var lines = String(text).split("\n");
  if (String(text).length > 524288) return lines.map(function (l) { return esc(l); });
  var lang = "plain";
  if (ext === "json") lang = "json";
  else if (ext === "js" || ext === "mjs" || ext === "cjs" || ext === "ts" || ext === "tsx" || ext === "jsx" || ext === "java" || ext === "c" || ext === "h" || ext === "cpp" || ext === "cc" || ext === "hpp" || ext === "go" || ext === "rs" || ext === "php" || ext === "cs") lang = "js";
  else if (ext === "py") lang = "py";
  else if (ext === "sh" || ext === "bash" || ext === "zsh") lang = "sh";
  else if (ext === "md" || ext === "markdown") lang = "md";
  var state = { block: false, tpl: false, triple: null };
  var isRust = ext === "rs";
  return lines.map(function (line) {
    if (lang === "js") return fmHlJs(line, state, isRust);
    if (lang === "json") return fmHlJson(line);
    if (lang === "py") return fmHlPy(line, state);
    if (lang === "sh") return fmHlSh(line);
    if (lang === "md") return fmHlMd(line);
    return esc(line);
  });
}
function fmHlJs(line: any, state: any, isRust = false) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    if (state.block) {
      var eb = line.indexOf("*/", i);
      if (eb < 0) { out += fmTok("tk-com", line.slice(i)); i = n; }
      else { out += fmTok("tk-com", line.slice(i, eb + 2)); i = eb + 2; state.block = false; }
      continue;
    }
    if (state.tpl) {
      var et = i;
      while (et < n) { if (line[et] === "\\") { et += 2; continue; } if (line[et] === FM_BT) break; et++; }
      if (et >= n) { out += fmTok("tk-str", line.slice(i)); i = n; }
      else { out += fmTok("tk-str", line.slice(i, et + 1)); i = et + 1; state.tpl = false; }
      continue;
    }
    var c = line[i], c2 = line[i + 1] || "";
    if (c === "/" && c2 === "/") { out += fmTok("tk-com", line.slice(i)); break; }
    if (c === "/" && c2 === "*") {
      var e2 = line.indexOf("*/", i + 2);
      if (e2 < 0) { out += fmTok("tk-com", line.slice(i)); state.block = true; break; }
      out += fmTok("tk-com", line.slice(i, e2 + 2)); i = e2 + 2; continue;
    }
    if (c === FM_BT) { state.tpl = true; out += fmTok("tk-str", c); i++; continue; }
    if (isRust && c === "'") {
      if (c2 === "\\") {
        var je = i + 2;
        while (je < n && line[je] !== "'") { if (line[je] === "\\") je += 2; else je++; }
        if (je < n) { out += fmTok("tk-str", line.slice(i, je + 1)); i = je + 1; continue; }
      } else if (i + 2 < n && line[i + 2] === "'") {
        out += fmTok("tk-str", line.slice(i, i + 3)); i += 3; continue;
      } else if (c2 && fmIsWordCh(c2) && !(c2 >= "0" && c2 <= "9")) {
        var jl = i + 1;
        while (jl < n && fmIsWordCh(line[jl])) jl++;
        out += fmTok("tk-meta", line.slice(i, jl)); i = jl; continue;
      }
      out += esc(c); i++; continue;
    }
    if (c === '"' || c === "'") {
      var j = i + 1;
      while (j < n) { if (line[j] === "\\") { j += 2; continue; } if (line[j] === c) break; j++; }
      out += fmTok("tk-str", line.slice(i, Math.min(j + 1, n))); i = Math.min(j + 1, n); continue;
    }
    if (c >= "0" && c <= "9") {
      var k = i; while (k < n && /[0-9a-fA-FxXoObB._]/.test(line[k])) k++;
      out += fmTok("tk-num", line.slice(i, k)); i = k; continue;
    }
    if (fmIsWordCh(c) && !(c >= "0" && c <= "9")) {
      var m = i; while (m < n && fmIsWordCh(line[m])) m++;
      var w = line.slice(i, m);
      var nx = m; while (nx < n && line[nx] === " ") nx++;
      if (FM_KW_JS[w]) out += fmTok("tk-kw", w);
      else if (w === "true" || w === "false" || w === "null" || w === "undefined" || w === "None" || w === "nil") out += fmTok("tk-lit", w);
      else if (line[nx] === "(") out += fmTok("tk-fn", w);
      else if (w[0] >= "A" && w[0] <= "Z") out += fmTok("tk-cls", w);
      else out += esc(w);
      i = m; continue;
    }
    out += esc(c); i++;
  }
  return out;
}
function fmHlJson(line: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    var c = line[i];
    if (c === '"') {
      var j = i + 1;
      while (j < n) { if (line[j] === "\\") { j += 2; continue; } if (line[j] === '"') break; j++; }
      var s = line.slice(i, Math.min(j + 1, n));
      var nx = Math.min(j + 1, n); while (nx < n && (line[nx] === " " || line[nx] === "\t")) nx++;
      out += fmTok(line[nx] === ":" ? "tk-prop" : "tk-str", s); i = Math.min(j + 1, n); continue;
    }
    if (c >= "0" && c <= "9" || c === "-") {
      var k = i; while (k < n && /[0-9.eE+-]/.test(line[k])) k++;
      if (k > i) { out += fmTok("tk-num", line.slice(i, k)); i = k; continue; }
    }
    if (fmIsWordCh(c)) {
      var m = i; while (m < n && fmIsWordCh(line[m])) m++;
      var w = line.slice(i, m);
      out += (w === "true" || w === "false" || w === "null") ? fmTok("tk-lit", w) : esc(w);
      i = m; continue;
    }
    out += esc(c); i++;
  }
  return out;
}
function fmHlPy(line: any, state: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    if (state.triple) {
      var et = line.indexOf(state.triple, i);
      if (et < 0) { out += fmTok("tk-str", line.slice(i)); i = n; }
      else { out += fmTok("tk-str", line.slice(i, et + 3)); i = et + 3; state.triple = null; }
      continue;
    }
    var c = line[i];
    if (c === "#") { out += fmTok("tk-com", line.slice(i)); break; }
    if ((c === '"' || c === "'") && line.slice(i, i + 3) === c + c + c) {
      var e3 = line.indexOf(c + c + c, i + 3);
      if (e3 < 0) { out += fmTok("tk-str", line.slice(i)); state.triple = c + c + c; break; }
      out += fmTok("tk-str", line.slice(i, e3 + 3)); i = e3 + 3; continue;
    }
    if (c === '"' || c === "'") {
      var j = i + 1;
      while (j < n) { if (line[j] === "\\") { j += 2; continue; } if (line[j] === c) break; j++; }
      out += fmTok("tk-str", line.slice(i, Math.min(j + 1, n))); i = Math.min(j + 1, n); continue;
    }
    if (c === "@") {
      var d = i + 1; while (d < n && (fmIsWordCh(line[d]) || line[d] === ".")) d++;
      out += fmTok("tk-meta", line.slice(i, d)); i = d; continue;
    }
    if (c >= "0" && c <= "9") {
      var k = i; while (k < n && /[0-9._]/.test(line[k])) k++;
      out += fmTok("tk-num", line.slice(i, k)); i = k; continue;
    }
    if (fmIsWordCh(c)) {
      var m = i; while (m < n && fmIsWordCh(line[m])) m++;
      var w = line.slice(i, m);
      var nx = m; while (nx < n && line[nx] === " ") nx++;
      if (FM_KW_PY[w]) out += fmTok("tk-kw", w);
      else if (w === "True" || w === "False" || w === "None") out += fmTok("tk-lit", w);
      else if (line[nx] === "(") out += fmTok("tk-fn", w);
      else if (w[0] >= "A" && w[0] <= "Z") out += fmTok("tk-cls", w);
      else out += esc(w);
      i = m; continue;
    }
    out += esc(c); i++;
  }
  return out;
}
function fmHlSh(line: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    var c = line[i];
    if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) { out += fmTok("tk-com", line.slice(i)); break; }
    if (c === '"' || c === "'") {
      var j = i + 1;
      while (j < n) { if (line[j] === "\\" && c === '"') { j += 2; continue; } if (line[j] === c) break; j++; }
      out += fmTok("tk-str", line.slice(i, Math.min(j + 1, n))); i = Math.min(j + 1, n); continue;
    }
    if (c === "$") {
      var d = i + 1;
      if (line[d] === "{") { var e = line.indexOf("}", d); d = e < 0 ? n : e + 1; }
      else while (d < n && fmIsWordCh(line[d])) d++;
      if (d === i + 1) d = i + 2;
      out += fmTok("tk-prop", line.slice(i, d)); i = d; continue;
    }
    if (fmIsWordCh(c) && !(c >= "0" && c <= "9")) {
      var m = i; while (m < n && fmIsWordCh(line[m])) m++;
      var w = line.slice(i, m);
      out += FM_KW_SH[w] ? fmTok("tk-kw", w) : esc(w);
      i = m; continue;
    }
    out += esc(c); i++;
  }
  return out;
}
function fmHlMd(line: any) {
  var t = line.replace(/^\s+/, "");
  if (/^#{1,6}\s/.test(t)) return fmTok("tk-hd", line);
  if (/^>/.test(t)) return fmTok("tk-com", line);
  var out = "", i = 0, n = line.length;
  var lm = /^(\s*(?:[-*+]|\d+\.)\s)/.exec(line);
  if (lm) { out += fmTok("tk-meta", lm[1]); i = lm[1].length; }
  while (i < n) {
    if (line[i] === FM_BT) {
      var j = line.indexOf(FM_BT, i + 1);
      if (j < 0) { out += fmTok("tk-str", line.slice(i)); break; }
      out += fmTok("tk-str", line.slice(i, j + 1)); i = j + 1; continue;
    }
    if (line[i] === "*" && line[i + 1] === "*") {
      var b = line.indexOf("**", i + 2);
      if (b < 0) { out += esc(line.slice(i)); break; }
      out += "<b>" + esc(line.slice(i, b + 2)) + "</b>"; i = b + 2; continue;
    }
    if (line[i] === "[") {
      var cb = line.indexOf("]", i);
      if (cb > 0 && line[cb + 1] === "(") {
        var cp = line.indexOf(")", cb);
        if (cp > 0) { out += fmTok("tk-link", line.slice(i, cp + 1)); i = cp + 1; continue; }
      }
    }
    out += esc(line[i]); i++;
  }
  return out;
}

export function highlightLines(text: string, name: string): string[] {
  return fmHighlightLines(text, name);
}
