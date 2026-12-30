"""Release the exact main push from the infrastructure-managed Cloud Build trigger."""
import json
import os
from pathlib import Path
import re
import tempfile
import time

from . import PROJECT, require, run

REPOSITORY = "Pillar-Chinese-Bible-Church/pcbc-website"
ORIGIN = "https://github.com/" + REPOSITORY + ".git"
EXPECTED = {
    "TARGET_PROJECT": PROJECT, "TARGET_NUMBER": "562809889891",
    "TRIGGER": "production-website", "BUILDER": "website-releaser@" + PROJECT + ".iam.gserviceaccount.com",
    "SOURCE_BRANCH": "main", "SOURCE_TAG": "", "PUSH_REF": "refs/heads/main",
    "PUSH_REPO": REPOSITORY, "PUSH_FORCED": "false", "DOCKER_BUILDKIT": "1",
}


def plan():
    env = os.environ
    require(all(env.get(key) == value for key, value in EXPECTED.items()) and
            not any(key.startswith(("GITHUB_", "RUNNER_")) for key in env) and
            "CLOUDSDK_AUTH_ACCESS_TOKEN" not in env, "Wrong origin")
    target = env.get("SOURCE_SHA", "")
    require(re.fullmatch("[a-f0-9]{40}", target) and target == env.get("PUSH_SHA") and
            re.fullmatch("[a-f0-9]{40}", env.get("PRIOR_PUSH", "")) and
            re.fullmatch("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", env.get("RELEASE_ID", "")),
            "Bad release input")
    config = Path(env.get("DOCKER_CONFIG", ""))
    require(config.is_absolute() and config.is_dir() and not config.resolve().is_relative_to(Path.cwd()),
            "Isolate Docker credentials outside the checkout")
    require(not Path(".github/workflows/main-release.yml").exists() and
            run("git", "remote", "get-url", "origin") == ORIGIN and
            run("git", "rev-parse", "HEAD") == target and
            not run("git", "status", "--porcelain", "--ignored"), "Unexpected release checkout")
    decision = json.loads(run("node", "google/release-plan.mjs"))
    require(decision["target"] == target and decision["action"] in ("build", "content", "skip") and
            re.fullmatch("[a-f0-9]{64}", decision["fingerprint"]), "Invalid release plan")
    print("Website release", env["RELEASE_ID"], decision, flush=True)
    return decision


def deploy(driver, target, fingerprint, record):
    start = time.monotonic()
    try:
        driver.stage(target, fingerprint, record)
        print(f"Website staging elapsed {time.monotonic() - start:.1f}s", flush=True)
    except Exception:
        # The checkpoint tracks every completed readback and any ambiguous
        # update. The restore guard checks the whole group before any write.
        if record.exists():
            driver.restore(json.loads(record.read_text()))
        raise

    # From this point on only rerender knows if a launch can be ruled out.
    # Never replay or unconditionally roll back an uncertain activation.
    start = time.monotonic()
    driver.rerender(json.loads(record.read_text()), target, fingerprint)
    print(f"Website activation elapsed {time.monotonic() - start:.1f}s", flush=True)
    driver.preload_homepages(fingerprint)


def release(driver):
    start = time.monotonic()
    try:
        decision = plan()
        if decision["action"] != "build":
            return
        driver.guard(decision["target"])
        token = driver.cloud("auth", "print-access-token")
        require(token, "Missing Cloud Build credentials")
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
            os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"] = token
            try:
                deploy(driver, decision["target"], decision["fingerprint"], Path(tmp) / "website-release.json")
            finally:
                del os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"]
    except Exception:
        print("Website release failed. See AUTOMATIC-RELEASE.md#recovery before retrying.", flush=True)
        raise
    finally:
        print(f"Website release elapsed {time.monotonic() - start:.1f}s", flush=True)
