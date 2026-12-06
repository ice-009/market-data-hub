import type { Db } from "../db.js";
import { DAY_MS } from "../time.js";
import type { Company, PeriodType, Values } from "./mapping.js";

// Storage for company fundamentals (migration 15; market-data-hub#65).
//
// fund_companies: one row per NSE symbol — name, sector, industry, the
// currency call (what the statements were in, what the source labelled them,
// the factor applied, the USD→INR rate used) and a quote snapshot (market cap,
// trailing dividend yield, shares) as of `fetched_at`. A company the source
// had no statements for (an ETF or fund the fetcher asked about) keeps a row
// with periods = 0, so the next run knows it was asked.
//
// fund_periods: one row per (symbol, annual|quarter, period end), its values
// as a JSON object in rupees ({"revenue": 2.6e12, …}, names from
// ./mapping.ts). JSON rather than a column per value: the set is sparse (banks
// have no EBIT or gross profit), will grow as sources are added, and nothing
// filters on a value in SQL — readers take whole periods. A re-import or
// re-fetch replaces a period's values (restatements win) and never deletes a
// period the source no longer returns, so history builds up beyond Yahoo's
// four or five years.
//
// available_from is the first day the numbers were public, so a reader as of
// day D sees only periods with available_from <= D (point in time):
//   - "board_meeting": the company's latest results board meeting (NSE's PR
//     zip, results_events) within 75 days after the period end, plus one day —
//     results are usually released after the meeting, after market hours;
//   - "estimate" otherwise: SEBI LODR's deadline — 45 days after a quarter,
//     60 after the fiscal year (Reg. 33(3)). A quarter that ends a fiscal year
//     (the same month as the company's annual periods; March for most) is
//     published with the annual results, so it gets 60 too.
// The latest meeting in the window, not the first: a postponed meeting leaves
// its first date behind, and the later date never shows numbers early.
// deriveAvailability recomputes this whenever periods are written, and the
// scheduler calls it after new PR zips (meetings are announced in advance).

export const MEETING_WINDOW_DAYS = 75;
export const QUARTER_DEADLINE_DAYS = 45;
export const ANNUAL_DEADLINE_DAYS = 60;

export type AvailableSource = "board_meeting" | "estimate";

/** available_from for every period of @symbol (null: everyone's); only rows whose answer changed are written. */
const DERIVE_SQL = `
  with meetings as (
    select p.symbol, p.period_type, p.period_end,
      (select max(r.date) from results_events r
        where r.symbol = p.symbol and r.date > p.period_end and r.date <= p.period_end + ${MEETING_WINDOW_DAYS * DAY_MS}
          and lower(r.purpose) like '%result%') as meeting,
      case when p.period_type = 'annual' or exists (
        select 1 from fund_periods a where a.symbol = p.symbol and a.period_type = 'annual'
          and strftime('%m', a.period_end / 1000, 'unixepoch') = strftime('%m', p.period_end / 1000, 'unixepoch'))
        then ${ANNUAL_DEADLINE_DAYS} else ${QUARTER_DEADLINE_DAYS} end as deadline
    from fund_periods p where @symbol is null or p.symbol = @symbol
  )
  update fund_periods set
    available_from = coalesce(m.meeting + ${DAY_MS}, fund_periods.period_end + m.deadline * ${DAY_MS}),
    available_source = case when m.meeting is null then 'estimate' else 'board_meeting' end
  from meetings m
  where m.symbol = fund_periods.symbol and m.period_type = fund_periods.period_type and m.period_end = fund_periods.period_end
    and (fund_periods.available_from is not coalesce(m.meeting + ${DAY_MS}, fund_periods.period_end + m.deadline * ${DAY_MS})
      or fund_periods.available_source is not case when m.meeting is null then 'estimate' else 'board_meeting' end)`;

/** Work out available_from for one symbol's periods (or everyone's). Returns how many rows changed. */
export function deriveAvailability(db: Db, symbol: string | null = null): number {
  return db.prepare(DERIVE_SQL).run({ symbol }).changes;
}

export interface CompanySource {
  /** "yfinance_dump" (the importer) or a fetcher source's name ("yahoo"). */
  source: string;
  /** When the source's data was fetched (epoch ms). */
  fetchedAt: number;
}

/** Store one company (profile + periods) and derive its periods' availability, in one transaction. */
export function writeCompany(db: Db, company: Company, from: CompanySource, now = Date.now()) {
  const upsertPeriod = db.prepare(
    `insert into fund_periods (symbol, period_type, period_end, available_from, available_source, vals)
     values (?, ?, ?, ?, 'estimate', ?)
     on conflict (symbol, period_type, period_end) do update set vals = excluded.vals`,
  );
  db.transaction(() => {
    for (const period of company.periods) {
      const estimate = period.end + (period.type === "annual" ? ANNUAL_DEADLINE_DAYS : QUARTER_DEADLINE_DAYS) * DAY_MS;
      upsertPeriod.run(company.symbol, period.type, period.end, estimate, JSON.stringify(period.values));
    }
    const stored = (db.prepare("select count(*) as n from fund_periods where symbol = ?").get(company.symbol) as { n: number }).n;
    db.prepare(
      `insert into fund_companies (symbol, name, sector, industry, currency, reported_in, labelled_currency, fx_factor, fx_basis, usd_inr,
         market_cap, dividend_yield, shares_outstanding, periods, fetched_at, source, updated_at)
       values (@symbol, @name, @sector, @industry, @currency, @reportedIn, @labelled, @factor, @basis, @usdInr,
         @marketCap, @dividendYield, @shares, @periods, @fetchedAt, @source, @now)
       on conflict (symbol) do update set name = excluded.name, sector = excluded.sector, industry = excluded.industry,
         currency = excluded.currency, reported_in = excluded.reported_in, labelled_currency = excluded.labelled_currency,
         fx_factor = excluded.fx_factor, fx_basis = excluded.fx_basis, usd_inr = excluded.usd_inr,
         market_cap = excluded.market_cap, dividend_yield = excluded.dividend_yield, shares_outstanding = excluded.shares_outstanding,
         periods = excluded.periods, fetched_at = excluded.fetched_at, source = excluded.source, updated_at = excluded.updated_at`,
    ).run({
      symbol: company.symbol,
      name: company.name,
      sector: company.sector,
      industry: company.industry,
      currency: company.currency,
      reportedIn: company.currencyCall.reportedIn,
      labelled: company.currencyCall.labelled,
      factor: company.currencyCall.factor,
      basis: company.currencyCall.basis,
      usdInr: company.usdInr,
      marketCap: company.marketCap,
      dividendYield: company.trailingDividendYield,
      shares: company.sharesOutstanding,
      periods: stored,
      fetchedAt: from.fetchedAt,
      source: from.source,
      now,
    });
    deriveAvailability(db, company.symbol);
  })();
}

export interface StoredPeriod {
  end: number;
  availableFrom: number;
  estimated: boolean;
  values: Values;
}

export interface StoredCompany {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  currency: string;
  reportedIn: string;
  fxFactor: number;
  fetchedAt: number;
  source: string;
  marketCap: number | null;
  trailingDividendYield: number | null;
  sharesOutstanding: number | null;
  annual: StoredPeriod[];
  quarterly: StoredPeriod[];
}

export interface ReadOptions {
  /** Day key: only periods with available_from <= asOf. */
  asOf: number;
  /** Only these symbols (all when absent). */
  symbols?: readonly string[];
  /** Newest periods kept per company (all when absent). */
  maxAnnual?: number;
  maxQuarterly?: number;
}

interface CompanyRow {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  currency: string;
  reported_in: string;
  fx_factor: number;
  fetched_at: number;
  source: string;
  market_cap: number | null;
  dividend_yield: number | null;
  shares_outstanding: number | null;
}

/**
 * Companies with at least one period public by `asOf`, each with its periods
 * newest first (point in time: nothing with available_from after asOf).
 * Sorted by symbol.
 */
export function readFundamentals(db: Db, options: ReadOptions): StoredCompany[] {
  const only = options.symbols ? [...new Set(options.symbols)] : null;
  if (only && !only.length) return [];
  const filter = only ? ` and symbol in (select value from json_each(?))` : "";
  const args: unknown[] = only ? [JSON.stringify(only)] : [];
  const companies = db.prepare(`select symbol, name, sector, industry, currency, reported_in, fx_factor, fetched_at, source, market_cap, dividend_yield, shares_outstanding from fund_companies where periods > 0${filter}`).all(...args) as CompanyRow[];
  const bySymbol = new Map<string, StoredCompany>();
  for (const row of companies) {
    bySymbol.set(row.symbol, {
      symbol: row.symbol,
      name: row.name,
      sector: row.sector,
      industry: row.industry,
      currency: row.currency,
      reportedIn: row.reported_in,
      fxFactor: row.fx_factor,
      fetchedAt: row.fetched_at,
      source: row.source,
      marketCap: row.market_cap,
      trailingDividendYield: row.dividend_yield,
      sharesOutstanding: row.shares_outstanding,
      annual: [],
      quarterly: [],
    });
  }
  const periods = db
    .prepare(`select symbol, period_type, period_end, available_from, available_source, vals from fund_periods where available_from <= ?${filter} order by symbol, period_type, period_end desc`)
    .raw()
    .iterate(options.asOf, ...args) as IterableIterator<[string, PeriodType, number, number, AvailableSource, string]>;
  const maxAnnual = options.maxAnnual ?? Number.MAX_SAFE_INTEGER;
  const maxQuarterly = options.maxQuarterly ?? Number.MAX_SAFE_INTEGER;
  for (const [symbol, type, end, availableFrom, source, vals] of periods) {
    const company = bySymbol.get(symbol);
    if (!company) continue;
    const list = type === "annual" ? company.annual : company.quarterly;
    if (list.length >= (type === "annual" ? maxAnnual : maxQuarterly)) continue;
    list.push({ end, availableFrom, estimated: source === "estimate", values: JSON.parse(vals) as Values });
  }
  return [...bySymbol.values()].filter((company) => company.annual.length || company.quarterly.length).sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
}

/** When each symbol was last fetched (epoch ms), for resumable fetches. */
export function fetchedAt(db: Db): Map<string, number> {
  const rows = db.prepare("select symbol, fetched_at from fund_companies").all() as Array<{ symbol: string; fetched_at: number }>;
  return new Map(rows.map((row) => [row.symbol, row.fetched_at]));
}

export interface FundamentalsStatus {
  companies: number;
  withStatements: number;
  annualPeriods: number;
  quarterlyPeriods: number;
  estimated: number;
  converted: number;
  oldestFetch: number | null;
  newestFetch: number | null;
  sources: Record<string, number>;
}

export function fundamentalsStatus(db: Db): FundamentalsStatus {
  const companies = db.prepare("select count(*) as n, sum(periods > 0) as withStatements, sum(fx_factor <> 1) as converted, min(fetched_at) as oldest, max(fetched_at) as newest from fund_companies").get() as { n: number; withStatements: number | null; converted: number | null; oldest: number | null; newest: number | null };
  const periods = db.prepare("select sum(period_type = 'annual') as annual, sum(period_type = 'quarter') as quarterly, sum(available_source = 'estimate') as estimated from fund_periods").get() as { annual: number | null; quarterly: number | null; estimated: number | null };
  const sources = db.prepare("select source, count(*) as n from fund_companies group by source").all() as Array<{ source: string; n: number }>;
  return {
    companies: companies.n,
    withStatements: companies.withStatements ?? 0,
    annualPeriods: periods.annual ?? 0,
    quarterlyPeriods: periods.quarterly ?? 0,
    estimated: periods.estimated ?? 0,
    converted: companies.converted ?? 0,
    oldestFetch: companies.oldest,
    newestFetch: companies.newest,
    sources: Object.fromEntries(sources.map((row) => [row.source, row.n])),
  };
}
