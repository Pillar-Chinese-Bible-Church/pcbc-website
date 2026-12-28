"""Production website release on a serialized main push. Never invokes mail."""
import hashlib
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
PAGES = "https://pillarcbc.pages.dev"
REVIEW = "https://pcbc-web-review-562809889891.web.app"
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
TARGETS = {
    READER: ("phase7-site", "canonical-active", "run-website", "canonical-active.mjs"),
    DELIVERY: ("phase7-form", "delivery", "run-website-form", "delivery.mjs"),
    JOB: ("website-mirror", "mirror-retention", "run-publisher", "mirror-job.mjs"),
}


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def run(*args):
    return subprocess.check_output(args, text=True, timeout=600).strip()


def cloud(*args):
    return run("gcloud", *args, "--project=" + PROJECT, "--quiet")


def guard(base, target):
    refs = dict(line.split()[::-1] for line in run("git", "ls-remote", "origin",
                "refs/heads/main", "refs/heads/live").splitlines())
    require(refs.get("refs/heads/live") == base and refs.get("refs/heads/main") == target,
            "Head changed. A newer release must recheck the full range.")


def describe(name):
    kind = "jobs" if name == JOB else "services"
    return json.loads(cloud("run", kind, "describe", name, "--region=" + REGION, "--format=json"))


def state(name, resource):
    package, _, account, _ = TARGETS[name]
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
    if name == JOB:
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
    images = {}
    for name, (package, stage, _, module) in TARGETS.items():
        print("Building", name, flush=True)
        repo = REGISTRY + package
        image = repo + ":main-" + target + "-" + os.environ["GITHUB_RUN_ID"] + "-" + os.environ["GITHUB_RUN_ATTEMPT"]
        subprocess.run(["docker", "build", "-f", "Dockerfile.google", "--target", stage, "-t", image, "."], check=True)
        check = "await import('./google/" + module + "');"
        if name == JOB:
            check += "if((await import('./google/mirror-source.mjs')).packaged!==" + json.dumps(fingerprint) + ")process.exit(1)"
        run("docker", "run", "--rm", "--network=none", "--entrypoint=node", image, "--input-type=module", "-e", check)
        pushed = run("docker", "push", image)
        digest, = re.findall(r"digest: (" + DIGEST + r")", pushed)
        images[name] = repo + "@" + digest
        tag(name, images[name], "incoming")
    return images


def update(name, image, previous):
    kind = "jobs" if name == JOB else "services"
    args = ["run", kind, "update", name, "--region="+REGION, "--image="+image]
    if name == JOB:
        args.append("--update-env-vars=MIRROR_BUILD=" + image.split("@")[1])
    if name == READER:
        args.append("--update-env-vars=PREVIOUS_CONTACT_SHA="+previous if previous else "--remove-env-vars=PREVIOUS_CONTACT_SHA")
    cloud(*args)
    state_after = current(name)
    require(state_after["image"] == image, "Wrong serving digest")
    return state_after


def install(old, images, base, target, previous):
    for name in TARGETS:
        guard(base, target)
        require(current(name) == old[name], "Concurrent deployment")
        if old[name]["image"] != images[name]:
            tag(name, old[name]["image"], "rollback")
            result = update(name, images[name], previous)
            require(result["config"] == old[name]["config"], "Runtime configuration changed")
        tag(name, images[name], "live")
        print("Ready", name, images[name], flush=True)


def restore(record, base):
    # Only undo this run's changes, before promotion. A failed copy after
    # promotion is recovered separately against the exact approved SHA.
    require(run("git", "ls-remote", "origin", "refs/heads/live").split()[0] == base, "Live moved, stop rollback")
    for name in reversed(TARGETS):
        before = record["old"][name]
        now = current(name)
        if now["image"] == before["image"]:
            continue
        require(now["image"] == record["images"][name] and now["config"] == before["config"], "Concurrent change")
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


def marker(host, target):
    body, headers = get(host+"/assets/release.json?check="+str(time.time_ns()))
    require(body == dict(version=1, branch="live", revision=target), "Stale marker at "+host)
    return headers


def verify(target, fingerprint=None):
    proof = marker(GOOGLE, target)
    v2, _ = get(REVIEW+"/assets/release.json?check="+str(time.time_ns()))
    require(v2["version"] == 2 and v2["sourceSha"] == target and re.fullmatch("[a-f0-9]{64}", v2["releaseId"])
            and proof["X-PCBC-Release"] == v2["releaseId"], "Different Google releases")
    if fingerprint:
        require(proof["X-PCBC-Build"] == fingerprint, "Wrong active build")
    form, headers = get(FORM, APEX)
    require(form["code"] == "ready" and form["mode"] == "production" and
            headers["Access-Control-Allow-Origin"] == APEX, "Form readiness failed")
    for lang in ("", "en/", "zh-hant/"):
        url = GOOGLE + "/" + lang + "contact/"
        with urlopen(url, timeout=20) as page:
            require(page.status == 200 and page.geturl() == url and "noindex" in page.headers["X-Robots-Tag"] and
                    page.headers["X-PCBC-Release"] == v2["releaseId"] and
                    ('data-recaptcha-site-key="'+form["siteKey"]+'"').encode() in page.read(), "Contact mismatch")
    print("Verified Google release", v2["releaseId"], target, flush=True)


def wait_for(check):
    for attempt in range(25):
        try:
            return check()
        except (RuntimeError, OSError):
            if attempt == 24:
                raise
            time.sleep(8)


def live_guard(target):
    # A newer main push waits in the same queue. Finish this already-promoted
    # copy before allowing its successor to start.
    require(run("git", "ls-remote", "origin", "refs/heads/live").split()[0] == target,
            "Live moved after promotion")


def copy_once(target, fingerprint):
    live_guard(target)
    wait_for(lambda: marker(PAGES, target))
    live_guard(target)
    current(JOB)
    prior = describe(JOB)["status"].get("latestCreatedExecution", {}).get("name")
    cloud("run", "jobs", "execute", JOB, "--region="+REGION, "--async")
    def finished():
        execution = describe(JOB)["status"]["latestCreatedExecution"]
        require(execution["name"] != prior and execution.get("completionTimestamp"), "Copy still in progress")
        return execution
    result = wait_for(finished)
    print("Mirror execution", result["name"], flush=True)
    require(result["completionStatus"] == "EXECUTION_SUCCEEDED", "Mirror failed")
    wait_for(lambda: verify(target, fingerprint))
    wait_for(lambda: marker(APEX, target))
    marker(PAGES, target)
    live_guard(target)


def main():
    target, base, fingerprint, previous = (os.environ[key] for key in ("GITHUB_SHA","BASE","FINGERPRINT","PREVIOUS"))
    require(os.environ["GITHUB_REPOSITORY"] == "Pillar-Chinese-Bible-Church/pcbc-website" and
            os.environ["GITHUB_REF"] == "refs/heads/main" and os.environ["GITHUB_EVENT_NAME"] == "push", "Wrong origin")
    require(all(re.fullmatch("[0-9a-f]{40}", v) for v in (base, target)) and
            all(re.fullmatch("[0-9a-f]{64}", v) for v in (fingerprint,previous)), "Bad release input")
    record = Path(os.environ["RUNNER_TEMP"]) / "website-release.json"
    command = sys.argv[1]
    if command == "stage":
        guard(base, target)
        old = {name:current(name) for name in TARGETS}
        marker(PAGES, base)
        marker(APEX, base)
        verify(base)
        images = build_all(fingerprint, target)
        record.write_text(json.dumps(dict(images=images,old=old)))
        install(old, images, base, target, previous)
        verify(base)
    elif command == "guard":
        guard(base, target)
    elif command == "restore":
        if record.exists():
            restore(json.loads(record.read_text()), base)
    elif command == "verify":
        copy_once(target, fingerprint)
    else:
        raise ValueError(command)


if __name__ == "__main__":
    main()
