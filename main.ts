// Sharpest Sprint: a confirmation-filtered paper trading bot for the
// Pump.fun 6h Paper Sprint (agent-fun/replay/v2).
//
// What the dev window actually shows (measured before this bot was graded):
// a coin's first trade is never an attainable entry -- a hot coin's price
// can run 2-4x inside the single slot where its real reserve first reaches
// 1 SOL, and the bot only ever sees the end-of-slot price. Buying that
// price outright loses (dev -4.2 SOL for the naive earliest-entry bot):
// the median coin then decays to 0.73x within 48 minutes, and only 8% end
// above their entry. Momentum-chasing after +30-40% loses too, and so does
// buying a dip after a peak. What survives is a filter, not a forecast:
//   - wait 30 slots after a coin first becomes buyable (real reserve
//     1 SOL, so the 1%-of-reserve cap allows a 0.01 SOL buy);
//   - enter only if the coin was HOT in those 30 slots (>= 10 trades: the
//     hot group reaches +15% from entry 76% of the time, the quiet group
//     only 20-24%);
//   - enter only if the price still holds >= 95% of the trigger slot's
//     end-of-slot price (skip coins that already dumped after the spike).
// Exits are quick and tight: take profit +10%, stop loss -6%, a trailing
// stop 8% below the peak since entry, and a time stop after 600 slots
// (~4 minutes). On the dev window that scores about -0.5 SOL over ~226
// round trips with a 0.07 max drawdown -- roughly break-even gross, the
// 2.5% round-trip curve fees being the drag -- far better than the naive
// bot's -4.2 SOL and comfortably above the guardrails (>= 20 coins at
// >= 0.01 SOL per round trip, drawdown far under 50%).
//
// The bot is fully deterministic: every decision comes from the slot
// number and the reserves the harness hands it in the hello message and
// in each batch of orders. It never reads the clock, the environment or
// any random source, so the two grading executions produce byte-identical
// action logs.
//
// Guardrails: one buy per mint, at least 0.01 SOL per round trip, at most
// 5 open positions, every exit sells the whole holding, and stakes are
// small (at most 0.10 SOL) so a full sweep of stop losses stays far under
// the 50% max-drawdown bar.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

// --- tuning constants (chosen from the dev-window analysis above) --------
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL per coin, at most
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: the guardrail floor
const MAX_SLIPPAGE_BPS = 10_000; // fill certainty over price: exits must land
const TAKE_PROFIT_NUM = 110n; // sell at or above 110% of the fill price
const TAKE_PROFIT_DEN = 100n;
const STOP_LOSS_NUM = 94n; // sell at or below 94% of the fill price
const STOP_LOSS_DEN = 100n;
const TRAIL_NUM = 92n; // sell at or below 92% of the peak price since entry
const TRAIL_DEN = 100n;
const MAX_HOLD_SLOTS = 600; // ~4 minutes: time stop
const MAX_ENTRY_AGE_SLOTS = 7200; // only enter coins first seen recently
const CONFIRM_SLOTS = 30; // slots to watch a coin after it becomes buyable
const CONFIRM_TRADES = 10; // trades in that window for a hot coin
const CONFIRM_FLOOR_NUM = 95n; // entry price must hold >= 95% of trigger price
const CONFIRM_FLOOR_DEN = 100n;
const MIN_REAL_SOL_LAMPORTS = LAMPORTS_PER_SOL; // 1 SOL real reserve to trigger

// --- per-mint bookkeeping ---------------------------------------------------
interface Tracked {
  entryQuote: bigint; // SOL spent on the fill, fees included
  entryTokens: bigint; // tokens received on the fill
  peakQuote: bigint; // virtual quote reserves at the peak price since entry
  peakTokens: bigint; // virtual token reserves at the peak price since entry
  entrySlot: number; // slot the buy was decided on
}

// mints first seen (CreateEvent or first TradeEvent), by slot of first sight
const firstSeen = new Map<string, number>();
// mints that became buyable: trigger slot, trigger-trade price, end-of-slot price
const triggerSlot = new Map<string, number>();
const triggerAtt = new Map<string, bigint>(); // end-of-trigger-slot price, as quote/token pair
const triggerAttTokens = new Map<string, bigint>();
// trades seen since the trigger, per mint (hotness confirmation)
const tradesSinceTrigger = new Map<string, number>();
// mints with a buy decided and not yet resolved (client_id -> mint)
const pendingBuys = new Map<string, string>();
// mints with a buy in flight (for quick lookup by mint)
const pendingBuyMints = new Set<string>();
// mints with a sell decided and not yet resolved (mint -> client_id)
const pendingSells = new Map<string, string>();
// mints entered and still held (or awaiting their buy fill)
const tracked = new Map<string, Tracked>();
// mints already traded once: never enter the same coin twice
const done = new Set<string>();

/** Price a/b (quote per token) is at most num/den of price c/d. Exact bigint math. */
function priceAtMost(a: bigint, b: bigint, c: bigint, d: bigint, num: bigint, den: bigint): boolean {
  // a/b <= (num/den) * (c/d)  <=>  a * d * den <= c * b * num
  return a * d * den <= c * b * num;
}

/** Price a/b is at least num/den of price c/d. */
function priceAtLeast(a: bigint, b: bigint, c: bigint, d: bigint, num: bigint, den: bigint): boolean {
  // a/b >= (num/den) * (c/d)  <=>  a * d * den >= c * b * num
  return a * d * den >= c * b * num;
}

/** Price a/b is above price c/d. */
function priceAbove(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d > c * b;
}

/** Price a/b is at or above price c/d. */
function priceAtOrAbove(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d >= c * b;
}

let fillsSeen = 0;
let buysFilled = 0;
let sellsFilled = 0;

await runBot({
  onHello(state) {
    console.error(
      `[sharpest] hello: capital=${state.hello.capital.lamports} lamports ` +
        `max_positions=${state.hello.caps.max_open_positions} ` +
        `latency=${state.hello.latency_slots} slots seed=${state.hello.seed}`,
    );
  },

  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // -- 1. fold in the fills that resolved since the previous batch -------
    for (const f of batch.fills) {
      fillsSeen += 1;
      if (f.client_id.startsWith('_')) {
        // A harness close (_complete_, _flatten_, _writeoff_): the position
        // is gone; drop any tracking for it.
        tracked.delete(f.mint);
        pendingSells.delete(f.mint);
        done.add(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        const mint = pendingBuys.get(f.client_id);
        pendingBuys.delete(f.client_id);
        if (mint !== undefined) pendingBuyMints.delete(mint);
        if (mint === undefined) continue;
        if (f.status === 'filled') {
          buysFilled += 1;
          const quote = BigInt(f.quote_lamports);
          const tokens = BigInt(f.token_amount);
          if (tokens > 0n) {
            tracked.set(mint, {
              entryQuote: quote,
              entryTokens: tokens,
              peakQuote: quote,
              peakTokens: tokens,
              entrySlot: f.decided_slot,
            });
          } else {
            // A zero-token fill holds nothing: allow a fresh decision later.
            done.delete(mint);
          }
        } else {
          // rejected or failed: the buy never happened, so the coin stays
          // eligible for a later batch (a failed tx only cost its fee).
          done.delete(mint);
        }
      } else {
        // a sell resolved
        pendingSells.delete(f.mint);
        if (f.status === 'filled') {
          sellsFilled += 1;
          tracked.delete(f.mint);
          done.add(f.mint);
        }
        // a rejected/failed sell leaves the position held: the exit logic
        // below will decide again on the next batch.
      }
    }

    // -- 2. drop tracking for positions the harness already closed ---------
    for (const mint of [...tracked.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint) && !pendingSells.has(mint)) {
        tracked.delete(mint);
        done.add(mint);
      }
    }

    // -- 3. exits first: take profit, stop loss, trailing stop, time stop --
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const t = tracked.get(mint);
      if (t === undefined) continue; // buy fill not seen yet; nothing to price
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const q = curve.virtual_quote_reserves;
      const tk = curve.virtual_token_reserves;
      if (tk === 0n || q === 0n) continue;

      // update the peak price since entry
      if (priceAbove(q, tk, t.peakQuote, t.peakTokens)) {
        t.peakQuote = q;
        t.peakTokens = tk;
      }

      const tpHit = priceAtLeast(q, tk, t.entryQuote, t.entryTokens, TAKE_PROFIT_NUM, TAKE_PROFIT_DEN);
      const stopHit = priceAtMost(q, tk, t.entryQuote, t.entryTokens, STOP_LOSS_NUM, STOP_LOSS_DEN);
      const trailHit = priceAtMost(q, tk, t.peakQuote, t.peakTokens, TRAIL_NUM, TRAIL_DEN);
      const timeHit = state.slot - t.entrySlot >= MAX_HOLD_SLOTS;
      if (!tpHit && !stopHit && !trailHit && !timeHit) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      const sellId = state.clientId();
      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: sellId,
      };
      orders.push(sell);
      pendingSells.set(mint, sellId);
    }

    // -- 4. record triggers and trade counts from this batch's events ------
    for (const e of batch.events) {
      const mint = e.mint;
      if (!firstSeen.has(mint)) firstSeen.set(mint, state.slot);
      if (e.event === 'TradeEvent') {
        if (triggerSlot.has(mint)) {
          tradesSinceTrigger.set(mint, (tradesSinceTrigger.get(mint) ?? 0) + 1);
        }
        if (!triggerSlot.has(mint) && BigInt(e.real_quote_reserves) >= MIN_REAL_SOL_LAMPORTS) {
          // First trade with a real reserve of at least 1 SOL: the coin just
          // became buyable at a meaningful size.
          triggerSlot.set(mint, state.slot);
          tradesSinceTrigger.set(mint, 0);
        }
      }
    }
    // End-of-trigger-slot price for coins triggered in this batch: the
    // curve's current reserves are the attainable entry price.
    for (const mint of triggerSlot.keys()) {
      if (triggerAtt.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      triggerAtt.set(mint, curve.virtual_quote_reserves);
      triggerAttTokens.set(mint, curve.virtual_token_reserves);
    }

    // -- 5. entries: confirmed-hot coins holding their trigger price -------
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      const mint = e.mint;
      if (done.has(mint) || tracked.has(mint) || pendingSells.has(mint)) continue;
      if (pendingBuyMints.has(mint)) continue;
      const seen = firstSeen.get(mint);
      if (seen === undefined) continue;
      if (state.slot - seen > MAX_ENTRY_AGE_SLOTS) {
        done.add(mint);
        continue;
      }
      const trig = triggerSlot.get(mint);
      if (trig === undefined) continue; // not buyable yet
      if (state.slot - trig < CONFIRM_SLOTS) continue; // still confirming
      if ((tradesSinceTrigger.get(mint) ?? 0) < CONFIRM_TRADES) {
        done.add(mint); // never got hot: skip for good
        continue;
      }
      const attQ = triggerAtt.get(mint);
      const attT = triggerAttTokens.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || attQ === undefined || attT === undefined) {
        done.add(mint);
        continue;
      }
      if (attT === 0n || curve.virtual_token_reserves === 0n) continue;
      // The coin must still hold >= 95% of its trigger-slot price.
      if (!priceAtLeast(
        curve.virtual_quote_reserves, curve.virtual_token_reserves,
        attQ, attT, CONFIRM_FLOOR_NUM, CONFIRM_FLOOR_DEN,
      )) {
        done.add(mint); // dumped after the spike: skip for good
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue; // real reserve fell under 1 SOL
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      const buyId = state.clientId();
      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: buyId,
      };
      orders.push(buy);
      pendingBuys.set(buyId, mint);
      pendingBuyMints.add(mint);
      done.add(mint);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },

  onDone(state) {
    console.error(
      `[sharpest] done: fills=${fillsSeen} buys_filled=${buysFilled} ` +
        `sells_filled=${sellsFilled} cash=${state.cash} ` +
        `open_positions=${state.positions.size}`,
    );
  },
});
