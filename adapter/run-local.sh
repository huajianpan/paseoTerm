#!/bin/bash
# Local adapter launcher for THIS VM's peer (@muse, srv_demo_muse).
# ALLOW_EXEC=1: enabled 2026-11-19 at the user's own /exec testing in the mesh UI.
cd "$(dirname "$0")"
export MESH_URL=wss://paseo-mesh.example.workers.dev
export MESH_TOKEN=$(cat ~/workspace/paseo-mesh/.mesh-token)
export PEER_ID=srv_demo_muse
# Bridge mode: this adapter also serves peers A+B; their daemon connections are read from ~/.paseo/hosts.json at runtime.
export BRIDGE_PEERS=srv_demo_a,srv_demo_b
# Per-peer agent providers for bridged dispatch (the local DEFAULT_PROVIDER=pi
# does not exist on A; claude is verified working there). B runs pi (installed
# 2026-11-20, backend mirrors A's gateway; user approved the daemon restart
# that flipped it available).
export BRIDGE_PROVIDERS=srv_demo_a=claude,srv_demo_b=pi
export PASEO_BIN=$HOME/.npm-global/bin/paseo
export DEFAULT_PROVIDER=pi
export ALLOW_EXEC=1
exec node adapter.mjs >> adapter.log 2>&1
