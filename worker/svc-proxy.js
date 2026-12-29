import { TUNNEL_MAX_DATA_PAYLOAD_BYTES, TunnelCloseReason } from "./paseo-engine.js";
import { SVC_PARENT_COOKIE, SVC_SESSION_COOKIE } from "./dommap.js";

const encoder = new TextEncoder();
const headerDecoder = new TextDecoder("latin1");
const headerLimit = 64 * 1024;
const headerTimeoutMs = 30000;
const tokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const hopHeaders = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Shared platform notice page for every Worker-generated HTML error
// (tunnel down, direct-connect failure, bad mapping, ticket errors…).
// The branding makes clear the page comes from PaseoTerm itself,
// not from the target service behind the proxy.
export function platformErrorPage(status, title, detail, { code = "", home = false, device = "", port = 0 } = {}) {
  const deviceLabel = String(device || "").trim().slice(0, 128);
  const portNumber = Number(port);
  const targetParts = [];
  if (deviceLabel) targetParts.push(`设备 <strong>${escapeHtml(deviceLabel)}</strong>`);
  if (Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535) targetParts.push(`端口 <strong>${portNumber}</strong>`);
  const targetLine = targetParts.length ? `<div class="target">${targetParts.join(" · ")}</div>` : "";
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" };
  if (code) headers["x-mesh-error-code"] = code;
  const html = `<!doctype html><html lang="zh"${code ? ` data-error-code="${escapeHtml(code)}"` : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)} · PaseoTerm</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:flex;align-items:center;justify-content:center;padding:20px;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f4f5f7;color:#1c1e21}
.card{width:100%;max-width:440px;background:#fff;border:1px solid #e3e5e8;border-radius:16px;padding:28px 28px 24px;box-shadow:0 12px 40px rgba(0,0,0,.08);text-align:center}
.brand{display:flex;align-items:center;justify-content:center;gap:8px;font-size:17px;font-weight:700;letter-spacing:.2px}
.brand svg{width:26px;height:26px;border-radius:7px;background:#0d9488;color:#fff;padding:4px}
.chip{display:inline-block;margin-top:18px;padding:2px 10px;border-radius:999px;background:#fef2f2;color:#b91c1c;font-size:12px;font-weight:600}
h1{margin:10px 0 0;font-size:20px;line-height:1.4}
p{margin:10px 0 0;font-size:14px;line-height:1.7;color:#5b6068;overflow-wrap:anywhere}
.target{display:inline-block;margin-top:14px;padding:6px 12px;border-radius:999px;background:#f4f5f7;font-size:13px;color:#5b6068;overflow-wrap:anywhere}
.target strong{color:#1c1e21;font-weight:650}
.actions{display:flex;gap:10px;justify-content:center;margin-top:20px;flex-wrap:wrap}
.btn{display:inline-block;padding:9px 18px;border-radius:10px;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;border:1px solid #d8dbdf;background:#fff;color:#1c1e21;font-family:inherit}
.btn.primary{background:#0d9488;border-color:#0d9488;color:#fff}
@media(prefers-color-scheme:dark){body{background:#101214;color:#eceef1}.card{background:#1a1d20;border-color:#2b2f34;box-shadow:0 12px 40px rgba(0,0,0,.45)}.chip{background:#3a1d1d;color:#f87171}p{color:#a7adb6}.target{background:#22262a;color:#a7adb6}.target strong{color:#eceef1}.btn{background:#22262a;border-color:#343a40;color:#eceef1}.btn.primary{background:#0d9488;border-color:#0d9488;color:#fff}}
</style></head><body><main class="card">
<div class="brand"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 17 6-5-6-5"/><path d="M12 19h8"/></svg>PaseoTerm</div>
<div class="chip">平台提示 · HTTP ${status}</div>
<h1>${escapeHtml(title)}</h1>
${targetLine}
<p>${escapeHtml(detail)}</p>
<div class="actions"><button class="btn primary" onclick="location.reload()">重新加载</button>${home ? `<a class="btn" href="/">返回 PaseoTerm</a>` : ""}</div>
</main></body></html>`;
  return new Response(html, { status, headers });
}

// code may be a plain string (legacy) or { code, device, port } so
// dispatch sites can show which device/port the notice is about.
export function svcError(status, title, detail, code = "") {
  const opts = code && typeof code === "object" ? code : { code };
  return platformErrorPage(status, title, detail, { ...opts, home: true });
}

// Display label for a peer row ({ at_name/atName, name }): "@at" when
// an @-name exists, else the plain device name.
export function peerDeviceLabel(peer) {
  const at = String(peer?.at_name || peer?.atName || "").trim();
  if (at) return (at.startsWith("@") ? at : `@${at}`).slice(0, 128);
  return String(peer?.name || "").trim().slice(0, 128);
}

export function parseSvcRoute(pathname) {
  const match = /^\/svc\/([A-Za-z0-9_-]{1,128})\/([1-9]\d{0,4})(\/.*)?$/.exec(pathname);
  if (!match) return null;
  const [, peerId, portText, path] = match;
  const port = Number(portText);
  return port <= 65535 ? { peerId, port, path, prefix: `/svc/${peerId}/${port}/` } : null;
}

export function adaptSvcRoute(request, route) {
  if (request.headers.get("x-mesh-dommap") !== "1") return route;
  return { ...route, path: route.path || "/", prefix: "/" };
}

function stripHopHeaders(headers) {
  for (const name of (headers.get("connection") || "").split(",")) {
    const folded = name.trim();
    if (tokenPattern.test(folded)) headers.delete(folded);
  }
  for (const name of hopHeaders) headers.delete(name);
}

function meshCookie(name) {
  const session = SVC_SESSION_COOKIE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parent = SVC_PARENT_COOKIE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(mesh_token|__Host-mesh_v2_session|cf_authorization|${session}|${parent})$`, "i").test(name.trim());
}

function requestHeaders(request, port, meshToken, upstreamHost = "127.0.0.1", upstreamScheme = "http") {
  const headers = new Headers(request.headers);
  stripHopHeaders(headers);
  for (const name of [...headers.keys()]) {
    if (/^(cf-|x-forwarded-|sec-websocket-)/.test(name)) headers.delete(name);
  }
  for (const name of ["x-mesh-token", "x-mesh-dommap", "x-mesh-device-label", "forwarded", "x-real-ip", "expect", "referer"]) headers.delete(name);
  if (headers.get("authorization") === `Bearer ${meshToken}`) headers.delete("authorization");
  const cookies = (headers.get("cookie") || "").split(";").map((part) => part.trim())
    .filter((part) => part.includes("=") && !meshCookie(part.slice(0, part.indexOf("="))));
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  const upstream = `${upstreamHost.includes(":") && !upstreamHost.startsWith("[") ? `[${upstreamHost}]` : upstreamHost}:${port}`;
  if (headers.get("origin") === new URL(request.url).origin) headers.set("origin", `${upstreamScheme}://${upstream}`);
  headers.set("host", upstream);
  headers.set("accept-encoding", "identity");
  return headers;
}

function requestTarget(url, route, meshToken) {
  if (meshToken && url.searchParams.getAll("token").includes(meshToken)) {
    url.searchParams.delete("token", meshToken);
  }
  return (route.path || "/") + url.search;
}

function scopedPath(path, prefix) {
  return path.startsWith(prefix) ? path : prefix + path.slice(1);
}

export function rewriteSvcLocation(value, route, path = "/") {
  try {
    const target = new URL(value, `http://127.0.0.1:${route.port}${path}`);
    const effectivePort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const upstreamNames = ["127.0.0.1", "localhost", "[::1]", route.upstreamHost].filter(Boolean).map((h) => String(h).toLowerCase());
    if (/^https?:$/.test(target.protocol) && !target.username && !target.password && effectivePort === route.port
      && upstreamNames.includes(target.hostname.toLowerCase())) {
      return scopedPath(target.pathname, route.prefix) + target.search + target.hash;
    }
  } catch { /* invalid location */ }
  return value;
}

export function rewriteSvcCookie(cookie, prefix) {
  const [pair, ...attributes] = cookie.split(";");
  const equals = pair.indexOf("=");
  if (equals < 1 || meshCookie(pair.slice(0, equals))) return null;
  return [pair, ...attributes.filter((part) => !/^\s*(domain|path)\s*(=|$)/i.test(part)), ` Path=${prefix}`].join(";");
}

function responseHeaders(source, route, path) {
  const headers = new Headers(source);
  const cookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : headers.getAll("set-cookie");
  stripHopHeaders(headers);
  for (const name of ["content-length", "set-cookie", "clear-site-data", "service-worker-allowed", "alt-svc", "refresh"]) headers.delete(name);
  for (const cookie of cookies) {
    const scoped = rewriteSvcCookie(cookie, route.prefix);
    if (scoped) headers.append("set-cookie", scoped);
  }
  const location = headers.get("location");
  if (location) headers.set("location", rewriteSvcLocation(location, route, path));
  headers.set("cache-control", "private, no-store");
  headers.set("referrer-policy", "no-referrer");
  return headers;
}

export function svcHtmlRewriter(rewriter, prefix, insert) {
  const baseTag = `<base href="${prefix}">`;
  let hasHead = false;
  let hasBase = false;
  let inserted = false;
  return rewriter
    .on("base", { element() { hasBase = true; } })
    .on("head", { element(head) {
      hasHead = true;
      if (insert === "early") {
        head.prepend(baseTag, { html: true });
        inserted = true;
      } else if (insert === "late") {
        head.onEndTag((end) => {
          if (!hasBase) { end.before(baseTag, { html: true }); inserted = true; }
        });
      }
    } })
    .on("body", { element(body) {
      if (!hasHead && !hasBase && insert === "early") { body.before(baseTag, { html: true }); inserted = true; }
    } })
    .on("[href], [src], [action]", { element(element) {
      for (const name of ["href", "src", "action"]) {
        const value = element.getAttribute(name)?.trimStart();
        if (value?.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) {
          element.setAttribute(name, scopedPath(value, prefix));
        }
      }
    } })
    .onDocument({ end(end) {
      if (insert !== "skip" && !inserted && !hasBase) end.append(baseTag, { html: true });
    } });
}

async function svcHtmlResponse(body, status, headers, prefix) {
  const encoding = headers.get("content-encoding");
  if (encoding && encoding !== "identity") body = body.pipeThrough(new DecompressionStream(encoding));
  for (const name of ["content-encoding", "etag", "content-md5", "digest"]) headers.delete(name);
  const [inspect, content] = body.tee();
  let hasBase = false;
  let headDone = false;
  const inspection = new HTMLRewriter()
    .on("base", { element() { hasBase = true; } })
    .on("head", { element(head) { head.onEndTag(() => { headDone = true; }); } })
    .on("body", { element() { headDone = true; } })
    .transform(new Response(inspect)).body.getReader();
  let scanned = 0;
  try {
    while (!hasBase && !headDone && scanned < 256 * 1024) {
      const { value, done } = await inspection.read();
      if (done) { headDone = true; break; }
      scanned += value.byteLength;
    }
  } finally {
    void inspection.cancel().catch(() => {});
  }
  const insert = hasBase ? "skip" : headDone ? "early" : "late";
  return svcHtmlRewriter(new HTMLRewriter(), prefix, insert).transform(new Response(content, { status, headers }));
}

class SvcReader {
  constructor(stream, readable) {
    this.stream = stream;
    this.reader = readable.getReader();
    this.chunk = new Uint8Array();
  }
  async available() {
    if (!this.chunk.length) {
      const { value, done } = await this.reader.read();
      if (done) return false;
      this.chunk = value;
    }
    return true;
  }
  take(length) {
    const chunk = this.chunk.subarray(0, length);
    this.chunk = this.chunk.subarray(chunk.length);
    this.stream.noteConsumed?.(chunk.length);
    return chunk;
  }
  async read(max) {
    return await this.available() ? this.take(max) : null;
  }
  async exact(length) {
    const result = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const chunk = await this.read(length - offset);
      if (!chunk) throw new Error("unexpected end of tunnel stream");
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }
  async line(limit = headerLimit) {
    let line = "";
    while (await this.available()) {
      const lineEnd = this.chunk.indexOf(10);
      const length = lineEnd < 0 ? this.chunk.length : lineEnd + 1;
      if (length + line.length > limit) throw new Error("HTTP line too long");
      line += headerDecoder.decode(this.take(length));
      if (lineEnd !== -1) {
        if (!line.endsWith("\r\n")) throw new Error("invalid HTTP line ending");
        return line.slice(0, -2);
      }
    }
    throw new Error("unexpected end of HTTP headers");
  }
  async head() {
    const first = await this.line();
    const status = /^HTTP\/1\.[01] ([1-5]\d\d)(?: .*)?$/.exec(first);
    if (!status) throw new Error("invalid HTTP status line");
    let remaining = headerLimit - first.length - 2;
    const headers = new Headers();
    while (true) {
      const line = await this.line(remaining);
      remaining -= line.length + 2;
      if (!line) return { status: Number(status[1]), headers };
      const colon = line.indexOf(":");
      const name = line.slice(0, colon);
      if (colon < 1 || !tokenPattern.test(name)) throw new Error("invalid HTTP header");
      headers.append(name, line.slice(colon + 1).trim());
    }
  }
}

async function writeBytes(stream, bytes) {
  for (let offset = 0; offset < bytes.length; offset += TUNNEL_MAX_DATA_PAYLOAD_BYTES) {
    await stream.write(bytes.subarray(offset, offset + TUNNEL_MAX_DATA_PAYLOAD_BYTES));
  }
}

async function writeHead(stream, method, path, headers) {
  let head = `${method} ${path} HTTP/1.1\r\n`;
  for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
  if (head.length + 2 > headerLimit) throw new Error("request headers too large");
  await writeBytes(stream, Uint8Array.from(head + "\r\n", (character) => character.charCodeAt(0)));
}

function contentLength(headers) {
  const length = headers.get("content-length");
  if (length === null) return null;
  if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) throw new Error("invalid HTTP content length");
  return Number(length);
}

async function sendHttp(stream, request, target, headers, upload) {
  try {
    const length = contentLength(headers);
    const chunked = !!upload && length === null;
    if (chunked) headers.set("transfer-encoding", "chunked");
    if (!upload && length) throw new Error("missing HTTP request body");
    headers.set("connection", "close");
    await writeHead(stream, request.method, target, headers);
    if (!upload) return;
    let written = 0;
    while (true) {
      const { value, done } = await upload.read();
      if (done) break;
      if (!value.length) continue;
      written += value.length;
      if (length !== null && written > length) throw new Error("HTTP request longer than content length");
      if (chunked) await writeBytes(stream, encoder.encode(`${value.length.toString(16)}\r\n`));
      await writeBytes(stream, value);
      if (chunked) await writeBytes(stream, encoder.encode("\r\n"));
    }
    if (length !== null && length !== written) throw new Error("HTTP request shorter than content length");
    if (chunked) await writeBytes(stream, encoder.encode("0\r\n\r\n"));
  } finally {
    upload?.releaseLock();
  }
}

async function* httpBody(reader, headers) {
  const transfer = headers.get("transfer-encoding");
  if (transfer) {
    if (transfer.toLowerCase() !== "chunked") throw new Error("unsupported HTTP transfer encoding");
    while (true) {
      const line = await reader.line(1024);
      const size = /^([\da-f]+)(?:;.*)?$/i.exec(line);
      let remaining = size ? Number.parseInt(size[1], 16) : NaN;
      if (!Number.isSafeInteger(remaining)) throw new Error("invalid HTTP chunk length");
      if (!remaining) {
        let trailersLeft = headerLimit;
        while (true) {
          const trailer = await reader.line(trailersLeft);
          if (!trailer) return;
          trailersLeft -= trailer.length + 2;
        }
      }
      while (remaining) {
        const data = await reader.read(remaining);
        if (!data) throw new Error("truncated HTTP chunk");
        remaining -= data.length;
        yield data;
      }
      if (await reader.line(2) !== "") throw new Error("invalid HTTP chunk terminator");
    }
  }
  let remaining = contentLength(headers);
  while (remaining !== 0) {
    const data = await reader.read(remaining ?? TUNNEL_MAX_DATA_PAYLOAD_BYTES);
    if (!data) {
      if (remaining !== null) throw new Error("truncated HTTP response");
      return;
    }
    if (remaining !== null) remaining -= data.length;
    yield data;
  }
}

function readableBody(iterator, finish) {
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) { controller.close(); finish(); }
        else controller.enqueue(value);
      } catch (error) { controller.error(error); finish(); }
    },
    cancel() { finish(); },
  }, { highWaterMark: 0 });
}

const wsMessageLimit = 4 * 1024 * 1024;
const wsQueueLimit = 128;
const wsDecoder = new TextDecoder("utf-8", { fatal: true });
const WS_CONTINUATION = 0;
const WS_TEXT = 1;
const WS_BINARY = 2;
const WS_CLOSE = 8;
const WS_PING = 9;
const WS_PONG = 10;

async function sendWsUpgrade(stream, request, target, headers) {
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const protocols = (request.headers.get("sec-websocket-protocol") || "").split(",").map((item) => item.trim()).filter(Boolean);
  if (protocols.some((item) => !tokenPattern.test(item))) throw new Error("invalid WebSocket protocol");
  headers.delete("content-length");
  headers.set("connection", "Upgrade");
  headers.set("upgrade", "websocket");
  headers.set("sec-websocket-version", "13");
  headers.set("sec-websocket-key", key);
  if (protocols.length) headers.set("sec-websocket-protocol", protocols.join(", "));
  await writeHead(stream, "GET", target, headers);
  const digest = await crypto.subtle.digest("SHA-1", encoder.encode(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
  return { accept: btoa(String.fromCharCode(...new Uint8Array(digest))), protocols };
}

async function writeWsFrame(stream, opcode, payload) {
  const extension = payload.length < 126 ? 0 : payload.length <= 65535 ? 2 : 8;
  const header = new Uint8Array(2 + extension + 4);
  header[0] = 128 | opcode;
  header[1] = 128 | (extension === 0 ? payload.length : extension === 2 ? 126 : 127);
  const view = new DataView(header.buffer);
  if (extension === 2) view.setUint16(2, payload.length);
  if (extension === 8) view.setUint32(6, payload.length);
  const mask = crypto.getRandomValues(header.subarray(2 + extension));
  await writeBytes(stream, header);
  for (let offset = 0; offset < payload.length; offset += TUNNEL_MAX_DATA_PAYLOAD_BYTES) {
    const block = payload.slice(offset, offset + TUNNEL_MAX_DATA_PAYLOAD_BYTES);
    for (let index = 0; index < block.length; index++) block[index] ^= mask[(offset + index) & 3];
    await stream.write(block);
  }
}

async function readWsFrame(reader) {
  const header = await reader.exact(2);
  const final = !!(header[0] & 128);
  const opcode = header[0] & 15;
  let size = header[1] & 127;
  if (header[0] & 112 || header[1] & 128) throw new Error("invalid WebSocket frame flags");
  if (opcode >= WS_CLOSE && (!final || size > 125)) throw new Error("invalid WebSocket control frame");
  if (size >= 126) {
    const extended = await reader.exact(size === 126 ? 2 : 8);
    const view = new DataView(extended.buffer);
    size = extended.length === 2 ? view.getUint16(0) : Number(view.getBigUint64(0));
    if (size < (extended.length === 2 ? 126 : 65536)) throw new Error("invalid WebSocket frame length");
  }
  if (size > wsMessageLimit) throw new Error("WebSocket frame too large");
  return { final, opcode, payload: await reader.exact(size) };
}

function wsCloseCode(code) {
  return (Number.isInteger(code) && code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code))
    || (Number.isInteger(code) && code >= 3000 && code < 5000);
}

function wsClosePayload(code, reason) {
  if (!wsCloseCode(code)) return new Uint8Array();
  const text = encoder.encode(reason || "");
  const payload = new Uint8Array(2 + Math.min(text.length, 123));
  new DataView(payload.buffer).setUint16(0, code);
  if (text.length <= 123) payload.set(text, 2);
  return text.length <= 123 ? payload : payload.subarray(0, 2);
}

function bridgeSvcWebSocket(browser, reader, stream, finish) {
  let closed = false;
  let closeSent = false;
  let closeTimer;
  let pendingBytes = 0;
  let pendingFrames = 0;
  let writes = Promise.resolve();

  function stop(code, reason, error) {
    if (closed) return;
    closed = true;
    clearTimeout(closeTimer);
    try { browser.close(code, reason); } catch { try { browser.close(1011); } catch { /* already closed */ } }
    finish(error);
  }

  function send(opcode, payload) {
    if (pendingFrames >= wsQueueLimit || pendingBytes + payload.length > wsMessageLimit) {
      return Promise.reject(new Error("WebSocket write queue full"));
    }
    pendingFrames++;
    pendingBytes += payload.length;
    writes = writes.then(async () => {
      if (!closed) await writeWsFrame(stream, opcode, payload);
    }).finally(() => { pendingFrames--; pendingBytes -= payload.length; });
    return writes;
  }

  browser.binaryType = "arraybuffer";
  browser.accept();
  browser.addEventListener("message", (event) => {
    if (closed || closeSent) return;
    const isText = typeof event.data === "string";
    const payload = isText ? encoder.encode(event.data) : new Uint8Array(event.data);
    send(isText ? WS_TEXT : WS_BINARY, payload).catch((error) => stop(1011, "Tunnel write failed", error));
  });
  browser.addEventListener("close", (event) => {
    if (closed || closeSent) return;
    closeSent = true;
    send(WS_CLOSE, wsClosePayload(event.code, event.reason)).catch((error) => stop(1011, "Tunnel write failed", error));
    closeTimer = setTimeout(() => stop(1000, ""), 5000);
  });
  browser.addEventListener("error", () => stop(1011, "Browser WebSocket failed", new Error("browser WebSocket failed")));

  void (async () => {
    let fragments = [];
    let messageSize = 0;
    let messageOpcode = WS_CONTINUATION;
    while (!closed) {
      const { final, opcode, payload } = await readWsFrame(reader);
      if (opcode === WS_CLOSE) {
        const code = payload.length >= 2 ? new DataView(payload.buffer).getUint16(0) : 1000;
        if (payload.length === 1 || !wsCloseCode(code)) throw new Error("invalid WebSocket close code");
        const reason = wsDecoder.decode(payload.subarray(2));
        if (!closeSent) {
          closeSent = true;
          closeTimer = setTimeout(() => stop(code, reason), 5000);
          await send(WS_CLOSE, payload);
        }
        stop(code, reason);
        return;
      }
      if (opcode === WS_PING) { await send(WS_PONG, payload); continue; }
      if (opcode === WS_PONG) continue;
      if (opcode === WS_TEXT || opcode === WS_BINARY) {
        if (messageOpcode !== WS_CONTINUATION) throw new Error("unexpected WebSocket data frame");
        messageOpcode = opcode;
      } else if (opcode !== WS_CONTINUATION || messageOpcode === WS_CONTINUATION) {
        throw new Error("unexpected WebSocket continuation frame");
      }
      if (payload.length) {
        fragments.push(payload);
        messageSize += payload.length;
      }
      if (messageSize > wsMessageLimit || fragments.length > wsMessageLimit / 16) throw new Error("WebSocket message too large");
      if (!final) continue;
      let message = fragments[0] || new Uint8Array();
      if (fragments.length > 1) {
        message = new Uint8Array(messageSize);
        let offset = 0;
        for (const fragment of fragments) { message.set(fragment, offset); offset += fragment.length; }
      }
      fragments = [];
      messageSize = 0;
      if (!closeSent) browser.send(messageOpcode === WS_TEXT ? wsDecoder.decode(message) : message);
      messageOpcode = WS_CONTINUATION;
    }
  })().catch((error) => stop(1011, "Service WebSocket closed", error));
}

function acceptSvcWebSocket(reader, stream, finish, response, handshake, headers) {
  const upstream = response.headers;
  const protocol = upstream.get("sec-websocket-protocol");
  if (response.status !== 101 || upstream.get("upgrade")?.toLowerCase() !== "websocket"
    || !(upstream.get("connection") || "").toLowerCase().split(",").some((name) => name.trim() === "upgrade")
    || upstream.get("sec-websocket-accept") !== handshake.accept || upstream.has("sec-websocket-extensions")
    || (protocol !== null && !handshake.protocols.includes(protocol))) {
    throw new Error("upstream WebSocket rejected the upgrade");
  }
  for (const name of [...headers.keys()]) if (name.startsWith("sec-websocket-")) headers.delete(name);
  if (protocol) headers.set("sec-websocket-protocol", protocol);
  const pair = new WebSocketPair();
  const result = new Response(null, { status: 101, webSocket: pair[0], headers });
  bridgeSvcWebSocket(pair[1], reader, stream, finish);
  return result;
}

class SvcTimeout extends Error {}

export async function proxySvc(request, route, stream, releaseTunnel, meshToken, directUpstream = null) {
  const ws = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const target = requestTarget(new URL(request.url), route, meshToken);
  const headers = requestHeaders(request, route.port, meshToken, directUpstream?.host || "127.0.0.1", directUpstream?.scheme || "http");
  const upload = ws ? null : request.body?.getReader();
  let controller;
  let ended = false;
  let finished = false;
  const end = (error) => {
    if (ended) return;
    ended = true;
    if (error) controller.error(error);
    else controller.close();
  };
  const finish = (error) => {
    if (finished) return;
    finished = true;
    request.signal.removeEventListener("abort", abort);
    void upload?.cancel().catch(() => {});
    end(error);
    try { stream.close(error ? TunnelCloseReason.Reset : TunnelCloseReason.Normal); }
    finally { releaseTunnel(); }
  };
  const abort = () => finish(new Error("client disconnected"));
  const readable = new ReadableStream({ start(targetController) { controller = targetController; } }, { highWaterMark: 0 });
  stream.listen({
    onData: (data) => { if (!ended) controller.enqueue(data); },
    onEnd: () => end(),
    onClose: (reason, detail) => end(reason === TunnelCloseReason.Normal ? undefined : new Error(detail || "tunnel disconnected")),
  });
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });
  const reader = new SvcReader(stream, readable);
  const upstream = ws ? sendWsUpgrade(stream, request, target, headers) : sendHttp(stream, request, target, headers, upload);
  upstream.catch(finish);
  let timer;
  try {
    const response = await Promise.race([
      (async () => {
        for (let attempts = 0; attempts < 10; attempts++) {
          const head = await reader.head();
          if (head.status === 101 || head.status >= 200) return head;
        }
        throw new Error("too many HTTP informational responses");
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new SvcTimeout()), headerTimeoutMs); }),
    ]);
    clearTimeout(timer);
    const resultHeaders = responseHeaders(response.headers, route, target);
    if (ws) return await acceptSvcWebSocket(reader, stream, finish, response, await upstream, resultHeaders);
    if (response.status === 101) throw new Error("unexpected HTTP upgrade");
    if (request.method === "HEAD" || [204, 205, 304].includes(response.status)) {
      const length = response.headers.get("content-length");
      if (length != null && (request.method === "HEAD" || response.status === 304)) resultHeaders.set("content-length", length);
      finish();
      return new Response(null, { status: response.status, headers: resultHeaders });
    }
    const body = readableBody(httpBody(reader, response.headers), finish);
    if (/^text\/html(?:;|$)/i.test(resultHeaders.get("content-type") || "")) {
      return await svcHtmlResponse(body, response.status, resultHeaders, route.prefix);
    }
    return new Response(body, { status: response.status, headers: resultHeaders });
  } catch (error) {
    finish(error);
    return error instanceof SvcTimeout
      ? svcError(504, "等待服务响应超时", "请检查目标服务是否正常运行，然后重试。", { device: route.device, port: route.port })
      : svcError(502, ws ? "WebSocket 连接未建立" : "无法读取服务响应", "请检查服务的协议和端口，然后重试。", { device: route.device, port: route.port });
  } finally {
    clearTimeout(timer);
  }
}

// SSH-only devices: the device is publicly reachable (adding it proved
// the Worker can reach its SSH port), so service traffic goes straight
// to http(s)://<ssh-host>:<service-port> with the same header/cookie/
// location/base rewriting and auth context as the Paseo tunnel path.
// No SSH connection is opened for forwarding.
export function validUpstreamHost(host) {
  const value = String(host || "").trim();
  if (!value || value.length > 253 || /[@/?#\\\s]/.test(value)) return "";
  if (/^\[[0-9a-fA-F:]+\]$/.test(value)) return value.slice(1, -1);
  if (/^[0-9a-fA-F]*:[0-9a-fA-F:]+$/.test(value)) return value; // bare IPv6
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value) ? value : "";
}

export async function proxySvcDirect(request, route, host, scheme, meshToken) {
  const upstreamHost = validUpstreamHost(host);
  if (!upstreamHost) return svcError(502, "SSH 主机地址无效", "该设备的 SSH 主机地址无法用于直连转发，请检查设备配置。", { code: "direct_host_invalid", device: route.device, port: route.port });
  const upstreamScheme = scheme === "https" ? "https" : "http";
  const address = upstreamHost.includes(":") ? `[${upstreamHost}]` : upstreamHost;
  // fetch() to a bare IP is rejected by Cloudflare (error 1003), so
  // speak HTTP over a raw TCP socket and reuse the tunnel proxy
  // (header/cookie/location/base rewriting + WebSocket framing).
  let socket;
  try {
    const { connect } = await import("cloudflare:sockets");
    socket = connect(
      { hostname: upstreamHost, port: route.port },
      { secureTransport: upstreamScheme === "https" ? "on" : "off", allowHalfOpen: false },
    );
    await Promise.race([
      socket.opened,
      new Promise((_, reject) => setTimeout(() => reject(new Error("direct connect timeout")), 10000)),
    ]);
  } catch (error) {
    try { await socket?.close(); } catch { /* already closed */ }
    const message = String(error?.message || error || "");
    if (/timeout/i.test(message)) {
      return svcError(504, "直连服务超时", `连接 ${address}:${route.port} 超时。SSH 设备走公网直连转发，请确认该服务端口已做公网映射且服务正在监听。`, { code: "direct_timeout", device: route.device, port: route.port });
    }
    if (/certificate|tls|ssl|handshake/i.test(message)) {
      return svcError(502, "目标服务证书校验失败", `直连 ${address}:${route.port} 的 HTTPS 证书无法校验（自签或过期证书不受支持）。请为服务配置受信任证书，或改用 HTTP 端口。`, { code: "direct_tls_failed", device: route.device, port: route.port });
    }
    return svcError(502, "无法直连服务端口", `连接 ${address}:${route.port} 失败。SSH 设备走公网直连转发：请确认服务正在监听该端口、端口已做公网映射/防火墙放行，且协议（HTTP/HTTPS）正确。`, { code: "direct_connect_failed", device: route.device, port: route.port });
  }
  const writer = socket.writable.getWriter();
  let pending = 0;
  let consumedWaiters = [];
  const stream = {
    noteConsumed(bytes) {
      pending -= bytes;
      const waiters = consumedWaiters;
      consumedWaiters = [];
      for (const wake of waiters) wake();
    },
    async write(bytes) { await writer.write(bytes); },
    close() { void writer.close().catch(() => {}); void socket.close().catch(() => {}); },
    listen({ onData, onEnd, onClose }) {
      void (async () => {
        const reader = socket.readable.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) { onEnd(); return; }
            if (!value?.length) continue;
            pending += value.length;
            onData(value);
            while (pending > 4 * 1024 * 1024) {
              await new Promise((resolve) => consumedWaiters.push(resolve));
            }
          }
        } catch (error) {
          onClose(TunnelCloseReason.Reset, String(error?.message || error || "direct socket closed"));
        }
      })();
    },
  };
  return proxySvc(request, { ...route, upstreamHost }, stream, () => {}, meshToken, { host: upstreamHost, scheme: upstreamScheme });
}
