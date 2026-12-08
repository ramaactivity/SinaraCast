import { test } from "node:test";
import assert from "node:assert/strict";
import { isTransientIg, landedMediaId } from "./publishCore.js";

test("IG media-fetch failure is retried, real errors are not", () => {
  assert.equal(isTransientIg({ message: "Only photo or video can be accepted as media type." }), true);
  assert.equal(isTransientIg({ message: "An unknown error occurred" }), true);
  assert.equal(isTransientIg({ message: "Timeout" }), true); // carousel slide fetch, Outentika 20 Nov
  assert.equal(isTransientIg({ message: "The aspect ratio is not supported." }), false);
});

test("landedMediaId picks this run's post, not older or later ones", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ data: [ // newest first, like IG
    { id: "next-run", timestamp: "2026-12-08T08:05:00+0000" },
    { id: "this-run", timestamp: "2026-12-08T08:02:06+0000" }, // Outentika feed, tick died mid-publish
    { id: "old", timestamp: "2026-11-30T12:01:49+0000" },
  ] }) });
  try {
    assert.equal(await landedMediaId("u", "t", "2026-12-08T08:01:16Z", false), "this-run");
    assert.equal(await landedMediaId("u", "t", "2026-12-09T00:00:00Z", false), null);
  } finally { globalThis.fetch = real; }
});
