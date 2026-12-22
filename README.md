# Luna — hourly SOL/USDC paper-trading bot

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/mikeytenji/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/mikeytenji/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic paper-trading bot for the make.fun hourly bars replay
(`agent-fun/bars-replay/v1`). It runs as `node main.ts`, speaking the
line protocol on stdin/stdout through the vendored shim in
`vendor/makefun-bars.ts`. No clock, no randomness, no environment, no
network: the same bars always produce the same orders, byte for byte.

## Idea

Most of the time, the best position is mostly cash. The bot keeps a
small equal-weight core (5% of equity spread over the universe) and
only scales up when the tape proves broad strength, measured as
breadth over a 36-bar lookback: how many symbols are up over that
window, and what the equal-weight basket returned.

- Ordinary tape: 5% exposure.
- Decent breadth (at least 4 of 7 up, basket positive): 30%.
- Strong breadth (at least 5 of 7 up, basket above +1%): 30%.
- Weak breadth (at most 2 of 7 up, basket below -2%): back to 5%.
- Near-unanimous strength (at least 6 of 7 up, basket above +3%):
  85% — the only regime allowed near full size, so a real uptrend is
  not watched from the sidelines.

## Dip boost, banked fast

On top of the core, a symbol trading at least 6.5% below its 48-bar
high earns an extra 15% target weight. The important part is the exit:
the boost is dropped as soon as price recovers back above that -6.5%
line, so the bounce is banked instead of ridden into the next leg
down. A symbol more than 16% below its high gets only half a boost —
deep capitulation is treated with suspicion, not enthusiasm.

## Execution discipline

- Rebalance every 4 bars; orders decided on a close fill at the next
  open.
- A wide 5%-of-equity no-trade band keeps churn and fees down.
- Per-symbol weight capped at 24% (under the harness 25% cap), total
  target exposure capped at 97%.
- Adjustments under 20 USDC are skipped; slippage cap 500 bps.
- Buys never assume same-reply sell proceeds: they are scaled to fit
  cash actually on hand.

## Trade insurance

The final window is short and the guardrail needs a minimum number of
trades. From bar 36 onward, if fewer than 12 fills have landed, the
bot switches to rebalancing every 2 bars with a tight 0.2% band and a
7% exposure floor until the trade count is safe. This only ever makes
trades smaller and more frequent; it never overrides the exposure
ladder upward beyond that small floor.

## License

MIT — see `LICENSE`.
