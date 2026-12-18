/** /api/state sends each stock's last session before the first poll of the day, so the card has a reference (display only). */
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import { handleFetch } from "../../src/worker/index";
import { FakeD1, fakeFetch, jsonRes } from "./fake-d1";

const CODE = "c".repeat(40);
const BEFORE_OPEN = Date.parse("2026-11-25T12:00:00Z"); // Wed 25 Nov, 07:00 ET
const OPEN = Date.parse("2026-11-25T15:00:00Z"); // 10:00 ET
let d: FakeD1;
let f: ReturnType<typeof fakeFetch>;
const env = (): Env => ({
  DB: d.asD1(), ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
  ALPACA_KEY_ID: "k", ALPACA_SECRET_KEY: "s", TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "42",
  TELEGRAM_WEBHOOK_SECRET: "w".repeat(24), DASHBOARD_ACCESS_CODE: CODE,
});
const api = (now: number, path: string, body?: unknown) =>
  handleFetch(new Request(`https://x.example${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${CODE}`, "cf-connecting-ip": "1.1.1.1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), env(), { fetch: f, now: () => now, sleep: async () => {} });
const seed = (date: string, symbol: string, close: number, extra: Record<string, unknown> = {}) =>
  d.prepare("INSERT INTO market_state (date, symbol, json, updated_ms) VALUES (?, ?, ?, ?)")
    .bind(date, symbol, JSON.stringify({ symbol, date, last: { t: Date.parse(date + "T20:59:00Z"), p: close, s: 1 }, prev: { symbol, date: "x", close: close - 1, high: 0, low: 0 }, open: close - 0.5, ...extra }), 0).run();
const state = async (now: number) => (await (await api(now, "/api/state")).json()) as { lastSession: Record<string, unknown>[]; market: unknown[] };

beforeEach(async () => {
  d = new FakeD1();
  f = fakeFetch({
    "api.telegram.org": () => jsonRes({ ok: true, result: { message_id: 1 } }),
    "/v2/stocks/snapshots": () => jsonRes({ AAPL: { latestTrade: { t: "2026-11-24T20:59:00Z", p: 110, s: 1 } } }),
  });
  expect((await api(BEFORE_OPEN, "/api/stocks", { symbol: "AAPL", high: { mode: "dollar", value: 300 } })).status).toBe(201);
});

describe("last session on the dashboard", () => {
  it("before the open: the newest earlier row per stock, without engine-only fields", async () => {
    await seed("2026-11-23", "AAPL", 100);
    await seed("2026-11-24", "AAPL", 110, { minutePrices: [[1, 2]], news: { seenMs: 1 } });
    const s = await state(BEFORE_OPEN);
    expect(s.market).toEqual([]);
    expect(s.lastSession).toHaveLength(1);
    expect(s.lastSession[0]).toMatchObject({ symbol: "AAPL", date: "2026-11-24", last: { p: 110 }, open: 109.5 });
    expect(s.lastSession[0]).not.toHaveProperty("minutePrices");
    expect(s.lastSession[0]).not.toHaveProperty("news");
  });
  it("not sent while the market is open, nor once today's row exists", async () => {
    await seed("2026-11-24", "AAPL", 110);
    expect((await state(OPEN)).lastSession).toEqual([]);
    await seed("2026-11-25", "AAPL", 111);
    expect((await state(BEFORE_OPEN)).lastSession).toEqual([]);
  });
});

describe("bought price (my holding)", () => {
  const put = (body: unknown) => handleFetch(new Request("https://x.example/api/stocks/AAPL", {
    method: "PUT", headers: { authorization: `Bearer ${CODE}`, "cf-connecting-ip": "1.1.1.1", "content-type": "application/json" }, body: JSON.stringify(body),
  }), env(), { fetch: f, now: () => BEFORE_OPEN, sleep: async () => {} });
  const stock = async () => ((await (await api(BEFORE_OPEN, "/api/stocks")).json()) as { stocks: Record<string, unknown>[] }).stocks[0]!;
  it("is saved, rounded, rejected when not a price, and cleared with null", async () => {
    expect((await put({ boughtPrice: 0.654321 })).status).toBe(200);
    expect((await stock()).boughtPrice).toBe(0.6543);
    expect((await put({ boughtPrice: -1 })).status).toBe(400);
    expect((await put({ boughtPrice: "x" })).status).toBe(400);
    expect((await stock()).boughtPrice).toBe(0.6543);
    expect((await put({ boughtPrice: null })).status).toBe(200);
    expect((await stock())).not.toHaveProperty("boughtPrice");
  });
  it("saves the WLX switch (left out = true) and clears it with false", async () => {
    expect((await put({ wlxOut: true })).status).toBe(200);
    expect((await stock()).wlxOut).toBe(true);
    expect((await put({ wlxOut: "yes" })).status).toBe(400);
    expect((await put({ wlxOut: false })).status).toBe(200);
    expect((await stock())).not.toHaveProperty("wlxOut");
  });
});
