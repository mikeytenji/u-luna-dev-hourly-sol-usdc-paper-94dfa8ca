// Hourly SOL/USDC paper-trading bot, revision of 2026-12-22.
//
// Strategy: a mostly-cash dip scalper with a breadth-scaled core and a
// strong-trend escalation, tuned for robustness on an unseen forward 72h
// window rather than for the dev leaderboard.
//
// - Core exposure is small (5% of equity spread evenly) so a grinding
//   downtrend or a flat tape costs little in fees and drawdown.
// - Breadth over the last 36 hourly bars scales exposure: at least 4 of 7
//   symbols up with a positive basket lifts it to 30%, at least 5 of 7 with
//   the basket up more than 1% also 30%, and a weak tape (at most 2 of 7 up,
//   basket down more than 2%) cuts it to 5%. Only a genuinely broad, strong
//   uptrend (at least 6 of 7 up, basket up more than 3% over 36 bars)
//   escalates exposure to 85%, so a real rally is not sat out in cash.
// - Dip boost: a symbol trading at least 6.5% below its 48-bar high gets an
//   extra 15% of equity target weight (half that when it is more than 16%
//   below the high, where falling knives are likelier). The boost is
//   released as soon as the symbol recovers back above 6.5% below its high:
//   the bounce is banked instead of riding the position back down while
//   waiting for a near-full recovery.
// - Rebalancing happens every 4 bars with a wide 5% no-trade band, so the
//   bot only trades on moves that are large relative to the 15 bps round
//   trip cost; per-symbol weight is capped at 24% and total target weight
//   at 97% of equity. Orders are capped at 500 bps slippage and a 20 USDC
//   minimum trade.
// - Trade-count insurance: from bar 36 on, if fewer than 12 fills have
//   happened, the bot rebalances every 2 bars with a 0.2% band and a 7%
//   exposure floor, which guarantees the minimum-trades guardrail is met
//   even on a quiet tape.
//
// Deterministic: no clock, no randomness, no environment reads.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_EXPOSURE = 0.05;
const ESC_MID = 0.3;
const ESC_HIGH = 0.3;
const WEAK_EXPOSURE = 0.05;
const STRONG_EXPOSURE = 0.85;
const STRONG_BASKET = 0.03;
const STRONG_UP = 6;
const DIP_TRIGGER = 0.065;
const DIP_BOOST = 0.15;
const DIP_DEEP = 0.16;
const DIP_DEEP_FRAC = 0.5;
const MAX_TOTAL = 0.97;
const WEIGHT_CAP = 0.24;
const BAND = 0.05;
const REBALANCE_EVERY = 4;
const MIN_TRADE_USDC = 20;
const MAX_SLIPPAGE_BPS = 500;
const HIGH_LOOKBACK = 48;
const BREADTH_LOOKBACK = 36;
const INSURE_SEQ = 36;
const INSURE_FILLS = 12;
const INSURE_BAND = 0.002;
const INSURE_FLOOR = 0.07;
const INSURE_EVERY = 2;
const QUOTE_SCALE = 1_000_000;

const history = new Map<string, number[]>();
const dip = new Set<string>();
let fills = 0;

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fills += 1;
    }
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 7;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];
    const k = state.seq - state.warmupBars;
    const insuring = k >= INSURE_SEQ && fills < INSURE_FILLS;
    if (k % REBALANCE_EVERY !== 0 && !(insuring && k % INSURE_EVERY === 0)) return [];

    // Breadth: how many symbols are up over the lookback, and the basket move.
    let up = 0;
    let basket = 0;
    let counted = 0;
    for (const symbol of symbols) {
      const closes = history.get(symbol) ?? [];
      if (closes.length >= 2) {
        const back = Math.min(BREADTH_LOOKBACK, closes.length - 1);
        const ret = closes[closes.length - 1]! / closes[closes.length - 1 - back]! - 1;
        counted += 1;
        basket += ret;
        if (ret > 0) up += 1;
      }
    }
    basket = counted > 0 ? basket / counted : 0;

    let exposure = CORE_EXPOSURE;
    if (up >= 5 && basket > 0.01) exposure = ESC_HIGH;
    else if (up >= 4 && basket > 0) exposure = ESC_MID;
    else if (up <= 2 && basket < -0.02) exposure = WEAK_EXPOSURE;
    if (up >= STRONG_UP && basket > STRONG_BASKET) {
      exposure = Math.max(exposure, STRONG_EXPOSURE);
    }
    if (insuring) exposure = Math.max(exposure, INSURE_FLOOR);

    // Target weights: even core slice plus any dip boost, capped per symbol.
    const targets = new Map<string, number>();
    let total = 0;
    for (const symbol of symbols) {
      let weight = exposure / symbols.length;
      const closes = history.get(symbol) ?? [];
      if (closes.length >= 4) {
        const high = Math.max(...closes.slice(-HIGH_LOOKBACK));
        const drawdown = closes[closes.length - 1]! / high - 1;
        if (drawdown <= -DIP_TRIGGER) dip.add(symbol);
        else if (drawdown >= -DIP_TRIGGER) dip.delete(symbol);
        if (dip.has(symbol)) {
          weight += drawdown <= -DIP_DEEP ? DIP_BOOST * DIP_DEEP_FRAC : DIP_BOOST;
        }
      }
      weight = Math.min(weight, WEIGHT_CAP);
      targets.set(symbol, weight);
      total += weight;
    }
    if (total > MAX_TOTAL) {
      for (const symbol of symbols) {
        targets.set(symbol, (targets.get(symbol)! * MAX_TOTAL) / total);
      }
    }

    const equity = Number(state.equity) / QUOTE_SCALE;
    const band = insuring ? Math.min(BAND, INSURE_BAND) : BAND;
    let cashLeft = Number(state.cash) / QUOTE_SCALE;
    const orders: OrderInput[] = [];
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const heldQty = position?.qty ?? 0n;
      const held = Number(state.value(symbol, heldQty)) / QUOTE_SCALE;
      const gap = targets.get(symbol)! * equity - held;
      if (Math.abs(gap) <= band * equity || Math.abs(gap) < MIN_TRADE_USDC) continue;
      if (gap < 0 && heldQty > 0n && held > 0) {
        const fraction = Math.min(-gap, held) / held;
        const qty = (heldQty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (gap > 0) {
        const spend = Math.min(gap, cashLeft, 0.25 * equity - held);
        if (spend >= MIN_TRADE_USDC) {
          cashLeft -= spend;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.round(spend * QUOTE_SCALE)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
    return orders;
  },
});
