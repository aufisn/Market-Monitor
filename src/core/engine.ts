/**
 * Per-run orchestration used by the Worker (and by a Mac-mini host later).
 * One runTick = one poll. Nothing is held in memory between runs (FR-4.9).
 * Every port call is counted; optional work stops before 45 calls (PRD 1c).
 */
import { applyObservation, bump, closeActiveRules, emit, emitMany, fireAlerts, flush, freshState, newOut, putMany, reminderDue, ruleKey, sendDueReminders } from "./alerts";
import type { FireItem } from "./alerts";
import { baselineProgress, baselineWindow, buildBaseline, pickNextBaseline } from "./baseline";
import { calendarStatus, sessionFor } from "./calendar";
import type { Session } from "./calendar";
import { EOD_AFTER_CLOSE_MS, EOD_FINAL_AFTER_CLOSE_MS, EOD_PARTIAL_AFTER_CLOSE_MS, buildEodStocks, chunkEod, eodWindow, hasOfficialToday } from "./eod";
import { gapWindow, scanGap } from "./gapscan";
import type { GapRule } from "./gapscan";
import { EVENT_PRIORITY, priceSide } from "./ports";
import type { Bar, Baseline, EodSummary, MarketData, MarketState, NewsHeadline, OutboundEvent, RuleKind, RuleState, Settings, Snapshot, StockConfig, Store, TradingDate, WeeklySummary, YearRange } from "./ports";
import { evaluatePrice, evaluateVolume, isFlaggedTrade, priceInsideBuffer, resolveThreshold, volumeInsideBuffer } from "./rules";
import { MIN, addDays, nyDate, nyLocalToUtc, nyParts } from "./time";
import { buildWeekly, hasWeekClose, isLastSessionOfWeek, weekSessions, weekStart } from "./weekly";
import { MARKET_SYMBOL, addDayPrice, addMinutePrice, averageSide, boughtSide, evaluateFast, marketMove } from "./signals";
import { NEWS_EVERY_MIN, NEWS_LOOKBACK_MS, NEWS_PER_RUN, foldNews } from "./news";
import { adjustPrev, applySplit, fixRangeForSplit, sameSplit, scaleBarsForSplits, splitDoneKey, splitLevels, splitWarnKey, splitWindow, upcomingSplit, validSplit } from "./splits";
import { W52_PER_RUN_PRE_OPEN, W52_PER_RUN_SESSION, buildYearRange, high52Threshold, low52Threshold, needYearRange, yearWindow } from "./yearrange";

export interface Ports {
  store: Store;
  market: MarketData;
}
export interface TickOptions {
  holder?: string;
  /** Tests only: skip the lease to prove that alert-id de-duplication alone is enough (FR-4.10). */
  skipLease?: boolean;
}
export interface TickSummary {
  status: "idle" | "skipped" | "ok" | "data_error" | "expired" | "pre_open" | "closing";
  polled: number;
  events: number;
  writes: number;
  calls: number;
}

export const CALL_BUDGET = 45;
const TAIL = 6; // calls reserved for the final writes, flush and lease release
const LEASE = "run";
const LEASE_TTL_MS = 50_000;
const MARKET_WRITE_EVERY_MS = 30_000;
const BRIEFING_DELAY_MS = 60_000;
const BRIEFING_WAIT_MS = 10 * MIN;
const READY_BEFORE_OPEN_MS = 30 * MIN; // 09:00 ET
const PRE_OPEN_WINDOW_MS = 150 * MIN; // 07:00 ET
const POST_CLOSE_WINDOW_MS = 60 * MIN; // closing() works until here; the end-of-day summary is built inside it
const PREV_CLOSE_PER_RUN = 12;
const DIVIDEND_AHEAD_DAYS = 30;
type PriceRule = "HIGH" | "LOW" | "HIGH52" | "LOW52" | "MA50" | "MA200" | "BOUGHT";
const PRICE_RULES: readonly PriceRule[] = ["HIGH", "LOW", "HIGH52", "LOW52", "MA50", "MA200", "BOUGHT"];

// ------------------------------------------------------------ call metering
interface Meter {
  calls: number;
  writes: number;
  events: number;
  polled: number;
}
const WRITES = /^(put|enqueue|claim|bump|log|set|delete|mark|release)/;
function metered<T extends object>(obj: T, m: Meter): T {
  return new Proxy(obj, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof v !== "function" || typeof k !== "string") return v;
      return (...a: unknown[]) => {
        m.calls++;
        if (WRITES.test(k)) m.writes++;
        return (v as (...x: unknown[]) => unknown).apply(t, a);
      };
    },
  });
}
const summary = (status: TickSummary["status"], m: Meter): TickSummary => ({ status, polled: m.polled, events: m.events, writes: m.writes, calls: m.calls });
const newMeter = (): Meter => ({ calls: 0, writes: 0, events: 0, polled: 0 });

// ------------------------------------------------------------ helpers
async function loadBaselines(store: Store, stocks: StockConfig[], m: Meter): Promise<Map<string, Baseline>> {
  const out = new Map<string, Baseline>();
  if (store.getBaselines) {
    for (const b of await store.getBaselines()) out.set(b.symbol, b);
  } else {
    for (const s of stocks) {
      if (m.calls >= CALL_BUDGET - 12) break; // fallback is expensive; adapters should implement getBaselines
      const b = await store.getBaseline(s.symbol);
      if (b) out.set(s.symbol, b);
    }
  }
  return out;
}

/** 52-week ranges for `need` in ONE call (split-adjusted official bars). Empty map when unsupported or failed. */
async function fetchYearRanges(market: MarketData, need: StockConfig[], date: TradingDate): Promise<Map<string, YearRange>> {
  const out = new Map<string, YearRange>();
  if (!need.length || !market.officialDailyBars) return out;
  try {
    const w = yearWindow(date);
    const bars = await market.officialDailyBars(need.map((s) => s.symbol), w.startMs, w.endMs, { splitAdjusted: true });
    for (const s of need) out.set(s.symbol, buildYearRange(date, bars[s.symbol]));
  } catch {
    /* retried on a later run; the 52-week rules simply wait */
  }
  return out;
}

/** Once-only marker through the counters table (scope = trading date, or "meta" for forever). */
async function once(store: Store, m: Meter, scope: string, key: string, ev: OutboundEvent, nowMs: number): Promise<boolean> {
  if ((await store.getCounters(scope))[key]) return false;
  await store.bumpCounters(scope, { [key]: 1 });
  await store.enqueue(ev, EVENT_PRIORITY[ev.type], nowMs);
  m.events++;
  return true;
}

/** FR-10.3: at most about one notice per code per 30 minutes. */
const noticeKey = (code: string, nowMs: number) => `notice:${code}:${Math.floor(nowMs / (30 * MIN))}`;

const effective = (set: Settings, s?: StockConfig): Settings => (s?.overrides ? { ...set, ...s.overrides } : set);
const quiet = (s: StockConfig, nowMs: number) => !!s.paused || (s.mutedUntilMs !== undefined && s.mutedUntilMs > nowMs);

/** Fold a snapshot into the stored market state (in memory). */
function refresh(prev: MarketState | undefined, symbol: string, date: TradingDate, snap: Snapshot, nowMs: number): MarketState {
  const ms: MarketState = { ...(prev ?? { symbol, date }) };
  if (snap.latestTrade && !isFlaggedTrade(snap.latestTrade)) ms.last = snap.latestTrade;
  const d = snap.dailyBar;
  if (d) {
    ms.open = d.o;
    ms.dayHigh = d.h;
    ms.dayLow = d.l;
    ms.cumVolume = d.v;
  }
  // New minute since the stored poll: remember the last completed minute's close for the FR-3.4 median.
  // prevMinuteBar is optional in the data; fall back to the last stored trade price as the proxy close.
  const minuteClose = snap.prevMinuteBar?.c ?? prev?.last?.p;
  if (minuteClose !== undefined && prev?.lastPollMs !== undefined && Math.floor(nowMs / MIN) > Math.floor(prev.lastPollMs / MIN)) {
    ms.recentMinuteCloses = [...(prev.recentMinuteCloses ?? []), minuteClose].slice(-5);
  }
  if (ms.last && ms.last.t >= nowMs - 2 * MIN) {
    ms.minutePrices = addMinutePrice(prev?.minutePrices, nowMs, ms.last.p);
    ms.dayPrices = addDayPrice(prev?.dayPrices, nowMs, ms.last.p);
  }
  ms.lastPollMs = nowMs;
  return ms;
}

const sig = (m: MarketState | undefined) =>
  m ? `${m.last?.t}|${m.last?.p}|${m.open}|${m.dayHigh}|${m.dayLow}|${m.cumVolume}|${m.prev?.close}|${m.recentMinuteCloses?.length}` : "";

// ------------------------------------------------------------ runTick
export async function runTick(ports: Ports, nowMs: number, opts: TickOptions = {}): Promise<TickSummary> {
  const m = newMeter();
  const store = metered(ports.store, m);
  const market = metered(ports.market, m);
  const date = nyDate(nowMs);
  const session = sessionFor(date);

  if (session.kind === "expired") return handleExpired(store, m, nowMs);
  if (session.kind === "closed" || nowMs < session.open) return summary("idle", m); // FR-1.1, exits at once
  if (nowMs >= session.close) return closing(store, market, m, session, nowMs, opts);

  const holder = opts.holder ?? `run-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
  if (!opts.skipLease && !(await store.acquireLease(LEASE, holder, nowMs, LEASE_TTL_MS))) return summary("skipped", m);
  try {
    return await tick(store, market, session, date, nowMs, m);
  } finally {
    if (!opts.skipLease) await store.releaseLease(LEASE, holder);
  }
}

async function handleExpired(store: Store, m: Meter, nowMs: number): Promise<TickSummary> {
  const p = nyParts(nowMs);
  // Only look during weekday daytime so the check costs nothing the rest of the time.
  if (p.dow >= 1 && p.dow <= 5 && p.minuteOfDay >= 540 && p.minuteOfDay <= 990) {
    const st = calendarStatus(nowMs);
    await once(store, m, "meta", "calExpired", { type: "OPS_NOTICE", code: "CALENDAR_EXPIRED", detail: `Calendar valid until ${st.validUntil}; no alerts until it is updated.` }, nowMs);
  }
  return summary("expired", m);
}

async function tick(
  store: Store, market: MarketData, session: Extract<Session, { kind: "open" }>, date: TradingDate, nowMs: number, m: Meter,
): Promise<TickSummary> {
  const [set0, stocks, mstates, rstates, lastPoll] = await Promise.all([
    store.getSettings(), store.listStocks(), store.getMarketStates(date), store.getRuleStates(date), store.getLastSuccessfulPollMs(),
  ]);
  const out = newOut();
  const active = stocks.filter((s) => s.enabled);
  const byName = new Map(active.map((s) => [s.symbol, s]));
  const settingsFor = (sym: string) => effective(set0, byName.get(sym));
  const stored = new Map(mstates.map((s) => [s.symbol, s]));
  const rs = new Map(rstates.map((s) => [ruleKey(s.symbol, s.rule), s]));

  if (!active.length) {
    await store.setLastSuccessfulPollMs(nowMs);
    return summary("ok", m);
  }

  // --- poll (retry once, FR-3.9); SPY rides along for the market note (same call)
  const polledStocks: StockConfig[] = byName.has(MARKET_SYMBOL) ? active : [...active, { symbol: MARKET_SYMBOL, enabled: true }];
  const polledSyms = polledStocks.map((s) => s.symbol);
  let snaps: Record<string, Snapshot>;
  try {
    try {
      snaps = await market.snapshots(polledSyms);
    } catch {
      snaps = await market.snapshots(polledSyms);
    }
  } catch {
    await once(store, m, date, noticeKey("DATA_ERROR", nowMs), { type: "OPS_NOTICE", code: "DATA_ERROR", detail: "Market data request failed twice." }, nowMs);
    return summary("data_error", m);
  }

  // --- Previous Close for stocks that lack it (late additions); capped per run
  const missingPrev = polledStocks.filter((s) => !stored.get(s.symbol)?.prev && snaps[s.symbol]).slice(0, 3);
  const prevs = await Promise.all(missingPrev.map((s) => market.previousDaily(s.symbol, date).catch(() => null)));
  // --- 52-week range for stocks added during the day (normally built before the open)
  const w52s = await fetchYearRanges(market, needYearRange(active.filter((s) => snaps[s.symbol]), stored, date, W52_PER_RUN_SESSION), date);

  // --- fold snapshots into market states
  const mem = new Map<string, MarketState>();
  const toWrite: MarketState[] = [];
  polledStocks.forEach((s) => {
    const snap = snaps[s.symbol];
    const old = stored.get(s.symbol);
    if (!snap) {
      if (old) mem.set(s.symbol, old);
      return;
    }
    m.polled++;
    const ref = prevs[missingPrev.indexOf(s)];
    const w52 = w52s.get(s.symbol);
    let base = ref ? { ...(old ?? { symbol: s.symbol, date }), prev: ref } : old;
    if (w52) base = { ...(base ?? { symbol: s.symbol, date }), w52 };
    const ms = refresh(base, s.symbol, date, snap, nowMs);
    mem.set(s.symbol, ms);
    const due = !old?.lastPollMs || nowMs - old.lastPollMs >= MARKET_WRITE_EVERY_MS || !!ref || !!w52;
    if (due && (sig(ms) !== sig(old) || !!w52)) toWrite.push(ms);
  });

  // --- baselines (only if a volume rule exists)
  const volStocks = active.filter((s) => s.volume?.mode === "multiple");
  const baselines = volStocks.length ? await loadBaselines(store, volStocks, m) : new Map<string, Baseline>();
  const canSpend = () => m.calls < CALL_BUDGET - TAIL;

  // --- thresholds for this run
  const prevClose = (sym: string) => mem.get(sym)?.prev?.close;
  const ruleSide = (s: StockConfig, kind: PriceRule): "HIGH" | "LOW" | undefined =>
    kind === "MA50" || kind === "MA200" ? averageSide(mem.get(s.symbol)?.w52, kind)?.side
    : kind === "BOUGHT" ? boughtSide(s.boughtPrice, prevClose(s.symbol)) : priceSide(kind);
  const priceThr = (s: StockConfig, kind: PriceRule): number | undefined => {
    if (kind === "BOUGHT") return s.boughtAlert && boughtSide(s.boughtPrice, prevClose(s.symbol)) ? s.boughtPrice : undefined;
    if (kind === "MA50" || kind === "MA200") {
      if (!s.averages) return undefined;
      const w = mem.get(s.symbol)?.w52;
      return w?.date === date ? averageSide(w, kind)?.level : undefined;
    }
    if (kind === "HIGH52" || kind === "LOW52") {
      if (!s.range52) return undefined;
      const w = mem.get(s.symbol)?.w52;
      return w?.date === date ? (kind === "HIGH52" ? high52Threshold(w) : low52Threshold(w)) : undefined;
    }
    return resolveThreshold(kind === "HIGH" ? s.high : s.low, prevClose(s.symbol));
  };
  const liveStocks = active.filter((s) => !quiet(s, nowMs) && mem.has(s.symbol));

  // --- gap scan (FR-9) BEFORE the normal evaluation, so late alerts own the rule first
  const win = gapWindow(lastPoll, nowMs, session.open, session.close);
  if (win && canSpend()) {
    const rules: GapRule[] = [];
    for (const s of liveStocks) {
      for (const kind of PRICE_RULES) {
        const thr = priceThr(s, kind);
        if (thr !== undefined) rules.push({ symbol: s.symbol, rule: kind, side: ruleSide(s, kind), threshold: thr, state: rs.get(ruleKey(s.symbol, kind)) });
      }
    }
    const armed = rules.filter((r) => !r.state || r.state.state === "ARMED");
    if (armed.length) {
      try {
        const syms = [...new Set(armed.map((r) => r.symbol))];
        const bars = await market.minuteBarsMulti(syms, win.startMs, win.endMs);
        const seeds = Object.fromEntries(syms.map((y) => [y, stored.get(y)?.recentMinuteCloses ?? []]));
        const items: FireItem[] = [];
        for (const hit of scanGap(armed, bars, set0.spikeHoldPct, seeds)) {
          const cur = rs.get(ruleKey(hit.symbol, hit.rule)) ?? freshState(date, hit.symbol, hit.rule);
          const obs = { crossing: { value: hit.price, touchedAtMs: hit.barTimeMs }, threshold: hit.threshold, insideBuffer: false, held: null };
          items.push({ s: cur, o: obs, market: { ...mem.get(hit.symbol)!, ...(marketMove(mem.get(MARKET_SYMBOL)) !== undefined ? { marketMovePct: marketMove(mem.get(MARKET_SYMBOL)) } : {}) }, set: settingsFor(hit.symbol), late: { barTimeMs: hit.barTimeMs, barPrice: hit.price } });
        }
        for (const [k, v] of await fireAlerts(store, out, items, nowMs)) rs.set(k, v);
      } catch {
        await once(store, m, date, noticeKey("GAP_SCAN_ERROR", nowMs), { type: "OPS_NOTICE", code: "GAP_SCAN_ERROR", detail: "Gap scan could not fetch bars." }, nowMs);
      }
    }
  }

  // --- evaluate every rule (FR-3)
  const backInside = new Map<string, boolean>();
  const fires: FireItem[] = [];
  const changes: { next: RuleState; expected: number }[] = [];
  const minutes = (nowMs - session.open) / MIN;
  for (const s of liveStocks) {
    const ms = mem.get(s.symbol)!;
    const snap = snaps[s.symbol]!;
    const set = settingsFor(s.symbol);
    const rules: { kind: RuleKind; thr?: number; crossing: ReturnType<typeof evaluatePrice>["crossing"]; inside: boolean; held: number | null; back: boolean }[] = [];
    for (const kind of PRICE_RULES) {
      const thr = priceThr(s, kind);
      if (thr === undefined) continue;
      const side = ruleSide(s, kind);
      if (!side) continue;
      const cur = rs.get(ruleKey(s.symbol, kind));
      const ev = evaluatePrice(side, thr, snap, { sessionOpenMs: session.open, recentCloses: stored.get(s.symbol)?.recentMinuteCloses, spikeHoldPct: set.spikeHoldPct, heldPrice: cur?.heldPrice });
      const lp = ev.lastPrice;
      rules.push({
        kind, thr, crossing: ev.crossing, held: ev.held,
        inside: priceInsideBuffer(side, lp, thr, set.rearmBufferPricePct),
        back: lp !== undefined && (side === "HIGH" ? lp < thr : lp > thr),
      });
    }
    if (s.fast) {
      const fe = evaluateFast(ms.minutePrices, nowMs, ms.last?.p, s.fast.pct, s.fast.minutes);
      const cur = rs.get(ruleKey(s.symbol, "FAST"));
      // The reference of an open alert is kept so the rule stays comparable; a new crossing uses the window's.
      const thr = fe.reference ?? cur?.thresholdAtT0 ?? ms.last?.p;
      if (thr !== undefined) rules.push({ kind: "FAST", thr, crossing: fe.crossing, held: null, inside: fe.inside, back: fe.inside });
    }
    if (s.volume) {
      const ve = evaluateVolume(ms.cumVolume, s.volume, baselines.get(s.symbol), minutes, set);
      rules.push({
        kind: "VOLUME", thr: ve.threshold,
        crossing: ve.status === "CROSSED" ? { value: ms.cumVolume! } : null, held: null,
        inside: ve.threshold !== undefined && volumeInsideBuffer(ms.cumVolume, ve.threshold, set.rearmBufferVolumePct),
        back: ve.status !== "CROSSED",
      });
    }
    for (const r of rules) {
      if (r.thr === undefined) continue;
      const key = ruleKey(s.symbol, r.kind);
      backInside.set(key, r.back);
      const cur = rs.get(key) ?? freshState(date, s.symbol, r.kind);
      const obs = { crossing: r.crossing, threshold: r.thr, insideBuffer: r.inside, held: r.held };
      const step = applyObservation(cur, obs, set);
      if (step.fire) fires.push({ s: cur, o: obs, market: ms, set });
      else if (step.next !== cur) changes.push({ next: step.next, expected: cur.version });
    }
  }
  // Market note (SPY) on the copies carried by alert and reminder events
  const spyPct = marketMove(mem.get(MARKET_SYMBOL));
  const noted = (x: MarketState): MarketState => (spyPct === undefined || x.symbol === MARKET_SYMBOL ? x : { ...x, marketMovePct: spyPct });
  for (const f of fires) f.market = noted(f.market);
  // Batched writes: re-arms / held prices, then new alerts (claim -> write -> enqueue).
  const oks = await putMany(store, changes);
  changes.forEach((c, k) => {
    if (oks[k]) rs.set(ruleKey(c.next.symbol, c.next.rule), { ...c.next, version: c.expected + 1 });
  });
  for (const [k, v] of await fireAlerts(store, out, fires, nowMs)) rs.set(k, v);

  // --- reminders (FR-4.2); re-read inside sendDueReminders (FR-4.5)
  const due = [...rs.values()]
    .filter((r) => reminderDue(r, nowMs) && liveStocks.some((x) => x.symbol === r.symbol))
    .sort((a, b) => (a.t0Ms ?? 0) - (b.t0Ms ?? 0));
  if (due.length) await sendDueReminders(store, out, due, new Map([...mem].map(([k, v]) => [k, noted(v)])), backInside, nowMs, settingsFor);

  // --- news headlines (silent, information only): one call for the whole list every second run
  const newsEvents: OutboundEvent[] = [];
  const newsOn = liveStocks.filter((s) => s.news);
  if (newsOn.length && market.news) {
    const first = Math.max(session.open, nowMs - NEWS_LOOKBACK_MS);
    let list: NewsHeadline[] | undefined;
    if (Math.floor(nowMs / MIN) % NEWS_EVERY_MIN === 0 && canSpend()) {
      const since = Math.min(...newsOn.map((s) => mem.get(s.symbol)?.news?.seenMs ?? first));
      try {
        list = await market.news(newsOn.map((s) => s.symbol), since, 50);
      } catch {
        list = undefined; // headlines are information only: simply try again on a later run
      }
    }
    for (const s of newsOn) {
      const cur = mem.get(s.symbol)!;
      const r = foldNews(cur.news, s.symbol, list, nowMs, first);
      if (!r.changed) continue;
      if (r.send && newsEvents.length >= NEWS_PER_RUN) {
        // Over the per-run cap: the headlines stay waiting for the next run (call budget).
        r.state = { ...r.state, pending: r.send.items, ...(r.send.more ? { more: r.send.more } : {}), ...(cur.news?.sentMs !== undefined ? { sentMs: cur.news.sentMs } : {}) };
        if (cur.news?.sentMs === undefined) delete r.state.sentMs;
        delete r.send;
      }
      const next = { ...cur, news: r.state };
      mem.set(s.symbol, next);
      const i = toWrite.findIndex((x) => x.symbol === s.symbol);
      if (i >= 0) toWrite[i] = next;
      else toWrite.push(next);
      if (r.send) newsEvents.push({ type: "NEWS", symbol: s.symbol, items: r.send.items, more: r.send.more });
    }
  }

  // --- opening briefing (FR-7)
  await maybeBriefing(store, m, session, date, nowMs, active, mem);

  // --- writes
  if (toWrite.length) await store.putMarketStates(toWrite);
  // News after its state is stored: a failed run may lose a headline message, never send it twice.
  if (newsEvents.length) await emitMany(store, out, newsEvents, nowMs);
  await store.setLastSuccessfulPollMs(nowMs);
  m.events += out.events;
  await flush(store, out, date);
  return summary("ok", m);
}

async function maybeBriefing(
  store: Store, m: Meter, session: Extract<Session, { kind: "open" }>, date: TradingDate, nowMs: number, active: StockConfig[], mem: Map<string, MarketState>,
): Promise<void> {
  const since = nowMs - session.open;
  if (since < BRIEFING_DELAY_MS || since > 30 * MIN) return;
  const states = active.map((s) => mem.get(s.symbol)).filter((x): x is MarketState => !!x);
  const ready = active.every((s) => mem.get(s.symbol)?.open !== undefined);
  if (!ready && since < BRIEFING_WAIT_MS) return; // open prices missing: wait up to 10 minutes
  const gap = (x: MarketState) => (x.open !== undefined && x.prev ? Math.abs(x.open - x.prev.close) / x.prev.close : -1);
  states.sort((a, b) => gap(b) - gap(a)); // largest gap first (FR-7.4)
  await once(store, m, date, "briefing", { type: "BRIEFING", date, stocks: states }, nowMs);
}

// ------------------------------------------------------------ after the close
async function closing(store: Store, market: MarketData, m: Meter, session: Extract<Session, { kind: "open" }>, nowMs: number, opts: TickOptions): Promise<TickSummary> {
  if (nowMs >= session.close + POST_CLOSE_WINDOW_MS) return summary("idle", m);
  const date = session.date;
  // Everything done: one cheap read, no lease, no writes for the rest of the window.
  const lastOfWeek = isLastSessionOfWeek(date);
  const c0 = await store.getCounters(date);
  if (c0.ended && (c0.weekly || !lastOfWeek)) return summary("closing", m);
  const holder = opts.holder ?? `close-${nowMs}`;
  if (!opts.skipLease && !(await store.acquireLease(LEASE, holder, nowMs, LEASE_TTL_MS))) return summary("skipped", m);
  try {
    const c = await store.getCounters(date); // read again under the lease
    const out = newOut();
    if (!c.closed) {
      // Marker FIRST: if a later step fails the notice is lost, never sent twice.
      await store.bumpCounters(date, { closed: 1 });
      const closed = await closeActiveRules(store, await store.getRuleStates(date)); // FR-4.8 / I-6
      if (closed.length) await emit(store, out, { type: "UNACK_AT_CLOSE", date, rules: closed }, nowMs);
      bump(out, "unacked", closed.length);
      c.unacked = (c.unacked ?? 0) + closed.length;
    }
    if (!c.ended && nowMs >= session.close + EOD_AFTER_CLOSE_MS) {
      const counts: Record<string, number> = {};
      for (const k of ["alerts", "lateAlerts", "reminders", "acks", "unacked"]) counts[k] = c[k] ?? 0;
      // One end-of-day message (the old SESSION_ENDED, now with the per-stock summary), cut into parts only
      // when the list is long. Built after the close, when nothing is polled; failures never touch alerting.
      const eod = await buildEod(store, market, m, session, nowMs);
      if (eod !== "wait") {
        // Marker BEFORE the enqueue (losing a summary is better than sending two).
        await store.bumpCounters(date, { ended: 1 });
        const parts = eod ? chunkEod(eod.stocks) : [undefined];
        const events: OutboundEvent[] = parts.map((eodPart) => ({ type: "SESSION_ENDED", date, counts, ...(eodPart ? { eod: eodPart } : {}) }));
        await emitMany(store, out, events, nowMs); // one batched call; each part is its own queue item
        c.ended = 1;
      }
    }
    // Weekly summary: after the day's summary, on the last session of the week (one market call, one rule read per session).
    if (c.ended && !c.weekly && lastOfWeek) {
      const week = await buildWeek(store, market, session, nowMs);
      if (week !== "wait") {
        await store.bumpCounters(date, { weekly: 1 }); // marker first: a lost summary is better than two
        if (week) await emit(store, out, { type: "WEEKLY", week }, nowMs);
      }
    }
    m.events += out.events;
    await flush(store, out, date);
    return summary("closing", m);
  } finally {
    if (!opts.skipLease) await store.releaseLease(LEASE, holder);
  }
}

/**
 * Per-stock end-of-day data. Returns "wait" to retry on the next run (official data missing before the
 * final time), undefined when there is nothing to list, else the summary. Cost: 5 store calls + 1 market call.
 * Official data missing for some stocks: wait until close+35, then list those as IEX; nothing official at all: wait until close+55.
 */
async function buildEod(
  store: Store, market: MarketData, m: Meter, session: Extract<Session, { kind: "open" }>, nowMs: number,
): Promise<EodSummary | undefined | "wait"> {
  try {
    const date = session.date;
    const [set, stocks, rules, mstates] = await Promise.all([store.getSettings(), store.listStocks(), store.getRuleStates(date), store.getMarketStates(date)]);
    const active = stocks.filter((s) => s.enabled);
    if (!active.length) return undefined;
    let official: Record<string, Bar[]> | undefined;
    if (market.officialDailyBars) {
      const w = eodWindow(date, session.close, nowMs, set.baselineSessions);
      try {
        // Split-adjusted: on a split day the earlier sessions (previous close, average volume) are in today's units.
        official = await market.officialDailyBars(active.map((s) => s.symbol), w.startMs, w.endMs, { splitAdjusted: true });
      } catch (e) {
        official = undefined; // retried on the next run until the final time
        // One notice and one log line per trading date (not per run).
        const kind = (e as { kind?: string; name?: string } | null)?.kind ?? (e as { name?: string } | null)?.name ?? "unknown";
        try {
          if (await once(store, m, date, "eodSipNotice", { type: "OPS_NOTICE", code: "EOD_SIP_UNAVAILABLE", detail: "Official end-of-day prices failed. Retrying; IEX values if it keeps failing." }, nowMs)) {
            await store.log([{ tMs: nowMs, kind: "ERROR", detail: { what: "eod_sip_failed", kind: String(kind).slice(0, 30) } }]);
          }
        } catch { /* notice is optional */ }
      }
    }
    const have = official ? active.filter((s) => hasOfficialToday(official![s.symbol], date)).length : 0;
    const complete = have === active.length;
    // Without an official-data source there is nothing to wait for.
    if (!complete && market.officialDailyBars) {
      const waitUntil = have > 0 ? EOD_PARTIAL_AFTER_CLOSE_MS : EOD_FINAL_AFTER_CLOSE_MS;
      if (nowMs < session.close + waitUntil) return "wait";
    }
    const needsBaselines = !complete && store.getBaselines !== undefined;
    const baselines = new Map<string, Baseline>();
    if (needsBaselines) for (const b of await store.getBaselines!()) baselines.set(b.symbol, b);
    return {
      stocks: buildEodStocks({ date, stocks: active, official, states: new Map(mstates.map((x) => [x.symbol, x])), rules, baselines, sessions: set.baselineSessions }),
    };
  } catch {
    // Store trouble: try again next run; at the final time send the plain counts instead.
    return nowMs < session.close + EOD_FINAL_AFTER_CLOSE_MS ? "wait" : undefined;
  }
}

/** Weekly data, or "wait" (official close not there yet; retried until close + 55 min), or undefined (nothing to send). */
async function buildWeek(store: Store, market: MarketData, session: Extract<Session, { kind: "open" }>, nowMs: number): Promise<WeeklySummary | undefined | "wait"> {
  const date = session.date;
  const final = nowMs >= session.close + EOD_FINAL_AFTER_CLOSE_MS;
  if (!market.officialDailyBars) return undefined;
  try {
    const stocks = (await store.listStocks()).filter((s) => s.enabled);
    if (!stocks.length) return undefined;
    const syms = [...new Set([...stocks.map((s) => s.symbol), MARKET_SYMBOL])];
    const w = eodWindow(date, session.close, nowMs, 0);
    const official = await market.officialDailyBars(syms, nyLocalToUtc(addDays(weekStart(date), -10), 0), w.endMs, { splitAdjusted: true });
    if (!hasWeekClose(official[MARKET_SYMBOL], date)) return final ? undefined : "wait";
    const rules = (await Promise.all(weekSessions(date).map((d) => store.getRuleStates(d)))).flat();
    return buildWeekly({ date, stocks, official, marketSymbol: MARKET_SYMBOL, rules });
  } catch {
    return final ? undefined : "wait";
  }
}

// ------------------------------------------------------------ pre-open (FR-6.2, FR-6.3, FR-10.1)
export async function runPreOpen(ports: Ports, nowMs: number, opts: TickOptions = {}): Promise<TickSummary> {
  const m = newMeter();
  const store = metered(ports.store, m);
  const market = metered(ports.market, m);
  const date = nyDate(nowMs);
  const session = sessionFor(date);
  if (session.kind === "expired") return handleExpired(store, m, nowMs);
  if (session.kind !== "open" || nowMs >= session.open || nowMs < session.open - PRE_OPEN_WINDOW_MS) return summary("idle", m);

  const holder = opts.holder ?? `pre-${nowMs}`;
  if (!opts.skipLease && !(await store.acquireLease(LEASE, holder, nowMs, LEASE_TTL_MS))) return summary("skipped", m);
  try {
    const [set, stocks, mstates] = await Promise.all([store.getSettings(), store.listStocks(), store.getMarketStates(date)]);
    const active = stocks.filter((s) => s.enabled);
    const ms = new Map(mstates.map((x) => [x.symbol, x]));
    const baselines = await loadBaselines(store, active, m);

    // Previous Close, once per day (FR-6.3); a dozen per run
    const withSpy = active.some((s) => s.symbol === MARKET_SYMBOL) ? active : [...active, { symbol: MARKET_SYMBOL, enabled: true }];
    const need = withSpy.filter((s) => !ms.get(s.symbol)?.prev).slice(0, Math.min(PREV_CLOSE_PER_RUN, CALL_BUDGET - TAIL - 6 - m.calls));
    const refs = await Promise.all(need.map((s) => market.previousDaily(s.symbol, date).catch(() => null)));
    const fresh: MarketState[] = [];
    need.forEach((s, i) => {
      const ref = refs[i];
      if (!ref) return;
      const next = { ...(ms.get(s.symbol) ?? { symbol: s.symbol, date }), prev: ref };
      ms.set(s.symbol, next);
      fresh.push(next);
    });
    // 52-week ranges, once per day, ten stocks per call
    const yr = await fetchYearRanges(market, needYearRange(withSpy, ms, date, CALL_BUDGET - TAIL - 6 - m.calls > 0 ? W52_PER_RUN_PRE_OPEN : 0), date);
    for (const [sym, w52] of yr) {
      const next = { ...(ms.get(sym) ?? { symbol: sym, date }), w52 };
      ms.set(sym, next);
      const i = fresh.findIndex((x) => x.symbol === sym);
      if (i >= 0) fresh[i] = next;
      else fresh.push(next);
    }
    const put = (next: MarketState) => {
      ms.set(next.symbol, next);
      const i = fresh.findIndex((x) => x.symbol === next.symbol);
      if (i >= 0) fresh[i] = next;
      else fresh.push(next);
    };

    // Splits: once a day, ONE call for the whole list (free plan: corporate actions)
    const counters = await store.getCounters(date);
    let splitsKnown = !!counters.splits;
    if (!splitsKnown && market.splits && active.length && m.calls < CALL_BUDGET - TAIL - 8) {
      try {
        const w = splitWindow(date);
        const got = await market.splits(active.map((s) => s.symbol), w.start, w.end);
        for (const s of active) {
          const list = (got[s.symbol] ?? []).filter(validSplit).sort((a, b) => (a.exDate < b.exDate ? -1 : 1));
          const cur = ms.get(s.symbol);
          if (!list.length && !cur?.splits) continue;
          const next: MarketState = { ...(cur ?? { symbol: s.symbol, date }) };
          if (list.length) next.splits = list;
          else delete next.splits;
          put(next);
        }
        await store.bumpCounters(date, { splits: 1 });
        splitsKnown = true;
      } catch {
        /* retried on the next run */
      }
    }
    // Dividends: once a day, ONE call for the whole list (display only: the note on the card)
    if (!counters.dividends && market.dividends && active.length && m.calls < CALL_BUDGET - TAIL - 8) {
      try {
        const got = await market.dividends(active.map((s) => s.symbol), date, addDays(date, DIVIDEND_AHEAD_DAYS));
        for (const s of active) {
          const list = (got[s.symbol] ?? []).filter((d) => d.exDate >= date).sort((a, b) => (a.exDate < b.exDate ? -1 : 1)).slice(0, 3);
          const cur = ms.get(s.symbol);
          if (!list.length && !cur?.dividends) continue;
          const next: MarketState = { ...(cur ?? { symbol: s.symbol, date }) };
          if (list.length) next.dividends = list;
          else delete next.dividends;
          put(next);
        }
        await store.bumpCounters(date, { dividends: 1 });
      } catch {
        /* retried on the next run */
      }
    }
    // Split day: Previous Close (raw) and, if the provider has not adjusted it yet, the 52-week range
    for (const s of active) {
      const cur = ms.get(s.symbol);
      if (!cur?.splits) continue;
      const prev = adjustPrev(cur.prev, cur.splits, date);
      const w52 = cur.w52?.date === date ? fixRangeForSplit(cur.w52, prev, cur.splits, date) : cur.w52;
      if (prev !== cur.prev || w52 !== cur.w52) put({ ...cur, ...(prev ? { prev } : {}), ...(w52 ? { w52 } : {}) });
    }
    if (fresh.length) await store.putMarketStates(fresh);

    if (splitsKnown) {
      // One warning per announced split (never repeated); none when the user already chose to adjust.
      const due = active
        .map((s) => ({ s, up: upcomingSplit(ms.get(s.symbol)?.splits, date) }))
        .filter((x): x is { s: StockConfig; up: NonNullable<typeof x.up> } => !!x.up && !sameSplit(x.s.splitPlan, x.up));
      if (due.length) {
        const seen = await store.getCounters("meta");
        const fresh2 = due.filter((x) => !seen[splitWarnKey(x.s.symbol, x.up)] && !seen[splitDoneKey(x.s.symbol, x.up.exDate)]).slice(0, 5);
        if (fresh2.length) {
          // Markers first: a lost warning is better than two.
          await store.bumpCounters("meta", Object.fromEntries(fresh2.map((x) => [splitWarnKey(x.s.symbol, x.up), 1])));
          const out = newOut();
          await emitMany(store, out, fresh2.map((x) => ({ type: "SPLIT", symbol: x.s.symbol, split: x.up, levels: splitLevels(x.s) })), nowMs);
          m.events += out.events;
        }
      }
      // The split day of an "Adjust on <day>" choice: convert the levels before the open.
      const plans = active.filter((s) => s.splitPlan && s.splitPlan.exDate <= date);
      const done = plans.length ? await store.getCounters("meta") : {};
      const nowStocks = plans.length ? new Map((await store.listStocks()).map((x) => [x.symbol, x])) : new Map<string, StockConfig>();
      for (const s0 of plans) {
        const s = nowStocks.get(s0.symbol); // re-read: a tap or an edit since the start of this run wins
        const plan = s?.splitPlan;
        if (!s || !plan || plan.exDate > date || m.calls >= CALL_BUDGET - TAIL - 4) continue;
        const still = (ms.get(s.symbol)?.splits ?? []).some((x) => sameSplit(x, plan));
        if (still && done[splitDoneKey(s.symbol, plan.exDate)]) {
          const next = { ...s }; // already converted by an "Adjust now" tap
          delete next.splitPlan;
          await store.putStock(next);
        } else if (still) {
          const r = applySplit(s, plan);
          await store.bumpCounters("meta", { [splitDoneKey(s.symbol, plan.exDate)]: 1 }); // a late "Adjust now" tap never converts twice
          await store.putStock(r.stock);
          await store.log([{ tMs: nowMs, kind: "SETTINGS_CHANGE", symbol: s.symbol, detail: { what: "split_adjust", split: plan, from: r.from, to: r.to } }]);
          await store.enqueue({ type: "SPLIT_APPLIED", symbol: s.symbol, split: plan, from: r.from, to: r.to }, EVENT_PRIORITY.SPLIT_APPLIED, nowMs);
          m.events++;
        } else {
          // The provider no longer lists it (cancelled or changed): nothing is converted.
          const next = { ...s };
          delete next.splitPlan;
          await store.putStock(next);
          await store.log([{ tMs: nowMs, kind: "SETTINGS_CHANGE", symbol: s.symbol, detail: { what: "split_plan_dropped", split: plan } }]);
        }
      }
    }

    // One baseline per run (FR-6.2)
    const pick = pickNextBaseline(active, [...baselines.values()], date);
    if (pick) {
      try {
        const w = baselineWindow(date, set.baselineSessions);
        // Intraday bars are unadjusted: volume before a recent split is converted to today's share count.
        const bars = scaleBarsForSplits(await market.bars(pick, "5Min", w.startMs, w.endMs), ms.get(pick)?.splits, date);
        const b = buildBaseline(pick, date, bars, set.baselineSessions, 5);
        await store.putBaseline(b);
        baselines.set(pick, b);
      } catch {
        await once(store, m, date, noticeKey("BASELINE_ERROR", nowMs), { type: "OPS_NOTICE", code: "BASELINE_ERROR", detail: `Baseline build failed for ${pick}.` }, nowMs);
      }
    }

    // Silent READY from 09:00 ET (FR-10.1)
    if (nowMs >= session.open - READY_BEFORE_OPEN_MS) {
      const cal = calendarStatus(nowMs);
      const prog = baselineProgress(active, [...baselines.values()], date);
      const info = {
        stocksActive: active.length,
        baselinesDone: prog.done,
        baselinesTotal: prog.total,
        noBaseline: active.filter((s) => s.volume?.mode === "multiple" && baselines.get(s.symbol)?.status !== "OK").map((s) => s.symbol),
        missingPrevClose: active.filter((s) => !ms.get(s.symbol)?.prev).map((s) => s.symbol),
        calendarValidUntil: cal.validUntil,
        calendarDaysLeft: cal.daysLeft,
        closeMs: session.close,
        early: session.early,
      };
      await once(store, m, date, "ready", { type: "READY", date, info }, nowMs);
      if (cal.warn) {
        await once(store, m, "meta", `calWarn:${cal.validUntil}`, { type: "OPS_NOTICE", code: "CALENDAR_EXPIRING", detail: `Calendar valid until ${cal.validUntil} (${cal.daysLeft} days left). Update it.` }, nowMs);
      }
    }
    return summary("pre_open", m);
  } finally {
    if (!opts.skipLease) await store.releaseLease(LEASE, holder);
  }
}

/** Convenience for the Worker's cron: pick the right job for this minute. */
export async function runScheduled(ports: Ports, nowMs: number, opts: TickOptions = {}): Promise<TickSummary> {
  const s = sessionFor(nyDate(nowMs));
  if (s.kind === "open" && nowMs < s.open) return runPreOpen(ports, nowMs, opts);
  return runTick(ports, nowMs, opts);
}
