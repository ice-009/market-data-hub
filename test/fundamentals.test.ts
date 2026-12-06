import { cpSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKey, type Scope } from "../src/auth/keys.js";
import { writeKv, type Db } from "../src/db.js";
import { FetchBusyError, MAX_TRIES, STOP_AFTER_FAILURES, fetchFundamentals, recentResultSymbols, takeFetchLease } from "../src/fundamentals/fetch.js";
import { importDumps } from "../src/fundamentals/importer.js";
import { companyFromDump, detectCurrency, dumpPeriods, mapValues, type Dump } from "../src/fundamentals/mapping.js";
import { SourceError, type FundamentalsSource } from "../src/fundamentals/source.js";
import { deriveAvailability, readFundamentals, writeCompany } from "../src/fundamentals/store.js";
import { BACKOFF_MS, MIN_GAP_MS, Throttle, YahooSource, flattenSummary, timeseriesTables, type YahooUrls } from "../src/fundamentals/yahoo.js";
import { FUNDAMENTALS_RETRY_MS, FUNDAMENTALS_WEEK_MS, fundamentalsDue } from "../src/jobs/scheduler.js";
import { createLogger } from "../src/log.js";
import { markDay } from "../src/nse/store.js";
import { indexValuations, marketLiquidity } from "../src/reference/liquidity.js";
import { DAY_MS, isoDay, parseIsoDay } from "../src/time.js";
import { makeHub, type TestHub } from "./support/hub.js";
import { fakeTime } from "./support/nse.js";

// Company fundamentals, market liquidity and index valuations for Tradex's
// value screen (market-data-hub#65). The dumps in fixtures/fundamentals are
// real yfinance dumps from the Dec 2026 research run, trimmed to the rows the
// hub serves: TCS (a plain rupee reporter), INFY (labelled USD, statements in
// USD), HCLTECH (labelled USD, statements in rupees), HDFCBANK (a bank: no
// EBIT) and NIFTYBEES (an ETF: no statements). yahoo-TCS.json is the TCS dump
// in the shape of Yahoo's quoteSummary and fundamentals-timeseries answers as
// yfinance parses them — Yahoo answered 429 to every request from this machine
// while the fetcher was written, so it couldn't be recorded live.

const d = (iso: string) => parseIsoDay(iso)!;
const FIXTURES = new URL("./fixtures/fundamentals/", import.meta.url);
const dump = (symbol: string) => JSON.parse(readFileSync(new URL(`${symbol}.json`, FIXTURES), "utf8")) as Dump;
const quiet = createLogger({ level: "error", secrets: [], write: () => {} });

let t: TestHub;
const dirs: string[] = [];
afterEach(() => {
  t?.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-fund-"));
  dirs.push(dir);
  return dir;
}

function meeting(db: Db, symbol: string, day: string, purpose = "Financial Results To consider and approve the financial results") {
  db.prepare("insert into results_events (symbol, date, company, purpose) values (?, ?, ?, ?)").run(symbol, d(day), symbol, purpose);
}

const periodRow = (db: Db, symbol: string, type: string, end: string) =>
  db.prepare("select available_from, available_source from fund_periods where symbol = ? and period_type = ? and period_end = ?").get(symbol, type, d(end)) as { available_from: number; available_source: string };

describe("mapping Yahoo's rows to the served values", () => {
  it("takes each value from its statement, by Yahoo's row name with or without spaces", () => {
    const values = mapValues({
      income: { "Total Revenue": 100, EBIT: 30, "Operating Income": 28, "Net Income Common Stockholders": 20, "Net Income": 21, "Diluted EPS": 5 },
      balance: { "Stockholders Equity": 400, "Ordinary Shares Number": 4, NetPPE: 90, "Cash Cash Equivalents And Short Term Investments": null, "Cash And Cash Equivalents": 12 },
      cashflow: { "Free Cash Flow": 15, "Capital Expenditure": -7, "Cash Dividends Paid": -9 },
    }, 2);
    expect(values).toEqual({ revenue: 200, ebit: 60, operatingIncome: 56, netIncome: 40, dilutedEps: 10, equity: 800, sharesOutstanding: 4, netPpe: 180, cash: 24, freeCashFlow: 30, capex: -14, dividendsPaid: -18 });
  });

  it("never reads a value from another statement's table", () => {
    expect(mapValues({ income: { "Total Assets": 5 }, cashflow: { "Total Revenue": 7 } })).toEqual({});
  });

  it("turns a dump into annual and quarterly periods, newest first, leaving out dates with no values", () => {
    const periods = dumpPeriods(dump("TCS"));
    const annual = periods.filter((p) => p.type === "annual").map((p) => isoDay(p.end));
    const quarterly = periods.filter((p) => p.type === "quarter").map((p) => isoDay(p.end));
    // Yahoo lists a fifth balance-sheet year (2022) with every row empty: no period.
    expect(annual).toEqual(["2026-03-31", "2025-03-31", "2024-03-31", "2023-03-31"]);
    expect(quarterly).toEqual(["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31", "2025-06-30"]);
    const fy26 = periods[0].values;
    expect(fy26).toMatchObject({ revenue: expect.any(Number), netIncome: expect.any(Number), ebit: expect.any(Number), totalAssets: expect.any(Number), operatingCashFlow: expect.any(Number), sharesOutstanding: expect.any(Number) });
    // A date in one statement only still makes a period.
    expect(dumpPeriods({ info: {}, bs: { "2021-03-31": { "Total Assets": 5 } } })).toEqual([{ type: "annual", end: d("2021-03-31"), values: { totalAssets: 5 } }]);
  });

  it("serves a bank without EBIT (and its net income from the common-stockholders row)", () => {
    const company = companyFromDump("HDFCBANK", dump("HDFCBANK"), 94.5);
    const fy = company.periods[0].values;
    expect(fy.ebit).toBeUndefined();
    expect(fy.netIncome).toBe(dump("HDFCBANK").fin!["2026-03-31"]["Net Income Common Stockholders"]);
    expect(company).toMatchObject({ symbol: "HDFCBANK", sector: "Financial Services", currency: "INR", currencyCall: { factor: 1, reportedIn: "INR" } });
  });
});

describe("the statements' currency", () => {
  it("converts INFY, whose numbers are in dollars: profit × rate is near market cap ÷ P/E", () => {
    const infy = dump("INFY");
    expect(detectCurrency(infy, 94.5)).toEqual({ reportedIn: "USD", labelled: "USD", factor: 94.5, basis: "earnings" });
    const company = companyFromDump("INFY", infy, 94.5);
    const raw = infy.fin!["2026-03-31"];
    const fy = company.periods[0].values;
    expect(company.currency).toBe("INR");
    expect(fy.netIncome).toBeCloseTo(raw["Net Income Common Stockholders"]! * 94.5, 0);
    expect(fy.revenue).toBeCloseTo(raw["Total Revenue"]! * 94.5, 0);
    // Share counts are never converted.
    expect(company.periods.find((p) => p.type === "annual" && p.values.sharesOutstanding)!.values.sharesOutstanding).toBe(infy.bs!["2026-03-31"]["Ordinary Shares Number"]);
    // The quote snapshot is Yahoo's, in rupees already.
    expect(company.marketCap).toBe(infy.info.marketCap);
  });

  it("leaves HCLTECH alone: labelled USD, but its numbers are rupees", () => {
    const hcl = dump("HCLTECH");
    expect(hcl.info.financialCurrency).toBe("USD");
    expect(detectCurrency(hcl, 94.5)).toEqual({ reportedIn: "INR", labelled: "USD", factor: 1, basis: "earnings" });
    expect(companyFromDump("HCLTECH", hcl, 94.5).periods[0].values.netIncome).toBe(hcl.fin!["2026-03-31"]["Net Income Common Stockholders"]);
  });

  it("falls back to price-to-sales without a P/E, then to the label", () => {
    const loss: Dump = { info: { financialCurrency: "USD", marketCap: 1e12, priceToSalesTrailing12Months: 5 }, fin: { "2026-03-31": { "Total Revenue": 2e11 / 94.5, "Net Income Common Stockholders": -1e9 } } };
    expect(detectCurrency(loss, 94.5)).toMatchObject({ reportedIn: "USD", factor: 94.5, basis: "sales" });
    const rupees: Dump = { ...loss, fin: { "2026-03-31": { "Total Revenue": 2e11 } } };
    expect(detectCurrency(rupees, 94.5)).toMatchObject({ reportedIn: "INR", factor: 1, basis: "sales" });
    expect(detectCurrency({ info: { financialCurrency: "USD" } }, 94.5)).toMatchObject({ reportedIn: "USD", factor: 94.5, basis: "label_unchecked" });
    expect(detectCurrency({ info: { financialCurrency: "EUR" } }, 94.5)).toMatchObject({ reportedIn: "EUR", factor: 1 });
    expect(companyFromDump("X", { info: { financialCurrency: "EUR" } }, 94.5).currency).toBe("EUR");
  });
});

describe("when a period's numbers became public (available_from)", () => {
  const store = (db: Db, symbol: string, periods: Array<[type: "annual" | "quarter", end: string]>) =>
    writeCompany(db, { ...companyFromDump(symbol, { info: {} }, 94.5), periods: periods.map(([type, end]) => ({ type, end: d(end), values: { revenue: 1 } })) }, { source: "test", fetchedAt: 0 });

  it("estimates SEBI's deadlines without a board meeting: 45 days after a quarter, 60 after the year and its last quarter", () => {
    t = makeHub();
    store(t.db, "ACME", [["annual", "2026-03-31"], ["quarter", "2026-03-31"], ["quarter", "2026-06-30"], ["quarter", "2025-12-31"]]);
    expect(periodRow(t.db, "ACME", "annual", "2026-03-31")).toEqual({ available_from: d("2026-05-30"), available_source: "estimate" });
    expect(periodRow(t.db, "ACME", "quarter", "2026-03-31").available_from).toBe(d("2026-05-30"));
    expect(periodRow(t.db, "ACME", "quarter", "2026-06-30").available_from).toBe(d("2026-08-14"));
    expect(periodRow(t.db, "ACME", "quarter", "2025-12-31").available_from).toBe(d("2026-02-14"));
  });

  it("uses the results board meeting within 75 days, plus one day; the latest one when it was postponed", () => {
    t = makeHub();
    meeting(t.db, "ACME", "2026-07-20");
    meeting(t.db, "ACME", "2026-07-28"); // postponed to here
    meeting(t.db, "ACME", "2026-08-05", "Fund Raising To consider raising funds"); // not results
    meeting(t.db, "ACME", "2026-10-20"); // the next quarter's
    store(t.db, "ACME", [["quarter", "2026-06-30"], ["quarter", "2026-09-30"]]);
    expect(periodRow(t.db, "ACME", "quarter", "2026-06-30")).toEqual({ available_from: d("2026-07-29"), available_source: "board_meeting" });
    expect(periodRow(t.db, "ACME", "quarter", "2026-09-30")).toEqual({ available_from: d("2026-10-21"), available_source: "board_meeting" });
  });

  it("ignores a meeting more than 75 days after the period, and picks up one announced later", () => {
    t = makeHub();
    meeting(t.db, "ACME", "2026-09-20");
    store(t.db, "ACME", [["quarter", "2026-06-30"]]);
    expect(periodRow(t.db, "ACME", "quarter", "2026-06-30").available_source).toBe("estimate");
    meeting(t.db, "ACME", "2026-08-10", "Results/Dividend");
    expect(deriveAvailability(t.db)).toBe(1);
    expect(periodRow(t.db, "ACME", "quarter", "2026-06-30")).toEqual({ available_from: d("2026-08-11"), available_source: "board_meeting" });
    expect(deriveAvailability(t.db)).toBe(0);
  });
});

describe("importing yfinance dumps", () => {
  function seedDir() {
    const dir = tempDir();
    cpSync(new URL(".", FIXTURES), dir, { recursive: true, filter: (src) => !path.basename(src).startsWith("yahoo-") });
    writeFileSync(path.join(dir, "BROKEN.json"), "{not json");
    utimesSync(path.join(dir, "TCS.json"), new Date("2026-12-06T08:00:00Z"), new Date("2026-12-06T08:00:00Z"));
    return dir;
  }

  it("imports every company with statements, skips ETFs, reports bad files and converts dollar reporters", () => {
    t = makeHub();
    const report = importDumps(t.db, seedDir(), { usdInr: 94.5 });
    expect(report).toMatchObject({ files: 6, imported: 4, skipped: ["NIFTYBEES"], converted: [{ symbol: "INFY", factor: 94.5 }], relabelled: ["HCLTECH"] });
    expect(report.bad.map((bad) => bad.file)).toEqual(["BROKEN.json"]);
    const row = t.db.prepare("select * from fund_companies where symbol = 'INFY'").get() as Record<string, unknown>;
    expect(row).toMatchObject({ currency: "INR", reported_in: "USD", labelled_currency: "USD", fx_factor: 94.5, fx_basis: "earnings", usd_inr: 94.5, source: "yfinance_dump" });
    expect((t.db.prepare("select fetched_at from fund_companies where symbol = 'TCS'").get() as { fetched_at: number }).fetched_at).toBe(Date.parse("2026-12-06T08:00:00Z"));
  });

  it("re-imports as upserts: no duplicates, values replaced, nothing deleted", () => {
    t = makeHub();
    const dir = seedDir();
    importDumps(t.db, dir);
    const count = () => (t.db.prepare("select count(*) as n from fund_periods").get() as { n: number }).n;
    const before = count();
    const tcs = JSON.parse(readFileSync(path.join(dir, "TCS.json"), "utf8")) as Dump;
    tcs.fin!["2026-03-31"]["Total Revenue"] = 123;
    for (const table of [tcs.fin!, tcs.bs!, tcs.cf!]) delete table["2023-03-31"];
    writeFileSync(path.join(dir, "TCS.json"), JSON.stringify(tcs));
    importDumps(t.db, dir);
    expect(count()).toBe(before);
    const [company] = readFundamentals(t.db, { asOf: d("2026-12-31"), symbols: ["TCS"] });
    expect(company.annual[0].values.revenue).toBe(123);
    expect(company.annual.map((p) => isoDay(p.end))).toContain("2023-03-31");
  });
});

describe("reading fundamentals point in time", () => {
  it("returns only periods public by asOf, newest first, capped as asked", () => {
    t = makeHub();
    meeting(t.db, "TCS", "2026-10-09");
    meeting(t.db, "TCS", "2026-07-09");
    importDumps(t.db, (() => {
      const dir = tempDir();
      cpSync(new URL("TCS.json", FIXTURES), path.join(dir, "TCS.json"));
      return dir;
    })());
    const asOf = (day: string, cap = {}) => readFundamentals(t.db, { asOf: d(day), ...cap })[0];
    expect(asOf("2026-10-09").quarterly[0].end).toBe(d("2026-06-30"));
    expect(asOf("2026-10-10").quarterly[0]).toMatchObject({ end: d("2026-09-30"), availableFrom: d("2026-10-10"), estimated: false });
    expect(asOf("2026-10-10", { maxAnnual: 2, maxQuarterly: 3 })).toMatchObject({ annual: [expect.anything(), expect.anything()], quarterly: [expect.anything(), expect.anything(), expect.anything()] });
    // Before anything was public, the company isn't listed at all.
    expect(readFundamentals(t.db, { asOf: d("2022-01-01") })).toEqual([]);
    for (const company of readFundamentals(t.db, { asOf: d("2025-01-01") })) for (const p of [...company.annual, ...company.quarterly]) expect(p.availableFrom).toBeLessThanOrEqual(d("2025-01-01"));
  });
});

/** A hub with the fixtures imported, its app and a key. */
async function served(scopes: Scope[] = ["history"]) {
  t = makeHub({ clock: () => Date.parse("2026-12-06T12:00:00Z") });
  const app = t.app();
  const { key } = createKey(t.db, "test", scopes);
  const get = async (url: string) => {
    const res = await app.request(url, { headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { companies: Array<Record<string, unknown>> } };
  };
  return { get };
}

describe("GET /v1/fundamentals/latest and /v1/fundamentals", () => {
  it("answers not_ready before anything is stored, and needs the history scope", async () => {
    const { get } = await served();
    expect((await get("/v1/fundamentals/latest")).status).toBe(503);
    const fo = await served(["fo"]);
    expect((await fo.get("/v1/fundamentals/latest")).status).toBe(403);
  });

  it("serves every company in the contract's shape", async () => {
    const { get } = await served();
    const dir = tempDir();
    cpSync(new URL(".", FIXTURES), dir, { recursive: true, filter: (src) => !path.basename(src).startsWith("yahoo-") });
    utimesSync(path.join(dir, "TCS.json"), new Date("2026-12-06T08:00:00Z"), new Date("2026-12-06T08:00:00Z"));
    importDumps(t.db, dir);
    const latest = await get("/v1/fundamentals/latest?asOf=2026-12-02");
    expect(latest.status).toBe(200);
    expect(latest.body.asOf).toBe("2026-12-02");
    expect(latest.body.companies.map((c) => c.symbol)).toEqual(["HCLTECH", "HDFCBANK", "INFY", "TCS"]);
    const tcs = latest.body.companies.find((c) => c.symbol === "TCS")!;
    expect(Object.keys(tcs)).toEqual(["symbol", "name", "sector", "industry", "currency", "reportedIn", "fetchedAt", "quote", "annual", "quarterly"]);
    expect(tcs).toMatchObject({ name: "Tata Consultancy Services Limited", sector: "Technology", currency: "INR", reportedIn: "INR", fetchedAt: "2026-12-06", quote: { marketCap: 9211651031040, trailingDividendYield: 0.0264, sharesOutstanding: 3618087518 } });
    const annual = tcs.annual as Array<{ end: string; availableFrom: string; values: Record<string, number> }>;
    expect(annual.length).toBeLessThanOrEqual(5);
    expect(annual[0]).toMatchObject({ end: "2026-03-31", availableFrom: "2026-05-30" });
    expect(Object.keys(annual[0])).toEqual(["end", "availableFrom", "values"]);
    expect((tcs.quarterly as unknown[]).length).toBeLessThanOrEqual(8);
    const infy = latest.body.companies.find((c) => c.symbol === "INFY")!;
    expect(infy).toMatchObject({ currency: "INR", reportedIn: "USD" });

    const some = await get("/v1/fundamentals/latest?asOf=2026-12-02&symbols=tcs,INFY");
    expect(some.body.companies.map((c) => c.symbol)).toEqual(["INFY", "TCS"]);

    const one = await get("/v1/fundamentals?symbols=TCS,NOSUCH&asOf=2026-12-02");
    expect(one.status).toBe(200);
    expect(one.body.missing).toEqual(["NOSUCH"]);
    expect((one.body.companies[0].annual as Array<{ estimated?: boolean }>)[0].estimated).toBe(true);
  });

  it("rejects bad parameters", async () => {
    const { get } = await served();
    expect((await get("/v1/fundamentals")).status).toBe(400);
    expect((await get("/v1/fundamentals?symbols=TCS&asOf=02-12-2026")).status).toBe(400);
    expect((await get("/v1/fundamentals/latest?symbols=TC$")).status).toBe(400);
    expect((await get(`/v1/fundamentals?symbols=${Array.from({ length: 51 }, (_, i) => `S${i}`).join(",")}`)).status).toBe(400);
  });
});

describe("market liquidity", () => {
  /** `n` sessions ending 2026-12-02 (weekdays), each symbol's close × volume from `value(i)` (i = 0 oldest). */
  function sessions(db: Db, n: number, symbols: Record<string, { series?: string; value: (i: number) => number | null; deliv?: number }>) {
    const days: number[] = [];
    for (let day = d("2026-12-02"); days.length < n; day -= DAY_MS) if (![0, 6].includes(new Date(day).getUTCDay())) days.unshift(day);
    const insert = db.prepare("insert into cash_bhav (symbol, day, series, prev_close, o, h, l, c, v, deliv_pct) values (?, ?, ?, 10, 10, 10, 10, 10, ?, ?)");
    days.forEach((day, i) => {
      markDay(db, "cash_bhav", day, "ok", 1, 0);
      for (const [symbol, spec] of Object.entries(symbols)) {
        const value = spec.value(i);
        if (value !== null) insert.run(symbol, day, spec.series ?? "EQ", value / 10, spec.deliv ?? null);
      }
    });
    return days;
  }

  it("is the median traded value over the last 60 sessions, in crore, with sessions and delivery %", () => {
    t = makeHub();
    const days = sessions(t.db, 70, {
      BIG: { value: (i) => (i < 10 ? 1e12 : (i - 9) * 1e7), deliv: 48.5 }, // the first 10 sessions are outside the window
      GAPPY: { value: (i) => (i % 2 ? 3e7 : null) }, // trades every other day: median of the days it traded
      SME: { series: "SM", value: () => 1e9 },
      SLEEPY: { value: (i) => (i === 69 ? null : 1e9) }, // not traded on the last day
      IMPORTED: { series: "EQ/BE", value: () => 2e7 }, // a day imported from Tradex: series unknown, still counts
    });
    const all = marketLiquidity(t.db, d("2026-12-06"))!;
    expect(isoDay(all.day)).toBe("2026-12-02");
    expect(all.rows.map((r) => r.symbol)).toEqual(["BIG", "GAPPY", "IMPORTED"]);
    expect(all.rows[2]).toMatchObject({ series: "EQ/BE", turnoverCr: 2 });
    // BIG: 1..60 crore over the window → median 30.5.
    expect(all.rows[0]).toEqual({ symbol: "BIG", series: "EQ", close: 10, turnoverCr: 30.5, sessions: 70, delivPct: 48.5 });
    expect(all.rows[1]).toMatchObject({ symbol: "GAPPY", turnoverCr: 3, sessions: 35, delivPct: null });
    expect(marketLiquidity(t.db, d("2026-12-06"), 5)!.rows.map((r) => r.symbol)).toEqual(["BIG"]);
    // As of an earlier day: that day's session, and nothing after it.
    const earlier = marketLiquidity(t.db, days[59])!;
    expect(earlier.day).toBe(days[59]);
    expect(earlier.rows.find((r) => r.symbol === "BIG")).toMatchObject({ sessions: 60 });
    expect(marketLiquidity(t.db, d("2020-01-01"))).toBeNull();
  });

  it("is served at /v1/market/liquidity", async () => {
    const { get } = await served();
    expect((await get("/v1/market/liquidity")).status).toBe(503);
    sessions(t.db, 3, { A: { value: () => 2e7, deliv: 30 }, B: { series: "BE", value: () => 5e6 } });
    const res = await get("/v1/market/liquidity?asOf=2026-12-05&minCr=1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ asOf: "2026-12-02", rows: [{ symbol: "A", series: "EQ", close: 10, turnoverCr: 2, sessions: 3, delivPct: 30 }] });
    expect((await get("/v1/market/liquidity?minCr=-1")).status).toBe(400);
  });
});

describe("index valuations", () => {
  function index(db: Db, day: string, name: string, pe: number | null, pb: number | null = 3, dy: number | null = 1.2) {
    db.prepare("insert into index_closes (day, name, symbol, c, pe, pb, div_yield) values (?, ?, ?, 100, ?, ?, ?)").run(d(day), name, name.toLowerCase().includes("nifty") && !name.includes("Shariah") && !name.includes("Bank") ? "NIFTY" : null, pe, pb, dy);
  }

  it("joins NSE's renames under today's name, matches names ignoring case, and lists only indices with a P/E", async () => {
    const { get } = await served();
    index(t.db, "2015-11-05", "CNX Nifty", 21);
    index(t.db, "2015-11-06", "Nifty 50", 21.5);
    index(t.db, "2015-11-06", "NIFTY50 Shariah", null, 4, null);
    index(t.db, "2015-11-05", "Nifty50 Shariah", null, 4.1, null);
    index(t.db, "2016-01-01", "Nifty 50", null, null, null); // nothing to serve that day
    const series = indexValuations(t.db, Number.MIN_SAFE_INTEGER, d("2026-12-31"));
    expect(Object.keys(series)).toEqual(["Nifty 50"]);
    // Every stored day is served: 1 Jan 2016 has only its close.
    expect(series["Nifty 50"]).toEqual({ days: [d("2015-11-05"), d("2015-11-06"), d("2016-01-01")], close: [100, 100, 100], pe: [21, 21.5, null], pb: [3, 3, null], dy: [1.2, 1.2, null] });
    const named = indexValuations(t.db, Number.MIN_SAFE_INTEGER, d("2026-12-31"), ["cnx nifty", "nifty50 shariah"]);
    expect(Object.keys(named).sort()).toEqual(["NIFTY50 Shariah", "Nifty 50"]);
    expect(named["NIFTY50 Shariah"].pe).toEqual([null, null]);

    const res = await get("/v1/indices/valuations?names=Nifty%2050&from=2015-11-06&to=2015-12-31");
    expect(res.body).toEqual({ series: { "Nifty 50": { days: ["2015-11-06"], close: [100], pe: [21.5], pb: [3], dy: [1.2] } } });
    expect((await get("/v1/indices/valuations?from=2016-01-02&to=2016-01-01")).status).toBe(400);
  });
});

// ------------------------------------------------------------------ the Yahoo fetcher

const YAHOO = JSON.parse(readFileSync(new URL("yahoo-TCS.json", FIXTURES), "utf8")) as { quoteSummary: Record<string, unknown>; annual: Record<string, unknown>; quarterly: Record<string, unknown> };
const URLS: YahooUrls = { cookie: "https://fc.test", query1: "https://q1.test", query2: "https://q2.test" };

interface Call {
  url: string;
  at: number;
  cookie: string | null;
}

/** A fake Yahoo: answers by path; `override` can answer a call first (return undefined to fall through). */
function fakeYahoo(clock: () => number, override?: (url: URL, n: number) => Response | undefined) {
  const calls: Call[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fake = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), at: clock(), cookie: headers.Cookie ?? null });
    await new Promise((resolve) => setImmediate(resolve));
    const forced = override?.(url, calls.length);
    if (forced) return forced;
    if (url.host === "fc.test") return new Response("", { status: 404, headers: { "set-cookie": "A3=d=abc123; Domain=.yahoo.com; Path=/; HttpOnly" } });
    if (url.pathname === "/v1/test/getcrumb") return headers.Cookie === "A3=d=abc123" ? new Response("crumb/x1") : new Response("Unauthorized", { status: 401 });
    if (url.searchParams.get("crumb") !== "crumb/x1") return json({ finance: { error: { code: "Unauthorized", description: "Invalid Crumb" } } }, 401);
    const ticker = decodeURIComponent(url.pathname.split("/").pop()!);
    if (url.pathname.includes("/quoteSummary/")) {
      if (ticker === "TCS.NS") return json(YAHOO.quoteSummary);
      if (ticker === "NIFTYBEES.NS") return json({ quoteSummary: { result: [{ price: { longName: "Nippon India ETF Nifty 50 BeES", quoteType: "ETF", marketCap: 1 } }], error: null } });
      return json({ quoteSummary: { result: null, error: { code: "Not Found", description: "Quote not found" } } }, 404);
    }
    if (url.pathname.includes("/timeseries/")) return json(url.searchParams.get("type")!.startsWith("annual") ? YAHOO.annual : YAHOO.quarterly);
    return new Response("?", { status: 500 });
  }) as typeof globalThis.fetch;
  return { fetch: fake, calls };
}

describe("the Yahoo source", () => {
  it("logs in with the cookie and crumb, then builds the same dump the importer reads", async () => {
    const time = fakeTime(Date.parse("2026-12-06T12:00:00Z"));
    const yahoo = fakeYahoo(time.clock);
    const source = new YahooSource({ log: quiet, fetch: yahoo.fetch, clock: time.clock, sleep: time.sleep, urls: URLS });
    const got = (await source.fetchCompany("TCS"))!;
    expect(yahoo.calls.map((c) => new URL(c.url).pathname.split("/").slice(0, 4).join("/"))).toEqual(["/", "/v1/test/getcrumb", "/v10/finance/quoteSummary", "/ws/fundamentals-timeseries/v1", "/ws/fundamentals-timeseries/v1"]);
    expect(yahoo.calls.slice(1).every((c) => c.cookie === "A3=d=abc123")).toBe(true);
    expect(yahoo.calls[2].url).toContain("crumb=crumb%2Fx1");
    expect(yahoo.calls[3].url).toContain("type=annualTotalRevenue,annualOperatingRevenue");
    expect(got.info).toMatchObject({ longName: "Tata Consultancy Services Limited", sector: "Technology", financialCurrency: "INR", marketCap: 9211651031040, trailingAnnualDividendYield: 0.0264, sharesOutstanding: 3618087518, quoteType: "EQUITY" });
    expect(got.info.fiftyTwoWeekHigh).toBeUndefined();
    // Same periods and values as the yfinance dump of the same data.
    const fromYahoo = companyFromDump("TCS", got, 94.5);
    const fromDump = companyFromDump("TCS", dump("TCS"), 94.5);
    expect(fromYahoo.periods).toEqual(fromDump.periods);
    expect({ ...fromYahoo, periods: [] }).toEqual({ ...fromDump, periods: [] });
    // A second company reuses the session.
    await source.fetchCompany("TCS");
    expect(yahoo.calls.filter((c) => c.url.includes("getcrumb"))).toHaveLength(1);
  });

  it("returns null for a symbol Yahoo doesn't know, and asks no statements for an ETF", async () => {
    const time = fakeTime(0);
    const yahoo = fakeYahoo(time.clock);
    const source = new YahooSource({ log: quiet, fetch: yahoo.fetch, clock: time.clock, sleep: time.sleep, urls: URLS });
    expect(await source.fetchCompany("NOSUCH")).toBeNull();
    expect(await source.fetchCompany("NIFTYBEES")).toEqual({ info: { longName: "Nippon India ETF Nifty 50 BeES", quoteType: "ETF", marketCap: 1 } });
    expect(yahoo.calls.some((c) => c.url.includes("timeseries"))).toBe(false);
  });

  it("keeps requests at least 0.5 s apart and never more than two in flight", async () => {
    const time = fakeTime(0);
    const yahoo = fakeYahoo(time.clock);
    const source = new YahooSource({ log: quiet, fetch: yahoo.fetch, clock: time.clock, sleep: time.sleep, urls: URLS });
    await Promise.all(["TCS", "TCS", "TCS", "TCS"].map((s) => source.fetchCompany(s)));
    const starts = yahoo.calls.map((c) => c.at);
    for (let i = 1; i < starts.length; i += 1) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(MIN_GAP_MS);
    expect(source.throttle.peak).toBeLessThanOrEqual(2);
  });

  it("pauses every request for a minute after a 429", async () => {
    const time = fakeTime(0);
    let limited = 0;
    const yahoo = fakeYahoo(time.clock, (url) => (url.pathname.includes("quoteSummary") && limited++ === 0 ? new Response("Too Many Requests", { status: 429 }) : undefined));
    const source = new YahooSource({ log: quiet, fetch: yahoo.fetch, clock: time.clock, sleep: time.sleep, urls: URLS });
    await expect(source.fetchCompany("TCS")).rejects.toMatchObject({ status: 429, retryable: true });
    const at429 = yahoo.calls.at(-1)!.at;
    expect(await source.fetchCompany("TCS")).not.toBeNull();
    expect(yahoo.calls[3].at - at429).toBeGreaterThanOrEqual(BACKOFF_MS);
  });

  it("logs in again when Yahoo refuses the crumb", async () => {
    const time = fakeTime(0);
    let refused = false;
    const yahoo = fakeYahoo(time.clock, (url) => {
      if (url.pathname.includes("quoteSummary") && !refused) {
        refused = true;
        return new Response("{}", { status: 401 });
      }
      return undefined;
    });
    const source = new YahooSource({ log: quiet, fetch: yahoo.fetch, clock: time.clock, sleep: time.sleep, urls: URLS });
    await expect(source.fetchCompany("TCS")).rejects.toBeInstanceOf(SourceError);
    expect(await source.fetchCompany("TCS")).not.toBeNull();
    expect(yahoo.calls.filter((c) => c.url.includes("getcrumb"))).toHaveLength(2);
  });

  it("parses quoteSummary and timeseries answers defensively", () => {
    expect(flattenSummary({ quoteSummary: { result: null } })).toBeNull();
    expect(flattenSummary({ quoteSummary: { result: [{ a: { x: { raw: 5, fmt: "5" }, y: null, z: {} }, b: "skip" }] } })).toEqual({ x: 5 });
    expect(timeseriesTables(null, "annual")).toEqual({});
    expect(timeseriesTables({ timeseries: { result: [{ meta: { type: ["annualTotalRevenue"] }, annualTotalRevenue: [null, { asOfDate: "2026-03-31", reportedValue: { raw: 7 } }] }, { meta: { type: ["annualSomethingElse"] }, annualSomethingElse: [{ asOfDate: "2026-03-31", reportedValue: { raw: 1 } }] }] } }, "annual")).toEqual({ fin: { "2026-03-31": { TotalRevenue: 7 } } });
  });

  it("the throttle holds a pause even for a task already waiting on the gap", async () => {
    const time = fakeTime(0);
    const throttle = new Throttle(2, 500, time.clock, time.sleep);
    const at: number[] = [];
    await throttle.run(async () => at.push(time.clock()));
    throttle.pause(60_000);
    await throttle.run(async () => at.push(time.clock()));
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(60_000);
  });
});

describe("fetching into the store", () => {
  /** A source from a table of answers per symbol: a dump, null, or errors to throw first. */
  function scripted(answers: Record<string, Array<Dump | null | SourceError>>): FundamentalsSource & { asked: string[] } {
    const asked: string[] = [];
    return {
      name: "scripted",
      asked,
      async fetchCompany(symbol) {
        asked.push(symbol);
        const list = answers[symbol] ?? [null];
        const next = list.length > 1 ? list.shift()! : list[0];
        if (next instanceof SourceError) throw next;
        return next;
      },
    };
  }

  it("stores companies, skips fresh ones, retries up to four times and gives up", async () => {
    t = makeHub();
    const time = fakeTime(Date.parse("2026-12-06T12:00:00Z"));
    const flaky = new SourceError("HTTP 503", true, 503);
    const source = scripted({ TCS: [flaky, dump("TCS")], INFY: [dump("INFY")], NIFTYBEES: [dump("NIFTYBEES")], DOWN: [flaky], GONE: [null] });
    const report = await fetchFundamentals({ db: t.db, source, log: quiet, clock: time.clock, sleep: time.sleep }, { symbols: ["TCS", "INFY", "NIFTYBEES", "DOWN", "GONE"], usdInr: 94.5, freshDays: 7 });
    expect(report.stored.sort()).toEqual(["INFY", "TCS"]);
    expect(report).toMatchObject({ asked: 5, fresh: 0, noStatements: ["NIFTYBEES"], unknown: ["GONE"], failed: [{ symbol: "DOWN", error: "HTTP 503" }], stopped: null });
    expect(source.asked.filter((s) => s === "DOWN")).toHaveLength(MAX_TRIES);
    expect(time.state.sleeps.length).toBeGreaterThan(0);
    const row = t.db.prepare("select source, fetched_at, periods, fx_factor from fund_companies where symbol = 'INFY'").get();
    expect(row).toEqual({ source: "scripted", fetched_at: expect.any(Number), periods: 10, fx_factor: 94.5 });
    // The ETF is remembered (no periods), so it's skipped while fresh; served nowhere.
    expect(readFundamentals(t.db, { asOf: d("2026-12-31") }).map((c) => c.symbol)).toEqual(["INFY", "TCS"]);

    // Resumable: a second run asks only what isn't fresh.
    source.asked.length = 0;
    const again = await fetchFundamentals({ db: t.db, source, log: quiet, clock: time.clock, sleep: time.sleep }, { symbols: ["TCS", "INFY", "NIFTYBEES", "DOWN", "GONE"], usdInr: 94.5, freshDays: 7, limit: 1 });
    expect(again).toMatchObject({ asked: 1, fresh: 3 });
    expect(source.asked[0]).toBe("DOWN");
  });

  it("stops after five companies in a row fail, and when asked to", async () => {
    t = makeHub();
    const time = fakeTime(0);
    const blocked = new SourceError("Yahoo answered 429", true, 429);
    const symbols = Array.from({ length: 12 }, (_, i) => `S${i}`);
    const source = scripted(Object.fromEntries(symbols.map((s) => [s, [blocked]])));
    const report = await fetchFundamentals({ db: t.db, source, log: quiet, clock: time.clock, sleep: time.sleep }, { symbols, usdInr: 94.5, freshDays: 0 });
    expect(report.stopped).toBe("failures");
    expect(report.failed.length).toBeGreaterThanOrEqual(STOP_AFTER_FAILURES);
    expect(report.failed.length).toBeLessThan(symbols.length);
    // A 429 doesn't sleep here: the source already paused.
    expect(time.state.sleeps).toEqual([]);

    let stop = false;
    const okSource = scripted({ A: [dump("TCS")], B: [dump("TCS")], C: [dump("TCS")] });
    const stopped = await fetchFundamentals({ db: t.db, source: okSource, log: quiet, clock: time.clock, sleep: time.sleep }, { symbols: ["A", "B", "C"], usdInr: 94.5, freshDays: 0, shouldStop: () => stop, progress: () => (stop = true) });
    expect(stopped.stopped).toBe("asked");
    expect(stopped.stored.length).toBeLessThan(3);
  });

  it("lets one process fetch at a time", () => {
    t = makeHub();
    const release = takeFetchLease(t.db);
    writeKv(t.db, "fundamentals.fetching", { pid: process.ppid, since: 0 });
    expect(() => takeFetchLease(t.db)).toThrow(FetchBusyError);
    writeKv(t.db, "fundamentals.fetching", { pid: 999_999_999, since: 0 }); // a dead process
    expect(() => takeFetchLease(t.db)()).not.toThrow();
    release();
  });

  it("picks companies whose results meeting was 2–10 days ago and that weren't fetched since", () => {
    t = makeHub();
    writeCompany(t.db, companyFromDump("TCS", dump("TCS"), 94.5), { source: "test", fetchedAt: d("2026-11-20") });
    writeCompany(t.db, companyFromDump("INFY", dump("INFY"), 94.5), { source: "test", fetchedAt: d("2026-12-03") });
    writeCompany(t.db, companyFromDump("HCLTECH", dump("HCLTECH"), 94.5), { source: "test", fetchedAt: d("2026-11-01") });
    meeting(t.db, "TCS", "2026-12-01");
    meeting(t.db, "INFY", "2026-12-01"); // fetched after the meeting
    meeting(t.db, "HCLTECH", "2026-12-05"); // too recent: Yahoo may not have it yet
    expect(recentResultSymbols(t.db, d("2026-12-06"))).toEqual(["TCS"]);
  });
});

describe("the scheduled refresh", () => {
  const evening = (iso: string) => Date.parse(`${iso}T13:30:00Z`); // 19:00 IST
  const empty = { weeklyAt: null, weeklyTriedAt: null, resultsAt: null };

  it("runs in the evening: results every evening, everything once a week, a failed week again after six hours", () => {
    expect(fundamentalsDue(Date.parse("2026-12-06T06:00:00Z"), empty)).toEqual([]);
    expect(fundamentalsDue(evening("2026-12-06"), empty)).toEqual(["results", "weekly"]);
    const now = evening("2026-12-06");
    expect(fundamentalsDue(now, { weeklyAt: now - DAY_MS, weeklyTriedAt: now - DAY_MS, resultsAt: now - 10 * 60_000 })).toEqual([]);
    expect(fundamentalsDue(now, { weeklyAt: now - DAY_MS, weeklyTriedAt: now - DAY_MS, resultsAt: now - DAY_MS })).toEqual(["results"]);
    expect(fundamentalsDue(now, { weeklyAt: now - FUNDAMENTALS_WEEK_MS, weeklyTriedAt: now - FUNDAMENTALS_WEEK_MS, resultsAt: now })).toEqual(["weekly"]);
    expect(fundamentalsDue(now, { weeklyAt: now - FUNDAMENTALS_WEEK_MS, weeklyTriedAt: now - FUNDAMENTALS_RETRY_MS + 1, resultsAt: now })).toEqual([]);
  });

  it("is off unless HUB_FUNDAMENTALS=on, and refreshes through the source when on", async () => {
    t = makeHub();
    expect(t.hub.config.fundamentals).toEqual({ refresh: false, usdInr: 94.5, minTurnoverCr: 1 });
    t.cleanup();
    const now = evening("2026-12-06");
    const time = fakeTime(now);
    const yahoo = fakeYahoo(time.clock);
    t = makeHub({ env: { HUB_FUNDAMENTALS: "on", HUB_USD_INR: "90" }, clock: time.clock, fetch: yahoo.fetch });
    expect(t.hub.config.fundamentals).toEqual({ refresh: true, usdInr: 90, minTurnoverCr: 1 });
    // One liquid stock in the last session.
    markDay(t.db, "cash_bhav", d("2026-12-04"), "ok", 1, 0);
    t.db.prepare("insert into cash_bhav (symbol, day, series, prev_close, o, h, l, c, v, deliv_pct) values ('TCS', ?, 'EQ', 1, 1, 1, 1, 2500, 1e6, 40)").run(d("2026-12-04"));
    // Real waits are short with the test's throttle: swap the source for one on the fake clock.
    const deps = (t.hub.scheduler as unknown as { deps: { fundamentals: { source: FundamentalsSource } } }).deps;
    deps.fundamentals.source = new YahooSource({ log: quiet, fetch: yahoo.fetch, clock: time.clock, sleep: time.sleep, urls: URLS });
    await t.hub.scheduler.fundamentalsRound();
    expect(readFundamentals(t.db, { asOf: d("2026-12-31") }).map((c) => c.symbol)).toEqual(["TCS"]);
    const state = JSON.parse((t.db.prepare("select value from kv where key = 'fundamentals.refresh'").get() as { value: string }).value);
    expect(state).toMatchObject({ weeklyAt: expect.any(Number), resultsAt: expect.any(Number), last: { kind: "weekly", asked: 1, stored: 1 } });
    // Nothing more this evening.
    const sent = yahoo.calls.length;
    await t.hub.scheduler.fundamentalsRound();
    expect(yahoo.calls.length).toBe(sent);
  });
});
