#!/usr/bin/env python3
"""One-shot injector: register a Worker-direct (cloud) SSH peer in D1.

Reads a private key file, encrypts it with the mesh SSH master key
(AES-GCM, via worker.js's own encryptCloudSshKey so there is exactly one
crypto implementation), and stores ONLY the ciphertext in the D1 table
ssh_cloud_peers. The plaintext key exists solely inside this process and
the short-lived node subprocess's stdin/stdout pipes — never in argv,
never on disk, never printed.

Usage:
  python3 deploy/inject-cloud-peer.py \
    --id '<PEER_ID>' --name '<PEER_NAME>' --host '<SSH_HOST>' --user '<SSH_USER>' \
    --key-file '<PRIVATE_KEY_PATH>' --known-hosts '<KNOWN_HOSTS_PATH>' \
    [--port 22] [--sandbox-dir ~/paseo-mesh-files]

Requires deploy.py to have run at least once (creates .ssh-master-key and
the D1 schema). The peers registry row is inserted with INSERT OR IGNORE
(kind='ssh'), mirroring the adapter announcement path.
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, ensure_allowed_url

import requests

ACCOUNT = os.environ.get("CF_ACCOUNT_ID", "").strip()
BASE = "https://api.cloudflare.com/client/v4"
ROOT = "/home/hatch/workspace/paseo-mesh"
DB_NAME = "paseo-mesh-db"


def call(method, path, **kwargs):
    url = BASE + path
    ensure_allowed_url(url, ["api.cloudflare.com"])
    entry = dynamic_credential_entry("custom.cloudflare", "access_token")
    headers = {"Authorization": f"Bearer {entry['surrogate']}", **kwargs.pop("headers", {})}
    resp = requests.request(method, url, headers=headers, timeout=60, **kwargs)
    try:
        return resp.status_code, resp.json()
    except ValueError:
        return resp.status_code, {"raw": resp.text[:500]}


def fingerprint_from_known_hosts(path, host):
    """SHA256 fingerprint (ssh-keygen -lf format) for host's key line."""
    for line in open(path):
        parts = line.split()
        if len(parts) >= 3 and host in parts[0].split(","):
            blob = base64.b64decode(parts[2])
            digest = base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")
            return f"SHA256:{digest}"
    raise SystemExit(f"no known_hosts entry for {host} in {path}")


def encrypt(master_key_b64, plaintext):
    """AES-GCM encrypt via worker.js's encryptCloudSshKey (single source
    of truth). Secrets travel over the child's stdin/stdout pipes only."""
    script = (
        "const m = await import('file:///home/hatch/workspace/paseo-mesh/worker/worker.js');"
        "let input = '';"
        "for await (const chunk of process.stdin) input += chunk;"
        "const { master, plaintext } = JSON.parse(input);"
        "const out = await m.encryptCloudSshKey(master, plaintext);"
        "process.stdout.write(JSON.stringify(out));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps({"master": master_key_b64, "plaintext": plaintext}),
        capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise SystemExit("encryption subprocess failed: " + proc.stderr[:300])
    return json.loads(proc.stdout)


def sql_escape(s):
    return "'" + str(s).replace("'", "''") + "'"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--host", required=True)
    ap.add_argument("--user", required=True)
    ap.add_argument("--port", type=int, default=22)
    ap.add_argument("--key-file", required=True)
    ap.add_argument("--known-hosts", default="")
    ap.add_argument("--fingerprint", default="")
    ap.add_argument("--sandbox-dir", default="~/paseo-mesh-files")
    args = ap.parse_args()
    if not ACCOUNT:
        ap.error("Set CF_ACCOUNT_ID before adding a peer.")

    master_key = open(os.path.join(ROOT, ".ssh-master-key")).read().strip()
    plaintext = open(os.path.expanduser(args.key_file)).read()
    fingerprint = args.fingerprint or fingerprint_from_known_hosts(
        os.path.expanduser(args.known_hosts), args.host)
    enc = encrypt(master_key, plaintext)
    plaintext = None  # drop the reference promptly

    status, data = call("GET", f"/accounts/{ACCOUNT}/d1/database?per_page=100")
    db = next((d for d in (data.get("result") or []) if d.get("name") == DB_NAME), None)
    if not db:
        raise SystemExit("D1 database not found (run deploy.py first)")
    db_id = db.get("uuid") or db.get("id")

    now_ms = int(__import__("time").time() * 1000)
    insert_cfg = (
        "INSERT OR REPLACE INTO ssh_cloud_peers "
        "(id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) "
        f"VALUES ({sql_escape(args.id)}, {sql_escape(args.name)}, {sql_escape(args.name)}, "
        f"{sql_escape(args.host)}, {args.port}, {sql_escape(args.user)}, {sql_escape(args.sandbox_dir)}, "
        f"{sql_escape(fingerprint)}, {sql_escape(enc['keyEnc'])}, {sql_escape(enc['keyIv'])}, 1, {now_ms})"
    )
    insert_peer = (
        "INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, groups_json, note, kind) "
        f"VALUES ({sql_escape(args.id)}, {sql_escape(args.name)}, {sql_escape(args.name)}, '', '[]', "
        f"{sql_escape('SSH peer（Worker 直连）')}, 'ssh')"
    )
    for sql in (insert_cfg, insert_peer):
        status, data = call("POST", f"/accounts/{ACCOUNT}/d1/database/{db_id}/query", json={"sql": sql})
        if not data.get("success"):
            raise SystemExit(f"D1 write failed: {json.dumps(data.get('errors'), ensure_ascii=False)}")
    print(json.dumps({
        "step": "inject_cloud_peer", "ok": True, "id": args.id, "name": args.name,
        "host": args.host, "user": args.user, "port": args.port,
        "fingerprint": fingerprint,
        "key_stored": "AES-GCM ciphertext only",
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
