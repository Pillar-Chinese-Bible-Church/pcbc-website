"""Build, pin and verify reviewed images in the website registry."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from .package_inputs import data_retention, docker_build, reader_inventory
from . import PROFILE, DIGEST, JOB, PRIVATE, PROJECT, READER, REGION, REGISTRY, TARGETS, require, run

# Reuse just the four private, reviewed retention modules from the protected
# original mirror. No infra checkout credentials and no private source in Git.
RETENTION = REGISTRY + "website-mirror@sha256:225a87c02e6af562eea4f7357f9ee446052f53965976c5350318147e8d84bd53"
FILES = {
    "cleanup.py": "9ddc29dd51a7aca352c31aa0b56de9f6131b14e3ee36cfa5eda1b7268643453d",
    "plan.py": "794bf47894d006d9686b96ed8032724962b13a9b2acabe4e87449f4a78044df7",
    "test_cleanup.py": "89021bc58cd0d0bd0f63bacc0c2e75226efa807b79c4490e6570121ae8426671",
    "test_plan.py": "2960db89074580c098aa6544f8e0338e69f5910270cbd1a2e490ae2e28e22f3e",
}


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
    require(suffix in ("retention-source","retention-source-v2","incoming","live","rollback"), "Invalid tag")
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
        # A fixed source tag may already exist. Verify its digest below
        # without ever displacing the protected source of an older image.
        if suffix in ("incoming", "live", "rollback"):
            tag_request("PATCH", path + "?updateMask=version", {"version":version})
    require(tag_request("GET", path)["version"].endswith("/versions/" + image[len(prefix):]),
            "Artifact Registry tag verification failed")


def build_all(fingerprint, target, old):
    source, files = RETENTION, FILES
    if PROFILE == "data":
        source, files = data_retention(Path("google/website_release/retention-data.json"), FILES)
    if PROFILE != "full":
        reader_inventory(target, fingerprint)
    subprocess.run(["docker", "login", "-u", "oauth2accesstoken", "--password-stdin", REGION+"-docker.pkg.dev"],
                   input=os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"], text=True, check=True)
    Path("retention").mkdir()
    cid = run("docker", "create", source)
    try:
        for name, sha in files.items():
            path = Path("retention") / name
            run("docker", "cp", cid + ":/app/retention/" + name, str(path))
            require(not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest() == sha,
                    "Unreviewed retention file")
    finally:
        run("docker", "rm", cid)
    tag(JOB, source, "retention-source-v2" if PROFILE == "data" else "retention-source")
    with open("google/deployed-source.sha256", "x") as out:
        print(fingerprint, file=out)
    return build_packages(fingerprint, target, old)


def build_packages(fingerprint, target, old):
    # Only independent image preparation overlaps. Keep one writer for
    # incoming tags and all changes to the live environment serialized.
    first = {}
    for name, (package, *_) in TARGETS.items():
        first.setdefault(package, name)
    with ThreadPoolExecutor(max_workers=len(first)) as pool:
        tasks = {package: pool.submit(build_image, name, fingerprint, target, old[name]["image"])
                 for package, name in first.items()}
        built = {package: task.result() for package, task in tasks.items()}
    for package, name in first.items():
        tag(name, built[package], "incoming")
    return {name: built[spec[0]] for name, spec in TARGETS.items()}


def build_image(name, fingerprint, target, cache):
    package, stage, _, module = TARGETS[name]
    print("Building", name, flush=True)
    repo = REGISTRY + package
    image = repo + ":main-" + target + "-" + os.environ["RELEASE_ID"]
    # Import only the digest already verified on the serving workload.
    subprocess.run(docker_build(stage, image, fingerprint, cache), check=True)
    check = "await import('./google/" + module + "');"
    if stage in ("canonical-rendered", "direct-v2"):
        check += "if ((await import('./google/" + module + "')).storageCapability !== 3)process.exit(1);"
    if stage == "canonical-rendered":
        check += "if ((await import('./google/canonical-rendered.mjs')).verifyProduction() !== " + json.dumps(fingerprint) + ")process.exit(1)"
    if name in PRIVATE:
        check += "if((await import('./google/packaged.mjs')).packaged!==" + json.dumps(fingerprint) + ")process.exit(1)"
    run("docker", "run", "--rm", "--network=none", "--entrypoint=node", image, "--input-type=module", "-e", check)
    pushed = run("docker", "push", image)
    digest, = re.findall(r"digest: (" + DIGEST + r")", pushed)
    return repo + "@" + digest
