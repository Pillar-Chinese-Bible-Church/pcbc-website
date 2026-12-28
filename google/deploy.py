"""Production website release on a serialized main push. Never invokes mail."""
import hashlib
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.request import Request, urlopen
from urllib.error import HTTPError

PROJECT = "pcbc-production"
REGION = "us-west1"
REGISTRY = REGION + "-docker.pkg.dev/" + PROJECT + "/website/"
APEX = "https://pillarcbc.org"
GOOGLE = "https://pcbc-web-live-562809889891.web.app"
FORM = "https://pcbc-website-form-562809889891.us-west1.run.app/api/contact"
DIGEST = r"sha256:[a-f0-9]{64}"
# Reuse just the four private, reviewed retention modules from the protected
# original mirror. No infra checkout credentials and no private source in Git.
RETENTION = REGISTRY + "website-mirror@sha256:225a87c02e6af562eea4f7357f9ee446052f53965976c5350318147e8d84bd53"
FILES = {
    "cleanup.py": "9ddc29dd51a7aca352c31aa0b56de9f6131b14e3ee36cfa5eda1b7268643453d",
    "plan.py": "794bf47894d006d9686b96ed8032724962b13a9b2acabe4e87449f4a78044df7",
    "test_cleanup.py": "89021bc58cd0d0bd0f63bacc0c2e75226efa807b79c4490e6570121ae8426671",
    "test_plan.py": "2960db89074580c098aa6544f8e0338e69f5910270cbd1a2e490ae2e28e22f3e",
}
READER, DELIVERY, JOB = "pcbc-website-live", "pcbc-website-form", "website-mirror"
PRIVATE = {"pcbc-website-publisher": "portal", "pcbc-website-history": "history",
           "pcbc-website-expiry": "expire", JOB: "rebuild"}
TARGETS = {
    READER: ("phase7-site", "canonical-active", "run-website", "canonical-active.mjs"),
    DELIVERY: ("phase7-form", "delivery", "run-website-form", "delivery.mjs"),
    **{name: ("website-mirror", "direct", "run-website" if mode == "history" else "run-publisher",
              "direct.mjs") for name, mode in PRIVATE.items()},
}


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def run(*args):
    return subprocess.check_output(args, text=True, timeout=600).strip()


def cloud(*args):
    return run("gcloud", *args, "--project=" + PROJECT, "--quiet")


def guard(target):
    line = run("git", "ls-remote", "origin", "refs/heads/main")
    require(line.split() == [target, "refs/heads/main"], "Head changed. Defer to newer main push.")


def describe(name):
    kind = "jobs" if name == JOB else "services"
    return json.loads(cloud("run", kind, "describe", name, "--region=" + REGION, "--format=json"))


def state(name, resource):
    package, _, account, _ = TARGETS[name]
    if name in PRIVATE and name != JOB:
        annotations = resource["metadata"].get("annotations", {})
        require(annotations.get("run.googleapis.com/invoker-iam-disabled", "false") == "false" and
                resource.get("invokerIamDisabled", False) is False, "Private invoker IAM disabled")
    status = resource["status"]
    spec = resource["spec"]["template"]["spec"]
    if name == JOB:
        spec = spec["template"]["spec"]
        last = status.get("latestCreatedExecution")
        require(not last or last.get("completionTimestamp") or
                last.get("completionStatus") in ["EXECUTION_SUCCEEDED","EXECUTION_FAILED","EXECUTION_CANCELLED"],
                "Mirror busy")
    else:
        ready = status["latestReadyRevisionName"]
        traffic = status["traffic"]
        require(ready == status["latestCreatedRevisionName"] and len(traffic) == 1 and
                traffic[0]["revisionName"] == ready and traffic[0]["percent"] == 100,
                "Service unready or split traffic")
    require(any(c["type"] == "Ready" and c["status"] == "True" for c in status["conditions"]), "Not ready")
    require(spec["serviceAccountName"] == account + "@" + PROJECT + ".iam.gserviceaccount.com", "Wrong identity")
    container, = spec["containers"]
    require(not container.get("command") and not container.get("args"), "Unexpected overrides")
    image = container.pop("image")
    prefix = REGISTRY + package + "@"
    require(image.startswith(prefix) and re.fullmatch(DIGEST, image[len(prefix):]), "Unexpected runtime image")
    env = {v["name"]: v for v in container["env"]}
    require(env["CONTACT_MODE"]["value"] == "production" and env["WEBSITE_ORIGIN"]["value"] == APEX,
            "Wrong website origin or mode")
    previous = None
    if name in PRIVATE:
        require(env["PUBLISHER_MODE"]["value"] == PRIVATE[name], "Unexpected publisher mode")
        require(env.pop("MIRROR_BUILD")["value"] == image.split("@")[1], "Mirror build mismatch")
    if name == READER:
        previous = env.pop("PREVIOUS_CONTACT_SHA", {}).get("value")
    container["env"] = env
    return dict(image=image, previous=previous, generation=resource["metadata"]["generation"],
                config=hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest())


def current(name):
    return state(name, describe(name))


def tag_request(method, path, payload=None):
    url = "https://artifactregistry.googleapis.com/v1/" + path
    headers = {"Authorization":"Bearer " + os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"],
               "Content-Type":"application/json"}
    req = Request(url, method=method, headers=headers, data=json.dumps(payload).encode() if payload else None)
    with urlopen(req, timeout=30) as response:
        return json.load(response)


def tag(name, image, suffix):
    # Keep each existing protection in place. The CLI replaces tags by deleting
    # and recreating them, which requires unnecessary deletion rights.
    package = TARGETS[name][0]
    prefix = REGISTRY + package + "@"
    require(image.startswith(prefix) and re.fullmatch(DIGEST, image[len(prefix):]), "Invalid tag destination")
    require(suffix in ("retention-source","incoming","live","rollback"), "Invalid tag")
    label = ("pcbc-production-" if name == READER else "pcbc-") + suffix
    parent = f"projects/{PROJECT}/locations/{REGION}/repositories/website/packages/{package}"
    tags = parent + "/tags"
    path = tags + "/" + label
    version = parent + "/versions/" + image[len(prefix):]
    try:
        tag_request("POST", tags + "?tagId=" + label, {"version":version})
    except HTTPError as error:
        if error.code != 409:
            raise
        tag_request("PATCH", path + "?updateMask=version", {"version":version})
    require(tag_request("GET", path)["version"].endswith("/versions/" + image[len(prefix):]),
            "Artifact Registry tag verification failed")


def build_all(fingerprint, target):
    subprocess.run(["docker", "login", "-u", "oauth2accesstoken", "--password-stdin", REGION+"-docker.pkg.dev"],
                   input=os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"], text=True, check=True)
    tag(JOB, RETENTION, "retention-source")
    Path("retention").mkdir()
    cid = run("docker", "create", RETENTION)
    try:
        for name, sha in FILES.items():
            path = Path("retention") / name
            run("docker", "cp", cid + ":/app/retention/" + name, str(path))
            require(not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest() == sha,
                    "Unreviewed retention file")
    finally:
        run("docker", "rm", cid)
    with open("google/deployed-source.sha256", "x") as out:
        print(fingerprint, file=out)
    images, built = {}, {}
    for name, (package, stage, _, module) in TARGETS.items():
        if package in built:
            images[name] = built[package]
            continue
        print("Building", name, flush=True)
        repo = REGISTRY + package
        image = repo + ":main-" + target + "-" + os.environ["GITHUB_RUN_ID"] + "-" + os.environ["GITHUB_RUN_ATTEMPT"]
        subprocess.run(["docker", "build", "-f", "Dockerfile.google", "--target", stage, "-t", image, "."], check=True)
        check = "await import('./google/" + module + "');"
        if name in PRIVATE:
            check += "if((await import('./google/packaged.mjs')).packaged!==" + json.dumps(fingerprint) + ")process.exit(1)"
        run("docker", "run", "--rm", "--network=none", "--entrypoint=node", image, "--input-type=module", "-e", check)
        pushed = run("docker", "push", image)
        digest, = re.findall(r"digest: (" + DIGEST + r")", pushed)
        images[name] = repo + "@" + digest
        built[package] = images[name]
        tag(name, images[name], "incoming")
    return images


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


def get(url, origin=None):
    headers = {"Cache-Control": "no-cache", "User-Agent": "PCBC-public-mirror/1.0"}
    if origin:
        headers["Origin"] = origin
    with urlopen(Request(url, headers=headers), timeout=20) as response:
        require(response.geturl() == url and response.status == 200 and "no-store" in response.headers["Cache-Control"],
                "Unexpected response")
        return json.loads(response.read(2049)), response.headers


def marker(host):
    body, headers = get(host+"/assets/release.json?check="+str(time.time_ns()))
    require(body.get("version") == 1 and body.get("branch") == "live" and
            re.fullmatch("[0-9a-f]{40}", body.get("revision", "")), "Stale marker at "+host)
    release, build = headers["X-PCBC-Release"], headers["X-PCBC-Build"]
    require(all(re.fullmatch("[0-9a-f]{64}", value or "") for value in (release, build)), "Google proof missing")
    return dict(revision=body["revision"], release=release, build=build)


def proof():
    active = marker(APEX)
    require(marker(GOOGLE) == active, "Google origin and public apex disagree")
    return active


def client_hash():
    url = APEX + "/assets/contact.js"
    with urlopen(url, timeout=20) as page:
        data = page.read(262145)
        require(page.status == 200 and page.geturl() == url and len(data) < 262145 and b"grecaptcha" in data
                and "no-store" in page.headers.get("Cache-Control", ""), "Invalid production form client")
        return hashlib.sha256(data).hexdigest()


def verify_private():
    # No token, redirect following, writes or response body inspection.
    for name in PRIVATE:
        if name == JOB:
            continue
        conn = HTTPSConnection(f"{name}-562809889891.{REGION}.run.app", timeout=15)
        try:
            conn.request("GET", "/v1/active")
            response = conn.getresponse()
            require(response.status in (401, 403), "Private invoker check failed for " + name)
        finally:
            conn.close()


def verify(target, fingerprint=None):
    verify_private()
    active = proof()
    require(active["revision"] == target, "Editorial revision changed during deployment")
    if fingerprint:
        require(active["build"] == fingerprint, "Wrong active build")
    form, headers = get(FORM, APEX)
    require(form["code"] == "ready" and form["mode"] == "production" and
            headers["Access-Control-Allow-Origin"] == APEX, "Form readiness failed")
    for lang in ("", "en/", "zh-hant/"):
        url = GOOGLE + "/" + lang + "contact/"
        with urlopen(url, timeout=20) as page:
            require(page.status == 200 and page.geturl() == url and "noindex" in page.headers["X-Robots-Tag"] and
                    page.headers["X-PCBC-Release"] == active["release"] and
                    ('data-recaptcha-site-key="'+form["siteKey"]+'"').encode() in page.read(), "Contact mismatch")
    print("Verified Google release", active["release"], target, flush=True)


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
