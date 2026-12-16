// =============================================================================
// trenchers-analytics — per-day trading VOLUME + REVENUE, split bot vs manual
// =============================================================================
//
// Powers the analytics page's two Trading dashboards. Reads the trenchers prod
// DB (see `trenchers-db.ts`). Everything is denominated in SOL — the DB stores
// bot trade size (`bot_trades.sol_amount`, lamports) and fees
// (`fee_ledger.fee_lamports`) natively in SOL, so no price feed is needed and
// the numbers reconcile exactly against on-chain. Manual trades are all
// SOL-quoted today; the SOL leg is `input_amount` on a buy / `output_amount` on
// a sell.
//
// DATA FLOOR: 2026-07-25 — the day the paper/live split + the corrected fee
// recording went live. Earlier data is pre-fix and excluded on purpose.

//
// SPEED (TRE-13355): `bot_trades` is ~6M rows / 4.3 GB, ~99% of it paper, and
// it has no index on `created_at` alone. Two rules keep this page fast:
//   1. Every `bot_trades` read names the bots first (`LIVE_BOT_IDS_SQL`), so
//      Postgres walks `idx_bot_trades_bot (bot_id, created_at)` instead of
//      reading the whole table (measured on prod: 103 s -> under 1 s a day).
//   2. The chart is read one UTC month at a time and a finished month is kept
//      (see `trading-volume-chunks.ts`), because even with rule 1 five months
//      of real fills are 70 s of cold disk reads.

import { unstable_cache } from "next/cache";

import {
  createLimiter,
  volumeChunks,
  type VolumeChunk,
} from "@/src/lib/trading-volume-chunks";
import { getTrenchersPool } from "@/src/lib/trenchers-db";

/** First day of trustworthy data (UTC). */
export const TRADING_FLOOR_ISO = "2026-07-25";

/** One day of a stacked chart: total = bot + manual (all SOL). */
export type TradingDay = {
  date: string; // YYYY-MM-DD (UTC)
  total: number;
  bot: number;
  manual: number;
};

function num(v: unknown): number {
  const n = typeof v === "string" ? Number.parseFloat(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Continuous UTC day list from the floor through today, so the chart has a
 *  full axis even on days with no trading. */
function dayAxis(): string[] {
  const start = new Date(`${TRADING_FLOOR_ISO}T00:00:00Z`);
  const today = new Date();
  const out: string[] = [];
  const cur = new Date(
    Date.UTC(
      start.getUTCFullYear(),
      start.getUTCMonth(),
      start.getUTCDate(),
    ),
  );
  const end = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  while (cur.getTime() <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

/** Merge sparse per-day (bot, manual) maps onto the full day axis. */
function assemble(
  botByDay: Map<string, number>,
  manualByDay: Map<string, number>,
): TradingDay[] {
  return dayAxis().map((date) => {
    const bot = botByDay.get(date) ?? 0;
    const manual = manualByDay.get(date) ?? 0;
    return { date, bot, manual, total: bot + manual };
  });
}

/** The bots that can hold a REAL fill, as a Postgres array expression.
 *
 *  A real fill needs a bot that is live now, or has its own wallet, or has
 *  ever paid a real fee. Paper-only bots (about 3 in 4 bots, and nearly all of
 *  the rows) are none of these. Naming the bots lets Postgres use
 *  `idx_bot_trades_bot (bot_id, created_at)`.
 *
 *  This only narrows WHERE Postgres looks. What counts as a real fill is still
 *  decided per trade by `signature NOT LIKE 'paper%'`, so a bot that later
 *  flips to paper keeps its history, exactly as before. Checked on prod
 *  2026-12-16: all 62,176 real confirmed fills since the floor belong to bots
 *  in this list (0 missed).
 *
 *  Must stay an `ARRAY(SELECT ...)`. Written as a join or `IN (SELECT ...)`
 *  the planner misjudges the list size and goes back to a whole-index scan
 *  (56 s for one day, measured). */
export const LIVE_BOT_IDS_SQL = `ARRAY(
          SELECT id FROM bots WHERE paper_mode = false
          UNION
          SELECT bot_id FROM bot_wallets
          UNION
          SELECT bot_id FROM fee_ledger
           WHERE kind = 'bot'
             AND signature NOT LIKE 'paper%'
             AND bot_id IS NOT NULL
        )`;

type BotDay = { date: string; bot: number };

/** Live bot volume per day for the UTC days `[from, to)`.
 *
 *  Paper trades are excluded PER-TRADE by their synthetic signature
 *  ('paper-buy:' / 'paper-sell:') — real on-chain fills carry a base58
 *  signature. This is immune to a bot later flipping its `paper_mode` flag (a
 *  bots-join on the *current* flag would retroactively re-label all of that
 *  bot's historical trades). `NOT LIKE 'paper%'` also drops any
 *  NULL-signature row, which we don't want to count as live either.
 *
 *  THROWS when the DB is not configured or the query fails, on purpose: this
 *  runs inside `unstable_cache`, and a returned `[]` would be kept as a closed
 *  month's real answer. A throw is never cached. */
async function loadBotVolume(from: string, to: string): Promise<BotDay[]> {
  const pool = getTrenchersPool();
  if (!pool) throw new Error("TRENCHERS_DATABASE_URL is not set");

  const rows = await pool.query<{ date: string; bot: string }>(
    `SELECT to_char(date(bt.created_at), 'YYYY-MM-DD') AS date,
            sum(bt.sol_amount) / 1e9 AS bot
       FROM bot_trades bt
      WHERE bt.bot_id = ANY (${LIVE_BOT_IDS_SQL})
        AND bt.status = 'confirmed'
        AND bt.signature NOT LIKE 'paper%'
        AND bt.created_at >= $1::date
        AND bt.created_at <  $2::date
      GROUP BY 1`,
    [from, to],
  );
  return rows.rows.map((r) => ({ date: r.date, bot: num(r.bot) }));
}

// A closed month is read once and kept (`revalidate: false`), so a trade row
// edited after its month closed does not show until the key changes. The key
// is this function's text, the parts below and the (from, to) arguments.
// `LIVE_BOT_IDS_SQL` is a key part on purpose: the function text only holds
// its NAME, so without it a fix to the bot list would stay hidden behind the
// old answers. A deploy that changes this code reads the months again once
// (about 15 s per month on a cold disk, one after the other).
const fetchClosedBotMonth = unstable_cache(
  loadBotVolume,
  ["trading-bot-volume-closed-month", LIVE_BOT_IDS_SQL],
  { revalidate: false },
);
// The open month still grows. 60 s, like the other trading series.
const fetchOpenBotMonth = unstable_cache(
  loadBotVolume,
  ["trading-bot-volume-open-month", LIVE_BOT_IDS_SQL],
  { revalidate: 60 },
);

// One month query at a time. The pool has 3 connections and a 10 s wait
// limit; on a first load every month is a real query, and started together
// they starve the other dashboards ("timeout exceeded when trying to connect").
const botVolumeLimit = createLimiter(1);

function fetchBotChunk(chunk: VolumeChunk): Promise<BotDay[]> {
  const fetchMonth = chunk.closed ? fetchClosedBotMonth : fetchOpenBotMonth;
  return botVolumeLimit(() => fetchMonth(chunk.from, chunk.to));
}

/** Manual swaps per day — all SOL-quoted today; the SOL notional is the input
 *  on a buy, the output on a sell. Same paper guard for safety (manual paper
 *  fills, if ever recorded here, would carry a synthetic signature too).
 *  `trades` is small (thousands of rows), so this stays one query. */
async function loadManualVolume(): Promise<Array<{ date: string; manual: number }>> {
  const pool = getTrenchersPool();
  if (!pool) return [];

  const manualRows = await pool.query<{ date: string; manual: string }>(
    `SELECT to_char(date(created_at), 'YYYY-MM-DD') AS date,
            sum(CASE WHEN side = 'buy' THEN input_amount ELSE output_amount END) AS manual
       FROM trades
      WHERE quote_mint LIKE 'So111%'
        AND status = 'confirmed'
        AND signature NOT LIKE 'paper%'
        AND created_at >= $1::date
      GROUP BY 1`,
    [TRADING_FLOOR_ISO],
  );
  return manualRows.rows.map((r) => ({ date: r.date, manual: num(r.manual) }));
}

const fetchManualVolume = unstable_cache(
  loadManualVolume,
  ["trading-manual-volume"],
  { revalidate: 60 },
);

/** Trading VOLUME per day (SOL): bot = live bot_trades size; manual = the SOL
 *  leg of each manual swap. Missing DB => empty series, like before. */
export async function fetchTradingVolume(): Promise<TradingDay[]> {
  if (!getTrenchersPool()) return [];

  const chunks = volumeChunks(TRADING_FLOOR_ISO, new Date());
  const [botChunks, manualRows] = await Promise.all([
    Promise.all(chunks.map(fetchBotChunk)),
    fetchManualVolume(),
  ]);

  const botByDay = new Map<string, number>();
  for (const r of botChunks.flat()) botByDay.set(r.date, r.bot);
  const manualByDay = new Map<string, number>();
  for (const r of manualRows) manualByDay.set(r.date, r.manual);
  return assemble(botByDay, manualByDay);
}

/** Trading REVENUE per day (SOL) from the canonical `fee_ledger`, split by
 *  `kind` (bot vs manual). Only SOL-denominated fees, and only REAL fills —
 *  paper bots write fee_ledger rows too (with a synthetic 'paper%' signature),
 *  which are fake revenue and must be excluded per-trade. */
async function loadRevenue(): Promise<TradingDay[]> {
  const pool = getTrenchersPool();
  if (!pool) return [];

  const rows = await pool.query<{ date: string; kind: string; sol: string }>(
    `SELECT to_char(date(created_at), 'YYYY-MM-DD') AS date,
            kind,
            sum(fee_lamports) / 1e9 AS sol
       FROM fee_ledger
      WHERE fee_token = 'SOL'
        AND signature NOT LIKE 'paper%'
        AND created_at >= $1::date
      GROUP BY 1, 2`,
    [TRADING_FLOOR_ISO],
  );

  const botByDay = new Map<string, number>();
  const manualByDay = new Map<string, number>();
  for (const r of rows.rows) {
    if (r.kind === "bot") botByDay.set(r.date, num(r.sol));
    else if (r.kind === "manual") manualByDay.set(r.date, num(r.sol));
    // order/sniper/copytrade kinds fold into neither series here — the two
    // dashboards are deliberately bot vs manual.
  }
  return assemble(botByDay, manualByDay);
}

// 60s cache: the dashboard doesn't need sub-minute freshness. Mirrors the
// referrals stats' caching. (`fetchTradingVolume` above caches per month.)
export const fetchTradingRevenue = unstable_cache(
  loadRevenue,
  ["trading-revenue"],
  { revalidate: 60 },
);
