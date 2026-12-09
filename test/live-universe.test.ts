import { describe, expect, it } from "vitest";
import { pollDue, universeStale } from "../src/live/service.js";

describe("universe poller cadence", () => {
  it("re-polls a quote stamped just after the previous minute's poll started", () => {
    const pollStart = 1_000_000;
    const stamped = pollStart + 700; // the answer arrives 0.7 s later
    expect(pollDue(stamped, pollStart + 60_000)).toBe(true);
    expect(pollDue(stamped, pollStart + 30_000)).toBe(false);
    expect(pollDue(undefined, pollStart)).toBe(true);
  });
  it("calls the snapshot stale only when under 90% of the universe is fresh", () => {
    const now = 10_000_000;
    const fresh = Array.from({ length: 200 }, () => ({ t: now - 30_000 }));
    expect(universeStale(fresh, 210, now)).toBe(false); // 10 missing: still usable
    expect(universeStale([...fresh.slice(0, 180), ...Array.from({ length: 30 }, () => ({ t: now - 300_000 }))], 210, now)).toBe(true);
    expect(universeStale([], 0, now)).toBe(true);
  });
});
