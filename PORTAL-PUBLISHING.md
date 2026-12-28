# Portal publishing

Use the Portal to save a draft, review its private preview and approve exactly one change. Events, Sunday School lessons and sermons including bulletin images use the [direct API](DIRECT-PUBLISHING.md). Existing private draft ownership and publication permissions remain in Dashboard. Before activation, Dashboard records the approval and any separate notification decision. The website cannot send subscriber mail.

The publisher reads the current release, accepts one key and full public row or removal, verifies attached image digests, runs the website validations, and binds the preview to the resulting manifest, base release and code build. A stale preview requires re-review. No draft or preview is routed through public Hosting. The publisher stages files privately, reads each back and advances the active pointer with the approval receipt in one Firestore commit.

For an unknown result, check the exact approval ID, parent, public marker and current history. Retry using the same request and approval ID only if still needed. If the base changed or a result is ambiguous, keep the draft locked and ask a maintainer to reconcile the original approval. Never retry by approving or sending again. The read-only subscriber history includes the exact parent and expiration timestamp for server-generated expiry. One scheduled path removes ended events after seven complete days. It retains past sermons and previously issued image links.

Code deployments follow [the release runbook](AUTOMATIC-RELEASE.md). Repository editorial fixtures and the retired dual-publishing workflow have no authority over production. The optional preview cache can save a second render for up to an hour. A cache miss triggers another render and the result must still match the reviewed digest. The private Portal review record is separate. Keep its hold during unresolved retries.

## Email covers

A bulletin can use the default church photo or an approved JPEG. Review the image privately in the Portal before publishing. The active website serves the dated path `/images/bulletins/YYYY-MM-DD/cover.jpg` after publication. A later correction can change that path’s contents while older inboxes may cache the previous image. Preserve approved original media and the separate subscriber decision. A cover correction alone must never replay a send.
