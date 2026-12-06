import type { Db } from "../db.js";
import { lastOkDay } from "../nse/store.js";
import { IMPORTED_SERIES } from "../import/tradex.js";
import { indexSymbolForName, indexInfo } from "./indices.js";

// Market-wide lists for Tradex's value screen (market-data-hub#65), from what
// the hub already stores:
//   - liquidity: every stock traded on a session in the EQ, BE or BZ series of
//     NSE's cash bhavcopy (and "EQ/BE", the series of the days imported from
//     Tradex — 21 Sep to 6 Nov 2026 on the maintainer's hub — whose series
//     isn't known), with its median traded value over the last 60
//     sessions (close × volume, ₹ crore), how many sessions it has traded in
//     all up to that day, and its delivery %;
//   - index valuations: NSE's daily close, P/E, P/B and dividend yield per
//     index (its index file, index_closes), as columns. The close lets factor
//     indices that have no candles (NIFTY500 Value 50, Quality 30…) show returns.
// Both are point in time: nothing after the day asked for is read.

export const LIQUIDITY_SESSIONS = 60;
export const LIQUIDITY_SERIES = ["EQ", "BE", "BZ", IMPORTED_SERIES] as const;
const CRORE = 1e7;

export interface LiquidityRow {
  symbol: string;
  series: string;
  close: number;
  /** Median close × volume over the last 60 sessions it traded in (of the market's last 60), ₹ crore. */
  turnoverCr: number;
  /** Sessions the symbol has traded in (any series) up to the day. */
  sessions: number;
  /** Delivery % on the day; null when NSE gave none. */
  delivPct: number | null;
}

export interface Liquidity {
  /** The session used: the last stored cash bhavcopy on or before the day asked for. */
  day: number;
  rows: LiquidityRow[];
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// The session count is the slow part (every stored row of every symbol traded
// that day, ~7M rows for a full archive, ~0.8 s): kept for the last session
// asked for, until another cash day is stored.
let sessionsCache: { db: Db; day: number; stored: number; counts: Map<string, number> } | null = null;

function sessionCounts(db: Db, day: number, symbols: readonly string[]): Map<string, number> {
  const stored = lastOkDay(db, "cash_bhav") ?? 0;
  if (sessionsCache && sessionsCache.db === db && sessionsCache.day === day && sessionsCache.stored === stored) return sessionsCache.counts;
  const count = db.prepare("select count(*) as n from cash_bhav where symbol = ? and day <= ?").pluck();
  const counts = new Map(symbols.map((symbol) => [symbol, count.get(symbol, day) as number]));
  sessionsCache = { db, day, stored, counts };
  return counts;
}

/** The liquidity list as of `asOf` (a day key), minCr and above, by turnover (highest first). Null when no cash day is stored by then. */
export function marketLiquidity(db: Db, asOf: number, minCr = 0): Liquidity | null {
  const day = lastOkDay(db, "cash_bhav", asOf + 1);
  if (day === null) return null;
  const window = db.prepare("select day from nse_days where dataset = 'cash_bhav' and status = 'ok' and day <= ? order by day desc limit ?").pluck().all(day, LIQUIDITY_SESSIONS) as number[];
  const from = window.at(-1) ?? day;
  const series = LIQUIDITY_SERIES.map((name) => `'${name}'`).join(", ");
  const today = db.prepare(`select symbol, series, c, deliv_pct from cash_bhav where day = ? and series in (${series})`).all(day) as Array<{ symbol: string; series: string; c: number; deliv_pct: number | null }>;
  const traded = new Map<string, number[]>();
  for (const row of today) traded.set(row.symbol, []);
  const values = db.prepare(`select symbol, c * v from cash_bhav where day between ? and ? and series in (${series})`).raw().iterate(from, day) as IterableIterator<[string, number]>;
  for (const [symbol, value] of values) traded.get(symbol)?.push(value);
  const sessions = sessionCounts(db, day, today.map((row) => row.symbol));
  const rows: LiquidityRow[] = [];
  for (const row of today) {
    const turnoverCr = Math.round((median(traded.get(row.symbol)!) / CRORE) * 100) / 100;
    if (turnoverCr < minCr) continue;
    rows.push({ symbol: row.symbol, series: row.series, close: row.c, turnoverCr, sessions: sessions.get(row.symbol) ?? 0, delivPct: row.deliv_pct });
  }
  rows.sort((a, b) => b.turnoverCr - a.turnoverCr || (a.symbol < b.symbol ? -1 : 1));
  return { day, rows };
}

export interface ValuationSeries {
  days: number[];
  close: Array<number | null>;
  pe: Array<number | null>;
  pb: Array<number | null>;
  dy: Array<number | null>;
}

const normalize = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Daily P/E, P/B and dividend yield per index, oldest first, from `from` to
 * `to` (day keys). An index the hub knows (src/reference/indices.ts) is one
 * series across NSE's renames ("CNX Nifty" → "Nifty 50") under its current
 * name; any other under the newest spelling NSE printed (names match ignoring
 * case). `names` picks indices by any of their names; without it, every index
 * with a P/E. Every stored day is served (its close is always there).
 */
export function indexValuations(db: Db, from: number, to: number, names?: readonly string[]): Record<string, ValuationSeries> {
  let filter = "";
  const args: unknown[] = [from, to];
  if (names) {
    if (!names.length) return {};
    const symbols = names.map(indexSymbolForName).filter((symbol): symbol is string => symbol !== null);
    filter = " and (symbol in (select value from json_each(?)) or lower(name) in (select value from json_each(?)))";
    args.push(JSON.stringify(symbols), JSON.stringify(names.map(normalize)));
  }
  const rows = db
    .prepare(`select day, name, symbol, c, pe, pb, div_yield from index_closes where day between ? and ?${filter} order by day`)
    .raw()
    .iterate(...args) as IterableIterator<[number, string, string | null, number | null, number | null, number | null, number | null]>;
  const groups = new Map<string, { label: string; series: ValuationSeries; hasPe: boolean }>();
  for (const [day, name, symbol, close, pe, pb, dy] of rows) {
    const key = symbol ?? normalize(name);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { label: name, series: { days: [], close: [], pe: [], pb: [], dy: [] }, hasPe: false }));
    if (!symbol) group.label = name; // the newest spelling (rows come oldest first)
    if (group.series.days.at(-1) === day) continue;
    group.series.days.push(day);
    group.series.close.push(close);
    group.series.pe.push(pe);
    group.series.pb.push(pb);
    group.series.dy.push(dy);
    if (pe !== null) group.hasPe = true;
  }
  const out: Record<string, ValuationSeries> = {};
  for (const [key, group] of groups) {
    if (!names && !group.hasPe) continue;
    out[indexInfo(key)?.name ?? group.label] = group.series;
  }
  return out;
}
