#!/bin/sh
# Build worker/paseo-engine.js from paseo-engine-entry.ts (esbuild bundle,
# same toolchain as the SSH engine build). Run from worker/.
set -e
ESBUILD="${ESBUILD:-$HOME/workspace/paseo-mesh/cloud-spike/node_modules/.bin/esbuild}"
"$ESBUILD" paseo-engine-entry.ts --bundle --format=esm --platform=neutral --outfile=paseo-engine.js
gzip -c paseo-engine.js | wc -c
