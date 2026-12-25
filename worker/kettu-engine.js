// Kettu device-channel engine for paseo-mesh: a hand-written client for
// the Kettu remote protocol (Noise_IK / IKpsk1_25519_AESGCM_SHA256 over
// a relay-joined or direct WebSocket), mirroring the cloud SSH engine's
// API so worker.js dispatch can treat both channels alike.
//
// Protocol facts (from the Kettu relay PROTOCOL.md + pairing payload
// layout, AGPL-3.0 same as this project; implementation written from
// the specification, no upstream code copied):
//   pairing payload = base64url([version][host X25519 pub 32B]
//     [secret/PSK 32B][relay segment?][direct addresses?])
//   relay device join: wss://<relay>/v1/hosts/<host-id>/connect,
//     text {"type":"connect","features":["drain"]} -> {"type":"joined"},
//     then binary Noise messages only (<=64KiB each).
//   channel frame plaintext: [flags][2B BE length][payload][zero pad]
//     flags kind 0=JSON 1=deflate-raw JSON 2=bytes, 0x40 REKEY, 0x80 MORE.
//   hello/welcome JSON, RPC {type:request,id,method,params},
//   terminals.* / fs.* / file.read on the control lane,
//   core:forward / core:ports on a data lane (hello role:"data").
//
// cfg = { hostPub, devicePriv, relay?, relays?, hostId?, direct?,
//         psk? (pairing only), accountToken?, deviceName? } — keys base64.
// accountToken: optional Kettu account / kr1. relay token. Account-mode
// relays (the official relay.kettu.sh) refuse a device join without a
// token from the SAME account as the host (close 4403); the host being
// signed in does not transfer, and the pairing payload carries no token.
// Self-hosted access-key relays and direct routes need no token.
// The transport is injected: createKettuEngine({ dial }) where
// dial(url) -> Promise<{ send(data), close(), onMessage, onClose }>;
// data is string (text) or Uint8Array (binary).

const subtle = crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export function b64ToBytes(s) {
  const clean = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
const concat = (...parts) => {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
};

// ---------- pairing payload ----------
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32Lower(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}
export function parseKettuPairing(input) {
  const text = String(input || "").trim();
  const payload = text.includes("#") ? text.slice(text.indexOf("#") + 1) : text;
  let buf;
  try { buf = b64ToBytes(payload); } catch { return null; }
  if (!buf || buf.length < 65) return null;
  const version = buf[0];
  if (version < 1 || version > 5) return null;
  let off = 1;
  const hostPub = buf.subarray(off, off + 32); off += 32;
  const secret = buf.subarray(off, off + 32); off += 32;
  const relays = [];
  let hostId = "";
  const readStr = () => {
    if (off >= buf.length) throw new Error("short");
    const len = buf[off++];
    if (off + len > buf.length) throw new Error("short");
    const s = td.decode(buf.subarray(off, off + len)); off += len;
    return s;
  };
  try {
    if (version >= 2) {
      if (off + 16 > buf.length) return null;
      hostId = base32Lower(buf.subarray(off, off + 16)); off += 16;
      if (version <= 4) {
        const n = buf[off++];
        if (n > 4) return null;
        for (let i = 0; i < n; i++) relays.push(readStr());
        if (version === 3) off += 32; // cert pin
        if (version === 4) {
          relays.push(readStr());
          const pin = buf[off++];
          if (pin) off += 32;
        }
      } else {
        off++; // flags
        const official = buf[off++];
        for (let i = 0; i < official; i++) relays.push(readStr());
        const own = buf[off++];
        for (let i = 0; i < own; i++) {
          relays.push(readStr());
          const pin = buf[off++];
          if (pin) off += 32;
        }
        const slots = buf[off++];
        off += slots;
      }
    }
    const direct = [];
    while (off < buf.length && direct.length < 16) {
      const host = readStr();
      if (off + 2 > buf.length) break;
      const port = (buf[off] << 8) | buf[off + 1]; off += 2;
      if (host && port) direct.push({ host, port });
    }
    return {
      version,
      hostPub: bytesToB64(hostPub),
      secret: bytesToB64(secret),
      hostId,
      relays: relays.filter(Boolean),
      direct,
    };
  } catch { return null; }
}

// ---------- X25519 helpers (WebCrypto) ----------
const PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
async function importPriv(seed) {
  return subtle.importKey("pkcs8", concat(PKCS8_PREFIX, seed), { name: "X25519" }, false, ["deriveBits"]);
}
async function importPub(raw) {
  return subtle.importKey("raw", raw, { name: "X25519" }, false, []);
}
async function dh(privSeed, pubRaw) {
  const [priv, pub] = await Promise.all([importPriv(privSeed), importPub(pubRaw)]);
  return new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pub }, priv, 256));
}
export async function kettuPublicFromSeed(seedBytes) {
  const base = new Uint8Array(32); base[0] = 9;
  return dh(seedBytes, base);
}
export function kettuGenerateSeed() {
  return crypto.getRandomValues(new Uint8Array(32));
}

// ---------- Noise IK / IKpsk1 initiator ----------
async function sha256(data) { return new Uint8Array(await subtle.digest("SHA-256", data)); }
async function hmac(key, data) {
  const k = await subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", k, data));
}
async function hkdf(ck, ikm, outputs) {
  const temp = await hmac(ck, ikm);
  const outs = [];
  let prev = new Uint8Array(0);
  for (let i = 1; i <= outputs; i++) {
    prev = await hmac(temp, concat(prev, new Uint8Array([i])));
    outs.push(prev);
  }
  return outs;
}
function nonceBytes(n) {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, BigInt(n));
  return out;
}
async function aesGcmEncrypt(key, nonce, plaintext, ad) {
  const k = await subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt"]);
  return new Uint8Array(await subtle.encrypt(
    { name: "AES-GCM", iv: nonceBytes(nonce), additionalData: ad, tagLength: 128 }, k, plaintext));
}
async function aesGcmDecrypt(key, nonce, ciphertext, ad) {
  const k = await subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["decrypt"]);
  return new Uint8Array(await subtle.decrypt(
    { name: "AES-GCM", iv: nonceBytes(nonce), additionalData: ad, tagLength: 128 }, k, ciphertext));
}

class NoiseInitiator {
  constructor({ hostPub, deviceSeed, psk = null }) {
    this.rs = hostPub;
    this.sSeed = deviceSeed;
    this.psk = psk;
    this.h = null; this.ck = null; this.k = null; this.n = 0;
    this.eSeed = null; this.ePub = null; this.sPub = null;
  }
  async mixHash(data) { this.h = await sha256(concat(this.h, data)); }
  async mixKey(ikm) {
    const [ck, k] = await hkdf(this.ck, ikm, 2);
    this.ck = ck; this.k = k; this.n = 0;
  }
  async mixKeyAndHash(ikm) {
    const [ck, tempH, k] = await hkdf(this.ck, ikm, 3);
    this.ck = ck;
    await this.mixHash(tempH);
    this.k = k; this.n = 0;
  }
  async encryptAndHash(plaintext) {
    if (!this.k) { await this.mixHash(plaintext); return plaintext; }
    const ct = await aesGcmEncrypt(this.k, this.n++, plaintext, this.h);
    await this.mixHash(ct);
    return ct;
  }
  async decryptAndHash(ciphertext) {
    if (!this.k) { await this.mixHash(ciphertext); return ciphertext; }
    const pt = await aesGcmDecrypt(this.k, this.n++, ciphertext, this.h);
    await this.mixHash(ciphertext);
    return pt;
  }
  async init() {
    const name = te.encode(this.psk ? "Noise_IKpsk1_25519_AESGCM_SHA256" : "Noise_IK_25519_AESGCM_SHA256");
    this.h = name.length <= 32 ? concat(name, new Uint8Array(32 - name.length)) : await sha256(name);
    this.ck = this.h;
    await this.mixHash(te.encode("kettu-channel/1"));
    await this.mixHash(this.rs); // pre-message <- s
    this.sPub = await kettuPublicFromSeed(this.sSeed);
  }
  async writeMsg1() {
    await this.init();
    this.eSeed = kettuGenerateSeed();
    this.ePub = await kettuPublicFromSeed(this.eSeed);
    await this.mixHash(this.ePub);
    if (this.psk) await this.mixKey(this.ePub);
    await this.mixKey(await dh(this.eSeed, this.rs)); // es
    const encS = await this.encryptAndHash(this.sPub); // s
    await this.mixKey(await dh(this.sSeed, this.rs)); // ss
    if (this.psk) await this.mixKeyAndHash(this.psk); // psk
    const encPayload = await this.encryptAndHash(new Uint8Array(0));
    return concat(this.ePub, encS, encPayload);
  }
  async readMsg2(msg) {
    if (msg.length < 48) throw new Error("kettu handshake reply too short");
    const re = msg.subarray(0, 32);
    await this.mixHash(re);
    if (this.psk) await this.mixKey(re);
    await this.mixKey(await dh(this.eSeed, re)); // ee
    await this.mixKey(await dh(this.sSeed, re)); // se
    await this.decryptAndHash(msg.subarray(32));
    const [sendKey, recvKey] = await hkdf(this.ck, new Uint8Array(0), 2);
    return { sendKey, recvKey, handshakeHash: this.h };
  }
}

// ---------- channel session ----------
const FRAME_MAX = 65519;
function padFrame(flags, payload) {
  const total = 3 + payload.length;
  let size = 256;
  while (size < total && size < 32768) size *= 2;
  if (total > FRAME_MAX) throw new Error("kettu frame too large");
  const frame = new Uint8Array(Math.max(size, total));
  frame[0] = flags;
  frame[1] = (payload.length >> 8) & 0xff;
  frame[2] = payload.length & 0xff;
  frame.set(payload, 3);
  return frame;
}
async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

class KettuSession {
  constructor(transport, keys, { role = "control", deviceName = "paseoTerm" } = {}) {
    this.transport = transport;
    this.sendKey = keys.sendKey; this.recvKey = keys.recvKey;
    this.sendN = 0; this.recvN = 0;
    this.role = role;
    this.deviceName = deviceName;
    this.closed = false;
    this.closeReason = "";
    this.welcome = null;
    this.rpcId = 0;
    this.pending = new Map();
    this.eventHandlers = new Set();
    this.streamHandlers = new Map(); // download stream id -> {onData,onEnd,onCancel}
    this.laneHandlers = new Map(); // data-lane stream id -> handler
    this.nextUploadStream = 1;
    this.nextLaneStream = 1;
    this.recvCount = 0;
    this.ackTimer = null;
    this.sendChain = Promise.resolve();
    this.recvChain = Promise.resolve();
    this.partial = null; // MORE reassembly {kind, chunks, length}
    this.pingTimer = null;
    this.lastRecvAt = Date.now();
    transport.onMessage = (data) => {
      this.lastRecvAt = Date.now();
      if (typeof data === "string") return; // relay text (pong/drain) — ignore
      this.recvChain = this.recvChain.then(() => this.onBinary(new Uint8Array(data))).catch((e) => this.fail(e));
    };
    transport.onClose = (code) => this.fail(new Error(`kettu connection closed (${code || 0})${this.closeReason ? ": " + this.closeReason : ""}`));
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ackTimer) clearTimeout(this.ackTimer);
    for (const [, p] of this.pending) p.reject(error);
    this.pending.clear();
    for (const [, h] of this.laneHandlers) h.onCancel?.(error);
    this.laneHandlers.clear();
    try { this.transport.close(); } catch {}
    this.onFail?.(error);
  }
  close() { this.fail(new Error("kettu session closed")); }
  async sendFrame(flags, payload) {
    const frame = padFrame(flags, payload);
    const run = async () => {
      if (this.closed) throw new Error("kettu session closed");
      const ct = await aesGcmEncrypt(this.sendKey, this.sendN++, frame, new Uint8Array(0));
      this.transport.send(ct);
    };
    this.sendChain = this.sendChain.then(run, run);
    return this.sendChain;
  }
  async sendJson(obj) {
    const bytes = te.encode(JSON.stringify(obj));
    const MAX = 65516;
    if (bytes.length <= MAX) return this.sendFrame(0, bytes);
    for (let off = 0; off < bytes.length; off += MAX) {
      const chunk = bytes.subarray(off, off + MAX);
      await this.sendFrame(off + MAX < bytes.length ? 0x80 : 0, chunk);
    }
  }
  async sendBytes(streamId, data) {
    const head = new Uint8Array(4);
    new DataView(head.buffer).setUint32(0, streamId);
    const MAX = 65512;
    for (let off = 0; off < data.length || off === 0; off += MAX) {
      const chunk = data.subarray(off, Math.min(off + MAX, data.length));
      await this.sendFrame(2, concat(head, chunk));
      if (off + MAX >= data.length) break;
    }
  }
  noteReceived(count) {
    this.recvCount += count;
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (!this.closed) this.sendJson({ type: "ack", received: this.recvCount }).catch(() => {});
    }, 150);
  }
  async onBinary(ct) {
    if (this.closed) return;
    const frame = await aesGcmDecrypt(this.recvKey, this.recvN++, ct, new Uint8Array(0));
    const flags = frame[0];
    const kind = flags & 3;
    const len = (frame[1] << 8) | frame[2];
    const payload = frame.subarray(3, 3 + len);
    if (flags & 0x40) { // REKEY after this frame
      this.recvKey = (await aesGcmEncrypt(this.recvKey, 0xffffffff, new Uint8Array(32), new Uint8Array(0))).subarray(0, 32);
      this.recvN = 0;
    }
    if (kind === 2) {
      const streamId = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
      const data = payload.subarray(4);
      this.noteReceived(data.length);
      const lane = this.laneHandlers.get(streamId);
      if (lane) { lane.onData(data); return; }
      const dl = this.streamHandlers.get(streamId);
      if (dl) dl.onData(data);
      return;
    }
    // JSON (kind 0/1), possibly MORE-framed
    let bytes = payload;
    if (flags & 0x80 || this.partial) {
      if (!this.partial) this.partial = { kind, chunks: [], length: 0 };
      this.partial.chunks.push(new Uint8Array(payload));
      this.partial.length += payload.length;
      if (flags & 0x80) return;
      bytes = concat(...this.partial.chunks);
      kind === 1 || this.partial.kind === 1 ? bytes = await inflateRaw(bytes) : null;
      this.partial = null;
    } else if (kind === 1) {
      bytes = await inflateRaw(bytes);
    }
    const msg = JSON.parse(td.decode(bytes));
    if (msg.type !== "ping" && msg.type !== "pong" && msg.type !== "closing") this.noteReceived(1);
    this.onJson(msg);
  }
  onJson(msg) {
    switch (msg.type) {
      case "ping": this.sendJson({ type: "pong" }).catch(() => {}); return;
      case "pong": return;
      case "closing":
        this.closeReason = String(msg.reason || "");
        this.fail(new Error("kettu host closing: " + this.closeReason));
        return;
      case "welcome":
        this.welcome = msg;
        this.welcomeResolve?.(msg);
        return;
      case "response": {
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); p.resolve(msg.result); }
        return;
      }
      case "error": {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          const err = new Error(msg.error?.message || msg.error?.code || "kettu rpc error");
          err.code = msg.error?.code || "";
          p.reject(err);
        }
        return;
      }
      case "event":
        for (const h of this.eventHandlers) { try { h(msg.event); } catch {} }
        return;
      case "stream.end": {
        const lane = this.laneHandlers.get(msg.stream);
        if (lane) { lane.onEnd?.(); return; }
        const dl = this.streamHandlers.get(msg.stream);
        if (dl) { this.streamHandlers.delete(msg.stream); dl.onEnd?.(); }
        return;
      }
      case "stream.cancel": {
        const lane = this.laneHandlers.get(msg.stream);
        if (lane) { this.laneHandlers.delete(msg.stream); lane.onCancel?.(new Error(msg.error?.message || "stream cancelled")); return; }
        const dl = this.streamHandlers.get(msg.stream);
        if (dl) { this.streamHandlers.delete(msg.stream); dl.onCancel?.(new Error(msg.error?.message || "stream cancelled")); }
        return;
      }
      case "lane.ack": {
        const lane = this.laneHandlers.get(msg.stream);
        if (lane) lane.onAck?.(msg);
        return;
      }
      case "lane.credit": {
        const lane = this.laneHandlers.get(msg.stream);
        if (lane) lane.onCredit?.(msg.addBytes || 0);
        return;
      }
      default:
        for (const h of this.eventHandlers) { try { h(msg); } catch {} }
    }
  }
  async hello({ pairing = false } = {}) {
    const welcomeP = new Promise((resolve, reject) => {
      this.welcomeResolve = resolve;
      this.onFail = reject;
    });
    await this.sendJson({
      type: "hello",
      protocol: { min: 1, max: 4 },
      client: { kind: "web", version: "1.0.0", platform: "Linux" },
      device: { name: this.deviceName, model: "paseoTerm cloud" },
      features: [],
      ...(this.role === "data" ? { role: "data" } : {}),
    });
    const timeoutMs = pairing ? 180000 : 20000;
    const welcome = await Promise.race([
      welcomeP,
      new Promise((_, reject) => setTimeout(() => reject(new Error("kettu welcome timeout")), timeoutMs)),
    ]);
    this.onFail = null;
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastRecvAt > 30000) { this.fail(new Error("kettu keepalive timeout")); return; }
      this.sendJson({ type: "ping" }).catch(() => {});
    }, 10000);
    return welcome;
  }
  rpc(method, params, timeoutMs = 30000) {
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`kettu rpc timeout: ${method}`));
      }, timeoutMs) : null;
      this.pending.set(id, {
        resolve: (v) => { if (timer) clearTimeout(timer); resolve(v); },
        reject: (e) => { if (timer) clearTimeout(timer); reject(e); },
      });
      this.sendJson({ type: "request", id, method, ...(params !== undefined ? { params } : {}) })
        .catch((e) => { this.pending.delete(id); if (timer) clearTimeout(timer); reject(e); });
    });
  }
  // Download a $stream result value into bytes (or stream chunks).
  collectStream(ref, { onChunk = null, maxBytes = 0 } = {}) {
    const streamId = ref.$stream;
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      this.streamHandlers.set(streamId, {
        onData: (data) => {
          total += data.length;
          if (maxBytes && total > maxBytes) {
            this.sendJson({ type: "stream.cancel", stream: streamId }).catch(() => {});
            this.streamHandlers.delete(streamId);
            reject(new Error("kettu stream exceeds limit"));
            return;
          }
          if (onChunk) onChunk(new Uint8Array(data));
          else chunks.push(new Uint8Array(data));
        },
        onEnd: () => resolve(onChunk ? total : concat(...chunks)),
        onCancel: reject,
      });
    });
  }
  // Data-lane stream (core:forward / core:ports). Returns a handle with
  // write/end/cancel; onData/onEnd/onCancel callbacks supplied by caller.
  async openLane(service, meta, { onData, onEnd, onCancel } = {}) {
    const streamId = this.nextLaneStream;
    this.nextLaneStream += 2;
    const INIT_WINDOW = 512 * 1024;
    let credit = 0;
    let ackResolve, ackReject;
    const ackP = new Promise((resolve, reject) => { ackResolve = resolve; ackReject = reject; });
    const writeQueue = [];
    let writing = false;
    const pump = async () => {
      if (writing) return;
      writing = true;
      while (writeQueue.length) {
        const chunk = writeQueue[0];
        if (chunk.length > credit) break;
        writeQueue.shift();
        credit -= chunk.length;
        await this.sendBytes(streamId, chunk).catch(() => {});
      }
      writing = false;
    };
    const handler = {
      onData: (data) => {
        onData?.(new Uint8Array(data));
        // Replenish the host's send window as we consume.
        this.sendJson({ type: "lane.credit", stream: streamId, addBytes: data.length }).catch(() => {});
      },
      onEnd: () => { this.laneHandlers.delete(streamId); onEnd?.(); },
      onCancel: (e) => { ackReject(e); onCancel?.(e); },
      onAck: (msg) => {
        if (msg.ok) { credit = msg.initWindow || INIT_WINDOW; ackResolve(msg); pump(); }
        else ackReject(new Error(msg.error?.message || msg.error?.code || "kettu lane open refused"));
      },
      onCredit: (add) => { credit += add; pump(); },
    };
    this.laneHandlers.set(streamId, handler);
    await this.sendJson({
      type: "lane.open", stream: streamId,
      target: { kind: "core", service },
      initWindow: INIT_WINDOW,
      ...(meta ? { meta } : {}),
    });
    await Promise.race([
      ackP,
      new Promise((_, reject) => setTimeout(() => reject(new Error("kettu lane open timeout")), 20000)),
    ]).catch((e) => { this.laneHandlers.delete(streamId); throw e; });
    return {
      streamId,
      write: (data) => {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        for (let off = 0; off < bytes.length; off += 65512) {
          writeQueue.push(bytes.subarray(off, off + 65512));
        }
        pump();
      },
      end: () => this.sendJson({ type: "stream.end", stream: streamId }).catch(() => {}),
      cancel: () => {
        this.laneHandlers.delete(streamId);
        this.sendJson({ type: "stream.cancel", stream: streamId }).catch(() => {});
      },
    };
  }
}

// Relay close codes (Kettu relay PROTOCOL.md): tell the user which side
// refused and what to do, instead of a bare number.
function relayCloseHint(code) {
  switch (code) {
    case 4401: return ": relay rejected the credential (wrong or reset access key / token)";
    case 4403: return ": account token required or wrong account (official relay needs the Kettu account credential configured on this device; host sign-in alone is not enough)";
    case 4404: return ": host offline (not signed in to this relay, or did not accept in time) — check the device is running Kettu";
    case 4408: return ": relay timed out waiting for the host side to answer";
    case 4429: return ": relay rate limit (too many connections) — wait a minute and retry";
    default: return "";
  }
}

// ---------- engine ----------
export function createKettuEngine({ dial }) {
  async function connect(cfg, { role = "control", pairing = false } = {}) {
    const hostPub = b64ToBytes(cfg.hostPub);
    const deviceSeed = b64ToBytes(cfg.devicePriv);
    const psk = pairing && cfg.psk ? b64ToBytes(cfg.psk) : null;
    const routes = [];
    const relays = (Array.isArray(cfg.relays) && cfg.relays.length ? cfg.relays : [cfg.relay]).filter(Boolean);
    if (cfg.hostId) {
      for (const relay of relays) {
        const origin = String(relay).replace(/\/$/, "");
        routes.push({ kind: "relay", url: origin.replace(/^http/, "ws") + `/v1/hosts/${cfg.hostId}/connect` });
      }
    }
    for (const addr of cfg.direct || []) {
      const host = String(addr.host).includes(":") ? `[${addr.host}]` : addr.host;
      routes.push({ kind: "direct", url: `ws://${host}:${addr.port}/channel` });
    }
    if (!routes.length) throw new Error("kettu: no relay or direct route configured");
    // Race routes like the official client: a pairing link lists the
    // main relay plus regional nodes, and the host may only be signed
    // in to some of them. Sequential tries burn the link's 5-minute
    // TTL on join timeouts; racing reaches the host on whichever
    // route it answers. Losers are closed once one route wins.
    const attempts = routes.map((route) =>
      connectRoute(route, { hostPub, deviceSeed, psk, role, pairing, deviceName: cfg.deviceName, accountToken: cfg.accountToken || "" }));
    try {
      const session = await Promise.any(attempts);
      for (const attempt of attempts) {
        attempt.then((loser) => { if (loser !== session) loser.close(); }).catch(() => {});
      }
      return session;
    } catch (aggregate) {
      const errors = aggregate?.errors || [aggregate];
      // Prefer the most informative failure: a host handshake refusal
      // (expired/used code) over relay join noise.
      throw errors.find((e) => e?.kettuHandshakeDropped) || errors[0] || new Error("kettu connect failed");
    }
  }
  async function connectRoute(route, { hostPub, deviceSeed, psk, role, pairing, deviceName, accountToken = "" }) {
    const transport = await dial(route.url);
    try {
      if (route.kind === "relay") {
        const joined = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("kettu relay join timeout (host offline?)")), 15000);
          transport.onMessage = (data) => {
            if (typeof data !== "string") return;
            try {
              const msg = JSON.parse(data);
              if (msg.type === "joined") { clearTimeout(timer); resolve(); }
            } catch {}
          };
          transport.onClose = (code) => { clearTimeout(timer); reject(new Error(`kettu relay closed (${code || 0})${relayCloseHint(code)}`)); };
        });
        transport.send(JSON.stringify({ type: "connect", features: ["drain"], ...(accountToken ? { token: accountToken } : {}) }));
        await joined;
      }
      const noise = new NoiseInitiator({ hostPub, deviceSeed, psk });
      const msg1 = await noise.writeMsg1();
      const msg2P = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("kettu handshake timeout")), 15000);
        transport.onMessage = (data) => {
          if (typeof data === "string") return;
          clearTimeout(timer);
          resolve(new Uint8Array(data));
        };
        transport.onClose = (code) => {
          clearTimeout(timer);
          // The host drops a handshake whose code/key it does not hold
          // (upstream HandshakeDropped): in pairing that is an expired
          // (5-minute TTL) or already-used link; on reconnect the device
          // key is no longer registered on the host. A relay close code
          // (4404 offline, 4408 timeout, ...) propagates instead when the
          // relay itself ended the pair.
          const err = new Error(code && code !== 1000
            ? `kettu handshake closed (${code})${relayCloseHint(code)}`
            : pairing
              ? "kettu pairing refused by host: the pairing link has expired (5-minute TTL) or was already used — run `kettu pair -y` again on the device (without -y the device terminal asks to approve — confirm there) and save the new link promptly"
              : "kettu handshake refused by host: this device key is not registered on the host (removed there?) — re-pair with a fresh `kettu pair` link");
          err.kettuHandshakeDropped = true;
          reject(err);
        };
      });
      transport.send(msg1);
      const keys = await noise.readMsg2(await msg2P);
      const session = new KettuSession(transport, keys, { role, deviceName });
      await session.hello({ pairing });
      return session;
    } catch (e) {
      try { transport.close(); } catch {}
      throw e;
    }
  }

  async function withSession(cfg, fn, timeoutMs = 0) {
    const session = await connect(cfg);
    try {
      const work = fn(session);
      if (!timeoutMs) return await work;
      return await Promise.race([
        work,
        new Promise((_, reject) => setTimeout(() => reject(new Error("kettu operation timeout")), timeoutMs)),
      ]);
    } finally { session.close(); }
  }


  async function createTerminal(session, home, cols, rows) {
    try {
      return await session.rpc("terminals.create", { projectPath: home, cols, rows }, 20000);
    } catch (e) {
      if (!/known project/i.test(e.message || "")) throw e;
      await session.rpc("projects.add", { path: home }, 20000);
      return session.rpc("terminals.create", { projectPath: home, cols, rows }, 20000);
    }
  }

  // Terminal-backed exec: Kettu has no exec RPC, so run the command in a
  // throwaway terminal and read until a random sentinel line reports the
  // exit code. Output is ANSI-stripped; stderr merges into stdout (the
  // PTY cannot separate them).
  async function exec(cfg, command, timeoutMs = 0, signal = undefined, onChunk = undefined) {
    const started = Date.now();
    let session = null;
    try {
      session = await connect(cfg);
      const roots = await session.rpc("fs.roots", undefined, 15000).catch(() => null);
      const home = roots?.home || cfg.home || "/";
      const term = await createTerminal(session, home, 200, 50);
      const token = Math.random().toString(36).slice(2, 10);
      const beginMark = `__MESH_BEGIN_${token}__`;
      const endMark = `__MESH_END_${token}__`;
      let buffer = "";
      let acked = 0;
      const done = new Promise((resolve) => {
        session.eventHandlers.add((event) => {
          if (event?.type !== "terminal.data" || event.id !== term.id) return;
          buffer += event.data || "";
          acked += (event.data || "").length;
          if (acked > 4000) {
            session.rpc("terminals.ack", { id: term.id, chars: acked }, 5000).catch(() => {});
            acked = 0;
          }
          if (onChunk) { try { onChunk("stdout", event.data || ""); } catch {} }
          const m = new RegExp(endMark + ":(\\d+)").exec(stripAnsi(buffer));
          // The echoed input line also contains the end mark; the real
          // one is preceded by a newline at line start (or CR).
          if (m && buffer.indexOf(endMark) !== buffer.lastIndexOf(endMark)) resolve(Number(m[1]));
        });
      });
      const attach = await session.rpc("terminals.attach", { id: term.id }, 20000);
      if (attach?.replay) buffer += attach.replay;
      // Wait briefly for the shell prompt, then type the wrapped command.
      await new Promise((r) => setTimeout(r, 350));
      const wrapped = `echo ${beginMark}; { ${command}\n} 2>&1; echo ${endMark}:$?\r`;
      await session.rpc("terminals.input", { id: term.id, data: wrapped }, 10000);
      const limit = timeoutMs > 0 ? timeoutMs : 1800000;
      let timer = null, abortTimer = null;
      const exitCode = await Promise.race([
        done,
        new Promise((resolve) => { timer = setTimeout(() => resolve(-2), limit); }),
        new Promise((resolve) => {
          if (!signal) return;
          abortTimer = setInterval(() => { if (signal.aborted) resolve(-3); }, 200);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (abortTimer) clearInterval(abortTimer);
      await session.rpc("terminals.kill", { id: term.id }, 5000).catch(() => {});
      const text = stripAnsi(buffer);
      const beginAt = text.lastIndexOf(beginMark);
      const endAt = text.lastIndexOf(endMark);
      let stdout = "";
      if (beginAt >= 0 && endAt > beginAt) {
        stdout = text.slice(beginAt + beginMark.length, endAt).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      }
      if (exitCode === -2) return { exitCode: -1, stdout, stderr: "", error: "exec timed out", timedOut: true, durationMs: Date.now() - started };
      if (exitCode === -3) return { exitCode: -1, stdout, stderr: "", error: "aborted", aborted: true, durationMs: Date.now() - started };
      return { exitCode, stdout, stderr: "", durationMs: Date.now() - started };
    } catch (e) {
      return { exitCode: -1, stdout: "", stderr: "", error: String(e?.message || e), durationMs: Date.now() - started };
    } finally { session?.close(); }
  }

  async function openTerminal(cfg, { cols = 80, rows = 24, onData, onClose } = {}) {
    const session = await connect(cfg);
    const roots = await session.rpc("fs.roots", undefined, 15000).catch(() => null);
    const home = roots?.home || cfg.home || "/";
    const term = await createTerminal(session, home, cols, rows);
    let acked = 0;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      session.rpc("terminals.kill", { id: term.id }, 5000).catch(() => {}).finally(() => session.close());
    };
    session.eventHandlers.add((event) => {
      if (event?.id !== term.id) return;
      if (event.type === "terminal.data") {
        acked += (event.data || "").length;
        if (acked > 4000) {
          session.rpc("terminals.ack", { id: term.id, chars: acked }, 5000).catch(() => {});
          acked = 0;
        }
        onData?.(event.data || "");
      } else if (event.type === "terminal.removed") {
        if (!closed) { closed = true; onClose?.(); session.close(); }
      }
    });
    session.onFail = () => { if (!closed) { closed = true; onClose?.(); } };
    const attach = await session.rpc("terminals.attach", { id: term.id }, 20000);
    if (attach?.replay) onData?.(attach.replay);
    return {
      id: term.id,
      home,
      write: (data) => session.rpc("terminals.input", { id: term.id, data: String(data) }, 10000).catch(() => {}),
      input: (data) => session.rpc("terminals.input", { id: term.id, data: String(data) }, 10000).catch(() => {}),
      resize: (c, r) => session.rpc("terminals.resize", { id: term.id, cols: c, rows: r }, 10000).catch(() => {}),
      close,
    };
  }

  const fsHome = (cfg, timeoutMs) => withSession(cfg, async (s) => {
    const roots = await s.rpc("fs.roots", undefined, 15000);
    return { home: roots?.home || "", sep: roots?.sep || "/" };
  }, timeoutMs);
  const fsList = (cfg, path, timeoutMs) => withSession(cfg, async (s) => {
    const r = await s.rpc("fs.listDir", { path, includeHidden: true }, 30000);
    return {
      path: r.path || path,
      entries: (r.entries || []).map((e) => ({
        name: e.name,
        type: (e.kind === "dir" || e.targetKind === "dir") ? "directory" : "file",
        size: e.size || 0,
        mtime: e.mtimeMs ? Math.floor(e.mtimeMs / 1000) : 0,
      })),
    };
  }, timeoutMs);
  const fsRead = (cfg, path, maxBytes, timeoutMs) => withSession(cfg, async (s) => {
    const r = await s.rpc("file.read", { path }, 30000);
    if (r.kind !== "granted") throw new Error(`kettu file.read: ${r.kind}`);
    const size = r.size || 0;
    const bytes = await s.collectStream(r.bytes, { maxBytes: Math.max(maxBytes || 0, size) || undefined });
    const capped = maxBytes && bytes.length > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
    return { bytes: capped, size, truncated: capped.length < size };
  }, timeoutMs);
  const fsReadStream = (cfg, path, onChunk, timeoutMs, _limit) => withSession(cfg, async (s) => {
    const r = await s.rpc("file.read", { path }, 30000);
    if (r.kind !== "granted") throw new Error(`kettu file.read: ${r.kind}`);
    const total = await s.collectStream(r.bytes, { onChunk });
    return { size: r.size || total };
  }, timeoutMs);
  async function fsWrite(cfg, path, bytes, overwrite, timeoutMs) {
    // fs.write is text-only; binary goes through a terminal base64 pipe.
    const text = tryDecodeUtf8(bytes);
    if (text !== null) {
      return withSession(cfg, async (s) => {
        if (!overwrite) {
          const existing = await s.rpc("fs.stat", { path }, 15000).catch(() => null);
          if (existing) throw new Error("file exists: " + path);
        }
        const r = await s.rpc("fs.write", { path, text, version: null }, 60000);
        return { size: r.size ?? bytes.length };
      }, timeoutMs);
    }
    const b64 = bytesToB64(bytes);
    const quoted = "'" + path.replace(/'/g, "'\\''") + "'";
    const guard = overwrite ? "" : `test ! -e ${quoted} || { echo EXISTS; exit 17; }; `;
    const r = await exec(cfg, `${guard}printf %s ${shellQuote(b64)} | base64 -d > ${quoted}`, timeoutMs || 180000);
    if (r.exitCode !== 0) throw new Error(r.stdout?.includes("EXISTS") ? "file exists: " + path : (r.error || `kettu write failed (${r.exitCode})`));
    return { size: bytes.length };
  }
  const fsWriteStream = async (cfg, path, size, producer, overwrite, timeoutMs) => {
    const chunks = [];
    let total = 0;
    for await (const chunk of producer()) { chunks.push(chunk); total += chunk.length; }
    const bytes = concat(...chunks.map((c) => c instanceof Uint8Array ? c : new Uint8Array(c)));
    await fsWrite(cfg, path, bytes, overwrite, timeoutMs);
    return { size: total };
  };
  const fsMkdir = (cfg, path, timeoutMs) => withSession(cfg, async (s) => {
    await s.rpc("fs.mkdir", { path }, 15000);
    return {};
  }, timeoutMs);
  const fsRemove = (cfg, path, _isDir, timeoutMs) => withSession(cfg, async (s) => {
    await s.rpc("fs.delete", { paths: [path], permanently: true }, 30000);
    return {};
  }, timeoutMs);
  const fsRename = (cfg, from, to, timeoutMs) => withSession(cfg, async (s) => {
    await s.rpc("fs.rename", { from, to }, 15000);
    return {};
  }, timeoutMs);
  const upload = async (cfg, remotePath, data, timeoutMs) => {
    await fsWrite(cfg, remotePath, data, true, timeoutMs);
  };

  // Service forwarding over the data lane. Caller supplies byte sinks.
  async function forward(cfg, port, { onData, onEnd, onCancel } = {}) {
    const session = await connect(cfg, { role: "data" });
    try {
      const lane = await session.openLane("forward", { host: "127.0.0.1", port }, {
        onData,
        onEnd: () => { onEnd?.(); session.close(); },
        onCancel: (e) => { onCancel?.(e); session.close(); },
      });
      return {
        write: lane.write,
        end: lane.end,
        cancel: () => { lane.cancel(); session.close(); },
      };
    } catch (e) { session.close(); throw e; }
  }
  async function ports(cfg) {
    const session = await connect(cfg, { role: "data" });
    try {
      const chunks = [];
      await new Promise(async (resolve, reject) => {
        try {
          const lane = await session.openLane("ports", null, {
            onData: (d) => chunks.push(d),
            onEnd: resolve,
            onCancel: reject,
          });
          lane.end();
        } catch (e) { reject(e); }
      });
      const text = td.decode(concat(...chunks));
      const list = JSON.parse(text || "[]");
      return Array.isArray(list) ? list : [];
    } finally { session.close(); }
  }
  async function probe(cfg) {
    const session = await connect(cfg);
    try {
      const roots = await session.rpc("fs.roots", undefined, 15000).catch(() => null);
      return { ok: true, welcome: session.welcome, home: roots?.home || "" };
    } finally { session.close(); }
  }
  async function pair(cfg) {
    const session = await connect(cfg, { pairing: true });
    try {
      return { ok: true, welcome: session.welcome };
    } finally { session.close(); }
  }

  return { connect, exec, openTerminal, fsHome, fsList, fsRead, fsReadStream, fsWrite, fsWriteStream, fsMkdir, fsRemove, fsRename, upload, forward, ports, probe, pair };
}

function stripAnsi(text) {
  return String(text || "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}
function tryDecodeUtf8(bytes) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch { return null; }
}
function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
