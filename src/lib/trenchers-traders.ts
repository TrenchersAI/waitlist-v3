// =============================================================================
// trenchers-traders — per-USER volume breakdown for a SINGLE UTC day
// =============================================================================
//
// Powers the "who traded" drill-down on the Trading volume dashboard: click the
// Manual (or Bot) headline card, pick a day, and get the ranked list of users
// who traded THAT day. The chart is per-day, so the drill-down is per-day too.
//
// Same source + same correctness guards as `trenchers-analytics.ts` (the daily
// bars these rows sum to are computed there), so a day's rows reconcile with
// that day's bar:
//
//   • LIVE, CONFIRMED FILLS ONLY — `status = 'confirmed'` AND
//     `signature NOT LIKE 'paper%'` (paper fills carry a synthetic 'paper%'
//     signature; excluding by signature, not by a bot's current paper_mode
//     flag, means flipping a bot to paper never rewrites its history).
//   • LAMPORTS → SOL AT THE QUERY EDGE for bot volume (`sol_amount` / 1e9).
//     Manual volume is the SOL leg of the swap (`input_amount` on a buy,
//     `output_amount` on a sell), already in SOL.
//   • A SINGLE UTC DAY: `created_at >= $1::date AND created_at < $1::date + 1`.
//
// Identity is resolved by LEFT JOIN onto `users` so a user_id with no row (or a
// null user_id on a legacy fill) still shows up — we render the wallet / short
// id instead of a username.
//
// DATA FLOOR: reused from `trenchers-analytics.ts` (2026-07-25).

import {
  LIVE_BOT_IDS_SQL,
  TRADING_FLOOR_ISO,
} from "@/src/lib/trenchers-analytics";
import { getTrenchersPool } from "@/src/lib/trenchers-db";

/** One row of the per-user breakdown. `bots` / `pnlSol` are only populated for
 *  the bot list; the manual list leaves them null. `pnlSol` is net of fees. */
export type TraderRow = {
  userId: string | null;
  username: string | null;
  displayName: string | null;
  wallet: string | null;
  trades: number;
  volumeSol: number;
  bots: number | null;
  pnlSol: number | null;
  lastTradeAt: string | null;
};

/** The per-user breakdown for one UTC day. */
export type TradersPayload = {
  floor: string;
  date: string; // the UTC day these rows are for (YYYY-MM-DD)
  manual: TraderRow[];
  bot: TraderRow[];
};

function num(v: unknown): number {
  const n = typeof v === "string" ? Number.parseFloat(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** `YYYY-MM-DD`, and not before the data floor. */
export function isValidTradingDay(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  return date >= TRADING_FLOOR_ISO;
}

// One user can trade with a huge number of fills; we only ever render a
// leaderboard, so cap each list well above what the table shows.
const LIMIT = 500;

/** Per-user manual + bot breakdown for one UTC day. */
export async function fetchTradersForDay(
  date: string,
): Promise<Pick<TradersPayload, "manual" | "bot">> {
  const pool = getTrenchersPool();
  if (!pool) return { manual: [], bot: [] };

  // Bot volume per user for the day — mirrors `loadVolume`'s bot leg, grouped
  // by user and joined to identity. PnL is NET: `pnl_lamports` is computed on
  // the GROSS swap output (only sells carry it), so we subtract `fees_lamports`
  // (platform fee, priority fee, tip, base fee, rent — on buys too), the same
  // `SUM(COALESCE(pnl,0) - fees)` the terminal uses in repo_bots.rs. COALESCE is
  // load-bearing: buy rows have NULL PnL and would otherwise drop their fee.
  // `count(DISTINCT bot_id)` = how many of their bots fired.
  //
  // `bot_id = ANY (LIVE_BOT_IDS_SQL)` is what makes this fast (TRE-13355).
  // `bot_trades` has no index that starts with `created_at`, so without the
  // bot list Postgres walked a whole index for one day: 56 s on prod. With it,
  // it reads `idx_bot_trades_bot (bot_id, created_at)` for that day only:
  // under 1 s, same rows (702 = 702 for 2026-12-15). Do not remove it, and see
  // the note on `LIVE_BOT_IDS_SQL` before rewriting it as a join.
  const botQ = pool.query<{
    user_id: string | null;
    username: string | null;
    display_name: string | null;
    wallet_address: string | null;
    trades: string;
    bots: string;
    volume_sol: string;
    pnl_sol: string;
    last_trade_at: string | null;
  }>(
    `SELECT bt.user_id,
            u.username,
            u.display_name,
            u.wallet_address,
            count(*)                              AS trades,
            count(DISTINCT bt.bot_id)             AS bots,
            sum(bt.sol_amount) / 1e9              AS volume_sol,
            sum(COALESCE(bt.pnl_lamports, 0) - bt.fees_lamports) / 1e9 AS pnl_sol,
            max(bt.created_at)                    AS last_trade_at
       FROM bot_trades bt
       LEFT JOIN users u ON u.id = bt.user_id
      WHERE bt.bot_id = ANY (${LIVE_BOT_IDS_SQL})
        AND bt.status = 'confirmed'
        AND bt.signature NOT LIKE 'paper%'
        AND bt.created_at >= $1::date
        AND bt.created_at <  ($1::date + INTERVAL '1 day')
      GROUP BY bt.user_id, u.username, u.display_name, u.wallet_address
      ORDER BY volume_sol DESC NULLS LAST
      LIMIT ${LIMIT}`,
    [date],
  );

  // Manual volume per user for the day — mirrors `loadVolume`'s manual leg
  // (SOL-quoted swaps only), grouped by user and joined to identity.
  const manualQ = pool.query<{
    user_id: string | null;
    username: string | null;
    display_name: string | null;
    wallet_address: string | null;
    trades: string;
    volume_sol: string;
    last_trade_at: string | null;
  }>(
    `SELECT t.user_id,
            u.username,
            u.display_name,
            u.wallet_address,
            count(*)                                                          AS trades,
            sum(CASE WHEN t.side = 'buy' THEN t.input_amount
                     ELSE t.output_amount END)                               AS volume_sol,
            max(t.created_at)                                                AS last_trade_at
       FROM trades t
       LEFT JOIN users u ON u.id = t.user_id
      WHERE t.quote_mint LIKE 'So111%'
        AND t.status = 'confirmed'
        AND t.signature NOT LIKE 'paper%'
        AND t.created_at >= $1::date
        AND t.created_at <  ($1::date + INTERVAL '1 day')
      GROUP BY t.user_id, u.username, u.display_name, u.wallet_address
      ORDER BY volume_sol DESC NULLS LAST
      LIMIT ${LIMIT}`,
    [date],
  );

  const [bot, manual] = await Promise.all([botQ, manualQ]);

  return {
    bot: bot.rows.map((r) => ({
      userId: r.user_id,
      username: r.username,
      displayName: r.display_name,
      wallet: r.wallet_address,
      trades: num(r.trades),
      volumeSol: num(r.volume_sol),
      bots: num(r.bots),
      pnlSol: num(r.pnl_sol),
      lastTradeAt: r.last_trade_at,
    })),
    manual: manual.rows.map((r) => ({
      userId: r.user_id,
      username: r.username,
      displayName: r.display_name,
      wallet: r.wallet_address,
      trades: num(r.trades),
      volumeSol: num(r.volume_sol),
      bots: null,
      pnlSol: null,
      lastTradeAt: r.last_trade_at,
    })),
  };
}

// NOTE: deliberately NOT wrapped in `unstable_cache`. That helper keys on its
// static `keyParts`, not reliably on the wrapped function's date argument, so
// every day collided into one cache entry and the drill-down served the same
// day for every bar. The query is a single-day aggregate run only on an
// explicit user click. The bot leg is indexed through the bot list (see
// above) and `trades` is small, so we just query live each time; the route is
// force-dynamic to match.
