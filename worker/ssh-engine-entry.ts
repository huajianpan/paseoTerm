// Cloud SSH engine for paseo-mesh: a thin, promise-based wrapper around
// the vendored EdgeSSH stack (worker/edgessh/, Apache-2.0, see its
// LICENSE). Bundled by esbuild into the committed plain-JS module
// worker/ssh-engine.js; deploy.py uploads it next to worker.js.
//
// The engine knows nothing about the mesh: worker.js injects the Workers
// `connect` from cloudflare:sockets (aliased to a shim at bundle time, see
// edgessh/cf-sockets-shim.ts) and per-peer configs whose privateKey is the
// DECRYPTED PEM (decryption happens in worker.js; keys never live here).
//
// API (mirrors the adapter-side ssh core's observable semantics):
//   createCloudSsh({ connect }) -> {
//     exec(cfg, command, timeoutMs, signal?) -> { exitCode, stdout, stderr, error, timedOut, aborted, hostFingerprint }
//       (signal: a {aborted} object the caller flips to abort — closing
//        the connection drops the session and kills the remote command)
//     upload(cfg, remotePath, data /* Uint8Array */, timeoutMs) -> void (throws on failure)
//     openTerminal(cfg, { cols, rows, onData, onClose }) -> Promise<TerminalHandle>
//     fsHome/fsList/fsRead/fsWrite/fsMkdir/fsRemove/fsRename(cfg, ..., timeoutMs)
//       -> SFTP file operations (fsRead caps at maxBytes and reports the
//          true size + truncated flag; fsWrite overwrite=true is the
//          handler's temp-file + rename, false is create-exclusive)
//   }
// cfg = { host, port, username, privateKey?, password?, fingerprint? }
// (password set -> password auth; otherwise publickey auth.)
//
// Shell selection (SHELL-BASH): exec commands and interactive
// terminals run under a per-peer RESOLVED shell — /bin/bash when the
// peer has one, else /bin/sh, else sshd's login-shell default —
// probed once per peer and cached (see sshShellFromProbe and friends
// below). Without this, the interpreter would be whatever the
// account's passwd shell happens to be.
// exec/upload open a fresh SSH connection per operation, exactly like
// the adapter spawning one ssh process per call. openTerminal holds ONE
// interactive shell channel (PTY) open until the handle is closed, the
// remote shell exits, or the transport dies.
//
// Host-key policy (all paths): a pinned fingerprint is verified by
// EdgeSSH and a mismatch prompt is auto-REJECTED (fail fast, see below).
// With NO pin, the presented key is auto-ACCEPTED (OpenSSH accept-new
// semantics) and reported back (hostFingerprint / handle.fingerprint)
// so the caller can persist it as the pin — trust on first use.

import { SSHSession, SFTP_WRITE_WINDOW_MAX } from "./edgessh/src/backend/session";
import { TRANSFER_CHUNK_SIZE, UPLOAD_WINDOW_CHUNKS } from "./edgessh/src/backend/sftp-handler";
import { __setConnect } from "./edgessh/cf-sockets-shim";

export const CLOUD_SSH_ENGINE_VERSION = 2;
export { SFTP_WRITE_WINDOW_MAX, UPLOAD_WINDOW_CHUNKS as SFTP_WRITE_WINDOW_DEFAULT };

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64DecodeToBytes(s: string): Uint8Array {
  const clean = String(s || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const out: number[] = [];
  let acc = 0, bits = 0;
  for (const ch of clean) {
    if (ch === "=") break;
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  return new Uint8Array(out);
}
function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n); let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// A stand-in for the WebSocket EdgeSSH talks to: it records JSON frames
// and lets the engine consume them one at a time, in order. Binary sends
// (SFTP downloads) are ignored — the mesh never downloads via SFTP.
class FrameStub {
  readyState = 1; // WebSocket.OPEN
  closed = false;
  onFrame: ((f: any) => void) | null = null;
  private queue: any[] = [];
  private waiter: ((f: any) => void) | null = null;
  send(data: unknown): void {
    if (typeof data !== "string") return;
    let obj: any; try { obj = JSON.parse(data); } catch { return; }
    if (this.onFrame) { try { this.onFrame(obj); } catch { /* hook must not break the session */ } }
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(obj); }
    else this.queue.push(obj);
  }
  close(): void {
    this.closed = true; this.readyState = 3;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(null); }
  }
  // Next frame, or null on timeout / stub close.
  next(timeoutMs: number): Promise<any> {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiter = null; resolve(null); }, Math.max(1, timeoutMs));
      this.waiter = (f) => { clearTimeout(timer); resolve(f); };
    });
  }
  // Next frame matching pred (non-matching frames are dropped — used on
  // the SFTP control channel where only replies matter), or null.
  async waitFor(pred: (f: any) => boolean, timeoutMs: number): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const f = await this.next(left);
      if (!f) return null;
      if (pred(f)) return f;
    }
  }
}

interface SshCfg {
  host: string; port: number; username: string;
  privateKey?: string; password?: string; fingerprint?: string;
}

// SHELL-BASH: mesh-launched shells default to /bin/bash, falling back
// to /bin/sh when the peer has no executable bash (user 2026-11-25).
// sshd picks both exec and terminal shells from the account's login
// shell — an account property, not a mesh guarantee — so the engine
// probes each peer once and then names the resolved shell explicitly.
// The probe line is plain POSIX: it runs identically under sh, bash
// and dash. Probe tokens are deliberately non-overlapping so the
// parser can match on substrings safely.
export const SSH_SHELL_PROBE_CMD = "if test -x /bin/bash; then echo __MESH_SHELL_IS_BASH__; elif test -x /bin/sh; then echo __MESH_SHELL_IS_PLAIN_SH__; else echo __MESH_SHELL_IS_NONE__; fi";
// Parse a shell probe's output: "/bin/bash" | "/bin/sh" | null (the
// probe ran and the box has neither — leave sshd's default alone) |
// undefined (no token seen: inconclusive, do not cache).
export function sshShellFromProbe(stdout: string): string | null | undefined {
  const t = String(stdout || "");
  if (t.includes("__MESH_SHELL_IS_BASH__")) return "/bin/bash";
  if (t.includes("__MESH_SHELL_IS_PLAIN_SH__")) return "/bin/sh";
  if (t.includes("__MESH_SHELL_IS_NONE__")) return null;
  return undefined;
}
// POSIX single-quote a string so a shell passes it through verbatim
// as one argument (byte-for-byte; embedded quotes become '\'' ).
export function posixShellQuote(s: string): string {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
// Run a command under the resolved shell: sshd will execute the line
// with the account's login shell, whose only job is to exec the
// resolved one (same pid, same process group — the mesh pid-prefix
// contract is preserved). The exec channel rejects commands over
// 4096 UTF-8 bytes, so an over-long wrapped line falls back to the
// bare command (today's behavior) instead of failing outright.
export function wrapSshExecCommand(shell: string | null, command: string): string {
  if (!shell) return command;
  const wrapped = "exec " + shell + " -c " + posixShellQuote(command);
  return new TextEncoder().encode(wrapped).length <= 4096 ? wrapped : command;
}
// The exec line an interactive terminal runs on its PTY channel to
// land in the resolved shell: bash as a login shell (matching what a
// classic shell request would have started), sh plainly (dash has no
// portable -l).
export function sshTerminalExecLine(shell: string): string {
  return shell === "/bin/bash" ? "exec /bin/bash -l" : "exec " + shell;
}

// Host-key prompts: when EdgeSSH cannot verify the host key against
// the pin it asks the "client" to confirm interactively (30s wait) — a
// headless engine must answer immediately. Pinned config: reject (fail
// fast — a mismatch is a real alarm). Unpinned config: accept and
// remember the presented fingerprint in `sink` (TOFU; the caller
// persists it as the pin). Trusted frames also land in `sink`, so the
// observed fingerprint is always available after a connect.
function guardHostKeys(stub: { onFrame: ((f: any) => void) | null }, session: SSHSession, cfg: SshCfg, sink: { fingerprint?: string }): void {
  stub.onFrame = (f) => {
    if (f && f.type === "host_key" && typeof f.fingerprint === "string" && f.fingerprint) {
      sink.fingerprint = f.fingerprint;
      if (f.trusted === false) {
        (session as any).handleClientMessage(JSON.stringify({
          type: "host_key_decision", accept: !cfg.fingerprint, fingerprint: f.fingerprint,
        })).catch(() => {});
      }
    }
  };
}

function sessionConfig(cfg: SshCfg, extra: Record<string, unknown>): Record<string, unknown> {
  const auth = cfg.password
    ? { authMethod: "password", password: cfg.password }
    : { authMethod: "publickey", privateKey: cfg.privateKey };
  return {
    type: "connect",
    host: cfg.host, port: cfg.port || 22, username: cfg.username,
    ...auth,
    expectedFingerprint: cfg.fingerprint || undefined,
    cols: 80, rows: 24, term: "xterm-256color",
    ...extra,
  };
}

// The WebSocket stand-in for an interactive terminal session: PUSH
// model (unlike FrameStub's pull queue). String sends are EdgeSSH's
// JSON control frames (ready / error / host_key / status ...); binary
// sends are raw shell output bytes, forwarded verbatim to onData.
class TermStub {
  readyState = 1; // WebSocket.OPEN
  closed = false;
  onFrame: ((f: any) => void) | null = null;
  onData: ((bytes: Uint8Array) => void) | null = null;
  onJson: ((f: any) => void) | null = null;
  onClosed: (() => void) | null = null;
  send(data: unknown): void {
    if (typeof data === "string") {
      let obj: any; try { obj = JSON.parse(data); } catch { return; }
      if (this.onFrame) { try { this.onFrame(obj); } catch { /* hook must not break the session */ } }
      if (this.onJson) { try { this.onJson(obj); } catch { /* ditto */ } }
      return;
    }
    let bytes: Uint8Array | null = null;
    if (data instanceof Uint8Array) bytes = data;
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    if (bytes && this.onData) { try { this.onData(bytes); } catch { /* ditto */ } }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    if (this.onClosed) { try { this.onClosed(); } catch { /* ditto */ } }
  }
}

export interface CloudSshTerminal {
  fingerprint: string;
  input(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

// Absolute session lifetime for STREAMING SFTP sessions. The
// session config's timeoutMs is a hard lifetime cap (see withSftp),
// and a 512 MiB transfer at observed channel rates (~150 KB/s) can
// legitimately run ~55 min; 90 min leaves headroom while the
// streams' own idle/progress watchdogs catch real stalls in
// seconds-to-minutes. (The xcopy layer above caps a whole copy at
// 1800s regardless.)
const STREAM_SESSION_LIFETIME_MS = 5400000;

export function createCloudSsh(deps: { connect: (address: { hostname: string; port: number }) => any }) {
  if (!deps || typeof deps.connect !== "function") throw new Error("createCloudSsh: deps.connect is required");
  __setConnect(deps.connect);

  async function execRaw(cfg: SshCfg, command: string, timeoutMs: number, signal?: { aborted?: boolean }, onChunk?: (stream: string, text: string) => void): Promise<{ exitCode: number; stdout: string; stderr: string; error: string; timedOut: boolean; aborted: boolean; hostFingerprint?: string }> {
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new FrameStub();
    const session = new SSHSession(stub as any, socket, sessionConfig(cfg, {
      mode: "exec", command, timeoutMs,
    }) as any);
    const hostKeySink: { fingerprint?: string } = {};
    guardHostKeys(stub, session, cfg, hostKeySink);
    (session as any).start().catch(() => {});
    const outParts: Uint8Array[] = [], errParts: Uint8Array[] = [];
    const chunkDec = new TextDecoder();
    let exitCode: number | null = null, error = "", timedOut = false, aborted = false;
    // LIMITS-UNIFY: timeoutMs <= 0 means no deadline at all (the wait
    // still ends on the abort signal or when the connection drops);
    // a positive timeout gets the session timer plus this backstop.
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs + 5000 : Infinity;
    try {
      for (;;) {
        // Abort: the caller flips signal.aborted; the finally below then
        // closes the socket, which drops the SSH session and kills the
        // remote command with it (same teardown as a timeout kill).
        if (signal && signal.aborted) { aborted = true; break; }
        const left = deadline - Date.now();
        if (left <= 0) { timedOut = exitCode === null && !error; break; }
        // Wait in slices so an abort lands within ~250ms instead of
        // only when the next frame (or the full deadline) arrives.
        const f = await stub.next(Math.min(left, 250));
        if (!f) {
          if ((stub as any).closed) { if (exitCode === null && !error) timedOut = true; break; }
          continue;
        }
        if (f.type === "exec_output") {
          const bytes = b64DecodeToBytes(f.data || "");
          if (f.stream === "stderr") errParts.push(bytes); else outParts.push(bytes);
          if (onChunk) { try { onChunk(f.stream === "stderr" ? "stderr" : "stdout", chunkDec.decode(bytes, { stream: true })); } catch { /* hook must not break the exec */ } }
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
      try { socket.close(); } catch { /* already closed */ }
    }
    const dec = new TextDecoder();
    return {
      exitCode: exitCode === null ? -1 : exitCode,
      stdout: dec.decode(concatBytes(outParts)),
      stderr: dec.decode(concatBytes(errParts)),
      error, timedOut, aborted,
      hostFingerprint: hostKeySink.fingerprint,
    };
  }

  // SHELL-BASH resolution: one probe per peer (username@host:port),
  // cached for the engine's lifetime. Only conclusive results are
  // cached — an inconclusive probe (transport hiccup, exotic login
  // shell that cannot run the POSIX probe) leaves the peer
  // uncached so the next call re-probes instead of pinning it to
  // the login shell forever.
  const shellCache = new Map<string, string | null>();
  const shellInflight = new Map<string, Promise<string | null>>();
  function shellCacheKey(cfg: SshCfg): string {
    return (cfg.username || "") + "@" + (cfg.host || "") + ":" + (cfg.port || 22);
  }
  function resolveSshShell(cfg: SshCfg): Promise<string | null> {
    const key = shellCacheKey(cfg);
    if (shellCache.has(key)) return Promise.resolve(shellCache.get(key)!);
    const flying = shellInflight.get(key);
    if (flying) return flying;
    const p = (async () => {
      try {
        const r = await execRaw(cfg, SSH_SHELL_PROBE_CMD, 15000);
        const v = sshShellFromProbe(r && r.stdout);
        if (v !== undefined) shellCache.set(key, v);
        return v === undefined ? null : v;
      } catch { return null; }
      finally { shellInflight.delete(key); }
    })();
    shellInflight.set(key, p);
    return p;
  }

  // Public exec: the command runs under the peer's resolved shell
  // (bash by default, sh as the fallback); with no resolution the
  // bare command keeps today's login-shell behavior.
  async function exec(cfg: SshCfg, command: string, timeoutMs: number, signal?: { aborted?: boolean }, onChunk?: (stream: string, text: string) => void): Promise<{ exitCode: number; stdout: string; stderr: string; error: string; timedOut: boolean; aborted: boolean; hostFingerprint?: string }> {
    const shell = await resolveSshShell(cfg);
    return execRaw(cfg, wrapSshExecCommand(shell, command), timeoutMs, signal, onChunk);
  }

  async function upload(cfg: SshCfg, remotePath: string, data: Uint8Array, timeoutMs: number): Promise<void> {
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new FrameStub();
    const sftpStub = new FrameStub();
    const session = new SSHSession(stub as any, socket, sessionConfig(cfg, {
      mode: "sftp", timeoutMs,
    }) as any);
    guardHostKeys(stub, session, cfg, {});
    (session as any).attachSFTPWebSocket(sftpStub as any);
    (session as any).start().catch(() => {});
    const fail = (m: string) => new Error(m);
    try {
      const ready = await stub.waitFor((f) => f.type === "ready" || f.type === "error", timeoutMs);
      if (!ready) throw fail("ssh sftp: no auth result before timeout");
      if (ready.type === "error") throw fail("ssh sftp: " + String(ready.message || ready.event || "connect failed"));
      await (session as any).handleSFTPClientMessage(JSON.stringify({ type: "sftp_init" }));
      const sftpReady = await sftpStub.waitFor((f) => f.type === "sftp_ready" || f.type === "sftp_error", timeoutMs);
      if (!sftpReady || sftpReady.type !== "sftp_ready") {
        throw fail("ssh sftp: init failed" + (sftpReady && sftpReady.message ? ": " + sftpReady.message : ""));
      }
      const requestId = "mesh-up-" + Math.random().toString(36).slice(2, 10);
      await (session as any).handleSFTPClientMessage(JSON.stringify({
        type: "sftp_upload_start", requestId, path: remotePath, size: data.length, overwrite: false,
      }));
      const upReady = await sftpStub.waitFor(
        (f) => (f.type === "sftp_upload_ready" && f.requestId === requestId) || f.type === "sftp_error", timeoutMs);
      if (!upReady || upReady.type !== "sftp_upload_ready") {
        throw fail("ssh sftp: upload start failed" + (upReady && upReady.message ? ": " + upReady.message : ""));
      }
      // SFTP handler caps one binary frame at 64 KiB; feed 32 KiB slices,
      // each awaited so its write queue stays ordered and shallow.
      const SLICE = 32768;
      for (let off = 0; off < data.length; off += SLICE) {
        const slice = data.subarray(off, Math.min(data.length, off + SLICE));
        const buf = new ArrayBuffer(slice.length);
        new Uint8Array(buf).set(slice);
        await (session as any).handleSFTPClientMessage(buf);
      }
      await (session as any).handleSFTPClientMessage(JSON.stringify({ type: "sftp_upload_end", requestId }));
      const done = await sftpStub.waitFor(
        (f) => (f.type === "sftp_upload_complete" && f.requestId === requestId) || f.type === "sftp_error", timeoutMs);
      if (!done || done.type !== "sftp_upload_complete") {
        throw fail("ssh sftp: upload did not complete" + (done && done.message ? ": " + done.message : ""));
      }
    } finally {
      try { socket.close(); } catch { /* already closed */ }
    }
  }

  // One interactive shell (PTY) over a fresh SSH connection. Resolves
  // once the shell is ready; rejects on a pre-ready error, a closed
  // transport, or the open timeout. After resolution, onClose fires
  // exactly once: { error: null } when the remote shell exited (the
  // session ended cleanly), { error } on a transport/auth failure.
  async function openTerminal(cfg: SshCfg, opts: {
    cols?: number; rows?: number; openTimeoutMs?: number;
    shellMode?: "default" | "native" | "custom"; shellCmd?: string;
    onData?: (bytes: Uint8Array) => void;
    onClose?: (info: { error: string | null }) => void;
  }): Promise<CloudSshTerminal> {
    const shellMode = opts.shellMode || "default";
    const shell = shellMode === "default" ? await resolveSshShell(cfg) : null;
    const shellExec = shellMode === "native" ? undefined
      : shellMode === "custom" ? String(opts.shellCmd || "").trim() || undefined
        : shell ? sshTerminalExecLine(shell) : undefined;
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new TermStub();
    const session = new SSHSession(stub as any, socket, sessionConfig(cfg, {
      cols: Math.max(10, Math.min(1000, opts.cols || 80)),
      rows: Math.max(5, Math.min(1000, opts.rows || 24)),
      shellExec,
    }) as any);
    const hostKeySink: { fingerprint?: string } = {};
    guardHostKeys(stub, session, cfg, hostKeySink);
    stub.onData = (bytes) => { if (opts.onData) opts.onData(bytes); };
    return new Promise<CloudSshTerminal>((resolve, reject) => {
      let settled = false;   // promise resolved or rejected
      let closeFired = false;
      let lastError = "";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { session.close(); } catch { /* noop */ }
        try { socket.close(); } catch { /* noop */ }
        reject(new Error("ssh terminal: no shell before open timeout"));
      }, Math.max(1000, opts.openTimeoutMs || 30000));
      const fireClose = (error: string | null) => {
        if (closeFired) return;
        closeFired = true;
        if (opts.onClose) { try { opts.onClose({ error }); } catch { /* noop */ } }
      };
      stub.onJson = (f) => {
        if (!f || typeof f !== "object") return;
        if (f.type === "ready") {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            fingerprint: hostKeySink.fingerprint || "",
            input(data: string) {
              if (stub.closed || !data) return;
              (session as any).handleClientMessage(JSON.stringify({ type: "input", data })).catch(() => {});
            },
            resize(cols: number, rows: number) {
              if (stub.closed) return;
              (session as any).handleClientMessage(JSON.stringify({ type: "resize", cols, rows })).catch(() => {});
            },
            close() {
              // Intentional close: suppress the onClose callback (the
              // caller already knows) and tear the transport down.
              closeFired = true;
              try { session.close(true); } catch { /* noop */ }
              try { socket.close(); } catch { /* noop */ }
            },
          });
        } else if (f.type === "error") {
          lastError = String(f.message || f.event || "ssh error");
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { socket.close(); } catch { /* noop */ }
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
      (session as any).start().catch((e: any) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e || "ssh session failed to start")));
        }
      });
    });
  }

  // ---- SFTP file operations -------------------------------------------
  // One short-lived SFTP session per call, like exec/upload. The stub
  // keeps JSON control frames and binary payload frames in ONE ordered
  // queue (downloads interleave the two on the same channel).
  class SftpStub {
    readyState = 1; // WebSocket.OPEN
    closed = false;
    private items: any[] = [];
    private waiters: ((it: any) => void)[] = [];
    send(data: unknown): void {
      let item: any = null;
      if (typeof data === "string") {
        try { item = { json: JSON.parse(data) }; } catch { return; }
      } else if (data instanceof Uint8Array) item = { bin: data };
      else if (data instanceof ArrayBuffer) item = { bin: new Uint8Array(data) };
      else return;
      const w = this.waiters.shift();
      if (w) w(item); else this.items.push(item);
    }
    close(): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      const ws = this.waiters.splice(0);
      for (const w of ws) w(null);
    }
    next(timeoutMs: number): Promise<any> {
      if (this.items.length) return Promise.resolve(this.items.shift());
      if (this.closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const i = this.waiters.indexOf(done);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(null);
        }, Math.max(1, timeoutMs));
        const done = (it: any) => { clearTimeout(timer); resolve(it); };
        this.waiters.push(done);
      });
    }
  }

  async function withSftp<T>(cfg: SshCfg, timeoutMs: number, fn: (client: any, ready: any) => Promise<T>, lifetimeMs?: number): Promise<T & { hostFingerprint?: string }> {
    const socket = deps.connect({ hostname: cfg.host, port: cfg.port || 22 });
    const stub = new FrameStub();
    const sftp = new SftpStub();
    // The session's config timeoutMs is an ABSOLUTE lifetime timer
    // (SSHSession.start() fails the whole session when it fires), not
    // an idle timeout. Buffered one-shot ops live well inside it, but
    // a streaming transfer at real-world channel rates needs minutes
    // to tens of minutes — those callers pass lifetimeMs so the
    // session survives the transfer; their own idle/progress
    // watchdogs (downloadStream's idle clock, uploadStream's
    // progress-driven completion wait) remain the actual guards.
    // The auth/ready wait below keeps the caller's timeoutMs.
    const session = new SSHSession(stub as any, socket, sessionConfig(cfg, {
      mode: "sftp", timeoutMs: lifetimeMs ?? timeoutMs,
    }) as any);
    const hostKeySink: { fingerprint?: string } = {};
    guardHostKeys(stub, session, cfg, hostKeySink);
    (session as any).attachSFTPWebSocket(sftp as any);
    (session as any).start().catch(() => {});
    try {
      const ready = await stub.waitFor((f) => f.type === "ready" || f.type === "error", timeoutMs);
      if (!ready) throw new Error("ssh sftp: no auth result before timeout");
      if (ready.type === "error") throw new Error("ssh sftp: " + String(ready.message || ready.event || "connect failed"));
      let seq = 0;
      const rid = () => "mesh-fs-" + (++seq) + "-" + Math.random().toString(36).slice(2, 8);
      const send = (obj: any) => (session as any).handleSFTPClientMessage(JSON.stringify(obj));
      // Next JSON frame matching pred; binary frames are dropped (only
      // the download loop consumes binaries, and it reads raw items).
      const waitJson = async (pred: (f: any) => boolean, ms: number): Promise<any> => {
        const deadline = Date.now() + ms;
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) return null;
          const it = await sftp.next(left);
          if (!it) return null;
          if (it.json && pred(it.json)) return it.json;
        }
      };
      const rpc = async (type: string, fields: Record<string, unknown>, resultType: string, ms: number): Promise<any> => {
        const requestId = rid();
        await send({ type, requestId, ...fields });
        const deadline = Date.now() + ms;
        for (;;) {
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
        list: (path: string, ms: number) => rpc("sftp_list", { path }, "sftp_list_result", ms),
        mkdir: (path: string, ms: number) => rpc("sftp_mkdir", { path }, "sftp_mkdir_result", ms),
        removeFile: (path: string, ms: number) => rpc("sftp_delete", { path }, "sftp_delete_result", ms),
        rmdir: (path: string, ms: number) => rpc("sftp_rmdir", { path }, "sftp_rmdir_result", ms),
        rename: (oldPath: string, newPath: string, ms: number) => rpc("sftp_rename", { oldPath, newPath }, "sftp_rename_result", ms),
        async download(path: string, limit: number, ms: number): Promise<{ bytes: Uint8Array; size: number; truncated: boolean }> {
          const requestId = rid();
          await send({ type: "sftp_download", requestId, path });
          const parts: Uint8Array[] = [];
          let total = 0;
          let size: number | null = null;
          let cancelled = false;
          const deadline = Date.now() + ms;
          for (;;) {
            const left = deadline - Date.now();
            if (left <= 0) throw new Error("ssh sftp download: timeout");
            const it = await sftp.next(cancelled ? Math.min(left, 2000) : left);
            if (!it) {
              if (cancelled) break; // we already hold the requested prefix
              throw new Error("ssh sftp download: channel closed");
            }
            if (it.bin) {
              if (!cancelled) {
                if (total + it.bin.length <= limit) { parts.push(it.bin); total += it.bin.length; }
                else {
                  const keep = limit - total;
                  if (keep > 0) { parts.push(it.bin.subarray(0, keep)); total += keep; }
                  cancelled = true;
                  await send({ type: "sftp_download_cancel", requestId }).catch(() => {});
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
        async downloadStream(path: string, limit: number, idleMs: number, onChunk: (chunk: Uint8Array) => void | Promise<void>): Promise<{ size: number; received: number; truncated: boolean }> {
          const requestId = rid();
          await send({ type: "sftp_download", requestId, path, maxBytes: limit });
          let total = 0;
          let size: number | null = null;
          let cancelled = false;
          let lastActivity = Date.now();
          for (;;) {
            const left = lastActivity + idleMs - Date.now();
            if (left <= 0) throw new Error("ssh sftp download: idle timeout");
            const it = await sftp.next(cancelled ? Math.min(left, 2000) : left);
            if (!it) {
              if (cancelled) break; // we already hold the requested prefix
              if (Date.now() - lastActivity > idleMs) throw new Error("ssh sftp download: idle timeout");
              throw new Error("ssh sftp download: channel closed");
            }
            lastActivity = Date.now();
            if (it.bin) {
              if (!cancelled) {
                if (total + it.bin.length <= limit) {
                  total += it.bin.length;
                  try { await onChunk(it.bin); }
                  catch (e) {
                    cancelled = true;
                    await send({ type: "sftp_download_cancel", requestId }).catch(() => {});
                    throw e;
                  }
                } else {
                  const keep = limit - total;
                  if (keep > 0) {
                    total += keep;
                    try { await onChunk(it.bin.subarray(0, keep)); }
                    catch (e) {
                      cancelled = true;
                      await send({ type: "sftp_download_cancel", requestId }).catch(() => {});
                      throw e;
                    }
                  }
                  cancelled = true;
                  await send({ type: "sftp_download_cancel", requestId }).catch(() => {});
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
        async uploadStream(path: string, size: number, overwrite: boolean, ms: number,
          producer: () => Promise<Uint8Array | null>, maxBytes: number, writeWindow: number): Promise<any> {
          const requestId = rid();
          await send({ type: "sftp_upload_start", requestId, path, size, overwrite, maxBytes });
          const upReady = await waitJson(
            (f) => (f.type === "sftp_upload_ready" && f.requestId === requestId) || (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)), ms);
          if (!upReady || upReady.type !== "sftp_upload_ready") {
            throw new Error("ssh sftp upload: start failed" + (upReady && upReady.message ? ": " + upReady.message : ""));
          }
          const window = Number.isInteger(writeWindow) ? Math.min(SFTP_WRITE_WINDOW_MAX, Math.max(1, writeWindow)) : 1;
          let batch: Uint8Array[] = [];
          let sent = 0;
          let peakWrites = 0;
          const flush = async () => {
            const chunks = batch;
            batch = [];
            peakWrites = Math.max(peakWrites, chunks.length);
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                session.writeSFTPUploadBatch(chunks),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ssh sftp upload: write confirmation stalled >45s")), 45000); }),
              ]);
            } finally { clearTimeout(timer); }
          };
          for (;;) {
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
            (f) => (f.type === "sftp_upload_complete" && f.requestId === requestId) || (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)), ms);
          if (!done || done.type !== "sftp_upload_complete") {
            throw new Error("ssh sftp upload: did not complete" + (done && done.message ? ": " + done.message : ""));
          }
          return { size: done.size, mtime: done.mtime, writeWindow: window, peakWrites };
        },
        async upload(path: string, data: Uint8Array, overwrite: boolean, ms: number): Promise<any> {
          const requestId = rid();
          await send({ type: "sftp_upload_start", requestId, path, size: data.length, overwrite });
          const upReady = await waitJson(
            (f) => (f.type === "sftp_upload_ready" && f.requestId === requestId) || (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)), ms);
          if (!upReady || upReady.type !== "sftp_upload_ready") {
            throw new Error("ssh sftp upload: start failed" + (upReady && upReady.message ? ": " + upReady.message : ""));
          }
          const SLICE = 32768;
          for (let off = 0; off < data.length; off += SLICE) {
            const slice = data.subarray(off, Math.min(data.length, off + SLICE));
            const buf = new ArrayBuffer(slice.length);
            new Uint8Array(buf).set(slice);
            await (session as any).handleSFTPClientMessage(buf);
          }
          await send({ type: "sftp_upload_end", requestId });
          const done = await waitJson(
            (f) => (f.type === "sftp_upload_complete" && f.requestId === requestId) || (f.type === "sftp_error" && (!f.requestId || f.requestId === requestId)), ms);
          if (!done || done.type !== "sftp_upload_complete") {
            throw new Error("ssh sftp upload: did not complete" + (done && done.message ? ": " + done.message : ""));
          }
          return done;
        },
      };
      await send({ type: "sftp_init" });
      const sftpReady = await waitJson((f) => f.type === "sftp_ready" || f.type === "sftp_error", timeoutMs);
      if (!sftpReady || sftpReady.type !== "sftp_ready") {
        throw new Error("ssh sftp: init failed" + (sftpReady && sftpReady.message ? ": " + sftpReady.message : ""));
      }
      const out = await fn(client, sftpReady);
      return { ...out, hostFingerprint: hostKeySink.fingerprint };
    } finally {
      try { socket.close(); } catch { /* already closed */ }
    }
  }

  async function fsHome(cfg: SshCfg, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (_client, ready) => ({ home: String(ready.cwd || "") }));
  }
  async function fsList(cfg: SshCfg, path: string, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (client) => {
      const r = await client.list(path, timeoutMs);
      return { path: String(r.path || path), entries: Array.isArray(r.entries) ? r.entries : [], isTruncated: !!r.isTruncated };
    });
  }
  async function fsRead(cfg: SshCfg, path: string, maxBytes: number, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (client) => client.download(path, Math.max(1, maxBytes), timeoutMs));
  }
  async function fsWrite(cfg: SshCfg, path: string, data: Uint8Array, overwrite: boolean, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (client) => {
      const done = await client.upload(path, data, overwrite, timeoutMs);
      return { size: typeof done.size === "number" ? done.size : data.length, mtime: typeof done.mtime === "number" ? done.mtime : undefined };
    });
  }
  // Streaming variants: timeoutMs is the per-frame idle timeout for
  // the read side (long transfers live while frames keep arriving)
  // and the start/complete wait bound for the write side.
  async function fsReadStream(cfg: SshCfg, path: string, onChunk: (chunk: Uint8Array) => void | Promise<void>, timeoutMs: number, maxBytes?: number) {
    // UNBLOCK-SIZECFG: maxBytes carries the caller's configured stream
    // cap into the backend handler; absent/Infinity = no policy cap.
    const lim = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : Number.MAX_SAFE_INTEGER;
    return withSftp(cfg, timeoutMs, async (client) => client.downloadStream(path, lim, timeoutMs, onChunk), STREAM_SESSION_LIFETIME_MS);
  }
  async function fsWriteStream(cfg: SshCfg, path: string, size: number, producer: () => Promise<Uint8Array | null>, overwrite: boolean, timeoutMs: number, maxBytes?: number, writeWindow = 1) {
    const lim = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : Number.MAX_SAFE_INTEGER;
    return withSftp(cfg, timeoutMs, (client) => client.uploadStream(path, size, overwrite, timeoutMs, producer, lim, writeWindow), STREAM_SESSION_LIFETIME_MS);
  }
  async function fsMkdir(cfg: SshCfg, path: string, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (client) => { await client.mkdir(path, timeoutMs); return {}; });
  }
  async function fsRemove(cfg: SshCfg, path: string, directory: boolean, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (client) => {
      if (directory) await client.rmdir(path, timeoutMs); else await client.removeFile(path, timeoutMs);
      return {};
    });
  }
  async function fsRename(cfg: SshCfg, oldPath: string, newPath: string, timeoutMs: number) {
    return withSftp(cfg, timeoutMs, async (client) => { await client.rename(oldPath, newPath, timeoutMs); return {}; });
  }

  return { exec, upload, openTerminal, fsHome, fsList, fsRead, fsWrite, fsReadStream, fsWriteStream, fsMkdir, fsRemove, fsRename };
}
