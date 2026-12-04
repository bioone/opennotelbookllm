#!/usr/bin/env python3
"""Reproduce the bounded Rust Anything text unit verification."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import sys

base = Path(__file__).resolve().parent
provenance = json.loads((base / "upstream.json").read_text())
actual = hashlib.sha256((base / "text_utils.py").read_bytes()).hexdigest()
if actual != provenance["sha256"]:
    raise SystemExit("Upstream reference changed; inspect the source before re-recording.")
cli = shutil.which("rust-anything")
if not cli or not shutil.which("cargo"):
    raise SystemExit("Install rust-anything 5.1.1 and Rust >=1.97, and put both on PATH.")
version = subprocess.check_output([cli, "--version"], text=True).strip()
if version != "rust-anything 5.1.1":
    raise SystemExit(f"Expected rust-anything 5.1.1, got {version!r}.")
crate = base / "rust" / "text-utils-rs"
evidence = base / "evidence"
evidence.mkdir(exist_ok=True)
commands = [
    ("record", ["record", str(crate), "--messages", "--inputs", str(base / "inputs.jsonl")]),
    ("build", ["build", str(crate)]),
    ("diff", ["diff", str(crate), "--json"]),
    ("gate", ["gate", str(crate), "--json"]),
]
for name, args in commands:
    result = subprocess.run([cli, *args], text=True, capture_output=True)
    suffix = ".json" if "--json" in args else ".txt"
    (evidence / (name + suffix)).write_text(result.stdout)
    (evidence / (name + ".stderr.txt")).write_text(result.stderr)
    print(result.stdout, end="", flush=True)
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    if result.returncode:
        raise SystemExit(result.returncode)
