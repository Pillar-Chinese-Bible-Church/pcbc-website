"""Resolve reviewed build inputs without downloading any private repository."""
import hashlib
import json
from pathlib import Path
import re

from . import DIGEST, REGISTRY, require, run


def data_retention(path, modules):
    # The separate image is built from four private infrastructure files.
    # Promote its exact digest and file checksums together, in a reviewed commit.
    require(path.is_file() and not path.is_symlink(), "Missing reviewed data retention pin")
    lock = json.loads(path.read_text())
    require(isinstance(lock, dict) and set(lock) == {"digest", "files"}, "Unexpected retention descriptor")
    digest, files = lock["digest"], lock["files"]
    require(isinstance(digest, str) and re.fullmatch(DIGEST, digest), "Unpinned retention source")
    require(isinstance(files, dict) and files.keys() == modules.keys() and
            all(isinstance(v, str) and re.fullmatch("[a-f0-9]{64}", v) for v in files.values()),
            "Unexpected retention modules")
    require(all(files[n] != modules[n] for n in ("plan.py", "cleanup.py")), "Legacy data retention")
    return REGISTRY + "website-mirror@" + digest, files


def reader_inventory(target, fingerprint, destination=Path("google/shadow-source.json")):
    # Only built-in Node modules are available in the credentialed release job.
    # Use the same immutable source as validation, never a working-tree glob.
    script = """
import assert from "node:assert/strict";
import { committedSource } from "./google/check-source.mjs";
import { sourceInventory } from "./google/source-inventory.mjs";
import { execFileSync } from "node:child_process";
assert.equal(execFileSync("git", ["rev-parse","HEAD"], {encoding:"utf8"}).trim(), process.argv[2]);
process.stdout.write(JSON.stringify(sourceInventory(committedSource())));
"""
    raw = run("node", "--input-type=module", "-e", script, "package.json", target)
    require(hashlib.sha256(raw.encode()).hexdigest() == fingerprint, "Reader inventory differs from reviewed source")
    with destination.open("x") as out:
        out.write(raw)


def docker_build(stage, image, fingerprint, cache=None):
    args = ["docker", "build", "-f", "Dockerfile.google", "--target", stage]
    if cache:
        args += ["--cache-from", cache, "--build-arg", "BUILDKIT_INLINE_CACHE=1",
                 "--build-arg", "NODE_IMAGE=mirror.gcr.io/library/node:22-bookworm-slim"]
    if stage == "canonical-rendered":
        args += ["--build-arg", "WEBSITE_BUILD=" + fingerprint]
    return args + ["-t", image, "."]
