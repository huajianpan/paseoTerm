#!/usr/bin/env python3
"""Deploy paseo-mesh to your Cloudflare account.

Follows the wx-hub playbook: module-format multipart upload, all bindings
declared in the upload metadata (redeploys must replay them verbatim).

Credential: fetched as an hsurr:* surrogate via the custom.cloudflare
connector's dynamic-credential mechanism (same as cf.py) — the real token
never touches disk or stdout.

MESH_TOKEN: generated once, stored ONLY in ROOT/.mesh-token (0600). Never
printed. Reused verbatim on redeploys.

SSH_MASTER_KEY: same pattern (ROOT/.ssh-master-key, 0600, base64 of 32 random
bytes, never printed). It is the AES-GCM master key for the private keys
stored encrypted in D1 ssh_cloud_peers; bound as plain_text per the user's
standing Cloudflare rule.
"""
import base64
import hashlib
import json
import mimetypes
import os
import re
import secrets
import string
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import requests

try:  # optional local credential helper; plain env vars work without it
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import dynamic_credential_entry, ensure_allowed_url
except Exception:
    dynamic_credential_entry = None
    def ensure_allowed_url(url, hosts):
        assert any(h in url for h in hosts), url

ACCOUNT = os.environ.get("CF_ACCOUNT_ID", "").strip()
BASE = "https://api.cloudflare.com/client/v4"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_ROOT = Path(ROOT) / "web"
TOKEN_FILE = os.path.join(ROOT, ".mesh-token")
MASTER_KEY_FILE = os.path.join(ROOT, ".ssh-master-key")
SCRIPT = "paseo-mesh"
DB_NAME = "paseo-mesh-db"
BUILD_VERSION_RE = re.compile(r"/\*__BUILD_VERSION_START__\*/.*?/\*__BUILD_VERSION_END__\*/", re.S)


def make_build_version(root=ROOT):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    try:
        commit = subprocess.run(
            ["git", "-C", root, "rev-parse", "--short=7", "HEAD"],
            check=True, capture_output=True, text=True, timeout=10,
        ).stdout.strip() or "nogit"
        dirty = bool(subprocess.run(
            ["git", "-C", root, "status", "--porcelain"],
            check=True, capture_output=True, text=True, timeout=10,
        ).stdout.strip())
    except (OSError, subprocess.SubprocessError):
        commit, dirty = "nogit", False
    return stamp + "-" + commit + ("-dirty" if dirty else "")


def inject_build_version(code, version):
    replacement = "/*__BUILD_VERSION_START__*/" + json.dumps(version) + "/*__BUILD_VERSION_END__*/"
    code, count = BUILD_VERSION_RE.subn(lambda _match: replacement, code)
    if count != 1:
        raise ValueError("BUILD_VERSION markers not found exactly once in worker.js")
    return code


def call(method, path, *, bearer=None, **kwargs):
    url = BASE + path
    ensure_allowed_url(url, ["api.cloudflare.com"])
    token = bearer or os.environ.get("CF_API_TOKEN")
    if not token:
        token = dynamic_credential_entry("custom.cloudflare", "access_token")["surrogate"] if dynamic_credential_entry else ""
    headers = {"Authorization": f"Bearer {token}", **kwargs.pop("headers", {})}
    resp = requests.request(method, url, headers=headers, timeout=60, **kwargs)
    try:
        data = resp.json()
    except ValueError:
        data = {"raw": resp.text[:1000]}
    return resp.status_code, data


def step(name, status, data):
    ok = data.get("success")
    print(json.dumps({"step": name, "http": status, "success": ok,
                      "errors": data.get("errors")}, ensure_ascii=False))
    return ok


def build_web():
    build_env = os.environ.copy()
    for name in ("CF_API_TOKEN", "MESH_TOKEN", "SSH_MASTER_KEY"):
        build_env.pop(name, None)
    subprocess.run(["npm", "ci", "--include=dev", "--no-audit", "--no-fund"], cwd=WEB_ROOT, env=build_env, check=True)
    subprocess.run(["npm", "run", "build"], cwd=WEB_ROOT, env=build_env, check=True)


def promo_assets():
    assets = {"/promo.html": "public/promo.html"}
    for path in sorted((WEB_ROOT / "public" / "promo").rglob("*")):
        if path.is_file():
            assets["/" + path.relative_to(WEB_ROOT / "public").as_posix()] = path.relative_to(WEB_ROOT).as_posix()
    return assets


PROMO_ASSETS = promo_assets()

HINT_ASSETS = {
    "/hint-catalog.json": "public/hint-catalog.json",
    "/hint-catalog.LICENSE.txt": "public/hint-catalog.LICENSE.txt",
}


def web_asset_manifest(directory):
    manifest = {}
    parts = {}

    def add_asset(route, asset):
        if asset.is_symlink() or not asset.is_file():
            raise ValueError(f"missing or symlinked web asset: {route}")
        content = asset.read_bytes()
        encoded = base64.b64encode(content)
        asset_hash = hashlib.sha256(encoded + asset.suffix[1:].encode("ascii")).hexdigest()[:32]
        content_type = mimetypes.guess_type(route)[0] or "application/octet-stream"
        manifest[route] = {"hash": asset_hash, "size": len(content)}
        parts[asset_hash] = (asset_hash, encoded, content_type)

    for asset in sorted(directory.rglob("*")):
        if asset.is_symlink():
            raise ValueError(f"unexpected symlink in web build: {asset.name}")
        if asset.is_dir():
            continue
        relative = asset.relative_to(directory).as_posix()
        if relative != "index.html" and not re.fullmatch(r"assets/[\w.-]+-[\w-]{8}\.[\w]+", relative, re.ASCII):
            raise ValueError(f"unexpected file in web build: {relative}")
        add_asset("/" + relative, asset)
    if "/index.html" not in manifest:
        raise ValueError("web build is missing index.html")
    # The promo landing page is a standalone static page outside the React
    # build (vite publicDir is off); mount it at the site root explicitly.
    for assets in (PROMO_ASSETS, HINT_ASSETS):
        for route, relative in assets.items():
            add_asset(route, WEB_ROOT / relative)
    return manifest, parts


def asset_api_result(name, status, data):
    ok = 200 <= status < 300 and data.get("success") is True
    codes = [error.get("code") for error in data.get("errors") or [] if isinstance(error, dict)]
    print(json.dumps({"step": name, "http": status, "success": ok, "error_codes": codes}))
    if not ok:
        raise ValueError(f"{name} failed (HTTP {status})")
    result = data.get("result")
    return result if isinstance(result, dict) else {}


def upload_web_assets(manifest, parts):
    status, data = call("POST", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/assets-upload-session",
                        json={"manifest": manifest})
    session = asset_api_result("assets_upload_session", status, data)
    upload_token, buckets = session.get("jwt"), session.get("buckets")
    if not isinstance(upload_token, str) or not upload_token or not isinstance(buckets, list):
        raise ValueError("assets upload session response is missing its JWT or buckets")
    if not buckets:
        return upload_token

    completion_token = None
    for position, bucket in enumerate(buckets, 1):
        if not isinstance(bucket, list) or not bucket or any(
            not isinstance(asset_hash, str) or asset_hash not in parts for asset_hash in bucket
        ):
            raise ValueError("assets upload session returned an invalid bucket")
        status, data = call("POST", f"/accounts/{ACCOUNT}/workers/assets/upload?base64=true",
                            bearer=upload_token, files={asset_hash: parts[asset_hash] for asset_hash in bucket})
        result = asset_api_result(f"assets_upload_bucket_{position}", status, data)
        if result.get("jwt"):
            completion_token = result["jwt"]
    if not isinstance(completion_token, str) or not completion_token:
        raise ValueError("assets upload completed without a completion JWT")
    return completion_token


def verify_web(url):
    classic = requests.get(url + "/classic", allow_redirects=False, timeout=30)
    result = {
        "classic_http": classic.status_code,
        "classic_redirect_ok": classic.status_code == 302 and classic.headers.get("location") == "/",
    }
    script_path = None
    for label, path in (("root", "/"), ("deep_link", "/settings")):
        response = requests.get(url + path, timeout=30)
        script = re.search(r'\bsrc="(/assets/[A-Za-z0-9_.-]+\.js)"', response.text)
        result[label + "_http"] = response.status_code
        result[label + "_has_shell"] = (
            response.ok and "text/html" in response.headers.get("content-type", "")
            and 'id="root"' in response.text and "<title>paseoTerm</title>" in response.text and script is not None
        )
        if label == "root" and script:
            script_path = script.group(1)
    result["script_http"] = None
    result["script_ok"] = False
    if script_path:
        response = requests.get(url + script_path, timeout=30)
        result["script_http"] = response.status_code
        result["script_ok"] = response.ok and "javascript" in response.headers.get("content-type", "").lower()
    promo = requests.get(url + "/promo.html", timeout=30)
    # Verify what the served page actually references, not every file that
    # happens to sit in public/promo/: unreferenced leftovers (old recordings
    # withdrawn from the page) used to fail promo_ok on every deploy, so
    # BLOCKED became noise and masked real failures. Orphans are reported
    # for cleanup instead of failing the deploy. Referenced assets must be
    # in the upload manifest and serve with their real content type — a
    # 200 alone is not proof, the SPA fallback returns HTML with a 200 for
    # assets that were never uploaded (2026-12-20 broken promo images).
    referenced = sorted(set(re.findall(r"/promo/[A-Za-z0-9_./-]+", promo.text)))
    result["promo_http"] = promo.status_code
    result["promo_referenced_assets"] = referenced
    result["promo_orphan_assets"] = sorted(
        path for path in PROMO_ASSETS
        if path.startswith("/promo/") and path not in referenced
    )
    result["promo_ok"] = (
        promo.status_code == 200 and "text/html" in promo.headers.get("content-type", "")
        and "<title>paseoTerm" in promo.text and bool(referenced)
        and all(path in PROMO_ASSETS for path in referenced)
    )
    result["promo_assets_http"] = {}
    result["promo_assets_content_type"] = {}
    for path in referenced:
        head = requests.head(url + path, timeout=30)
        result["promo_assets_http"][path] = head.status_code
        result["promo_assets_content_type"][path] = (
            head.headers.get("content-type", "").split(";")[0].strip().lower()
        )
    result["promo_assets_ok"] = bool(referenced) and all(
        result["promo_assets_http"][path] == 200
        and result["promo_assets_content_type"][path] == (mimetypes.guess_type(path)[0] or "")
        for path in referenced
    )
    return result


def main():
    if "--print-build-version" in sys.argv[1:]:
        code = open(os.path.join(ROOT, "worker", "worker.js"), "rb").read().decode()
        version = make_build_version(ROOT)
        try:
            injected = inject_build_version(code, version)
        except ValueError as error:
            print("BLOCKED: " + str(error))
            return 1
        marker = re.search(r"/\*__BUILD_VERSION_START__\*/(.*?)/\*__BUILD_VERSION_END__\*/", injected)
        print(json.dumps({
            "step": "build_version_dry_run",
            "version": version,
            "injected": bool(marker and json.loads(marker.group(1)) == version),
        }, ensure_ascii=False))
        return 0

    if not ACCOUNT:
        raise SystemExit("Set CF_ACCOUNT_ID before deployment.")

    try:
        build_web()
        manifest, asset_parts = web_asset_manifest(WEB_ROOT / "dist")
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        print("BLOCKED: web build failed: " + str(error))
        return 1

    # 0) account check
    status, data = call("GET", "/accounts?per_page=50")
    ids = [a.get("id") for a in (data.get("result") or [])]
    print(json.dumps({"step": "accounts", "http": status, "target_present": ACCOUNT in ids}))
    if ACCOUNT not in ids:
        print("BLOCKED: target account not visible to this token")
        return 1

    try:
        assets_jwt = upload_web_assets(manifest, asset_parts)
    except (requests.RequestException, ValueError) as error:
        detail = type(error).__name__ if isinstance(error, requests.RequestException) else str(error)
        print("BLOCKED: Workers Static Assets upload failed: " + detail)
        return 1

    status, data = call("GET", f"/accounts/{ACCOUNT}/workers/subdomain")
    sub = (data.get("result") or {}).get("subdomain")
    worker_origin = f"https://{SCRIPT}.{sub}.workers.dev" if sub else ""
    print(json.dumps({"step": "workers_subdomain", "http": status, "origin": worker_origin}))

    # 1) D1: create if absent, apply schema from worker.js
    status, data = call("GET", f"/accounts/{ACCOUNT}/d1/database?per_page=100")
    dbs = data.get("result") or []
    db = next((d for d in dbs if d.get("name") == DB_NAME), None)
    if not db:
        status, data = call("POST", f"/accounts/{ACCOUNT}/d1/database", json={"name": DB_NAME})
        if not step("d1_create", status, data):
            print("BLOCKED: D1 creation failed (token permission?)")
            return 1
        db = data["result"]
    db_id = db.get("uuid") or db.get("id")
    print(json.dumps({"step": "d1", "db_id": db_id, "name": DB_NAME}))

    code = open(os.path.join(ROOT, "worker", "worker.js"), "rb").read().decode()
    build_version = make_build_version(ROOT)
    try:
        code = inject_build_version(code, build_version)
    except ValueError as error:
        print("BLOCKED: " + str(error))
        return 1
    print(json.dumps({"step": "build_version", "version": build_version}))

    # 1b) embed adapter/adapter.mjs into the uploaded source, base64 between
    # the markers in worker.js, so the Worker can serve GET /adapter.mjs to
    # new peer machines. The committed worker.js keeps an empty placeholder;
    # only the uploaded copy carries the payload. Base64 (never raw source)
    # keeps this immune to template-literal escaping hazards.
    adapter_bytes = open(os.path.join(ROOT, "adapter", "adapter.mjs"), "rb").read()
    adapter_b64 = base64.b64encode(adapter_bytes).decode()
    code, nsub = re.subn(
        r"/\*__ADAPTER_B64_START__\*/.*?/\*__ADAPTER_B64_END__\*/",
        lambda _m: '/*__ADAPTER_B64_START__*/"' + adapter_b64 + '"/*__ADAPTER_B64_END__*/',
        code, count=1, flags=re.S)
    if nsub != 1:
        print("BLOCKED: adapter embed markers not found in worker.js")
        return 1
    print(json.dumps({"step": "adapter_embed", "adapter_bytes": len(adapter_bytes)}))

    m = re.search(r"export const SCHEMA = `([^`]*)`", code)
    schema = m.group(1)
    status, data = call("POST", f"/accounts/{ACCOUNT}/d1/database/{db_id}/query", json={"sql": schema})
    if not step("d1_schema", status, data):
        print("BLOCKED: D1 schema apply failed")
        return 1

    # 2) mesh token (generate once, 0600, never printed)
    if os.path.exists(TOKEN_FILE):
        mesh_token = open(TOKEN_FILE).read().strip()
        print(json.dumps({"step": "mesh_token", "source": "existing file"}))
    else:
        alpha = string.ascii_letters + string.digits
        mesh_token = "".join(secrets.choice(alpha) for _ in range(40))
        fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(mesh_token + "\n")
        print(json.dumps({"step": "mesh_token", "source": "generated"}))

    # 2b) ssh master key (generate once, 0600, never printed)
    if os.path.exists(MASTER_KEY_FILE):
        master_key = open(MASTER_KEY_FILE).read().strip()
        print(json.dumps({"step": "ssh_master_key", "source": "existing file"}))
    else:
        master_key = base64.b64encode(secrets.token_bytes(32)).decode()
        fd = os.open(MASTER_KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(master_key + "\n")
        print(json.dumps({"step": "ssh_master_key", "source": "generated"}))

    # The Markdown skill is the sole authored source. Embed it as a Worker
    # module at upload time so edits take effect on the next deployment.
    skill_path = os.path.join(ROOT, "skills", "mesh-platform", "SKILL.md")
    platform_skill = open(skill_path, "rb").read().decode("utf-8")
    suspicious = (mesh_token and mesh_token in platform_skill) or re.search(
        r"\bBearer\s+[A-Za-z0-9._~-]{16,}|\bsk-[A-Za-z0-9_-]{16,}\b|"
        r"\bMESH_TOKEN\s*[:=]\s*[\"']?[A-Za-z0-9_-]{24,}", platform_skill, re.I)
    if suspicious:
        print("BLOCKED: platform skill contains a credential-shaped value")
        return 1
    skill_module = "export default " + json.dumps(platform_skill, ensure_ascii=False) + ";\n"

    # 3) upload worker (bindings replayed verbatim on every deploy)
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2024-11-01",
        "compatibility_flags": ["enable_ctx_exports"],
        "assets": {
            "jwt": assets_jwt,
            "config": {"html_handling": "none", "not_found_handling": "none", "run_worker_first": False},
        },
        "bindings": [
            {"type": "d1", "name": "DB", "id": db_id},
            {"type": "durable_object_namespace", "name": "ROOMS", "class_name": "MeshRoom"},
            {"type": "plain_text", "name": "MESH_TOKEN", "text": mesh_token},
            {"type": "plain_text", "name": "SSH_MASTER_KEY", "text": master_key},
            {"type": "assets", "name": "ASSETS"},
        ],
        "migrations": {"new_sqlite_classes": ["MeshRoom"]},
    }
    if worker_origin:
        metadata["bindings"].append({"type": "plain_text", "name": "WORKER_ORIGIN", "text": worker_origin})
    engine_code = open(os.path.join(ROOT, "worker", "ssh-engine.js"), "rb").read().decode()
    paseo_engine_code = open(os.path.join(ROOT, "worker", "paseo-engine.js"), "rb").read().decode()
    svc_proxy_code = open(os.path.join(ROOT, "worker", "svc-proxy.js"), "rb").read().decode()
    files = {
        "metadata": ("metadata.json", json.dumps(metadata), "application/json"),
        "worker.js": ("worker.js", code, "application/javascript+module"),
        "ssh-engine.js": ("ssh-engine.js", engine_code, "application/javascript+module"),
        "paseo-engine.js": ("paseo-engine.js", paseo_engine_code, "application/javascript+module"),
        "svc-proxy.js": ("svc-proxy.js", svc_proxy_code, "application/javascript+module"),
        "platform-skill.js": ("platform-skill.js", skill_module, "application/javascript+module"),
    }
    for module in ("cron-rules.js", "cron-jobs.js", "monitor.js", "backup.js", "agent-docs.js", "pwa-icons.js", "chat-payload.js", "agent-usage.js", "file-types.js", "chat-options.js", "conversations.js", "device-scope.js", "dommap.js"):
        with open(os.path.join(ROOT, "worker", module), "rb") as source:
            files[module] = (module, source.read(), "application/javascript+module")
    status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}", files=files)
    if not data.get("success") and any(e.get("code") == 10074 for e in (data.get("errors") or [])):
        # DO class already migrated on a previous deploy: retry without the
        # new_sqlite_classes migration (re-applying it is rejected, 10074).
        metadata.pop("migrations", None)
        files["metadata"] = ("metadata.json", json.dumps(metadata), "application/json")
        status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}", files=files)
    if not step("worker_upload", status, data):
        print("BLOCKED: worker upload failed while attaching Workers Static Assets")
        return 1

    # 4) workers.dev subdomain
    status, data = call("POST", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/subdomain",
                        json={"enabled": True, "previews_enabled": False})
    step("subdomain_enable", status, data)
    url = f"https://{SCRIPT}.{sub}.workers.dev" if sub else None
    print(json.dumps({"step": "url", "url": url}))

    if "--skip-live-probe" in sys.argv[1:]:
        return 0

    # 5) live verify (token used in header only, never printed)
    out = {"url": url, "build_version": build_version}
    if url:
        r = requests.get(url + "/api/peers", timeout=30)
        out["peers_no_token_http"] = r.status_code
        r = requests.get(url + "/api/peers", headers={"x-mesh-token": mesh_token}, timeout=30)
        out["peers_with_token_http"] = r.status_code
        try:
            out["peers_count"] = len((r.json() or {}).get("peers") or [])
        except ValueError:
            out["peers_count"] = None
        r = requests.get(url + "/internal/build-version", headers={"x-mesh-token": mesh_token}, timeout=30)
        out["build_version_http"] = r.status_code
        out["build_version_match"] = r.status_code == 200 and r.text.strip() == build_version
        out.update(verify_web(url))
    with open(os.path.join(ROOT, "deploy", "verify-output.txt"), "w") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"step": "verify", **out}))
    if not all(out.get(key) for key in ("classic_redirect_ok", "root_has_shell", "deep_link_has_shell", "script_ok", "promo_ok", "promo_assets_ok")):
        print("BLOCKED: live verification of the root SPA, /classic redirect or /promo.html failed")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
