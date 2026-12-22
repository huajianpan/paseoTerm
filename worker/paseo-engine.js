// build/node_modules/@noble/hashes/_u64.js
var fromNumH = (n) => n / 2 ** 32 | 0;
var fromNumL = (n) => n >>> 0;
function setU64FromNum(view, byteOffset, n, isLE2) {
  const h = fromNumH(n);
  const l = fromNumL(n);
  view.setUint32(byteOffset, isLE2 ? l : h, isLE2);
  view.setUint32(byteOffset + 4, isLE2 ? h : l, isLE2);
}

// build/node_modules/@noble/hashes/utils.js
function isBytes(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
}
var atitle = (title) => title ? `"${title}" ` : "";
function anumber(n, title = "") {
  if (typeof n !== "number")
    throw new TypeError(atitle(title) + "expected number, got " + typeof n);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError(atitle(title) + "expected integer >= 0, got " + n);
  return n;
}
function abytes(value, length, title = "") {
  if (isBytes(value) && (length === void 0 || value.length === length))
    return value;
  if (length !== void 0)
    anumber(length, "length");
  const bytes = isBytes(value);
  const ofLen = length !== void 0 ? ` of length ${length}` : "";
  const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
  const message = atitle(title) + "expected Uint8Array" + ofLen + ", got " + got;
  if (!bytes)
    throw new TypeError(message);
  throw new RangeError(message);
}
function ahash(h) {
  if (typeof h !== "function" || typeof h.create !== "function")
    throw new TypeError("expected hash wrapped by utils.createHasher");
  anumber(h.outputLen);
  anumber(h.blockLen);
  if (h.outputLen < 1 || h.blockLen < 1)
    throw new Error("hash blockLen / outputLen must be >= 1");
}
var aobject = (value, label) => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError((label === "object" ? "" : `"${label}" `) + "expected object, got type=" + typeof value);
};
var aopts = (value, label) => {
  aobject(value, label);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError(`"${label}" expected plain object`);
  if (Object.hasOwn(value, "__proto__"))
    throw new TypeError(`"${label}.__proto__" is not allowed`);
};
function aexists(instance, checkFinished = true) {
  if (instance.destroyed)
    throw new Error("hash was destroyed");
  if (checkFinished && instance.finished)
    throw new Error("digest() was already called");
}
function aoutput(out, instance) {
  abytes(out, void 0, "output");
  const min = instance.outputLen;
  if (!(out.length >= min)) {
    throw new RangeError('"output" expected length >= ' + min);
  }
}
function clean(...arrays) {
  for (let i = 0; i < arrays.length; i++) {
    arrays[i].fill(0);
  }
}
function createView(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
function rotr(word, shift) {
  return word << 32 - shift | word >>> shift;
}
var hasHexBuiltin = /* @__PURE__ */ (() => (
  // @ts-ignore
  typeof Uint8Array.from([]).toHex === "function" && typeof Uint8Array.fromHex === "function"
))();
var hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
function bytesToHex(bytes) {
  abytes(bytes);
  if (hasHexBuiltin)
    return bytes.toHex();
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += hexes[bytes[i]];
  }
  return hex;
}
function asciiToBase16(ch) {
  return ch >= 48 && ch <= 57 ? ch - 48 : ch >= 65 && ch <= 70 ? ch - (65 - 10) : ch >= 97 && ch <= 102 ? ch - (97 - 10) : void 0;
}
function hexToBytes(hex) {
  if (typeof hex !== "string")
    throw new TypeError("hex string expected, got " + typeof hex);
  if (hasHexBuiltin) {
    try {
      return Uint8Array.fromHex(hex);
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new RangeError(error.message);
      throw error;
    }
  }
  const hl = hex.length;
  const al = hl / 2;
  if (hl % 2)
    throw new RangeError("hex string expected, got unpadded hex of length " + hl);
  const array = new Uint8Array(al);
  for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
    const n1 = asciiToBase16(hex.charCodeAt(hi));
    const n2 = asciiToBase16(hex.charCodeAt(hi + 1));
    if (n1 === void 0 || n2 === void 0) {
      const char = hex[hi] + hex[hi + 1];
      throw new RangeError('hex string expected, got non-hex character "' + char + '" at index ' + hi);
    }
    array[ai] = n1 * 16 + n2;
  }
  return array;
}
function checkOpts(defaults, opts, title = "opts") {
  aopts(defaults, "defaults");
  if (opts !== void 0)
    aopts(opts, title);
  const merged = Object.assign(/* @__PURE__ */ Object.create(null), defaults, opts);
  return merged;
}
function createHasher(hashCons, info = {}) {
  if (typeof hashCons !== "function")
    throw new TypeError('"hashCons" expected function, got type=' + typeof hashCons);
  info = checkOpts({}, info, "info");
  const hashC = (msg, opts) => hashCons(opts).update(msg).digest();
  const tmp = hashCons(void 0);
  hashC.outputLen = tmp.outputLen;
  hashC.blockLen = tmp.blockLen;
  hashC.canXOF = tmp.canXOF;
  hashC.create = (opts) => hashCons(opts);
  Object.assign(hashC, info);
  return Object.freeze(hashC);
}
function randomBytes(bytesLength = 32) {
  anumber(bytesLength, "bytesLength");
  const cr = typeof globalThis === "object" ? globalThis.crypto : null;
  if (typeof cr?.getRandomValues !== "function")
    throw new Error("crypto.getRandomValues must be defined");
  if (bytesLength > 65536)
    throw new RangeError(`"bytesLength" expected <= 65536, got ${bytesLength}`);
  return cr.getRandomValues(new Uint8Array(bytesLength));
}
var oidNist = (suffix) => ({
  // Current NIST hashAlgs suffixes used here fit in one DER subidentifier octet.
  // Larger suffix values would need base-128 OID encoding and a different length byte.
  oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
});

// build/node_modules/@noble/hashes/_md.js
function Chi(a, b, c) {
  return a & b ^ ~a & c;
}
function Maj(a, b, c) {
  return a & b ^ a & c ^ b & c;
}
var HashMD = class {
  blockLen;
  outputLen;
  canXOF = false;
  padOffset;
  isLE;
  // For partial updates less than block size
  buffer;
  view;
  finished = false;
  length = 0;
  pos = 0;
  destroyed = false;
  constructor(blockLen, outputLen, padOffset, isLE2) {
    this.blockLen = blockLen;
    this.outputLen = outputLen;
    this.padOffset = padOffset;
    this.isLE = isLE2;
    this.buffer = new Uint8Array(blockLen);
    this.view = createView(this.buffer);
  }
  update(data) {
    aexists(this);
    abytes(data);
    const { view, buffer, blockLen } = this;
    const len = data.length;
    let processed = false;
    for (let pos = 0; pos < len; ) {
      const take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        const dataView = createView(data);
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(dataView, pos);
        processed = true;
        continue;
      }
      buffer.set(pos === 0 && take === len ? data : data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      pos += take;
      if (this.pos === blockLen) {
        this.process(view, 0);
        this.pos = 0;
        processed = true;
      }
    }
    this.length += data.length;
    if (processed)
      this.roundClean();
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    this.finished = true;
    const { buffer, view, blockLen, isLE: isLE2 } = this;
    let { pos } = this;
    buffer[pos++] = 128;
    buffer.fill(0, pos);
    if (this.padOffset > blockLen - pos) {
      this.process(view, 0);
      buffer.fill(0);
    }
    setU64FromNum(view, blockLen - 8, this.length * 8, isLE2);
    this.process(view, 0);
    this.roundClean();
    const oview = out === buffer ? view : createView(out);
    const len = this.outputLen;
    const outLen = len / 4;
    const state = this.get();
    if (len % 4 || outLen > state.length)
      throw new Error("invalid outputLen");
    for (let i = 0; i < outLen; i++)
      oview.setUint32(4 * i, state[i], isLE2);
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
  _cloneIntoMeta(to) {
    const { buffer, length, finished, destroyed, pos } = this;
    to.destroyed = destroyed;
    to.finished = finished;
    to.length = length;
    to.pos = pos;
    if (pos)
      to.buffer.set(buffer);
    return to;
  }
  clone() {
    return this._cloneInto();
  }
};
var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);

// build/node_modules/@noble/hashes/sha2.js
var SHA256_K = /* @__PURE__ */ Uint32Array.from([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);
var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
var SHA2_32B = class extends HashMD {
  // We cannot use array here since array allows indexing by variable
  // which means optimizer/compiler cannot use registers.
  // Numeric initializers matter: starting the fields as `undefined` changes
  // V8's field representation and makes sha256 3x slower (measured).
  A = 0;
  B = 0;
  C = 0;
  D = 0;
  E = 0;
  F = 0;
  G = 0;
  H = 0;
  constructor(outputLen, IV) {
    super(64, outputLen, 8, false);
    this.A = IV[0] | 0;
    this.B = IV[1] | 0;
    this.C = IV[2] | 0;
    this.D = IV[3] | 0;
    this.E = IV[4] | 0;
    this.F = IV[5] | 0;
    this.G = IV[6] | 0;
    this.H = IV[7] | 0;
  }
  get() {
    const { A, B, C, D, E, F, G, H } = this;
    return [A, B, C, D, E, F, G, H];
  }
  // prettier-ignore
  set(A, B, C, D, E, F, G, H) {
    this.A = A | 0;
    this.B = B | 0;
    this.C = C | 0;
    this.D = D | 0;
    this.E = E | 0;
    this.F = F | 0;
    this.G = G | 0;
    this.H = H | 0;
  }
  _cloneInto(to) {
    (to ||= new this.constructor()).set(...this.get());
    return this._cloneIntoMeta(to);
  }
  process(view, offset) {
    for (let i = 0; i < 16; i++, offset += 4)
      SHA256_W[i] = view.getUint32(offset, false);
    for (let i = 16; i < 64; i++) {
      const W15 = SHA256_W[i - 15];
      const W2 = SHA256_W[i - 2];
      const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
      const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
      SHA256_W[i] = s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16] | 0;
    }
    let { A, B, C, D, E, F, G, H } = this;
    for (let i = 0; i < 64; i++) {
      const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
      const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i] + SHA256_W[i] | 0;
      const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
      const T2 = sigma0 + Maj(A, B, C) | 0;
      H = G;
      G = F;
      F = E;
      E = D + T1 | 0;
      D = C;
      C = B;
      B = A;
      A = T1 + T2 | 0;
    }
    A = A + this.A | 0;
    B = B + this.B | 0;
    C = C + this.C | 0;
    D = D + this.D | 0;
    E = E + this.E | 0;
    F = F + this.F | 0;
    G = G + this.G | 0;
    H = H + this.H | 0;
    this.set(A, B, C, D, E, F, G, H);
  }
  roundClean() {
    clean(SHA256_W);
  }
  destroy() {
    this.destroyed = true;
    this.set(0, 0, 0, 0, 0, 0, 0, 0);
    clean(this.buffer);
  }
};
var _SHA256 = class extends SHA2_32B {
  constructor() {
    super(32, SHA256_IV);
  }
};
var sha256 = /* @__PURE__ */ createHasher(
  () => new _SHA256(),
  /* @__PURE__ */ oidNist(1)
);

// build/node_modules/@noble/curves/utils.js
function aarray(item, title, inner = () => {
}) {
  if (!Array.isArray(item))
    throw new TypeError(`"${title}" expected array, got type=${typeof item}`);
  for (let i = 0; i < item.length; i++)
    inner(item[i], `${title}[${i}]`);
  return item;
}
var abytes2 = (value, length, title) => abytes(value, length, title);
var anumber2 = anumber;
function aobject2(value, title = "object") {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(title === "object" ? "expected valid options object" : `"${title}" expected object, got type=${typeof value}`);
  return value;
}
function afunction(value, title) {
  if (typeof value !== "function")
    throw new TypeError(`"${title}" is invalid: expected function, got ${typeof value}`);
  return value;
}
var bytesToHex2 = bytesToHex;
var hexToBytes2 = (hex) => hexToBytes(hex);
var isBytes2 = isBytes;
var randomBytes2 = (bytesLength) => randomBytes(bytesLength);
var _0n = /* @__PURE__ */ BigInt(0);
var _1n = /* @__PURE__ */ BigInt(1);
var atitle2 = (title) => title ? `"${title}" ` : "";
function abool(value, title = "") {
  if (typeof value !== "boolean")
    throw new TypeError(atitle2(title) + "expected boolean, got type=" + typeof value);
  return value;
}
function abignumber(n) {
  if (typeof n === "bigint") {
    if (!isPosBig(n))
      throw new RangeError("positive bigint expected, got " + n);
  } else
    anumber2(n);
  return n;
}
function asafenumber(value, title = "") {
  if (typeof value !== "number") {
    const prefix = title && `"${title}" `;
    throw new TypeError(prefix + "expected number, got type=" + typeof value);
  }
  if (!Number.isSafeInteger(value)) {
    const prefix = title && `"${title}" `;
    throw new RangeError(prefix + "expected safe integer, got " + value);
  }
}
function hexToNumber(hex) {
  if (typeof hex !== "string")
    throw new TypeError("hex string expected, got " + typeof hex);
  return hex === "" ? _0n : BigInt("0x" + hex);
}
function bytesToNumberBE(bytes) {
  return hexToNumber(bytesToHex(bytes));
}
function bytesToNumberLE(bytes) {
  return hexToNumber(bytesToHex(copyBytes(abytes(bytes)).reverse()));
}
function numberToBytesBE(n, len) {
  anumber(len);
  if (len === 0)
    throw new Error("zero output length is invalid");
  n = abignumber(n);
  const expectedLen = len * 2;
  const hex = n.toString(16);
  if (hex.length > expectedLen)
    throw new RangeError("number is too large");
  return hexToBytes(hex.padStart(expectedLen, "0"));
}
function numberToBytesLE(n, len) {
  return numberToBytesBE(n, len).reverse();
}
function copyBytes(bytes) {
  return Uint8Array.from(abytes2(bytes));
}
function isPosBig(n) {
  return typeof n === "bigint" && _0n <= n;
}
function inRange(n, min, max) {
  return isPosBig(n) && isPosBig(min) && isPosBig(max) && min <= n && n < max;
}
function aInRange(title, n, min, max) {
  if (!inRange(n, min, max))
    throw new RangeError("expected valid " + title + ": " + min + " <= n < " + max + ", got " + n);
}
function bitLen(n) {
  if (n < _0n)
    throw new Error("expected non-negative bigint, got " + n);
  return n === _0n ? 0 : n.toString(2).length;
}
var bitMask = (n) => {
  asafenumber(n, "n");
  return (_1n << BigInt(n)) - _1n;
};
function validateObject(object, fields = {}, optFields = {}, title = "object") {
  aobject2(object, title);
  aobject2(fields, "fields");
  aobject2(optFields, "optFields");
  function checkField(fieldName, expectedType, isOpt) {
    const label = title === "object" ? `param "${String(fieldName)}"` : `"${title}.${String(fieldName)}"`;
    const val = object[fieldName];
    if (!Object.hasOwn(object, fieldName) && (isOpt ? val !== void 0 : expectedType !== "function")) {
      throw new TypeError(`${label} is invalid: expected own property`);
    }
    if (isOpt && val === void 0)
      return;
    const current = typeof val;
    if (current !== expectedType || val === null)
      throw new TypeError(`${label} is invalid: expected ${expectedType}, got ${current}`);
  }
  const iter = (f, isOpt) => Object.entries(f).forEach(([k, v]) => checkField(k, v, isOpt));
  iter(fields, false);
  iter(optFields, true);
}

// build/node_modules/@noble/curves/abstract/modular.js
var _0n2 = /* @__PURE__ */ BigInt(0);
var _1n2 = /* @__PURE__ */ BigInt(1);
var _2n = /* @__PURE__ */ BigInt(2);
var _3n = /* @__PURE__ */ BigInt(3);
var _4n = /* @__PURE__ */ BigInt(4);
var _5n = /* @__PURE__ */ BigInt(5);
var _7n = /* @__PURE__ */ BigInt(7);
var _8n = /* @__PURE__ */ BigInt(8);
var _9n = /* @__PURE__ */ BigInt(9);
var _15n = /* @__PURE__ */ BigInt(15);
var _16n = /* @__PURE__ */ BigInt(16);
var POW_WINDOWED_MIN = /* @__PURE__ */ BigInt("0x10000000000000000");
function mod(a, b) {
  if (b <= _0n2)
    throw new Error("mod: expected positive modulus, got " + b);
  const result = a % b;
  return result >= _0n2 ? result : b + result;
}
function pow(num, power, modulo) {
  if (modulo <= _1n2)
    throw new Error("pow: expected modulus > 1, got " + modulo);
  if (typeof power !== "bigint")
    throw new TypeError("invalid exponent: expected bigint, got " + typeof power);
  if (power < _0n2)
    throw new Error("invalid exponent, negatives unsupported");
  if (power === _0n2)
    return _1n2;
  if (power === _1n2)
    return num;
  let d = num % modulo;
  if (d < _0n2)
    d += modulo;
  if (power < POW_WINDOWED_MIN) {
    let p2 = _1n2;
    while (power > _0n2) {
      if (power & _1n2)
        p2 = p2 * d % modulo;
      d = d * d % modulo;
      power >>= _1n2;
    }
    return p2;
  }
  const digits = [];
  while (power > _0n2) {
    digits.push(Number(power & _15n));
    power >>= _4n;
  }
  const table = new Array(16);
  table[0] = _1n2;
  table[1] = d;
  for (let i = 2; i < 16; i++)
    table[i] = table[i - 1] * d % modulo;
  let p = table[digits[digits.length - 1]];
  for (let w = digits.length - 2; w >= 0; w--) {
    p = p * p % modulo;
    p = p * p % modulo;
    p = p * p % modulo;
    p = p * p % modulo;
    const digit = digits[w];
    if (digit !== 0)
      p = p * table[digit] % modulo;
  }
  return p;
}
function pow2(x, power, modulo) {
  if (modulo <= _1n2)
    throw new Error("pow2: expected modulus > 1, got " + modulo);
  if (power < _0n2)
    throw new Error("pow2: expected non-negative exponent, got " + power);
  let res = x;
  while (power-- > _0n2) {
    res *= res;
    res %= modulo;
  }
  return res;
}
function invert(number, modulo) {
  if (number === _0n2)
    throw new Error("invert: expected non-zero number");
  if (modulo <= _1n2)
    throw new Error("invert: expected modulus > 1, got " + modulo);
  let a = mod(number, modulo);
  let b = modulo;
  let x = _0n2, u = _1n2;
  while (a !== _0n2) {
    const q = b / a;
    const r = b - a * q;
    const m = x - u * q;
    b = a, a = r, x = u, u = m;
  }
  const gcd = b;
  if (gcd !== _1n2)
    throw new Error("invert: does not exist");
  return mod(x, modulo);
}
function assertIsSquare(Fp, root, n) {
  const F = Fp;
  if (!F.eql(F.sqr(root), n))
    throw new Error("Cannot find square root");
}
function aoddModulus(order, fnName) {
  if ((order & _1n2) === _0n2)
    throw new Error(fnName + ": expected odd modulus, got " + order);
}
function sqrt3mod4(Fp, n) {
  const F = Fp;
  const p1div4 = (F.ORDER + _1n2) / _4n;
  const root = F.pow(n, p1div4);
  assertIsSquare(F, root, n);
  return root;
}
function sqrt5mod8(Fp, n) {
  const F = Fp;
  const p5div8 = (F.ORDER - _5n) / _8n;
  const n2 = F.mul(n, _2n);
  const v = F.pow(n2, p5div8);
  const nv = F.mul(n, v);
  const i = F.mul(F.mul(nv, _2n), v);
  const root = F.mul(nv, F.sub(i, F.ONE));
  assertIsSquare(F, root, n);
  return root;
}
function sqrt9mod16(P) {
  const Fp_ = Field(P);
  const tn = tonelliShanks(P);
  const c1 = tn(Fp_, Fp_.neg(Fp_.ONE));
  const c2 = tn(Fp_, c1);
  const c3 = tn(Fp_, Fp_.neg(c1));
  const c4 = (P + _7n) / _16n;
  return ((Fp, n) => {
    const F = Fp;
    let tv1 = F.pow(n, c4);
    let tv2 = F.mul(tv1, c1);
    const tv3 = F.mul(tv1, c2);
    const tv4 = F.mul(tv1, c3);
    const e1 = F.eql(F.sqr(tv2), n);
    const e2 = F.eql(F.sqr(tv3), n);
    tv1 = F.cmov(tv1, tv2, e1);
    tv2 = F.cmov(tv4, tv3, e2);
    const e3 = F.eql(F.sqr(tv2), n);
    const root = F.cmov(tv1, tv2, e3);
    assertIsSquare(F, root, n);
    return root;
  });
}
function tonelliShanks(P) {
  if (P < _3n)
    throw new Error("sqrt is not defined for small field");
  aoddModulus(P, "tonelliShanks");
  let Q = P - _1n2;
  let S = 0;
  while (Q % _2n === _0n2) {
    Q /= _2n;
    S++;
  }
  let Z = _2n;
  const _Fp = Field(P);
  while (FpLegendre(_Fp, Z) === 1) {
    if (Z++ > 1e3)
      throw new Error("Cannot find square root: probably non-prime P");
  }
  if (S === 1)
    return sqrt3mod4;
  let cc = _Fp.pow(Z, Q);
  const Q1div2 = (Q + _1n2) / _2n;
  return function tonelliSlow(Fp, n) {
    const F = Fp;
    if (F.is0(n))
      return n;
    if (FpLegendre(F, n) !== 1)
      throw new Error("Cannot find square root");
    let M = S;
    let c = F.mul(F.ONE, cc);
    let t = F.pow(n, Q);
    let R = F.pow(n, Q1div2);
    while (!F.eql(t, F.ONE)) {
      if (F.is0(t))
        throw new Error("Cannot find square root: probably non-prime P");
      let i = 1;
      let t_tmp = F.sqr(t);
      while (!F.eql(t_tmp, F.ONE)) {
        i++;
        t_tmp = F.sqr(t_tmp);
        if (i === M)
          throw new Error("Cannot find square root");
      }
      const exponent = _1n2 << BigInt(M - i - 1);
      const b = F.pow(c, exponent);
      M = i;
      c = F.sqr(b);
      t = F.mul(t, c);
      R = F.mul(R, b);
    }
    return R;
  };
}
function FpSqrt(P) {
  aoddModulus(P, "Fp.sqrt");
  if (P % _4n === _3n)
    return sqrt3mod4;
  if (P % _8n === _5n)
    return sqrt5mod8;
  if (P % _16n === _9n)
    return sqrt9mod16(P);
  return tonelliShanks(P);
}
var isNegativeLE = (num, modulo) => (mod(num, modulo) & _1n2) === _1n2;
var FIELD_FIELDS = [
  "create",
  "isValid",
  "is0",
  "neg",
  "inv",
  "sqrt",
  "sqr",
  "eql",
  "add",
  "sub",
  "mul",
  "pow",
  "div",
  "addN",
  "subN",
  "mulN",
  "sqrN"
];
function validateField(field) {
  aobject2(field, "field");
  if (typeof field.ORDER !== "bigint")
    throw new TypeError('param "ORDER" is invalid: expected bigint, got ' + typeof field.ORDER);
  asafenumber(field.BYTES, "BYTES");
  asafenumber(field.BITS, "BITS");
  for (const name of FIELD_FIELDS)
    afunction(field[name], "field." + name);
  if (field.BYTES < 1 || field.BITS < 1)
    throw new Error("invalid field: expected BYTES/BITS > 0");
  if (field.ORDER <= _1n2)
    throw new Error("invalid field: expected ORDER > 1, got " + field.ORDER);
  return field;
}
function FpInvertBatch(Fp, nums, passZero = false) {
  validateField(Fp);
  aarray(nums, "nums");
  abool(passZero, "passZero");
  const F = Fp;
  const inverted = new Array(nums.length).fill(passZero ? F.ZERO : void 0);
  const multipliedAcc = nums.reduce((acc, num, i) => {
    if (F.is0(num))
      return acc;
    inverted[i] = acc;
    return F.mul(acc, num);
  }, F.ONE);
  const invertedAcc = F.inv(multipliedAcc);
  nums.reduceRight((acc, num, i) => {
    if (F.is0(num))
      return acc;
    inverted[i] = F.mul(acc, inverted[i]);
    return F.mul(acc, num);
  }, invertedAcc);
  return inverted;
}
function FpLegendre(Fp, n) {
  validateField(Fp);
  const F = Fp;
  aoddModulus(F.ORDER, "FpLegendre");
  const p1mod2 = (F.ORDER - _1n2) / _2n;
  const powered = F.pow(n, p1mod2);
  const yes = F.eql(powered, F.ONE);
  const zero = F.eql(powered, F.ZERO);
  const no = F.eql(powered, F.neg(F.ONE));
  if (!yes && !zero && !no)
    throw new Error("invalid Legendre symbol result");
  return yes ? 1 : zero ? 0 : -1;
}
function nLength(n, nBitLength) {
  if (nBitLength !== void 0)
    anumber2(nBitLength);
  if (n <= _0n2)
    throw new Error("invalid n length: expected positive n, got " + n);
  if (nBitLength !== void 0 && nBitLength < 1)
    throw new Error("invalid n length: expected positive bit length, got " + nBitLength);
  const bits = bitLen(n);
  if (nBitLength !== void 0 && nBitLength < bits)
    throw new Error(`invalid n length: expected nBitLength (${nBitLength}) >= bitLen(n) (${bits})`);
  const _nBitLength = nBitLength !== void 0 ? nBitLength : bits;
  const nByteLength = Math.ceil(_nBitLength / 8);
  return { nBitLength: _nBitLength, nByteLength };
}
var FIELD_SQRT = /* @__PURE__ */ new WeakMap();
var _Field = class {
  ORDER;
  BITS;
  BYTES;
  isLE;
  ZERO = _0n2;
  ONE = _1n2;
  _lengths;
  _mod;
  constructor(ORDER, opts = {}) {
    if (ORDER <= _1n2)
      throw new Error("invalid field: expected ORDER > 1, got " + ORDER);
    let _nbitLength = void 0;
    this.isLE = false;
    if (opts != null && typeof opts === "object") {
      if (typeof opts.BITS === "number")
        _nbitLength = opts.BITS;
      if (typeof opts.sqrt === "function")
        Object.defineProperty(this, "sqrt", { value: opts.sqrt, enumerable: true });
      if (typeof opts.isLE === "boolean")
        this.isLE = opts.isLE;
      if (opts.allowedLengths)
        this._lengths = Object.freeze(opts.allowedLengths.slice());
      if (typeof opts.modFromBytes === "boolean")
        this._mod = opts.modFromBytes;
    }
    const { nBitLength, nByteLength } = nLength(ORDER, _nbitLength);
    if (nByteLength > 2048)
      throw new Error("invalid field: expected ORDER of <= 2048 bytes");
    this.ORDER = ORDER;
    this.BITS = nBitLength;
    this.BYTES = nByteLength;
    Object.freeze(this);
  }
  create(num) {
    return mod(num, this.ORDER);
  }
  isValid(num) {
    if (typeof num !== "bigint")
      throw new TypeError("invalid field element: expected bigint, got " + typeof num);
    return _0n2 <= num && num < this.ORDER;
  }
  is0(num) {
    return num === _0n2;
  }
  // is valid and invertible
  isValidNot0(num) {
    return !this.is0(num) && this.isValid(num);
  }
  isOdd(num) {
    return (num & _1n2) === _1n2;
  }
  neg(num) {
    return mod(-num, this.ORDER);
  }
  eql(lhs, rhs) {
    return lhs === rhs;
  }
  sqr(num) {
    return mod(num * num, this.ORDER);
  }
  add(lhs, rhs) {
    return mod(lhs + rhs, this.ORDER);
  }
  sub(lhs, rhs) {
    return mod(lhs - rhs, this.ORDER);
  }
  mul(lhs, rhs) {
    return mod(lhs * rhs, this.ORDER);
  }
  pow(num, power) {
    return pow(num, power, this.ORDER);
  }
  div(lhs, rhs) {
    return mod(lhs * invert(rhs, this.ORDER), this.ORDER);
  }
  // Same as above, but doesn't normalize
  sqrN(num) {
    return num * num;
  }
  addN(lhs, rhs) {
    return lhs + rhs;
  }
  subN(lhs, rhs) {
    return lhs - rhs;
  }
  mulN(lhs, rhs) {
    return lhs * rhs;
  }
  inv(num) {
    return invert(num, this.ORDER);
  }
  sqrt(num) {
    let sqrt = FIELD_SQRT.get(this);
    if (!sqrt)
      FIELD_SQRT.set(this, sqrt = FpSqrt(this.ORDER));
    return sqrt(this, num);
  }
  toBytes(num) {
    return this.isLE ? numberToBytesLE(num, this.BYTES) : numberToBytesBE(num, this.BYTES);
  }
  fromBytes(bytes, skipValidation = false) {
    abytes2(bytes);
    const { _lengths: allowedLengths, BYTES, isLE: isLE2, ORDER, _mod: modFromBytes } = this;
    if (allowedLengths) {
      if (bytes.length < 1 || !allowedLengths.includes(bytes.length) || bytes.length > BYTES) {
        throw new Error("Field.fromBytes: expected " + allowedLengths + " bytes, got " + bytes.length);
      }
      const padded = new Uint8Array(BYTES);
      padded.set(bytes, isLE2 ? 0 : padded.length - bytes.length);
      bytes = padded;
    }
    if (bytes.length !== BYTES)
      throw new Error("Field.fromBytes: expected " + BYTES + " bytes, got " + bytes.length);
    let scalar = isLE2 ? bytesToNumberLE(bytes) : bytesToNumberBE(bytes);
    if (modFromBytes)
      scalar = mod(scalar, ORDER);
    if (!skipValidation) {
      if (!this.isValid(scalar))
        throw new Error("invalid field element: outside of range 0..ORDER");
    }
    return scalar;
  }
  // TODO: we don't need it here, move out to separate fn
  invertBatch(lst) {
    return FpInvertBatch(this, lst, true);
  }
  // We can't move this out because Fp6, Fp12 implement it
  // and it's unclear what to return in there.
  cmov(a, b, condition) {
    abool(condition, "condition");
    return condition ? b : a;
  }
};
function Field(ORDER, opts = {}) {
  Object.freeze(_Field.prototype);
  return new _Field(ORDER, opts);
}

// build/node_modules/@noble/curves/abstract/curve.js
var _0n3 = /* @__PURE__ */ BigInt(0);
var _1n3 = /* @__PURE__ */ BigInt(1);
var _4n2 = /* @__PURE__ */ BigInt(4);
var BLIND_BYTES = 16;
var BLIND_BITS = 128;
var FW_WINDOW = 5;
var TABLE_BYTES_MAX = /* @__PURE__ */ (() => 2 ** 31)();
function validatePointCons(Point) {
  const pc = Point;
  if (typeof pc !== "function")
    throw new TypeError('"Point" expected constructor, got type=' + typeof Point);
  afunction(pc.fromAffine, "Point.fromAffine");
  afunction(pc.fromBytes, "Point.fromBytes");
  afunction(pc.fromHex, "Point.fromHex");
  aobject2(pc.BASE, "Point.BASE");
  aobject2(pc.ZERO, "Point.ZERO");
  validateField(pc.Fp);
  validateField(pc.Fn);
}
function normalizeZ(c, points) {
  validatePointCons(c);
  validateMSMPoints(points, c);
  const invertedZs = FpInvertBatch(c.Fp, points.map((p) => p.Z));
  return points.map((p, i) => c.fromAffine(p.toAffine(invertedZs[i])));
}
function validateW(W, bits, min = 1) {
  if (!Number.isSafeInteger(W) || W < min || W > bits)
    throw new Error("invalid window size, expected [" + min + ".." + bits + "], got W=" + W);
}
function validateTableBytes(numPoints, fpBytes) {
  const bytes = numPoints * (4 * fpBytes + 128);
  if (bytes > TABLE_BYTES_MAX)
    throw new Error("invalid window size: table would need ~" + Math.ceil(bytes / 2 ** 20) + " MiB, max " + TABLE_BYTES_MAX / 2 ** 20 + " MiB");
}
function probeRandomBytes(randomBytes4, length) {
  if (randomBytes4 === void 0)
    return void 0;
  afunction(randomBytes4, "randomBytes");
  try {
    const probe = randomBytes4(length);
    if (!isBytes2(probe) || probe.length !== length)
      return void 0;
  } catch {
    return void 0;
  }
  return randomBytes4;
}
function validateMSMPoints(points, c) {
  aarray(points, "points");
  points.forEach((p, i) => {
    if (!(p instanceof c))
      throw new Error("invalid point at index " + i);
  });
}
function validateMSMScalars(scalars, field, maxScalar) {
  if (!Array.isArray(scalars))
    throw new Error("array of scalars expected");
  scalars.forEach((s, i) => {
    const ok = maxScalar === void 0 ? field.isValid(s) : isPosBig(s) && s < maxScalar;
    if (!ok)
      throw new Error("invalid scalar at index " + i);
  });
}
var pointWindowSizes = /* @__PURE__ */ new WeakMap();
function getWindowSize(P) {
  return pointWindowSizes.get(P) || 1;
}
function oddMultiples(p, size) {
  const dbl = p.double();
  const t = [p];
  for (let j = 1; j < size; j++)
    t.push(t[j - 1].add(dbl));
  return t;
}
function wnafDigits(n, W) {
  const size = 2 ** W;
  const half = size / 2;
  const mask = BigInt(size - 1);
  const d = [];
  while (n > _0n3) {
    let w = 0;
    if (n & _1n3) {
      w = Number(n & mask);
      if (w >= half)
        w -= size;
      n -= BigInt(w);
    }
    d.push(w);
    n >>= _1n3;
  }
  return d;
}
function signedWindowDigits(n, W, windows) {
  const size = 2 ** W;
  const half = size / 2;
  const mask = BigInt(size - 1);
  const shiftBy = BigInt(W);
  const d = [];
  for (let w = 0; w < windows; w++) {
    let v = Number(n & mask);
    n >>= shiftBy;
    if (v > half) {
      v -= size;
      n += _1n3;
    }
    d.push(v);
  }
  if (n !== _0n3)
    throw new Error("invalid wnaf");
  return d;
}
function wnafWalk(zero, tables, digits) {
  let max = 0;
  for (const d of digits)
    max = Math.max(max, d.length);
  let acc = zero;
  for (let bit = max - 1; bit >= 0; bit--) {
    if (bit !== max - 1)
      acc = acc.double();
    for (let i = 0; i < digits.length; i++) {
      const w = digits[i][bit];
      if (w) {
        const item = tables[i][Math.abs(w) - 1 >> 1];
        acc = acc.add(w < 0 ? item.negate() : item);
      }
    }
  }
  return acc;
}
var ScalarMultiplier = class {
  Point;
  BASE;
  ZERO;
  randomBytes;
  wnafPrecomputes = /* @__PURE__ */ new WeakMap();
  baseCanBeBlinded;
  bits;
  // Parametrized with a given Point class (not individual point)
  constructor(Point, randomBytes4) {
    validatePointCons(Point);
    this.randomBytes = probeRandomBytes(randomBytes4, BLIND_BYTES);
    this.Point = Point;
    this.BASE = Point.BASE;
    this.ZERO = Point.ZERO;
    this.bits = Point.Fn.BITS;
  }
  /**
   * Creates a signed fixed-window wNAF precomputation table: for every window w, the
   * multiples `[1..2^(W−1)]⋅2^(w⋅W)⋅P`, flattened. All doublings are baked into the table,
   * so cached multiplication is additions-only. `windows = ceil(bits/W) + 1`: the extra
   * window absorbs the final carry of signed-digit recoding.
   * For a 256-bit curve and W=6, the table is 44⋅32 = 1408 points.
   * @param point - Point instance
   * @param W - window size
   * @param bits - scalar bitlength the table must cover
   */
  buildWnafTable(point, W, bits) {
    const windows = Math.ceil(bits / W) + 1;
    const half = 2 ** (W - 1);
    const comp = [];
    let base = point;
    for (let w = 0; w < windows; w++) {
      let acc = base;
      for (let i = 0; i < half; i++) {
        comp.push(acc);
        acc = acc.add(base);
      }
      base = comp[comp.length - 1].double();
    }
    return { W, bits, windows, comp };
  }
  /**
   * Implements ec multiplication using precomputed signed fixed-window wNAF tables.
   * Constant-time: fixed window count with one table addition per window — zero digits feed
   * the fake accumulator — and no doublings; the lookup scans the whole window slice.
   * Scalar bounds are validated by the public entry points ({@link ScalarMultiplier.mulCT},
   * {@link ScalarMultiplier.mulCTBlinded}, {@link ScalarMultiplier.mulUnsafe});
   * signedWindowDigits throws if `n` exceeds the table.
   * @returns real and fake (for const-time) points
   */
  wnafCachedCT(precomputes, n) {
    const { W, windows, comp } = precomputes;
    const half = 2 ** (W - 1);
    const digits = signedWindowDigits(n, W, windows);
    let p = this.ZERO;
    let f = this.BASE;
    for (let w = 0; w < windows; w++) {
      const digit = digits[w];
      const start = w * half;
      const idx = Math.abs(digit) - 1;
      let sel = comp[start];
      for (let i = 1; i < half; i++)
        sel = i === idx ? comp[start + i] : sel;
      const neg = sel.negate();
      if (digit === 0)
        f = f.add(comp[start]);
      else
        p = p.add(digit < 0 ? neg : sel);
    }
    return { p, f };
  }
  // Cache key is point identity plus (W, bits); at most two entries exist per point (public-width
  // `Fn.BITS` and blinded `Fn.BITS + BLIND_BITS`). Callers must not reuse the same point with
  // incompatible `transform(...)` layouts and expect a separate cache entry.
  getWnafPrecomputes(W, point, bits, transform) {
    let entries = this.wnafPrecomputes.get(point);
    let comp = entries?.find((entry) => entry.W === W && entry.bits === bits);
    if (!comp) {
      comp = this.buildWnafTable(point, W, bits);
      if (typeof transform === "function")
        comp = { ...comp, comp: transform(comp.comp) };
      if (!entries) {
        entries = [];
        this.wnafPrecomputes.set(point, entries);
      }
      entries.push(comp);
    }
    return comp;
  }
  assertPoint(point) {
    if (!(point instanceof this.Point))
      throw new TypeError('"point" expected Point instance, got type=' + typeof point);
  }
  // Shared prologue of the constant-time entry points. Rejects scalar 0: in key/signature-style
  // callers a zero scalar means broken upstream plumbing, and concrete Points already reject it.
  // Uses inRange instead of Fn.isValidNot0: validateField() only certifies the arithmetic subset.
  validateMulInput(point, scalar) {
    this.assertPoint(point);
    if (!inRange(scalar, _1n3, this.Point.Fn.ORDER))
      throw new Error("invalid scalar");
  }
  // Constant-time dispatch shared by mulCT / mulCTBlinded. Un-precomputed points (W===1, e.g.
  // ECDH peer keys) skip building a throwaway cached table in favor of a small fixed-window
  // multiply. `n` must be < 2^bits.
  runCT(point, n, bits, transform) {
    const W = getWindowSize(point);
    if (W === 1)
      return this.fixedWindowCT(point, n, bits);
    return this.wnafCachedCT(this.getWnafPrecomputes(W, point, bits, transform), n);
  }
  mulCT(point, scalar, transform) {
    this.validateMulInput(point, scalar);
    return this.runCT(point, scalar, this.bits, transform);
  }
  mulCTBlinded(point, scalar, transform) {
    this.validateMulInput(point, scalar);
    if (this.randomBytes === void 0)
      throw new Error("randomBytes is required for scalar blinding");
    const bits = this.Point.Fn.BITS + BLIND_BITS;
    const blind = this.randomBytes(BLIND_BYTES);
    if (!isBytes2(blind) || blind.length !== BLIND_BYTES)
      throw new Error("randomBytes returned invalid byte array");
    blind[0] = blind[0] & 63 | 128;
    const n = scalar + bytesToNumberBE(blind) * this.Point.Fn.ORDER;
    return this.runCT(point, n, bits, transform);
  }
  /**
   * Constant-time multiplication `n*point` for an un-precomputed point, via a small fixed window.
   * A cached wNAF table only pays off when reused; a flat 2^FW_WINDOW table (`size-1` adds) is
   * far cheaper to build for a single use. The point-operation sequence is independent of `n`:
   * build the table, then per window exactly FW_WINDOW doublings, a data-oblivious scan over
   * every table entry, and one addition (adds the identity when the window digit is 0 — never
   * skipped).
   *
   * `n` must be `< 2^bits`. Assumes complete addition (adding the identity costs the same as any
   * add), which holds for the Weierstrass/Edwards point types used here. The table is left in
   * projective form (no normalizeZ): normalizing this small a table costs more than the
   * mixed-add savings it would buy for a single multiply.
   * @returns real point `p`; `f` duplicates it only to match {@link wnafCachedCT}'s return shape
   * (this path needs no fake accumulator — its op-count is already scalar-independent).
   */
  fixedWindowCT(point, n, bits) {
    const W = FW_WINDOW;
    const size = 1 << W;
    const mask = bitMask(W);
    const table = new Array(size);
    table[0] = this.ZERO;
    for (let i = 1; i < size; i++)
      table[i] = table[i - 1].add(point);
    const windows = Math.ceil(bits / W);
    let acc = this.ZERO;
    for (let window = windows - 1; window >= 0; window--) {
      if (window !== windows - 1)
        for (let d = 0; d < W; d++)
          acc = acc.double();
      const digit = Number(n >> BigInt(window * W) & mask);
      let sel = table[0];
      for (let i = 1; i < size; i++)
        sel = i === digit ? table[i] : sel;
      acc = acc.add(sel);
    }
    return { p: acc, f: acc };
  }
  shouldBlind(point, cofactor) {
    if (this.randomBytes === void 0)
      return false;
    if (cofactor === _1n3)
      return true;
    if (point !== this.BASE)
      return false;
    if (this.baseCanBeBlinded === void 0)
      this.baseCanBeBlinded = this.mulUnsafe(this.BASE, this.Point.Fn.ORDER).is0();
    return this.baseCanBeBlinded;
  }
  mulSecret(point, scalar, cofactor, transform) {
    return this.shouldBlind(point, cofactor) ? this.mulCTBlinded(point, scalar, transform) : this.mulCT(point, scalar, transform);
  }
  mulUnsafe(point, scalar, transform) {
    this.assertPoint(point);
    if (!isPosBig(scalar))
      throw new Error("invalid scalar");
    const W = getWindowSize(point);
    if (W === 1 || scalar >= this.Point.Fn.ORDER)
      return mulAddUnsafe(this.Point, [point], [scalar], true);
    const precomputes = this.getWnafPrecomputes(W, point, this.bits, transform);
    return this.wnafCachedCT(precomputes, scalar).p;
  }
  // Remembers the window size used for precomputed wNAF multiplication of the given point
  // and drops any previously built tables. Usually only the base point is precomputed.
  // W=1 resets the point to the un-precomputed (table-less) paths.
  // W is additionally capped so tables stay under ~2 GiB ({@link TABLE_BYTES_MAX}).
  setWindowSize(point, W) {
    this.assertPoint(point);
    validateW(W, this.bits);
    const windows = Math.ceil((this.bits + BLIND_BITS) / W) + 1;
    validateTableBytes(windows * 2 ** (W - 1), this.Point.Fp.BYTES);
    pointWindowSizes.set(point, W);
    this.wnafPrecomputes.delete(point);
  }
  // True when a window size is set: tables themselves are built lazily on first multiply.
  hasWindowSize(point) {
    return getWindowSize(point) !== 1;
  }
};
function mulAddUnsafe(c, points, scalars, allowOversized = false) {
  validatePointCons(c);
  validateMSMPoints(points, c);
  abool(allowOversized, "allowOversized");
  validateMSMScalars(scalars, c.Fn, allowOversized ? c.Fn.ORDER ** _4n2 : void 0);
  if (points.length !== scalars.length)
    throw new Error("arrays of points and scalars must have equal length");
  const tables = points.map((p) => oddMultiples(p, 4));
  const digits = scalars.map((n) => wnafDigits(n, 4));
  return wnafWalk(c.ZERO, tables, digits);
}
function createField(order, field, isLE2) {
  if (field) {
    if (field.ORDER !== order)
      throw new Error("Field.ORDER must match order: Fp == p, Fn == n");
    validateField(field);
    return field;
  } else {
    return Field(order, { isLE: isLE2 });
  }
}
function createCurveFields(type, CURVE, curveOpts = {}, FpFnLE) {
  if (type !== "weierstrass" && type !== "edwards")
    throw new Error('expected curve type "weierstrass" or "edwards"');
  if (FpFnLE === void 0)
    FpFnLE = type === "edwards";
  if (!CURVE || typeof CURVE !== "object")
    throw new Error(`expected valid ${type} CURVE object`);
  validateObject(curveOpts);
  for (const p of ["p", "n", "h"]) {
    const val = CURVE[p];
    if (!(isPosBig(val) && val !== _0n3))
      throw new Error(`CURVE.${p} must be positive bigint`);
  }
  const Fp = createField(CURVE.p, curveOpts.Fp, FpFnLE);
  const Fn = createField(CURVE.n, curveOpts.Fn, FpFnLE);
  const _b = type === "weierstrass" ? "b" : "d";
  const params = ["Gx", "Gy", "a", _b];
  for (const p of params) {
    if (!Fp.isValid(CURVE[p]))
      throw new Error(`CURVE.${p} must be valid field element of CURVE.Fp`);
  }
  CURVE = Object.freeze(Object.assign({}, CURVE));
  return { CURVE, Fp, Fn };
}
function createKeygen(randomSecretKey, getPublicKey) {
  return function keygen(seed) {
    const secretKey = randomSecretKey(seed);
    return { secretKey, publicKey: getPublicKey(secretKey) };
  };
}

// build/node_modules/@noble/curves/abstract/edwards.js
var _0n4 = /* @__PURE__ */ BigInt(0);
var _1n4 = /* @__PURE__ */ BigInt(1);
var _2n2 = /* @__PURE__ */ BigInt(2);
var _4n3 = /* @__PURE__ */ BigInt(4);
var _8n2 = /* @__PURE__ */ BigInt(8);
function isEdValidXY(Fp, CURVE, x, y) {
  const x2 = Fp.sqr(x);
  const y2 = Fp.sqr(y);
  const left = Fp.add(Fp.mul(CURVE.a, x2), y2);
  const right = Fp.add(Fp.ONE, Fp.mul(CURVE.d, Fp.mul(x2, y2)));
  return Fp.eql(left, right);
}
function edwards(params, extraOpts = {}) {
  validateObject(extraOpts, {}, {}, "extraOpts");
  const opts = extraOpts;
  const validated = createCurveFields("edwards", params, opts, opts.FpFnLE);
  const { Fp, Fn } = validated;
  let CURVE = validated.CURVE;
  const { h: cofactor } = CURVE;
  if (FpLegendre(Fp, CURVE.a) !== 1)
    throw new Error("edwards: CURVE.a must be a square in Fp for complete addition formulas");
  if (FpLegendre(Fp, CURVE.d) !== -1)
    throw new Error("edwards: CURVE.d must be a non-square in Fp for complete addition formulas");
  validateObject(opts, {}, { uvRatio: "function", randomBytes: "function" });
  const randomBytes4 = opts.randomBytes === void 0 ? randomBytes2 : opts.randomBytes;
  const MASK = _2n2 << BigInt(Fp.BYTES * 8) - _1n4;
  function isOdd(n) {
    if (!Fp.isOdd)
      throw new Error("Field does not have .isOdd()");
    return Fp.isOdd(n);
  }
  const uvRatio2 = opts.uvRatio === void 0 ? (u, v) => {
    try {
      return { isValid: true, value: Fp.sqrt(Fp.div(u, v)) };
    } catch (e) {
      return { isValid: false, value: _0n4 };
    }
  } : opts.uvRatio;
  if (!isEdValidXY(Fp, CURVE, CURVE.Gx, CURVE.Gy))
    throw new Error("bad curve params: generator point");
  const mulA = Fp.eql(CURVE.a, Fp.neg(Fp.ONE)) ? (x) => Fp.neg(x) : Fp.eql(CURVE.a, Fp.ONE) ? (x) => x : (x) => Fp.mul(CURVE.a, x);
  function acoord(title, n, banZero = false) {
    const min = banZero ? _1n4 : _0n4;
    aInRange("coordinate " + title, n, min, MASK);
    return n;
  }
  function aedpoint(other) {
    if (!(other instanceof Point))
      throw new Error("EdwardsPoint expected");
  }
  class Point {
    static BASE = new Point(CURVE.Gx, CURVE.Gy, Fp.ONE, Fp.mul(CURVE.Gx, CURVE.Gy));
    static ZERO = new Point(Fp.ZERO, Fp.ONE, Fp.ONE, Fp.ZERO);
    static Fp = Fp;
    static Fn = Fn;
    X;
    Y;
    Z;
    T;
    constructor(X, Y, Z, T) {
      this.X = acoord("x", X);
      this.Y = acoord("y", Y);
      this.Z = acoord("z", Z, true);
      this.T = acoord("t", T);
      Object.freeze(this);
    }
    static CURVE() {
      return CURVE;
    }
    /**
     * Create one extended Edwards point from affine coordinates.
     * Does NOT validate that the point is on-curve or torsion-free.
     * Use `.assertValidity()` on adversarial inputs.
     */
    static fromAffine(p) {
      if (p instanceof Point)
        throw new Error("extended point not allowed");
      const { x, y } = p || {};
      acoord("x", x);
      acoord("y", y);
      return new Point(x, y, Fp.ONE, Fp.mul(x, y));
    }
    // Uses algo from RFC8032 5.1.3.
    static fromBytes(bytes, zip215 = false) {
      const len = Fp.BYTES;
      const { a, d } = CURVE;
      bytes = copyBytes(abytes2(bytes, len, "point"));
      abool(zip215, "zip215");
      const normed = copyBytes(bytes);
      const lastByte = bytes[len - 1];
      normed[len - 1] = lastByte & ~128;
      const y = bytesToNumberLE(normed);
      const max = zip215 ? MASK : Fp.ORDER;
      aInRange("point.y", y, _0n4, max);
      const y2 = Fp.sqr(y);
      const u = Fp.sub(y2, Fp.ONE);
      const v = Fp.sub(Fp.mulN(d, y2), a);
      let { isValid, value: x } = uvRatio2(u, v);
      if (!isValid)
        throw new Error("bad point: invalid y coordinate");
      const isXOdd = isOdd(x);
      const isLastByteOdd = (lastByte & 128) !== 0;
      if (!zip215 && Fp.is0(x) && isLastByteOdd)
        throw new Error("bad point: x=0 and x_0=1");
      if (isLastByteOdd !== isXOdd)
        x = Fp.neg(x);
      return Point.fromAffine({ x, y });
    }
    static fromHex(hex, zip215 = false) {
      return Point.fromBytes(hexToBytes2(hex), zip215);
    }
    get x() {
      return this.toAffine().x;
    }
    get y() {
      return this.toAffine().y;
    }
    precompute(windowSize = 6, isLazy = true) {
      wnaf.setWindowSize(this, windowSize);
      if (!isLazy)
        this.multiply(_2n2);
      return this;
    }
    // Useful in fromAffine() - not for fromBytes(), which always created valid points.
    assertValidity() {
      const p = this;
      const { a, d } = CURVE;
      if (p.is0())
        throw new Error("bad point: ZERO");
      const { X, Y, Z, T } = p;
      const X2 = Fp.sqr(X);
      const Y2 = Fp.sqr(Y);
      const Z2 = Fp.sqr(Z);
      const Z4 = Fp.sqr(Z2);
      const aX2 = Fp.mul(X2, a);
      const left = Fp.mul(Fp.add(aX2, Y2), Z2);
      const right = Fp.add(Z4, Fp.mul(d, Fp.mul(X2, Y2)));
      if (!Fp.eql(left, right))
        throw new Error("bad point: equation left != right (1)");
      const XY = Fp.mul(X, Y);
      const ZT = Fp.mul(Z, T);
      if (!Fp.eql(XY, ZT))
        throw new Error("bad point: equation left != right (2)");
    }
    // Compare one point to another.
    equals(other) {
      aedpoint(other);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      const { X: X2, Y: Y2, Z: Z2 } = other;
      const X1Z2 = Fp.mul(X1, Z2);
      const X2Z1 = Fp.mul(X2, Z1);
      const Y1Z2 = Fp.mul(Y1, Z2);
      const Y2Z1 = Fp.mul(Y2, Z1);
      return Fp.eql(X1Z2, X2Z1) && Fp.eql(Y1Z2, Y2Z1);
    }
    is0() {
      return this.equals(Point.ZERO);
    }
    negate() {
      return new Point(Fp.neg(this.X), this.Y, this.Z, Fp.neg(this.T));
    }
    // Fast algo for doubling Extended Point.
    // https://hyperelliptic.org/EFD/g1p/auto-twisted-extended.html#doubling-dbl-2008-hwcd
    // Cost: 4M + 4S + 1*a + 6add + 1*2.
    double() {
      const { X: X1, Y: Y1, Z: Z1 } = this;
      const A = Fp.sqr(X1);
      const B = Fp.sqr(Y1);
      const C = Fp.mul(Fp.sqr(Z1), _2n2);
      const D = mulA(A);
      const x1y1 = Fp.addN(X1, Y1);
      const E = Fp.sub(Fp.subN(Fp.sqr(x1y1), A), B);
      const G = Fp.addN(D, B);
      const F = Fp.subN(G, C);
      const H = Fp.subN(D, B);
      const X3 = Fp.mul(E, F);
      const Y3 = Fp.mul(G, H);
      const T3 = Fp.mul(E, H);
      const Z3 = Fp.mul(F, G);
      return new Point(X3, Y3, Z3, T3);
    }
    // Fast algo for adding 2 Extended Points.
    // https://hyperelliptic.org/EFD/g1p/auto-twisted-extended.html#addition-add-2008-hwcd
    // Cost: 9M + 1*a + 1*d + 7add.
    add(other) {
      aedpoint(other);
      const { d } = CURVE;
      const { X: X1, Y: Y1, Z: Z1, T: T1 } = this;
      const { X: X2, Y: Y2, Z: Z2, T: T2 } = other;
      const A = Fp.mul(X1, X2);
      const B = Fp.mul(Y1, Y2);
      const C = Fp.mul(Fp.mulN(T1, d), T2);
      const D = Fp.mul(Z1, Z2);
      const E = Fp.sub(Fp.subN(Fp.mulN(Fp.addN(X1, Y1), Fp.addN(X2, Y2)), A), B);
      const F = Fp.subN(D, C);
      const G = Fp.addN(D, C);
      const H = Fp.sub(B, mulA(A));
      const X3 = Fp.mul(E, F);
      const Y3 = Fp.mul(G, H);
      const T3 = Fp.mul(E, H);
      const Z3 = Fp.mul(F, G);
      return new Point(X3, Y3, Z3, T3);
    }
    subtract(other) {
      aedpoint(other);
      return this.add(other.negate());
    }
    // Constant-time multiplication.
    multiply(scalar) {
      if (!Fn.isValidNot0(scalar))
        throw new RangeError("invalid scalar: expected 1 <= sc < curve.n");
      const { p, f } = wnaf.mulSecret(this, scalar, cofactor, normalize);
      return normalize([p, f])[0];
    }
    // Non-constant-time multiplication. Uses double-and-add algorithm.
    // It's faster, but should only be used when you don't care about
    // an exposed private key e.g. sig verification.
    // Keeps the same subgroup-scalar contract: 0 is allowed for public-scalar callers, but
    // n and larger values are rejected instead of being reduced mod n to the identity point.
    multiplyUnsafe(scalar) {
      if (!Fn.isValid(scalar))
        throw new RangeError("invalid scalar: expected 0 <= sc < curve.n");
      if (scalar === _0n4)
        return Point.ZERO;
      if (this.is0() || scalar === _1n4)
        return this;
      return wnaf.mulUnsafe(this, scalar, normalize);
    }
    // Checks if point is of small order.
    // If you add something to small order point, you will have "dirty"
    // point with torsion component.
    // Clears cofactor and checks if the result is 0.
    isSmallOrder() {
      return this.clearCofactor().is0();
    }
    // Multiplies point by curve order and checks if the result is 0.
    // Returns `false` is the point is dirty.
    isTorsionFree() {
      return wnaf.mulUnsafe(this, CURVE.n).is0();
    }
    // Converts Extended point to default (x, y) coordinates.
    // Can accept precomputed Z^-1 - for example, from invertBatch.
    toAffine(invertedZ) {
      const p = this;
      let iz = invertedZ;
      if (iz != null && typeof iz !== "bigint")
        throw new TypeError('"invertedZ" expected bigint, got type=' + typeof iz);
      const { X, Y, Z } = p;
      const is0 = p.is0();
      if (iz == null)
        iz = is0 ? Fp.create(_8n2) : Fp.inv(Z);
      const x = Fp.mul(X, iz);
      const y = Fp.mul(Y, iz);
      const zz = Fp.mul(Z, iz);
      if (is0)
        return { x: Fp.ZERO, y: Fp.ONE };
      if (!Fp.eql(zz, Fp.ONE))
        throw new Error("invZ was invalid");
      return { x, y };
    }
    clearCofactor() {
      if (cofactor === _1n4)
        return this;
      if (cofactor === _2n2)
        return this.double();
      if (cofactor === _4n3)
        return this.double().double();
      if (cofactor === _8n2)
        return this.double().double().double();
      return this.multiplyUnsafe(cofactor);
    }
    toBytes() {
      const { x, y } = this.toAffine();
      const bytes = Fp.toBytes(y);
      bytes[bytes.length - 1] |= isOdd(x) ? 128 : 0;
      return bytes;
    }
    toHex() {
      return bytesToHex2(this.toBytes());
    }
    toString() {
      return `<Point ${this.is0() ? "ZERO" : this.toHex()}>`;
    }
  }
  const normalize = (points) => normalizeZ(Point, points);
  const wnaf = new ScalarMultiplier(Point, randomBytes4);
  if (wnaf.bits >= 6)
    Point.BASE.precompute(6);
  Object.freeze(Point.prototype);
  Object.freeze(Point);
  return Point;
}

// build/node_modules/@noble/curves/abstract/montgomery.js
var _0n5 = /* @__PURE__ */ BigInt(0);
var _1n5 = /* @__PURE__ */ BigInt(1);
var _2n3 = /* @__PURE__ */ BigInt(2);
function cmask(P, swap) {
  return P + swap - (swap >> _1n5 << _1n5);
}
function cswap(P) {
  const offset = BigInt(6) * P;
  return (mask, x_2, x_3) => {
    const sum = x_2 + x_3;
    const d = offset + x_3 - x_2;
    const a = (d * mask + x_2) % P;
    return { x_2: a, x_3: sum - a };
  };
}
function validateOpts(curve) {
  validateObject(curve, {
    P: "bigint",
    type: "string",
    adjustScalarBytes: "function",
    powPminus2: "function"
  }, {
    randomBytes: "function",
    scalarMultBase: "function"
  });
  return Object.freeze({ ...curve });
}
function montgomery(curveDef) {
  const CURVE = validateOpts(curveDef);
  const { P, type, adjustScalarBytes: adjustScalarBytes2, powPminus2, randomBytes: rand } = CURVE;
  const mulBaseHook = CURVE.scalarMultBase;
  const is25519 = type === "x25519";
  if (!is25519 && type !== "x448")
    throw new Error("invalid type");
  const randomBytes_ = rand === void 0 ? randomBytes2 : rand;
  const montgomeryBits = is25519 ? 255 : 448;
  const swap = cswap(P);
  const fieldLen = is25519 ? 32 : 56;
  const Gu = is25519 ? BigInt(9) : BigInt(5);
  const a24 = is25519 ? BigInt(121665) : BigInt(39081);
  const minScalar = is25519 ? _2n3 ** BigInt(254) : _2n3 ** BigInt(447);
  const maxAdded = is25519 ? BigInt(8) * (_2n3 ** BigInt(251) - _1n5) : BigInt(4) * (_2n3 ** BigInt(445) - _1n5);
  const maxScalar = minScalar + maxAdded + _1n5;
  const modP = (n) => mod(n, P);
  const GuBytes = encodeU(Gu);
  function encodeU(u) {
    return numberToBytesLE(modP(u), fieldLen);
  }
  function decodeU(u) {
    const _u = copyBytes(abytes2(u, fieldLen, "uCoordinate"));
    if (is25519)
      _u[31] &= 127;
    return modP(bytesToNumberLE(_u));
  }
  function decodeScalar(scalar) {
    return bytesToNumberLE(adjustScalarBytes2(copyBytes(abytes2(scalar, fieldLen, "scalar"))));
  }
  const lowOrderU = new Set(is25519 ? [
    _0n5,
    _1n5,
    P - _1n5,
    BigInt("325606250916557431795983626356110631294008115727848805560023387167927233504"),
    BigInt("39382357235489614581723060781553021112529911719440698176882885853963445705823")
  ] : [_0n5, _1n5, P - _1n5]);
  function scalarMult(scalar, u) {
    const pointU = decodeU(u);
    if (lowOrderU.has(pointU))
      throw new Error("invalid private or public key received");
    const pu = montgomeryLadder(pointU, decodeScalar(scalar));
    if (pu === _0n5)
      throw new Error("invalid private or public key received");
    return encodeU(pu);
  }
  function scalarMultBase(scalar) {
    if (mulBaseHook === void 0)
      return scalarMult(scalar, GuBytes);
    const k = decodeScalar(scalar);
    aInRange("scalar", k, minScalar, maxScalar);
    const pu = modP(mulBaseHook(k));
    if (pu === _0n5)
      throw new Error("invalid private or public key received");
    return encodeU(pu);
  }
  const getPublicKey = scalarMultBase;
  const getSharedSecret = scalarMult;
  function montgomeryLadder(u, scalar) {
    aInRange("u", u, _0n5, P);
    aInRange("scalar", scalar, minScalar, maxScalar);
    const k = scalar;
    const x_1 = u;
    let x_2 = _1n5;
    let z_2 = _0n5;
    let x_3 = u;
    let z_3 = _1n5;
    const kx = k ^ k >> _1n5;
    for (let t = BigInt(montgomeryBits - 1); t >= _0n5; t--) {
      const mask2 = cmask(P, kx >> t);
      ({ x_2, x_3 } = swap(mask2, x_2, x_3));
      ({ x_2: z_2, x_3: z_3 } = swap(mask2, z_2, z_3));
      const A = x_2 + z_2;
      const AA = modP(A * A);
      const B = x_2 - z_2;
      const BB = modP(B * B);
      const E = AA - BB;
      const C = x_3 + z_3;
      const D = x_3 - z_3;
      const DA = modP(D * A);
      const CB = modP(C * B);
      const dacb = DA + CB;
      const da_cb = DA - CB;
      x_3 = modP(dacb * dacb);
      z_3 = modP(x_1 * modP(da_cb * da_cb));
      x_2 = modP(AA * BB);
      z_2 = modP(E * (AA + modP(a24 * E)));
    }
    const mask = cmask(P, k);
    ({ x_2, x_3 } = swap(mask, x_2, x_3));
    ({ x_2: z_2, x_3: z_3 } = swap(mask, z_2, z_3));
    const z2 = powPminus2(z_2);
    return modP(x_2 * z2);
  }
  const lengths = {
    secretKey: fieldLen,
    publicKey: fieldLen,
    seed: fieldLen
  };
  const randomSecretKey = (seed) => {
    seed = seed === void 0 ? randomBytes_(fieldLen) : seed;
    abytes2(seed, lengths.seed, "seed");
    return seed;
  };
  const utils = { randomSecretKey };
  Object.freeze(lengths);
  Object.freeze(utils);
  return Object.freeze({
    keygen: createKeygen(randomSecretKey, getPublicKey),
    getSharedSecret,
    getPublicKey,
    scalarMult,
    scalarMultBase,
    utils,
    GuBytes: GuBytes.slice(),
    lengths
  });
}

// build/node_modules/@noble/curves/ed25519.js
var _0n6 = /* @__PURE__ */ BigInt(0);
var _1n6 = /* @__PURE__ */ BigInt(1);
var _2n4 = /* @__PURE__ */ BigInt(2);
var _3n2 = /* @__PURE__ */ BigInt(3);
var _5n2 = /* @__PURE__ */ BigInt(5);
var _8n3 = /* @__PURE__ */ BigInt(8);
var ed25519_CURVE_p = /* @__PURE__ */ BigInt("0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed");
var ed25519_CURVE = /* @__PURE__ */ (() => ({
  p: ed25519_CURVE_p,
  n: BigInt("0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed"),
  h: _8n3,
  a: BigInt("0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffec"),
  d: BigInt("0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3"),
  Gx: BigInt("0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51a"),
  Gy: BigInt("0x6666666666666666666666666666666666666666666666666666666666666658")
}))();
function ed25519_pow_2_252_3(x) {
  const _10n = BigInt(10), _20n = BigInt(20), _40n = BigInt(40), _80n = BigInt(80);
  const P = ed25519_CURVE_p;
  const x2 = x * x % P;
  const b2 = x2 * x % P;
  const b4 = pow2(b2, _2n4, P) * b2 % P;
  const b5 = pow2(b4, _1n6, P) * x % P;
  const b10 = pow2(b5, _5n2, P) * b5 % P;
  const b20 = pow2(b10, _10n, P) * b10 % P;
  const b40 = pow2(b20, _20n, P) * b20 % P;
  const b80 = pow2(b40, _40n, P) * b40 % P;
  const b160 = pow2(b80, _80n, P) * b80 % P;
  const b240 = pow2(b160, _80n, P) * b80 % P;
  const b250 = pow2(b240, _10n, P) * b10 % P;
  const pow_p_5_8 = pow2(b250, _2n4, P) * x % P;
  return { pow_p_5_8, b2 };
}
function adjustScalarBytes(bytes) {
  bytes[0] &= 248;
  bytes[31] &= 127;
  bytes[31] |= 64;
  return bytes;
}
var ED25519_SQRT_M1 = /* @__PURE__ */ BigInt("19681161376707505956807079304988542015446066515923890162744021073123829784752");
function uvRatio(u, v) {
  const P = ed25519_CURVE_p;
  const v3 = mod(v * v * v, P);
  const v7 = mod(v3 * v3 * v, P);
  const pow3 = ed25519_pow_2_252_3(u * v7).pow_p_5_8;
  let x = mod(u * v3 * pow3, P);
  const vx2 = mod(v * x * x, P);
  const root1 = x;
  const root2 = mod(x * ED25519_SQRT_M1, P);
  const useRoot1 = vx2 === u;
  const useRoot2 = vx2 === mod(-u, P);
  const noRoot = vx2 === mod(-u * ED25519_SQRT_M1, P);
  if (useRoot1)
    x = root1;
  if (useRoot2 || noRoot)
    x = root2;
  if (isNegativeLE(x, P))
    x = mod(-x, P);
  return { isValid: useRoot1 || useRoot2, value: x };
}
var ed25519_Point = /* @__PURE__ */ edwards(ed25519_CURVE, { uvRatio });
var x25519 = /* @__PURE__ */ (() => {
  const P = ed25519_CURVE_p;
  const powPminus2 = (x) => {
    const { pow_p_5_8, b2 } = ed25519_pow_2_252_3(x);
    return mod(pow2(pow_p_5_8, _3n2, P) * b2, P);
  };
  return montgomery({
    P,
    type: "x25519",
    powPminus2,
    adjustScalarBytes,
    // ~3x faster fixed-base: [k]B on the birationally-equivalent Edwards curve using cached
    // base tables, mapped back via u = (1+y)/(1-y) = (Z+Y)/(Z-Y) with one Fermat inversion.
    // Same construction as libsodium's crypto_scalarmult_curve25519_base.
    scalarMultBase: (k) => {
      const kn = mod(k, ed25519_Point.Fn.ORDER);
      if (kn === _0n6)
        return _0n6;
      const p = ed25519_Point.BASE.multiply(kn);
      return mod((p.Z + p.Y) * powPminus2(mod(p.Z - p.Y, P)), P);
    }
  });
})();

// build/node_modules/@noble/ciphers/utils.js
function isBytes3(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
}
var atitle3 = (title) => title ? `"${title}" ` : "";
function abool2(value, title = "") {
  if (typeof value !== "boolean")
    throw new TypeError(atitle3(title) + "expected boolean, got type=" + typeof value);
  return value;
}
function anumber3(n, title = "") {
  if (typeof n !== "number")
    throw new TypeError(atitle3(title) + "expected number, got " + typeof n);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError(atitle3(title) + "expected integer >= 0, got " + n);
  return n;
}
function abytes3(value, length, title = "") {
  if (isBytes3(value) && (length === void 0 || value.length === length))
    return value;
  if (length !== void 0)
    anumber3(length, "length");
  const bytes = isBytes3(value);
  const ofLen = length !== void 0 ? ` of length ${length}` : "";
  const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
  const message = atitle3(title) + "expected Uint8Array" + ofLen + ", got " + got;
  if (!bytes)
    throw new TypeError(message);
  throw new RangeError(message);
}
var aobject3 = (value, label) => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(label === "object" ? "expected valid options object" : `"${label}" expected object, got type=${typeof value}`);
};
function aexists2(instance, checkFinished = true) {
  if (instance.destroyed)
    throw new Error("hash was destroyed");
  if (checkFinished && instance.finished)
    throw new Error("digest() was already called");
}
function aoutput2(out, instance) {
  abytes3(out, void 0, "output");
  const min = instance.outputLen;
  if (!(out.length >= min)) {
    throw new RangeError('"output" expected length >= ' + min);
  }
}
function u32(arr) {
  return new Uint32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
}
function clean2(...arrays) {
  for (let i = 0; i < arrays.length; i++) {
    arrays[i].fill(0);
  }
}
function createView2(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
var isLE = /* @__PURE__ */ (() => new Uint8Array(new Uint32Array([287454020]).buffer)[0] === 68)();
function byteSwap(word) {
  return word << 24 & 4278190080 | word << 8 & 16711680 | word >>> 8 & 65280 | word >>> 24 & 255;
}
function byteSwap32(arr) {
  for (let i = 0; i < arr.length; i++) {
    arr[i] = byteSwap(arr[i]);
  }
  return arr;
}
var swap32IfBE = isLE ? (u) => u : byteSwap32;
function overlapBytes(a, b) {
  if (!a.byteLength || !b.byteLength)
    return false;
  return a.buffer === b.buffer && // best we can do, may fail with an obscure Proxy
  a.byteOffset < b.byteOffset + b.byteLength && // a starts before b end
  b.byteOffset < a.byteOffset + a.byteLength;
}
function complexOverlapBytes(input, output) {
  if (overlapBytes(input, output) && input.byteOffset < output.byteOffset)
    throw new Error("complex overlap of input and output is not supported");
}
function checkOpts2(defaults, opts) {
  aobject3(defaults, "defaults");
  aobject3(opts, "opts");
  const merged = Object.assign(defaults, opts);
  return merged;
}
function equalBytes(a, b) {
  a = abytes3(a);
  b = abytes3(b);
  if (a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++)
    diff |= a[i] ^ b[i];
  return diff === 0;
}
function wrapMacConstructor(keyLen, macCons, fromMsg) {
  const mac = macCons;
  const getArgs = fromMsg || (() => []);
  const macC = (msg, key) => mac(key, ...getArgs(msg)).update(msg).digest();
  const tmp = mac(new Uint8Array(keyLen), ...getArgs(new Uint8Array(0)));
  macC.outputLen = tmp.outputLen;
  macC.blockLen = tmp.blockLen;
  macC.create = (key, ...args) => mac(key, ...args);
  return macC;
}
var wrapCipher = /* @__NO_SIDE_EFFECTS__ */ (params, constructor) => {
  function wrappedCipher(key, ...args) {
    abytes3(key, void 0, "key");
    if (params.nonceLength !== void 0) {
      const nonce = args[0];
      abytes3(nonce, params.varSizeNonce ? void 0 : params.nonceLength, "nonce");
    }
    const tagl = params.tagLength;
    const aadStart = params.nonceLength !== void 0 ? 1 : 0;
    if (!params.withAAD) {
      for (let i = aadStart; i < args.length; i++)
        if (isBytes3(args[i]))
          throw new Error("AAD not supported");
    }
    if (params.withAAD && args[aadStart] !== void 0)
      abytes3(args[aadStart], void 0, "AAD");
    const cipher = constructor(key, ...args);
    const checkOutput = (fnLength, output) => {
      if (output !== void 0) {
        if (fnLength !== 2)
          throw new Error("cipher output not supported");
        abytes3(output, void 0, "output");
      }
    };
    let called = false;
    const wrCipher = {
      encrypt(data, output) {
        if (called)
          throw new Error("cannot encrypt() twice with same key + nonce");
        called = true;
        abytes3(data, void 0, "data");
        checkOutput(cipher.encrypt.length, output);
        return cipher.encrypt(data, output);
      },
      decrypt(data, output) {
        abytes3(data, void 0, "data");
        if (tagl && data.length < tagl)
          throw new Error('"ciphertext" expected length >= tagLength=' + tagl);
        checkOutput(cipher.decrypt.length, output);
        return cipher.decrypt(data, output);
      }
    };
    return wrCipher;
  }
  Object.assign(wrappedCipher, params);
  return wrappedCipher;
};
function getOutput(expectedLength, out, onlyAligned = true) {
  if (out === void 0)
    return new Uint8Array(expectedLength);
  abytes3(out, expectedLength, "output");
  if (onlyAligned && !isAligned32(out))
    throw new Error("invalid output, must be aligned");
  return out;
}
function u64Lengths(dataLength, aadLength, isLE2) {
  anumber3(dataLength);
  anumber3(aadLength);
  abool2(isLE2);
  const num = new Uint8Array(16);
  const view = createView2(num);
  view.setBigUint64(0, BigInt(aadLength), isLE2);
  view.setBigUint64(8, BigInt(dataLength), isLE2);
  return num;
}
function isAligned32(bytes) {
  return bytes.byteOffset % 4 === 0;
}
function copyBytes2(bytes) {
  return Uint8Array.from(abytes3(bytes));
}

// build/node_modules/@noble/ciphers/_arx.js
var encodeStr = (str) => Uint8Array.from(str.split(""), (c) => c.charCodeAt(0));
var sigma16_32 = /* @__PURE__ */ (() => swap32IfBE(u32(encodeStr("expand 16-byte k"))))();
var sigma32_32 = /* @__PURE__ */ (() => swap32IfBE(u32(encodeStr("expand 32-byte k"))))();
function rotl(a, b) {
  return a << b | a >>> 32 - b;
}
var BLOCK_LEN = 64;
var BLOCK_LEN32 = 16;
var MAX_COUNTER = /* @__PURE__ */ (() => 2 ** 32 - 1)();
var U32_EMPTY = /* @__PURE__ */ Uint32Array.of();
function runCipher(core, sigma, key, nonce, data, output, counter, rounds) {
  const len = data.length;
  const block = new Uint8Array(BLOCK_LEN);
  const b32 = u32(block);
  const isAligned = isLE && isAligned32(data) && isAligned32(output);
  const d32 = isAligned ? u32(data) : U32_EMPTY;
  const o32 = isAligned ? u32(output) : U32_EMPTY;
  if (!isLE) {
    for (let pos = 0; pos < len; counter++) {
      core(sigma, key, nonce, b32, counter, rounds);
      swap32IfBE(b32);
      if (counter >= MAX_COUNTER)
        throw new Error("arx: counter overflow");
      const take = Math.min(BLOCK_LEN, len - pos);
      for (let j = 0, posj; j < take; j++) {
        posj = pos + j;
        output[posj] = data[posj] ^ block[j];
      }
      pos += take;
    }
    return;
  }
  for (let pos = 0; pos < len; counter++) {
    core(sigma, key, nonce, b32, counter, rounds);
    if (counter >= MAX_COUNTER)
      throw new Error("arx: counter overflow");
    const take = Math.min(BLOCK_LEN, len - pos);
    if (isAligned && take === BLOCK_LEN) {
      const pos32 = pos / 4;
      if (pos % 4 !== 0)
        throw new Error("arx: invalid block position");
      for (let j = 0, posj; j < BLOCK_LEN32; j++) {
        posj = pos32 + j;
        o32[posj] = d32[posj] ^ b32[j];
      }
      pos += BLOCK_LEN;
      continue;
    }
    for (let j = 0, posj; j < take; j++) {
      posj = pos + j;
      output[posj] = data[posj] ^ block[j];
    }
    pos += take;
  }
}
function createCipher(core, opts) {
  const { allowShortKeys, extendNonceFn, counterLength, counterRight, rounds } = checkOpts2({ allowShortKeys: false, counterLength: 8, counterRight: false, rounds: 20 }, opts);
  if (typeof core !== "function")
    throw new Error("core must be a function");
  anumber3(counterLength);
  anumber3(rounds);
  abool2(counterRight);
  abool2(allowShortKeys);
  return (key, nonce, data, output, counter = 0) => {
    abytes3(key, void 0, "key");
    abytes3(nonce, void 0, "nonce");
    abytes3(data, void 0, "data");
    const len = data.length;
    const hasOutput = output !== void 0;
    output = getOutput(len, output, false);
    if (hasOutput)
      complexOverlapBytes(data, output);
    anumber3(counter);
    if (counter < 0 || counter >= MAX_COUNTER)
      throw new Error("arx: counter overflow");
    const toClean = [];
    let l = key.length;
    let k;
    let sigma;
    if (l === 32) {
      toClean.push(k = copyBytes2(key));
      sigma = sigma32_32;
    } else if (l === 16 && allowShortKeys) {
      k = new Uint8Array(32);
      k.set(key);
      k.set(key, 16);
      sigma = sigma16_32;
      toClean.push(k);
    } else {
      abytes3(key, 32, "arx key");
      throw new Error("invalid key size");
    }
    if (!isLE || !isAligned32(nonce))
      toClean.push(nonce = copyBytes2(nonce));
    let k32 = u32(k);
    if (extendNonceFn) {
      if (nonce.length !== 24)
        throw new Error("arx: extended nonce must be 24 bytes");
      const n16 = nonce.subarray(0, 16);
      if (isLE)
        extendNonceFn(sigma, k32, u32(n16), k32);
      else {
        const sigmaRaw = swap32IfBE(Uint32Array.from(sigma));
        extendNonceFn(sigmaRaw, k32, u32(n16), k32);
        clean2(sigmaRaw);
        swap32IfBE(k32);
      }
      nonce = nonce.subarray(16);
    } else if (!isLE)
      swap32IfBE(k32);
    const nonceNcLen = 16 - counterLength;
    if (nonceNcLen !== nonce.length)
      throw new Error(`arx: nonce must be ${nonceNcLen} or 16 bytes`);
    if (nonceNcLen !== 12) {
      const nc = new Uint8Array(12);
      nc.set(nonce, counterRight ? 0 : 12 - nonce.length);
      nonce = nc;
      toClean.push(nonce);
    }
    const n32 = swap32IfBE(u32(nonce));
    try {
      runCipher(core, sigma, k32, n32, data, output, counter, rounds);
      return output;
    } finally {
      clean2(...toClean);
    }
  };
}

// build/node_modules/@noble/ciphers/_poly1305.js
function u8to16(a, i) {
  return a[i++] & 255 | (a[i++] & 255) << 8;
}
var Poly1305 = class {
  blockLen = 16;
  outputLen = 16;
  buffer = new Uint8Array(16);
  r = new Uint16Array(10);
  // Allocating 1 array with .subarray() here is slower than 3
  h = new Uint16Array(10);
  pad = new Uint16Array(8);
  pos = 0;
  finished = false;
  destroyed = false;
  // Can be speed-up using BigUint64Array, at the cost of complexity
  constructor(key) {
    key = copyBytes2(abytes3(key, 32, "key"));
    const t0 = u8to16(key, 0);
    const t1 = u8to16(key, 2);
    const t2 = u8to16(key, 4);
    const t3 = u8to16(key, 6);
    const t4 = u8to16(key, 8);
    const t5 = u8to16(key, 10);
    const t6 = u8to16(key, 12);
    const t7 = u8to16(key, 14);
    this.r[0] = t0 & 8191;
    this.r[1] = (t0 >>> 13 | t1 << 3) & 8191;
    this.r[2] = (t1 >>> 10 | t2 << 6) & 7939;
    this.r[3] = (t2 >>> 7 | t3 << 9) & 8191;
    this.r[4] = (t3 >>> 4 | t4 << 12) & 255;
    this.r[5] = t4 >>> 1 & 8190;
    this.r[6] = (t4 >>> 14 | t5 << 2) & 8191;
    this.r[7] = (t5 >>> 11 | t6 << 5) & 8065;
    this.r[8] = (t6 >>> 8 | t7 << 8) & 8191;
    this.r[9] = t7 >>> 5 & 127;
    for (let i = 0; i < 8; i++)
      this.pad[i] = u8to16(key, 16 + 2 * i);
  }
  process(data, offset, isLast = false) {
    const hibit = isLast ? 0 : 1 << 11;
    const { h, r } = this;
    const r0 = r[0];
    const r1 = r[1];
    const r2 = r[2];
    const r3 = r[3];
    const r4 = r[4];
    const r5 = r[5];
    const r6 = r[6];
    const r7 = r[7];
    const r8 = r[8];
    const r9 = r[9];
    const t0 = u8to16(data, offset + 0);
    const t1 = u8to16(data, offset + 2);
    const t2 = u8to16(data, offset + 4);
    const t3 = u8to16(data, offset + 6);
    const t4 = u8to16(data, offset + 8);
    const t5 = u8to16(data, offset + 10);
    const t6 = u8to16(data, offset + 12);
    const t7 = u8to16(data, offset + 14);
    let h0 = h[0] + (t0 & 8191);
    let h1 = h[1] + ((t0 >>> 13 | t1 << 3) & 8191);
    let h2 = h[2] + ((t1 >>> 10 | t2 << 6) & 8191);
    let h3 = h[3] + ((t2 >>> 7 | t3 << 9) & 8191);
    let h4 = h[4] + ((t3 >>> 4 | t4 << 12) & 8191);
    let h5 = h[5] + (t4 >>> 1 & 8191);
    let h6 = h[6] + ((t4 >>> 14 | t5 << 2) & 8191);
    let h7 = h[7] + ((t5 >>> 11 | t6 << 5) & 8191);
    let h8 = h[8] + ((t6 >>> 8 | t7 << 8) & 8191);
    let h9 = h[9] + (t7 >>> 5 | hibit);
    let c = 0;
    let d0 = c + h0 * r0 + h1 * (5 * r9) + h2 * (5 * r8) + h3 * (5 * r7) + h4 * (5 * r6);
    c = d0 >>> 13;
    d0 &= 8191;
    d0 += h5 * (5 * r5) + h6 * (5 * r4) + h7 * (5 * r3) + h8 * (5 * r2) + h9 * (5 * r1);
    c += d0 >>> 13;
    d0 &= 8191;
    let d1 = c + h0 * r1 + h1 * r0 + h2 * (5 * r9) + h3 * (5 * r8) + h4 * (5 * r7);
    c = d1 >>> 13;
    d1 &= 8191;
    d1 += h5 * (5 * r6) + h6 * (5 * r5) + h7 * (5 * r4) + h8 * (5 * r3) + h9 * (5 * r2);
    c += d1 >>> 13;
    d1 &= 8191;
    let d2 = c + h0 * r2 + h1 * r1 + h2 * r0 + h3 * (5 * r9) + h4 * (5 * r8);
    c = d2 >>> 13;
    d2 &= 8191;
    d2 += h5 * (5 * r7) + h6 * (5 * r6) + h7 * (5 * r5) + h8 * (5 * r4) + h9 * (5 * r3);
    c += d2 >>> 13;
    d2 &= 8191;
    let d3 = c + h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * (5 * r9);
    c = d3 >>> 13;
    d3 &= 8191;
    d3 += h5 * (5 * r8) + h6 * (5 * r7) + h7 * (5 * r6) + h8 * (5 * r5) + h9 * (5 * r4);
    c += d3 >>> 13;
    d3 &= 8191;
    let d4 = c + h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0;
    c = d4 >>> 13;
    d4 &= 8191;
    d4 += h5 * (5 * r9) + h6 * (5 * r8) + h7 * (5 * r7) + h8 * (5 * r6) + h9 * (5 * r5);
    c += d4 >>> 13;
    d4 &= 8191;
    let d5 = c + h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1;
    c = d5 >>> 13;
    d5 &= 8191;
    d5 += h5 * r0 + h6 * (5 * r9) + h7 * (5 * r8) + h8 * (5 * r7) + h9 * (5 * r6);
    c += d5 >>> 13;
    d5 &= 8191;
    let d6 = c + h0 * r6 + h1 * r5 + h2 * r4 + h3 * r3 + h4 * r2;
    c = d6 >>> 13;
    d6 &= 8191;
    d6 += h5 * r1 + h6 * r0 + h7 * (5 * r9) + h8 * (5 * r8) + h9 * (5 * r7);
    c += d6 >>> 13;
    d6 &= 8191;
    let d7 = c + h0 * r7 + h1 * r6 + h2 * r5 + h3 * r4 + h4 * r3;
    c = d7 >>> 13;
    d7 &= 8191;
    d7 += h5 * r2 + h6 * r1 + h7 * r0 + h8 * (5 * r9) + h9 * (5 * r8);
    c += d7 >>> 13;
    d7 &= 8191;
    let d8 = c + h0 * r8 + h1 * r7 + h2 * r6 + h3 * r5 + h4 * r4;
    c = d8 >>> 13;
    d8 &= 8191;
    d8 += h5 * r3 + h6 * r2 + h7 * r1 + h8 * r0 + h9 * (5 * r9);
    c += d8 >>> 13;
    d8 &= 8191;
    let d9 = c + h0 * r9 + h1 * r8 + h2 * r7 + h3 * r6 + h4 * r5;
    c = d9 >>> 13;
    d9 &= 8191;
    d9 += h5 * r4 + h6 * r3 + h7 * r2 + h8 * r1 + h9 * r0;
    c += d9 >>> 13;
    d9 &= 8191;
    c = (c << 2) + c | 0;
    c = c + d0 | 0;
    d0 = c & 8191;
    c = c >>> 13;
    d1 += c;
    h[0] = d0;
    h[1] = d1;
    h[2] = d2;
    h[3] = d3;
    h[4] = d4;
    h[5] = d5;
    h[6] = d6;
    h[7] = d7;
    h[8] = d8;
    h[9] = d9;
  }
  finalize() {
    const { h, pad } = this;
    const g = new Uint16Array(10);
    let c = h[1] >>> 13;
    h[1] &= 8191;
    for (let i = 2; i < 10; i++) {
      h[i] += c;
      c = h[i] >>> 13;
      h[i] &= 8191;
    }
    h[0] += c * 5;
    c = h[0] >>> 13;
    h[0] &= 8191;
    h[1] += c;
    c = h[1] >>> 13;
    h[1] &= 8191;
    h[2] += c;
    g[0] = h[0] + 5;
    c = g[0] >>> 13;
    g[0] &= 8191;
    for (let i = 1; i < 10; i++) {
      g[i] = h[i] + c;
      c = g[i] >>> 13;
      g[i] &= 8191;
    }
    g[9] -= 1 << 13;
    let mask = (c ^ 1) - 1;
    for (let i = 0; i < 10; i++)
      g[i] &= mask;
    mask = ~mask;
    for (let i = 0; i < 10; i++)
      h[i] = h[i] & mask | g[i];
    h[0] = (h[0] | h[1] << 13) & 65535;
    h[1] = (h[1] >>> 3 | h[2] << 10) & 65535;
    h[2] = (h[2] >>> 6 | h[3] << 7) & 65535;
    h[3] = (h[3] >>> 9 | h[4] << 4) & 65535;
    h[4] = (h[4] >>> 12 | h[5] << 1 | h[6] << 14) & 65535;
    h[5] = (h[6] >>> 2 | h[7] << 11) & 65535;
    h[6] = (h[7] >>> 5 | h[8] << 8) & 65535;
    h[7] = (h[8] >>> 8 | h[9] << 5) & 65535;
    let f = h[0] + pad[0];
    h[0] = f & 65535;
    for (let i = 1; i < 8; i++) {
      f = (h[i] + pad[i] | 0) + (f >>> 16) | 0;
      h[i] = f & 65535;
    }
    clean2(g);
  }
  update(data) {
    aexists2(this);
    abytes3(data);
    data = copyBytes2(data);
    const { buffer, blockLen } = this;
    const len = data.length;
    for (let pos = 0; pos < len; ) {
      const take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(data, pos);
        continue;
      }
      buffer.set(data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      pos += take;
      if (this.pos === blockLen) {
        this.process(buffer, 0, false);
        this.pos = 0;
      }
    }
    return this;
  }
  destroy() {
    this.destroyed = true;
    clean2(this.h, this.r, this.buffer, this.pad);
  }
  digestInto(out) {
    aexists2(this);
    aoutput2(out, this);
    this.finished = true;
    const { buffer, h } = this;
    let { pos } = this;
    if (pos) {
      buffer[pos++] = 1;
      for (; pos < 16; pos++)
        buffer[pos] = 0;
      this.process(buffer, 0, true);
    }
    this.finalize();
    let opos = 0;
    for (let i = 0; i < 8; i++) {
      out[opos++] = h[i] >>> 0;
      out[opos++] = h[i] >>> 8;
    }
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
};
var poly1305 = /* @__PURE__ */ wrapMacConstructor(32, (key) => new Poly1305(key));

// build/node_modules/@noble/ciphers/chacha.js
function chachaCore(s, k, n, out, cnt, rounds = 20) {
  let y00 = s[0], y01 = s[1], y02 = s[2], y03 = s[3], y04 = k[0], y05 = k[1], y06 = k[2], y07 = k[3], y08 = k[4], y09 = k[5], y10 = k[6], y11 = k[7], y12 = cnt, y13 = n[0], y14 = n[1], y15 = n[2];
  let x00 = y00, x01 = y01, x02 = y02, x03 = y03, x04 = y04, x05 = y05, x06 = y06, x07 = y07, x08 = y08, x09 = y09, x10 = y10, x11 = y11, x12 = y12, x13 = y13, x14 = y14, x15 = y15;
  for (let r = 0; r < rounds; r += 2) {
    x00 = x00 + x04 | 0;
    x12 = rotl(x12 ^ x00, 16);
    x08 = x08 + x12 | 0;
    x04 = rotl(x04 ^ x08, 12);
    x00 = x00 + x04 | 0;
    x12 = rotl(x12 ^ x00, 8);
    x08 = x08 + x12 | 0;
    x04 = rotl(x04 ^ x08, 7);
    x01 = x01 + x05 | 0;
    x13 = rotl(x13 ^ x01, 16);
    x09 = x09 + x13 | 0;
    x05 = rotl(x05 ^ x09, 12);
    x01 = x01 + x05 | 0;
    x13 = rotl(x13 ^ x01, 8);
    x09 = x09 + x13 | 0;
    x05 = rotl(x05 ^ x09, 7);
    x02 = x02 + x06 | 0;
    x14 = rotl(x14 ^ x02, 16);
    x10 = x10 + x14 | 0;
    x06 = rotl(x06 ^ x10, 12);
    x02 = x02 + x06 | 0;
    x14 = rotl(x14 ^ x02, 8);
    x10 = x10 + x14 | 0;
    x06 = rotl(x06 ^ x10, 7);
    x03 = x03 + x07 | 0;
    x15 = rotl(x15 ^ x03, 16);
    x11 = x11 + x15 | 0;
    x07 = rotl(x07 ^ x11, 12);
    x03 = x03 + x07 | 0;
    x15 = rotl(x15 ^ x03, 8);
    x11 = x11 + x15 | 0;
    x07 = rotl(x07 ^ x11, 7);
    x00 = x00 + x05 | 0;
    x15 = rotl(x15 ^ x00, 16);
    x10 = x10 + x15 | 0;
    x05 = rotl(x05 ^ x10, 12);
    x00 = x00 + x05 | 0;
    x15 = rotl(x15 ^ x00, 8);
    x10 = x10 + x15 | 0;
    x05 = rotl(x05 ^ x10, 7);
    x01 = x01 + x06 | 0;
    x12 = rotl(x12 ^ x01, 16);
    x11 = x11 + x12 | 0;
    x06 = rotl(x06 ^ x11, 12);
    x01 = x01 + x06 | 0;
    x12 = rotl(x12 ^ x01, 8);
    x11 = x11 + x12 | 0;
    x06 = rotl(x06 ^ x11, 7);
    x02 = x02 + x07 | 0;
    x13 = rotl(x13 ^ x02, 16);
    x08 = x08 + x13 | 0;
    x07 = rotl(x07 ^ x08, 12);
    x02 = x02 + x07 | 0;
    x13 = rotl(x13 ^ x02, 8);
    x08 = x08 + x13 | 0;
    x07 = rotl(x07 ^ x08, 7);
    x03 = x03 + x04 | 0;
    x14 = rotl(x14 ^ x03, 16);
    x09 = x09 + x14 | 0;
    x04 = rotl(x04 ^ x09, 12);
    x03 = x03 + x04 | 0;
    x14 = rotl(x14 ^ x03, 8);
    x09 = x09 + x14 | 0;
    x04 = rotl(x04 ^ x09, 7);
  }
  let oi = 0;
  out[oi++] = y00 + x00 | 0;
  out[oi++] = y01 + x01 | 0;
  out[oi++] = y02 + x02 | 0;
  out[oi++] = y03 + x03 | 0;
  out[oi++] = y04 + x04 | 0;
  out[oi++] = y05 + x05 | 0;
  out[oi++] = y06 + x06 | 0;
  out[oi++] = y07 + x07 | 0;
  out[oi++] = y08 + x08 | 0;
  out[oi++] = y09 + x09 | 0;
  out[oi++] = y10 + x10 | 0;
  out[oi++] = y11 + x11 | 0;
  out[oi++] = y12 + x12 | 0;
  out[oi++] = y13 + x13 | 0;
  out[oi++] = y14 + x14 | 0;
  out[oi++] = y15 + x15 | 0;
}
var chacha20 = /* @__PURE__ */ createCipher(chachaCore, {
  counterRight: false,
  counterLength: 4,
  allowShortKeys: false
});
var ZEROS16 = /* @__PURE__ */ new Uint8Array(16);
var updatePadded = (h, msg) => {
  h.update(msg);
  const leftover = msg.length % 16;
  if (leftover)
    h.update(ZEROS16.subarray(leftover));
};
var ZEROS32 = /* @__PURE__ */ new Uint8Array(32);
function computeTag(fn, key, nonce, ciphertext, AAD) {
  if (AAD !== void 0)
    abytes3(AAD, void 0, "AAD");
  const authKey = fn(key, nonce, ZEROS32);
  const lengths = u64Lengths(ciphertext.length, AAD ? AAD.length : 0, true);
  const h = poly1305.create(authKey);
  if (AAD)
    updatePadded(h, AAD);
  updatePadded(h, ciphertext);
  h.update(lengths);
  const res = h.digest();
  clean2(authKey, lengths);
  return res;
}
var _poly1305_aead = (xorStream) => (key, nonce, AAD) => {
  const tagLength = 16;
  return {
    encrypt(plaintext, output) {
      const plength = plaintext.length;
      output = getOutput(plength + tagLength, output, false);
      output.set(plaintext);
      const oPlain = output.subarray(0, -tagLength);
      xorStream(key, nonce, oPlain, oPlain, 1);
      const tag = computeTag(xorStream, key, nonce, oPlain, AAD);
      output.set(tag, plength);
      clean2(tag);
      return output;
    },
    decrypt(ciphertext, output) {
      output = getOutput(ciphertext.length - tagLength, output, false);
      const data = ciphertext.subarray(0, -tagLength);
      const passedTag = ciphertext.subarray(-tagLength);
      const tag = computeTag(xorStream, key, nonce, data, AAD);
      if (!equalBytes(passedTag, tag)) {
        clean2(tag);
        throw new Error("invalid tag");
      }
      output.set(ciphertext.subarray(0, -tagLength));
      xorStream(key, nonce, output, output, 1);
      clean2(tag);
      return output;
    }
  };
};
var chacha20poly1305 = /* @__PURE__ */ wrapCipher(
  { blockSize: 64, nonceLength: 12, tagLength: 16, withAAD: true },
  /* @__PURE__ */ _poly1305_aead(chacha20)
);

// build/node_modules/@noble/ciphers/salsa.js
function salsaCore(s, k, n, out, cnt, rounds = 20, cntHi = 0) {
  let y00 = s[0], y01 = k[0], y02 = k[1], y03 = k[2], y04 = k[3], y05 = s[1], y06 = n[0], y07 = n[1], y08 = cnt, y09 = cntHi, y10 = s[2], y11 = k[4], y12 = k[5], y13 = k[6], y14 = k[7], y15 = s[3];
  let x00 = y00, x01 = y01, x02 = y02, x03 = y03, x04 = y04, x05 = y05, x06 = y06, x07 = y07, x08 = y08, x09 = y09, x10 = y10, x11 = y11, x12 = y12, x13 = y13, x14 = y14, x15 = y15;
  for (let r = 0; r < rounds; r += 2) {
    x04 ^= rotl(x00 + x12 | 0, 7);
    x08 ^= rotl(x04 + x00 | 0, 9);
    x12 ^= rotl(x08 + x04 | 0, 13);
    x00 ^= rotl(x12 + x08 | 0, 18);
    x09 ^= rotl(x05 + x01 | 0, 7);
    x13 ^= rotl(x09 + x05 | 0, 9);
    x01 ^= rotl(x13 + x09 | 0, 13);
    x05 ^= rotl(x01 + x13 | 0, 18);
    x14 ^= rotl(x10 + x06 | 0, 7);
    x02 ^= rotl(x14 + x10 | 0, 9);
    x06 ^= rotl(x02 + x14 | 0, 13);
    x10 ^= rotl(x06 + x02 | 0, 18);
    x03 ^= rotl(x15 + x11 | 0, 7);
    x07 ^= rotl(x03 + x15 | 0, 9);
    x11 ^= rotl(x07 + x03 | 0, 13);
    x15 ^= rotl(x11 + x07 | 0, 18);
    x01 ^= rotl(x00 + x03 | 0, 7);
    x02 ^= rotl(x01 + x00 | 0, 9);
    x03 ^= rotl(x02 + x01 | 0, 13);
    x00 ^= rotl(x03 + x02 | 0, 18);
    x06 ^= rotl(x05 + x04 | 0, 7);
    x07 ^= rotl(x06 + x05 | 0, 9);
    x04 ^= rotl(x07 + x06 | 0, 13);
    x05 ^= rotl(x04 + x07 | 0, 18);
    x11 ^= rotl(x10 + x09 | 0, 7);
    x08 ^= rotl(x11 + x10 | 0, 9);
    x09 ^= rotl(x08 + x11 | 0, 13);
    x10 ^= rotl(x09 + x08 | 0, 18);
    x12 ^= rotl(x15 + x14 | 0, 7);
    x13 ^= rotl(x12 + x15 | 0, 9);
    x14 ^= rotl(x13 + x12 | 0, 13);
    x15 ^= rotl(x14 + x13 | 0, 18);
  }
  let oi = 0;
  out[oi++] = y00 + x00 | 0;
  out[oi++] = y01 + x01 | 0;
  out[oi++] = y02 + x02 | 0;
  out[oi++] = y03 + x03 | 0;
  out[oi++] = y04 + x04 | 0;
  out[oi++] = y05 + x05 | 0;
  out[oi++] = y06 + x06 | 0;
  out[oi++] = y07 + x07 | 0;
  out[oi++] = y08 + x08 | 0;
  out[oi++] = y09 + x09 | 0;
  out[oi++] = y10 + x10 | 0;
  out[oi++] = y11 + x11 | 0;
  out[oi++] = y12 + x12 | 0;
  out[oi++] = y13 + x13 | 0;
  out[oi++] = y14 + x14 | 0;
  out[oi++] = y15 + x15 | 0;
}
function hsalsa(s, k, i, out) {
  const s2 = isLE ? s : swap32IfBE(s.slice(0, 4));
  const k2 = isLE ? k : swap32IfBE(k.slice(0, 8));
  const i2 = isLE ? i : swap32IfBE(i.slice(0, 4));
  const t = new Uint32Array(16);
  salsaCore(s2, k2, i2.subarray(0, 2), t, i2[2], 20, i2[3]);
  let oi = 0;
  out[oi++] = t[0] - s2[0] | 0;
  out[oi++] = t[5] - s2[1] | 0;
  out[oi++] = t[10] - s2[2] | 0;
  out[oi++] = t[15] - s2[3] | 0;
  out[oi++] = t[6] - i2[0] | 0;
  out[oi++] = t[7] - i2[1] | 0;
  out[oi++] = t[8] - i2[2] | 0;
  out[oi++] = t[9] - i2[3] | 0;
  swap32IfBE(out);
  if (!isLE)
    clean2(s2, k2, i2);
  clean2(t);
}
var xsalsa20 = /* @__PURE__ */ createCipher(salsaCore, {
  counterRight: true,
  extendNonceFn: hsalsa
});
var xsalsa20poly1305 = /* @__PURE__ */ wrapCipher({ blockSize: 64, nonceLength: 24, tagLength: 16 }, (key, nonce) => {
  return {
    encrypt(plaintext, output) {
      output = getOutput(plaintext.length + 32, output, false);
      const authKey = output.subarray(0, 32);
      const ciphPlaintext = output.subarray(32);
      output.set(plaintext, 32);
      clean2(authKey);
      xsalsa20(key, nonce, output, output);
      const tag = poly1305(ciphPlaintext, authKey);
      output.set(tag, 16);
      clean2(output.subarray(0, 16), tag);
      return output.subarray(16);
    },
    decrypt(ciphertext, output) {
      abytes3(ciphertext, void 0, "data");
      output = getOutput(ciphertext.length + 32, output, false);
      const tmp = output.subarray(0, 32);
      const passedTag = output.subarray(32, 48);
      const ciphPlaintext = output.subarray(48);
      output.set(ciphertext, 32);
      clean2(tmp);
      const authKey = xsalsa20(key, nonce, tmp, tmp);
      const tag = poly1305(ciphPlaintext, authKey);
      if (!equalBytes(passedTag, tag)) {
        clean2(output);
        throw new Error("invalid tag");
      }
      xsalsa20(key, nonce, output.subarray(16), output.subarray(16));
      clean2(tmp, passedTag, tag);
      return ciphPlaintext;
    }
  };
});

// build/node_modules/@noble/hashes/hmac.js
var _HMAC = class {
  oHash;
  iHash;
  blockLen;
  outputLen;
  canXOF = false;
  finished = false;
  destroyed = false;
  constructor(hash, key) {
    ahash(hash);
    abytes(key, void 0, "key");
    this.iHash = hash.create();
    if (typeof this.iHash.update !== "function")
      throw new Error("expected Hash instance");
    this.blockLen = this.iHash.blockLen;
    this.outputLen = this.iHash.outputLen;
    const blockLen = this.blockLen;
    const pad = new Uint8Array(blockLen);
    pad.set(key.length > blockLen ? hash.create().update(key).digest() : key);
    for (let i = 0; i < pad.length; i++)
      pad[i] ^= 54;
    this.iHash.update(pad);
    this.oHash = hash.create();
    for (let i = 0; i < pad.length; i++)
      pad[i] ^= 54 ^ 92;
    this.oHash.update(pad);
    clean(pad);
  }
  update(buf) {
    aexists(this);
    this.iHash.update(buf);
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    this.finished = true;
    const buf = out.subarray(0, this.outputLen);
    this.iHash.digestInto(buf);
    this.oHash.update(buf);
    this.oHash.digestInto(buf);
    this.destroy();
  }
  digest() {
    const out = new Uint8Array(this.oHash.outputLen);
    this.digestInto(out);
    return out;
  }
  _cloneInto(to) {
    to ||= Object.create(Object.getPrototypeOf(this), {});
    const { oHash, iHash, finished, destroyed, blockLen, outputLen, canXOF } = this;
    to = to;
    to.finished = finished;
    to.destroyed = destroyed;
    to.blockLen = blockLen;
    to.outputLen = outputLen;
    to.canXOF = canXOF;
    to.oHash = oHash._cloneInto(to.oHash);
    to.iHash = iHash._cloneInto(to.iHash);
    return to;
  }
  clone() {
    return this._cloneInto();
  }
  destroy() {
    this.destroyed = true;
    this.oHash.destroy();
    this.iHash.destroy();
  }
};
var hmac = /* @__PURE__ */ (() => {
  const hmac_ = ((hash, key, message) => new _HMAC(hash, key).update(message).digest());
  hmac_.create = (hash, key) => new _HMAC(hash, key);
  return hmac_;
})();

// paseo-engine-entry.ts
function b64encode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
}
function b64decode(s) {
  const bin = atob(String(s || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function inlineFileReadError(file, maxBytes) {
  const error = new Error("file is binary or too large to read inline");
  const size = typeof file?.size === "number" && Number.isFinite(file.size) ? file.size : void 0;
  error.code = size !== void 0 && Number.isFinite(maxBytes) && size > maxBytes ? "file_too_large" : "file_binary";
  if (size !== void 0) error.size = size;
  if (Number.isFinite(maxBytes)) error.maxBytes = maxBytes;
  return error;
}
function concatBytes3(...parts) {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}
var NOISE_TAG_BYTES = 16;
var NOISE_MAX_MESSAGE_BYTES = 65535;
var MAX_NONCE = (1n << 64n) - 1n;
var NoiseProtocolError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "NoiseProtocolError";
  }
};
function encodeNoiseNonce(n) {
  const nonce = new Uint8Array(12);
  let v = n;
  for (let i = 4; i < 12; i++) {
    nonce[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return nonce;
}
var CipherState = class {
  k = null;
  n = 0n;
  initializeKey(key, nonce = 0n) {
    this.k = key;
    this.n = nonce;
  }
  hasKey() {
    return this.k !== null;
  }
  encryptWithAd(ad, plaintext) {
    if (this.k === null) return plaintext;
    if (this.n === MAX_NONCE) throw new NoiseProtocolError("nonce exhausted");
    const nonce = encodeNoiseNonce(this.n);
    this.n += 1n;
    return chacha20poly1305(this.k, nonce, ad).encrypt(plaintext);
  }
  decryptWithAd(ad, ciphertext) {
    if (this.k === null) return ciphertext;
    if (this.n === MAX_NONCE) throw new NoiseProtocolError("nonce exhausted");
    let pt;
    try {
      pt = chacha20poly1305(this.k, encodeNoiseNonce(this.n), ad).decrypt(ciphertext);
    } catch {
      throw new NoiseProtocolError("authentication failed");
    }
    this.n += 1n;
    return pt;
  }
  clear() {
    this.k?.fill(0);
    this.k = null;
    this.n = MAX_NONCE;
  }
};
var HASHLEN = 32;
var EMPTY_BYTES = new Uint8Array(0);
function hkdf2(chainingKey, ikm) {
  const tempKey = hmac(sha256, chainingKey, ikm);
  const o1 = hmac(sha256, tempKey, new Uint8Array([1]));
  const o2 = hmac(sha256, tempKey, concatBytes3(o1, new Uint8Array([2])));
  tempKey.fill(0);
  return [o1, o2];
}
var SymmetricState = class {
  cipher = new CipherState();
  ck;
  h;
  constructor(protocolName) {
    const name = new TextEncoder().encode(protocolName);
    if (name.byteLength <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else this.h = sha256(name);
    this.ck = this.h.slice();
    this.cipher.initializeKey(null);
  }
  mixKey(ikm) {
    const [ck, tempK] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cipher.initializeKey(tempK);
  }
  mixHash(data) {
    this.h = sha256(concatBytes3(this.h, data));
  }
  encryptAndHash(pt) {
    const ct = this.cipher.encryptWithAd(this.h, pt);
    this.mixHash(ct);
    return ct;
  }
  decryptAndHash(ct) {
    const pt = this.cipher.decryptWithAd(this.h, ct);
    this.mixHash(ct);
    return pt;
  }
  split() {
    const [k1, k2] = hkdf2(this.ck, EMPTY_BYTES);
    const c1 = new CipherState();
    const c2 = new CipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    this.ck.fill(0);
    this.cipher.clear();
    return [c1, c2];
  }
};
function generateNoiseKeyPair() {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}
var NK_TOKENS = [["e", "es"], ["e", "ee"]];
var NoiseInitiator = class {
  symmetric = new SymmetricState("Noise_NK_25519_ChaChaPoly_SHA256");
  rs;
  e = null;
  re = null;
  messageIndex = 0;
  finished = false;
  constructor(remoteStatic, prologue) {
    if (remoteStatic.byteLength !== 32) throw new NoiseProtocolError("remote static key must be 32 bytes");
    this.rs = remoteStatic;
    this.symmetric.mixHash(prologue);
    this.symmetric.mixHash(remoteStatic);
  }
  writeMessage(payload) {
    if (this.messageIndex !== 0 || this.finished) throw new NoiseProtocolError("handshake message out of turn");
    if (!this.e) this.e = generateNoiseKeyPair();
    const parts = [this.e.publicKey];
    this.symmetric.mixHash(this.e.publicKey);
    this.mixDh(this.e, this.rs);
    parts.push(this.symmetric.encryptAndHash(payload));
    const message = concatBytes3(...parts);
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) throw new NoiseProtocolError("handshake message too large");
    this.messageIndex += 1;
    return message;
  }
  readMessage(message) {
    if (this.messageIndex !== 1 || this.finished) throw new NoiseProtocolError("handshake message out of turn");
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) throw new NoiseProtocolError("handshake message too large");
    if (message.byteLength < 32) throw new NoiseProtocolError("handshake message truncated");
    this.re = message.slice(0, 32);
    this.symmetric.mixHash(this.re);
    this.mixDh(this.e, this.re);
    const payload = this.symmetric.decryptAndHash(message.slice(32));
    this.messageIndex += 1;
    return payload;
  }
  isComplete() {
    return this.messageIndex >= NK_TOKENS.length;
  }
  split() {
    if (!this.isComplete()) throw new NoiseProtocolError("handshake incomplete");
    if (this.finished) throw new NoiseProtocolError("handshake already split");
    this.finished = true;
    const [c1, c2] = this.symmetric.split();
    this.e?.secretKey.fill(0);
    this.e = null;
    return { send: c1, receive: c2 };
  }
  mixDh(local, remote) {
    let shared;
    try {
      shared = x25519.getSharedSecret(local.secretKey, remote);
    } catch {
      throw new NoiseProtocolError("invalid DH public key");
    }
    let acc = 0;
    for (const b of shared) acc |= b;
    if (acc === 0) {
      shared.fill(0);
      throw new NoiseProtocolError("invalid DH public key");
    }
    this.symmetric.mixKey(shared);
    shared.fill(0);
  }
};
var KIND_TEXT = 0;
var KIND_BINARY = 1;
var FLAG_FIRST = 1;
var FLAG_FINAL = 2;
var HEADER_BYTES = 6;
var MAX_CHUNK_DATA_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES - HEADER_BYTES;
function chunkCount(frameBytes) {
  return Math.max(1, Math.ceil(frameBytes / MAX_CHUNK_DATA_BYTES));
}
function protectedRecordByteLength(frameBytes) {
  return frameBytes + chunkCount(frameBytes) * (2 + HEADER_BYTES + NOISE_TAG_BYTES);
}
function writeU16(t, off, v) {
  t[off] = v >>> 8 & 255;
  t[off + 1] = v & 255;
}
function readU16(s, off) {
  return s[off] << 8 | s[off + 1];
}
function writeU32(t, off, v) {
  t[off] = v >>> 24 & 255;
  t[off + 1] = v >>> 16 & 255;
  t[off + 2] = v >>> 8 & 255;
  t[off + 3] = v & 255;
}
function readU32(s, off) {
  return (s[off] << 24 >>> 0) + (s[off + 1] << 16) + (s[off + 2] << 8) + s[off + 3];
}
var EMPTY_AD = new Uint8Array(0);
function encodeProtectedRecord(kind, frame, sender) {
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
function decodeProtectedRecord(record, receiver) {
  let offset = 0;
  let kind = null;
  let totalLength = -1;
  let expectedChunks = 0;
  let frame = null;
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
      kind = chunkKind;
      totalLength = chunkTotal;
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
    frame.set(data, written);
    written += data.byteLength;
    index += 1;
  }
  if (frame === null || index !== expectedChunks || written !== totalLength) throw new NoiseProtocolError("record incomplete");
  return { kind, data: frame };
}
var LEGACY_NONCE_BYTES = 24;
var LEGACY_BUNDLE_OVERHEAD_BYTES = 40;
function legacyEncryptedWireByteLength(plaintextBytes) {
  return 4 * Math.ceil((plaintextBytes + LEGACY_BUNDLE_OVERHEAD_BYTES) / 3);
}
function u32WordsFromBytesLE(bytes) {
  const out = new Uint32Array(Math.ceil(bytes.byteLength / 4));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i++) out[i] = dv.getUint32(i * 4, true);
  return out;
}
function bytesFromU32WordsLE(words) {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) dv.setUint32(i * 4, words[i], true);
  return out;
}
function deriveLegacySharedKey(daemonPublicKey, ephemeralSecretKey) {
  if (daemonPublicKey.byteLength !== 32 || ephemeralSecretKey.byteLength !== 32) {
    throw new NoiseProtocolError("invalid DH key length");
  }
  let shared;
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
function legacyEncryptBundle(sharedKey, plaintext) {
  const nonce = new Uint8Array(LEGACY_NONCE_BYTES);
  crypto.getRandomValues(nonce);
  const ct = xsalsa20poly1305(sharedKey, nonce).encrypt(plaintext);
  const out = new Uint8Array(nonce.byteLength + ct.byteLength);
  out.set(nonce, 0);
  out.set(ct, nonce.byteLength);
  return out;
}
function legacyDecryptBundle(sharedKey, bundle) {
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
var NOISE_PROLOGUE = new TextEncoder().encode("paseo-relay-e2ee/1");
var HANDSHAKE_RETRY_MS = 1e3;
var SecureChannel = class {
  constructor(socket, daemonPublicKeyB64) {
    this.socket = socket;
    const daemonPublicKey = b64decode(daemonPublicKeyB64);
    if (daemonPublicKey.byteLength !== 32) throw new NoiseProtocolError("daemon public key must be 32 bytes");
    const legacyEphemeral = generateNoiseKeyPair();
    this.legacySecret = legacyEphemeral.secretKey;
    const noise = new NoiseInitiator(daemonPublicKey, NOISE_PROLOGUE);
    const msg1 = noise.writeMessage(new Uint8Array([1, 0]));
    const helloText = JSON.stringify({
      type: "e2ee_hello",
      key: b64encode(legacyEphemeral.publicKey),
      protected: { v: 1, message: b64encode(msg1) }
    });
    let retry = setInterval(() => {
      if (this.state !== "handshaking") {
        if (retry) clearInterval(retry);
        retry = null;
        return;
      }
      try {
        this.socket.send(helloText);
      } catch {
      }
    }, HANDSHAKE_RETRY_MS);
    const clearRetry = () => {
      if (retry) {
        clearInterval(retry);
        retry = null;
      }
    };
    socket.onMessage((data) => {
      if (this.state === "handshaking") {
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        if (!parsed || parsed.type !== "e2ee_ready") return;
        try {
          if (parsed.capabilities !== void 0) {
            const caps = parsed.capabilities;
            if (!caps || typeof caps !== "object" || Array.isArray(caps) || caps.binaryCiphertext !== void 0 && typeof caps.binaryCiphertext !== "boolean") {
              throw new NoiseProtocolError("malformed ready envelope");
            }
          }
          if (parsed.protected !== void 0 && parsed.protected !== null) {
            if (parsed.protected.v !== 1 || typeof parsed.protected.message !== "string") {
              throw new NoiseProtocolError("malformed protected envelope in ready");
            }
            const payload = noise.readMessage(b64decode(parsed.protected.message));
            if (payload.byteLength !== 2 || payload[0] !== 1) throw new NoiseProtocolError("invalid parameter payload");
            if ((payload[1] & 1) !== 0) throw new NoiseProtocolError("daemon selected an unoffered parameter");
            const keys = noise.split();
            this.sender = keys.send;
            this.receiver = keys.receive;
            this.mode = "protected";
          } else {
            this.legacyKey = deriveLegacySharedKey(daemonPublicKey, legacyEphemeral.secretKey);
            this.mode = "legacy";
          }
          legacyEphemeral.secretKey.fill(0);
          this.legacySecret = null;
          this.state = "open";
          clearRetry();
          for (const cb of this.openCbs) {
            try {
              cb();
            } catch {
            }
          }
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
      const trimmed = data.trimStart();
      if (trimmed.startsWith("{")) {
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch {
          parsed = null;
        }
        if (parsed && (parsed.type === "e2ee_ready" || parsed.type === "e2ee_hello")) return;
        const err = new Error("Received plaintext frame on encrypted channel");
        if (this.onError) this.onError(err);
        this.fail(4003, err.message);
        return;
      }
      try {
        if (this.mode === "legacy") {
          const plain = legacyDecryptBundle(this.legacyKey, b64decode(data));
          let kind = "binary";
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(plain);
            let i = 0;
            while (i < plain.byteLength && (plain[i] === 32 || plain[i] === 9 || plain[i] === 10 || plain[i] === 13)) i++;
            if (i < plain.byteLength && plain[i] === 123) kind = "text";
          } catch {
          }
          if (this.onFrame) this.onFrame({ kind, data: plain });
          return;
        }
        const frame = decodeProtectedRecord(b64decode(data), this.receiver);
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
    try {
      this.socket.send(helloText);
    } catch {
    }
  }
  socket;
  state = "handshaking";
  mode = null;
  sender = null;
  receiver = null;
  legacyKey = null;
  legacySecret = null;
  pendingSends = [];
  openCbs = [];
  closeCbs = [];
  closeNotified = false;
  onFrame = null;
  onError = null;
  sendNow(data) {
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
  send(data) {
    if (this.state === "handshaking") {
      if (this.pendingSends.length >= 200) this.pendingSends.shift();
      this.pendingSends.push(data);
      return;
    }
    this.sendNow(data);
  }
  isOpen() {
    return this.state === "open";
  }
  isClosed() {
    return this.state === "closed";
  }
  // Negotiated endpoint security, null until the channel opens.
  securityMode() {
    return this.mode;
  }
  // Base64 wire bytes one plaintext frame of this size will occupy.
  // Before the mode is known, report the larger of the two so pacing
  // and size checks stay conservative (upstream does the same).
  outboundWireByteLength(plaintextBytes) {
    if (this.mode === "legacy") return legacyEncryptedWireByteLength(plaintextBytes);
    if (this.mode === "protected") return 4 * Math.ceil(protectedRecordByteLength(plaintextBytes) / 3);
    return Math.max(
      legacyEncryptedWireByteLength(plaintextBytes),
      4 * Math.ceil(protectedRecordByteLength(plaintextBytes) / 3)
    );
  }
  // Socket send-buffer occupancy in wire bytes, -1 when the host
  // socket cannot report it.
  bufferedAmount() {
    const fn = this.socket.bufferedAmount;
    if (typeof fn !== "function") return -1;
    try {
      const v = fn.call(this.socket);
      return typeof v === "number" && v >= 0 ? v : -1;
    } catch {
      return -1;
    }
  }
  onOpen(cb) {
    if (this.state === "open") {
      try {
        cb();
      } catch {
      }
      return;
    }
    this.openCbs.push(cb);
  }
  onClose(cb) {
    if (this.closeNotified) {
      try {
        cb();
      } catch {
      }
      return;
    }
    this.closeCbs.push(cb);
  }
  markClosed() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.sender?.clear();
    this.receiver?.clear();
    if (this.legacyKey) {
      this.legacyKey.fill(0);
      this.legacyKey = null;
    }
    if (this.legacySecret) {
      this.legacySecret.fill(0);
      this.legacySecret = null;
    }
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeCbs) {
      try {
        cb();
      } catch {
      }
    }
  }
  fail(code, reason) {
    this.markClosed();
    try {
      this.socket.close(code, reason);
    } catch {
    }
  }
  close(code = 1e3, reason = "Normal closure") {
    this.markClosed();
    try {
      this.socket.close(code, reason);
    } catch {
    }
  }
};
var TERMINAL_OPCODES = /* @__PURE__ */ new Set([1, 2, 3, 4, 5, 6, 7, 8]);
var FILE_OPCODES = /* @__PURE__ */ new Set([16, 17, 18]);
function encodeFileTransferFrame(op, requestId, payload, meta) {
  const rid = new TextEncoder().encode(requestId);
  if (op === 16) {
    const metaBytes = new TextEncoder().encode(JSON.stringify(meta || {}));
    const out2 = new Uint8Array(4 + rid.byteLength + metaBytes.byteLength);
    out2[0] = op;
    out2[1] = rid.byteLength;
    out2.set(rid, 2);
    out2[2 + rid.byteLength] = metaBytes.byteLength >> 8 & 255;
    out2[3 + rid.byteLength] = metaBytes.byteLength & 255;
    out2.set(metaBytes, 4 + rid.byteLength);
    return out2;
  }
  const body = payload || new Uint8Array(0);
  const out = new Uint8Array(2 + rid.byteLength + body.byteLength);
  out[0] = op;
  out[1] = rid.byteLength;
  out.set(rid, 2);
  out.set(body, 2 + rid.byteLength);
  return out;
}
var UPLOAD_PACE_HIGH_WATER_BYTES = 512 * 1024;
var UPLOAD_PACE_LOW_WATER_BYTES = 256 * 1024;
var UPLOAD_PACE_POLL_MS = 25;
var UPLOAD_PACE_STALL_MS = 12e4;
var UPLOAD_PACE_WIRE_RATE = 2 * 1024 * 1024;
var UPLOAD_PACE_BURST_BYTES = 128 * 1024;
var UPLOAD_PACE_FALLBACK_WIRE_RATE = UPLOAD_PACE_WIRE_RATE;
var UploadPacer = class {
  constructor(getBuffered, isClosed, opts = {}) {
    this.getBuffered = getBuffered;
    this.isClosed = isClosed;
    this.opts = opts;
  }
  getBuffered;
  isClosed;
  opts;
  rateStart = 0;
  rateBytes = 0;
  statFrames = 0;
  statRateWaits = 0;
  statWindowWaits = 0;
  statWaitMs = 0;
  statMaxBuffered = -1;
  statLastBuffered = -1;
  statSawWindow = false;
  statSawRate = false;
  stats() {
    return {
      frames: this.statFrames,
      waits: this.statRateWaits + this.statWindowWaits,
      rateWaits: this.statRateWaits,
      windowWaits: this.statWindowWaits,
      waitMs: Math.round(this.statWaitMs),
      mode: this.statSawWindow ? "window" : this.statSawRate ? "rate" : "none",
      maxBuffered: this.statMaxBuffered,
      lastBuffered: this.statLastBuffered
    };
  }
  // Await before handing one frame of `wireBytes` (the on-the-wire
  // size, base64 included) to the socket. Throws when the channel
  // closes mid-wait or the buffer fails to drain within the stall
  // cap, so a torn-down or wedged transfer fails instead of hanging.
  async beforeSend(wireBytes) {
    const now = this.opts.now || (() => Date.now());
    const sleep = this.opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const pollMs = this.opts.pollMs ?? UPLOAD_PACE_POLL_MS;
    const stallMs = this.opts.stallMs ?? UPLOAD_PACE_STALL_MS;
    this.statFrames++;
    if (this.isClosed()) throw new Error("upload pacing aborted: channel closed");
    const rate = this.opts.wireRate ?? this.opts.fallbackWireRate ?? UPLOAD_PACE_WIRE_RATE;
    if (rate > 0) {
      this.statSawRate = true;
      if (!this.rateStart) {
        this.rateStart = now();
        this.rateBytes = 0;
      }
      this.rateBytes += wireBytes;
      {
        const t0 = now();
        let waited = false;
        try {
          for (; ; ) {
            if (this.isClosed()) throw new Error("upload pacing aborted: channel closed");
            const allowed = UPLOAD_PACE_BURST_BYTES + rate * (now() - this.rateStart) / 1e3;
            const deficit = this.rateBytes - allowed;
            if (deficit <= 0) break;
            if (!waited) {
              waited = true;
              this.statRateWaits++;
            }
            if (now() - t0 > stallMs) throw new Error("upload pacing stalled: rate limiter wait exceeded the stall cap");
            await sleep(Math.min(pollMs, Math.max(1, Math.ceil(deficit / rate * 1e3))));
          }
        } finally {
          if (waited) this.statWaitMs += now() - t0;
        }
      }
    }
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
        for (; ; ) {
          if (this.isClosed()) throw new Error("upload pacing aborted: channel closed");
          const b = this.getBuffered();
          if (b >= 0) {
            this.statLastBuffered = b;
            if (b > this.statMaxBuffered) this.statMaxBuffered = b;
          }
          if (b < 0 || b <= low) return;
          if (now() - t0 > stallMs) {
            throw new Error(`upload pacing stalled: socket send buffer stayed over ${high} bytes for ${Math.round(stallMs / 1e3)}s`);
          }
          await sleep(pollMs);
        }
      } finally {
        this.statWaitMs += now() - t0;
      }
    }
  }
};
var TUNNEL_PROTOCOL_VERSION = 1;
var TUNNEL_HEADER_BYTES = 16;
var TUNNEL_MAX_DATA_PAYLOAD_BYTES = 64 * 1024;
var TUNNEL_DEFAULT_STREAM_WINDOW_BYTES = 512 * 1024;
var TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES = 4 * 1024 * 1024;
var TUNNEL_MAX_CONCURRENT_STREAMS = 256;
var TunnelCloseReason = {
  Normal: 0,
  RemoteClosed: 1,
  ConnectRefused: 2,
  HostUnreachable: 3,
  DnsFailed: 4,
  PolicyDenied: 5,
  Timeout: 6,
  StreamLimitExceeded: 7,
  FlowControlError: 8,
  ProtocolError: 9,
  InternalError: 10,
  Reset: 11
};
var TUNNEL_FRAME_TYPE = { Open: 1, Opened: 2, Data: 3, WindowUpdate: 4, HalfClose: 5, Close: 6, Ping: 7, Pong: 8 };
var TunnelCodecError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "TunnelCodecError";
    this.code = code;
  }
};
function tunnelAssertU32(v, code, name) {
  if (!Number.isInteger(v) || v < 0 || v > 4294967295) throw new TunnelCodecError(code, `Invalid ${name}: ${v}`);
}
function tunnelAssertStreamId(v) {
  tunnelAssertU32(v, "invalid_stream_id", "streamId");
  if (v === 0) throw new TunnelCodecError("invalid_stream_id", "Stream frame requires streamId >= 1");
}
function tunnelWriteHeader(out, frameType, streamId, payloadLength) {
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
function encodeTunnelFrame(frame) {
  switch (frame.type) {
    case "open": {
      tunnelAssertStreamId(frame.streamId);
      if (!Number.isInteger(frame.port) || frame.port < 1 || frame.port > 65535) {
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
      const messageBytes = frame.message !== void 0 ? new TextEncoder().encode(frame.message) : new Uint8Array(0);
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
function decodeTunnelFrame(bytes) {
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
  const strictUtf8 = (b, label) => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(b);
    } catch {
      throw new TunnelCodecError("invalid_utf8", `Invalid UTF-8 in ${label}`);
    }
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
      return { type: frameType === TUNNEL_FRAME_TYPE.Ping ? "ping" : "pong", payload: payload.slice() };
    }
    default:
      throw new TunnelCodecError("unknown_frame_type", `Unknown network tunnel frame type: ${frameType}`);
  }
}
var TunnelMux = class {
  constructor(sendBinary, ready, closeWire) {
    this.sendBinary = sendBinary;
    this.closeWire = closeWire;
    this.maxFramePayloadBytes = Math.max(1, Math.min(ready.maxFramePayloadBytes || TUNNEL_MAX_DATA_PAYLOAD_BYTES, TUNNEL_MAX_DATA_PAYLOAD_BYTES));
    this.initialStreamWindowBytes = Math.max(1, ready.initialStreamWindowBytes || TUNNEL_DEFAULT_STREAM_WINDOW_BYTES);
    this.initialConnectionWindowBytes = Math.max(1, ready.initialConnectionWindowBytes || TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES);
    this.sendConnWindow = this.initialConnectionWindowBytes;
    this.recvConnWindow = this.initialConnectionWindowBytes;
    this.heartbeatTimer = setInterval(() => {
      if (this.closedFlag) return;
      if (Date.now() - this.lastInboundAt >= 3e4) {
        this.abort(new Error("tunnel heartbeat timed out"));
        return;
      }
      this.sendFrameBestEffort({ type: "ping" });
    }, 15e3);
    if (this.heartbeatTimer && typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
  }
  sendBinary;
  closeWire;
  streams = /* @__PURE__ */ new Map();
  nextStreamId = 1;
  sendConnWindow;
  recvConnWindow;
  recvConnConsumed = 0;
  closedFlag = false;
  lastInboundAt = Date.now();
  inboundSeq = 0;
  heartbeatTimer = null;
  closeCbs = /* @__PURE__ */ new Set();
  maxFramePayloadBytes;
  initialStreamWindowBytes;
  initialConnectionWindowBytes;
  isClosed() {
    return this.closedFlag;
  }
  onClose(cb) {
    if (this.closedFlag) {
      try {
        cb();
      } catch {
      }
      return;
    }
    this.closeCbs.add(cb);
  }
  sendFrame(frame) {
    if (this.closedFlag) throw new Error("tunnel mux is closed");
    this.sendBinary(encodeTunnelFrame(frame));
  }
  sendFrameBestEffort(frame) {
    if (this.closedFlag) return;
    try {
      this.sendFrame(frame);
    } catch (error) {
      this.abort(error instanceof Error ? error : new Error(String(error)));
    }
  }
  openStream(host, port, opts = {}) {
    if (this.closedFlag) return Promise.reject(new Error("tunnel is closed"));
    if (this.streams.size >= TUNNEL_MAX_CONCURRENT_STREAMS) {
      const e = new Error("tunnel stream limit exceeded");
      e.reason = TunnelCloseReason.StreamLimitExceeded;
      return Promise.reject(e);
    }
    const streamId = this.allocateStreamId();
    const st = {
      streamId,
      state: "opening",
      initialSendWindow: 0,
      sendWindow: 0,
      pendingWrite: null,
      flushing: false,
      localHalfClosed: false,
      localHalfCloseSent: false,
      remoteHalfClosed: false,
      recvWindow: this.initialStreamWindowBytes,
      recvConsumed: 0,
      recvDelivered: 0,
      inboundQueue: [],
      listeners: null,
      draining: false,
      endNotified: false,
      closeEvent: null,
      closeNotified: false,
      openResolve: null,
      openTimer: null,
      api: null
    };
    const mux = this;
    st.api = {
      streamId,
      async write(data) {
        if (st.state !== "open" || st.localHalfClosed) throw new Error("tunnel stream is not writable");
        if (!data.byteLength) return;
        if (st.pendingWrite) throw new Error("await the pending tunnel write before writing again");
        if (data.byteLength > TUNNEL_MAX_DATA_PAYLOAD_BYTES) throw new Error("tunnel write exceeds 64 KiB");
        return new Promise((resolve, reject) => {
          st.pendingWrite = { data: data.slice(), offset: 0, resolve, reject };
          mux.flushOutbound(st);
        });
      },
      end() {
        if (st.state !== "open" || st.localHalfClosed) return;
        st.localHalfClosed = true;
        mux.flushOutbound(st);
      },
      close(reason = TunnelCloseReason.Normal) {
        mux.closeStreamLocally(st, reason);
      },
      listen(listeners) {
        if (st.listeners) throw new Error("tunnel stream already has a listener");
        st.listeners = listeners;
        mux.drainInbound(st);
      },
      noteConsumed(bytes) {
        mux.recordInboundConsumed(st, bytes);
      },
      isClosed() {
        return st.state === "closed";
      }
    };
    this.streams.set(streamId, st);
    const timeoutMs = opts.timeoutMs ?? 15e3;
    const promise = new Promise((resolve, reject) => {
      st.openResolve = (r) => {
        if (r.ok) resolve(st.api);
        else {
          const e = new Error(r.message || `tunnel stream open failed (reason ${r.reason})`);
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
      if (this.inboundSeq === openSeq) {
        this.abort(new Error("tunnel became unresponsive during stream open"));
      }
    }, timeoutMs);
    if (st.openTimer && typeof st.openTimer.unref === "function") st.openTimer.unref();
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
  allocateStreamId() {
    let id = this.nextStreamId;
    this.nextStreamId = this.nextStreamId >= 4294967295 ? 1 : this.nextStreamId + 1;
    while (id === 0 || this.streams.has(id)) {
      id = this.nextStreamId;
      this.nextStreamId = this.nextStreamId >= 4294967295 ? 1 : this.nextStreamId + 1;
    }
    return id;
  }
  handleBinary(bytes) {
    if (this.closedFlag) return;
    this.lastInboundAt = Date.now();
    this.inboundSeq++;
    let frame;
    try {
      frame = decodeTunnelFrame(bytes);
    } catch (e) {
      this.abort(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    switch (frame.type) {
      case "ping":
        this.sendFrameBestEffort({ type: "pong", payload: frame.payload });
        return;
      case "pong":
        return;
      case "opened": {
        const st = this.streams.get(frame.streamId);
        if (!st || st.state !== "opening") return;
        st.state = "open";
        st.initialSendWindow = st.sendWindow = frame.initialWindowBytes;
        if (st.openTimer) {
          clearTimeout(st.openTimer);
          st.openTimer = null;
        }
        const resolve = st.openResolve;
        st.openResolve = null;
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
          if (st) this.closeStreamLocally(st, st.state !== "open" || st.remoteHalfClosed ? TunnelCloseReason.ProtocolError : TunnelCloseReason.FlowControlError);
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
          for (const st2 of this.streams.values()) if (st2.state === "open") this.flushOutbound(st2);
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
          if (st.openTimer) {
            clearTimeout(st.openTimer);
            st.openTimer = null;
          }
          this.streams.delete(frame.streamId);
          st.state = "closed";
          const resolve = st.openResolve;
          st.openResolve = null;
          resolve?.({ ok: false, reason: frame.reason, message: frame.message });
          return;
        }
        this.finishStream(st, frame.reason, frame.message);
        return;
      }
      case "open":
        return;
    }
  }
  drainInbound(st) {
    const listeners = st.listeners;
    if (!listeners || st.draining) return;
    st.draining = true;
    try {
      while (st.inboundQueue.length) {
        const data = st.inboundQueue.shift();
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
  flushOutbound(st) {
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
  recordInboundConsumed(st, bytes) {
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
  returnConnectionCredit(bytes) {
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
  cleanupStream(st, message) {
    if (st.state === "closed") return;
    st.state = "closed";
    if (st.openTimer) {
      clearTimeout(st.openTimer);
      st.openTimer = null;
    }
    st.pendingWrite?.reject(new Error(message || "tunnel stream closed during write"));
    st.pendingWrite = null;
    this.streams.delete(st.streamId);
  }
  discardInbound(st) {
    const discarded = st.inboundQueue.reduce((bytes, data) => bytes + data.byteLength, st.recvDelivered);
    st.inboundQueue.length = 0;
    st.recvDelivered = 0;
    this.returnConnectionCredit(discarded);
  }
  finishStream(st, reason, message) {
    this.cleanupStream(st, message);
    if (reason !== TunnelCloseReason.Normal) this.discardInbound(st);
    st.closeEvent = { reason, message };
    this.drainInbound(st);
  }
  closeStreamLocally(st, reason) {
    if (st.state === "closed") return;
    const wasOpening = st.state === "opening";
    this.cleanupStream(st);
    this.discardInbound(st);
    this.sendFrameBestEffort({ type: "close", streamId: st.streamId, reason });
    if (wasOpening && st.openResolve) {
      const resolve = st.openResolve;
      st.openResolve = null;
      resolve({ ok: false, reason, message: "stream closed locally" });
    } else {
      st.closeEvent = { reason };
      this.drainInbound(st);
    }
  }
  abort(err, reason) {
    this.handleDead(err, reason);
    try {
      this.closeWire();
    } catch {
    }
  }
  handleDead(err, reason = TunnelCloseReason.HostUnreachable) {
    if (this.closedFlag) return;
    this.closedFlag = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const st of [...this.streams.values()]) {
      const wasOpening = st.state === "opening";
      const resolve = st.openResolve;
      st.openResolve = null;
      if (wasOpening && resolve) {
        this.cleanupStream(st);
        resolve({ ok: false, reason, message: err?.message || "tunnel connection closed" });
      } else {
        this.finishStream(st, reason, err?.message);
      }
    }
    for (const cb of this.closeCbs) {
      try {
        cb(err);
      } catch {
      }
    }
    this.closeCbs.clear();
  }
  close() {
    if (this.closedFlag) return;
    try {
      this.closeWire();
    } catch {
    }
    this.handleDead();
  }
};
var PaseoTunnel = class {
  constructor(channel, mux, ready) {
    this.channel = channel;
    this.mux = mux;
    this.ready = ready;
  }
  channel;
  mux;
  ready;
  openStream(host, port, opts = {}) {
    return this.mux.openStream(host, port, opts);
  }
  isClosed() {
    return this.mux.isClosed();
  }
  onClose(cb) {
    this.mux.onClose(cb);
  }
  securityMode() {
    return this.channel.securityMode();
  }
  close() {
    this.mux.close();
    try {
      this.channel.close();
    } catch {
    }
  }
};
var PaseoClient = class {
  constructor(offer, openSocketFn, clientId) {
    this.offer = offer;
    this.openSocketFn = openSocketFn;
    this.clientId = clientId;
    this.serverId = offer.serverId;
  }
  offer;
  openSocketFn;
  clientId;
  channel = null;
  socket = null;
  pending = /* @__PURE__ */ new Map();
  creationWaiters = /* @__PURE__ */ new Map();
  terminalSlots = /* @__PURE__ */ new Map();
  terminalById = /* @__PURE__ */ new Map();
  fileCollectors = /* @__PURE__ */ new Map();
  statusListeners = /* @__PURE__ */ new Set();
  closeListeners = /* @__PURE__ */ new Set();
  pingTimer = null;
  uploadPaceMibS = 2;
  serverInfo = null;
  closed = false;
  serverId;
  setUploadPaceMibS(value) {
    this.uploadPaceMibS = Number.isFinite(value) ? Math.max(0, Math.min(64, Math.round(value))) : 2;
  }
  async connect(timeoutMs = 3e4) {
    if (this.channel) throw new Error("already connected");
    const scheme = this.offer.useTls ? "wss" : "ws";
    const url = `${scheme}://${this.offer.relayEndpoint}/ws?serverId=${encodeURIComponent(this.offer.serverId)}&role=client&v=2`;
    this.socket = await this.openSocketFn(url);
    const channel = new SecureChannel(this.socket, this.offer.daemonPublicKeyB64);
    this.channel = channel;
    channel.onFrame = (frame) => {
      if (frame.kind === "text") {
        let text;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(frame.data);
        } catch {
          return;
        }
        let obj = null;
        try {
          obj = JSON.parse(text);
        } catch {
          return;
        }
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
    const info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`paseo connect timed out after ${timeoutMs}ms`)), timeoutMs);
      this._connectResolve = (v) => {
        clearTimeout(timer);
        resolve(v);
      };
      this._connectReject = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      channel.onOpen(() => {
        try {
          channel.send(JSON.stringify({
            type: "hello",
            clientId: this.clientId,
            clientType: "cli",
            protocolVersion: 1
          }));
        } catch (e) {
          this._connectReject?.(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
    this.serverInfo = info;
    if (channel.securityMode() === "legacy" && info && info.features && info.features.relayProtectedSecurity === true) {
      const err = new Error("daemon advertises protected endpoint security but negotiated legacy (downgrade refused)");
      try {
        channel.close(4002, "daemon requires protected endpoint security");
      } catch {
      }
      throw err;
    }
    await this.fetchAgents().catch(() => []);
    this.pingTimer = setInterval(() => {
      try {
        this.channel?.send(JSON.stringify({ type: "ping" }));
      } catch {
      }
    }, 25e3);
    if (this.pingTimer && typeof this.pingTimer.unref === "function") this.pingTimer.unref();
    return info;
  }
  _connectResolve = null;
  _connectReject = null;
  handleClosed() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    const err = new Error("paseo connection closed");
    if (this._connectReject) {
      this._connectReject(err);
      this._connectResolve = null;
      this._connectReject = null;
    }
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const [, col] of this.fileCollectors) {
      if (col.onError) {
        try {
          col.onError(err);
        } catch {
        }
      }
    }
    this.fileCollectors.clear();
    for (const sub of this.terminalById.values()) {
      try {
        sub.onExit("connection closed");
      } catch {
      }
    }
    this.terminalById.clear();
    this.terminalSlots.clear();
    for (const cb of this.closeListeners) {
      try {
        cb();
      } catch {
      }
    }
  }
  onClose(cb) {
    this.closeListeners.add(cb);
  }
  onStatus(cb) {
    this.statusListeners.add(cb);
  }
  isConnected() {
    return !!this.channel && this.channel.isOpen() && !!this.serverInfo;
  }
  // Negotiated endpoint security for this connection ("legacy" for
  // pre-protected daemons), null before/without a channel.
  securityMode() {
    return this.channel ? this.channel.securityMode() : null;
  }
  close() {
    this.closed = true;
    try {
      this.channel?.close();
    } catch {
    }
    this.handleClosed();
  }
  // ---------- network tunnel ----------
  // The daemon-side capability, exactly as the official client gates
  // it: server_info.features.networkTunnel === true (daemon >= 0.17.6).
  tunnelSupported() {
    return !!(this.serverInfo && this.serverInfo.features && this.serverInfo.features.networkTunnel === true);
  }
  async createTunnelTicket(timeoutMs = 15e3) {
    if (!this.tunnelSupported()) {
      const e = new Error("daemon does not advertise the networkTunnel capability (requires daemon >= 0.17.6)");
      e.code = "unsupported_capability";
      throw e;
    }
    const payload = await this.request(
      { type: "network.tunnel.create_ticket.request" },
      { types: ["network.tunnel.create_ticket.response"], timeoutMs }
    );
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
  async openTunnel(opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 2e4;
    const { ticket } = await this.createTunnelTicket();
    const scheme = this.offer.useTls ? "wss" : "ws";
    const url = `${scheme}://${this.offer.relayEndpoint}/ws?serverId=${encodeURIComponent(this.offer.serverId)}&role=client&v=2`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let closeWire;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          closeWire?.();
        } catch {
        }
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`tunnel handshake timed out after ${timeoutMs}ms`)), timeoutMs);
      Promise.resolve().then(() => this.openSocketFn(url)).then((socket) => {
        if (settled) {
          try {
            socket.close();
          } catch {
          }
          return;
        }
        closeWire = () => socket.close();
        const channel = new SecureChannel(socket, this.offer.daemonPublicKeyB64);
        closeWire = () => channel.close();
        channel.onError = fail;
        channel.onClose(() => fail(new Error("tunnel connection closed during handshake")));
        channel.onFrame = (frame) => {
          if (settled) return;
          if (frame.kind !== "text") {
            fail(new Error("received binary frame before tunnel_ready"));
            return;
          }
          let obj = null;
          try {
            obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.data));
          } catch {
            return;
          }
          if (!obj || obj.type !== "tunnel_ready" && obj.type !== "tunnel_error") return;
          if (obj.type === "tunnel_error") {
            const e = new Error(`tunnel_error ${String(obj.code || "unknown")}: ${String(obj.message || "")}`);
            e.code = String(obj.code || "tunnel_error");
            fail(e);
            return;
          }
          const limits = {
            maxFramePayloadBytes: Number(obj.maxFramePayloadBytes) || TUNNEL_MAX_DATA_PAYLOAD_BYTES,
            initialStreamWindowBytes: Number(obj.initialStreamWindowBytes) || TUNNEL_DEFAULT_STREAM_WINDOW_BYTES,
            initialConnectionWindowBytes: Number(obj.initialConnectionWindowBytes) || TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES
          };
          const mux = new TunnelMux(
            (bytes) => channel.send(bytes),
            limits,
            () => channel.close()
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
          try {
            channel.send(JSON.stringify({ type: "tunnel_hello", ticket }));
          } catch (error) {
            fail(error);
          }
        });
      }).catch(fail);
    });
  }
  routeMessage(obj) {
    if (!obj || typeof obj !== "object" || typeof obj.type !== "string") return;
    if (obj.type === "ping") {
      try {
        this.channel?.send(JSON.stringify({ type: "pong" }));
      } catch {
      }
      return;
    }
    if (obj.type === "pong") return;
    if (obj.type === "hello.rejected") {
      const err = new Error("hello rejected: " + String(obj.reason || obj.payload?.reason || "unknown"));
      if (this._connectReject) {
        this._connectReject(err);
        this._connectResolve = null;
        this._connectReject = null;
      }
      return;
    }
    if (obj.type === "status") {
      const payload = obj.payload || {};
      if (payload.status === "server_info") {
        this.serverInfo = payload;
        if (this._connectResolve) {
          this._connectResolve(payload);
          this._connectResolve = null;
          this._connectReject = null;
        }
        return;
      }
      if (typeof payload.requestId === "string" && this.tryResolve(payload.requestId, payload, obj.type)) return;
      for (const cb of this.statusListeners) {
        try {
          cb(payload);
        } catch {
        }
      }
      return;
    }
    if (obj.type === "session" && obj.message && typeof obj.message === "object") {
      this.routeSessionMessage(obj.message);
      return;
    }
    this.routeSessionMessage(obj);
  }
  routeSessionMessage(m) {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    if (this.onSessionMessage) {
      try {
        this.onSessionMessage(m);
      } catch {
      }
    }
    if (m.type === "status") {
      const payload = m.payload || {};
      if (payload.status === "server_info") {
        this.serverInfo = payload;
        if (this._connectResolve) {
          this._connectResolve(payload);
          this._connectResolve = null;
          this._connectReject = null;
        }
        return;
      }
      if (typeof payload.requestId === "string" && this.tryResolve(payload.requestId, payload, "status")) return;
      for (const cb of this.statusListeners) {
        try {
          cb(payload);
        } catch {
        }
      }
      return;
    }
    if (m.type === "agent_stream") {
      const payload = m.payload || {};
      const normalized = { status: "agent_stream", agentId: payload.agentId, event: payload.event, seq: payload.seq };
      for (const cb of this.statusListeners) {
        try {
          cb(normalized);
        } catch {
        }
      }
      return;
    }
    const rid = m.payload && typeof m.payload.requestId === "string" ? m.payload.requestId : typeof m.requestId === "string" ? m.requestId : null;
    if (rid && this.tryResolve(rid, m.payload !== void 0 ? m.payload : m, m.type)) return;
    if (m.type === "agent.create.update" || m.type === "workspace.create.update") {
      const snap = m.payload;
      const key = snap && typeof snap.idempotencyKey === "string" ? snap.idempotencyKey : null;
      if (key && this.creationWaiters.has(key)) {
        for (const cb of this.creationWaiters.get(key)) {
          try {
            cb(snap);
          } catch {
          }
        }
      }
      return;
    }
    if (m.type === "terminal_stream_exit") {
      const tid = m.payload && m.payload.terminalId;
      const sub = typeof tid === "string" ? this.terminalById.get(tid) : null;
      if (sub) {
        this.terminalById.delete(tid);
        for (const [slot, s] of this.terminalSlots) if (s === sub) this.terminalSlots.delete(slot);
        try {
          sub.onExit(m.payload.error ? String(m.payload.error) : void 0);
        } catch {
        }
      }
      return;
    }
  }
  tryResolve(requestId, value, type) {
    const p = this.pending.get(requestId);
    if (!p) return false;
    if (p.types && !p.types.has(type)) return false;
    this.pending.delete(requestId);
    if (p.timer) clearTimeout(p.timer);
    p.resolve(value);
    return true;
  }
  routeBinary(data) {
    if (!data || data.byteLength < 2) return;
    const op = data[0];
    if (TERMINAL_OPCODES.has(op)) {
      const slot = data[1];
      const sub = this.terminalSlots.get(slot);
      if (!sub) return;
      if (op === 1 || op === 7 || op === 5) {
        try {
          sub.onData(data.subarray(2));
        } catch {
        }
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
      if (op === 16) {
        if (body.byteLength < 2) return;
        const metaLen = body[0] << 8 | body[1];
        try {
          col.meta = JSON.parse(new TextDecoder().decode(body.subarray(2, 2 + metaLen)));
        } catch {
          col.meta = null;
        }
        if (col.onMeta) {
          try {
            col.onMeta(col.meta);
          } catch {
          }
        }
      } else if (op === 17) {
        if (col.onChunk) {
          try {
            col.onChunk(body.slice());
          } catch {
          }
        } else col.chunks.push(body.slice());
      } else if (op === 18) {
        col.ended = true;
        const waiters = col.waiters;
        col.waiters = [];
        for (const w of waiters) w();
        if (col.onEnd) {
          try {
            col.onEnd();
          } catch {
          }
        }
      }
      return;
    }
  }
  sendSession(message) {
    if (!this.channel) throw new Error("not connected");
    this.channel.send(JSON.stringify({ type: "session", message }));
  }
  request(message, opts = {}) {
    const requestId = typeof message.requestId === "string" && message.requestId ? message.requestId : crypto.randomUUID();
    const msg = { ...message, requestId };
    const timeoutMs = opts.timeoutMs ?? 3e4;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`request ${String(message.type)} timed out after ${timeoutMs}ms`));
      }, timeoutMs) : null;
      this.pending.set(requestId, { resolve, reject, timer, types: opts.types ? new Set(opts.types) : null });
      try {
        this.sendSession(msg);
      } catch (e) {
        this.pending.delete(requestId);
        if (timer) clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
  // ---------- agents ----------
  async fetchAgents() {
    const out = [];
    let cursor = void 0;
    for (let page = 0; page < 5; page++) {
      const payload = await this.request(
        { type: "fetch_agents_request", scope: "active", page: { limit: 200, ...cursor ? { cursor } : {} } },
        { types: ["fetch_agents_response"], timeoutMs: 3e4 }
      );
      if (payload && payload.error) throw new Error(String(payload.error));
      const entries = payload && payload.entries || [];
      for (const e of entries) {
        const a = e && e.agent || e;
        if (a) out.push(a);
      }
      const info = payload && payload.pageInfo;
      if (!info || !info.hasMore || !info.nextCursor) break;
      cursor = String(info.nextCursor);
    }
    return out;
  }
  async createAgent(input) {
    const modern = !!(this.serverInfo && this.serverInfo.features && this.serverInfo.features.creationLifecycle);
    const config = { provider: input.provider, cwd: input.cwd };
    if (input.modeId) config.modeId = input.modeId;
    if (modern) {
      const requestId2 = crypto.randomUUID();
      const payload2 = await this.request(
        { type: "agent.create.request", requestId: requestId2, config, initialPrompt: input.prompt, idempotencyKey: requestId2, subscribe: true },
        { types: ["agent.create.response"], timeoutMs: 9e4 }
      );
      if (payload2 && payload2.error) throw new Error(String(payload2.error));
      if (payload2 && payload2.agent && payload2.agent.id) return { agentId: String(payload2.agent.id) };
      if (payload2 && payload2.creation) {
        const snap = payload2.creation.phase === "completed" || payload2.creation.phase === "failed" ? payload2.creation : await this.waitCreation(requestId2, 9e4);
        if (snap.error) throw new Error(String(snap.error));
        if (snap.agent && snap.agent.id) return { agentId: String(snap.agent.id) };
      }
      throw new Error("agent.create.response carried no agent");
    }
    const requestId = crypto.randomUUID();
    const payload = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("create_agent_request timed out"));
      }, 9e4);
      this.pending.set(requestId, { resolve, reject, timer, types: /* @__PURE__ */ new Set(["status"]) });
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
  waitCreation(idempotencyKey, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("creation did not complete in time"));
      }, timeoutMs);
      const cb = (snap) => {
        if (snap.phase === "completed" || snap.phase === "failed") {
          cleanup();
          resolve(snap);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        const arr2 = this.creationWaiters.get(idempotencyKey) || [];
        this.creationWaiters.set(idempotencyKey, arr2.filter((f) => f !== cb));
      };
      const arr = this.creationWaiters.get(idempotencyKey) || [];
      arr.push(cb);
      this.creationWaiters.set(idempotencyKey, arr);
      this.request(
        { type: "creation.subscribe.request", kind: "agent", idempotencyKey, subscribe: true },
        { types: ["creation.subscribe.response"], timeoutMs: 15e3 }
      ).catch(() => {
      });
    });
  }
  // Interrupt a running agent turn (the daemon's own stop primitive —
  // the official CLI's `paseo agent stop` calls exactly this). The
  // daemon answers cancel_agent_response and the agent stream emits
  // turn_canceled; on an idle agent it is a no-op success.
  async cancelAgent(agentId) {
    const payload = await this.request(
      { type: "cancel_agent_request", agentId },
      { types: ["cancel_agent_response"], timeoutMs: 15e3 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
  }
  // AGENT-UNIFY §8.2: runtime mode switch for an existing agent (the
  // daemon's set_agent_mode_request). Best-effort by design:
  // providers without a mode system reject it, and the caller then
  // relies on the §8.3 permission adjudication loop alone.
  async setAgentMode(agentId, modeId) {
    try {
      const payload = await this.request(
        { type: "set_agent_mode_request", agentId, modeId },
        { types: ["set_agent_mode_response"], timeoutMs: 15e3 }
      );
      return !(payload && payload.error);
    } catch {
      return false;
    }
  }
  // AGENT-UNIFY §8.3: answer one permission request (the daemon's
  // agent_permission_response, same shape as DaemonClient's
  // respondToPermission). No correlated reply is defined for it, so
  // it is sent bare; the turn's other signals report whether the
  // agent moved on.
  async respondPermission(agentId, requestId, decision) {
    const msg = { type: "agent_permission_response", agentId, response: decision };
    if (requestId) msg.requestId = requestId;
    this.sendSession(msg);
  }
  async sendAgentMessage(agentId, text) {
    const payload = await this.request(
      { type: "send_agent_message_request", agentId, text },
      { types: ["send_agent_message_response"], timeoutMs: 3e4 }
    );
    if (payload && payload.accepted === false) throw new Error(String(payload.error || "sendAgentMessage rejected"));
  }
  async waitForFinish(agentId, timeoutMs) {
    const payload = await this.request(
      { type: "wait_for_finish_request", agentId, timeoutMs },
      { types: ["wait_for_finish_response"], timeoutMs: timeoutMs + 15e3 }
    );
    return {
      status: String(payload && payload.status || "error"),
      lastMessage: payload && payload.lastMessage != null ? String(payload.lastMessage) : payload && payload.final && payload.final.lastMessage != null ? String(payload.final.lastMessage) : null,
      error: payload && payload.error != null ? String(payload.error) : null,
      final: payload ? payload.final : null
    };
  }
  async fetchTimelineTexts(agentId) {
    const payload = await this.request(
      { type: "fetch_agent_timeline_request", agentId, limit: 200 },
      { types: ["fetch_agent_timeline_response"], timeoutMs: 3e4 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
    const texts = [];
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
  async runAgentTurn(input, timeoutMs, hooks) {
    const { agentId } = await this.createAgent(input);
    if (hooks && typeof hooks.onAgentId === "function") {
      try {
        hooks.onAgentId(agentId);
      } catch {
      }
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
  async runSessionTurn(input, timeoutMs, hooks) {
    let agentId = input.agentId ? String(input.agentId) : "";
    let created = false;
    if (!agentId) {
      const made = await this.createAgent(input);
      agentId = made.agentId;
      created = true;
      if (hooks && typeof hooks.onAgentId === "function") {
        try {
          hooks.onAgentId(agentId);
        } catch {
        }
      }
      const raced2 = await this.raceTurn(agentId, timeoutMs, { onPermissionRequest: hooks && hooks.onPermissionRequest });
      const usage2 = await this.fetchAgentUsage(agentId).catch(() => null);
      return { ...raced2, usage: usage2, created };
    }
    if (hooks && typeof hooks.onAgentId === "function") {
      try {
        hooks.onAgentId(agentId);
      } catch {
      }
    }
    const baseline = await this.fetchTimelineTexts(agentId).catch(() => "");
    const raced = await this.raceTurn(agentId, timeoutMs, {
      requireStart: true,
      baseline,
      kick: () => this.sendAgentMessage(agentId, input.prompt),
      onPermissionRequest: hooks && hooks.onPermissionRequest
    });
    const usage = await this.fetchAgentUsage(agentId).catch(() => null);
    return { ...raced, usage, created };
  }
  // Last-turn token usage for an agent, from the daemon snapshot's
  // lastUsage ({inputTokens, outputTokens, cachedInputTokens}). The
  // single-agent fetch is unreliable on daemon 0.15.4 (answers null for
  // live agents), so the directory entry is tried as a second source.
  // Returns null when the provider/daemon reports nothing.
  async fetchAgentUsage(agentId) {
    const norm = (u) => {
      if (!u || typeof u !== "object") return null;
      const input = Number(u.inputTokens || 0), output = Number(u.outputTokens || 0), cached = Number(u.cachedInputTokens || 0);
      if (!input && !output && !cached) return null;
      return { input, output, cached };
    };
    const one = await this.fetchAgent(agentId).catch(() => null);
    const fromOne = norm(one && one.lastUsage);
    if (fromOne) return fromOne;
    const all = await this.fetchAgents().catch(() => []);
    const mine = (all || []).find((a) => a && a.id === agentId);
    return norm(mine && mine.lastUsage);
  }
  // The shared three-signal race behind runAgentTurn / runSessionTurn.
  // opts.requireStart gates idle verdicts on an observed turn start
  // (session reuse); opts.baseline strips prior conversation text from
  // the timeline fallback; opts.kick runs after the stream listener is
  // attached (the send that starts a session turn) — a kick rejection
  // resolves as sendFailed instead of hanging until the timeout.
  async raceTurn(agentId, timeoutMs, opts) {
    const assistantTexts = [];
    let settled = false;
    let sawStart = !opts.requireStart;
    let waitArmed = false;
    let resolveDone = null;
    const done = new Promise((res) => {
      resolveDone = res;
    });
    const finish = (status, error, lastMessage, flags) => {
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
        resolveDone({
          status,
          result: (result || (status === "done" ? "(no output)" : "")).slice(-8e3),
          ...error ? { error } : {},
          ...flags && flags.canceled ? { canceled: true } : {},
          ...flags && flags.sendFailed ? { sendFailed: true } : {},
          agentId
        });
      })().catch(() => resolveDone({ status, result: "", error, agentId }));
    };
    const turnStartedAt = Date.now();
    const unlimited = !(timeoutMs > 0);
    const absoluteCapMs = opts.maxTotalMs ?? (unlimited ? Infinity : timeoutMs + 33e4);
    let deadlineAt = unlimited ? Infinity : turnStartedAt + timeoutMs;
    let mainTimer = null;
    let permInFlight = false;
    let permFrozenAt = 0;
    let lastPermHandledAt = 0;
    const armMainTimer = () => {
      if (mainTimer) {
        clearTimeout(mainTimer);
        mainTimer = null;
      }
      if (settled || permInFlight) return;
      if (!isFinite(deadlineAt)) return;
      const left = Math.max(0, deadlineAt - Date.now());
      mainTimer = setTimeout(() => {
        finish("failed", `task timed out: no result within ${Math.round(timeoutMs / 1e3)}s`);
      }, left);
      if (mainTimer && typeof mainTimer.unref === "function") mainTimer.unref();
    };
    const handlePermission = async (info) => {
      if (!opts.onPermissionRequest || permInFlight || settled) return;
      permInFlight = true;
      permFrozenAt = Date.now();
      if (mainTimer) {
        clearTimeout(mainTimer);
        mainTimer = null;
      }
      let decision = "deny";
      try {
        decision = await opts.onPermissionRequest(info);
      } catch {
        decision = "deny";
      }
      try {
        await this.respondPermission(agentId, info && info.requestId, decision);
      } catch {
      }
      lastPermHandledAt = Date.now();
      const waited = Date.now() - permFrozenAt;
      permInFlight = false;
      deadlineAt = Math.min(turnStartedAt + absoluteCapMs, deadlineAt + waited);
      if (!settled) {
        waitArmed = false;
        armWait();
        armMainTimer();
      }
    };
    const armWait = () => {
      if (waitArmed || settled) return;
      waitArmed = true;
      this.waitForFinish(agentId, unlimited ? 12e4 : Math.max(1e3, timeoutMs - 5e3)).then((w) => {
        if (w.status === "idle") {
          if (sawStart) finish("done", void 0, w.lastMessage);
        } else if (w.status === "error" && w.final) finish("failed", w.error || "agent finished with error", w.lastMessage);
        else if (w.status === "permission") {
          if (opts.onPermissionRequest) {
            const fin = w.final || {};
            void handlePermission({
              requestId: fin.requestId || fin.id || w.requestId || void 0,
              summary: w.lastMessage || "agent \u7B49\u5F85\u6743\u9650\u51B3\u5B9A",
              command: fin.command || void 0,
              path: fin.path || fin.targetPath || void 0,
              tool: fin.tool || fin.toolName || void 0
            });
          } else finish("failed", "agent is waiting for a permission decision on the daemon", w.lastMessage);
        }
        if (!settled && unlimited && w.status === "timeout") {
          waitArmed = false;
          armWait();
        }
      }).catch(() => {
      });
    };
    const noteStart = () => {
      if (!sawStart) {
        sawStart = true;
        armWait();
      }
    };
    const onStatus = (payload) => {
      if (!payload || payload.status !== "agent_stream" || payload.agentId !== agentId) return;
      const ev = payload.event || {};
      noteStart();
      if (ev.type === "timeline" && ev.item) {
        const t = extractAssistantText(ev.item);
        if (t) assistantTexts.push(t);
        const it = ev.item;
        const itype = String(it && (it.type || it.kind) || "");
        if (opts.onPermissionRequest && /permission/i.test(itype)) {
          void handlePermission({
            requestId: it.id || it.requestId || void 0,
            summary: it.summary || it.title || "agent \u7B49\u5F85\u6743\u9650\u51B3\u5B9A",
            command: it.command || void 0,
            path: it.path || void 0,
            tool: it.toolName || it.tool || void 0
          });
        }
      } else if (ev.type === "turn_completed") finish("done");
      else if (ev.type === "turn_failed") finish("failed", String(ev.error || "agent turn failed"));
      else if (ev.type === "turn_canceled") finish("failed", "agent turn canceled", null, { canceled: true });
    };
    this.statusListeners.add(onStatus);
    this.onClose(() => {
      finish("failed", "connection closed while waiting for the turn to finish");
    });
    armWait();
    const poll = setInterval(() => {
      if (settled) {
        clearInterval(poll);
        return;
      }
      this.fetchAgents().then((agents) => {
        if (settled) return;
        const mine = agents.find((a) => a && a.id === agentId);
        if (!mine) return;
        const st = String(mine.status || "");
        if (st === "running") noteStart();
        else if (st === "idle") {
          if (sawStart) finish("done");
        } else if (st === "permission") {
          if (opts.onPermissionRequest && Date.now() - lastPermHandledAt > 15e3) {
            void handlePermission({ summary: "agent \u7B49\u5F85\u6743\u9650\u51B3\u5B9A" });
          }
        } else if (st === "error") finish("failed", "agent finished with error");
      }).catch(() => {
      });
    }, 3e3);
    if (poll && typeof poll.unref === "function") poll.unref();
    let startTimer = null;
    if (opts.requireStart) {
      startTimer = setTimeout(() => {
        if (!sawStart) finish("failed", "agent did not start the turn");
      }, unlimited ? 2e4 : Math.min(2e4, Math.max(5e3, Math.floor(timeoutMs / 3))));
      if (startTimer && typeof startTimer.unref === "function") startTimer.unref();
    }
    armMainTimer();
    if (opts.kick) {
      try {
        await opts.kick();
      } catch (e) {
        finish("failed", "send_failed: " + String(e?.message || e), null, { sendFailed: true });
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
  async fetchAgent(agentId) {
    const payload = await this.request(
      { type: "fetch_agent_request", agentId },
      { types: ["fetch_agent_response"], timeoutMs: 2e4 }
    );
    if (!payload || payload.error) return null;
    return payload.agent || null;
  }
  // ---------- terminals ----------
  async createTerminal(input) {
    const payload = await this.request(
      { type: "create_terminal_request", cwd: input.cwd, ...input.name ? { name: input.name } : {}, ...input.size ? { size: input.size } : {}, ...input.command ? { command: input.command } : {}, ...input.args && input.args.length ? { args: input.args } : {} },
      { types: ["create_terminal_response"], timeoutMs: 3e4 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
    const term = payload && payload.terminal;
    const id = term && (term.id || term.terminalId);
    if (!id) throw new Error("create_terminal_response carried no terminal");
    return { terminalId: String(id) };
  }
  async subscribeTerminal(terminalId, onData, onExit) {
    const sub = { terminalId, onData, onExit };
    this.terminalById.set(terminalId, sub);
    let payload;
    try {
      payload = await this.request(
        { type: "subscribe_terminal_request", terminalId, restore: { mode: "full-snapshot" } },
        { types: ["subscribe_terminal_response"], timeoutMs: 3e4 }
      );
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
  async listTerminals(cwd) {
    const payload = await this.request(
      { type: "list_terminals_request", ...cwd ? { cwd } : {} },
      { types: ["list_terminals_response"], timeoutMs: 3e4 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
    const list = payload && payload.terminals || [];
    return list.filter((t) => t && typeof t.id === "string").map((t) => ({ id: t.id, name: typeof t.name === "string" ? t.name : "", ...typeof t.cwd === "string" ? { cwd: t.cwd } : {}, ...typeof t.title === "string" ? { title: t.title } : {} }));
  }
  terminalInput(terminalId, message) {
    this.sendSession({ type: "terminal_input", terminalId, message });
  }
  async captureTerminal(terminalId, stripAnsi = true) {
    const payload = await this.request(
      { type: "capture_terminal_request", terminalId, stripAnsi },
      { types: ["capture_terminal_response"], timeoutMs: 3e4 }
    );
    const lines = payload && payload.lines || [];
    return lines.join("\n");
  }
  async killTerminal(terminalId) {
    const sub = this.terminalById.get(terminalId);
    if (sub) {
      this.terminalById.delete(terminalId);
      for (const [slot, s] of this.terminalSlots) if (s === sub) this.terminalSlots.delete(slot);
    }
    await this.request(
      { type: "kill_terminal_request", terminalId },
      { types: ["kill_terminal_response"], timeoutMs: 15e3 }
    ).catch(() => {
    });
  }
  // ---------- filesystem ----------
  async listDirectory(cwd, path) {
    const payload = await this.request(
      { type: "file_explorer_request", cwd, path, mode: "list" },
      { types: ["file_explorer_response"], timeoutMs: 3e4 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
    return payload && payload.directory || { path, entries: [] };
  }
  async readFileBytes(cwd, path, maxBytes = 1048576) {
    const requestId = crypto.randomUUID();
    const payload = await this.request(
      { type: "file_explorer_request", requestId, cwd, path, mode: "file", maxBytes },
      { types: ["file_explorer_response"], timeoutMs: 3e4 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
    const file = payload && payload.file;
    if (!file) throw new Error("File unavailable.");
    if (file.encoding === "none") throw inlineFileReadError(file, maxBytes);
    let bytes;
    if (file.encoding === "base64") bytes = b64decode(file.content || "");
    else bytes = new TextEncoder().encode(file.content || "");
    return {
      bytes,
      mime: String(file.mimeType || "application/octet-stream"),
      size: typeof file.size === "number" ? file.size : bytes.length,
      modifiedAt: String(file.modifiedAt || ""),
      revision: file.revision ? String(file.revision) : void 0,
      kind: String(file.kind || (file.encoding === "utf-8" ? "text" : "binary"))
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
  async readFileStream(cwd, path, onChunk, opts = {}) {
    const idleTimeoutMs = opts.idleTimeoutMs ?? 12e4;
    const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : 1048576;
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      let meta = null;
      let lastActivity = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - lastActivity > idleTimeoutMs) {
          finish(() => reject(new Error(`streaming read idle for ${idleTimeoutMs}ms (daemon did not stream)`)));
        }
      }, 1e3);
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        this.fileCollectors.delete(requestId);
        this.tryResolve(requestId, {}, "file_explorer_response");
        fn();
      };
      const col = {
        chunks: [],
        meta: null,
        ended: false,
        waiters: [],
        onMeta: (m) => {
          meta = m;
          lastActivity = Date.now();
        },
        onChunk: (chunk) => {
          lastActivity = Date.now();
          try {
            onChunk(chunk);
          } catch (e) {
            finish(() => reject(e instanceof Error ? e : new Error(String(e))));
          }
        },
        onEnd: () => finish(() => resolve({
          size: meta && typeof meta.size === "number" ? meta.size : -1,
          mime: String(meta && meta.mime || "application/octet-stream"),
          modifiedAt: String(meta && meta.modifiedAt || ""),
          revision: meta && meta.revision ? String(meta.revision) : void 0
        })),
        onError: (err) => finish(() => reject(err))
      };
      this.fileCollectors.set(requestId, col);
      const reqP = this.request(
        { type: "file_explorer_request", requestId, cwd, path, mode: "file", acceptBinary: true, maxBytes },
        { types: ["file_explorer_response"], timeoutMs: 0 }
      );
      reqP.then((payload) => {
        if (settled) return;
        if (payload && payload.error) {
          finish(() => reject(new Error(String(payload.error))));
          return;
        }
        const file = payload && payload.file;
        if (!file) return;
        if (file.encoding === "none") {
          finish(() => reject(inlineFileReadError(file, maxBytes)));
          return;
        }
        let bytes;
        if (file.encoding === "base64") bytes = b64decode(file.content || "");
        else bytes = new TextEncoder().encode(file.content || "");
        try {
          onChunk(bytes);
        } catch (e) {
          finish(() => reject(e instanceof Error ? e : new Error(String(e))));
          return;
        }
        finish(() => resolve({
          size: typeof file.size === "number" ? file.size : bytes.length,
          mime: String(file.mimeType || "application/octet-stream"),
          modifiedAt: String(file.modifiedAt || ""),
          revision: file.revision ? String(file.revision) : void 0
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
  async uploadFileStream(input) {
    if (!this.channel) throw new Error("not connected");
    const requestId = crypto.randomUUID();
    const modifiedAt = input.modifiedAt || (/* @__PURE__ */ new Date()).toISOString();
    const mimeType = input.mimeType || "application/octet-stream";
    const responsePromise = this.request(
      {
        type: "file.upload.request",
        requestId,
        fileName: input.fileName,
        mimeType,
        size: input.size,
        modifiedAt
      },
      { types: ["file.upload.response"], timeoutMs: 0 }
    );
    responsePromise.catch(() => {
    });
    const sendFrame = (frame) => {
      if (!this.channel) throw new Error("not connected");
      this.channel.send(frame);
    };
    const pacer = new UploadPacer(
      () => this.channel ? this.channel.bufferedAmount() : -1,
      () => !this.channel || this.channel.isClosed(),
      { wireRate: this.uploadPaceMibS * 1024 * 1024 }
    );
    const sendDataFrame = async (frame) => {
      const wireBytes = this.channel ? this.channel.outboundWireByteLength(frame.byteLength) : 4 * Math.ceil(protectedRecordByteLength(frame.byteLength) / 3);
      await pacer.beforeSend(wireBytes);
      sendFrame(frame);
    };
    try {
      sendFrame(encodeFileTransferFrame(16, requestId, void 0, {
        mime: mimeType,
        size: input.size,
        encoding: "binary",
        modifiedAt,
        fileName: input.fileName
      }));
      let sent = 0;
      for (; ; ) {
        const chunk = await input.producer();
        if (!chunk) break;
        for (let off = 0; off < chunk.byteLength; off += 131072) {
          const piece = chunk.subarray(off, Math.min(off + 131072, chunk.byteLength));
          await sendDataFrame(encodeFileTransferFrame(17, requestId, piece));
          sent += piece.byteLength;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (sent !== input.size) throw new Error(`upload producer yielded ${sent} bytes, expected ${input.size}`);
      sendFrame(encodeFileTransferFrame(18, requestId));
    } catch (e) {
      const p = this.pending.get(requestId);
      if (p) {
        this.pending.delete(requestId);
        if (p.timer) clearTimeout(p.timer);
      }
      throw e instanceof Error ? e : new Error(String(e));
    }
    const payload = await responsePromise;
    if (payload && payload.error) throw new Error(String(payload.error));
    const file = payload && payload.file;
    if (!file || !file.path) throw new Error("file.upload.response carried no staged file");
    return { path: String(file.path), id: String(file.id || ""), size: typeof file.size === "number" ? file.size : input.size, pace: pacer.stats() };
  }
  async writeFile(input) {
    const payload = await this.request(
      {
        type: "fs.file.write.request",
        cwd: input.cwd,
        path: input.path,
        content: input.contentB64,
        contentEncoding: "base64",
        expectedModifiedAt: input.expectedModifiedAt ?? "",
        ...input.expectedRevision ? { expectedRevision: input.expectedRevision } : {}
      },
      { types: ["fs.file.write.response"], timeoutMs: 6e4 }
    );
    const result = payload && payload.result;
    if (!result) throw new Error("fs.file.write.response carried no result");
    if (result.status === "error") throw new Error(String(result.error || "write failed"));
    if (result.status === "conflict") {
      const err = new Error("write conflict: file changed on the peer");
      err.conflictVersion = result.version;
      throw err;
    }
    return result;
  }
  async createFileEntry(input) {
    const payload = await this.request(
      { type: "fs.entry.create.request", ...input },
      { types: ["fs.entry.create.response"], timeoutMs: 3e4 }
    );
    if (payload && payload.success === false) throw new Error(String(payload.error || "create failed"));
    return payload;
  }
  async deleteFileEntry(input) {
    const payload = await this.request(
      { type: "fs.entry.delete.request", ...input },
      { types: ["fs.entry.delete.response"], timeoutMs: 3e4 }
    );
    if (payload && payload.success === false) throw new Error(String(payload.error || "delete failed"));
    return payload;
  }
  async renameFileEntry(input) {
    const payload = await this.request(
      { type: "fs.entry.rename.request", ...input },
      { types: ["fs.entry.rename.response"], timeoutMs: 3e4 }
    );
    if (payload && payload.success === false) throw new Error(String(payload.error || "rename failed"));
    return payload;
  }
  async duplicateFileEntry(input) {
    const payload = await this.request(
      { type: "fs.entry.duplicate.request", ...input },
      { types: ["fs.entry.duplicate.response"], timeoutMs: 3e4 }
    );
    if (payload && payload.success === false) throw new Error(String(payload.error || "duplicate failed"));
    return payload;
  }
  async directorySuggestions(input) {
    const payload = await this.request(
      { type: "directory_suggestions_request", ...input },
      { types: ["directory_suggestions_response"], timeoutMs: 3e4 }
    );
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
  async fetchWorkspaces() {
    const payload = await this.request(
      { type: "fetch_workspaces_request", page: { limit: 200 } },
      { types: ["fetch_workspaces_response"], timeoutMs: 2e4 }
    );
    if (payload && payload.error) throw new Error(String(payload.error));
    return payload && payload.entries || [];
  }
  // findOrCreate a workspace rooted at cwd (the directory must
  // exist). Resolves with the workspace descriptor; a daemon-side
  // refusal (missing directory, permission) throws with errorCode
  // attached when the daemon provides one.
  async openProject(cwd) {
    const payload = await this.request(
      { type: "open_project_request", cwd },
      { types: ["open_project_response"], timeoutMs: 2e4 }
    );
    if (payload && payload.error) {
      const err = new Error(String(payload.error));
      err.errorCode = payload.errorCode;
      throw err;
    }
    return payload && payload.workspace || null;
  }
};
function collectAssistantTexts(node, out, depth) {
  if (depth > 5 || node === null || node === void 0) return;
  if (Array.isArray(node)) {
    for (const el of node) collectAssistantTexts(el, out, depth + 1);
    return;
  }
  if (typeof node !== "object") return;
  const direct = extractAssistantText(node);
  if (direct) {
    out.push(direct);
    return;
  }
  for (const key of ["entries", "items", "timeline", "item", "messages"]) {
    if (node[key] !== void 0) collectAssistantTexts(node[key], out, depth + 1);
  }
}
function extractAssistantText(item) {
  if (!item || typeof item !== "object") return null;
  const kind = String(item.type || item.kind || "");
  const isAssistant = kind.includes("assistant") || item.role === "assistant";
  if (!isAssistant) return null;
  if (typeof item.text === "string" && item.text) return item.text;
  if (typeof item.content === "string" && item.content) return item.content;
  if (typeof item.message === "string" && item.message) return item.message;
  const parts = item.content || item.parts || item.body;
  if (Array.isArray(parts)) {
    const texts = parts.filter((p) => p && (p.type === "text" || typeof p.text === "string")).map((p) => typeof p.text === "string" ? p.text : "").filter(Boolean);
    if (texts.length) return texts.join("");
  }
  return null;
}
function createPaseoEngine(deps) {
  return {
    connectPeer(offer, clientId) {
      return new PaseoClient(offer, deps.openSocket, clientId);
    }
  };
}
export {
  LEGACY_BUNDLE_OVERHEAD_BYTES,
  NoiseProtocolError,
  PaseoClient,
  PaseoTunnel,
  SecureChannel,
  TUNNEL_DEFAULT_CONNECTION_WINDOW_BYTES,
  TUNNEL_DEFAULT_STREAM_WINDOW_BYTES,
  TUNNEL_HEADER_BYTES,
  TUNNEL_MAX_CONCURRENT_STREAMS,
  TUNNEL_MAX_DATA_PAYLOAD_BYTES,
  TUNNEL_PROTOCOL_VERSION,
  TunnelCloseReason,
  TunnelCodecError,
  TunnelMux,
  UPLOAD_PACE_BURST_BYTES,
  UPLOAD_PACE_FALLBACK_WIRE_RATE,
  UPLOAD_PACE_HIGH_WATER_BYTES,
  UPLOAD_PACE_LOW_WATER_BYTES,
  UPLOAD_PACE_POLL_MS,
  UPLOAD_PACE_STALL_MS,
  UPLOAD_PACE_WIRE_RATE,
  UploadPacer,
  b64decode,
  b64encode,
  createPaseoEngine,
  decodeProtectedRecord,
  decodeTunnelFrame,
  deriveLegacySharedKey,
  encodeProtectedRecord,
  encodeTunnelFrame,
  legacyDecryptBundle,
  legacyEncryptBundle,
  legacyEncryptedWireByteLength,
  protectedRecordByteLength
};
/*! Bundled license information:

@noble/curves/utils.js:
@noble/curves/abstract/modular.js:
@noble/curves/abstract/curve.js:
@noble/curves/abstract/edwards.js:
@noble/curves/abstract/montgomery.js:
@noble/curves/ed25519.js:
  (*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) *)

@noble/ciphers/utils.js:
  (*! noble-ciphers - MIT License (c) 2023 Paul Miller (paulmillr.com) *)
*/
