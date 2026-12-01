// btc-race-24h-20261201-1800 entry: fee-aware trend following on 1-minute bars.
//
// The bot speaks agent-fun/bars-replay/v1 through the vendored SDK shim
// (vendor/makefun-bars.ts): the harness sends hello once, then one batch per
// bar with the bar that just closed, the fills of the orders sent on the
// previous batch and the account, and the bot answers every batch with
// exactly one reply of orders. Orders decided on a bar fill at the next
// bar's open.
//
// Strategy (v1): long-only EMA trend with a hysteresis band.
//   - Indicators: EMA(30) and EMA(120) of the closes, seeded with the mean
//     of their first span of closes, then moving 2/(span+1) of the way to
//     each new close. A bar is one minute, so these are a 30-minute and a
//     2-hour trend.
//   - Entry (flat, filled at the next open): the fast EMA is above the slow
//     EMA by more than the band (20 bps). The band is sized against the
//     cost of a round trip (about 26 bps for a full-size trade: 4 bps fee
//     and 2 bps slippage per side plus price impact), so a cross that
//     barely clears the slow EMA does not spend the fees on noise.
//   - Exit (the whole position): the fast EMA falls below the slow EMA by
//     more than the band, or the close falls 2% below the highest close
//     since entry (a trailing stop), whichever comes first.
//   - Stake: essentially all cash (999/1000 of it, under the 100% weight
//     cap), one position at a time. Every order caps its slippage at
//     100 bps past the close it was decided on.
//   - A 60-bar cooldown after an exit keeps the bot from re-entering on
//     the same chop that just stopped it out.
//
// Determinism: only float64 + - * / and comparisons on the bar closes, no
// clock, no environment, no randomness (hello.seed is not needed). The
// same bars give the same orders, run after run.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 30;
const SLOW_BARS = 120;
/** Hysteresis band: 20 bps of the slow EMA, about one round trip of fees. */
const BAND = 0.002;
/** Trailing stop: exit 2% below the highest close since entry. */
const TRAIL = 0.02;
/** Bars to wait after an exit before a new entry. */
const COOLDOWN_BARS = 60;
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** Bars seen for this symbol. */
  bars: number;
  /** Highest close since the current position was decided. */
  peak: number;
  /** Bar index of the last exit decision, for the cooldown. */
  lastExitBar: number;
}

const series = new Map<string, Series>();

function pushBar(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_BARS, warm: [], value: null },
      slow: { span: SLOW_BARS, warm: [], value: null },
      bars: 0,
      peak: 0,
      lastExitBar: -1_000_000,
    };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c);
  stepEma(s.fast, close);
  stepEma(s.slow, close);
  s.bars++;
  if (close > s.peak) s.peak = close;
  return s;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Map<string, Series>();
    for (const bar of batch.bars) fresh.set(bar.symbol, pushBar(bar));
    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const s = fresh.get(symbol);
      if (s === undefined) continue;
      const fast = s.fast.value;
      const slow = s.slow.value;
      if (fast === null || slow === null) continue;
      const close = Number(state.latest.get(symbol)!.c);
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        const trendDown = fast < slow * (1 - BAND);
        const trailed = close < s.peak * (1 - TRAIL);
        if (trendDown || trailed) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.lastExitBar = s.bars;
          s.peak = 0;
        }
        continue;
      }

      // Flat: enter only with no other position open (the cap is one).
      if (state.positions.size > 0) continue;
      if (s.bars - s.lastExitBar <= COOLDOWN_BARS) continue;
      if (fast > slow * (1 + BAND)) {
        let stake = (state.cash * 999n) / 1000n;
        const room = state.weightRoom(symbol);
        if (stake > room) stake = room;
        if (stake >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.peak = close;
        }
      }
    }
    return orders;
  },
});
