import { describe, expect, it } from "vitest";
import { runTick } from "../../src/core/engine";
import type { Ports } from "../../src/core/engine";
import { MIN } from "../../src/core/time";
import { addDayPrice, addMinutePrice, averageSide, boughtSide, evaluateFast, marketMove } from "../../src/core/signals";
import { buildYearRange } from "../../src/core/yearrange";
import { DAY1, et, rig, snap } from "./memory";
import type { Rig } from "./memory";

const D = DAY1;
const at = (hhmm: string) => et(D, hhmm);
const tick = (r: Rig, t: number) => runTick(r.ports as Ports, t);
const set = (r: Rig, sym: string, price: number, t: number, o: Parameters<typeof snap>[3] = {}) => (r.market.snaps[sym] = snap(sym, price, t, o));

describe("fast move", () => {
  it("minute prices keep one price per minute for 31 minutes", () => {
    let l: [number, number][] = [];
    for (let i = 0; i < 40; i++) l = addMinutePrice(l, at("10:00") + i * MIN + 5000, 100 + i);
    l = addMinutePrice(l, at("10:39:50"), 1);
    expect(l).toHaveLength(31);
    expect(l[l.length - 1]).toEqual([at("10:39"), 1]);
  });
  it("detects a fall from the window high or a rise from its low, and re-arms below half", () => {
    const p: [number, number][] = [[at("10:00"), 100], [at("10:05"), 101], [at("10:10"), 99]];
    expect(evaluateFast(p, at("10:12"), 97.9, 3, 15)).toMatchObject({ crossing: { value: 97.9 }, reference: 101 });
    expect(evaluateFast(p, at("10:12"), 102, 3, 15)).toMatchObject({ crossing: { value: 102 }, reference: 99 });
    expect(evaluateFast(p, at("10:12"), 100, 3, 15)).toMatchObject({ crossing: null, inside: true });
    expect(evaluateFast(p, at("10:30"), 97.9, 3, 15).crossing).toBeNull(); // 10:05 high is outside the window
    expect(evaluateFast([], at("10:12"), 50, 3, 15).crossing).toBeNull();
  });
  it("engine: alerts once with the window reference, quiet afterwards", async () => {
    const r = rig([{ symbol: "AAA", enabled: true, fast: { pct: 3, minutes: 15 } }]);
    for (let i = 0; i < 5; i++) { set(r, "AAA", 100, at("10:00") + i * MIN); await tick(r, at("10:00") + i * MIN); }
    set(r, "AAA", 96.8, at("10:05")); await tick(r, at("10:05"));
    const ev = r.store.events("FIRST_ALERT");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ rule: { rule: "FAST", t0Value: 96.8, thresholdAtT0: 100 } });
    set(r, "AAA", 96.5, at("10:06")); await tick(r, at("10:06"));
    expect(r.store.events("FIRST_ALERT")).toHaveLength(1);
  });
});

describe("50 / 200-day averages", () => {
  it("averages come from the official closes before today; the side follows the last close", () => {
    const bars = Array.from({ length: 220 }, (_, i) => ({ t: Date.parse("2026-01-02T05:00:00Z") + i * 86_400_000, o: 1, h: 2, l: 0.5, c: i < 170 ? 90 : 110, v: 1 }));
    const w = buildYearRange(D, bars);
    expect(w.ma50).toBe(110);
    expect(w.ma200).toBe((20 * 90 + 50 * 110 + 130 * 90) / 200);
    expect(w.lastClose).toBe(110);
    expect(averageSide(w, "MA200")).toEqual({ side: "LOW", level: w.ma200 });
    expect(averageSide({ ...w, lastClose: 80 }, "MA50")).toEqual({ side: "HIGH", level: 110 });
  });
  it("engine: alerts below the 200-day and above the 50-day, only with the switch on", async () => {
    const r = rig([{ symbol: "AAA", enabled: true, averages: true }, { symbol: "BBB", enabled: true, high: { mode: "dollar", value: 500 } }]);
    const w52 = { date: D, sessions: 250, high: 130, low: 70, ma50: 105, ma200: 95, lastClose: 100 };
    for (const s of ["AAA", "BBB"]) r.store.market.set(`${D}|${s}`, { ...r.store.market.get(`${D}|${s}`)!, w52 });
    set(r, "BBB", 90, at("10:00"));
    set(r, "AAA", 100, at("10:00")); await tick(r, at("10:00"));
    expect(r.store.events("FIRST_ALERT")).toHaveLength(0);
    set(r, "AAA", 94.9, at("10:01")); await tick(r, at("10:01"));
    set(r, "AAA", 105.2, at("10:02")); await tick(r, at("10:02"));
    expect(r.store.events("FIRST_ALERT").map((e) => e.rule.rule)).toEqual(["MA200", "MA50"]);
  });
});

describe("bought-price alert", () => {
  it("watches for a fall when the last close was at or above the price, else for a rise", () => {
    expect(boughtSide(95, 100)).toBe("LOW");
    expect(boughtSide(100, 100)).toBe("LOW");
    expect(boughtSide(105, 100)).toBe("HIGH");
    expect(boughtSide(undefined, 100)).toBeUndefined();
    expect(boughtSide(95, undefined)).toBeUndefined();
  });
  it("engine: alerts once on crossing, only with the switch on", async () => {
    const r = rig([
      { symbol: "AAA", enabled: true, boughtPrice: 98, boughtAlert: true },
      { symbol: "BBB", enabled: true, boughtPrice: 98, high: { mode: "dollar", value: 500 } },
      { symbol: "CCC", enabled: true, boughtPrice: 102, boughtAlert: true },
    ]);
    for (const s of ["AAA", "BBB", "CCC"]) set(r, s, 99, at("10:00"));
    await tick(r, at("10:00"));
    expect(r.store.events("FIRST_ALERT")).toHaveLength(0);
    for (const s of ["AAA", "BBB"]) set(r, s, 97.5, at("10:01"));
    set(r, "CCC", 102.3, at("10:01"));
    await tick(r, at("10:01"));
    const ev = r.store.events("FIRST_ALERT");
    expect(ev.map((e) => [e.rule.symbol, e.rule.rule, e.threshold])).toEqual([["AAA", "BOUGHT", 98], ["CCC", "BOUGHT", 102]]);
    set(r, "AAA", 97.2, at("10:02")); await tick(r, at("10:02"));
    expect(r.store.events("FIRST_ALERT")).toHaveLength(2);
  });
});

describe("market note (SPY)", () => {
  it("is attached to an alert only when SPY moved at least 1%", async () => {
    expect(marketMove({ symbol: "SPY", date: D, last: { t: 1, p: 395, s: 1 }, prev: { symbol: "SPY", date: D, close: 400, high: 0, low: 0, volume: 0 } })).toBeCloseTo(-1.25);
    expect(marketMove({ symbol: "SPY", date: D, last: { t: 1, p: 398, s: 1 }, prev: { symbol: "SPY", date: D, close: 400, high: 0, low: 0, volume: 0 } })).toBeUndefined();
    const r = rig();
    r.store.seedPrev(D, "SPY", 400);
    set(r, "SPY", 392, at("10:00"));
    set(r, "AAA", 111, at("10:00")); await tick(r, at("10:00"));
    expect(r.store.events("FIRST_ALERT")[0]!.market.marketMovePct).toBeCloseTo(-2);
    expect(r.store.market.get(`${D}|AAA`)?.marketMovePct).toBeUndefined(); // only on the event copy
  });
});

describe("day chart prices", () => {
  it("one point per 5-minute slot, the latest price wins, at most 90 points", () => {
    let l = addDayPrice(undefined, at("09:31"), 10);
    l = addDayPrice(l, at("09:34:59"), 11);
    l = addDayPrice(l, at("09:35"), 12);
    expect(l).toEqual([[at("09:30"), 11], [at("09:35"), 12]]);
    for (let i = 0; i < 200; i++) l = addDayPrice(l, at("09:40") + i * 5 * MIN, i);
    expect(l).toHaveLength(90);
    expect(l[l.length - 1]![1]).toBe(199);
  });
});
