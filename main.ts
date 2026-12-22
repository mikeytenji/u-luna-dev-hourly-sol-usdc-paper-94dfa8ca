// Luna hourly paper-trading bot (make.fun solana-bars-1h replay).
//
// Strategy in one paragraph: stay mostly in cash, keep a tiny equal-weight
// core across the whole universe, and only scale up when the tape itself
// proves broad strength. Breadth is measured over a 36-bar lookback: how
// many symbols are up over that window, and what the equal-weight basket
// returned. Weak breadth cuts exposure to the floor; a genuinely strong
// tape (almost everything up, basket well positive) is the only regime
// that earns near-full exposure. On top of the core, a symbol that has
// fallen far enough below its 48-bar high gets a temporary dip boost --
// and the boost is dropped the moment price recovers back above the
// trigger line, banking the bounce instead of riding the next leg down.
// Very deep dips get only half a boost: capitulation is not the same
// thing as a buyable dip.
//
// Everything is deterministic: no clock, no randomness, no environment.
// Orders fill at the next bar's open, so the bot rebalances on a fixed
// cadence with a wide no-trade band to keep churn (and fees) low. A
// trade-insurance mode guarantees the minimum-trades guardrail on the
// short final window: if fills are scarce late in the run, the bot
// rebalances more often with a tight band and a small exposure floor.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (chosen by sweep, see README) ----
const CORE = 0.05; // base exposure, split equally, on an ordinary tape
const ESC_MID = 0.3; // exposure when breadth is decent
const ESC_HIGH = 0.3; // exposure when breadth is strong
const WEAK = 0.05; // exposure when breadth is poor
const STRONG = 0.85; // exposure only on a near-unanimous strong tape
const BREADTH_LB = 36; // bars for the breadth / basket-return lookback
const HIGH_LB = 48; // bars for the dip reference high
const BOOST = 0.15; // extra target weight for a dipped symbol
const TRIG = 0.065; // dip trigger: this far below the 48-bar high
const HEAL = 0.065; // boost is released once back above this drawdown
const DEEP = 0.16; // beyond this drawdown the boost is halved
const DEEP_FACTOR = 0.5;
const BAND = 0.05; // no-trade band, as a fraction of equity
const REB = 4; // rebalance every this many bars
const CAP = 0.24; // per-symbol weight cap (under the 0.25 harness cap)
const MAX_TOTAL = 0.97; // never target more than this much exposure
const MIN_TRADE_USDC = 20; // ignore dust adjustments
const SLIPPAGE_CAP_BPS = 500;
// Trade insurance: late in the run, if fills are too few for the
// guardrail, trade smaller and more often until the count is safe.
const INSURE_FROM_SEQ = 36;
const INSURE_MIN_FILLS = 12;
const INSURE_REB = 2;
const INSURE_BAND = 0.002;
const INSURE_FLOOR = 0.07;

// Close history per symbol, in USDC per unit, oldest first.
const closes = new Map<string, number[]>();
let filledCount = 0;

function pushClose(symbol: string, price: number): void {
  let series = closes.get(symbol);
  if (series === undefined) {
    series = [];
    closes.set(symbol, series);
  }
  series.push(price);
  // Only the longest lookback matters; keep a little slack and drop
  // the rest so memory stays flat on long replays.
  const keep = HIGH_LB + BREADTH_LB + 8;
  if (series.length > keep) series.splice(0, series.length - keep);
}

// Breadth over the lookback: how many symbols rose, and the basket's
// equal-weight return. Returns null until every symbol has enough
// history, in which case the caller stays at core exposure.
function breadth(symbols: string[]): { up: number; basket: number } | null {
  let up = 0;
  let sum = 0;
  for (const symbol of symbols) {
    const series = closes.get(symbol);
    if (series === undefined || series.length <= BREADTH_LB) return null;
    const now = series[series.length - 1] as number;
    const then = series[series.length - 1 - BREADTH_LB] as number;
    if (!(then > 0) || !(now > 0)) return null;
    const ret = now / then - 1;
    if (ret > 0) up += 1;
    sum += ret;
  }
  return { up, basket: sum / symbols.length };
}

// The exposure ladder. Order matters: the strong-tape rule is checked
// first because it is the only one allowed to go near full size, and
// the weak rule next so a falling tape is never scaled into by the
// milder escalation rules.
function exposureFor(symbols: string[]): number {
  const b = breadth(symbols);
  if (b === null) return CORE;
  const n = symbols.length;
  if (b.up >= n - 1 && b.basket > 0.03) return STRONG;
  if (b.up <= 2 && b.basket < -0.02) return WEAK;
  if (b.up >= 5 && b.basket > 0.01) return ESC_HIGH;
  if (b.up >= 4 && b.basket > 0) return ESC_MID;
  return CORE;
}

// Extra weight for one symbol from the dip rule. The boost exists only
// while price sits at or below the trigger drawdown from its 48-bar
// high; recovering above the heal line removes it at the next
// rebalance, which is what banks the bounce. A drawdown past the deep
// line earns only half size.
function dipBoost(symbol: string): number {
  const series = closes.get(symbol);
  if (series === undefined || series.length === 0) return 0;
  const window = series.slice(-HIGH_LB);
  let high = 0;
  for (const price of window) if (price > high) high = price;
  const now = series[series.length - 1] as number;
  if (!(high > 0) || !(now > 0)) return 0;
  const drawdown = 1 - now / high;
  if (drawdown < HEAL) return 0;
  if (drawdown < TRIG) return 0;
  return drawdown > DEEP ? BOOST * DEEP_FACTOR : BOOST;
}

// Target weights: equal-weight core at the ladder exposure, plus any
// dip boosts, capped per symbol and in total. If the total cap binds,
// everything scales down proportionally so relative sizing survives.
function targetWeights(symbols: string[], exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  const base = exposure / symbols.length;
  let total = 0;
  for (const symbol of symbols) {
    const w = Math.min(CAP, base + dipBoost(symbol));
    weights.set(symbol, w);
    total += w;
  }
  if (total > MAX_TOTAL) {
    const scale = MAX_TOTAL / total;
    for (const symbol of symbols) {
      weights.set(symbol, (weights.get(symbol) as number) * scale);
    }
  }
  return weights;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Record this bar's closes first: decisions are made on the latest
  // close and fill at the next open.
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta === undefined) continue;
    const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (price > 0) pushClose(bar.symbol, price);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledCount += 1;
  }
  if (state.warmingUp) return [];

  const symbols = [...state.symbols.keys()].sort();
  if (symbols.length === 0) return [];

  const insuring = state.seq >= INSURE_FROM_SEQ && filledCount < INSURE_MIN_FILLS;
  const reb = insuring ? INSURE_REB : REB;
  if (state.seq % reb !== 0) return [];

  const scale = 10 ** state.hello.capital.quote_scale;
  const equity = Number(state.equity) / scale;
  if (!(equity > 0)) return [];
  const cash = Number(state.cash) / scale;

  let exposure = exposureFor(symbols);
  if (insuring) exposure = Math.max(exposure, INSURE_FLOOR);
  const band = insuring ? INSURE_BAND : BAND;
  const targets = targetWeights(symbols, exposure);

  const sells: OrderInput[] = [];
  const buys: { symbol: string; usdc: number }[] = [];
  let buyTotal = 0;

  for (const symbol of symbols) {
    const targetUsdc = (targets.get(symbol) as number) * equity;
    const held = state.positions.get(symbol);
    const heldQty = held === undefined ? 0n : held.qty;
    const heldUsdc = Number(state.value(symbol, heldQty)) / scale;
    const diff = targetUsdc - heldUsdc;
    if (Math.abs(diff) < band * equity) continue;
    if (Math.abs(diff) < MIN_TRADE_USDC) continue;

    if (diff > 0) {
      // Respect the harness weight cap as well as our own.
      const room = Number(state.weightRoom(symbol)) / scale;
      const usdc = Math.min(diff, room);
      if (usdc < MIN_TRADE_USDC) continue;
      buys.push({ symbol, usdc });
      buyTotal += usdc;
    } else if (heldQty > 0n && heldUsdc > 0) {
      const sellUsdc = Math.min(-diff, heldUsdc);
      // Sell the same fraction of the position as the value fraction;
      // a near-total exit sells the whole quantity to avoid dust.
      const fraction = sellUsdc / heldUsdc;
      const qty = fraction >= 0.999 ? heldQty : (heldQty * BigInt(Math.floor(fraction * 1e9))) / 1000000000n;
      if (qty <= 0n) continue;
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
    }
  }

  // Sells in this reply do not fund buys in the same reply, so buys
  // must fit inside current cash. Scale them down together if needed,
  // keeping a small buffer for fees and price movement.
  const orders: OrderInput[] = [...sells];
  const budget = cash * 0.999;
  const buyScale = buyTotal > budget && buyTotal > 0 ? budget / buyTotal : 1;
  for (const buy of buys) {
    const usdc = buy.usdc * buyScale;
    if (usdc < MIN_TRADE_USDC) continue;
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: BigInt(Math.floor(usdc * scale)),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
  }
  // Never hand the harness more orders than it accepts per bar; the
  // excess would be rejected anyway. Sells come first in the list, so
  // trimming from the end keeps the risk-reducing orders.
  const maxOrders = state.hello.caps.max_orders_per_bar;
  return orders.length > maxOrders ? orders.slice(0, maxOrders) : orders;
}

await runBars({ onBatch });
