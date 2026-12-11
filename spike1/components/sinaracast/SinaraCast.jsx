"use client";
import React from "react";
import { Icons } from "./icons";
import { loadAll, setRuleActive, setChannelPaused, setPauseAll, saveSettingsFields, markNotifRead, markAllNotifsRead, renameChannel, archiveChannel, deleteAllData, setDayOverride, clearDayOverride, todayWibKey } from "./dataLayer";
import { AppCtx } from "./store";
import { Sidebar, BottomNav } from "./shell";
import { Panel, EmptyState, Toast, ConfirmDialog, AlertDialog, Spinner, humanError } from "./ui";
import { Landing } from "./views/landing";
import { supabase } from "./supabaseClient";
import { readTheme, writeTheme, DEFAULT_THEME } from "./theme";
import { LangCtx, readLang, writeLang, setCurrentLang, DEFAULT_LANG } from "./i18n";
import { RulesView } from "./views/rules";
import { EditorView } from "./views/editor";
import { ConnectionsView } from "./views/connections";
import { ActivityView } from "./views/activity";
import { NotificationsView } from "./views/notifications";
import { SettingsView, ProfileView } from "./views/settings";
import { OnboardingView } from "./views/onboarding";
import { SignInView } from "./views/signin";
import { CalendarView } from "./views/calendar";
import { ComposerView } from "./views/composer";
import { MediaLibraryView } from "./views/library";
import { ContentEditorView } from "./views/contentEditor";
import { PlannerView } from "./views/planner";
import { IdeaBankView } from "./views/ideaBank";
import { RingkasanView } from "./views/ringkasan";
import { SpecialDaysView } from "./views/specialdays";
import { t } from "./i18n";

const { useState: uA, useCallback } = React;

const DEFAULT_SETTINGS = { pauseAll: false, resumeDate: "", timezone: "Asia/Jakarta (WIB, UTC+7)",
  defaultGrace: 30, telegram: { connected: false, handle: "" }, failAlerts: true, dailyPing: true,
  specialReminders: true, storage: { used: 0, total: 1024 } };
const DEFAULT_PROFILE = { name: "Rama", email: "", method: "Magic link", joined: "—" };

// Remember the active brand + account across page refreshes (localStorage).
const SCOPE_KEY = "sc.scope.v1";
const readScope = () => { try { return JSON.parse(window.localStorage.getItem(SCOPE_KEY) || "{}"); } catch { return {}; } };
const writeScope = (brand, channel) => { try { window.localStorage.setItem(SCOPE_KEY, JSON.stringify({ brand, channel })); } catch {} };

export default function SinaraCast() {
  const [view, setView] = uA("rules");
  const [params, setParams] = uA({});
  const [channel, setChannel] = uA("");      // active account (channel) within the active brand
  const [brands, setBrands] = uA([]);
  const [brand, setBrand] = uA("");          // active brand (workspace) id
  const brandRef = React.useRef(typeof window !== "undefined" ? (readScope().brand || "") : "");  // seeded from localStorage so the pick survives a page refresh
  const channelRef = React.useRef(typeof window !== "undefined" ? (readScope().channel || "") : "");
  const [rules, setRules] = uA([]);
  const [runs, setRuns] = uA([]);
  const [oneoffs, setOneoffs] = uA([]);
  const [plans, setPlans] = uA([]);
  const [ideas, setIdeas] = uA([]);
  const [followerSeries, setFollowerSeries] = uA({});
  const [specialDays, setSpecialDays] = uA([]);
  const [library, setLibrary] = uA({});
  const [notifs, setNotifs] = uA([]);
  const [channels, setChannels] = uA([]);
  const [threadsChannels, setThreadsChannels] = uA([]);
  const [settings, setSettings] = uA(DEFAULT_SETTINGS);
  const [profile, setProfile] = uA(DEFAULT_PROFILE);
  const [toast, setToast] = uA(null);
  const [confirmCfg, setConfirmCfg] = uA(null);
  const [alertCfg, setAlertCfg] = uA(null);
  const [showSignIn, setShowSignIn] = uA(false); // logged-out: landing first, then sign-in on "Masuk"
  const [session, setSession] = uA(undefined); // undefined = loading, null = signed out
  const [dataLoading, setDataLoading] = uA(true);

  // Only the logged-out landing escapes the fixed #sc-stage to use window scroll (so
  // GSAP/Lenis can drive it). Everything else (spinner, sign-in, the app) stays locked
  // inside #sc-stage. Toggle html classes accordingly; clean up on unmount.
  React.useEffect(() => {
    const cls = document.documentElement.classList;
    const isLanding = session === null && !showSignIn;
    cls.toggle("landing-active", isLanding);
    cls.toggle("app-locked", !isLanding);
    return () => { cls.remove("landing-active"); cls.remove("app-locked"); };
  }, [session, showSignIn]);
  const [isMobile, setIsMobile] = uA(false);
  const [drawerOpen, setDrawerOpen] = uA(false);

  // Color theme (personalization). Seeded from localStorage so the pick
  // survives a refresh with no flash; applied as data-sc-theme on <html> only
  // while signed in, so the marketing landing always keeps the default look.
  const [theme, setThemeState] = uA(typeof window !== "undefined" ? readTheme() : DEFAULT_THEME);
  const setTheme = useCallback((id) => { setThemeState(id); writeTheme(id); }, []);
  React.useEffect(() => {
    const el = document.documentElement;
    if (session) el.setAttribute("data-sc-theme", theme);
    else el.removeAttribute("data-sc-theme");
    return () => el.removeAttribute("data-sc-theme");
  }, [theme, session]);

  // Interface language. The state lives here, at the root, so a switch rebuilds
  // the whole tree and every t() call re-evaluates — see i18n.js for why a
  // provider component could not own it. setCurrentLang runs during render, so
  // it is already in effect by the time any child renders.
  const [lang, setLangState] = uA(typeof window !== "undefined" ? readLang() : DEFAULT_LANG);
  setCurrentLang(lang);
  React.useEffect(() => { document.documentElement.lang = lang; }, [lang]);

  // Responsive: below 860px the sidebar becomes an off-canvas drawer.
  React.useEffect(() => {
    const mq = window.matchMedia("(max-width: 860px)");
    const on = () => { setIsMobile(mq.matches); if (!mq.matches) setDrawerOpen(false); };
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  React.useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => { if (active) setSession(data.session); });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => { active = false; sub.subscription.unsubscribe(); };
  }, []);

  // Load real data once per signed-in user. Keyed on the user id (stable) — NOT
  // the session object — so Supabase token refreshes (which fire on every tab
  // refocus and hand back a fresh session object) don't trigger a full reload /
  // spinner. The session itself still updates above to keep the access token fresh.
  // Resolve the active brand (keep the user's pick across reloads via brandRef, else
  // first brand) + the active account within it (keep if still in that brand, else its first).
  const applyScope = useCallback((brandsArr, channelsArr) => {
    setBrands(brandsArr);
    const vb = brandsArr.some((b) => b.id === brandRef.current) ? brandRef.current : (brandsArr[0]?.id || "");
    brandRef.current = vb; setBrand(vb);
    const acct = brandsArr.find((b) => b.id === vb)?.accounts || [];
    setChannel((cur) => {
      const pref = cur || channelRef.current; // keep current pick, else the one remembered across refresh
      return acct.some((a) => a.id === pref) ? pref : (acct[0]?.id || channelsArr[0]?.id || "");
    });
  }, []);

  // Persist the active brand + account so a page refresh stays on the same scope.
  React.useEffect(() => {
    if (!brand) return;
    brandRef.current = brand; channelRef.current = channel;
    writeScope(brand, channel);
  }, [brand, channel]);

  const loadedFor = React.useRef(null);
  React.useEffect(() => {
    const uid = session?.user?.id || null;
    if (!uid) { loadedFor.current = null; setDataLoading(false); return; }
    if (loadedFor.current === uid) return; // already loaded for this user; ignore token refreshes
    loadedFor.current = uid;
    let active = true;
    setDataLoading(true);
    loadAll().then((d) => {
      if (!active) return;
      setChannels(d.channels); setThreadsChannels(d.threadsChannels || []); setRules(d.rules); setRuns(d.runs); setOneoffs(d.oneoffs || []); setPlans(d.plans || []); setIdeas(d.ideas || []); setLibrary(d.library || {}); setNotifs(d.notifs); setFollowerSeries(d.followerSeries || {}); setSpecialDays(d.specialDays || []);
      setSettings(d.settings); setProfile(d.profile);
      applyScope(d.brands || [], d.channels);
      setDataLoading(false);
    }).catch((e) => { console.error("loadAll failed", e); if (active) { loadedFor.current = null; setDataLoading(false); } });
    return () => { active = false; };
  }, [session?.user?.id]);

  const reload = useCallback(async () => {
    const d = await loadAll();
    setChannels(d.channels); setThreadsChannels(d.threadsChannels || []); setRules(d.rules); setRuns(d.runs); setOneoffs(d.oneoffs || []); setPlans(d.plans || []); setIdeas(d.ideas || []); setLibrary(d.library || {}); setNotifs(d.notifs); setFollowerSeries(d.followerSeries || {}); setSpecialDays(d.specialDays || []);
    setSettings(d.settings); setProfile(d.profile);
    applyScope(d.brands || [], d.channels);
  }, [applyScope]);

  // Transient toast with a reliable auto-dismiss. The timer only clears THIS toast
  // (matched by key), so a newer toast can't be cancelled early and nothing lingers.
  const showToast = useCallback((msg, type = "info") => {
    const k = Date.now() + Math.random();
    setToast({ msg, type, k });
    setTimeout(() => setToast(withToast => (withToast && withToast.k === k ? null : withToast)), 3000);
  }, []);

  // Refresh data when the tab regains focus / becomes visible, so server-side
  // publishes (the per-minute cron) show up in Riwayat/Kalender without a manual
  // reload. Throttled so rapid focus changes don't hammer the database.
  const lastRefresh = React.useRef(0);
  React.useEffect(() => {
    if (!session?.user?.id) return;
    const maybe = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastRefresh.current < 15000) return; // at most once / 15s
      lastRefresh.current = now;
      reload().catch((e) => console.error("focus reload failed", e));
    };
    window.addEventListener("focus", maybe);
    document.addEventListener("visibilitychange", maybe);
    return () => { window.removeEventListener("focus", maybe); document.removeEventListener("visibilitychange", maybe); };
  }, [session?.user?.id, reload]);

  // Handle the OAuth result coming back from the popup (postMessage) — the
  // common path: SinaraCast tab stays open, popup closes itself.
  // "Sambungkan ulang" on @a while the browser is signed in to @b reconnects @b
  // (4 Des: Tetra's reconnect refreshed @atapura.id instead), so say so plainly.
  const expectRef = React.useRef(null);
  React.useEffect(() => {
    const onMsg = (ev) => {
      if (ev.origin !== window.location.origin) return;
      const d = ev.data;
      if (!d || d.type !== "sinara-oauth") return;
      const want = expectRef.current; expectRef.current = null;
      if (d.status === "error") { showToast(t("Gagal menyambungkan: {0}", [d.error]), "error"); return; }
      if (want && d.name && String(d.name).replace(/^@/, "").toLowerCase() !== want) {
        alert({ title: t("Yang tersambung @{0}, bukan @{1}", [d.name, want]),
          body: t("Browser ini sedang masuk sebagai @{0}. Keluar dulu dari akun itu di instagram.com atau threads.net, masuk sebagai @{1}, lalu klik Sambungkan ulang lagi.", [d.name, want]) });
        setView("connections");
        reload().catch((e) => console.error("reload after connect failed", e));
        return;
      }
      showToast(d.status === "reconnected" ? t("@{0} tersambung kembali ✓", [d.name]) : t("Akun @{0} tersambung", [d.name]), "success");
      setView("connections");
      reload().catch((e) => console.error("reload after connect failed", e));
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [reload]);

  // Same-tab fallback: if the popup was blocked and the callback redirected the
  // whole tab to "/?connected=…", surface that on load too.
  React.useEffect(() => {
    if (!session) return;
    const sp = new URLSearchParams(window.location.search);
    const connected = sp.get("connected"), reconnected = sp.get("reconnected"), err = sp.get("connect_error");
    if (!connected && !reconnected && !err) return;
    window.history.replaceState({}, "", window.location.pathname); // clean the URL
    if (err) { showToast(t("Gagal menyambungkan: {0}", [err]), "error"); return; }
    const name = connected || reconnected;
    showToast(connected ? t("Akun @{0} tersambung", [name]) : t("@{0} tersambung kembali ✓", [name]), "success");
    setView("connections");
    reload().catch((e) => console.error("reload after connect failed", e));
  }, [session]);
  const signOut = useCallback(async () => { await supabase.auth.signOut(); }, []);

  // A page with unsaved input (the composer) registers a guard; leaving it then asks
  // first instead of silently dropping the caption and uploaded media.
  const leaveGuard = React.useRef(null);
  const setLeaveGuard = useCallback((g) => { leaveGuard.current = g; }, []);
  const go = useCallback((v, p = {}) => {
    const move = () => { leaveGuard.current = null; setView(v); setParams(p); setDrawerOpen(false); window.scrollTo(0, 0); document.querySelector("#content")?.scrollTo(0, 0); };
    if (leaveGuard.current) {
      setDrawerOpen(false);
      setConfirmCfg({ title: t("Tinggalkan halaman ini?"), body: t("Isian yang belum disimpan akan hilang."), confirmLabel: t("Tinggalkan"), danger: true, onConfirm: move });
      return;
    }
    move();
  }, []);
  const confirm = useCallback((cfg) => setConfirmCfg(cfg), []);
  // In-app notice popup (replaces window.alert). Accepts a string or { title, body, tone, confirmLabel }.
  const alert = useCallback((cfg) => setAlertCfg(typeof cfg === "string" ? { body: cfg } : cfg), []);

  // Brands carry LIVE accounts derived from `channels` (not the load-time snapshot),
  // so optimistic channel changes (pause, rename, archive) reflect instantly everywhere.
  const liveBrands = brands.map((b) => ({ ...b, accounts: channels.filter((c) => c.brandId === b.id), threads: threadsChannels.filter((c) => c.brandId === b.id) }));
  const activeBrand = liveBrands.find((b) => b.id === brand) || null;
  const brandAccounts = activeBrand?.accounts || [];
  const brandThreads = activeBrand?.threads || []; // Threads accounts of this brand (Kalender/Riwayat scope, not composer)
  const selectBrand = (bid) => {
    brandRef.current = bid; setBrand(bid);
    const acct = channels.filter((c) => c.brandId === bid);
    setChannel(acct[0]?.id || "");
  };

  const updateRule = (id, patch) => setRules(rs => rs.map(r => r.id === id ? { ...r, ...patch } : r));
  const deleteRule = (id) => setRules(rs => rs.filter(r => r.id !== id));
  const markRead = (id) => { setNotifs(ns => ns.map(n => n.id === id ? { ...n, read: true } : n)); markNotifRead(id).catch((e) => console.error("markNotifRead failed", e)); };
  const markAllRead = () => { setNotifs(ns => ns.map(n => ({ ...n, read: true }))); markAllNotifsRead().catch((e) => console.error("markAllNotifsRead failed", e)); };

  // Start Instagram Business Login in a popup so the SinaraCast tab stays open.
  // The popup is opened synchronously (inside the click) to dodge popup blockers,
  // then pointed at the authorize URL once /connect/start returns it. The popup
  // closes itself and posts the result back (handled by the listener below).
  // Shared OAuth-popup launcher. `provider` picks the start endpoint + label;
  // both Instagram and TikTok callbacks post the result back the same way.
  const startConnect = async (startUrl, label) => {
    const w = 600, h = 760;
    const left = window.screenX + Math.max(0, (window.outerWidth - w) / 2);
    const top = window.screenY + Math.max(0, (window.outerHeight - h) / 2);
    const popup = window.open("about:blank", "sinara_oauth", `width=${w},height=${h},left=${left},top=${top}`);
    if (!popup) { showToast(t("Jendela login diblokir browser. Izinkan pop-up untuk situs ini, lalu coba lagi."), "error"); return; }
    try {
      popup.document.write(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#f6f5fb;color:#8c909e">${t("Menyiapkan otorisasi {0}…", [label])}</body>`);
      const res = await fetch(startUrl, { method: "POST", headers: { Authorization: `Bearer ${session?.access_token}` } });
      const j = await res.json().catch(() => ({}));
      if (!j.ok || !j.url) throw new Error(j.error || t("Gagal membuka halaman login"));
      popup.location.href = j.url;
    } catch (e) {
      try { popup.close(); } catch {}
      showToast(t("Gagal: {0}", [humanError(e)]), "error");
    }
  };
  // `expect` = handle of the account being reconnected (omit when adding a new one).
  const expecting = (h) => { expectRef.current = typeof h === "string" ? h.replace(/^@/, "").toLowerCase() : null; };
  const connectChannel = (h) => { expecting(h); return startConnect("/connect/start", "Instagram"); };
  const connectTikTokChannel = (h) => { expecting(h); return startConnect("/connect/tiktok/start", "TikTok"); };
  const connectThreadsChannel = (h) => { expecting(h); return startConnect("/connect/threads/start", "Threads"); };

  const postNow = async (r) => {
    showToast(t("Menerbitkan “{0}” ke Instagram…", [r.name]), "info");
    updateRule(r.id, { todayStatus: "Publishing" });
    try {
      const res = await fetch("/api/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ ruleId: r.id }),
      });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error || t("Gagal menerbitkan"));
      showToast(t("“{0}” terbit ✓", [r.name]), "success");
      await reload();
    } catch (e) {
      updateRule(r.id, { todayStatus: "Failed", failReason: humanError(e) });
      showToast(t("Gagal: {0}", [humanError(e)]), "error");
    }
  };

  // --- kill-switch toggles: update UI optimistically, persist to DB, revert on error ---
  const toggleRuleActive = async (r, v) => {
    updateRule(r.id, { active: v, todayStatus: v ? "Scheduled" : "Inactive", nextRun: v ? t("Menghitung…") : t("Nonaktif") });
    try {
      await setRuleActive(r.id, v);
      showToast(v ? t("“{0}” diaktifkan", [r.name]) : t("“{0}” dinonaktifkan", [r.name]), "info");
      await reload();
    } catch (e) {
      updateRule(r.id, { active: !v });
      showToast(t("Gagal menyimpan: {0}", [humanError(e)]), "error");
    }
  };
  const toggleChannelPause = async (c, label) => {
    const next = !c.paused;
    const flip = (cs) => cs.map(x => x.id === c.id ? { ...x, paused: next, resumeDate: next ? x.resumeDate : "" } : x);
    setChannels(flip); setThreadsChannels(flip);
    try {
      await setChannelPaused(c._id, next);
      showToast(next ? t("{0} dijeda", [label || c.name]) : t("{0} dilanjutkan", [label || c.name]), "info");
    } catch (e) {
      const undo = (cs) => cs.map(x => x.id === c.id ? { ...x, paused: c.paused } : x);
      setChannels(undo); setThreadsChannels(undo);
      showToast(t("Gagal menyimpan: {0}", [humanError(e)]), "error");
    }
  };
  const togglePauseAll = async (v) => {
    setSettings(p => ({ ...p, pauseAll: v }));
    try {
      await setPauseAll(v);
      showToast(v ? t("Semua posting dijeda") : t("Posting dilanjutkan"), "info");
    } catch (e) {
      setSettings(p => ({ ...p, pauseAll: !v }));
      showToast(t("Gagal menyimpan: {0}", [humanError(e)]), "error");
    }
  };
  // Telegram linking: open the bot deep link, then poll app_settings until the
  // webhook flips telegram_connected (user pressed Start in Telegram).
  const connectTelegram = async () => {
    try {
      const res = await fetch("/api/telegram/connect", { method: "POST", headers: { Authorization: `Bearer ${session?.access_token}` } });
      const j = await res.json().catch(() => ({}));
      if (!j.ok || !j.url) throw new Error(j.error || t("Gagal memulai"));
      window.open(j.url, "_blank");
      showToast(t("Buka Telegram & tekan Start…"), "info");
      let tries = 0;
      const iv = setInterval(async () => {
        tries++;
        try {
          const { data } = await supabase.from("app_settings").select("telegram_connected, telegram_handle").maybeSingle();
          if (data?.telegram_connected) {
            clearInterval(iv);
            setSettings(p => ({ ...p, telegram: { connected: true, handle: data.telegram_handle || "" } }));
            showToast(t("Telegram tersambung ✓"), "success");
          }
        } catch { /* keep polling */ }
        if (tries >= 20) clearInterval(iv);
      }, 3000);
    } catch (e) { showToast(t("Gagal: {0}", [humanError(e)]), "error"); }
  };
  const disconnectTelegram = () => saveSettings({ telegram: { connected: false, handle: "" } });
  const testTelegram = async () => {
    try {
      const res = await fetch("/api/telegram/test", { method: "POST", headers: { Authorization: `Bearer ${session?.access_token}` } });
      const j = await res.json().catch(() => ({}));
      if (!j.ok) throw new Error(j.error || t("Gagal"));
      showToast(t("Pesan tes dikirim ke Telegram ✓"), "success");
    } catch (e) { showToast(t("Gagal: {0}", [humanError(e)]), "error"); }
  };

  // Per-day overrides for a rule (persisted so the engine actually honors them).
  const skipToday = async (r) => {
    updateRule(r.id, { todayStatus: "Skipped", nextRun: t("Dilewati hari ini"), todayOverride: "skip" });
    try { await setDayOverride(r.id, todayWibKey(), "skip"); showToast(t("“{0}” dilewati hari ini", [r.name]), "info"); }
    catch (e) { showToast(t("Gagal: {0}", [humanError(e)]), "error"); await reload(); }
  };
  const unskipToday = async (r) => {
    updateRule(r.id, { todayStatus: "Scheduled", todayOverride: null });
    try { await clearDayOverride(r.id, todayWibKey()); await reload(); showToast(t("“{0}” diaktifkan lagi hari ini", [r.name]), "info"); }
    catch (e) { showToast(t("Gagal: {0}", [humanError(e)]), "error"); await reload(); }
  };
  const swapToday = async (r, imageId, url) => {
    updateRule(r.id, { thumbUrl: url || r.thumbUrl, todayOverride: "swap" });
    try { await setDayOverride(r.id, todayWibKey(), "swap", imageId); showToast(t("Gambar untuk hari ini diganti"), "success"); }
    catch (e) { showToast(t("Gagal: {0}", [humanError(e)]), "error"); await reload(); }
  };

  // Rename a channel's display name (optimistic + persist).
  const renameChannelFn = async (c, name) => {
    const trimmed = (name || "").trim();
    if (!trimmed) return showToast(t("Nama tidak boleh kosong"), "error");
    setChannels(cs => cs.map(x => x.id === c.id ? { ...x, name: trimmed } : x));
    try { await renameChannel(c._id, trimmed); showToast(t("Nama akun diperbarui"), "success"); }
    catch (e) { showToast(t("Gagal: {0}", [humanError(e)]), "error"); await reload(); }
  };
  // Archive (remove) a channel — disappears from the app, its rules stop firing.
  const archiveChannelFn = async (c) => {
    setChannels(cs => cs.filter(x => x.id !== c.id));
    setThreadsChannels(cs => cs.filter(x => x._id !== c._id));
    try { await archiveChannel(c._id); showToast(t("{0} dilepas dari SinaraCast. Jadwalnya berhenti memposting.", [c.name]), "success"); }
    catch (e) { showToast(t("Gagal menghapus: {0}", [humanError(e)]), "error"); await reload(); }
  };
  // Export the user's data as a downloadable JSON file (client-side).
  const exportData = () => {
    try {
      const payload = { app: "SinaraCast", exportedAt: new Date().toISOString(), profile, channels, rules, runs, oneoffs, settings };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = `sinaracast-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
      showToast(t("Data terunduh"), "success");
    } catch (e) { showToast(t("Gagal ekspor: {0}", [humanError(e)]), "error"); }
  };
  // Wipe all of the user's content (channels cascade + notifications).
  const deleteEverything = async () => {
    try {
      await deleteAllData();
      await reload();
      setView("connections");
      showToast(t("Semua data dihapus"), "success");
    } catch (e) { showToast(t("Gagal menghapus: {0}", [humanError(e)]), "error"); }
  };

  // Persist Settings-view preference fields (telegram, daily ping, grace).
  // Optimistic: apply the patch, write it, revert to the prior snapshot on error.
  const saveSettings = async (patch, { toast: withToast = false } = {}) => {
    let prev;
    setSettings(p => { prev = p; return { ...p, ...patch }; });
    try {
      await saveSettingsFields(patch);
      if (withToast) showToast(t("Pengaturan disimpan"), "success");
    } catch (e) {
      if (prev) setSettings(prev);
      showToast(t("Gagal menyimpan: {0}", [humanError(e)]), "error");
    }
  };

  const setLang = useCallback((id) => {
    setCurrentLang(id);
    writeLang(id);
    setLangState(id);
  }, []);
  // dataLayer builds a few labels while mapping Supabase rows ("Today, 17.00 WIB",
  // the cadence text), so those are frozen in whatever language was active at load
  // — a switch has to refetch. Skipped on mount: loadAll has just run.
  const langMounted = React.useRef(false);
  React.useEffect(() => {
    if (!langMounted.current) { langMounted.current = true; return; }
    if (session) reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang]);

  const ctx = { view, params, go, setLeaveGuard, channel, setChannel, brands: liveBrands, brand, activeBrand, brandAccounts, brandThreads, selectBrand, rules, setRules, runs, setRuns, oneoffs, plans, ideas, followerSeries, specialDays, setSpecialDays, library, notifs, setNotifs,
    channels, setChannels, settings, setSettings, profile, pauseAll: settings.pauseAll, toast: showToast, confirm, alert,
    updateRule, deleteRule, markRead, markAllRead, postNow, session, signOut, dataLoading, reload,
    toggleRuleActive, toggleChannelPause, togglePauseAll, connectChannel, connectTikTokChannel, connectThreadsChannel, threadsChannels, saveSettings,
    connectTelegram, disconnectTelegram, testTelegram, renameChannel: renameChannelFn, archiveChannel: archiveChannelFn, exportData, deleteEverything,
    skipToday, unskipToday, swapToday,
    theme, setTheme, lang, setLang,
    isMobile, openMenu: () => setDrawerOpen(true) };

  const langCtx = { lang, setLang };

  // Auth gate
  if (session === undefined || (session && dataLoading)) {
    return <div id="sc-stage"><div style={{ width: "100%", height: "100%", display: "grid", placeItems: "center" }}><Spinner size={34} /></div></div>;
  }
  if (!session) {
    // Landing renders directly into <body> (window scroll); sign-in keeps #sc-stage.
    return (
      <LangCtx.Provider value={langCtx}>
        {showSignIn ? (
          <div id="sc-stage">
            <div style={{ width: "100%", height: "100%" }}>
              <SignInView onBack={() => setShowSignIn(false)} />
            </div>
          </div>
        ) : (
          <Landing onMasuk={() => setShowSignIn(true)} />
        )}
      </LangCtx.Provider>
    );
  }

  const VIEWS = {
    rules: RulesView, editor: EditorView, connections: ConnectionsView,
    activity: ActivityView, notifications: NotificationsView, settings: SettingsView,
    profile: ProfileView, onboarding: OnboardingView, calendar: CalendarView,
    composer: ComposerView, library: MediaLibraryView, contentEditor: ContentEditorView, planner: PlannerView, ringkasan: RingkasanView,
    specialdays: SpecialDaysView, ideaBank: IdeaBankView,
  };
  const View = VIEWS[view];

  return (
    <div id="sc-stage">
      <div id="sc-root">
        <LangCtx.Provider value={langCtx}>
        <AppCtx.Provider value={ctx}>
          {view === "signin" ? (
            <>
              <SignInView />
              <Toast toast={toast} onClose={() => setToast(null)} />
            </>
          ) : (
            <>
              <div className="app-shell">
                <Sidebar mobile={isMobile} open={drawerOpen} onClose={() => setDrawerOpen(false)} />
                {isMobile && drawerOpen && (
                  <div onClick={() => setDrawerOpen(false)} style={{ position: "fixed", inset: 0, background: "rgba(62,67,81,.42)", backdropFilter: "blur(2px)", WebkitBackdropFilter: "blur(2px)", zIndex: 65, animation: "scFade .15s" }} />
                )}
                {/* No top padding here: the sticky Topbar owns the top spacing.
                    (A negative-margin counter to scroller padding displaces sticky
                    elements from their resting position — see shell.jsx Topbar.) */}
                <main id="content" className="sc-scroll" style={{ flex: 1, minWidth: 0, overflowY: "auto", overflowX: "hidden",
                  // Phone: leave room for the fixed bottom bar (tab bar, or an editor's action bar).
                  padding: isMobile ? "0 var(--content-pad) calc(96px + env(safe-area-inset-bottom))" : "0 var(--content-pad) 40px" }}>
                  {View ? <View key={view + (params.id || params.ch || "")} /> : <Stub name={view} />}
                </main>
                <BottomNav />
              </div>
              <Toast toast={toast} onClose={() => setToast(null)} />
              <ConfirmDialog open={!!confirmCfg} onClose={() => setConfirmCfg(null)} {...(confirmCfg || {})}
                onConfirm={() => { confirmCfg?.onConfirm?.(); setConfirmCfg(null); }} />
              <AlertDialog open={!!alertCfg} {...(alertCfg || {})}
                onClose={() => { alertCfg?.onClose?.(); setAlertCfg(null); }} />
            </>
          )}
        </AppCtx.Provider>
        </LangCtx.Provider>
      </div>
    </div>
  );
}

function Stub({ name }) {
  return <Panel pad={0} style={{ marginTop: 40 }}><EmptyState icon={<Icons.layers size={28} />} title={t("View “{0}”", [name])} body={t("Sedang dibangun pada langkah berikutnya.")} /></Panel>;
}
