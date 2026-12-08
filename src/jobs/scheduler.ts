import { backupDb, backupDue, listBackups } from "../backup.js";
import { DiskSpaceError } from "../disk.js";
import { readKv, writeKv, type Db } from "../db.js";
import { FetchBusyError, fetchFundamentals, liquidSymbols, recentResultSymbols, takeFetchLease } from "../fundamentals/fetch.js";
import type { FundamentalsSource } from "../fundamentals/source.js";
import { deriveAvailability } from "../fundamentals/store.js";
import { refreshBaskets } from "../history/baskets.js";
import { syncIndexSeries } from "../history/fromIndices.js";
import type { Logger } from "../log.js";
import { recentDays, refreshBan, refreshLots, refreshSymbolChanges, syncDays, type NseContext } from "../nse/datasets.js";
import { latestBan, readRuns, type DatasetName, type DatasetRun } from "../nse/store.js";
import { logFindings, runQuality, type QualityHooks } from "../quality/run.js";
import { isMarketOpen, isTradingDay, nextTradingDay } from "../calendar/calendar.js";
import { forgetUnlistedHolidays, syncCalendar } from "../calendar/store.js";
import { DAY_MS, MINUTE_MS, isoDay, istDayStart, istParts } from "../time.js";
import { getUniverse } from "../reference/universe.js";
import { sessionHoursOf } from "../calendar/calendar.js";
import { enqueueBackfill, nextRunnableJob, recoverJobs, runBackfill, type BackfillDeps } from "./backfill.js";
import { runNseHistory } from "./nseHistory.js";

// Background work inside the server process (the owner of NSE and broker
// connections):
//   - NSE daily files in the evening IST. The cash and F&O bhavcopies and the
//     index file are fetched for any of the last RECENT_DAYS trading days not
//     stored yet — on start that's the catch-up, in the evening it's normally
//     just today's files once NSE has published them. New cash days extend the
//     synthetic baskets (src/history/baskets.ts); index days extend the index
//     candles. NSE's participant-wise OI file likewise (from 18:00). The PR zip, whose board meetings make the
//     results calendar, likewise for the last RESULTS_LOOKBACK_DAYS (meetings
//     are announced up to weeks ahead, one day's announcements per file). Lots,
//     the F&O ban list and NSE's ticker renames (symbolchange.csv) are refreshed
//     once each evening (and on start when stale).
//   - queued jobs, one at a time: broker backfills (`hub data backfill`) and
//     NSE history downloads (`hub data nse-history`).
//   - a nightly database backup when HUB_BACKUP_DIR is set (src/backup.ts).
//   - company fundamentals from Yahoo when HUB_FUNDAMENTALS=on (src/fundamentals):
//     in the evening window, every liquid stock once a week (companies fetched
//     in the last FUNDAMENTALS_FRESH_DAYS skipped, so a stopped run resumes),
//     and each evening the companies whose results board meeting was 2–10
//     days ago. Each evening the periods' availability is derived again from
//     the PR zips' board meetings, which are announced ahead.
//   - the data-quality checks (src/quality/run.ts) every minute, and right
//     after an evening import: each round checks what changed (new days from
//     the evening run or an archive download) within QUALITY_BUDGET_MS
//     (QUALITY_MARKET_BUDGET_MS in market hours, so live prices aren't held up),
//     and logs what it finds for the first time.
// Every attempt is spaced at least RETRY_MS from the last one per dataset, so a
// file NSE hasn't published yet costs one request every half hour. Exchange
// holidays the calendar lists (src/calendar) cost none: the day is recorded as a
// holiday without asking NSE (importDay).

export const RECENT_DAYS = 10;
/** PR zips read back this far, so the results calendar holds every meeting announced for the weeks ahead. */
export const RESULTS_LOOKBACK_DAYS = 60;
export const RETRY_MS = 30 * MINUTE_MS;
export const TICK_MS = MINUTE_MS;
/** After a nightly backup fails (or is refused for lack of disk), wait this long before trying again. */
export const BACKUP_RETRY_MS = 60 * MINUTE_MS;
/** The evening window for once-a-day refreshes (minutes after IST midnight). */
export const EVENING_FROM_MIN = 18 * 60 + 30;
export const EVENING_TO_MIN = 23 * 60 + 30;
/** Data-quality work per scheduler round (ms; better-sqlite3 blocks while it runs), and in market hours. */
export const QUALITY_BUDGET_MS = 1500;
export const QUALITY_MARKET_BUDGET_MS = 250;
/** The weekly fundamentals refresh: how often, what it skips, and how long after a failed one it tries again. */
export const FUNDAMENTALS_WEEK_MS = 7 * DAY_MS;
export const FUNDAMENTALS_FRESH_DAYS = 6;
export const FUNDAMENTALS_RETRY_MS = 6 * 60 * MINUTE_MS;
const FUNDAMENTALS_KV = "fundamentals.refresh";

/** The fundamentals refresh's state (kv `fundamentals.refresh`). */
export interface FundamentalsRefreshState {
  /** The last weekly run that went through (not stopped). */
  weeklyAt: number | null;
  /** The last weekly run started. */
  weeklyTriedAt: number | null;
  /** The last evening the results-driven refresh ran. */
  resultsAt: number | null;
  last?: { kind: "weekly" | "results"; at: number; asked: number; stored: number; failed: number; stopped: string | null };
}

/** Which fundamentals refreshes are due now (evening window only). Pure. */
export function fundamentalsDue(now: number, state: FundamentalsRefreshState): Array<"weekly" | "results"> {
  const { day, minutes } = istParts(now);
  if (minutes < EVENING_FROM_MIN || minutes >= EVENING_TO_MIN) return [];
  const due: Array<"weekly" | "results"> = [];
  const eveningStart = istDayStart(day) + EVENING_FROM_MIN * MINUTE_MS;
  if (state.resultsAt === null || state.resultsAt < eveningStart) due.push("results");
  if ((state.weeklyAt === null || now - state.weeklyAt >= FUNDAMENTALS_WEEK_MS) && (state.weeklyTriedAt === null || now - state.weeklyTriedAt >= FUNDAMENTALS_RETRY_MS)) due.push("weekly");
  return due;
}

/** The ban list for the next session appears in the evening; it's worth asking for from here on. */
const BAN_NEXT_DAY_FROM_MIN = 18 * 60;

export type Task = DatasetName;

export interface ScheduleInput {
  now: number;
  runs: ReadonlyMap<DatasetName, Pick<DatasetRun, "lastAttemptAt" | "lastSuccessAt">>;
  /** Days each day-dataset still lacks among the recent ones. */
  missing: Record<"cash_bhav" | "fo_bhav" | "pr", number> & { index_close?: number; fo_participants?: number };
  /** Trade date of the newest stored ban list. */
  banTradeDate: number | null;
}

/** The session the ban list should be for at `now`: today until the evening, then the next trading day. */
export function banTarget(now: number): number {
  const { day, minutes } = istParts(now);
  if (isTradingDay(day) && minutes < BAN_NEXT_DAY_FROM_MIN) return day;
  return nextTradingDay(day);
}

/** Which datasets to refresh now. Pure. */
export function dueTasks(input: ScheduleInput): Task[] {
  const { now, runs } = input;
  const { minutes } = istParts(now);
  const evening = minutes >= EVENING_FROM_MIN && minutes < EVENING_TO_MIN;
  const rested = (task: Task) => {
    const at = runs.get(task)?.lastAttemptAt;
    return !at || now - at >= RETRY_MS;
  };
  /** Once each evening; any time when never fetched or over two days old. */
  const eveningStart = istDayStart(istParts(now).day) + EVENING_FROM_MIN * MINUTE_MS;
  const daily = (task: Task) => {
    const success = runs.get(task)?.lastSuccessAt;
    if (!success || now - success > 2 * DAY_MS) return true;
    return evening && success < eveningStart;
  };
  const due: Task[] = [];
  if (input.missing.cash_bhav > 0 && rested("cash_bhav")) due.push("cash_bhav");
  if (input.missing.fo_bhav > 0 && rested("fo_bhav")) due.push("fo_bhav");
  if ((input.missing.index_close ?? 0) > 0 && rested("index_close")) due.push("index_close");
  if ((input.missing.fo_participants ?? 0) > 0 && rested("fo_participants")) due.push("fo_participants");
  if (daily("lots") && rested("lots")) due.push("lots");
  if ((input.banTradeDate === null || input.banTradeDate < banTarget(now)) && minutes >= 7 * 60 && minutes < EVENING_TO_MIN && rested("fo_ban")) due.push("fo_ban");
  if (input.missing.pr > 0 && rested("pr")) due.push("pr");
  if (daily("symbol_changes") && rested("symbol_changes")) due.push("symbol_changes");
  return due;
}

export interface SchedulerDeps {
  nse: NseContext;
  backfill: BackfillDeps;
  log: Logger;
  /** Nightly backups; absent when HUB_BACKUP_DIR isn't set. `minFreeBytes`: HUB_DISK_MIN_GB. */
  backup?: { db: Db; dir: string; keep: number; minFreeBytes: number; free?: (dir: string) => number | null };
  /** Corporate actions and price adjustments for the data-quality checks (none yet: market-data-hub#20). */
  quality?: QualityHooks;
  /** The fundamentals refresh; absent unless HUB_FUNDAMENTALS=on. */
  fundamentals?: { source: FundamentalsSource; usdInr: number; minTurnoverCr: number };
}

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private nseBusy = false;
  private jobBusy = false;
  private backupBusy = false;
  private fundamentalsBusy = false;
  private backupRetryAt = 0;
  private stopping = false;
  private derivedChecked = false;

  constructor(private readonly deps: SchedulerDeps) {}

  start() {
    recoverJobs(this.deps.nse.db, this.deps.nse.clock());
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** One round: start NSE refreshes and a queued job if due (each runs in the background). */
  async tick() {
    this.qualityRound();
    await Promise.all([this.nseRound(), this.jobRound(), this.backupRound(), this.fundamentalsRound()]);
  }

  /** Data-quality checks for whatever changed since the last round, within the round's budget. Never throws. */
  qualityRound() {
    if (this.stopping) return;
    const { db, clock } = this.deps.nse;
    try {
      const result = runQuality(db, { clock, budgetMs: isMarketOpen(clock()) ? QUALITY_MARKET_BUDGET_MS : QUALITY_BUDGET_MS, hooks: this.deps.quality });
      logFindings(this.deps.log, result.fresh);
    } catch (error) {
      this.deps.log.error("data-quality checks failed", { error });
    }
  }

  private async backupRound() {
    const backup = this.deps.backup;
    if (!backup || this.backupBusy || this.stopping) return;
    const now = this.deps.nse.clock();
    if (now < this.backupRetryAt || !backupDue(now, listBackups(backup.dir)[0]?.at ?? null)) return;
    this.backupBusy = true;
    try {
      const result = await backupDb(backup.db, backup.dir, backup.keep, now, { minFreeBytes: backup.minFreeBytes, free: backup.free });
      this.deps.log.info("database backed up", { file: result.file, bytes: result.bytes, dbBytes: result.dbBytes, removed: result.removed.length });
    } catch (error) {
      this.backupRetryAt = now + BACKUP_RETRY_MS;
      // Low disk is reported by /v1/status too; say it once an hour, not every minute.
      if (error instanceof DiskSpaceError) this.deps.log.warn("nightly backup skipped: low disk space", { reason: error.message, freeBytes: error.free, needBytes: error.need });
      else this.deps.log.error("database backup failed", { error });
    } finally {
      this.backupBusy = false;
    }
  }

  /** The fundamentals refresh, when configured and due. Never throws. */
  async fundamentalsRound() {
    const fundamentals = this.deps.fundamentals;
    if (!fundamentals || this.fundamentalsBusy || this.stopping) return;
    const { db, clock } = this.deps.nse;
    const empty: FundamentalsRefreshState = { weeklyAt: null, weeklyTriedAt: null, resultsAt: null };
    const state = { ...empty, ...readKv<FundamentalsRefreshState>(db, FUNDAMENTALS_KV) };
    const due = fundamentalsDue(clock(), state);
    if (!due.length) return;
    this.fundamentalsBusy = true;
    let release: (() => void) | null = null;
    try {
      release = takeFetchLease(db, clock());
      for (const kind of due) {
        if (this.stopping) break;
        const now = clock();
        const today = istParts(now).day;
        if (kind === "results") deriveAvailability(db);
        const symbols = kind === "weekly" ? liquidSymbols(db, fundamentals.minTurnoverCr, today) : recentResultSymbols(db, today);
        if (kind === "weekly") {
          state.weeklyTriedAt = now;
          writeKv(db, FUNDAMENTALS_KV, state, now);
        }
        const report = await fetchFundamentals(
          { db, source: fundamentals.source, log: this.deps.log, clock },
          { symbols, usdInr: fundamentals.usdInr, freshDays: kind === "weekly" ? FUNDAMENTALS_FRESH_DAYS : 0, shouldStop: () => this.stopping },
        );
        if (kind === "weekly" && report.stopped === null) state.weeklyAt = now;
        if (kind === "results") state.resultsAt = now;
        state.last = { kind, at: now, asked: report.asked, stored: report.stored.length, failed: report.failed.length, stopped: report.stopped };
        writeKv(db, FUNDAMENTALS_KV, state, clock());
        if (report.asked) this.deps.log.info("fundamentals refreshed", { kind, day: isoDay(today), asked: report.asked, stored: report.stored.length, noStatements: report.noStatements.length, unknown: report.unknown.length, failed: report.failed.length, stopped: report.stopped });
        if (report.stopped === "failures") break;
      }
    } catch (error) {
      if (error instanceof FetchBusyError) this.deps.log.debug("fundamentals refresh skipped", { reason: error.message });
      else this.deps.log.error("fundamentals refresh failed", { error });
    } finally {
      release?.();
      this.fundamentalsBusy = false;
    }
  }

  private async nseRound() {
    if (this.nseBusy || this.stopping) return;
    this.nseBusy = true;
    const ctx = this.deps.nse;
    try {
      // Once per start: rebuild index candles and baskets from what is stored
      // (picks up imports, history downloads by the CLI, and new index aliases).
      if (!this.derivedChecked) {
        this.derivedChecked = true;
        // Days recorded as listed holidays that a new release's list no longer has: ask NSE for them after all.
        forgetUnlistedHolidays(ctx.db, syncCalendar(ctx.db));
        this.refreshDerived(true);
      }
      // The calendar follows what the archive and `hub data calendar` say (cheap when nothing changed).
      syncCalendar(ctx.db);
      const cash = recentDays(ctx, "cash_bhav", RECENT_DAYS);
      const fo = recentDays(ctx, "fo_bhav", RECENT_DAYS);
      const pr = recentDays(ctx, "pr", RESULTS_LOOKBACK_DAYS, RECENT_DAYS);
      const indices = recentDays(ctx, "index_close", RECENT_DAYS);
      const participants = recentDays(ctx, "fo_participants", RECENT_DAYS);
      const tasks = dueTasks({ now: ctx.clock(), runs: readRuns(ctx.db), missing: { cash_bhav: cash.length, fo_bhav: fo.length, pr: pr.length, index_close: indices.length, fo_participants: participants.length }, banTradeDate: latestBan(ctx.db)?.tradeDate ?? null });
      for (const task of tasks) {
        if (this.stopping) break;
        if (task === "cash_bhav") {
          const result = await syncDays(ctx, "cash_bhav", cash, () => this.stopping);
          if (result.stored) this.refreshDerived(false);
        } else if (task === "fo_bhav") await syncDays(ctx, "fo_bhav", fo, () => this.stopping);
        else if (task === "index_close") await syncDays(ctx, "index_close", indices, () => this.stopping);
        else if (task === "fo_participants") await syncDays(ctx, "fo_participants", participants, () => this.stopping);
        else if (task === "lots") await refreshLots(ctx);
        else if (task === "fo_ban") await refreshBan(ctx);
        else if (task === "pr") await syncDays(ctx, "pr", pr, () => this.stopping);
        else await refreshSymbolChanges(ctx);
      }
      // Check the evening's files as soon as they're stored.
      if (tasks.length) this.qualityRound();
    } catch (error) {
      this.deps.log.error("scheduled NSE refresh failed", { error });
    } finally {
      this.nseBusy = false;
    }
  }

  /** Index candles (all of them with `indices`) and the synthetic baskets, from the stored NSE files. Never throws. */
  private refreshDerived(indices: boolean) {
    const { db, clock } = this.deps.nse;
    try {
      if (indices) syncIndexSeries(db, clock());
      const baskets = refreshBaskets(db, clock());
      if (baskets.rebuilt.length) this.deps.log.info("synthetic baskets rebuilt from the cash bhavcopy", { count: baskets.rebuilt.length });
    } catch (error) {
      this.deps.log.error("rebuilding index candles or baskets failed", { error });
    }
  }

  private async jobRound() {
    if (this.jobBusy || this.stopping) return;
    const { db, clock, endOfDay } = this.deps.nse;
    const now = clock();
    const { day, minutes } = istParts(now);
    if (endOfDay === false && isTradingDay(day) && minutes >= sessionHoursOf(day).close + 15 && readKv(db, "flow.topUpDay") !== day) {
      db.transaction(() => {
        const symbols = getUniverse(db, "fno", now).members.map(m => m.symbol);
        enqueueBackfill(db, { tf: "5m", years: 1 / 365, symbols, intraday: { days: 1, force: false, sessionDay: day } }, now);
        writeKv(db, "flow.topUpDay", day, now);
      })();
    }
    const job = nextRunnableJob(this.deps.backfill.db, this.deps.nse.clock());
    if (!job) return;
    this.jobBusy = true;
    try {
      if (job.kind === "nse_history") {
        await runNseHistory(this.deps.nse, job.id);
        this.qualityRound();
      } else await runBackfill(this.deps.backfill, job.id);
    } catch (error) {
      this.deps.log.error("job failed", { id: job.id, kind: job.kind, error });
    } finally {
      this.jobBusy = false;
    }
  }
}
