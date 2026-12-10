#!/usr/bin/env python3
"""Build worker.js from worker.src.js by embedding the flyer image.

Reads flyer.jpg (resized Ambula menu flyer), base64-encodes it, and replaces
the __FLYER_B64__ placeholder. The built worker.js is the deploy artifact;
worker.src.js is the source of truth (also what goes in the repo).
"""
import base64
import os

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
