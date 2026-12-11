"use client";
import React from "react";
import { Icons } from "../icons";
import { useApp } from "../store";
import { Topbar } from "../shell";
import { Panel, Button, Select, Skeleton, EmptyState, Sparkline, PlatIcon } from "../ui";
import { PLATFORM } from "./contentEditor";
import { t } from "../i18n";
import { loadRunStats } from "../dataLayer";
const { useState: uRk } = React;
const FRk = "var(--font)";

const MONTH_FULL = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const DAY_SHORT = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
const MON_SHORT = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
// "2026-12-05" -> "Jum, 5 Des". Parsed as a UTC calendar date so the weekday never shifts with the browser's timezone.
const fmtDay = (ymd) => {
  const [Y, M, D] = String(ymd || "").split("-").map(Number);
  if (!Y || !M || !D) return ymd || "";
  return `${t(DAY_SHORT[new Date(Date.UTC(Y, M - 1, D)).getUTCDay()])}, ${D} ${t(MON_SHORT[M - 1])}`;
};
const platMeta = (p) => PLATFORM[p] || { label: p || "—", accent: "var(--ink-500)" };
const tint = (c, pct = 12) => `color-mix(in srgb, ${c} ${pct}%, transparent)`;
const PLAN_ORDER = ["idea", "draft", "review", "approved", "revision", "ready", "posted"];
const PLAN_LABEL = { idea: "Ide", draft: "Draf", review: "Ditinjau", approved: "Disetujui", revision: "Revisi", ready: "Siap", posted: "Terposting" };
const PLAN_ST_COLOR = {
  idea: "var(--st-skipped)", draft: "var(--st-skipped)", review: "var(--st-publishing)",
  approved: "var(--st-scheduled)", revision: "var(--st-failed)", ready: "var(--st-scheduled)", posted: "var(--st-success)",
};
const fmtCompact = (n) => {
  if (n == null) return "—";
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(".0", "").replace(".", ",") + "jt";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(".0", "").replace(".", ",") + "rb";
  return String(n);
};

// Follower change over the last N days: latest snapshot minus the newest snapshot
// at least N days older. Falls back to the oldest snapshot when history is shorter,
// so early days still show a meaningful number instead of nothing.
function deltaLastDays(series, n) {
  if (!series || series.length < 2) return null;
  const last = series[series.length - 1];
  const target = new Date(new Date(`${last.date}T00:00:00Z`).getTime() - n * 86400e3).toISOString().slice(0, 10);
  let base = series[0];
  for (const s of series) { if (s.date <= target) base = s; else break; }
  return last.followers - base.followers;
}

function DeltaText({ delta, sub }) {
  if (delta == null) return <div style={{ fontFamily: FRk, fontSize: 11, color: "var(--ink-400)" }}>{t("followers")}</div>;
  if (delta === 0) return <div style={{ fontFamily: FRk, fontSize: 11, color: "var(--ink-400)" }}>{t("stabil ·")} {sub}</div>;
  const up = delta > 0;
  return <div style={{ fontFamily: FRk, fontSize: 11.5, fontWeight: 600, color: up ? "var(--st-success)" : "var(--st-failed)" }}>{up ? "↑ +" : "↓ -"}{fmtCompact(Math.abs(delta))} <span style={{ fontWeight: 500, color: "var(--ink-400)" }}>{sub}</span></div>;
}

function DeltaChip({ label, delta }) {
  const up = delta != null && delta > 0, down = delta != null && delta < 0;
  const c = up ? "var(--st-success)" : down ? "var(--st-failed)" : "var(--ink-400)";
  const bg = up ? "var(--green-100)" : down ? "var(--danger-bg)" : "rgba(140,144,158,.09)";
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, background: bg, borderRadius: 999, padding: "4px 11px" }}>
      <span style={{ fontFamily: FRk, fontSize: 10.5, fontWeight: 500, color: "var(--ink-500)" }}>{label}</span>
      <span style={{ fontFamily: FRk, fontSize: 11.5, fontWeight: 700, color: c, fontVariantNumeric: "tabular-nums" }}>
        {delta == null ? "—" : delta === 0 ? "0" : `${up ? "+" : "-"}${fmtCompact(Math.abs(delta))}`}
      </span>
    </span>
  );
}

const Div = () => <div style={{ width: 1, alignSelf: "stretch", background: "var(--line)" }} />;

export function RingkasanView() {
  const app = useApp();
  const phase = app.dataLoading ? "loading" : "ready";
  const brand = app.activeBrand;
  const accounts = [...(app.brandAccounts || []), ...(app.brandThreads || [])];
  const [month, setMonth] = uRk("all");
  // Reset the month filter on brand switch (month options are per-brand).
  React.useEffect(() => { setMonth("all"); }, [app.brand]);

  // All-time totals come from the DB aggregate; the loaded runs only cover the latest 150 rows.
  const acctKey = accounts.map(a => a._id).filter(Boolean).sort().join(","); // _id = channel uuid (a.id is the slug)
  const [stats, setStats] = uRk(null); // null = loading, { rows } | { error }
  React.useEffect(() => {
    let live = true; setStats(null);
    loadRunStats(acctKey ? acctKey.split(",") : []).then(rows => live && setStats({ rows }), e => live && setStats({ error: e }));
    return () => { live = false; };
  }, [acctKey]);

  const brandPlans = (app.plans || []).filter(p => p.brandId === app.brand);
  const monthsPresent = [...new Set([...brandPlans.map(p => p.ym), ...(stats?.rows || []).map(r => r.ym)].filter(Boolean))].sort().reverse();
  const monthOpts = [{ value: "all", label: t("Semua waktu") }, ...monthsPresent.map(ym => { const [Y, M] = ym.split("-"); return { value: ym, label: `${t(MONTH_FULL[+M - 1])} ${Y}` }; })];
  const scoped = month === "all" ? brandPlans : brandPlans.filter(p => p.ym === month);

  const byStatus = {}; PLAN_ORDER.forEach(s => { const n = scoped.filter(p => p.status === s).length; if (n) byStatus[s] = n; });
  const byPlatform = {}; scoped.forEach(p => { byPlatform[p.platform] = (byPlatform[p.platform] || 0) + 1; });
  const inProgress = scoped.filter(p => !["posted"].includes(p.status)).length;

  // ---- per-post performance: published runs in this brand + time scope ----
  const acctIds = new Set(accounts.map(a => a.id));
  const pubRuns = (app.runs || []).filter(r => r.status === "Published" && acctIds.has(r.ch) && (month === "all" || (r.dateWib || "").startsWith(month)));
  const runsWithM = pubRuns.filter(r => r.hasMetrics);

  // aggregate = DB run totals (all published posts in scope) + manually-filled planner metrics.
  // Plans whose metrics came from auto_ig mirror a run's media, so they are skipped to avoid double counting.
  const statRows = (stats?.rows || []).filter(r => month === "all" || r.ym === month);
  const manualPlans = scoped.filter(p => p.status === "posted" && p.metricsSource === "manual" && p.m && Object.values(p.m).some(v => v != null));
  const sum = (k) => statRows.reduce((a, r) => a + (r[k] || 0), 0) + manualPlans.reduce((a, p) => a + (Number(p.m?.[k]) || 0), 0);
  const postsCt = statRows.reduce((a, r) => a + r.posts, 0) + scoped.filter(p => p.status === "posted" && !p.linked).length;
  const metricCt = statRows.reduce((a, r) => a + r.with_metrics, 0) + manualPlans.length;
  const perPost = (k) => metricCt ? Math.round(sum(k) / metricCt) : null;
  const firstYm = monthsPresent[monthsPresent.length - 1];
  const scopeLabel = month === "all"
    ? (firstYm ? t("sejak {0}", [`${t(MONTH_FULL[+firstYm.slice(5) - 1])} ${firstYm.slice(0, 4)}`]) : "")
    : monthOpts.find(o => o.value === month)?.label;
  const minor = [
    { k: "likes", label: "suka", icon: <Icons.heart size={14} /> },
    { k: "comments", label: "komentar & balasan", icon: <Icons.comment size={14} />, value: sum("comments") + sum("replies") },
    { k: "shares", label: "dibagikan", icon: <Icons.send size={14} /> },
    { k: "saves", label: "disimpan", icon: <Icons.bookmark size={14} /> },
  ];
  const topRun = [...runsWithM].sort((a, z) => (z.m?.views ?? z.m?.reach ?? 0) - (a.m?.views ?? a.m?.reach ?? 0))[0];

  if (phase === "ready" && !brand) {
    return <div><Topbar title={t("Ringkasan")} /><Panel pad={0}><EmptyState icon={<Icons.sparkle size={28} />} title={t("Belum ada brand")} body={t("Tambahkan akun sosial media dulu untuk melihat ringkasannya.")} action={<Button variant="amber" onClick={() => app.go("connections")}>{t("Buka Manajemen Akun")}</Button>} /></Panel></div>;
  }

  return (
    <div>
      <Topbar title={t("Ringkasan")} sub={brand ? t("{0} · laporan konten & followers · WIB", [brand.name]) : "·"}
        right={<div style={{ width: 190 }}><Select size="sm" value={month} onChange={setMonth} options={monthOpts} /></div>} />

      {phase === "loading" && <><Panel style={{ marginBottom: 16 }}><Skeleton h={20} w="40%" /><div style={{ height: 14 }} /><Skeleton h={40} /></Panel><Panel><Skeleton h={120} /></Panel></>}

      {phase === "ready" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {/* headline: one big number (real publishes), the rest as quiet supporting facts */}
          <Panel pad={20}>
            <div style={{ display: "flex", alignItems: app.isMobile ? "flex-start" : "center", gap: app.isMobile ? 14 : 28, flexDirection: app.isMobile ? "column" : "row" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: FRk, fontSize: 40, fontWeight: 700, color: "var(--ink-900)", letterSpacing: "-.03em", lineHeight: 1, fontVariantNumeric: "tabular-nums" }}>
                  {stats ? (stats.error ? "—" : postsCt.toLocaleString("id-ID")) : <Skeleton w={90} h={38} />}
                </div>
                <div style={{ fontFamily: FRk, fontSize: 13, color: "var(--ink-600)", marginTop: 6 }}>{t("postingan terbit")}{scopeLabel ? ` · ${scopeLabel}` : ""}</div>
                {stats?.error && <div style={{ fontFamily: FRk, fontSize: 12, color: "var(--st-failed)", marginTop: 6 }}>{t("Angka belum bisa dimuat. Muat ulang halaman sebentar lagi.")}</div>}
              </div>
              {!app.isMobile && <Div />}
              <div style={{ display: "flex", flexDirection: "column", gap: 7, fontFamily: FRk, fontSize: 13, color: "var(--ink-600)" }}>
                {perPost("views") != null && <span><b style={{ color: "var(--ink-900)" }}>{fmtCompact(perPost("views"))}</b> {t("dilihat rata-rata per postingan")}</span>}
                <span><b style={{ color: "var(--ink-900)" }}>{scoped.length}</b> {t("rencana konten")}{inProgress ? `, ${t("{0} masih diproses", [inProgress])}` : ""}</span>
                <span><b style={{ color: "var(--ink-900)" }}>{accounts.length}</b> {t("akun di brand ini")}</span>
              </div>
            </div>
          </Panel>

          {/* follower trend per account */}
          <Panel>
            <div style={{ fontFamily: FRk, fontWeight: 600, fontSize: 16, color: "var(--ink-900)" }}>{t("Pertumbuhan followers")}</div>
            <div style={{ fontFamily: FRk, fontSize: 12.5, color: "var(--ink-400)", marginTop: 2, marginBottom: 14 }}>{t("Tercatat otomatis tiap hari per akun")}</div>
            {accounts.length === 0 ? (
              <div style={{ fontFamily: FRk, fontSize: 12.5, color: "var(--ink-400)" }}>{t("Belum ada akun terhubung di brand ini.")}</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {accounts.map(a => {
                  const all = (app.followerSeries?.[a.id] || []).filter(s => s.followers != null);
                  // the chart + main delta follow the page's time filter; the period
                  // chips always read from the full history
                  const series = month === "all" ? all : all.filter(s => (s.date || "").startsWith(month));
                  const cur = all.length ? all[all.length - 1].followers : null;
                  const scopeDelta = series.length >= 2 ? series[series.length - 1].followers - series[0].followers : null;
                  const m = platMeta(a.platform);
                  return (
                    <div key={a.id} style={{ border: "1px solid var(--line)", borderRadius: 14, padding: "13px 16px", background: "var(--surface)" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: app.isMobile ? "wrap" : "nowrap" }}>
                        <PlatIcon p={a.platform} size={20} />
                        <div style={{ minWidth: 0, flex: app.isMobile ? "1 1 60%" : "0 0 auto", width: app.isMobile ? "auto" : 150 }}>
                          <div style={{ fontFamily: FRk, fontWeight: 600, fontSize: 13, color: "var(--ink-900)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{a.handle}</div>
                          <div style={{ fontFamily: FRk, fontSize: 11, color: "var(--ink-400)" }}>{t(m.label)}</div>
                        </div>
                        {/* phone: the trend line gets its own row so it never runs past the card edge */}
                        <div style={{ flex: app.isMobile ? "1 1 100%" : 1, order: app.isMobile ? 3 : 0, minWidth: 0, display: "flex", justifyContent: app.isMobile ? "flex-start" : "center" }}>
                          {series.length >= 2
                            ? <Sparkline data={series.map(s => s.followers)} w={app.isMobile ? 140 : 200} h={34} color={m.accent} />
                            : <span style={{ fontFamily: FRk, fontSize: 11.5, color: "var(--ink-300)" }}>{t("Tren mulai terkumpul…")}</span>}
                        </div>
                        <div style={{ textAlign: "right", flex: "0 0 auto" }}>
                          <div style={{ fontFamily: FRk, fontSize: 18, fontWeight: 700, color: "var(--ink-900)", letterSpacing: "-.01em" }}>{cur != null ? fmtCompact(cur) : a.followers}</div>
                          <DeltaText delta={scopeDelta} sub={month === "all" ? t("sejak tercatat") : t("bulan ini")} />
                        </div>
                      </div>
                      {all.length >= 2 && (
                        <div style={{ display: "flex", gap: 8, marginTop: 11, paddingTop: 11, borderTop: "1px solid var(--line-soft, var(--line))", flexWrap: "wrap" }}>
                          <DeltaChip label={t("Kemarin")} delta={deltaLastDays(all, 1)} />
                          <DeltaChip label={t("7 hari")} delta={deltaLastDays(all, 7)} />
                          <DeltaChip label={t("30 hari")} delta={deltaLastDays(all, 30)} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          {/* by status + by platform */}
          {scoped.length > 0 && (
            <div style={{ display: "grid", gridTemplateColumns: app.isMobile ? "minmax(0,1fr)" : "1fr 1fr", gap: 16 }}>
              <Panel>
                <div style={subhead}>{t("Per status")}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 9, marginTop: 12 }}>
                  {PLAN_ORDER.filter(s => byStatus[s]).map(s => {
                    const c = PLAN_ST_COLOR[s], pct = Math.round((byStatus[s] / scoped.length) * 100);
                    return (
                      <div key={s} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <span style={{ width: 8, height: 8, borderRadius: "50%", background: c, flex: "0 0 auto" }} />
                        <span style={{ width: 78, fontFamily: FRk, fontSize: 12.5, color: "var(--ink-700)", flex: "0 0 auto" }}>{t(PLAN_LABEL[s])}</span>
                        <div style={{ flex: 1, height: 7, borderRadius: 999, background: "rgba(140,144,158,.14)", overflow: "hidden" }}><div style={{ width: `${pct}%`, height: "100%", background: c, borderRadius: 999 }} /></div>
                        <span style={{ width: 26, textAlign: "right", fontFamily: FRk, fontSize: 12.5, fontWeight: 700, color: "var(--ink-800)", fontVariantNumeric: "tabular-nums" }}>{byStatus[s]}</span>
                      </div>
                    );
                  })}
                </div>
              </Panel>
              <Panel>
                <div style={subhead}>{t("Per platform")}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 9, marginTop: 12 }}>
                  {Object.entries(byPlatform).sort((a, b) => b[1] - a[1]).map(([p, n]) => {
                    const m = platMeta(p), pct = Math.round((n / scoped.length) * 100);
                    return (
                      <div key={p} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <PlatIcon p={p} size={15} />
                        <span style={{ width: 78, fontFamily: FRk, fontSize: 12.5, color: "var(--ink-700)", flex: "0 0 auto" }}>{t(m.label)}</span>
                        <div style={{ flex: 1, height: 7, borderRadius: 999, background: "rgba(140,144,158,.14)", overflow: "hidden" }}><div style={{ width: `${pct}%`, height: "100%", background: m.accent, borderRadius: 999 }} /></div>
                        <span style={{ width: 26, textAlign: "right", fontFamily: FRk, fontSize: 12.5, fontWeight: 700, color: "var(--ink-800)", fontVariantNumeric: "tabular-nums" }}>{n}</span>
                      </div>
                    );
                  })}
                </div>
              </Panel>
            </div>
          )}

          {/* performance totals (auto-pulled run metrics + manual planner metrics) */}
          <Panel>
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
              <div>
                <div style={{ fontFamily: FRk, fontWeight: 600, fontSize: 16, color: "var(--ink-900)" }}>{t("Performa konten")}</div>
                <div style={{ fontFamily: FRk, fontSize: 12.5, color: "var(--ink-400)", marginTop: 2 }}>{t("Dari {0} postingan yang metriknya sudah tercatat", [metricCt.toLocaleString("id-ID")])}</div>
              </div>
            </div>
            {!stats ? <Skeleton h={70} /> : metricCt === 0 ? (
              <div style={{ fontFamily: FRk, fontSize: 12.5, color: "var(--ink-400)", lineHeight: 1.5, background: "rgba(140,144,158,.07)", borderRadius: 12, padding: "14px 16px" }}>
                {t("Belum ada metrik. Angka tertarik otomatis setelah konten terbit: Story diambil menjelang 24 jam tayang, Feed, Reels & Threads diperbarui tiap hari.")}
              </div>
            ) : (
              <>
                <div style={{ display: "grid", gridTemplateColumns: app.isMobile ? "minmax(0,1fr)" : "1fr 1fr", gap: 12 }}>
                  {[
                    { label: t("Total dilihat"), value: fmtCompact(sum("views")), icon: <Icons.eye size={15} /> },
                    { label: t("Jangkauan rata-rata per postingan"), value: fmtCompact(perPost("reach")), icon: <Icons.user size={15} />, hint: t("Orang yang sama bisa melihat beberapa postingan, jadi jangkauan tidak dijumlahkan") },
                  ].map(x => (
                    <div key={x.label} style={{ border: "1px solid var(--line)", borderRadius: 14, padding: "14px 16px", background: "var(--surface)" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: FRk, fontSize: 12, color: "var(--ink-500)", fontWeight: 500 }}><span style={{ color: "var(--ink-300)" }}>{x.icon}</span>{x.label}</div>
                      <div style={{ fontFamily: FRk, fontSize: 28, fontWeight: 700, color: "var(--ink-900)", marginTop: 4, letterSpacing: "-.02em", fontVariantNumeric: "tabular-nums" }}>{x.value}</div>
                      {x.hint && <div style={{ fontFamily: FRk, fontSize: 11.5, color: "var(--ink-400)", marginTop: 2, lineHeight: 1.4 }}>{x.hint}</div>}
                    </div>
                  ))}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 18px", marginTop: 12, fontFamily: FRk, fontSize: 13, color: "var(--ink-600)" }}>
                  {minor.map(({ k, label, icon, value }) => (
                    <span key={k} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ color: "var(--ink-300)", display: "inline-flex" }}>{icon}</span><b style={{ color: "var(--ink-900)", fontVariantNumeric: "tabular-nums" }}>{fmtCompact(value ?? sum(k))}</b> {t(label)}</span>
                  ))}
                </div>
                {topRun && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, fontFamily: FRk, fontSize: 12, color: "var(--ink-500)" }}>
                    <Icons.sparkle size={14} style={{ color: "#E0922A", flex: "0 0 auto" }} />
                    <span>{t("Paling banyak dilihat dari postingan terbaru:")} <b style={{ color: "var(--ink-800)" }}>{topRun.rule}</b> · {fmtCompact(topRun.m?.views ?? topRun.m?.reach)} {topRun.m?.views != null ? t("dilihat") : t("jangkauan")} · {fmtDay(topRun.dateWib)}</span>
                  </div>
                )}
              </>
            )}
          </Panel>

          {/* per-post performance list */}
          <PerContent runs={pubRuns} isMobile={app.isMobile} partial={stats?.rows && pubRuns.length < postsCt} />

        </div>
      )}
    </div>
  );
}
const subhead = { fontFamily: FRk, fontSize: 10.5, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--ink-400)" };

/* ---------- Performa per konten ---------- */
const KIND_META = {
  story: { label: "Story", c: "#9579C4", bg: "var(--card-lilac)" },
  feed: { label: "Feed", c: "#E0922A", bg: "var(--primary-100)" },
  reels: { label: "Reels", c: "var(--green-500)", bg: "var(--green-100)" },
  tiktok_video: { label: "TikTok", c: "var(--ink-500)", bg: "rgba(140,144,158,.13)" },
  threads: { label: "Threads", c: "var(--ink-700)", bg: "rgba(140,144,158,.13)" },
};
const SORTS = [
  { value: "recent", label: "Terbaru" },
  { value: "views", label: "Paling dilihat" },
  { value: "reach", label: "Jangkauan terbesar" },
];

function MetricInline({ icon, v, title }) {
  if (v == null) return null;
  return (
    <span title={title} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <span style={{ color: "var(--ink-300)", display: "inline-flex" }}>{icon}</span>
      <span style={{ fontFamily: FRk, fontSize: 12, fontWeight: 700, color: "var(--ink-800)", fontVariantNumeric: "tabular-nums" }}>{fmtCompact(v)}</span>
    </span>
  );
}

const METRIC_COLS = [
  { k: "views", label: "Dilihat", icon: (s) => <Icons.eye size={s} /> },
  { k: "reach", label: "Jangkauan", icon: (s) => <Icons.user size={s} /> },
  { k: "likes", label: "Suka", icon: (s) => <Icons.heart size={s} /> },
  { k: "comments", label: "Komentar", icon: (s) => <Icons.comment size={s} /> },
  { k: "shares", label: "Dibagikan", icon: (s) => <Icons.send size={s} /> },
  { k: "saves", label: "Disimpan", icon: (s) => <Icons.bookmark size={s} /> },
];

function PerContent({ runs, isMobile, partial }) {
  const [sort, setSort] = uRk("recent");
  const [showAll, setShowAll] = uRk(false);
  const sorted = sort === "recent" ? runs
    : [...runs].sort((a, z) => ((z.m?.[sort] ?? -1) - (a.m?.[sort] ?? -1)));
  const rows = showAll ? sorted : sorted.slice(0, 10);
  // desktop: fixed metric columns so numbers align between rows (a real report
  // table); mobile: stacked rows with inline metrics
  const gridCols = "minmax(0,1fr) repeat(6, 76px)";
  const metricOf = (r, k) => (k === "comments" && r.kind === "story") ? r.m.replies : r.m[k];

  const ContentCell = ({ r }) => {
    const km = KIND_META[r.kind] || KIND_META.story;
    const square = r.kind === "feed";
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
        {r.thumbUrl
          ? <img src={r.thumbUrl} alt="" style={{ width: square ? 44 : 34, height: square ? 44 : 50, objectFit: "cover", borderRadius: 9, border: "1px solid var(--line)", flex: "0 0 auto" }} />
          : <div style={{ width: square ? 44 : 34, height: square ? 44 : 50, borderRadius: 9, border: "1px solid var(--line)", background: "rgba(140,144,158,.08)", display: "grid", placeItems: "center", color: "var(--ink-300)", flex: "0 0 auto" }}><Icons.image size={14} /></div>}
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span style={{ fontFamily: FRk, fontWeight: 600, fontSize: 13, color: "var(--ink-900)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.rule}</span>
            <span style={{ fontFamily: FRk, fontSize: 9.5, fontWeight: 700, color: km.c, background: km.bg, padding: "1px 8px", borderRadius: 999, flex: "0 0 auto" }}>{t(km.label)}</span>
            {r.link && <Icons.external size={12} style={{ color: "var(--ink-300)", flex: "0 0 auto" }} />}
          </div>
          <div style={{ fontFamily: FRk, fontSize: 11.5, color: "var(--ink-400)", marginTop: 3 }}>{r.actual !== "—" ? r.actual : r.sched} WIB</div>
        </div>
      </div>
    );
  };
  const pendingText = (r) => r.metricsPulledAt ? t("metrik tidak tersedia") : r.kind === "story" ? t("metrik diambil menjelang 24 jam tayang") : t("metrik menyusul, diperbarui harian");

  return (
    <Panel>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
        <div>
          <div style={{ fontFamily: FRk, fontWeight: 600, fontSize: 16, color: "var(--ink-900)" }}>{t("Performa per konten")}</div>
          <div style={{ fontFamily: FRk, fontSize: 12.5, color: "var(--ink-400)", marginTop: 2 }}>{partial ? t("{0} postingan terbaru, metrik tertarik otomatis dari Instagram dan Threads", [runs.length]) : t("Metrik tertarik otomatis dari Instagram dan Threads per postingan")}</div>
        </div>
        {runs.length > 1 && <div style={{ width: 178 }}><Select size="sm" value={sort} onChange={setSort} options={SORTS} /></div>}
      </div>

      {runs.length === 0 ? (
        <div style={{ fontFamily: FRk, fontSize: 12.5, color: "var(--ink-400)", lineHeight: 1.5, background: "rgba(140,144,158,.07)", borderRadius: 12, padding: "14px 16px" }}>
          {t("Belum ada konten terbit pada rentang waktu ini.")}
        </div>
      ) : isMobile ? (
        /* mobile: stacked rows, metrics inline below the title */
        <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
          {rows.map((r) => (
            <RowShell key={r.id} r={r}>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
                <ContentCell r={r} />
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap", paddingLeft: 46 }}>
                  {r.hasMetrics
                    ? METRIC_COLS.map(({ k, label, icon }) => <MetricInline key={k} icon={icon(13)} v={metricOf(r, k)} title={label} />)
                    : <span style={{ fontFamily: FRk, fontSize: 11.5, color: "var(--ink-300)" }}>{pendingText(r)}</span>}
                </div>
              </div>
            </RowShell>
          ))}
          <ShowAllBtn sorted={sorted} showAll={showAll} setShowAll={setShowAll} />
        </div>
      ) : (
        /* desktop: report table with aligned metric columns */
        <div>
          <div style={{ display: "grid", gridTemplateColumns: gridCols, gap: 0, padding: "0 13px 9px", alignItems: "end" }}>
            <span style={{ fontFamily: FRk, fontSize: 10.5, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--ink-400)" }}>{t("Konten")}</span>
            {METRIC_COLS.map(({ k, label, icon }) => (
              <span key={k} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3, color: "var(--ink-300)" }}>
                {icon(14)}
                <span style={{ fontFamily: FRk, fontSize: 9.5, fontWeight: 700, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--ink-400)" }}>{label}</span>
              </span>
            ))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {rows.map((r) => (
              <RowShell key={r.id} r={r} grid={gridCols}>
                <ContentCell r={r} />
                {r.hasMetrics
                  ? METRIC_COLS.map(({ k }) => {
                      const v = metricOf(r, k);
                      return <span key={k} style={{ textAlign: "center", fontFamily: FRk, fontSize: 13, fontWeight: 700, color: v == null ? "var(--ink-200)" : "var(--ink-800)", fontVariantNumeric: "tabular-nums", alignSelf: "center" }}>{v == null ? "·" : fmtCompact(v)}</span>;
                    })
                  : <span style={{ gridColumn: "2 / span 6", textAlign: "center", alignSelf: "center", fontFamily: FRk, fontSize: 11.5, color: "var(--ink-300)" }}>{pendingText(r)}</span>}
              </RowShell>
            ))}
          </div>
          <ShowAllBtn sorted={sorted} showAll={showAll} setShowAll={setShowAll} />
        </div>
      )}
    </Panel>
  );
}

// Row container: link to the IG post when available, hover affordance either way.
function RowShell({ r, grid, children }) {
  const base = grid
    ? { display: "grid", gridTemplateColumns: grid, gap: 0, alignItems: "center", padding: "10px 13px", border: "1px solid var(--line)", borderRadius: 13, background: "var(--surface)", transition: "box-shadow .14s, border-color .14s" }
    : { display: "flex", alignItems: "center", gap: 12, padding: "11px 13px", border: "1px solid var(--line)", borderRadius: 13, background: "var(--surface)", transition: "box-shadow .14s, border-color .14s" };
  const hover = {
    onMouseEnter: (e) => { e.currentTarget.style.boxShadow = "var(--shadow-md)"; e.currentTarget.style.borderColor = "var(--primary-200)"; },
    onMouseLeave: (e) => { e.currentTarget.style.boxShadow = "none"; e.currentTarget.style.borderColor = "var(--line)"; },
  };
  return r.link
    ? <a href={`https://${r.link}`} target="_blank" rel="noreferrer" title={t("Buka postingan")} {...hover} style={{ ...base, textDecoration: "none", cursor: "pointer" }}>{children}</a>
    : <div {...hover} style={base}>{children}</div>;
}

function ShowAllBtn({ sorted, showAll, setShowAll }) {
  if (sorted.length <= 10) return null;
  return (
    <button onClick={() => setShowAll(v => !v)} style={{ width: "100%", background: "transparent", border: "none", cursor: "pointer", fontFamily: FRk, fontSize: 12.5, fontWeight: 600, color: "var(--ink-400)", padding: "10px 0 2px", display: "flex", alignItems: "center", gap: 6, justifyContent: "center" }}>
      {showAll ? t("Tampilkan lebih sedikit") : t("Tampilkan semua ({0})", [sorted.length])}
      <Icons.chevDown size={14} style={{ transform: showAll ? "rotate(180deg)" : "none", transition: "transform .15s" }} />
    </button>
  );
}
