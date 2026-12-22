/* Quick checks for public/lib.js. Run: node test/ui/lib-check.mjs */
import assert from "node:assert/strict";
import * as L from "../../public/lib.js";
const T = Date.UTC(2026, 10, 24, 15, 42);
assert.equal(L.both(T), "10:42 ET / 19:42 Muscat");
assert.equal(L.both(L.etWallToMs("2026-11-24", 16, 0)), "16:00 ET / 01:00+1 Muscat");
assert.equal(L.etWallToMs("2026-07-01", 9, 30), Date.UTC(2026, 6, 1, 13, 30));
assert.equal(L.marketClock(T, null).status, "OPEN");
assert.equal(L.marketClock(Date.UTC(2026, 10, 28, 18, 0), null).reason, "weekend");
assert.equal(L.freshness(61, true), "amber"); assert.equal(L.freshness(301, true), "red"); assert.equal(L.freshness(10, true), "fresh"); assert.equal(L.freshness(999, false), "closed"); assert.equal(L.freshness(600, true, false, true), "quiet"); assert.equal(L.freshness(30, true, false, true), "fresh");
assert.equal(L.parseNum("$1,5"), 1.5); assert.ok(Number.isNaN(L.parseNum("1e3x")));
assert.equal(L.evalThreshold({ which: "high", mode: "dollar", text: "190", prev: 189.5, last: 190.2 }).crossed, true);
assert.equal(L.evalThreshold({ which: "low", mode: "percent", text: "-5", prev: 100, last: 99 }).price, 95);
assert.equal(L.evalThreshold({ which: "high", mode: "dollar", text: "90", prev: 100, last: 99, otherPrice: 95 }).state, "error");
const stock = { symbol: "X", enabled: true, high: { mode: "dollar", value: 110 }, low: { mode: "dollar", value: 90 } };
const mkt = { symbol: "X", last: { t: T - 5000, p: 108 }, prev: { close: 100 }, open: 101 };
assert.equal(L.buildVM(stock, mkt, [], { nearPct: 20 }, T, true).status, "NEAR");
assert.equal(L.buildVM(stock, undefined, [], {}, T, true).status, "NODATA");
assert.equal(L.buildVM({ ...stock, paused: true }, mkt, [], {}, T, true).status, "PAUSED");
assert.equal(L.buildVM(stock, mkt, [{ symbol: "X", rule: "HIGH", state: "TRIGGERED" }], {}, T, true).status, "CROSSED");
assert.equal(L.dataStatus(T, T - 200000, true).key, "DELAYED"); assert.equal(L.dataStatus(T, null, true).key, "NODATA");

// card stack
assert.deepEqual(L.stackOrder([], ["B", "A", "C"]), ["B", "A", "C"]);
assert.deepEqual(L.stackOrder(["B", "A", "C"], ["C", "D", "A"]), ["A", "C", "D"]); // frozen order, removed dropped, new appended
assert.equal(L.focusAfter(["A", "B", "C"], ["A", "C"], "B"), "C"); assert.equal(L.focusAfter(["A", "B", "C"], ["A", "B"], "C"), "B"); assert.equal(L.focusAfter(["A"], ["A"], "A"), "A");
assert.equal(L.dragAxis(5, 5), null); assert.equal(L.dragAxis(12, 3), "h"); assert.equal(L.dragAxis(3, -12), "v");
assert.equal(L.dragOffset(40, 0, 3), 10); assert.equal(L.dragOffset(-40, 2, 3), -10); assert.equal(L.dragOffset(-40, 0, 3), -40);
assert.equal(L.dragSettle(-60, 0, 3), 1); assert.equal(L.dragSettle(60, 0, 3), 0); assert.equal(L.dragSettle(-60, 2, 3), 2); assert.equal(L.dragSettle(30, 1, 3), 1); assert.equal(L.dragSettle(60, 2, 3), 1);
const crossedVm = (sym) => ({ sym, status: "CROSSED" });
assert.deepEqual(L.newlyCrossed(null, [crossedVm("A")]), []); assert.deepEqual(L.newlyCrossed(new Set(["A"]), [crossedVm("A"), crossedVm("B"), { sym: "C", status: "OK" }]), ["B"]);
assert.equal(L.allAlertsOff([]), false); assert.equal(L.allAlertsOff([{ paused: true }, { paused: true }]), true); assert.equal(L.allAlertsOff([{ paused: true }, { paused: false }]), false);
// stock form
const base = { editing: false, symbol: "nvda", on: true, low: { mode: "dollar", text: "" }, high: { mode: "dollar", text: "" }, vol: { mode: "multiple", text: "" }, notes: "", prev: NaN, last: NaN };
assert.match(L.checkStockForm(base).err, /at least one/);
assert.match(L.checkStockForm({ ...base, symbol: "TOOLONGX", vol: { mode: "multiple", text: "2" } }).err, /Symbol/);
assert.deepEqual(L.checkStockForm({ ...base, vol: { mode: "multiple", text: "2.5" }, notes: " hi ", on: false }).body, { symbol: "NVDA", volume: { mode: "multiple", value: 2.5 }, notes: "hi", paused: true });
assert.match(L.checkStockForm({ ...base, low: { mode: "dollar", text: "200" }, high: { mode: "dollar", text: "100" } }).err, /LOW must be below HIGH/);
assert.deepEqual(L.checkStockForm({ ...base, low: { mode: "percent", text: "-5" } }).body.low, { mode: "percent", value: -5 }); // percent is fine for a new stock
assert.equal(L.checkStockForm({ ...base, vol: { mode: "absolute", text: "1.5" } }).vol.state, "error");
const ex = { symbol: "NVDA", low: { mode: "dollar", value: 100 }, high: { mode: "dollar", value: 150 }, volume: { mode: "absolute", value: 5000000 }, notes: "n" };
const ed = { editing: true, existing: ex, symbol: "NVDA", on: true, low: { mode: "dollar", text: "100" }, high: { mode: "dollar", text: "150" }, vol: { mode: "absolute", text: "5000000" }, notes: "n", prev: 120, last: 120 };
assert.equal(L.checkStockForm(ed).changed, false);
assert.deepEqual(L.checkStockForm({ ...ed, high: { mode: "dollar", text: "" }, on: false }).body, { high: null, paused: true }); // null removes
assert.deepEqual(L.checkStockForm({ ...ed, low: { mode: "dollar", text: "110" }, notes: "" }).body, { low: { mode: "dollar", value: 110 }, notes: null });
assert.match(L.checkStockForm({ ...ed, low: { mode: "dollar", text: "" }, high: { mode: "dollar", text: "" }, vol: { mode: "absolute", text: "" } }).err, /at least one/);
assert.equal(L.checkStockForm({ ...ed, low: { mode: "dollar", text: "125" } }).low.crossed, true); // 125 is above the last price 120 for a LOW
assert.match(L.thresholdSentence("low", L.evalThresholdLoose({ which: "low", mode: "dollar", text: "242", prev: 251.6, last: 250 }), 251.6), /falls to \$242\.00 \(3\.8% below Prev Close \$251\.60\)/);
assert.equal(L.usualVolumeWaits(false, { status: "OK" }), true); assert.equal(L.usualVolumeWaits(true, { status: "OK" }), false); assert.equal(L.usualVolumeWaits(true, { status: "BUILDING" }), true);
// 52-week switch: counts as an alert, sent on add, sent on change only
assert.deepEqual(L.checkStockForm({ ...base, range52: true }).body, { symbol: "NVDA", range52: true });
assert.equal(L.checkStockForm({ ...ed, range52: true }).body.range52, true);
assert.equal("range52" in L.checkStockForm({ ...ed, notes: "x" }).body, false);
assert.equal(L.ruleLabel("HIGH52"), "52W HIGH"); assert.equal(L.ruleLabel("LOW"), "LOW");
assert.deepEqual(L.range52Model({ high: 200, low: 100, sessions: 251 }, 150), { low: 100, high: 200, lowDate: undefined, highDate: undefined, pos: 50, short: false, beyond: false, ma50: null, ma200: null });
assert.deepEqual([L.range52Model({ high: 200, low: 100, sessions: 251, ma50: 175, ma200: 250 }, 150).ma50, L.range52Model({ high: 200, low: 100, sessions: 251, ma200: 250 }, 150).ma200], [75, null]);
assert.equal(L.range52Model({ high: 200, low: 100, sessions: 120 }, 210).beyond, true);
assert.match(L.range52Sentence(true, { high: 200, low: 100, sessions: 251 }), /above the 52-week high \$200\.00 or below the 52-week low \$100\.00/);
// More alerts (step 7): fast move settings, averages
assert.deepEqual(L.checkStockForm({ ...base, fast: { on: true, pct: "2,5", minutes: "10" } }).body, { symbol: "NVDA", fast: { pct: 2.5, minutes: 10 } });
assert.equal(L.checkStockForm({ ...base, fast: { on: true, pct: "0.1", minutes: "10" } }).field, "fast");
assert.deepEqual(L.checkStockForm({ ...base, averages: true }).body, { symbol: "NVDA", averages: true });
assert.equal(L.checkStockForm({ ...ed, fast: { on: false, pct: "3", minutes: "15" }, averages: true }).body.averages, true);
assert.equal("fast" in L.checkStockForm({ ...ed, notes: "x" }).body, false);
assert.deepEqual(L.moreOn({ range52: true, fast: { pct: 3, minutes: 15 } }), ["52W", "Fast 3%/15m"]);
assert.equal(L.attentionLine({ active: [] }), null);
assert.deepEqual(L.attentionLine({ active: [{ rule: "FAST", t0Ms: 2, t0Value: 96.6, thresholdAtT0: 100 }, { rule: "HIGH", t0Ms: 1, thresholdAtT0: 110 }], fast: { minutes: 15 } }), { tone: "red", title: "Fast move ▼3.4% within 15 min", sub: "and 1 more alert" });
assert.equal(L.attentionLine({ active: [{ rule: "MA200", t0Ms: 1, t0Value: 99, thresholdAtT0: 100 }] }).title, "Crossed below the 200-day average");
// News switch and split warning (step 7)
assert.deepEqual(L.checkStockForm({ ...base, averages: true, news: true }).body, { symbol: "NVDA", averages: true, news: true });
assert.match(L.checkStockForm({ ...base, news: true }).err, /at least one/); // news alone is information, not an alert
assert.equal(L.checkStockForm({ ...ed, news: true }).body.news, true);
assert.deepEqual(L.moreOn({ averages: true, news: true }), ["Avg", "News"]);
const SP = { exDate: "2026-12-07", oldRate: 1, newRate: 4 };
assert.equal(L.dayLabel("2026-12-07"), "Mon 7 Dec");
assert.equal(L.splitRatio({ exDate: "x", oldRate: 10, newRate: 1 }), "1-for-10");
assert.deepEqual(L.upcomingSplit([{ ...SP, exDate: "2026-11-01" }, SP], "2026-11-24"), SP);
assert.equal(L.upcomingSplit([{ ...SP, exDate: "2026-11-01" }], "2026-11-24"), null);
const st = { symbol: "NVDA", low: { mode: "dollar", value: 130 }, high: { mode: "percent", value: 5 }, volume: { mode: "absolute", value: 100000 } };
assert.deepEqual(L.splitRows(st, SP), [{ label: "LOW", from: "$130.00", to: "$32.50" }, { label: "Volume", from: "100,000", to: "400,000" }]);
assert.deepEqual(L.attentionLine({ active: [], split: SP, stock: st }), { tone: "amber", title: "Split 4-for-1 on Mon 7 Dec", sub: "Your LOW and Volume will be wrong after it", review: true });
assert.equal(L.attentionLine({ active: [], split: SP, stock: { ...st, splitPlan: SP } }).sub, "Your levels adjust before the open that day");
assert.equal(L.attentionLine({ active: [], split: SP, stock: { symbol: "X", high: { mode: "percent", value: 5 } } }).review, false);
assert.equal(L.attentionLine({ active: [{ rule: "HIGH", t0Ms: 1, thresholdAtT0: 110 }], split: SP, stock: st }).tone, "red"); // an alert comes first
assert.equal(L.attentionLine({ active: [], split: SP, splitDone: true, stock: st }), null); // already applied
assert.match(L.splitSentence(SP), /each share becomes 4, so prices divide by 4/);
assert.match(L.splitSentence({ ...SP, oldRate: 10, newRate: 1 }), /every 10 shares become 1, so prices multiply by 10/);
console.log("lib-check ok");

{ const m = L.dayChartModel([[Date.parse("2026-11-24T14:30:00Z"), 10], [Date.parse("2026-11-24T17:00:00Z"), 9]], 11, Date.parse("2026-11-24T18:00:00Z"), 10, "2026-11-24");
  assert.ok(m && m.path.startsWith("M0 ") && m.up === true && m.base > 0 && m.base < 32);
  assert.equal(L.dayChartModel([], NaN, NaN, 10, "2026-11-24"), null); }

// 30-day candles and the bought price
{ const days = [["2026-11-20", 1, 1.2, 0.9, 1.1], ["2026-11-23", 1.1, 1.15, 0.95, 1.0]];
  const m = L.candleModel(days, { date: "2026-11-24", o: 1.0, h: 1.3, l: 0.98, c: 1.25 }, 0.5);
  assert.equal(m.n, 3); assert.ok(m.lastLive); assert.equal(m.candles[0].up, true); assert.equal(m.candles[1].up, false);
  assert.ok(m.buyY > m.candles[0].yl, "bought line below every candle stays inside the chart"); assert.ok(m.buyY <= 113);
  assert.equal(L.candleModel(days, { date: "2026-11-23", o: 1, h: 1, l: 1, c: 1 }, undefined).n, 2, "same-day row is not added twice");
  assert.equal(L.candleModel([days[0]], null, 1), null); }
{ const base = { editing: false, symbol: "NVDA", on: true, low: { mode: "dollar", text: "" }, high: { mode: "dollar", text: "" }, vol: { mode: "multiple", text: "2" } };
  assert.equal(L.checkStockForm({ ...base, bought: "$0,65" }).body.boughtPrice, 0.65);
  assert.match(L.checkStockForm({ ...base, bought: "abc" }).err, /Bought price/);
  const ed = { ...base, editing: true, existing: { symbol: "NVDA", volume: { mode: "multiple", value: 2 }, boughtPrice: 0.65 } };
  assert.equal(L.checkStockForm({ ...ed, bought: "0.65" }).changed, false);
  assert.deepEqual(L.checkStockForm({ ...ed, bought: "" }).body, { boughtPrice: null }); }
console.log("candles ok");

// Σ WLX: equal-weight index, ETFs left out
{ const d = (c1, c2, c3) => [["2026-11-20", 1, 1, 1, c1], ["2026-11-23", 1, 1, 1, c2], ["2026-11-24", 1, 1, 1, c3]];
  const vms = [
    { sym: "A", inIndex: true, changePct: 2, date: "2026-11-25", days: d(10, 11, 11), fresh: "fresh", ageS: 10 },
    { sym: "B", inIndex: true, changePct: -1, date: "2026-11-25", days: d(20, 20, 18), fresh: "fresh", ageS: 400 },
    { sym: "E", inIndex: false, changePct: 9, date: "2026-11-25", days: d(1, 2, 3) }];
  const m = L.wlxModel(vms, true);
  assert.equal(m.members, 2); assert.deepEqual(m.left, ["E"]);
  assert.equal(m.todayPct, 0.5); assert.equal(m.upCount, 1); assert.equal(m.quietCount, 1);
  assert.deepEqual(m.rows.map((r) => [r.sym, r.share]), [["A", 1], ["B", -0.5]]);
  // 100 -> avg(+10%, 0%) = 105 -> avg(0%, -10%) = 99.75 -> today +0.5% = 100.24875
  assert.ok(Math.abs(m.level - 100.24875) < 1e-9); assert.ok(m.chart.lastLive); assert.equal(m.chart.first, "2026-11-20");
  assert.ok(Math.abs(m.todayPts - (100.24875 - 99.75)) < 1e-9, "points = level now minus level before");
  assert.ok(Math.abs(m.rows.reduce((a, r) => a + r.points, 0) - m.todayPts) < 1e-9, "the stocks' points add up to the total");
  const pre = L.wlxModel(vms.map((v) => ({ ...v, date: "2026-11-24" })), false);
  assert.ok(Math.abs(pre.level - 99.75) < 1e-9, "no live step when the last session is already a daily bar"); assert.equal(pre.chart.lastLive, false); assert.equal(pre.quietCount, 0);
  const sp = L.wlxModel([{ ...vms[0], split: { exDate: "2026-11-25" } }, vms[1]], true);
  assert.equal(sp.todayPct, -1); assert.equal(sp.rows.find((r) => r.sym === "A").split, true);
  const base = { editing: false, symbol: "XLE", on: true, low: { mode: "dollar", text: "" }, high: { mode: "dollar", text: "" }, vol: { mode: "multiple", text: "2" } };
  assert.equal(L.checkStockForm({ ...base, wlx: false }).body.wlxOut, true);
  assert.equal(L.checkStockForm({ ...base, wlx: true }).body.wlxOut, undefined);
  const ed = { ...base, editing: true, existing: { symbol: "XLE", volume: { mode: "multiple", value: 2 } } };
  assert.deepEqual(L.checkStockForm({ ...ed, wlx: false }).body, { wlxOut: true });
  assert.deepEqual(L.checkStockForm({ ...ed, existing: { ...ed.existing, wlxOut: true }, wlx: true }).body, { wlxOut: false }); }
// SPY comparison line and the bought-price alert switch
{ const d = (c1, c2, c3) => [["2026-11-20", 1, 1, 1, c1], ["2026-11-23", 1, 1, 1, c2], ["2026-11-24", 1, 1, 1, c3]];
  const vms = [{ sym: "A", inIndex: true, changePct: 2, date: "2026-11-25", days: d(10, 11, 11), fresh: "fresh", ageS: 10 }];
  const m = L.wlxModel(vms, true, undefined, { days: d(400, 404, 402), pct: 1 });
  assert.ok(m.chart.spyPath.startsWith("M") && m.chart.spyPath.split("L").length === 4, "SPY: 3 daily points and the live one");
  assert.ok(Math.abs(m.spyLevel - 100.5 * 1.01) < 1e-9); assert.equal(m.spyPct, 1);
  assert.equal(L.wlxModel(vms, true, undefined, { days: [["2026-11-23", 1, 1, 1, 404]], pct: 1 }).chart.spyPath, "", "no SPY line without the first date");
  assert.ok(Math.abs(L.spyMove({ last: { p: 101 }, prev: { close: 100 } }, true) - 1) < 1e-9);
  assert.ok(Number.isNaN(L.spyMove({ w52: { days: d(1, 2, 3) } }, true)));
  assert.ok(Math.abs(L.spyMove({ w52: { days: d(1, 2, 3) } }, false) - 50) < 1e-9);
  const base = { editing: false, symbol: "BATL", on: true, low: { mode: "dollar", text: "" }, high: { mode: "dollar", text: "" }, vol: { mode: "multiple", text: "" } };
  assert.deepEqual(L.checkStockForm({ ...base, bought: "0.65", boughtAlert: true }).body, { symbol: "BATL", boughtPrice: 0.65, boughtAlert: true });
  assert.match(L.checkStockForm({ ...base, bought: "", boughtAlert: true }).err, /bought price|Bought price/);
  assert.match(L.checkStockForm({ ...base, bought: "0.65", boughtAlert: false }).err, /at least one alert/);
  const ed = { ...base, editing: true, existing: { symbol: "BATL", boughtPrice: 0.65, high: { mode: "dollar", value: 1 } }, high: { mode: "dollar", text: "1" } };
  assert.deepEqual(L.checkStockForm({ ...ed, bought: "0.65", boughtAlert: true }).body, { boughtAlert: true });
  assert.equal(L.attentionLine({ active: [{ rule: "BOUGHT", t0Ms: 1, t0Value: 0.6, thresholdAtT0: 0.65 }] }).title, "Crossed below your bought price $0.6500"); }
{ const dv = [{ exDate: "2026-12-22", rate: 0.25 }, { exDate: "2027-03-22", rate: 0.25 }];
  assert.equal(L.dividendNote(dv, "2026-12-21", 50).text, "Ex-dividend Tue 22 Dec: $0.25 a share (0.5%). The price drops by about this that day.");
  assert.equal(L.dividendNote(dv, "2026-12-22", 50).today, true);
  assert.equal(L.dividendNote(dv, "2026-12-01", 50), null, "more than 14 days ahead");
  assert.equal(L.dividendNote([{ exDate: "2026-12-22", rate: 0.2575 }], "2026-12-21").text.startsWith("Ex-dividend Tue 22 Dec: $0.2575 a share."), true); }
{ // 30 stored days + the current session = 31 points, each at its own x, both lines ending together
  const ds = Array.from({ length: 30 }, (_, i) => [new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10), 1, 1, 1, 100 + i]);
  const m = L.wlxModel([{ sym: "A", inIndex: true, changePct: 1, date: "2026-11-02", days: ds, fresh: "fresh", ageS: 1 }], true, undefined, { days: ds, pct: 1 });
  const xs = (p) => p.split(/[ML]/).filter(Boolean).map((q) => Number(q.split(" ")[0]));
  for (const p of [m.chart.path, m.chart.spyPath]) { const x = xs(p); assert.equal(x.length, 31); assert.equal(new Set(x).size, 31, "no stacked points"); assert.equal(x[0], 6); assert.equal(x[30], 296); } }
console.log("spy+bought+dividend ok");
console.log("wlx ok");
