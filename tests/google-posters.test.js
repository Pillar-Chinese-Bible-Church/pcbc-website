import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { digest } from "../google/release.mjs";
import { publicPosters } from "../google/posters.mjs";

const end = "2026-12-25T05:30:00Z";
const now = Date.parse(end)-1;
const pixel = () => sharp({create:{width:2,height:2,channels:3,background:"red"}});
const source = (bytes, ext = "jpg", changes = {}) => {
  const hash = digest(bytes);
  const row = { published:true, sample:false, end, slug:"event-2026",
    image:"/images/event-event-2026-"+hash.slice(0,16)+"."+ext, ...changes };
  const file = row.image.slice(8);
  return { content:{ events:{ items:[row] } }, media:{ [file]:bytes }, entries:{ ["media/"+file]:hash } };
};

test("retain original verified JPEG, PNG and WebP bytes under the exact approved row URL", async () => {
  for (const ext of ["jpeg","jpg","png","webp"]) {
    const bytes = await pixel().toFormat(ext).toBuffer();
    const data = source(bytes,ext);
    const result = await publicPosters(data,now,[]);
    assert.equal(result.size,1);
    assert.deepEqual(result.get(data.content.events.items[0].image.slice(1)),bytes);
    assert.equal((await publicPosters(data,now+1,[])).size,0);
  }
});

test("never copy unpublished, sample, expired, unversioned or unrelated media", async () => {
  const bytes = await pixel().jpeg().toBuffer();
  for (const changes of [{published:false},{sample:true},{end:"2022-01-01T00:00:00Z"},
    {image:"/images/legacy.jpg"},{image:"/images/event-event-2026-FFFFFFFFFFFFFFFF.jpg"},
    {image:"/images/event-event-2026-aaa.jpg"}]) {
    assert.equal((await publicPosters(source(bytes,"jpg",changes),now,[])).size,0);
  }
});

test("fail closed on wrong slug, hash, approved digest, format or embedded metadata", async () => {
  const bytes = await pixel().jpeg().toBuffer();
  const wrong = source(bytes);
  wrong.entries = {};
  await assert.rejects(publicPosters(wrong,now,[]),/digest mismatch/);
  await assert.rejects(publicPosters(source(bytes,"jpg",{slug:"different"}),now,[]),/slug mismatch/);
  await assert.rejects(publicPosters(source(bytes,"jpg",{image:"/images/event-event-2026-0000000000000000.jpg"}),now,[]),/digest mismatch/);
  await assert.rejects(publicPosters(source(bytes,"webp"),now,[]),/format mismatch/);
  await assert.rejects(publicPosters(source(await pixel().withMetadata().jpeg().toBuffer()),now,[]),/metadata/);
});
