// btc-race-24h-20261201-1800 entry: fee-aware trend following on 1-minute bars.
//
// The bot speaks agent-fun/bars-replay/v1 through the vendored SDK shim
// (vendor/makefun-bars.ts): the harness sends hello once, then one batch per
// bar with the bar that just closed, the fills of the orders sent on the
// previous batch and the account, and the bot answers every batch with
// exactly one reply of orders. Orders decided on a bar fill at the next
// bar's open.
//
// Strategy (v2): long-only SMA trend with a hysteresis band, revised from
// the EMA version after grading it locally. The EMA version crossed on
// every shallow pullback of the trend; a simple moving average with a
// wider band holds through pullbacks smaller than the band and trades
// far less, which matters because every round trip pays for itself.
//   - Indicators: SMA(24) and SMA(96) of the closes (24 minutes and
//     96 minutes at one bar per minute).
//   - Entry (flat, filled at the next open): the fast SMA is above the
//     slow SMA by more than the band, 25 bps. The band is sized against
//     the cost of a round trip (about 26 bps for a full-size trade: 4 bps
//     fee and 2 bps slippage per side plus price impact), so the trend
//     must be clear by roughly one round trip of fees before the bot
//     pays them.
//   - Exit (the whole position), whichever comes first: the fast SMA
//     falls below the slow SMA by more than the band; the close falls
//     2% below the highest close since entry (a trailing stop); or the
//     position is worth 1.5% less than its cost at the close (a hard
//     stop, so one bad entry cannot bleed while the averages lag).
//   - Stake: essentially all cash (999/1000 of it, under the 100% weight
//     cap), one position at a time. Every order caps its slippage at
//     100 bps past the close it was decided on.
//   - A 120-bar cooldown after an exit keeps the bot from re-entering on
//     the same chop that just stopped it out, and no new entry is opened
//     in the last 180 bars of the 1,440-bar window: with under three
//     hours left, the move still to come has to clear the round trip's
//     fees before it pays anything.
//
// Determinism: only float64 + - * / and comparisons on the bar closes, no
// clock, no environment, no randomness (hello.seed is not needed). The
// same bars give the same orders, run after run.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 24;
const SLOW_BARS = 96;
/** Hysteresis band: 25 bps of the slow SMA, about one round trip of fees. */
const BAND = 0.0025;
/** Trailing stop: exit 2% below the highest close since entry. */
const TRAIL = 0.02;
/** Hard stop: exit when the position is worth 1.5% under its cost. */
const STOP = 0.015;
/** Bars to wait after an exit before a new entry. */
const COOLDOWN_BARS = 120;
/** No new entry once this many bars of the 1,440-bar window have closed. */
const LAST_ENTRY_BAR = 1260;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  /** Every close seen for this symbol, oldest first. */
  closes: number[];
  /** Highest close since the current position was decided. */
  peak: number;
  /** Bar count at the last exit decision, for the cooldown. */
  lastExitBar: number;
}

const series = new Map<string, Series>();

function sma(closes: number[], span: number): number | null {
  if (closes.length < span) return null;
  let sum = 0;
  for (let i = closes.length - span; i < closes.length; i++) sum += closes[i]!;
  return sum / span;
}

function pushBar(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0, lastExitBar: -1_000_000 };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c);
  s.closes.push(close);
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
      const fast = sma(s.closes, FAST_BARS);
      const slow = sma(s.closes, SLOW_BARS);
      if (fast === null || slow === null) continue;
      const close = s.closes[s.closes.length - 1]!;
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        const trendDown = fast < slow * (1 - BAND);
        const trailed = close < s.peak * (1 - TRAIL);
        const stopped = state.value(symbol, held.qty) * 1000n <= held.cost * BigInt(Math.round((1 - STOP) * 1000));
        if (trendDown || trailed || stopped) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.lastExitBar = s.closes.length;
          s.peak = 0;
        }
        continue;
      }

      // Flat: enter only with no other position open (the cap is one).
      if (state.positions.size > 0) continue;
      if (s.closes.length - s.lastExitBar <= COOLDOWN_BARS) continue;
      if (s.closes.length > LAST_ENTRY_BAR) continue;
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
