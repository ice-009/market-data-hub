import { readKv, writeKv, type Db } from "../db.js";
import type { Logger } from "../log.js";
import { alive } from "../owner.js";
import { marketLiquidity } from "../reference/liquidity.js";
import { DAY_MS, sleep as realSleep } from "../time.js";
import { companyFromDump, hasStatements, type Dump } from "./mapping.js";
import { SourceError, type FundamentalsSource } from "./source.js";
import { fetchedAt, writeCompany } from "./store.js";

// Fetching fundamentals from a source (./source.ts; Yahoo today) into the
// store, used by `hub data fundamentals fetch` and the server's refresh
// (src/jobs/scheduler.ts). Resumable: a company fetched within `freshDays` is
// skipped, so a stopped run continues where it left off. Each company is
// tried up to MAX_TRIES times (the source itself pauses everything after a
// 429); after STOP_AFTER_FAILURES companies in a row fail, the run stops —
// the source is refusing us and more requests would only make that worse.
// One fetch runs at a time across processes (a lease in kv), so a CLI fetch
// and the server's refresh never double the request rate.

export const MAX_TRIES = 4;
export const RETRY_WAITS_MS = [5_000, 20_000, 60_000];
export const STOP_AFTER_FAILURES = 5;
/** Companies fetched in parallel (each is three requests in a row; the source's throttle caps requests in flight). */
export const WORKERS = 2;
const LEASE_KEY = "fundamentals.fetching";

export interface FetchDeps {
  db: Db;
  source: FundamentalsSource;
  log: Logger;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface FetchOptions {
  symbols: readonly string[];
  usdInr: number;
  /** Skip companies fetched less than this many days ago (0 = fetch every one). */
  freshDays: number;
  /** At most this many companies are asked for (after skipping fresh ones). */
  limit?: number;
  shouldStop?: () => boolean;
  /** After each company. */
  progress?: (done: number, total: number, symbol: string, outcome: "stored" | "no_statements" | "unknown" | "failed") => void;
}

export interface FetchReport {
  asked: number;
  fresh: number;
  stored: string[];
  noStatements: string[];
  unknown: string[];
  failed: Array<{ symbol: string; error: string }>;
  /** Stopped early: asked to, or STOP_AFTER_FAILURES in a row. */
  stopped: "asked" | "failures" | null;
}

export class FetchBusyError extends Error {}

/** Take the cross-process fetch lease; returns a release function. Throws FetchBusyError when another live process holds it. */
export function takeFetchLease(db: Db, now = Date.now()): () => void {
  const held = readKv<{ pid: number; since: number }>(db, LEASE_KEY);
  if (held && held.pid !== process.pid && alive(held.pid)) throw new FetchBusyError(`Another hub process (pid ${held.pid}) is fetching fundamentals since ${new Date(held.since).toISOString()}.`);
  writeKv(db, LEASE_KEY, { pid: process.pid, since: now }, now);
  return () => {
    if (readKv<{ pid: number }>(db, LEASE_KEY)?.pid === process.pid) db.prepare("delete from kv where key = ?").run(LEASE_KEY);
  };
}

/** The symbols to fetch by default: the liquidity list of the last stored session, minCr and above, most traded first. */
export function liquidSymbols(db: Db, minCr: number, today: number): string[] {
  return marketLiquidity(db, today, minCr)?.rows.map((row) => row.symbol) ?? [];
}

/**
 * Companies whose results board meeting (NSE's PR zip) was 2–10 days before
 * `today` and that weren't fetched since: Yahoo has the new quarter by then.
 */
export function recentResultSymbols(db: Db, today: number): string[] {
  return db
    .prepare(
      `select distinct r.symbol from results_events r
       join fund_companies f on f.symbol = r.symbol
       where r.date between ? and ? and lower(r.purpose) like '%result%' and f.fetched_at < r.date + ${DAY_MS}
       order by r.symbol`,
    )
    .pluck()
    .all(today - 10 * DAY_MS, today - 2 * DAY_MS) as string[];
}

export async function fetchFundamentals(deps: FetchDeps, options: FetchOptions): Promise<FetchReport> {
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const last = fetchedAt(deps.db);
  const cutoff = clock() - options.freshDays * DAY_MS;
  const unique = [...new Set(options.symbols)];
  const due = unique.filter((symbol) => options.freshDays <= 0 || (last.get(symbol) ?? 0) < cutoff);
  const queue = due.slice(0, options.limit ?? due.length);
  const report: FetchReport = { asked: queue.length, fresh: unique.length - due.length, stored: [], noStatements: [], unknown: [], failed: [], stopped: null };
  let failuresInRow = 0;
  let done = 0;
  const stop = () => {
    if (!report.stopped && options.shouldStop?.()) report.stopped = "asked";
    return report.stopped !== null;
  };

  const fetchOne = async (symbol: string): Promise<Dump | null> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await deps.source.fetchCompany(symbol);
      } catch (error) {
        const failure = error instanceof SourceError ? error : new SourceError((error as Error).message, true);
        if (!failure.retryable || attempt >= MAX_TRIES || stop()) throw failure;
        deps.log.debug("fundamentals fetch failed; trying again", { symbol, attempt, status: failure.status, error: failure.message });
        // A 429 already paused the source for a minute; other failures wait here.
        if (failure.status !== 429) await sleep(RETRY_WAITS_MS[attempt - 1] ?? RETRY_WAITS_MS.at(-1)!);
      }
    }
  };

  const worker = async () => {
    while (queue.length && !stop()) {
      const symbol = queue.shift()!;
      let outcome: "stored" | "no_statements" | "unknown" | "failed";
      try {
        const dump = await fetchOne(symbol);
        failuresInRow = 0;
        if (!dump) {
          outcome = "unknown";
          report.unknown.push(symbol);
        } else {
          // A listing without statements is stored too (profile only), so the next run skips it while it's fresh.
          writeCompany(deps.db, companyFromDump(symbol, dump, options.usdInr), { source: deps.source.name, fetchedAt: clock() }, clock());
          outcome = hasStatements(dump) ? "stored" : "no_statements";
          (outcome === "stored" ? report.stored : report.noStatements).push(symbol);
        }
      } catch (error) {
        outcome = "failed";
        report.failed.push({ symbol, error: (error as Error).message });
        failuresInRow += 1;
        if (failuresInRow >= STOP_AFTER_FAILURES && !report.stopped) {
          report.stopped = "failures";
          deps.log.warn("fundamentals fetch stopped: the source keeps failing", { failuresInRow, last: (error as Error).message });
        }
      }
      done += 1;
      options.progress?.(done, report.asked, symbol, outcome);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  return report;
}
