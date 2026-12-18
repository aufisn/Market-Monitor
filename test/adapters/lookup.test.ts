/** The Add check: a symbol needs prices, and its company or fund name comes back as confirmation (display only). */
import { beforeEach, describe, expect, it } from "vitest";
import { shortName } from "../../src/adapters/alpaca";
import type { Env } from "../../src/worker/env";
import { handleFetch } from "../../src/worker/index";
import { FakeD1, fakeFetch, jsonRes } from "./fake-d1";

const CODE = "c".repeat(40);
const NOW = Date.parse("2026-11-25T12:00:00Z");
let d: FakeD1;
let f: ReturnType<typeof fakeFetch>;
const env = (): Env => ({
  DB: d.asD1(), ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
  ALPACA_KEY_ID: "k", ALPACA_SECRET_KEY: "s", TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "42",
  TELEGRAM_WEBHOOK_SECRET: "w".repeat(24), DASHBOARD_ACCESS_CODE: CODE,
});
const api = (path: string, body?: unknown) =>
  handleFetch(new Request(`https://x.example${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${CODE}`, "cf-connecting-ip": "1.1.1.1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), env(), { fetch: f, now: () => NOW, sleep: async () => {} });
const ASSETS: Record<string, unknown> = {
  BATL: { symbol: "BATL", name: "Battalion Oil Corporation Common Stock", exchange: "AMEX", status: "active", class: "us_equity" },
  XLE: { symbol: "XLE", name: "Energy Select Sector SPDR Fund", exchange: "ARCA", status: "active", class: "us_equity" },
  OLDX: { symbol: "OLDX", name: "Old Corp Common Stock", exchange: "NYSE", status: "inactive", class: "us_equity" },
};
const snap = { latestTrade: { t: "2026-11-24T20:59:00Z", p: 1, s: 1 } };

beforeEach(() => {
  d = new FakeD1();
  f = fakeFetch({
    "paper-api.alpaca.markets/v2/assets/": (url) => {
      const sym = decodeURIComponent(url.split("/v2/assets/")[1]!.split("?")[0]!);
      return ASSETS[sym] ? jsonRes(ASSETS[sym]) : new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    },
    "/v2/stocks/snapshots": (url) => {
      const sym = new URL(url).searchParams.get("symbols")!;
      return jsonRes(sym === "NOPE" ? {} : { [sym]: snap });
    },
  });
});

describe("symbol check with the name", () => {
  it("returns the short name, exchange and kind", async () => {
    expect(await (await api("/api/lookup?symbol=batl")).json()).toEqual({ symbol: "BATL", found: true, name: "Battalion Oil Corporation", exchange: "NYSE American", kind: "stock" });
    expect(await (await api("/api/lookup?symbol=XLE")).json()).toMatchObject({ found: true, name: "Energy Select Sector SPDR Fund", exchange: "NYSE Arca", kind: "fund" });
  });
  it("refuses unknown and delisted symbols, and bad input", async () => {
    expect(await (await api("/api/lookup?symbol=NOPE")).json()).toMatchObject({ symbol: "NOPE", found: false });
    expect(await (await api("/api/lookup?symbol=OLDX")).json()).toMatchObject({ found: false, reason: "OLDX is no longer traded (delisted)." });
    expect((await api("/api/lookup?symbol=" + encodeURIComponent("$$$"))).status).toBe(400);
  });
  it("adding saves the name; a failed name lookup does not block a symbol with prices", async () => {
    expect((await api("/api/stocks", { symbol: "BATL", low: { mode: "dollar", value: 0.4 } })).status).toBe(201);
    expect((await api("/api/stocks", { symbol: "ZZZ", low: { mode: "dollar", value: 1 } })).status).toBe(201); // prices, no asset row
    const stocks = ((await (await api("/api/stocks")).json()) as { stocks: { symbol: string; name?: string }[] }).stocks;
    expect(stocks.find((s) => s.symbol === "BATL")?.name).toBe("Battalion Oil Corporation");
    expect(stocks.find((s) => s.symbol === "ZZZ")).not.toHaveProperty("name");
    expect((await api("/api/stocks", { symbol: "OLDX", low: { mode: "dollar", value: 1 } })).status).toBe(422);
    expect(f.calls.every((c) => !/\/v2\/orders|\/v2\/positions/.test(c.url) && (c.init?.method ?? "GET") === "GET")).toBe(true);
  });
  it("the name cannot be set from the form, and a lookup fills it in for an older stock", async () => {
    expect((await api("/api/stocks", { symbol: "ZZZ", low: { mode: "dollar", value: 1 } })).status).toBe(201);
    expect((await api("/api/stocks", { symbol: "QQQQ", name: "x", low: { mode: "dollar", value: 1 } })).status).toBe(400);
    ASSETS.ZZZ = { symbol: "ZZZ", name: "Zed Holdings Inc. Class A Common Stock", exchange: "NASDAQ", status: "active", class: "us_equity" };
    expect(await (await api("/api/lookup?symbol=ZZZ")).json()).toMatchObject({ name: "Zed Holdings Inc." });
    const stocks = ((await (await api("/api/stocks")).json()) as { stocks: { symbol: string; name?: string }[] }).stocks;
    expect(stocks.find((s) => s.symbol === "ZZZ")?.name).toBe("Zed Holdings Inc.");
    delete (ASSETS as Record<string, unknown>).ZZZ;
  });
});

describe("shortName", () => {
  it("drops share-class wording", () => {
    expect(shortName("NVIDIA Corporation Common Stock")).toBe("NVIDIA Corporation");
    expect(shortName("Alphabet Inc. Class A Common Stock")).toBe("Alphabet Inc.");
    expect(shortName("Taiwan Semiconductor Manufacturing Company Ltd. American Depositary Shares")).toBe("Taiwan Semiconductor Manufacturing Company Ltd.");
    expect(shortName("Energy Select Sector SPDR Fund")).toBe("Energy Select Sector SPDR Fund");
  });
});
