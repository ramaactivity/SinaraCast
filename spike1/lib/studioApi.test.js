import { test } from "node:test";
import assert from "node:assert/strict";
import { checkStudioPost } from "./studioApi.js";

const img = (n = 1) => Array.from({ length: n }, () => ({ url: "https://cdn.example/a.jpg", format: "jpg" }));
const now = new Date("2026-11-04T10:00:00Z");

test("feed carousel draft ok", () => {
  assert.equal(checkStudioPost({ post_type: "feed", status: "draft", media: img(5) }, now), null);
});
test("feed rejects png, >10 slides, video", () => {
  assert.match(checkStudioPost({ post_type: "feed", status: "draft", media: [{ url: "https://x/a.png", format: "png" }] }, now), /JPG/);
  assert.match(checkStudioPost({ post_type: "feed", status: "draft", media: img(11) }, now), /10/);
  assert.match(checkStudioPost({ post_type: "feed", status: "draft", media: [{ url: "https://x/a.mp4", format: "mp4" }] }, now), /reels/);
});
test("scheduled needs a future time", () => {
  assert.match(checkStudioPost({ post_type: "feed", status: "scheduled", media: img(2) }, now), /wajib/);
  assert.match(checkStudioPost({ post_type: "feed", status: "scheduled", media: img(2), scheduled_at: "2026-11-04T10:00:30Z" }, now), /2 menit/);
  assert.equal(checkStudioPost({ post_type: "feed", status: "scheduled", media: img(2), scheduled_at: "2026-11-04T12:00:00Z" }, now), null);
});
test("story and reels shapes", () => {
  assert.match(checkStudioPost({ post_type: "story", status: "draft", media: img(2) }, now), /Story/);
  assert.equal(checkStudioPost({ post_type: "reels", status: "draft", media: [{ url: "https://x/v.mp4", format: "mp4" }] }, now), null);
  assert.match(checkStudioPost({ post_type: "reels", status: "draft", media: img(1) }, now), /video/);
});
test("rejects non-https media and unknown type", () => {
  assert.match(checkStudioPost({ post_type: "feed", status: "draft", media: [{ url: "http://x/a.jpg", format: "jpg" }] }, now), /URL/);
  assert.match(checkStudioPost({ post_type: "tiktok", status: "draft", media: img(1) }, now), /Jenis/);
});
test("caption max 30 hashtags", () => {
  const tags = (n) => Array.from({ length: n }, (_, i) => `#tag${i}`).join(" ");
  assert.equal(checkStudioPost({ post_type: "feed", status: "draft", media: img(1), caption: tags(30) }, now), null);
  assert.match(checkStudioPost({ post_type: "feed", status: "draft", media: img(1), caption: tags(31) }, now), /Hashtag 31/);
});
test("threads: text only, media, limits", () => {
  const th = (x) => checkStudioPost({ post_type: "threads", status: "scheduled", scheduled_at: "2026-11-04T12:00:00Z", ...x }, now);
  assert.equal(th({ caption: "Halo" }), null);
  assert.equal(th({ media: [{ url: "https://x/a.png", format: "png" }] }), null);
  assert.equal(th({ media: [{ url: "https://x/v.mp4", format: "mp4" }, ...img(3)] }), null);
  assert.match(th({ caption: "  " }), /teks atau media/);
  assert.match(th({ caption: "x".repeat(501) }), /500/);
  assert.match(th({ media: img(21) }), /20/);
  assert.match(th({ media: [{ url: "https://x/a.webp", format: "webp" }] }), /WEBP/);
  assert.match(checkStudioPost({ post_type: "threads", status: "draft", caption: "Halo" }, now), /terjadwal/);
  assert.match(checkStudioPost({ post_type: "threads", status: "scheduled", caption: "Halo" }, now), /wajib/);
});
test("instagram still needs media", () => {
  assert.match(checkStudioPost({ post_type: "feed", status: "draft", caption: "x" }, now), /Tidak ada media/);
});
