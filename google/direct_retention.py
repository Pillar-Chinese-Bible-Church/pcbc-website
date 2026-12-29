"""Use the same reviewed retirement algorithm with the production reader as witness."""
import json
import os
import re
import sys
from urllib.request import Request, build_opener, ProxyHandler

PUBLIC = "https://pillarcbc.org/assets/release.json"


def witness(response):
    marker = json.loads(response.read(2049))
    pin = response.headers.get("X-PCBC-Release", "")
    if not (response.status == 200 and response.geturl() == PUBLIC
            and "no-store" in response.headers.get("Cache-Control", "")
            and re.fullmatch("[0-9a-f]{64}", pin)
            and re.fullmatch("[0-9a-f]{64}", response.headers.get("X-PCBC-Build", ""))
            and marker.get("version") == 1 and marker.get("branch") == "live"
            and re.fullmatch("[0-9a-f]{40}", marker.get("revision", ""))):
        raise ValueError("Production proof missing")
    return {"releaseId": pin, "sourceSha": marker["revision"], "websiteBuild": response.headers["X-PCBC-Build"]}


def main():
    sys.path.insert(0, "/app/retention")
    import cleanup as verified
    service = verified.Api()

    def api(url, body=None, method=None):
        if url != verified.PUBLIC:
            return service(url, body, method)
        request = Request(PUBLIC, headers={"Cache-Control": "no-cache"})
        opener = build_opener(ProxyHandler({}), verified.NoRedirect())
        with opener.open(request, timeout=15) as response:
            return witness(response)

    mode = os.environ["RELEASE_CLEANUP"]
    verified.require(mode in ("active", "dry-run"), "cleanup mode")
    result = verified.cleanup(api, verified.decode(os.environ["RELEASE_PINS"]), mode == "active")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
