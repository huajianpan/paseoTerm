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
  var base = String(name || "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
  var ext = base.includes(".") ? base.split(".").pop() ?? "" : "";
  var lines = String(text).split("\n");
  if (String(text).length > 524288) return lines.map(function (l) { return esc(l); });
  var lang = "plain";
  if (base === "dockerfile" || base.startsWith("dockerfile.") || ext === "dockerfile") lang = "docker";
  else if (base === "nginx.conf" || base.includes("nginx")) lang = "nginx";
  else if (ext === "json" || ext === "jsonc" || ext === "json5") lang = "json";
  else if (["js","mjs","cjs","ts","mts","cts","tsx","jsx","java","c","h","cpp","cc","hpp","go","rs","php","cs","kt","kts","swift","scala","groovy","gradle","dart","lua","pl","pm","rb"].includes(ext)) lang = "js";
  else if (ext === "py" || ext === "pyw") lang = "py";
  else if (["sh","bash","zsh","fish","ps1","bat","cmd"].includes(ext) || [".bashrc",".zshrc",".profile",".bash_profile"].includes(base)) lang = "sh";
  else if (ext === "md" || ext === "markdown" || ext === "mdx") lang = "md";
  else if (["html","htm","xhtml","vue","svelte","astro","ejs","hbs","jsp","asp","aspx"].includes(ext)) lang = "html";
  else if (["xml","svg","plist","xsd","xsl","rss","atom"].includes(ext)) lang = "html";
  else if (["css","scss","less","sass","styl"].includes(ext)) lang = "css";
  else if (ext === "yaml" || ext === "yml") lang = "yaml";
  else if (["toml","ini","conf","cfg","cnf","properties","env","service","timer","socket","mount","desktop","reg"].includes(ext) || base === ".env" || base.startsWith(".env.")) lang = "ini";
  else if (ext === "sql") lang = "sql";
  var state: any = { block: false, tpl: false, triple: null, comment: false, tag: false, script: false, style: false };
  var isRust = ext === "rs";
  return lines.map(function (line) {
    if (lang === "js") return fmHlJs(line, state, isRust);
    if (lang === "json") return fmHlJson(line);
    if (lang === "py") return fmHlPy(line, state);
    if (lang === "sh") return fmHlSh(line);
    if (lang === "md") return fmHlMd(line);
    if (lang === "html") return fmHlHtml(line, state);
    if (lang === "css") return fmHlCss(line, state);
    if (lang === "yaml") return fmHlYaml(line);
    if (lang === "ini") return fmHlIni(line);
    if (lang === "nginx") return fmHlNginx(line);
    if (lang === "docker") return fmHlDocker(line);
    if (lang === "sql") return fmHlSql(line, state);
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

// ---- 服务器常见配置/标记语言高亮（用户 2026-12-29 补齐）----
// 复用 tk-* 类；逐行状态机，跨行注释/标签/script/style 用 state 传递。
function fmHlQuoted(line: string, i: number) {
  var q = line[i], j = i + 1;
  while (j < line.length) { if (line[j] === "\\") { j += 2; continue; } if (line[j] === q) break; j++; }
  return Math.min(j + 1, line.length);
}
function fmHlHtml(line: any, state: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    if (state.comment) {
      var ec = line.indexOf("-->", i);
      if (ec < 0) { out += fmTok("tk-com", line.slice(i)); break; }
      out += fmTok("tk-com", line.slice(i, ec + 3)); i = ec + 3; state.comment = false; continue;
    }
    if (state.script || state.style) {
      var closeTag = state.script ? "</script" : "</style";
      var ci = line.toLowerCase().indexOf(closeTag, i);
      var seg = ci < 0 ? line.slice(i) : line.slice(i, ci);
      out += state.script ? fmHlJs(seg, state) : fmHlCss(seg, state);
      if (ci < 0) break;
      i = ci; state.script = false; state.style = false; continue;
    }
    if (line.startsWith("<!--", i)) {
      var e2 = line.indexOf("-->", i + 4);
      if (e2 < 0) { out += fmTok("tk-com", line.slice(i)); state.comment = true; break; }
      out += fmTok("tk-com", line.slice(i, e2 + 3)); i = e2 + 3; continue;
    }
    if (line[i] === "<") {
      var m = /^<\/?\s*([A-Za-z][\w:.-]*)?/.exec(line.slice(i));
      if (m) {
        out += fmTok("tk-kw", m[0]); i += m[0].length; state.tag = true;
        var tagName = (m[1] || "").toLowerCase();
        if (tagName === "script" && !line.slice(i).includes("</")) state.pendingScript = true;
        if (tagName === "style" && !line.slice(i).includes("</")) state.pendingStyle = true;
        continue;
      }
      if (line.startsWith("<!", i) || line.startsWith("<?", i)) {
        var gt = line.indexOf(">", i);
        var end = gt < 0 ? n : gt + 1;
        out += fmTok("tk-meta", line.slice(i, end)); i = end; continue;
      }
    }
    if (state.tag) {
      var c = line[i];
      if (c === ">") {
        out += fmTok("tk-kw", c); i++; state.tag = false;
        if (state.pendingScript) { state.script = true; state.pendingScript = false; }
        if (state.pendingStyle) { state.style = true; state.pendingStyle = false; }
        continue;
      }
      if (c === '"' || c === "'") { var qe = fmHlQuoted(line, i); out += fmTok("tk-str", line.slice(i, qe)); i = qe; continue; }
      var am = /^[A-Za-z_:][\w:.-]*/.exec(line.slice(i));
      if (am) { out += fmTok("tk-prop", am[0]); i += am[0].length; continue; }
      out += esc(c); i++; continue;
    }
    var lt = line.indexOf("<", i);
    var textEnd = lt < 0 ? n : lt;
    var text = line.slice(i, textEnd);
    out += esc(text).replace(/&amp;(#?\w+);/g, '<span class="tk-lit">&amp;$1;</span>');
    i = textEnd;
  }
  return out;
}
function fmHlCss(line: any, state: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    if (state.block) {
      var eb = line.indexOf("*/", i);
      if (eb < 0) { out += fmTok("tk-com", line.slice(i)); break; }
      out += fmTok("tk-com", line.slice(i, eb + 2)); i = eb + 2; state.block = false; continue;
    }
    if (line.startsWith("/*", i)) {
      var e2 = line.indexOf("*/", i + 2);
      if (e2 < 0) { out += fmTok("tk-com", line.slice(i)); state.block = true; break; }
      out += fmTok("tk-com", line.slice(i, e2 + 2)); i = e2 + 2; continue;
    }
    var c = line[i];
    if (c === '"' || c === "'") { var qe = fmHlQuoted(line, i); out += fmTok("tk-str", line.slice(i, qe)); i = qe; continue; }
    if (c === "@") { var am = /^@[\w-]+/.exec(line.slice(i)); if (am) { out += fmTok("tk-kw", am[0]); i += am[0].length; continue; } }
    if (c === "#") { var hm = /^#[\w-]+/.exec(line.slice(i)); if (hm) { out += fmTok("tk-cls", hm[0]); i += hm[0].length; continue; } }
    if (c === "." && /[A-Za-z_-]/.test(line[i + 1] || "")) { var cm = /^\.[\w-]+/.exec(line.slice(i)); if (cm) { out += fmTok("tk-cls", cm[0]); i += cm[0].length; continue; } }
    var pm = /^([A-Za-z-]+)(\s*:)/.exec(line.slice(i));
    if (pm && !line.slice(i).startsWith("http")) { out += fmTok("tk-prop", pm[1]) + esc(pm[2]); i += pm[0].length; continue; }
    var nm = /^-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|dvh|dvw|s|ms|deg|fr|pt|cm|mm)?\b/.exec(line.slice(i));
    if (nm && /\d/.test(c)) { out += fmTok("tk-num", nm[0]); i += nm[0].length; continue; }
    var fm = /^[A-Za-z-]+(?=\()/.exec(line.slice(i));
    if (fm) { out += fmTok("tk-fn", fm[0]); i += fm[0].length; continue; }
    out += esc(c); i++;
  }
  return out;
}
function fmHlYaml(line: any) {
  var hash = line.indexOf(" #");
  var body = hash >= 0 ? line.slice(0, hash) : line;
  var comment = hash >= 0 ? line.slice(hash) : "";
  if (/^\s*#/.test(line)) return fmTok("tk-com", line);
  var out = "";
  var m = /^(\s*(?:-\s+)?)([^:\n]+?)(\s*:)(\s*)(.*)$/.exec(body);
  if (m && !/^\s*-?\s*https?:$/.test(body)) {
    out = esc(m[1]) + fmTok("tk-prop", m[2]) + esc(m[3] + m[4]) + fmHlScalar(m[5]);
  } else {
    out = fmHlScalar(body);
  }
  return out + (comment ? fmTok("tk-com", comment) : "");
}
function fmHlScalar(text: string) {
  var t = text.trim();
  if (!t) return esc(text);
  if (/^(".*"|'.*')$/.test(t)) return fmTok("tk-str", text);
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(t)) return fmTok("tk-lit", text);
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return fmTok("tk-num", text);
  return esc(text).replace(/(\$\{[^}]+\}|\$[A-Za-z_]\w*)/g, '<span class="tk-meta">$1</span>');
}
function fmHlIni(line: any) {
  if (/^\s*[#;]/.test(line)) return fmTok("tk-com", line);
  var sec = /^(\s*)(\[[^\]]+\])(\s*)$/.exec(line);
  if (sec) return esc(sec[1]) + fmTok("tk-hd", sec[2]) + esc(sec[3]);
  var m = /^(\s*)([^=:\n]+?)(\s*[=:]\s*)(.*)$/.exec(line);
  if (m) return esc(m[1]) + fmTok("tk-prop", m[2]) + esc(m[3]) + fmHlScalar(m[4]);
  return esc(line);
}
const FM_KW_NGINX: Record<string, number> = { server: 1, location: 1, upstream: 1, http: 1, events: 1, listen: 1, server_name: 1, root: 1, index: 1, proxy_pass: 1, proxy_set_header: 1, try_files: 1, return: 1, rewrite: 1, ssl_certificate: 1, ssl_certificate_key: 1, include: 1, error_page: 1, access_log: 1, error_log: 1, client_max_body_size: 1, keepalive_timeout: 1, worker_processes: 1, worker_connections: 1, user: 1, pid: 1, sendfile: 1, gzip: 1, add_header: 1, if: 1, set: 1, map: 1, geo: 1, limit_req: 1, auth_basic: 1 };
function fmHlNginx(line: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    var c = line[i];
    if (c === "#") { out += fmTok("tk-com", line.slice(i)); break; }
    if (c === '"' || c === "'") { var qe = fmHlQuoted(line, i); out += fmTok("tk-str", line.slice(i, qe)); i = qe; continue; }
    if (c === "$") { var vm = /^\$[\w]+/.exec(line.slice(i)); if (vm) { out += fmTok("tk-meta", vm[0]); i += vm[0].length; continue; } }
    var wm = /^[A-Za-z_][\w-]*/.exec(line.slice(i));
    if (wm) { out += FM_KW_NGINX[wm[0]] ? fmTok("tk-kw", wm[0]) : esc(wm[0]); i += wm[0].length; continue; }
    var nm = /^\d+(?:\.\d+)?[kKmMgG]?\b/.exec(line.slice(i));
    if (nm) { out += fmTok("tk-num", nm[0]); i += nm[0].length; continue; }
    out += esc(c); i++;
  }
  return out;
}
const FM_KW_DOCKER: Record<string, number> = { FROM: 1, RUN: 1, CMD: 1, LABEL: 1, MAINTAINER: 1, EXPOSE: 1, ENV: 1, ADD: 1, COPY: 1, ENTRYPOINT: 1, VOLUME: 1, USER: 1, WORKDIR: 1, ARG: 1, ONBUILD: 1, STOPSIGNAL: 1, HEALTHCHECK: 1, SHELL: 1 };
function fmHlDocker(line: any) {
  if (/^\s*#/.test(line)) return fmTok("tk-com", line);
  var m = /^(\s*)([A-Za-z]+)(\s+)(.*)$/.exec(line);
  if (m && FM_KW_DOCKER[m[2].toUpperCase()]) {
    var rest = esc(m[4])
      .replace(/(&quot;[^&]*?&quot;)/g, '<span class="tk-str">$1</span>')
      .replace(/(\$\{[^}]+\}|\$[A-Za-z_]\w*)/g, '<span class="tk-meta">$1</span>')
      .replace(/(--[A-Za-z][\w-]*)/g, '<span class="tk-prop">$1</span>');
    return esc(m[1]) + fmTok("tk-kw", m[2]) + esc(m[3]) + rest;
  }
  return fmHlSh(line);
}
const FM_KW_SQL: Record<string, number> = { select: 1, from: 1, where: 1, insert: 1, into: 1, values: 1, update: 1, set: 1, delete: 1, create: 1, table: 1, index: 1, view: 1, drop: 1, alter: 1, add: 1, column: 1, primary: 1, key: 1, foreign: 1, references: 1, join: 1, left: 1, right: 1, inner: 1, outer: 1, on: 1, group: 1, by: 1, order: 1, having: 1, limit: 1, offset: 1, union: 1, all: 1, distinct: 1, as: 1, and: 1, or: 1, not: 1, null: 1, is: 1, in: 1, like: 1, between: 1, exists: 1, case: 1, when: 1, then: 1, else: 1, end: 1, begin: 1, commit: 1, rollback: 1, transaction: 1, grant: 1, revoke: 1, if: 1, int: 1, integer: 1, varchar: 1, text: 1, boolean: 1, timestamp: 1, datetime: 1, date: 1, float: 1, double: 1, decimal: 1, blob: 1, json: 1, auto_increment: 1, default: 1, unique: 1, check: 1, constraint: 1, count: 1, sum: 1, avg: 1, max: 1, min: 1 };
function fmHlSql(line: any, state: any) {
  var out = "", i = 0, n = line.length;
  while (i < n) {
    if (state.block) {
      var eb = line.indexOf("*/", i);
      if (eb < 0) { out += fmTok("tk-com", line.slice(i)); break; }
      out += fmTok("tk-com", line.slice(i, eb + 2)); i = eb + 2; state.block = false; continue;
    }
    if (line.startsWith("--", i) || line[i] === "#") { out += fmTok("tk-com", line.slice(i)); break; }
    if (line.startsWith("/*", i)) {
      var e2 = line.indexOf("*/", i + 2);
      if (e2 < 0) { out += fmTok("tk-com", line.slice(i)); state.block = true; break; }
      out += fmTok("tk-com", line.slice(i, e2 + 2)); i = e2 + 2; continue;
    }
    var c = line[i];
    if (c === "'" || c === '"' || c === "`") { var qe = fmHlQuoted(line, i); out += fmTok(c === "`" ? "tk-prop" : "tk-str", line.slice(i, qe)); i = qe; continue; }
    var wm = /^[A-Za-z_][\w]*/.exec(line.slice(i));
    if (wm) { out += FM_KW_SQL[wm[0].toLowerCase()] ? fmTok("tk-kw", wm[0]) : esc(wm[0]); i += wm[0].length; continue; }
    var nm = /^\d+(?:\.\d+)?\b/.exec(line.slice(i));
    if (nm) { out += fmTok("tk-num", nm[0]); i += nm[0].length; continue; }
    out += esc(c); i++;
  }
  return out;
}

export function highlightLines(text: string, name: string): string[] {
  return fmHighlightLines(text, name);
}
