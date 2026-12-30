"""One-time storage conversion on the already deployed, compatible image group.

No new service account, direct Firestore writes, job overrides or traffic changes.
The normal main-push path rejects all temporary COLLECTION_ job settings.
"""
import hashlib
import json
import os
import re
import subprocess

from . import JOB, PRIVATE, PROFILE, REGION, TARGETS, require, run
from .verification import state


def arguments(args):
    action = args[0]
    if action in ("records-freeze", "records-activate", "records-abort", "records-reconcile"):
        _, build, release, pins = arguments(["collections-" + action.split("-")[1], *args[1:]])
        if pins:
            pins["COLLECTION_RECORDS"] = "1"
        return action, build, release, pins
    if action == "collections-reconcile":
        require(len(args) == 6 and re.fullmatch(JOB + r"-[a-z0-9-]+", args[-1]),
                "Expected collections-reconcile BUILD RELEASE UPDATE_TIME PLAN_SHA EXACT_EXECUTION")
        _, build, release, pins = arguments(["collections-activate", *args[1:-1]])
        return action, build, release, pins
    activate = action == "collections-activate"
    require(action in ("collections-freeze", "collections-abort", "collections-activate")
            and len(args) == (5 if activate else 3),
            "Expected collections-freeze|collections-abort BUILD RELEASE "
            "or collections-activate BUILD RELEASE UPDATE_TIME PLAN_SHA")
    _, build, release, *plan = args
    for pin in [build, release, *plan[1:]]:
        require(re.fullmatch("[a-f0-9]{64}", pin), "Invalid collection pin")
    if not activate:
        return action, build, release, {}
    stamp, digest = plan
    require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z", stamp),
            "Invalid Firestore update time")
    return action, build, release, dict(COLLECTION_BUILD=build, COLLECTION_RELEASE=release,
                                        COLLECTION_UPDATE_TIME=stamp, COLLECTION_PLAN_SHA=digest)


def hold(target, frozen, group):
    # Updating the job's temporary settings advances its generation. Preserve
    # every other generation and the normalized job image/configuration.
    stable = {**group, JOB: {k: v for k, v in group[JOB].items() if k != "generation"}}
    identity = json.dumps([target, frozen, stable], sort_keys=True).encode()
    return {"COLLECTION_HOLD": hashlib.sha256(identity).hexdigest()}


def check_group(driver, group, settings):
    for name in TARGETS:
        actual = state(name, driver.describe(name), collection_env=settings if name == JOB else None)
        require(actual == group[name], "Runtime changed during collection migration")


def configure(driver, group, before, after):
    check_group(driver, group, before)
    change = []
    if before:
        change.append("--remove-env-vars=" + ",".join(sorted(before)))
    if after:
        change.append("--update-env-vars=" + ",".join(k + "=" + v for k, v in sorted(after.items())))
    driver.cloud("run", "jobs", "update", JOB, "--region=" + REGION, *change)
    current = state(JOB, driver.describe(JOB), collection_env=after)
    require(all(current[k] == group[JOB][k] for k in ("image", "config")),
            "Unrelated job settings changed, inspect deployment")
    group[JOB] = current


def runtime(driver, held, armed=None):
    group = {name: driver.current(name) for name in TARGETS if name != JOB}
    resource = driver.describe(JOB)
    settings = armed or {}
    if held:
        env = resource["spec"]["template"]["spec"]["template"]["spec"]["containers"][0]["env"]
        pin = next((v.get("value", "") for v in env if v["name"] == "COLLECTION_HOLD"), "")
        require(re.fullmatch("[a-f0-9]{64}", pin), "No verified collection hold")
        settings = {"COLLECTION_HOLD": pin}
    group[JOB] = state(JOB, resource, collection_env=settings)
    require(len({group[n]["image"] for n in PRIVATE}) == 1, "Private services need coordinated recovery")
    return group, settings


def verify_receipt(active, pins):
    # The independent read-only inspector also compares every current row
    # with the approved snapshot, under a stable Firestore pointer.
    records = pins.get("COLLECTION_RECORDS") == "1"
    command = "records-verify" if records else "verify"
    report = json.loads(run("node", "google/inspect-collections.mjs", command))
    expected = dict(build=pins["COLLECTION_BUILD"], releaseId=pins["COLLECTION_RELEASE"],
                    updateTime=pins["COLLECTION_UPDATE_TIME"], planSha=pins["COLLECTION_PLAN_SHA"],
                    activatedRelease=active["release"])
    if records:
        require(active.get("recordVersion") == "1" and report.get("recordVersion") == 1,
                "Record reader not active")
        expected.update(baseline=active["revision"], contentRevision=report["contentRevision"],
                        readRoot=report["readRoot"])
    require(report["build"] == active["build"] and report["releaseId"] == active["release"] and
            report["sourceSha"] == active["revision"] and report["storage"] == 3 and
            report["migration"] == expected, "Migration receipt or public revision mismatch")


def reconcile(driver, initial, pins, execution):
    """An already-committed operation must never submit another rebuild."""
    active = initial[0]
    require(initial[1:] == ("1", True, False), "Expected an activated full release")
    group, settings = runtime(driver, held=False, armed=pins if execution else None)
    result = driver.latest()
    require(result.get("completionTimestamp") and result.get("completionStatus") == "EXECUTION_SUCCEEDED"
            and (not execution or result.get("name") == execution), "Confirm the exact successful execution")
    verify_receipt(active, pins)
    require(driver.publication_state(compatible=True) == initial and driver.latest() == result,
            "Migration changed during reconciliation")
    if execution:
        configure(driver, group, settings, {})
    check_group(driver, group, {})
    print("Verified prior collection migration", active["release"])


def finish(driver, target, group, frozen, held, pins):
    """Activate the reviewed plan or unfreeze without changing storage."""
    prior = driver.latest()
    require(not prior or prior.get("completionTimestamp"), "An execution is still pending")
    expected = (frozen, "1", False, True)
    configure(driver, group, held, pins)
    try:
        if pins:
            driver.guard(target)
        check_group(driver, group, pins)
        require(driver.publication_state(compatible=True) == expected and driver.latest() == prior,
                "Frozen release or execution changed before launch")
    except (RuntimeError, OSError, subprocess.SubprocessError):
        if driver.latest() == prior:
            configure(driver, group, pins, held)
        raise
    try:
        name = driver.launch()
    except driver.RejectedLaunch:
        if driver.latest() == prior:
            configure(driver, group, pins, held)
        raise
    # A timeout or unconfirmed submission leaves the job for operator review.
    # Never replay, re-enable the writer or substitute an older release here.
    require(name != prior.get("name"), "Expected a new collection execution")
    result = driver.completed(name)
    require(result.get("name") == name and driver.latest() == result, "Execution changed, inspect migration")
    if result.get("completionStatus") in ("EXECUTION_FAILED", "EXECUTION_CANCELLED"):
        if driver.publication_state(compatible=True) == expected:
            configure(driver, group, pins, held)
        raise RuntimeError("Collection job failed, reconcile execution and pointer before retrying")
    require(result.get("completionStatus") == "EXECUTION_SUCCEEDED", "Uncertain migration outcome")

    def activated():
        active, version, enabled, frozen_now = driver.publication_state(compatible=True)
        require(version == "1" and enabled and not frozen_now and
                active["build"] == frozen["build"] and active["revision"] == frozen["revision"] and
                active.get("storageFormat") == ("3" if pins else frozen.get("storageFormat")) and
                active.get("recordVersion") == pins.get("COLLECTION_RECORDS"),
                "Collection result did not preserve the approved revision and expected storage")
        driver.verify(active["revision"], active["build"])
        return active

    active = driver.wait_for(activated)
    if pins:
        verify_receipt(active, pins)
    require(driver.latest() == result, "Another execution started during verification")
    if pins:
        configure(driver, group, pins, {})
    check_group(driver, group, {})
    print("Verified release", active["release"], "storage", active.get("storageFormat", "legacy"))


def operate(driver, args):
    action, build, release, pins = arguments(args)
    require(PROFILE == "data" and "GITHUB_ACTIONS" not in os.environ and "RELEASE_ID" not in os.environ,
            "Local data-publisher operator only")
    require(not run("git", "status", "--porcelain"), "Use a clean release checkout")
    target = run("git", "rev-parse", "HEAD")
    require(run("node", "google/check-source.mjs", "--print") == build, "Checkout differs from target build")
    # An operator must still be able to abandon a frozen release after a
    # newer push. The original clean checkout and exact held group must match.
    records = action.startswith("records-")
    reconcile_only = action.endswith("-reconcile")
    if not action.endswith("-abort") and not reconcile_only:
        driver.guard(target)
    initial = driver.publication_state(compatible=True)
    active = initial[0]
    if records:
        require(active.get("storageFormat") == "3", "Expected collection storage")
    else:
        require("recordVersion" not in active, "Record storage already active")
    converted = active.get("recordVersion") == "1" if records else active.get("storageFormat") == "3"
    if converted and pins:
        require(active["build"] == build, "Unexpected active collection build")
        driver.verify(active["revision"], build)
        return reconcile(driver, initial, pins, args[-1] if reconcile_only else None)
    require(not reconcile_only, "Migration is not active, inspect before proceeding")
    require(active["build"] == build and active["release"] == release and not converted,
            "Expected the exact pre-conversion release")
    driver.verify(active["revision"], build)
    freeze = action.endswith("-freeze")
    group, settings = runtime(driver, held=not freeze)
    if freeze:
        require(initial[2] or initial[3], "Expected an enabled writer or complete recovery")
        print("Pre-migration images", json.dumps({k: v["image"] for k, v in group.items()}), flush=True)
        frozen = driver.prepare_release(target, group, active, initial)
        driver.guard(target)
        require(driver.publication_state(compatible=True) == (frozen, "1", False, True),
                "Expected a frozen compatible release")
        configure(driver, group, {}, hold(target, frozen, group))
        print("Frozen release", frozen["release"], "build", build, "revision", frozen["revision"])
        return
    require(initial == (active, "1", False, True) and settings == hold(target, active, group),
            "Frozen deployment changed, inspect before proceeding")
    finish(driver, target, group, active, settings, pins)
