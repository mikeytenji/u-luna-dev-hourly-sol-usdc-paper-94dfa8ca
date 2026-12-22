# Hourly SOL/USDC paper-trading bot (revision 2026-12-22)

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/mikeytenji/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/mikeytenji/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic hourly paper-trading bot for the make.fun
[Hourly SOL/USDC Paper Trading Challenge](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca),
built for robustness on an unseen forward 72-hour window.

## Strategy

- **Mostly-cash core.** A small 5% core exposure spread evenly across the
  seven symbols keeps drawdown and fees low on flat or falling tapes.
- **Breadth scaling.** Exposure rises to 30% when at least 4 of 7 symbols
  are up over the last 36 bars with a positive basket, and only a broad,
  strong uptrend (at least 6 of 7 up, basket up more than 3%) escalates
  exposure to 85% so a real rally is not sat out.
- **Dip boost with a fast exit.** A symbol at least 6.5% below its 48-bar
  high gets an extra 15% target weight (half when more than 16% below the
  high). The boost is released as soon as the symbol recovers back above
  that 6.5% line, banking the bounce instead of riding it back down.
- **Wide no-trade band.** Rebalancing every 4 bars with a 5% band keeps
  trading to moves that are large next to the round-trip cost. Per-symbol
  weight is capped at 24%, total target weight at 97%, orders at 500 bps
  slippage with a 20 USDC minimum.
- **Trade-count insurance.** From bar 36, if fewer than 12 fills have
  happened, the bot rebalances every 2 bars with a 0.2% band and a 7%
  exposure floor so the minimum-trades guardrail holds on quiet tapes.

## Layout

- `main.ts` - the strategy (entrypoint).
- `vendor/makefun-bars.ts` - the make.fun bars-replay SDK shim.
- `LICENSE` - MIT.
