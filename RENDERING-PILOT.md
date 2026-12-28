# Private rendering pilot

Use this checkout only with synthetic records. The deployed entrypoints still select the existing renderer, publisher and v1 contract. This code has no deployment flag. Run every command below from the website repository root with Node 22.24.0 and a clean environment without production settings or credentials. Install the lockfile with `npm ci` in each repository. Use a local Chromium installation managed by Playwright, or set `PLAYWRIGHT_CHANNEL=msedge` with Edge installed.

## Without a server

```sh
npm run check:contract
npm run check
node --test tests/rendering-pilot/reader.test.mjs tests/rendering-pilot/posters.test.mjs
node tests/rendering-pilot/compare.mjs
node tests/rendering-pilot/measure-preview.mjs 20
node tests/rendering-pilot/measure-publish.mjs
```

Optionally pass a local inventory file to compare.mjs. It reads the path keys under `results` and uses the same synthetic snapshot for both handlers. It never requests those sites. The timing scripts report milliseconds and alternate order. The publish comparison prepares each proof outside the measured interval. The v1 case asserts preview reuse and runs its object-storage protocol against an in-memory HTTP stub. The v2 case hashes and stores objects in memory. These harnesses exclude real network, storage, deployment startup, approval UI and mail costs.

## With a local emulator

Use a separate, disposable Firestore emulator with multiple demo projects enabled. With the local emulator JAR and Java 25 installed, leave this running in a separate shell.

```sh
java -jar "$FIRESTORE_EMULATOR_JAR" --host 127.0.0.1 --port 18876
```

```sh
node --test tests/rendering-pilot/emulator.test.mjs
node tests/rendering-pilot/mobile.mjs
node tests/rendering-pilot/local.mjs
```

The last command runs until interrupted. It prints the ephemeral URL of the synthetic public reader. The separate private service accepts a per-process bearer held by the paired harness. Do not click outbound links or submit forms. Use the automated mobile or Portal tests for browser checks with external requests blocked. The fixture clock starts on December 27, 2026. Stop the emulator after testing. The harness never resets another project. Set `PCBC_PILOT_PORT` in both checkouts when using a different loopback emulator port. See the paired Dashboard checkout's `tests/README.md` for the Node and Playwright integrations.

The local server defaults to preview. Only explicitly selecting `local-data-v2` in start() or as the local command's first argument registers the approval endpoint. The emulator test selects that mode, replays a saved approval after a lost response, interrupts media staging, checks two competing approvals, removes content and regenerates a verified static release. No public route can submit an approval. No delivery adapter is attached.

## Implementation and recovery

- `reader.mjs` checks the active pointer on every served page and again after a cache miss. A single snapshot and Pacific time window share at most 64 cached pages and 4 MiB of page bodies. Shared cache TTL is capped at 30 seconds and shortened before expiry. Missing or inconsistent release information returns a non-cacheable temporary error. The old renderer continues to handle the existing public site.
- `pages.mjs` consumes trusted templates, common filters, validated content and an explicit public contact key. Supply the correct calendar timestamp, verified static release and matching template build. Keep fixture code in tests. The private service recomputes the proof from the input, reviewed base, time window, build and inert HTML. Only validated media belongs in a review.
- Poster metadata and variant creation use short-lived workers because Eleventy Image retains resolved paths and buffer keys beyond its normal cache switch. One review shares a worker across pages. A public cache miss involving a dynamic poster also pays the worker startup cost. Up to four jobs run with 32 waiting per process. Overflow fails closed. The worker receives only image options and the required inputs, with no parent environment. The test observes package-level counts for the pinned Eleventy Image version. Revisit that observation on library upgrades.
- `publication.mjs` uses the existing writer lease and an atomic conditional commit for snapshot, history, approval receipt and pointer. Objects staged before a failed commit remain unreachable through the published index. An identical request can reuse a receipt. A changed request needs a new review.
- Before any future v2 writes, adapt retention to protect the **staticReleaseId** of every active, recoverable or otherwise pinned snapshot, its manifest, original media, the accumulated public image index and all referenced objects. Active and rollback release IDs alone cannot protect the original static base after successive switches. Preserve old event and bulletin URLs for sent email. No cleanup or retention job was changed here.
- A v1-only reader cannot serve a v2 pointer. Pause delivery and edits, restore matching code, legacy-settings.json, approved history and objects, and run recover() in an empty directory against the latest approved revision. It verifies the rebuilt manifest and retained public images and checks the pointer again. It does not switch traffic, mutate approvals or replay delivery. A future rollback also requires verifying the restored reader, conditionally selecting a compatible release and reconciling Portal approvals, receipts and subscriber ledgers before resuming. Never roll back by selecting an older editorial revision.
- Production service identity, artifact packaging, cache invalidation, cleanup, coordinated version adoption, switch-back operations and failure monitoring require separate work, independent review and explicit rollout approval.

## Private Google v1 shadow comparison

`shadow-reader` is a separate target in Dockerfile.google. Existing services and the default final stage keep their current entrypoints. The Portal and public v1 schema are unchanged. The comparison command has no listener. It compares two independent in-process readers using one immutable, approved v1 release. This checks backend responses without contacting the public site or testing Hosting, regional routing, CDN policy or external media players.

### Reproduce a source bundle

Use a clean checkout at the reviewed commit with Node 22.24 and the installed lockfile. The bundle helper reads the local Git archive with external protocols disabled. It never consults the active site.

```sh
node google/check-source.mjs --print
node google/shadow-source.mjs --bundle > "$BUNDLE_DESCRIPTOR"
node --test tests/rendering-pilot/shadow.test.mjs
```

The descriptor contains `build`, `files` and `inventory`. Require `build` to equal the first command's output. Copy the bytes of each relative path in `files` from that same commit to a new build context. Verify each SHA-256 against `inventory`. Serialize only the inventory object into the context at `google/shadow-source.json`. Never check this generated file into Git. The inventory covers the existing code fingerprint, including sources excluded from this runtime. The Docker build and the running job both verify its digest and the packaged reader files. The Docker image digest and reviewed commit must also be recorded by the operator. Dependencies are installed from the lockfile.

```sh
docker build --file "$CONTEXT/Dockerfile.google" --target shadow-reader \
  --build-arg SHADOW_BUILD="$BUILD" "$CONTEXT"
```

The target reuses the existing static-inputs stage. The final image contains selected Git artwork, trusted templates, checked settings and read-only adapters. It excludes the local harness, private preview service, activation routes, retention job, publisher store and test data. The offline test stages the copy lists and invokes the real executable in a subprocess with an external synthetic transport. A Linux Docker build and identity checks are separate gates.

### Operator configuration

Use a dedicated read-only metadata identity. It needs Firestore document gets on the active pointer, its corresponding websiteReleases and websiteRevisions records, and Cloud Storage object gets within the pinned releases prefix. The adapter cannot list, commit or sign, use a draft or receipt collection, or fetch original uploads from publisher storage. Grant no writes, delivery capability or submit access. IAM scope, job identity and immutable image digest require separate operator verification.

| Setting | Required value |
| --- | --- |
| WEBSITE_PROJECT, WEBSITE_DATABASE, WEBSITE_BUCKET | Approved project, named Firestore database and published release bucket |
| WEBSITE_ORIGIN, CONTACT_MODE, RECAPTCHA_SITE_KEY | Canonical apex origin, `production`, and the public contact site key used by the approved release |
| SHADOW_EXPECTED_RELEASE | Verified active release ID |
| SHADOW_EXPECTED_BUILD | Verified v1 code build that activated the release |
| SHADOW_BUILD | SHA-256 from the reviewed bundle used for the Docker build |

The entrypoint is `node google/shadow.mjs`. The default argument is `compare`. Do not pass application credentials, mail configuration, an emulator, a publisher mode or a release directory. The process uses the Google metadata default identity, refuses redirects on API reads and requires approved content, history hashes, the manifest and all requested object digests to agree. It checks the exact v1 pointer including update time throughout and at completion. Unexpected drift or a Pacific time boundary requires a fresh comparison. No automatic re-pin occurs.

The shadow renderer recovers the publication's starting week from the authenticated archive index and checks it against approved services. It checks DTSTAMP against the approved calendar bytes, including when the active pointer's update time differs. It recreates event membership and weekly variants from approved rows and the manifest, then applies the v1 reader's time filters to fresh page bytes. No published HTML is used as a page fallback. Verified static contact documents are inspected as a safety check. Event originals required for rendering must be available at their exact approved public filenames and hashes. Missing legacy originals block the job.

### Interpreting evidence

Successful execution requires exit 0, one aggregate JSON report with `ok` and `sourceVerified` true, matched path and image totals, fresh rendering, an unchanged active pointer and successful marker checks. It requires identical status codes and response bytes, including calendar, HTML, archive data and redirects. Expected absences are limited to deliberate denial checks and expired event resources. The three allowed response-header differences are counted under `adjustedHeaders`. They are the candidate build identity, extra release proof on responses resolved against the pointer and a shorter shared cache lifetime or no-store near a boundary. All other headers must match.

The job measures initialization, a cold Sunday School request, 20 warm pairs and eight concurrent requests to a second uncached list. It records fresh renders, object bytes, read counts and process peak RSS in MiB. This is a single-process integration sample. It does not measure user-perceived latency, Cloud Run instance startup or tail performance. The failure code identifies the stage without disclosing URLs, credentials, private diagnostics or content. A failed or partial run supplies no rollout proof.

The optional `serve` argument is for a separately IAM-protected shadow service only. It requires the same pins and verifies the marker and a rendered page before listening. The adapter permits GET and HEAD only, discards cookies and forwarded origins, denies API paths, and sets private no-store and noindex. It reports the shadow build and approved release on its marker. It must never receive public traffic or replace live publication evidence. A user rollout decision and independent review are still required.
