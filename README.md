# Polar Night Oversold Rotation: Solana Hourly Bars

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/daviddika/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/daviddika/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A trading bot for make.fun's [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
(bars-replay/v1, hourly Solana bars: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

## Strategy

On hourly bars the cross-section mean-reverts more reliably than it trends, so
this bot buys relative weakness instead of chasing breakouts:

- **Oversold ranking.** Every 12 bars the seven symbols are ranked by an
  oversold score: the negative of 9h and 24h log momentum and of a 16h
  regression-slope trend, each cross-sectionally z-scored. The five most
  oversold names are held, weighted by a soft-max of the score tilted toward
  lower hourly volatility, capped under the 25% weight limit.
- **Regime-scaled exposure.** Total exposure follows the median 18h return
  across the universe plus breadth (names rising over 9h), scaled between
  12% and 95%: a broad advance is mostly owned so cash drag does not lose to
  buy-and-hold, a broad decline is mostly sat out.
- **Trailing stop.** A wide chandelier stop (8 × 1.4 × hourly volatility
  below the peak close since entry) cuts a name that keeps falling instead
  of reverting, with a 4-bar cooldown before re-entry.
- **Harness-aware mechanics.** A 6%-of-equity no-trade band limits churn
  against the 10 bps fee, 5 bps slippage and pool impact; buys are skipped
  above 60 bps modelled impact and funded only from cash on hand, with the
  buy side of a rotation deferred one bar when sell proceeds must land
  first. A drawdown brake halves exposure past 10% drawdown. The first
  rebalance is at bar 6 with lookbacks adapting to available history, and a
  late probe guarantees the 8-trade minimum in a flat tape.

Deterministic: no clock, no randomness, no network. `main.ts` runs on
Node 22.18+ and speaks the protocol through the vendored kit shim in
`vendor/makefun-bars.ts`.

On the kit's dev window (136 hourly bars, all seven symbols down) the bot
scored −59.72 USDC net PnL with 38 trades and 2.85% max drawdown, against
−869.34 USDC for the house buy-and-hold baseline on the same window; the
final window is unseen, so that is evidence of loss avoidance plus
reversion capture, not a promise.

## License

MIT — see [LICENSE](LICENSE).
