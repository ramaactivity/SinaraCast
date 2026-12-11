import { createClient } from "@supabase/supabase-js";
import { humanReason } from "./humanReason.js";

const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
// Vercel sets SUPABASE_SERVICE_ROLE_KEY; local .env.local writes it as
// SERVICE_ROLE_SECRET (see supabase/fetchkeys.mjs). Accept either so the engine
// runs the same locally and in production.
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_SECRET;
const V = process.env.META_GRAPH_VERSION || "v25.0";
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Send a Telegram message to the owner's linked chat, if connected + token set.
async function sendTelegram(svc, ownerId, text) {
  if (!TG_TOKEN) return;
  const { data: s } = await svc.from("app_settings").select("telegram_chat_id, telegram_connected").eq("owner_id", ownerId).maybeSingle();
  if (!s?.telegram_connected || !s?.telegram_chat_id) return;
  await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: s.telegram_chat_id, text, disable_web_page_preview: true }),
  });
}

export function svcClient() {
  return createClient(URL_, SERVICE, { auth: { persistSession: false } });
}

async function igCall(method, path, params) {
  const url = new URL(`https://graph.instagram.com/${V}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { method });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// Instagram intermittently answers a perfectly good request with a generic,
// non-permanent error ("An unknown error occurred", "Media ID is not available",
// "The requested resource does not exist"). Observed in the wild on healthy
// tokens + reachable media, on two accounts minutes apart — i.e. their side.
// A real problem (bad media, missing permission) repeats and still surfaces.
// "Only photo or video can be accepted" = Instagram's fetcher failed to download
// our media URL (seen 24 Oct on an image that published fine before and after).
// "Timeout" = Instagram's fetcher timed out downloading one of our images (Outentika carousel 20 Nov 17.30
// failed on a single slide; the same 5 slides published fine on the retry 19.21).
const TRANSIENT_IG = /unknown error|Media ID is not available|requested resource does not exist|temporarily|please try again|rate limit|internal error|Only photo or video can be accepted|timeout|timed out/i;
export const isTransientIg = (err) => TRANSIENT_IG.test(err?.message || "");

// Create a media container, retrying transient Instagram errors. Safe to repeat:
// a container that is never published just expires (24h), it posts nothing.
async function createContainer(igUserId, params, tries = 3) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    const r = await igCall("POST", `/${igUserId}/media`, params);
    if (r.json.id) return { id: r.json.id, retried: i > 0 };
    last = r.json.error;
    if (!isTransientIg(last)) break;
    await sleep(2000 * (i + 1));
  }
  return { error: last?.message || "Gagal menyiapkan media di Instagram" };
}

// A Story that landed in the last 2 minutes. Used as a double-post guard: if a
// media_publish call errors we cannot tell whether it took effect, so we ask
// Instagram what is actually live before considering a retry.
async function recentStoryId(igUserId, token) {
  try {
    const r = await igCall("GET", `/${igUserId}/stories`, { fields: "id,timestamp", limit: 5, access_token: token });
    const cutoff = Date.now() - 2 * 60 * 1000;
    for (const s of r.json.data || []) {
      if (new Date(s.timestamp).getTime() >= cutoff) return s.id;
    }
  } catch (_) { /* guard is best-effort — never block publishing on it */ }
  return null;
}

// A tick killed mid-media_publish leaves the post live but its media id unrecorded;
// the container then reports PUBLISHED forever. Find the post it became: the oldest
// one published since the run started (lists come newest-first).
export async function landedMediaId(igUserId, token, sinceIso, isStory) {
  const r = await igCall("GET", `/${igUserId}/${isStory ? "stories" : "media"}`, { fields: "id,timestamp", limit: 10, access_token: token });
  const since = new Date(sinceIso).getTime() - 60 * 1000;
  return (r.json.data || []).filter((m) => new Date(m.timestamp).getTime() >= since).pop()?.id || null;
}
const LANDED_MISSING = "Instagram bilang sudah terbit, tapi postingannya tidak ketemu di akun. Cek akun IG dulu sebelum menjadwalkan ulang.";

// Publish a finished container, retrying once on a transient error. For Stories
// we check what is live before retrying so a publish that silently succeeded is
// never posted twice.
async function publishContainer(igUserId, token, creationId, { isStory = false } = {}) {
  let r = await igCall("POST", `/${igUserId}/media_publish`, { creation_id: creationId, access_token: token });
  if (r.json.id) return { id: r.json.id };
  const firstErr = r.json.error;
  if (!isTransientIg(firstErr)) return { error: firstErr?.message || "Gagal menerbitkan ke Instagram." };

  await sleep(3000);
  if (isStory) {
    const landed = await recentStoryId(igUserId, token);
    if (landed) return { id: landed, deduped: true }; // it actually went through
  }
  r = await igCall("POST", `/${igUserId}/media_publish`, { creation_id: creationId, access_token: token });
  if (r.json.id) return { id: r.json.id, retried: true };
  return { error: r.json.error?.message || firstErr?.message || "Gagal menerbitkan ke Instagram." };
}

// Absolute URLs (large videos hosted on Cloudflare R2) pass through untouched;
// everything else is a Supabase Storage path.
export const publicImageUrl = (storagePath) =>
  /^https?:\/\//i.test(storagePath || "") ? storagePath : `${URL_}/storage/v1/object/public/pool-images/${storagePath}`;

// Best-effort post-publish cleanup for transit video files, wherever they live.
async function removeStoredMedia(svc, storagePath) {
  if (!storagePath) return;
  try {
    if (/^https?:\/\//i.test(storagePath)) {
      const { isR2Url, r2Delete } = await import("./r2");
      if (isR2Url(storagePath)) await r2Delete(storagePath);
      return;
    }
    await svc.storage.from("pool-images").remove([storagePath]);
  } catch (_) { /* cleanup must never break publishing */ }
}

// Free a one-off's transit video — but ONLY when no other pending post still
// needs the same file. A multi-date Story series shares one media_asset across
// every date, so freeing it on the first publish would leave every later date
// pointing at a deleted object. Falls back to a plain delete when the asset is
// unknown, which is the old behaviour.
async function releaseSharedMedia(svc, { assetId, storagePath, exceptPostId }) {
  if (!storagePath) return;
  if (assetId) {
    const { data: links = [] } = await svc.from("scheduled_post_media").select("post_id").eq("asset_id", assetId);
    const others = (links || []).map((l) => l.post_id).filter((id) => id !== exceptPostId);
    if (others.length) {
      const { data: pending = [] } = await svc.from("scheduled_post")
        .select("id").in("id", others).in("status", ["scheduled", "publishing"]);
      if ((pending || []).length) return; // a later date in the series still needs it
    }
  }
  await removeStoredMedia(svc, storagePath);
}

// Write an in-app notification row (best-effort; never throws into the publish path).
// Also fans out to Telegram if the owner has it connected.
export async function notify(svc, { ownerId, channelId, type, title, body, runId }) {
  if (!ownerId) return;
  body = humanReason(body); // raw platform errors → plain Indonesian (raw stays in post_attempt)
  try {
    await svc.from("notification").insert({
      owner_id: ownerId, channel_id: channelId || null, type, title, body, run_id: runId || null,
    });
    // Telegram is for what needs the owner (failures, warnings, reminders). Per-post
    // "terbit" successes stay in the in-app bell: pushing each one to Telegram buried
    // the 21 Nov "sambungkan ulang" alert for Tetra under dozens of success pings.
    if (type !== "success") await sendTelegram(svc, ownerId, `${title}\n${body}`).catch(() => {});
  } catch (_) { /* alerts must never break publishing */ }
}

// Content Planner auto-fill (FR-46 / tsd §14.1): when a published post is linked
// to a content_plan, flip the plan to 'posted' and fill its link + run. Best-effort:
// never throws into the publish path. One-offs match by scheduled_post_id; recurring
// rules match the linked plan whose planned_date is the publish day (WIB).
export async function fillLinkedPlan(svc, { scheduledPostId = null, ruleId = null, runId = null, permalink = null, wibDate = null }) {
  try {
    const patch = { status: "posted", posted_at: new Date().toISOString(), post_link: permalink || null, post_run_id: runId || null, auto_managed: true };
    if (scheduledPostId) {
      await svc.from("content_plan").update(patch).eq("scheduled_post_id", scheduledPostId).neq("status", "posted");
    } else if (ruleId && wibDate) {
      await svc.from("content_plan").update(patch).eq("recurring_rule_id", ruleId).eq("planned_date", wibDate).neq("status", "posted");
    }
  } catch (_) { /* auto-fill must never break publishing */ }
}

// Content Planner metrics auto-pull (FR-47 / tsd §14.2) — Instagram only, free-tier-cheap.
// On by default; kill with PLAN_METRICS_AUTOPULL=0. Requires the insights permission
// (instagram_business_manage_insights) granted on the account → reconnect once. In Dev
// Mode that's free (no App Review) for the app's own tester accounts; Live/other users
// need App Review (the proper-SaaS upgrade). Until granted, the call 403s and we back off
// (bump metrics_updated_at) so it costs ≤ a few calls/day. Bounded: posts ≤30d old,
// refreshed at most once/day, small per-tick cap. Manual entry stays the fallback.
const PLAN_METRICS_ENABLED = process.env.PLAN_METRICS_AUTOPULL !== "0";
// Valid IG media-insight metrics (story excluded — limited + ephemeral ~24h).
const PLAN_METRIC_NAMES = "reach,likes,comments,saved,shares,views";
export async function refreshPlanMetricsDue(svc, { limit = 4, staleHours = 24, windowDays = 30 } = {}) {
  if (!PLAN_METRICS_ENABLED) return { enabled: false, note: "off (PLAN_METRICS_AUTOPULL=0)" };
  const staleIso = new Date(Date.now() - staleHours * 3600 * 1000).toISOString();
  const windowIso = new Date(Date.now() - windowDays * 86400 * 1000).toISOString();
  const { data: plans = [] } = await svc.from("content_plan")
    .select("id, channel_id, post_run_id, metrics_updated_at")
    .eq("auto_managed", true).eq("status", "posted").eq("platform", "instagram")
    .in("format", ["feed", "reels", "carousel", "video", "single_image"])
    .neq("metrics_source", "manual").not("post_run_id", "is", null)
    .gte("posted_at", windowIso)  // stop polling old posts — metrics are basically final
    .or(`metrics_updated_at.is.null,metrics_updated_at.lte.${staleIso}`).limit(limit);
  const out = [];
  for (const p of plans || []) {
    try {
      const { data: run } = await svc.from("post_run").select("ig_media_id").eq("id", p.post_run_id).maybeSingle();
      const { data: ch } = await svc.from("channel").select("access_token").eq("id", p.channel_id).maybeSingle();
      if (!run?.ig_media_id || !ch?.access_token) { out.push({ plan: p.id, ok: false, error: "no media/token" }); continue; }
      let r = await igCall("GET", `/${run.ig_media_id}/insights`, { metric: PLAN_METRIC_NAMES, access_token: ch.access_token });
      // Some media types reject a specific metric (e.g. a feed photo + 'views'); retry
      // with the core five so we still capture them instead of losing the whole call.
      if (!r.json.data && /does not support/i.test(r.json.error?.message || "")) {
        r = await igCall("GET", `/${run.ig_media_id}/insights`, { metric: "reach,likes,comments,saved,shares", access_token: ch.access_token });
      }
      if (!r.json.data) {
        // back off (bump timestamp) so a known-failing call isn't retried every tick
        await svc.from("content_plan").update({ metrics_updated_at: new Date().toISOString() }).eq("id", p.id);
        out.push({ plan: p.id, ok: false, error: r.json.error?.message || "no data" }); continue;
      }
      const v = {}; r.json.data.forEach((d) => { v[d.name] = d.values?.[0]?.value ?? null; });
      await svc.from("content_plan").update({
        m_reach: v.reach ?? null, m_likes: v.likes ?? null, m_comments: v.comments ?? null,
        m_saves: v.saved ?? null, m_shares: v.shares ?? null, m_views: v.views ?? null,
        metrics_source: "auto_ig", metrics_updated_at: new Date().toISOString(),
      }).eq("id", p.id);
      out.push({ plan: p.id, ok: true });
    } catch (e) { out.push({ plan: p.id, ok: false, error: String(e?.message || e) }); }
  }
  return { enabled: true, refreshed: out };
}

// Per-post metrics auto-pull (Ringkasan "Performa per konten") — Instagram only,
// free-tier-cheap, stored on post_run itself. Two regimes:
//   • Story: IG deletes story insights when the story expires (~24h), so we pull
//     ONCE inside the 20–26h window after publish, then freeze (metrics_final).
//     A story that slipped past the window unpulled is frozen empty — its data
//     is gone upstream, retrying would just burn quota.
//   • Feed/Reels: refreshed at most once a day until ~30 days old, then frozen.
// TikTok runs are frozen immediately (no IG insights). Kill with RUN_METRICS_AUTOPULL=0.
const RUN_METRICS_ENABLED = process.env.RUN_METRICS_AUTOPULL !== "0";
const STORY_METRIC_SETS = ["views,reach,replies,shares", "views,reach,replies", "reach,replies"];
const MEDIA_METRIC_SETS = ["reach,likes,comments,saved,shares,views", "reach,likes,comments,saved,shares"];

async function igInsights(mediaId, token, sets) {
  for (const metric of sets) {
    const r = await igCall("GET", `/${mediaId}/insights`, { metric, access_token: token });
    if (r.json.data) {
      const v = {};
      r.json.data.forEach((d) => { v[d.name] = d.values?.[0]?.value ?? null; });
      return v;
    }
    if (!/does not support|invalid metric/i.test(r.json.error?.message || "")) {
      return { _error: r.json.error?.message || "no data" };
    }
  }
  return { _error: "unsupported metrics" };
}

// Threads post insights (needs threads_manage_insights). Stored in the same post_run
// columns as Instagram: replies → m_comments, and reposts + quotes + shares → m_shares
// ("dibagikan"), so Ringkasan needs no Threads-only columns. Threads has no reach/saves.
const THREADS_API = "https://graph.threads.net/v1.0";
export async function threadsInsights(mediaId, token) {
  const u = new URL(`${THREADS_API}/${mediaId}/insights`);
  u.searchParams.set("metric", "views,likes,replies,reposts,quotes,shares");
  u.searchParams.set("access_token", token);
  const j = await (await fetch(u)).json().catch(() => ({}));
  if (!j.data) return { _error: j.error?.message || "no data" };
  const v = {};
  j.data.forEach((d) => { v[d.name] = d.values?.[0]?.value ?? d.total_value?.value ?? null; });
  const n = (k) => Number(v[k]) || 0;
  return { views: v.views ?? null, likes: v.likes ?? null, comments: v.replies ?? null, shares: n("reposts") + n("quotes") + n("shares") };
}

export async function refreshRunMetricsDue(svc, { limit = 4 } = {}) {
  if (!RUN_METRICS_ENABLED) return { enabled: false };
  const now = Date.now();
  const { data: runs = [] } = await svc.from("post_run")
    .select("id, channel_id, rule_id, scheduled_post_id, ig_media_id, published_at, metrics_pulled_at")
    .eq("status", "published").eq("metrics_final", false).not("ig_media_id", "is", null)
    .order("published_at", { ascending: false }).limit(80);
  if (!runs?.length) return { enabled: true, pulled: 0 };

  // resolve post types (rule runs are Stories; one-offs carry scheduled_post.post_type)
  const spIds = [...new Set(runs.map((r) => r.scheduled_post_id).filter(Boolean))];
  let typeBySp = {};
  if (spIds.length) {
    const { data: sps = [] } = await svc.from("scheduled_post").select("id, post_type").in("id", spIds);
    typeBySp = Object.fromEntries((sps || []).map((s) => [s.id, s.post_type]));
  }
  const chIds = [...new Set(runs.map((r) => r.channel_id))];
  const { data: chans = [] } = await svc.from("channel").select("id, platform, access_token").in("id", chIds);
  const chById = Object.fromEntries((chans || []).map((c) => [c.id, c]));

  const out = [];
  let pulled = 0;
  for (const run of runs) {
    if (pulled >= limit) break;
    const ch = chById[run.channel_id];
    const type = run.rule_id ? "story" : (typeBySp[run.scheduled_post_id] || "story");
    // TikTok (no insights API wired) — freeze so it stops being a candidate
    if (!ch || !["instagram", "threads"].includes(ch.platform) || type === "tiktok_video") {
      await svc.from("post_run").update({ metrics_final: true }).eq("id", run.id);
      continue;
    }
    const ageH = (now - new Date(run.published_at).getTime()) / 3600e3;
    try {
      if (type === "story") {
        if (ageH < 20) continue;             // window not open yet
        if (ageH > 26 && !run.metrics_pulled_at) { // window missed — data gone upstream
          await svc.from("post_run").update({ metrics_final: true, metrics_pulled_at: new Date().toISOString() }).eq("id", run.id);
          out.push({ run: run.id, type, missed: true });
          continue;
        }
        const v = await igInsights(run.ig_media_id, ch.access_token, STORY_METRIC_SETS);
        pulled++;
        await svc.from("post_run").update({
          m_views: v.views ?? null, m_reach: v.reach ?? null, m_replies: v.replies ?? null, m_shares: v.shares ?? null,
          metrics_pulled_at: new Date().toISOString(), metrics_final: true, // one shot — story data is final
        }).eq("id", run.id);
        out.push({ run: run.id, type, ok: !v._error, error: v._error });
      } else {
        if (run.metrics_pulled_at && now - new Date(run.metrics_pulled_at).getTime() < 24 * 3600e3) continue;
        // feed / reels / threads: daily refresh until ~30 days old
        const v = ch.platform === "threads"
          ? await threadsInsights(run.ig_media_id, ch.access_token)
          : await igInsights(run.ig_media_id, ch.access_token, MEDIA_METRIC_SETS);
        pulled++;
        const final = ageH > 30 * 24;
        if (v._error) {
          // back off; freeze if it keeps failing past the window
          await svc.from("post_run").update({ metrics_pulled_at: new Date().toISOString(), ...(final ? { metrics_final: true } : {}) }).eq("id", run.id);
          out.push({ run: run.id, type, ok: false, error: v._error });
        } else {
          await svc.from("post_run").update({
            m_views: v.views ?? null, m_reach: v.reach ?? null, m_likes: v.likes ?? null,
            m_comments: v.comments ?? null, m_shares: v.shares ?? null, m_saves: v.saved ?? null,
            metrics_pulled_at: new Date().toISOString(), metrics_final: final,
          }).eq("id", run.id);
          out.push({ run: run.id, type, ok: true });
        }
      }
    } catch (e) { out.push({ run: run.id, type, ok: false, error: String(e?.message || e) }); }
  }
  return { enabled: true, pulled, results: out };
}

// Publish the Stories for a rule when it's due. A pool can be configured to post
// several Stories in one run (pool.story_count, 1..5) — IG Stories have no carousel,
// so N images publish as N separate Story frames, back-to-back. Idempotent via
// claimKey (unique post_run.claim_key): the first frame claims the given key; a taken
// key means the run already happened → { skipped:true }. Extra frames claim
// `${claimKey}#2`, `${claimKey}#3`, … so each Story is its own post_run.
// `role` = 'weekday' | 'weekend' | 'single'.
export async function publishForRule(svc, { channel, rule, role, trigger, claimKey, scheduledAtISO, forceImageId }) {
  // pick pool + how many Stories to post this run
  const { data: pool } = await svc.from("pool").select("id, story_count").eq("rule_id", rule.id).eq("role", role).single();
  if (!pool) return { ok: false, error: `Pool ${role} belum ada` };
  let { data: imgs = [] } = await svc.from("pool_image").select("id, storage_path, used_in_cycle, format").eq("pool_id", pool.id);
  if (!imgs.length) return { ok: false, error: `Pool ${role} kosong` };
  // Cap at the pool size so no frame repeats within a single run.
  const want = Math.max(1, Math.min(pool.story_count || 1, imgs.length));

  // Pick `want` distinct images via the no-repeat cycle. A "swap today" override seeds
  // the chosen image as the first frame; the rest fill from the unused remainder.
  const picks = [];
  const pickedIds = new Set();
  const forced = forceImageId && imgs.find((i) => i.id === forceImageId);
  if (forced) { picks.push(forced); pickedIds.add(forced.id); }
  while (picks.length < want) {
    let unused = imgs.filter((i) => !i.used_in_cycle && !pickedIds.has(i.id));
    if (!unused.length) {
      // cycle exhausted mid-run → reset flags and keep going (still distinct via pickedIds)
      await svc.from("pool_image").update({ used_in_cycle: false }).eq("pool_id", pool.id);
      imgs = imgs.map((i) => ({ ...i, used_in_cycle: false }));
      unused = imgs.filter((i) => !pickedIds.has(i.id));
      if (!unused.length) break;
    }
    const pick = unused[Math.floor(Math.random() * unused.length)];
    picks.push(pick); pickedIds.add(pick.id);
  }

  const chLabel = channel.handle || channel.slug || "channel";
  const results = [];
  for (let idx = 0; idx < picks.length; idx++) {
    const pick = picks[idx];
    const thisKey = idx === 0 ? claimKey : `${claimKey}#${idx + 1}`;
    // claim (atomic idempotency) — the first frame guards the whole run for the day
    const { data: run, error: claimErr } = await svc.from("post_run").insert({
      channel_id: channel.id, rule_id: rule.id, pool_role: role, image_id: pick.id,
      status: "publishing", trigger, scheduled_at: scheduledAtISO || new Date().toISOString(),
      claim_key: thisKey, attempt_count: 1,
    }).select("id").single();
    if (claimErr) {
      if (claimErr.code === "23505") { if (idx === 0) return { skipped: true }; continue; } // already done
      results.push({ ok: false, error: claimErr.message });
      continue;
    }
    results.push(await publishOneStory(svc, { channel, run, pick }));
  }

  const okRuns = results.filter((r) => r && r.ok);
  // Video frames still transcoding are neither done nor failed — a later tick
  // resumes them, so they must not trigger the failure alert.
  const pendingRuns = results.filter((r) => r && r.processing);
  const failRuns = results.filter((r) => r && !r.ok && !r.processing);
  const first = okRuns[0];
  const multi = picks.length > 1;

  // recurring rule linked to a content_plan for today (WIB) → auto-fill the plan (once).
  if (first) {
    await fillLinkedPlan(svc, { ruleId: rule.id, runId: first.runId, permalink: first.permalink, wibDate: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10) });
  }
  // One summary alert per run. Any failure always alerts; scheduled successes stay
  // silent (no-news-is-good-news), manual/swap successes get a confirmation.
  if (failRuns.length) {
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error",
      title: `Publikasi gagal — ${chLabel}`,
      body: multi
        ? `“${rule.name}”: ${failRuns.length} dari ${picks.length} Story gagal terbit. ${failRuns[0].error || ""}`.trim()
        : `“${rule.name}”: ${failRuns[0].error || "gagal terbit"}`,
      runId: failRuns[0].runId });
  } else if (trigger !== "scheduled" && okRuns.length) {
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "success",
      title: `Berhasil terbit — ${chLabel}`,
      body: multi ? `“${rule.name}” terbit ${okRuns.length} Story ke Instagram.` : `“${rule.name}” terbit ke Instagram.`,
      runId: first?.runId });
  }

  return {
    ok: okRuns.length > 0, posted: okRuns.length, total: picks.length,
    processing: pendingRuns.length || undefined,
    error: (okRuns.length || pendingRuns.length) ? undefined : (failRuns[0]?.error || "Gagal terbit"),
    mediaId: first?.mediaId, permalink: first?.permalink, runId: first?.runId,
  };
}

// Publish a single Story frame for an already-claimed post_run. Marks the image
// used_in_cycle on success. Returns { ok, mediaId, permalink, runId } or
// { ok:false, error, runId }. The caller handles plan auto-fill + notifications.
async function publishOneStory(svc, { channel, run, pick }) {
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    return { ok: false, error: reason, runId: run.id };
  };

  const mediaUrl = publicImageUrl(pick.storage_path);
  const pickIsVideo = pick.format === "mp4" || pick.format === "mov" || /\.(mp4|mov)$/i.test(pick.storage_path || "");

  // 1) container — image_url for photos, video_url for video Stories
  const cParams = pickIsVideo
    ? { media_type: "STORIES", video_url: mediaUrl, access_token: channel.access_token }
    : { media_type: "STORIES", image_url: mediaUrl, access_token: channel.access_token };
  const created = await createContainer(channel.ig_user_id, cParams);
  if (!created.id) return fail(created.error);
  const creationId = created.id;
  await log(pickIsVideo ? "Menyiapkan video Story di Instagram…" : "Menyiapkan media di Instagram…");
  if (created.retried) await log("Instagram sempat menolak sesaat — dicoba lagi dan berhasil.");
  // Video: stash the container id so a later tick can resume polling instead of
  // hard-failing on a slow Instagram transcode (same trick as the one-off path).
  if (pickIsVideo) await svc.from("post_run").update({ ig_media_id: creationId }).eq("id", run.id);

  // 2) poll FINISHED (video transcoding takes longer)
  let statusCode = "", r;
  for (let i = 0; i < (pickIsVideo ? 16 : 18); i++) {
    r = await igCall("GET", `/${creationId}`, { fields: "status_code", access_token: channel.access_token });
    statusCode = r.json.status_code;
    if (statusCode === "FINISHED") break;
    if (statusCode === "ERROR") return fail("Instagram gagal memproses media ini.");
    await sleep(2500);
  }
  if (statusCode !== "FINISHED") {
    // A slow video is not a failure — the next cron tick resumes from the container.
    if (pickIsVideo) { await log("Video masih diproses Instagram — dilanjutkan otomatis menit berikutnya."); return { processing: true, runId: run.id }; }
    return fail("Instagram belum selesai memproses media tepat waktu. Coba lagi.");
  }
  await log("Media siap");

  // 3) publish
  const published = await publishContainer(channel.ig_user_id, channel.access_token, creationId, { isStory: true });
  if (!published.id) return fail(published.error);
  if (published.retried) await log("Instagram sempat menolak sesaat — dicoba lagi dan berhasil.");
  if (published.deduped) await log("Instagram sempat melaporkan error padahal Story sudah terbit — tidak diposting ulang.");
  const mediaId = published.id;

  // 4) permalink
  r = await igCall("GET", `/${mediaId}`, { fields: "permalink", access_token: channel.access_token });
  const permalink = r.json.permalink || null;

  await log("Dipublikasikan ✓");
  await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
  await svc.from("pool_image").update({ used_in_cycle: true }).eq("id", pick.id);
  return { ok: true, mediaId, permalink, runId: run.id };
}

// Resume a recurring-rule video Story whose container was still transcoding when
// its creating tick gave up. Mirrors resumeOneoffContainer but for the pool path:
// no scheduled_post row, and the pool image is marked used on success. Scheduled
// successes stay silent (no-news-is-good-news); only failures alert.
export async function resumeRuleStory(svc, { channel, run }) {
  const containerId = run.ig_media_id;
  const token = channel.access_token, igu = channel.ig_user_id;
  const chLabel = channel.handle || channel.slug || "channel";
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const ruleName = async () => {
    const { data } = await svc.from("recurring_rule").select("name").eq("id", run.rule_id).maybeSingle();
    return data?.name || "Jadwal";
  };
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error",
      title: `Publikasi gagal — ${chLabel}`, body: `“${await ruleName()}”: ${reason}`, runId: run.id });
    return { ok: false, error: reason, runId: run.id };
  };

  let statusCode = "", r;
  for (let i = 0; i < 8; i++) { // ~20s this tick, then wait for the next one
    r = await igCall("GET", `/${containerId}`, { fields: "status_code", access_token: token });
    statusCode = r.json.status_code;
    if (statusCode === "FINISHED" || statusCode === "PUBLISHED") break;
    if (statusCode === "ERROR") return fail("Instagram gagal memproses video ini.");
    await sleep(2500);
  }
  let mediaId;
  if (statusCode === "PUBLISHED") {
    mediaId = await landedMediaId(igu, token, run.created_at, true);
    if (!mediaId) return fail(LANDED_MISSING);
    await log("Story ternyata sudah terbit di menit sebelumnya — tidak diposting ulang.");
  } else {
    if (statusCode !== "FINISHED") { await log("Video masih diproses Instagram — dicek lagi menit berikutnya."); return { processing: true, runId: run.id }; }
    await log("Video siap");
    const published = await publishContainer(igu, token, containerId, { isStory: true });
    if (!published.id) return fail(published.error);
    if (published.deduped) await log("Instagram sempat melaporkan error padahal Story sudah terbit — tidak diposting ulang.");
    mediaId = published.id;
  }
  r = await igCall("GET", `/${mediaId}`, { fields: "permalink", access_token: token });
  const permalink = r.json.permalink || null;

  await log("Dipublikasikan ✓");
  await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
  if (run.image_id) await svc.from("pool_image").update({ used_in_cycle: true }).eq("id", run.image_id);
  await fillLinkedPlan(svc, { ruleId: run.rule_id, runId: run.id, permalink, wibDate: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10) });
  return { ok: true, mediaId, permalink, runId: run.id };
}

// Publish a one-off Story scheduled_post. Claims it (scheduled → publishing) so
// only one worker posts it, writes a post_run for Activity, and notifies.
// Handles photo or video Stories (detects asset format).
export async function publishStoryOneoff(svc, { channel, post }) {
  // atomic claim — first writer flips scheduled→publishing
  const { data: claimed } = await svc.from("scheduled_post")
    .update({ status: "publishing" }).eq("id", post.id).eq("status", "scheduled").select("id").maybeSingle();
  if (!claimed) return { skipped: true };

  // first media asset → public URL (image OR video)
  const { data: media = [] } = await svc.from("scheduled_post_media").select("asset_id, position").eq("post_id", post.id).order("position").limit(1);
  let storagePath = null, fmt = null;
  if (media[0]?.asset_id) {
    const { data: a } = await svc.from("media_asset").select("storage_path, format").eq("id", media[0].asset_id).single();
    storagePath = a?.storage_path; fmt = a?.format;
  }
  const isVideo = fmt === "mp4" || fmt === "mov" || /\.(mp4|mov)$/i.test(storagePath || "");

  const { data: run } = await svc.from("post_run").insert({
    channel_id: channel.id, rule_id: null, scheduled_post_id: post.id, status: "publishing",
    trigger: "scheduled", scheduled_at: post.scheduled_at || new Date().toISOString(),
    claim_key: `oneoff:${post.id}`, attempt_count: 1,
  }).select("id").single();
  if (!run) { await svc.from("scheduled_post").update({ status: "scheduled" }).eq("id", post.id); return { ok: false, error: "Gagal menyiapkan catatan publikasi" }; }
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const chLabel = channel.handle || channel.slug || "channel";
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    await svc.from("scheduled_post").update({ status: "failed" }).eq("id", post.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error", title: `Postingan gagal terbit — ${chLabel}`, body: reason, runId: run.id });
    return { ok: false, error: reason, runId: run.id };
  };
  if (!storagePath) return fail("Media postingan tidak ditemukan");
  const mediaUrl = publicImageUrl(storagePath);

  // STORIES container: image_url for photos, video_url for video Stories.
  const params = isVideo
    ? { media_type: "STORIES", video_url: mediaUrl, access_token: channel.access_token }
    : { media_type: "STORIES", image_url: mediaUrl, access_token: channel.access_token };
  const created = await createContainer(channel.ig_user_id, params);
  if (!created.id) return fail(created.error);
  const creationId = created.id; await log(isVideo ? "Menyiapkan video Story di Instagram…" : "Menyiapkan media di Instagram…");
  if (created.retried) await log("Instagram sempat menolak sesaat — dicoba lagi dan berhasil.");
  let r;
  // Video: persist the container id so a later cron tick can resume polling past
  // this function's 60s budget instead of hard-failing on a slow IG transcode.
  if (isVideo) await svc.from("post_run").update({ ig_media_id: creationId }).eq("id", run.id);
  const firstPolls = isVideo ? 8 : 18; // ~20s for video this tick, then resume next tick
  let statusCode = "";
  for (let i = 0; i < firstPolls; i++) {
    r = await igCall("GET", `/${creationId}`, { fields: "status_code", access_token: channel.access_token });
    statusCode = r.json.status_code;
    if (statusCode === "FINISHED") break;
    if (statusCode === "ERROR") return fail("Instagram gagal memproses media ini.");
    await sleep(2500);
  }
  if (statusCode !== "FINISHED") {
    if (isVideo) { await log("Video masih diproses Instagram — dilanjutkan otomatis menit berikutnya."); return { processing: true, runId: run.id }; }
    return fail("Instagram belum selesai memproses media tepat waktu. Coba lagi.");
  }
  await log("Media siap");
  const published = await publishContainer(channel.ig_user_id, channel.access_token, creationId, { isStory: true });
  if (!published.id) return fail(published.error);
  if (published.retried) await log("Instagram sempat menolak sesaat — dicoba lagi dan berhasil.");
  if (published.deduped) await log("Instagram sempat melaporkan error padahal Story sudah terbit — tidak diposting ulang.");
  const mediaId = published.id;
  r = await igCall("GET", `/${mediaId}`, { fields: "permalink", access_token: channel.access_token });
  const permalink = r.json.permalink || null;
  await log("Dipublikasikan ✓");
  await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
  await svc.from("scheduled_post").update({ status: "published" }).eq("id", post.id);
  await fillLinkedPlan(svc, { scheduledPostId: post.id, runId: run.id, permalink });
  await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "success", title: `Story terbit — ${chLabel}`, body: "Story berhasil terbit ke Instagram.", runId: run.id });
  // Story is the only type that can be scheduled across several dates, so this is
  // the one path where the media may still be needed after a successful publish.
  if (isVideo) await releaseSharedMedia(svc, { assetId: media[0]?.asset_id, storagePath, exceptPostId: post.id });
  return { ok: true, permalink, runId: run.id };
}

// Telegram's bot upload cap is 50 MB; anything bigger goes out as a download link.
const TG_UPLOAD_MAX = 49 * 1024 * 1024;

// The reminder text sent with the file. Pure so it can be checked without Telegram.
export function manualStoryText(akun, note) {
  return [
    `Waktunya posting Story — ${akun}`,
    note ? `Stiker yang mau ditambah: ${note}` : null,
    "Simpan file ini, buka Instagram → Story, pilih file-nya, tambahkan stiker, lalu bagikan. Setelah itu tekan Sudah diposting di bawah.",
  ].filter(Boolean).join("\n\n");
}

// The single button under a manual-Story reminder. After the tap it stays, relabelled,
// so the chat itself shows the post was confirmed.
export const postedKeyboard = (postId, done) =>
  ({ inline_keyboard: [[{ text: done ? "✓ Tercatat sudah diposting" : "Sudah diposting", callback_data: `posted:${postId}` }]] });

// Owner tapped "Sudah diposting" under a reminder. Only the owner's own linked chat
// may confirm (the callback carries a post id, which alone proves nothing).
// Idempotent: a second tap reports already-confirmed.
export async function markManualPosted(svc, { postId, chatId }) {
  const { data: post } = await svc.from("scheduled_post")
    .select("id, status, manual_post, manual_posted_at, channel!inner(owner_id)").eq("id", postId).maybeSingle();
  if (!post?.manual_post || post.status !== "published") return { ok: false, reason: "not_found" };
  const { data: s } = await svc.from("app_settings").select("telegram_chat_id").eq("owner_id", post.channel.owner_id).maybeSingle();
  if (!s?.telegram_chat_id || String(s.telegram_chat_id) !== String(chatId)) return { ok: false, reason: "not_owner" };
  if (post.manual_posted_at) return { ok: true, already: true };
  const now = new Date().toISOString();
  await svc.from("scheduled_post").update({ manual_posted_at: now }).eq("id", postId).is("manual_posted_at", null);
  // A linked Content Planner entry is now really posted (no link/metrics: IG never told us the media id).
  await svc.from("content_plan").update({ status: "posted", posted_at: now }).eq("scheduled_post_id", postId).neq("status", "posted").then(() => {}, () => {});
  return { ok: true };
}

// Story "posting manual": Instagram's API cannot add music, polls, questions or other
// stickers, so instead of publishing, send the file + sticker note to the owner's
// Telegram at the scheduled time and let them post it from the Instagram app. Same
// atomic claim as publishStoryOneoff, so a reminder is never sent twice.
export async function remindStoryOneoff(svc, { channel, post }) {
  const { data: claimed } = await svc.from("scheduled_post")
    .update({ status: "publishing" }).eq("id", post.id).eq("status", "scheduled").select("id").maybeSingle();
  if (!claimed) return { skipped: true };
  const akun = channel.handle || channel.slug || "akun";
  const fail = async (reason) => {
    await svc.from("scheduled_post").update({ status: "failed" }).eq("id", post.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error", title: `Pengingat Story gagal dikirim — ${akun}`, body: reason });
    return { ok: false, error: reason };
  };

  const { data: s } = await svc.from("app_settings").select("telegram_chat_id, telegram_connected").eq("owner_id", channel.owner_id).maybeSingle();
  if (!TG_TOKEN) return fail("Bot Telegram belum disetel di server.");
  if (!s?.telegram_connected || !s?.telegram_chat_id) return fail("Telegram belum disambungkan. Sambungkan di Pengaturan, lalu jadwalkan ulang Story ini.");

  const { data: media = [] } = await svc.from("scheduled_post_media").select("asset_id").eq("post_id", post.id).order("position").limit(1);
  const { data: a } = media[0]?.asset_id ? await svc.from("media_asset").select("storage_path, format").eq("id", media[0].asset_id).single() : { data: null };
  if (!a?.storage_path) return fail("Media postingan tidak ditemukan.");
  const url = publicImageUrl(a.storage_path);
  const isVideo = a.format === "mp4" || a.format === "mov" || /\.(mp4|mov)$/i.test(a.storage_path);
  const text = manualStoryText(akun, (post.caption || "").trim());
  const keyboard = JSON.stringify(postedKeyboard(post.id, false));

  // Send the original file as a document (no Telegram recompression) so the Story
  // keeps full quality. Too big or unreachable → send the link instead.
  let sentFile = false, tg;
  try {
    const file = await fetch(url);
    const len = Number(file.headers.get("content-length") || 0);
    if (file.ok && len && len <= TG_UPLOAD_MAX) {
      const ext = (a.storage_path.split(/[?#]/)[0].match(/\.(\w+)$/) || [, isVideo ? "mp4" : "jpg"])[1];
      const form = new FormData();
      form.append("chat_id", String(s.telegram_chat_id));
      form.append("caption", text.slice(0, 1024));
      form.append("reply_markup", keyboard);
      form.append("document", new Blob([await file.arrayBuffer()]), `story-${akun.replace(/[^\w.-]/g, "")}.${ext}`);
      tg = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendDocument`, { method: "POST", body: form }).then((r) => r.json());
      sentFile = !!tg?.ok;
    }
  } catch (_) { /* fall back to a link below */ }
  if (!sentFile) {
    tg = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: s.telegram_chat_id, text: `${text}\n\nUnduh file-nya: ${url}`, reply_markup: JSON.parse(keyboard) }),
    }).then((r) => r.json()).catch((e) => ({ ok: false, description: String(e?.message || e) }));
    if (!tg?.ok) return fail(`Telegram menolak pesan: ${tg?.description || "tidak diketahui"}.`);
  }

  await svc.from("scheduled_post").update({ status: "published" }).eq("id", post.id);
  // In-app only: the Telegram message itself is the reminder, don't send a second one.
  await svc.from("notification").insert({ owner_id: channel.owner_id, channel_id: channel.id, type: "info",
    title: `Pengingat Story terkirim — ${akun}`, body: "File dan catatan stikernya sudah ada di Telegram. Posting dari aplikasi Instagram, lalu tekan Sudah diposting di pesan itu." }).then(() => {}, () => {});
  // The file now lives in Telegram; free a transit video like a normal publish would.
  // Link-only reminders keep the file, since that link is how it gets downloaded.
  if (isVideo && sentFile) await releaseSharedMedia(svc, { assetId: media[0]?.asset_id, storagePath: a.storage_path, exceptPostId: post.id });
  return { ok: true, sentFile };
}

// Auto-refresh long-lived Instagram tokens before they lapse (~60d lifetime).
// ig_refresh_token works in Development Mode and needs no App Review; it just
// requires a still-valid token ≥24h old. We refresh any connected channel whose
// token expires within 10 days (or has unknown expiry). On failure the token is
// likely already expired → mark needs_reconnect + alert so the user re-links.
const REFRESH_WINDOW_MS = 10 * 86400 * 1000;
export async function refreshTokensDue(svc) {
  const cutoff = new Date(Date.now() + REFRESH_WINDOW_MS).toISOString();
  const { data: chans = [] } = await svc.from("channel")
    .select("id, owner_id, slug, platform, access_token, token_expires_at")
    .in("platform", ["instagram", "threads"]) // TikTok channels refresh via their own path, never here
    .eq("token_status", "connected").is("archived_at", null)
    .or(`token_expires_at.is.null,token_expires_at.lte.${cutoff}`);
  const out = [];
  for (const c of chans || []) {
    if (!c.access_token) continue;
    try {
      // Threads long-lived tokens refresh the same way, on their own host.
      const th = c.platform === "threads";
      const u = new URL(th ? "https://graph.threads.net/refresh_access_token" : "https://graph.instagram.com/refresh_access_token");
      u.searchParams.set("grant_type", th ? "th_refresh_token" : "ig_refresh_token");
      u.searchParams.set("access_token", c.access_token);
      const r = await fetch(u);
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.access_token) {
        const exp = j.expires_in ? new Date(Date.now() + j.expires_in * 1000).toISOString() : null;
        await svc.from("channel").update({ access_token: j.access_token, token_expires_at: exp, last_refresh_at: new Date().toISOString(), token_status: "connected" }).eq("id", c.id);
        out.push({ channel: c.slug, ok: true, expires: exp });
      } else {
        await svc.from("channel").update({ token_status: "needs_reconnect" }).eq("id", c.id);
        await notify(svc, { ownerId: c.owner_id, channelId: c.id, type: "error",
          title: `Akun perlu disambungkan ulang — ${c.slug}`,
          body: `Koneksi ke ${th ? "Threads" : "Instagram"} kedaluwarsa dan tidak bisa diperpanjang otomatis. Buka Manajemen Akun lalu sambungkan ulang.`, runId: null });
        out.push({ channel: c.slug, ok: false, error: j?.error?.message || "refresh gagal" });
      }
    } catch (e) { out.push({ channel: c.slug, ok: false, error: String(e?.message || e) }); }
  }
  return out;
}

// Daily follower snapshot (for the Ringkasan trend). One row per channel per WIB
// day; cheap + self-guarding (skips channels already snapped today). IG follower
// count is refreshed live via /me (same scope as connect, proven to work); other
// platforms snapshot their last-known cached value until a fetch path is added.
export async function snapshotFollowersDue(svc) {
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const { data: chans = [] } = await svc.from("channel")
    .select("id, platform, access_token, token_status, followers")
    .eq("token_status", "connected").is("archived_at", null);
  if (!chans.length) return { snapped: 0 };
  const { data: done = [] } = await svc.from("follower_snapshot").select("channel_id").eq("snap_date", today);
  const doneSet = new Set((done || []).map((d) => d.channel_id));
  const todo = chans.filter((c) => !doneSet.has(c.id));
  let snapped = 0;
  for (const c of todo) {
    let followers = c.followers ?? null;
    if (c.platform === "instagram" && c.access_token) {
      try {
        const u = new URL(`https://graph.instagram.com/${V}/me`);
        u.searchParams.set("fields", "followers_count"); u.searchParams.set("access_token", c.access_token);
        const j = await (await fetch(u)).json().catch(() => ({}));
        if (Number.isFinite(j.followers_count)) { followers = j.followers_count; await svc.from("channel").update({ followers }).eq("id", c.id); }
      } catch (_) { /* keep cached value */ }
    }
    // Threads exposes the follower count only through user insights (threads_manage_insights).
    if (c.platform === "threads" && c.access_token) {
      try {
        const u = new URL(`${THREADS_API}/me/threads_insights`);
        u.searchParams.set("metric", "followers_count"); u.searchParams.set("access_token", c.access_token);
        const j = await (await fetch(u)).json().catch(() => ({}));
        const n = j.data?.find((d) => d.name === "followers_count")?.total_value?.value;
        if (Number.isFinite(n)) { followers = n; await svc.from("channel").update({ followers }).eq("id", c.id); }
      } catch (_) { /* keep cached value */ }
    }
    try { await svc.from("follower_snapshot").insert({ channel_id: c.id, snap_date: today, followers }); snapped++; }
    catch (_) { /* unique clash = already snapped this tick; ignore */ }
  }
  return { snapped };
}

// Publish a one-off Feed post (single image or 2–10 carousel) + optional first
// comment. Same claim/visibility/notify pattern as publishStoryOneoff.
export async function publishFeedOneoff(svc, { channel, post }) {
  const { data: claimed } = await svc.from("scheduled_post")
    .update({ status: "publishing" }).eq("id", post.id).eq("status", "scheduled").select("id").maybeSingle();
  if (!claimed) return { skipped: true };

  const { data: links = [] } = await svc.from("scheduled_post_media").select("asset_id, position").eq("post_id", post.id).order("position");
  const assetIds = (links || []).map((l) => l.asset_id);
  let paths = [], anyVideo = false;
  if (assetIds.length) {
    const { data: assets = [] } = await svc.from("media_asset").select("id, storage_path, format").in("id", assetIds);
    const byId = Object.fromEntries((assets || []).map((a) => [a.id, a]));
    paths = (links || []).map((l) => byId[l.asset_id]?.storage_path).filter(Boolean);
    anyVideo = (assets || []).some((a) => a.format === "mp4" || a.format === "mov" || /\.(mp4|mov)$/i.test(a.storage_path || ""));
  }

  const { data: run } = await svc.from("post_run").insert({
    channel_id: channel.id, rule_id: null, scheduled_post_id: post.id, status: "publishing",
    trigger: "scheduled", scheduled_at: post.scheduled_at || new Date().toISOString(),
    claim_key: `oneoff:${post.id}`, attempt_count: 1,
  }).select("id").single();
  if (!run) { await svc.from("scheduled_post").update({ status: "scheduled" }).eq("id", post.id); return { ok: false, error: "Gagal menyiapkan catatan publikasi" }; }
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const chLabel = channel.handle || channel.slug || "channel";
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    await svc.from("scheduled_post").update({ status: "failed" }).eq("id", post.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error", title: `Feed gagal — ${chLabel}`, body: reason, runId: run.id });
    return { ok: false, error: reason, runId: run.id };
  };
  if (!paths.length) return fail("Media feed tidak ditemukan");
  if (anyVideo) return fail("Feed belum mendukung video — pakai gambar, atau jadwalkan sebagai Reels.");
  const token = channel.access_token, igu = channel.ig_user_id;
  const caption = post.caption || "";

  // Build the container: single image, or a CAROUSEL of child items.
  let containerId;
  // Every container goes through createContainer so a transient Instagram error (fetch timeout, "unknown error")
  // is retried instead of failing the whole post. Carousel children get 2 tries each to stay inside the 60s tick.
  if (paths.length === 1) {
    const c = await createContainer(igu, { image_url: publicImageUrl(paths[0]), caption, access_token: token });
    if (!c.id) return fail(c.error || "Gagal menyiapkan feed di Instagram");
    if (c.retried) await log("Instagram sempat gagal mengambil gambar — berhasil setelah dicoba ulang.");
    containerId = c.id;
  } else {
    // In parallel: one at a time took ~6s per slide, so a 10-slide carousel blew the 60s tick before
    // its parent container existed (died with nothing to resume — 3 Dec 2026).
    const children = await Promise.all(paths.slice(0, 10).map((p) =>
      createContainer(igu, { image_url: publicImageUrl(p), is_carousel_item: true, access_token: token }, 2)));
    const bad = children.find((c) => !c.id);
    if (bad) return fail(bad.error || "Gagal menyiapkan salah satu gambar carousel");
    children.forEach((c, i) => { if (c.retried) log(`Gambar carousel ${i + 1} berhasil setelah dicoba ulang.`); });
    const childIds = children.map((c) => c.id);
    await log(`${childIds.length} gambar carousel disiapkan`);
    const c = await createContainer(igu, { media_type: "CAROUSEL", children: childIds.join(","), caption, access_token: token });
    if (!c.id) return fail(c.error || "Gagal menyiapkan carousel di Instagram");
    containerId = c.id;
  }
  // Persist the container id so the next cron tick can finish the publish (resumeOneoffContainer) when this
  // tick runs out of its 60s budget — a 5-slide carousel already spends ~25s creating its children.
  await svc.from("post_run").update({ ig_media_id: containerId }).eq("id", run.id);

  // Wait for the (parent) container to finish processing.
  let statusCode = "";
  for (let i = 0; i < 6; i++) { // ~15s this tick, then resume next tick
    const r = await igCall("GET", `/${containerId}`, { fields: "status_code", access_token: token });
    statusCode = r.json.status_code;
    if (statusCode === "FINISHED") break;
    if (statusCode === "ERROR") return fail("Media feed diproses ERROR");
    await sleep(2500);
  }
  if (statusCode !== "FINISHED") { await log("Feed masih diproses Instagram — diterbitkan otomatis menit berikutnya."); return { processing: true, runId: run.id }; }
  await log("Feed siap");

  let r = await igCall("POST", `/${igu}/media_publish`, { creation_id: containerId, access_token: token });
  if (!r.json.id) return fail(r.json.error?.message || "Gagal menerbitkan feed ke Instagram");
  const mediaId = r.json.id;
  r = await igCall("GET", `/${mediaId}`, { fields: "permalink", access_token: token });
  const permalink = r.json.permalink || null;
  await log("Dipublikasikan ✓");

  // Optional pinned first comment (best-effort — don't fail the post if it errors).
  if (post.first_comment) {
    const cr = await igCall("POST", `/${mediaId}/comments`, { message: post.first_comment, access_token: token });
    await log(cr.json.id ? "Komentar pertama diposting" : `Komentar pertama gagal: ${cr.json.error?.message || "?"}`, !cr.json.id);
  }

  await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
  await svc.from("scheduled_post").update({ status: "published" }).eq("id", post.id);
  await fillLinkedPlan(svc, { scheduledPostId: post.id, runId: run.id, permalink });
  await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "success", title: `Feed terbit — ${chLabel}`, body: `Feed (${paths.length} gambar) berhasil terbit ke Instagram.`, runId: run.id });
  return { ok: true, permalink, runId: run.id };
}

// Publish a one-off Reels (video) + optional first comment. Same claim/visibility/
// notify pattern. Video transcoding is slower than images, so we poll longer (still
// within the cron's ~60s budget). [verify Reels publish end-to-end in Spike]
export async function publishReelsOneoff(svc, { channel, post }) {
  const { data: claimed } = await svc.from("scheduled_post")
    .update({ status: "publishing" }).eq("id", post.id).eq("status", "scheduled").select("id").maybeSingle();
  if (!claimed) return { skipped: true };

  const { data: links = [] } = await svc.from("scheduled_post_media").select("asset_id, position").eq("post_id", post.id).order("position").limit(1);
  let storagePath = null;
  if (links[0]?.asset_id) {
    const { data: a } = await svc.from("media_asset").select("storage_path").eq("id", links[0].asset_id).single();
    storagePath = a?.storage_path;
  }

  const { data: run } = await svc.from("post_run").insert({
    channel_id: channel.id, rule_id: null, scheduled_post_id: post.id, status: "publishing",
    trigger: "scheduled", scheduled_at: post.scheduled_at || new Date().toISOString(),
    claim_key: `oneoff:${post.id}`, attempt_count: 1,
  }).select("id").single();
  if (!run) { await svc.from("scheduled_post").update({ status: "scheduled" }).eq("id", post.id); return { ok: false, error: "Gagal menyiapkan catatan publikasi" }; }
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const chLabel = channel.handle || channel.slug || "channel";
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    await svc.from("scheduled_post").update({ status: "failed" }).eq("id", post.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error", title: `Reels gagal — ${chLabel}`, body: reason, runId: run.id });
    return { ok: false, error: reason, runId: run.id };
  };
  if (!storagePath) return fail("Video Reels tidak ditemukan");
  const token = channel.access_token, igu = channel.ig_user_id;

  // Sampul: gambar sendiri (cover_url) menang atas frame dari video (thumb_offset).
  // Tanpa keduanya, Instagram memilih sendiri seperti sebelumnya.
  const cover = post.cover_path
    ? { cover_url: publicImageUrl(post.cover_path) }
    : (post.cover_offset_ms != null ? { thumb_offset: String(post.cover_offset_ms) } : {});

  let r = await igCall("POST", `/${igu}/media`, { media_type: "REELS", video_url: publicImageUrl(storagePath), caption: post.caption || "", share_to_feed: "true", ...cover, access_token: token });
  if (!r.json.id) return fail(r.json.error?.message || "Gagal menyiapkan Reels di Instagram");
  const containerId = r.json.id;
  await log("Menyiapkan video Reels di Instagram…");
  // Persist container id so a later cron tick can resume past the 60s budget.
  await svc.from("post_run").update({ ig_media_id: containerId }).eq("id", run.id);

  let statusCode = "";
  for (let i = 0; i < 8; i++) { // ~20s this tick, then resume next tick
    r = await igCall("GET", `/${containerId}`, { fields: "status_code", access_token: token });
    statusCode = r.json.status_code;
    if (statusCode === "FINISHED") break;
    if (statusCode === "ERROR") return fail("Instagram gagal memproses video Reels ini.");
    await sleep(2500);
  }
  if (statusCode !== "FINISHED") { await log("Video Reels masih diproses Instagram — dilanjutkan otomatis menit berikutnya."); return { processing: true, runId: run.id }; }
  await log("Video Reels siap");

  r = await igCall("POST", `/${igu}/media_publish`, { creation_id: containerId, access_token: token });
  if (!r.json.id) return fail(r.json.error?.message || "Gagal menerbitkan Reels ke Instagram");
  const mediaId = r.json.id;
  r = await igCall("GET", `/${mediaId}`, { fields: "permalink", access_token: token });
  const permalink = r.json.permalink || null;
  await log("Dipublikasikan ✓");

  if (post.first_comment) {
    const cr = await igCall("POST", `/${mediaId}/comments`, { message: post.first_comment, access_token: token });
    await log(cr.json.id ? "Komentar pertama diposting" : `Komentar pertama gagal: ${cr.json.error?.message || "?"}`, !cr.json.id);
  }

  await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
  await svc.from("scheduled_post").update({ status: "published" }).eq("id", post.id);
  await fillLinkedPlan(svc, { scheduledPostId: post.id, runId: run.id, permalink });
  await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "success", title: `Reels terbit — ${chLabel}`, body: "Reels berhasil terbit ke Instagram.", runId: run.id });
  await removeStoredMedia(svc, storagePath); // free the transit video file
  if (post.cover_path) await removeStoredMedia(svc, post.cover_path); // and its cover
  return { ok: true, permalink, runId: run.id };
}

// Resume a video one-off (Story/Reels) whose IG container was still transcoding
// when its creating tick ran out of budget. The container id was stashed in
// post_run.ig_media_id; we poll a bounded window and publish once FINISHED. If
// still processing we leave it for the next tick (the stale-sweep fails anything
// stuck > 10 min). Idempotent enough: a per-minute cron never overlaps itself.
export async function resumeOneoffContainer(svc, { channel, post, run }) {
  const containerId = run.ig_media_id;
  const token = channel.access_token, igu = channel.ig_user_id;
  const chLabel = channel.handle || channel.slug || "channel";
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    await svc.from("scheduled_post").update({ status: "failed" }).eq("id", post.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error", title: `Postingan gagal terbit — ${chLabel}`, body: reason, runId: run.id });
    return { ok: false, error: reason, runId: run.id };
  };

  let statusCode = "", r;
  for (let i = 0; i < 8; i++) { // ~20s this tick
    r = await igCall("GET", `/${containerId}`, { fields: "status_code", access_token: token });
    statusCode = r.json.status_code;
    if (statusCode === "FINISHED" || statusCode === "PUBLISHED") break;
    if (statusCode === "ERROR") return fail(`Instagram gagal memproses ${post.post_type === "feed" ? "gambar feed" : "video"} ini.`);
    await sleep(2500);
  }
  const what = post.post_type === "feed" ? "Feed" : "Video";
  let mediaId;
  if (statusCode === "PUBLISHED") {
    // The earlier tick published, then died before recording it (8 Dec 2026, Outentika feed).
    mediaId = await landedMediaId(igu, token, run.created_at, post.post_type === "story");
    if (!mediaId) return fail(LANDED_MISSING);
    await log(`${what} ternyata sudah terbit di menit sebelumnya — tidak diposting ulang.`);
  } else {
    if (statusCode !== "FINISHED") { await log(`${what} masih diproses Instagram — dicek lagi menit berikutnya.`); return { processing: true, runId: run.id }; }
    await log(`${what} siap`);
    r = await igCall("POST", `/${igu}/media_publish`, { creation_id: containerId, access_token: token });
    if (!r.json.id) return fail(r.json.error?.message || "Gagal menerbitkan ke Instagram.");
    mediaId = r.json.id;
  }
  r = await igCall("GET", `/${mediaId}`, { fields: "permalink", access_token: token });
  const permalink = r.json.permalink || null;
  await log("Dipublikasikan ✓");

  // Reels/Feed may carry a pinned first comment; Stories don't.
  if ((post.post_type === "reels" || post.post_type === "feed") && post.first_comment) {
    const cr = await igCall("POST", `/${mediaId}/comments`, { message: post.first_comment, access_token: token });
    await log(cr.json.id ? "Komentar pertama diposting" : `Komentar pertama gagal: ${cr.json.error?.message || "?"}`, !cr.json.id);
  }

  await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
  await svc.from("scheduled_post").update({ status: "published" }).eq("id", post.id);
  await fillLinkedPlan(svc, { scheduledPostId: post.id, runId: run.id, permalink });
  const label = post.post_type === "reels" ? "Reels" : post.post_type === "feed" ? "Feed" : "Story";
  await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "success", title: `${label} terbit — ${chLabel}`, body: `${label} berhasil terbit ke Instagram.`, runId: run.id });

  // free the uploaded video file (free-tier storage); feed images are kept like publishFeedOneoff does
  if (post.post_type !== "feed") try {
    const { data: links = [] } = await svc.from("scheduled_post_media").select("asset_id").eq("post_id", post.id).order("position").limit(1);
    if (links[0]?.asset_id) {
      const { data: a } = await svc.from("media_asset").select("storage_path").eq("id", links[0].asset_id).single();
      if (a?.storage_path) await removeStoredMedia(svc, a.storage_path);
    }
    if (post.cover_path) await removeStoredMedia(svc, post.cover_path);
  } catch (_) { /* cleanup is best-effort */ }
  return { ok: true, permalink, runId: run.id };
}

// pool role for "now" given rule mode + WIB day-of-week
export function roleForNow(mode, dowWib) {
  if (mode !== "schedule") return "single";
  return dowWib === 0 || dowWib === 6 ? "weekend" : "weekday";
}
