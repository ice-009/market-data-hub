import { parseIsoDay } from "../time.js";

// Company statements as the hub stores and serves them (market-data-hub#65),
// from Yahoo Finance's rows. Pure. Both sources go through here: the importer
// reads yfinance JSON dumps (one file per symbol, rows named "Total Revenue"),
// the fetcher (./yahoo.ts) gets the same rows from Yahoo's
// fundamentals-timeseries API (named "TotalRevenue") and writes the same dump
// shape. A row name is compared without its spaces, so both spellings match.
//
// Each served value is one Yahoo row, or the first of a short list where Yahoo
// uses another row for some companies (banks have "Net Income" but no "Net
// Income Common Stockholders"…). Nothing is computed: `ebit` is Yahoo's EBIT
// row only (banks have none) and `operatingIncome` is served next to it — a
// reader that wants Tradex's reference behaviour uses `ebit ?? operatingIncome`.
//
// Money is in rupees (not crore). A company that reports in US dollars (INFY)
// has every money value multiplied by a USD→INR rate when it is stored (see
// detectCurrency); share counts are never converted.

/** USD→INR for companies that report in dollars, unless configured (HUB_USD_INR, --usd-inr): approx. Oct–Dec 2026. */
export const DEFAULT_USD_INR = 94.5;

export type Statement = "income" | "balance" | "cashflow";
export type PeriodType = "annual" | "quarter";

interface Row {
  statement: Statement;
  /** Yahoo row names, spaces removed, first non-null wins. */
  keys: readonly string[];
  /** A count, not money: never converted. */
  shares?: true;
}

/** Every value the hub serves, in the order of the contract (docs/api.md#fundamentals). */
export const ROWS = {
  // Income statement (annual and quarterly)
  revenue: { statement: "income", keys: ["TotalRevenue", "OperatingRevenue"] },
  grossProfit: { statement: "income", keys: ["GrossProfit"] },
  ebit: { statement: "income", keys: ["EBIT"] },
  operatingIncome: { statement: "income", keys: ["OperatingIncome"] },
  unusualItems: { statement: "income", keys: ["TotalUnusualItems"] },
  pretaxIncome: { statement: "income", keys: ["PretaxIncome"] },
  taxProvision: { statement: "income", keys: ["TaxProvision"] },
  /** Profit to common shareholders. */
  netIncome: { statement: "income", keys: ["NetIncomeCommonStockholders", "NetIncome"] },
  interestExpense: { statement: "income", keys: ["InterestExpense"] },
  sga: { statement: "income", keys: ["SellingGeneralAndAdministration"] },
  depreciation: { statement: "income", keys: ["ReconciledDepreciation"] },
  dilutedEps: { statement: "income", keys: ["DilutedEPS"] },
  // Balance sheet (annual; quarterly when the source has it)
  totalAssets: { statement: "balance", keys: ["TotalAssets"] },
  currentAssets: { statement: "balance", keys: ["CurrentAssets"] },
  currentLiabilities: { statement: "balance", keys: ["CurrentLiabilities"] },
  equity: { statement: "balance", keys: ["StockholdersEquity", "CommonStockEquity"] },
  totalDebt: { statement: "balance", keys: ["TotalDebt"] },
  longTermDebt: { statement: "balance", keys: ["LongTermDebtAndCapitalLeaseObligation", "LongTermDebt"] },
  cash: { statement: "balance", keys: ["CashCashEquivalentsAndShortTermInvestments", "CashAndCashEquivalents"] },
  receivables: { statement: "balance", keys: ["AccountsReceivable", "Receivables"] },
  netPpe: { statement: "balance", keys: ["NetPPE"] },
  sharesOutstanding: { statement: "balance", keys: ["OrdinarySharesNumber", "ShareIssued"], shares: true },
  // Cash flow (annual)
  operatingCashFlow: { statement: "cashflow", keys: ["OperatingCashFlow"] },
  capex: { statement: "cashflow", keys: ["CapitalExpenditure"] },
  freeCashFlow: { statement: "cashflow", keys: ["FreeCashFlow"] },
  dividendsPaid: { statement: "cashflow", keys: ["CashDividendsPaid", "CommonStockDividendPaid"] },
  /** Shares bought back (negative: cash out), for Tradex's shareholder yield. */
  buybacks: { statement: "cashflow", keys: ["RepurchaseOfCapitalStock"] },
} as const satisfies Record<string, Row>;

export type ValueName = keyof typeof ROWS;
export const VALUE_NAMES = Object.keys(ROWS) as ValueName[];
export type Values = Partial<Record<ValueName, number>>;

/** The Yahoo rows a statement needs (for the fetcher's request). */
export function yahooKeys(statement: Statement): string[] {
  return [...new Set(VALUE_NAMES.flatMap((name) => (ROWS[name].statement === statement ? [...ROWS[name].keys] : [])))];
}

/** One statement table: period end "YYYY-MM-DD" → row name → value. */
export type Table = Record<string, Record<string, number | null | undefined>>;

/**
 * A yfinance dump (`SYMBOL.json`): `info` is yfinance's Ticker.info, the
 * tables are Ticker.financials (fin), .balance_sheet (bs), .cashflow (cf) and
 * .quarterly_financials (qfin) with dates as keys. qbs/qcf (quarterly balance
 * sheet and cash flow) are optional; the fetcher fills qbs.
 */
export interface Dump {
  info: Record<string, unknown>;
  fin?: Table;
  bs?: Table;
  cf?: Table;
  qfin?: Table;
  qbs?: Table;
  qcf?: Table;
}

const TABLES: Record<PeriodType, Record<Statement, keyof Dump>> = {
  annual: { income: "fin", balance: "bs", cashflow: "cf" },
  quarter: { income: "qfin", balance: "qbs", cashflow: "qcf" },
};

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const squash = (key: string) => key.replace(/\s+/g, "");

/** A table's rows keyed by squashed name. */
function squashed(column: Record<string, number | null | undefined> | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, value] of Object.entries(column ?? {})) if (finite(value)) out.set(squash(key), value);
  return out;
}

/** The values of one period, money times `factor`. */
export function mapValues(columns: Partial<Record<Statement, Record<string, number | null | undefined>>>, factor = 1): Values {
  const rows = { income: squashed(columns.income), balance: squashed(columns.balance), cashflow: squashed(columns.cashflow) };
  const values: Values = {};
  for (const name of VALUE_NAMES) {
    const row: Row = ROWS[name];
    for (const key of row.keys) {
      const value = rows[row.statement].get(key);
      if (value === undefined) continue;
      values[name] = row.shares ? value : value * factor;
      break;
    }
  }
  return values;
}

export interface Period {
  type: PeriodType;
  /** Day key of the period's last day. */
  end: number;
  values: Values;
}

/** Every period in a dump (a date in any of its tables), with at least one value. Newest first. */
export function dumpPeriods(dump: Dump, factor = 1): Period[] {
  const out: Period[] = [];
  for (const type of ["annual", "quarter"] as const) {
    const tables = TABLES[type];
    const dates = new Set<string>();
    for (const statement of ["income", "balance", "cashflow"] as const) for (const date of Object.keys((dump[tables[statement]] as Table | undefined) ?? {})) dates.add(date);
    for (const date of dates) {
      const end = parseIsoDay(date.slice(0, 10));
      if (end === null) continue;
      const column = (statement: Statement) => ((dump[tables[statement]] as Table | undefined) ?? {})[date];
      const values = mapValues({ income: column("income"), balance: column("balance"), cashflow: column("cashflow") }, factor);
      if (Object.keys(values).length) out.push({ type, end, values });
    }
  }
  return out.sort((a, b) => (a.type === b.type ? b.end - a.end : a.type === "annual" ? -1 : 1));
}

/** Does the dump hold any statement at all? (ETFs and funds don't.) */
export const hasStatements = (dump: Dump) => (["fin", "bs", "cf", "qfin", "qbs", "qcf"] as const).some((table) => Object.keys(dump[table] ?? {}).length > 0);

export interface CurrencyCall {
  /** The currency the statements are in. */
  reportedIn: string;
  /** What the source labels them (Yahoo's financialCurrency), if anything. */
  labelled: string | null;
  /** Money values are multiplied by this to give rupees (1 = already rupees, or a currency the hub has no rate for). */
  factor: number;
  /** How the call was made. */
  basis: "label" | "earnings" | "sales" | "label_unchecked";
}

/**
 * Which currency a company's statements are in. Yahoo labels INFY and HCLTECH
 * as US-dollar reporters (financialCurrency "USD"), but only INFY's numbers
 * are in dollars: HCLTECH's are rupees. So a USD label is checked against the
 * price: the market cap ÷ trailing P/E is the rupee profit the market sees,
 * and the statements are converted only when the newest annual profit × rate
 * is closer to it (in log terms) than the profit as it stands. Without a P/E
 * (a loss-maker), market cap ÷ price-to-sales against revenue does the same;
 * with neither, the label is trusted. Any label but USD and INR is left as it
 * is (factor 1: the hub has no rate for it).
 */
export function detectCurrency(dump: Dump, usdInr: number): CurrencyCall {
  const label = typeof dump.info.financialCurrency === "string" && dump.info.financialCurrency ? dump.info.financialCurrency.toUpperCase() : null;
  if (label === null || label === "INR") return { reportedIn: "INR", labelled: label, factor: 1, basis: "label" };
  if (label !== "USD") return { reportedIn: label, labelled: label, factor: 1, basis: "label" };
  const info = dump.info;
  const marketCap = finite(info.marketCap) && info.marketCap > 0 ? info.marketCap : null;
  const newest = (name: ValueName) => {
    const annual = dumpPeriods({ info, fin: dump.fin }).filter((period) => period.type === "annual");
    return annual.map((period) => period.values[name]).find((value) => value !== undefined && value > 0) ?? null;
  };
  const closer = (reported: number, reference: number) => Math.abs(Math.log((reported * usdInr) / reference)) < Math.abs(Math.log(reported / reference));
  const profit = newest("netIncome");
  if (marketCap && finite(info.trailingPE) && info.trailingPE > 0 && profit) {
    const dollars = closer(profit, marketCap / info.trailingPE);
    return { reportedIn: dollars ? "USD" : "INR", labelled: label, factor: dollars ? usdInr : 1, basis: "earnings" };
  }
  const revenue = newest("revenue");
  const sales = info.priceToSalesTrailing12Months;
  if (marketCap && finite(sales) && sales > 0 && revenue) {
    const dollars = closer(revenue, marketCap / sales);
    return { reportedIn: dollars ? "USD" : "INR", labelled: label, factor: dollars ? usdInr : 1, basis: "sales" };
  }
  return { reportedIn: "USD", labelled: label, factor: usdInr, basis: "label_unchecked" };
}

export interface Company {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  /** After conversion: "INR" unless the statements are in a currency the hub has no rate for. */
  currency: string;
  currencyCall: CurrencyCall;
  usdInr: number;
  /** Quote snapshot when the data was fetched (rupees; dividend yield as a fraction). */
  marketCap: number | null;
  trailingDividendYield: number | null;
  sharesOutstanding: number | null;
  periods: Period[];
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const number = (value: unknown) => (finite(value) ? value : null);

/** A company from a dump: its profile, the currency call, and every period converted to rupees. */
export function companyFromDump(symbol: string, dump: Dump, usdInr: number): Company {
  const call = detectCurrency(dump, usdInr);
  const info = dump.info;
  return {
    symbol,
    name: text(info.longName) ?? text(info.shortName),
    sector: text(info.sector),
    industry: text(info.industry),
    currency: call.factor === 1 && call.reportedIn !== "INR" ? call.reportedIn : "INR",
    currencyCall: call,
    usdInr,
    marketCap: number(info.marketCap),
    // trailingAnnualDividendYield is a fraction (0.0264); yfinance's dividendYield is a percentage (1.89).
    trailingDividendYield: number(info.trailingAnnualDividendYield),
    sharesOutstanding: number(info.sharesOutstanding),
    periods: dumpPeriods(dump, call.factor),
  };
}
