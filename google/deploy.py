"""Production website release on a serialized main push. Never invokes mail."""
import importlib.util
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

# python3 -I deliberately excludes the checkout from module search. Load just
# this adjacent package without making the working directory importable.
spec = importlib.util.spec_from_file_location(
    "website_release", Path(__file__).resolve().parent / "website_release" / "__init__.py")
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)

from website_release import JOB, PRIVATE, PROJECT, READER, REGION, TARGETS, require, run
from website_release.registry import build_all, tag
from website_release.verification import client_hash, proof, state, verify


def cloud(*args):
    return run("gcloud", *args, "--project=" + PROJECT, "--quiet")


def guard(target):
    line = run("git", "ls-remote", "origin", "refs/heads/main")
    require(line.split() == [target, "refs/heads/main"], "Head changed. Defer to newer main push.")


def describe(name):
    kind = "jobs" if name == JOB else "services"
    return json.loads(cloud("run", kind, "describe", name, "--region=" + REGION, "--format=json"))


def current(name):
    return state(name, describe(name))


def update(name, image, previous):
    kind = "jobs" if name == JOB else "services"
    args = ["run", kind, "update", name, "--region="+REGION, "--image="+image]
    if name in PRIVATE:
        args.append("--update-env-vars=MIRROR_BUILD=" + image.split("@")[1])
    if name == READER:
        args.append("--update-env-vars=PREVIOUS_CONTACT_SHA="+previous if previous else "--remove-env-vars=PREVIOUS_CONTACT_SHA")
    cloud(*args)
    state_after = current(name)
    require(state_after["image"] == image, "Wrong serving digest")
    return state_after


def install(old, images, target, previous):
    staged = {}
    for name in TARGETS:
        guard(target)
        require(current(name) == old[name], "Concurrent deployment")
        result = old[name]
        if old[name]["image"] != images[name]:
            tag(name, old[name]["image"], "rollback")
            result = update(name, images[name], previous)
            require(result["config"] == old[name]["config"], "Runtime configuration changed")
        staged[name] = result
        tag(name, images[name], "live")
        print("Ready", name, images[name], flush=True)
    return staged


def restore(record, staged=None):
    require(proof() == record["proof"], "Active release changed, hold rollback")
    for name in reversed(TARGETS):
        before = record["old"][name]
        now = current(name)
        if staged is not None:
            require(now == staged[name], "Staged generation changed, hold rollback")
        if now["image"] == before["image"]:
            continue
        require(now["image"] == record["images"][name] and now["config"] == before["config"], "Concurrent change")
        require(proof() == record["proof"], "Active release changed, hold rollback")
        update(name, before["image"], before["previous"])
        tag(name, before["image"], "live")


def wait_for(check):
    for attempt in range(25):
        try:
            return check()
        except (RuntimeError, OSError):
            if attempt == 24:
                raise
            time.sleep(8)


def launch():
    # Regional v1 jobs.run returns the exact Execution. The release identity
    # can inspect the parent job, but has no execution list/get permissions.
    conn = HTTPSConnection(REGION + "-run.googleapis.com", timeout=45)
    try:
        path = f"/apis/run.googleapis.com/v1/namespaces/{PROJECT}/jobs/{JOB}:run"
        conn.request("POST", path, body=b"{}", headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"],
        })
        response = conn.getresponse()
        if response.status in (400, 401, 403, 404):
            raise RejectedLaunch("Rebuild request rejected by Google")
        require(200 <= response.status < 300, "Rebuild submission uncertain, hold rollback")
        execution = json.loads(response.read())
        name = execution["metadata"]["name"]
        require(re.fullmatch(JOB + r"-[a-z0-9-]+", name), "Unknown execution identity")
        print("Re-render execution", name, flush=True)
        return name
    finally:
        conn.close()


class RejectedLaunch(RuntimeError):
    """Google rejected the request before creating an execution."""


def latest():
    return describe(JOB)["status"].get("latestCreatedExecution") or {}


def check_staged(record):
    for name in TARGETS:
        require(current(name) == record["staged"][name], "Runtime changed, hold rollback")


def recover(record, prior, fingerprint):
    # A failed job may already have activated the release, e.g. cleanup failed.
    # Neither an unknown outcome nor a newer editorial release permits rollback.
    require(record["proof"]["build"] != fingerprint and proof() == record["proof"],
            "Active build changed or already current, hold rollback")
    check_staged(record)
    require(latest() == prior, "Execution changed, hold rollback")
    restore(record, record["staged"])
    verify(record["proof"]["revision"], record["proof"]["build"])
    print("Previous serving images restored, release still failed", flush=True)


def rerender(record, target, fingerprint):
    require(proof() == record["proof"], "Publication changed. Rerun from the current snapshot")
    check_staged(record)
    prior = latest()
    require(not prior or prior.get("completionTimestamp"), "Prior execution still active, hold release")
    try:
        guard(target)
    except (RuntimeError, OSError, subprocess.SubprocessError):
        # No launch attempted. A newer main push can proceed after recovery.
        recover(record, prior, fingerprint)
        raise
    try:
        name = launch()
    except RejectedLaunch:
        recover(record, prior, fingerprint)
        raise
    require(name != prior.get("name"), "Execution was not new, hold rollback")

    def finished():
        execution = latest()
        require(execution.get("name") == name and execution.get("completionTimestamp"),
                "Exact execution not confirmed complete, hold rollback")
        return execution

    result = wait_for(finished)
    status = result["completionStatus"]
    if status in ("EXECUTION_FAILED", "EXECUTION_CANCELLED"):
        recover(record, result, fingerprint)
        raise RuntimeError("Rebuild failed")
    require(status == "EXECUTION_SUCCEEDED", "Execution status uncertain, hold rollback")
    wait_for(lambda: verify(record["proof"]["revision"], fingerprint))


def main():
    target, fingerprint = os.environ["GITHUB_SHA"], os.environ["FINGERPRINT"]
    require(os.environ["GITHUB_REPOSITORY"] == "Pillar-Chinese-Bible-Church/pcbc-website" and
            os.environ["GITHUB_REF"] == "refs/heads/main" and os.environ["GITHUB_EVENT_NAME"] == "push", "Wrong origin")
    require(re.fullmatch("[0-9a-f]{40}", target) and re.fullmatch("[0-9a-f]{64}", fingerprint), "Bad release input")
    record = Path(os.environ["RUNNER_TEMP"]) / "website-release.json"
    command = sys.argv[1]
    if command == "stage":
        guard(target)
        old = {name: current(name) for name in TARGETS}
        require(len({old[n]["image"] for n in PRIVATE}) == 1, "Private services need coordinated recovery")
        baseline = proof()
        verify(baseline["revision"])
        previous = client_hash()
        images = build_all(fingerprint, target)
        require(proof() == baseline, "Publication during build, rerun safely")
        saved = dict(images=images, old=old, proof=baseline)
        record.write_text(json.dumps(saved))
        saved["staged"] = install(old, images, target, previous)
        verify(baseline["revision"])
        record.write_text(json.dumps(saved))
    elif command == "restore":
        if record.exists():
            restore(json.loads(record.read_text()))
    elif command == "verify":
        rerender(json.loads(record.read_text()), target, fingerprint)
    else:
        raise ValueError(command)


if __name__ == "__main__":
    main()
