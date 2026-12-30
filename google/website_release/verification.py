"""Read-only runtime, origin and public release checks."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
from http.client import HTTPException, HTTPSConnection
import json
import re
import time
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

from . import APEX, DIGEST, FORM, GOOGLE, JOB, PRIVATE, PROJECT, READER, REGION, REGISTRY, TARGETS, require


def state(name, resource, *, recovery_id=None, collection_env=None):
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
    require(len(env) == len(container["env"]), "Duplicate runtime setting")
    temporary = {key: env.pop(key) for key in list(env) if key.startswith("COLLECTION_")}
    require(not collection_env or (name == JOB and recovery_id is None), "Invalid migration target")
    require(temporary == {k: {"name": k, "value": v} for k, v in (collection_env or {}).items()},
            "Unexpected collection migration settings, hold deployment")
    if recovery_id is not None:
        require(name == JOB and re.fullmatch("[0-9a-f]{64}", recovery_id)
                and env.get("PUBLISHER_MODE") == {"name": "PUBLISHER_MODE", "value": "recover"}
                and env.pop("RECOVERY_RELEASE_ID", None) == {"name": "RECOVERY_RELEASE_ID", "value": recovery_id},
                "Recovery mode or pin mismatch")
        # Compare the remaining configuration with the original rebuild job.
        env["PUBLISHER_MODE"] = {"name": "PUBLISHER_MODE", "value": PRIVATE[JOB]}
    else:
        require("RECOVERY_RELEASE_ID" not in env, "Recovery configuration left active")
    if name in PRIVATE:
        require(env["PUBLISHER_MODE"]["value"] == PRIVATE[name], "Unexpected publisher mode")
        require(env.pop("MIRROR_BUILD")["value"] == image.split("@")[1], "Mirror build mismatch")
    if name == READER:
        previous = env.pop("PREVIOUS_CONTACT_SHA", {}).get("value")
    container["env"] = env
    return dict(image=image, previous=previous, generation=resource["metadata"]["generation"],
                config=hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest())


def get(url, origin=None):
    headers = {"Cache-Control": "no-cache", "User-Agent": "PCBC-public-mirror/1.0"}
    if origin:
        headers["Origin"] = origin
    with urlopen(Request(url, headers=headers), timeout=20) as response:
        require(response.geturl() == url and response.status == 200 and "no-store" in response.headers["Cache-Control"],
                "Unexpected response")
        return json.loads(response.read(2049)), response.headers


def marker(host, *, details=False, compatible=False):
    body, headers = get(host+"/assets/release.json?check="+str(time.time_ns()))
    require(body.get("version") == 1 and body.get("branch") == "live" and
            re.fullmatch("[0-9a-f]{40}", body.get("revision", "")), "Stale marker at "+host)
    release, build = headers["X-PCBC-Release"], headers["X-PCBC-Build"]
    require(all(re.fullmatch("[0-9a-f]{64}", value or "") for value in (release, build)), "Google proof missing")
    result = dict(revision=body["revision"], release=release, build=build)
    storage = headers.get("X-PCBC-Storage-Format")
    capability = headers.get("X-PCBC-Storage-Capability")
    require(storage in (None, "3") and capability in (None, "3"), "Unknown website storage format")
    if storage or compatible:
        require(capability == "3", "Reader does not support collection storage")
    if storage:
        result["storageFormat"] = storage
    records = headers.get("X-PCBC-Record-Version")
    if records is not None:
        require(records == "1" and storage == "3", "Unknown website record format")
        result["recordVersion"] = records
    if details:
        version = headers.get("X-PCBC-Direct-Version")
        writer = headers.get("X-PCBC-Writer-Version")
        frozen = headers.get("X-PCBC-Publication-Frozen")
        require((version, writer, frozen) in {
            (None, None, None), ("1", None, None), ("1", "2", None),
            ("2", "2", None), ("1", None, "1"),
        }, "Inconsistent publisher state")
        return result, version, writer == "2", frozen == "1"
    return result


def publication_state(*, compatible=False):
    active = marker(APEX, details=True, compatible=compatible)
    require(active == marker(GOOGLE, details=True, compatible=compatible), "Public and origin publisher states disagree")
    return active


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


def preload_homepages(fingerprint):
    """One public pass after activation. A cache miss never replays the release."""
    for path in ("/", "/en/", "/zh-hant/"):
        connection = HTTPSConnection(urlsplit(APEX).hostname, timeout=5)
        try:
            connection.request("GET", path, headers={"User-Agent": "PCBC-release-check/1.0"})
            response = connection.getresponse()
            if (response.status == 200 and response.headers.get("X-PCBC-Build") == fingerprint
                    and response.headers.get_content_type() == "text/html"
                    and 0 < len(response.read(1_048_577)) <= 1_048_576):
                print("Loaded homepage", path, flush=True)
            else:
                print("::warning::Homepage preload did not confirm the current build at " + path, flush=True)
        except (HTTPException, OSError):
            print("::warning::Homepage preload unavailable at " + path, flush=True)
        finally:
            connection.close()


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

    def contact(lang):
        url = GOOGLE + "/" + lang + "contact/"
        with urlopen(url, timeout=20) as page:
            require(page.status == 200 and page.geturl() == url and "noindex" in page.headers["X-Robots-Tag"] and
                    page.headers["X-PCBC-Release"] == active["release"] and
                    ('data-recaptcha-site-key="'+form["siteKey"]+'"').encode() in page.read(), "Contact mismatch")

    with ThreadPoolExecutor(max_workers=3) as pool:
        # Consume all results so a failure in any language blocks activation.
        list(pool.map(contact, ("", "en/", "zh-hant/")))
    print("Verified Google release", active["release"], target, flush=True)
