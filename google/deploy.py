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

from website_release import PROFILE, JOB, PRIVATE, PROJECT, READER, REGION, TARGETS, require, run
from website_release.registry import build_all, tag
from website_release.verification import client_hash, preload_homepages, proof, publication_state, state, verify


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


def check_hold(record):
    if PROFILE == "data":
        require(type(record.get("frozen")) is bool and
                publication_state() == (record["proof"], "1", False, record["frozen"]),
                "Unexpected change to publisher state, hold deployment")


def checkpoint(path, record):
    # Only a complete snapshot can authorize rollback in the next Actions step.
    if path is not None:
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(record))
        temporary.replace(path)


def install(old, images, target, previous, record=None, path=None):
    if record is None:
        record = {}
    staged = record["staged"] = {}
    checkpoint(path, record)
    for name in TARGETS:
        guard(target)
        require(current(name) == old[name], "Concurrent deployment")
        result = old[name]
        if old[name]["image"] != images[name]:
            tag(name, old[name]["image"], "rollback")
            check_hold(record)
            # An interrupted update, startup failure or ambiguous readback
            # cannot authorize an automatic restore, even on the old digest.
            record["updating"] = name
            checkpoint(path, record)
            result = update(name, images[name], previous)
            require(result["config"] == old[name]["config"], "Runtime configuration changed")
            if name == READER:
                require(result["previous"] == previous, "Unexpected preceding contact script")
            del record["updating"]
        staged[name] = result
        checkpoint(path, record)
        tag(name, images[name], "live")
        print("Ready", name, images[name], flush=True)
    return staged


def restore(record):
    check_hold(record)
    require(proof() == record["proof"], "Active release changed, hold rollback")
    require("updating" not in record, "Unconfirmed workload update, hold rollback")
    # Compare the entire group before touching even one tag or image.
    # Targets we never reached must still have their original generations.
    expected = {**record["old"], **record["staged"]}
    for name in TARGETS:
        before, now = record["old"][name], expected[name]
        require(now == before or (now["image"] == record["images"][name] and now["config"] == before["config"]),
                "Unexpected staged configuration, hold rollback")
        require(current(name) == now, "Staged generation changed, hold rollback")
    for name in reversed(TARGETS):
        before = record["old"][name]
        now = expected[name]
        if now == before:
            continue
        require(proof() == record["proof"], "Active release changed, hold rollback")
        check_hold(record)
        require(current(name) == now, "Staged generation changed, hold rollback")
        restored = update(name, before["image"], before["previous"])
        require(restored["config"] == before["config"] and restored["previous"] == before["previous"],
                "Unexpected restored configuration")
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
    token = os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN")
    if not token and "GITHUB_ACTIONS" not in os.environ and len(sys.argv) > 1 and sys.argv[1].startswith(("collections-", "records-")):
        token = cloud("auth", "print-access-token")
    require(token, "Missing launch credentials")
    conn = HTTPSConnection(REGION + "-run.googleapis.com", timeout=45)
    try:
        path = f"/apis/run.googleapis.com/v1/namespaces/{PROJECT}/jobs/{JOB}:run"
        conn.request("POST", path, body=b"{}", headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + token,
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
    restore(record)
    verify(record["proof"]["revision"], record["proof"]["build"])
    print("Previous serving images restored, release still failed", flush=True)


def completed(name):
    # Never issue a second request after an uncertain launch. Nine minutes
    # of publisher work may outlast the shorter public readiness check.
    for attempt in range(76):
        result = latest()
        if result.get("name") == name and result.get("completionTimestamp"):
            return result
        if attempt < 75:
            time.sleep(8)
    raise RuntimeError("Exact execution not confirmed complete, hold rollback")


def set_job_mode(expected, release_id, *, restore=False):
    """Use the existing scoped job, with no execution overrides or new identity."""
    require(re.fullmatch("[0-9a-f]{64}", release_id), "Invalid recovery pin")
    prior = state(JOB, describe(JOB), recovery_id=release_id if restore else None)
    require(prior == expected, "Job changed before mode switch")
    change = (["--update-env-vars=PUBLISHER_MODE=rebuild", "--remove-env-vars=RECOVERY_RELEASE_ID"]
              if restore else ["--update-env-vars=PUBLISHER_MODE=recover,RECOVERY_RELEASE_ID="+release_id])
    cloud("run", "jobs", "update", JOB, "--region="+REGION, *change)
    after = state(JOB, describe(JOB), recovery_id=None if restore else release_id)
    require(after["image"] == expected["image"] and after["config"] == expected["config"],
            "Unexpected job configuration change")
    return after


def prepare_release(target, old, baseline, expected=None):
    """Hold data writes before installing a reader with a different build."""
    active, version, enabled, frozen = publication_state()
    require(active == baseline and (expected is None or expected == (active, version, enabled, frozen)),
            "Approval changed before preparation")
    require("storageFormat" not in active or PROFILE == "data", "Cannot downgrade collection storage")
    if PROFILE != "data":
        require(not enabled and not frozen and version != "2", "Do not downgrade a data publisher")
        return baseline
    require(version is not None, "Deploy and verify the compatible reader first")
    if not enabled:
        # First upgrade from the reader profile, or an already verified hold.
        require(version == "1", "Full base required")
        return baseline
    guard(target)
    for name in TARGETS:
        require(current(name) == old[name], "Changed runtime before recovery")
    prior = latest()
    require(not prior or prior.get("completionTimestamp"), "Prior recovery still running")
    require(publication_state() == (active, version, True, False), "Approval changed before recovery")
    held_job = set_job_mode(old[JOB], active["release"])
    # No automatic replay on timeout. A verified completed job can safely
    # return to normal configuration. An unknown outcome needs inspection.
    try:
        guard(target)
        require(latest() == prior and publication_state() == (active, version, True, False),
                "Execution or approval changed before recovery")
        require(state(JOB, describe(JOB), recovery_id=active["release"]) == held_job, "Recovery job changed")
    except (RuntimeError, OSError, subprocess.SubprocessError):
        if latest() == prior:
            set_job_mode(held_job, active["release"], restore=True)
        raise
    try:
        name = launch()
    except RejectedLaunch:
        if latest() == prior:
            set_job_mode(held_job, active["release"], restore=True)
        raise
    require(name != prior.get("name"), "Expected a new recovery execution")
    result = completed(name)
    old[JOB] = set_job_mode(held_job, active["release"], restore=True)
    require(result.get("completionStatus") == "EXECUTION_SUCCEEDED", "Recovery failed, inspect before retry")

    def snapshot():
        saved, kind, writing, held = publication_state()
        require(kind == "1" and held and not writing, "Full release is not frozen")
        require(saved["revision"] == active["revision"] and saved["build"] == active["build"],
                "Recovery changed the approved content or build")
        require(saved.get("recordVersion") == active.get("recordVersion") and
                saved.get("storageFormat") == active.get("storageFormat"), "Recovery changed storage format")
        return saved

    recovered = wait_for(snapshot)
    verify(recovered["revision"], recovered["build"])
    require(latest() == result, "Execution changed after recovery")
    guard(target)
    require(publication_state() == (recovered, "1", False, True), "Recovery hold was lost")
    return recovered


def verify_activation(record, fingerprint):
    revision = record["proof"]["revision"]
    verify(revision, fingerprint)
    if PROFILE != "full":
        active, version, writing, frozen = publication_state()
        require(active["revision"] == revision and active["build"] == fingerprint and version == "1"
                and writing == (PROFILE == "data") and not frozen, "Deployment did not activate expected writer")
        require(active.get("recordVersion") == record["proof"].get("recordVersion") and
                active.get("storageFormat") == record["proof"].get("storageFormat"),
                "Deployment changed storage format")


def rerender(record, target, fingerprint):
    check_hold(record)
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
    check_hold(record)
    try:
        name = launch()
    except RejectedLaunch:
        recover(record, prior, fingerprint)
        raise
    require(name != prior.get("name"), "Execution was not new, hold rollback")

    result = completed(name)
    status = result["completionStatus"]
    if status in ("EXECUTION_FAILED", "EXECUTION_CANCELLED"):
        recover(record, result, fingerprint)
        raise RuntimeError("Rebuild failed")
    require(status == "EXECUTION_SUCCEEDED", "Execution status uncertain, hold rollback")
    wait_for(lambda: verify_activation(record, fingerprint))


def main():
    if sys.argv[1].startswith(("collections-", "records-")):
        # This path uses a local operator identity, never Actions credentials.
        from website_release.cutover import operate
        return operate(sys.modules[__name__], sys.argv[1:])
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
        initial = publication_state()
        require(initial[0] == baseline, "Release changed before handoff")
        baseline = prepare_release(target, old, baseline, initial)
        saved = dict(images=images, old=old, proof=baseline)
        if PROFILE == "data":
            saved["frozen"] = initial[2] or initial[3]
            check_hold(saved)
        install(old, images, target, previous, saved, record)
        check_hold(saved)
        verify(baseline["revision"])
    elif command == "restore":
        if record.exists():
            restore(json.loads(record.read_text()))
    elif command == "verify":
        rerender(json.loads(record.read_text()), target, fingerprint)
        preload_homepages(fingerprint)
    else:
        raise ValueError(command)


if __name__ == "__main__":
    main()
