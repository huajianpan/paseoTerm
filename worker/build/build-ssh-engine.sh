#!/bin/sh
# Build worker/ssh-engine.js from ssh-engine-entry.ts (esbuild bundle,
# same toolchain as the paseo engine build). The cloudflare:sockets
# import inside EdgeSSH is aliased to the vendored cf-sockets shim, so
# the bundle carries zero cloudflare imports. Run from worker/.
# (This exact command reproduces the previously committed bundle
# byte-for-byte — verified 2026-11-23 before the exec-abort change.)
set -e
ESBUILD="${ESBUILD:-$HOME/workspace/paseo-mesh/cloud-spike/node_modules/.bin/esbuild}"
"$ESBUILD" ssh-engine-entry.ts --bundle --format=esm --platform=neutral --alias:cloudflare:sockets=./edgessh/cf-sockets-shim.ts --outfile=ssh-engine.js
gzip -c ssh-engine.js | wc -c
