import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshRunMetricsDue } from "./publishCore.js";

// Supabase stand-in: selects return rows[table]; updates are recorded.
function fakeSvc(rows) {
  const updates = [];
  return {
    updates,
    from(table) {
      let patch = null;
      const q = {
        select: () => q, eq: () => q, in: () => q, not: () => q, order: () => q, limit: () => q,
        update: (p) => { patch = p; return q; },
        then: (res) => {
          if (patch) updates.push({ table, patch });
          return Promise.resolve({ data: patch ? null : rows[table] ?? [], error: null }).then(res);
        },
      };
      return q;
    },
  };
}

const run = { id: "r1", channel_id: "c1", rule_id: null, scheduled_post_id: "p1", ig_media_id: "m1", published_at: new Date(Date.now() - 2 * 86400e3).toISOString(), metrics_pulled_at: null };

test("Threads run: insights land in the shared columns (replies → comments, reposts+quotes+shares → shares)", async () => {
  const urls = [];
  globalThis.fetch = async (u) => {
    urls.push(String(u));
    return { json: async () => ({ data: [
      { name: "views", values: [{ value: 120 }] }, { name: "likes", values: [{ value: 9 }] },
      { name: "replies", values: [{ value: 3 }] }, { name: "reposts", values: [{ value: 2 }] },
      { name: "quotes", values: [{ value: 1 }] }, { name: "shares", values: [{ value: 4 }] },
    ] }) };
  };
  const svc = fakeSvc({ post_run: [run], scheduled_post: [{ id: "p1", post_type: "threads" }], channel: [{ id: "c1", platform: "threads", access_token: "t" }] });
  const r = await refreshRunMetricsDue(svc);
  assert.equal(r.pulled, 1);
  assert.match(urls[0], /graph\.threads\.net\/v1\.0\/m1\/insights/);
  const u = svc.updates.find((x) => x.table === "post_run").patch;
  assert.deepEqual([u.m_views, u.m_likes, u.m_comments, u.m_shares, u.metrics_final], [120, 9, 3, 7, false]);
});

test("TikTok run is still frozen without any API call", async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return { json: async () => ({}) }; };
  const svc = fakeSvc({ post_run: [run], scheduled_post: [{ id: "p1", post_type: "tiktok_video" }], channel: [{ id: "c1", platform: "tiktok", access_token: "t" }] });
  await refreshRunMetricsDue(svc);
  assert.equal(called, false);
  assert.equal(svc.updates[0].patch.metrics_final, true);
});
