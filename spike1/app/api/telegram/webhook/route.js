import { NextResponse } from "next/server";
import { svcClient, markManualPosted, postedKeyboard } from "../../../../lib/publishCore";
import { safeEqual } from "../../../../lib/secure";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SECRET = process.env.CRON_SECRET; // reused as the Telegram webhook secret_token

async function tgSend(chatId, text) {
  if (!TG_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  }).catch(() => {});
}

// Telegram calls this on every bot update. We register it with secret_token =
// CRON_SECRET, so we drop anything without the matching header.
export async function POST(request) {
  // Fail closed: if no secret is configured, or the header doesn't match, ignore.
  if (!safeEqual(request.headers.get("x-telegram-bot-api-secret-token"), SECRET)) {
    return NextResponse.json({ ok: true }); // silently ignore spoofed/unverified calls
  }
  const update = await request.json().catch(() => ({}));

  // "Sudah diposting" under a manual-Story reminder.
  const cq = update.callback_query;
  if (cq) {
    const postId = (cq.data || "").match(/^posted:([0-9a-f-]{36})$/)?.[1];
    const chat = cq.message?.chat?.id;
    const res = postId && chat ? await markManualPosted(svcClient(), { postId, chatId: chat }).catch(() => ({ ok: false })) : { ok: false };
    const tg = (method, body) => fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch(() => {});
    await tg("answerCallbackQuery", { callback_query_id: cq.id,
      text: res.ok ? (res.already ? "Sudah tercatat sebelumnya." : "Tercatat. Di kalender Story ini jadi Terbit.") : "Postingan ini tidak ditemukan." });
    if (res.ok && !res.already) await tg("editMessageReplyMarkup", { chat_id: chat, message_id: cq.message.message_id, reply_markup: postedKeyboard(postId, true) });
    return NextResponse.json({ ok: true });
  }

  const msg = update.message || update.edited_message;
  const text = msg?.text || "";
  const chatId = msg?.chat?.id;
  if (!chatId) return NextResponse.json({ ok: true });

  // Deep-link `t.me/<bot>?start=<code>` arrives as "/start <code>".
  const m = text.match(/^\/(?:start|link)\s+([A-Za-z0-9_-]+)/);
  if (m) {
    const svc = svcClient();
    const { data: row } = await svc.from("app_settings").select("owner_id").eq("telegram_handle", `link:${m[1]}`).maybeSingle();
    if (!row) {
      await tgSend(chatId, "Kode tidak dikenal atau sudah dipakai. Buka SinaraCast → Pengaturan → Hubungkan, untuk dapat kode baru.");
      return NextResponse.json({ ok: true });
    }
    const handle = msg.from?.username ? `@${msg.from.username}` : (msg.from?.first_name || "Telegram");
    await svc.from("app_settings").update({ telegram_chat_id: String(chatId), telegram_connected: true, telegram_handle: handle }).eq("owner_id", row.owner_id);
    await tgSend(chatId, "Telegram tersambung ke SinaraCast. Pemberitahuan penting (postingan gagal, jadwal terlewat, pengingat Story manual) akan masuk ke sini.");
    return NextResponse.json({ ok: true });
  }

  if (/^\/start/.test(text)) {
    await tgSend(chatId, "Halo. Untuk menyambungkan, buka SinaraCast → Pengaturan → Hubungkan.");
  }
  return NextResponse.json({ ok: true });
}
