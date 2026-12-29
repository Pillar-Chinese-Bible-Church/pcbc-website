import test from "node:test";
import assert from "node:assert/strict";
import { render } from "../google/direct-render.mjs";
import { approvalId, event, call, copy, renderedFixture, cachedDocs } from "./fixtures/direct.js";

test("a failed preview cache write falls back to a fresh event render until the event ends", async () => {
  const base = await renderedFixture();
  const proposal = event(base.data, base.active.releaseId);
  const delayed = copy(base);
  let attempted = false;
  delayed.flags.onCommit = writes => {
    if (writes.some(w => w.update?.name.includes("websitePreviewBuilds/"))) {
      attempted = true;
      throw Error("no cache write");
    }
  };
  const proof = await call(delayed.app("portal"), "preview", proposal);
  assert(attempted);
  assert.equal(cachedDocs(delayed).length, 0);
  delayed.flags.wall += 300000;
  delayed.flags.onCommit = null;
  const request = { ...proposal, approvalId, previewDigest: proof.previewDigest };
  let renders = 0;
  const publisher = delayed.app("portal", { renderer(...args) {
    renders++;
    return render(...args);
  } });
  const published = await call(publisher, "publish", request);
  assert.equal(renders, 1);
  assert.equal(published.sourceSha, proof.sourceSha);
  const calendar = delayed.objects.get("releases/" + published.releaseId + "/files/events/test-event/calendar.ics");
  assert.match(calendar.toString(), /DTSTAMP:20261228T100000Z/);

  const past = copy(base, Date.parse(proposal.row.end));
  const expired = past.app("portal", { renderer: () => assert.fail("expired event reached render") });
  await call(expired, "publish", request, 400);
  assert.equal(past.commits.length, 0);
});
