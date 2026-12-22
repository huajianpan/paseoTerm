#!/usr/bin/env python3
r"""One-shot injector: register a Paseo-direct (cloud) peer in D1.

The pairing offer is a full-access bearer credential. It is obtained
in-process — parsed out of ~/.paseo/hosts.json (--from-hosts) or from a
`paseo pair` subprocess (--self, for this machine's own daemon) — kept
only in this process's memory, piped over stdin to a short-lived node
subprocess that encrypts it with worker.js's own encryptCloudSshKey
(AES-GCM under the mesh SSH_MASTER_KEY envelope), and stored in the D1
table paseo_cloud_peers as ciphertext only. The plaintext offer is
never printed, never written to disk, never in argv.

Usage:
  python3 deploy/inject-paseo-peer.py --self \
    --id '<PEER_ID>' --cwd '<WORKSPACE_PATH>' --provider '<PROVIDER>' \
    --home '<HOME_PATH>' --files-dir '<FILES_PATH>' --sep /
  python3 deploy/inject-paseo-peer.py --from-hosts '<PEER_ID>' \
    --id '<PEER_ID>' --cwd '<WINDOWS_WORKSPACE_PATH>' --provider '<PROVIDER>' \
    --home '<WINDOWS_HOME_PATH>' --files-dir '<WINDOWS_FILES_PATH>' --sep '\'

--enabled 0 stores the row disabled (the peer stays adapter-served);
flipping it to 1 is the cutover, back to 0 the rollback.
"""
import argparse
import base64
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, ensure_allowed_url

import requests

ACCOUNT = os.environ.get("CF_ACCOUNT_ID", "").strip()
BASE = "https://api.cloudflare.com/client/v4"
ROOT = "/home/hatch/workspace/paseo-mesh"
DB_NAME = "paseo-mesh-db"
HOSTS_JSON = os.path.expanduser("~/.paseo/hosts.json")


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


def decode_offer_payload(b64url):
    raw = b64url + "=" * (-len(b64url) % 4)
    return json.loads(base64.urlsafe_b64decode(raw))


def offer_from_hosts(server_id):
    hosts = json.load(open(HOSTS_JSON))
    entries = hosts if isinstance(hosts, list) else hosts.get("hosts") or list(hosts.values())
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        conn = entry.get("connection") or ""
        m = re.search(r"#offer=([A-Za-z0-9_-]+)", conn)
        if not m:
            continue
        offer = decode_offer_payload(m.group(1))
        if offer.get("serverId") == server_id:
            return offer
    raise SystemExit(f"no offer for {server_id} in hosts.json")


def offer_from_pair():
    env = dict(os.environ)
    env["PATH"] = env.get("PATH", "") + ":/home/hatch/.npm-global/bin"
    out = subprocess.run(["paseo", "pair"], capture_output=True, text=True,
                         timeout=60, env=env).stdout
    m = re.search(r"#offer=([A-Za-z0-9_-]+)", out)
    if not m:
        raise SystemExit("could not obtain an offer from `paseo pair`")
    return decode_offer_payload(m.group(1))


def sql_escape(s):
    return "'" + str(s).replace("'", "''") + "'"


def main():
    ap = argparse.ArgumentParser()
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--from-hosts", metavar="SERVER_ID",
                     help="take the offer for this serverId from ~/.paseo/hosts.json")
    src.add_argument("--self", action="store_true",
                     help="take this machine's own offer from `paseo pair`")
    ap.add_argument("--id", required=True, help="peer serverId (must match the offer)")
    ap.add_argument("--cwd", default="")
    ap.add_argument("--provider", default="")
    ap.add_argument("--home", default="")
    ap.add_argument("--files-dir", default="")
    ap.add_argument("--sep", default="/")
    ap.add_argument("--enabled", type=int, default=1)
    args = ap.parse_args()
    if not ACCOUNT:
        ap.error("Set CF_ACCOUNT_ID before adding a peer.")

    offer = offer_from_pair() if args.self else offer_from_hosts(args.from_hosts)
    if offer.get("serverId") != args.id:
        raise SystemExit(f"offer serverId mismatch: offer is for a different peer than --id {args.id}")
    plaintext = json.dumps(offer)
    offer = None  # plaintext string only from here; dropped after encrypt

    master_key = open(os.path.join(ROOT, ".ssh-master-key")).read().strip()
    enc = encrypt(master_key, plaintext)
    plaintext = None

    status, data = call("GET", f"/accounts/{ACCOUNT}/d1/database?per_page=100")
    db = next((d for d in (data.get("result") or []) if d.get("name") == DB_NAME), None)
    if not db:
        raise SystemExit("D1 database not found (run deploy.py first)")
    db_id = db.get("uuid") or db.get("id")

    now_ms = int(time.time() * 1000)
    insert_cfg = (
        "INSERT OR REPLACE INTO paseo_cloud_peers "
        "(id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) "
        f"VALUES ({sql_escape(args.id)}, {sql_escape(enc['keyEnc'])}, {sql_escape(enc['keyIv'])}, "
        f"{1 if args.enabled else 0}, {sql_escape(args.cwd)}, {sql_escape(args.provider)}, "
        f"{sql_escape(args.home)}, {sql_escape(args.files_dir)}, {sql_escape(args.sep)}, {now_ms})"
    )
    status, data = call("POST", f"/accounts/{ACCOUNT}/d1/database/{db_id}/query", json={"sql": insert_cfg})
    if not data.get("success"):
        raise SystemExit(f"D1 write failed: {json.dumps(data.get('errors'), ensure_ascii=False)}")
    print(json.dumps({
        "step": "inject_paseo_peer", "ok": True, "id": args.id,
        "enabled": 1 if args.enabled else 0,
        "offer_stored": "AES-GCM ciphertext only",
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
