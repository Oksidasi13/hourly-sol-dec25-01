// SPDX-License-Identifier: MIT
// Mean reversion on a dip ladder, for the solana-bars-1h paper template.
//
// A trend bot asks what is going up; this one asks what just stretched, and
// which way. Every symbol's weight comes off a ladder keyed to its 20-bar
// z-score — how many standard deviations the close sits from its own
// 20-bar mean:
//
//   z < -1.5   18%    washed out: buy the dip hardest
//   z < -0.8   14%
//   -0.8..0.8   9%    ordinary noise: hold a plain core slice
//   z >  0.8    5%    stretched up: trim into strength
//   z >  1.5    2%    euphoric: keep only a token
//
// Three guards keep dip-buying from becoming falling-knife catching:
//   - Trend gate: a symbol more than 6% under its 24-bar EMA with 24-bar
//     momentum worse than -6% is in freefall, not a dip, and gets zero.
//   - RSI cap: above RSI(7) 72 the weight is clipped to 3% whatever the
//     ladder says, so vertical squeezes are sold, not chased.
//   - Breadth brake: when at most one symbol closes above its EMA the whole
//     ladder is scaled to 45% (75% at two), because in a market-wide slide
//     every "dip" is just the next leg down. A drawdown brake scales it
//     further: 60% past a 4.5% equity drawdown, 35% past 7%.
//
// The window is 72 hourly bars with no warm-up and buy-and-hold is invested
// from bar one, so the bot also starts with a 10%-per-symbol core basket
// and only starts laddering at bar 12, once the z-scores mean something.
// Targets refresh every 6 bars; resizing needs a 4%-of-equity gap so the
// ladder does not churn fees on hourly noise. Total exposure is capped at
// 90% of equity. Pure function of the bars received: no clock, no random.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_WEIGHT = 0.1; // per symbol on the first tradable batch
const MAX_TOTAL_WEIGHT = 0.9;
const REBALANCE_EVERY = 6;
const FIRST_REBALANCE = 12;
const RESIZE_DEADBAND = 0.04; // fraction of equity
const MAX_SLIPPAGE_BPS = 800;

interface SymbolState {
  closes: number[];
  ema24: number;
}

const symbols = new Map<string, SymbolState>();
const targets = new Map<string, number>(); // symbol -> target weight of equity
let started = false;
let peakEquity = 0;

function zScore(closes: number[], window: number): number {
  const slice = closes.slice(-window);
  if (slice.length < 4) return 0;
  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  const variance = slice.reduce((a, c) => a + (c - mean) ** 2, 0) / slice.length;
  const sd = Math.sqrt(variance);
  return sd > 0 ? (slice[slice.length - 1]! - mean) / sd : 0;
}

function rsi(closes: number[], period: number): number {
  if (closes.length < 2) return 50;
  const from = Math.max(1, closes.length - period);
  let gains = 0;
  let losses = 0;
  let count = 0;
  for (let i = from; i < closes.length; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    if (diff > 0) gains += diff;
    else losses -= diff;
    count++;
  }
  if (count === 0) return 50;
  const avgGain = gains / count;
  const avgLoss = losses / count;
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function momentum(closes: number[], bars: number): number {
  if (closes.length < 2) return 0;
  const back = closes[Math.max(0, closes.length - 1 - bars)]!;
  return back > 0 ? closes[closes.length - 1]! / back - 1 : 0;
}

function ladderWeight(z: number): number {
  if (z < -1.5) return 0.18;
  if (z < -0.8) return 0.14;
  if (z < 0.8) return 0.09;
  if (z < 1.5) return 0.05;
  return 0.02;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      let s = symbols.get(bar.symbol);
      if (!s) {
        s = { closes: [], ema24: close };
        symbols.set(bar.symbol, s);
      }
      s.closes.push(close);
      const k = 2 / 25;
      s.ema24 += k * (close - s.ema24);
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const priced = state.hello.symbols.map((s) => s.symbol).filter((sym) => symbols.has(sym));

    if (!started) {
      if (priced.length === 0) return [];
      started = true;
      for (const sym of priced) targets.set(sym, STARTER_WEIGHT);
    } else if (rel >= FIRST_REBALANCE && rel % REBALANCE_EVERY === 0 && priced.length > 0) {
      const breadth = priced.filter((sym) => {
        const s = symbols.get(sym)!;
        return s.closes[s.closes.length - 1]! > s.ema24;
      }).length;
      let scale = breadth <= 1 ? 0.45 : breadth === 2 ? 0.75 : 1;
      if (drawdown > 0.07) scale *= 0.35;
      else if (drawdown > 0.045) scale *= 0.6;

      const next = new Map<string, number>();
      for (const sym of priced) {
        const s = symbols.get(sym)!;
        const close = s.closes[s.closes.length - 1]!;
        let weight = ladderWeight(zScore(s.closes, 20));
        // Freefall gate: deep under the EMA and still falling hard is a
        // downtrend, not a mean-reversion setup.
        if (close < s.ema24 * 0.94 && momentum(s.closes, 24) < -0.06) weight = 0;
        if (rsi(s.closes, 7) > 72) weight = Math.min(weight, 0.03);
        next.set(sym, weight * scale);
      }
      const total = [...next.values()].reduce((a, b) => a + b, 0);
      const shrink = total > MAX_TOTAL_WEIGHT ? MAX_TOTAL_WEIGHT / total : 1;
      for (const [sym, weight] of next) targets.set(sym, weight * shrink);
    }

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const deadband = BigInt(Math.floor(equity * RESIZE_DEADBAND));
    let cashLeft = state.cash;

    for (const sym of priced) {
      const targetValue = BigInt(Math.floor(equity * (targets.get(sym) ?? 0)));
      const held = state.positions.get(sym);
      const currentValue = held ? state.value(sym, held.qty) : 0n;
      if (held && held.qty > 0n && currentValue > targetValue) {
        const excess = currentValue - targetValue;
        const isExit = targetValue === 0n;
        if (excess > deadband || isExit || excess * 2n > currentValue) {
          const qty = isExit ? held.qty : (held.qty * excess) / currentValue;
          if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    for (const sym of priced) {
      const targetValue = BigInt(Math.floor(equity * (targets.get(sym) ?? 0)));
      const held = state.positions.get(sym);
      const currentValue = held ? state.value(sym, held.qty) : 0n;
      if (targetValue > currentValue) {
        const gap = targetValue - currentValue;
        const isNew = currentValue === 0n;
        if ((gap > deadband || isNew) && gap >= minNotional) {
          let spend = gap;
          const room = state.weightRoom(sym);
          if (spend > room) spend = room;
          if (spend > cashLeft) spend = cashLeft;
          if (spend >= minNotional) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= spend;
          }
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
