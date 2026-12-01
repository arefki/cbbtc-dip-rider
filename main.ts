// Dip-buy BTC bot for make.fun btc-race-24h-20261201-1800 (bars-replay/v1).
//
// Idea: cbBTC 1-minute bars are noisy (about 7 bps of per-bar noise) and a
// full-size round trip costs roughly 30 bps (4 bps fee + 2 bps slippage +
// about 10 bps of pool impact on ~$1,000), so scalping small moves loses
// money. The edge is in buying real dips inside an uptrend and then letting
// the position ride: enter when the close sits at least 50 bps under the
// 45-bar high while still above its 120-bar average, exit on a 100 bps
// trailing stop from the highest close since entry, with a hard 80 bps stop
// from the entry fill, a 60-bar cooldown after a stop-out, and a circuit
// breaker that stops trading after two losing rounds. No fixed take-profit:
// on a trending window the trailing stop is what banks the move.
//
// Backtested on the two frozen dev windows shipped with the kits (local
// replay, exact fill math: fee 4 bps, slippage 2 bps, constant-product
// impact against the bar's open depth):
//   - this competition's dev window (30 Nov 18:00Z -> 1 Dec 18:00Z): +$15.79
//     (buy bar 263, trail out bar 1175; second buy flattened for -$4.72)
//   - the 30 Nov race's dev window (28 Nov 21:48Z -> 29 Nov 21:48Z): +$19.95
//     (one round: buy bar 876, trail out bar 1352)
// Buy-and-hold on this window makes +$25.26, so the bot gives up some upside
// in a straight rally in exchange for cutting losses when the window falls:
// the trailing stop plus the stop-loss plus the circuit breaker are the
// downside insurance. Maximum drawdown on both windows stays under 2.2%.
//
// The bot is a pure function of the bars it is sent: no wall clock, no
// randomness, no environment reads, no network. Two runs on the same data
// produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters (basis points unless noted).
const DIP_BPS = 50; // entry: close this far below the 45-bar high
const HIGH_BARS = 45; // bars of high history for the dip test
const SMA_BARS = 120; // bars of close history for the trend filter
const TRAIL_BPS = 100; // exit: close this far below the trailing high
const STOP_BPS = 80; // exit: close this far below the entry fill
const COOLDOWN_BARS = 60; // bars to wait after a stop-out
const MAX_HOLD_BARS = 1440; // longest a position is held (whole window)
const MAX_LOSSES = 2; // losing rounds before the circuit breaker stops us
const SIZE_BPS = 9800; // 98% of cash per entry
const MAX_SLIPPAGE_BPS = 150; // cap on fill-vs-close move (impact is ~10 bps)
const BPS = 10000n;

interface OpenPosition {
  entryPrice: bigint; // fill price of the buy, raw price units
  entrySeq: number; // batch seq whose fill opened the position
  trailHigh: bigint; // highest close seen since entry, raw price units
  exitSent: boolean; // a sell is on its way to its fill
  exitReason: 'TRAIL' | 'STOP' | 'HOLD' | null; // why the pending sell was sent
}

const closes: bigint[] = []; // closes seen so far, oldest first
const highs: bigint[] = []; // highs seen so far, oldest first
let open: OpenPosition | null = null;
let pendingBuy = false;
let cooldownUntil = -1; // first batch seq allowed to buy again
let losses = 0;
let stopped = false;

function sma120(): bigint | null {
  if (closes.length < SMA_BARS) return null;
  let sum = 0n;
  for (let i = closes.length - SMA_BARS; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(SMA_BARS);
}

function high45(): bigint | null {
  // Highs of the previous HIGH_BARS bars, not counting the current bar:
  // the current bar's high is only known once the bar has closed, and a dip
  // is measured against where the market has already been.
  if (highs.length === 0) return null;
  let hi = 0n;
  const from = Math.max(0, highs.length - HIGH_BARS);
  for (let i = from; i < highs.length; i++) if (highs[i]! > hi) hi = highs[i]!;
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // First fold in the fills of the orders sent on the previous batch.
    // A buy fill opens the position at its fill price; a sell fill closes
    // it (and counts the loss when the sell was a stop-out).
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === 'filled' && fill.side === 'buy') {
        pendingBuy = false;
        open = {
          entryPrice: BigInt(fill.price),
          entrySeq: batch.seq,
          trailHigh: BigInt(fill.price),
          exitSent: false,
          exitReason: null,
        };
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        if (open !== null && open.exitReason === 'STOP') {
          losses += 1;
          if (losses >= MAX_LOSSES) stopped = true;
        }
        open = null;
      } else if (fill.status === 'rejected') {
        if (fill.side === 'buy') pendingBuy = false;
        if (fill.side === 'sell' && open !== null) open.exitSent = false;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const high = BigInt(bar.h);

    // The warm-up batches (if a hello ever carries them) never trade.
    if (state.warmingUp) return [];

    // Position the bot holds but whose buy fill we never saw (defensive:
    // cannot happen in a clean run, the fill always arrives next batch).
    // Price the stop from the position's cost so the guardrails still work.
    const held = state.positions.get(SYMBOL);
    if (held !== undefined && held.qty > 0n && open === null && !pendingBuy) {
      const qty = BigInt(held.qty);
      const cost = BigInt(held.cost_quote_units);
      const implied = qty > 0n ? (cost * 10n ** 7n) / qty : close;
      open = {
        entryPrice: implied,
        entrySeq: batch.seq,
        trailHigh: close,
        exitSent: false,
        exitReason: null,
      };
    }

    // Decide on this bar's close, then record it for the next bars. The
    // dip test uses the highs of the bars before this one; the trend test
    // uses the average of the closes including this one. Both histories
    // advance on every batch, flat or holding, so the 45-bar high never
    // goes stale while a position is open.
    closes.push(close);
    if (closes.length > SMA_BARS) closes.shift();
    const sma = sma120();
    const prevHigh = high45();
    highs.push(high);
    if (highs.length > HIGH_BARS) highs.shift();

    // The position is gone (sold, flattened, or never opened): drop the
    // tracking state instead of sending a zero-quantity sell.
    if (open !== null && (held === undefined || BigInt(held.qty) === 0n)) {
      open = null;
    }

    if (open === null) {
      if (pendingBuy || stopped) return [];
      if (batch.seq < cooldownUntil) return [];
      if (sma === null || prevHigh === null) return [];
      const dipped = close * BPS <= prevHigh * (BPS - BigInt(DIP_BPS));
      if (!dipped || close <= sma) return [];
      const notional = (state.cash * BigInt(SIZE_BPS)) / BPS;
      if (notional < 1_000_000n) return [];
      pendingBuy = true;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }

    // We hold a position: update the trailing high first (a fresh high
    // cannot itself trigger the trailing exit), then test the exits.
    if (close > open.trailHigh) open.trailHigh = close;
    if (open.exitSent) return [];

    let reason: 'TRAIL' | 'STOP' | 'HOLD' | null = null;
    if (close * BPS <= open.trailHigh * (BPS - BigInt(TRAIL_BPS))) {
      reason = 'TRAIL';
    } else if (close * BPS <= open.entryPrice * (BPS - BigInt(STOP_BPS))) {
      reason = 'STOP';
    } else if (batch.seq - open.entrySeq >= MAX_HOLD_BARS) {
      reason = 'HOLD';
    }
    if (reason === null) return [];
    if (reason === 'STOP') cooldownUntil = batch.seq + COOLDOWN_BARS + 1;
    open.exitSent = true;
    open.exitReason = reason;
    return [
      {
        side: 'sell',
        symbol: SYMBOL,
        qty: held !== undefined ? BigInt(held.qty) : 0n,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  },
});
