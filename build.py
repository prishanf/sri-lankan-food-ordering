#!/usr/bin/env python3
"""Build worker.js from worker.src.js by embedding the flyer image.

Reads flyer.jpg (resized Ambula menu flyer), base64-encodes it, and replaces
the __FLYER_B64__ placeholder. The built worker.js is the deploy artifact;
worker.src.js is the source of truth (also what goes in the repo).
"""
import base64
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))

src = open(os.path.join(HERE, "worker.src.js")).read()
assert "__FLYER_B64__" in src, "placeholder missing from worker.src.js"
if os.path.exists(os.path.join(HERE, "flyer.jpg")):
    b64 = base64.b64encode(open(os.path.join(HERE, "flyer.jpg"), "rb").read()).decode()
else:  # repo checkout: the flyer ships as base64 text (push_files rejects binaries)
    b64 = open(os.path.join(HERE, "flyer.jpg.b64")).read().strip()
# Replace ONLY the assignment: a blind replace of every "__FLYER_B64__"
# would also rewrite the guard check (FLYER_B64 === "__FLYER_B64__")
# and the header comment, making the guard compare FLYER_B64 to itself
# and serve 404 for the flyer forever.
marker = 'const FLYER_B64 = "__FLYER_B64__";'
assert marker in src, "FLYER_B64 assignment missing from worker.src.js"
out = src.replace(marker, 'const FLYER_B64 = "' + b64 + '";', 1)
open(os.path.join(HERE, "worker.js"), "w").write(out)
print(f"worker.js bytes: {len(out.encode())}  flyer b64 chars: {len(b64)}")

# Guard against the Dec 10 blank-page bug: the page HTML/JS lives inside a
# JS template literal in worker.src.js, so `node --check worker.js` does NOT
# validate the inline <script> — a bare \' in the template is eaten by the
# literal and terminates the served JS string, killing the whole script
# (page renders header only, no error shown). Evaluate the template literal
# exactly as the worker does at runtime, extract the SERVED inline script,
# and syntax-check that; fail the build if broken.
check_js = (
    "import fs from 'node:fs';\n"
    "const src = fs.readFileSync(process.argv[2], 'utf8');\n"
    "const fn = src.indexOf('function pageHtml()');\n"
    "if (fn < 0) { console.error('pageHtml not found'); process.exit(1); }\n"
    "const start = src.indexOf('return `', fn);\n"
    "if (start < 0) { console.error('page template not found'); process.exit(1); }\n"
    "const end = src.indexOf('`', start + 8);\n"
    "const tpl = src.slice(start + 8, end);\n"
    "if (tpl.includes('${')) { console.error('template has ${} interpolation — guard cannot eval it safely'); process.exit(1); }\n"
    "const served = eval('`' + tpl + '`');\n"
    "const m = served.match(/<script>([\\s\\S]*?)<\\/script>/);\n"
    "if (!m) { console.error('no <script> in served HTML'); process.exit(1); }\n"
    "fs.writeFileSync(process.argv[3], m[1]);\n"
    "console.log('served inline script bytes:', m[1].length);\n"
)
with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False) as cf:
    cf.write(check_js)
    check_file = cf.name
with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as tf:
    tmp = tf.name
r = subprocess.run(["node", check_file, os.path.join(HERE, "worker.js"), tmp],
                   capture_output=True, text=True)
print(r.stdout, end="")
if r.returncode != 0:
    print(r.stderr, file=sys.stderr)
    os.unlink(check_file)
    os.unlink(tmp)
    raise SystemExit("could not extract the served inline <script>")
r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
if r.returncode != 0:
    print(r.stderr, file=sys.stderr)
    os.unlink(check_file)
    os.unlink(tmp)
    raise SystemExit("inline <script> in worker.js has a JS syntax error — fix worker.src.js")
print("inline <script> syntax OK")

# P0-1 guard: fail the build if any function name is declared twice in
# the served script. A duplicate silently overrides the first (the
# Dec 10 Delivery/Pickup bug: two `setFulfilment` definitions, the
# vendor one replacing the customer one).
import re as _re
served_src = open(tmp).read()
seen = {}
dupes = []
for _m in _re.finditer(r"function\s+([A-Za-z_$][\w$]*)\s*\(", served_src):
    _name = _m.group(1)
    if _name in seen:
        dupes.append(_name)
    seen[_name] = True
os.unlink(check_file)
os.unlink(tmp)
if dupes:
    raise SystemExit(
        "duplicate function declaration(s) in served inline <script>: "
        + ", ".join(sorted(set(dupes)))
        + " — rename one (see P0-1)"
    )
print(f"no duplicate function declarations ({len(seen)} functions)")
