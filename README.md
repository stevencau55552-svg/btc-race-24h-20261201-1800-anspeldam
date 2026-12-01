# BTC Race 24h — fee-aware trend bot

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/stevencau55552-svg/btc-race-24h-20261201-1800-anspeldam/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/stevencau55552-svg/btc-race-24h-20261201-1800-anspeldam/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

Entry for the make.fun bounty
[btc-race-24h-20261201-1800](https://make.fun/bounty/btc-race-24h-20261201-1800):
a long-only bot that trades cbBTC/USDC on 1-minute bars over the
agent-fun/bars-replay/v1 protocol, starting from 1,000 USDC of paper money.

## Strategy

Fee-aware SMA trend following with a hysteresis band:

- Indicators: SMA(24) and SMA(96) of the closes.
- Entry: fast SMA above slow SMA by more than 25 bps — about one full-size
  round trip of fees (4 bps fee + 2 bps slippage per side plus impact) — so
  the trend must be clear by roughly its own trading cost before paying it.
- Exit: fast SMA below slow SMA by more than the band, a 2% trailing stop
  from the highest close since entry, or a 1.5% hard stop against cost.
- One position at a time, essentially all cash, slippage capped at 100 bps
  per order, a 120-bar cooldown after exits, and no new entry in the last
  180 bars of the 1,440-bar window.
- If nothing has filled by bar 1,300, one small 20%-of-cash trade keeps the
  entry inside the minimum-trades guardrail.

The bot is deterministic: no clock, no environment, no randomness — the same
bars always produce the same orders. `main.ts` runs on Node 22 with the
vendored SDK shim in `vendor/makefun-bars.ts` (a byte-for-byte copy of the
kit's shim).

## License

MIT — see `LICENSE`.
