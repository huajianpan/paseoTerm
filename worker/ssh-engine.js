// edgessh/src/types.ts
var SSH_MSG_DISCONNECT = 1;
var SSH_MSG_IGNORE = 2;
var SSH_MSG_UNIMPLEMENTED = 3;
var SSH_MSG_DEBUG = 4;
var SSH_MSG_SERVICE_REQUEST = 5;
var SSH_MSG_SERVICE_ACCEPT = 6;
var SSH_MSG_EXT_INFO = 7;
var SSH_MSG_KEXINIT = 20;
var SSH_MSG_NEWKEYS = 21;
var SSH_MSG_KEX_ECDH_INIT = 30;
var SSH_MSG_KEX_ECDH_REPLY = 31;
var SSH_MSG_USERAUTH_REQUEST = 50;
var SSH_MSG_USERAUTH_FAILURE = 51;
var SSH_MSG_USERAUTH_SUCCESS = 52;
var SSH_MSG_USERAUTH_INFO_REQUEST = 60;
var SSH_MSG_GLOBAL_REQUEST = 80;
var SSH_MSG_REQUEST_SUCCESS = 81;
var SSH_MSG_REQUEST_FAILURE = 82;
var SSH_MSG_CHANNEL_OPEN = 90;
var SSH_MSG_CHANNEL_OPEN_CONFIRMATION = 91;
var SSH_MSG_CHANNEL_OPEN_FAILURE = 92;
var SSH_MSG_CHANNEL_WINDOW_ADJUST = 93;
var SSH_MSG_CHANNEL_DATA = 94;
var SSH_MSG_CHANNEL_EXTENDED_DATA = 95;
var SSH_MSG_CHANNEL_EOF = 96;
var SSH_MSG_CHANNEL_CLOSE = 97;
var SSH_MSG_CHANNEL_REQUEST = 98;
var SSH_MSG_CHANNEL_SUCCESS = 99;
var SSH_MSG_CHANNEL_FAILURE = 100;

// edgessh/src/ssh/transport.ts
var SSH_VERSION = "SSH-2.0-CFWorkersWebSSH_1.0";
function isSSH2Identification(value) {
  return value.startsWith("SSH-2.0-") || value.startsWith("SSH-1.99-");
}
var SSHTransport = class {
  remoteVersion = "";
  localVersion = SSH_VERSION;
  setRemoteVersion(version) {
    this.remoteVersion = version;
  }
  getRemoteVersion() {
    return this.remoteVersion;
  }
  getLocalVersion() {
    return this.localVersion;
  }
  getLocalIdentification() {
    return new TextEncoder().encode(`${this.localVersion}\r
`);
  }
};

// edgessh/src/ssh/utils.ts
var textEncoder = new TextEncoder();
function toBufferSource(bytes) {
  return new Uint8Array(bytes);
}
function concat(...arrays) {
  let totalLength = 0;
  for (const arr of arrays) {
    totalLength += arr.length;
  }
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}
function readUint32(data, offset) {
  return (data[offset] << 24 | data[offset + 1] << 16 | data[offset + 2] << 8 | data[offset + 3]) >>> 0;
}
function writeUint32(data, offset, value) {
  data[offset] = value >>> 24 & 255;
  data[offset + 1] = value >>> 16 & 255;
  data[offset + 2] = value >>> 8 & 255;
  data[offset + 3] = value & 255;
}
function encodeString(input) {
  const encoded = typeof input === "string" ? textEncoder.encode(input) : input;
  const result = new Uint8Array(4 + encoded.length);
  writeUint32(result, 0, encoded.length);
  result.set(encoded, 4);
  return result;
}
function toSSHMPInt(bytes) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start++;
  }
  const significant = bytes.subarray(start);
  const needsLeadingZero = significant.length > 0 && (significant[0] & 128) !== 0;
  const valueOffset = needsLeadingZero ? 5 : 4;
  const result = new Uint8Array(valueOffset + significant.length);
  writeUint32(result, 0, significant.length + (needsLeadingZero ? 1 : 0));
  result.set(significant, valueOffset);
  return result;
}
function x25519SecretToSSHMPInt(bytes) {
  if (bytes.length !== 32) throw new Error(`X25519 shared secret must be 32 bytes, got ${bytes.length}`);
  return toSSHMPInt(bytes);
}

// edgessh/src/ssh/packet.ts
var EMPTY_BUFFER = new Uint8Array(0);
var COMPACT_CHUNKS_THRESHOLD = 32;
var MAX_PACKET_SIZE = 256 * 1024;
var MIN_PACKET_LENGTH = 5;
function nextSequenceNumber(value) {
  return value + 1 >>> 0;
}
var SSHPacketParser = class {
  chunks = [];
  chunkIndex = 0;
  readOffset = 0;
  bufferedLength = 0;
  seqNum = 0;
  feed(data) {
    if (data.length === 0) {
      return;
    }
    this.chunks.push(data);
    this.bufferedLength += data.length;
  }
  peekBytes(bytes) {
    if (bytes === 0) {
      return EMPTY_BUFFER;
    }
    if (this.bufferedLength < bytes) {
      return null;
    }
    const first = this.chunks[this.chunkIndex];
    if (first) {
      const firstAvailable = first.length - this.readOffset;
      if (firstAvailable >= bytes) {
        return first.subarray(this.readOffset, this.readOffset + bytes);
      }
    }
    const result = new Uint8Array(bytes);
    let copied = 0;
    for (let i = this.chunkIndex; copied < bytes; i++) {
      const chunk = this.chunks[i];
      const start = i === this.chunkIndex ? this.readOffset : 0;
      const take = Math.min(chunk.length - start, bytes - copied);
      result.set(chunk.subarray(start, start + take), copied);
      copied += take;
    }
    return result;
  }
  readBytes(bytes) {
    const result = this.peekBytes(bytes);
    if (!result) {
      return null;
    }
    this.consumeBytes(bytes);
    return result;
  }
  consumeBytes(bytes) {
    if (bytes === 0) {
      return;
    }
    if (bytes > this.bufferedLength) {
      throw new Error("Cannot consume more bytes than buffered");
    }
    this.bufferedLength -= bytes;
    while (bytes > 0) {
      const chunk = this.chunks[this.chunkIndex];
      const available = chunk.length - this.readOffset;
      if (bytes < available) {
        this.readOffset += bytes;
        this.compactChunks();
        return;
      }
      bytes -= available;
      this.chunkIndex++;
      this.readOffset = 0;
    }
    this.compactChunks();
  }
  compactChunks() {
    if (this.bufferedLength === 0) {
      this.chunks = [];
      this.chunkIndex = 0;
      this.readOffset = 0;
      return;
    }
    if (this.chunkIndex > COMPACT_CHUNKS_THRESHOLD && this.chunkIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.chunkIndex);
      this.chunkIndex = 0;
    }
  }
  async nextPacket(blockSize, decrypt, hasAuthTag = false, macLength = 0, verifyMac) {
    if (!Number.isInteger(blockSize) || blockSize < 4) {
      throw new Error(`Invalid SSH cipher block size ${blockSize}`);
    }
    if (hasAuthTag) {
      const lengthBytes = this.peekBytes(4);
      if (!lengthBytes) return null;
      const packetLength2 = readUint32(lengthBytes, 0);
      if (packetLength2 < MIN_PACKET_LENGTH) throw new Error(`Packet length ${packetLength2} is below the SSH minimum`);
      if (packetLength2 > MAX_PACKET_SIZE) {
        throw new Error(`Packet length ${packetLength2} exceeds maximum allowed size ${MAX_PACKET_SIZE}`);
      }
      if (packetLength2 % blockSize !== 0) {
        throw new Error(`Authenticated packet length ${packetLength2} is not aligned to block size ${blockSize}`);
      }
      const expectedSize = 4 + packetLength2 + 16;
      if (this.bufferedLength < expectedSize) return null;
      const raw = this.readBytes(expectedSize);
      if (!raw) return null;
      const lengthField = raw.subarray(0, 4);
      const dataToDecrypt = raw.subarray(4);
      const decrypted2 = await decrypt(dataToDecrypt, this.seqNum, lengthField, true);
      if (!decrypted2) throw new Error("Authenticated packet decryption failed");
      if (decrypted2.length !== packetLength2) {
        throw new Error(`Authenticated packet body length ${decrypted2.length} does not match packet length ${packetLength2}`);
      }
      const paddingLength2 = decrypted2[0];
      if (paddingLength2 < 4 || paddingLength2 >= packetLength2) {
        throw new Error(`Invalid padding length ${paddingLength2} for packet length ${packetLength2}`);
      }
      const payload2 = decrypted2.subarray(1, 1 + packetLength2 - 1 - paddingLength2);
      this.seqNum = nextSequenceNumber(this.seqNum);
      return {
        length: packetLength2,
        paddingLength: paddingLength2,
        payload: payload2,
        mac: raw.subarray(4 + packetLength2)
      };
    }
    const encryptedHeader = this.peekBytes(blockSize);
    if (!encryptedHeader) return null;
    const header = await decrypt(
      encryptedHeader,
      this.seqNum,
      void 0,
      false
    );
    if (!header) throw new Error("Packet header decryption failed");
    const packetLength = readUint32(header, 0);
    if (packetLength < MIN_PACKET_LENGTH) throw new Error(`Packet length ${packetLength} is below the SSH minimum`);
    if (packetLength > MAX_PACKET_SIZE) {
      throw new Error(`Packet length ${packetLength} exceeds maximum allowed size ${MAX_PACKET_SIZE}`);
    }
    const totalSize = 4 + packetLength;
    if (totalSize % blockSize !== 0) {
      throw new Error(`Packet size ${totalSize} is not aligned to block size ${blockSize}`);
    }
    if (this.bufferedLength < totalSize + macLength) return null;
    const encryptedPacket = this.readBytes(totalSize);
    const mac = this.readBytes(macLength);
    if (!encryptedPacket || !mac) return null;
    const decrypted = await decrypt(encryptedPacket, this.seqNum, void 0, true);
    if (!decrypted) throw new Error("Packet decryption failed");
    if (decrypted.length !== totalSize) {
      throw new Error(`Decrypted packet size ${decrypted.length} does not match framed size ${totalSize}`);
    }
    if (verifyMac && macLength > 0) {
      const macValid = await verifyMac(decrypted, mac, this.seqNum);
      if (!macValid) {
        throw new Error("Invalid packet MAC");
      }
    }
    const paddingLength = decrypted[4];
    if (paddingLength < 4 || paddingLength >= packetLength) {
      throw new Error(`Invalid padding length ${paddingLength} for packet length ${packetLength}`);
    }
    const payload = decrypted.subarray(5, 5 + packetLength - 1 - paddingLength);
    this.seqNum = nextSequenceNumber(this.seqNum);
    return {
      length: packetLength,
      paddingLength,
      payload,
      mac
    };
  }
  getSeqNum() {
    return this.seqNum;
  }
  getBufferLength() {
    return this.bufferedLength;
  }
};
var SSHPacketBuilder = class _SSHPacketBuilder {
  static async build(payload, blockSize, encrypt, seqNum, hasAuthTag = false, mac) {
    return _SSHPacketBuilder.buildWithPayloadWriter(
      payload.length,
      (packet, offset) => packet.set(payload, offset),
      blockSize,
      encrypt,
      seqNum,
      hasAuthTag,
      mac
    );
  }
  static async buildWithPayloadWriter(payloadLength, writePayload, blockSize, encrypt, seqNum, hasAuthTag = false, mac) {
    const packetLength = 1 + payloadLength;
    const alignBase = hasAuthTag ? (1 + payloadLength) % blockSize : (4 + packetLength) % blockSize;
    const paddingNeeded = blockSize - (alignBase || blockSize);
    const paddingLength = paddingNeeded < 4 ? paddingNeeded + blockSize : paddingNeeded;
    const totalLength = 4 + 1 + payloadLength + paddingLength;
    const packet = new Uint8Array(totalLength);
    const pl = 1 + payloadLength + paddingLength;
    writeUint32(packet, 0, pl);
    packet[4] = paddingLength;
    writePayload(packet, 5);
    crypto.getRandomValues(packet.subarray(5 + payloadLength));
    if (encrypt) {
      if (hasAuthTag) {
        const lengthField = packet.subarray(0, 4);
        const dataToEncrypt = packet.subarray(4);
        const encryptedData = await encrypt(dataToEncrypt, seqNum, lengthField);
        const result = new Uint8Array(4 + encryptedData.length);
        result.set(lengthField, 0);
        result.set(encryptedData, 4);
        return result;
      }
      const encryptedPacket = await encrypt(packet, seqNum);
      if (mac) {
        const macBytes = await mac(packet, seqNum);
        const result = new Uint8Array(encryptedPacket.length + macBytes.length);
        result.set(encryptedPacket, 0);
        result.set(macBytes, encryptedPacket.length);
        return result;
      }
      return encryptedPacket;
    }
    return packet;
  }
};

// edgessh/src/ssh/algorithms.ts
var KEX_ALGORITHM_CURVE25519_SHA256 = "curve25519-sha256";
var KEX_ALGORITHM_ECDH_NISTP256 = "ecdh-sha2-nistp256";
var SUPPORTED_KEX_ALGORITHMS = [
  KEX_ALGORITHM_CURVE25519_SHA256,
  KEX_ALGORITHM_ECDH_NISTP256
];
var SUPPORTED_ENCRYPTION_ALGORITHMS = [
  "aes128-gcm@openssh.com",
  "aes256-gcm@openssh.com",
  "aes128-ctr",
  "aes192-ctr",
  "aes256-ctr"
];
var SUPPORTED_MAC_ALGORITHMS = [
  "hmac-sha2-256",
  "hmac-sha2-512"
];
var CIPHER_SPECS = {
  "aes256-gcm@openssh.com": { mode: "gcm", blockSize: 16, ivLength: 12, keyLength: 32, aead: true },
  "aes128-gcm@openssh.com": { mode: "gcm", blockSize: 16, ivLength: 12, keyLength: 16, aead: true },
  "aes256-ctr": { mode: "ctr", blockSize: 16, ivLength: 16, keyLength: 32, aead: false },
  "aes192-ctr": { mode: "ctr", blockSize: 16, ivLength: 16, keyLength: 24, aead: false },
  "aes128-ctr": { mode: "ctr", blockSize: 16, ivLength: 16, keyLength: 16, aead: false }
};
var MAC_SPECS = {
  none: { length: 0, keyLength: 32 },
  "hmac-sha2-256": { length: 32, keyLength: 32 },
  "hmac-sha2-512": { length: 64, keyLength: 64 }
};
function isCurve25519KEXAlgorithm(algorithm) {
  return algorithm === KEX_ALGORITHM_CURVE25519_SHA256;
}
function getCipherSpec(algorithm) {
  const spec = CIPHER_SPECS[algorithm];
  if (!spec) throw new Error(`Unsupported cipher: ${algorithm}`);
  return spec;
}
function getMacSpec(algorithm) {
  const spec = MAC_SPECS[algorithm];
  if (!spec) throw new Error(`Unsupported MAC algorithm: ${algorithm}`);
  return spec;
}

// edgessh/src/ssh/kex.ts
var KEXInitBuilder = class {
  static build() {
    const parts = [];
    parts.push(new Uint8Array([SSH_MSG_KEXINIT]));
    const cookie = new Uint8Array(16);
    crypto.getRandomValues(cookie);
    parts.push(cookie);
    const algorithmLists = [
      ["ext-info-c", ...SUPPORTED_KEX_ALGORITHMS].join(","),
      "ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256",
      SUPPORTED_ENCRYPTION_ALGORITHMS.join(","),
      SUPPORTED_ENCRYPTION_ALGORITHMS.join(","),
      SUPPORTED_MAC_ALGORITHMS.join(","),
      SUPPORTED_MAC_ALGORITHMS.join(","),
      "none",
      "none",
      "",
      ""
    ];
    for (const name of algorithmLists) {
      const encoded = new TextEncoder().encode(name);
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, encoded.length, false);
      parts.push(len);
      parts.push(encoded);
    }
    parts.push(new Uint8Array([0]));
    const reserved = new Uint8Array(4);
    parts.push(reserved);
    return concat(...parts);
  }
};
function parseKEXInit(data) {
  if (data.length < 22 || data[0] !== SSH_MSG_KEXINIT) throw new Error("Malformed KEXINIT header");
  let offset = 1;
  offset += 16;
  const lists = [];
  for (let i = 0; i < 10; i++) {
    if (offset + 4 > data.length) {
      throw new Error(`Malformed KEXINIT: truncated length field at list ${i}, offset=${offset}, dataLen=${data.length}`);
    }
    const len = data[offset] << 24 | data[offset + 1] << 16 | data[offset + 2] << 8 | data[offset + 3];
    offset += 4;
    if (len < 0 || offset + len > data.length) {
      throw new Error(`Malformed KEXINIT: list ${i} length ${len} exceeds packet boundary (offset=${offset}, dataLen=${data.length})`);
    }
    let name;
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(offset, offset + len));
    } catch {
      throw new Error(`Malformed KEXINIT: invalid UTF-8 in list ${i}`);
    }
    if (name.includes("\0") || name.split(",").some((entry) => entry.length > 0 && !/^[A-Za-z0-9@._+-]+$/.test(entry))) {
      throw new Error(`Malformed KEXINIT algorithm list ${i}`);
    }
    lists.push(name);
    offset += len;
  }
  if (offset + 5 > data.length) throw new Error("Malformed KEXINIT trailer");
  const firstKexPacketFollows = data[offset] !== 0;
  offset += 5;
  if (offset !== data.length) throw new Error("Malformed KEXINIT trailing data");
  return {
    kexAlgorithms: lists[0].split(","),
    hostKeyAlgorithms: lists[1].split(","),
    encryptionC2S: lists[2].split(","),
    encryptionS2C: lists[3].split(","),
    macC2S: lists[4].split(","),
    macS2C: lists[5].split(","),
    compressionC2S: lists[6].split(","),
    compressionS2C: lists[7].split(","),
    firstKexPacketFollows
  };
}
function negotiate(clientList, serverList, category = "algorithm") {
  for (const algo of clientList) {
    if (serverList.includes(algo)) return algo;
  }
  throw new Error(`No common ${category}: client=[${clientList.join(",")}] server=[${serverList.join(",")}]`);
}
function parseServerSigAlgs(payload) {
  if (payload[0] !== 7) throw new Error("Malformed EXT_INFO message type");
  let offset = 1;
  if (offset + 4 > payload.length) throw new Error("Malformed EXT_INFO extension count");
  const nrExtensions = payload[offset] << 24 | payload[offset + 1] << 16 | payload[offset + 2] << 8 | payload[offset + 3];
  offset += 4;
  if (nrExtensions > 1024) throw new Error(`EXT_INFO extension count is too large (${nrExtensions})`);
  let serverSigAlgs = [];
  for (let i = 0; i < nrExtensions; i++) {
    if (offset + 4 > payload.length) throw new Error("Malformed EXT_INFO extension name length");
    const nameLen = payload[offset] << 24 | payload[offset + 1] << 16 | payload[offset + 2] << 8 | payload[offset + 3];
    offset += 4;
    if (offset + nameLen > payload.length) throw new Error("Malformed EXT_INFO extension name");
    let name;
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(offset, offset + nameLen));
    } catch {
      throw new Error("Malformed EXT_INFO extension name");
    }
    offset += nameLen;
    if (offset + 4 > payload.length) throw new Error("Malformed EXT_INFO extension value length");
    const valueLen = payload[offset] << 24 | payload[offset + 1] << 16 | payload[offset + 2] << 8 | payload[offset + 3];
    offset += 4;
    if (offset + valueLen > payload.length) throw new Error("Malformed EXT_INFO extension value");
    const valueBytes = payload.subarray(offset, offset + valueLen);
    offset += valueLen;
    if (name === "server-sig-algs") {
      let value;
      try {
        value = new TextDecoder("utf-8", { fatal: true }).decode(valueBytes);
      } catch {
        throw new Error("Malformed server-sig-algs extension");
      }
      serverSigAlgs = value.split(",").filter((algorithm) => /^[A-Za-z0-9@._+-]+$/.test(algorithm));
    }
  }
  if (offset !== payload.length) throw new Error("Malformed EXT_INFO trailing data");
  return serverSigAlgs;
}
function filterExtInfo(list) {
  return list.filter((a) => !a.startsWith("ext-info-"));
}

// edgessh/src/ssh/kex-ecdh.ts
function ecdhSubtle() {
  return crypto.subtle;
}
function isAllZero(bytes) {
  for (const byte of bytes) {
    if (byte !== 0) return false;
  }
  return true;
}
var ECDHKeyExchange = class {
  static async generateKeyPair() {
    return ecdhSubtle().generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"]
    );
  }
  static async exportRawPublicKey(keyPair) {
    return new Uint8Array(
      await ecdhSubtle().exportKey("raw", keyPair.publicKey)
    );
  }
  static buildInit(clientRawPublicKey) {
    return concat(
      new Uint8Array([SSH_MSG_KEX_ECDH_INIT]),
      encodeString(clientRawPublicKey)
    );
  }
  static parseReply(data) {
    if (data.length < 13 || data[0] !== 31) throw new Error("Malformed ECDH reply");
    let offset = 1;
    const hostKeyLen = readUint32(data, offset);
    offset += 4;
    if (hostKeyLen === 0 || hostKeyLen > data.length - offset) throw new Error("Malformed ECDH host key");
    const hostKey = data.slice(offset, offset + hostKeyLen);
    offset += hostKeyLen;
    if (offset + 4 > data.length) throw new Error("Malformed ECDH server key");
    const qSLen = readUint32(data, offset);
    offset += 4;
    if (qSLen === 0 || qSLen > data.length - offset) throw new Error("Malformed ECDH server key");
    const serverRawPublicKey = data.slice(offset, offset + qSLen);
    offset += qSLen;
    if (offset + 4 > data.length) throw new Error("Malformed ECDH signature");
    const sigLen = readUint32(data, offset);
    offset += 4;
    if (sigLen === 0 || sigLen !== data.length - offset) throw new Error("Malformed ECDH signature");
    const signature = data.slice(offset, offset + sigLen);
    return { hostKey, serverRawPublicKey, signature };
  }
  static async computeSharedSecret(privateKey, serverRawPublicKey) {
    const serverKey = await ecdhSubtle().importKey(
      "raw",
      serverRawPublicKey,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      []
    );
    const sharedBits = await ecdhSubtle().deriveBits(
      { name: "ECDH", public: serverKey },
      privateKey,
      256
    );
    const sharedSecret = new Uint8Array(sharedBits);
    if (isAllZero(sharedSecret)) {
      throw new Error("ECDH key exchange failed: all-zero shared secret");
    }
    return toSSHMPInt(sharedSecret);
  }
  static async computeExchangeHash(clientVersion, serverVersion, clientKEXInit, serverKEXInit, hostKey, clientRawPublicKey, serverRawPublicKey, sharedSecret) {
    const v_c = encodeString(clientVersion);
    const v_s = encodeString(serverVersion);
    const i_c = encodeString(clientKEXInit);
    const i_s = encodeString(serverKEXInit);
    const k_s = encodeString(hostKey);
    const e = encodeString(clientRawPublicKey);
    const f = encodeString(serverRawPublicKey);
    const k = sharedSecret;
    const data = concat(v_c, v_s, i_c, i_s, k_s, e, f, k);
    const hashBuffer = await crypto.subtle.digest("SHA-256", toBufferSource(data));
    return new Uint8Array(hashBuffer);
  }
};

// edgessh/src/ssh/kex-curve25519.ts
function x25519Subtle() {
  return crypto.subtle;
}
function isAllZero2(bytes) {
  for (const byte of bytes) {
    if (byte !== 0) return false;
  }
  return true;
}
var Curve25519KeyExchange = class {
  static async generateKeyPair() {
    return x25519Subtle().generateKey(
      { name: "X25519" },
      true,
      ["deriveBits"]
    );
  }
  static async exportRawPublicKey(keyPair) {
    return new Uint8Array(
      await x25519Subtle().exportKey("raw", keyPair.publicKey)
    );
  }
  static buildInit(clientRawPublicKey) {
    if (clientRawPublicKey.length !== 32) {
      throw new Error(`Invalid Curve25519 client public key length: ${clientRawPublicKey.length}`);
    }
    return concat(
      new Uint8Array([SSH_MSG_KEX_ECDH_INIT]),
      encodeString(clientRawPublicKey)
    );
  }
  static parseReply(data) {
    if (data.length < 13 || data[0] !== 31) throw new Error("Malformed Curve25519 reply");
    let offset = 1;
    const hostKeyLen = readUint32(data, offset);
    offset += 4;
    if (hostKeyLen === 0 || hostKeyLen > data.length - offset) throw new Error("Malformed Curve25519 host key");
    const hostKey = data.slice(offset, offset + hostKeyLen);
    offset += hostKeyLen;
    if (offset + 4 > data.length) throw new Error("Malformed Curve25519 server key");
    const qSLen = readUint32(data, offset);
    offset += 4;
    if (qSLen !== 32 || qSLen > data.length - offset) throw new Error("Malformed Curve25519 server key");
    const serverRawPublicKey = data.slice(offset, offset + qSLen);
    offset += qSLen;
    if (offset + 4 > data.length) throw new Error("Malformed Curve25519 signature");
    const sigLen = readUint32(data, offset);
    offset += 4;
    if (sigLen === 0 || sigLen !== data.length - offset) throw new Error("Malformed Curve25519 signature");
    const signature = data.slice(offset, offset + sigLen);
    return { hostKey, serverRawPublicKey, signature };
  }
  static async computeSharedSecret(privateKey, serverRawPublicKey) {
    if (serverRawPublicKey.length !== 32) {
      throw new Error(`Invalid Curve25519 server public key length: ${serverRawPublicKey.length}`);
    }
    const serverKey = await x25519Subtle().importKey(
      "raw",
      serverRawPublicKey,
      { name: "X25519" },
      false,
      []
    );
    const sharedSecret = new Uint8Array(
      await x25519Subtle().deriveBits(
        { name: "X25519", public: serverKey },
        privateKey,
        256
      )
    );
    if (isAllZero2(sharedSecret)) {
      throw new Error("Curve25519 key exchange failed: all-zero shared secret");
    }
    return x25519SecretToSSHMPInt(sharedSecret);
  }
  static async computeExchangeHash(clientVersion, serverVersion, clientKEXInit, serverKEXInit, hostKey, clientRawPublicKey, serverRawPublicKey, sharedSecret) {
    const v_c = encodeString(clientVersion);
    const v_s = encodeString(serverVersion);
    const i_c = encodeString(clientKEXInit);
    const i_s = encodeString(serverKEXInit);
    const k_s = encodeString(hostKey);
    const e = encodeString(clientRawPublicKey);
    const f = encodeString(serverRawPublicKey);
    const k = sharedSecret;
    const data = concat(v_c, v_s, i_c, i_s, k_s, e, f, k);
    const hashBuffer = await crypto.subtle.digest("SHA-256", toBufferSource(data));
    return new Uint8Array(hashBuffer);
  }
};

// edgessh/src/ssh/keys.ts
var KeyDerivation = class {
  static async deriveKeys(sharedSecret, exchangeHash, sessionID, ivLengthC2S = 12, ivLengthS2C = 12, integrityKeyLengthC2S = 32, integrityKeyLengthS2C = 32, encryptionKeyLengthC2S = 32, encryptionKeyLengthS2C = 32) {
    const ivC2S = await this.expandKey(sharedSecret, exchangeHash, "A", sessionID, ivLengthC2S);
    const ivS2C = await this.expandKey(sharedSecret, exchangeHash, "B", sessionID, ivLengthS2C);
    const keyC2S = await this.expandKey(sharedSecret, exchangeHash, "C", sessionID, encryptionKeyLengthC2S);
    const keyS2C = await this.expandKey(sharedSecret, exchangeHash, "D", sessionID, encryptionKeyLengthS2C);
    const intKeyC2S = await this.expandKey(sharedSecret, exchangeHash, "E", sessionID, integrityKeyLengthC2S);
    const intKeyS2C = await this.expandKey(sharedSecret, exchangeHash, "F", sessionID, integrityKeyLengthS2C);
    return {
      ivClientToServer: ivC2S,
      ivServerToClient: ivS2C,
      encKeyClientToServer: keyC2S,
      encKeyServerToClient: keyS2C,
      integrityKeyC2S: intKeyC2S,
      integrityKeyS2C: intKeyS2C,
      sessionID
    };
  }
  static async expandKey(K, H, X, sessionId, needed) {
    const hashLen = 32;
    const rounds = Math.ceil(needed / hashLen);
    const result = new Uint8Array(needed);
    let offset = 0;
    const XBytes = new TextEncoder().encode(X);
    let currentHash = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        toBufferSource(concat(K, H, XBytes, sessionId))
      )
    );
    result.set(currentHash.slice(0, Math.min(hashLen, needed)), 0);
    offset += hashLen;
    for (let i = 1; i < rounds; i++) {
      const prevKeys = result.slice(0, offset);
      currentHash = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          toBufferSource(concat(K, H, prevKeys))
        )
      );
      const remaining = needed - offset;
      result.set(currentHash.slice(0, Math.min(hashLen, remaining)), offset);
      offset += hashLen;
    }
    return result;
  }
};

// edgessh/src/ssh/crypto.ts
function buildMacData(seqNum, packet) {
  const data = new Uint8Array(4 + packet.length);
  writeUint32(data, 0, seqNum);
  data.set(packet, 4);
  return data;
}
var SSHAESGCMCipher = class {
  key = null;
  iv;
  rawKey;
  constructor(rawKey, iv) {
    if (iv.length !== 12) throw new Error(`AES-GCM requires a 12-byte IV, got ${iv.length}`);
    this.iv = new Uint8Array(iv);
    this.rawKey = rawKey;
  }
  async init() {
    this.key = await crypto.subtle.importKey(
      "raw",
      toBufferSource(this.rawKey),
      { name: "AES-GCM", length: this.rawKey.length * 8 },
      false,
      ["encrypt", "decrypt"]
    );
  }
  /**
   * Increment the 64-bit invocation counter stored in IV bytes [4..11]
   * using big-endian carry-over logic, per RFC 5647 section7.1.
   */
  incIV() {
    for (let i = 11; i >= 4; i--) {
      this.iv[i]++;
      if (this.iv[i] !== 0) {
        break;
      }
    }
  }
  getAlgorithm(aad) {
    const algorithm = {
      name: "AES-GCM",
      iv: this.iv,
      tagLength: 128
    };
    if (aad) {
      algorithm.additionalData = aad;
    }
    return algorithm;
  }
  async encrypt(plaintext, _seqNum, aad, _commit = true) {
    if (!this.key) throw new Error("Cipher not initialized");
    const algorithm = this.getAlgorithm(aad);
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(algorithm, this.key, toBufferSource(plaintext))
    );
    this.incIV();
    return encrypted;
  }
  async decrypt(ciphertext, _seqNum, aad, _commit = true) {
    if (!this.key) throw new Error("Cipher not initialized");
    const algorithm = this.getAlgorithm(aad);
    try {
      const decrypted = new Uint8Array(
        await crypto.subtle.decrypt(algorithm, this.key, toBufferSource(ciphertext))
      );
      this.incIV();
      return decrypted;
    } catch {
      return null;
    }
  }
};
var SSHAESCTRCipher = class {
  key = null;
  counter;
  rawKey;
  constructor(rawKey, iv) {
    if (iv.length !== 16) {
      throw new Error(`AES-CTR requires a 16-byte IV, got ${iv.length}`);
    }
    this.counter = new Uint8Array(iv);
    this.rawKey = rawKey;
  }
  async init() {
    this.key = await crypto.subtle.importKey(
      "raw",
      toBufferSource(this.rawKey),
      { name: "AES-CTR", length: this.rawKey.length * 8 },
      false,
      ["encrypt", "decrypt"]
    );
  }
  incCounter(blocks) {
    let carry = blocks;
    for (let i = 15; i >= 0 && carry > 0; i--) {
      const add = carry % 256;
      const sum = this.counter[i] + add;
      this.counter[i] = sum & 255;
      carry = Math.floor(carry / 256) + (sum >>> 8);
    }
  }
  async encrypt(plaintext, _seqNum, _aad, commit = true) {
    if (!this.key) throw new Error("Cipher not initialized");
    const counter = new Uint8Array(this.counter);
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-CTR", counter, length: 128 },
        this.key,
        toBufferSource(plaintext)
      )
    );
    if (commit) {
      this.incCounter(Math.ceil(plaintext.length / 16));
    }
    return encrypted;
  }
  async decrypt(ciphertext, _seqNum, _aad, commit = true) {
    if (!this.key) throw new Error("Cipher not initialized");
    const counter = new Uint8Array(this.counter);
    try {
      const decrypted = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-CTR", counter, length: 128 },
          this.key,
          toBufferSource(ciphertext)
        )
      );
      if (commit) {
        this.incCounter(Math.ceil(ciphertext.length / 16));
      }
      return decrypted;
    } catch {
      return null;
    }
  }
};
var SSHHMAC = class {
  key = null;
  rawKey;
  hash;
  length;
  constructor(algorithm, rawKey) {
    this.rawKey = rawKey;
    if (algorithm === "hmac-sha2-256") {
      this.hash = "SHA-256";
      this.length = 32;
    } else if (algorithm === "hmac-sha2-512") {
      this.hash = "SHA-512";
      this.length = 64;
    } else {
      throw new Error(`Unsupported MAC algorithm: ${algorithm}`);
    }
  }
  async init() {
    this.key = await crypto.subtle.importKey(
      "raw",
      toBufferSource(this.rawKey),
      { name: "HMAC", hash: this.hash },
      false,
      ["sign", "verify"]
    );
  }
  async sign(packet, seqNum) {
    if (!this.key) throw new Error("MAC not initialized");
    return new Uint8Array(await crypto.subtle.sign("HMAC", this.key, toBufferSource(buildMacData(seqNum, packet))));
  }
  async verify(packet, seqNum, expected) {
    if (!this.key) throw new Error("MAC not initialized");
    return crypto.subtle.verify("HMAC", this.key, toBufferSource(expected), toBufferSource(buildMacData(seqNum, packet)));
  }
};

// edgessh/src/ssh/bcrypt-pbkdf.ts
async function sha512(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-512", data));
}
var BLF_J = 0;
var Blowfish = function() {
  this.S = [
    new Uint32Array([
      3509652390,
      2564797868,
      805139163,
      3491422135,
      3101798381,
      1780907670,
      3128725573,
      4046225305,
      614570311,
      3012652279,
      134345442,
      2240740374,
      1667834072,
      1901547113,
      2757295779,
      4103290238,
      227898511,
      1921955416,
      1904987480,
      2182433518,
      2069144605,
      3260701109,
      2620446009,
      720527379,
      3318853667,
      677414384,
      3393288472,
      3101374703,
      2390351024,
      1614419982,
      1822297739,
      2954791486,
      3608508353,
      3174124327,
      2024746970,
      1432378464,
      3864339955,
      2857741204,
      1464375394,
      1676153920,
      1439316330,
      715854006,
      3033291828,
      289532110,
      2706671279,
      2087905683,
      3018724369,
      1668267050,
      732546397,
      1947742710,
      3462151702,
      2609353502,
      2950085171,
      1814351708,
      2050118529,
      680887927,
      999245976,
      1800124847,
      3300911131,
      1713906067,
      1641548236,
      4213287313,
      1216130144,
      1575780402,
      4018429277,
      3917837745,
      3693486850,
      3949271944,
      596196993,
      3549867205,
      258830323,
      2213823033,
      772490370,
      2760122372,
      1774776394,
      2652871518,
      566650946,
      4142492826,
      1728879713,
      2882767088,
      1783734482,
      3629395816,
      2517608232,
      2874225571,
      1861159788,
      326777828,
      3124490320,
      2130389656,
      2716951837,
      967770486,
      1724537150,
      2185432712,
      2364442137,
      1164943284,
      2105845187,
      998989502,
      3765401048,
      2244026483,
      1075463327,
      1455516326,
      1322494562,
      910128902,
      469688178,
      1117454909,
      936433444,
      3490320968,
      3675253459,
      1240580251,
      122909385,
      2157517691,
      634681816,
      4142456567,
      3825094682,
      3061402683,
      2540495037,
      79693498,
      3249098678,
      1084186820,
      1583128258,
      426386531,
      1761308591,
      1047286709,
      322548459,
      995290223,
      1845252383,
      2603652396,
      3431023940,
      2942221577,
      3202600964,
      3727903485,
      1712269319,
      422464435,
      3234572375,
      1170764815,
      3523960633,
      3117677531,
      1434042557,
      442511882,
      3600875718,
      1076654713,
      1738483198,
      4213154764,
      2393238008,
      3677496056,
      1014306527,
      4251020053,
      793779912,
      2902807211,
      842905082,
      4246964064,
      1395751752,
      1040244610,
      2656851899,
      3396308128,
      445077038,
      3742853595,
      3577915638,
      679411651,
      2892444358,
      2354009459,
      1767581616,
      3150600392,
      3791627101,
      3102740896,
      284835224,
      4246832056,
      1258075500,
      768725851,
      2589189241,
      3069724005,
      3532540348,
      1274779536,
      3789419226,
      2764799539,
      1660621633,
      3471099624,
      4011903706,
      913787905,
      3497959166,
      737222580,
      2514213453,
      2928710040,
      3937242737,
      1804850592,
      3499020752,
      2949064160,
      2386320175,
      2390070455,
      2415321851,
      4061277028,
      2290661394,
      2416832540,
      1336762016,
      1754252060,
      3520065937,
      3014181293,
      791618072,
      3188594551,
      3933548030,
      2332172193,
      3852520463,
      3043980520,
      413987798,
      3465142937,
      3030929376,
      4245938359,
      2093235073,
      3534596313,
      375366246,
      2157278981,
      2479649556,
      555357303,
      3870105701,
      2008414854,
      3344188149,
      4221384143,
      3956125452,
      2067696032,
      3594591187,
      2921233993,
      2428461,
      544322398,
      577241275,
      1471733935,
      610547355,
      4027169054,
      1432588573,
      1507829418,
      2025931657,
      3646575487,
      545086370,
      48609733,
      2200306550,
      1653985193,
      298326376,
      1316178497,
      3007786442,
      2064951626,
      458293330,
      2589141269,
      3591329599,
      3164325604,
      727753846,
      2179363840,
      146436021,
      1461446943,
      4069977195,
      705550613,
      3059967265,
      3887724982,
      4281599278,
      3313849956,
      1404054877,
      2845806497,
      146425753,
      1854211946
    ]),
    new Uint32Array([
      1266315497,
      3048417604,
      3681880366,
      3289982499,
      290971e4,
      1235738493,
      2632868024,
      2414719590,
      3970600049,
      1771706367,
      1449415276,
      3266420449,
      422970021,
      1963543593,
      2690192192,
      3826793022,
      1062508698,
      1531092325,
      1804592342,
      2583117782,
      2714934279,
      4024971509,
      1294809318,
      4028980673,
      1289560198,
      2221992742,
      1669523910,
      35572830,
      157838143,
      1052438473,
      1016535060,
      1802137761,
      1753167236,
      1386275462,
      3080475397,
      2857371447,
      1040679964,
      2145300060,
      2390574316,
      1461121720,
      2956646967,
      4031777805,
      4028374788,
      33600511,
      2920084762,
      1018524850,
      629373528,
      3691585981,
      3515945977,
      2091462646,
      2486323059,
      586499841,
      988145025,
      935516892,
      3367335476,
      2599673255,
      2839830854,
      265290510,
      3972581182,
      2759138881,
      3795373465,
      1005194799,
      847297441,
      406762289,
      1314163512,
      1332590856,
      1866599683,
      4127851711,
      750260880,
      613907577,
      1450815602,
      3165620655,
      3734664991,
      3650291728,
      3012275730,
      3704569646,
      1427272223,
      778793252,
      1343938022,
      2676280711,
      2052605720,
      1946737175,
      3164576444,
      3914038668,
      3967478842,
      3682934266,
      1661551462,
      3294938066,
      4011595847,
      840292616,
      3712170807,
      616741398,
      312560963,
      711312465,
      1351876610,
      322626781,
      1910503582,
      271666773,
      2175563734,
      1594956187,
      70604529,
      3617834859,
      1007753275,
      1495573769,
      4069517037,
      2549218298,
      2663038764,
      504708206,
      2263041392,
      3941167025,
      2249088522,
      1514023603,
      1998579484,
      1312622330,
      694541497,
      2582060303,
      2151582166,
      1382467621,
      776784248,
      2618340202,
      3323268794,
      2497899128,
      2784771155,
      503983604,
      4076293799,
      907881277,
      423175695,
      432175456,
      1378068232,
      4145222326,
      3954048622,
      3938656102,
      3820766613,
      2793130115,
      2977904593,
      26017576,
      3274890735,
      3194772133,
      1700274565,
      1756076034,
      4006520079,
      3677328699,
      720338349,
      1533947780,
      354530856,
      688349552,
      3973924725,
      1637815568,
      332179504,
      3949051286,
      53804574,
      2852348879,
      3044236432,
      1282449977,
      3583942155,
      3416972820,
      4006381244,
      1617046695,
      2628476075,
      3002303598,
      1686838959,
      431878346,
      2686675385,
      1700445008,
      1080580658,
      1009431731,
      832498133,
      3223435511,
      2605976345,
      2271191193,
      2516031870,
      1648197032,
      4164389018,
      2548247927,
      300782431,
      375919233,
      238389289,
      3353747414,
      2531188641,
      2019080857,
      1475708069,
      455242339,
      2609103871,
      448939670,
      3451063019,
      1395535956,
      2413381860,
      1841049896,
      1491858159,
      885456874,
      4264095073,
      4001119347,
      1565136089,
      3898914787,
      1108368660,
      540939232,
      1173283510,
      2745871338,
      3681308437,
      4207628240,
      3343053890,
      4016749493,
      1699691293,
      1103962373,
      3625875870,
      2256883143,
      3830138730,
      1031889488,
      3479347698,
      1535977030,
      4236805024,
      3251091107,
      2132092099,
      1774941330,
      1199868427,
      1452454533,
      157007616,
      2904115357,
      342012276,
      595725824,
      1480756522,
      206960106,
      497939518,
      591360097,
      863170706,
      2375253569,
      3596610801,
      1814182875,
      2094937945,
      3421402208,
      1082520231,
      3463918190,
      2785509508,
      435703966,
      3908032597,
      1641649973,
      2842273706,
      3305899714,
      1510255612,
      2148256476,
      2655287854,
      3276092548,
      4258621189,
      236887753,
      3681803219,
      274041037,
      1734335097,
      3815195456,
      3317970021,
      1899903192,
      1026095262,
      4050517792,
      356393447,
      2410691914,
      3873677099,
      3682840055
    ]),
    new Uint32Array([
      3913112168,
      2491498743,
      4132185628,
      2489919796,
      1091903735,
      1979897079,
      3170134830,
      3567386728,
      3557303409,
      857797738,
      1136121015,
      1342202287,
      507115054,
      2535736646,
      337727348,
      3213592640,
      1301675037,
      2528481711,
      1895095763,
      1721773893,
      3216771564,
      62756741,
      2142006736,
      835421444,
      2531993523,
      1442658625,
      3659876326,
      2882144922,
      676362277,
      1392781812,
      170690266,
      3921047035,
      1759253602,
      3611846912,
      1745797284,
      664899054,
      1329594018,
      3901205900,
      3045908486,
      2062866102,
      2865634940,
      3543621612,
      3464012697,
      1080764994,
      553557557,
      3656615353,
      3996768171,
      991055499,
      499776247,
      1265440854,
      648242737,
      3940784050,
      980351604,
      3713745714,
      1749149687,
      3396870395,
      4211799374,
      3640570775,
      1161844396,
      3125318951,
      1431517754,
      545492359,
      4268468663,
      3499529547,
      1437099964,
      2702547544,
      3433638243,
      2581715763,
      2787789398,
      1060185593,
      1593081372,
      2418618748,
      4260947970,
      69676912,
      2159744348,
      86519011,
      2512459080,
      3838209314,
      1220612927,
      3339683548,
      133810670,
      1090789135,
      1078426020,
      1569222167,
      845107691,
      3583754449,
      4072456591,
      1091646820,
      628848692,
      1613405280,
      3757631651,
      526609435,
      236106946,
      48312990,
      2942717905,
      3402727701,
      1797494240,
      859738849,
      992217954,
      4005476642,
      2243076622,
      3870952857,
      3732016268,
      765654824,
      3490871365,
      2511836413,
      1685915746,
      3888969200,
      1414112111,
      2273134842,
      3281911079,
      4080962846,
      172450625,
      2569994100,
      980381355,
      4109958455,
      2819808352,
      2716589560,
      2568741196,
      3681446669,
      3329971472,
      1835478071,
      660984891,
      3704678404,
      4045999559,
      3422617507,
      3040415634,
      1762651403,
      1719377915,
      3470491036,
      2693910283,
      3642056355,
      3138596744,
      1364962596,
      2073328063,
      1983633131,
      926494387,
      3423689081,
      2150032023,
      4096667949,
      1749200295,
      3328846651,
      309677260,
      2016342300,
      1779581495,
      3079819751,
      111262694,
      1274766160,
      443224088,
      298511866,
      1025883608,
      3806446537,
      1145181785,
      168956806,
      3641502830,
      3584813610,
      1689216846,
      3666258015,
      3200248200,
      1692713982,
      2646376535,
      4042768518,
      1618508792,
      1610833997,
      3523052358,
      4130873264,
      2001055236,
      3610705100,
      2202168115,
      4028541809,
      2961195399,
      1006657119,
      2006996926,
      3186142756,
      1430667929,
      3210227297,
      1314452623,
      4074634658,
      4101304120,
      2273951170,
      1399257539,
      3367210612,
      3027628629,
      1190975929,
      2062231137,
      2333990788,
      2221543033,
      2438960610,
      1181637006,
      548689776,
      2362791313,
      3372408396,
      3104550113,
      3145860560,
      296247880,
      1970579870,
      3078560182,
      3769228297,
      1714227617,
      3291629107,
      3898220290,
      166772364,
      1251581989,
      493813264,
      448347421,
      195405023,
      2709975567,
      677966185,
      3703036547,
      1463355134,
      2715995803,
      1338867538,
      1343315457,
      2802222074,
      2684532164,
      233230375,
      2599980071,
      2000651841,
      3277868038,
      1638401717,
      4028070440,
      3237316320,
      6314154,
      819756386,
      300326615,
      590932579,
      1405279636,
      3267499572,
      3150704214,
      2428286686,
      3959192993,
      3461946742,
      1862657033,
      1266418056,
      963775037,
      2089974820,
      2263052895,
      1917689273,
      448879540,
      3550394620,
      3981727096,
      150775221,
      3627908307,
      1303187396,
      508620638,
      2975983352,
      2726630617,
      1817252668,
      1876281319,
      1457606340,
      908771278,
      3720792119,
      3617206836,
      2455994898,
      1729034894,
      1080033504
    ]),
    new Uint32Array([
      976866871,
      3556439503,
      2881648439,
      1522871579,
      1555064734,
      1336096578,
      3548522304,
      2579274686,
      3574697629,
      3205460757,
      3593280638,
      3338716283,
      3079412587,
      564236357,
      2993598910,
      1781952180,
      1464380207,
      3163844217,
      3332601554,
      1699332808,
      1393555694,
      1183702653,
      3581086237,
      1288719814,
      691649499,
      2847557200,
      2895455976,
      3193889540,
      2717570544,
      1781354906,
      1676643554,
      2592534050,
      3230253752,
      1126444790,
      2770207658,
      2633158820,
      2210423226,
      2615765581,
      2414155088,
      3127139286,
      673620729,
      2805611233,
      1269405062,
      4015350505,
      3341807571,
      4149409754,
      1057255273,
      2012875353,
      2162469141,
      2276492801,
      2601117357,
      993977747,
      3918593370,
      2654263191,
      753973209,
      36408145,
      2530585658,
      25011837,
      3520020182,
      2088578344,
      530523599,
      2918365339,
      1524020338,
      1518925132,
      3760827505,
      3759777254,
      1202760957,
      3985898139,
      3906192525,
      674977740,
      4174734889,
      2031300136,
      2019492241,
      3983892565,
      4153806404,
      3822280332,
      352677332,
      2297720250,
      60907813,
      90501309,
      3286998549,
      1016092578,
      2535922412,
      2839152426,
      457141659,
      509813237,
      4120667899,
      652014361,
      1966332200,
      2975202805,
      55981186,
      2327461051,
      676427537,
      3255491064,
      2882294119,
      3433927263,
      1307055953,
      942726286,
      933058658,
      2468411793,
      3933900994,
      4215176142,
      1361170020,
      2001714738,
      2830558078,
      3274259782,
      1222529897,
      1679025792,
      2729314320,
      3714953764,
      1770335741,
      151462246,
      3013232138,
      1682292957,
      1483529935,
      471910574,
      1539241949,
      458788160,
      3436315007,
      1807016891,
      3718408830,
      978976581,
      1043663428,
      3165965781,
      1927990952,
      4200891579,
      2372276910,
      3208408903,
      3533431907,
      1412390302,
      2931980059,
      4132332400,
      1947078029,
      3881505623,
      4168226417,
      2941484381,
      1077988104,
      1320477388,
      886195818,
      18198404,
      3786409e3,
      2509781533,
      112762804,
      3463356488,
      1866414978,
      891333506,
      18488651,
      661792760,
      1628790961,
      3885187036,
      3141171499,
      876946877,
      2693282273,
      1372485963,
      791857591,
      2686433993,
      3759982718,
      3167212022,
      3472953795,
      2716379847,
      445679433,
      3561995674,
      3504004811,
      3574258232,
      54117162,
      3331405415,
      2381918588,
      3769707343,
      4154350007,
      1140177722,
      4074052095,
      668550556,
      3214352940,
      367459370,
      261225585,
      2610173221,
      4209349473,
      3468074219,
      3265815641,
      314222801,
      3066103646,
      3808782860,
      282218597,
      3406013506,
      3773591054,
      379116347,
      1285071038,
      846784868,
      2669647154,
      3771962079,
      3550491691,
      2305946142,
      453669953,
      1268987020,
      3317592352,
      3279303384,
      3744833421,
      2610507566,
      3859509063,
      266596637,
      3847019092,
      517658769,
      3462560207,
      3443424879,
      370717030,
      4247526661,
      2224018117,
      4143653529,
      4112773975,
      2788324899,
      2477274417,
      1456262402,
      2901442914,
      1517677493,
      1846949527,
      2295493580,
      3734397586,
      2176403920,
      1280348187,
      1908823572,
      3871786941,
      846861322,
      1172426758,
      3287448474,
      3383383037,
      1655181056,
      3139813346,
      901632758,
      1897031941,
      2986607138,
      3066810236,
      3447102507,
      1393639104,
      373351379,
      950779232,
      625454576,
      3124240540,
      4148612726,
      2007998917,
      544563296,
      2244738638,
      2330496472,
      2058025392,
      1291430526,
      424198748,
      50039436,
      29584100,
      3605783033,
      2429876329,
      2791104160,
      1057563949,
      3255363231,
      3075367218,
      3463963227,
      1469046755,
      985887462
    ])
  ];
  this.P = new Uint32Array([
    608135816,
    2242054355,
    320440878,
    57701188,
    2752067618,
    698298832,
    137296536,
    3964562569,
    1160258022,
    953160567,
    3193202383,
    887688300,
    3232508343,
    3380367581,
    1065670069,
    3041331479,
    2450970073,
    2306472731
  ]);
};
function F(S2, x8, i) {
  return (S2[0][x8[i + 3]] + S2[1][x8[i + 2]] ^ S2[2][x8[i + 1]]) + S2[3][x8[i]];
}
Blowfish.prototype.encipher = function(x, x8) {
  if (x8 === void 0) {
    x8 = new Uint8Array(x.buffer);
    if (x.byteOffset !== 0)
      x8 = x8.subarray(x.byteOffset);
  }
  x[0] ^= this.P[0];
  for (var i = 1; i < 16; i += 2) {
    x[1] ^= F(this.S, x8, 0) ^ this.P[i];
    x[0] ^= F(this.S, x8, 4) ^ this.P[i + 1];
  }
  var t = x[0];
  x[0] = x[1] ^ this.P[17];
  x[1] = t;
};
Blowfish.prototype.decipher = function(x) {
  var x8 = new Uint8Array(x.buffer);
  if (x.byteOffset !== 0)
    x8 = x8.subarray(x.byteOffset);
  x[0] ^= this.P[17];
  for (var i = 16; i > 0; i -= 2) {
    x[1] ^= F(this.S, x8, 0) ^ this.P[i];
    x[0] ^= F(this.S, x8, 4) ^ this.P[i - 1];
  }
  var t = x[0];
  x[0] = x[1] ^ this.P[0];
  x[1] = t;
};
function stream2word(data, databytes) {
  var i, temp = 0;
  for (i = 0; i < 4; i++, BLF_J++) {
    if (BLF_J >= databytes) BLF_J = 0;
    temp = temp << 8 | data[BLF_J];
  }
  return temp;
}
Blowfish.prototype.expand0state = function(key, keybytes) {
  var d = new Uint32Array(2), i, k;
  var d8 = new Uint8Array(d.buffer);
  for (i = 0, BLF_J = 0; i < 18; i++) {
    this.P[i] ^= stream2word(key, keybytes);
  }
  BLF_J = 0;
  for (i = 0; i < 18; i += 2) {
    this.encipher(d, d8);
    this.P[i] = d[0];
    this.P[i + 1] = d[1];
  }
  for (i = 0; i < 4; i++) {
    for (k = 0; k < 256; k += 2) {
      this.encipher(d, d8);
      this.S[i][k] = d[0];
      this.S[i][k + 1] = d[1];
    }
  }
};
Blowfish.prototype.expandstate = function(data, databytes, key, keybytes) {
  var d = new Uint32Array(2), i, k;
  for (i = 0, BLF_J = 0; i < 18; i++) {
    this.P[i] ^= stream2word(key, keybytes);
  }
  for (i = 0, BLF_J = 0; i < 18; i += 2) {
    d[0] ^= stream2word(data, databytes);
    d[1] ^= stream2word(data, databytes);
    this.encipher(d);
    this.P[i] = d[0];
    this.P[i + 1] = d[1];
  }
  for (i = 0; i < 4; i++) {
    for (k = 0; k < 256; k += 2) {
      d[0] ^= stream2word(data, databytes);
      d[1] ^= stream2word(data, databytes);
      this.encipher(d);
      this.S[i][k] = d[0];
      this.S[i][k + 1] = d[1];
    }
  }
  BLF_J = 0;
};
Blowfish.prototype.enc = function(data, blocks) {
  for (var i = 0; i < blocks; i++) {
    this.encipher(data.subarray(i * 2));
  }
};
Blowfish.prototype.dec = function(data, blocks) {
  for (var i = 0; i < blocks; i++) {
    this.decipher(data.subarray(i * 2));
  }
};
var BCRYPT_BLOCKS = 8;
var BCRYPT_HASHSIZE = 32;
function bcrypt_hash(sha2pass, sha2salt, out) {
  var state = new Blowfish(), cdata = new Uint32Array(BCRYPT_BLOCKS), i, ciphertext = new Uint8Array([
    79,
    120,
    121,
    99,
    104,
    114,
    111,
    109,
    97,
    116,
    105,
    99,
    66,
    108,
    111,
    119,
    102,
    105,
    115,
    104,
    83,
    119,
    97,
    116,
    68,
    121,
    110,
    97,
    109,
    105,
    116,
    101
  ]);
  state.expandstate(sha2salt, 64, sha2pass, 64);
  for (i = 0; i < 64; i++) {
    state.expand0state(sha2salt, 64);
    state.expand0state(sha2pass, 64);
  }
  for (i = 0; i < BCRYPT_BLOCKS; i++)
    cdata[i] = stream2word(ciphertext, ciphertext.byteLength);
  for (i = 0; i < 64; i++)
    state.enc(cdata, cdata.byteLength / 8);
  for (i = 0; i < BCRYPT_BLOCKS; i++) {
    out[4 * i + 3] = cdata[i] >>> 24;
    out[4 * i + 2] = cdata[i] >>> 16;
    out[4 * i + 1] = cdata[i] >>> 8;
    out[4 * i + 0] = cdata[i];
  }
}
async function bcrypt_pbkdf(pass, passlen, salt, saltlen, key, keylen, rounds) {
  var sha2pass = new Uint8Array(64), sha2salt = new Uint8Array(64), out = new Uint8Array(BCRYPT_HASHSIZE), tmpout = new Uint8Array(BCRYPT_HASHSIZE), countsalt = new Uint8Array(saltlen + 4), i, j, amt, stride, dest, count, origkeylen = keylen;
  if (rounds < 1)
    return -1;
  if (passlen === 0 || saltlen === 0 || keylen === 0 || keylen > out.byteLength * out.byteLength || saltlen > 1 << 20)
    return -1;
  stride = Math.floor((keylen + out.byteLength - 1) / out.byteLength);
  amt = Math.floor((keylen + stride - 1) / stride);
  for (i = 0; i < saltlen; i++)
    countsalt[i] = salt[i];
  sha2pass.set(await sha512(pass.subarray(0, passlen)));
  for (count = 1; keylen > 0; count++) {
    countsalt[saltlen + 0] = count >>> 24;
    countsalt[saltlen + 1] = count >>> 16;
    countsalt[saltlen + 2] = count >>> 8;
    countsalt[saltlen + 3] = count;
    sha2salt.set(await sha512(countsalt));
    bcrypt_hash(sha2pass, sha2salt, tmpout);
    for (i = out.byteLength; i--; )
      out[i] = tmpout[i];
    for (i = 1; i < rounds; i++) {
      sha2salt.set(await sha512(tmpout));
      bcrypt_hash(sha2pass, sha2salt, tmpout);
      for (j = 0; j < out.byteLength; j++)
        out[j] ^= tmpout[j];
    }
    amt = Math.min(amt, keylen);
    for (i = 0; i < amt; i++) {
      dest = i * stride + (count - 1);
      if (dest >= origkeylen)
        break;
      key[dest] = out[i];
    }
    keylen -= i;
  }
  return 0;
}
async function bcryptPbkdf(passphrase, salt, keyLength, rounds) {
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("Invalid bcrypt rounds");
  if (!Number.isInteger(keyLength) || keyLength <= 0) throw new Error("Invalid derived key length");
  if (salt.byteLength === 0) throw new Error("Invalid bcrypt salt");
  const pass = new TextEncoder().encode(passphrase);
  const key = new Uint8Array(keyLength);
  const status = await bcrypt_pbkdf(pass, pass.byteLength, salt, salt.byteLength, key, keyLength, rounds);
  if (status !== 0) throw new Error("bcrypt_pbkdf: invalid parameters");
  return key;
}

// edgessh/src/ssh/aes.ts
function checkInt(value) {
  return parseInt(value) === value;
}
function checkInts(arrayish) {
  if (!checkInt(arrayish.length)) {
    return false;
  }
  for (var i = 0; i < arrayish.length; i++) {
    if (!checkInt(arrayish[i]) || arrayish[i] < 0 || arrayish[i] > 255) {
      return false;
    }
  }
  return true;
}
function coerceArray(arg, copy) {
  if (arg.buffer && arg.name === "Uint8Array") {
    if (copy) {
      if (arg.slice) {
        arg = arg.slice();
      } else {
        arg = Array.prototype.slice.call(arg);
      }
    }
    return arg;
  }
  if (Array.isArray(arg)) {
    if (!checkInts(arg)) {
      throw new Error("Array contains invalid value: " + arg);
    }
    return new Uint8Array(arg);
  }
  if (checkInt(arg.length) && checkInts(arg)) {
    return new Uint8Array(arg);
  }
  throw new Error("unsupported array-like object");
}
function createArray(length) {
  return new Uint8Array(length);
}
function copyArray(sourceArray, targetArray, targetStart, sourceStart, sourceEnd) {
  if (sourceStart != null || sourceEnd != null) {
    if (sourceArray.slice) {
      sourceArray = sourceArray.slice(sourceStart, sourceEnd);
    } else {
      sourceArray = Array.prototype.slice.call(sourceArray, sourceStart, sourceEnd);
    }
  }
  targetArray.set(sourceArray, targetStart);
}
var convertUtf8 = /* @__PURE__ */ (function() {
  function toBytes(text) {
    var result = [], i = 0;
    text = encodeURI(text);
    while (i < text.length) {
      var c = text.charCodeAt(i++);
      if (c === 37) {
        result.push(parseInt(text.substr(i, 2), 16));
        i += 2;
      } else {
        result.push(c);
      }
    }
    return coerceArray(result);
  }
  function fromBytes(bytes) {
    var result = [], i = 0;
    while (i < bytes.length) {
      var c = bytes[i];
      if (c < 128) {
        result.push(String.fromCharCode(c));
        i++;
      } else if (c > 191 && c < 224) {
        result.push(String.fromCharCode((c & 31) << 6 | bytes[i + 1] & 63));
        i += 2;
      } else {
        result.push(String.fromCharCode((c & 15) << 12 | (bytes[i + 1] & 63) << 6 | bytes[i + 2] & 63));
        i += 3;
      }
    }
    return result.join("");
  }
  return {
    toBytes,
    fromBytes
  };
})();
var convertHex = /* @__PURE__ */ (function() {
  function toBytes(text) {
    var result = [];
    for (var i = 0; i < text.length; i += 2) {
      result.push(parseInt(text.substr(i, 2), 16));
    }
    return result;
  }
  var Hex = "0123456789abcdef";
  function fromBytes(bytes) {
    var result = [];
    for (var i = 0; i < bytes.length; i++) {
      var v = bytes[i];
      result.push(Hex[(v & 240) >> 4] + Hex[v & 15]);
    }
    return result.join("");
  }
  return {
    toBytes,
    fromBytes
  };
})();
var numberOfRounds = { 16: 10, 24: 12, 32: 14 };
var rcon = [1, 2, 4, 8, 16, 32, 64, 128, 27, 54, 108, 216, 171, 77, 154, 47, 94, 188, 99, 198, 151, 53, 106, 212, 179, 125, 250, 239, 197, 145];
var S = [99, 124, 119, 123, 242, 107, 111, 197, 48, 1, 103, 43, 254, 215, 171, 118, 202, 130, 201, 125, 250, 89, 71, 240, 173, 212, 162, 175, 156, 164, 114, 192, 183, 253, 147, 38, 54, 63, 247, 204, 52, 165, 229, 241, 113, 216, 49, 21, 4, 199, 35, 195, 24, 150, 5, 154, 7, 18, 128, 226, 235, 39, 178, 117, 9, 131, 44, 26, 27, 110, 90, 160, 82, 59, 214, 179, 41, 227, 47, 132, 83, 209, 0, 237, 32, 252, 177, 91, 106, 203, 190, 57, 74, 76, 88, 207, 208, 239, 170, 251, 67, 77, 51, 133, 69, 249, 2, 127, 80, 60, 159, 168, 81, 163, 64, 143, 146, 157, 56, 245, 188, 182, 218, 33, 16, 255, 243, 210, 205, 12, 19, 236, 95, 151, 68, 23, 196, 167, 126, 61, 100, 93, 25, 115, 96, 129, 79, 220, 34, 42, 144, 136, 70, 238, 184, 20, 222, 94, 11, 219, 224, 50, 58, 10, 73, 6, 36, 92, 194, 211, 172, 98, 145, 149, 228, 121, 231, 200, 55, 109, 141, 213, 78, 169, 108, 86, 244, 234, 101, 122, 174, 8, 186, 120, 37, 46, 28, 166, 180, 198, 232, 221, 116, 31, 75, 189, 139, 138, 112, 62, 181, 102, 72, 3, 246, 14, 97, 53, 87, 185, 134, 193, 29, 158, 225, 248, 152, 17, 105, 217, 142, 148, 155, 30, 135, 233, 206, 85, 40, 223, 140, 161, 137, 13, 191, 230, 66, 104, 65, 153, 45, 15, 176, 84, 187, 22];
var Si = [82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37, 114, 248, 246, 100, 134, 104, 152, 22, 212, 164, 92, 204, 93, 101, 182, 146, 108, 112, 72, 80, 253, 237, 185, 218, 94, 21, 70, 87, 167, 141, 157, 132, 144, 216, 171, 0, 140, 188, 211, 10, 247, 228, 88, 5, 184, 179, 69, 6, 208, 44, 30, 143, 202, 63, 15, 2, 193, 175, 189, 3, 1, 19, 138, 107, 58, 145, 17, 65, 79, 103, 220, 234, 151, 242, 207, 206, 240, 180, 230, 115, 150, 172, 116, 34, 231, 173, 53, 133, 226, 249, 55, 232, 28, 117, 223, 110, 71, 241, 26, 113, 29, 41, 197, 137, 111, 183, 98, 14, 170, 24, 190, 27, 252, 86, 62, 75, 198, 210, 121, 32, 154, 219, 192, 254, 120, 205, 90, 244, 31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125];
var T1 = [3328402341, 4168907908, 4000806809, 4135287693, 4294111757, 3597364157, 3731845041, 2445657428, 1613770832, 33620227, 3462883241, 1445669757, 3892248089, 3050821474, 1303096294, 3967186586, 2412431941, 528646813, 2311702848, 4202528135, 4026202645, 2992200171, 2387036105, 4226871307, 1101901292, 3017069671, 1604494077, 1169141738, 597466303, 1403299063, 3832705686, 2613100635, 1974974402, 3791519004, 1033081774, 1277568618, 1815492186, 2118074177, 4126668546, 2211236943, 1748251740, 1369810420, 3521504564, 4193382664, 3799085459, 2883115123, 1647391059, 706024767, 134480908, 2512897874, 1176707941, 2646852446, 806885416, 932615841, 168101135, 798661301, 235341577, 605164086, 461406363, 3756188221, 3454790438, 1311188841, 2142417613, 3933566367, 302582043, 495158174, 1479289972, 874125870, 907746093, 3698224818, 3025820398, 1537253627, 2756858614, 1983593293, 3084310113, 2108928974, 1378429307, 3722699582, 1580150641, 327451799, 2790478837, 3117535592, 0, 3253595436, 1075847264, 3825007647, 2041688520, 3059440621, 3563743934, 2378943302, 1740553945, 1916352843, 2487896798, 2555137236, 2958579944, 2244988746, 3151024235, 3320835882, 1336584933, 3992714006, 2252555205, 2588757463, 1714631509, 293963156, 2319795663, 3925473552, 67240454, 4269768577, 2689618160, 2017213508, 631218106, 1269344483, 2723238387, 1571005438, 2151694528, 93294474, 1066570413, 563977660, 1882732616, 4059428100, 1673313503, 2008463041, 2950355573, 1109467491, 537923632, 3858759450, 4260623118, 3218264685, 2177748300, 403442708, 638784309, 3287084079, 3193921505, 899127202, 2286175436, 773265209, 2479146071, 1437050866, 4236148354, 2050833735, 3362022572, 3126681063, 840505643, 3866325909, 3227541664, 427917720, 2655997905, 2749160575, 1143087718, 1412049534, 999329963, 193497219, 2353415882, 3354324521, 1807268051, 672404540, 2816401017, 3160301282, 369822493, 2916866934, 3688947771, 1681011286, 1949973070, 336202270, 2454276571, 201721354, 1210328172, 3093060836, 2680341085, 3184776046, 1135389935, 3294782118, 965841320, 831886756, 3554993207, 4068047243, 3588745010, 2345191491, 1849112409, 3664604599, 26054028, 2983581028, 2622377682, 1235855840, 3630984372, 2891339514, 4092916743, 3488279077, 3395642799, 4101667470, 1202630377, 268961816, 1874508501, 4034427016, 1243948399, 1546530418, 941366308, 1470539505, 1941222599, 2546386513, 3421038627, 2715671932, 3899946140, 1042226977, 2521517021, 1639824860, 227249030, 260737669, 3765465232, 2084453954, 1907733956, 3429263018, 2420656344, 100860677, 4160157185, 470683154, 3261161891, 1781871967, 2924959737, 1773779408, 394692241, 2579611992, 974986535, 664706745, 3655459128, 3958962195, 731420851, 571543859, 3530123707, 2849626480, 126783113, 865375399, 765172662, 1008606754, 361203602, 3387549984, 2278477385, 2857719295, 1344809080, 2782912378, 59542671, 1503764984, 160008576, 437062935, 1707065306, 3622233649, 2218934982, 3496503480, 2185314755, 697932208, 1512910199, 504303377, 2075177163, 2824099068, 1841019862, 739644986];
var T2 = [2781242211, 2230877308, 2582542199, 2381740923, 234877682, 3184946027, 2984144751, 1418839493, 1348481072, 50462977, 2848876391, 2102799147, 434634494, 1656084439, 3863849899, 2599188086, 1167051466, 2636087938, 1082771913, 2281340285, 368048890, 3954334041, 3381544775, 201060592, 3963727277, 1739838676, 4250903202, 3930435503, 3206782108, 4149453988, 2531553906, 1536934080, 3262494647, 484572669, 2923271059, 1783375398, 1517041206, 1098792767, 49674231, 1334037708, 1550332980, 4098991525, 886171109, 150598129, 2481090929, 1940642008, 1398944049, 1059722517, 201851908, 1385547719, 1699095331, 1587397571, 674240536, 2704774806, 252314885, 3039795866, 151914247, 908333586, 2602270848, 1038082786, 651029483, 1766729511, 3447698098, 2682942837, 454166793, 2652734339, 1951935532, 775166490, 758520603, 3000790638, 4004797018, 4217086112, 4137964114, 1299594043, 1639438038, 3464344499, 2068982057, 1054729187, 1901997871, 2534638724, 4121318227, 1757008337, 0, 750906861, 1614815264, 535035132, 3363418545, 3988151131, 3201591914, 1183697867, 3647454910, 1265776953, 3734260298, 3566750796, 3903871064, 1250283471, 1807470800, 717615087, 3847203498, 384695291, 3313910595, 3617213773, 1432761139, 2484176261, 3481945413, 283769337, 100925954, 2180939647, 4037038160, 1148730428, 3123027871, 3813386408, 4087501137, 4267549603, 3229630528, 2315620239, 2906624658, 3156319645, 1215313976, 82966005, 3747855548, 3245848246, 1974459098, 1665278241, 807407632, 451280895, 251524083, 1841287890, 1283575245, 337120268, 891687699, 801369324, 3787349855, 2721421207, 3431482436, 959321879, 1469301956, 4065699751, 2197585534, 1199193405, 2898814052, 3887750493, 724703513, 2514908019, 2696962144, 2551808385, 3516813135, 2141445340, 1715741218, 2119445034, 2872807568, 2198571144, 3398190662, 700968686, 3547052216, 1009259540, 2041044702, 3803995742, 487983883, 1991105499, 1004265696, 1449407026, 1316239930, 504629770, 3683797321, 168560134, 1816667172, 3837287516, 1570751170, 1857934291, 4014189740, 2797888098, 2822345105, 2754712981, 936633572, 2347923833, 852879335, 1133234376, 1500395319, 3084545389, 2348912013, 1689376213, 3533459022, 3762923945, 3034082412, 4205598294, 133428468, 634383082, 2949277029, 2398386810, 3913789102, 403703816, 3580869306, 2297460856, 1867130149, 1918643758, 607656988, 4049053350, 3346248884, 1368901318, 600565992, 2090982877, 2632479860, 557719327, 3717614411, 3697393085, 2249034635, 2232388234, 2430627952, 1115438654, 3295786421, 2865522278, 3633334344, 84280067, 33027830, 303828494, 2747425121, 1600795957, 4188952407, 3496589753, 2434238086, 1486471617, 658119965, 3106381470, 953803233, 334231800, 3005978776, 857870609, 3151128937, 1890179545, 2298973838, 2805175444, 3056442267, 574365214, 2450884487, 550103529, 1233637070, 4289353045, 2018519080, 2057691103, 2399374476, 4166623649, 2148108681, 387583245, 3664101311, 836232934, 3330556482, 3100665960, 3280093505, 2955516313, 2002398509, 287182607, 3413881008, 4238890068, 3597515707, 975967766];
var T3 = [1671808611, 2089089148, 2006576759, 2072901243, 4061003762, 1807603307, 1873927791, 3310653893, 810573872, 16974337, 1739181671, 729634347, 4263110654, 3613570519, 2883997099, 1989864566, 3393556426, 2191335298, 3376449993, 2106063485, 4195741690, 1508618841, 1204391495, 4027317232, 2917941677, 3563566036, 2734514082, 2951366063, 2629772188, 2767672228, 1922491506, 3227229120, 3082974647, 4246528509, 2477669779, 644500518, 911895606, 1061256767, 4144166391, 3427763148, 878471220, 2784252325, 3845444069, 4043897329, 1905517169, 3631459288, 827548209, 356461077, 67897348, 3344078279, 593839651, 3277757891, 405286936, 2527147926, 84871685, 2595565466, 118033927, 305538066, 2157648768, 3795705826, 3945188843, 661212711, 2999812018, 1973414517, 152769033, 2208177539, 745822252, 439235610, 455947803, 1857215598, 1525593178, 2700827552, 1391895634, 994932283, 3596728278, 3016654259, 695947817, 3812548067, 795958831, 2224493444, 1408607827, 3513301457, 0, 3979133421, 543178784, 4229948412, 2982705585, 1542305371, 1790891114, 3410398667, 3201918910, 961245753, 1256100938, 1289001036, 1491644504, 3477767631, 3496721360, 4012557807, 2867154858, 4212583931, 1137018435, 1305975373, 861234739, 2241073541, 1171229253, 4178635257, 33948674, 2139225727, 1357946960, 1011120188, 2679776671, 2833468328, 1374921297, 2751356323, 1086357568, 2408187279, 2460827538, 2646352285, 944271416, 4110742005, 3168756668, 3066132406, 3665145818, 560153121, 271589392, 4279952895, 4077846003, 3530407890, 3444343245, 202643468, 322250259, 3962553324, 1608629855, 2543990167, 1154254916, 389623319, 3294073796, 2817676711, 2122513534, 1028094525, 1689045092, 1575467613, 422261273, 1939203699, 1621147744, 2174228865, 1339137615, 3699352540, 577127458, 712922154, 2427141008, 2290289544, 1187679302, 3995715566, 3100863416, 339486740, 3732514782, 1591917662, 186455563, 3681988059, 3762019296, 844522546, 978220090, 169743370, 1239126601, 101321734, 611076132, 1558493276, 3260915650, 3547250131, 2901361580, 1655096418, 2443721105, 2510565781, 3828863972, 2039214713, 3878868455, 3359869896, 928607799, 1840765549, 2374762893, 3580146133, 1322425422, 2850048425, 1823791212, 1459268694, 4094161908, 3928346602, 1706019429, 2056189050, 2934523822, 135794696, 3134549946, 2022240376, 628050469, 779246638, 472135708, 2800834470, 3032970164, 3327236038, 3894660072, 3715932637, 1956440180, 522272287, 1272813131, 3185336765, 2340818315, 2323976074, 1888542832, 1044544574, 3049550261, 1722469478, 1222152264, 50660867, 4127324150, 236067854, 1638122081, 895445557, 1475980887, 3117443513, 2257655686, 3243809217, 489110045, 2662934430, 3778599393, 4162055160, 2561878936, 288563729, 1773916777, 3648039385, 2391345038, 2493985684, 2612407707, 505560094, 2274497927, 3911240169, 3460925390, 1442818645, 678973480, 3749357023, 2358182796, 2717407649, 2306869641, 219617805, 3218761151, 3862026214, 1120306242, 1756942440, 1103331905, 2578459033, 762796589, 252780047, 2966125488, 1425844308, 3151392187, 372911126];
var T4 = [1667474886, 2088535288, 2004326894, 2071694838, 4075949567, 1802223062, 1869591006, 3318043793, 808472672, 16843522, 1734846926, 724270422, 4278065639, 3621216949, 2880169549, 1987484396, 3402253711, 2189597983, 3385409673, 2105378810, 4210693615, 1499065266, 1195886990, 4042263547, 2913856577, 3570689971, 2728590687, 2947541573, 2627518243, 2762274643, 1920112356, 3233831835, 3082273397, 4261223649, 2475929149, 640051788, 909531756, 1061110142, 4160160501, 3435941763, 875846760, 2779116625, 3857003729, 4059105529, 1903268834, 3638064043, 825316194, 353713962, 67374088, 3351728789, 589522246, 3284360861, 404236336, 2526454071, 84217610, 2593830191, 117901582, 303183396, 2155911963, 3806477791, 3958056653, 656894286, 2998062463, 1970642922, 151591698, 2206440989, 741110872, 437923380, 454765878, 1852748508, 1515908788, 2694904667, 1381168804, 993742198, 3604373943, 3014905469, 690584402, 3823320797, 791638366, 2223281939, 1398011302, 3520161977, 0, 3991743681, 538992704, 4244381667, 2981218425, 1532751286, 1785380564, 3419096717, 3200178535, 960056178, 1246420628, 1280103576, 1482221744, 3486468741, 3503319995, 4025428677, 2863326543, 4227536621, 1128514950, 1296947098, 859002214, 2240123921, 1162203018, 4193849577, 33687044, 2139062782, 1347481760, 1010582648, 2678045221, 2829640523, 1364325282, 2745433693, 1077985408, 2408548869, 2459086143, 2644360225, 943212656, 4126475505, 3166494563, 3065430391, 3671750063, 555836226, 269496352, 4294908645, 4092792573, 3537006015, 3452783745, 202118168, 320025894, 3974901699, 1600119230, 2543297077, 1145359496, 387397934, 3301201811, 2812801621, 2122220284, 1027426170, 1684319432, 1566435258, 421079858, 1936954854, 1616945344, 2172753945, 1330631070, 3705438115, 572679748, 707427924, 2425400123, 2290647819, 1179044492, 4008585671, 3099120491, 336870440, 3739122087, 1583276732, 185277718, 3688593069, 3772791771, 842159716, 976899700, 168435220, 1229577106, 101059084, 606366792, 1549591736, 3267517855, 3553849021, 2897014595, 1650632388, 2442242105, 2509612081, 3840161747, 2038008818, 3890688725, 3368567691, 926374254, 1835907034, 2374863873, 3587531953, 1313788572, 2846482505, 1819063512, 1448540844, 4109633523, 3941213647, 1701162954, 2054852340, 2930698567, 134748176, 3132806511, 2021165296, 623210314, 774795868, 471606328, 2795958615, 3031746419, 3334885783, 3907527627, 3722280097, 1953799400, 522133822, 1263263126, 3183336545, 2341176845, 2324333839, 1886425312, 1044267644, 3048588401, 1718004428, 1212733584, 50529542, 4143317495, 235803164, 1633788866, 892690282, 1465383342, 3115962473, 2256965911, 3250673817, 488449850, 2661202215, 3789633753, 4177007595, 2560144171, 286339874, 1768537042, 3654906025, 2391705863, 2492770099, 2610673197, 505291324, 2273808917, 3924369609, 3469625735, 1431699370, 673740880, 3755965093, 2358021891, 2711746649, 2307489801, 218961690, 3217021541, 3873845719, 1111672452, 1751693520, 1094828930, 2576986153, 757954394, 252645662, 2964376443, 1414855848, 3149649517, 370555436];
var T5 = [1374988112, 2118214995, 437757123, 975658646, 1001089995, 530400753, 2902087851, 1273168787, 540080725, 2910219766, 2295101073, 4110568485, 1340463100, 3307916247, 641025152, 3043140495, 3736164937, 632953703, 1172967064, 1576976609, 3274667266, 2169303058, 2370213795, 1809054150, 59727847, 361929877, 3211623147, 2505202138, 3569255213, 1484005843, 1239443753, 2395588676, 1975683434, 4102977912, 2572697195, 666464733, 3202437046, 4035489047, 3374361702, 2110667444, 1675577880, 3843699074, 2538681184, 1649639237, 2976151520, 3144396420, 4269907996, 4178062228, 1883793496, 2403728665, 2497604743, 1383856311, 2876494627, 1917518562, 3810496343, 1716890410, 3001755655, 800440835, 2261089178, 3543599269, 807962610, 599762354, 33778362, 3977675356, 2328828971, 2809771154, 4077384432, 1315562145, 1708848333, 101039829, 3509871135, 3299278474, 875451293, 2733856160, 92987698, 2767645557, 193195065, 1080094634, 1584504582, 3178106961, 1042385657, 2531067453, 3711829422, 1306967366, 2438237621, 1908694277, 67556463, 1615861247, 429456164, 3602770327, 2302690252, 1742315127, 2968011453, 126454664, 3877198648, 2043211483, 2709260871, 2084704233, 4169408201, 0, 159417987, 841739592, 504459436, 1817866830, 4245618683, 260388950, 1034867998, 908933415, 168810852, 1750902305, 2606453969, 607530554, 202008497, 2472011535, 3035535058, 463180190, 2160117071, 1641816226, 1517767529, 470948374, 3801332234, 3231722213, 1008918595, 303765277, 235474187, 4069246893, 766945465, 337553864, 1475418501, 2943682380, 4003061179, 2743034109, 4144047775, 1551037884, 1147550661, 1543208500, 2336434550, 3408119516, 3069049960, 3102011747, 3610369226, 1113818384, 328671808, 2227573024, 2236228733, 3535486456, 2935566865, 3341394285, 496906059, 3702665459, 226906860, 2009195472, 733156972, 2842737049, 294930682, 1206477858, 2835123396, 2700099354, 1451044056, 573804783, 2269728455, 3644379585, 2362090238, 2564033334, 2801107407, 2776292904, 3669462566, 1068351396, 742039012, 1350078989, 1784663195, 1417561698, 4136440770, 2430122216, 775550814, 2193862645, 2673705150, 1775276924, 1876241833, 3475313331, 3366754619, 270040487, 3902563182, 3678124923, 3441850377, 1851332852, 3969562369, 2203032232, 3868552805, 2868897406, 566021896, 4011190502, 3135740889, 1248802510, 3936291284, 699432150, 832877231, 708780849, 3332740144, 899835584, 1951317047, 4236429990, 3767586992, 866637845, 4043610186, 1106041591, 2144161806, 395441711, 1984812685, 1139781709, 3433712980, 3835036895, 2664543715, 1282050075, 3240894392, 1181045119, 2640243204, 25965917, 4203181171, 4211818798, 3009879386, 2463879762, 3910161971, 1842759443, 2597806476, 933301370, 1509430414, 3943906441, 3467192302, 3076639029, 3776767469, 2051518780, 2631065433, 1441952575, 404016761, 1942435775, 1408749034, 1610459739, 3745345300, 2017778566, 3400528769, 3110650942, 941896748, 3265478751, 371049330, 3168937228, 675039627, 4279080257, 967311729, 135050206, 3635733660, 1683407248, 2076935265, 3576870512, 1215061108, 3501741890];
var T6 = [1347548327, 1400783205, 3273267108, 2520393566, 3409685355, 4045380933, 2880240216, 2471224067, 1428173050, 4138563181, 2441661558, 636813900, 4233094615, 3620022987, 2149987652, 2411029155, 1239331162, 1730525723, 2554718734, 3781033664, 46346101, 310463728, 2743944855, 3328955385, 3875770207, 2501218972, 3955191162, 3667219033, 768917123, 3545789473, 692707433, 1150208456, 1786102409, 2029293177, 1805211710, 3710368113, 3065962831, 401639597, 1724457132, 3028143674, 409198410, 2196052529, 1620529459, 1164071807, 3769721975, 2226875310, 486441376, 2499348523, 1483753576, 428819965, 2274680428, 3075636216, 598438867, 3799141122, 1474502543, 711349675, 129166120, 53458370, 2592523643, 2782082824, 4063242375, 2988687269, 3120694122, 1559041666, 730517276, 2460449204, 4042459122, 2706270690, 3446004468, 3573941694, 533804130, 2328143614, 2637442643, 2695033685, 839224033, 1973745387, 957055980, 2856345839, 106852767, 1371368976, 4181598602, 1033297158, 2933734917, 1179510461, 3046200461, 91341917, 1862534868, 4284502037, 605657339, 2547432937, 3431546947, 2003294622, 3182487618, 2282195339, 954669403, 3682191598, 1201765386, 3917234703, 3388507166, 0, 2198438022, 1211247597, 2887651696, 1315723890, 4227665663, 1443857720, 507358933, 657861945, 1678381017, 560487590, 3516619604, 975451694, 2970356327, 261314535, 3535072918, 2652609425, 1333838021, 2724322336, 1767536459, 370938394, 182621114, 3854606378, 1128014560, 487725847, 185469197, 2918353863, 3106780840, 3356761769, 2237133081, 1286567175, 3152976349, 4255350624, 2683765030, 3160175349, 3309594171, 878443390, 1988838185, 3704300486, 1756818940, 1673061617, 3403100636, 272786309, 1075025698, 545572369, 2105887268, 4174560061, 296679730, 1841768865, 1260232239, 4091327024, 3960309330, 3497509347, 1814803222, 2578018489, 4195456072, 575138148, 3299409036, 446754879, 3629546796, 4011996048, 3347532110, 3252238545, 4270639778, 915985419, 3483825537, 681933534, 651868046, 2755636671, 3828103837, 223377554, 2607439820, 1649704518, 3270937875, 3901806776, 1580087799, 4118987695, 3198115200, 2087309459, 2842678573, 3016697106, 1003007129, 2802849917, 1860738147, 2077965243, 164439672, 4100872472, 32283319, 2827177882, 1709610350, 2125135846, 136428751, 3874428392, 3652904859, 3460984630, 3572145929, 3593056380, 2939266226, 824852259, 818324884, 3224740454, 930369212, 2801566410, 2967507152, 355706840, 1257309336, 4148292826, 243256656, 790073846, 2373340630, 1296297904, 1422699085, 3756299780, 3818836405, 457992840, 3099667487, 2135319889, 77422314, 1560382517, 1945798516, 788204353, 1521706781, 1385356242, 870912086, 325965383, 2358957921, 2050466060, 2388260884, 2313884476, 4006521127, 901210569, 3990953189, 1014646705, 1503449823, 1062597235, 2031621326, 3212035895, 3931371469, 1533017514, 350174575, 2256028891, 2177544179, 1052338372, 741876788, 1606591296, 1914052035, 213705253, 2334669897, 1107234197, 1899603969, 3725069491, 2631447780, 2422494913, 1635502980, 1893020342, 1950903388, 1120974935];
var T7 = [2807058932, 1699970625, 2764249623, 1586903591, 1808481195, 1173430173, 1487645946, 59984867, 4199882800, 1844882806, 1989249228, 1277555970, 3623636965, 3419915562, 1149249077, 2744104290, 1514790577, 459744698, 244860394, 3235995134, 1963115311, 4027744588, 2544078150, 4190530515, 1608975247, 2627016082, 2062270317, 1507497298, 2200818878, 567498868, 1764313568, 3359936201, 2305455554, 2037970062, 1047239e3, 1910319033, 1337376481, 2904027272, 2892417312, 984907214, 1243112415, 830661914, 861968209, 2135253587, 2011214180, 2927934315, 2686254721, 731183368, 1750626376, 4246310725, 1820824798, 4172763771, 3542330227, 48394827, 2404901663, 2871682645, 671593195, 3254988725, 2073724613, 145085239, 2280796200, 2779915199, 1790575107, 2187128086, 472615631, 3029510009, 4075877127, 3802222185, 4107101658, 3201631749, 1646252340, 4270507174, 1402811438, 1436590835, 3778151818, 3950355702, 3963161475, 4020912224, 2667994737, 273792366, 2331590177, 104699613, 95345982, 3175501286, 2377486676, 1560637892, 3564045318, 369057872, 4213447064, 3919042237, 1137477952, 2658625497, 1119727848, 2340947849, 1530455833, 4007360968, 172466556, 266959938, 516552836, 0, 2256734592, 3980931627, 1890328081, 1917742170, 4294704398, 945164165, 3575528878, 958871085, 3647212047, 2787207260, 1423022939, 775562294, 1739656202, 3876557655, 2530391278, 2443058075, 3310321856, 547512796, 1265195639, 437656594, 3121275539, 719700128, 3762502690, 387781147, 218828297, 3350065803, 2830708150, 2848461854, 428169201, 122466165, 3720081049, 1627235199, 648017665, 4122762354, 1002783846, 2117360635, 695634755, 3336358691, 4234721005, 4049844452, 3704280881, 2232435299, 574624663, 287343814, 612205898, 1039717051, 840019705, 2708326185, 793451934, 821288114, 1391201670, 3822090177, 376187827, 3113855344, 1224348052, 1679968233, 2361698556, 1058709744, 752375421, 2431590963, 1321699145, 3519142200, 2734591178, 188127444, 2177869557, 3727205754, 2384911031, 3215212461, 2648976442, 2450346104, 3432737375, 1180849278, 331544205, 3102249176, 4150144569, 2952102595, 2159976285, 2474404304, 766078933, 313773861, 2570832044, 2108100632, 1668212892, 3145456443, 2013908262, 418672217, 3070356634, 2594734927, 1852171925, 3867060991, 3473416636, 3907448597, 2614737639, 919489135, 164948639, 2094410160, 2997825956, 590424639, 2486224549, 1723872674, 3157750862, 3399941250, 3501252752, 3625268135, 2555048196, 3673637356, 1343127501, 4130281361, 3599595085, 2957853679, 1297403050, 81781910, 3051593425, 2283490410, 532201772, 1367295589, 3926170974, 895287692, 1953757831, 1093597963, 492483431, 3528626907, 1446242576, 1192455638, 1636604631, 209336225, 344873464, 1015671571, 669961897, 3375740769, 3857572124, 2973530695, 3747192018, 1933530610, 3464042516, 935293895, 3454686199, 2858115069, 1863638845, 3683022916, 4085369519, 3292445032, 875313188, 1080017571, 3279033885, 621591778, 1233856572, 2504130317, 24197544, 3017672716, 3835484340, 3247465558, 2220981195, 3060847922, 1551124588, 1463996600];
var T8 = [4104605777, 1097159550, 396673818, 660510266, 2875968315, 2638606623, 4200115116, 3808662347, 821712160, 1986918061, 3430322568, 38544885, 3856137295, 718002117, 893681702, 1654886325, 2975484382, 3122358053, 3926825029, 4274053469, 796197571, 1290801793, 1184342925, 3556361835, 2405426947, 2459735317, 1836772287, 1381620373, 3196267988, 1948373848, 3764988233, 3385345166, 3263785589, 2390325492, 1480485785, 3111247143, 3780097726, 2293045232, 548169417, 3459953789, 3746175075, 439452389, 1362321559, 1400849762, 1685577905, 1806599355, 2174754046, 137073913, 1214797936, 1174215055, 3731654548, 2079897426, 1943217067, 1258480242, 529487843, 1437280870, 3945269170, 3049390895, 3313212038, 923313619, 679998e3, 3215307299, 57326082, 377642221, 3474729866, 2041877159, 133361907, 1776460110, 3673476453, 96392454, 878845905, 2801699524, 777231668, 4082475170, 2330014213, 4142626212, 2213296395, 1626319424, 1906247262, 1846563261, 562755902, 3708173718, 1040559837, 3871163981, 1418573201, 3294430577, 114585348, 1343618912, 2566595609, 3186202582, 1078185097, 3651041127, 3896688048, 2307622919, 425408743, 3371096953, 2081048481, 1108339068, 2216610296, 0, 2156299017, 736970802, 292596766, 1517440620, 251657213, 2235061775, 2933202493, 758720310, 265905162, 1554391400, 1532285339, 908999204, 174567692, 1474760595, 4002861748, 2610011675, 3234156416, 3693126241, 2001430874, 303699484, 2478443234, 2687165888, 585122620, 454499602, 151849742, 2345119218, 3064510765, 514443284, 4044981591, 1963412655, 2581445614, 2137062819, 19308535, 1928707164, 1715193156, 4219352155, 1126790795, 600235211, 3992742070, 3841024952, 836553431, 1669664834, 2535604243, 3323011204, 1243905413, 3141400786, 4180808110, 698445255, 2653899549, 2989552604, 2253581325, 3252932727, 3004591147, 1891211689, 2487810577, 3915653703, 4237083816, 4030667424, 2100090966, 865136418, 1229899655, 953270745, 3399679628, 3557504664, 4118925222, 2061379749, 3079546586, 2915017791, 983426092, 2022837584, 1607244650, 2118541908, 2366882550, 3635996816, 972512814, 3283088770, 1568718495, 3499326569, 3576539503, 621982671, 2895723464, 410887952, 2623762152, 1002142683, 645401037, 1494807662, 2595684844, 1335535747, 2507040230, 4293295786, 3167684641, 367585007, 3885750714, 1865862730, 2668221674, 2960971305, 2763173681, 1059270954, 2777952454, 2724642869, 1320957812, 2194319100, 2429595872, 2815956275, 77089521, 3973773121, 3444575871, 2448830231, 1305906550, 4021308739, 2857194700, 2516901860, 3518358430, 1787304780, 740276417, 1699839814, 1592394909, 2352307457, 2272556026, 188821243, 1729977011, 3687994002, 274084841, 3594982253, 3613494426, 2701949495, 4162096729, 322734571, 2837966542, 1640576439, 484830689, 1202797690, 3537852828, 4067639125, 349075736, 3342319475, 4157467219, 4255800159, 1030690015, 1155237496, 2951971274, 1757691577, 607398968, 2738905026, 499347990, 3794078908, 1011452712, 227885567, 2818666809, 213114376, 3034881240, 1455525988, 3414450555, 850817237, 1817998408, 3092726480];
var U1 = [0, 235474187, 470948374, 303765277, 941896748, 908933415, 607530554, 708780849, 1883793496, 2118214995, 1817866830, 1649639237, 1215061108, 1181045119, 1417561698, 1517767529, 3767586992, 4003061179, 4236429990, 4069246893, 3635733660, 3602770327, 3299278474, 3400528769, 2430122216, 2664543715, 2362090238, 2193862645, 2835123396, 2801107407, 3035535058, 3135740889, 3678124923, 3576870512, 3341394285, 3374361702, 3810496343, 3977675356, 4279080257, 4043610186, 2876494627, 2776292904, 3076639029, 3110650942, 2472011535, 2640243204, 2403728665, 2169303058, 1001089995, 899835584, 666464733, 699432150, 59727847, 226906860, 530400753, 294930682, 1273168787, 1172967064, 1475418501, 1509430414, 1942435775, 2110667444, 1876241833, 1641816226, 2910219766, 2743034109, 2976151520, 3211623147, 2505202138, 2606453969, 2302690252, 2269728455, 3711829422, 3543599269, 3240894392, 3475313331, 3843699074, 3943906441, 4178062228, 4144047775, 1306967366, 1139781709, 1374988112, 1610459739, 1975683434, 2076935265, 1775276924, 1742315127, 1034867998, 866637845, 566021896, 800440835, 92987698, 193195065, 429456164, 395441711, 1984812685, 2017778566, 1784663195, 1683407248, 1315562145, 1080094634, 1383856311, 1551037884, 101039829, 135050206, 437757123, 337553864, 1042385657, 807962610, 573804783, 742039012, 2531067453, 2564033334, 2328828971, 2227573024, 2935566865, 2700099354, 3001755655, 3168937228, 3868552805, 3902563182, 4203181171, 4102977912, 3736164937, 3501741890, 3265478751, 3433712980, 1106041591, 1340463100, 1576976609, 1408749034, 2043211483, 2009195472, 1708848333, 1809054150, 832877231, 1068351396, 766945465, 599762354, 159417987, 126454664, 361929877, 463180190, 2709260871, 2943682380, 3178106961, 3009879386, 2572697195, 2538681184, 2236228733, 2336434550, 3509871135, 3745345300, 3441850377, 3274667266, 3910161971, 3877198648, 4110568485, 4211818798, 2597806476, 2497604743, 2261089178, 2295101073, 2733856160, 2902087851, 3202437046, 2968011453, 3936291284, 3835036895, 4136440770, 4169408201, 3535486456, 3702665459, 3467192302, 3231722213, 2051518780, 1951317047, 1716890410, 1750902305, 1113818384, 1282050075, 1584504582, 1350078989, 168810852, 67556463, 371049330, 404016761, 841739592, 1008918595, 775550814, 540080725, 3969562369, 3801332234, 4035489047, 4269907996, 3569255213, 3669462566, 3366754619, 3332740144, 2631065433, 2463879762, 2160117071, 2395588676, 2767645557, 2868897406, 3102011747, 3069049960, 202008497, 33778362, 270040487, 504459436, 875451293, 975658646, 675039627, 641025152, 2084704233, 1917518562, 1615861247, 1851332852, 1147550661, 1248802510, 1484005843, 1451044056, 933301370, 967311729, 733156972, 632953703, 260388950, 25965917, 328671808, 496906059, 1206477858, 1239443753, 1543208500, 1441952575, 2144161806, 1908694277, 1675577880, 1842759443, 3610369226, 3644379585, 3408119516, 3307916247, 4011190502, 3776767469, 4077384432, 4245618683, 2809771154, 2842737049, 3144396420, 3043140495, 2673705150, 2438237621, 2203032232, 2370213795];
var U2 = [0, 185469197, 370938394, 487725847, 741876788, 657861945, 975451694, 824852259, 1483753576, 1400783205, 1315723890, 1164071807, 1950903388, 2135319889, 1649704518, 1767536459, 2967507152, 3152976349, 2801566410, 2918353863, 2631447780, 2547432937, 2328143614, 2177544179, 3901806776, 3818836405, 4270639778, 4118987695, 3299409036, 3483825537, 3535072918, 3652904859, 2077965243, 1893020342, 1841768865, 1724457132, 1474502543, 1559041666, 1107234197, 1257309336, 598438867, 681933534, 901210569, 1052338372, 261314535, 77422314, 428819965, 310463728, 3409685355, 3224740454, 3710368113, 3593056380, 3875770207, 3960309330, 4045380933, 4195456072, 2471224067, 2554718734, 2237133081, 2388260884, 3212035895, 3028143674, 2842678573, 2724322336, 4138563181, 4255350624, 3769721975, 3955191162, 3667219033, 3516619604, 3431546947, 3347532110, 2933734917, 2782082824, 3099667487, 3016697106, 2196052529, 2313884476, 2499348523, 2683765030, 1179510461, 1296297904, 1347548327, 1533017514, 1786102409, 1635502980, 2087309459, 2003294622, 507358933, 355706840, 136428751, 53458370, 839224033, 957055980, 605657339, 790073846, 2373340630, 2256028891, 2607439820, 2422494913, 2706270690, 2856345839, 3075636216, 3160175349, 3573941694, 3725069491, 3273267108, 3356761769, 4181598602, 4063242375, 4011996048, 3828103837, 1033297158, 915985419, 730517276, 545572369, 296679730, 446754879, 129166120, 213705253, 1709610350, 1860738147, 1945798516, 2029293177, 1239331162, 1120974935, 1606591296, 1422699085, 4148292826, 4233094615, 3781033664, 3931371469, 3682191598, 3497509347, 3446004468, 3328955385, 2939266226, 2755636671, 3106780840, 2988687269, 2198438022, 2282195339, 2501218972, 2652609425, 1201765386, 1286567175, 1371368976, 1521706781, 1805211710, 1620529459, 2105887268, 1988838185, 533804130, 350174575, 164439672, 46346101, 870912086, 954669403, 636813900, 788204353, 2358957921, 2274680428, 2592523643, 2441661558, 2695033685, 2880240216, 3065962831, 3182487618, 3572145929, 3756299780, 3270937875, 3388507166, 4174560061, 4091327024, 4006521127, 3854606378, 1014646705, 930369212, 711349675, 560487590, 272786309, 457992840, 106852767, 223377554, 1678381017, 1862534868, 1914052035, 2031621326, 1211247597, 1128014560, 1580087799, 1428173050, 32283319, 182621114, 401639597, 486441376, 768917123, 651868046, 1003007129, 818324884, 1503449823, 1385356242, 1333838021, 1150208456, 1973745387, 2125135846, 1673061617, 1756818940, 2970356327, 3120694122, 2802849917, 2887651696, 2637442643, 2520393566, 2334669897, 2149987652, 3917234703, 3799141122, 4284502037, 4100872472, 3309594171, 3460984630, 3545789473, 3629546796, 2050466060, 1899603969, 1814803222, 1730525723, 1443857720, 1560382517, 1075025698, 1260232239, 575138148, 692707433, 878443390, 1062597235, 243256656, 91341917, 409198410, 325965383, 3403100636, 3252238545, 3704300486, 3620022987, 3874428392, 3990953189, 4042459122, 4227665663, 2460449204, 2578018489, 2226875310, 2411029155, 3198115200, 3046200461, 2827177882, 2743944855];
var U3 = [0, 218828297, 437656594, 387781147, 875313188, 958871085, 775562294, 590424639, 1750626376, 1699970625, 1917742170, 2135253587, 1551124588, 1367295589, 1180849278, 1265195639, 3501252752, 3720081049, 3399941250, 3350065803, 3835484340, 3919042237, 4270507174, 4085369519, 3102249176, 3051593425, 2734591178, 2952102595, 2361698556, 2177869557, 2530391278, 2614737639, 3145456443, 3060847922, 2708326185, 2892417312, 2404901663, 2187128086, 2504130317, 2555048196, 3542330227, 3727205754, 3375740769, 3292445032, 3876557655, 3926170974, 4246310725, 4027744588, 1808481195, 1723872674, 1910319033, 2094410160, 1608975247, 1391201670, 1173430173, 1224348052, 59984867, 244860394, 428169201, 344873464, 935293895, 984907214, 766078933, 547512796, 1844882806, 1627235199, 2011214180, 2062270317, 1507497298, 1423022939, 1137477952, 1321699145, 95345982, 145085239, 532201772, 313773861, 830661914, 1015671571, 731183368, 648017665, 3175501286, 2957853679, 2807058932, 2858115069, 2305455554, 2220981195, 2474404304, 2658625497, 3575528878, 3625268135, 3473416636, 3254988725, 3778151818, 3963161475, 4213447064, 4130281361, 3599595085, 3683022916, 3432737375, 3247465558, 3802222185, 4020912224, 4172763771, 4122762354, 3201631749, 3017672716, 2764249623, 2848461854, 2331590177, 2280796200, 2431590963, 2648976442, 104699613, 188127444, 472615631, 287343814, 840019705, 1058709744, 671593195, 621591778, 1852171925, 1668212892, 1953757831, 2037970062, 1514790577, 1463996600, 1080017571, 1297403050, 3673637356, 3623636965, 3235995134, 3454686199, 4007360968, 3822090177, 4107101658, 4190530515, 2997825956, 3215212461, 2830708150, 2779915199, 2256734592, 2340947849, 2627016082, 2443058075, 172466556, 122466165, 273792366, 492483431, 1047239e3, 861968209, 612205898, 695634755, 1646252340, 1863638845, 2013908262, 1963115311, 1446242576, 1530455833, 1277555970, 1093597963, 1636604631, 1820824798, 2073724613, 1989249228, 1436590835, 1487645946, 1337376481, 1119727848, 164948639, 81781910, 331544205, 516552836, 1039717051, 821288114, 669961897, 719700128, 2973530695, 3157750862, 2871682645, 2787207260, 2232435299, 2283490410, 2667994737, 2450346104, 3647212047, 3564045318, 3279033885, 3464042516, 3980931627, 3762502690, 4150144569, 4199882800, 3070356634, 3121275539, 2904027272, 2686254721, 2200818878, 2384911031, 2570832044, 2486224549, 3747192018, 3528626907, 3310321856, 3359936201, 3950355702, 3867060991, 4049844452, 4234721005, 1739656202, 1790575107, 2108100632, 1890328081, 1402811438, 1586903591, 1233856572, 1149249077, 266959938, 48394827, 369057872, 418672217, 1002783846, 919489135, 567498868, 752375421, 209336225, 24197544, 376187827, 459744698, 945164165, 895287692, 574624663, 793451934, 1679968233, 1764313568, 2117360635, 1933530610, 1343127501, 1560637892, 1243112415, 1192455638, 3704280881, 3519142200, 3336358691, 3419915562, 3907448597, 3857572124, 4075877127, 4294704398, 3029510009, 3113855344, 2927934315, 2744104290, 2159976285, 2377486676, 2594734927, 2544078150];
var U4 = [0, 151849742, 303699484, 454499602, 607398968, 758720310, 908999204, 1059270954, 1214797936, 1097159550, 1517440620, 1400849762, 1817998408, 1699839814, 2118541908, 2001430874, 2429595872, 2581445614, 2194319100, 2345119218, 3034881240, 3186202582, 2801699524, 2951971274, 3635996816, 3518358430, 3399679628, 3283088770, 4237083816, 4118925222, 4002861748, 3885750714, 1002142683, 850817237, 698445255, 548169417, 529487843, 377642221, 227885567, 77089521, 1943217067, 2061379749, 1640576439, 1757691577, 1474760595, 1592394909, 1174215055, 1290801793, 2875968315, 2724642869, 3111247143, 2960971305, 2405426947, 2253581325, 2638606623, 2487810577, 3808662347, 3926825029, 4044981591, 4162096729, 3342319475, 3459953789, 3576539503, 3693126241, 1986918061, 2137062819, 1685577905, 1836772287, 1381620373, 1532285339, 1078185097, 1229899655, 1040559837, 923313619, 740276417, 621982671, 439452389, 322734571, 137073913, 19308535, 3871163981, 4021308739, 4104605777, 4255800159, 3263785589, 3414450555, 3499326569, 3651041127, 2933202493, 2815956275, 3167684641, 3049390895, 2330014213, 2213296395, 2566595609, 2448830231, 1305906550, 1155237496, 1607244650, 1455525988, 1776460110, 1626319424, 2079897426, 1928707164, 96392454, 213114376, 396673818, 514443284, 562755902, 679998e3, 865136418, 983426092, 3708173718, 3557504664, 3474729866, 3323011204, 4180808110, 4030667424, 3945269170, 3794078908, 2507040230, 2623762152, 2272556026, 2390325492, 2975484382, 3092726480, 2738905026, 2857194700, 3973773121, 3856137295, 4274053469, 4157467219, 3371096953, 3252932727, 3673476453, 3556361835, 2763173681, 2915017791, 3064510765, 3215307299, 2156299017, 2307622919, 2459735317, 2610011675, 2081048481, 1963412655, 1846563261, 1729977011, 1480485785, 1362321559, 1243905413, 1126790795, 878845905, 1030690015, 645401037, 796197571, 274084841, 425408743, 38544885, 188821243, 3613494426, 3731654548, 3313212038, 3430322568, 4082475170, 4200115116, 3780097726, 3896688048, 2668221674, 2516901860, 2366882550, 2216610296, 3141400786, 2989552604, 2837966542, 2687165888, 1202797690, 1320957812, 1437280870, 1554391400, 1669664834, 1787304780, 1906247262, 2022837584, 265905162, 114585348, 499347990, 349075736, 736970802, 585122620, 972512814, 821712160, 2595684844, 2478443234, 2293045232, 2174754046, 3196267988, 3079546586, 2895723464, 2777952454, 3537852828, 3687994002, 3234156416, 3385345166, 4142626212, 4293295786, 3841024952, 3992742070, 174567692, 57326082, 410887952, 292596766, 777231668, 660510266, 1011452712, 893681702, 1108339068, 1258480242, 1343618912, 1494807662, 1715193156, 1865862730, 1948373848, 2100090966, 2701949495, 2818666809, 3004591147, 3122358053, 2235061775, 2352307457, 2535604243, 2653899549, 3915653703, 3764988233, 4219352155, 4067639125, 3444575871, 3294430577, 3746175075, 3594982253, 836553431, 953270745, 600235211, 718002117, 367585007, 484830689, 133361907, 251657213, 2041877159, 1891211689, 1806599355, 1654886325, 1568718495, 1418573201, 1335535747, 1184342925];
function convertToInt32(bytes) {
  var result = [];
  for (var i = 0; i < bytes.length; i += 4) {
    result.push(
      bytes[i] << 24 | bytes[i + 1] << 16 | bytes[i + 2] << 8 | bytes[i + 3]
    );
  }
  return result;
}
var AES = function(key) {
  if (!(this instanceof AES)) {
    throw Error("AES must be instanitated with `new`");
  }
  Object.defineProperty(this, "key", {
    value: coerceArray(key, true)
  });
  this._prepare();
};
AES.prototype._prepare = function() {
  var rounds = numberOfRounds[this.key.length];
  if (rounds == null) {
    throw new Error("invalid key size (must be 16, 24 or 32 bytes)");
  }
  this._Ke = [];
  this._Kd = [];
  for (var i = 0; i <= rounds; i++) {
    this._Ke.push([0, 0, 0, 0]);
    this._Kd.push([0, 0, 0, 0]);
  }
  var roundKeyCount = (rounds + 1) * 4;
  var KC = this.key.length / 4;
  var tk = convertToInt32(this.key);
  var index;
  for (var i = 0; i < KC; i++) {
    index = i >> 2;
    this._Ke[index][i % 4] = tk[i];
    this._Kd[rounds - index][i % 4] = tk[i];
  }
  var rconpointer = 0;
  var t = KC, tt;
  while (t < roundKeyCount) {
    tt = tk[KC - 1];
    tk[0] ^= S[tt >> 16 & 255] << 24 ^ S[tt >> 8 & 255] << 16 ^ S[tt & 255] << 8 ^ S[tt >> 24 & 255] ^ rcon[rconpointer] << 24;
    rconpointer += 1;
    if (KC != 8) {
      for (var i = 1; i < KC; i++) {
        tk[i] ^= tk[i - 1];
      }
    } else {
      for (var i = 1; i < KC / 2; i++) {
        tk[i] ^= tk[i - 1];
      }
      tt = tk[KC / 2 - 1];
      tk[KC / 2] ^= S[tt & 255] ^ S[tt >> 8 & 255] << 8 ^ S[tt >> 16 & 255] << 16 ^ S[tt >> 24 & 255] << 24;
      for (var i = KC / 2 + 1; i < KC; i++) {
        tk[i] ^= tk[i - 1];
      }
    }
    var i = 0, r, c;
    while (i < KC && t < roundKeyCount) {
      r = t >> 2;
      c = t % 4;
      this._Ke[r][c] = tk[i];
      this._Kd[rounds - r][c] = tk[i++];
      t++;
    }
  }
  for (var r = 1; r < rounds; r++) {
    for (var c = 0; c < 4; c++) {
      tt = this._Kd[r][c];
      this._Kd[r][c] = U1[tt >> 24 & 255] ^ U2[tt >> 16 & 255] ^ U3[tt >> 8 & 255] ^ U4[tt & 255];
    }
  }
};
AES.prototype.encrypt = function(plaintext) {
  if (plaintext.length != 16) {
    throw new Error("invalid plaintext size (must be 16 bytes)");
  }
  var rounds = this._Ke.length - 1;
  var a = [0, 0, 0, 0];
  var t = convertToInt32(plaintext);
  for (var i = 0; i < 4; i++) {
    t[i] ^= this._Ke[0][i];
  }
  for (var r = 1; r < rounds; r++) {
    for (var i = 0; i < 4; i++) {
      a[i] = T1[t[i] >> 24 & 255] ^ T2[t[(i + 1) % 4] >> 16 & 255] ^ T3[t[(i + 2) % 4] >> 8 & 255] ^ T4[t[(i + 3) % 4] & 255] ^ this._Ke[r][i];
    }
    t = a.slice();
  }
  var result = createArray(16), tt;
  for (var i = 0; i < 4; i++) {
    tt = this._Ke[rounds][i];
    result[4 * i] = (S[t[i] >> 24 & 255] ^ tt >> 24) & 255;
    result[4 * i + 1] = (S[t[(i + 1) % 4] >> 16 & 255] ^ tt >> 16) & 255;
    result[4 * i + 2] = (S[t[(i + 2) % 4] >> 8 & 255] ^ tt >> 8) & 255;
    result[4 * i + 3] = (S[t[(i + 3) % 4] & 255] ^ tt) & 255;
  }
  return result;
};
AES.prototype.decrypt = function(ciphertext) {
  if (ciphertext.length != 16) {
    throw new Error("invalid ciphertext size (must be 16 bytes)");
  }
  var rounds = this._Kd.length - 1;
  var a = [0, 0, 0, 0];
  var t = convertToInt32(ciphertext);
  for (var i = 0; i < 4; i++) {
    t[i] ^= this._Kd[0][i];
  }
  for (var r = 1; r < rounds; r++) {
    for (var i = 0; i < 4; i++) {
      a[i] = T5[t[i] >> 24 & 255] ^ T6[t[(i + 3) % 4] >> 16 & 255] ^ T7[t[(i + 2) % 4] >> 8 & 255] ^ T8[t[(i + 1) % 4] & 255] ^ this._Kd[r][i];
    }
    t = a.slice();
  }
  var result = createArray(16), tt;
  for (var i = 0; i < 4; i++) {
    tt = this._Kd[rounds][i];
    result[4 * i] = (Si[t[i] >> 24 & 255] ^ tt >> 24) & 255;
    result[4 * i + 1] = (Si[t[(i + 3) % 4] >> 16 & 255] ^ tt >> 16) & 255;
    result[4 * i + 2] = (Si[t[(i + 2) % 4] >> 8 & 255] ^ tt >> 8) & 255;
    result[4 * i + 3] = (Si[t[(i + 1) % 4] & 255] ^ tt) & 255;
  }
  return result;
};
var ModeOfOperationECB = function(key) {
  if (!(this instanceof ModeOfOperationECB)) {
    throw Error("AES must be instanitated with `new`");
  }
  this.description = "Electronic Code Block";
  this.name = "ecb";
  this._aes = new AES(key);
};
ModeOfOperationECB.prototype.encrypt = function(plaintext) {
  plaintext = coerceArray(plaintext);
  if (plaintext.length % 16 !== 0) {
    throw new Error("invalid plaintext size (must be multiple of 16 bytes)");
  }
  var ciphertext = createArray(plaintext.length);
  var block = createArray(16);
  for (var i = 0; i < plaintext.length; i += 16) {
    copyArray(plaintext, block, 0, i, i + 16);
    block = this._aes.encrypt(block);
    copyArray(block, ciphertext, i);
  }
  return ciphertext;
};
ModeOfOperationECB.prototype.decrypt = function(ciphertext) {
  ciphertext = coerceArray(ciphertext);
  if (ciphertext.length % 16 !== 0) {
    throw new Error("invalid ciphertext size (must be multiple of 16 bytes)");
  }
  var plaintext = createArray(ciphertext.length);
  var block = createArray(16);
  for (var i = 0; i < ciphertext.length; i += 16) {
    copyArray(ciphertext, block, 0, i, i + 16);
    block = this._aes.decrypt(block);
    copyArray(block, plaintext, i);
  }
  return plaintext;
};
var ModeOfOperationCBC = function(key, iv) {
  if (!(this instanceof ModeOfOperationCBC)) {
    throw Error("AES must be instanitated with `new`");
  }
  this.description = "Cipher Block Chaining";
  this.name = "cbc";
  if (!iv) {
    iv = createArray(16);
  } else if (iv.length != 16) {
    throw new Error("invalid initialation vector size (must be 16 bytes)");
  }
  this._lastCipherblock = coerceArray(iv, true);
  this._aes = new AES(key);
};
ModeOfOperationCBC.prototype.encrypt = function(plaintext) {
  plaintext = coerceArray(plaintext);
  if (plaintext.length % 16 !== 0) {
    throw new Error("invalid plaintext size (must be multiple of 16 bytes)");
  }
  var ciphertext = createArray(plaintext.length);
  var block = createArray(16);
  for (var i = 0; i < plaintext.length; i += 16) {
    copyArray(plaintext, block, 0, i, i + 16);
    for (var j = 0; j < 16; j++) {
      block[j] ^= this._lastCipherblock[j];
    }
    this._lastCipherblock = this._aes.encrypt(block);
    copyArray(this._lastCipherblock, ciphertext, i);
  }
  return ciphertext;
};
ModeOfOperationCBC.prototype.decrypt = function(ciphertext) {
  ciphertext = coerceArray(ciphertext);
  if (ciphertext.length % 16 !== 0) {
    throw new Error("invalid ciphertext size (must be multiple of 16 bytes)");
  }
  var plaintext = createArray(ciphertext.length);
  var block = createArray(16);
  for (var i = 0; i < ciphertext.length; i += 16) {
    copyArray(ciphertext, block, 0, i, i + 16);
    block = this._aes.decrypt(block);
    for (var j = 0; j < 16; j++) {
      plaintext[i + j] = block[j] ^ this._lastCipherblock[j];
    }
    copyArray(ciphertext, this._lastCipherblock, 0, i, i + 16);
  }
  return plaintext;
};
var ModeOfOperationCFB = function(key, iv, segmentSize) {
  if (!(this instanceof ModeOfOperationCFB)) {
    throw Error("AES must be instanitated with `new`");
  }
  this.description = "Cipher Feedback";
  this.name = "cfb";
  if (!iv) {
    iv = createArray(16);
  } else if (iv.length != 16) {
    throw new Error("invalid initialation vector size (must be 16 size)");
  }
  if (!segmentSize) {
    segmentSize = 1;
  }
  this.segmentSize = segmentSize;
  this._shiftRegister = coerceArray(iv, true);
  this._aes = new AES(key);
};
ModeOfOperationCFB.prototype.encrypt = function(plaintext) {
  if (plaintext.length % this.segmentSize != 0) {
    throw new Error("invalid plaintext size (must be segmentSize bytes)");
  }
  var encrypted = coerceArray(plaintext, true);
  var xorSegment;
  for (var i = 0; i < encrypted.length; i += this.segmentSize) {
    xorSegment = this._aes.encrypt(this._shiftRegister);
    for (var j = 0; j < this.segmentSize; j++) {
      encrypted[i + j] ^= xorSegment[j];
    }
    copyArray(this._shiftRegister, this._shiftRegister, 0, this.segmentSize);
    copyArray(encrypted, this._shiftRegister, 16 - this.segmentSize, i, i + this.segmentSize);
  }
  return encrypted;
};
ModeOfOperationCFB.prototype.decrypt = function(ciphertext) {
  if (ciphertext.length % this.segmentSize != 0) {
    throw new Error("invalid ciphertext size (must be segmentSize bytes)");
  }
  var plaintext = coerceArray(ciphertext, true);
  var xorSegment;
  for (var i = 0; i < plaintext.length; i += this.segmentSize) {
    xorSegment = this._aes.encrypt(this._shiftRegister);
    for (var j = 0; j < this.segmentSize; j++) {
      plaintext[i + j] ^= xorSegment[j];
    }
    copyArray(this._shiftRegister, this._shiftRegister, 0, this.segmentSize);
    copyArray(ciphertext, this._shiftRegister, 16 - this.segmentSize, i, i + this.segmentSize);
  }
  return plaintext;
};
var ModeOfOperationOFB = function(key, iv) {
  if (!(this instanceof ModeOfOperationOFB)) {
    throw Error("AES must be instanitated with `new`");
  }
  this.description = "Output Feedback";
  this.name = "ofb";
  if (!iv) {
    iv = createArray(16);
  } else if (iv.length != 16) {
    throw new Error("invalid initialation vector size (must be 16 bytes)");
  }
  this._lastPrecipher = coerceArray(iv, true);
  this._lastPrecipherIndex = 16;
  this._aes = new AES(key);
};
ModeOfOperationOFB.prototype.encrypt = function(plaintext) {
  var encrypted = coerceArray(plaintext, true);
  for (var i = 0; i < encrypted.length; i++) {
    if (this._lastPrecipherIndex === 16) {
      this._lastPrecipher = this._aes.encrypt(this._lastPrecipher);
      this._lastPrecipherIndex = 0;
    }
    encrypted[i] ^= this._lastPrecipher[this._lastPrecipherIndex++];
  }
  return encrypted;
};
ModeOfOperationOFB.prototype.decrypt = ModeOfOperationOFB.prototype.encrypt;
var Counter = function(initialValue) {
  if (!(this instanceof Counter)) {
    throw Error("Counter must be instanitated with `new`");
  }
  if (initialValue !== 0 && !initialValue) {
    initialValue = 1;
  }
  if (typeof initialValue === "number") {
    this._counter = createArray(16);
    this.setValue(initialValue);
  } else {
    this.setBytes(initialValue);
  }
};
Counter.prototype.setValue = function(value) {
  if (typeof value !== "number" || parseInt(value) != value) {
    throw new Error("invalid counter value (must be an integer)");
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    throw new Error("integer value out of safe range");
  }
  for (var index = 15; index >= 0; --index) {
    this._counter[index] = value % 256;
    value = parseInt(value / 256);
  }
};
Counter.prototype.setBytes = function(bytes) {
  bytes = coerceArray(bytes, true);
  if (bytes.length != 16) {
    throw new Error("invalid counter bytes size (must be 16 bytes)");
  }
  this._counter = bytes;
};
Counter.prototype.increment = function() {
  for (var i = 15; i >= 0; i--) {
    if (this._counter[i] === 255) {
      this._counter[i] = 0;
    } else {
      this._counter[i]++;
      break;
    }
  }
};
var ModeOfOperationCTR = function(key, counter) {
  if (!(this instanceof ModeOfOperationCTR)) {
    throw Error("AES must be instanitated with `new`");
  }
  this.description = "Counter";
  this.name = "ctr";
  if (!(counter instanceof Counter)) {
    counter = new Counter(counter);
  }
  this._counter = counter;
  this._remainingCounter = null;
  this._remainingCounterIndex = 16;
  this._aes = new AES(key);
};
ModeOfOperationCTR.prototype.encrypt = function(plaintext) {
  var encrypted = coerceArray(plaintext, true);
  for (var i = 0; i < encrypted.length; i++) {
    if (this._remainingCounterIndex === 16) {
      this._remainingCounter = this._aes.encrypt(this._counter._counter);
      this._remainingCounterIndex = 0;
      this._counter.increment();
    }
    encrypted[i] ^= this._remainingCounter[this._remainingCounterIndex++];
  }
  return encrypted;
};
ModeOfOperationCTR.prototype.decrypt = ModeOfOperationCTR.prototype.encrypt;
function pkcs7pad(data) {
  data = coerceArray(data, true);
  var padder = 16 - data.length % 16;
  var result = createArray(data.length + padder);
  copyArray(data, result);
  for (var i = data.length; i < result.length; i++) {
    result[i] = padder;
  }
  return result;
}
function pkcs7strip(data) {
  data = coerceArray(data, true);
  if (data.length < 16) {
    throw new Error("PKCS#7 invalid length");
  }
  var padder = data[data.length - 1];
  if (padder > 16) {
    throw new Error("PKCS#7 padding byte out of range");
  }
  var length = data.length - padder;
  for (var i = 0; i < padder; i++) {
    if (data[length + i] !== padder) {
      throw new Error("PKCS#7 invalid padding byte");
    }
  }
  var result = createArray(length);
  copyArray(data, result, 0, 0, length);
  return result;
}
var aesjs = {
  AES,
  Counter,
  ModeOfOperation: {
    ecb: ModeOfOperationECB,
    cbc: ModeOfOperationCBC,
    cfb: ModeOfOperationCFB,
    ofb: ModeOfOperationOFB,
    ctr: ModeOfOperationCTR
  },
  utils: {
    hex: convertHex,
    utf8: convertUtf8
  },
  padding: {
    pkcs7: {
      pad: pkcs7pad,
      strip: pkcs7strip
    }
  },
  _arrayTest: {
    coerceArray,
    createArray,
    copyArray
  }
};
var aes = aesjs;

// edgessh/src/ssh/auth-password.ts
var SSH_MSG_USERAUTH_REQUEST2 = 50;
var SSH_MSG_USERAUTH_INFO_RESPONSE = 61;
var MAX_KEYBOARD_INTERACTIVE_PROMPTS = 16;
function concat2(...arrays) {
  const result = new Uint8Array(arrays.reduce((total, value) => total + value.length, 0));
  let offset = 0;
  for (const value of arrays) {
    result.set(value, offset);
    offset += value.length;
  }
  return result;
}
function encodeString2(value) {
  const data = new TextEncoder().encode(value);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length, false);
  return concat2(length, data);
}
function readUint322(data, offset) {
  if (offset + 4 > data.length) throw new Error("Malformed SSH keyboard-interactive challenge");
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, false);
}
function readString(data, offset) {
  const length = readUint322(data, offset);
  const start = offset + 4;
  if (length > data.length - start) throw new Error("Malformed SSH keyboard-interactive challenge");
  try {
    return {
      value: new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(start, start + length)),
      next: start + length
    };
  } catch {
    throw new Error("Malformed SSH keyboard-interactive text");
  }
}
function buildPasswordAuthRequest(username, password) {
  return concat2(
    new Uint8Array([SSH_MSG_USERAUTH_REQUEST2]),
    encodeString2(username),
    encodeString2("ssh-connection"),
    encodeString2("password"),
    new Uint8Array([0]),
    encodeString2(password)
  );
}
function buildKeyboardInteractiveAuthRequest(username) {
  return concat2(
    new Uint8Array([SSH_MSG_USERAUTH_REQUEST2]),
    encodeString2(username),
    encodeString2("ssh-connection"),
    encodeString2("keyboard-interactive"),
    encodeString2(""),
    encodeString2("")
  );
}
function parseKeyboardInteractiveChallenge(payload) {
  if (payload[0] !== 60) throw new Error("Malformed SSH keyboard-interactive message type");
  let offset = 1;
  const name = readString(payload, offset);
  offset = name.next;
  const instruction = readString(payload, offset);
  offset = instruction.next;
  const language = readString(payload, offset);
  offset = language.next;
  const promptCount = readUint322(payload, offset);
  offset += 4;
  if (promptCount > MAX_KEYBOARD_INTERACTIVE_PROMPTS) {
    throw new Error("SSH keyboard-interactive challenge has too many prompts");
  }
  const prompts = [];
  for (let index = 0; index < promptCount; index++) {
    const prompt = readString(payload, offset);
    offset = prompt.next;
    if (prompt.value.length === 0 || offset >= payload.length || payload[offset] > 1) {
      throw new Error("Malformed SSH keyboard-interactive prompt");
    }
    prompts.push({ text: prompt.value, echo: payload[offset] === 1 });
    offset++;
  }
  if (offset !== payload.length) throw new Error("Malformed SSH keyboard-interactive trailing data");
  return { name: name.value, instruction: instruction.value, language: language.value, prompts };
}
function passwordResponsesForChallenge(challenge, password, identity) {
  if (challenge.prompts.length === 0) return [];
  if (challenge.prompts.length === 1 && isSupportedPasswordPrompt(challenge, identity)) {
    return [password];
  }
  throw new Error(`SSH keyboard-interactive challenge is not a supported password prompt (${challenge.prompts.length} prompts)`);
}
function buildKeyboardInteractiveResponse(responses) {
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, responses.length, false);
  return concat2(
    new Uint8Array([SSH_MSG_USERAUTH_INFO_RESPONSE]),
    count,
    ...responses.map(encodeString2)
  );
}
function isSupportedPasswordPrompt(challenge, identity) {
  if (challenge.prompts.length !== 1 || challenge.prompts[0].echo) return false;
  if (challenge.name.trim() || challenge.instruction.trim()) return false;
  const prompt = challenge.prompts[0].text;
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(prompt)) return false;
  const normalized = prompt.trim();
  if (/^(?:password|密码|口令)\s*[:：]$/iu.test(normalized)) return true;
  const match = /^password for (.+)@(.+):$/iu.exec(normalized);
  return match !== null && match[1] === identity.username && match[2].toLowerCase() === identity.host.toLowerCase();
}

// edgessh/src/ssh/auth.ts
var PRIVATE_KEY_CIPHER_KEY_BYTES = {
  "aes128-cbc": 16,
  "aes192-cbc": 24,
  "aes256-cbc": 32,
  "aes128-ctr": 16,
  "aes192-ctr": 24,
  "aes256-ctr": 32
};
var PRIVATE_KEY_CIPHER_BLOCK_BYTES = {
  "aes128-cbc": 16,
  "aes192-cbc": 16,
  "aes256-cbc": 16,
  "aes128-ctr": 16,
  "aes192-ctr": 16,
  "aes256-ctr": 16
};
var UNENCRYPTED_PRIVATE_KEY_BLOCK_BYTES = 8;
var SSH_ED25519 = "ssh-ed25519";
var SSH_RSA = "ssh-rsa";
var ECDSA_SHA2_NISTP256 = "ecdsa-sha2-nistp256";
var ECDSA_SHA2_NISTP384 = "ecdsa-sha2-nistp384";
var ECDSA_SHA2_NISTP521 = "ecdsa-sha2-nistp521";
var ED25519_ALGO = "Ed25519";
var RSA_ALGO = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
var ECDSA_P256_ALGO = { name: "ECDSA", namedCurve: "P-256" };
var ECDSA_P384_ALGO = { name: "ECDSA", namedCurve: "P-384" };
var ECDSA_P521_ALGO = { name: "ECDSA", namedCurve: "P-521" };
var SSHAuth = class {
  static async publicKeyInfo(privateKey, passphrase) {
    const { keyType, publicKeyBlob } = await this.parsePrivateKey(privateKey, passphrase);
    const encode = (bytes) => btoa(String.fromCharCode(...bytes));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", toBufferSource(publicKeyBlob)));
    return { publicKey: `${keyType} ${encode(publicKeyBlob)}`, fingerprint: `SHA256:${encode(hash).replace(/=+$/, "")}` };
  }
  static buildPasswordAuthRequest(username, password) {
    return buildPasswordAuthRequest(username, password);
  }
  static buildKeyboardInteractiveAuthRequest(username) {
    return buildKeyboardInteractiveAuthRequest(username);
  }
  static parseKeyboardInteractiveChallenge(payload) {
    return parseKeyboardInteractiveChallenge(payload);
  }
  static passwordResponsesForChallenge(challenge, password, identity) {
    return passwordResponsesForChallenge(challenge, password, identity);
  }
  static buildKeyboardInteractiveResponse(responses) {
    return buildKeyboardInteractiveResponse(responses);
  }
  static isSupportedPasswordPrompt(challenge, identity) {
    return isSupportedPasswordPrompt(challenge, identity);
  }
  /** Build a signed public-key authentication request (RFC 4252 section 7). */
  static async buildPublicKeyAuthRequest(username, privateKeyPEM, sessionID, serverSigAlgs, passphrase) {
    const { signingKey, publicKeyBlob, keyType, rsaPkcs8 } = await this.parsePrivateKey(privateKeyPEM, passphrase);
    let requestAlgo = keyType;
    let signatureAlgo = keyType;
    if (keyType === SSH_RSA) {
      const chosen = this.selectRsaSigAlgorithm(serverSigAlgs);
      requestAlgo = chosen;
      signatureAlgo = chosen;
    }
    const requestBody = concat(
      new Uint8Array([SSH_MSG_USERAUTH_REQUEST]),
      encodeString(username),
      encodeString("ssh-connection"),
      encodeString("publickey"),
      new Uint8Array([1]),
      // TRUE = has signature
      encodeString(requestAlgo),
      encodeString(publicKeyBlob)
    );
    const dataToSign = concat(encodeString(sessionID), requestBody);
    let rawSignature;
    let signatureBlob;
    if (keyType === SSH_ED25519) {
      rawSignature = new Uint8Array(await crypto.subtle.sign(ED25519_ALGO, signingKey, toBufferSource(dataToSign)));
      signatureBlob = concat(
        encodeString(SSH_ED25519),
        encodeString(rawSignature)
      );
    } else if (keyType === SSH_RSA) {
      const hash = signatureAlgo === "rsa-sha2-512" ? "SHA-512" : "SHA-256";
      let sigKey = signingKey;
      if (hash !== "SHA-256" && rsaPkcs8) {
        sigKey = await crypto.subtle.importKey(
          "pkcs8",
          toBufferSource(rsaPkcs8),
          { name: "RSASSA-PKCS1-v1_5", hash },
          false,
          ["sign"]
        );
      }
      rawSignature = new Uint8Array(
        await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5", hash }, sigKey, toBufferSource(dataToSign))
      );
      signatureBlob = concat(
        encodeString(signatureAlgo),
        encodeString(rawSignature)
      );
    } else if (keyType.startsWith("ecdsa-sha2-")) {
      const hash = this.ecdsaHashForCurve(keyType);
      const sigBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "ECDSA", hash },
        signingKey,
        toBufferSource(dataToSign)
      ));
      const sshSignature = this.ecdsaWebCryptoToSSH(sigBytes, this.ecdsaCoordBytes(keyType));
      signatureBlob = concat(
        encodeString(keyType),
        encodeString(sshSignature)
      );
    } else {
      throw new Error(`Unsupported key type: ${keyType}`);
    }
    return concat(requestBody, encodeString(signatureBlob));
  }
  static selectRsaSigAlgorithm(serverSigAlgs) {
    const localOrder = ["rsa-sha2-512", "rsa-sha2-256"];
    if (!serverSigAlgs || serverSigAlgs.length === 0) {
      return "rsa-sha2-256";
    }
    const serverSet = new Set(serverSigAlgs);
    for (const algo of localOrder) {
      if (serverSet.has(algo)) return algo;
    }
    throw new Error(
      `no_supported_rsa_signature_algorithm: server=[${serverSigAlgs.join(",")}] local=[${localOrder.join(",")}]`
    );
  }
  static ecdsaHashForCurve(keyType) {
    switch (keyType) {
      case ECDSA_SHA2_NISTP256:
        return "SHA-256";
      case ECDSA_SHA2_NISTP384:
        return "SHA-384";
      case ECDSA_SHA2_NISTP521:
        return "SHA-512";
    }
    throw new Error(`unsupported ECDSA key type: ${keyType}`);
  }
  static ecdsaCoordBytes(keyType) {
    switch (keyType) {
      case ECDSA_SHA2_NISTP256:
        return 32;
      case ECDSA_SHA2_NISTP384:
        return 48;
      case ECDSA_SHA2_NISTP521:
        return 66;
    }
    throw new Error(`unsupported ECDSA key type: ${keyType}`);
  }
  static ecdsaWebCryptoToSSH(sigBytes, coordBytes) {
    if (sigBytes.length < 2) throw new Error("ECDSA signature is too short");
    if (sigBytes.length === coordBytes * 2) {
      const r = sigBytes.subarray(0, coordBytes);
      const s = sigBytes.subarray(coordBytes);
      return concat(this.sshMPInt(r), this.sshMPInt(s));
    }
    if (sigBytes[0] === 48) return this.convertECDSADERToSSH(sigBytes);
    throw new Error(`Invalid ECDSA signature length: expected ${coordBytes * 2}; received ${sigBytes.length}`);
  }
  /**
   * Parse an OpenSSH private key and detect its type.
   */
  static async parsePrivateKey(pem, passphrase) {
    const match = /^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\s]+)\r?\n-----END OPENSSH PRIVATE KEY-----$/.exec(pem.trim());
    if (!match) throw new Error("Unsupported private key format; only OpenSSH keys are accepted");
    const b64 = match[1].replace(/\s+/g, "");
    if (b64.length === 0 || b64.length % 4 !== 0) throw new Error("Malformed OpenSSH private key Base64 data");
    let raw;
    try {
      const binary = atob(b64);
      raw = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      const canonical = btoa(binary);
      if (canonical !== b64) throw new Error("non-canonical Base64");
    } catch {
      throw new Error("Malformed OpenSSH private key Base64 data");
    }
    const magic = "openssh-key-v1\0";
    const magicBytes = new TextEncoder().encode(magic);
    if (raw.length < magicBytes.length) {
      throw new Error("Private key data is too short");
    }
    for (let i = 0; i < magicBytes.length; i++) {
      if (raw[i] !== magicBytes[i]) {
        throw new Error("Unsupported private key format; only OpenSSH keys are accepted");
      }
    }
    let offset = magicBytes.length;
    if (offset + 4 > raw.length) throw new Error("Malformed private key cipher length");
    const cipherLen = readUint32(raw, offset);
    offset += 4;
    if (offset + cipherLen > raw.length) throw new Error("Malformed private key cipher field");
    const cipher = this.decodeText(raw.slice(offset, offset + cipherLen), "private key cipher");
    offset += cipherLen;
    if (offset + 4 > raw.length) throw new Error("Malformed private key KDF length");
    const kdfLen = readUint32(raw, offset);
    offset += 4;
    if (offset + kdfLen > raw.length) throw new Error("Malformed private key KDF field");
    const kdf = this.decodeText(raw.slice(offset, offset + kdfLen), "private key KDF");
    offset += kdfLen;
    if (offset + 4 > raw.length) throw new Error("Malformed private key KDF options length");
    const kdfOptLen = readUint32(raw, offset);
    offset += 4;
    if (offset + kdfOptLen > raw.length) throw new Error("Malformed private key KDF options");
    const kdfOptions = raw.slice(offset, offset + kdfOptLen);
    offset += kdfOptLen;
    const encrypted = cipher !== "none";
    const blockSize = encrypted ? PRIVATE_KEY_CIPHER_BLOCK_BYTES[cipher] : UNENCRYPTED_PRIVATE_KEY_BLOCK_BYTES;
    if (encrypted) {
      if (!(cipher in PRIVATE_KEY_CIPHER_KEY_BYTES)) {
        throw new Error(`Unsupported private key cipher "${cipher}"`);
      }
      if (kdf !== "bcrypt") {
        throw new Error(`Unsupported private key KDF "${kdf}"; only bcrypt is supported`);
      }
    } else {
      if (kdf !== "none") throw new Error("Malformed unencrypted private key: KDF must be none");
      if (kdfOptLen !== 0) throw new Error("Malformed unencrypted private key: KDF options must be empty");
    }
    if (offset + 4 > raw.length) throw new Error("Malformed private key count");
    const numKeys = readUint32(raw, offset);
    offset += 4;
    if (numKeys !== 1) throw new Error("Only single-key files are supported");
    if (offset + 4 > raw.length) throw new Error("Malformed public key section length");
    const pubSecLen = readUint32(raw, offset);
    offset += 4;
    if (offset + pubSecLen > raw.length) throw new Error("Malformed public key section");
    const publicKeyBlob = raw.slice(offset, offset + pubSecLen);
    offset += pubSecLen;
    if (offset + 4 > raw.length) throw new Error("Malformed private key section length");
    const privSecLen = readUint32(raw, offset);
    offset += 4;
    if (offset + privSecLen > raw.length) throw new Error("Malformed private key section");
    const privSection = raw.slice(offset, offset + privSecLen);
    offset += privSecLen;
    if (offset !== raw.length) throw new Error("Trailing data after private key section");
    const privateBytes = encrypted ? await this.decryptOpenSSHPrivateSection(privSection, cipher, kdfOptions, passphrase) : privSection;
    let po = 0;
    if (privateBytes.length < 8) throw new Error("Malformed private key check integers");
    const checkint1 = readUint32(privateBytes, po);
    po += 4;
    const checkint2 = readUint32(privateBytes, po);
    po += 4;
    if (checkint1 !== checkint2) {
      throw new Error(encrypted ? "Incorrect private key passphrase" : "Private key check integers do not match");
    }
    if (po + 4 > privateBytes.length) throw new Error("Malformed private key type length");
    const ktLen = readUint32(privateBytes, po);
    po += 4;
    if (po + ktLen > privateBytes.length) throw new Error("Malformed private key type");
    const keyType = this.decodeText(privateBytes.slice(po, po + ktLen), "private key type");
    po += ktLen;
    if (keyType === SSH_ED25519) {
      return this.parseEd25519Key(privateBytes, po, publicKeyBlob, blockSize);
    } else if (keyType === SSH_RSA) {
      return this.parseRSAKey(privateBytes, po, publicKeyBlob, blockSize);
    } else if (keyType.startsWith("ecdsa-sha2-")) {
      return this.parseECDSAKey(privateBytes, po, keyType, publicKeyBlob, blockSize);
    } else {
      throw new Error(`Unsupported key type: ${keyType}`);
    }
  }
  /**
   * 解密 OpenSSH 新格式私钥的私钥段。
   *
   * kdfoptions 形如 `string salt; uint32 rounds;`（现已限定 bcrypt）。派生出
   * 的字节流前 `keyBytes` 字节是加密密钥、随后 16 字节是 IV。
   *
   * 注意这里刻意不使用 WebCrypto 的 AES-CBC：OpenSSH 使用递增计数器填充
   * （1,2,3,...,N）而非 PKCS#7，WebCrypto 会校验失败并直接抛错。
   */
  static async decryptOpenSSHPrivateSection(ciphertext, cipher, kdfOptions, passphrase) {
    if (!passphrase) {
      throw new Error("This private key is encrypted; please provide its passphrase");
    }
    const keyBytes = PRIVATE_KEY_CIPHER_KEY_BYTES[cipher];
    if (!keyBytes) throw new Error(`Unsupported private key cipher "${cipher}"`);
    if (cipher.endsWith("-cbc") && ciphertext.length % 16 !== 0) {
      throw new Error("Encrypted private key section is not block aligned");
    }
    if (kdfOptions.length < 8) throw new Error("Malformed bcrypt KDF options");
    const saltLen = readUint32(kdfOptions, 0);
    if (saltLen === 0 || kdfOptions.length !== 4 + saltLen + 4) {
      throw new Error("Malformed bcrypt salt");
    }
    const salt = kdfOptions.slice(4, 4 + saltLen);
    const rounds = readUint32(kdfOptions, 4 + saltLen);
    const derived = await bcryptPbkdf(passphrase, salt, keyBytes + 16, rounds);
    const key = derived.slice(0, keyBytes);
    const iv = derived.slice(keyBytes, keyBytes + 16);
    if (cipher.endsWith("-ctr")) {
      const ctr = new aes.ModeOfOperation.ctr(key, new aes.Counter(iv));
      return new Uint8Array(ctr.decrypt(ciphertext));
    }
    const cbc = new aes.ModeOfOperation.cbc(key, iv);
    return new Uint8Array(cbc.decrypt(ciphertext));
  }
  /**
   * Parse Ed25519 private key from OpenSSH format.
   */
  static async parseEd25519Key(privSection, offset, outerPublicKeyBlob, blockSize) {
    let po = offset;
    if (po + 4 > privSection.length) throw new Error("Malformed public key length");
    const pubKeyLen = readUint32(privSection, po);
    po += 4;
    if (po + pubKeyLen > privSection.length) throw new Error("Malformed public key");
    const pubKeyRaw = privSection.slice(po, po + pubKeyLen);
    po += pubKeyLen;
    if (pubKeyRaw.length !== 32) throw new Error("Malformed Ed25519 public key length");
    if (po + 4 > privSection.length) throw new Error("Malformed private key length");
    const privKeyLen = readUint32(privSection, po);
    po += 4;
    if (po + privKeyLen > privSection.length) throw new Error("Malformed private key");
    const privKeyRaw = privSection.slice(po, po + privKeyLen);
    po += privKeyLen;
    if (privKeyRaw.length !== 64) throw new Error("Malformed Ed25519 private key length");
    if (!this.bytesEqual(pubKeyRaw, privKeyRaw.subarray(32))) {
      throw new Error("Ed25519 private key public suffix does not match its public key");
    }
    this.validateEd25519PublicBlob(outerPublicKeyBlob, pubKeyRaw);
    this.validatePrivateSectionTail(privSection, po, blockSize);
    const seed = privKeyRaw.slice(0, 32);
    const pkcs8 = this.buildEd25519PKCS8(seed);
    const signingKey = await crypto.subtle.importKey(
      "pkcs8",
      toBufferSource(pkcs8),
      { name: ED25519_ALGO },
      false,
      ["sign"]
    );
    const probe = new Uint8Array([67, 70, 87, 83]);
    const probeSignature = await crypto.subtle.sign(ED25519_ALGO, signingKey, toBufferSource(probe));
    const publicKey = await crypto.subtle.importKey("raw", toBufferSource(pubKeyRaw), { name: ED25519_ALGO }, false, ["verify"]);
    if (!await crypto.subtle.verify(ED25519_ALGO, publicKey, probeSignature, toBufferSource(probe))) {
      throw new Error("Ed25519 private seed does not match its public key");
    }
    return { signingKey, publicKeyBlob: outerPublicKeyBlob, keyType: SSH_ED25519 };
  }
  /**
   * Parse RSA private key from OpenSSH format.
   */
  static async parseRSAKey(privSection, offset, outerPublicKeyBlob, blockSize) {
    let po = offset;
    const readMPINT = (name) => {
      const field = this.readPositiveMPInt(privSection, po, `RSA ${name}`);
      po = field.offset;
      return field.value;
    };
    const n = readMPINT("modulus");
    const e = readMPINT("public exponent");
    const d = readMPINT("private exponent");
    const iqmp = readMPINT("coefficient");
    const p = readMPINT("prime p");
    const q = readMPINT("prime q");
    this.validateRSAPublicBlob(outerPublicKeyBlob, e, n);
    this.validateRSAComponents(n, e, d, iqmp, p, q);
    this.validatePrivateSectionTail(privSection, po, blockSize);
    const pkcs8 = this.buildRSAPKCS8(n, e, d, p, q, iqmp);
    const signingKey = await crypto.subtle.importKey(
      "pkcs8",
      toBufferSource(pkcs8),
      RSA_ALGO,
      false,
      ["sign"]
    );
    return { signingKey, rsaPkcs8: pkcs8, publicKeyBlob: outerPublicKeyBlob, keyType: SSH_RSA };
  }
  /**
   * Parse ECDSA private key from OpenSSH format.
   */
  static async parseECDSAKey(privSection, offset, keyType, outerPublicKeyBlob, blockSize) {
    let po = offset;
    let namedCurve;
    let algo;
    if (keyType === ECDSA_SHA2_NISTP256) {
      namedCurve = "P-256";
      algo = ECDSA_P256_ALGO;
    } else if (keyType === ECDSA_SHA2_NISTP384) {
      namedCurve = "P-384";
      algo = ECDSA_P384_ALGO;
    } else if (keyType === ECDSA_SHA2_NISTP521) {
      namedCurve = "P-521";
      algo = ECDSA_P521_ALGO;
    } else {
      throw new Error(`Unsupported ECDSA curve: ${keyType}`);
    }
    if (po + 4 > privSection.length) throw new Error("Malformed private key curve length");
    const curveLen = readUint32(privSection, po);
    po += 4;
    if (po + curveLen > privSection.length) throw new Error("Malformed private key curve");
    const curve = this.decodeText(privSection.slice(po, po + curveLen), "private key curve");
    po += curveLen;
    const expectedCurve = namedCurve.replace("P-", "nistp");
    if (curve !== expectedCurve) {
      throw new Error(`Curve mismatch: expected ${expectedCurve}; received ${curve}`);
    }
    if (po + 4 > privSection.length) throw new Error("Malformed public key length");
    const pubKeyLen = readUint32(privSection, po);
    po += 4;
    if (po + pubKeyLen > privSection.length) throw new Error("Malformed public key");
    const pubKeyRaw = privSection.slice(po, po + pubKeyLen);
    po += pubKeyLen;
    if (po + 4 > privSection.length) throw new Error("Malformed private key length");
    const scalar = this.readPositiveMPInt(privSection, po, "ECDSA private scalar");
    po = scalar.offset;
    const coordBytes = this.ecdsaCoordBytes(keyType);
    if (scalar.value.length > coordBytes) throw new Error("Malformed ECDSA private scalar length");
    const privKeyRaw = new Uint8Array(coordBytes);
    privKeyRaw.set(scalar.value, coordBytes - scalar.value.length);
    if (pubKeyRaw.length !== 1 + coordBytes * 2 || pubKeyRaw[0] !== 4) {
      throw new Error("Malformed ECDSA public key point");
    }
    this.validateECDSAPublicBlob(outerPublicKeyBlob, keyType, curve, pubKeyRaw);
    this.validatePrivateSectionTail(privSection, po, blockSize);
    const pkcs8 = this.buildECDSAPKCS8(namedCurve, privKeyRaw);
    const signingKey = await crypto.subtle.importKey(
      "pkcs8",
      toBufferSource(pkcs8),
      algo,
      false,
      ["sign"]
    );
    const publicKey = await crypto.subtle.importKey("raw", toBufferSource(pubKeyRaw), algo, false, ["verify"]);
    const probe = new Uint8Array([67, 70, 87, 83]);
    const probeSignature = await crypto.subtle.sign(
      { name: "ECDSA", hash: this.ecdsaHashForCurve(keyType) },
      signingKey,
      toBufferSource(probe)
    );
    if (!await crypto.subtle.verify(
      { name: "ECDSA", hash: this.ecdsaHashForCurve(keyType) },
      publicKey,
      probeSignature,
      toBufferSource(probe)
    )) throw new Error("ECDSA private scalar does not match its public key");
    return { signingKey, publicKeyBlob: outerPublicKeyBlob, keyType };
  }
  static validateEd25519PublicBlob(blob, publicKey) {
    let offset = 0;
    const type = this.readSSHString(blob, offset, "Ed25519 public key type");
    offset = type.offset;
    const key = this.readSSHString(blob, offset, "Ed25519 public key");
    offset = key.offset;
    if (this.decodeText(type.value, "Ed25519 public key type") !== SSH_ED25519) {
      throw new Error("Ed25519 outer public key type does not match private key");
    }
    if (offset !== blob.length) throw new Error("Trailing data in Ed25519 public key blob");
    if (key.value.length !== 32 || !this.bytesEqual(key.value, publicKey)) {
      throw new Error("Ed25519 outer public key does not match private key");
    }
  }
  static validateRSAPublicBlob(blob, exponent, modulus) {
    let offset = 0;
    const type = this.readSSHString(blob, offset, "RSA public key type");
    offset = type.offset;
    if (this.decodeText(type.value, "RSA public key type") !== SSH_RSA) {
      throw new Error("RSA outer public key type does not match private key");
    }
    const outerExponent = this.readPositiveMPInt(blob, offset, "RSA outer public exponent");
    offset = outerExponent.offset;
    const outerModulus = this.readPositiveMPInt(blob, offset, "RSA outer modulus");
    offset = outerModulus.offset;
    if (offset !== blob.length) throw new Error("Trailing data in RSA public key blob");
    if (!this.bytesEqual(outerExponent.value, exponent) || !this.bytesEqual(outerModulus.value, modulus)) {
      throw new Error("RSA outer public key does not match private key");
    }
  }
  static validateECDSAPublicBlob(blob, keyType, curve, publicKey) {
    let offset = 0;
    const outerType = this.readSSHString(blob, offset, "ECDSA public key type");
    offset = outerType.offset;
    const outerCurve = this.readSSHString(blob, offset, "ECDSA public key curve");
    offset = outerCurve.offset;
    const outerKey = this.readSSHString(blob, offset, "ECDSA public key point");
    offset = outerKey.offset;
    if (offset !== blob.length) throw new Error("Trailing data in ECDSA public key blob");
    if (this.decodeText(outerType.value, "ECDSA public key type") !== keyType || this.decodeText(outerCurve.value, "ECDSA public key curve") !== curve || !this.bytesEqual(outerKey.value, publicKey)) {
      throw new Error("ECDSA outer public key does not match private key");
    }
  }
  static validatePrivateSectionTail(section, offset, blockSize) {
    const comment = this.readSSHString(section, offset, "private key comment");
    const paddingLength = section.length - comment.offset;
    if (section.length % blockSize !== 0 || paddingLength > blockSize) {
      throw new Error("Malformed OpenSSH private key padding");
    }
    for (let i = 0; i < paddingLength; i++) {
      if (section[comment.offset + i] !== i + 1) {
        throw new Error("Malformed OpenSSH private key padding");
      }
    }
  }
  static readSSHString(data, offset, label) {
    if (offset + 4 > data.length) throw new Error(`Malformed ${label} length`);
    const length = readUint32(data, offset);
    offset += 4;
    if (offset + length > data.length) throw new Error(`Malformed ${label} data`);
    return { value: data.slice(offset, offset + length), offset: offset + length };
  }
  static readPositiveMPInt(data, offset, label) {
    const field = this.readSSHString(data, offset, label);
    const value = field.value;
    if (value.length === 0 || (value[0] & 128) !== 0) {
      throw new Error(`Malformed ${label}: expected a positive MPINT`);
    }
    if (value[0] === 0) {
      if (value.length === 1 || (value[1] & 128) === 0) {
        throw new Error(`Malformed ${label}: non-canonical MPINT`);
      }
      return { value: value.slice(1), offset: field.offset };
    }
    return field;
  }
  static decodeText(data, label) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Error(`Malformed ${label}: invalid UTF-8`);
    }
  }
  static bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
    return difference === 0;
  }
  static validateRSAComponents(n, e, d, iqmp, p, q) {
    const toBigInt = (bytes) => {
      let value = 0n;
      for (const byte of bytes) value = value << 8n | BigInt(byte);
      return value;
    };
    const modulus = toBigInt(n);
    const exponent = toBigInt(e);
    const privateExponent = toBigInt(d);
    const primeP = toBigInt(p);
    const primeQ = toBigInt(q);
    const coefficient = toBigInt(iqmp);
    if (primeP <= 2n || primeQ <= 2n || modulus !== primeP * primeQ) throw new Error("RSA private factors do not match the modulus");
    if (exponent < 3n || (exponent & 1n) === 0n || privateExponent < 1n) throw new Error("Malformed RSA exponents");
    if (coefficient * primeQ % primeP !== 1n) throw new Error("RSA CRT coefficient does not match the private factors");
    const pMinus1 = primeP - 1n;
    const qMinus1 = primeQ - 1n;
    if (privateExponent * exponent % pMinus1 !== 1n || privateExponent * exponent % qMinus1 !== 1n) {
      throw new Error("RSA private exponent does not match the public exponent");
    }
  }
  /**
   * Build PKCS#8 DER format for Ed25519 seed.
   */
  static buildEd25519PKCS8(seed) {
    const oid = new Uint8Array([6, 3, 43, 101, 112]);
    const seedOctet = new Uint8Array([4, seed.length, ...seed]);
    const innerOctet = new Uint8Array([4, seedOctet.length, ...seedOctet]);
    const algoSeq = new Uint8Array([48, oid.length, ...oid]);
    const version = new Uint8Array([2, 1, 0]);
    const totalLen = version.length + algoSeq.length + innerOctet.length;
    return new Uint8Array([48, totalLen, ...version, ...algoSeq, ...innerOctet]);
  }
  /**
   * Build PKCS#8 DER format for RSA private key.
   */
  static buildRSAPKCS8(n, e, d, p, q, iqmp) {
    const pkcs1 = this.buildRSAPKCS1(n, e, d, p, q, iqmp);
    const rsaOid = new Uint8Array([6, 9, 42, 134, 72, 134, 247, 13, 1, 1, 1]);
    const nullParam = new Uint8Array([5, 0]);
    const algoSeq = this.buildDERSequence(concat(rsaOid, nullParam));
    const version = new Uint8Array([2, 1, 0]);
    const privKeyOctet = this.buildDEROctetString(pkcs1);
    return this.buildDERSequence(concat(version, algoSeq, privKeyOctet));
  }
  /**
   * Build PKCS#1 RSAPrivateKey DER format.
   */
  static buildRSAPKCS1(n, e, d, p, q, iqmp) {
    const version = this.buildDERInteger(new Uint8Array([0]));
    const modulus = this.buildDERInteger(n);
    const publicExp = this.buildDERInteger(e);
    const privateExp = this.buildDERInteger(d);
    const prime1 = this.buildDERInteger(p);
    const prime2 = this.buildDERInteger(q);
    const pMinus1 = this.bigIntSubtract(p, new Uint8Array([1]));
    const qMinus1 = this.bigIntSubtract(q, new Uint8Array([1]));
    const exponent1 = this.buildDERInteger(this.bigIntMod(d, pMinus1));
    const exponent2 = this.buildDERInteger(this.bigIntMod(d, qMinus1));
    const coefficient = this.buildDERInteger(iqmp);
    return this.buildDERSequence(
      concat(version, modulus, publicExp, privateExp, prime1, prime2, exponent1, exponent2, coefficient)
    );
  }
  /**
   * Build PKCS#8 DER format for ECDSA private key.
   */
  static buildECDSAPKCS8(namedCurve, privateKey) {
    let curveOid;
    if (namedCurve === "P-256") {
      curveOid = new Uint8Array([6, 8, 42, 134, 72, 206, 61, 3, 1, 7]);
    } else if (namedCurve === "P-384") {
      curveOid = new Uint8Array([6, 5, 43, 129, 4, 0, 34]);
    } else if (namedCurve === "P-521") {
      curveOid = new Uint8Array([6, 5, 43, 129, 4, 0, 35]);
    } else {
      throw new Error(`Unsupported curve: ${namedCurve}`);
    }
    const ecVersion = this.buildDERInteger(new Uint8Array([1]));
    const ecPrivKeyOctet = this.buildDEROctetString(privateKey);
    const parameters = new Uint8Array([160, curveOid.length, ...curveOid]);
    const ecPrivateKey = this.buildDERSequence(concat(ecVersion, ecPrivKeyOctet, parameters));
    const ecOid = new Uint8Array([6, 7, 42, 134, 72, 206, 61, 2, 1]);
    const algoSeq = this.buildDERSequence(concat(ecOid, curveOid));
    const pkcs8Version = this.buildDERInteger(new Uint8Array([0]));
    const privateKeyOctet = this.buildDEROctetString(ecPrivateKey);
    return this.buildDERSequence(concat(pkcs8Version, algoSeq, privateKeyOctet));
  }
  /**
   * Build DER INTEGER.
   */
  static buildDERInteger(value) {
    let data = value;
    if (data.length > 0 && (data[0] & 128) !== 0) {
      data = concat(new Uint8Array([0]), data);
    }
    while (data.length > 1 && data[0] === 0 && data[1] === 0) {
      data = data.slice(1);
    }
    return concat(
      new Uint8Array([2]),
      this.encodeDERLength(data.length),
      data
    );
  }
  /**
   * Build DER OCTET STRING.
   */
  static buildDEROctetString(data) {
    return concat(
      new Uint8Array([4]),
      this.encodeDERLength(data.length),
      data
    );
  }
  /**
   * Build DER SEQUENCE.
   */
  static buildDERSequence(data) {
    return concat(
      new Uint8Array([48]),
      this.encodeDERLength(data.length),
      data
    );
  }
  /**
   * Encode DER length.
   */
  static encodeDERLength(length) {
    if (length < 128) {
      return new Uint8Array([length]);
    } else if (length < 256) {
      return new Uint8Array([129, length]);
    } else if (length < 65536) {
      return new Uint8Array([130, length >> 8 & 255, length & 255]);
    } else {
      throw new Error("DER length is out of range");
    }
  }
  /**
   * Convert ECDSA DER signature to SSH format (r || s).
   */
  static convertECDSADERToSSH(derSignature) {
    let offset = 0;
    if (derSignature.length < 8 || derSignature[offset] !== 48) throw new Error("Invalid DER signature");
    offset++;
    const sequence = this.readDERLength(derSignature, offset);
    offset = sequence.offset;
    if (sequence.length !== derSignature.length - offset) throw new Error("Invalid DER signature length");
    if (derSignature[offset] !== 2) throw new Error("Invalid DER signature");
    offset++;
    const rLength = this.readDERLength(derSignature, offset);
    offset = rLength.offset;
    if (rLength.length === 0 || rLength.length > derSignature.length - offset) throw new Error("Invalid DER signature integer");
    const r = derSignature.slice(offset, offset + rLength.length);
    offset += rLength.length;
    if (derSignature[offset] !== 2) throw new Error("Invalid DER signature");
    offset++;
    const sLength = this.readDERLength(derSignature, offset);
    offset = sLength.offset;
    if (sLength.length === 0 || sLength.length !== derSignature.length - offset) throw new Error("Invalid DER signature integer");
    const s = derSignature.slice(offset, offset + sLength.length);
    for (const integer of [r, s]) {
      if ((integer[0] & 128) !== 0 || integer.length > 1 && integer[0] === 0 && (integer[1] & 128) === 0) {
        throw new Error("Invalid DER signature integer encoding");
      }
    }
    return concat(this.sshMPInt(r), this.sshMPInt(s));
  }
  static readDERLength(data, offset) {
    if (offset >= data.length) throw new Error("Invalid DER length");
    const first = data[offset++];
    if (first < 128) return { length: first, offset };
    const bytes = first & 127;
    if (bytes === 0 || bytes > 4 || offset + bytes > data.length || data[offset] === 0) throw new Error("Invalid DER length");
    let length = 0;
    for (let index = 0; index < bytes; index++) length = length * 256 + data[offset + index];
    if (length < 128 || !Number.isSafeInteger(length)) throw new Error("Invalid DER length");
    return { length, offset: offset + bytes };
  }
  /**
   * Encode MPINT in SSH format.
   */
  static sshMPInt(value) {
    let start = 0;
    while (start < value.length - 1 && value[start] === 0) {
      start++;
    }
    const significant = value.subarray(start);
    const needsLeadingZero = significant.length > 0 && (significant[0] & 128) !== 0;
    const data = needsLeadingZero ? concat(new Uint8Array([0]), significant) : significant;
    return encodeString(data);
  }
  /**
   * Subtract two big integers (big-endian).
   */
  static bigIntSubtract(a, b) {
    const result = new Uint8Array(a.length);
    let borrow = 0;
    for (let i = a.length - 1; i >= 0; i--) {
      const aByte = a[i];
      const bByte = i >= a.length - b.length ? b[b.length - (a.length - i)] : 0;
      let diff = aByte - bByte - borrow;
      if (diff < 0) {
        diff += 256;
        borrow = 1;
      } else {
        borrow = 0;
      }
      result[i] = diff;
    }
    let start = 0;
    while (start < result.length - 1 && result[start] === 0) {
      start++;
    }
    return result.slice(start);
  }
  /**
   * Calculate a mod m for big integers.
   */
  static bigIntMod(a, m) {
    const toBigInt = (bytes) => {
      let n = 0n;
      for (const b of bytes) n = n << 8n | BigInt(b);
      return n;
    };
    const r = toBigInt(a) % toBigInt(m);
    const hex = r.toString(16).padStart(2, "0");
    const padded = hex.length % 2 ? "0" + hex : hex;
    const out = new Uint8Array(padded.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
};

// edgessh/src/ssh/channel.ts
var SESSION_FIELD = encodeString("session");
var PTY_REQ_FIELD = encodeString("pty-req");
var SHELL_FIELD = encodeString("shell");
var EXEC_FIELD = encodeString("exec");
var SUBSYSTEM_FIELD = encodeString("subsystem");
var WINDOW_CHANGE_FIELD = encodeString("window-change");
var EMPTY_TERMINAL_MODES_FIELD = encodeString(new Uint8Array([0]));
var UINT32_MAX = 4294967295;
var DEFAULT_WINDOW_SIZE = 2 * 1024 * 1024;
var DEFAULT_MAX_PACKET_SIZE = 32 * 1024;
function writeBytes(target, offset, source) {
  target.set(source, offset);
  return offset + source.length;
}
var SSHChannel = class {
  localChannelID = 0;
  remoteChannelID = 0;
  localWindowSize = DEFAULT_WINDOW_SIZE;
  remoteWindowSize = 0;
  remoteMaxPacketSize = DEFAULT_MAX_PACKET_SIZE;
  consumedSinceWindowAdjust = 0;
  eofReceived = false;
  eofSent = false;
  closeSent = false;
  closeReceived = false;
  openConfirmed = false;
  isClosed() {
    return this.closeSent && this.closeReceived;
  }
  getLocalChannelID() {
    return this.localChannelID;
  }
  getRemoteChannelID() {
    if (!this.openConfirmed) throw new Error("Channel is not open");
    return this.remoteChannelID;
  }
  isOpen() {
    return this.openConfirmed && !this.closeReceived;
  }
  hasSentClose() {
    return this.closeSent;
  }
  buildOpenSession(channelID = 0) {
    this.localChannelID = channelID;
    const payload = new Uint8Array(1 + SESSION_FIELD.length + 12);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_OPEN;
    offset = writeBytes(payload, offset, SESSION_FIELD);
    writeUint32(payload, offset, this.localChannelID);
    offset += 4;
    writeUint32(payload, offset, DEFAULT_WINDOW_SIZE);
    offset += 4;
    writeUint32(payload, offset, DEFAULT_MAX_PACKET_SIZE);
    return payload;
  }
  buildOpenDirectTCPIP(channelID, host, port) {
    this.localChannelID = channelID;
    const fields = [encodeString("direct-tcpip"), encodeString(host), encodeString("127.0.0.1")];
    const payload = new Uint8Array(1 + fields[0].length + 12 + fields[1].length + 4 + fields[2].length + 4);
    payload[0] = SSH_MSG_CHANNEL_OPEN;
    let offset = writeBytes(payload, 1, fields[0]);
    for (const value of [channelID, DEFAULT_WINDOW_SIZE, DEFAULT_MAX_PACKET_SIZE]) {
      writeUint32(payload, offset, value);
      offset += 4;
    }
    offset = writeBytes(payload, offset, fields[1]);
    writeUint32(payload, offset, port);
    offset += 4;
    offset = writeBytes(payload, offset, fields[2]);
    writeUint32(payload, offset, 0);
    return payload;
  }
  handleOpenConfirmation(payload) {
    if (payload.length !== 17) throw new Error("Malformed channel open confirmation");
    if (readUint32(payload, 1) !== this.localChannelID) throw new Error("Channel confirmation has an unexpected recipient");
    if (this.openConfirmed) throw new Error("Duplicate channel open confirmation");
    let offset = 1;
    offset += 4;
    this.remoteChannelID = readUint32(payload, offset);
    offset += 4;
    this.remoteWindowSize = readUint32(payload, offset);
    offset += 4;
    const serverMaxPacket = readUint32(payload, offset);
    if (serverMaxPacket === 0) throw new Error("Channel maximum packet size must be positive");
    this.remoteMaxPacketSize = serverMaxPacket;
    this.openConfirmed = true;
  }
  handleOpenFailure(payload) {
    if (payload.length < 17 || readUint32(payload, 1) !== this.localChannelID) {
      throw new Error("Malformed channel open failure");
    }
    let offset = 9;
    for (let index = 0; index < 2; index++) {
      if (offset + 4 > payload.length) throw new Error("Malformed channel open failure");
      const length = readUint32(payload, offset);
      offset += 4;
      if (length > payload.length - offset) throw new Error("Malformed channel open failure");
      offset += length;
    }
    if (offset !== payload.length) throw new Error("Malformed channel open failure");
  }
  buildPTYRequest(cols, rows, terminal = "xterm-256color") {
    const terminalField = encodeString(terminal);
    const payload = new Uint8Array(
      1 + 4 + PTY_REQ_FIELD.length + 1 + terminalField.length + 16 + EMPTY_TERMINAL_MODES_FIELD.length
    );
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, PTY_REQ_FIELD);
    payload[offset++] = 1;
    offset = writeBytes(payload, offset, terminalField);
    writeUint32(payload, offset, cols);
    offset += 4;
    writeUint32(payload, offset, rows);
    offset += 4;
    writeUint32(payload, offset, 0);
    offset += 4;
    writeUint32(payload, offset, 0);
    offset += 4;
    writeBytes(payload, offset, EMPTY_TERMINAL_MODES_FIELD);
    return payload;
  }
  buildShellRequest() {
    const payload = new Uint8Array(1 + 4 + SHELL_FIELD.length + 1);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, SHELL_FIELD);
    payload[offset] = 1;
    return payload;
  }
  buildExecRequest(command) {
    const commandBytes = new TextEncoder().encode(command);
    if (commandBytes.length === 0 || commandBytes.length > 4096 || /[\0\r\n]/.test(command)) {
      throw new Error("Invalid SSH exec command");
    }
    const commandField = encodeString(commandBytes);
    const payload = new Uint8Array(1 + 4 + EXEC_FIELD.length + 1 + commandField.length);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.getRemoteChannelID());
    offset += 4;
    offset = writeBytes(payload, offset, EXEC_FIELD);
    payload[offset++] = 1;
    writeBytes(payload, offset, commandField);
    return payload;
  }
  buildSubsystemRequest(subsystem) {
    if (!/^[A-Za-z0-9@._+-]{1,64}$/.test(subsystem)) throw new Error("Invalid SSH subsystem name");
    const subsystemField = encodeString(subsystem);
    const payload = new Uint8Array(1 + 4 + SUBSYSTEM_FIELD.length + 1 + subsystemField.length);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.getRemoteChannelID());
    offset += 4;
    offset = writeBytes(payload, offset, SUBSYSTEM_FIELD);
    payload[offset++] = 1;
    writeBytes(payload, offset, subsystemField);
    return payload;
  }
  buildClose() {
    if (this.closeSent) throw new Error("Channel close was already sent");
    this.closeSent = true;
    const payload = new Uint8Array(5);
    payload[0] = SSH_MSG_CHANNEL_CLOSE;
    writeUint32(payload, 1, this.remoteChannelID);
    return payload;
  }
  buildEof() {
    if (this.eofSent) throw new Error("Channel EOF was already sent");
    this.eofSent = true;
    const payload = new Uint8Array(5);
    payload[0] = SSH_MSG_CHANNEL_EOF;
    writeUint32(payload, 1, this.getRemoteChannelID());
    return payload;
  }
  takeChannelDataChunk(data, offset = 0) {
    const bytesAvailable = data.length - offset;
    if (bytesAvailable <= 0) {
      return null;
    }
    const bytesToSend = Math.min(bytesAvailable, this.remoteMaxPacketSize, this.remoteWindowSize);
    if (bytesToSend <= 0) {
      return null;
    }
    this.remoteWindowSize -= bytesToSend;
    return {
      source: data,
      sourceOffset: offset,
      bytesConsumed: bytesToSend,
      payloadLength: 9 + bytesToSend
    };
  }
  writeChannelDataPayload(target, offset, source, sourceOffset, sourceLength) {
    target[offset] = SSH_MSG_CHANNEL_DATA;
    writeUint32(target, offset + 1, this.remoteChannelID);
    writeUint32(target, offset + 5, sourceLength);
    target.set(source.subarray(sourceOffset, sourceOffset + sourceLength), offset + 9);
  }
  handleWindowAdjust(payload) {
    if (payload.length !== 9) throw new Error("Malformed channel window adjustment");
    const recipientChannelID = readUint32(payload, 1);
    if (recipientChannelID !== this.localChannelID) {
      throw new Error("Channel window adjustment has an unexpected recipient");
    }
    const bytesToAdd = readUint32(payload, 5);
    if (bytesToAdd === 0 || bytesToAdd > UINT32_MAX - this.remoteWindowSize) {
      throw new Error("Invalid channel window adjustment");
    }
    this.remoteWindowSize += bytesToAdd;
    return bytesToAdd;
  }
  handleChannelData(payload) {
    if (payload.length < 9) throw new Error("Malformed channel data");
    let offset = 1;
    const recipientChannelID = readUint32(payload, offset);
    if (recipientChannelID !== this.localChannelID) throw new Error("Channel data has an unexpected recipient");
    offset += 4;
    const dataLen = readUint32(payload, offset);
    offset += 4;
    if (dataLen !== payload.length - offset) throw new Error("Malformed channel data");
    this.consumeLocalWindow(dataLen);
    return payload.subarray(offset, offset + dataLen);
  }
  handleExtendedData(payload) {
    if (payload.length < 13) throw new Error("Malformed extended channel data");
    if (readUint32(payload, 1) !== this.localChannelID) throw new Error("Extended channel data has an unexpected recipient");
    const dataLen = readUint32(payload, 9);
    if (dataLen !== payload.length - 13) throw new Error("Malformed extended channel data");
    this.consumeLocalWindow(dataLen);
    return payload.subarray(13);
  }
  handleRequestResult(payload) {
    this.validateRecipientOnlyMessage(payload, "channel request result");
  }
  handleEof(payload) {
    this.validateRecipientOnlyMessage(payload, "channel EOF");
    if (this.eofReceived) throw new Error("Duplicate channel EOF");
    this.eofReceived = true;
  }
  handleClose(payload) {
    this.validateRecipientOnlyMessage(payload, "channel close");
    if (this.closeReceived) throw new Error("Duplicate channel close");
    this.closeReceived = true;
  }
  buildWindowChange(cols, rows) {
    const payload = new Uint8Array(1 + 4 + WINDOW_CHANGE_FIELD.length + 1 + 16);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, WINDOW_CHANGE_FIELD);
    payload[offset++] = 0;
    writeUint32(payload, offset, cols);
    offset += 4;
    writeUint32(payload, offset, rows);
    offset += 4;
    writeUint32(payload, offset, 0);
    offset += 4;
    writeUint32(payload, offset, 0);
    return payload;
  }
  buildWindowAdjust(bytesToAdd) {
    const payload = new Uint8Array(9);
    payload[0] = SSH_MSG_CHANNEL_WINDOW_ADJUST;
    writeUint32(payload, 1, this.remoteChannelID);
    writeUint32(payload, 5, bytesToAdd);
    return payload;
  }
  takeLocalWindowAdjustment(threshold) {
    if (!Number.isInteger(threshold) || threshold < 1) throw new Error("Invalid local channel window threshold");
    if (this.consumedSinceWindowAdjust < threshold) {
      return null;
    }
    const amount = this.consumedSinceWindowAdjust;
    this.consumedSinceWindowAdjust = 0;
    this.localWindowSize += amount;
    return amount;
  }
  consumeLocalWindow(bytes) {
    if (this.eofReceived || this.closeReceived) throw new Error("Channel data received after EOF or close");
    if (bytes > DEFAULT_MAX_PACKET_SIZE) throw new Error("Channel data exceeds the advertised maximum packet size");
    if (bytes > this.localWindowSize) throw new Error("Channel data exceeds the local receive window");
    this.localWindowSize -= bytes;
    this.consumedSinceWindowAdjust += bytes;
  }
  validateRecipientOnlyMessage(payload, label) {
    if (payload.length !== 5) throw new Error(`Malformed ${label}`);
    if (readUint32(payload, 1) !== this.localChannelID) throw new Error(`${label} has an unexpected recipient`);
  }
};

// edgessh/src/ssh/sftp-types.ts
var SFTP_VERSION = 3;
var SFTP_PACKET_TYPES = {
  INIT: 1,
  VERSION: 2,
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  FSTAT: 8,
  SETSTAT: 9,
  FSETSTAT: 10,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  REALPATH: 16,
  STAT: 17,
  RENAME: 18,
  READLINK: 19,
  SYMLINK: 20,
  STATUS: 101,
  HANDLE: 102,
  DATA: 103,
  NAME: 104,
  ATTRS: 105,
  EXTENDED: 200,
  EXTENDED_REPLY: 201
};
var SFTP_STATUS = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8
};
var SFTP_OPEN_FLAGS = {
  READ: 1,
  WRITE: 2,
  APPEND: 4,
  CREATE: 8,
  TRUNCATE: 16,
  EXCLUSIVE: 32
};
var SFTP_ATTR_FLAGS = {
  SIZE: 1,
  UID_GID: 2,
  PERMISSIONS: 4,
  ACCESS_MODIFY_TIME: 8,
  EXTENDED: 2147483648
};
var SSH_FXF_READ = SFTP_OPEN_FLAGS.READ;
var SSH_FXF_WRITE = SFTP_OPEN_FLAGS.WRITE;
var SSH_FXF_APPEND = SFTP_OPEN_FLAGS.APPEND;
var SSH_FXF_CREAT = SFTP_OPEN_FLAGS.CREATE;
var SSH_FXF_TRUNC = SFTP_OPEN_FLAGS.TRUNCATE;
var SSH_FXF_EXCL = SFTP_OPEN_FLAGS.EXCLUSIVE;
var SSH_FILEXFER_ATTR_SIZE = SFTP_ATTR_FLAGS.SIZE;
var SSH_FILEXFER_ATTR_UIDGID = SFTP_ATTR_FLAGS.UID_GID;
var SSH_FILEXFER_ATTR_PERMISSIONS = SFTP_ATTR_FLAGS.PERMISSIONS;
var SSH_FILEXFER_ATTR_ACMODTIME = SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME;
var SSH_FILEXFER_ATTR_EXTENDED = SFTP_ATTR_FLAGS.EXTENDED;
var MODE_TYPE_MASK = 61440;
function getSFTPFileKind(value) {
  const permissions = typeof value === "number" ? value : value?.permissions;
  if (permissions === void 0) return "unknown";
  switch (permissions & MODE_TYPE_MASK) {
    case 32768:
      return "file";
    case 16384:
      return "directory";
    case 40960:
      return "symlink";
    case 49152:
      return "socket";
    case 24576:
      return "block-device";
    case 8192:
      return "character-device";
    case 4096:
      return "fifo";
    default:
      return "unknown";
  }
}
function formatSFTPPermissions(value) {
  const permissions = typeof value === "number" ? value : value?.permissions;
  if (permissions === void 0) return "??????????";
  const prefix = {
    file: "-",
    directory: "d",
    symlink: "l",
    socket: "s",
    "block-device": "b",
    "character-device": "c",
    fifo: "p",
    unknown: "?"
  };
  const bits = [
    permissions & 256 ? "r" : "-",
    permissions & 128 ? "w" : "-",
    permissions & 64 ? "x" : "-",
    permissions & 32 ? "r" : "-",
    permissions & 16 ? "w" : "-",
    permissions & 8 ? "x" : "-",
    permissions & 4 ? "r" : "-",
    permissions & 2 ? "w" : "-",
    permissions & 1 ? "x" : "-"
  ];
  if (permissions & 2048) bits[2] = permissions & 64 ? "s" : "S";
  if (permissions & 1024) bits[5] = permissions & 8 ? "s" : "S";
  if (permissions & 512) bits[8] = permissions & 1 ? "t" : "T";
  return prefix[getSFTPFileKind(permissions)] + bits.join("");
}

// edgessh/src/ssh/sftp.ts
var UINT32_MAX2 = 4294967295;
var UINT64_MAX = (1n << 64n) - 1n;
var DEFAULT_MAX_PACKET_LENGTH = 4 * 1024 * 1024;
var DEFAULT_REQUEST_TIMEOUT_MS = 3e4;
var DEFAULT_MAX_NAME_ENTRIES = 16384;
var DEFAULT_MAX_EXTENDED_ATTRIBUTES = 1024;
var DEFAULT_MAX_VERSION_EXTENSIONS = 256;
var KNOWN_ATTR_FLAGS = (SFTP_ATTR_FLAGS.SIZE | SFTP_ATTR_FLAGS.UID_GID | SFTP_ATTR_FLAGS.PERMISSIONS | SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME | SFTP_ATTR_FLAGS.EXTENDED) >>> 0;
var encoder = new TextEncoder();
var decoder = new TextDecoder("utf-8", { fatal: true });
var SFTPProtocolError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "SFTPProtocolError";
  }
};
var SFTPStatusError = class extends Error {
  code;
  requestId;
  description;
  language;
  constructor(code, requestId, description, language) {
    super(`SFTP request ${requestId} failed with status ${code}${description ? `: ${description}` : ""}`);
    this.name = "SFTPStatusError";
    this.code = code;
    this.requestId = requestId;
    this.description = description;
    this.language = language;
  }
};
var SFTPTimeoutError = class extends Error {
  requestId;
  constructor(requestId) {
    super(`SFTP request ${requestId} timed out`);
    this.name = "SFTPTimeoutError";
    this.requestId = requestId;
  }
};
var Reader = class {
  offset = 0;
  data;
  constructor(data) {
    this.data = data;
  }
  get remaining() {
    return this.data.length - this.offset;
  }
  readByte(label) {
    this.require(1, label);
    return this.data[this.offset++];
  }
  readUint32(label) {
    this.require(4, label);
    const value = new DataView(this.data.buffer, this.data.byteOffset + this.offset, 4).getUint32(0, false);
    this.offset += 4;
    return value;
  }
  readUint64(label) {
    const high = this.readUint32(label);
    const low = this.readUint32(label);
    return BigInt(high) << 32n | BigInt(low);
  }
  readBytes(length, label) {
    this.require(length, label);
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
  readStringBytes(label) {
    return this.readBytes(this.readUint32(`${label} length`), label);
  }
  readText(label) {
    const bytes = this.readStringBytes(label);
    try {
      return decoder.decode(bytes);
    } catch {
      throw new SFTPProtocolError(`Malformed SFTP ${label}: invalid UTF-8`);
    }
  }
  assertEnd(label = "packet") {
    if (this.remaining !== 0) {
      throw new SFTPProtocolError(`Malformed SFTP ${label}: ${this.remaining} trailing byte(s)`);
    }
  }
  require(length, label) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
      throw new SFTPProtocolError(`Malformed SFTP packet: truncated or invalid ${label}`);
    }
  }
};
function uint32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX2) {
    throw new RangeError(`${label} must be an unsigned 32-bit integer`);
  }
  return value;
}
function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive integer`);
  return value;
}
function toUint64(value, label) {
  let result;
  if (typeof value === "bigint") {
    result = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${label} number must be a safe integer`);
    result = BigInt(value);
  } else {
    if (!/^[0-9]+$/.test(value)) throw new RangeError(`${label} must be an unsigned decimal integer`);
    result = BigInt(value);
  }
  if (result < 0n || result > UINT64_MAX) throw new RangeError(`${label} must fit in an unsigned 64-bit integer`);
  return result;
}
function displayUint64(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString(10);
}
function encodeUint32(value, label) {
  const result = new Uint8Array(4);
  new DataView(result.buffer).setUint32(0, uint32(value, label), false);
  return result;
}
function encodeUint64(value, label) {
  const integer = toUint64(value, label);
  const result = new Uint8Array(8);
  const view = new DataView(result.buffer);
  view.setUint32(0, Number(integer >> 32n), false);
  view.setUint32(4, Number(integer & 0xffffffffn), false);
  return result;
}
function encodeString3(value, label) {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  if (bytes.length > UINT32_MAX2) throw new RangeError(`${label} is too long`);
  const result = new Uint8Array(4 + bytes.length);
  new DataView(result.buffer).setUint32(0, bytes.length, false);
  result.set(bytes, 4);
  return result;
}
function join(parts) {
  let length = 0;
  for (const part of parts) {
    length += part.length;
    if (!Number.isSafeInteger(length)) throw new RangeError("SFTP packet is too large");
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
function encodeAttrs(attrs, maxExtended) {
  if (!attrs) return encodeUint32(0, "attribute flags");
  let flags = 0;
  const values = [];
  if (attrs.size !== void 0) {
    flags |= SFTP_ATTR_FLAGS.SIZE;
    values.push(encodeUint64(attrs.size, "file size"));
  }
  if (attrs.uid === void 0 !== (attrs.gid === void 0)) {
    throw new TypeError("SFTP attributes must provide uid and gid together");
  }
  if (attrs.uid !== void 0 && attrs.gid !== void 0) {
    flags |= SFTP_ATTR_FLAGS.UID_GID;
    values.push(encodeUint32(attrs.uid, "uid"), encodeUint32(attrs.gid, "gid"));
  }
  if (attrs.permissions !== void 0) {
    flags |= SFTP_ATTR_FLAGS.PERMISSIONS;
    values.push(encodeUint32(attrs.permissions, "permissions"));
  }
  if (attrs.atime === void 0 !== (attrs.mtime === void 0)) {
    throw new TypeError("SFTP attributes must provide atime and mtime together");
  }
  if (attrs.atime !== void 0 && attrs.mtime !== void 0) {
    flags |= SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME;
    values.push(encodeUint32(attrs.atime, "access time"), encodeUint32(attrs.mtime, "modification time"));
  }
  if (attrs.extended !== void 0) {
    if (attrs.extended.length > maxExtended) throw new RangeError("Too many SFTP extended attributes");
    flags = (flags | SFTP_ATTR_FLAGS.EXTENDED) >>> 0;
    values.push(encodeUint32(attrs.extended.length, "extended attribute count"));
    for (const extension of attrs.extended) {
      values.push(encodeString3(extension.type, "extended attribute type"));
      values.push(encodeString3(extension.data, "extended attribute data"));
    }
  }
  return join([encodeUint32(flags >>> 0, "attribute flags"), ...values]);
}
function parseAttrs(reader, maxExtended) {
  const flags = reader.readUint32("attribute flags");
  if ((flags & ~KNOWN_ATTR_FLAGS) !== 0) {
    throw new SFTPProtocolError(`Malformed SFTP attributes: unsupported flags 0x${flags.toString(16)}`);
  }
  let size;
  let uid;
  let gid;
  let permissions;
  let atime;
  let mtime;
  let extended;
  if (flags & SFTP_ATTR_FLAGS.SIZE) size = displayUint64(reader.readUint64("file size"));
  if (flags & SFTP_ATTR_FLAGS.UID_GID) {
    uid = reader.readUint32("uid");
    gid = reader.readUint32("gid");
  }
  if (flags & SFTP_ATTR_FLAGS.PERMISSIONS) permissions = reader.readUint32("permissions");
  if (flags & SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME) {
    atime = reader.readUint32("access time");
    mtime = reader.readUint32("modification time");
  }
  if (flags & SFTP_ATTR_FLAGS.EXTENDED) {
    const count = reader.readUint32("extended attribute count");
    if (count > maxExtended || count > Math.floor(reader.remaining / 8)) {
      throw new SFTPProtocolError("Malformed SFTP attributes: invalid extended attribute count");
    }
    extended = [];
    for (let index = 0; index < count; index++) {
      extended.push({
        type: reader.readText("extended attribute type"),
        data: reader.readStringBytes("extended attribute data").slice()
      });
    }
  }
  return { flags, size, uid, gid, permissions, atime, mtime, extended };
}
function parseStatus(reader, requestId) {
  const code = reader.readUint32("status code");
  const description = reader.readText("status description");
  const language = reader.readText("status language");
  reader.assertEnd("STATUS packet");
  return { code, description, language };
}
var SFTPClient = class {
  sendData;
  maxPacketLength;
  maxBufferedBytes;
  maxNameEntries;
  maxExtendedAttributes;
  maxVersionExtensions;
  requestTimeoutMs;
  pending = /* @__PURE__ */ new Map();
  state = "new";
  supportsPosixRename = false;
  nextRequestId;
  header = new Uint8Array(4);
  headerLength = 0;
  packetBuffer = null;
  packetOffset = 0;
  initializationPromise = null;
  initializationResolve = null;
  initializationReject = null;
  initializationTimer = null;
  constructor(sendData, options = {}) {
    this.sendData = sendData;
    this.maxPacketLength = positiveInteger(options.maxPacketLength ?? DEFAULT_MAX_PACKET_LENGTH, "maxPacketLength");
    this.maxBufferedBytes = positiveInteger(
      options.maxBufferedBytes ?? this.maxPacketLength + 4,
      "maxBufferedBytes"
    );
    if (this.maxBufferedBytes < 5) throw new RangeError("maxBufferedBytes must hold an SFTP frame");
    this.maxNameEntries = positiveInteger(options.maxNameEntries ?? DEFAULT_MAX_NAME_ENTRIES, "maxNameEntries");
    this.maxExtendedAttributes = positiveInteger(
      options.maxExtendedAttributes ?? DEFAULT_MAX_EXTENDED_ATTRIBUTES,
      "maxExtendedAttributes"
    );
    this.maxVersionExtensions = positiveInteger(
      options.maxVersionExtensions ?? DEFAULT_MAX_VERSION_EXTENSIONS,
      "maxVersionExtensions"
    );
    this.requestTimeoutMs = positiveInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "requestTimeoutMs"
    );
    this.nextRequestId = uint32(options.initialRequestId ?? 1, "initialRequestId");
    if (this.nextRequestId === 0) throw new RangeError("initialRequestId must not be zero");
  }
  initialize() {
    if (this.state === "disposed") throw new Error("SFTP client is disposed");
    if (this.initializationPromise) return this.initializationPromise;
    this.assertState("new");
    this.state = "initializing";
    this.initializationPromise = new Promise((resolve, reject) => {
      this.initializationResolve = resolve;
      this.initializationReject = reject;
      this.initializationTimer = setTimeout(() => {
        const error = new SFTPTimeoutError(0);
        this.failInitialization(error);
        this.dispose(error);
      }, this.requestTimeoutMs);
    });
    try {
      const sent = this.sendFramed(join([
        new Uint8Array([SFTP_PACKET_TYPES.INIT]),
        encodeUint32(SFTP_VERSION, "SFTP version")
      ]));
      if (sent) sent.catch((error) => {
        if (this.state === "initializing") {
          this.failInitialization(error);
          this.dispose(error instanceof Error ? error : new Error(String(error)));
        }
      });
    } catch (error) {
      this.failInitialization(error);
      this.dispose(error instanceof Error ? error : new Error(String(error)));
    }
    return this.initializationPromise;
  }
  feed(chunk) {
    if (this.state === "disposed") throw new Error("SFTP client is disposed");
    if (!(chunk instanceof Uint8Array)) throw new TypeError("SFTP data must be a Uint8Array");
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (this.packetBuffer) {
          const count = Math.min(this.packetBuffer.length - this.packetOffset, chunk.length - offset);
          this.packetBuffer.set(chunk.subarray(offset, offset + count), this.packetOffset);
          this.packetOffset += count;
          offset += count;
          if (this.packetOffset === this.packetBuffer.length) {
            const packet = this.packetBuffer;
            this.packetBuffer = null;
            this.packetOffset = 0;
            this.dispatch(packet);
          }
          continue;
        }
        if (this.headerLength === 0 && chunk.length - offset >= 4) {
          const length = new DataView(chunk.buffer, chunk.byteOffset + offset, 4).getUint32(0, false);
          this.validatePacketLength(length);
          offset += 4;
          if (chunk.length - offset >= length) {
            this.dispatch(chunk.subarray(offset, offset + length));
            offset += length;
          } else {
            this.packetBuffer = new Uint8Array(length);
            this.packetOffset = chunk.length - offset;
            this.packetBuffer.set(chunk.subarray(offset), 0);
            offset = chunk.length;
          }
          continue;
        }
        const headerBytes = Math.min(4 - this.headerLength, chunk.length - offset);
        this.header.set(chunk.subarray(offset, offset + headerBytes), this.headerLength);
        this.headerLength += headerBytes;
        offset += headerBytes;
        if (this.headerLength === 4) {
          const length = new DataView(this.header.buffer).getUint32(0, false);
          this.headerLength = 0;
          this.validatePacketLength(length);
          this.packetBuffer = new Uint8Array(length);
          this.packetOffset = 0;
        }
      }
    } catch (error) {
      const protocolError = error instanceof Error ? error : new SFTPProtocolError(String(error));
      this.dispose(protocolError);
      throw protocolError;
    }
  }
  dispose(reason = new Error("SFTP client was disposed")) {
    if (this.state === "disposed") return;
    this.state = "disposed";
    this.headerLength = 0;
    this.packetBuffer = null;
    this.packetOffset = 0;
    this.failInitialization(reason);
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    this.pending.clear();
  }
  realpath(path) {
    return this.request(SFTP_PACKET_TYPES.REALPATH, [encodeString3(path, "path")], (type, reader, id) => {
      this.throwStatusOrUnexpected(type, reader, id, SFTP_PACKET_TYPES.NAME);
      const entries = this.parseName(reader);
      if (entries.length !== 1) throw new SFTPProtocolError("Malformed SFTP REALPATH response: expected one name");
      return entries[0].filename;
    });
  }
  openDir(path) {
    return this.request(SFTP_PACKET_TYPES.OPENDIR, [encodeString3(path, "path")], (type, reader, id) => {
      this.throwStatusOrUnexpected(type, reader, id, SFTP_PACKET_TYPES.HANDLE);
      const handle = reader.readStringBytes("handle");
      if (handle.length === 0) throw new SFTPProtocolError("Malformed SFTP HANDLE response: empty handle");
      return handle.slice();
    });
  }
  readDir(handle) {
    return this.request(SFTP_PACKET_TYPES.READDIR, [encodeString3(handle, "handle")], (type, reader, id) => {
      if (type === SFTP_PACKET_TYPES.STATUS) return this.parseEofStatus(reader, id);
      if (type !== SFTP_PACKET_TYPES.NAME) this.unexpected(type, SFTP_PACKET_TYPES.NAME);
      return this.parseName(reader);
    });
  }
  closeHandle(handle) {
    return this.statusRequest(SFTP_PACKET_TYPES.CLOSE, [encodeString3(handle, "handle")]);
  }
  stat(path) {
    return this.request(SFTP_PACKET_TYPES.STAT, [encodeString3(path, "path")], (type, reader, id) => {
      this.throwStatusOrUnexpected(type, reader, id, SFTP_PACKET_TYPES.ATTRS);
      return parseAttrs(reader, this.maxExtendedAttributes);
    });
  }
  openFile(path, flags, attrs) {
    return this.request(SFTP_PACKET_TYPES.OPEN, [
      encodeString3(path, "path"),
      encodeUint32(flags, "open flags"),
      encodeAttrs(attrs, this.maxExtendedAttributes)
    ], (type, reader, id) => {
      this.throwStatusOrUnexpected(type, reader, id, SFTP_PACKET_TYPES.HANDLE);
      const handle = reader.readStringBytes("handle");
      if (handle.length === 0) throw new SFTPProtocolError("Malformed SFTP HANDLE response: empty handle");
      return handle.slice();
    });
  }
  readFile(handle, offset, length) {
    return this.request(SFTP_PACKET_TYPES.READ, [
      encodeString3(handle, "handle"),
      encodeUint64(offset, "file offset"),
      encodeUint32(length, "read length")
    ], (type, reader, id) => {
      if (type === SFTP_PACKET_TYPES.STATUS) return this.parseEofStatus(reader, id);
      if (type !== SFTP_PACKET_TYPES.DATA) this.unexpected(type, SFTP_PACKET_TYPES.DATA);
      const data = reader.readStringBytes("file data");
      if (data.length > length) throw new SFTPProtocolError("Malformed SFTP DATA response: exceeds requested length");
      return data.slice();
    });
  }
  writeFile(handle, offset, data) {
    return this.statusRequest(SFTP_PACKET_TYPES.WRITE, [
      encodeString3(handle, "handle"),
      encodeUint64(offset, "file offset"),
      encodeString3(data, "file data")
    ]);
  }
  removeFile(path) {
    return this.statusRequest(SFTP_PACKET_TYPES.REMOVE, [encodeString3(path, "path")]);
  }
  mkdir(path, attrs) {
    return this.statusRequest(SFTP_PACKET_TYPES.MKDIR, [
      encodeString3(path, "path"),
      encodeAttrs(attrs, this.maxExtendedAttributes)
    ]);
  }
  rmdir(path) {
    return this.statusRequest(SFTP_PACKET_TYPES.RMDIR, [encodeString3(path, "path")]);
  }
  async rename(oldPath, newPath, overwrite = false) {
    if (overwrite && !this.supportsPosixRename) throw new Error("SFTP server does not support atomic overwrite (posix-rename@openssh.com)");
    return this.statusRequest(overwrite ? SFTP_PACKET_TYPES.EXTENDED : SFTP_PACKET_TYPES.RENAME, [
      ...overwrite ? [encodeString3("posix-rename@openssh.com", "extension name")] : [],
      encodeString3(oldPath, "old path"),
      encodeString3(newPath, "new path")
    ]);
  }
  request(type, fields, parse) {
    this.assertState("ready");
    const id = this.allocateRequestId();
    const body = join([new Uint8Array([type]), encodeUint32(id, "request ID"), ...fields]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new SFTPTimeoutError(id));
      }, this.requestTimeoutMs);
      const pending = { id, timer, parse: (responseType, reader) => parse(responseType, reader, id), resolve, reject };
      this.pending.set(id, pending);
      try {
        const sent = this.sendFramed(body);
        if (sent) sent.catch((error) => this.failPending(id, error));
      } catch (error) {
        this.failPending(id, error);
      }
    });
  }
  statusRequest(type, fields) {
    return this.request(type, fields, (responseType, reader, id) => {
      if (responseType !== SFTP_PACKET_TYPES.STATUS) this.unexpected(responseType, SFTP_PACKET_TYPES.STATUS);
      const status = parseStatus(reader, id);
      if (status.code !== SFTP_STATUS.OK) {
        throw new SFTPStatusError(status.code, id, status.description, status.language);
      }
    });
  }
  dispatch(packet) {
    const reader = new Reader(packet);
    const type = reader.readByte("packet type");
    if (type === SFTP_PACKET_TYPES.VERSION) {
      this.handleVersion(reader);
      return;
    }
    if (this.state !== "ready") throw new SFTPProtocolError("Received an SFTP response before version negotiation");
    const id = reader.readUint32("request ID");
    if (id === 0) throw new SFTPProtocolError("Received an SFTP response with request ID zero");
    const request = this.pending.get(id);
    if (!request) throw new SFTPProtocolError(`Received an SFTP response with unknown request ID ${id}`);
    this.pending.delete(id);
    clearTimeout(request.timer);
    try {
      const value = request.parse(type, reader);
      reader.assertEnd();
      request.resolve(value);
    } catch (error) {
      request.reject(error);
      if (!(error instanceof SFTPStatusError)) throw error;
    }
  }
  handleVersion(reader) {
    if (this.state !== "initializing") throw new SFTPProtocolError("Unexpected or duplicate SFTP VERSION packet");
    const version = reader.readUint32("server version");
    if (version !== SFTP_VERSION) throw new SFTPProtocolError(`Unsupported SFTP server version ${version}`);
    const extensions = /* @__PURE__ */ new Map();
    let count = 0;
    while (reader.remaining > 0) {
      if (++count > this.maxVersionExtensions || reader.remaining < 8) {
        throw new SFTPProtocolError("Malformed SFTP VERSION extensions");
      }
      const name = reader.readText("extension name");
      const data = reader.readText("extension data");
      if (extensions.has(name)) throw new SFTPProtocolError(`Duplicate SFTP extension ${name}`);
      extensions.set(name, data);
    }
    reader.assertEnd("VERSION packet");
    this.supportsPosixRename = extensions.get("posix-rename@openssh.com") === "1";
    this.state = "ready";
    if (this.initializationTimer) clearTimeout(this.initializationTimer);
    this.initializationTimer = null;
    const resolve = this.initializationResolve;
    this.initializationResolve = null;
    this.initializationReject = null;
    resolve?.({ version, extensions });
  }
  parseName(reader) {
    const count = reader.readUint32("name count");
    if (count > this.maxNameEntries || count > Math.floor(reader.remaining / 12)) {
      throw new SFTPProtocolError("Malformed SFTP NAME response: invalid name count");
    }
    const result = [];
    for (let index = 0; index < count; index++) {
      result.push({
        filename: reader.readText("filename"),
        longname: reader.readText("long filename"),
        attrs: parseAttrs(reader, this.maxExtendedAttributes)
      });
    }
    return result;
  }
  parseEofStatus(reader, id) {
    const status = parseStatus(reader, id);
    if (status.code === SFTP_STATUS.EOF) return null;
    throw new SFTPStatusError(status.code, id, status.description, status.language);
  }
  throwStatusOrUnexpected(type, reader, id, expected) {
    if (type === expected) return;
    if (type !== SFTP_PACKET_TYPES.STATUS) this.unexpected(type, expected);
    const status = parseStatus(reader, id);
    throw new SFTPStatusError(status.code, id, status.description, status.language);
  }
  unexpected(actual, expected) {
    throw new SFTPProtocolError(`Unexpected SFTP response type ${actual}; expected ${expected}`);
  }
  sendFramed(body) {
    if (body.length === 0 || body.length > this.maxPacketLength || body.length > UINT32_MAX2) {
      throw new RangeError(`SFTP packet length ${body.length} exceeds the configured limit`);
    }
    const frame = new Uint8Array(4 + body.length);
    new DataView(frame.buffer).setUint32(0, body.length, false);
    frame.set(body, 4);
    const result = this.sendData(frame);
    return result && typeof result.then === "function" ? Promise.resolve(result) : null;
  }
  validatePacketLength(length) {
    const bufferedPacketLimit = this.maxBufferedBytes - 4;
    if (length < 1 || length > this.maxPacketLength || length > bufferedPacketLimit) {
      throw new SFTPProtocolError(`Invalid or oversized SFTP packet length ${length}`);
    }
  }
  allocateRequestId() {
    let candidate = this.nextRequestId;
    for (let attempts = 0; attempts <= this.pending.size; attempts++) {
      if (candidate !== 0 && !this.pending.has(candidate)) {
        this.nextRequestId = candidate + 1 >>> 0;
        if (this.nextRequestId === 0) this.nextRequestId = 1;
        return candidate;
      }
      candidate = candidate + 1 >>> 0;
      if (candidate === 0) candidate = 1;
    }
    throw new Error("No SFTP request IDs are available");
  }
  failPending(id, reason) {
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    clearTimeout(request.timer);
    request.reject(reason);
  }
  failInitialization(reason) {
    if (this.initializationTimer) clearTimeout(this.initializationTimer);
    this.initializationTimer = null;
    const reject = this.initializationReject;
    this.initializationResolve = null;
    this.initializationReject = null;
    reject?.(reason);
  }
  assertState(required) {
    if (this.state !== required) {
      throw new Error(this.state === "disposed" ? "SFTP client is disposed" : `SFTP client is not ${required}`);
    }
  }
};

// edgessh/src/backend/text-file.ts
var MAX_TEXT_FILE_SIZE = 2 * 1024 * 1024;
var BINARY_SNIFF_BYTES = 8 * 1024;
var TextFileError = class extends Error {
  reason;
  constructor(reason, message) {
    super(message);
    this.name = "TextFileError";
    this.reason = reason;
  }
};
function assertTextFileSize(size) {
  if (size !== null && size > MAX_TEXT_FILE_SIZE) {
    throw new TextFileError("too-large", "File exceeds the 2 MiB editor limit");
  }
}
function hasBinaryPrefix(bytes) {
  const limit = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  for (let index = 0; index < limit; index++) {
    if (bytes[index] === 0) return true;
  }
  return false;
}
var TextFileDecoder = class {
  decoder = new TextDecoder("utf-8", { fatal: true });
  size = 0;
  push(chunk) {
    assertTextFileSize(this.size + chunk.length);
    if (this.size < BINARY_SNIFF_BYTES && hasBinaryPrefix(chunk.subarray(0, BINARY_SNIFF_BYTES - this.size))) {
      throw new TextFileError("binary", "File appears to be binary");
    }
    this.size += chunk.length;
    this.decode(chunk);
  }
  finish() {
    this.decode();
  }
  decode(chunk) {
    try {
      this.decoder.decode(chunk, { stream: chunk !== void 0 });
    } catch {
      throw new TextFileError("encoding", "File is not valid UTF-8 text");
    }
  }
};

// edgessh/src/backend/sftp-handler.ts
var MAX_PATH_BYTES = 4096;
var MAX_DIRECTORY_ENTRIES = 2e3;
var MAX_DIRECTORY_RESPONSE_BYTES = 2 * 1024 * 1024;
var MAX_FILENAME_BYTES = 1024;
var MAX_DOWNLOAD_SIZE = 512 * 1024 * 1024;
var MAX_UPLOAD_SIZE = 2 * 1024 * 1024 * 1024;
var TRANSFER_CHUNK_SIZE = 64 * 1024;
var UPLOAD_WINDOW_CHUNKS = 8;
var SFTPConflictError = class extends Error {
  constructor(message = "The remote file changed since it was opened") {
    super(message);
    this.name = "SFTPConflictError";
  }
};
var SFTPHandler = class {
  channel;
  client;
  sendChannelData;
  sendJSON;
  sendBinary;
  sendQueue = [];
  flushing = false;
  ready = false;
  disposed = false;
  activeDownload = null;
  upload = null;
  constructor(channel, sendChannelData, sendJSON, sendBinary) {
    this.channel = channel;
    this.sendChannelData = sendChannelData;
    this.sendJSON = sendJSON;
    this.sendBinary = sendBinary;
    this.client = new SFTPClient((data) => this.enqueue(data));
  }
  isReady() {
    return this.ready;
  }
  async initialize() {
    try {
      const versionInfo = await this.client.initialize();
      const version = versionInfo.version;
      if (version !== 3) throw new Error(`Unsupported SFTP version ${version}`);
      this.ready = true;
      let cwd = ".";
      try {
        cwd = await this.client.realpath(".");
      } catch {
      }
      this.sendJSON({ type: "sftp_ready", version, cwd });
      return true;
    } catch (error) {
      this.reportError("init", error);
      return false;
    }
  }
  announceReady() {
    if (this.ready) this.sendJSON({ type: "sftp_ready", version: 3 });
  }
  feed(data) {
    this.client.feed(data);
  }
  onWindowAdjust() {
    void this.flush();
  }
  onClosed(message = "SFTP channel closed") {
    this.ready = false;
    this.sendJSON({ type: "sftp_closed", message });
    this.dispose();
  }
  async list(requestId, path) {
    try {
      this.assertReady();
      this.validatePath(path);
      const resolvedPath = await this.client.realpath(path || ".");
      const handle = await this.client.openDir(resolvedPath);
      const entries = [];
      let responseBytes = 0;
      let isTruncated = false;
      try {
        while (entries.length < MAX_DIRECTORY_ENTRIES) {
          const batch = await this.client.readDir(handle);
          if (batch === null || batch.length === 0) break;
          for (const entry of batch) {
            if (entry.filename === "." || entry.filename === "..") continue;
            if (entries.length === MAX_DIRECTORY_ENTRIES) {
              isTruncated = true;
              break;
            }
            const filenameBytes = new TextEncoder().encode(entry.filename).length;
            if (filenameBytes < 1 || filenameBytes > MAX_FILENAME_BYTES || entry.filename.includes("\0")) {
              throw new Error("SFTP server returned an invalid filename");
            }
            const formatted = this.formatEntry(entry);
            const estimatedBytes = filenameBytes + String(formatted.owner ?? "").length + String(formatted.group ?? "").length + 256;
            if (responseBytes + estimatedBytes > MAX_DIRECTORY_RESPONSE_BYTES) {
              isTruncated = true;
              break;
            }
            responseBytes += estimatedBytes;
            entries.push(formatted);
          }
          if (isTruncated) break;
        }
        if (entries.length === MAX_DIRECTORY_ENTRIES) isTruncated = true;
      } finally {
        await this.client.closeHandle(handle).catch(() => void 0);
      }
      this.sendJSON({
        type: "sftp_list_result",
        requestId,
        path: resolvedPath,
        isTruncated,
        entries
      });
    } catch (error) {
      this.reportError("list", error, requestId);
    }
  }
  async download(requestId, path, maxBytes) {
    let handle = null;
    const download = { requestId, cancelled: false };
    const dlCap = typeof maxBytes === "number" && Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_DOWNLOAD_SIZE;
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.activeDownload) throw new Error("Another download is already in progress");
      this.activeDownload = download;
      const attrs = await this.client.stat(path);
      this.assertDownloadActive(download);
      const size = this.safeSize(attrs);
      if (size !== null && size > dlCap) throw new Error("File exceeds the " + Math.round(dlCap / 1048576) + " MiB download limit (SFTP read path)");
      handle = await this.client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      const filename = path.split("/").filter(Boolean).pop() || "download";
      this.sendJSON(size === null ? { type: "sftp_download_start", requestId, filename } : { type: "sftp_download_start", requestId, filename, size });
      let offset = 0;
      while (size === null || offset < size) {
        this.assertDownloadActive(download);
        const length = size === null ? TRANSFER_CHUNK_SIZE : Math.min(TRANSFER_CHUNK_SIZE, size - offset);
        if (length === 0) break;
        const chunk = await this.client.readFile(handle, offset, length);
        this.assertDownloadActive(download);
        if (chunk === null || chunk.length === 0) break;
        if (offset + chunk.length > dlCap) throw new Error("File exceeds the " + Math.round(dlCap / 1048576) + " MiB download limit (SFTP read path)");
        this.sendBinary(chunk);
        offset += chunk.length;
        this.sendJSON(size === null ? { type: "sftp_download_progress", requestId, loaded: offset } : { type: "sftp_download_progress", requestId, loaded: offset, total: size });
      }
      this.assertDownloadActive(download);
      this.sendJSON({ type: "sftp_download_done", requestId, filename, size: offset });
    } catch (error) {
      if (download.cancelled) this.sendJSON({ type: "sftp_download_cancelled", requestId });
      else this.reportError("download", error, requestId);
    } finally {
      if (handle) await this.client.closeHandle(handle).catch(() => void 0);
      if (this.activeDownload === download) this.activeDownload = null;
    }
  }
  cancelDownload(requestId) {
    if (this.activeDownload?.requestId === requestId) this.activeDownload.cancelled = true;
  }
  /** Stream editor text over the existing binary SFTP socket, with bounded validation. */
  async readText(requestId, path) {
    let handle = null;
    const download = { requestId, cancelled: false };
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.activeDownload) throw new Error("Another download is already in progress");
      this.activeDownload = download;
      const attrs = await this.client.stat(path);
      const size = this.safeSize(attrs);
      assertTextFileSize(size);
      handle = await this.client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      this.sendJSON({ type: "sftp_read_text_start", requestId, path });
      const decoder2 = new TextFileDecoder();
      let offset = 0;
      while (size === null || offset < size) {
        this.assertDownloadActive(download);
        const length = size === null ? TRANSFER_CHUNK_SIZE : Math.min(TRANSFER_CHUNK_SIZE, size - offset);
        const chunk = await this.client.readFile(handle, offset, length);
        this.assertDownloadActive(download);
        if (chunk === null || chunk.length === 0) break;
        decoder2.push(chunk);
        this.sendBinary(chunk);
        offset += chunk.length;
      }
      decoder2.finish();
      if (size !== null && offset !== size) throw new Error("File changed or was truncated while reading");
      this.sendJSON({ type: "sftp_read_text_result", requestId, path, size: offset, mtime: attrs.mtime ?? null });
    } catch (error) {
      this.reportError("read", error, requestId);
    } finally {
      if (handle) await this.client.closeHandle(handle).catch(() => void 0);
      if (this.activeDownload === download) this.activeDownload = null;
    }
  }
  async startUpload(requestId, path, size, overwrite, expectedMtime, maxBytes) {
    const ulCap = typeof maxBytes === "number" && Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_UPLOAD_SIZE;
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.upload) throw new Error("Another upload is already in progress");
      if (!Number.isSafeInteger(size) || size < 0 || size > ulCap) throw new Error("Invalid upload size or file exceeds the " + Math.round(ulCap / 1048576) + " MiB upload limit");
      const permissions = overwrite ? await this.destinationPermissions(path, expectedMtime) : void 0;
      const uploadPath = overwrite ? this.temporaryUploadPath(path) : path;
      const handle = await this.client.openFile(
        uploadPath,
        SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREATE | SFTP_OPEN_FLAGS.TRUNCATE | SFTP_OPEN_FLAGS.EXCLUSIVE,
        permissions === void 0 ? void 0 : { permissions }
      );
      this.upload = {
        requestId,
        destinationPath: path,
        uploadPath,
        size,
        received: 0,
        handle,
        handleClosed: false,
        temporary: overwrite,
        expectedMtime
      };
      this.sendJSON({ type: "sftp_upload_ready", requestId, path, size, maxInFlightChunks: UPLOAD_WINDOW_CHUNKS });
    } catch (error) {
      this.reportError("upload", error, requestId);
    }
  }
  async uploadChunk(data) {
    const requestId = this.upload?.requestId;
    try {
      await this.uploadBatch([data]);
    } catch (error) {
      this.reportError("upload", error, requestId);
    }
  }
  async uploadBatch(chunks, reportProgress = true) {
    const upload = this.upload;
    if (!upload) throw new Error("No upload is in progress");
    try {
      let end = upload.received;
      for (const data of chunks) {
        end += data.length;
        if (!data.length || data.length > TRANSFER_CHUNK_SIZE || end > upload.size) throw new Error("Invalid upload chunk");
      }
      let offset = upload.received;
      const writes = await Promise.allSettled(chunks.map(async (data) => {
        const position = offset;
        offset += data.length;
        await this.client.writeFile(upload.handle, position, data);
      }));
      const failure = writes.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      upload.received = end;
      if (reportProgress) this.sendJSON({ type: "sftp_upload_progress", requestId: upload.requestId, loaded: upload.received, total: upload.size });
    } catch (error) {
      await this.abortUpload(upload, true);
      throw error;
    }
  }
  async finishUpload(requestId) {
    const upload = this.upload;
    try {
      if (!upload || upload.requestId !== requestId) throw new Error("No matching upload is in progress");
      if (upload.received !== upload.size) throw new Error("Upload ended before the declared size was received");
      await this.client.closeHandle(upload.handle);
      upload.handleClosed = true;
      if (upload.temporary) {
        if (upload.expectedMtime !== void 0 && upload.expectedMtime !== null) {
          await this.destinationPermissions(upload.destinationPath, upload.expectedMtime);
        }
        await this.client.rename(upload.uploadPath, upload.destinationPath, true);
      }
      this.upload = null;
      let mtime;
      try {
        const attrs = upload.expectedMtime === void 0 ? { flags: 0 } : await this.client.stat(upload.destinationPath);
        if (typeof attrs.mtime === "number") mtime = attrs.mtime;
      } catch {
      }
      this.sendJSON({
        type: "sftp_upload_complete",
        requestId,
        path: upload.destinationPath,
        size: upload.received,
        ...mtime === void 0 ? {} : { mtime }
      });
    } catch (error) {
      if (upload) await this.abortUpload(upload, true);
      this.reportError("upload", error, requestId);
    }
  }
  async cancelUpload(requestId) {
    const upload = this.upload;
    if (!upload || upload.requestId !== requestId) return;
    await this.abortUpload(upload, true);
    this.sendJSON({ type: "sftp_upload_cancelled", requestId });
  }
  async remove(requestId, path, directory) {
    const operation = directory ? "rmdir" : "delete";
    try {
      this.assertReady();
      this.validatePath(path);
      if (directory) await this.client.rmdir(path);
      else await this.client.removeFile(path);
      this.sendJSON({ type: `sftp_${operation}_result`, requestId, path, success: true });
    } catch (error) {
      this.reportError(operation, error, requestId);
    }
  }
  async mkdir(requestId, path) {
    try {
      this.assertReady();
      this.validatePath(path);
      await this.client.mkdir(path, { permissions: 493 });
      this.sendJSON({ type: "sftp_mkdir_result", requestId, path, success: true });
    } catch (error) {
      this.reportError("mkdir", error, requestId);
    }
  }
  async rename(requestId, oldPath, newPath) {
    try {
      this.assertReady();
      this.validatePath(oldPath);
      this.validatePath(newPath);
      await this.client.rename(oldPath, newPath);
      this.sendJSON({ type: "sftp_rename_result", requestId, oldPath, newPath, success: true });
    } catch (error) {
      this.reportError("rename", error, requestId);
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    this.sendQueue.length = 0;
    this.client.dispose();
  }
  enqueue(data) {
    if (this.disposed) return;
    this.sendQueue.push({ data, offset: 0 });
    void this.flush();
  }
  async flush() {
    if (this.flushing || this.disposed) return;
    this.flushing = true;
    try {
      while (this.sendQueue.length > 0 && !this.disposed) {
        const current = this.sendQueue[0];
        const chunk = this.channel.takeChannelDataChunk(current.data, current.offset);
        if (!chunk) return;
        await this.sendChannelData(this.channel, chunk);
        current.offset += chunk.bytesConsumed;
        if (current.offset === current.data.length) this.sendQueue.shift();
      }
    } catch (error) {
      this.reportError("protocol", error);
    } finally {
      this.flushing = false;
    }
  }
  async abortUpload(upload, removePartial) {
    if (this.upload === upload) this.upload = null;
    if (!upload.handleClosed) {
      await this.client.closeHandle(upload.handle).catch(() => void 0);
      upload.handleClosed = true;
    }
    if (removePartial) await this.client.removeFile(upload.uploadPath).catch(() => void 0);
  }
  assertReady() {
    if (!this.ready || this.disposed) throw new Error("SFTP is not ready");
  }
  validatePath(path) {
    const length = new TextEncoder().encode(path).length;
    if (length < 1 || length > MAX_PATH_BYTES || path.includes("\0")) throw new Error("Invalid remote path");
  }
  safeSize(attrs) {
    if (attrs.size === void 0) return null;
    if (typeof attrs.size === "string") throw new Error("File is too large for this client");
    const size = attrs.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid remote file size");
    return size;
  }
  assertDownloadActive(download) {
    if (this.activeDownload !== download || download.cancelled) throw new Error("Download cancelled");
  }
  /**
   * 覆盖写前读取目标权限位；带 expectedMtime 时同时做并发冲突校验，
   * 不一致直接抛 SFTPConflictError（只在控制消息里回报，不创建任何文件）。
   */
  async destinationPermissions(path, expectedMtime) {
    const checkMtime = expectedMtime !== void 0 && expectedMtime !== null;
    let attrs;
    try {
      attrs = await this.client.stat(path);
    } catch (error) {
      if (!checkMtime) return void 0;
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) {
        throw new SFTPConflictError("The remote file was removed since it was opened");
      }
      throw error;
    }
    if (checkMtime && attrs.mtime !== expectedMtime) {
      throw new SFTPConflictError();
    }
    return attrs.permissions === void 0 ? void 0 : attrs.permissions & 4095;
  }
  temporaryUploadPath(path) {
    const separator = path.lastIndexOf("/");
    const parent = separator >= 0 ? path.slice(0, separator + 1) : "";
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const temporary = `${parent}.cf-webssh-upload-${suffix}`;
    this.validatePath(temporary);
    return temporary;
  }
  formatEntry(entry) {
    const attrs = entry.attrs;
    const kind = getSFTPFileKind(attrs);
    const type = kind === "directory" || kind === "symlink" ? kind : kind === "file" ? "file" : "other";
    const identity = this.parseLongnameIdentity(entry.longname);
    return {
      name: entry.filename,
      type,
      size: attrs.size ?? 0,
      mtime: attrs.mtime ?? 0,
      permissions: formatSFTPPermissions(attrs),
      permissionsRaw: attrs.permissions ?? 0,
      uid: attrs.uid,
      gid: attrs.gid,
      owner: identity.owner,
      group: identity.group
    };
  }
  parseLongnameIdentity(longname) {
    if (longname.length > 4096) return {};
    const fields = longname.trim().split(/\s+/);
    if (fields.length < 4 || !/^[bcdlps-][rwxStTs-]{9}[+@.]?$/.test(fields[0])) return {};
    return { owner: fields[2], group: fields[3] };
  }
  reportError(operation, error, requestId) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof SFTPStatusError ? error.code : void 0;
    const reason = error instanceof TextFileError ? error.reason : void 0;
    const conflict = error instanceof SFTPConflictError ? true : void 0;
    this.sendJSON({ type: "sftp_error", requestId, operation, code, reason, conflict, message });
  }
};

// edgessh/src/ssh/host-key.ts
function classifyHostKey(expectedFingerprint, fingerprint) {
  if (!expectedFingerprint) return "first-seen";
  return expectedFingerprint === fingerprint ? "trusted" : "changed";
}

// edgessh/src/backend/top-parser.ts
var ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;
var MAX_PROCESSES = 512;
var MAX_NETWORK_INTERFACES = 32;
var PROCESS_NETWORK_MARKER = "__CF_WEBSSH_NETWORK__";
var NUMBER_TOKEN_RE = /\d+(?:[.,]\d+)?/;
function finiteNumber(value) {
  if (!value) return null;
  const parsed = Number(value.replace(",", ".").replace(/%$/, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
function parseDecimal(token) {
  if (!token) return null;
  if (!NUMBER_TOKEN_RE.test(token)) return null;
  if (!/^\d+(?:[.,]\d+)?$/.test(token)) return null;
  return Number(token.replace(",", "."));
}
function clampPercent(value) {
  return Math.min(100, Math.max(0, value));
}
function parseLoad(lines) {
  for (const line of lines) {
    const prefix = line.match(/load averages?\s*:\s*(.+)/i);
    if (!prefix) continue;
    const tokens = prefix[1].match(/\d+(?:[.,]\d+)?/g);
    if (!tokens || tokens.length < 3) continue;
    const values = tokens.slice(0, 3).map(parseDecimal);
    if (values.every((value) => value !== null)) return values;
  }
  return null;
}
function parseCPU(lines) {
  for (const line of lines) {
    if (!/(?:^|\s)(?:%?Cpu\(s\)|CPU(?:\s+usage)?|%CPU)\s*:/i.test(line)) continue;
    const idle = line.match(/([\d.,]+)\s*%?\s*(?:id|idle)\b/i);
    const idlePercent = parseDecimal(idle?.[1]);
    if (idlePercent !== null) return clampPercent(100 - idlePercent);
    const user = line.match(/([\d.,]+)\s*%?\s*(?:us(?:er)?|user)\b/i);
    const sys = line.match(/([\d.,]+)\s*%?\s*(?:sy(?:s|stem)?|system)\b/i);
    const userVal = parseDecimal(user?.[1]);
    const sysVal = parseDecimal(sys?.[1]);
    if (userVal !== null && sysVal !== null) return clampPercent(userVal + sysVal);
  }
  return null;
}
function unitMultiplier(label) {
  const unit = label?.toLowerCase() ?? "";
  if (unit.startsWith("t")) return 1024 ** 4;
  if (unit.startsWith("g")) return 1024 ** 3;
  if (unit.startsWith("m")) return 1024 ** 2;
  if (unit.startsWith("k")) return 1024;
  return 1;
}
function parseSizeToken(token) {
  const match = token.match(/^([\d.,]+)\s*([kmgtpe]?)$/i);
  if (!match) return null;
  const value = parseDecimal(match[1]);
  if (value === null) return null;
  const suffix = match[2].toLowerCase();
  const power = suffix ? "kmgtpe".indexOf(suffix) + 1 : 0;
  return Math.round(value * 1024 ** power);
}
function parseUsage(lines, kind) {
  for (const line of lines) {
    if (kind === "Mem" && /^\s*PhysMem\s*:/i.test(line)) {
      const result = parseMacOSPhysMem(line);
      if (result) return result;
      continue;
    }
    if (!new RegExp(`(?:^|\\s)(?:KiB|MiB|GiB)?\\s*${kind}\\s*:`, "i").test(line)) continue;
    const labelled = parseLabelledUsage(line);
    if (labelled) return labelled;
    if (kind === "Mem") {
      const categorised = parseFreeBSDMemUsage(line);
      if (categorised) return categorised;
    }
  }
  return null;
}
function parseLabelledUsage(line) {
  const unit = line.match(/(?:^|\s)(KiB|MiB|GiB)\s*(?:Mem|Swap)\s*:/i)?.[1];
  const defaultMultiplier = unit ? unitMultiplier(unit) : 1;
  const amount = (label) => {
    const match = line.match(new RegExp(`([\\d.,]+)\\s*([kmgtpe]i?b?|[kmgtpe]?)\\s+${label}\\b`, "i"));
    if (!match) return null;
    const value = parseDecimal(match[1]);
    if (value === null) return null;
    const suffix = match[2];
    const mult = suffix ? unitMultiplier(suffix) : defaultMultiplier;
    return value * mult;
  };
  const total = amount("total");
  const used = amount("used");
  const free = amount("free");
  const resolvedTotal = total ?? (used !== null && free !== null ? used + free : null);
  if (resolvedTotal === null || used === null || resolvedTotal < 0) return null;
  const totalBytes = Math.round(resolvedTotal);
  const usedBytes = Math.min(totalBytes, Math.round(used));
  return {
    usedBytes,
    totalBytes,
    percent: totalBytes > 0 ? clampPercent(usedBytes / totalBytes * 100) : 0
  };
}
function parseFreeBSDMemUsage(line) {
  const memLabels = /* @__PURE__ */ new Set(["active", "inact", "laundry", "wired", "buf", "cache", "free", "laund"]);
  const tokenRegex = /([\d.,]+)\s*([kmgtpe]?)\s+([A-Za-z][\w-]*)/gi;
  const entries = [];
  let match;
  while ((match = tokenRegex.exec(line)) !== null) {
    const size = parseSizeToken(match[1] + (match[2] || ""));
    if (size === null) continue;
    const label = match[3].toLowerCase();
    if (!memLabels.has(label)) continue;
    entries.push({ size, label });
  }
  if (entries.length === 0) return null;
  const freeEntry = entries.find((e) => e.label === "free");
  const totalBytes = Math.round(entries.reduce((sum, e) => sum + e.size, 0));
  if (totalBytes <= 0) return null;
  const usedBytes = Math.max(0, totalBytes - (freeEntry?.size ?? 0));
  return {
    usedBytes,
    totalBytes,
    percent: clampPercent(usedBytes / totalBytes * 100)
  };
}
function parseMacOSPhysMem(line) {
  const usedMatch = line.match(/([\d.,]+)\s*([kmgtpe]?)\s*used/i);
  const unusedMatch = line.match(/([\d.,]+)\s*([kmgtpe]?)\s*(?:unused|free)/i);
  if (!usedMatch) return null;
  const used = parseSizeToken(usedMatch[1] + (usedMatch[2] || ""));
  if (used === null) return null;
  let total;
  if (unusedMatch) {
    const unused = parseSizeToken(unusedMatch[1] + (unusedMatch[2] || ""));
    total = used + (unused ?? 0);
  } else {
    total = used;
  }
  return {
    usedBytes: used,
    totalBytes: total,
    percent: total > 0 ? clampPercent(used / total * 100) : 0
  };
}
function headerIndex(headers, ...names) {
  const upperNames = names.map((n) => n.toUpperCase());
  return headers.findIndex((header) => upperNames.includes(header.toUpperCase()));
}
function parseMemoryValue(value) {
  if (!value || !/^[\d.]+[kmgtpe]?b?$/i.test(value)) return null;
  const match = value.match(/^([\d.]+)([kmgtpe]?)/i);
  const amount = finiteNumber(match?.[1]);
  if (amount === null) return null;
  const suffix = match?.[2].toLowerCase() ?? "";
  const power = suffix ? "kmgtpe".indexOf(suffix) + 1 : 1;
  return Math.round(amount * 1024 ** power);
}
function parseNonNegativeInteger(value) {
  if (!value) return null;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
function parseNetwork(raw) {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "").replace(/\r/g, "");
  const start = cleaned.indexOf(PROCESS_NETWORK_MARKER);
  if (start < 0) return [];
  const afterStart = start + PROCESS_NETWORK_MARKER.length;
  const end = cleaned.indexOf(PROCESS_NETWORK_MARKER, afterStart);
  const section = (end < 0 ? cleaned.slice(afterStart) : cleaned.slice(afterStart, end)).trim();
  if (!section) return [];
  const samples = [];
  for (const line of section.split("\n")) {
    const entry = line.trim();
    if (!entry) continue;
    const parts = entry.split(/\s+/);
    if (parts.length < 3) continue;
    const iface = parts[0];
    if (!iface) continue;
    const rxBytes = parseNonNegativeInteger(parts[1]);
    const txBytes = parseNonNegativeInteger(parts[2]);
    if (rxBytes === null || txBytes === null) continue;
    samples.push({ iface, rxBytes, txBytes });
    if (samples.length >= MAX_NETWORK_INTERFACES) break;
  }
  return samples;
}
function parseProcesses(lines) {
  const headerLineIndex = lines.findIndex((line) => /^\s*PID\s+/i.test(line));
  if (headerLineIndex < 0) return [];
  const headers = lines[headerLineIndex].trim().split(/\s+/);
  const pidIndex = headerIndex(headers, "PID");
  const userIndex = headerIndex(headers, "USER", "USERNAME");
  const cpuIndex = headerIndex(headers, "%CPU", "CPU%", "WCPU");
  const residentMemoryIndex = headerIndex(headers, "RES", "RSS");
  const memoryIndex = residentMemoryIndex >= 0 ? residentMemoryIndex : headerIndex(headers, "VSZ", "VIRT", "SIZE");
  const memoryPercentIndex = headerIndex(headers, "%MEM", "MEM%", "%VSZ");
  const stateIndex = headerIndex(headers, "S", "STAT", "STATE");
  const timeIndex = headerIndex(headers, "TIME+", "TIME");
  const commandIndex = headerIndex(headers, "COMMAND", "CMD", "COMMAND+");
  if (pidIndex < 0 || commandIndex < 0) return [];
  const knownIndices = [pidIndex, userIndex, memoryIndex, memoryPercentIndex, cpuIndex, stateIndex, timeIndex].filter((i) => i >= 0);
  const maxKnownIndex = knownIndices.length > 0 ? Math.max(...knownIndices) : -1;
  const commandIsLast = commandIndex > maxKnownIndex;
  const processes = [];
  for (const line of lines.slice(headerLineIndex + 1)) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    const pid = Number(fields[pidIndex]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || fields.length <= commandIndex) continue;
    processes.push({
      pid,
      user: userIndex >= 0 ? fields[userIndex] ?? "" : "",
      memoryBytes: memoryIndex >= 0 ? parseMemoryValue(fields[memoryIndex]) : null,
      memoryPercent: memoryPercentIndex >= 0 ? finiteNumber(fields[memoryPercentIndex]) : null,
      cpuPercent: cpuIndex >= 0 ? finiteNumber(fields[cpuIndex]) : null,
      state: stateIndex >= 0 ? fields[stateIndex] ?? "" : "",
      time: timeIndex >= 0 ? fields[timeIndex] ?? "" : "",
      command: commandIsLast ? fields.slice(commandIndex).join(" ") : fields[commandIndex] ?? ""
    });
    if (processes.length >= MAX_PROCESSES) break;
  }
  return processes;
}
function parseTopSnapshot(raw, timestamp = Date.now()) {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "").replace(/\r/g, "");
  const lines = cleaned.split("\n");
  const processes = parseProcesses(lines);
  const parsedNetwork = parseNetwork(cleaned);
  const metrics = {
    cpuPercent: parseCPU(lines),
    loadAverage: parseLoad(lines),
    memory: parseUsage(lines, "Mem"),
    swap: parseUsage(lines, "Swap"),
    network: parsedNetwork.length > 0 ? parsedNetwork : null
  };
  if (processes.length === 0 && metrics.cpuPercent === null && metrics.loadAverage === null && metrics.memory === null && metrics.swap === null && metrics.network === null) return null;
  return { metrics, processes, timestamp };
}

// edgessh/src/backend/process-framing.ts
function retainTrailingMarkerPrefix(buffer, marker) {
  const maxLength = Math.min(buffer.length, Math.max(0, marker.length - 1));
  for (let length = maxLength; length > 0; length--) {
    if (buffer.endsWith(marker.slice(0, length))) return buffer.slice(-length);
  }
  return "";
}

// edgessh/src/backend/system-info.ts
var KERNEL_MARKER = "__EDGESSH_KERNEL__=";
var ARCH_MARKER = "__EDGESSH_ARCH__=";
var SYSTEM_PROBE_COMMAND = `LC_ALL=C LANG=C sh -c 'printf "${KERNEL_MARKER}%s\\n" "$(uname -s 2>/dev/null)"; printf "${ARCH_MARKER}%s\\n" "$(uname -m 2>/dev/null)"; if [ -r /etc/os-release ]; then cat /etc/os-release; fi'`;
function osReleaseValue(raw) {
  const value = raw.trim();
  if (value.length < 2 || !['"', "'"].includes(value[0]) || value.at(-1) !== value[0]) return value;
  const unquoted = value.slice(1, -1);
  return value[0] === '"' ? unquoted.replace(/\\(["\\$`])/g, "$1") : unquoted;
}
function clean(value, maxLength) {
  return (value ?? "").replace(/[\0\r\n]/g, " ").trim().slice(0, maxLength);
}
function parseSystemProbe(output) {
  const values = /* @__PURE__ */ new Map();
  let kernel = "";
  let architecture = "";
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith(KERNEL_MARKER)) {
      kernel = clean(line.slice(KERNEL_MARKER.length), 32);
      continue;
    }
    if (line.startsWith(ARCH_MARKER)) {
      architecture = clean(line.slice(ARCH_MARKER.length), 32);
      continue;
    }
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) values.set(match[1], osReleaseValue(match[2]));
  }
  const normalizedKernel = kernel.toLowerCase();
  const family = normalizedKernel === "linux" ? "linux" : normalizedKernel === "darwin" ? "darwin" : normalizedKernel === "freebsd" ? "freebsd" : /^(mingw|msys|cygwin|windows)/.test(normalizedKernel) ? "windows" : kernel ? "unknown" : values.has("ID") ? "linux" : "unknown";
  if (family === "unknown" && !kernel && !values.has("ID")) return null;
  const distribution = clean(values.get("ID"), 40).toLowerCase();
  const fallbackName = family === "darwin" ? "macOS" : family === "freebsd" ? "FreeBSD" : family === "windows" ? "Windows" : family === "linux" ? "Linux" : kernel;
  return {
    family,
    distribution,
    name: clean(values.get("PRETTY_NAME") || values.get("NAME") || fallbackName, 120),
    version: clean(values.get("VERSION_ID") || values.get("VERSION"), 80),
    architecture
  };
}

// edgessh/src/forwarding/channel.ts
var ForwardChannel = class {
  constructor(transport) {
    this.transport = transport;
    this.opened = new Promise((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    this.readable = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
      pull: () => this.adjustWindow(),
      cancel: () => this.close()
    }, { highWaterMark: 2 * 1024 * 1024, size: (chunk) => chunk.byteLength });
    this.timer = setTimeout(() => this.abort(new Error("Forwarding channel timed out")), 15e3);
    void this.opened.catch(() => void 0);
  }
  transport;
  channel = new SSHChannel();
  readable;
  opened;
  controller;
  resolveOpen;
  rejectOpen;
  wakeWriter;
  failure;
  ended = false;
  timer;
  touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.abort(new Error("Forwarding channel timed out")), 6e4);
  }
  async handle(type, payload) {
    const channel = this.channel;
    if (type === SSH_MSG_CHANNEL_OPEN_CONFIRMATION) {
      channel.handleOpenConfirmation(payload);
      if (this.failure) {
        await this.sendClose();
        return;
      }
      this.touch();
      this.resolveOpen();
    } else if (type === SSH_MSG_CHANNEL_OPEN_FAILURE) {
      channel.handleOpenFailure(payload);
      this.abort(new Error("SSH server rejected port forwarding"));
      this.transport.remove();
    } else if (type === SSH_MSG_CHANNEL_DATA) {
      const data = channel.handleChannelData(payload);
      if (!this.ended) {
        this.touch();
        this.controller.enqueue(data.slice());
        await this.adjustWindow();
      }
    } else if (type === SSH_MSG_CHANNEL_WINDOW_ADJUST) {
      channel.handleWindowAdjust(payload);
      this.wakeWriter?.();
      this.wakeWriter = void 0;
    } else if (type === SSH_MSG_CHANNEL_EOF) {
      channel.handleEof(payload);
      if (!this.ended) {
        this.ended = true;
        this.controller.close();
      }
    } else if (type === SSH_MSG_CHANNEL_CLOSE) {
      channel.handleClose(payload);
      if (!this.ended) {
        this.ended = true;
        this.controller.close();
      }
      this.failure ??= new Error("Forwarding channel closed");
      this.rejectOpen(this.failure);
      this.wakeWriter?.();
      this.wakeWriter = void 0;
      clearTimeout(this.timer);
      await this.sendClose();
      this.transport.remove();
    }
  }
  async write(data) {
    await this.opened;
    let offset = 0;
    while (offset < data.length) {
      if (this.failure) throw this.failure;
      const chunk = this.channel.takeChannelDataChunk(data, offset);
      if (!chunk) {
        await new Promise((resolve) => {
          this.wakeWriter = resolve;
        });
        continue;
      }
      await this.transport.data(this.channel, chunk);
      offset += chunk.bytesConsumed;
      this.touch();
    }
  }
  async adjustWindow() {
    if (this.ended || this.failure || !this.channel.isOpen() || (this.controller.desiredSize ?? 0) < 1024 * 1024) return;
    const amount = this.channel.takeLocalWindowAdjustment(512 * 1024);
    if (amount) await this.transport.send(this.channel.buildWindowAdjust(amount));
  }
  async sendClose() {
    if (this.channel.hasSentClose()) return;
    try {
      this.channel.getRemoteChannelID();
    } catch {
      return;
    }
    await this.transport.send(this.channel.buildClose());
  }
  abort(error) {
    if (this.failure) return;
    this.failure = error;
    clearTimeout(this.timer);
    this.rejectOpen(error);
    this.wakeWriter?.();
    this.wakeWriter = void 0;
    if (!this.ended) {
      this.ended = true;
      this.controller.error(error);
    }
    void this.sendClose().catch(() => void 0);
  }
  async close() {
    this.abort(new Error("Forwarding request finished"));
    await this.sendClose();
  }
};

// edgessh/src/backend/session.ts
var SSHAuthDefectError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "SSHAuthDefectError";
  }
};
var LOCAL_WINDOW_THRESHOLD = 512 * 1024;
var MAX_VERSION_BYTES = 8192;
var MAX_QUEUED_INPUT = 1024 * 1024;
var MAX_QUEUED_SFTP_UPLOAD = 1024 * 1024;
var SFTP_WRITE_WINDOW_MAX = Math.floor(MAX_QUEUED_SFTP_UPLOAD / TRANSFER_CHUNK_SIZE);
var SFTP_CHANNEL_OPEN_TIMEOUT_MS = 15e3;
var PROCESS_CHANNEL_OPEN_TIMEOUT_MS = 15e3;
var PROCESS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
var PROCESS_KILL_CHANNEL_OPEN_TIMEOUT_MS = 15e3;
var PROCESS_KILL_MAX_BUFFER_BYTES = 4 * 1024;
var SYSTEM_PROBE_TIMEOUT_MS = 1e4;
var SYSTEM_PROBE_MAX_BUFFER_BYTES = 16 * 1024;
var PROCESS_SNAPSHOT_MARKER = "__CF_WEBSSH_TOP_SNAPSHOT__";
var PROCESS_MONITOR_COMMAND = `LC_ALL=C LANG=C sh -c 'os=$(uname -s 2>/dev/null || echo Linux); export COLUMNS=4096; while :; do printf "\\137\\137CF_WEBSSH_TOP_SNAPSHOT\\137\\137\\n"; case "$os" in FreeBSD) top -b -a -d 1 2>/dev/null || exit 127;; Darwin) top -l 1 -c -n 0 -s 0 2>/dev/null || exit 127;; *) top -b -c -n 1 -w 0 2>/dev/null || top -b -c -n 1 2>/dev/null || top -b -n 1 2>/dev/null || exit 127;; esac; printf "\\137\\137CF_WEBSSH_NETWORK\\137\\137\\n"; NETN=0; if [ -d /sys/class/net ]; then for NDIR in /sys/class/net/*; do [ -d "$NDIR" ] || continue; NAME=\${NDIR##*/}; case "$NAME" in lo|docker*|veth*|br-*|tun*|tailscale*) continue;; esac; RX=$(cat "$NDIR/statistics/rx_bytes" 2>/dev/null) || continue; TX=$(cat "$NDIR/statistics/tx_bytes" 2>/dev/null) || continue; case "$RX$TX" in *[!0-9]*) continue;; esac; NETN=$((NETN+1)); [ "$NETN" -ge 32 ] && break; printf "%s\\t%s\\t%s\\n" "$NAME" "$RX" "$TX"; done; elif command -v netstat >/dev/null 2>&1; then netstat -ibn 2>/dev/null | grep -v "^lo" | grep "<Link#[0-9]>" | head -n 32 | awk -v OFS="\\t" "{print \\$1, \\$7, \\$10}"; fi; sleep 2; done'`;
var KEEPALIVE_NAME = new TextEncoder().encode("keepalive@openssh.com");
var SSHSession = class {
  encoder = new TextEncoder();
  decoder = new TextDecoder();
  transport = new SSHTransport();
  parser = new SSHPacketParser();
  shellChannel = new SSHChannel();
  channels = /* @__PURE__ */ new Map([[0, this.shellChannel]]);
  forwards = /* @__PURE__ */ new Map();
  config;
  ws;
  socket;
  phase = "version";
  versionBuffer = new Uint8Array();
  writer = null;
  sendSequence = 0;
  sendChain = Promise.resolve();
  localKex = null;
  remoteKex = null;
  kexName = null;
  hostKeyAlgorithm = null;
  ecdhPair = null;
  curvePair = null;
  clientPublic = null;
  sessionId = null;
  keys = null;
  cipherC2S = "aes128-gcm@openssh.com";
  cipherS2C = "aes128-gcm@openssh.com";
  macC2S = "none";
  macS2C = "none";
  encryptor = null;
  decryptor = null;
  signer = null;
  verifier = null;
  serverSigAlgs = [];
  authRequestSent = false;
  passwordAuthMethod = "password";
  keyboardInteractiveRounds = 0;
  keyboardInteractivePasswordSent = false;
  pendingChannelRequest = null;
  nextChannelID = 1;
  sftpChannel = null;
  sftpHandler = null;
  sftpWebSocket = null;
  sftpAttachUrl = "";
  sftpTaskChain = Promise.resolve();
  sftpQueuedUploadBytes = 0;
  pendingSFTPChannelOpen = null;
  processChannel = null;
  processWebSocket = null;
  processAttachUrl = "";
  processBuffer = "";
  processDecoder = new TextDecoder();
  pendingProcessChannelOpen = null;
  // Concurrent `kill -TERM <pid>` requests, keyed by local channel ID. Each request gets its
  // own exec channel so the top-monitor channel stays undisturbed.
  pendingProcessKillChannels = /* @__PURE__ */ new Map();
  systemProbe = null;
  ignoreNextKexPacket = false;
  inputQueue = [];
  queueHeadOffset = 0;
  queuedBytes = 0;
  flushingInput = false;
  keepaliveTimer = null;
  keepalivePending = 0;
  shellTimer = null;
  lifetimeTimer = null;
  execExitCode = null;
  execSignal = null;
  execOutputBytes = 0;
  readTask = null;
  pendingHostConfirmation = null;
  constructor(ws, socket, config) {
    this.ws = ws;
    this.socket = socket;
    this.config = config;
  }
  async start() {
    if (this.config.timeoutMs) this.lifetimeTimer = setTimeout(() => this.fail(new Error("CLI session timed out"), "session_timeout"), this.config.timeoutMs);
    this.status("version_exchange", "Exchanging SSH protocol versions");
    await this.write(this.transport.getLocalIdentification());
    this.readTask = this.readLoop();
  }
  isForwardReady() {
    return this.config.mode === "forward" && this.phase === "ready";
  }
  async openForward(port) {
    if (!this.isForwardReady()) throw new Error("Forwarding SSH connection is not ready");
    if (this.forwards.size >= 24) throw new Error("Too many forwarding requests");
    const id = this.nextChannelID++;
    const forward = new ForwardChannel({
      send: (payload) => this.sendEncrypted(payload),
      data: (channel, chunk) => this.sendChannelData(channel, chunk),
      remove: () => {
        this.forwards.delete(id);
      }
    });
    this.forwards.set(id, forward);
    try {
      await this.sendEncrypted(forward.channel.buildOpenDirectTCPIP(id, "127.0.0.1", port));
      await forward.opened;
      return forward;
    } catch (error) {
      forward.abort(new Error("Unable to open forwarding channel"));
      throw error;
    }
  }
  async handleClientMessage(message) {
    if (this.phase === "closed") return;
    if (message instanceof ArrayBuffer) {
      if (this.config.mode) throw new Error("Terminal input is disabled for this session");
      if (message.byteLength > 64 * 1024) throw new Error("Binary terminal input exceeds 64 KiB");
      this.queueInput(new Uint8Array(message));
      return;
    }
    let frame;
    try {
      frame = JSON.parse(message);
    } catch {
      throw new Error("Invalid WebSocket control JSON");
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error("Invalid WebSocket control message");
    const value = frame;
    if (value.type === "host_key_decision") {
      const pending = this.pendingHostConfirmation;
      if (!pending || typeof value.accept !== "boolean" || value.fingerprint !== pending.fingerprint) throw new Error("Invalid host key decision");
      this.pendingHostConfirmation = null;
      pending.resolve(value.accept);
      return;
    }
    if (value.type === "ping") {
      this.sendJson({ type: "pong" });
      return;
    }
    if (this.config.mode) throw new Error("Terminal input is disabled for this session");
    const resize = value.type === "resize" ? [value.cols, value.rows] : Array.isArray(value.resize) ? value.resize : null;
    if (resize) {
      await this.resize(resize[0], resize[1]);
      return;
    }
    if (value.type === "input" || value.type === void 0 && typeof value.data === "string") {
      if (typeof value.data !== "string" || value.data.length > 256 * 1024) throw new Error("Invalid terminal input");
      this.queueInput(this.encoder.encode(value.data));
      return;
    }
    throw new Error("Unsupported WebSocket message");
  }
  close(normal = false, failureCode = 1011) {
    if (this.phase === "closed") return;
    this.phase = "closed";
    for (const forward of this.forwards.values()) forward.abort(new Error("SSH session closed"));
    this.forwards.clear();
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.shellTimer) clearTimeout(this.shellTimer);
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer);
    this.lifetimeTimer = null;
    this.keepaliveTimer = null;
    this.shellTimer = null;
    this.inputQueue = [];
    this.queuedBytes = 0;
    this.sftpHandler?.dispose();
    this.sftpHandler = null;
    this.sftpChannel = null;
    this.clearPendingSFTPChannelOpen();
    this.clearPendingProcessChannelOpen();
    this.processChannel = null;
    this.processBuffer = "";
    for (const kill of this.pendingProcessKillChannels.values()) {
      if (kill.timeout) clearTimeout(kill.timeout);
    }
    this.pendingProcessKillChannels.clear();
    if (this.systemProbe?.timeout) clearTimeout(this.systemProbe.timeout);
    this.systemProbe = null;
    this.channels.clear();
    try {
      this.sftpWebSocket?.close(normal ? 1e3 : 1011, normal ? "SSH session closed" : "SSH session failed");
    } catch {
    }
    this.sftpWebSocket = null;
    try {
      this.processWebSocket?.close(normal ? 1e3 : 1011, normal ? "SSH session closed" : "SSH session failed");
    } catch {
    }
    this.processWebSocket = null;
    this.pendingHostConfirmation?.resolve(false);
    this.pendingHostConfirmation = null;
    this.config.password = void 0;
    this.config.privateKey = void 0;
    try {
      this.writer?.releaseLock();
    } catch {
    }
    this.writer = null;
    try {
      this.socket.close();
    } catch {
    }
    try {
      this.ws.close(normal ? 1e3 : failureCode, normal ? "Session closed" : "SSH session failed");
    } catch {
    }
  }
  async readLoop() {
    const reader = this.socket.readable.getReader();
    try {
      while (this.phase !== "closed") {
        const { value, done } = await reader.read();
        if (done) {
          this.status("remote_closed", "The SSH server closed the connection");
          this.close(true);
          return;
        }
        if (value.length > 0) await this.consume(value);
      }
    } catch (error) {
      this.fail(error, "read_error");
    } finally {
      try {
        reader.releaseLock();
      } catch {
      }
    }
  }
  async consume(data) {
    if (this.phase === "version") {
      const merged = new Uint8Array(this.versionBuffer.length + data.length);
      merged.set(this.versionBuffer);
      merged.set(data, this.versionBuffer.length);
      if (merged.length > MAX_VERSION_BYTES) throw new Error("SSH identification banner is too large");
      this.versionBuffer = merged;
      let start = 0;
      while (true) {
        const newline = this.versionBuffer.indexOf(10, start);
        if (newline < 0) return;
        const bytes = this.versionBuffer.subarray(start, newline + 1);
        start = newline + 1;
        const line = this.decoder.decode(bytes).replace(/\r?\n$/, "");
        if (!line.startsWith("SSH-")) continue;
        if (!isSSH2Identification(line)) throw new Error("The server does not support SSH 2.0");
        this.transport.setRemoteVersion(line);
        const remaining = this.versionBuffer.subarray(start);
        this.versionBuffer = new Uint8Array();
        this.phase = "kex";
        this.status("version_ready", "Version exchange complete; negotiating keys");
        await this.startKex();
        if (remaining.length > 0) {
          this.parser.feed(remaining);
          await this.processPackets();
        }
        return;
      }
    }
    this.parser.feed(data);
    await this.processPackets();
  }
  async startKex() {
    this.localKex = KEXInitBuilder.build();
    await this.sendPlain(this.localKex);
  }
  async processPackets() {
    while (this.phase !== "closed") {
      const spec = this.decryptor ? getCipherSpec(this.cipherS2C) : null;
      const macLength = this.decryptor && !spec?.aead ? getMacSpec(this.macS2C).length : 0;
      const packet = await this.parser.nextPacket(
        spec?.blockSize ?? 8,
        this.decryptor ? (data, sequence, aad, commit) => this.decryptor.decrypt(data, sequence, aad, commit) : (data) => data,
        Boolean(spec?.aead),
        macLength,
        this.verifier ? (data, mac, sequence) => this.verifier.verify(data, sequence, mac) : void 0
      );
      if (!packet) return;
      await this.handlePacket(packet);
    }
  }
  async handlePacket(packet) {
    const type = packet.payload[0];
    if (type === SSH_MSG_DISCONNECT) {
      this.validateDisconnect(packet.payload);
      this.status("remote_closed", "The SSH server closed the connection");
      this.close(true);
      return;
    }
    if (type === SSH_MSG_IGNORE) {
      const data = this.readBytes(packet.payload, 1);
      if (data.next !== packet.payload.length) throw new Error("Malformed SSH ignore message");
      return;
    }
    if (type === SSH_MSG_DEBUG) {
      this.validateDebug(packet.payload);
      return;
    }
    if (type === SSH_MSG_UNIMPLEMENTED) {
      if (packet.payload.length !== 5) throw new Error("Malformed SSH unimplemented message");
      return;
    }
    if (type === SSH_MSG_GLOBAL_REQUEST) {
      await this.handleGlobalRequest(packet.payload);
      return;
    }
    if (type === SSH_MSG_REQUEST_SUCCESS || type === SSH_MSG_REQUEST_FAILURE) {
      this.keepalivePending = 0;
      return;
    }
    if (type === SSH_MSG_KEXINIT && this.phase !== "kex" && this.phase !== "host-confirm") throw new Error("Server-initiated SSH rekey is not supported");
    if (this.phase === "kex" || this.phase === "host-confirm") await this.handleKex(type, packet.payload);
    else if (this.phase === "auth") await this.handleAuth(type, packet.payload);
    else if (this.phase === "pty" || this.phase === "shell" || this.phase === "ready") await this.handleChannel(type, packet.payload);
  }
  async handleKex(type, payload) {
    if (this.ignoreNextKexPacket) {
      this.ignoreNextKexPacket = false;
      return;
    }
    if (type === SSH_MSG_KEXINIT) {
      if (this.encryptor) throw new Error("SSH rekey is not supported by this terminal session");
      this.remoteKex = payload;
      const client = parseKEXInit(this.localKex);
      const server = parseKEXInit(payload);
      this.kexName = negotiate(filterExtInfo(client.kexAlgorithms), filterExtInfo(server.kexAlgorithms), "key exchange algorithm");
      this.hostKeyAlgorithm = negotiate(client.hostKeyAlgorithms, server.hostKeyAlgorithms, "host key algorithm");
      this.ignoreNextKexPacket = server.firstKexPacketFollows && (filterExtInfo(server.kexAlgorithms)[0] !== this.kexName || server.hostKeyAlgorithms[0] !== this.hostKeyAlgorithm);
      this.cipherC2S = negotiate(client.encryptionC2S, server.encryptionC2S, "client cipher");
      this.cipherS2C = negotiate(client.encryptionS2C, server.encryptionS2C, "server cipher");
      const negotiatedMacC2S = negotiate(client.macC2S, server.macC2S, "client MAC");
      const negotiatedMacS2C = negotiate(client.macS2C, server.macS2C, "server MAC");
      this.macC2S = getCipherSpec(this.cipherC2S).aead ? "none" : negotiatedMacC2S;
      this.macS2C = getCipherSpec(this.cipherS2C).aead ? "none" : negotiatedMacS2C;
      if (negotiate(client.compressionC2S, server.compressionC2S, "client compression") !== "none" || negotiate(client.compressionS2C, server.compressionS2C, "server compression") !== "none") {
        throw new Error("SSH compression is not supported");
      }
      await this.sendEcdhInit();
      return;
    }
    if (type === SSH_MSG_KEX_ECDH_REPLY) {
      await this.handleEcdhReply(payload);
      return;
    }
    if (type === SSH_MSG_NEWKEYS) {
      if (!this.keys || !this.encryptor) throw new Error("Received NEWKEYS before completing key exchange");
      await this.enableInboundEncryption();
      this.phase = "auth";
      this.status("authenticating", "Encrypted transport established; authenticating");
      await this.sendEncrypted(new Uint8Array([SSH_MSG_SERVICE_REQUEST, ...encodeString("ssh-userauth")]));
    }
  }
  async sendEcdhInit() {
    if (this.kexName && isCurve25519KEXAlgorithm(this.kexName)) {
      this.curvePair = await Curve25519KeyExchange.generateKeyPair();
      this.clientPublic = await Curve25519KeyExchange.exportRawPublicKey(this.curvePair);
      await this.sendPlain(Curve25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName === KEX_ALGORITHM_ECDH_NISTP256) {
      this.ecdhPair = await ECDHKeyExchange.generateKeyPair();
      this.clientPublic = await ECDHKeyExchange.exportRawPublicKey(this.ecdhPair);
      await this.sendPlain(ECDHKeyExchange.buildInit(this.clientPublic));
      return;
    }
    throw new Error(`Unsupported key exchange algorithm: ${this.kexName ?? "none"}`);
  }
  async handleEcdhReply(payload) {
    if (!this.kexName || !this.clientPublic || !this.localKex || !this.remoteKex) throw new Error("Unexpected key exchange reply");
    const { hostKey, serverRawPublicKey, signature } = ECDHKeyExchange.parseReply(payload);
    let sharedSecret;
    let hash;
    if (isCurve25519KEXAlgorithm(this.kexName)) {
      if (!this.curvePair) throw new Error("Missing Curve25519 key");
      sharedSecret = await Curve25519KeyExchange.computeSharedSecret(this.curvePair.privateKey, serverRawPublicKey);
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else {
      if (!this.ecdhPair) throw new Error("Missing ECDH key");
      sharedSecret = await ECDHKeyExchange.computeSharedSecret(this.ecdhPair.privateKey, serverRawPublicKey);
      hash = await ECDHKeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    }
    const keyTypeLength = readUint32(hostKey, 0);
    if (keyTypeLength > 128 || keyTypeLength + 4 > hostKey.length) throw new Error("Malformed SSH host key");
    const keyType = this.decoder.decode(hostKey.subarray(4, 4 + keyTypeLength));
    if (!this.isHostKeyAlgorithmCompatible(this.hostKeyAlgorithm, keyType)) throw new Error(`Server used ${keyType}, but negotiated ${this.hostKeyAlgorithm ?? "no host key algorithm"}`);
    const fingerprint = `SHA256:${this.base64(new Uint8Array(await crypto.subtle.digest("SHA-256", toBufferSource(hostKey))))}`;
    if (!await this.verifyHostSignature(hostKey, signature, hash)) throw new SSHAuthDefectError("SSH host key signature verification failed");
    const trust = classifyHostKey(this.config.expectedFingerprint, fingerprint);
    if (trust === "trusted") {
      this.sendJson({ type: "host_key", fingerprint, keyType, trusted: true });
    } else if (!await this.confirmHostKey(fingerprint, keyType, trust === "changed" ? this.config.expectedFingerprint : void 0)) {
      throw new SSHAuthDefectError("Host key was not accepted");
    }
    this.status("host_key_verified", `Host key verified (${keyType})`);
    this.sessionId ??= hash;
    const c2s = getCipherSpec(this.cipherC2S);
    const s2c = getCipherSpec(this.cipherS2C);
    this.keys = await KeyDerivation.deriveKeys(
      sharedSecret,
      hash,
      this.sessionId,
      c2s.ivLength,
      s2c.ivLength,
      getMacSpec(this.macC2S).keyLength,
      getMacSpec(this.macS2C).keyLength,
      c2s.keyLength,
      s2c.keyLength
    );
    await this.sendPlain(new Uint8Array([SSH_MSG_NEWKEYS]));
    await this.enableOutboundEncryption();
  }
  async confirmHostKey(fingerprint, keyType, expectedFingerprint) {
    this.phase = "host-confirm";
    this.status("host_key_confirmation", "Confirm this host key before credentials are sent");
    return new Promise((resolve) => {
      let settled = false;
      const finish = (accepted) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingHostConfirmation?.fingerprint === fingerprint) this.pendingHostConfirmation = null;
        if (accepted && this.phase !== "closed") this.phase = "kex";
        resolve(accepted);
      };
      const timeout = setTimeout(() => finish(false), 3e4);
      this.pendingHostConfirmation = { fingerprint, resolve: finish };
      this.sendJson({ type: "host_key", fingerprint, keyType, trusted: false, expectedFingerprint });
    });
  }
  async verifyHostSignature(hostKey, signature, hash) {
    let offset = 0;
    const keyType = this.readString(hostKey, offset);
    offset = keyType.next;
    let sigOffset = 0;
    const signatureType = this.readString(signature, sigOffset);
    sigOffset = signatureType.next;
    const signatureField = this.readBytes(signature, sigOffset);
    if (signatureField.next !== signature.length) throw new Error("Malformed SSH host signature");
    const rawSignature = signatureField.value;
    if (keyType.value === "ssh-ed25519") {
      if (this.hostKeyAlgorithm !== "ssh-ed25519" || signatureType.value !== "ssh-ed25519") throw new Error("Ed25519 host key or signature does not match the negotiated algorithm");
      const keyField = this.readBytes(hostKey, offset);
      if (keyField.next !== hostKey.length || keyField.value.length !== 32 || rawSignature.length !== 64) throw new Error("Malformed Ed25519 host key or signature");
      const rawKey = keyField.value;
      const key = await crypto.subtle.importKey("raw", toBufferSource(rawKey), { name: "Ed25519" }, false, ["verify"]);
      return crypto.subtle.verify("Ed25519", key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    if (keyType.value.startsWith("ecdsa-sha2-nistp")) {
      if (this.hostKeyAlgorithm !== keyType.value || signatureType.value !== keyType.value) throw new Error("ECDSA host key or signature does not match the negotiated algorithm");
      const curveName = this.readString(hostKey, offset);
      offset = curveName.next;
      const keyField = this.readBytes(hostKey, offset);
      if (keyField.next !== hostKey.length) throw new Error("Malformed ECDSA host key");
      const rawKey = keyField.value;
      const curve = keyType.value.endsWith("256") ? "P-256" : keyType.value.endsWith("384") ? "P-384" : "P-521";
      if (curveName.value !== keyType.value.replace("ecdsa-sha2-", "")) throw new Error("ECDSA curve name does not match the host key type");
      const digest = curve === "P-256" ? "SHA-256" : curve === "P-384" ? "SHA-384" : "SHA-512";
      const coordinateBytes = curve === "P-256" ? 32 : curve === "P-384" ? 48 : 66;
      const key = await crypto.subtle.importKey("raw", toBufferSource(rawKey), { name: "ECDSA", namedCurve: curve }, false, ["verify"]);
      return crypto.subtle.verify({ name: "ECDSA", hash: digest }, key, toBufferSource(this.sshEcdsaToRaw(rawSignature, coordinateBytes)), toBufferSource(hash));
    }
    if (keyType.value === "ssh-rsa") {
      if (signatureType.value !== "rsa-sha2-256" && signatureType.value !== "rsa-sha2-512") throw new Error(`Unsupported RSA host signature type: ${signatureType.value}`);
      if (signatureType.value !== this.hostKeyAlgorithm) throw new Error(`RSA signature ${signatureType.value} does not match negotiated ${this.hostKeyAlgorithm}`);
      const exponent = this.readBytes(hostKey, offset);
      offset = exponent.next;
      const modulusField = this.readBytes(hostKey, offset);
      if (modulusField.next !== hostKey.length || exponent.value.length === 0 || modulusField.value.length === 0) throw new Error("Malformed RSA host key");
      const modulus = modulusField.value;
      const digest = signatureType.value === "rsa-sha2-512" ? "SHA-512" : "SHA-256";
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", e: this.base64UrlUnsigned(exponent.value), n: this.base64UrlUnsigned(modulus), ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: digest }, false, ["verify"]);
      return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    throw new Error(`Unsupported host key type: ${keyType.value}`);
  }
  async enableOutboundEncryption() {
    if (!this.keys) throw new Error("Session keys are not available");
    const c2s = getCipherSpec(this.cipherC2S);
    this.encryptor = c2s.mode === "gcm" ? new SSHAESGCMCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer) : new SSHAESCTRCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer);
    await this.encryptor.init();
    if (!c2s.aead) {
      this.signer = new SSHHMAC(this.macC2S, this.keys.integrityKeyC2S);
      await this.signer.init();
    }
  }
  async enableInboundEncryption() {
    if (!this.keys) throw new Error("Session keys are not available");
    const s2c = getCipherSpec(this.cipherS2C);
    this.decryptor = s2c.mode === "gcm" ? new SSHAESGCMCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient) : new SSHAESCTRCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient);
    await this.decryptor.init();
    if (!s2c.aead) {
      this.verifier = new SSHHMAC(this.macS2C, this.keys.integrityKeyS2C);
      await this.verifier.init();
    }
  }
  async handleAuth(type, payload) {
    if (type === SSH_MSG_EXT_INFO) {
      if (this.authRequestSent) throw new Error("Unexpected SSH extension information after authentication started");
      this.serverSigAlgs = parseServerSigAlgs(payload);
      return;
    }
    if (type === SSH_MSG_SERVICE_ACCEPT) {
      const service = this.readString(payload, 1);
      if (service.next !== payload.length || service.value !== "ssh-userauth") throw new Error("Invalid SSH user authentication service acceptance");
      if (this.authRequestSent) throw new Error("Duplicate SSH user authentication service acceptance");
      const request = this.config.authMethod === "publickey" ? await SSHAuth.buildPublicKeyAuthRequest(this.config.username, this.config.privateKey, this.sessionId, this.serverSigAlgs, this.config.keyPassphrase) : SSHAuth.buildPasswordAuthRequest(this.config.username, this.config.password);
      this.authRequestSent = true;
      if (this.config.authMethod === "publickey") {
        this.config.privateKey = void 0;
        this.config.keyPassphrase = void 0;
      }
      await this.sendEncrypted(request);
      return;
    }
    if (type === SSH_MSG_USERAUTH_INFO_REQUEST) {
      if (this.config.authMethod !== "password" || this.passwordAuthMethod !== "keyboard-interactive" || !this.authRequestSent) {
        throw new Error("Unexpected SSH keyboard-interactive challenge");
      }
      this.keyboardInteractiveRounds++;
      if (this.keyboardInteractiveRounds > 16) throw new Error("Too many SSH keyboard-interactive challenge rounds");
      const challenge = SSHAuth.parseKeyboardInteractiveChallenge(payload);
      let responses;
      if (challenge.prompts.length === 0) {
        responses = [];
      } else {
        if (this.keyboardInteractivePasswordSent || this.config.password === void 0) {
          throw new Error("SSH keyboard-interactive requested credentials more than once");
        }
        responses = SSHAuth.passwordResponsesForChallenge(challenge, this.config.password, {
          username: this.config.username,
          host: this.config.host
        });
      }
      const response = SSHAuth.buildKeyboardInteractiveResponse(responses);
      if (responses.length > 0) {
        this.keyboardInteractivePasswordSent = true;
        this.config.password = void 0;
      }
      await this.sendEncrypted(response);
      return;
    }
    if (type === SSH_MSG_USERAUTH_SUCCESS) {
      if (payload.length !== 1) throw new Error("Malformed SSH authentication success");
      if (!this.authRequestSent) throw new Error("SSH authentication completed before credentials were sent");
      this.config.password = void 0;
      this.config.privateKey = void 0;
      if (this.config.mode === "forward" || this.config.mode === "sftp") {
        this.phase = "ready";
        this.startKeepalive();
        this.sendJson({ type: "ready" });
        if (this.config.mode === "sftp" && this.sftpAttachUrl) this.sendJson({ type: "sftp_attach", url: this.sftpAttachUrl });
        return;
      }
      this.status("auth_success", "SSH authentication succeeded; opening terminal");
      this.phase = "pty";
      this.startKeepalive();
      await this.sendEncrypted(this.shellChannel.buildOpenSession(0));
      return;
    }
    if (type === SSH_MSG_USERAUTH_FAILURE) {
      if (!this.authRequestSent) throw new Error("SSH authentication failed before credentials were sent");
      const methods = this.validateAuthFailure(payload);
      if (this.config.authMethod === "password" && this.passwordAuthMethod === "password" && this.config.password !== void 0 && methods.includes("keyboard-interactive")) {
        this.passwordAuthMethod = "keyboard-interactive";
        await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username));
        return;
      }
      this.config.password = void 0;
      throw new SSHAuthDefectError("SSH authentication failed");
    }
  }
  async handleChannel(type, payload) {
    if (payload.length < 5) throw new Error("Malformed SSH channel message");
    const channelID = readUint32(payload, 1);
    const forward = this.forwards.get(channelID);
    if (forward) {
      await forward.handle(type, payload);
      return;
    }
    const channel = this.channels.get(channelID);
    if (!channel) throw new Error("SSH channel message has an unknown recipient");
    const isShell = channel === this.shellChannel;
    if (type === SSH_MSG_CHANNEL_OPEN_CONFIRMATION) {
      channel.handleOpenConfirmation(payload);
      if (isShell) {
        if (this.phase !== "pty") throw new Error("Unexpected shell channel open confirmation");
        if (this.config.mode === "exec") {
          this.pendingChannelRequest = "exec";
          await this.sendEncrypted(channel.buildExecRequest(this.config.command));
        } else {
          this.pendingChannelRequest = "pty";
          await this.sendEncrypted(channel.buildPTYRequest(this.config.cols, this.config.rows, this.config.term));
        }
      } else if (channel === this.systemProbe?.channel) {
        const probe = this.systemProbe;
        if (probe.timeout) {
          clearTimeout(probe.timeout);
          probe.timeout = null;
        }
        if (probe.cancelled) {
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          try {
            await this.sendEncrypted(channel.buildExecRequest(SYSTEM_PROBE_COMMAND));
            probe.timeout = setTimeout(() => this.expireSystemProbe(probe), SYSTEM_PROBE_TIMEOUT_MS);
          } catch {
            probe.cancelled = true;
            await this.sendAuxiliaryChannelClose(channel);
          }
        }
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        const kill = this.pendingProcessKillChannels.get(channelID);
        kill.openConfirmed = true;
        if (kill.timeout) {
          clearTimeout(kill.timeout);
          kill.timeout = null;
        }
        if (kill.cancelled || this.processWebSocket === null) {
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          try {
            await this.sendEncrypted(channel.buildExecRequest(`kill -TERM ${kill.pid}`));
          } catch (error) {
            this.finalizeProcessKill(kill, error instanceof Error ? error.message : String(error));
            await this.sendAuxiliaryChannelClose(channel);
          }
        }
      } else if (channel === this.sftpChannel && this.sftpHandler && !this.pendingSFTPChannelOpen?.cancelled) {
        try {
          await this.sendEncrypted(channel.buildSubsystemRequest("sftp"));
        } catch (error) {
          this.clearPendingSFTPChannelOpen(channel);
          this.sftpHandler.dispose();
          this.sftpHandler = null;
          this.sftpChannel = null;
          await this.sendSFTPChannelClose(channel);
          throw error;
        }
      } else if (channel === this.processChannel && this.processWebSocket && !this.pendingProcessChannelOpen?.cancelled) {
        try {
          await this.sendEncrypted(channel.buildExecRequest(PROCESS_MONITOR_COMMAND));
        } catch (error) {
          this.clearPendingProcessChannelOpen(channel);
          this.processChannel = null;
          await this.sendAuxiliaryChannelClose(channel);
          throw error;
        }
      } else {
        this.clearPendingSFTPChannelOpen(channel);
        this.clearPendingProcessChannelOpen(channel);
        await this.sendAuxiliaryChannelClose(channel);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_OPEN_FAILURE) {
      channel.handleOpenFailure(payload);
      this.clearPendingSFTPChannelOpen(channel);
      this.clearPendingProcessChannelOpen(channel);
      this.channels.delete(channelID);
      if (isShell) throw new Error("SSH server rejected the session channel");
      if (channel === this.sftpChannel) {
        this.sftpHandler?.dispose();
        this.sftpHandler = null;
        this.sftpChannel = null;
        this.sendSFTPError("init", "SSH server rejected the SFTP channel");
      } else if (channel === this.processChannel) {
        this.processChannel = null;
        this.sendProcessError("SSH server rejected the process-monitor channel");
      } else if (channel === this.systemProbe?.channel) {
        this.cleanupSystemProbe(this.systemProbe);
      } else {
        const kill = this.pendingProcessKillChannels.get(channelID);
        if (kill) this.finalizeProcessKill(kill, "SSH server rejected the kill channel");
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_SUCCESS || type === SSH_MSG_CHANNEL_FAILURE) {
      channel.handleRequestResult(payload);
      this.clearPendingSFTPChannelOpen(channel);
      if (isShell) {
        const pending = this.pendingChannelRequest;
        const phaseOk = pending === "exec" ? this.phase === "pty" : pending === "shellExec" ? this.phase === "shell" : pending === this.phase;
        if (!pending || !phaseOk) throw new Error("Unexpected SSH channel request result");
        this.pendingChannelRequest = null;
        if (type === SSH_MSG_CHANNEL_FAILURE) throw new Error(`SSH server rejected the ${pending === "pty" ? "PTY" : pending} request`);
        if (pending === "exec") {
          this.phase = "ready";
          this.sendJson({ type: "ready" });
          await this.sendEncrypted(channel.buildEof());
        } else if (pending === "pty") {
          this.phase = "shell";
          if (this.config.shellExec) {
            this.pendingChannelRequest = "shellExec";
            await this.sendEncrypted(channel.buildExecRequest(this.config.shellExec));
          } else {
            this.pendingChannelRequest = "shell";
            await this.sendEncrypted(channel.buildShellRequest());
          }
          this.shellTimer = setTimeout(() => this.markReady(), 3e3);
        } else this.markReady();
      } else if (channel === this.systemProbe?.channel) {
        if (type === SSH_MSG_CHANNEL_FAILURE) {
          this.systemProbe.cancelled = true;
          await this.sendAuxiliaryChannelClose(channel);
        }
      } else if (channel === this.sftpChannel && type === SSH_MSG_CHANNEL_SUCCESS) {
        const handler = this.sftpHandler;
        if (handler) {
          void handler.initialize().then((ready) => {
            if (!ready && this.sftpHandler === handler) void this.closeSFTPChannel();
          });
        }
      } else if (channel === this.sftpChannel) {
        this.sftpHandler?.dispose();
        this.sftpHandler = null;
        this.sftpChannel = null;
        this.sendSFTPError("init", "SSH server rejected the SFTP subsystem");
        await this.sendSFTPChannelClose(channel);
      } else if (channel === this.processChannel) {
        this.clearPendingProcessChannelOpen(channel);
        if (type === SSH_MSG_CHANNEL_FAILURE) {
          this.processChannel = null;
          this.sendProcessError("SSH server rejected the top command");
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          this.sendProcessJson({ type: "process_ready" });
        }
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_DATA) {
      const output = channel.handleChannelData(payload);
      if (isShell) {
        if (this.phase === "shell") this.markReady();
        if (this.config.mode === "exec") this.sendExecOutput(output, false);
        else this.ws.send(output);
      } else if (channel === this.systemProbe?.channel) {
        this.appendSystemProbeOutput(this.systemProbe, output);
      } else if (channel === this.sftpChannel && this.sftpHandler) {
        try {
          this.sftpHandler.feed(output);
        } catch (error) {
          this.sendSFTPError("protocol", error instanceof Error ? error.message : String(error));
          await this.closeSFTPChannel();
        }
      } else if (channel === this.processChannel) {
        this.consumeProcessOutput(output);
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        this.appendKillOutput(this.pendingProcessKillChannels.get(channelID), output, false);
      }
      await this.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_EXTENDED_DATA) {
      const output = channel.handleExtendedData(payload);
      if (isShell) {
        if (this.phase === "shell") this.markReady();
        if (this.config.mode === "exec") this.sendExecOutput(output, true);
        else this.ws.send(output);
      } else if (channel === this.systemProbe?.channel) {
      } else if (channel === this.sftpChannel) {
        this.sendSFTPError("protocol", new TextDecoder().decode(output) || "SFTP channel reported an error");
      } else if (channel === this.processChannel) {
        const message = new TextDecoder().decode(output).trim();
        if (message) this.sendProcessError(message.slice(0, 512));
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        this.appendKillOutput(this.pendingProcessKillChannels.get(channelID), output, true);
      }
      await this.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_REQUEST && isShell && this.config.mode === "exec") {
      const request = this.readString(payload, 5);
      const offset = request.next;
      if (offset >= payload.length || payload[offset] > 1) throw new Error("Malformed channel request");
      if (request.value === "exit-status") {
        if (payload.length !== offset + 5) throw new Error("Malformed exit status");
        this.execExitCode = readUint32(payload, offset + 1);
      } else if (request.value === "exit-signal") {
        this.execSignal = this.readString(payload, offset + 1).value;
      }
      if (payload[offset]) {
        const reply = new Uint8Array(5);
        reply[0] = SSH_MSG_CHANNEL_FAILURE;
        new DataView(reply.buffer).setUint32(1, channel.getRemoteChannelID());
        await this.sendEncrypted(reply);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_WINDOW_ADJUST) {
      channel.handleWindowAdjust(payload);
      if (isShell) void this.flushInput();
      else if (channel === this.sftpChannel) this.sftpHandler?.onWindowAdjust();
      return;
    }
    if (type === SSH_MSG_CHANNEL_EOF) {
      channel.handleEof(payload);
      if (isShell) this.status("remote_eof", "SSH server finished sending output");
      else if (channel === this.systemProbe?.channel) {
        this.reportSystemProbe(this.systemProbe);
        await this.sendAuxiliaryChannelClose(channel);
      } else if (channel === this.sftpChannel) this.sftpHandler?.onClosed();
      else if (channel === this.processChannel) this.flushProcessBuffer();
      return;
    }
    if (type === SSH_MSG_CHANNEL_CLOSE) {
      channel.handleClose(payload);
      if (!channel.hasSentClose()) await this.sendEncrypted(channel.buildClose());
      if (isShell) {
        if (this.config.mode === "exec") this.sendJson({ type: "exec_result", exitCode: this.execExitCode, signal: this.execSignal });
        this.status("session_ended", "SSH session ended");
        this.close(true);
      } else {
        this.clearPendingSFTPChannelOpen(channel);
        this.channels.delete(channelID);
        if (channel === this.systemProbe?.channel) {
          this.reportSystemProbe(this.systemProbe);
          this.cleanupSystemProbe(this.systemProbe);
        } else if (channel === this.sftpChannel) {
          this.sftpHandler?.onClosed();
          this.sftpHandler = null;
          this.sftpChannel = null;
        } else if (channel === this.processChannel) {
          this.clearPendingProcessChannelOpen(channel);
          this.flushProcessBuffer();
          this.processChannel = null;
          this.sendProcessError("The process monitor stopped");
        } else {
          const kill = this.pendingProcessKillChannels.get(channelID);
          if (kill) this.finalizeProcessKill(kill);
        }
      }
      return;
    }
  }
  sendExecOutput(output, stderr) {
    this.execOutputBytes += output.length;
    if (this.execOutputBytes > 16 * 1024 * 1024) throw new Error("Exec output exceeds 16 MiB");
    this.sendJson({ type: "exec_output", stream: stderr ? "stderr" : "stdout", data: this.base64(output) });
  }
  markReady() {
    if (this.phase === "ready" || this.phase === "closed") return;
    if (this.shellTimer) clearTimeout(this.shellTimer);
    this.shellTimer = null;
    this.pendingChannelRequest = null;
    this.phase = "ready";
    this.sendJson({
      type: "ready",
      negotiated: { kex: this.kexName, cipherC2S: this.cipherC2S, cipherS2C: this.cipherS2C, macC2S: this.macC2S, macS2C: this.macS2C }
    });
    this.status("shell_ready", "Shell is ready");
    if (this.sftpAttachUrl) this.sendJson({ type: "sftp_attach", url: this.sftpAttachUrl });
    if (this.processAttachUrl) this.sendJson({ type: "process_attach", url: this.processAttachUrl });
    void this.openSystemProbeChannel().catch(() => void 0);
    void this.flushInput();
  }
  async openSystemProbeChannel() {
    if (this.phase !== "ready" || this.systemProbe) return;
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const probe = {
      channelID,
      channel,
      timeout: null,
      cancelled: false,
      decoder: new TextDecoder(),
      output: "",
      outputBytes: 0,
      reported: false
    };
    this.channels.set(channelID, channel);
    this.systemProbe = probe;
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.systemProbe === probe) {
        probe.timeout = setTimeout(() => this.expireSystemProbe(probe), SYSTEM_PROBE_TIMEOUT_MS);
      }
    } catch (error) {
      this.cleanupSystemProbe(probe);
      throw error;
    }
  }
  appendSystemProbeOutput(probe, output) {
    if (probe.cancelled || probe.reported) return;
    if (probe.outputBytes + output.length > SYSTEM_PROBE_MAX_BUFFER_BYTES) {
      probe.cancelled = true;
      void this.sendAuxiliaryChannelClose(probe.channel);
      return;
    }
    probe.outputBytes += output.length;
    probe.output += probe.decoder.decode(output, { stream: true });
  }
  reportSystemProbe(probe) {
    if (probe.cancelled || probe.reported) return;
    probe.reported = true;
    if (probe.timeout) {
      clearTimeout(probe.timeout);
      probe.timeout = null;
    }
    probe.output += probe.decoder.decode();
    const system = parseSystemProbe(probe.output);
    if (system) this.sendJson({ type: "system_info", system });
  }
  expireSystemProbe(probe) {
    if (this.systemProbe !== probe) return;
    probe.timeout = null;
    probe.cancelled = true;
    if (probe.channel.isOpen()) {
      void this.sendAuxiliaryChannelClose(probe.channel);
    } else {
      this.systemProbe = null;
    }
  }
  cleanupSystemProbe(probe) {
    if (probe.timeout) clearTimeout(probe.timeout);
    probe.timeout = null;
    this.channels.delete(probe.channelID);
    if (this.systemProbe === probe) this.systemProbe = null;
  }
  setSFTPAttachUrl(url) {
    if (!/^\/api\/sftp\?/.test(url)) throw new Error("Invalid SFTP attach URL");
    this.sftpAttachUrl = url;
  }
  setProcessAttachUrl(url) {
    if (!/^\/api\/processes\?/.test(url)) throw new Error("Invalid process attach URL");
    this.processAttachUrl = url;
  }
  attachProcessWebSocket(ws) {
    if (this.phase === "closed" || this.processWebSocket) {
      try {
        ws.close(1008, "Process monitor is unavailable");
      } catch {
      }
      return;
    }
    this.processWebSocket = ws;
  }
  detachProcessWebSocket(ws) {
    if (this.processWebSocket !== ws) return;
    this.processWebSocket = null;
    void this.closeProcessChannel();
    for (const kill of [...this.pendingProcessKillChannels.values()]) {
      kill.cancelled = true;
      if (kill.timeout) {
        clearTimeout(kill.timeout);
        kill.timeout = null;
      }
      if (kill.openConfirmed) {
        if (kill.channel.isOpen() && !kill.channel.hasSentClose()) void this.sendAuxiliaryChannelClose(kill.channel);
        this.finalizeProcessKill(kill, "Process monitor disconnected");
      }
    }
  }
  async handleProcessClientMessage(message) {
    if (this.phase === "closed" || !this.processWebSocket) return;
    if (message instanceof ArrayBuffer || message.length > 4096) throw new Error("Invalid process-monitor message");
    let decoded;
    try {
      decoded = JSON.parse(message);
    } catch {
      throw new Error("Invalid process-monitor JSON");
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("Invalid process-monitor message");
    const value = decoded;
    if (value.type === "ping") {
      this.sendProcessJson({ type: "pong" });
      return;
    }
    if (value.type === "process_start") {
      await this.openProcessChannel();
      return;
    }
    if (value.type === "process_stop") {
      await this.closeProcessChannel();
      return;
    }
    if (value.type === "process_kill") {
      const pid = value.pid;
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) {
        throw new Error("Invalid process-kill request: PID out of range");
      }
      const requestId = value.requestId;
      if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 64) {
        throw new Error("Invalid process-kill request: requestId is missing or too long");
      }
      await this.openProcessKillChannel(pid, requestId);
      return;
    }
    throw new Error("Unsupported process-monitor message");
  }
  async openProcessKillChannel(pid, requestId) {
    if (!this.processWebSocket) throw new Error("Process-monitor WebSocket is not attached");
    if (this.phase !== "ready") throw new Error("SSH connection is not ready");
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const pending = {
      channelID,
      channel,
      requestId,
      pid,
      timeout: null,
      cancelled: false,
      openConfirmed: false,
      stdoutDecoder: new TextDecoder(),
      stderrDecoder: new TextDecoder(),
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      finalized: false
    };
    this.channels.set(channelID, channel);
    this.pendingProcessKillChannels.set(channelID, pending);
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      pending.timeout = setTimeout(() => this.expirePendingProcessKill(pending), PROCESS_KILL_CHANNEL_OPEN_TIMEOUT_MS);
    } catch (error) {
      this.clearPendingProcessKill(channel);
      this.channels.delete(channelID);
      this.pendingProcessKillChannels.delete(channelID);
      throw error;
    }
  }
  async openProcessChannel() {
    if (!this.processWebSocket) throw new Error("Process-monitor WebSocket is not attached");
    if (this.phase !== "ready") throw new Error("SSH connection is not ready");
    if (this.pendingProcessChannelOpen?.cancelled) throw new Error("The previous process channel is still closing");
    if (this.processChannel) {
      this.sendProcessJson({ type: "process_ready" });
      return;
    }
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const pending = { channelID, channel, timeout: null, cancelled: false };
    this.channels.set(channelID, channel);
    this.processChannel = channel;
    this.processBuffer = "";
    this.processDecoder = new TextDecoder();
    this.pendingProcessChannelOpen = pending;
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.pendingProcessChannelOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingProcessChannelOpen(pending), PROCESS_CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingProcessChannelOpen(channel);
      this.channels.delete(channelID);
      this.processChannel = null;
      throw error;
    }
  }
  async closeProcessChannel() {
    const channel = this.processChannel;
    const pending = this.pendingProcessChannelOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.processChannel = null;
    this.processBuffer = "";
    if (!channel?.isOpen()) return;
    await this.sendAuxiliaryChannelClose(channel);
  }
  consumeProcessOutput(data) {
    this.processBuffer += this.processDecoder.decode(data, { stream: true });
    if (this.processBuffer.length > PROCESS_MAX_BUFFER_BYTES) {
      const marker = this.processBuffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
      this.processBuffer = marker >= 0 ? this.processBuffer.slice(marker) : retainTrailingMarkerPrefix(this.processBuffer, PROCESS_SNAPSHOT_MARKER);
      this.sendProcessError("Process snapshot exceeded the buffer limit");
      return;
    }
    while (true) {
      const first = this.processBuffer.indexOf(PROCESS_SNAPSHOT_MARKER);
      if (first < 0) {
        this.processBuffer = retainTrailingMarkerPrefix(this.processBuffer, PROCESS_SNAPSHOT_MARKER);
        return;
      }
      if (first > 0) this.processBuffer = this.processBuffer.slice(first);
      const next = this.processBuffer.indexOf(PROCESS_SNAPSHOT_MARKER, PROCESS_SNAPSHOT_MARKER.length);
      if (next < 0) return;
      this.emitProcessSnapshot(this.processBuffer.slice(PROCESS_SNAPSHOT_MARKER.length, next));
      this.processBuffer = this.processBuffer.slice(next);
    }
  }
  flushProcessBuffer() {
    this.processBuffer += this.processDecoder.decode();
    const marker = this.processBuffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
    if (marker >= 0) this.emitProcessSnapshot(this.processBuffer.slice(marker + PROCESS_SNAPSHOT_MARKER.length));
    this.processBuffer = "";
    this.processDecoder = new TextDecoder();
  }
  emitProcessSnapshot(raw) {
    const snapshot = parseTopSnapshot(raw);
    if (snapshot) this.sendProcessJson({ type: "process_snapshot", ...snapshot });
  }
  expirePendingProcessChannelOpen(expected) {
    if (this.pendingProcessChannelOpen !== expected) return;
    this.pendingProcessChannelOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.processChannel === expected.channel) this.processChannel = null;
    this.sendProcessError("Timed out opening the process-monitor channel");
    if (expected.channel.isOpen()) void this.sendAuxiliaryChannelClose(expected.channel);
    try {
      this.processWebSocket?.close(1011, "Process channel setup timed out");
    } catch {
    }
  }
  clearPendingProcessChannelOpen(channel) {
    const pending = this.pendingProcessChannelOpen;
    if (!pending || channel && pending.channel !== channel) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingProcessChannelOpen = null;
  }
  appendKillOutput(kill, output, isStderr) {
    if (kill.finalized) return;
    const maxRemaining = PROCESS_KILL_MAX_BUFFER_BYTES - (isStderr ? kill.stderrBytes : kill.stdoutBytes);
    if (maxRemaining <= 0) return;
    const input = output.length > maxRemaining ? output.subarray(0, maxRemaining) : output;
    const text = (isStderr ? kill.stderrDecoder : kill.stdoutDecoder).decode(input, { stream: true });
    if (!text) return;
    if (isStderr) {
      kill.stderr += text;
      kill.stderrBytes += input.length;
    } else {
      kill.stdout += text;
      kill.stdoutBytes += input.length;
    }
  }
  finalizeProcessKill(kill, errorMessage) {
    if (kill.timeout) {
      clearTimeout(kill.timeout);
      kill.timeout = null;
    }
    const firstFinalize = !kill.finalized;
    kill.finalized = true;
    this.pendingProcessKillChannels.delete(kill.channelID);
    this.channels.delete(kill.channelID);
    if (!firstFinalize) return;
    const stdoutTail = kill.stdoutDecoder.decode();
    if (stdoutTail) {
      const remaining = PROCESS_KILL_MAX_BUFFER_BYTES - kill.stdoutBytes;
      if (remaining > 0) {
        const slice = stdoutTail.length > remaining ? stdoutTail.slice(0, remaining) : stdoutTail;
        kill.stdout += slice;
        kill.stdoutBytes += slice.length;
      }
    }
    const stderrTail = kill.stderrDecoder.decode();
    if (stderrTail) {
      const remaining = PROCESS_KILL_MAX_BUFFER_BYTES - kill.stderrBytes;
      if (remaining > 0) {
        const slice = stderrTail.length > remaining ? stderrTail.slice(0, remaining) : stderrTail;
        kill.stderr += slice;
        kill.stderrBytes += slice.length;
      }
    }
    const stdout = kill.stdout;
    const stderr = errorMessage ?? kill.stderr;
    const ok = errorMessage === void 0 && stderr.trim() === "";
    const exitStatus = null;
    this.sendProcessJson({
      type: "process_kill_result",
      pid: kill.pid,
      requestId: kill.requestId,
      ok,
      exitStatus,
      stdout,
      stderr
    });
  }
  clearPendingProcessKill(channel) {
    if (!channel) return;
    const kill = this.pendingProcessKillChannels.get(channel.getLocalChannelID());
    if (!kill || kill.channel !== channel) return;
    if (kill.timeout) {
      clearTimeout(kill.timeout);
      kill.timeout = null;
    }
    kill.cancelled = true;
  }
  expirePendingProcessKill(expected) {
    const current = this.pendingProcessKillChannels.get(expected.channelID);
    if (current !== expected) return;
    expected.timeout = null;
    expected.cancelled = true;
    if (expected.finalized) return;
    expected.finalized = true;
    this.sendProcessJson({
      type: "process_kill_result",
      pid: expected.pid,
      requestId: expected.requestId,
      ok: false,
      exitStatus: null,
      stdout: "",
      stderr: "Timed out opening the kill channel"
    });
    this.pendingProcessKillChannels.delete(expected.channelID);
    if (expected.channel.isOpen()) void this.sendAuxiliaryChannelClose(expected.channel);
  }
  sendProcessJson(value) {
    if (this.processWebSocket?.readyState === WebSocket.OPEN) this.processWebSocket.send(JSON.stringify(value));
  }
  sendProcessError(message) {
    this.sendProcessJson({ type: "process_error", message });
  }
  attachSFTPWebSocket(ws) {
    if (this.phase === "closed" || this.sftpWebSocket) {
      try {
        ws.close(1008, "SFTP connection is unavailable");
      } catch {
      }
      return;
    }
    this.sftpWebSocket = ws;
  }
  detachSFTPWebSocket(ws) {
    if (this.sftpWebSocket !== ws) return;
    this.sftpWebSocket = null;
    void this.closeSFTPChannel();
  }
  async writeSFTPUploadBatch(chunks) {
    if (!this.sftpHandler || !this.sftpWebSocket || this.phase !== "ready") throw new Error("SFTP is not initialized");
    if (chunks.length < 1 || chunks.length > SFTP_WRITE_WINDOW_MAX) throw new Error("Invalid SFTP upload window");
    const handler = this.sftpHandler;
    const written = this.sftpTaskChain.then(() => handler.uploadBatch(chunks, false));
    this.sftpTaskChain = written.catch(() => {
    });
    await written;
  }
  async handleSFTPClientMessage(message) {
    if (this.phase === "closed" || !this.sftpWebSocket) return;
    if (message instanceof ArrayBuffer) {
      if (message.byteLength === 0 || message.byteLength > 64 * 1024) {
        this.sendSFTPError("upload", "Invalid upload chunk");
        return;
      }
      if (this.sftpQueuedUploadBytes + message.byteLength > MAX_QUEUED_SFTP_UPLOAD) {
        this.sendSFTPError("upload", "Upload queue limit exceeded");
        return;
      }
      const chunk = new Uint8Array(message);
      this.sftpQueuedUploadBytes += chunk.byteLength;
      await this.queueSFTPTask("upload", void 0, async () => {
        try {
          if (!this.sftpHandler) throw new Error("SFTP is not initialized");
          await this.sftpHandler.uploadChunk(chunk);
        } finally {
          this.sftpQueuedUploadBytes = Math.max(0, this.sftpQueuedUploadBytes - chunk.byteLength);
        }
      });
      return;
    }
    if (message.length > 16 * 1024) {
      this.sendSFTPError("protocol", "SFTP control message is too large");
      return;
    }
    let value;
    try {
      const parsed = JSON.parse(message);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      value = parsed;
    } catch {
      this.sendSFTPError("protocol", "Invalid SFTP control message");
      return;
    }
    if (value.type === "ping") {
      this.sendSFTPJson({ type: "pong" });
      return;
    }
    if (value.type === "sftp_download_cancel") {
      try {
        const requestId = this.requestId(value.requestId);
        if (!this.sftpHandler) throw new Error("SFTP is not initialized");
        this.sftpHandler.cancelDownload(requestId);
      } catch (error) {
        this.sendSFTPError("download", error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const operation = typeof value.type === "string" ? value.type.replace(/^sftp_/, "") : "protocol";
    await this.queueSFTPTask(operation, this.requestId(value.requestId, false), () => this.handleSFTPControl(value));
  }
  async handleSFTPControl(value) {
    const type = typeof value.type === "string" ? value.type : "";
    if (type === "sftp_close") {
      await this.closeSFTPChannel();
      return;
    }
    if (this.phase !== "ready") throw new Error("SSH connection is not ready");
    if (type === "sftp_init") {
      await this.openSFTPChannel();
      return;
    }
    if (!this.sftpHandler) throw new Error("SFTP is not initialized");
    const requestId = this.requestId(value.requestId);
    if (type === "sftp_list") return this.sftpHandler.list(requestId, this.path(value.path));
    if (type === "sftp_read_text") return this.sftpHandler.readText(requestId, this.path(value.path));
    if (type === "sftp_download") return this.sftpHandler.download(requestId, this.path(value.path), value.maxBytes);
    if (type === "sftp_upload_start") {
      if (typeof value.size !== "number") throw new Error("Invalid upload size");
      if (typeof value.overwrite !== "boolean") throw new Error("Invalid upload overwrite option");
      const expectedMtime = value.expectedMtime;
      if (expectedMtime !== void 0 && expectedMtime !== null && (typeof expectedMtime !== "number" || !Number.isSafeInteger(expectedMtime) || expectedMtime < 0)) {
        throw new Error("Invalid expected modification time");
      }
      return this.sftpHandler.startUpload(requestId, this.path(value.path), value.size, value.overwrite, expectedMtime, value.maxBytes);
    }
    if (type === "sftp_upload_end") return this.sftpHandler.finishUpload(requestId);
    if (type === "sftp_upload_cancel") return this.sftpHandler.cancelUpload(requestId);
    if (type === "sftp_delete") return this.sftpHandler.remove(requestId, this.path(value.path), false);
    if (type === "sftp_rmdir") return this.sftpHandler.remove(requestId, this.path(value.path), true);
    if (type === "sftp_mkdir") return this.sftpHandler.mkdir(requestId, this.path(value.path));
    if (type === "sftp_rename") return this.sftpHandler.rename(requestId, this.path(value.oldPath), this.path(value.newPath));
    throw new Error("Unsupported SFTP control message");
  }
  async openSFTPChannel() {
    if (!this.sftpWebSocket) throw new Error("SFTP WebSocket is not attached");
    if (this.pendingSFTPChannelOpen?.cancelled) throw new Error("The previous SFTP channel is still closing");
    if (this.sftpHandler) {
      if (this.sftpHandler.isReady()) this.sftpHandler.announceReady();
      else this.sendSFTPError("init", "SFTP initialization is already in progress");
      return;
    }
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    this.channels.set(channelID, channel);
    this.sftpChannel = channel;
    this.sftpHandler = new SFTPHandler(
      channel,
      (target, chunk) => this.sendChannelData(target, chunk),
      (message) => this.sendSFTPJson(message),
      (data) => this.sendSFTPBinary(data)
    );
    const pending = {
      channelID,
      channel,
      cancelled: false,
      timeout: null
    };
    this.pendingSFTPChannelOpen = pending;
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.pendingSFTPChannelOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingSFTPChannelOpen(pending), SFTP_CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingSFTPChannelOpen(channel);
      this.channels.delete(channelID);
      this.sftpHandler.dispose();
      this.sftpHandler = null;
      this.sftpChannel = null;
      throw error;
    }
  }
  async closeSFTPChannel() {
    const handler = this.sftpHandler;
    if (!handler) return;
    const channel = this.sftpChannel;
    const pending = this.pendingSFTPChannelOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.sftpHandler = null;
    this.sftpChannel = null;
    handler.dispose();
    if (!channel) return;
    if (!channel.isOpen()) return;
    await this.sendSFTPChannelClose(channel);
  }
  async queueSFTPTask(operation, requestId, task) {
    const run = this.sftpTaskChain.then(task);
    const handled = run.catch((error) => {
      this.sendSFTPError(operation, error instanceof Error ? error.message : String(error), requestId);
    });
    this.sftpTaskChain = handled;
    await handled;
  }
  expirePendingSFTPChannelOpen(expected) {
    if (this.pendingSFTPChannelOpen !== expected) return;
    this.pendingSFTPChannelOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.sftpChannel === expected.channel) {
      this.sftpHandler?.dispose();
      this.sftpHandler = null;
      this.sftpChannel = null;
    }
    this.sendSFTPError("init", "Timed out opening the SFTP channel");
    if (expected.channel.isOpen()) void this.sendSFTPChannelClose(expected.channel);
    try {
      this.sftpWebSocket?.close(1011, "SFTP channel setup timed out");
    } catch {
    }
  }
  async sendSFTPChannelClose(channel) {
    await this.sendAuxiliaryChannelClose(channel);
  }
  async sendAuxiliaryChannelClose(channel) {
    if (!channel.isOpen() || channel.hasSentClose()) return;
    try {
      await this.sendEncrypted(channel.buildEof());
      await this.sendEncrypted(channel.buildClose());
    } catch {
    }
  }
  clearPendingSFTPChannelOpen(channel) {
    const pending = this.pendingSFTPChannelOpen;
    if (!pending || channel && pending.channel !== channel) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingSFTPChannelOpen = null;
  }
  requestId(value, required = true) {
    if (typeof value === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(value)) return value;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (!required) return void 0;
    throw new Error("Invalid SFTP request identifier");
  }
  path(value) {
    if (typeof value !== "string") throw new Error("Invalid remote path");
    return value;
  }
  sendSFTPJson(value) {
    if (this.sftpWebSocket?.readyState === WebSocket.OPEN) this.sftpWebSocket.send(JSON.stringify(value));
  }
  sendSFTPBinary(data) {
    if (this.sftpWebSocket?.readyState === WebSocket.OPEN) this.sftpWebSocket.send(data);
  }
  sendSFTPError(operation, message, requestId) {
    this.sendSFTPJson({ type: "sftp_error", operation, message, requestId });
  }
  queueInput(data) {
    if (data.length === 0) return;
    if (this.phase !== "ready") throw new Error("Terminal is not ready");
    if (this.queuedBytes + data.length > MAX_QUEUED_INPUT) throw new Error("Terminal input queue limit exceeded");
    this.inputQueue.push(data);
    this.queuedBytes += data.length;
    void this.flushInput();
  }
  async flushInput() {
    if (this.flushingInput || this.phase !== "ready") return;
    this.flushingInput = true;
    try {
      while (this.inputQueue.length > 0 && this.phase === "ready") {
        const first = this.inputQueue[0];
        const chunk = this.shellChannel.takeChannelDataChunk(first, this.queueHeadOffset);
        if (!chunk) return;
        await this.sendChannelData(this.shellChannel, chunk);
        this.queueHeadOffset += chunk.bytesConsumed;
        this.queuedBytes -= chunk.bytesConsumed;
        if (this.queueHeadOffset === first.length) {
          this.inputQueue.shift();
          this.queueHeadOffset = 0;
        }
      }
    } finally {
      this.flushingInput = false;
    }
  }
  async resize(cols, rows) {
    if (typeof cols !== "number" || typeof rows !== "number" || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 1e3 || rows < 5 || rows > 1e3) throw new Error("Invalid terminal size");
    if (this.phase === "ready") await this.sendEncrypted(this.shellChannel.buildWindowChange(cols, rows));
  }
  async adjustLocalWindow(channel) {
    const amount = channel.takeLocalWindowAdjustment(LOCAL_WINDOW_THRESHOLD);
    if (amount !== null) await this.sendEncrypted(channel.buildWindowAdjust(amount));
  }
  async handleGlobalRequest(payload) {
    if (payload.length < 6) throw new Error("Malformed global request");
    const nameLength = readUint32(payload, 1);
    if (5 + nameLength >= payload.length) throw new Error("Malformed global request");
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(5, 5 + nameLength));
    } catch {
      throw new Error("Malformed global request name");
    }
    if (payload[5 + nameLength] > 1) throw new Error("Malformed global request reply flag");
    const wantsReply = payload[5 + nameLength] === 1;
    if (wantsReply && this.encryptor) await this.sendEncrypted(new Uint8Array([SSH_MSG_REQUEST_FAILURE]));
  }
  startKeepalive() {
    this.keepaliveTimer = setInterval(() => {
      if (this.phase === "closed") return;
      if (this.keepalivePending >= 3) {
        this.fail(new Error("SSH keepalive timed out"), "keepalive_timeout");
        return;
      }
      this.keepalivePending++;
      const payload = new Uint8Array(1 + 4 + KEEPALIVE_NAME.length + 1);
      payload[0] = SSH_MSG_GLOBAL_REQUEST;
      new DataView(payload.buffer).setUint32(1, KEEPALIVE_NAME.length, false);
      payload.set(KEEPALIVE_NAME, 5);
      payload[payload.length - 1] = 1;
      void this.sendEncrypted(payload).catch((error) => this.fail(error, "keepalive_failed"));
    }, 25e3);
  }
  async sendPlain(payload) {
    await this.serialSend(async () => {
      const packet = await SSHPacketBuilder.build(payload, 8, null, this.sendSequence);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }
  async sendEncrypted(payload) {
    await this.serialSend(async () => {
      if (!this.encryptor) throw new Error("SSH encryption is not initialized");
      const spec = getCipherSpec(this.cipherC2S);
      const packet = await SSHPacketBuilder.build(payload, spec.blockSize, (data, sequence, aad) => this.encryptor.encrypt(data, sequence, aad), this.sendSequence, spec.aead, this.signer ? (data, sequence) => this.signer.sign(data, sequence) : void 0);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }
  async sendChannelData(channel, chunk) {
    await this.serialSend(async () => {
      if (!this.encryptor) throw new Error("SSH encryption is not initialized");
      const spec = getCipherSpec(this.cipherC2S);
      const packet = await SSHPacketBuilder.buildWithPayloadWriter(chunk.payloadLength, (target, offset) => channel.writeChannelDataPayload(target, offset, chunk.source, chunk.sourceOffset, chunk.bytesConsumed), spec.blockSize, (data, sequence, aad) => this.encryptor.encrypt(data, sequence, aad), this.sendSequence, spec.aead, this.signer ? (data, sequence) => this.signer.sign(data, sequence) : void 0);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }
  async serialSend(operation) {
    const next = this.sendChain.then(operation);
    this.sendChain = next.catch(() => void 0);
    await next;
  }
  async write(data) {
    const writer = this.writer ?? this.socket.writable.getWriter();
    this.writer = writer;
    await writer.write(data);
  }
  readBytes(bytes, offset) {
    if (offset + 4 > bytes.length) throw new Error("Malformed SSH key data");
    const length = readUint32(bytes, offset);
    if (length > bytes.length - offset - 4) throw new Error("Malformed SSH key data");
    return { value: bytes.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
  }
  readString(bytes, offset) {
    const field = this.readBytes(bytes, offset);
    try {
      return { value: new TextDecoder("utf-8", { fatal: true }).decode(field.value), next: field.next };
    } catch {
      throw new Error("Malformed SSH text field");
    }
  }
  sshEcdsaToRaw(signature, coordinateBytes) {
    const rField = this.readBytes(signature, 0);
    const sField = this.readBytes(signature, rField.next);
    if (sField.next !== signature.length) throw new Error("Malformed ECDSA signature trailing data");
    const trim = (value) => {
      if (value.length === 0 || (value[0] & 128) !== 0) throw new Error("ECDSA signature integers must be positive");
      if (value.length > 1 && value[0] === 0 && (value[1] & 128) === 0) throw new Error("ECDSA signature integer is not minimally encoded");
      const normalized = value.length > 1 && value[0] === 0 ? value.subarray(1) : value;
      if (normalized.every((byte) => byte === 0)) throw new Error("ECDSA signature integers must be non-zero");
      return normalized;
    };
    const r = trim(rField.value);
    const s = trim(sField.value);
    if (r.length > coordinateBytes || s.length > coordinateBytes) throw new Error("Invalid ECDSA signature");
    const result = new Uint8Array(coordinateBytes * 2);
    result.set(r, coordinateBytes - r.length);
    result.set(s, coordinateBytes * 2 - s.length);
    return result;
  }
  base64(bytes) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=+$/, "");
  }
  base64UrlUnsigned(bytes) {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    return this.base64(bytes.subarray(start)).replace(/\+/g, "-").replace(/\//g, "_");
  }
  validateDisconnect(payload) {
    if (payload.length < 13) throw new Error("Malformed SSH disconnect message");
    let offset = 5;
    offset = this.readBytes(payload, offset).next;
    offset = this.readBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error("Malformed SSH disconnect message");
  }
  validateDebug(payload) {
    if (payload.length < 10 || payload[1] > 1) throw new Error("Malformed SSH debug message");
    let offset = 2;
    offset = this.readBytes(payload, offset).next;
    offset = this.readBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error("Malformed SSH debug message");
  }
  validateAuthFailure(payload) {
    if (payload.length < 6) throw new Error("Malformed SSH authentication failure");
    const methodsLength = readUint32(payload, 1);
    if (methodsLength > payload.length - 6 || methodsLength + 6 !== payload.length) {
      throw new Error("Malformed SSH authentication failure");
    }
    const partialSuccess = payload[payload.length - 1];
    if (partialSuccess > 1) throw new Error("Malformed SSH authentication partial-success flag");
    if (partialSuccess === 1) throw new Error("Multi-factor SSH authentication is not supported");
    let methods;
    try {
      methods = new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(5, 5 + methodsLength));
    } catch {
      throw new Error("Malformed SSH authentication methods");
    }
    if (methods && methods.split(",").some((method) => method.length === 0 || !/^[A-Za-z0-9@._+-]+$/.test(method))) {
      throw new Error("Malformed SSH authentication methods");
    }
    return methods ? methods.split(",") : [];
  }
  isHostKeyAlgorithmCompatible(negotiated, keyType) {
    if (!negotiated) return false;
    if (negotiated === keyType) return true;
    return keyType === "ssh-rsa" && (negotiated === "rsa-sha2-256" || negotiated === "rsa-sha2-512");
  }
  status(event, message) {
    this.sendJson({ type: "status", event, message });
  }
  sendJson(value) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(value));
  }
  fail(error, event) {
    const message = error instanceof Error ? error.message : String(error);
    const retryable = !(error instanceof SSHAuthDefectError);
    this.sendJson({ type: "error", event, message, ...retryable ? {} : { retryable: false } });
    this.close(false, retryable ? 1011 : 4001);
  }
};

// edgessh/cf-sockets-shim.ts
var impl = null;
function __setConnect(fn) {
  impl = fn;
}

// ssh-engine-entry.ts
var CLOUD_SSH_ENGINE_VERSION = 2;
var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64DecodeToBytes(s) {
  const clean2 = String(s || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const out = [];
  let acc = 0, bits = 0;
  for (const ch of clean2) {
    if (ch === "=") break;
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = acc << 6 | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push(acc >> bits & 255);
    }
  }
  return new Uint8Array(out);
}
function concatBytes(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
var FrameStub = class {
  readyState = 1;
  // WebSocket.OPEN
  closed = false;
  onFrame = null;
  queue = [];
  waiter = null;
  send(data) {
    if (typeof data !== "string") return;
    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      return;
    }
    if (this.onFrame) {
      try {
        this.onFrame(obj);
      } catch {
      }
    }
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(obj);
    } else this.queue.push(obj);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }
  // Next frame, or null on timeout / stub close.
  next(timeoutMs) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve(null);
      }, Math.max(1, timeoutMs));
      this.waiter = (f) => {
        clearTimeout(timer);
        resolve(f);
      };
    });
  }
  // Next frame matching pred (non-matching frames are dropped — used on
  // the SFTP control channel where only replies matter), or null.
  async waitFor(pred, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (; ; ) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const f = await this.next(left);
      if (!f) return null;
      if (pred(f)) return f;
    }
  }
};
var SSH_SHELL_PROBE_CMD = "if test -x /bin/bash; then echo __MESH_SHELL_IS_BASH__; elif test -x /bin/sh; then echo __MESH_SHELL_IS_PLAIN_SH__; else echo __MESH_SHELL_IS_NONE__; fi";
function sshShellFromProbe(stdout) {
  const t = String(stdout || "");
  if (t.includes("__MESH_SHELL_IS_BASH__")) return "/bin/bash";
  if (t.includes("__MESH_SHELL_IS_PLAIN_SH__")) return "/bin/sh";
  if (t.includes("__MESH_SHELL_IS_NONE__")) return null;
  return void 0;
}
function posixShellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
function wrapSshExecCommand(shell, command) {
  if (!shell) return command;
  const wrapped = "exec " + shell + " -c " + posixShellQuote(command);
  return new TextEncoder().encode(wrapped).length <= 4096 ? wrapped : command;
}
function sshTerminalExecLine(shell) {
  return shell === "/bin/bash" ? "exec /bin/bash -l" : "exec " + shell;
}
function guardHostKeys(stub, session, cfg, sink) {
  stub.onFrame = (f) => {
    if (f && f.type === "host_key" && typeof f.fingerprint === "string" && f.fingerprint) {
      sink.fingerprint = f.fingerprint;
      if (f.trusted === false) {
        session.handleClientMessage(JSON.stringify({
          type: "host_key_decision",
          accept: !cfg.fingerprint,
          fingerprint: f.fingerprint
        })).catch(() => {
        });
      }
    }
  };
}
function sessionConfig(cfg, extra) {
  const auth = cfg.password ? { authMethod: "password", password: cfg.password } : { authMethod: "publickey", privateKey: cfg.privateKey };
  return {
    type: "connect",
    host: cfg.host,
    port: cfg.port || 22,
    username: cfg.username,
    ...auth,
    expectedFingerprint: cfg.fingerprint || void 0,
    cols: 80,
    rows: 24,
    term: "xterm-256color",
    ...extra
  };
}
var TermStub = class {
  readyState = 1;
  // WebSocket.OPEN
  closed = false;
  onFrame = null;
  onData = null;
  onJson = null;
  onClosed = null;
  send(data) {
    if (typeof data === "string") {
      let obj;
      try {
        obj = JSON.parse(data);
      } catch {
        return;
      }
      if (this.onFrame) {
        try {
          this.onFrame(obj);
        } catch {
        }
      }
      if (this.onJson) {
        try {
          this.onJson(obj);
        } catch {
        }
      }
      return;
    }
    let bytes = null;
    if (data instanceof Uint8Array) bytes = data;
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    if (bytes && this.onData) {
      try {
        this.onData(bytes);
      } catch {
      }
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    if (this.onClosed) {
      try {
        this.onClosed();
      } catch {
      }
    }
  }
};
var STREAM_SESSION_LIFETIME_MS = 54e5;
function createCloudSsh(deps) {
  if (!deps || typeof deps.connect !== "function") throw new Error("createCloudSsh: deps.connect is required");
  __setConnect(deps.connect);
  async function execRaw(cfg, command, timeoutMs, signal, onChunk) {
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new FrameStub();
    const session = new SSHSession(stub, socket, sessionConfig(cfg, {
      mode: "exec",
      command,
      timeoutMs
    }));
    const hostKeySink = {};
    guardHostKeys(stub, session, cfg, hostKeySink);
    session.start().catch(() => {
    });
    const outParts = [], errParts = [];
    const chunkDec = new TextDecoder();
    let exitCode = null, error = "", timedOut = false, aborted = false;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs + 5e3 : Infinity;
    try {
      for (; ; ) {
        if (signal && signal.aborted) {
          aborted = true;
          break;
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          timedOut = exitCode === null && !error;
          break;
        }
        const f = await stub.next(Math.min(left, 250));
        if (!f) {
          if (stub.closed) {
            if (exitCode === null && !error) timedOut = true;
            break;
          }
          continue;
        }
        if (f.type === "exec_output") {
          const bytes = b64DecodeToBytes(f.data || "");
          if (f.stream === "stderr") errParts.push(bytes);
          else outParts.push(bytes);
          if (onChunk) {
            try {
              onChunk(f.stream === "stderr" ? "stderr" : "stdout", chunkDec.decode(bytes, { stream: true }));
            } catch {
            }
          }
        } else if (f.type === "exec_result") {
          exitCode = typeof f.exitCode === "number" ? f.exitCode : 0;
          break;
        } else if (f.type === "error") {
          error = String(f.message || f.event || "ssh error");
          if (f.event === "session_timeout" || /timed?\s*out|timeout/i.test(error)) timedOut = true;
          break;
        }
      }
    } finally {
      try {
        socket.close();
      } catch {
      }
    }
    const dec = new TextDecoder();
    return {
      exitCode: exitCode === null ? -1 : exitCode,
      stdout: dec.decode(concatBytes(outParts)),
      stderr: dec.decode(concatBytes(errParts)),
      error,
      timedOut,
      aborted,
      hostFingerprint: hostKeySink.fingerprint
    };
  }
  const shellCache = /* @__PURE__ */ new Map();
  const shellInflight = /* @__PURE__ */ new Map();
  function shellCacheKey(cfg) {
    return (cfg.username || "") + "@" + (cfg.host || "") + ":" + (cfg.port || 22);
  }
  function resolveSshShell(cfg) {
    const key = shellCacheKey(cfg);
    if (shellCache.has(key)) return Promise.resolve(shellCache.get(key));
    const flying = shellInflight.get(key);
    if (flying) return flying;
    const p = (async () => {
      try {
        const r = await execRaw(cfg, SSH_SHELL_PROBE_CMD, 15e3);
        const v = sshShellFromProbe(r && r.stdout);
        if (v !== void 0) shellCache.set(key, v);
        return v === void 0 ? null : v;
      } catch {
        return null;
      } finally {
        shellInflight.delete(key);
      }
    })();
    shellInflight.set(key, p);
    return p;
  }
  async function exec(cfg, command, timeoutMs, signal, onChunk) {
    const shell = await resolveSshShell(cfg);
    return execRaw(cfg, wrapSshExecCommand(shell, command), timeoutMs, signal, onChunk);
  }
  async function upload(cfg, remotePath, data, timeoutMs) {
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new FrameStub();
    const sftpStub = new FrameStub();
    const session = new SSHSession(stub, socket, sessionConfig(cfg, {
      mode: "sftp",
      timeoutMs
    }));
    guardHostKeys(stub, session, cfg, {});
    session.attachSFTPWebSocket(sftpStub);
    session.start().catch(() => {
    });
    const fail = (m) => new Error(m);
    try {
      const ready = await stub.waitFor((f) => f.type === "ready" || f.type === "error", timeoutMs);
      if (!ready) throw fail("ssh sftp: no auth result before timeout");
      if (ready.type === "error") throw fail("ssh sftp: " + String(ready.message || ready.event || "connect failed"));
      await session.handleSFTPClientMessage(JSON.stringify({ type: "sftp_init" }));
      const sftpReady = await sftpStub.waitFor((f) => f.type === "sftp_ready" || f.type === "sftp_error", timeoutMs);
      if (!sftpReady || sftpReady.type !== "sftp_ready") {
        throw fail("ssh sftp: init failed" + (sftpReady && sftpReady.message ? ": " + sftpReady.message : ""));
      }
      const requestId = "mesh-up-" + Math.random().toString(36).slice(2, 10);
      await session.handleSFTPClientMessage(JSON.stringify({
        type: "sftp_upload_start",
        requestId,
        path: remotePath,
        size: data.length,
        overwrite: false
      }));
      const upReady = await sftpStub.waitFor(
        (f) => f.type === "sftp_upload_ready" && f.requestId === requestId || f.type === "sftp_error",
        timeoutMs
      );
      if (!upReady || upReady.type !== "sftp_upload_ready") {
        throw fail("ssh sftp: upload start failed" + (upReady && upReady.message ? ": " + upReady.message : ""));
      }
      const SLICE = 32768;
      for (let off = 0; off < data.length; off += SLICE) {
        const slice = data.subarray(off, Math.min(data.length, off + SLICE));
        const buf = new ArrayBuffer(slice.length);
        new Uint8Array(buf).set(slice);
        await session.handleSFTPClientMessage(buf);
      }
      await session.handleSFTPClientMessage(JSON.stringify({ type: "sftp_upload_end", requestId }));
      const done = await sftpStub.waitFor(
        (f) => f.type === "sftp_upload_complete" && f.requestId === requestId || f.type === "sftp_error",
        timeoutMs
      );
      if (!done || done.type !== "sftp_upload_complete") {
        throw fail("ssh sftp: upload did not complete" + (done && done.message ? ": " + done.message : ""));
      }
    } finally {
      try {
        socket.close();
      } catch {
      }
    }
  }
  async function openTerminal(cfg, opts) {
    const shellMode = opts.shellMode || "default";
    const shell = shellMode === "default" ? await resolveSshShell(cfg) : null;
    const shellExec = shellMode === "native" ? void 0 : shellMode === "custom" ? String(opts.shellCmd || "").trim() || void 0 : shell ? sshTerminalExecLine(shell) : void 0;
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new TermStub();
    const session = new SSHSession(stub, socket, sessionConfig(cfg, {
      cols: Math.max(10, Math.min(1e3, opts.cols || 80)),
      rows: Math.max(5, Math.min(1e3, opts.rows || 24)),
      shellExec
    }));
    const hostKeySink = {};
    guardHostKeys(stub, session, cfg, hostKeySink);
    stub.onData = (bytes) => {
      if (opts.onData) opts.onData(bytes);
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      let closeFired = false;
      let lastError = "";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          session.close();
        } catch {
        }
        try {
          socket.close();
        } catch {
        }
        reject(new Error("ssh terminal: no shell before open timeout"));
      }, Math.max(1e3, opts.openTimeoutMs || 3e4));
      const fireClose = (error) => {
        if (closeFired) return;
        closeFired = true;
        if (opts.onClose) {
          try {
            opts.onClose({ error });
          } catch {
          }
        }
      };
      stub.onJson = (f) => {
        if (!f || typeof f !== "object") return;
        if (f.type === "ready") {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            fingerprint: hostKeySink.fingerprint || "",
            input(data) {
              if (stub.closed || !data) return;
              session.handleClientMessage(JSON.stringify({ type: "input", data })).catch(() => {
              });
            },
            resize(cols, rows) {
              if (stub.closed) return;
              session.handleClientMessage(JSON.stringify({ type: "resize", cols, rows })).catch(() => {
              });
            },
            close() {
              closeFired = true;
              try {
                session.close(true);
              } catch {
              }
              try {
                socket.close();
              } catch {
              }
            }
          });
        } else if (f.type === "error") {
          lastError = String(f.message || f.event || "ssh error");
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try {
              socket.close();
            } catch {
            }
            reject(new Error(lastError));
          }
        }
      };
      stub.onClosed = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(lastError || "ssh connection closed before the shell was ready"));
          return;
        }
        fireClose(lastError || null);
      };
      session.start().catch((e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e || "ssh session failed to start")));
        }
      });
    });
  }
  class SftpStub {
    readyState = 1;
    // WebSocket.OPEN
    closed = false;
    items = [];
    waiters = [];
    send(data) {
      let item = null;
      if (typeof data === "string") {
        try {
          item = { json: JSON.parse(data) };
        } catch {
          return;
        }
      } else if (data instanceof Uint8Array) item = { bin: data };
      else if (data instanceof ArrayBuffer) item = { bin: new Uint8Array(data) };
      else return;
      const w = this.waiters.shift();
      if (w) w(item);
      else this.items.push(item);
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      const ws = this.waiters.splice(0);
      for (const w of ws) w(null);
    }
    next(timeoutMs) {
      if (this.items.length) return Promise.resolve(this.items.shift());
      if (this.closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const i = this.waiters.indexOf(done);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(null);
        }, Math.max(1, timeoutMs));
        const done = (it) => {
          clearTimeout(timer);
          resolve(it);
        };
        this.waiters.push(done);
      });
    }
  }
  async function withSftp(cfg, timeoutMs, fn, lifetimeMs) {
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new FrameStub();
    const sftp = new SftpStub();
    const session = new SSHSession(stub, socket, sessionConfig(cfg, {
      mode: "sftp",
      timeoutMs: lifetimeMs ?? timeoutMs
    }));
    const hostKeySink = {};
    guardHostKeys(stub, session, cfg, hostKeySink);
    session.attachSFTPWebSocket(sftp);
    session.start().catch(() => {
    });
    try {
      const ready = await stub.waitFor((f) => f.type === "ready" || f.type === "error", timeoutMs);
      if (!ready) throw new Error("ssh sftp: no auth result before timeout");
      if (ready.type === "error") throw new Error("ssh sftp: " + String(ready.message || ready.event || "connect failed"));
      let seq = 0;
      const rid = () => "mesh-fs-" + ++seq + "-" + Math.random().toString(36).slice(2, 8);
      const send = (obj) => session.handleSFTPClientMessage(JSON.stringify(obj));
      const waitJson = async (pred, ms) => {
        const deadline = Date.now() + ms;
        for (; ; ) {
          const left = deadline - Date.now();
          if (left <= 0) return null;
          const it = await sftp.next(left);
          if (!it) return null;
          if (it.json && pred(it.json)) return it.json;
        }
      };
      const rpc = async (type, fields, resultType, ms) => {
        const requestId = rid();
        await send({ type, requestId, ...fields });
        const deadline = Date.now() + ms;
        for (; ; ) {
          const left = deadline - Date.now();
          if (left <= 0) throw new Error("ssh sftp " + type + ": timeout");
          const it = await sftp.next(left);
          if (!it) throw new Error("ssh sftp " + type + ": channel closed");
          if (!it.json) continue;
          const f = it.json;
          if (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)) {
            throw new Error("ssh sftp " + type + ": " + String(f.message || f.reason || "error"));
          }
          if (f.type === resultType && f.requestId === requestId) return f;
        }
      };
      const client = {
        list: (path, ms) => rpc("sftp_list", { path }, "sftp_list_result", ms),
        mkdir: (path, ms) => rpc("sftp_mkdir", { path }, "sftp_mkdir_result", ms),
        removeFile: (path, ms) => rpc("sftp_delete", { path }, "sftp_delete_result", ms),
        rmdir: (path, ms) => rpc("sftp_rmdir", { path }, "sftp_rmdir_result", ms),
        rename: (oldPath, newPath, ms) => rpc("sftp_rename", { oldPath, newPath }, "sftp_rename_result", ms),
        async download(path, limit, ms) {
          const requestId = rid();
          await send({ type: "sftp_download", requestId, path });
          const parts = [];
          let total = 0;
          let size = null;
          let cancelled = false;
          const deadline = Date.now() + ms;
          for (; ; ) {
            const left = deadline - Date.now();
            if (left <= 0) throw new Error("ssh sftp download: timeout");
            const it = await sftp.next(cancelled ? Math.min(left, 2e3) : left);
            if (!it) {
              if (cancelled) break;
              throw new Error("ssh sftp download: channel closed");
            }
            if (it.bin) {
              if (!cancelled) {
                if (total + it.bin.length <= limit) {
                  parts.push(it.bin);
                  total += it.bin.length;
                } else {
                  const keep = limit - total;
                  if (keep > 0) {
                    parts.push(it.bin.subarray(0, keep));
                    total += keep;
                  }
                  cancelled = true;
                  await send({ type: "sftp_download_cancel", requestId }).catch(() => {
                  });
                }
              }
              continue;
            }
            const f = it.json;
            if (f.type === "sftp_download_start" && f.requestId === requestId) {
              if (typeof f.size === "number") size = f.size;
            } else if (f.type === "sftp_download_done" && f.requestId === requestId) {
              if (typeof f.size === "number") size = f.size;
              break;
            } else if (f.type === "sftp_download_cancelled" && f.requestId === requestId) {
              break;
            } else if (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)) {
              if (cancelled) break;
              throw new Error("ssh sftp download: " + String(f.message || f.reason || "error"));
            }
          }
          const totalSize = size === null ? total : size;
          return { bytes: concatBytes(parts), size: totalSize, truncated: totalSize > total };
        },
        // Streaming download: same wire loop as download(), but each
        // binary frame goes straight to onChunk (never accumulated)
        // and the timeout is an IDLE timeout — the deadline resets on
        // every frame, so a long transfer over a slow link lives as
        // long as frames keep arriving. Crossing the byte limit sends
        // sftp_download_cancel and reports truncated, exactly like
        // download(); an onChunk throw cancels and propagates.
        async downloadStream(path, limit, idleMs, onChunk) {
          const requestId = rid();
          await send({ type: "sftp_download", requestId, path, maxBytes: limit });
          let total = 0;
          let size = null;
          let cancelled = false;
          let lastActivity = Date.now();
          for (; ; ) {
            const left = lastActivity + idleMs - Date.now();
            if (left <= 0) throw new Error("ssh sftp download: idle timeout");
            const it = await sftp.next(cancelled ? Math.min(left, 2e3) : left);
            if (!it) {
              if (cancelled) break;
              if (Date.now() - lastActivity > idleMs) throw new Error("ssh sftp download: idle timeout");
              throw new Error("ssh sftp download: channel closed");
            }
            lastActivity = Date.now();
            if (it.bin) {
              if (!cancelled) {
                if (total + it.bin.length <= limit) {
                  total += it.bin.length;
                  try {
                    await onChunk(it.bin);
                  } catch (e) {
                    cancelled = true;
                    await send({ type: "sftp_download_cancel", requestId }).catch(() => {
                    });
                    throw e;
                  }
                } else {
                  const keep = limit - total;
                  if (keep > 0) {
                    total += keep;
                    try {
                      await onChunk(it.bin.subarray(0, keep));
                    } catch (e) {
                      cancelled = true;
                      await send({ type: "sftp_download_cancel", requestId }).catch(() => {
                      });
                      throw e;
                    }
                  }
                  cancelled = true;
                  await send({ type: "sftp_download_cancel", requestId }).catch(() => {
                  });
                }
              }
              continue;
            }
            const f = it.json;
            if (f.type === "sftp_download_start" && f.requestId === requestId) {
              if (typeof f.size === "number") size = f.size;
            } else if (f.type === "sftp_download_done" && f.requestId === requestId) {
              if (typeof f.size === "number") size = f.size;
              break;
            } else if (f.type === "sftp_download_cancelled" && f.requestId === requestId) {
              break;
            } else if (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)) {
              if (cancelled) break;
              throw new Error("ssh sftp download: " + String(f.message || f.reason || "error"));
            }
          }
          const totalSize = size === null ? total : size;
          return { size: totalSize, received: total, truncated: totalSize > total };
        },
        async uploadStream(path, size, overwrite, ms, producer, maxBytes, writeWindow) {
          const requestId = rid();
          await send({ type: "sftp_upload_start", requestId, path, size, overwrite, maxBytes });
          const upReady = await waitJson(
            (f) => f.type === "sftp_upload_ready" && f.requestId === requestId || f.type === "sftp_error" && (!f.requestId || f.requestId === requestId),
            ms
          );
          if (!upReady || upReady.type !== "sftp_upload_ready") {
            throw new Error("ssh sftp upload: start failed" + (upReady && upReady.message ? ": " + upReady.message : ""));
          }
          const window = Number.isInteger(writeWindow) ? Math.min(SFTP_WRITE_WINDOW_MAX, Math.max(1, writeWindow)) : 1;
          let batch = [];
          let sent = 0;
          let peakWrites = 0;
          const flush = async () => {
            const chunks = batch;
            batch = [];
            peakWrites = Math.max(peakWrites, chunks.length);
            let timer;
            try {
              await Promise.race([
                session.writeSFTPUploadBatch(chunks),
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error("ssh sftp upload: write confirmation stalled >45s")), 45e3);
                })
              ]);
            } finally {
              clearTimeout(timer);
            }
          };
          for (; ; ) {
            const chunk = await producer();
            if (!chunk) break;
            for (let off = 0; off < chunk.length; off += TRANSFER_CHUNK_SIZE) {
              const slice = chunk.subarray(off, off + TRANSFER_CHUNK_SIZE);
              batch.push(slice);
              sent += slice.length;
              if (batch.length === window) await flush();
            }
          }
          if (sent !== size) throw new Error(`ssh sftp upload: producer yielded ${sent} bytes, expected ${size}`);
          if (batch.length) await flush();
          await send({ type: "sftp_upload_end", requestId });
          const done = await waitJson(
            (f) => f.type === "sftp_upload_complete" && f.requestId === requestId || f.type === "sftp_error" && (!f.requestId || f.requestId === requestId),
            ms
          );
          if (!done || done.type !== "sftp_upload_complete") {
            throw new Error("ssh sftp upload: did not complete" + (done && done.message ? ": " + done.message : ""));
          }
          return { size: done.size, mtime: done.mtime, writeWindow: window, peakWrites };
        },
        async upload(path, data, overwrite, ms) {
          const requestId = rid();
          await send({ type: "sftp_upload_start", requestId, path, size: data.length, overwrite });
          const upReady = await waitJson(
            (f) => f.type === "sftp_upload_ready" && f.requestId === requestId || f.type === "sftp_error" && (!f.requestId || f.requestId === requestId),
            ms
          );
          if (!upReady || upReady.type !== "sftp_upload_ready") {
            throw new Error("ssh sftp upload: start failed" + (upReady && upReady.message ? ": " + upReady.message : ""));
          }
          const SLICE = 32768;
          for (let off = 0; off < data.length; off += SLICE) {
            const slice = data.subarray(off, Math.min(data.length, off + SLICE));
            const buf = new ArrayBuffer(slice.length);
            new Uint8Array(buf).set(slice);
            await session.handleSFTPClientMessage(buf);
          }
          await send({ type: "sftp_upload_end", requestId });
          const done = await waitJson(
            (f) => f.type === "sftp_upload_complete" && f.requestId === requestId || f.type === "sftp_error" && (!f.requestId || f.requestId === requestId),
            ms
          );
          if (!done || done.type !== "sftp_upload_complete") {
            throw new Error("ssh sftp upload: did not complete" + (done && done.message ? ": " + done.message : ""));
          }
          return done;
        }
      };
      await send({ type: "sftp_init" });
      const sftpReady = await waitJson((f) => f.type === "sftp_ready" || f.type === "sftp_error", timeoutMs);
      if (!sftpReady || sftpReady.type !== "sftp_ready") {
        throw new Error("ssh sftp: init failed" + (sftpReady && sftpReady.message ? ": " + sftpReady.message : ""));
      }
      const out = await fn(client, sftpReady);
      return { ...out, hostFingerprint: hostKeySink.fingerprint };
    } finally {
      try {
        socket.close();
      } catch {
      }
    }
  }
  async function fsHome(cfg, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (_client, ready) => ({ home: String(ready.cwd || "") }));
  }
  async function fsList(cfg, path, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (client) => {
      const r = await client.list(path, timeoutMs);
      return { path: String(r.path || path), entries: Array.isArray(r.entries) ? r.entries : [], isTruncated: !!r.isTruncated };
    });
  }
  async function fsRead(cfg, path, maxBytes, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (client) => client.download(path, Math.max(1, maxBytes), timeoutMs));
  }
  async function fsWrite(cfg, path, data, overwrite, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (client) => {
      const done = await client.upload(path, data, overwrite, timeoutMs);
      return { size: typeof done.size === "number" ? done.size : data.length, mtime: typeof done.mtime === "number" ? done.mtime : void 0 };
    });
  }
  async function fsReadStream(cfg, path, onChunk, timeoutMs, maxBytes) {
    const lim = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : Number.MAX_SAFE_INTEGER;
    return withSftp(cfg, timeoutMs, async (client) => client.downloadStream(path, lim, timeoutMs, onChunk), STREAM_SESSION_LIFETIME_MS);
  }
  async function fsWriteStream(cfg, path, size, producer, overwrite, timeoutMs, maxBytes, writeWindow = 1) {
    const lim = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : Number.MAX_SAFE_INTEGER;
    return withSftp(cfg, timeoutMs, (client) => client.uploadStream(path, size, overwrite, timeoutMs, producer, lim, writeWindow), STREAM_SESSION_LIFETIME_MS);
  }
  async function fsMkdir(cfg, path, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (client) => {
      await client.mkdir(path, timeoutMs);
      return {};
    });
  }
  async function fsRemove(cfg, path, directory, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (client) => {
      if (directory) await client.rmdir(path, timeoutMs);
      else await client.removeFile(path, timeoutMs);
      return {};
    });
  }
  async function fsRename(cfg, oldPath, newPath, timeoutMs) {
    return withSftp(cfg, timeoutMs, async (client) => {
      await client.rename(oldPath, newPath, timeoutMs);
      return {};
    });
  }
  return { exec, upload, openTerminal, fsHome, fsList, fsRead, fsWrite, fsReadStream, fsWriteStream, fsMkdir, fsRemove, fsRename };
}
export {
  CLOUD_SSH_ENGINE_VERSION,
  UPLOAD_WINDOW_CHUNKS as SFTP_WRITE_WINDOW_DEFAULT,
  SFTP_WRITE_WINDOW_MAX,
  SSH_SHELL_PROBE_CMD,
  createCloudSsh,
  posixShellQuote,
  sshShellFromProbe,
  sshTerminalExecLine,
  wrapSshExecCommand
};
/*! MIT License. Copyright 2015-2018 Richard Moore <me@ricmoo.com>. See LICENSE.txt. */
