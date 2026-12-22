// Build-time stand-in for the "cloudflare:sockets" module.
//
// EdgeSSH's session.ts imports { connect } from "cloudflare:sockets" at
// module scope. The mesh bundles the engine with esbuild and aliases that
// specifier to THIS file, so the committed ssh-engine.js contains no
// cloudflare import at all (it stays importable from plain Node, which the
// test harness relies on) and the real connect() is injected at runtime by
// worker.js via createCloudSsh({ connect }) — dependency injection instead
// of a hard platform dependency.

type ConnectFn = (address: { hostname: string; port: number }) => unknown;

let impl: ConnectFn | null = null;

export function __setConnect(fn: ConnectFn): void {
  impl = fn;
}

export function connect(address: { hostname: string; port: number }): unknown {
  if (!impl) throw new Error("cloud ssh engine: connect() was not injected");
  return impl(address);
}
