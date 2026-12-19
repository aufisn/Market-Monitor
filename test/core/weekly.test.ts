/** Weekly summary: which day is the last of the week, the week maths, sent once after the Friday summary, the message. */
import { describe, expect, it } from "vitest";
import { renderGlanceAll } from "../../src/adapters/render-glance";
import { glanceWidth } from "../../src/adapters/glance-fmt";
import { runTick } from "../../src/core/engine";
import type { Bar, RuleState, StockConfig } from "../../src/core/ports";
import { buildWeekly, isLastSessionOfWeek, weekSessions, weekStart } from "../../src/core/weekly";
import { FakeMarket, MemStore, et } from "./memory";

const bar = (date: string, c: number): Bar => ({ t: Date.parse(`${date}T05:00:00Z`), o: c, h: c, l: c, c, v: 1 });
const FRI = "2026-12-04";
const days = ["2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", FRI];
const seriesOf = (closes: number[]) => days.map((d, i) => bar(d, closes[i]!));

describe("weekly: calendar", () => {
  it("Friday is the last session; Thursday is when Friday is a holiday; Monday never", () => {
    expect(isLastSessionOfWeek(FRI)).toBe(true);
    expect(isLastSessionOfWeek("2026-12-03")).toBe(false);
    expect(isLastSessionOfWeek("2026-11-27")).toBe(true); // early close, still Friday
    expect(isLastSessionOfWeek("2026-12-24")).toBe(true); // Christmas Friday is closed
    expect(isLastSessionOfWeek("2026-11-30")).toBe(false);
    expect(isLastSessionOfWeek("2026-12-05")).toBe(false); // Saturday
    expect(weekStart(FRI)).toBe("2026-11-30");
    expect(weekSessions(FRI)).toEqual(["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", FRI]);
  });
});

describe("weekly: maths", () => {
  it("each stock from the last close before Monday to Friday's close; WLX = equal average without the left-out ones; SPY", () => {
    const stocks: StockConfig[] = [{ symbol: "AAA", enabled: true }, { symbol: "BBB", enabled: true }, { symbol: "ETF", enabled: true, wlxOut: true }];
    const official = {
      AAA: seriesOf([9, 10, 10, 10, 10, 10, 11]), // +10%
      BBB: seriesOf([9, 20, 20, 20, 20, 20, 19]), // -5%
      ETF: seriesOf([1, 50, 50, 50, 50, 50, 60]), // +20%, not in WLX
      SPY: seriesOf([1, 400, 401, 402, 403, 404, 404]), // +1%
    };
    const rules = [
      { symbol: "AAA", rule: "HIGH", cycle: 2, t0Ms: 1 }, { symbol: "AAA", rule: "LOW", cycle: 1, t0Ms: 2 }, { symbol: "BBB", rule: "LOW", cycle: 0 },
    ] as RuleState[];
    const w = buildWeekly({ date: FRI, stocks, official, marketSymbol: "SPY", rules });
    expect(w.from).toBe("2026-11-27");
    expect(w.stocks.map((s) => [s.symbol, +s.pct!.toFixed(4), s.alerts])).toEqual([["ETF", 20, 0], ["AAA", 10, 3], ["BBB", -5, 0]]);
    expect(w.wlxPct).toBeCloseTo(2.5);
    expect(w.wlxCount).toBe(2);
    expect(w.spyPct).toBeCloseTo(1);
  });
});

class Sip extends FakeMarket {
  official: Record<string, Bar[]> = {};
  sipCalls = 0;
  async officialDailyBars(symbols: string[]) {
    this.sipCalls++;
    return Object.fromEntries(symbols.filter((s) => this.official[s]).map((s) => [s, this.official[s]!]));
  }
}
function rigW(date: string) {
  const store = new MemStore();
  const market = new Sip();
  const stocks: StockConfig[] = [{ symbol: "AAA", enabled: true, high: { mode: "dollar", value: 500 } }, { symbol: "BBB", enabled: true, high: { mode: "dollar", value: 500 } }];
  for (const s of stocks) { store.stocks.set(s.symbol, s); store.seedPrev(date, s.symbol, 10); }
  return { store, market, ports: { store, market } };
}

describe("weekly: engine", () => {
  it("Friday: one WEEKLY after the day's summary, never twice; waits for SPY's official close", async () => {
    const r = rigW(FRI);
    r.market.official = { AAA: seriesOf([9, 10, 10, 10, 10, 10, 11]), BBB: seriesOf([9, 20, 20, 20, 20, 20, 19]), SPY: seriesOf([1, 400, 401, 402, 403, 404, 404]).slice(0, -1) };
    await runTick(r.ports, et(FRI, "16:20"));
    expect(r.store.events("SESSION_ENDED").length).toBeGreaterThan(0);
    expect(r.store.events("WEEKLY")).toHaveLength(0); // SPY's Friday bar is missing: wait
    r.market.official.SPY = seriesOf([1, 400, 401, 402, 403, 404, 404]);
    await runTick(r.ports, et(FRI, "16:21"));
    const w = r.store.events("WEEKLY");
    expect(w).toHaveLength(1);
    expect(w[0]!.week.wlxPct).toBeCloseTo(2.5);
    for (const t of ["16:22", "16:40", "16:59"]) await runTick(r.ports, et(FRI, t));
    expect(r.store.events("WEEKLY")).toHaveLength(1);
  });
  it("gives up quietly at close + 55 min when the official close never comes", async () => {
    const r = rigW(FRI);
    r.market.official = { AAA: seriesOf([9, 10, 10, 10, 10, 10, 11]) };
    for (const t of ["16:20", "16:30", "16:55", "16:56"]) await runTick(r.ports, et(FRI, t));
    expect(r.store.events("WEEKLY")).toHaveLength(0);
    const calls = r.market.sipCalls;
    await runTick(r.ports, et(FRI, "16:58"));
    expect(r.market.sipCalls).toBe(calls); // marker written: no more requests
  });
  it("Thursday: nothing weekly", async () => {
    const r = rigW("2026-12-03");
    r.market.official = { AAA: seriesOf([9, 10, 10, 10, 10, 10, 11]) };
    for (const t of ["16:20", "16:30"]) await runTick(r.ports, et("2026-12-03", t));
    expect(r.store.events("WEEKLY")).toHaveLength(0);
  });
});

describe("weekly: message", () => {
  it("head, WLX against the market, one line per stock, footer; every line fits 38", () => {
    const [m] = renderGlanceAll({ type: "WEEKLY", week: { date: FRI, from: "2026-11-27", wlxPct: 2.5, wlxCount: 2, spyPct: 1, stocks: [
      { symbol: "ETF", close: 60, pct: 20, alerts: 0, wlxOut: true }, { symbol: "AAA", close: 11, pct: 10, alerts: 3 }, { symbol: "BBB", close: 19, pct: -5, alerts: 0 },
    ] } }, { nowMs: et(FRI, "16:21") } as never);
    expect(m!.silent).toBe(true);
    expect(m!.text.split("\n")).toEqual([
      "📅 <b>WEEK ENDED</b> · Fri 4 Dec",
      "Σ WLX ▲2.5% · S&P 500 ▲1.0%",
      "Your list is ahead of the market",
      "2 up · 1 down · 3 alerts this week",
      "",
      "<b>ETF</b> 60.00 ▲20.0% · not in Σ",
      "<b>AAA</b> 11.00 ▲10.0% · 🔔3",
      "<b>BBB</b> 19.00 ▼5.0%",
      "",
      "From the Fri 27 Nov close",
      "Official prices (all US exchanges)",
    ]);
    for (const l of m!.text.split("\n")) expect(glanceWidth(l)).toBeLessThanOrEqual(38);
  });
});
