# Portal publishing

See [published collections, storage migration and recovery](google/COLLECTIONS.md) for storage format 3. The private API and approval process remain unchanged.

Use the Portal to save a draft, review its private preview and approve exactly one change. Events, Sunday School lessons and sermons including bulletin images use the [direct API](DIRECT-PUBLISHING.md). Existing private draft ownership and publication permissions remain in Dashboard. Before activation, Dashboard records the approval and any separate notification decision. The website cannot send subscriber mail.

## What Publish does

1. Dashboard records the editor's approval and optional email decision. The draft stays private until the website accepts the change.
2. The private website API checks the reviewed input and current revision. It prepares any new media, then commits content, history, an approval receipt and the active version together in Firestore. A concurrent edit makes this write fail.
3. With the [data profile](DATA-PUBLISHING.md), Dashboard accepts the matching receipt without waiting for a public page or an email. The website renders requested pages against the new version. A shared HTML cache can still serve the previous page for up to 30 seconds.
4. For an approved email, the subscriber worker independently checks the public revision, exact approval, content and media before delivery. Publishing alone does not authorize a send.

If the response is lost, reconcile the original approval ID, parent and target against private history. Keep unresolved drafts locked. Retry only the identical request under the original approval ID. Check the current public revision before any delivery. Never create a second approval to resolve an uncertain result.

The full publisher still stages a complete release and checks its public revision. Code deployments follow the [release runbook](AUTOMATIC-RELEASE.md). Git owns static content. The scheduled expiry removes ended events after seven complete days and retains past sermons and original image links.

## Email covers

A bulletin can use the default church photo or an approved JPEG. Review the image privately in the Portal before publishing. The active website serves the dated path `/images/bulletins/YYYY-MM-DD/cover.jpg` after publication. A later correction can change that path’s contents while older inboxes may cache the previous image. Preserve approved original media and the separate subscriber decision. A cover correction alone must never replay a send.
