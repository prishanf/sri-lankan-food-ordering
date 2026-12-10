#!/usr/bin/env python3
"""Deploy the Sri Lankan Food Ordering Worker to Cloudflare.

Stages (run in order; --only <stage> runs one):
  build   - build worker.js from worker.src.js (embeds the flyer)
  d1      - create the D1 database (or reuse --db-id) and apply schema+seed
  secret  - set Worker secrets from env vars: MCP_TOKEN and any of
            WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_TEMPLATE,
            WHATSAPP_TEST_RECIPIENT that are set (at least one required)
  upload  - gzip+base64 the worker, stage it in D1 chunks, assemble+upload
  dns     - ensure DNS A record + Workers route for food.prishanfernando.com

Usage:
  python3 deploy.py --db-id <uuid> [--only build|d1|secret|upload|dns]
  MCP_TOKEN=<token> python3 deploy.py --db-id <uuid> --only secret
  WHATSAPP_TOKEN=<token> WHATSAPP_PHONE_NUMBER_ID=<id> python3 deploy.py --db-id <uuid> --only secret

The Cloudflare `execute` CLI takes its code as one argv string (128 KiB
limit), so the worker is staged in D1 in ~30 KiB chunks first (same pattern
as the goal-setting-system deploy), then assembled and uploaded by one
execute call that reads the chunks back. The base64 never passes through
the agent's context: this script reads the local file and embeds it.
"""
import argparse
import gzip
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ZONE_ID = "827822c966d958e1aa7247a408795e17"
WORKER_NAME = "sri-lankan-food-ordering"
DB_NAME = "sri-lankan-food-ordering-db"
SUBDOMAIN = "food"
CHUNK_SIZE = 30000


def run_code(code, label=""):
    args = json.dumps({"code": code})
    r = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args],
        capture_output=True, text=True,
    )
    print(f"[{label}] rc={r.returncode}")
    print("  out tail:", r.stdout[-1000:])
    if r.stderr:
        print("  err tail:", r.stderr[-400:])
    if r.returncode != 0:
        raise SystemExit(f"execute failed at stage {label}")
    return r.stdout


def cf_req(code):
    return "async () => { " + code + " }"


def parse_execute_output(out):
    # The `execute` CLI wraps the Cloudflare envelope as
    # {"content": [{"text": "<envelope JSON>"}]}; unwrap it before
    # reading ["result"]. (The bare json.loads(out)["result"] form
    # crashes with KeyError — the envelope is nested one level deeper.)
    data = json.loads(out)
    if isinstance(data, dict) and "content" in data:
        return json.loads(data["content"][0]["text"])
    return data


def stage_build():
    r = subprocess.run([sys.executable, os.path.join(HERE, "build.py")],
                       capture_output=True, text=True)
    print(r.stdout)
    if r.returncode != 0:
        print(r.stderr)
        raise SystemExit("build.py failed")


def stage_d1(db_id):
    if not db_id:
        out = run_code(
            cf_req(
                "const r = await cloudflare.request({ method: \"POST\", "
                "path: `/accounts/${accountId}/d1/database`, "
                f"body: {{ name: \"{DB_NAME}\" }} }}); return r;"
            ),
            "d1-create",
        )
        data = parse_execute_output(out)
        db_id = data["result"]["uuid"]
        print("created D1:", db_id)
    else:
        print("using D1:", db_id)
    for sql_file in ("schema.sql", "seed.sql"):
        r = subprocess.run(
            [sys.executable, os.path.join(HERE, "d1-apply.py"), db_id,
             os.path.join(HERE, sql_file)],
            capture_output=True, text=True,
        )
        print(f"[{sql_file}] rc={r.returncode}")
        print(r.stdout[-1500:])
        if r.returncode != 0:
            raise SystemExit(f"d1-apply failed for {sql_file}")
    print("DB_ID=" + db_id)
    return db_id


SECRET_NAMES = [
    "MCP_TOKEN",
    "WHATSAPP_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_TEMPLATE",
    "WHATSAPP_TEST_RECIPIENT",
    "RESEND_API_KEY",
    "ADMIN_PIN",
]


def set_secret(name, value):
    code = (
        "async () => { const r = await cloudflare.request({ method: \"PUT\", "
        "path: `/accounts/${accountId}/workers/scripts/" + WORKER_NAME + "/secrets`, "
        "body: { name: \"" + name + "\", text: " + json.dumps(value) + ", type: \"secret_text\" } }); "
        "return r; }"
    )
    run_code(code, f"secret-{name}")
    print(f"{name} secret set (no redeploy needed for rotation)")


def delete_secret(name):
    code = (
        "async () => { const r = await cloudflare.request({ method: \"DELETE\", "
        "path: `/accounts/${accountId}/workers/scripts/" + WORKER_NAME + "/secrets/" + name + "` }); "
        "return r; }"
    )
    run_code(code, f"secret-delete-{name}")
    print(f"{name} secret deleted")


def stage_secret():
    # Set every known secret that is present in env; require at least one.
    # (The old behaviour — MCP_TOKEN only, failing when empty — is the
    # special case of this: MCP_TOKEN=<token> ... --only secret.)
    present = [n for n in SECRET_NAMES if os.environ.get(n)]
    if not present:
        raise SystemExit(
            "No secrets provided — set at least one of: " + ", ".join(SECRET_NAMES)
        )
    for name in present:
        set_secret(name, os.environ[name])


def stage_upload(db_id):
    raw = open(os.path.join(HERE, "worker.js"), "rb").read()
    b64 = __import__("base64").b64encode(gzip.compress(raw, compresslevel=9)).decode()
    chunks = [b64[i:i + CHUNK_SIZE] for i in range(0, len(b64), CHUNK_SIZE)]
    print(f"worker gzip+b64: {len(b64)} chars in {len(chunks)} chunks")
    create = (
        "async () => { const q = async (sql, params) => cloudflare.request({ method: \"POST\", "
        "path: `/accounts/${accountId}/d1/database/" + db_id + "/query`, "
        "body: { sql, params: params || [] } }); "
        "await q(\"DROP TABLE IF EXISTS deploy_chunks\"); "
        "const c = await q(\"CREATE TABLE deploy_chunks (id INTEGER PRIMARY KEY, chunk TEXT NOT NULL)\"); "
        "return { created: c.success }; }"
    )
    run_code(create, "staging-table")
    for i, ch in enumerate(chunks):
        code = (
            "async () => { const CHUNK = \"" + ch + "\"; "
            "const r = await cloudflare.request({ method: \"POST\", "
            "path: `/accounts/${accountId}/d1/database/" + db_id + "/query`, "
            "body: { sql: \"INSERT INTO deploy_chunks (id, chunk) VALUES (?, ?)\", "
            "params: [" + str(i) + ", CHUNK] } }); "
            "return { ok: r.success, id: " + str(i) + ", len: CHUNK.length }; }"
        )
        run_code(code, f"chunk-{i}")
    verify = (
        "async () => { const r = await cloudflare.request({ method: \"POST\", "
        "path: `/accounts/${accountId}/d1/database/" + db_id + "/query`, "
        "body: { sql: \"SELECT COUNT(*) AS n, SUM(LENGTH(chunk)) AS total FROM deploy_chunks\", params: [] } }); "
        "return r.result[0].results[0]; }"
    )
    run_code(verify, "verify-chunks")
    assemble = (
        "async () => { const dbId = \"" + db_id + "\"; "
        "const q = async (sql, params) => cloudflare.request({ method: \"POST\", "
        "path: `/accounts/${accountId}/d1/database/${dbId}/query`, "
        "body: { sql, params: params || [] } }); "
        "const rows = await q(\"SELECT chunk FROM deploy_chunks ORDER BY id\"); "
        "const b64 = rows.result[0].results.map((r) => r.chunk).join(\"\"); "
        "const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); "
        "const code = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(\"gzip\"))).text(); "
        "const metadata = { main_module: \"worker.js\", compatibility_date: \"2025-03-01\", "
        "bindings: [{ type: \"d1\", name: \"DB\", database_id: dbId }] }; "
        "const form = new FormData(); "
        "form.append(\"metadata\", new Blob([JSON.stringify(metadata)], { type: \"application/json\" })); "
        "form.append(\"worker.js\", new Blob([code], { type: \"application/javascript+module\" }), \"worker.js\"); "
        "const put = await cloudflare.request({ method: \"PUT\", "
        "path: \"/accounts/\" + accountId + \"/workers/scripts/" + WORKER_NAME + "\", body: form }); "
        "return { b64len: b64.length, bytes: code.length, put }; }"
    )
    run_code(assemble, "upload-worker")
    print("worker uploaded:", WORKER_NAME)


def stage_dns():
    # DNS A record (proxied) for food.prishanfernando.com, if missing.
    check_dns = (
        "async () => { const r = await cloudflare.request({ method: \"GET\", "
        "path: `/zones/" + ZONE_ID + "/dns_records?name=" + SUBDOMAIN + ".prishanfernando.com&type=A` }); "
        "return r.result; }"
    )
    out = run_code(check_dns, "dns-check")
    res = parse_execute_output(out)
    # dns-check returns r.result, a bare array — the unwrapped envelope IS
    # the list, not {"result": [...]}. Handle both shapes.
    existing = res["result"] if isinstance(res, dict) else res
    if not existing:
        create_dns = (
            "async () => { const r = await cloudflare.request({ method: \"POST\", "
            "path: `/zones/" + ZONE_ID + "/dns_records`, "
            "body: { type: \"A\", name: \"" + SUBDOMAIN + "\", content: \"192.0.2.1\", proxied: true, ttl: 1 } }); "
            "return r; }"
        )
        run_code(create_dns, "dns-create")
    else:
        print("DNS record already exists:", existing[0]["id"])
    # Workers route, if missing.
    check_route = (
        "async () => { const r = await cloudflare.request({ method: \"GET\", "
        "path: `/zones/" + ZONE_ID + "/workers/routes` }); "
        "return (r.result || []).filter((x) => x.pattern === \"" + SUBDOMAIN + ".prishanfernando.com/*\"); }"
    )
    out = run_code(check_route, "route-check")
    res = parse_execute_output(out)
    routes = res["result"] if isinstance(res, dict) else res
    if not routes:
        create_route = (
            "async () => { const r = await cloudflare.request({ method: \"POST\", "
            "path: `/zones/" + ZONE_ID + "/workers/routes`, "
            "body: { pattern: \"" + SUBDOMAIN + ".prishanfernando.com/*\", script: \"" + WORKER_NAME + "\" } }); "
            "return r; }"
        )
        run_code(create_route, "route-create")
    else:
        print("Workers route already exists:", routes[0]["id"])
    print("live at: https://" + SUBDOMAIN + ".prishanfernando.com/")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db-id", default="")
    ap.add_argument("--only", choices=["build", "d1", "secret", "upload", "dns"], default="")
    ap.add_argument("--delete-secret", default="", metavar="NAME",
                    help="Delete one Worker secret (e.g. a temporary ADMIN_PIN) and exit")
    args = ap.parse_args()
    if args.delete_secret:
        delete_secret(args.delete_secret)
        print("done.")
        return
    stages = [args.only] if args.only else ["build", "d1", "secret", "upload", "dns"]
    db_id = args.db_id
    for st in stages:
        print(f"=== stage: {st} ===")
        if st == "build":
            stage_build()
        elif st == "d1":
            db_id = stage_d1(db_id)
        elif st == "secret":
            stage_secret()
        elif st == "upload":
            if not db_id:
                raise SystemExit("--db-id is required for upload")
            stage_upload(db_id)
        elif st == "dns":
            stage_dns()
    print("done.")


if __name__ == "__main__":
    main()
