// =============================================================================
// trading-volume-chunks — month pieces for the Trading volume chart (TRE-13355)
// =============================================================================
//
// WHY: `bot_trades` is ~6M rows / 4.3 GB and ~99% of it is paper trades. The
// chart needs only the real fills, but they are spread thin across the whole
// table, so reading five months of them takes 70-100 s on a cold disk no
// matter how the query is written. A visitor must never wait for that.
//
// So the chart is read one UTC month at a time:
//   • a CLOSED month can no longer change, so it is read once and kept;
//   • the OPEN month (and a month that ended less than a day ago) is small and
//     recently written, so it is read fresh.
//
// This file is the pure part (no DB, no Next imports) so `pnpm test` covers it.

/** One piece of the chart: UTC days `[from, to)`, both `YYYY-MM-DD`. */
export type VolumeChunk = {
  from: string;
  to: string;
  /** True once the month can be read once and kept for good. */
  closed: boolean;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long after its last day a month still counts as open. A trade made at
 *  23:59 on the last day is often confirmed just after midnight; closing the
 *  month at 00:00 sharp would keep a total without it. */
const SETTLE_MS = DAY_MS;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** UTC months from the data floor through the month `now` is in. The first
 *  chunk starts on the floor day itself. Chunks touch end to start. */
export function volumeChunks(floorIso: string, now: Date): VolumeChunk[] {
  const floorMs = Date.parse(`${floorIso}T00:00:00Z`);
  const nowMs = now.getTime();
  if (!Number.isFinite(floorMs) || nowMs < floorMs) return [];

  const out: VolumeChunk[] = [];
  let fromMs = floorMs;
  while (fromMs <= nowMs) {
    const from = new Date(fromMs);
    const toMs = Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1);
    out.push({
      from: isoDay(fromMs),
      to: isoDay(toMs),
      closed: nowMs >= toMs + SETTLE_MS,
    });
    fromMs = toMs;
  }
  return out;
}

/** Run at most `max` async jobs at once; the rest wait their turn.
 *
 *  The trenchers pool has 3 connections and a 10 s wait limit. On a first
 *  load every month is read from the DB; started all at once they would take
 *  every connection and make the other dashboards fail with "timeout exceeded
 *  when trying to connect". */
export function createLimiter(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];

  // A finished job hands its slot straight to the next waiter, so a caller
  // arriving in between can never squeeze in as job number max + 1.
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };

  return async function limit<T>(job: () => Promise<T>): Promise<T> {
    if (running >= max) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running += 1;
    }
    try {
      return await job();
    } finally {
      release();
    }
  };
}
