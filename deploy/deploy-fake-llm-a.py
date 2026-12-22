#!/usr/bin/env python3
"""Deploy/delete the throwaway fake-LLM Worker (mesh-fake-llm) used for
the cloud-agent E2E. Same account + credential route as deploy.py.
Usage: deploy-fake-llm.py [deploy|delete]"""
import json
import os
import sys

import requests

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, ensure_allowed_url

ACCOUNT = os.environ.get("CF_ACCOUNT_ID", "").strip()
BASE = "https://api.cloudflare.com/client/v4"
SCRIPT = "mesh-fake-llm"
SRC = "/home/hatch/workspace/paseo-mesh/deploy/fake-llm-worker.js"


def call(method, path, **kwargs):
    url = BASE + path
    ensure_allowed_url(url, ["api.cloudflare.com"])
    env_tok = os.environ.get("CF_API_TOKEN")
    if env_tok:
        headers = {"Authorization": f"Bearer {env_tok}", **kwargs.pop("headers", {})}
    else:
        entry = dynamic_credential_entry("custom.cloudflare-a", "access_token")
        headers = {"Authorization": f"Bearer {entry['surrogate']}", **kwargs.pop("headers", {})}
    resp = requests.request(method, url, headers=headers, timeout=60, **kwargs)
    try:
        data = resp.json()
    except ValueError:
        data = {"raw": resp.text[:500]}
    return resp.status_code, data


def main():
    if not ACCOUNT:
        raise SystemExit("Set CF_ACCOUNT_ID before managing the Worker.")
    mode = sys.argv[1] if len(sys.argv) > 1 else "deploy"
    if mode == "delete":
        status, data = call("DELETE", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}")
        print(json.dumps({"step": "delete", "http": status, "success": data.get("success"), "errors": data.get("errors")}))
        return 0 if data.get("success") else 1
    with open(SRC, "rb") as f:
        code = f.read()
    metadata = {"main_module": "worker.js", "compatibility_date": "2024-11-01"}
    files = {
        "metadata": (None, json.dumps(metadata), "application/json"),
        "worker.js": ("worker.js", code, "application/javascript+module"),
    }
    status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}", files=files)
    print(json.dumps({"step": "upload", "http": status, "success": data.get("success"), "errors": data.get("errors")}))
    if not data.get("success"):
        return 1
    status, data = call("POST", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/subdomain",
                        json={"enabled": True, "previews_enabled": False})
    print(json.dumps({"step": "subdomain", "http": status, "success": data.get("success"),
                      "result": data.get("result"), "errors": data.get("errors")}))
    return 0 if data.get("success") else 1


if __name__ == "__main__":
    sys.exit(main())
