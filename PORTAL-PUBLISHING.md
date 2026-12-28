# Portal publishing

Use the Portal to save a draft, review its private preview and approve exactly one change. Events, Sunday School lessons and sermons including bulletin images use the [direct API](DIRECT-PUBLISHING.md). Existing private draft ownership and publication permissions remain in Dashboard. Before activation, Dashboard records the approval and any separate notification decision. The website cannot send subscriber mail.

The publisher reads the current release, accepts one key and full public row or removal, verifies attached image digests, runs the website validations, and binds the preview to the resulting manifest, base release and code build. A stale preview requires re-review. No draft or preview is routed through public Hosting. The publisher stages files privately, reads each back and advances the active pointer with the approval receipt in one Firestore commit.

For an unknown result, check the exact approval ID, parent, public marker and current history. Retry using the same request and approval ID. Never retry by approving or sending again. The read-only subscriber history includes the exact parent and expiration timestamp for server-generated expiry. One scheduled path removes ended events after seven complete days. It retains past sermons and previously issued image links.

Code deployments follow [the release runbook](AUTOMATIC-RELEASE.md). Git content fixtures and historical Pages promotion scripts are outside the active publication path. The original branch workflow remains recoverable in version history at the handoff commit.
