# Google website services

See [published collections, storage migration and recovery](COLLECTIONS.md) for storage format 3. The private API and approval process remain unchanged.

[Release and recovery](../AUTOMATIC-RELEASE.md) · [Data-only publishing](../DATA-PUBLISHING.md) · [Contact delivery](../CONTACT-SETUP.md)

| Resource | Role |
| --- | --- |
| `production-website` | Cloud Build trigger for reviewed code merged to main. Build, verify and deploy the six Cloud Run workloads, then check activation. |
| Firebase Hosting | Serve the church domain through the public reader and redirect www to the apex. |
| `pcbc-website-live` | Render approved Firestore content with matching Git templates and verified media. Use a compatible full release during recovery. Select the current sermon week and bulletin for each request. |
| `pcbc-website-form` | Accept verified requests from the canonical website. Keep rate-limit data separate from published content. |
| `pcbc-website-publisher` | Render a private preview or activate one approved Portal change. |
| `pcbc-website-history` | Serve immutable publication evidence and approved media to the subscriber worker. |
| `pcbc-website-expiry` | Remove eligible ended events and sweep abandoned preview builds. Published release cleanup depends on the deployed retention configuration. |
| `website-mirror` | Rebuild approved content with reviewed website code. The historical job name remains in use. |

The three private services and the rebuild job share the `direct-v2` image. Deploy them together. Names such as `phase7-site` and `phase7-form` still identify **production image packages**. Keep the protected retention source and the four verified maintenance modules used by [deploy.py](deploy.py). Do not infer that a package can be deleted from its name.

## Data and verification

Static settings and artwork come from [Git](../README.md#static-content-in-git). The active Firestore content contains the three editorial collections and revision metadata. Verify historical versions with the pinned [legacy settings](legacy-settings.json). Changes to the static site must never modify that verification file. Preserve the original approved media in protected storage.

For a code release, check the production reader and Firebase alias against the same source revision, build and release ID. Verify representative pages in each language, private-route denials, contact readiness without sending, historical media and the subscriber checkpoint. Inspect actual service digests and traffic separately. A job completion alone cannot establish that all of these agree.

## Trace a publication

The public `/assets/release.json` reports the editorial revision. The response headers identify the release and website build. A code deployment can change both headers while retaining the same revision. A Portal edit can change the revision while retaining the same build.

| Question | Firestore document | Code |
| --- | --- | --- |
| Which release is serving? | `website/active` points to the current release and build | [Read the pointer](storage.mjs) |
| Which content belongs to that release? | `websiteReleases/{releaseId}` stores the release record | [Resolve the release](direct-read.mjs) |
| What changed in an editorial revision? | `websiteRevisions/{sourceSha}` links the revision to its parent and publication or expiry | [Read history](direct-read.mjs) |
| Did the original publication commit? | `websiteApprovals/{approvalId}` stores the request hash and result | [Prepare the activation](data-activation.mjs) and [commit it](release-store.mjs) |

The [private API](../DIRECT-PUBLISHING.md#json-api) exposes approved events, sermons and lessons together. Portal drafts remain private. Use the [approval reconciliation procedure](../PORTAL-PUBLISHING.md#what-publish-does) for an uncertain result. Never edit these documents by hand or repeat a publication to refresh a cached page.

## Historical migration material

[Dual publishing](DUAL-PUBLISH.md) ended after the Google cutover. Import and comparison tooling exists for isolated fixtures and historical evidence. Never route a rehearsal to production, use a former comparison hostname for recovery or initialize a live database from a repository snapshot.

### Concurrent identity refreshes

Each [authorized request client](credentials.mjs) shares a pending metadata refresh. A caller nearing its lease deadline can stop waiting independently. Check the remaining time before starting a refresh and again before sending a request. An expired deadline blocks both operations. Failed refreshes leave the next request free to try again. See the [concurrency tests](../tests/credentials.test.js).
