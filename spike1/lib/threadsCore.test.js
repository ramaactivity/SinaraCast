import { test } from "node:test";
import assert from "node:assert/strict";
import { publishThreadsScheduled } from "./threadsCore.js";

// Minimal Supabase stand-in: every chain resolves to `rows[table]`, writes are recorded.
function fakeSvc(rows) {
  const writes = [];
  const svc = {
    writes,
    from(table) {
      let op = "select", payload = null;
      const q = {
        select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
        update: (p) => { op = "update"; payload = p; return q; },
        insert: (p) => { op = "insert"; payload = p; return q; },
        maybeSingle: () => q, single: () => q,
        then: (res) => {
          if (op !== "select") writes.push({ table, op, payload });
          const data = table === "post_run" && op === "insert" ? { id: "run1" }
            : table === "scheduled_post" && op === "update" ? { id: "p1" } : rows[table] ?? null;
          return Promise.resolve({ data, error: null }).then(res);
        },
      };
      return q;
    },
  };
  return svc;
}

// Threads API stand-in: first image container fails to fetch the media once (subcode 2207052).
function fakeThreads() {
  const calls = [];
  let failedOnce = false;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), method = init?.method || "GET";
    calls.push({ method, path: u.pathname, q: Object.fromEntries(u.searchParams) });
    const body = (j, status = 200) => ({ status, json: async () => j });
    if (method === "POST" && u.pathname.endsWith("/threads")) {
      if (u.searchParams.get("media_type") === "IMAGE" && !failedOnce) { failedOnce = true; return body({ error: { error_subcode: 2207052, message: "x" } }, 400); }
      return body({ id: `c${calls.length}` });
    }
    if (method === "POST" && u.pathname.endsWith("/threads_publish")) return body({ id: "m1" });
    if (u.searchParams.get("fields") === "status,error_message") return body({ status: "FINISHED" });
    if (u.searchParams.get("fields") === "permalink") return body({ permalink: "https://www.threads.net/@a/post/x" });
    return body({}, 404);
  };
  return calls;
}

const channel = { id: "ch", owner_id: "o", handle: "@a", threads_user_id: "u1", access_token: "t" };

test("text-only post publishes with media_type TEXT", async () => {
  const calls = fakeThreads();
  const svc = fakeSvc({ scheduled_post_media: [] });
  const r = await publishThreadsScheduled(svc, { channel, post: { id: "p1", caption: "Halo" } });
  assert.equal(r.ok, true);
  assert.equal(calls[0].q.media_type, "TEXT");
  assert.ok(calls.some((c) => c.path.endsWith("/threads_publish")));
  assert.ok(svc.writes.some((w) => w.table === "post_run" && w.payload.status === "published" && w.payload.permalink));
});

test("carousel retries a failed media fetch, then publishes", async () => {
  const calls = fakeThreads();
  const svc = fakeSvc({
    scheduled_post_media: [{ asset_id: "a1", position: 0 }, { asset_id: "a2", position: 1 }],
    media_asset: [{ id: "a1", storage_path: "https://r2/x.jpg", format: "jpg" }, { id: "a2", storage_path: "https://r2/y.mp4", format: "mp4" }],
  });
  const r = await publishThreadsScheduled(svc, { channel, post: { id: "p1", caption: "Hi" } });
  assert.equal(r.ok, true);
  const creates = calls.filter((c) => c.method === "POST" && c.path.endsWith("/threads"));
  assert.deepEqual(creates.map((c) => c.q.media_type), ["IMAGE", "IMAGE", "VIDEO", "CAROUSEL"]);
  assert.equal(creates.at(-1).q.children.split(",").length, 2);
});

test("empty post fails instead of publishing", async () => {
  const calls = fakeThreads();
  const svc = fakeSvc({ scheduled_post_media: [] });
  const r = await publishThreadsScheduled(svc, { channel, post: { id: "p1", caption: " " } });
  assert.equal(r.ok, false);
  assert.ok(!calls.some((c) => c.path.endsWith("/threads_publish")));
});
