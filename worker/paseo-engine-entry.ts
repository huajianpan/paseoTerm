// paseo-engine-entry.ts — minimal Paseo relay client for Cloudflare
// Workers / Durable Objects: serves Paseo peers DIRECTLY from the room,
// no adapter process anywhere.
//
// Vendored + hand-reduced from getpaseo/paseo v0.17.3 (ISC-style licensed
// upstream; see paseo-direct-analysis.md for the full protocol audit):
//   - Noise_NK_25519_ChaChaPoly_SHA256 initiator (packages/relay/src/noise)
//   - protected record framing (packages/relay/src/protected-records.ts)
//   - secure channel (packages/relay/src/secure-channel.ts +
//     encrypted-channel.ts + crypto.ts): protected Noise mode preferred,
//     legacy NaCl box mode as fallback for daemons whose e2ee_ready omits
//     `protected` (older daemons, e.g. @home) — mirroring the official
//     client. A present-but-invalid `protected` field never falls back.
//     binaryCiphertext is NOT offered in either mode, so every record
//     travels as a base64 WebSocket TEXT frame.
//   - the session subset mesh needs (packages/protocol/src/messages.ts):
//     hello/server_info, agent create/send/wait/timeline, terminals,
//     file explorer + fs.file.write + fs.entry.* + directory suggestions.
// The upstream DaemonClient + zod protocol package are deliberately NOT
// bundled (8373 lines would blow the free-tier size budget); every request
// below is a hand-written literal of the same wire shapes.
//
// Credential note: the only secret material here is the pairing offer's
// daemon public key + serverId + relay endpoint. There is NO client-side
// secret in the Paseo protocol (Noise NK initiator is anonymous); the
// offer itself is the bearer credential and is stored AES-GCM-encrypted
// in D1 by the worker, decrypted only inside the DO per connection.

import { x25519 } from "@noble/curves/ed25519.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hsalsa, xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";

// ---------------------------------------------------------------------------
// base64 (standard alphabet, as used by the relay envelopes and records)
// ---------------------------------------------------------------------------
export function b64encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
}
export function b64decode(s: string): Uint8Array {
  const bin = atob(String(s || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function inlineFileReadError(file: any, maxBytes?: number): Error {
  const error: any = new Error("file is binary or too large to read inline");
  const size = typeof file?.size === "number" && Number.isFinite(file.size) ? file.size : undefined;
  error.code = size !== undefined && Number.isFinite(maxBytes) && size > maxBytes ? "file_too_large" : "file_binary";
  if (size !== undefined) error.size = size;
  if (Number.isFinite(maxBytes)) error.maxBytes = maxBytes;
  return error;
}
function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

// ---------------------------------------------------------------------------
// Noise_NK_25519_ChaChaPoly_SHA256 (Noise rev 34) — initiator only.
// Ported from upstream packages/relay/src/noise/{cipher-state,symmetric-state,
// index}.ts; the token machine executes NK exactly as specified:
//   NK:  <- s  ...  -> e, es  <- e, ee
// ---------------------------------------------------------------------------
const NOISE_TAG_BYTES = 16;
const NOISE_MAX_MESSAGE_BYTES = 65535;
const MAX_NONCE = (1n << 64n) - 1n;
export class NoiseProtocolError extends Error {
  constructor(message: string) { super(message); this.name = "NoiseProtocolError"; }
}
function encodeNoiseNonce(n: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  let v = n;
  for (let i = 4; i < 12; i++) { nonce[i] = Number(v & 0xffn); v >>= 8n; }
  return nonce;
}
class CipherState {
  private k: Uint8Array | null = null;
  private n = 0n;
  initializeKey(key: Uint8Array | null, nonce = 0n): void { this.k = key; this.n = nonce; }
  hasKey(): boolean { return this.k !== null; }
  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.k === null) return plaintext;
    if (this.n === MAX_NONCE) throw new NoiseProtocolError("nonce exhausted");
    const nonce = encodeNoiseNonce(this.n);
    this.n += 1n;
    return chacha20poly1305(this.k, nonce, ad).encrypt(plaintext);
  }
  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.k === null) return ciphertext;
    if (this.n === MAX_NONCE) throw new NoiseProtocolError("nonce exhausted");
    let pt: Uint8Array;
    try { pt = chacha20poly1305(this.k, encodeNoiseNonce(this.n), ad).decrypt(ciphertext); }
    catch { throw new NoiseProtocolError("authentication failed"); }
    this.n += 1n; // only a successful authentication advances the counter
    return pt;
  }
  clear(): void { this.k?.fill(0); this.k = null; this.n = MAX_NONCE; }
}
const HASHLEN = 32;
const EMPTY_BYTES = new Uint8Array(0);
function hkdf2(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const tempKey = hmac(sha256, chainingKey, ikm);
  const o1 = hmac(sha256, tempKey, new Uint8Array([0x01]));
  const o2 = hmac(sha256, tempKey, concatBytes(o1, new Uint8Array([0x02])));
  tempKey.fill(0);
  return [o1, o2];
}
class SymmetricState {
  readonly cipher = new CipherState();
  private ck: Uint8Array;
  private h: Uint8Array;
  constructor(protocolName: string) {
    const name = new TextEncoder().encode(protocolName);
    if (name.byteLength <= HASHLEN) { this.h = new Uint8Array(HASHLEN); this.h.set(name); }
    else this.h = sha256(name);
    this.ck = this.h.slice();
    this.cipher.initializeKey(null);
  }
  mixKey(ikm: Uint8Array): void {
    const [ck, tempK] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cipher.initializeKey(tempK);
  }
  mixHash(data: Uint8Array): void { this.h = sha256(concatBytes(this.h, data)); }
  encryptAndHash(pt: Uint8Array): Uint8Array {
    const ct = this.cipher.encryptWithAd(this.h, pt);
    this.mixHash(ct);
    return ct;
  }
  decryptAndHash(ct: Uint8Array): Uint8Array {
    const pt = this.cipher.decryptWithAd(this.h, ct);
    this.mixHash(ct);
    return pt;
  }
  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, EMPTY_BYTES);
    const c1 = new CipherState(); const c2 = new CipherState();
    c1.initializeKey(k1); c2.initializeKey(k2);
    this.ck.fill(0);
    this.cipher.clear();
    return [c1, c2];
  }
}
interface NoiseKeyPair { publicKey: Uint8Array; secretKey: Uint8Array }
function generateNoiseKeyPair(): NoiseKeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}
const NK_TOKENS: ReadonlyArray<ReadonlyArray<"e" | "es" | "ee">> = [["e", "es"], ["e", "ee"]];
class NoiseInitiator {
  private readonly symmetric = new SymmetricState("Noise_NK_25519_ChaChaPoly_SHA256");
  private readonly rs: Uint8Array;
  private e: NoiseKeyPair | null = null;
  private re: Uint8Array | null = null;
  private messageIndex = 0;
  private finished = false;
  constructor(remoteStatic: Uint8Array, prologue: Uint8Array) {
    if (remoteStatic.byteLength !== 32) throw new NoiseProtocolError("remote static key must be 32 bytes");
    this.rs = remoteStatic;
    this.symmetric.mixHash(prologue);
    this.symmetric.mixHash(remoteStatic); // pre-message "<- s"
  }
  writeMessage(payload: Uint8Array): Uint8Array {
    if (this.messageIndex !== 0 || this.finished) throw new NoiseProtocolError("handshake message out of turn");
    if (!this.e) this.e = generateNoiseKeyPair();
    const parts: Uint8Array[] = [this.e.publicKey];
    this.symmetric.mixHash(this.e.publicKey);
    this.mixDh(this.e, this.rs); // es
    parts.push(this.symmetric.encryptAndHash(payload));
    const message = concatBytes(...parts);
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) throw new NoiseProtocolError("handshake message too large");
    this.messageIndex += 1;
    return message;
  }
  readMessage(message: Uint8Array): Uint8Array {
    if (this.messageIndex !== 1 || this.finished) throw new NoiseProtocolError("handshake message out of turn");
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) throw new NoiseProtocolError("handshake message too large");
    if (message.byteLength < 32) throw new NoiseProtocolError("handshake message truncated");
    this.re = message.slice(0, 32);
    this.symmetric.mixHash(this.re);
    this.mixDh(this.e!, this.re); // ee (initiator: e x re)
    const payload = this.symmetric.decryptAndHash(message.slice(32));
    this.messageIndex += 1;
    return payload;
  }
  isComplete(): boolean { return this.messageIndex >= NK_TOKENS.length; }
  split(): { send: CipherState; receive: CipherState } {
    if (!this.isComplete()) throw new NoiseProtocolError("handshake incomplete");
    if (this.finished) throw new NoiseProtocolError("handshake already split");
    this.finished = true;
    const [c1, c2] = this.symmetric.split();
    this.e?.secretKey.fill(0);
    this.e = null;
    return { send: c1, receive: c2 };
  }
  private mixDh(local: NoiseKeyPair, remote: Uint8Array): void {
    let shared: Uint8Array;
    try { shared = x25519.getSharedSecret(local.secretKey, remote); }
    catch { throw new NoiseProtocolError("invalid DH public key"); }
    let acc = 0;
    for (const b of shared) acc |= b;
    if (acc === 0) { shared.fill(0); throw new NoiseProtocolError("invalid DH public key"); }
    this.symmetric.mixKey(shared);
    shared.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Protected record framing — ported from upstream protected-records.ts.
//   chunk plaintext = kind(1) || flags(1) || totalLength(u32 BE) || data
//   wire record     = per chunk: ciphertextLength(u16 BE) || ciphertext
// ---------------------------------------------------------------------------
const KIND_TEXT = 0x00;
const KIND_BINARY = 0x01;
const FLAG_FIRST = 0x01;
const FLAG_FINAL = 0x02;
const HEADER_BYTES = 6;
const MAX_CHUNK_DATA_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES - HEADER_BYTES;
function chunkCount(frameBytes: number): number {
  return Math.max(1, Math.ceil(frameBytes / MAX_CHUNK_DATA_BYTES));
}
export function protectedRecordByteLength(frameBytes: number): number {
  return frameBytes + chunkCount(frameBytes) * (2 + HEADER_BYTES + NOISE_TAG_BYTES);
}
function writeU16(t: Uint8Array, off: number, v: number): void {
  t[off] = (v >>> 8) & 0xff; t[off + 1] = v & 0xff;
}
function readU16(s: Uint8Array, off: number): number { return (s[off] << 8) | s[off + 1]; }
function writeU32(t: Uint8Array, off: number, v: number): void {
  t[off] = (v >>> 24) & 0xff; t[off + 1] = (v >>> 16) & 0xff;
  t[off + 2] = (v >>> 8) & 0xff; t[off + 3] = v & 0xff;
}
function readU32(s: Uint8Array, off: number): number {
  return ((s[off] << 24) >>> 0) + (s[off + 1] << 16) + (s[off + 2] << 8) + s[off + 3];
}
const EMPTY_AD = new Uint8Array(0);
export function encodeProtectedRecord(kind: "text" | "binary", frame: Uint8Array, sender: CipherState): Uint8Array {
  const chunks = chunkCount(frame.byteLength);
  const out = new Uint8Array(protectedRecordByteLength(frame.byteLength));
  let offset = 0;
  for (let index = 0; index < chunks; index++) {
    const start = index * MAX_CHUNK_DATA_BYTES;
    const data = frame.subarray(start, Math.min(frame.byteLength, start + MAX_CHUNK_DATA_BYTES));
    const plaintext = new Uint8Array(HEADER_BYTES + data.byteLength);
    plaintext[0] = kind === "text" ? KIND_TEXT : KIND_BINARY;
    plaintext[1] = (index === 0 ? FLAG_FIRST : 0) | (index === chunks - 1 ? FLAG_FINAL : 0);
    writeU32(plaintext, 2, frame.byteLength);
    plaintext.set(data, HEADER_BYTES);
    const ciphertext = sender.encryptWithAd(EMPTY_AD, plaintext);
    writeU16(out, offset, ciphertext.byteLength);
    out.set(ciphertext, offset + 2);
    offset += 2 + ciphertext.byteLength;
  }
  return out;
}
export interface DecodedFrame { kind: "text" | "binary"; data: Uint8Array }
export function decodeProtectedRecord(record: Uint8Array, receiver: CipherState): DecodedFrame {
  let offset = 0;
  let kind: "text" | "binary" | null = null;
  let totalLength = -1;
  let expectedChunks = 0;
  let frame: Uint8Array | null = null;
  let written = 0;
  let index = 0;
  while (offset < record.byteLength) {
    if (frame !== null && index >= expectedChunks) throw new NoiseProtocolError("unexpected chunk after final");
    if (record.byteLength - offset < 2) throw new NoiseProtocolError("record truncated");
    const ciphertextLength = readU16(record, offset);
    const start = offset + 2;
    if (ciphertextLength < NOISE_TAG_BYTES + HEADER_BYTES || ciphertextLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new NoiseProtocolError("invalid chunk length");
    }
    if (record.byteLength - start < ciphertextLength) throw new NoiseProtocolError("record truncated");
    const plaintext = receiver.decryptWithAd(EMPTY_AD, record.subarray(start, start + ciphertextLength));
    offset = start + ciphertextLength;
    const chunkKind = plaintext[0] === KIND_TEXT ? "text" : plaintext[0] === KIND_BINARY ? "binary" : null;
    if (chunkKind === null) throw new NoiseProtocolError("invalid frame kind");
    const flags = plaintext[1];
    if ((flags & ~(FLAG_FIRST | FLAG_FINAL)) !== 0) throw new NoiseProtocolError("reserved flag set");
    const isFirst = (flags & FLAG_FIRST) !== 0;
    const isFinal = (flags & FLAG_FINAL) !== 0;
    const chunkTotal = readU32(plaintext, 2);
    const data = plaintext.subarray(HEADER_BYTES);
    if (index === 0) {
      if (!isFirst) throw new NoiseProtocolError("record does not start with FIRST");
      if (protectedRecordByteLength(chunkTotal) !== record.byteLength) throw new NoiseProtocolError("record length mismatch");
      kind = chunkKind; totalLength = chunkTotal;
      expectedChunks = chunkCount(chunkTotal);
      frame = new Uint8Array(chunkTotal);
    } else {
      if (isFirst) throw new NoiseProtocolError("FIRST repeated inside record");
      if (chunkKind !== kind) throw new NoiseProtocolError("frame kind changed inside record");
      if (chunkTotal !== totalLength) throw new NoiseProtocolError("frame length changed inside record");
    }
    const isLastExpected = index === expectedChunks - 1;
    if (isFinal !== isLastExpected) throw new NoiseProtocolError("FINAL flag mismatch");
    const expectedData = isLastExpected ? totalLength - index * MAX_CHUNK_DATA_BYTES : MAX_CHUNK_DATA_BYTES;
    if (data.byteLength !== expectedData) throw new NoiseProtocolError("chunk size mismatch");
    frame!.set(data, written);
    written += data.byteLength;
    index += 1;
  }
  if (frame === null || index !== expectedChunks || written !== totalLength) throw new NoiseProtocolError("record incomplete");
  return { kind: kind!, data: frame };
}

// ---------------------------------------------------------------------------
// Legacy e2ee (upstream packages/relay/src/crypto.ts + encrypted-channel.ts):
// the pre-protected construction, kept by the official client as the
// fallback for daemons whose e2ee_ready carries no `protected` envelope.
//   shared key = nacl.box.before(daemonStaticPublic, clientEphemeralSecret)
//              = HSalsa20(X25519 DH, zero nonce, sigma "expand 32-byte k")
//   per message: XSalsa20-Poly1305 (nacl.box.after) under a fresh random
//   24-byte nonce; wire bundle = nonce || ciphertext (plaintext + 40
//   bytes), base64'd into a WebSocket TEXT frame (binaryCiphertext is
//   never offered). No replay protection, no record counters — that is
//   exactly why protected is preferred whenever the daemon offers it.
// Frame kind is not carried on the wire in legacy mode; like upstream's
// decodeLegacyPlaintext, the receiver infers it from the plaintext —
// with one refinement upstream's string/ArrayBuffer packaging gets for
// free from its downstream dispatch: a text frame must be a JSON
// object (first non-whitespace byte "{"), because the binary protocols
// (terminal/file opcodes) routinely carry payloads that are valid
// UTF-8 by accident, and calling those "text" loses them to a failing
// JSON.parse downstream (observed live against daemon 0.12.0: every
// terminal frame dropped, zero streamed bytes).
// ---------------------------------------------------------------------------
const LEGACY_NONCE_BYTES = 24;
export const LEGACY_BUNDLE_OVERHEAD_BYTES = 40; // 24 nonce + 16 Poly1305 tag

export function legacyEncryptedWireByteLength(plaintextBytes: number): number {
  return 4 * Math.ceil((plaintextBytes + LEGACY_BUNDLE_OVERHEAD_BYTES) / 3);
}

function u32WordsFromBytesLE(bytes: Uint8Array): Uint32Array {
  const out = new Uint32Array(Math.ceil(bytes.byteLength / 4));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i++) out[i] = dv.getUint32(i * 4, true);
  return out;
}
function bytesFromU32WordsLE(words: Uint32Array): Uint8Array {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) dv.setUint32(i * 4, words[i], true);
  return out;
}

// nacl.box.before: X25519 DH, reject the all-zero result (small-order
// peer keys), then HSalsa20 with a zero nonce under the Salsa sigma.
export function deriveLegacySharedKey(daemonPublicKey: Uint8Array, ephemeralSecretKey: Uint8Array): Uint8Array {
  if (daemonPublicKey.byteLength !== 32 || ephemeralSecretKey.byteLength !== 32) {
    throw new NoiseProtocolError("invalid DH key length");
  }
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(ephemeralSecretKey, daemonPublicKey);
  } catch {
    throw new NoiseProtocolError("invalid DH public key");
  }
  let acc = 0;
  for (const b of shared) acc |= b;
  if (acc === 0) {
    shared.fill(0);
    throw new NoiseProtocolError("invalid DH public key");
  }
  const sigma = u32WordsFromBytesLE(new TextEncoder().encode("expand 32-byte k"));
  const out = new Uint32Array(8);
  hsalsa(sigma, u32WordsFromBytesLE(shared), new Uint32Array(4), out);
  shared.fill(0);
  return bytesFromU32WordsLE(out);
}

export function legacyEncryptBundle(sharedKey: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = new Uint8Array(LEGACY_NONCE_BYTES);
  crypto.getRandomValues(nonce);
  const ct = xsalsa20poly1305(sharedKey, nonce).encrypt(plaintext);
  const out = new Uint8Array(nonce.byteLength + ct.byteLength);
  out.set(nonce, 0);
  out.set(ct, nonce.byteLength);
  return out;
}

export function legacyDecryptBundle(sharedKey: Uint8Array, bundle: Uint8Array): Uint8Array {
  if (bundle.byteLength < LEGACY_NONCE_BYTES + NOISE_TAG_BYTES) {
    throw new NoiseProtocolError("legacy bundle too short");
  }
  const nonce = bundle.subarray(0, LEGACY_NONCE_BYTES);
  const ct = bundle.subarray(LEGACY_NONCE_BYTES);
  try {
    return xsalsa20poly1305(sharedKey, nonce).decrypt(ct);
  } catch {
    throw new NoiseProtocolError("legacy decryption failed");
  }
}

// ---------------------------------------------------------------------------
// Socket abstraction. The host (DO or Node test) supplies openSocket(url)
// resolving to this minimal text-frame socket. binaryCiphertext is never
// negotiated, so the wire carries TEXT frames only: plaintext handshake
// JSON first, then base64 protected records.
// ---------------------------------------------------------------------------
export interface PaseoSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
  onError(cb: (err: unknown) => void): void;
  // Bytes handed to send() but not yet transmitted to the network,
  // when the host socket can report it (workerd WebSocket.bufferedAmount
  // since v1.20261117.1, the Node ws package). Return -1 (or leave the
  // method undefined) when the runtime cannot report it; bulk senders
  // then fall back to rate pacing (see UploadPacer).
  bufferedAmount?: () => number;
}
export type OpenSocket = (url: string) => Promise<PaseoSocket>;

const NOISE_PROLOGUE = new TextEncoder().encode("paseo-relay-e2ee/1");
const HANDSHAKE_RETRY_MS = 1000;

// Secure channel (client side), reduced from upstream secure-channel.ts:
// protected Noise mode is preferred; when the daemon's e2ee_ready omits
// `protected` entirely (an older daemon), the channel falls back to the
// legacy NaCl box mode — the official client's negotiation exactly. A
// present-but-invalid `protected` field NEVER falls back (it fails the
// handshake), and a daemon that selects an unoffered parameter fails too.
export class SecureChannel {
  private state: "handshaking" | "open" | "closed" = "handshaking";
  private mode: "protected" | "legacy" | null = null;
  private sender: CipherState | null = null;
  private receiver: CipherState | null = null;
  private legacyKey: Uint8Array | null = null;
  private legacySecret: Uint8Array | null = null;
  private pendingSends: Array<string | Uint8Array> = [];
  private openCbs: Array<() => void> = [];
  private closeCbs: Array<() => void> = [];
  private closeNotified = false;
  onFrame: ((frame: DecodedFrame) => void) | null = null;
  onError: ((err: Error) => void) | null = null;

  constructor(private socket: PaseoSocket, daemonPublicKeyB64: string) {
    const daemonPublicKey = b64decode(daemonPublicKeyB64);
    if (daemonPublicKey.byteLength !== 32) throw new NoiseProtocolError("daemon public key must be 32 bytes");
    // The legacy ephemeral public key rides in the hello envelope
    // (upstream does the same): on the protected path it is compat input
    // only, but its secret is retained until the mode is decided — if
    // the daemon answers without `protected`, this very keypair is what
    // the legacy box DH runs on. It is zeroed as soon as either mode is
    // established (and on close).
    const legacyEphemeral = generateNoiseKeyPair();
    this.legacySecret = legacyEphemeral.secretKey;
    const noise = new NoiseInitiator(daemonPublicKey, NOISE_PROLOGUE);
    const msg1 = noise.writeMessage(new Uint8Array([0x01, 0x00])); // params v1, binaryCiphertext NOT offered
    const helloText = JSON.stringify({
      type: "e2ee_hello",
      key: b64encode(legacyEphemeral.publicKey),
      protected: { v: 1, message: b64encode(msg1) },
    });

    let retry: ReturnType<typeof setInterval> | null = setInterval(() => {
      if (this.state !== "handshaking") { if (retry) clearInterval(retry); retry = null; return; }
      try { this.socket.send(helloText); } catch { /* surfaced via onclose */ }
    }, HANDSHAKE_RETRY_MS);
    const clearRetry = () => { if (retry) { clearInterval(retry); retry = null; } };

    socket.onMessage((data) => {
      if (this.state === "handshaking") {
        let parsed: any = null;
        try { parsed = JSON.parse(data); } catch { return; }
        if (!parsed || parsed.type !== "e2ee_ready") return;
        try {
          // A capabilities field, when present, must have the upstream
          // envelope shape in either mode; anything else is a malformed
          // or tampered ready and fails the handshake (never waited past,
          // never silently accepted).
          if (parsed.capabilities !== undefined) {
            const caps = parsed.capabilities;
            if (!caps || typeof caps !== "object" || Array.isArray(caps)
              || (caps.binaryCiphertext !== undefined && typeof caps.binaryCiphertext !== "boolean")) {
              throw new NoiseProtocolError("malformed ready envelope");
            }
          }
          if (parsed.protected !== undefined && parsed.protected !== null) {
            // Protected was offered: it must validate. A present-but-
            // invalid protected field never falls back to legacy.
            if (parsed.protected.v !== 1 || typeof parsed.protected.message !== "string") {
              throw new NoiseProtocolError("malformed protected envelope in ready");
            }
            const payload = noise.readMessage(b64decode(parsed.protected.message));
            if (payload.byteLength !== 2 || payload[0] !== 0x01) throw new NoiseProtocolError("invalid parameter payload");
            if ((payload[1] & 0x01) !== 0) throw new NoiseProtocolError("daemon selected an unoffered parameter");
            const keys = noise.split();
            this.sender = keys.send;
            this.receiver = keys.receive;
            this.mode = "protected";
          } else {
            // No protected envelope at all: an older daemon speaking
            // only the legacy box construction. Derive the legacy
            // shared key from the hello's ephemeral keypair and the
            // daemon's static public key (nacl.box.before).
            this.legacyKey = deriveLegacySharedKey(daemonPublicKey, legacyEphemeral.secretKey);
            this.mode = "legacy";
          }
          legacyEphemeral.secretKey.fill(0);
          this.legacySecret = null;
          this.state = "open";
          clearRetry();
          for (const cb of this.openCbs) { try { cb(); } catch { /* listener */ } }
          const pending = this.pendingSends;
          this.pendingSends = [];
          for (const item of pending) this.sendNow(item);
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          if (this.onError) this.onError(err);
          this.fail(4002, err.message);
        }
        return;
      }
      if (this.state !== "open") return;
      // Open channel: plaintext JSON on the wire means the peer is not
      // encrypting (or it is a duplicate handshake envelope — hellos are
      // never answered by a client, duplicate readys are ignored).
      const trimmed = data.trimStart();
      if (trimmed.startsWith("{")) {
        let parsed: any = null;
        try { parsed = JSON.parse(data); } catch { parsed = null; }
        if (parsed && (parsed.type === "e2ee_ready" || parsed.type === "e2ee_hello")) return;
        const err = new Error("Received plaintext frame on encrypted channel");
        if (this.onError) this.onError(err);
        this.fail(4003, err.message);
        return;
      }
      try {
        if (this.mode === "legacy") {
          const plain = legacyDecryptBundle(this.legacyKey!, b64decode(data));
          // Legacy bundles carry no kind byte: mirror upstream's
          // decodeLegacyPlaintext — valid UTF-8 is a text frame,
          // anything else is binary — plus the JSON-object check
          // documented at LEGACY_BUNDLE_OVERHEAD_BYTES: a "text"
          // frame must start (after whitespace) with "{".
          let kind: "text" | "binary" = "binary";
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(plain);
            let i = 0;
            while (i < plain.byteLength && (plain[i] === 0x20 || plain[i] === 0x09 || plain[i] === 0x0a || plain[i] === 0x0d)) i++;
            if (i < plain.byteLength && plain[i] === 0x7b) kind = "text";
          } catch { /* binary */ }
          if (this.onFrame) this.onFrame({ kind, data: plain });
          return;
        }
        const frame = decodeProtectedRecord(b64decode(data), this.receiver!);
        if (this.onFrame) this.onFrame(frame);
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        if (this.onError) this.onError(err);
        this.fail(4003, err.message);
      }
    });
    socket.onClose((code, reason) => {
      clearRetry();
      this.markClosed();
    });
    socket.onError((error) => {
      if (this.state === "closed") return;
      const err = error instanceof Error ? error : new Error("WebSocket transport error");
      clearRetry();
      this.onError?.(err);
      this.fail(4003, "WebSocket transport error");
    });
    try { this.socket.send(helloText); } catch { /* retry/close surfaces it */ }
  }

  private sendNow(data: string | Uint8Array): void {
    if (this.state !== "open") throw new Error("Channel not open");
    const frame = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (this.mode === "legacy") {
      if (!this.legacyKey) throw new Error("Channel not open");
      this.socket.send(b64encode(legacyEncryptBundle(this.legacyKey, frame)));
      return;
    }
    if (!this.sender) throw new Error("Channel not open");
    const kind = typeof data === "string" ? "text" : "binary";
    const wire = encodeProtectedRecord(kind, frame, this.sender);
    this.socket.send(b64encode(wire));
  }
  send(data: string | Uint8Array): void {
    if (this.state === "handshaking") {
      if (this.pendingSends.length >= 200) this.pendingSends.shift();
      this.pendingSends.push(data);
      return;
    }
    this.sendNow(data);
  }
  isOpen(): boolean { return this.state === "open"; }
  isClosed(): boolean { return this.state === "closed"; }
  // Negotiated endpoint security, null until the channel opens.
  securityMode(): "protected" | "legacy" | null { return this.mode; }
  // Base64 wire bytes one plaintext frame of this size will occupy.
  // Before the mode is known, report the larger of the two so pacing
  // and size checks stay conservative (upstream does the same).
  outboundWireByteLength(plaintextBytes: number): number {
    if (this.mode === "legacy") return legacyEncryptedWireByteLength(plaintextBytes);
    if (this.mode === "protected") return 4 * Math.ceil(protectedRecordByteLength(plaintextBytes) / 3);
    return Math.max(
      legacyEncryptedWireByteLength(plaintextBytes),
      4 * Math.ceil(protectedRecordByteLength(plaintextBytes) / 3),
    );
  }
  // Socket send-buffer occupancy in wire bytes, -1 when the host
  // socket cannot report it.
  bufferedAmount(): number {
    const fn = this.socket.bufferedAmount;
    if (typeof fn !== "function") return -1;
    try {
      const v = fn.call(this.socket);
      return typeof v === "number" && v >= 0 ? v : -1;
    } catch { return -1; }
  }
  onOpen(cb: () => void): void {
    if (this.state === "open") { try { cb(); } catch { /* listener */ } return; }
    this.openCbs.push(cb);
  }
  onClose(cb: () => void): void {
    if (this.closeNotified) { try { cb(); } catch { /* listener */ } return; }
    this.closeCbs.push(cb);
  }
  private markClosed(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.sender?.clear();
    this.receiver?.clear();
    if (this.legacyKey) { this.legacyKey.fill(0); this.legacyKey = null; }
    if (this.legacySecret) { this.legacySecret.fill(0); this.legacySecret = null; }
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeCbs) { try { cb(); } catch { /* listener */ } }
  }
  private fail(code: number, reason: string): void {
    this.markClosed();
    try { this.socket.close(code, reason); } catch { /* ignore */ }
  }
  close(code = 1000, reason = "Normal closure"): void {
    this.markClosed();
    try { this.socket.close(code, reason); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Session client: hello/server_info, request/response correlation by
// requestId, status pushes (agent_stream), terminal binary streams and
// file-transfer binary streams — the minimal DaemonClient subset mesh
// needs, over the protected channel.
// ---------------------------------------------------------------------------
export interface PaseoOffer {
  serverId: string;
  daemonPublicKeyB64: string;
  relayEndpoint: string; // "host:port"
  useTls: boolean;
}
export interface AgentStreamEvent {
  agentId: string;
  event: any;
  seq?: number;
}
interface PendingRequest {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  types: Set<string> | null; // accepted response message types (null = any)
}
interface TerminalSub {
  terminalId: string;
  onData: (data: Uint8Array) => void;
  onExit: (error?: string) => void;
}
interface FileCollector {
  chunks: Uint8Array[];
  meta: any;
  ended: boolean;
  waiters: Array<() => void>;
  // Streaming consumers (readFileStream): chunks go straight to the
  // callback instead of accumulating; meta/end/error are pushed too.
  onChunk?: (chunk: Uint8Array) => void;
  onMeta?: (meta: any) => void;
  onEnd?: () => void;
  onError?: (err: Error) => void;
}

const TERMINAL_OPCODES = new Set([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
const FILE_OPCODES = new Set([0x10, 0x11, 0x12]);

// Wire-identical to the upstream encodeFileTransferFrame: opcode,
// u8 requestId length, requestId, then the body (FileBegin prepends a
// u16 BE metadata length + JSON metadata).
function encodeFileTransferFrame(op: number, requestId: string, payload?: Uint8Array, meta?: any): Uint8Array {
  const rid = new TextEncoder().encode(requestId);
  if (op === 0x10) {
    const metaBytes = new TextEncoder().encode(JSON.stringify(meta || {}));
    const out = new Uint8Array(4 + rid.byteLength + metaBytes.byteLength);
    out[0] = op;
    out[1] = rid.byteLength;
    out.set(rid, 2);
    out[2 + rid.byteLength] = (metaBytes.byteLength >> 8) & 0xff;
    out[3 + rid.byteLength] = metaBytes.byteLength & 0xff;
    out.set(metaBytes, 4 + rid.byteLength);
    return out;
  }
  const body = payload || new Uint8Array(0);
  const out = new Uint8Array(2 + rid.byteLength + body.byteLength);
  out[0] = op;
  out[1] = rid.byteLength;
  out.set(rid, 2);
  out.set(body, 2 + rid.byteLength);
  return out;
}

// ---------------------------------------------------------------------------
// Bulk-send pacing for streamed uploads. A daemon ingests staged
// uploads much slower than a fast source produces frames (~170 KB/s
// observed against a ~380 KB/s source). WebSocket send() has no
// backpressure signal of its own: unpaced, the rate difference piles
// megabytes into queues along the path, and every other RPC on the
// same connection (create_terminal, exec, file_explorer) queues
// behind those file frames until it times out — the sink peer looks
// dead for the whole transfer and the post-upload move step fails.
//
// Two mechanisms run on EVERY frame (dual mode):
//  1. A token bucket caps the long-run wire rate under the slowest
//     observed daemon ingest. This is the primary defence: the first
//     version of this pacer ran the bucket only when the socket hid
//     its buffer level, and production evidence (2026-11-24) showed
//     why that is not enough — with the window armed, the local send
//     buffer stayed under its cap the whole run, yet the sink peer's
//     RPCs still starved for 30 s, because the backlog had simply
//     moved downstream into the relay's daemon-bound queue, where
//     the local buffer reading stays low and the window never
//     engages. A wire-rate cap below the ingest rate keeps EVERY
//     hop's queue near zero, wherever the hop hides.
//  2. When the socket reports bufferedAmount, a window check waits
//     for the local buffer to drain to the low-water mark whenever
//     it would exceed the high-water mark. One wire frame here is
//     ~175 KiB (a 128 KiB payload piece plus record overhead,
//     base64-inflated), so 512 KiB holds about three frames in
//     flight; a same-connection RPC then waits at most ~512 KiB /
//     170 KB/s ≈ 3 s even against the slowest observed ingest, far
//     inside the 30 s RPC timeouts. The low-water mark is half the
//     high-water mark so the wait does not re-trigger on every frame.
// ---------------------------------------------------------------------------
export const UPLOAD_PACE_HIGH_WATER_BYTES = 512 * 1024;
export const UPLOAD_PACE_LOW_WATER_BYTES = 256 * 1024;
export const UPLOAD_PACE_POLL_MS = 25;
export const UPLOAD_PACE_STALL_MS = 120000;
// Always-on wire-rate cap (bytes/sec handed to send()). Wire bytes
// are base64 (~4/3 of raw), so 2 MiB/s on the wire is ~1.5 MiB/s of
// file data. History: the original 192 KiB/s value was calibrated to
// a stale "slowest daemon ingest ~157-170 KiB/s" observation and made
// large uploads unusably slow (a 70 MiB live probe took 464 s at
// exactly the capped rate). Raised to 2 MiB/s by user decision
// 2026-12-01: the bufferedAmount window check above is the real
// backpressure (it engages whenever the socket buffer is observable),
// and this bucket remains only as a loose guard for the unobservable
// case so no queue along the path grows without bound.
export const UPLOAD_PACE_WIRE_RATE = 2 * 1024 * 1024;
// Initial token-bucket credit: one raw frame's worth of wire bytes.
// A fresh bucket starts with this much allowance so the first frame
// never waits on a technicality (zero elapsed time at bucket start
// would otherwise make every upload record a spurious ~1 ms wait);
// one frame of burst is within the design's in-flight baseline.
export const UPLOAD_PACE_BURST_BYTES = 128 * 1024;
// Historical name for the same cap (it used to gate the fallback
// path only). Kept as an alias so existing pins/imports stay valid.
export const UPLOAD_PACE_FALLBACK_WIRE_RATE = UPLOAD_PACE_WIRE_RATE;

export interface UploadPacerOpts {
  highWater?: number;
  lowWater?: number;
  pollMs?: number;
  stallMs?: number;
  wireRate?: number;
  fallbackWireRate?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

// Runtime evidence for one upload's pacing: mode reports whether the
// socket's buffer level was observable (window = readable at least
// once, so the window check was armed alongside the always-on rate
// bucket; rate = never observable, bucket only), how often each
// mechanism made sends wait, and the deepest send buffer observed.
// Surfaced through uploadFileStream's result so the room can log it —
// without this, "is pacing even active in production" is unanswerable
// from outside the isolate.
export interface UploadPaceStats {
  frames: number;
  waits: number;
  rateWaits: number;
  windowWaits: number;
  waitMs: number;
  mode: "window" | "rate" | "none";
  maxBuffered: number;
  lastBuffered: number;
}

export class UploadPacer {
  private rateStart = 0;
  private rateBytes = 0;
  private statFrames = 0;
  private statRateWaits = 0;
  private statWindowWaits = 0;
  private statWaitMs = 0;
  private statMaxBuffered = -1;
  private statLastBuffered = -1;
  private statSawWindow = false;
  private statSawRate = false;
  constructor(
    private getBuffered: () => number,
    private isClosed: () => boolean,
    private opts: UploadPacerOpts = {},
  ) {}
  stats(): UploadPaceStats {
    return {
      frames: this.statFrames,
      waits: this.statRateWaits + this.statWindowWaits,
      rateWaits: this.statRateWaits,
      windowWaits: this.statWindowWaits,
      waitMs: Math.round(this.statWaitMs),
      mode: this.statSawWindow ? "window" : (this.statSawRate ? "rate" : "none"),
      maxBuffered: this.statMaxBuffered,
      lastBuffered: this.statLastBuffered,
    };
  }
  // Await before handing one frame of `wireBytes` (the on-the-wire
  // size, base64 included) to the socket. Throws when the channel
  // closes mid-wait or the buffer fails to drain within the stall
  // cap, so a torn-down or wedged transfer fails instead of hanging.
  async beforeSend(wireBytes: number): Promise<void> {
    const now = this.opts.now || (() => Date.now());
    const sleep = this.opts.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const pollMs = this.opts.pollMs ?? UPLOAD_PACE_POLL_MS;
    const stallMs = this.opts.stallMs ?? UPLOAD_PACE_STALL_MS;
    this.statFrames++;
    if (this.isClosed()) throw new Error("upload pacing aborted: channel closed");
    const rate = this.opts.wireRate ?? this.opts.fallbackWireRate ?? UPLOAD_PACE_WIRE_RATE;
    if (rate > 0) {
      this.statSawRate = true;
      if (!this.rateStart) { this.rateStart = now(); this.rateBytes = 0; }
      this.rateBytes += wireBytes;
      {
        const t0 = now();
        let waited = false;
        try {
          for (;;) {
            if (this.isClosed()) throw new Error("upload pacing aborted: channel closed");
            const allowed = UPLOAD_PACE_BURST_BYTES + rate * (now() - this.rateStart) / 1000;
            const deficit = this.rateBytes - allowed;
            if (deficit <= 0) break;
            if (!waited) { waited = true; this.statRateWaits++; }
            if (now() - t0 > stallMs) throw new Error("upload pacing stalled: rate limiter wait exceeded the stall cap");
            await sleep(Math.min(pollMs, Math.max(1, Math.ceil(deficit / rate * 1000))));
          }
        } finally {
          if (waited) this.statWaitMs += now() - t0;
        }
      }
    }
    // 2) Window check, when the socket reports its buffer level:
    //    never let the local send buffer itself grow past the
    //    high-water mark either (burst absorption after idle credit,
    //    runtime quirks), waiting for it to drain to low water.
    const buffered = this.getBuffered();
    if (buffered >= 0) {
      this.statSawWindow = true;
      this.statLastBuffered = buffered;
      if (buffered > this.statMaxBuffered) this.statMaxBuffered = buffered;
      const high = this.opts.highWater ?? UPLOAD_PACE_HIGH_WATER_BYTES;
      const low = this.opts.lowWater ?? UPLOAD_PACE_LOW_WATER_BYTES;
      if (buffered + wireBytes <= high) return;
      this.statWindowWaits++;
      const t0 = now();
      try {
        for (;;) {
          if (this.isClosed()) throw new Error("upload pacing aborted: channel closed");
          const b = this.getBuffered();
          if (b >= 0) {
            this.statLastBuffered = b;
            if (b > this.statMaxBuffered) this.statMaxBuffered = b;
          }
          if (b < 0 || b <= low) return;
          if (now() - t0 > stallMs) {
            throw new Error(`upload pacing stalled: socket send buffer stayed over ${high} bytes for ${Math.round(stallMs / 1000)}s`);
          }
          await sleep(pollMs);
        }
      } finally {
        this.statWaitMs += now() - t0;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Network tunnel (client half of upstream packages/protocol/src/
// network-tunnel + packages/desktop browser-proxy tunnel-mux, reduced to
// what the mesh /svc proxy needs). Shape of the feature:
//   1. On the established session, request a single-use ticket:
//      network.tunnel.create_ticket.request -> ...response with
//      payload { requestId, ticket, expiresAtMs } (TTL 30s, single use;
//      daemon-side gated on the tunnel being wired for the session and,
//      at redeem time, the workspace.write permission — the mesh
//      session is owner and holds it). The official client only asks
//      when server_info.features.networkTunnel === true (the capability
//      arrived in daemon 0.17.6); createTunnelTicket() enforces the
//      same gate.
//   2. Open a DEDICATED second connection (same relay URL + a fresh
//      SecureChannel), send the text frame {"type":"tunnel_hello",
//      ticket} as the first application message, and read back
//      {"type":"tunnel_ready", maxFramePayloadBytes,
//      initialStreamWindowBytes, initialConnectionWindowBytes} or
//      {"type":"tunnel_error", code, message}. After that the
//      connection carries only binary tunnel frames (codec below).
// The ready parameters are symmetric session constants: each side
// grants the other initialStreamWindowBytes per stream and
// initialConnectionWindowBytes per connection of un-credited data;
// Opened repeats the per-stream grant for one stream. Receive credit
// is returned with window_update frames as the consumer reports bytes
// consumed (the bridge MUST call noteConsumed exactly once per byte
// delivered via onData — delivered downstream or dropped, both count).
// ---------------------------------------------------------------------------
export const TUNNEL_PROTOCOL_VERSION = 1;
export const TUNNEL_HEADER_BYTES = 16;
export const TUNNEL_MAX_DATA_PAYLOAD_BYTES = 64 * 1024;
export const TUNNEL_DEFAULT_STREAM_WINDOW_BYTES = 512 * 1024;
export const TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES = 4 * 1024 * 1024;
export const TUNNEL_MAX_CONCURRENT_STREAMS = 256;
export const TunnelCloseReason = {
  Normal: 0, RemoteClosed: 1, ConnectRefused: 2, HostUnreachable: 3,
  DnsFailed: 4, PolicyDenied: 5, Timeout: 6, StreamLimitExceeded: 7,
  FlowControlError: 8, ProtocolError: 9, InternalError: 10, Reset: 11,
} as const;
const TUNNEL_FRAME_TYPE = { Open: 1, Opened: 2, Data: 3, WindowUpdate: 4, HalfClose: 5, Close: 6, Ping: 7, Pong: 8 } as const;
export class TunnelCodecError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = "TunnelCodecError"; this.code = code; }
}
export type TunnelFrame =
  | { type: "open"; streamId: number; host: string; port: number }
  | { type: "opened"; streamId: number; initialWindowBytes: number }
  | { type: "data"; streamId: number; data: Uint8Array }
  | { type: "window_update"; streamId: number; creditBytes: number }
  | { type: "half_close"; streamId: number }
  | { type: "close"; streamId: number; reason: number; message?: string }
  | { type: "ping"; payload?: Uint8Array }
  | { type: "pong"; payload?: Uint8Array };

function tunnelAssertU32(v: number, code: string, name: string): void {
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new TunnelCodecError(code, `Invalid ${name}: ${v}`);
}
function tunnelAssertStreamId(v: number): void {
  tunnelAssertU32(v, "invalid_stream_id", "streamId");
  if (v === 0) throw new TunnelCodecError("invalid_stream_id", "Stream frame requires streamId >= 1");
}
function tunnelWriteHeader(out: Uint8Array, frameType: number, streamId: number, payloadLength: number): DataView {
  tunnelAssertU32(streamId, "invalid_stream_id", "streamId");
  tunnelAssertU32(payloadLength, "invalid_payload", "payloadLength");
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, TUNNEL_PROTOCOL_VERSION);
  view.setUint8(1, frameType);
  view.setUint16(2, 0, false);
  view.setUint32(4, streamId, false);
  view.setUint32(8, payloadLength, false);
  view.setUint32(12, 0, false);
  return view;
}
export function encodeTunnelFrame(frame: TunnelFrame): Uint8Array {
  switch (frame.type) {
    case "open": {
      tunnelAssertStreamId(frame.streamId);
      if (!Number.isInteger(frame.port) || frame.port < 1 || frame.port > 0xffff) {
        throw new TunnelCodecError("invalid_payload", `Invalid port: ${frame.port}`);
      }
      const hostBytes = new TextEncoder().encode(frame.host);
      if (hostBytes.byteLength === 0 || hostBytes.byteLength > 1024) {
        throw new TunnelCodecError("invalid_payload", `Invalid host length: ${hostBytes.byteLength}`);
      }
      const out = new Uint8Array(TUNNEL_HEADER_BYTES + 4 + hostBytes.byteLength);
      const view = tunnelWriteHeader(out, TUNNEL_FRAME_TYPE.Open, frame.streamId, 4 + hostBytes.byteLength);
      view.setUint16(TUNNEL_HEADER_BYTES, frame.port, false);
      view.setUint16(TUNNEL_HEADER_BYTES + 2, hostBytes.byteLength, false);
      out.set(hostBytes, TUNNEL_HEADER_BYTES + 4);
      return out;
    }
    case "opened": {
      tunnelAssertStreamId(frame.streamId);
      tunnelAssertU32(frame.initialWindowBytes, "invalid_payload", "initialWindowBytes");
      const out = new Uint8Array(TUNNEL_HEADER_BYTES + 4);
      const view = tunnelWriteHeader(out, TUNNEL_FRAME_TYPE.Opened, frame.streamId, 4);
      view.setUint32(TUNNEL_HEADER_BYTES, frame.initialWindowBytes, false);
      return out;
    }
    case "data": {
      tunnelAssertStreamId(frame.streamId);
      if (frame.data.byteLength > TUNNEL_MAX_DATA_PAYLOAD_BYTES) {
        throw new TunnelCodecError("payload_too_large", `Data payload ${frame.data.byteLength} exceeds max ${TUNNEL_MAX_DATA_PAYLOAD_BYTES}`);
      }
      const out = new Uint8Array(TUNNEL_HEADER_BYTES + frame.data.byteLength);
      tunnelWriteHeader(out, TUNNEL_FRAME_TYPE.Data, frame.streamId, frame.data.byteLength);
      out.set(frame.data, TUNNEL_HEADER_BYTES);
      return out;
    }
    case "window_update": {
      tunnelAssertU32(frame.streamId, "invalid_stream_id", "streamId");
      tunnelAssertU32(frame.creditBytes, "invalid_payload", "creditBytes");
      if (frame.creditBytes === 0) throw new TunnelCodecError("invalid_payload", "WindowUpdate creditBytes must be > 0");
      const out = new Uint8Array(TUNNEL_HEADER_BYTES + 4);
      const view = tunnelWriteHeader(out, TUNNEL_FRAME_TYPE.WindowUpdate, frame.streamId, 4);
      view.setUint32(TUNNEL_HEADER_BYTES, frame.creditBytes, false);
      return out;
    }
    case "half_close": {
      tunnelAssertStreamId(frame.streamId);
      const out = new Uint8Array(TUNNEL_HEADER_BYTES);
      tunnelWriteHeader(out, TUNNEL_FRAME_TYPE.HalfClose, frame.streamId, 0);
      return out;
    }
    case "close": {
      tunnelAssertStreamId(frame.streamId);
      if (!Number.isInteger(frame.reason) || frame.reason < 0 || frame.reason > 11) {
        throw new TunnelCodecError("invalid_payload", `Invalid close reason: ${frame.reason}`);
      }
      const messageBytes = frame.message !== undefined ? new TextEncoder().encode(frame.message) : new Uint8Array(0);
      if (messageBytes.byteLength > 1024) throw new TunnelCodecError("payload_too_large", "Close message too large");
      const out = new Uint8Array(TUNNEL_HEADER_BYTES + 2 + messageBytes.byteLength);
      const view = tunnelWriteHeader(out, TUNNEL_FRAME_TYPE.Close, frame.streamId, 2 + messageBytes.byteLength);
      view.setUint16(TUNNEL_HEADER_BYTES, frame.reason, false);
      if (messageBytes.byteLength > 0) out.set(messageBytes, TUNNEL_HEADER_BYTES + 2);
      return out;
    }
    case "ping":
    case "pong": {
      const payload = frame.payload ?? new Uint8Array(0);
      if (payload.byteLength > 64) throw new TunnelCodecError("payload_too_large", "Ping payload too large");
      const out = new Uint8Array(TUNNEL_HEADER_BYTES + payload.byteLength);
      tunnelWriteHeader(out, frame.type === "ping" ? TUNNEL_FRAME_TYPE.Ping : TUNNEL_FRAME_TYPE.Pong, 0, payload.byteLength);
      if (payload.byteLength > 0) out.set(payload, TUNNEL_HEADER_BYTES);
      return out;
    }
  }
}
export function decodeTunnelFrame(bytes: Uint8Array): TunnelFrame {
  if (bytes.byteLength < TUNNEL_HEADER_BYTES) {
    throw new TunnelCodecError("truncated_header", `Expected at least ${TUNNEL_HEADER_BYTES} bytes, got ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== TUNNEL_PROTOCOL_VERSION) throw new TunnelCodecError("unsupported_version", `Unsupported network tunnel protocol version: ${version}`);
  const frameType = view.getUint8(1);
  const streamId = view.getUint32(4, false);
  const payloadLength = view.getUint32(8, false);
  const reserved = view.getUint32(12, false);
  if (reserved !== 0) throw new TunnelCodecError("invalid_reserved", "Reserved header bits must be 0");
  if (payloadLength !== bytes.byteLength - TUNNEL_HEADER_BYTES) {
    throw new TunnelCodecError("length_mismatch", `Header payloadLength ${payloadLength} does not match buffer payload length ${bytes.byteLength - TUNNEL_HEADER_BYTES}`);
  }
  const payload = bytes.subarray(TUNNEL_HEADER_BYTES);
  const strictUtf8 = (b: Uint8Array, label: string): string => {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(b); }
    catch { throw new TunnelCodecError("invalid_utf8", `Invalid UTF-8 in ${label}`); }
  };
  switch (frameType) {
    case TUNNEL_FRAME_TYPE.Open: {
      if (streamId === 0) throw new TunnelCodecError("invalid_stream_id", "Open requires streamId >= 1");
      if (payloadLength < 4) throw new TunnelCodecError("invalid_payload", "Open payload too short");
      const port = view.getUint16(TUNNEL_HEADER_BYTES, false);
      const hostLength = view.getUint16(TUNNEL_HEADER_BYTES + 2, false);
      if (port < 1) throw new TunnelCodecError("invalid_payload", `Invalid Open port: ${port}`);
      if (hostLength === 0 || hostLength > 1024) throw new TunnelCodecError("invalid_payload", `Invalid Open host length: ${hostLength}`);
      if (payloadLength !== 4 + hostLength) throw new TunnelCodecError("invalid_payload", "Open payload length does not match host length");
      return { type: "open", streamId, host: strictUtf8(payload.subarray(4, 4 + hostLength), "Open host"), port };
    }
    case TUNNEL_FRAME_TYPE.Opened: {
      if (streamId === 0) throw new TunnelCodecError("invalid_stream_id", "Opened requires streamId >= 1");
      if (payloadLength !== 4) throw new TunnelCodecError("invalid_payload", "Opened payload must be 4 bytes");
      return { type: "opened", streamId, initialWindowBytes: view.getUint32(TUNNEL_HEADER_BYTES, false) };
    }
    case TUNNEL_FRAME_TYPE.Data: {
      if (streamId === 0) throw new TunnelCodecError("invalid_stream_id", "Data requires streamId >= 1");
      if (payloadLength > TUNNEL_MAX_DATA_PAYLOAD_BYTES) throw new TunnelCodecError("payload_too_large", `Data payload ${payloadLength} exceeds max ${TUNNEL_MAX_DATA_PAYLOAD_BYTES}`);
      return { type: "data", streamId, data: payload.slice() };
    }
    case TUNNEL_FRAME_TYPE.WindowUpdate: {
      if (payloadLength !== 4) throw new TunnelCodecError("invalid_payload", "WindowUpdate payload must be 4 bytes");
      const creditBytes = view.getUint32(TUNNEL_HEADER_BYTES, false);
      if (creditBytes === 0) throw new TunnelCodecError("invalid_payload", "WindowUpdate creditBytes must be > 0");
      return { type: "window_update", streamId, creditBytes };
    }
    case TUNNEL_FRAME_TYPE.HalfClose: {
      if (streamId === 0) throw new TunnelCodecError("invalid_stream_id", "HalfClose requires streamId >= 1");
      if (payloadLength !== 0) throw new TunnelCodecError("invalid_payload", "HalfClose payload must be empty");
      return { type: "half_close", streamId };
    }
    case TUNNEL_FRAME_TYPE.Close: {
      if (streamId === 0) throw new TunnelCodecError("invalid_stream_id", "Close requires streamId >= 1");
      if (payloadLength < 2) throw new TunnelCodecError("invalid_payload", "Close payload too short");
      if (payloadLength - 2 > 1024) throw new TunnelCodecError("payload_too_large", "Close message too large");
      const reason = view.getUint16(TUNNEL_HEADER_BYTES, false);
      if (!Number.isInteger(reason) || reason < 0 || reason > 11) throw new TunnelCodecError("invalid_payload", `Unknown close reason: ${reason}`);
      if (payloadLength === 2) return { type: "close", streamId, reason };
      return { type: "close", streamId, reason, message: strictUtf8(payload.subarray(2), "Close message") };
    }
    case TUNNEL_FRAME_TYPE.Ping:
    case TUNNEL_FRAME_TYPE.Pong: {
      if (streamId !== 0) throw new TunnelCodecError("invalid_stream_id", "Ping/Pong require streamId === 0");
      if (payloadLength > 64) throw new TunnelCodecError("payload_too_large", "Ping/Pong payload too large");
      return { type: frameType === TUNNEL_FRAME_TYPE.Ping ? "ping" : "pong", payload: payload.slice() } as TunnelFrame;
    }
    default:
      throw new TunnelCodecError("unknown_frame_type", `Unknown network tunnel frame type: ${frameType}`);
  }
}

interface TunnelStreamListeners {
  onData(data: Uint8Array): void;
  onEnd(): void;
  onClose(reason: number, message?: string): void;
}
export interface TunnelStream {
  readonly streamId: number;
  write(data: Uint8Array): Promise<void>;
  end(): void;
  close(reason?: number): void;
  listen(listeners: TunnelStreamListeners): void;
  noteConsumed(bytes: number): void;
  isClosed(): boolean;
}
interface TunnelStreamState {
  streamId: number;
  state: "opening" | "open" | "closed";
  initialSendWindow: number;
  sendWindow: number;
  pendingWrite: { data: Uint8Array; offset: number; resolve: () => void; reject: (err: Error) => void } | null;
  flushing: boolean;
  localHalfClosed: boolean;
  localHalfCloseSent: boolean;
  remoteHalfClosed: boolean;
  recvWindow: number;
  recvConsumed: number;
  recvDelivered: number;
  inboundQueue: Uint8Array[];
  listeners: TunnelStreamListeners | null;
  draining: boolean;
  endNotified: boolean;
  closeEvent: { reason: number; message?: string } | null;
  closeNotified: boolean;
  openResolve: ((r: { ok: true } | { ok: false; reason: number; message?: string }) => void) | null;
  openTimer: ReturnType<typeof setTimeout> | null;
  api: TunnelStream;
}
// Multiplexed tunnel client over one binary frame transport (the
// desktop TunnelMuxClient's semantics): per-stream + connection send
// windows, receive credit returned at the half-window threshold as the
// consumer reports consumption, half-close handshakes, ping/pong and a
// 15s/30s heartbeat (the daemon idles tunnels out at 45s).
export class TunnelMux {
  private streams = new Map<number, TunnelStreamState>();
  private nextStreamId = 1;
  private sendConnWindow: number;
  private recvConnWindow: number;
  private recvConnConsumed = 0;
  private closedFlag = false;
  private lastInboundAt = Date.now();
  private inboundSeq = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closeCbs = new Set<(err?: Error) => void>();
  readonly maxFramePayloadBytes: number;
  readonly initialStreamWindowBytes: number;
  readonly initialConnectionWindowBytes: number;

  constructor(
    private sendBinary: (bytes: Uint8Array) => void,
    ready: { maxFramePayloadBytes: number; initialStreamWindowBytes: number; initialConnectionWindowBytes: number },
    private closeWire: () => void,
  ) {
    this.maxFramePayloadBytes = Math.max(1, Math.min(ready.maxFramePayloadBytes || TUNNEL_MAX_DATA_PAYLOAD_BYTES, TUNNEL_MAX_DATA_PAYLOAD_BYTES));
    this.initialStreamWindowBytes = Math.max(1, ready.initialStreamWindowBytes || TUNNEL_DEFAULT_STREAM_WINDOW_BYTES);
    this.initialConnectionWindowBytes = Math.max(1, ready.initialConnectionWindowBytes || TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES);
    this.sendConnWindow = this.initialConnectionWindowBytes;
    this.recvConnWindow = this.initialConnectionWindowBytes;
    this.heartbeatTimer = setInterval(() => {
      if (this.closedFlag) return;
      if (Date.now() - this.lastInboundAt >= 30000) {
        this.abort(new Error("tunnel heartbeat timed out"));
        return;
      }
      this.sendFrameBestEffort({ type: "ping" });
    }, 15000);
    if (this.heartbeatTimer && typeof (this.heartbeatTimer as any).unref === "function") (this.heartbeatTimer as any).unref();
  }
  isClosed(): boolean { return this.closedFlag; }
  onClose(cb: (err?: Error) => void): void {
    if (this.closedFlag) { try { cb(); } catch { /* listener */ } return; }
    this.closeCbs.add(cb);
  }
  private sendFrame(frame: TunnelFrame): void {
    if (this.closedFlag) throw new Error("tunnel mux is closed");
    this.sendBinary(encodeTunnelFrame(frame));
  }
  private sendFrameBestEffort(frame: TunnelFrame): void {
    if (this.closedFlag) return;
    try { this.sendFrame(frame); }
    catch (error) { this.abort(error instanceof Error ? error : new Error(String(error))); }
  }
  openStream(host: string, port: number, opts: { timeoutMs?: number } = {}): Promise<TunnelStream> {
    if (this.closedFlag) return Promise.reject(new Error("tunnel is closed"));
    if (this.streams.size >= TUNNEL_MAX_CONCURRENT_STREAMS) {
      const e: any = new Error("tunnel stream limit exceeded");
      e.reason = TunnelCloseReason.StreamLimitExceeded;
      return Promise.reject(e);
    }
    const streamId = this.allocateStreamId();
    const st: TunnelStreamState = {
      streamId, state: "opening", initialSendWindow: 0, sendWindow: 0, pendingWrite: null, flushing: false,
      localHalfClosed: false, localHalfCloseSent: false, remoteHalfClosed: false,
      recvWindow: this.initialStreamWindowBytes, recvConsumed: 0, recvDelivered: 0,
      inboundQueue: [], listeners: null, draining: false, endNotified: false, closeEvent: null, closeNotified: false,
      openResolve: null, openTimer: null,
      api: null as any,
    };
    const mux = this;
    st.api = {
      streamId,
      async write(data: Uint8Array) {
        if (st.state !== "open" || st.localHalfClosed) throw new Error("tunnel stream is not writable");
        if (!data.byteLength) return;
        if (st.pendingWrite) throw new Error("await the pending tunnel write before writing again");
        if (data.byteLength > TUNNEL_MAX_DATA_PAYLOAD_BYTES) throw new Error("tunnel write exceeds 64 KiB");
        return new Promise<void>((resolve, reject) => {
          st.pendingWrite = { data: data.slice(), offset: 0, resolve, reject };
          mux.flushOutbound(st);
        });
      },
      end() {
        if (st.state !== "open" || st.localHalfClosed) return;
        st.localHalfClosed = true;
        mux.flushOutbound(st);
      },
      close(reason: number = TunnelCloseReason.Normal) { mux.closeStreamLocally(st, reason); },
      listen(listeners) {
        if (st.listeners) throw new Error("tunnel stream already has a listener");
        st.listeners = listeners;
        mux.drainInbound(st);
      },
      noteConsumed(bytes: number) { mux.recordInboundConsumed(st, bytes); },
      isClosed() { return st.state === "closed"; },
    };
    this.streams.set(streamId, st);
    const timeoutMs = opts.timeoutMs ?? 15000;
    const promise = new Promise<TunnelStream>((resolve, reject) => {
      st.openResolve = (r) => {
        if (r.ok) resolve(st.api);
        else {
          const e: any = new Error(r.message || `tunnel stream open failed (reason ${r.reason})`);
          e.reason = r.reason;
          reject(e);
        }
      };
    });
    const openSeq = this.inboundSeq;
    st.openTimer = setTimeout(() => {
      if (st.state !== "opening") return;
      this.streams.delete(streamId);
      st.state = "closed";
      this.sendFrameBestEffort({ type: "close", streamId, reason: TunnelCloseReason.Timeout });
      st.openResolve?.({ ok: false, reason: TunnelCloseReason.Timeout, message: "Timed out opening remote tunnel stream" });
      st.openResolve = null;
      // Zero inbound frames during the whole open window: the wire is
      // dead, not just this stream (the desktop mux does the same).
      if (this.inboundSeq === openSeq) {
        this.abort(new Error("tunnel became unresponsive during stream open"));
      }
    }, timeoutMs);
    if (st.openTimer && typeof (st.openTimer as any).unref === "function") (st.openTimer as any).unref();
    try {
      this.sendFrame({ type: "open", streamId, host, port });
    } catch (e) {
      if (st.openTimer) clearTimeout(st.openTimer);
      this.streams.delete(streamId);
      st.state = "closed";
      st.openResolve?.({ ok: false, reason: TunnelCloseReason.InternalError, message: e instanceof Error ? e.message : String(e) });
      st.openResolve = null;
    }
    return promise;
  }
  private allocateStreamId(): number {
    let id = this.nextStreamId;
    this.nextStreamId = this.nextStreamId >= 0xffffffff ? 1 : this.nextStreamId + 1;
    while (id === 0 || this.streams.has(id)) {
      id = this.nextStreamId;
      this.nextStreamId = this.nextStreamId >= 0xffffffff ? 1 : this.nextStreamId + 1;
    }
    return id;
  }
  handleBinary(bytes: Uint8Array): void {
    if (this.closedFlag) return;
    this.lastInboundAt = Date.now();
    this.inboundSeq++;
    let frame: TunnelFrame;
    try { frame = decodeTunnelFrame(bytes); }
    catch (e) {
      this.abort(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    switch (frame.type) {
      case "ping": this.sendFrameBestEffort({ type: "pong", payload: frame.payload }); return;
      case "pong": return;
      case "opened": {
        const st = this.streams.get(frame.streamId);
        if (!st || st.state !== "opening") return;
        st.state = "open";
        st.initialSendWindow = st.sendWindow = frame.initialWindowBytes;
        if (st.openTimer) { clearTimeout(st.openTimer); st.openTimer = null; }
        const resolve = st.openResolve; st.openResolve = null;
        resolve?.({ ok: true });
        this.flushOutbound(st);
        return;
      }
      case "data": {
        const size = frame.data.byteLength;
        if (!size) return;
        if (size > this.maxFramePayloadBytes || size > this.recvConnWindow) {
          this.abort(new Error("tunnel connection receive window exceeded"), TunnelCloseReason.FlowControlError);
          return;
        }
        this.recvConnWindow -= size;
        const st = this.streams.get(frame.streamId);
        if (!st || st.state !== "open" || st.remoteHalfClosed || size > st.recvWindow) {
          this.returnConnectionCredit(size);
          if (st) this.closeStreamLocally(st, st.state !== "open" || st.remoteHalfClosed
            ? TunnelCloseReason.ProtocolError : TunnelCloseReason.FlowControlError);
          return;
        }
        st.recvWindow -= size;
        st.inboundQueue.push(frame.data);
        this.drainInbound(st);
        return;
      }
      case "window_update": {
        if (frame.streamId === 0) {
          if (this.sendConnWindow + frame.creditBytes > this.initialConnectionWindowBytes) {
            this.abort(new Error("tunnel connection send window exceeded"), TunnelCloseReason.FlowControlError);
            return;
          }
          this.sendConnWindow += frame.creditBytes;
          for (const st of this.streams.values()) if (st.state === "open") this.flushOutbound(st);
          return;
        }
        const st = this.streams.get(frame.streamId);
        if (!st || st.state !== "open") return;
        if (st.sendWindow + frame.creditBytes > st.initialSendWindow) {
          this.closeStreamLocally(st, TunnelCloseReason.FlowControlError);
          return;
        }
        st.sendWindow += frame.creditBytes;
        this.flushOutbound(st);
        return;
      }
      case "half_close": {
        const st = this.streams.get(frame.streamId);
        if (!st || st.state !== "open" || st.remoteHalfClosed) return;
        st.remoteHalfClosed = true;
        if (st.localHalfCloseSent) this.cleanupStream(st);
        this.drainInbound(st);
        return;
      }
      case "close": {
        const st = this.streams.get(frame.streamId);
        if (!st) return;
        if (st.state === "opening") {
          if (st.openTimer) { clearTimeout(st.openTimer); st.openTimer = null; }
          this.streams.delete(frame.streamId);
          st.state = "closed";
          const resolve = st.openResolve; st.openResolve = null;
          resolve?.({ ok: false, reason: frame.reason, message: frame.message });
          return;
        }
        this.finishStream(st, frame.reason, frame.message);
        return;
      }
      case "open": return; // clients never accept inbound opens
    }
  }
  private drainInbound(st: TunnelStreamState): void {
    const listeners = st.listeners;
    if (!listeners || st.draining) return;
    st.draining = true;
    try {
      while (st.inboundQueue.length) {
        const data = st.inboundQueue.shift()!;
        st.recvDelivered += data.byteLength;
        listeners.onData(data);
      }
      if (st.remoteHalfClosed && !st.endNotified) {
        st.endNotified = true;
        listeners.onEnd();
      }
      if (st.closeEvent && !st.closeNotified) {
        st.closeNotified = true;
        listeners.onClose(st.closeEvent.reason, st.closeEvent.message);
      }
    } catch {
      this.closeStreamLocally(st, TunnelCloseReason.InternalError);
    } finally {
      st.draining = false;
    }
  }
  private flushOutbound(st: TunnelStreamState): void {
    if (st.state !== "open" || this.closedFlag || st.flushing) return;
    st.flushing = true;
    try {
      while (st.pendingWrite && st.state === "open" && !this.closedFlag) {
        const pending = st.pendingWrite;
        const size = Math.min(st.sendWindow, this.sendConnWindow, this.maxFramePayloadBytes, pending.data.byteLength - pending.offset);
        if (size <= 0) return;
        const data = pending.data.subarray(pending.offset, pending.offset + size);
        pending.offset += size;
        st.sendWindow -= size;
        this.sendConnWindow -= size;
        this.sendFrameBestEffort({ type: "data", streamId: st.streamId, data });
        if (st.pendingWrite === pending && pending.offset === pending.data.byteLength) {
          st.pendingWrite = null;
          pending.resolve();
        }
      }
      if (st.state === "open" && st.localHalfClosed && !st.localHalfCloseSent) {
        st.localHalfCloseSent = true;
        this.sendFrameBestEffort({ type: "half_close", streamId: st.streamId });
        if (st.remoteHalfClosed) this.cleanupStream(st);
      }
    } finally {
      st.flushing = false;
    }
  }
  private recordInboundConsumed(st: TunnelStreamState, bytes: number): void {
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > st.recvDelivered) return;
    st.recvDelivered -= bytes;
    this.returnConnectionCredit(bytes);
    if (st.state === "open" && !st.remoteHalfClosed) {
      st.recvConsumed += bytes;
      const streamThreshold = Math.max(1, Math.floor(this.initialStreamWindowBytes / 2));
      if (st.recvConsumed >= streamThreshold) {
        const credit = st.recvConsumed;
        st.recvConsumed = 0;
        st.recvWindow += credit;
        this.sendFrameBestEffort({ type: "window_update", streamId: st.streamId, creditBytes: credit });
      }
    }
  }
  private returnConnectionCredit(bytes: number): void {
    if (this.closedFlag) return;
    this.recvConnConsumed += bytes;
    const threshold = Math.max(1, Math.floor(this.initialConnectionWindowBytes / 2));
    if (this.recvConnConsumed >= threshold) {
      const credit = this.recvConnConsumed;
      this.recvConnConsumed = 0;
      this.recvConnWindow += credit;
      this.sendFrameBestEffort({ type: "window_update", streamId: 0, creditBytes: credit });
    }
  }
  private cleanupStream(st: TunnelStreamState, message?: string): void {
    if (st.state === "closed") return;
    st.state = "closed";
    if (st.openTimer) { clearTimeout(st.openTimer); st.openTimer = null; }
    st.pendingWrite?.reject(new Error(message || "tunnel stream closed during write"));
    st.pendingWrite = null;
    this.streams.delete(st.streamId);
  }
  private discardInbound(st: TunnelStreamState): void {
    const discarded = st.inboundQueue.reduce((bytes, data) => bytes + data.byteLength, st.recvDelivered);
    st.inboundQueue.length = 0;
    st.recvDelivered = 0;
    this.returnConnectionCredit(discarded);
  }
  private finishStream(st: TunnelStreamState, reason: number, message?: string): void {
    this.cleanupStream(st, message);
    if (reason !== TunnelCloseReason.Normal) this.discardInbound(st);
    st.closeEvent = { reason, message };
    this.drainInbound(st);
  }
  private closeStreamLocally(st: TunnelStreamState, reason: number): void {
    if (st.state === "closed") return;
    const wasOpening = st.state === "opening";
    this.cleanupStream(st);
    this.discardInbound(st);
    this.sendFrameBestEffort({ type: "close", streamId: st.streamId, reason });
    if (wasOpening && st.openResolve) {
      const resolve = st.openResolve; st.openResolve = null;
      resolve({ ok: false, reason, message: "stream closed locally" });
    } else {
      st.closeEvent = { reason };
      this.drainInbound(st);
    }
  }
  private abort(err: Error, reason?: number): void {
    this.handleDead(err, reason);
    try { this.closeWire(); } catch { /* ignore */ }
  }
  handleDead(err?: Error, reason: number = TunnelCloseReason.HostUnreachable): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    for (const st of [...this.streams.values()]) {
      const wasOpening = st.state === "opening";
      const resolve = st.openResolve; st.openResolve = null;
      if (wasOpening && resolve) {
        this.cleanupStream(st);
        resolve({ ok: false, reason, message: err?.message || "tunnel connection closed" });
      } else {
        this.finishStream(st, reason, err?.message);
      }
    }
    for (const cb of this.closeCbs) { try { cb(err); } catch { /* listener */ } }
    this.closeCbs.clear();
  }
  close(): void {
    if (this.closedFlag) return;
    try { this.closeWire(); } catch { /* ignore */ }
    this.handleDead();
  }
}
// One live tunnel connection to a daemon (ticket + dedicated relay
// connection + mux). Streams are opened per proxied request.
export class PaseoTunnel {
  constructor(private channel: SecureChannel, private mux: TunnelMux, readonly ready: { maxFramePayloadBytes: number; initialStreamWindowBytes: number; initialConnectionWindowBytes: number }) {}
  openStream(host: string, port: number, opts: { timeoutMs?: number } = {}): Promise<TunnelStream> {
    return this.mux.openStream(host, port, opts);
  }
  isClosed(): boolean { return this.mux.isClosed(); }
  onClose(cb: (err?: Error) => void): void { this.mux.onClose(cb); }
  securityMode(): "protected" | "legacy" | null { return this.channel.securityMode(); }
  close(): void {
    this.mux.close();
    try { this.channel.close(); } catch { /* ignore */ }
  }
}

export class PaseoClient {
  private channel: SecureChannel | null = null;
  private socket: PaseoSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private creationWaiters = new Map<string, Array<(snap: any) => void>>();
  private terminalSlots = new Map<number, TerminalSub>();
  private terminalById = new Map<string, TerminalSub>();
  private fileCollectors = new Map<string, FileCollector>();
  private statusListeners = new Set<(payload: any) => void>();
  private closeListeners = new Set<() => void>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private uploadPaceMibS = 2;
  serverInfo: any = null;
  private closed = false;
  readonly serverId: string;

  constructor(private offer: PaseoOffer, private openSocketFn: OpenSocket, private clientId: string) {
    this.serverId = offer.serverId;
  }

  setUploadPaceMibS(value: number): void {
    this.uploadPaceMibS = Number.isFinite(value) ? Math.max(0, Math.min(64, Math.round(value))) : 2;
  }

  async connect(timeoutMs = 30000): Promise<any> {
    if (this.channel) throw new Error("already connected");
    const scheme = this.offer.useTls ? "wss" : "ws";
    const url = `${scheme}://${this.offer.relayEndpoint}/ws?serverId=${encodeURIComponent(this.offer.serverId)}&role=client&v=2`;
    this.socket = await this.openSocketFn(url);
    const channel = new SecureChannel(this.socket, this.offer.daemonPublicKeyB64);
    this.channel = channel;
    channel.onFrame = (frame) => {
      if (frame.kind === "text") {
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(frame.data); }
        catch { return; }
        let obj: any = null;
        try { obj = JSON.parse(text); } catch { return; }
        this.routeMessage(obj);
      } else {
        this.routeBinary(frame.data);
      }
    };
    channel.onError = (err) => {
      if (this._connectReject) {
        const r = this._connectReject;
        this._connectResolve = null;
        this._connectReject = null;
        r(err);
      }
    };
    channel.onClose(() => this.handleClosed());
    const info = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`paseo connect timed out after ${timeoutMs}ms`)), timeoutMs);
      this._connectResolve = (v) => { clearTimeout(timer); resolve(v); };
      this._connectReject = (e) => { clearTimeout(timer); reject(e); };
      channel.onOpen(() => {
        // Session hello is a BARE message (not session-wrapped), exactly
        // like the official client. Transfer capabilities stay
        // unadvertised: the daemon then keeps legacy behaviors this
        // client does not implement (no binary chunking, no chunked
        // terminal replay).
        try {
          channel.send(JSON.stringify({
            type: "hello",
            clientId: this.clientId,
            clientType: "cli",
            protocolVersion: 1,
          }));
        } catch (e) { this._connectReject?.(e instanceof Error ? e : new Error(String(e))); }
      });
    });
    this.serverInfo = info;
    // Downgrade guard (the official client's rule): a daemon that
    // advertises protected endpoint security in server_info must never
    // end up on a legacy-negotiated channel — that combination means
    // the protected offer was stripped in transit. Refuse the session.
    if (channel.securityMode() === "legacy"
      && info && info.features && info.features.relayProtectedSecurity === true) {
      const err = new Error("daemon advertises protected endpoint security but negotiated legacy (downgrade refused)");
      try { channel.close(4002, "daemon requires protected endpoint security"); } catch { /* ignore */ }
      throw err;
    }
    // Establish the session's agent-directory watch right away, like the
    // official client does on startup: agent_stream pushes only flow to a
    // session that has fetched the directory (verified in the Phase-A
    // spike — without this, turn events for our own agents never arrive).
    // It doubles as the state-refill step after a reconnect.
    await this.fetchAgents().catch(() => []);
    this.pingTimer = setInterval(() => {
      try { this.channel?.send(JSON.stringify({ type: "ping" })); } catch { /* closing */ }
    }, 25000);
    if (this.pingTimer && typeof (this.pingTimer as any).unref === "function") (this.pingTimer as any).unref();
    return info;
  }
  private _connectResolve: ((v: any) => void) | null = null;
  private _connectReject: ((e: Error) => void) | null = null;

  private handleClosed(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    const err = new Error("paseo connection closed");
    if (this._connectReject) { this._connectReject(err); this._connectResolve = null; this._connectReject = null; }
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const [, col] of this.fileCollectors) {
      if (col.onError) { try { col.onError(err); } catch { /* listener */ } }
    }
    this.fileCollectors.clear();
    for (const sub of this.terminalById.values()) { try { sub.onExit("connection closed"); } catch { /* listener */ } }
    this.terminalById.clear();
    this.terminalSlots.clear();
    for (const cb of this.closeListeners) { try { cb(); } catch { /* listener */ } }
  }
  onClose(cb: () => void): void { this.closeListeners.add(cb); }
  onStatus(cb: (payload: any) => void): void { this.statusListeners.add(cb); }
  isConnected(): boolean { return !!this.channel && this.channel.isOpen() && !!this.serverInfo; }
  // Negotiated endpoint security for this connection ("legacy" for
  // pre-protected daemons), null before/without a channel.
  securityMode(): "protected" | "legacy" | null { return this.channel ? this.channel.securityMode() : null; }
  close(): void {
    this.closed = true;
    try { this.channel?.close(); } catch { /* ignore */ }
    this.handleClosed();
  }

  // ---------- network tunnel ----------
  // The daemon-side capability, exactly as the official client gates
  // it: server_info.features.networkTunnel === true (daemon >= 0.17.6).
  tunnelSupported(): boolean {
    return !!(this.serverInfo && this.serverInfo.features && this.serverInfo.features.networkTunnel === true);
  }
  async createTunnelTicket(timeoutMs = 15000): Promise<{ ticket: string; expiresAtMs: number }> {
    if (!this.tunnelSupported()) {
      const e: any = new Error("daemon does not advertise the networkTunnel capability (requires daemon >= 0.17.6)");
      e.code = "unsupported_capability";
      throw e;
    }
    const payload = await this.request(
      { type: "network.tunnel.create_ticket.request" },
      { types: ["network.tunnel.create_ticket.response"], timeoutMs });
    if (!payload || typeof payload.ticket !== "string" || !payload.ticket) {
      throw new Error("network.tunnel.create_ticket.response carried no ticket");
    }
    return { ticket: payload.ticket, expiresAtMs: Number(payload.expiresAtMs) || 0 };
  }
  // Open the dedicated tunnel connection: mint a ticket on this
  // session, dial a second relay connection, run a fresh SecureChannel
  // on it, and trade tunnel_hello for tunnel_ready. The same downgrade
  // guard as the session connection applies (a daemon advertising
  // protected endpoint security must never end up on a legacy channel).
  async openTunnel(opts: { timeoutMs?: number } = {}): Promise<PaseoTunnel> {
    const timeoutMs = opts.timeoutMs ?? 20000;
    const { ticket } = await this.createTunnelTicket();
    const scheme = this.offer.useTls ? "wss" : "ws";
    const url = `${scheme}://${this.offer.relayEndpoint}/ws?serverId=${encodeURIComponent(this.offer.serverId)}&role=client&v=2`;
    return new Promise<PaseoTunnel>((resolve, reject) => {
      let settled = false;
      let closeWire: (() => void) | undefined;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { closeWire?.(); } catch { /* ignore */ }
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`tunnel handshake timed out after ${timeoutMs}ms`)), timeoutMs);
      Promise.resolve().then(() => this.openSocketFn(url)).then((socket) => {
        if (settled) {
          try { socket.close(); } catch { /* ignore */ }
          return;
        }
        closeWire = () => socket.close();
        const channel = new SecureChannel(socket, this.offer.daemonPublicKeyB64);
        closeWire = () => channel.close();
        channel.onError = fail;
        channel.onClose(() => fail(new Error("tunnel connection closed during handshake")));
        channel.onFrame = (frame) => {
          if (settled) return;
          if (frame.kind !== "text") { fail(new Error("received binary frame before tunnel_ready")); return; }
          let obj: any = null;
          try { obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.data)); } catch { return; }
          if (!obj || (obj.type !== "tunnel_ready" && obj.type !== "tunnel_error")) return;
          if (obj.type === "tunnel_error") {
            const e: any = new Error(`tunnel_error ${String(obj.code || "unknown")}: ${String(obj.message || "")}`);
            e.code = String(obj.code || "tunnel_error");
            fail(e);
            return;
          }
          const limits = {
            maxFramePayloadBytes: Number(obj.maxFramePayloadBytes) || TUNNEL_MAX_DATA_PAYLOAD_BYTES,
            initialStreamWindowBytes: Number(obj.initialStreamWindowBytes) || TUNNEL_DEFAULT_STREAM_WINDOW_BYTES,
            initialConnectionWindowBytes: Number(obj.initialConnectionWindowBytes) || TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES,
          };
          const mux = new TunnelMux(
            (bytes) => channel.send(bytes),
            limits,
            () => channel.close(),
          );
          channel.onError = (error) => mux.handleDead(error);
          channel.onClose(() => mux.handleDead(new Error("tunnel connection closed")));
          channel.onFrame = (f) => {
            if (f.kind === "binary") mux.handleBinary(f.data);
          };
          settled = true;
          clearTimeout(timer);
          resolve(new PaseoTunnel(channel, mux, limits));
        };
        channel.onOpen(() => {
          if (this.serverInfo?.features?.relayProtectedSecurity === true && channel.securityMode() === "legacy") {
            fail(new Error("daemon advertises protected endpoint security but negotiated legacy (downgrade refused)"));
            return;
          }
          try { channel.send(JSON.stringify({ type: "tunnel_hello", ticket })); }
          catch (error) { fail(error); }
        });
      }).catch(fail);
    });
  }

  private routeMessage(obj: any): void {
    if (!obj || typeof obj !== "object" || typeof obj.type !== "string") return;
    if (obj.type === "ping") {
      try { this.channel?.send(JSON.stringify({ type: "pong" })); } catch { /* closing */ }
      return;
    }
    if (obj.type === "pong") return;
    if (obj.type === "hello.rejected") {
      const err = new Error("hello rejected: " + String(obj.reason || obj.payload?.reason || "unknown"));
      if (this._connectReject) { this._connectReject(err); this._connectResolve = null; this._connectReject = null; }
      return;
    }
    if (obj.type === "status") {
      const payload = obj.payload || {};
      if (payload.status === "server_info") {
        this.serverInfo = payload;
        if (this._connectResolve) { this._connectResolve(payload); this._connectResolve = null; this._connectReject = null; }
        return;
      }
      // Status payloads can also carry correlated replies (legacy agent
      // creation resolves on a status whose payload.requestId matches).
      if (typeof payload.requestId === "string" && this.tryResolve(payload.requestId, payload, obj.type)) return;
      for (const cb of this.statusListeners) { try { cb(payload); } catch { /* listener */ } }
      return;
    }
    if (obj.type === "session" && obj.message && typeof obj.message === "object") {
      this.routeSessionMessage(obj.message);
      return;
    }
    this.routeSessionMessage(obj);
  }
  private routeSessionMessage(m: any): void {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    if (this.onSessionMessage) { try { this.onSessionMessage(m); } catch { /* listener */ } }
    if (m.type === "status") {
      // Session-carried status payloads: server_info lands here (inside
      // the session envelope), as do agent_stream pushes and the legacy
      // creation verdicts (correlated by payload.requestId).
      const payload = m.payload || {};
      if (payload.status === "server_info") {
        this.serverInfo = payload;
        if (this._connectResolve) { this._connectResolve(payload); this._connectResolve = null; this._connectReject = null; }
        return;
      }
      if (typeof payload.requestId === "string" && this.tryResolve(payload.requestId, payload, "status")) return;
      for (const cb of this.statusListeners) { try { cb(payload); } catch { /* listener */ } }
      return;
    }
    if (m.type === "agent_stream") {
      // Agent lifecycle/timeline pushes arrive as their own session
      // message type (NOT wrapped in a status payload):
      // {type:"agent_stream", payload:{agentId, event, seq?, ...}}.
      const payload = m.payload || {};
      const normalized = { status: "agent_stream", agentId: payload.agentId, event: payload.event, seq: payload.seq };
      for (const cb of this.statusListeners) { try { cb(normalized); } catch { /* listener */ } }
      return;
    }
    const rid = (m.payload && typeof m.payload.requestId === "string") ? m.payload.requestId
      : (typeof m.requestId === "string" ? m.requestId : null);
    if (rid && this.tryResolve(rid, m.payload !== undefined ? m.payload : m, m.type)) return;
    if (m.type === "agent.create.update" || m.type === "workspace.create.update") {
      const snap = m.payload;
      const key = snap && typeof snap.idempotencyKey === "string" ? snap.idempotencyKey : null;
      if (key && this.creationWaiters.has(key)) {
        for (const cb of this.creationWaiters.get(key)!) { try { cb(snap); } catch { /* listener */ } }
      }
      return;
    }
    if (m.type === "terminal_stream_exit") {
      const tid = m.payload && m.payload.terminalId;
      const sub = typeof tid === "string" ? this.terminalById.get(tid) : null;
      if (sub) {
        this.terminalById.delete(tid);
        for (const [slot, s] of this.terminalSlots) if (s === sub) this.terminalSlots.delete(slot);
        try { sub.onExit(m.payload.error ? String(m.payload.error) : undefined); } catch { /* listener */ }
      }
      return;
    }
  }
  private tryResolve(requestId: string, value: any, type: string): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    if (p.types && !p.types.has(type)) return false;
    this.pending.delete(requestId);
    if (p.timer) clearTimeout(p.timer);
    p.resolve(value);
    return true;
  }
  private routeBinary(data: Uint8Array): void {
    if (!data || data.byteLength < 2) return;
    const op = data[0];
    if (TERMINAL_OPCODES.has(op)) {
      const slot = data[1];
      const sub = this.terminalSlots.get(slot);
      if (!sub) return;
      // Output (0x01), ReplayData (0x07) and Restore (0x05) carry terminal
      // bytes for the page; ReplayBegin (0x06, JSON metadata), ReplayEnd
      // (0x08) and Snapshot (0x04, JSON state) carry none.
      if (op === 0x01 || op === 0x07 || op === 0x05) {
        try { sub.onData(data.subarray(2)); } catch { /* listener */ }
      }
      return;
    }
    if (FILE_OPCODES.has(op)) {
      const reqLen = data[1];
      if (reqLen === 0 || reqLen > data.byteLength - 2) return;
      const requestId = new TextDecoder().decode(data.subarray(2, 2 + reqLen));
      const col = this.fileCollectors.get(requestId);
      if (!col) return;
      const body = data.subarray(2 + reqLen);
      if (op === 0x10) { // FileBegin: u16 BE metadata length + JSON metadata
        if (body.byteLength < 2) return;
        const metaLen = (body[0] << 8) | body[1];
        try { col.meta = JSON.parse(new TextDecoder().decode(body.subarray(2, 2 + metaLen))); } catch { col.meta = null; }
        if (col.onMeta) { try { col.onMeta(col.meta); } catch { /* listener */ } }
      } else if (op === 0x11) { // FileChunk
        if (col.onChunk) { try { col.onChunk(body.slice()); } catch { /* listener */ } }
        else col.chunks.push(body.slice());
      } else if (op === 0x12) { // FileEnd
        col.ended = true;
        const waiters = col.waiters;
        col.waiters = [];
        for (const w of waiters) w();
        if (col.onEnd) { try { col.onEnd(); } catch { /* listener */ } }
      }
      return;
    }
    // diff (0x40+) / plugin / host-route frames: not subscribed, ignore.
  }

  sendSession(message: any): void {
    if (!this.channel) throw new Error("not connected");
    this.channel.send(JSON.stringify({ type: "session", message }));
  }
  request(message: any, opts: { timeoutMs?: number; types?: string[] } = {}): Promise<any> {
    const requestId = typeof message.requestId === "string" && message.requestId ? message.requestId : crypto.randomUUID();
    const msg = { ...message, requestId };
    const timeoutMs = opts.timeoutMs ?? 30000;
    return new Promise<any>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`request ${String(message.type)} timed out after ${timeoutMs}ms`));
      }, timeoutMs) : null;
      this.pending.set(requestId, { resolve, reject, timer, types: opts.types ? new Set(opts.types) : null });
      try { this.sendSession(msg); }
      catch (e) {
        this.pending.delete(requestId);
        if (timer) clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  // ---------- agents ----------
  async fetchAgents(): Promise<any[]> {
    // The directory is paginated (pageInfo.nextCursor / hasMore): a
    // single page can omit idle agents entirely, which once made the
    // session liveness probe declare live agents dead. Ask for the
    // widest page and follow cursors (bounded) so callers always see
    // the full directory.
    const out: any[] = [];
    let cursor: string | undefined = undefined;
    for (let page = 0; page < 5; page++) {
      const payload = await this.request(
        { type: "fetch_agents_request", scope: "active", page: { limit: 200, ...(cursor ? { cursor } : {}) } },
        { types: ["fetch_agents_response"], timeoutMs: 30000 });
      if (payload && payload.error) throw new Error(String(payload.error));
      const entries = (payload && payload.entries) || [];
      for (const e of entries) { const a = (e && e.agent) || e; if (a) out.push(a); }
      const info = payload && payload.pageInfo;
      if (!info || !info.hasMore || !info.nextCursor) break;
      cursor = String(info.nextCursor);
    }
    return out;
  }
  async createAgent(input: { provider: string; cwd: string; prompt: string; modeId?: string }): Promise<{ agentId: string }> {
    const modern = !!(this.serverInfo && this.serverInfo.features && this.serverInfo.features.creationLifecycle);
    const config: any = { provider: input.provider, cwd: input.cwd };
    // AGENT-UNIFY §8.2: a granted posture rides in the creation
    // config (the daemon's agent-manager reads config.modeId).
    if (input.modeId) config.modeId = input.modeId;
    if (modern) {
      const requestId = crypto.randomUUID();
      const payload = await this.request(
        { type: "agent.create.request", requestId, config, initialPrompt: input.prompt, idempotencyKey: requestId, subscribe: true },
        { types: ["agent.create.response"], timeoutMs: 90000 });
      if (payload && payload.error) throw new Error(String(payload.error));
      if (payload && payload.agent && payload.agent.id) return { agentId: String(payload.agent.id) };
      if (payload && payload.creation) {
        const snap = payload.creation.phase === "completed" || payload.creation.phase === "failed"
          ? payload.creation
          : await this.waitCreation(requestId, 90000);
        if (snap.error) throw new Error(String(snap.error));
        if (snap.agent && snap.agent.id) return { agentId: String(snap.agent.id) };
      }
      throw new Error("agent.create.response carried no agent");
    }
    // Legacy path: create_agent_request resolves on a STATUS payload.
    const requestId = crypto.randomUUID();
    const payload = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error("create_agent_request timed out")); }, 90000);
      this.pending.set(requestId, { resolve, reject, timer, types: new Set(["status"]) });
      try {
        this.sendSession({ type: "create_agent_request", requestId, config, initialPrompt: input.prompt, idempotencyKey: requestId });
      } catch (e) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    if (payload && payload.status === "agent_create_failed") throw new Error(String(payload.error || "agent creation failed"));
    const agent = payload && payload.agent;
    if (!agent || !agent.id) throw new Error("create_agent_request resolved without an agent");
    return { agentId: String(agent.id) };
  }
  private waitCreation(idempotencyKey: string, timeoutMs: number): Promise<any> {
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("creation did not complete in time"));
      }, timeoutMs);
      const cb = (snap: any) => {
        if (snap.phase === "completed" || snap.phase === "failed") { cleanup(); resolve(snap); }
      };
      const cleanup = () => {
        clearTimeout(timer);
        const arr = this.creationWaiters.get(idempotencyKey) || [];
        this.creationWaiters.set(idempotencyKey, arr.filter((f) => f !== cb));
      };
      const arr = this.creationWaiters.get(idempotencyKey) || [];
      arr.push(cb);
      this.creationWaiters.set(idempotencyKey, arr);
      // (Re)subscribe so a snapshot replays even if the create response
      // raced ahead of this waiter.
      this.request(
        { type: "creation.subscribe.request", kind: "agent", idempotencyKey, subscribe: true },
        { types: ["creation.subscribe.response"], timeoutMs: 15000 }).catch(() => {});
    });
  }
  // Interrupt a running agent turn (the daemon's own stop primitive —
  // the official CLI's `paseo agent stop` calls exactly this). The
  // daemon answers cancel_agent_response and the agent stream emits
  // turn_canceled; on an idle agent it is a no-op success.
  async cancelAgent(agentId: string): Promise<void> {
    const payload = await this.request(
      { type: "cancel_agent_request", agentId },
      { types: ["cancel_agent_response"], timeoutMs: 15000 });
    if (payload && payload.error) throw new Error(String(payload.error));
  }
  // AGENT-UNIFY §8.2: runtime mode switch for an existing agent (the
  // daemon's set_agent_mode_request). Best-effort by design:
  // providers without a mode system reject it, and the caller then
  // relies on the §8.3 permission adjudication loop alone.
  async setAgentMode(agentId: string, modeId: string): Promise<boolean> {
    try {
      const payload = await this.request(
        { type: "set_agent_mode_request", agentId, modeId },
        { types: ["set_agent_mode_response"], timeoutMs: 15000 });
      return !(payload && payload.error);
    } catch { return false; }
  }
  // AGENT-UNIFY §8.3: answer one permission request (the daemon's
  // agent_permission_response, same shape as DaemonClient's
  // respondToPermission). No correlated reply is defined for it, so
  // it is sent bare; the turn's other signals report whether the
  // agent moved on.
  async respondPermission(agentId: string, requestId: string | undefined, decision: "allow" | "deny"): Promise<void> {
    const msg: any = { type: "agent_permission_response", agentId, response: decision };
    if (requestId) msg.requestId = requestId;
    this.sendSession(msg);
  }
  async sendAgentMessage(agentId: string, text: string): Promise<void> {
    const payload = await this.request(
      { type: "send_agent_message_request", agentId, text },
      { types: ["send_agent_message_response"], timeoutMs: 30000 });
    if (payload && payload.accepted === false) throw new Error(String(payload.error || "sendAgentMessage rejected"));
  }
  async waitForFinish(agentId: string, timeoutMs: number): Promise<{ status: string; lastMessage: string | null; error: string | null; final: any }> {
    const payload = await this.request(
      { type: "wait_for_finish_request", agentId, timeoutMs },
      { types: ["wait_for_finish_response"], timeoutMs: timeoutMs + 15000 });
    return {
      status: String((payload && payload.status) || "error"),
      lastMessage: payload && payload.lastMessage != null ? String(payload.lastMessage)
        : (payload && payload.final && payload.final.lastMessage != null ? String(payload.final.lastMessage) : null),
      error: payload && payload.error != null ? String(payload.error) : null,
      final: payload ? payload.final : null,
    };
  }
  async fetchTimelineTexts(agentId: string): Promise<string> {
    const payload = await this.request(
      { type: "fetch_agent_timeline_request", agentId, limit: 200 },
      { types: ["fetch_agent_timeline_response"], timeoutMs: 30000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    const texts: string[] = [];
    collectAssistantTexts(payload, texts, 0);
    return texts.join("\n\n");
  }
  // Run one agent turn to completion and report its reply text.
  //
  // The daemon's wait_for_finish_request is NOT authoritative on its own:
  // against daemon 0.15.4 it can answer status=error with final=null
  // ("Agent disappeared while waiting") for an agent that demonstrably
  // completed — the CLI treats final=null as "not found", and the agent
  // stream (agent_stream status pushes) carries the true terminal events.
  // So three signals race, stream first:
  //   - agent_stream turn_completed / turn_failed / turn_canceled
  //   - fetch_agent polling (status running -> idle / error)
  //   - wait_for_finish, accepted only when it carries a final snapshot
  //     or an idle verdict (the CLI's own acceptance rule).
  // Reply text comes from streamed timeline items (assistant_message),
  // falling back to a timeline fetch, then to wait's lastMessage.
  async runAgentTurn(
    input: { provider: string; cwd: string; prompt: string; modeId?: string },
    timeoutMs: number,
    hooks?: { onAgentId?: (agentId: string) => void; onPermissionRequest?: (info: { requestId?: string; summary?: string; command?: string; path?: string; tool?: string }) => Promise<"allow" | "deny"> },
  ): Promise<{ status: "done" | "failed"; result: string; error?: string; agentId: string }> {
    const { agentId } = await this.createAgent(input);
    // Let the caller learn the agentId while the turn is still running
    // (task cancellation needs it to send cancel_agent_request).
    if (hooks && typeof hooks.onAgentId === "function") {
      try { hooks.onAgentId(agentId); } catch { /* hook must not break the turn */ }
    }
    return this.raceTurn(agentId, timeoutMs, { onPermissionRequest: hooks && hooks.onPermissionRequest });
  }

  // One turn on a PERSISTENT session agent (SESSION-CTX): when input
  // carries an agentId the prompt is sent to that existing agent with
  // send_agent_message_request and the SAME agent keeps its context for
  // the next call; without one a fresh agent is created (seeded with
  // the prompt as its initial message). Differences from runAgentTurn:
  //   - the previous turn ended idle, so idle verdicts are only trusted
  //     after this turn has been OBSERVED to start (a stream event or a
  //     running poll sighting); an idle answer before that is the old
  //     turn's state, not this one's;
  //   - the timeline fallback is baseline-stripped: the timeline holds
  //     the whole conversation, so the pre-send snapshot is cut off the
  //     front and only the new reply remains;
  //   - a rejected send is reported as sendFailed so the caller can
  //     fall back to a fresh agent exactly once;
  //   - the daemon's lastUsage for the agent is read back afterwards
  //     (best-effort; many providers report nothing — the caller
  //     meters with a text estimate as the floor).
  async runSessionTurn(
    input: { agentId?: string | null; provider: string; cwd: string; prompt: string; modeId?: string },
    timeoutMs: number,
    hooks?: { onAgentId?: (agentId: string) => void; onPermissionRequest?: (info: { requestId?: string; summary?: string; command?: string; path?: string; tool?: string }) => Promise<"allow" | "deny"> },
  ): Promise<{ status: "done" | "failed"; result: string; error?: string; agentId: string; usage: { input: number; output: number; cached: number } | null; created: boolean; canceled?: boolean; sendFailed?: boolean }> {
    let agentId = input.agentId ? String(input.agentId) : "";
    let created = false;
    if (!agentId) {
      // modeId lands in the creation config (see createAgent); for
      // an EXISTING agent the caller applies it via setAgentMode —
      // a session turn never silently re-modes a live agent here.
      const made = await this.createAgent(input);
      agentId = made.agentId;
      created = true;
      if (hooks && typeof hooks.onAgentId === "function") {
        try { hooks.onAgentId(agentId); } catch { /* hook must not break the turn */ }
      }
      const raced = await this.raceTurn(agentId, timeoutMs, { onPermissionRequest: hooks && hooks.onPermissionRequest });
      const usage = await this.fetchAgentUsage(agentId).catch(() => null);
      return { ...raced, usage, created };
    }
    if (hooks && typeof hooks.onAgentId === "function") {
      try { hooks.onAgentId(agentId); } catch { /* hook must not break the turn */ }
    }
    const baseline = await this.fetchTimelineTexts(agentId).catch(() => "");
    const raced = await this.raceTurn(agentId, timeoutMs, {
      requireStart: true,
      baseline,
      kick: () => this.sendAgentMessage(agentId, input.prompt),
      onPermissionRequest: hooks && hooks.onPermissionRequest,
    });
    const usage = await this.fetchAgentUsage(agentId).catch(() => null);
    return { ...raced, usage, created };
  }

  // Last-turn token usage for an agent, from the daemon snapshot's
  // lastUsage ({inputTokens, outputTokens, cachedInputTokens}). The
  // single-agent fetch is unreliable on daemon 0.15.4 (answers null for
  // live agents), so the directory entry is tried as a second source.
  // Returns null when the provider/daemon reports nothing.
  async fetchAgentUsage(agentId: string): Promise<{ input: number; output: number; cached: number } | null> {
    const norm = (u: any) => {
      if (!u || typeof u !== "object") return null;
      const input = Number(u.inputTokens || 0), output = Number(u.outputTokens || 0), cached = Number(u.cachedInputTokens || 0);
      if (!input && !output && !cached) return null;
      return { input, output, cached };
    };
    const one = await this.fetchAgent(agentId).catch(() => null);
    const fromOne = norm(one && (one as any).lastUsage);
    if (fromOne) return fromOne;
    const all = await this.fetchAgents().catch(() => [] as any[]);
    const mine = (all || []).find((a: any) => a && a.id === agentId);
    return norm(mine && mine.lastUsage);
  }

  // The shared three-signal race behind runAgentTurn / runSessionTurn.
  // opts.requireStart gates idle verdicts on an observed turn start
  // (session reuse); opts.baseline strips prior conversation text from
  // the timeline fallback; opts.kick runs after the stream listener is
  // attached (the send that starts a session turn) — a kick rejection
  // resolves as sendFailed instead of hanging until the timeout.
  async raceTurn(
    agentId: string,
    timeoutMs: number,
    opts: { requireStart?: boolean; baseline?: string; kick?: () => Promise<void>; onPermissionRequest?: (info: { requestId?: string; summary?: string; command?: string; path?: string; tool?: string }) => Promise<"allow" | "deny">; maxTotalMs?: number },
  ): Promise<{ status: "done" | "failed"; result: string; error?: string; agentId: string; canceled?: boolean; sendFailed?: boolean }> {
    const assistantTexts: string[] = [];
    let settled = false;
    let sawStart = !opts.requireStart;
    let waitArmed = false;
    let resolveDone: ((v: { status: "done" | "failed"; result: string; error?: string; agentId: string; canceled?: boolean; sendFailed?: boolean }) => void) | null = null;
    const done = new Promise<{ status: "done" | "failed"; result: string; error?: string; agentId: string; canceled?: boolean; sendFailed?: boolean }>((res) => { resolveDone = res; });
    const finish = (status: "done" | "failed", error?: string, lastMessage?: string | null, flags?: { canceled?: boolean; sendFailed?: boolean }) => {
      if (settled) return;
      settled = true;
      (async () => {
        let result = assistantTexts.join("\n\n").trim();
        if (!result) {
          result = (await this.fetchTimelineTexts(agentId).catch(() => "")).trim();
          const base = (opts.baseline || "").trim();
          if (base && result.startsWith(base)) result = result.slice(base.length).trim();
        }
        if (!result && lastMessage) result = lastMessage;
        resolveDone!({
          status,
          result: (result || (status === "done" ? "(no output)" : "")).slice(-8000),
          ...(error ? { error } : {}),
          ...(flags && flags.canceled ? { canceled: true } : {}),
          ...(flags && flags.sendFailed ? { sendFailed: true } : {}),
          agentId,
        });
      })().catch(() => resolveDone!({ status, result: "", error, agentId }));
    };
    // AGENT-UNIFY §8.3 permission adjudication: when the daemon
    // reports the agent is waiting on a permission decision and the
    // caller supplied an adjudicator, the turn does NOT die (the
    // historical behavior): the request goes to the adjudicator, the
    // answer returns over agent_permission_response, and the race
    // continues. The turn's timeout clock FREEZES while a decision
    // is outstanding — a slow human answer is not a wedged agent —
    // bounded by an absolute cap so the turn still dies eventually.
    const turnStartedAt = Date.now();
    // LIMITS-UNIFY: timeoutMs <= 0 means NO time bound (the caller
    // passes the global exec_timeout_s setting; 0 = unlimited). The
    // race then ends only on a turn verdict (stream / wait / poll),
    // on cancellation (turn_canceled), or on the connection closing
    // (the onClose finish below) — never on a clock.
    const unlimited = !(timeoutMs > 0);
    const absoluteCapMs = opts.maxTotalMs ?? (unlimited ? Infinity : timeoutMs + 330000);
    let deadlineAt = unlimited ? Infinity : turnStartedAt + timeoutMs;
    let mainTimer: any = null;
    let permInFlight = false;
    let permFrozenAt = 0;
    let lastPermHandledAt = 0;
    const armMainTimer = () => {
      if (mainTimer) { clearTimeout(mainTimer); mainTimer = null; }
      if (settled || permInFlight) return;
      if (!isFinite(deadlineAt)) return;
      const left = Math.max(0, deadlineAt - Date.now());
      mainTimer = setTimeout(() => {
        finish("failed", `task timed out: no result within ${Math.round(timeoutMs / 1000)}s`);
      }, left);
      if (mainTimer && typeof mainTimer.unref === "function") mainTimer.unref();
    };
    const handlePermission = async (info: { requestId?: string; summary?: string; command?: string; path?: string; tool?: string }) => {
      if (!opts.onPermissionRequest || permInFlight || settled) return;
      permInFlight = true;
      permFrozenAt = Date.now();
      if (mainTimer) { clearTimeout(mainTimer); mainTimer = null; }
      let decision: "allow" | "deny" = "deny";
      try { decision = await opts.onPermissionRequest(info); } catch { decision = "deny"; }
      try { await this.respondPermission(agentId, info && info.requestId, decision); } catch { /* best effort */ }
      lastPermHandledAt = Date.now();
      const waited = Date.now() - permFrozenAt;
      permInFlight = false;
      deadlineAt = Math.min(turnStartedAt + absoluteCapMs, deadlineAt + waited);
      if (!settled) { waitArmed = false; armWait(); armMainTimer(); }
    };
    const armWait = () => {
      if (waitArmed || settled) return;
      waitArmed = true;
      // Unlimited waits poll the daemon in bounded chunks and re-arm
      // on a non-authoritative timeout answer; finite waits keep the
      // historical single-shot window.
      this.waitForFinish(agentId, unlimited ? 120000 : Math.max(1000, timeoutMs - 5000)).then((w) => {
        if (w.status === "idle") { if (sawStart) finish("done", undefined, w.lastMessage); }
        else if (w.status === "error" && w.final) finish("failed", w.error || "agent finished with error", w.lastMessage);
        else if (w.status === "permission") {
          if (opts.onPermissionRequest) {
            const fin: any = (w as any).final || {};
            void handlePermission({
              requestId: fin.requestId || fin.id || (w as any).requestId || undefined,
              summary: w.lastMessage || "agent 等待权限决定",
              command: fin.command || undefined,
              path: fin.path || fin.targetPath || undefined,
              tool: fin.tool || fin.toolName || undefined,
            });
          } else finish("failed", "agent is waiting for a permission decision on the daemon", w.lastMessage);
        }
        // status timeout, or error with final=null ("disappeared"): not
        // authoritative — the stream/poll verdict decides. In
        // unlimited mode the wait itself is re-armed so the daemon
        // channel keeps producing verdicts.
        if (!settled && unlimited && w.status === "timeout") { waitArmed = false; armWait(); }
      }).catch(() => {});
    };
    const noteStart = () => {
      if (!sawStart) { sawStart = true; armWait(); }
    };
    const onStatus = (payload: any) => {
      if (!payload || payload.status !== "agent_stream" || payload.agentId !== agentId) return;
      const ev = payload.event || {};
      noteStart();
      if (ev.type === "timeline" && ev.item) {
        const t = extractAssistantText(ev.item);
        if (t) assistantTexts.push(t);
        // A permission request surfacing as a timeline item takes
        // the same adjudication path as the wait_for_finish signal.
        const it: any = ev.item;
        const itype = String((it && (it.type || it.kind)) || "");
        if (opts.onPermissionRequest && /permission/i.test(itype)) {
          void handlePermission({
            requestId: it.id || it.requestId || undefined,
            summary: it.summary || it.title || "agent 等待权限决定",
            command: it.command || undefined,
            path: it.path || undefined,
            tool: it.toolName || it.tool || undefined,
          });
        }
      } else if (ev.type === "turn_completed") finish("done");
      else if (ev.type === "turn_failed") finish("failed", String(ev.error || "agent turn failed"));
      else if (ev.type === "turn_canceled") finish("failed", "agent turn canceled", null, { canceled: true });
    };
    this.statusListeners.add(onStatus);
    // Dead-connection exit (the ONLY non-verdict exit in unlimited
    // mode, and a fast one in finite mode): if the channel closes,
    // no verdict can ever arrive — settle immediately instead of
    // riding a timer. The closure no-ops once this race has settled;
    // listeners are dropped with the client on reconnect.
    this.onClose(() => { finish("failed", "connection closed while waiting for the turn to finish"); });
    armWait();
    // Polling fallback (also the state-refill path after a reconnect).
    // fetchAgents (directory) is used rather than fetch_agent: on daemon
    // 0.15.4 the single-agent fetch answers agent:null even for live
    // agents, while the directory lists them with their status.
    const poll = setInterval(() => {
      if (settled) { clearInterval(poll); return; }
      this.fetchAgents().then((agents) => {
        if (settled) return;
        const mine = agents.find((a) => a && a.id === agentId);
        if (!mine) return;
        const st = String(mine.status || "");
        if (st === "running") noteStart();
        else if (st === "idle") { if (sawStart) finish("done"); }
        else if (st === "permission") {
          // Directory-reported permission wait: same adjudication,
          // throttled so a daemon that ignores the response cannot
          // spin the adjudicator on the poll cadence.
          if (opts.onPermissionRequest && Date.now() - lastPermHandledAt > 15000) {
            void handlePermission({ summary: "agent 等待权限决定" });
          }
        }
        else if (st === "error") finish("failed", "agent finished with error");
      }).catch(() => {});
    }, 3000);
    if (poll && typeof (poll as any).unref === "function") (poll as any).unref();
    // Session turns must prove they started: an accepted send whose
    // turn never materialises (agent wedged) fails fast instead of
    // riding the full dispatch timeout.
    let startTimer: any = null;
    if (opts.requireStart) {
      startTimer = setTimeout(() => {
        if (!sawStart) finish("failed", "agent did not start the turn");
      }, unlimited ? 20000 : Math.min(20000, Math.max(5000, Math.floor(timeoutMs / 3))));
      if (startTimer && typeof startTimer.unref === "function") startTimer.unref();
    }
    armMainTimer();
    if (opts.kick) {
      try { await opts.kick(); }
      catch (e) {
        finish("failed", "send_failed: " + String((e as any)?.message || e), null, { sendFailed: true });
      }
    }
    try {
      return await done;
    } finally {
      if (mainTimer) clearTimeout(mainTimer);
      if (startTimer) clearTimeout(startTimer);
      clearInterval(poll);
      this.statusListeners.delete(onStatus);
    }
  }
  async fetchAgent(agentId: string): Promise<any | null> {
    const payload = await this.request(
      { type: "fetch_agent_request", agentId },
      { types: ["fetch_agent_response"], timeoutMs: 20000 });
    if (!payload || payload.error) return null;
    return payload.agent || null;
  }

  // ---------- terminals ----------
  async createTerminal(input: { cwd: string; name?: string; size?: { rows: number; cols: number }; command?: string; args?: string[] }): Promise<{ terminalId: string }> {
    const payload = await this.request(
      { type: "create_terminal_request", cwd: input.cwd, ...(input.name ? { name: input.name } : {}), ...(input.size ? { size: input.size } : {}), ...(input.command ? { command: input.command } : {}), ...(input.args && input.args.length ? { args: input.args } : {}) },
      { types: ["create_terminal_response"], timeoutMs: 30000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    const term = payload && payload.terminal;
    const id = term && (term.id || term.terminalId);
    if (!id) throw new Error("create_terminal_response carried no terminal");
    return { terminalId: String(id) };
  }
  async subscribeTerminal(terminalId: string, onData: (data: Uint8Array) => void, onExit: (error?: string) => void): Promise<void> {
    const sub: TerminalSub = { terminalId, onData, onExit };
    this.terminalById.set(terminalId, sub);
    let payload: any;
    try {
      payload = await this.request(
        { type: "subscribe_terminal_request", terminalId, restore: { mode: "full-snapshot" } },
        { types: ["subscribe_terminal_response"], timeoutMs: 30000 });
    } catch (e) {
      this.terminalById.delete(terminalId);
      throw e;
    }
    if (payload && payload.error) {
      this.terminalById.delete(terminalId);
      throw new Error(String(payload.error));
    }
    const slot = payload && payload.slot;
    if (typeof slot !== "number") {
      this.terminalById.delete(terminalId);
      throw new Error("subscribe_terminal_response carried no slot");
    }
    this.terminalSlots.set(slot, sub);
  }
  async listTerminals(cwd?: string): Promise<Array<{ id: string; name: string; cwd?: string; title?: string }>> {
    const payload = await this.request(
      { type: "list_terminals_request", ...(cwd ? { cwd } : {}) },
      { types: ["list_terminals_response"], timeoutMs: 30000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    const list = (payload && payload.terminals) || [];
    return list.filter((t: any) => t && typeof t.id === "string")
      .map((t: any) => ({ id: t.id, name: typeof t.name === "string" ? t.name : "", ...(typeof t.cwd === "string" ? { cwd: t.cwd } : {}), ...(typeof t.title === "string" ? { title: t.title } : {}) }));
  }
  terminalInput(terminalId: string, message: { type: "input"; data: string } | { type: "resize"; rows: number; cols: number }): void {
    this.sendSession({ type: "terminal_input", terminalId, message });
  }
  async captureTerminal(terminalId: string, stripAnsi = true): Promise<string> {
    const payload = await this.request(
      { type: "capture_terminal_request", terminalId, stripAnsi },
      { types: ["capture_terminal_response"], timeoutMs: 30000 });
    const lines = (payload && payload.lines) || [];
    return lines.join("\n");
  }
  async killTerminal(terminalId: string): Promise<void> {
    const sub = this.terminalById.get(terminalId);
    if (sub) {
      this.terminalById.delete(terminalId);
      for (const [slot, s] of this.terminalSlots) if (s === sub) this.terminalSlots.delete(slot);
    }
    await this.request(
      { type: "kill_terminal_request", terminalId },
      { types: ["kill_terminal_response"], timeoutMs: 15000 }).catch(() => {});
  }

  // ---------- filesystem ----------
  async listDirectory(cwd: string, path: string): Promise<any> {
    const payload = await this.request(
      { type: "file_explorer_request", cwd, path, mode: "list" },
      { types: ["file_explorer_response"], timeoutMs: 30000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    return (payload && payload.directory) || { path, entries: [] };
  }
  async readFileBytes(cwd: string, path: string, maxBytes = 1048576): Promise<{
    bytes: Uint8Array; mime: string; size: number; modifiedAt: string; revision?: string; kind: string;
  }> {
    // NOTE: no acceptBinary — against daemon 0.15.4 an acceptBinary read
    // never gets a response (its binary-transfer path evidently expects
    // client capabilities this engine does not declare; verified in the
    // Phase-A spike). Inline reads can omit bytes for small binary files;
    // the streaming path below uses the daemon's existing binary frames.
    const requestId = crypto.randomUUID();
    const payload = await this.request(
      { type: "file_explorer_request", requestId, cwd, path, mode: "file", maxBytes },
      { types: ["file_explorer_response"], timeoutMs: 30000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    const file = payload && payload.file;
    if (!file) throw new Error("File unavailable.");
    if (file.encoding === "none") throw inlineFileReadError(file, maxBytes);
    let bytes: Uint8Array;
    if (file.encoding === "base64") bytes = b64decode(file.content || "");
    else bytes = new TextEncoder().encode(file.content || "");
    return {
      bytes,
      mime: String(file.mimeType || "application/octet-stream"),
      size: typeof file.size === "number" ? file.size : bytes.length,
      modifiedAt: String(file.modifiedAt || ""),
      revision: file.revision ? String(file.revision) : undefined,
      kind: String(file.kind || (file.encoding === "utf-8" ? "text" : "binary")),
    };
  }
  // Streaming read: asks the daemon for the binary transfer form
  // (acceptBinary). A daemon with a binary channel answers ONLY with
  // FileBegin/FileChunk/FileEnd frames (no file_explorer_response);
  // errors still arrive as a response payload, and a daemon without a
  // binary channel falls back to the inline payload — all three shapes
  // are handled. Chunks go straight to onChunk (never accumulated);
  // if onChunk throws, the read aborts with that error. An idle
  // watchdog rejects when neither frames nor a payload arrive, so a
  // daemon that silently ignores acceptBinary cannot hang the read.
  async readFileStream(cwd: string, path: string, onChunk: (chunk: Uint8Array) => void, opts: { idleTimeoutMs?: number; maxBytes?: number } = {}): Promise<{
    size: number; mime: string; modifiedAt: string; revision?: string;
  }> {
    const idleTimeoutMs = opts.idleTimeoutMs ?? 120000;
    const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes! : 1048576;
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      let meta: any = null;
      let lastActivity = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - lastActivity > idleTimeoutMs) {
          finish(() => reject(new Error(`streaming read idle for ${idleTimeoutMs}ms (daemon did not stream)`)));
        }
      }, 1000);
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        this.fileCollectors.delete(requestId);
        // Release the never-answered explorer request, if still held.
        this.tryResolve(requestId, {}, "file_explorer_response");
        fn();
      };
      const col: FileCollector = {
        chunks: [], meta: null, ended: false, waiters: [],
        onMeta: (m) => { meta = m; lastActivity = Date.now(); },
        onChunk: (chunk) => {
          lastActivity = Date.now();
          try { onChunk(chunk); }
          catch (e) { finish(() => reject(e instanceof Error ? e : new Error(String(e)))); }
        },
        onEnd: () => finish(() => resolve({
          size: meta && typeof meta.size === "number" ? meta.size : -1,
          mime: String((meta && meta.mime) || "application/octet-stream"),
          modifiedAt: String((meta && meta.modifiedAt) || ""),
          revision: meta && meta.revision ? String(meta.revision) : undefined,
        })),
        onError: (err) => finish(() => reject(err)),
      };
      this.fileCollectors.set(requestId, col);
      const reqP = this.request(
        { type: "file_explorer_request", requestId, cwd, path, mode: "file", acceptBinary: true, maxBytes },
        { types: ["file_explorer_response"], timeoutMs: 0 });
      reqP.then((payload) => {
        if (settled) return;
        if (payload && payload.error) { finish(() => reject(new Error(String(payload.error)))); return; }
        const file = payload && payload.file;
        if (!file) return; // a bare ack shape: frames may still follow
        if (file.encoding === "none") { finish(() => reject(inlineFileReadError(file, maxBytes))); return; }
        let bytes: Uint8Array;
        if (file.encoding === "base64") bytes = b64decode(file.content || "");
        else bytes = new TextEncoder().encode(file.content || "");
        try { onChunk(bytes); }
        catch (e) { finish(() => reject(e instanceof Error ? e : new Error(String(e)))); return; }
        finish(() => resolve({
          size: typeof file.size === "number" ? file.size : bytes.length,
          mime: String(file.mimeType || "application/octet-stream"),
          modifiedAt: String(file.modifiedAt || ""),
          revision: file.revision ? String(file.revision) : undefined,
        }));
      }).catch((e) => finish(() => reject(e instanceof Error ? e : new Error(String(e)))));
    });
  }
  // Streaming upload into the daemon's staging area: file.upload.request
  // opens the upload, then FileBegin/FileChunk/FileEnd binary frames
  // carry the bytes (128 KiB frames, the upstream client's size). The
  // daemon writes ~/.paseo/uploads/<id>/<fileName> frame by frame and
  // verifies the total byte count itself; the response carries the
  // staged absolute path. The producer is pulled lazily, so memory
  // stays at one producer chunk no matter the file size.
  async uploadFileStream(input: {
    fileName: string; mimeType?: string; size: number; modifiedAt?: string;
    producer: () => Promise<Uint8Array | null>;
  }): Promise<{ path: string; id: string; size: number; pace: UploadPaceStats }> {
    if (!this.channel) throw new Error("not connected");
    const requestId = crypto.randomUUID();
    const modifiedAt = input.modifiedAt || new Date().toISOString();
    const mimeType = input.mimeType || "application/octet-stream";
    const responsePromise = this.request(
      {
        type: "file.upload.request", requestId, fileName: input.fileName,
        mimeType, size: input.size, modifiedAt,
      },
      { types: ["file.upload.response"], timeoutMs: 0 });
    responsePromise.catch(() => {}); // settled via the await below; dropped on bail
    const sendFrame = (frame: Uint8Array) => {
      if (!this.channel) throw new Error("not connected");
      this.channel.send(frame);
    };
    // Data frames are paced against the socket send buffer so a fast
    // producer cannot bury same-connection RPCs under megabytes of
    // queued file frames (see UploadPacer). Begin/end frames are a
    // few hundred bytes and go out unpaced — the end frame in
    // particular must never be delayed behind a draining buffer.
    const pacer = new UploadPacer(
      () => (this.channel ? this.channel.bufferedAmount() : -1),
      () => !this.channel || this.channel.isClosed(),
      { wireRate: this.uploadPaceMibS * 1024 * 1024 },
    );
    const sendDataFrame = async (frame: Uint8Array) => {
      const wireBytes = this.channel ? this.channel.outboundWireByteLength(frame.byteLength)
        : 4 * Math.ceil(protectedRecordByteLength(frame.byteLength) / 3);
      await pacer.beforeSend(wireBytes);
      sendFrame(frame);
    };
    try {
      sendFrame(encodeFileTransferFrame(0x10, requestId, undefined, {
        mime: mimeType, size: input.size, encoding: "binary", modifiedAt, fileName: input.fileName,
      }));
      let sent = 0;
      for (;;) {
        const chunk = await input.producer();
        if (!chunk) break;
        for (let off = 0; off < chunk.byteLength; off += 131072) {
          const piece = chunk.subarray(off, Math.min(off + 131072, chunk.byteLength));
          await sendDataFrame(encodeFileTransferFrame(0x11, requestId, piece));
          sent += piece.byteLength;
          // Yield between frames so inbound traffic (incl. an early
          // error response) keeps flowing, like the upstream client.
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (sent !== input.size) throw new Error(`upload producer yielded ${sent} bytes, expected ${input.size}`);
      sendFrame(encodeFileTransferFrame(0x12, requestId));
    } catch (e) {
      const p = this.pending.get(requestId);
      if (p) { this.pending.delete(requestId); if (p.timer) clearTimeout(p.timer); }
      throw e instanceof Error ? e : new Error(String(e));
    }
    const payload = await responsePromise;
    if (payload && payload.error) throw new Error(String(payload.error));
    const file = payload && payload.file;
    if (!file || !file.path) throw new Error("file.upload.response carried no staged file");
    return { path: String(file.path), id: String(file.id || ""), size: typeof file.size === "number" ? file.size : input.size, pace: pacer.stats() };
  }
  async writeFile(input: { cwd: string; path: string; contentB64: string; expectedModifiedAt?: string; expectedRevision?: string }): Promise<any> {
    const payload = await this.request(
      {
        type: "fs.file.write.request", cwd: input.cwd, path: input.path,
        content: input.contentB64, contentEncoding: "base64",
        expectedModifiedAt: input.expectedModifiedAt ?? "",
        ...(input.expectedRevision ? { expectedRevision: input.expectedRevision } : {}),
      },
      { types: ["fs.file.write.response"], timeoutMs: 60000 });
    const result = payload && payload.result;
    if (!result) throw new Error("fs.file.write.response carried no result");
    if (result.status === "error") throw new Error(String(result.error || "write failed"));
    if (result.status === "conflict") {
      const err: any = new Error("write conflict: file changed on the peer");
      err.conflictVersion = result.version;
      throw err;
    }
    return result;
  }
  async createFileEntry(input: { cwd: string; parentPath: string; name: string; kind: "file" | "directory" }): Promise<any> {
    const payload = await this.request(
      { type: "fs.entry.create.request", ...input },
      { types: ["fs.entry.create.response"], timeoutMs: 30000 });
    if (payload && payload.success === false) throw new Error(String(payload.error || "create failed"));
    return payload;
  }
  async deleteFileEntry(input: { cwd: string; path: string }): Promise<any> {
    const payload = await this.request(
      { type: "fs.entry.delete.request", ...input },
      { types: ["fs.entry.delete.response"], timeoutMs: 30000 });
    if (payload && payload.success === false) throw new Error(String(payload.error || "delete failed"));
    return payload;
  }
  async renameFileEntry(input: { cwd: string; path: string; name: string }): Promise<any> {
    const payload = await this.request(
      { type: "fs.entry.rename.request", ...input },
      { types: ["fs.entry.rename.response"], timeoutMs: 30000 });
    if (payload && payload.success === false) throw new Error(String(payload.error || "rename failed"));
    return payload;
  }
  async duplicateFileEntry(input: { cwd: string; path: string }): Promise<any> {
    const payload = await this.request(
      { type: "fs.entry.duplicate.request", ...input },
      { types: ["fs.entry.duplicate.response"], timeoutMs: 30000 });
    if (payload && payload.success === false) throw new Error(String(payload.error || "duplicate failed"));
    return payload;
  }
  async directorySuggestions(input: { query: string; cwd?: string; limit?: number }): Promise<any> {
    const payload = await this.request(
      { type: "directory_suggestions_request", ...input },
      { types: ["directory_suggestions_response"], timeoutMs: 30000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    return payload;
  }

  // ---------- workspaces ----------
  // The daemon's workspace registry: creating a terminal whose cwd is
  // not inside any registered workspace fails ("workspaceId is
  // required", or silence when no cwd is given), so the room checks
  // this list when a client connects (WS-AUTO in worker.js). Entries
  // ARE the workspace descriptors; workspaceDirectory is the
  // directory terminals must live under.
  async fetchWorkspaces(): Promise<any[]> {
    const payload = await this.request(
      { type: "fetch_workspaces_request", page: { limit: 200 } },
      { types: ["fetch_workspaces_response"], timeoutMs: 20000 });
    if (payload && payload.error) throw new Error(String(payload.error));
    return (payload && payload.entries) || [];
  }
  // findOrCreate a workspace rooted at cwd (the directory must
  // exist). Resolves with the workspace descriptor; a daemon-side
  // refusal (missing directory, permission) throws with errorCode
  // attached when the daemon provides one.
  async openProject(cwd: string): Promise<any> {
    const payload = await this.request(
      { type: "open_project_request", cwd },
      { types: ["open_project_response"], timeoutMs: 20000 });
    if (payload && payload.error) {
      const err = new Error(String(payload.error)) as Error & { errorCode?: unknown };
      err.errorCode = payload.errorCode;
      throw err;
    }
    return (payload && payload.workspace) || null;
  }
}

// Best-effort extraction of assistant message text from timeline items
// (shapes vary across versions; anything unrecognized is skipped).
function collectAssistantTexts(node: any, out: string[], depth: number): void {
  if (depth > 5 || node === null || node === undefined) return;
  if (Array.isArray(node)) { for (const el of node) collectAssistantTexts(el, out, depth + 1); return; }
  if (typeof node !== "object") return;
  const direct = extractAssistantText(node);
  if (direct) { out.push(direct); return; }
  for (const key of ["entries", "items", "timeline", "item", "messages"]) {
    if (node[key] !== undefined) collectAssistantTexts(node[key], out, depth + 1);
  }
}

function extractAssistantText(item: any): string | null {
  if (!item || typeof item !== "object") return null;
  const kind = String(item.type || item.kind || "");
  const isAssistant = kind.includes("assistant") || item.role === "assistant";
  if (!isAssistant) return null;
  if (typeof item.text === "string" && item.text) return item.text;
  if (typeof item.content === "string" && item.content) return item.content;
  if (typeof item.message === "string" && item.message) return item.message;
  const parts = item.content || item.parts || item.body;
  if (Array.isArray(parts)) {
    const texts = parts
      .filter((p: any) => p && (p.type === "text" || typeof p.text === "string"))
      .map((p: any) => (typeof p.text === "string" ? p.text : ""))
      .filter(Boolean);
    if (texts.length) return texts.join("");
  }
  return null;
}

// Factory mirroring createCloudSsh's shape: the host injects its socket
// opener (fetch-upgrade in the DO, global WebSocket in Node tests).
export function createPaseoEngine(deps: { openSocket: OpenSocket }) {
  return {
    connectPeer(offer: PaseoOffer, clientId: string): PaseoClient {
      return new PaseoClient(offer, deps.openSocket, clientId);
    },
  };
}
export type PaseoEngine = ReturnType<typeof createPaseoEngine>;
