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

// Minimal chainable stand-in for the Supabase client: records writes, answers reads.
function fakeSvc(rows) {
  const writes = [];
  const from = (table) => {
    const q = { table, op: "select", payload: null };
    const answer = () => {
      if (q.op !== "select") { writes.push({ table, op: q.op, payload: q.payload }); return { data: { id: "x" } }; }
      return { data: rows[table] ?? null };
    };
    const b = {
      select: () => b, eq: () => b, in: () => b, order: () => b, limit: () => b, is: () => b, neq: () => b,
      update: (p) => { q.op = "update"; q.payload = p; return b; },
      insert: (p) => { q.op = "insert"; q.payload = p; return b; },
      single: async () => answer(), maybeSingle: async () => answer(),
      then: (ok, bad) => Promise.resolve(answer()).then(ok, bad),
    };
    return b;
  };
  return { from, writes };
}

test("manual Story: file goes to Telegram, post marked done, never published to IG", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "tg";
  const { remindStoryOneoff, manualStoryText } = await import("./publishCore.js?manual");
  assert.match(manualStoryText("@mahakan", "polling: kopi?"), /Stiker yang mau ditambah: polling: kopi\?/);
  assert.doesNotMatch(manualStoryText("@mahakan", ""), /Stiker/);

  const real = globalThis.fetch;
  const calls = [];
  let sentForm = null;
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (String(url).endsWith("/sendDocument")) sentForm = init.body;
    if (String(url).includes("api.telegram.org")) return { json: async () => ({ ok: true }) };
    return { ok: true, headers: new Headers({ "content-length": "3" }), arrayBuffer: async () => new ArrayBuffer(3) };
  };
  const channel = { id: "c", owner_id: "o", handle: "@mahakan" };
  const post = { id: "p", caption: "polling: kopi?" };
  try {
    const svc = fakeSvc({
      scheduled_post: { id: "p" },
      app_settings: { telegram_chat_id: 1, telegram_connected: true },
      scheduled_post_media: [{ asset_id: "a" }],
      media_asset: { storage_path: "x/story.jpg", format: "jpg" },
    });
    const res = await remindStoryOneoff(svc, { channel, post });
    assert.deepEqual(res, { ok: true, sentFile: true });
    assert.ok(calls.some((u) => u.endsWith("/sendDocument")));
    assert.equal(JSON.parse(sentForm.get("reply_markup")).inline_keyboard[0][0].callback_data, "posted:p");
    assert.ok(!calls.some((u) => u.includes("graph.instagram.com")));
    assert.ok(svc.writes.some((w) => w.table === "scheduled_post" && w.payload.status === "published"));

    // Telegram not linked → post fails loudly instead of silently "done".
    const svc2 = fakeSvc({ scheduled_post: { id: "p" }, app_settings: { telegram_connected: false } });
    const res2 = await remindStoryOneoff(svc2, { channel, post });
    assert.equal(res2.ok, false);
    assert.ok(svc2.writes.some((w) => w.table === "scheduled_post" && w.payload.status === "failed"));
    assert.ok(!svc2.writes.some((w) => w.payload?.status === "published"));
  } finally { globalThis.fetch = real; }
});

test("Sudah diposting: only the owner's linked chat can confirm, once", async () => {
  const { markManualPosted } = await import("./publishCore.js?manual");
  const post = { id: "p", status: "published", manual_post: true, manual_posted_at: null, channel: { owner_id: "o" } };
  const svc = fakeSvc({ scheduled_post: post, app_settings: { telegram_chat_id: "111" } });
  assert.deepEqual(await markManualPosted(svc, { postId: "p", chatId: 999 }), { ok: false, reason: "not_owner" });
  assert.equal(svc.writes.length, 0);
  assert.deepEqual(await markManualPosted(svc, { postId: "p", chatId: 111 }), { ok: true });
  assert.ok(svc.writes.some((w) => w.table === "scheduled_post" && w.payload.manual_posted_at));
  const again = fakeSvc({ scheduled_post: { ...post, manual_posted_at: "2026-12-11T00:00:00Z" }, app_settings: { telegram_chat_id: "111" } });
  assert.deepEqual(await markManualPosted(again, { postId: "p", chatId: 111 }), { ok: true, already: true });
  // An auto-published Story can't be "confirmed" through this button.
  const auto = fakeSvc({ scheduled_post: { ...post, manual_post: false }, app_settings: { telegram_chat_id: "111" } });
  assert.equal((await markManualPosted(auto, { postId: "p", chatId: 111 })).ok, false);
});
