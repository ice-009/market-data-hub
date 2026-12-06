import type { Dump } from "./mapping.js";

// Where fundamentals come from, behind one interface so another source (NSE's
// XBRL filings, which carry the real filing day) can be added next to Yahoo
// without touching the fetch loop (./fetch.ts) or the store. A source hands
// back the same dump shape the importer reads (./mapping.ts), so every source
// goes through one mapping to the served values.

export class SourceError extends Error {
  constructor(
    message: string,
    /** Worth asking again (a timeout, a 429, a 5xx); false for an answer that won't change. */
    readonly retryable: boolean,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

export interface FundamentalsSource {
  /** Stored as fund_companies.source ("yahoo"). */
  readonly name: string;
  /**
   * One company's profile and statements, by NSE symbol. Null when the source
   * doesn't know the symbol. A dump without statements is a listing the source
   * knows but has no financials for (an ETF, a fund). Throws SourceError.
   */
  fetchCompany(symbol: string): Promise<Dump | null>;
}
