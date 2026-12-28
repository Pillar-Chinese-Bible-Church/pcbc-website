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
