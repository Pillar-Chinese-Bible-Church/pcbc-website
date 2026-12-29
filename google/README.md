# Google website services

[Release and recovery](../AUTOMATIC-RELEASE.md) · [Data-only publishing](../DATA-PUBLISHING.md) · [Contact delivery](../CONTACT-SETUP.md)

| Resource | Role |
| --- | --- |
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

## Historical migration material

[Dual publishing](DUAL-PUBLISH.md) ended after the Google cutover. Import and comparison tooling exists for isolated fixtures and historical evidence. Never route a rehearsal to production, use a former comparison hostname for recovery or initialize a live database from a repository snapshot.
