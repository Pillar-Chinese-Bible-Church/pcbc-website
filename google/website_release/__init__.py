"""Shared release targets and command guards. No network activity on import."""
import subprocess

PROJECT = "pcbc-production"
REGION = "us-west1"
REGISTRY = REGION + "-docker.pkg.dev/" + PROJECT + "/website/"
APEX = "https://pillarcbc.org"
GOOGLE = "https://pcbc-web-live-562809889891.web.app"
FORM = "https://pcbc-website-form-562809889891.us-west1.run.app/api/contact"
DIGEST = r"sha256:[a-f0-9]{64}"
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
