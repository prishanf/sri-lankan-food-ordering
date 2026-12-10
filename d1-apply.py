"""Apply D1 migrations from SQL files, safely JSON-encoded via subprocess.

Usage: python3 d1-apply.py <db-id> <sql-file> [<sql-file> ...]
Splits each file on drizzle-kit '--> statement-breakpoint' markers and
semicolons, then runs all statements in ONE /batch call.
"""
import json
import subprocess
import sys

DB = sys.argv[1]
FILES = sys.argv[2:]


def run_code(code):
    args = json.dumps({"code": code})
    r = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args],
        capture_output=True,
        text=True,
    )
    print("rc:", r.returncode)
    print("out tail:", r.stdout[-2000:])
    if r.stderr:
        print("err tail:", r.stderr[-500:])
    return r


stmts = []
for path in FILES:
    sql = open(path).read()
    sql = sql.replace("--> statement-breakpoint", ";")
    # Strip full-line -- comments first: a semicolon inside a comment
    # (schema.sql header has one) would otherwise split the SQL
    # mid-comment and break the batch with a syntax error.
    lines = [ln for ln in sql.splitlines() if not ln.strip().startswith("--")]
    sql = "\n".join(lines)
    for part in sql.split(";"):
        s = part.strip()
        if s:
            stmts.append(s)

print("statements:", len(stmts))
for s in stmts:
    print(" -", s[:90].replace("\n", " "))

code = (
    "async () => { const dbId = "
    + json.dumps(DB)
    + "; const sql = "
    + json.dumps(";\n".join(stmts) + ";")
    + "; const r = await cloudflare.request({ method: \"POST\", "
    "path: `/accounts/${accountId}/d1/database/${dbId}/raw`, "
    "body: { sql } }); "
    "const check = await cloudflare.request({ method: \"POST\", "
    "path: `/accounts/${accountId}/d1/database/${dbId}/query`, "
    "body: { sql: \"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' ORDER BY name\", params: [] } }); "
    "return { raw_success: r.success, raw_errors: r.errors, tables: check.result[0].results }; }"
)
run_code(code)
