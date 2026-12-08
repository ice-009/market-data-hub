import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// One SQLite file holds everything: API keys, candles, NSE datasets, hub state.
// WAL mode lets the API read while background jobs write. Migrations are an
// ordered list; each runs once and is recorded. Never edit a shipped one —
// append a new one.
//
//   0  api_keys
//   1  series + candles        broker history per (symbol, base timeframe); see src/history/store.ts
//   2  NSE datasets            nse_days, cash_bhav, fo_futures, lot_sizes, fo_ban, results_events, datasets
//   3  hub state               kv (broker budget), jobs (queued backfills)
//   4  live prices             live_quotes, live_bars_1m, live_subscriptions; see src/live/store.ts
//   5  ticker renames          symbol_changes, isin_symbols, isin_days; see src/reference/renames.ts
//   6  index closes            index_closes (NSE's ind_close_all); see src/nse/store.ts
//   7  adjustments             corporate_actions, corporate_action_days, adjustment_factors; see src/history/adjustments.ts
//   8  data quality            quality_findings, quality_checked; datasets.failures; see src/quality/store.ts
//  11  trading calendar        calendar_days (holidays and sessions added by hand); see src/calendar/store.ts
//  12  past reference data     lot_derived (lots before 8 Jul 2024); the ban list's days in nse_days; see src/nse/lotHistory.ts
//  13  option summaries        option_summaries, option_days (from the F&O bhavcopy); see src/nse/optionStore.ts
//  14  participant OI          fo_participants (NSE's participant-wise open interest); see src/nse/participantStore.ts
//  15  fundamentals            fund_companies, fund_periods (company statements, point in time); see src/fundamentals/store.ts

export type Db = Database.Database;

// A hole (undefined) is a number reserved by work still in review: it's skipped,
// not recorded, so it runs when it lands even after later ones have run.
const MIGRATIONS: Array<string | undefined> = [
  `create table api_keys (
     id text primary key,
     name text not null,
     hash text not null unique,
     scopes text not null,
     created_at integer not null,
     last_used_at integer,
     revoked_at integer
   )`,
  // Coverage is one contiguous range per series: every final bar with
  // covered_from <= t < covered_to is stored (null = nothing yet). Bars are keyed
  // by start time (daily bars by IST day key).
  `create table series (
     symbol text not null,
     tf text not null,
     covered_from integer,
     covered_to integer,
     synced_at integer not null default 0,
     count integer not null default 0,
     first_t integer,
     last_t integer,
     primary key (symbol, tf)
   ) without rowid;
   create table candles (
     symbol text not null,
     tf text not null,
     t integer not null,
     o real not null, h real not null, l real not null, c real not null, v real not null,
     primary key (symbol, tf, t)
   ) without rowid;`,
  `create table nse_days (
     dataset text not null,
     day integer not null,
     status text not null,
     rows integer not null default 0,
     checked_at integer not null,
     note text,
     primary key (dataset, day)
   ) without rowid;
   create table cash_bhav (
     symbol text not null,
     day integer not null,
     series text not null,
     prev_close real not null,
     o real not null, h real not null, l real not null, c real not null, v real not null,
     deliv_pct real,
     primary key (symbol, day)
   ) without rowid;
   create index cash_bhav_day on cash_bhav (day);
   create table fo_futures (
     day integer not null,
     symbol text not null,
     nse_symbol text not null,
     expiries integer not null,
     lot real,
     underlying real,
     near_expiry integer not null,
     near_close real not null,
     near_settle real not null,
     near_prev_close real not null,
     near_volume real not null,
     near_oi real not null,
     near_chg_oi real not null,
     next_expiry integer,
     next_close real,
     next_settle real,
     next_prev_close real,
     next_volume real,
     next_oi real,
     next_chg_oi real,
     oi real not null,
     chg_oi real not null,
     primary key (day, symbol)
   ) without rowid;
   create index fo_futures_symbol on fo_futures (symbol, day);
   create table lot_sizes (symbol text primary key, lot integer not null);
   create table fo_ban (trade_date integer primary key, symbols text not null, fetched_at integer not null);
   create table results_events (
     symbol text not null,
     date integer not null,
     company text not null,
     purpose text not null,
     primary key (symbol, date)
   ) without rowid;
   create table datasets (
     name text primary key,
     last_attempt_at integer,
     last_success_at integer,
     last_error text,
     info text
   );`,
  `create table kv (key text primary key, value text not null, updated_at integer not null);
   create table jobs (
     id integer primary key autoincrement,
     kind text not null,
     params text not null,
     state text not null,
     done integer not null default 0,
     total integer not null default 0,
     failed integer not null default 0,
     message text not null default '',
     resume_after integer,
     created_at integer not null,
     started_at integer,
     finished_at integer,
     updated_at integer not null
   );`,
  // Live prices (H2). live_quotes: the last tick per symbol, so quotes survive a
  // restart. live_bars_1m: ticks folded into minute bars ('live') or minutes
  // downloaded to repair a gap ('broker', authoritative — a live write never
  // replaces one). The primary key serves (symbol, t) range reads; the index on t
  // serves the retention sweep. live_subscriptions: symbols kept subscribed
  // across restarts ('config' from HUB_LIVE_SYMBOLS, 'pin' from the API).
  `create table live_quotes (
     symbol text primary key,
     ltp real not null,
     ch real not null,
     chp real not null,
     open real not null,
     high real not null,
     low real not null,
     prev_close real not null,
     volume real not null,
     ltt integer not null,
     ts integer not null,
     source text not null,
     updated_at integer not null
   ) without rowid;
   create table live_bars_1m (
     symbol text not null,
     t integer not null,
     o real not null, h real not null, l real not null, c real not null, v real not null,
     source text not null check (source in ('live', 'broker')),
     primary key (symbol, t)
   ) without rowid;
   create index live_bars_1m_t on live_bars_1m (t);
   create table live_subscriptions (
     symbol text primary key,
     added_at integer not null,
     origin text not null check (origin in ('config', 'pin'))
   ) without rowid;`,
  // Ticker renames. symbol_changes: NSE's symbolchange.csv as downloaded (day =
  // the effective date, the first session under new_symbol). isin_symbols: which
  // ticker each ISIN traded under, and over which stored days (from the cash
  // bhavcopy's ISIN column, in NSE's old-format files from 2011 to 5 Jul 2024);
  // a change of ticker under one ISIN is a rename too. isin_days: old-format
  // cash days whose ISINs were read, so they're never asked for again.
  `create table symbol_changes (
     old_symbol text not null,
     new_symbol text not null,
     day integer not null,
     company text not null,
     primary key (old_symbol, day)
   ) without rowid;
   create index symbol_changes_new on symbol_changes (new_symbol, day);
   create table isin_symbols (
     isin text not null,
     symbol text not null,
     first_day integer not null,
     last_day integer not null,
     primary key (isin, symbol)
   ) without rowid;
   create index isin_symbols_symbol on isin_symbols (symbol);
   create table isin_days (day integer primary key, isins integer not null);`,
  // NSE's daily index file, every row as printed (name as NSE spelled it that
  // day). symbol is the hub ticker the name maps to (src/reference/indices.ts),
  // null for indices the hub doesn't serve; re-mapped when the list changes.
  `create table index_closes (
     day integer not null,
     name text not null,
     symbol text,
     o real, h real, l real,
     c real not null,
     points_change real,
     change_pct real,
     volume real,
     turnover_cr real,
     pe real, pb real, div_yield real,
     primary key (day, name)
   ) without rowid;
   create index index_closes_symbol on index_closes (symbol, day);`,
  // Split and bonus adjustment. corporate_actions: the PR zip's bc file, every
  // equity row as NSE wrote it (symbol = the ticker that day), with what the
  // purpose means for prices; first_day/last_day = the PR days that listed it.
  // corporate_action_days: PR days whose bc file was read. adjustment_factors:
  // one row per ex-date found in the cash bhavcopies — prices before `day`
  // times `factor` (volumes divided) give prices comparable with `day` on;
  // raw prices stay as they are in cash_bhav.
  `create table corporate_actions (
     symbol text not null,
     ex_day integer not null,
     purpose text not null,
     series text not null,
     company text not null,
     record_day integer,
     kinds text not null,
     ratio real,
     first_day integer not null,
     last_day integer not null,
     primary key (symbol, ex_day, purpose)
   ) without rowid;
   create index corporate_actions_ex on corporate_actions (ex_day);
   create table corporate_action_days (day integer primary key, rows integer not null);
   create table adjustment_factors (
     symbol text not null,
     day integer not null,
     factor real not null,
     source text not null,
     prev_day integer not null,
     prev_c real not null,
     prev_close real not null,
     o real not null,
     c real not null,
     action text,
     renamed_from text,
     primary key (symbol, day)
   ) without rowid;
   create index adjustment_factors_day on adjustment_factors (day);`,
  // Data-quality checks (src/quality): one row per finding, keyed by what it's
  // about (check, trade day, subject: a dataset, a symbol, or "fo"), kept after
  // it's resolved (resolved_at). quality_checked: the trade days each per-day
  // check has looked at, so the evening run and archive downloads check only
  // new days. datasets.failures / failing_since: refresh attempts failed in a
  // row and since when (health reports a dataset that keeps failing).
  `create table quality_findings (
     check_name text not null,
     day integer not null,
     subject text not null,
     severity text not null check (severity in ('problem', 'warning', 'info')),
     message text not null,
     detail text,
     first_seen_at integer not null,
     last_seen_at integer not null,
     resolved_at integer,
     primary key (check_name, day, subject)
   ) without rowid;
   create index quality_findings_open on quality_findings (resolved_at, day);
   create table quality_checked (
     check_name text not null,
     day integer not null,
     checked_at integer not null,
     primary key (check_name, day)
   ) without rowid;
   alter table datasets add column failures integer not null default 0;
   alter table datasets add column failing_since integer;`,
  // Re-check the days NSE history marked "mismatch" because of parser bugs
  // (market-data-hub#41, #42, #45): index files that print their date month
  // first (6 Apr 2023 as "04-06-2023", read as 4 Jun) and files whose date
  // couldn't be read at all (the 13 Jul 2020 cash bhavcopy's "13-Jul-20").
  // Without an nse_days row, the next `hub data nse-history` run asks for them again.
  `delete from nse_days where status = 'mismatch' and (
     note = 'file is for no date'
     or (dataset = 'index_close' and note = 'file is for ' || strftime('%Y-%d-%m', day / 1000, 'unixepoch'))
   );`,
  undefined,
  // Holidays and special sessions a person added (`hub data calendar`), over
  // NSE's checked-in lists (reference/holidays) and what the archive shows.
  // open_min/close_min: a session's hours, minutes after IST midnight (null = regular).
  `create table calendar_days (
     day integer primary key,
     kind text not null check (kind in ('holiday', 'session')),
     name text,
     open_min integer,
     close_min integer,
     updated_at integer not null
   );`,
  // Past reference data (market-data-hub#49, #50, #57). lot_derived: the lot of
  // each old-format F&O day (no lot column before 8 Jul 2024), worked out from
  // the open interest (src/nse/lotDerive.ts) and rebuilt whole when F&O days
  // are stored. The ban list becomes a day-by-day dataset (`hub data
  // nse-history --only ban` downloads NSE's archive of it): every stored trade
  // date is recorded in nse_days, so a day asked for and not found stays
  // distinct from one never asked for. Index files of Jun 2014 to Jun 2015 print
  // their date with slashes, which the parser now reads: they're asked for again.
  `create table lot_derived (
     symbol text not null,
     day integer not null,
     lot integer not null,
     confidence text not null check (confidence in ('high', 'low')),
     primary key (symbol, day)
   ) without rowid;
   insert or ignore into nse_days (dataset, day, status, rows, checked_at, note)
     select 'fo_ban', trade_date, 'ok', json_array_length(symbols), fetched_at, null from fo_ban;
   delete from nse_days where dataset = 'index_close' and status = 'mismatch' and note = 'file is for no date';`,
  // Daily option summaries (market-data-hub#30): one row per underlying per F&O
  // day, read from every option row of the bhavcopy (src/nse/optionSummary.ts).
  // Totals cover every listed expiry; near_* and next_* the first two expiries
  // after the day. OI in shares, volume in contracts, IVs as decimals, flags a
  // bit mask (FLAGS). option_days: F&O days whose option rows were read
  // (status as in nse_days), so `hub data nse-history --only options` reads
  // each day once.
  `create table option_summaries (
     symbol text not null,
     day integer not null,
     nse_symbol text not null,
     kind text not null check (kind in ('index', 'stock')),
     spot real,
     lot integer,
     expiries integer not null,
     call_oi real not null, put_oi real not null,
     call_chg_oi real not null, put_chg_oi real not null,
     call_volume real not null, put_volume real not null,
     iv30 real,
     flags integer not null,
     near_expiry integer, near_forward real, near_atm_strike real, near_straddle real,
     near_atm_iv real, near_call_iv real, near_put_iv real, near_cp_spread real, near_iv25_put real, near_iv25_call real,
     near_max_pain real, near_call_wall real, near_call_wall_oi real, near_put_wall real, near_put_wall_oi real,
     near_call_oi real, near_put_oi real, near_strikes integer, near_liquid integer, near_flags integer,
     next_expiry integer, next_forward real, next_atm_strike real, next_straddle real,
     next_atm_iv real, next_call_iv real, next_put_iv real, next_cp_spread real, next_iv25_put real, next_iv25_call real,
     next_max_pain real, next_call_wall real, next_call_wall_oi real, next_put_wall real, next_put_wall_oi real,
     next_call_oi real, next_put_oi real, next_strikes integer, next_liquid integer, next_flags integer,
     primary key (symbol, day)
   ) without rowid;
   create index option_summaries_day on option_summaries (day);
   create table option_days (
     day integer primary key,
     status text not null,
     rows integer not null default 0,
     checked_at integer not null,
     note text
   );`,
  // Participant-wise F&O open interest (market-data-hub#28): NSE's
  // fao_participant_oi file, one row per participant type (client, dii, fii,
  // pro, and NSE's own total) per trade day, as NSE printed it. Every column
  // is a number of contracts, long and short apart (real: after a lot change
  // NSE counts old contracts as fractions of new ones). Days asked for are in
  // nse_days (dataset 'fo_participants').
  `create table fo_participants (
     day integer not null,
     participant text not null check (participant in ('client', 'dii', 'fii', 'pro', 'total')),
     fut_idx_long real not null, fut_idx_short real not null,
     fut_stk_long real not null, fut_stk_short real not null,
     opt_idx_call_long real not null, opt_idx_put_long real not null,
     opt_idx_call_short real not null, opt_idx_put_short real not null,
     opt_stk_call_long real not null, opt_stk_put_long real not null,
     opt_stk_call_short real not null, opt_stk_put_short real not null,
     total_long real not null, total_short real not null,
     primary key (day, participant)
   ) without rowid;`,
  // Company fundamentals (market-data-hub#65): a profile per NSE symbol and its
  // annual and quarterly statement periods, values as JSON in rupees.
  // available_from: the first day a period's numbers were public (a results
  // board meeting + 1, or SEBI's deadline); reads as of a day never see a
  // period before it. fetched_at is epoch ms, the rest are day keys.
  `create table fund_companies (
     symbol text primary key,
     name text,
     sector text,
     industry text,
     currency text not null,
     reported_in text not null,
     labelled_currency text,
     fx_factor real not null,
     fx_basis text not null,
     usd_inr real,
     market_cap real,
     dividend_yield real,
     shares_outstanding real,
     periods integer not null,
     fetched_at integer not null,
     source text not null,
     updated_at integer not null
   );
   create table fund_periods (
     symbol text not null,
     period_type text not null check (period_type in ('annual', 'quarter')),
     period_end integer not null,
     available_from integer not null,
     available_source text not null check (available_source in ('board_meeting', 'estimate')),
     vals text not null,
     primary key (symbol, period_type, period_end)
   ) without rowid;`,
  `create table live_leases (
     owner text not null, symbol text not null, expires_at integer not null,
     updated_at integer not null, primary key (owner,symbol)
   );`,
];

/** Small JSON values the hub keeps between restarts (e.g. the broker budget). */
export function readKv<T>(db: Db, key: string): T | null {
  const row = db.prepare("select value from kv where key = ?").get(key) as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export function writeKv(db: Db, key: string, value: unknown, now = Date.now()) {
  db.prepare("insert into kv (key, value, updated_at) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at").run(key, JSON.stringify(value), now);
}

export function openDb(dataDir: string, file = "hub.db"): Db {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, file));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

export function migrate(db: Db) {
  db.exec("create table if not exists _migrations (id integer primary key, applied_at integer not null)");
  const done = new Set((db.prepare("select id from _migrations").all() as { id: number }[]).map((row) => row.id));
  MIGRATIONS.forEach((sql, i) => {
    if (sql === undefined || done.has(i)) return;
    db.transaction(() => {
      db.exec(sql);
      db.prepare("insert into _migrations (id, applied_at) values (?, ?)").run(i, Date.now());
    })();
  });
}
