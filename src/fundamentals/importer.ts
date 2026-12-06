import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeSymbol } from "../broker/symbols.js";
import type { Db } from "../db.js";
import { DEFAULT_USD_INR, companyFromDump, hasStatements, type Dump } from "./mapping.js";
import { writeCompany } from "./store.js";

// `hub data fundamentals import <dir>`: yfinance JSON dumps, one file per
// company named after its NSE symbol (`TCS.json`, `M&M.json`) holding
// {"info": Ticker.info, "fin": …, "bs": …, "cf": …, "qfin": …} (see
// ./mapping.ts). A file's modification time is taken as when it was fetched.
// Files without any statement (ETFs, funds, a listing Yahoo has nothing for)
// are skipped; a file that isn't a dump is reported and skipped. Re-importing
// replaces each period's values and the profile; nothing is deleted.

export interface ImportReport {
  files: number;
  imported: number;
  /** Files without statements (ETFs, funds). */
  skipped: string[];
  /** Files that couldn't be read as a dump, with why. */
  bad: Array<{ file: string; reason: string }>;
  annual: number;
  quarterly: number;
  /** Companies whose statements were converted to rupees, with the factor. */
  converted: Array<{ symbol: string; factor: number }>;
  /** Labelled as reporting in another currency but found to be in rupees. */
  relabelled: string[];
  ms: number;
}

export interface ImportOptions {
  usdInr?: number;
  /** Called after each file. */
  progress?: (done: number, total: number) => void;
  now?: number;
}

export function importDumps(db: Db, dir: string, options: ImportOptions = {}): ImportReport {
  const started = Date.now();
  const usdInr = options.usdInr ?? DEFAULT_USD_INR;
  const files = readdirSync(dir).filter((file) => file.toLowerCase().endsWith(".json")).sort();
  const report: ImportReport = { files: files.length, imported: 0, skipped: [], bad: [], annual: 0, quarterly: 0, converted: [], relabelled: [], ms: 0 };
  files.forEach((file, i) => {
    const full = path.join(dir, file);
    const symbol = normalizeSymbol(file.slice(0, -".json".length));
    let dump: Dump;
    try {
      if (!symbol) throw new Error("the file name isn't an NSE ticker");
      dump = JSON.parse(readFileSync(full, "utf8")) as Dump;
      if (!dump || typeof dump !== "object" || !dump.info || typeof dump.info !== "object") throw new Error("no \"info\" object");
    } catch (error) {
      report.bad.push({ file, reason: (error as Error).message });
      options.progress?.(i + 1, files.length);
      return;
    }
    if (!hasStatements(dump)) {
      report.skipped.push(symbol!);
      options.progress?.(i + 1, files.length);
      return;
    }
    const company = companyFromDump(symbol!, dump, usdInr);
    writeCompany(db, company, { source: "yfinance_dump", fetchedAt: statSync(full).mtimeMs }, options.now);
    report.imported += 1;
    for (const period of company.periods) {
      if (period.type === "annual") report.annual += 1;
      else report.quarterly += 1;
    }
    if (company.currencyCall.factor !== 1) report.converted.push({ symbol: company.symbol, factor: company.currencyCall.factor });
    else if (company.currencyCall.labelled && company.currencyCall.labelled !== company.currencyCall.reportedIn) report.relabelled.push(company.symbol);
    options.progress?.(i + 1, files.length);
  });
  report.ms = Date.now() - started;
  return report;
}
