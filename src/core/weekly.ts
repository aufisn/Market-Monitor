/**
 * Weekly summary (sent once, after the last session of the week). Pure: no I/O, no formatting.
 * The engine fetches official daily bars and the week's rule states; this file turns them into rows.
 */
import { sessionFor } from "./calendar";
import type { Bar, RuleState, StockConfig, TradingDate, WeeklyStock, WeeklySummary } from "./ports";
import { addDays, dayOfWeek } from "./time";

/** Monday of the week that holds `date`. */
export const weekStart = (date: TradingDate): TradingDate => addDays(date, -((dayOfWeek(date) + 6) % 7));

/** True when no trading session follows `date` in the same Monday-to-Sunday week (Friday, or Thursday before a closed Friday). */
export function isLastSessionOfWeek(date: TradingDate): boolean {
  if (sessionFor(date).kind !== "open") return false;
  for (let k = 1; dayOfWeek(addDays(date, k)) !== 1; k++) if (sessionFor(addDays(date, k)).kind === "open") return false;
  return true;
}

/** The week's trading dates up to and including `date`, oldest first. */
export function weekSessions(date: TradingDate): TradingDate[] {
  const out: TradingDate[] = [];
  for (let d = weekStart(date); d <= date; d = addDays(d, 1)) if (sessionFor(d).kind === "open") out.push(d);
  return out;
}

const barDate = (b: Bar): string => new Date(b.t).toISOString().slice(0, 10); // 04:00Z / 05:00Z = the New York date

/** Close of the week (bar on `date`) and the close before the week began; pct when both exist. */
function weekMove(bars: Bar[] | undefined, date: TradingDate, start: TradingDate): { close?: number; base?: number; baseDate?: TradingDate; pct?: number } {
  const sorted = [...(bars ?? [])].sort((a, b) => a.t - b.t);
  const end = sorted.find((b) => barDate(b) === date);
  const before = sorted.filter((b) => barDate(b) < start).pop();
  const out: { close?: number; base?: number; baseDate?: TradingDate; pct?: number } = {};
  if (end && end.c > 0) out.close = end.c;
  if (before && before.c > 0) { out.base = before.c; out.baseDate = barDate(before); }
  if (out.close !== undefined && out.base !== undefined) out.pct = (out.close / out.base - 1) * 100;
  return out;
}

export interface WeeklyInputs {
  date: TradingDate; // last session of the week
  stocks: StockConfig[]; // enabled stocks
  official: Record<string, Bar[]>; // split-adjusted official daily bars, including the market symbol
  marketSymbol: string;
  rules: RuleState[]; // rule states of every session of the week
}

export function buildWeekly(i: WeeklyInputs): WeeklySummary {
  const start = weekStart(i.date);
  let from: TradingDate | undefined;
  const stocks: WeeklyStock[] = i.stocks.map((s) => {
    const mv = weekMove(i.official[s.symbol], i.date, start);
    if (mv.baseDate && (!from || mv.baseDate > from)) from = mv.baseDate;
    const alerts = i.rules.filter((r) => r.symbol === s.symbol && r.cycle > 0 && r.t0Ms !== undefined).reduce((n, r) => n + r.cycle, 0);
    return { symbol: s.symbol, ...(mv.close !== undefined ? { close: mv.close } : {}), ...(mv.pct !== undefined ? { pct: mv.pct } : {}), alerts, ...(s.wlxOut ? { wlxOut: true } : {}) };
  });
  stocks.sort((a, b) => (b.pct ?? -Infinity) - (a.pct ?? -Infinity) || (a.symbol < b.symbol ? -1 : 1));
  const counted = stocks.filter((s) => !s.wlxOut && s.pct !== undefined);
  const spy = weekMove(i.official[i.marketSymbol], i.date, start);
  return {
    date: i.date,
    ...(from ? { from } : {}),
    stocks,
    ...(counted.length ? { wlxPct: counted.reduce((n, s) => n + s.pct!, 0) / counted.length, wlxCount: counted.length } : {}),
    ...(spy.pct !== undefined ? { spyPct: spy.pct } : {}),
  };
}

/** True when the official bar of `date` is there for the market symbol (the week can be summed up). */
export const hasWeekClose = (bars: Bar[] | undefined, date: TradingDate): boolean => !!bars?.some((b) => barDate(b) === date);
