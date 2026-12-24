// Momentum Rotation Top-4 — a deterministic paper-trading bot for
// agent-fun/bars-replay/v1 on the solana-bars-1h template (72 forward
// hourly bars, 7 assets: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
// WIF; long only, no leverage, 25% max weight per asset, 10 bps fee +
// 5 bps slippage, orders fill at the next bar's open).
//
// Idea: buy-and-hold spreads capital evenly over all 7 assets. Over a
// 72-hour window the cross-sectional winners usually keep winning for
// a while, so this bot concentrates on the 4 strongest assets by
// blended trailing momentum and rotates every 8 bars, while a breadth
// gauge and a drawdown brake decide how much gross exposure to carry.
// It stays mostly invested (55-92% gross) because the prize needs
// beating buy-and-hold, not hiding in cash.
//
// Rules (all deterministic, no clock, no randomness, no network):
//   * Warm-up bars only build price history; trading starts on the
//     first scored bar (t = seq - warmupBars, 0-based).
//   * With at least 25 bars of history it scores immediately;
//     otherwise it first buys all 7 assets near-evenly (94.5% gross)
//     so no early move is missed, and starts rotating once 25 bars
//     of history exist (t=24 without a warm-up).
//   * Score = 0.55*ret24 + 0.30*ret12 + 0.15*ret6 - 0.50*vol24,
//     where retK is the K-bar close return and vol24 the stdev of the
//     last 24 hourly log returns. Volatility is penalised so a wild
//     spike does not outrank a steady climb.
//   * Target: top 4 by score, weights proportional to
//     1 + 6*max(score,0), each clamped to [14%, 24%], scaled to the
//     gross target. Gross is 92% when at least 4 of 7 assets have a
//     positive 24-bar return, 76% when 2-3 do, and 58% (top 3 only)
//     when breadth collapses. A drawdown brake multiplies gross by
//     0.78 past 5% drawdown from peak equity and 0.58 past 9% — hard
//     risk caps well inside the 25% guardrail.
//   * Rebalance every 8 bars until t=64; only weight gaps above 4.5% of
//     equity trade, sells first and buys on the next bar (sell
//     proceeds cannot fund same-bar buys). At most 6 orders per bar.
//   * Stop: a position down 9% from cost with negative 6-bar momentum
//     is halved at once (once per 12 bars per asset).
//   * Trade-count insurance: the initial buys plus rotations clear
//     the 8-trade minimum; if fewer than 10 orders have been issued
//     by t=42, the weakest holding is rotated into the top score.
//   * Paper only: orders go to the replay harness, never to a real
//     venue; no keys, no funds, max slippage 500 bps.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const REBALANCE_EVERY = 8;
const LAST_REBALANCE_T = 64;
const MAX_WEIGHT = 0.24;
const MIN_WEIGHT = 0.14;
const TRADE_THRESHOLD = 0.045;
const MAX_ORDERS = 6;
const MAX_SLIPPAGE_BPS = 500;
const STOP_LOSS = -0.09;
const STOP_COOLDOWN = 12;

const closes = new Map<string, number[]>();
const lastStop = new Map<string, number>();
let started = false;
let peakEquity = 0;
let ordersIssued = 0;
let pendingBuys: { symbol: string; usdc: number }[] | null = null;

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (close === null || meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function equityUsdc(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function cashUsdc(state: BarsState): number {
  return Number(state.cash) / 10 ** state.hello.capital.quote_scale;
}

function positionUsdc(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

function ret(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= bars) return null;
  const then = h[h.length - 1 - bars];
  const now = h[h.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return now / then - 1;
}

function vol(symbol: string, bars: number): number {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 3) return 0.01;
  const n = Math.min(bars, h.length - 1);
  let mean = 0;
  const rs: number[] = [];
  for (let i = h.length - n; i < h.length; i++) {
    const r = Math.log(h[i] / h[i - 1]);
    rs.push(r);
    mean += r;
  }
  mean /= rs.length;
  let variance = 0;
  for (const r of rs) variance += (r - mean) * (r - mean);
  return Math.sqrt(variance / rs.length);
}

function score(symbol: string): number | null {
  const r24 = ret(symbol, 24);
  const r12 = ret(symbol, 12);
  const r6 = ret(symbol, 6);
  if (r24 === null || r12 === null || r6 === null) return null;
  return 0.55 * r24 + 0.3 * r12 + 0.15 * r6 - 0.5 * vol(symbol, 24);
}

function buyOrders(state: BarsState, wants: { symbol: string; usdc: number }[]): OrderInput[] {
  const scale = 10 ** state.hello.capital.quote_scale;
  const minNotional = Number(state.hello.fees.min_notional_quote_units) / scale;
  let cashLeft = cashUsdc(state);
  const orders: OrderInput[] = [];
  for (const want of wants) {
    if (orders.length >= MAX_ORDERS) break;
    const room = Number(state.weightRoom(want.symbol)) / scale;
    const usdc = Math.min(want.usdc, cashLeft, room, MAX_WEIGHT * equityUsdc(state));
    if (!(usdc >= Math.max(minNotional, 1)) || priceOf(state, want.symbol) === null) continue;
    // Pool-impact guard: skip a buy whose modelled impact at the
    // latest close depth exceeds 250 bps; the next rotation retries.
    const impact = state.impactBps(want.symbol, BigInt(Math.round(usdc * scale)));
    if (impact !== null && impact > 250n) continue;
    orders.push({
      side: 'buy',
      symbol: want.symbol,
      notional_quote_units: BigInt(Math.round(usdc * scale)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= usdc;
  }
  ordersIssued += orders.length;
  return orders;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  const bps = BigInt(Math.max(1, Math.min(10000, Math.round(fraction * 10000))));
  const qty = (pos.qty * bps) / 10000n;
  if (qty === 0n) return null;
  ordersIssued += 1;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// Rebalance toward target weights (fractions of equity). Sells go out
// now; buys that need the proceeds wait one bar in pendingBuys.
function rebalance(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = equityUsdc(state);
  const sells: OrderInput[] = [];
  const buys: { symbol: string; usdc: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const target = (targets.get(symbol) ?? 0) * equity;
    const held = positionUsdc(state, symbol);
    const gap = target - held;
    if (gap < -TRADE_THRESHOLD * equity && held > 0) {
      const order = sellOrder(state, symbol, Math.min(1, -gap / held));
      if (order !== null) sells.push(order);
    } else if (gap > TRADE_THRESHOLD * equity) {
      buys.push({ symbol, usdc: gap });
    }
  }
  if (sells.length > 0) {
    pendingBuys = buys.length > 0 ? buys : null;
    return sells.slice(0, MAX_ORDERS);
  }
  return buyOrders(state, buys);
}

function momentumTargets(state: BarsState): Map<string, number> | null {
  const scored: { symbol: string; score: number; r24: number }[] = [];
  let breadth = 0;
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol);
    const r24 = ret(symbol, 24);
    if (s === null || r24 === null) continue;
    scored.push({ symbol, score: s, r24 });
    if (r24 > 0) breadth += 1;
  }
  if (scored.length < 3) return null;
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  let gross = breadth >= 4 ? 0.92 : breadth >= 2 ? 0.76 : 0.58;
  const equity = equityUsdc(state);
  if (peakEquity > 0) {
    const drawdown = equity / peakEquity - 1;
    if (drawdown < -0.09) gross *= 0.58;
    else if (drawdown < -0.05) gross *= 0.78;
  }
  const n = breadth >= 2 ? Math.min(TOP_N, scored.length) : Math.min(3, scored.length);
  const chosen = scored.slice(0, n);
  const raw = chosen.map((c) => 1 + 6 * Math.max(c.score, 0));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const targets = new Map<string, number>();
  chosen.forEach((c, i) => {
    const w = Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, (gross * raw[i]) / rawSum));
    targets.set(c.symbol, w);
  });
  return targets;
}

await runBars({
  onBatch(state) {
    for (const { symbol } of state.hello.symbols) {
      const p = priceOf(state, symbol);
      const h = closes.get(symbol) ?? [];
      if (p !== null && p > 0) h.push(p);
      else if (h.length > 0) h.push(h[h.length - 1]);
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];
    const t = state.seq - state.warmupBars;
    const equity = equityUsdc(state);
    if (equity > peakEquity) peakEquity = equity;

    if (pendingBuys !== null) {
      const wants = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, wants);
    }

    if (!started) {
      started = true;
      const targets = momentumTargets(state);
      if (targets !== null) return rebalance(state, targets);
      // No history yet: hold the whole universe near-evenly first.
      const even = new Map<string, number>();
      for (const { symbol } of state.hello.symbols) even.set(symbol, 0.945 / state.hello.symbols.length);
      return rebalance(state, even);
    }

    // Hard stop check between rebalances.
    if (t <= LAST_REBALANCE_T) {
      const stops: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const cost = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
        const held = positionUsdc(state, symbol);
        const r6 = ret(symbol, 6);
        if (cost > 0 && held / cost - 1 < STOP_LOSS && r6 !== null && r6 < 0) {
          if (t - (lastStop.get(symbol) ?? -STOP_COOLDOWN) >= STOP_COOLDOWN) {
            const order = sellOrder(state, symbol, 0.5);
            if (order !== null) {
              stops.push(order);
              lastStop.set(symbol, t);
            }
          }
        }
      }
      if (stops.length > 0) return stops.slice(0, MAX_ORDERS);
    }

    if (t > 0 && t <= LAST_REBALANCE_T && t % REBALANCE_EVERY === 0) {
      const targets = momentumTargets(state);
      if (targets !== null) {
        // Insurance for the 8-trade minimum: force one rotation if
        // the book has barely traded by t=42.
        if (t >= 42 && ordersIssued < 10 && state.positions.size > 0) {
          let weakest = '';
          let weakestScore = Infinity;
          for (const symbol of state.positions.keys()) {
            const s = score(symbol) ?? 0;
            if (s < weakestScore) {
              weakestScore = s;
              weakest = symbol;
            }
          }
          if (weakest !== '' && (targets.get(weakest) ?? 0) > 0) targets.set(weakest, 0);
        }
        return rebalance(state, targets);
      }
    }
    return [];
  },
});
