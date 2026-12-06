import type { Logger } from "../log.js";
import { sleep as realSleep } from "../time.js";
import { yahooKeys, type Dump, type Statement, type Table } from "./mapping.js";
import { SourceError, type FundamentalsSource } from "./source.js";

// Company fundamentals from Yahoo Finance, the way yfinance gets them (its
// data.py, scrapers/quote.py and scrapers/fundamentals.py), over plain HTTP:
//   1. a cookie from https://fc.yahoo.com (its A3 cookie; the page itself is a 404),
//      then a "crumb" from query1's /v1/test/getcrumb with that cookie — every
//      later request sends both;
//   2. quoteSummary (price, summaryProfile, summaryDetail, defaultKeyStatistics,
//      financialData, quoteType): name, sector, industry, market cap, trailing
//      P/E and dividend yield, shares, the statements' currency;
//   3. fundamentals-timeseries, once for annual and once for quarterly rows:
//      only the rows ./mapping.ts serves (about 35 per call). Yahoo keeps four
//      or five years and five or six quarters.
// So a company costs three requests, about 1.5 s at the pace below.
//
// Yahoo has no API agreement and refuses clients that push it (above ~3
// parallel requests): at most CONCURRENCY requests in flight, starts at least
// MIN_GAP_MS apart, and an HTTP 429 pauses every request for BACKOFF_MS. A
// 401/403 drops the crumb so the next request logs in again. Retrying a
// company is the caller's job (./fetch.ts).

export const CONCURRENCY = 2;
export const MIN_GAP_MS = 500;
export const BACKOFF_MS = 60_000;
const TIMEOUT_MS = 30_000;
/** Yahoo serves at most ~5 years however far back period1 goes. */
const HISTORY_FROM = Date.UTC(2016, 11, 31) / 1000;

const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MODULES = ["price", "summaryProfile", "summaryDetail", "defaultKeyStatistics", "financialData", "quoteType"];
/** Listings without statements: no timeseries request for them. */
const NO_STATEMENTS = new Set(["ETF", "MUTUALFUND", "INDEX", "CURRENCY", "CRYPTOCURRENCY", "FUTURE"]);

export interface YahooUrls {
  cookie: string;
  query1: string;
  query2: string;
}

export const YAHOO_URLS: YahooUrls = { cookie: "https://fc.yahoo.com", query1: "https://query1.finance.yahoo.com", query2: "https://query2.finance.yahoo.com" };

export interface YahooOptions {
  log: Logger;
  fetch?: typeof fetch;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  urls?: YahooUrls;
  minGapMs?: number;
  backoffMs?: number;
}

/** NSE ticker → Yahoo's (TCS → TCS.NS, M&M → M&M.NS). */
export const yahooSymbol = (symbol: string) => `${symbol}.NS`;

/** At most `max` tasks at once, starts `gap` ms apart, and a shared pause after a 429. */
export class Throttle {
  private active = 0;
  private nextAt = 0;
  private pausedUntil = 0;
  private readonly queue: Array<() => void> = [];
  /** Most requests seen in flight at once (for tests). */
  peak = 0;

  constructor(
    private readonly max: number,
    private readonly gap: number,
    private readonly clock: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  pause(ms: number) {
    this.pausedUntil = Math.max(this.pausedUntil, this.clock() + ms);
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    while (this.active >= this.max) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      // Check and reserve the start time in one synchronous step, so two waiters can't start together.
      for (;;) {
        const at = Math.max(this.nextAt, this.pausedUntil);
        const now = this.clock();
        if (now >= at) {
          this.nextAt = now + this.gap;
          break;
        }
        await this.sleep(at - now);
      }
      return await task();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }
}

type Json = Record<string, unknown>;

export class YahooSource implements FundamentalsSource {
  readonly name = "yahoo";
  readonly throttle: Throttle;
  private session: Promise<{ cookie: string; crumb: string }> | null = null;
  private readonly fetch: typeof fetch;
  private readonly clock: () => number;
  private readonly urls: YahooUrls;
  private readonly backoffMs: number;
  /** Requests sent (for status and tests). */
  sent = 0;

  constructor(private readonly options: YahooOptions) {
    this.fetch = options.fetch ?? fetch;
    this.clock = options.clock ?? Date.now;
    this.urls = options.urls ?? YAHOO_URLS;
    this.backoffMs = Math.max(options.backoffMs ?? BACKOFF_MS, 0);
    this.throttle = new Throttle(CONCURRENCY, options.minGapMs ?? MIN_GAP_MS, this.clock, options.sleep ?? realSleep);
  }

  /** One request through the throttle. A 429 pauses everything and throws; other statuses are returned. */
  private async request(url: string, headers: Record<string, string> = {}, redirect: "follow" | "manual" = "follow"): Promise<Response> {
    return this.throttle.run(async () => {
      this.sent += 1;
      let response: Response;
      try {
        response = await this.fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "*/*", ...headers }, redirect, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (error) {
        throw new SourceError(`Yahoo request failed: ${(error as Error).message}`, true);
      }
      if (response.status === 429) {
        this.throttle.pause(this.backoffMs);
        this.options.log.warn("Yahoo answered 429: pausing requests", { pauseSec: Math.round(this.backoffMs / 1000) });
        throw new SourceError("Yahoo answered 429 Too Many Requests.", true, 429);
      }
      return response;
    });
  }

  /** The cookie and crumb (once per session; again after a 401/403). */
  private login(): Promise<{ cookie: string; crumb: string }> {
    this.session ??= (async () => {
      let cookie = "";
      try {
        const page = await this.request(`${this.urls.cookie}/`, {}, "manual");
        cookie = page.headers.getSetCookie().map((line) => line.split(";")[0].trim()).filter(Boolean).join("; ");
        await page.body?.cancel();
      } catch (error) {
        if (error instanceof SourceError && error.status === 429) throw error;
        // fc.yahoo.com is on some blocklists; the crumb sometimes comes without its cookie.
        this.options.log.debug("Yahoo cookie request failed; asking for a crumb without it", { error });
      }
      const response = await this.request(`${this.urls.query1}/v1/test/getcrumb`, cookie ? { Cookie: cookie } : {});
      const crumb = (await response.text()).trim();
      if (!response.ok || !crumb || crumb.includes("<") || /too many requests/i.test(crumb)) throw new SourceError(`Yahoo gave no crumb (HTTP ${response.status}).`, true, response.status);
      return { cookie, crumb };
    })();
    this.session.catch(() => (this.session = null));
    return this.session;
  }

  /** GET a JSON API URL with the session. 404 → null. */
  private async getJson(url: string): Promise<Json | null> {
    const { cookie, crumb } = await this.login();
    const response = await this.request(`${url}${url.includes("?") ? "&" : "?"}crumb=${encodeURIComponent(crumb)}`, cookie ? { Cookie: cookie } : {});
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      this.session = null;
      throw new SourceError(`Yahoo refused the session (HTTP ${response.status}); logging in again.`, true, response.status);
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SourceError(`Yahoo answered HTTP ${response.status}.`, response.status >= 500, response.status);
    }
    try {
      return (await response.json()) as Json;
    } catch {
      throw new SourceError("Yahoo's answer wasn't JSON.", true, response.status);
    }
  }

  async fetchCompany(symbol: string): Promise<Dump | null> {
    const ticker = encodeURIComponent(yahooSymbol(symbol));
    const summary = await this.getJson(`${this.urls.query2}/v10/finance/quoteSummary/${ticker}?modules=${MODULES.join(",")}&formatted=false&lang=en-US&region=US&corsDomain=finance.yahoo.com`);
    const info = summary ? flattenSummary(summary) : null;
    if (!info) return null;
    if (NO_STATEMENTS.has(String(info.quoteType ?? "").toUpperCase())) return { info };
    const period2 = Math.ceil(this.clock() / 1000 / 86_400) * 86_400;
    const dump: Dump = { info };
    for (const prefix of ["annual", "quarterly"] as const) {
      const types = (["income", "balance", "cashflow"] as const).flatMap((statement) => yahooKeys(statement).map((key) => `${prefix}${key}`));
      const body = await this.getJson(`${this.urls.query2}/ws/fundamentals-timeseries/v1/finance/timeseries/${ticker}?symbol=${ticker}&type=${types.join(",")}&period1=${HISTORY_FROM}&period2=${period2}&lang=en-US&region=US`);
      Object.assign(dump, timeseriesTables(body, prefix));
    }
    return dump;
  }
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * quoteSummary's modules merged into one flat object, as yfinance's
 * Ticker.info: each module's fields at the top level, {raw, fmt} pairs as
 * their raw number. Null when Yahoo has no result for the symbol.
 */
export function flattenSummary(body: Json): Json | null {
  const result = (body.quoteSummary as Json | undefined)?.result;
  if (!Array.isArray(result) || !isObject(result[0])) return null;
  const info: Json = {};
  for (const module of Object.values(result[0])) {
    if (!isObject(module)) continue;
    for (const [key, value] of Object.entries(module)) {
      const plain = isObject(value) && "raw" in value ? value.raw : value;
      if (plain === null || plain === undefined || (isObject(plain) && !Object.keys(plain).length)) continue;
      info[key] = plain;
    }
  }
  return info;
}

const STATEMENT_OF = new Map<string, Statement>((["income", "balance", "cashflow"] as const).flatMap((statement) => yahooKeys(statement).map((key) => [key, statement] as const)));
const TABLE_NAMES = { annual: { income: "fin", balance: "bs", cashflow: "cf" }, quarterly: { income: "qfin", balance: "qbs", cashflow: "qcf" } } as const;

/** A fundamentals-timeseries answer as dump tables (fin/bs/cf, or qfin/qbs/qcf): date → row → value. */
export function timeseriesTables(body: Json | null, prefix: "annual" | "quarterly"): Partial<Record<"fin" | "bs" | "cf" | "qfin" | "qbs" | "qcf", Table>> {
  const out: Partial<Record<"fin" | "bs" | "cf" | "qfin" | "qbs" | "qcf", Table>> = {};
  const result = (body?.timeseries as Json | undefined)?.result;
  if (!Array.isArray(result)) return out;
  for (const series of result) {
    if (!isObject(series)) continue;
    const type = (series.meta as Json | undefined)?.type;
    const name = Array.isArray(type) && typeof type[0] === "string" ? type[0] : null;
    if (!name?.startsWith(prefix)) continue;
    const key = name.slice(prefix.length);
    const statement = STATEMENT_OF.get(key);
    const points = series[name];
    if (!statement || !Array.isArray(points)) continue;
    const table = (out[TABLE_NAMES[prefix][statement]] ??= {});
    for (const point of points) {
      if (!isObject(point) || typeof point.asOfDate !== "string") continue;
      const reported = point.reportedValue;
      const value = isObject(reported) ? reported.raw : reported;
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      (table[point.asOfDate.slice(0, 10)] ??= {})[key] = value;
    }
  }
  return out;
}
