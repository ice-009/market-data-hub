import type { Hono } from "hono";
import { normalizeSymbol } from "../../broker/symbols.js";
import { readFundamentals, type StoredCompany, type StoredPeriod } from "../../fundamentals/store.js";
import type { Hub } from "../../hub.js";
import { indexValuations, marketLiquidity } from "../../reference/liquidity.js";
import { isoDay, istDayKey } from "../../time.js";
import { errorBody, requireScope, type HubEnv } from "../common.js";
import { ParamError, parseTime } from "../params.js";

// Tradex's value screen (market-data-hub#65; the contract is in
// ice-009/tradex-public's docs/value-screen.md):
//   GET /v1/fundamentals/latest?asOf[&symbols]   history  every company's newest 5 annual and 8 quarterly
//                                                         periods public by asOf (src/fundamentals)
//   GET /v1/fundamentals?symbols&asOf            history  the same for a few companies, every stored period
//   GET /v1/market/liquidity?asOf&minCr          history  traded value, sessions and delivery % of every
//                                                         EQ/BE/BZ stock (src/reference/liquidity.ts)
//   GET /v1/indices/valuations?names&from&to     history  NSE's daily index P/E, P/B and dividend yield
// Point in time: as of a day, a statement period appears only from the day it
// was public (available_from), and liquidity reads no session after the day.
// Money is in rupees (not crore) except turnoverCr; days are YYYY-MM-DD.

export const LATEST_ANNUAL = 5;
export const LATEST_QUARTERLY = 8;
/** Most symbols in one /v1/fundamentals request. */
export const MAX_FUNDAMENTALS_SYMBOLS = 50;

function symbolList(raw: string | undefined, max: number): string[] | null {
  if (raw === undefined || raw.trim() === "") return null;
  const parts = [...new Set(raw.split(",").map((part) => part.trim()).filter(Boolean))];
  const symbols = parts.map((part) => normalizeSymbol(part));
  const bad = parts.filter((_, i) => symbols[i] === null);
  if (bad.length) throw new ParamError(`Not NSE tickers: ${bad.slice(0, 5).join(", ")}.`);
  if (symbols.length > max) throw new ParamError(`At most ${max} symbols per request.`);
  return symbols as string[];
}

const periodJson = (period: StoredPeriod, withSource: boolean) => ({
  end: isoDay(period.end),
  availableFrom: isoDay(period.availableFrom),
  ...(withSource && period.estimated ? { estimated: true } : {}),
  values: period.values,
});

function companyJson(company: StoredCompany, withSource: boolean) {
  const quote = company.marketCap === null && company.trailingDividendYield === null && company.sharesOutstanding === null ? null : { marketCap: company.marketCap, trailingDividendYield: company.trailingDividendYield, sharesOutstanding: company.sharesOutstanding };
  return {
    symbol: company.symbol,
    name: company.name,
    sector: company.sector,
    industry: company.industry,
    currency: company.currency,
    reportedIn: company.reportedIn,
    fetchedAt: isoDay(istDayKey(company.fetchedAt)),
    quote,
    annual: company.annual.map((period) => periodJson(period, withSource)),
    quarterly: company.quarterly.map((period) => periodJson(period, withSource)),
  };
}

export function fundamentalsRoutes(app: Hono<HubEnv>, hub: Hub) {
  const bad = (error: unknown) => {
    if (error instanceof ParamError) return errorBody(error.message, "bad_request");
    throw error;
  };
  const today = () => istDayKey(hub.clock());
  const notReady = () => (hub.db.prepare("select 1 from fund_companies where periods > 0 limit 1").get() ? null : errorBody("No fundamentals are stored yet: `hub data fundamentals import <dir>` or `hub data fundamentals fetch` adds them.", "not_ready"));

  app.get("/v1/fundamentals/latest", requireScope("history"), (c) => {
    let asOf: number;
    let symbols: string[] | null;
    try {
      asOf = parseTime("asOf", c.req.query("asOf"), "end", true) ?? today();
      symbols = symbolList(c.req.query("symbols"), 5_000);
    } catch (error) {
      return c.json(bad(error), 400);
    }
    const missing = notReady();
    if (missing) return c.json(missing, 503);
    const companies = readFundamentals(hub.db, { asOf, symbols: symbols ?? undefined, maxAnnual: LATEST_ANNUAL, maxQuarterly: LATEST_QUARTERLY });
    return c.json({ asOf: isoDay(asOf), companies: companies.map((company) => companyJson(company, false)) });
  });

  app.get("/v1/fundamentals", requireScope("history"), (c) => {
    let asOf: number;
    let symbols: string[] | null;
    try {
      asOf = parseTime("asOf", c.req.query("asOf"), "end", true) ?? today();
      symbols = symbolList(c.req.query("symbols"), MAX_FUNDAMENTALS_SYMBOLS);
    } catch (error) {
      return c.json(bad(error), 400);
    }
    if (!symbols) return c.json(errorBody("symbols is required (comma-separated NSE tickers); /v1/fundamentals/latest lists every company.", "bad_request"), 400);
    const missing = notReady();
    if (missing) return c.json(missing, 503);
    const companies = readFundamentals(hub.db, { asOf, symbols });
    const found = new Set(companies.map((company) => company.symbol));
    return c.json({ asOf: isoDay(asOf), companies: companies.map((company) => companyJson(company, true)), missing: symbols.filter((symbol) => !found.has(symbol)) });
  });

  app.get("/v1/market/liquidity", requireScope("history"), (c) => {
    let asOf: number;
    const minRaw = c.req.query("minCr");
    const minCr = minRaw === undefined || minRaw === "" ? 0 : Number(minRaw);
    try {
      asOf = parseTime("asOf", c.req.query("asOf"), "end", true) ?? today();
      if (!Number.isFinite(minCr) || minCr < 0) throw new ParamError("minCr must be a number of ₹ crore, 0 or more.");
    } catch (error) {
      return c.json(bad(error), 400);
    }
    const liquidity = marketLiquidity(hub.db, asOf, minCr);
    if (!liquidity) return c.json(errorBody("No cash bhavcopy is stored on or before that day; the hub fetches it in the evening.", "not_ready"), 503);
    return c.json({ asOf: isoDay(liquidity.day), rows: liquidity.rows });
  });

  app.get("/v1/indices/valuations", requireScope("history"), (c) => {
    let range: { from: number; to: number };
    const rawNames = c.req.query("names");
    const names = rawNames === undefined || rawNames.trim() === "" ? undefined : [...new Set(rawNames.split(",").map((name) => name.trim()).filter(Boolean))];
    try {
      range = { from: parseTime("from", c.req.query("from"), "start", true) ?? Number.MIN_SAFE_INTEGER, to: parseTime("to", c.req.query("to"), "end", true) ?? today() };
      if (range.from > range.to) throw new ParamError("from must not be after to.");
      if (names && names.length > 200) throw new ParamError("At most 200 names per request.");
    } catch (error) {
      return c.json(bad(error), 400);
    }
    const series = indexValuations(hub.db, range.from, range.to, names);
    return c.json({
      series: Object.fromEntries(Object.entries(series).map(([name, s]) => [name, { days: s.days.map(isoDay), close: s.close, pe: s.pe, pb: s.pb, dy: s.dy }])),
    });
  });
}
