/* Pure helpers for the dashboard: formatting, time zones, threshold maths, status rules.
   No DOM access here, so it can be checked from Node (test/ui/lib-check.mjs). */

export const TZ_ET = "America/New_York";
export const TZ_MU = "Asia/Muscat";
export const FRESH_AMBER_S = 60; // FR-8.3 / PRD 5.3
export const FRESH_RED_S = 300;
export const POLL_LIVE_S = 90; // server poll older than this = DELAYED

/* ---------------------------------------------------------------- time */
const dtfCache = new Map();
function dtf(tz, opts) {
  const key = tz + "|" + Object.keys(opts).map((k) => k + opts[k]).join(",");
  let f = dtfCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", ...opts });
    dtfCache.set(key, f);
  }
  return f;
}
export function hm(ms, tz, sec) {
  const o = { hour: "2-digit", minute: "2-digit" };
  if (sec) o.second = "2-digit";
  return dtf(tz, o).format(ms);
}
export function dateKey(ms, tz) {
  const p = parts(ms, tz);
  return p.year + "-" + p.month + "-" + p.day;
}
export function parts(ms, tz) {
  const out = {};
  for (const p of dtf(tz, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" }).formatToParts(ms)) out[p.type] = p.value;
  return out;
}
/** "10:42 ET / 19:42 Muscat" (FR-1.6). Adds "+1" when Muscat is already on the next calendar day. */
export function both(ms, sec) {
  if (!Number.isFinite(ms)) return "n/a";
  const nextDay = dateKey(ms, TZ_MU) !== dateKey(ms, TZ_ET);
  return hm(ms, TZ_ET, sec) + " ET / " + hm(ms, TZ_MU, sec) + (nextDay ? "+1" : "") + " Muscat";
}
export function bothWithDate(ms, sec) {
  if (!Number.isFinite(ms)) return "n/a";
  return dateKey(ms, TZ_ET) + " " + both(ms, sec);
}
/** Epoch ms of a New York wall-clock time on a YYYY-MM-DD date (handles the clock change). */
export function etWallToMs(date, h, m) {
  const [y, mo, d] = date.split("-").map(Number);
  const target = Date.UTC(y, mo - 1, d, h, m, 0);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const p = parts(guess, TZ_ET);
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    guess = target - (wall - Math.floor(guess / 1000) * 1000);
  }
  return guess;
}
export function ageText(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + " s";
  if (sec < 3600) return Math.floor(sec / 60) + " min" + (sec % 60 ? " " + (sec % 60) + " s" : "");
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h < 48) return h + " h" + (m ? " " + m + " min" : "");
  return Math.floor(h / 24) + " d";
}
export function countdownText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 90) return s + " s";
  if (s < 3600) return Math.floor(s / 60) + " min " + (s % 60) + " s";
  return Math.floor(s / 3600) + " h " + Math.floor((s % 3600) / 60) + " min";
}

/* ---------------------------------------------------------------- market clock (FR-1.7) */
/** Uses the server's `market` object when present, else estimates from New York clock time (holidays unknown). */
export function marketClock(nowMs, serverMarket, todayDate) {
  if (serverMarket && typeof serverMarket.status === "string") {
    const open = serverMarket.status === "OPEN" || serverMarket.status === "EARLY_CLOSE";
    return {
      open,
      status: serverMarket.status,
      reason: serverMarket.reason || "",
      nextMs: open ? serverMarket.closesMs ?? serverMarket.nextCloseMs : serverMarket.opensMs ?? serverMarket.nextOpenMs,
      nextKind: open ? "close" : "open",
      estimated: false,
    };
  }
  const p = parts(nowMs, TZ_ET);
  const wd = p.weekday; // Mon..Sun
  const weekday = !(wd === "Sat" || wd === "Sun");
  const date = p.year + "-" + p.month + "-" + p.day;
  const openMs = etWallToMs(date, 9, 30), closeMs = etWallToMs(date, 16, 0);
  if (weekday && nowMs >= openMs && nowMs < closeMs) return { open: true, status: "OPEN", reason: "", nextMs: closeMs, nextKind: "close", estimated: true };
  // next weekday open
  let d = date, next = openMs;
  if (!(weekday && nowMs < openMs)) {
    let t = Date.UTC(+p.year, +p.month - 1, +p.day, 12);
    for (let i = 0; i < 5; i++) {
      t += 86400000;
      const q = parts(t, TZ_ET);
      if (q.weekday !== "Sat" && q.weekday !== "Sun") { d = q.year + "-" + q.month + "-" + q.day; break; }
    }
    next = etWallToMs(d, 9, 30);
  }
  const reason = !weekday ? "weekend" : nowMs < openMs ? "before the open" : "after the close";
  return { open: false, status: "CLOSED", reason, nextMs: next, nextKind: "open", estimated: true };
}

/** FR-8.2 data status. Only meaningful while the market is open. */
export function dataStatus(nowMs, lastPollMs, marketOpen) {
  if (lastPollMs === null || lastPollMs === undefined) return { key: "NODATA", label: "NO DATA", icon: "⛔", ageS: null };
  const ageS = Math.max(0, (nowMs - lastPollMs) / 1000);
  if (!marketOpen) return { key: "IDLE", label: "IDLE (market closed)", icon: "○", ageS };
  if (ageS <= POLL_LIVE_S) return { key: "LIVE", label: "LIVE", icon: "●", ageS };
  return { key: "DELAYED", label: "DELAYED", icon: "⏱", ageS };
}

/* ---------------------------------------------------------------- numbers */
export const money = (n) => (Number.isFinite(n) ? n.toFixed(Math.abs(n) < 1 ? 4 : 2) : "n/a");
export function signed(n, d = 2) {
  if (!Number.isFinite(n)) return "n/a";
  return (n >= 0 ? "+" : "−") + Math.abs(n).toFixed(d);
}
export function pctOf(v, base, d = 2) {
  if (!Number.isFinite(v) || !Number.isFinite(base) || base === 0) return "n/a";
  return signed(((v - base) / base) * 100, d) + "%";
}
export function compact(n) {
  if (!Number.isFinite(n)) return "n/a";
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e4) return (n / 1e3).toFixed(1) + "K";
  return Math.round(n).toLocaleString("en-US");
}
/** Parses what a person types: "$148.5", "7,5%", "-3". Returns NaN when it is not a plain number. */
export function parseNum(s) {
  if (typeof s !== "string") return NaN;
  const t = s.trim().replace(/[$%\s]/g, "").replace(/,/g, ".").replace(/−/g, "-");
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return NaN;
  return Number(t);
}

/* ---------------------------------------------------------------- thresholds */
export function resolveThreshold(t, prev) {
  if (!t) return undefined;
  if (t.mode === "dollar") return t.value;
  return Number.isFinite(prev) && prev > 0 ? prev * (1 + t.value / 100) : undefined;
}
export function crossedBy(rule, price, last) {
  if (!Number.isFinite(price) || !Number.isFinite(last)) return false;
  return rule === "HIGH" ? last >= price : last <= price;
}
export function thresholdText(t, prev) {
  const p = resolveThreshold(t, prev);
  if (p === undefined) return t.mode === "percent" ? signed(t.value, 2) + "% (needs Previous Close)" : "n/a";
  return "$" + money(p) + " (" + pctOf(p, prev, 1) + ")";
}
export function volumeText(v) {
  if (!v) return "not set";
  return v.mode === "multiple" ? v.value + "x usual" : compact(v.value) + " shares";
}

/* ---------------------------------------------------------------- per-stock view model */
/** pollFresh: the server polled recently, so an old trade means the stock is not trading on IEX (quiet), not that data is stuck. */
export function freshness(ageS, marketOpen, offline, pollFresh) {
  if (!Number.isFinite(ageS)) return "none";
  if (offline) return "offline";
  if (!marketOpen) return "closed";
  if (pollFresh && ageS > FRESH_AMBER_S) return "quiet";
  return ageS > FRESH_RED_S ? "red" : ageS > FRESH_AMBER_S ? "amber" : "fresh";
}
export const FRESH_LABEL = {
  fresh: "● FRESH",
  amber: "⏱ SLOW (over 60 s)",
  red: "⛔ STALE (over 5 min)",
  quiet: "◌ No IEX trade for",
  closed: "○ MARKET CLOSED",
  offline: "⛔ NOT LIVE (no connection)",
  none: "— NO TRADE",
};

const ACTIVE = new Set(["TRIGGERED", "REPEATING"]);
export const isActiveRule = (r) => ACTIVE.has(r.state);
/** How a rule is named on screen. */
export const ruleLabel = (r) => ({ HIGH52: "52W HIGH", LOW52: "52W LOW", FAST: "Fast move", MA50: "50-day avg", MA200: "200-day avg", BOUGHT: "Bought price" })[r] || r;

const arrowPct = (p) => (p >= 0 ? "▲" : "▼") + Math.abs(p).toFixed(1) + "%";
/** The one coloured line at the top of a card (design step 7), or null when nothing needs attention.
    Red = an alert to acknowledge (newest first); amber is kept for later warnings (split). */
export function attentionLine(vm, nowMs) {
  const act = (vm.active || []).slice().sort((a, b) => (b.t0Ms || 0) - (a.t0Ms || 0));
  if (act.length) {
    const r = act[0];
    const thr = r.thresholdAtT0, v = r.t0Value;
    let title;
    if (r.rule === "FAST") title = "Fast move " + (thr > 0 && Number.isFinite(v) ? arrowPct((v / thr - 1) * 100) : "") + (vm.fast ? " within " + vm.fast.minutes + " min" : "");
    else if (r.rule === "MA50" || r.rule === "MA200") title = "Crossed " + (v < thr ? "below" : "above") + " the " + (r.rule === "MA50" ? "50" : "200") + "-day average";
    else if (r.rule === "BOUGHT") title = "Crossed " + (v < thr ? "below" : "above") + " your bought price $" + money(thr);
    else if (r.rule === "VOLUME") title = "Volume alert";
    else if (r.rule === "HIGH52" || r.rule === "LOW52") title = "New 52-week " + (r.rule === "HIGH52" ? "high" : "low");
    else title = r.rule + " $" + money(thr) + " crossed";
    const more = act.length > 1 ? "and " + (act.length - 1) + " more alert" + (act.length > 2 ? "s" : "") : "";
    return { tone: "red", title: title.trim(), sub: more };
  }
  const sp = vm.split;
  if (sp && !vm.splitDone) {
    const planned = sameSplit(vm.stock?.splitPlan, sp);
    const lv = splitRows(vm.stock || {}, sp);
    const sub = planned ? "Your levels adjust before the open that day" : lv.length ? "Your " + lv.map((r) => r.label).join(" and ") + " will be wrong after it" : "Your levels are in % or x usual: no change needed";
    return { tone: "amber", title: "Split " + splitRatio(sp) + " on " + dayLabel(sp.exDate), sub, review: lv.length > 0 };
  }
  return null;
}

/* ------------------------------------------------------------ split warning (design step 7) */
export const splitRatio = (s) => +Number(s.newRate).toFixed(4) + "-for-" + +Number(s.oldRate).toFixed(4);
export const sameSplit = (a, b) => !!a && !!b && a.exDate === b.exDate && a.oldRate === b.oldRate && a.newRate === b.newRate;
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Day chart geometry: points over the 09:30-16:00 ET session, y from the prices and Prev Close. Null when there is too little. */
export function dayChartModel(points, last, lastT, prev, date, w = 100, hgt = 32) {
  const pts = (points || []).filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]);
  if (Number.isFinite(last) && Number.isFinite(lastT) && (!pts.length || lastT >= pts[pts.length - 1][0])) pts.push([lastT, last]);
  if (pts.length < 2 || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return null;
  const t0 = etWallToMs(date, 9, 30), t1 = etWallToMs(date, 16, 0);
  const ys = pts.map((p) => p[1]).concat(Number.isFinite(prev) ? [prev] : []);
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (hi - lo < 1e-9) { lo -= 0.5; hi += 0.5; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const X = (t) => Math.max(0, Math.min(w, ((t - t0) / (t1 - t0)) * w));
  const Y = (p) => hgt - ((p - lo) / (hi - lo)) * hgt;
  const r = (n) => Math.round(n * 10) / 10;
  return {
    path: pts.map((p, i) => (i ? "L" : "M") + r(X(p[0])) + " " + r(Y(p[1]))).join(" "),
    base: Number.isFinite(prev) ? r(Y(prev)) : null,
    up: Number.isFinite(prev) ? pts[pts.length - 1][1] >= prev : null,
  };
}
/** 30-day candlestick geometry. days: [[date,o,h,l,c], ...] oldest first; cur: today's {date,o,h,l,c} (added when newer);
    buy: optional bought price, always kept inside the chart. Box W x H with plot from x0..x1, y0..y1. Null when fewer than 2 candles. */
export function candleModel(days, cur, buy, box = { W: 340, H: 128, x0: 6, x1: 296, y0: 6, y1: 113 }) {
  const ok = (d) => Array.isArray(d) && d.length >= 5 && [1, 2, 3, 4].every((i) => Number.isFinite(d[i]) && d[i] > 0);
  const bars = (days || []).filter(ok).map((d) => ({ date: d[0], o: d[1], h: d[2], l: d[3], c: d[4] }));
  const last = bars[bars.length - 1];
  if (cur && Number.isFinite(cur.o) && Number.isFinite(cur.c) && (!last || String(cur.date) > String(last.date))) {
    const h = Math.max(cur.o, cur.c, Number.isFinite(cur.h) ? cur.h : -Infinity), l = Math.min(cur.o, cur.c, Number.isFinite(cur.l) ? cur.l : Infinity);
    bars.push({ date: cur.date, o: cur.o, h, l, c: cur.c, live: true });
  }
  if (bars.length > 30) bars.splice(0, bars.length - 30);
  if (bars.length < 2) return null;
  const hasBuy = Number.isFinite(buy) && buy > 0;
  let hi0 = Math.max(...bars.map((b) => b.h)), lo0 = Math.min(...bars.map((b) => b.l));
  if (hasBuy) { hi0 = Math.max(hi0, buy); lo0 = Math.min(lo0, buy); }
  if (hi0 - lo0 < 1e-9) { hi0 += 0.5; lo0 -= 0.5; }
  const pad = (hi0 - lo0) * 0.06, hi = hi0 + pad, lo = lo0 - pad;
  const Y = (p) => box.y0 + ((hi - p) / (hi - lo)) * (box.y1 - box.y0);
  const step = (box.x1 - box.x0) / 30, bw = Math.max(2.5, step * 0.62);
  const off = 30 - bars.length; // fewer than 30 days: candles sit on the right, today at the edge
  const r = (n) => Math.round(n * 10) / 10;
  const candles = bars.map((b, i) => {
    const x = box.x0 + step * (off + i) + step / 2;
    return { x: r(x), w: r(bw), up: b.c >= b.o, yh: r(Y(b.h)), yl: r(Y(b.l)), yt: r(Y(Math.max(b.o, b.c))), hgt: r(Math.max(1.2, Math.abs(Y(b.o) - Y(b.c)))), live: !!b.live, date: b.date };
  });
  const grid = [0, 1, 2].map((k) => { const p = lo0 + ((hi0 - lo0) * k) / 2; return { p, y: r(Y(p)) }; });
  const buyY = hasBuy ? r(Y(buy)) : null;
  return { candles, grid: grid.map((g) => ({ ...g, label: buyY === null || Math.abs(g.y - buyY) > 14 })), buyY, first: bars[0].date, mid: bars[Math.floor(bars.length / 2)].date, lastLive: !!bars[bars.length - 1].live, upDays: bars.filter((b) => b.c >= b.o).length, n: bars.length };
}
/**
 * Σ WLX: the user's own equal-weight index of the stocks marked "count in WLX" (display only, no amounts).
 * Today: the average of each member's move against its Prev Close. History: the average daily close-to-close move
 * over the stored official daily bars, chained from 100, plus today's live step at the end.
 */
/** SPY's move for the same session the index shows: live (last vs Prev Close), else the last two official closes. */
export function spyMove(spy, marketOpen) {
  if (!spy) return NaN;
  if (Number.isFinite(spy.last?.p) && spy.prev?.close > 0) return (spy.last.p / spy.prev.close - 1) * 100;
  if (marketOpen) return NaN;
  const d = (spy.w52?.days || []).filter((x) => Array.isArray(x) && x[4] > 0);
  return d.length >= 2 ? (d[d.length - 1][4] / d[d.length - 2][4] - 1) * 100 : NaN;
}
/** spy (optional): { days: [[date,o,h,l,c]...], pct } drawn as a grey comparison line, also from 100. */
export function wlxModel(vms, marketOpen, box = { W: 340, H: 150, x0: 6, x1: 296, y0: 14, y1: 128 }, spy) {
  const all = vms || [];
  const members = all.filter((v) => v.inIndex !== false);
  const left = all.filter((v) => v.inIndex === false).map((v) => v.sym);
  const rows = [];
  for (const v of members) {
    const splitToday = !!v.split && !!v.date && v.split.exDate === v.date;
    const pct = Number.isFinite(v.changePct) && !splitToday ? v.changePct : NaN;
    const quiet = marketOpen && (v.fresh === "none" || v.fresh === "offline" || (Number.isFinite(v.ageS) && v.ageS > FRESH_RED_S));
    rows.push({ sym: v.sym, pct, quiet, split: splitToday });
  }
  const live = rows.filter((r) => Number.isFinite(r.pct));
  const n = live.length;
  const todayPct = n ? live.reduce((a, r) => a + r.pct, 0) / n : NaN;
  for (const r of rows) r.share = Number.isFinite(r.pct) && n ? r.pct / n : NaN;
  rows.sort((a, b) => (Number.isFinite(b.pct) ? b.pct : -Infinity) - (Number.isFinite(a.pct) ? a.pct : -Infinity));
  // history: one close per member per date, from the official daily bars
  const closes = new Map(); const dates = new Set();
  for (const v of members) {
    const m = new Map();
    for (const d of v.days || []) if (Array.isArray(d) && typeof d[0] === "string" && Number.isFinite(d[4]) && d[4] > 0) { m.set(d[0], d[4]); dates.add(d[0]); }
    closes.set(v.sym, m);
  }
  const ds = [...dates].sort().slice(-30);
  const pts = ds.length ? [{ date: ds[0], v: 100 }] : [];
  for (let i = 1; i < ds.length; i++) {
    const rs = [];
    for (const m of closes.values()) { const a = m.get(ds[i - 1]), b = m.get(ds[i]); if (a && b) rs.push(b / a - 1); }
    const avg = rs.length ? rs.reduce((x, y) => x + y, 0) / rs.length : 0;
    pts.push({ date: ds[i], v: pts[i - 1].v * (1 + avg) });
  }
  const today = members.map((v) => v.date).filter(Boolean).sort().pop();
  if (Number.isFinite(todayPct) && today && (!pts.length || today > pts[pts.length - 1].date)) {
    if (!pts.length) pts.push({ date: "", v: 100 });
    pts.push({ date: today, v: pts[pts.length - 1].v * (1 + todayPct / 100), live: true });
  }
  const level = pts.length ? pts[pts.length - 1].v : NaN;
  // The same move in index points: level now minus level before the move; each stock's part adds up to it.
  const before = level / (1 + todayPct / 100), todayPts = level - before;
  for (const r of rows) r.points = (r.share / 100) * before;
  // SPY on the same dates, from 100 on the first date (left out when it lacks that date)
  let spyPts = null;
  if (spy && pts.length >= 2) {
    const sc = new Map();
    for (const d of spy.days || []) if (Array.isArray(d) && typeof d[0] === "string" && d[4] > 0) sc.set(d[0], d[4]);
    const base = sc.get(pts[0].date);
    if (base) {
      spyPts = [];
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.live) { if (Number.isFinite(spy.pct) && spyPts.length) spyPts.push({ i, v: spyPts[spyPts.length - 1].v * (1 + spy.pct / 100) }); }
        else if (sc.has(p.date)) spyPts.push({ i, v: (100 * sc.get(p.date)) / base });
      }
      if (spyPts.length < 2) spyPts = null;
    }
  }
  const spyLevel = spyPts ? spyPts[spyPts.length - 1].v : NaN;
  let chart = null;
  if (pts.length >= 2) {
    const allV = pts.map((p) => p.v).concat(spyPts ? spyPts.map((p) => p.v) : []);
    let hi = Math.max(100, ...allV), lo = Math.min(100, ...allV);
    if (hi - lo < 1e-9) { hi += 0.5; lo -= 0.5; }
    const pad = (hi - lo) * 0.06; hi += pad; lo -= pad;
    const Y = (p) => box.y0 + ((hi - p) / (hi - lo)) * (box.y1 - box.y0);
    // 30 stored days plus the current session make 31 points: widen the scale, never stack two points
    const step = (box.x1 - box.x0) / Math.max(29, pts.length - 1), off = Math.max(0, 30 - pts.length);
    const rr = (x) => Math.round(x * 10) / 10;
    const xy = pts.map((p, i) => [rr(box.x0 + step * (off + i)), rr(Y(p.v))]);
    const y100 = rr(Y(100));
    const ext = [hi - pad, lo + pad].map((p) => ({ p, y: rr(Y(p)) })).filter((g) => Math.abs(g.y - y100) > 12 && Math.abs(g.y - xy[xy.length - 1][1]) > 14);
    const spyPath = spyPts ? spyPts.map((q, k) => (k ? "L" : "M") + rr(box.x0 + step * (off + q.i)) + " " + rr(Y(q.v))).join(" ") : "";
    chart = { spyPath, path: xy.map((q, i) => (i ? "L" : "M") + q[0] + " " + q[1]).join(" "), end: xy[xy.length - 1], y100, labels: ext, first: pts[0].date || pts[1].date, mid: pts[Math.floor(pts.length / 2)].date, last: pts[pts.length - 1].date, lastLive: !!pts[pts.length - 1].live, up: level >= 100 };
  }
  return { members: members.length, counted: n, left, rows, todayPct, todayPts, level, chart, spyPct: spy ? spy.pct : NaN, spyLevel, upCount: live.filter((r) => r.pct > 0).length, quietCount: rows.filter((r) => r.quiet).length };
}
/** "Mon 30 Nov" from YYYY-MM-DD. */
export function dayLabel(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || "");
  if (!m) return String(d || "");
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return DOW[t.getUTCDay()] + " " + t.getUTCDate() + " " + MON[t.getUTCMonth()];
}
/** The next cash dividend within 14 days (ex-date on or after `today`), as one plain line, or null. Display only. */
export function dividendNote(divs, today, last) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today || "")) return null;
  const lim = new Date(Date.parse(today + "T12:00:00Z") + 14 * 86400000).toISOString().slice(0, 10);
  const d = (Array.isArray(divs) ? divs : []).filter((x) => x && x.rate > 0 && x.exDate >= today && x.exDate <= lim).sort((a, b) => (a.exDate < b.exDate ? -1 : 1))[0];
  if (!d) return null;
  const amt = "$" + (d.rate >= 1 ? d.rate.toFixed(2) : d.rate.toFixed(4).replace(/0{1,2}$/, "")) + " a share" + (Number.isFinite(last) && last > 0 ? " (" + ((d.rate / last) * 100).toFixed(1) + "%)" : "") + (d.special ? ", special" : "");
  const isToday = d.exDate === today;
  return { today: isToday, text: isToday ? "Ex-dividend today: " + amt + ". The price drops by about this, not news." : "Ex-dividend " + dayLabel(d.exDate) + ": " + amt + ". The price drops by about this that day." };
}
/** The next split on or after `today` from the market state, or null. */
export function upcomingSplit(splits, today) {
  return (Array.isArray(splits) ? splits : []).filter((s) => s && s.exDate >= today).sort((a, b) => (a.exDate < b.exDate ? -1 : 1))[0] || null;
}
const rp = (p) => (p >= 1 ? Math.round(p * 100) / 100 : Math.round(p * 10000) / 10000);
/** Rows of the Review sheet: the levels a split changes (dollar LOW / HIGH, shares volume), old and new. Same maths as src/core/splits.ts. */
export function splitRows(stock, s) {
  const f = s.newRate / s.oldRate, out = [];
  if (stock.low?.mode === "dollar") out.push({ label: "LOW", from: "$" + money(stock.low.value), to: "$" + money(rp(stock.low.value / f)) });
  if (stock.high?.mode === "dollar") out.push({ label: "HIGH", from: "$" + money(stock.high.value), to: "$" + money(rp(stock.high.value / f)) });
  if (stock.volume?.mode === "absolute") out.push({ label: "Volume", from: Math.round(stock.volume.value).toLocaleString("en-US"), to: Math.max(1, Math.round(stock.volume.value * f)).toLocaleString("en-US") });
  return out;
}
/** One plain sentence on what the split does to prices. */
export const splitSentence = (s) => {
  const f = s.newRate / s.oldRate;
  return splitRatio(s) + " on " + dayLabel(s.exDate) + ": " + (f > 1 ? "each share becomes " + +f.toFixed(4) + ", so prices divide by " + +f.toFixed(4) + "." : "every " + +(1 / f).toFixed(4) + " shares become 1, so prices multiply by " + +(1 / f).toFixed(4) + ".");
};

/** Short labels of the "More alerts" that are on, for the folded form line and the card. */
export function moreOn(s) {
  const on = [];
  if (s.range52) on.push("52W");
  if (s.fast) on.push("Fast " + s.fast.pct + "%/" + s.fast.minutes + "m");
  if (s.averages) on.push("Avg");
  if (s.news) on.push("News");
  return on;
}
export const FAST_MINUTES = [5, 10, 15, 30];

/** 52-week range bar: position 0..100 of the last price, or null. "Range since listing" when under a year of history. */
export function range52Model(w52, last) {
  if (!w52 || !(w52.high > 0) || !(w52.low > 0) || w52.high < w52.low) return null;
  const span = w52.high - w52.low;
  const pos = Number.isFinite(last) ? (span > 0 ? Math.max(0, Math.min(100, ((last - w52.low) / span) * 100)) : 50) : null;
  const at = (v) => (Number.isFinite(v) && span > 0 && v >= w52.low && v <= w52.high ? ((v - w52.low) / span) * 100 : null);
  return { low: w52.low, high: w52.high, lowDate: w52.lowDate, highDate: w52.highDate, pos, short: (w52.sessions || 0) < 240, beyond: Number.isFinite(last) && (last > w52.high || last < w52.low), ma50: at(w52.ma50), ma200: at(w52.ma200) };
}
/** Sentence under the 52-week switch in the form. */
export function range52Sentence(on, w52) {
  if (!on) return "No 52-week alert";
  const m = range52Model(w52);
  if (!m) return "Alert when the price passes the 52-week high or low. The levels are loaded from the official daily prices within a few minutes.";
  return "Alert when the price goes above the 52-week high $" + money(m.high) + " or below the 52-week low $" + money(m.low) + (m.short ? " (less than a year of history)" : "");
}

/** Builds everything the screen needs for one stock, from /api/state data. */
export function buildVM(stock, market, rules, settings, nowMs, marketOpen, flags = {}) {
  const prev = market?.prev?.close;
  const last = market?.last?.p;
  const lastT = market?.last?.t;
  const hi = stock.high, lo = stock.low;
  const hiP = resolveThreshold(hi, prev), loP = resolveThreshold(lo, prev);
  const mine = (rules || []).filter((r) => r.symbol === stock.symbol);
  const active = mine.filter(isActiveRule);
  const acked = mine.filter((r) => r.state === "ACKNOWLEDGED");
  const atClose = mine.filter((r) => r.state === "UNACKNOWLEDGED_AT_CLOSE");
  const paused = !!stock.paused || stock.enabled === false || !!flags.pausedAll;
  const muted = Number.isFinite(stock.mutedUntilMs) && stock.mutedUntilMs > nowMs;
  const ageS = Number.isFinite(lastT) ? Math.max(0, (nowMs - lastT) / 1000) : NaN;

  // nearest threshold
  let nearest = null;
  for (const [which, p] of [["HIGH", hiP], ["LOW", loP]]) {
    if (p === undefined || !Number.isFinite(last)) continue;
    const dist = which === "HIGH" ? p - last : last - p; // negative = already beyond
    if (!nearest || Math.abs(dist) < Math.abs(nearest.dist)) nearest = { which, price: p, dist, pct: (dist / last) * 100 };
  }
  // NEAR: within nearPct of the way from Previous Close to a threshold (FR-8.3)
  let near = false;
  if (nearest && Number.isFinite(prev)) {
    const span = Math.abs(nearest.price - prev);
    if (span > 0 && nearest.dist >= 0 && nearest.dist / span <= (settings?.nearPct ?? 20) / 100) near = true;
  }
  let status;
  const noData = !market || !Number.isFinite(last);
  if (active.length) status = "CROSSED";
  else if (paused) status = "PAUSED";
  else if (muted) status = "MUTED";
  else if (market?.baseline?.status === "BUILDING" && stock.volume) status = "BUILDING";
  else if (market?.baseline?.status === "NO_BASELINE" && stock.volume) status = "NOBASELINE";
  else if (noData) status = "NODATA";
  else if (acked.length) status = "ACK";
  else if (near) status = "NEAR";
  else status = "OK";

  const fr = freshness(ageS, marketOpen, flags.offline, flags.pollFresh);
  return {
    sym: stock.symbol, name: typeof stock.name === "string" ? stock.name : "", stock, status, near, inIndex: !stock.wlxOut, days: market?.w52?.days, bought: Number.isFinite(stock.boughtPrice) && stock.boughtPrice > 0 ? stock.boughtPrice : undefined, dayPrices: market?.dayPrices, date: market?.date, sessionDate: flags.lastSession ? market?.date : undefined, muted, paused, pausedAll: !!flags.pausedAll, notes: stock.notes || "",
    last, lastT, ageS, fresh: fr, prev, open: market?.open, dayHigh: market?.dayHigh, dayLow: market?.dayLow, cumVolume: market?.cumVolume,
    high: hi, low: lo, hiP, loP, vol: stock.volume, range52: !!stock.range52, w52: market?.w52,
    fast: stock.fast, averages: !!stock.averages, news: !!stock.news, split: upcomingSplit(market?.splits, market?.date || ""), dividends: market?.dividends,
    splitDone: (() => { const u = upcomingSplit(market?.splits, market?.date || ""); return !!u && (flags.splitDone || []).includes(stock.symbol + ":" + u.exDate); })(), volAvgMultiple: market?.baseline?.multiple, baseline: market?.baseline,
    changeAbs: Number.isFinite(last) && Number.isFinite(prev) ? last - prev : NaN,
    changePct: Number.isFinite(last) && Number.isFinite(prev) && prev !== 0 ? ((last - prev) / prev) * 100 : NaN,
    nearest, active, acked, atClose,
    ackMs: acked.reduce((m, r) => Math.max(m, r.ackMs || 0), 0) || undefined,
  };
}

/** Sort: crossed first, then stale, slow, NEAR, the rest (UX decision A). */
export function rank(vm) {
  if (vm.status === "CROSSED") return 0;
  if (vm.fresh === "red" || vm.fresh === "offline") return 1;
  if (vm.fresh === "amber") return 2;
  if (vm.status === "NEAR") return 3;
  if (vm.status === "NODATA") return 4;
  if (vm.status === "OK" || vm.status === "BUILDING") return 5;
  return 6;
}
export const sortVMs = (list) => list.slice().sort((a, b) => rank(a) - rank(b) || a.sym.localeCompare(b.sym));

/** Gauge positions 0..100 for P(revious), O(pen), L(ast) between LOW and HIGH; null if not drawable. */
export function gaugeModel(vm) {
  if (vm.loP === undefined || vm.hiP === undefined || vm.hiP <= vm.loP) return null;
  const span = vm.hiP - vm.loP;
  const pos = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, ((v - vm.loP) / span) * 100)) : null);
  return {
    p: pos(vm.prev), o: pos(vm.open), l: pos(vm.last),
    beyond: Number.isFinite(vm.last) && (vm.last <= vm.loP || vm.last >= vm.hiP),
  };
}

/** Briefing rows computed from the state: gap vs Previous Close, levels vs Opening. */
export function briefingRows(vms) {
  return vms
    .filter((v) => Number.isFinite(v.open) && Number.isFinite(v.prev))
    .map((v) => ({ ...v, gapPct: ((v.open - v.prev) / v.prev) * 100 }))
    .sort((a, b) => Math.abs(b.gapPct) - Math.abs(a.gapPct));
}

/** One-line plain text for a log detail object (shown with textContent). */
export function detailText(d) {
  if (d === null || d === undefined) return "";
  if (typeof d !== "object") return String(d).slice(0, 300);
  return Object.entries(d).map(([k, v]) => k + ": " + (typeof v === "object" ? JSON.stringify(v) : String(v))).join(" · ").slice(0, 400);
}

/* ---------------------------------------------------------------- edit-in-place maths (FR-8.5) */
/** Checks what was typed into the LOW/HIGH editor and builds the live preview. */
export function evalThreshold({ which, mode, text, prev, last, otherPrice }) {
  if (!text.trim()) return { state: "empty" };
  const n = parseNum(text);
  if (!Number.isFinite(n)) return { state: "error", err: "Type a number, for example 148.50." };
  let price, value = n;
  if (mode === "dollar") {
    if (n <= 0 || n > 1e6) return { state: "error", err: "A price must be above 0 and at most 1,000,000." };
    value = Number(n.toFixed(4));
    price = value;
  } else {
    if (n <= -100 || n > 1000) return { state: "error", err: "Percent must be above -100 and at most 1000." };
    if (!(prev > 0)) return { state: "error", err: "Previous Close is not known yet. Enter dollars instead." };
    value = Number(n.toFixed(4));
    price = prev * (1 + value / 100);
  }
  if (otherPrice !== undefined) {
    if (which === "high" && price <= otherPrice) return { state: "error", err: "HIGH must be above LOW ($" + money(otherPrice) + ")." };
    if (which === "low" && price >= otherPrice) return { state: "error", err: "LOW must be below HIGH ($" + money(otherPrice) + ")." };
  }
  const bits = ["= $" + money(price)];
  if (prev > 0) bits.push(pctOf(price, prev, 1) + " from Prev Close " + money(prev));
  if (Number.isFinite(last)) bits.push(pctOf(price, last, 1) + " from Last " + money(last));
  return { state: "ok", mode, value, price, crossed: crossedBy(which.toUpperCase(), price, last), preview: bits.join(" \u00b7 ") };
}
export function evalVolume({ mode, text, cum }) {
  if (!text.trim()) return { state: "empty" };
  const n = parseNum(text);
  if (!Number.isFinite(n)) return { state: "error", err: "Type a number." };
  if (mode === "multiple") {
    if (n <= 0 || n > 1000) return { state: "error", err: "The multiple must be above 0 and at most 1000." };
    return { state: "ok", mode, value: Number(n.toFixed(2)), preview: "= alert when IEX volume reaches " + n + "x the average at this time of day" };
  }
  if (!Number.isInteger(n) || n <= 0 || n > 1e12) return { state: "error", err: "Shares must be a whole number above 0." };
  const sofar = Number.isFinite(cum) ? " \u00b7 now " + compact(cum) + " (" + ((cum / n) * 100).toFixed(0) + "% of the way)" : "";
  return { state: "ok", mode, value: n, preview: "= alert at " + n.toLocaleString("en-US") + " IEX shares" + sofar };
}

/* ---------------------------------------------------------------- card stack (watchlist) */
export const DRAG_SLOP = 8; // px before the direction of a drag is decided
export const DRAG_STEP = 50; // px of sideways drag that changes the card

/** Keeps the symbol order frozen while the page is in use: stays as before, new symbols go last, removed ones drop out.
    `sortedSyms` is the urgency order, used only the first time (prev empty). */
export function stackOrder(prev, sortedSyms) {
  if (!prev || prev.length === 0) return sortedSyms.slice();
  const have = new Set(sortedSyms);
  const kept = prev.filter((s) => have.has(s));
  const seen = new Set(kept);
  return kept.concat(sortedSyms.filter((s) => !seen.has(s)));
}
/** Which symbol is in focus after the order changed. If the focused one was removed, the next neighbour (else the previous). */
export function focusAfter(prevOrder, newOrder, focus) {
  if (newOrder.length === 0) return "";
  if (newOrder.includes(focus)) return focus;
  const i = prevOrder.indexOf(focus);
  if (i < 0) return newOrder[0];
  for (let k = i + 1; k < prevOrder.length; k++) if (newOrder.includes(prevOrder[k])) return prevOrder[k];
  for (let k = i - 1; k >= 0; k--) if (newOrder.includes(prevOrder[k])) return prevOrder[k];
  return newOrder[0];
}
/** "h" for a mostly sideways drag, "v" for a mostly vertical one, null while still under the slop. */
export function dragAxis(dx, dy, slop = DRAG_SLOP) {
  if (Math.abs(dx) <= slop && Math.abs(dy) <= slop) return null;
  return Math.abs(dx) > Math.abs(dy) ? "h" : "v";
}
/** Pixels the front card follows the finger: free in the middle, a quarter of the drag past either end (no wrap-around). */
export function dragOffset(dx, i, n) {
  return (i <= 0 && dx > 0) || (i >= n - 1 && dx < 0) ? dx / 4 : dx;
}
/** Card index after the finger lifts. Drag left = next card. */
export function dragSettle(dx, i, n, step = DRAG_STEP) {
  if (dx <= -step) return Math.min(n - 1, i + 1);
  if (dx >= step) return Math.max(0, i - 1);
  return i;
}
/** Symbols that are CROSSED now but were not in `prevCrossed` (a Set, or null on the first look: nothing is new then). */
export function newlyCrossed(prevCrossed, vms) {
  if (!prevCrossed) return [];
  return vms.filter((v) => v.status === "CROSSED" && !prevCrossed.has(v.sym)).map((v) => v.sym);
}
/** True when there is at least one stock and every one has its alerts off. */
export const allAlertsOff = (vms) => vms.length > 0 && vms.every((v) => v.paused);

/* ---------------------------------------------------------------- one form to add and edit a stock */
const WHICH = { low: "LOW", high: "HIGH" };
/** Like evalThreshold, but a percent value is accepted when Prev Close is not known yet (a new stock): only its range is checked. */
export function evalThresholdLoose(o) {
  if (o.mode === "percent" && !(o.prev > 0)) {
    if (!o.text.trim()) return { state: "empty" };
    const n = parseNum(o.text);
    if (!Number.isFinite(n)) return { state: "error", err: "Type a number, for example -5." };
    if (n <= -100 || n > 1000) return { state: "error", err: "Percent must be above -100 and at most 1000." };
    return { state: "ok", mode: "percent", value: Number(n.toFixed(4)), price: undefined, crossed: false };
  }
  return evalThreshold(o);
}
/** A plain sentence for what a LOW or HIGH value will do. `r` is an "ok" result from evalThresholdLoose. */
export function thresholdSentence(which, r, prev) {
  const up = which === "high";
  if (r.price === undefined) return "Alert when the price " + (up ? "rises to " : "falls to ") + signed(r.value, 2) + "% from Prev Close (worked out each day)";
  const base = "Alert when the price " + (up ? "rises to $" : "falls to $") + money(r.price);
  if (!(prev > 0)) return base;
  const pct = ((r.price - prev) / prev) * 100;
  return base + " (" + Math.abs(pct).toFixed(1) + "% " + (pct >= 0 ? "above" : "below") + " Prev Close $" + money(prev) + ")" + (r.crossed ? ". The latest price is already beyond this, so saving alerts at once" : "");
}
export function volumeSentence(r, cum) {
  if (r.mode === "multiple") return "Alert when volume reaches " + r.value + "x the usual for this time of day";
  return "Alert when volume today reaches " + r.value.toLocaleString("en-US") + " shares" + (Number.isFinite(cum) ? " (now " + compact(cum) + ")" : "");
}
export const USUAL_VOLUME_NOTE = "The usual-volume average is built before the next open, so this alert starts on the next trading day.";
/** True when a "x usual" alert will not work today: the stock is new or its baseline is not OK. */
export const usualVolumeWaits = (editing, baseline) => !editing || baseline?.status !== "OK";

const SYMBOL_RE = /^[A-Z0-9]{1,5}([.-][A-Z0-9])?$/;
const sameTh = (a, b) => (!a && !b) || (!!a && !!b && a.mode === b.mode && a.value === b.value);
/** Checks the whole stock form and builds the request body.
    f = { editing, existing, symbol, on, low:{mode,text}, high:{mode,text}, vol:{mode,text}, notes, prev, last, cum }
    Returns { low, high, vol, err, field, body, changed } where low/high/vol are the per-field evaluations (for the preview lines). */
export function checkStockForm(f) {
  const prev = f.prev, last = f.last;
  const lowRaw = evalThresholdLoose({ which: "low", mode: f.low.mode, text: f.low.text, prev, last });
  const highRaw = evalThresholdLoose({ which: "high", mode: f.high.mode, text: f.high.text, prev, last });
  const low = lowRaw.state === "ok" && highRaw.state === "ok" && highRaw.price !== undefined ? evalThresholdLoose({ which: "low", mode: f.low.mode, text: f.low.text, prev, last, otherPrice: highRaw.price }) : lowRaw;
  const high = lowRaw.state === "ok" && highRaw.state === "ok" && lowRaw.price !== undefined ? evalThresholdLoose({ which: "high", mode: f.high.mode, text: f.high.text, prev, last, otherPrice: lowRaw.price }) : highRaw;
  const vol = evalVolume({ mode: f.vol.mode, text: f.vol.text, cum: NaN });
  const out = { low, high, vol, err: "", field: "", body: null, changed: false };
  const fail = (field, err) => { if (!out.err) { out.err = err; out.field = field; } };
  const symbol = (f.symbol || "").trim().toUpperCase();
  if (!f.editing && !SYMBOL_RE.test(symbol)) fail("symbol", "Symbol: 1 to 5 letters or digits, for example NVDA or BRK.B.");
  for (const [k, r] of [["low", low], ["high", high], ["vol", vol]]) if (r.state === "error") fail(k, (k === "vol" ? "Volume" : WHICH[k]) + ": " + r.err);
  // both are percent or both are dollars: compare the numbers even when Prev Close is unknown
  if (low.state === "ok" && high.state === "ok" && low.mode === high.mode && low.value >= high.value) fail("low", "LOW must be below HIGH.");
  const fastOn = !!f.fast?.on;
  const fastPct = Number(String(f.fast?.pct ?? "").replace(",", "."));
  const fastMin = Number(f.fast?.minutes);
  if (fastOn && !(fastPct >= 0.5 && fastPct <= 50)) fail("fast", "Fast move: type a percent between 0.5 and 50.");
  if (fastOn && !FAST_MINUTES.includes(fastMin)) fail("fast", "Fast move: choose 5, 10, 15 or 30 minutes.");
  // My holding: optional bought price (chart line; an alert only with its switch on)
  const bText = String(f.bought ?? "").trim().replace(",", ".").replace(/^\$/, "");
  const bought = bText === "" ? null : Number(bText);
  if (bought !== null && !(Number.isFinite(bought) && bought > 0 && bought <= 1e6)) fail("bought", "Bought price: type a price above 0, for example 0.65.");
  if (f.boughtAlert && bought === null) fail("bought", "Bought price: type your price to get its alert, or turn the alert off.");
  const boughtAlert = !!f.boughtAlert && bought !== null;
  if (low.state !== "ok" && high.state !== "ok" && vol.state !== "ok" && !f.range52 && !fastOn && !f.averages && !boughtAlert) fail("low", "Set at least one alert: LOW, HIGH, Volume, one of More alerts or the bought-price alert.");
  if (out.err) return out;
  const th = (r) => (r.state === "ok" ? { mode: r.mode, value: r.value } : null);
  const notes = (f.notes || "").trim();
  if (!f.editing) {
    const body = { symbol };
    if (low.state === "ok") body.low = th(low);
    if (high.state === "ok") body.high = th(high);
    if (vol.state === "ok") body.volume = th(vol);
    if (f.range52) body.range52 = true;
    if (fastOn) body.fast = { pct: fastPct, minutes: fastMin };
    if (f.averages) body.averages = true;
    if (f.news) body.news = true;
    if (notes) body.notes = notes;
    if (bought !== null) body.boughtPrice = bought;
    if (boughtAlert) body.boughtAlert = true;
    if (f.wlx === false) body.wlxOut = true;
    if (!f.on) body.paused = true;
    out.body = body; out.changed = true;
    return out;
  }
  const ex = f.existing || {};
  const body = {};
  for (const [key, r] of [["low", low], ["high", high], ["volume", vol]]) {
    const nv = th(r);
    if (!sameTh(nv, ex[key])) body[key] = nv; // null removes the alert
  }
  if (!!f.range52 !== !!ex.range52) body.range52 = !!f.range52;
  const nf = fastOn ? { pct: fastPct, minutes: fastMin } : null;
  if (JSON.stringify(nf) !== JSON.stringify(ex.fast || null)) body.fast = nf;
  if (!!f.averages !== !!ex.averages) body.averages = !!f.averages;
  if (!!f.news !== !!ex.news) body.news = !!f.news;
  if (notes !== (ex.notes || "")) body.notes = notes || null;
  if ((bought ?? null) !== (ex.boughtPrice ?? null)) body.boughtPrice = bought;
  if (boughtAlert !== !!ex.boughtAlert) body.boughtAlert = boughtAlert;
  if ((f.wlx === false) !== !!ex.wlxOut) body.wlxOut = f.wlx === false;
  if (f.on === !!ex.paused) body.paused = !f.on;
  out.body = body; out.changed = Object.keys(body).length > 0;
  return out;
}
