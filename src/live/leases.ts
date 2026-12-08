import type { Db } from "../db.js";
import type { LiveFeed, LiveStore } from "./types.js";

export interface LeaseGrant {
  granted: string[];
  denied: string[];
  capacity: number;
  expiresAt: number;
}

export class SocketLeases {
  private active = new Set<string>();

  constructor(
    private db: Db,
    private store: Pick<LiveStore, "persistentSymbols">,
    private feed: Pick<LiveFeed, "status" | "subscribe" | "unsubscribe">,
    private clock: () => number,
    private recover: (symbols: string[]) => void,
  ) {}

  renew(owner: string, symbols: string[], ttlSec: number): LeaseGrant {
    const now = this.clock();
    const expiresAt = now + ttlSec * 1000;
    this.db.transaction(() => {
      this.db.prepare("delete from live_leases where owner = ?").run(owner);
      const insert = this.db.prepare("insert into live_leases(owner,symbol,expires_at,updated_at) values(?,?,?,?)");
      for (const symbol of symbols) insert.run(owner, symbol, expiresAt, now);
    })();
    const { allocated, capacity } = this.refresh();
    return { granted: symbols.filter(s => allocated.has(s)), denied: symbols.filter(s => !allocated.has(s)), capacity, expiresAt };
  }

  refresh() {
    this.db.prepare("delete from live_leases where expires_at <= ?").run(this.clock());
    const rows = this.db.prepare("select symbol from live_leases order by updated_at desc, rowid").all() as {symbol: string}[];
    const limit = this.feed.status().capacity;
    const pinned = new Set(this.store.persistentSymbols().slice(0, limit));
    const capacity = limit - pinned.size;
    const selected = new Set([...new Set(rows.map(r => r.symbol).filter(s => !pinned.has(s)))].slice(0, capacity));
    const removed = [...this.active].filter(s => !selected.has(s));
    const added = [...selected].filter(s => !this.active.has(s));
    if (removed.length) this.feed.unsubscribe("lease", removed);
    if (added.length) {
      this.feed.subscribe("lease", added);
      this.recover(added);
    }
    this.active = selected;
    return { allocated: new Set([...pinned, ...selected]), capacity };
  }
}
