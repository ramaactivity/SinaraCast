// Threads publishing for scheduled posts (post_type 'threads', sent from Studio Konten).
// Same claim → post_run → notify pattern as the Instagram one-offs in publishCore.
// Threads flow: create a container (TEXT / IMAGE / VIDEO, or CAROUSEL of items),
// wait until its status is FINISHED, then threads_publish. If processing outlasts
// this tick, the container id stays in post_run.ig_media_id and resumeThreads
// finishes it on a later tick.
import { notify, publicImageUrl, fillLinkedPlan } from "./publishCore.js";

const API = "https://graph.threads.net/v1.0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isVideo = (a) => /^(mp4|mov)$/i.test(a?.format || "") || /\.(mp4|mov)(\?|$)/i.test(a?.storage_path || "");

async function th(method, path, params) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, String(v));
  const r = await fetch(url, { method });
  const json = await r.json().catch(() => ({}));
  return { status: r.status, json };
}
const errMsg = (j, fallback) => j?.error?.error_user_msg || j?.error?.message || fallback;

// Create a container. Threads, like Instagram, sometimes fails to fetch a media URL that
// is fine (subcode 2207052 "media download failed"; a retry seconds later works), so retry.
async function createContainer(uid, params, token, tries = 3) {
  let r;
  for (let i = 0; i < tries; i++) {
    r = await th("POST", `/${uid}/threads`, { ...params, access_token: token });
    if (r.json.id) return { id: r.json.id, retried: i > 0 };
    const e = r.json.error || {};
    if (!(e.error_subcode === 2207052 || e.is_transient || r.status >= 500)) break;
    if (i < tries - 1) await sleep(3000);
  }
  return { error: errMsg(r.json, "Gagal menyiapkan postingan di Threads") };
}

// Container params for one media item (image or video).
const itemParams = (a) => isVideo(a)
  ? { media_type: "VIDEO", video_url: publicImageUrl(a.storage_path) }
  : { media_type: "IMAGE", image_url: publicImageUrl(a.storage_path) };

// Poll a container until FINISHED. Returns "FINISHED", "WAIT" (still processing) or an error string.
async function waitContainer(id, token, tries) {
  for (let i = 0; i < tries; i++) {
    const r = await th("GET", `/${id}`, { fields: "status,error_message", access_token: token });
    const s = r.json.status;
    if (s === "FINISHED") return "FINISHED";
    if (s === "ERROR" || s === "EXPIRED") return `Threads gagal memproses media${r.json.error_message ? `: ${r.json.error_message}` : ""}`;
    if (r.status >= 400) return errMsg(r.json, "Gagal membaca status postingan Threads");
    if (i < tries - 1) await sleep(2500);
  }
  return "WAIT";
}

function runHelpers(svc, { channel, post, run }) {
  const chLabel = channel.handle || channel.slug || "Threads";
  const log = (outcome, is_fail = false) => svc.from("post_attempt").insert({ run_id: run.id, outcome, is_fail });
  const fail = async (reason) => {
    await log(reason, true);
    await svc.from("post_run").update({ status: "failed", fail_reason: reason }).eq("id", run.id);
    await svc.from("scheduled_post").update({ status: "failed" }).eq("id", post.id);
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "error", title: `Threads gagal — ${chLabel}`, body: reason, runId: run.id });
    return { ok: false, error: reason, runId: run.id };
  };
  // Container is FINISHED → publish it, fetch the link, close the run.
  const publish = async (containerId) => {
    const token = channel.access_token, uid = channel.threads_user_id;
    const p = await th("POST", `/${uid}/threads_publish`, { creation_id: containerId, access_token: token });
    if (!p.json.id) return fail(errMsg(p.json, "Gagal menerbitkan ke Threads"));
    const mediaId = p.json.id;
    const l = await th("GET", `/${mediaId}`, { fields: "permalink", access_token: token });
    const permalink = l.json.permalink || null;
    await log("Dipublikasikan ke Threads ✓");
    await svc.from("post_run").update({ status: "published", published_at: new Date().toISOString(), ig_media_id: mediaId, permalink }).eq("id", run.id);
    await svc.from("scheduled_post").update({ status: "published" }).eq("id", post.id);
    await fillLinkedPlan(svc, { scheduledPostId: post.id, runId: run.id, permalink });
    await notify(svc, { ownerId: channel.owner_id, channelId: channel.id, type: "success", title: `Threads terbit — ${chLabel}`, body: "Postingan berhasil terbit ke Threads.", runId: run.id });
    return { ok: true, permalink, runId: run.id };
  };
  return { log, fail, publish };
}

export async function publishThreadsScheduled(svc, { channel, post }) {
  const { data: claimed } = await svc.from("scheduled_post")
    .update({ status: "publishing" }).eq("id", post.id).eq("status", "scheduled").select("id").maybeSingle();
  if (!claimed) return { skipped: true };

  const { data: links = [] } = await svc.from("scheduled_post_media").select("asset_id, position").eq("post_id", post.id).order("position");
  let assets = [];
  if (links?.length) {
    const { data: rows = [] } = await svc.from("media_asset").select("id, storage_path, format").in("id", links.map((l) => l.asset_id));
    const byId = Object.fromEntries((rows || []).map((a) => [a.id, a]));
    assets = links.map((l) => byId[l.asset_id]).filter((a) => a?.storage_path);
  }

  const { data: run } = await svc.from("post_run").insert({
    channel_id: channel.id, rule_id: null, scheduled_post_id: post.id, status: "publishing",
    trigger: "scheduled", scheduled_at: post.scheduled_at || new Date().toISOString(),
    claim_key: `oneoff:${post.id}`, attempt_count: 1,
  }).select("id").single();
  if (!run) { await svc.from("scheduled_post").update({ status: "scheduled" }).eq("id", post.id); return { ok: false, error: "Gagal menyiapkan catatan publikasi" }; }
  const { log, fail, publish } = runHelpers(svc, { channel, post, run });

  const token = channel.access_token, uid = channel.threads_user_id;
  if (!uid) return fail("Akun Threads belum lengkap — sambungkan ulang");
  const text = post.caption || "";
  if (!assets.length && !text.trim()) return fail("Postingan Threads kosong (tanpa teks dan media)");

  let params;
  if (!assets.length) params = { media_type: "TEXT", text };
  else if (assets.length === 1) params = { ...itemParams(assets[0]), text };
  else {
    const children = [];
    for (const a of assets.slice(0, 20)) {
      const c = await createContainer(uid, { ...itemParams(a), is_carousel_item: true }, token, 2);
      if (!c.id) return fail(`Media ${children.length + 1}: ${c.error}`);
      if (c.retried) await log(`Media ${children.length + 1} berhasil setelah dicoba ulang.`);
      children.push(c.id);
    }
    await log(`${children.length} media carousel disiapkan`);
    params = { media_type: "CAROUSEL", children: children.join(","), text };
  }
  const c = await createContainer(uid, params, token);
  if (!c.id) return fail(c.error);
  if (c.retried) await log("Threads sempat gagal mengambil media — berhasil setelah dicoba ulang.");
  await svc.from("post_run").update({ ig_media_id: c.id }).eq("id", run.id);

  const w = await waitContainer(c.id, token, assets.length ? 6 : 3);
  if (w === "WAIT") { await log("Media masih diproses Threads — diterbitkan otomatis menit berikutnya."); return { processing: true, runId: run.id }; }
  if (w !== "FINISHED") return fail(w);
  return publish(c.id);
}

// Finish a post whose container was still processing when its tick ran out.
export async function resumeThreads(svc, { channel, post, run }) {
  const { fail, publish } = runHelpers(svc, { channel, post, run });
  const w = await waitContainer(run.ig_media_id, channel.access_token, 4);
  if (w === "WAIT") return { processing: true, runId: run.id };
  if (w !== "FINISHED") return fail(w);
  return publish(run.ig_media_id);
}
