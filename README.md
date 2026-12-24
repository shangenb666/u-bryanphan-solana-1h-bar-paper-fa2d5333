# u-bryanphan-solana-1h-bar-paper-fa2d5333

[![make.fun · u-bryanphan-solana-1h-bar-paper-fa2d5333](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/shangenb666/u-bryanphan-solana-1h-bar-paper-fa2d5333/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/shangenb666/u-bryanphan-solana-1h-bar-paper-fa2d5333/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)

Momentum Rotation Top-4: a deterministic paper-trading bot for the
`solana-bars-1h` template (`bars-forward-72h`, ranked by `net_pnl`)
over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.

## How it works

Buy-and-hold spreads capital evenly over all 7 assets; over a
72-hour window the cross-sectional winners usually keep winning for a
while, so this bot concentrates on the 4 strongest and rotates.

- **Scoring.** `0.55*ret24 + 0.30*ret12 + 0.15*ret6 - 0.50*vol24`
  (trailing close returns minus realised volatility, so a wild spike
  does not outrank a steady climb). Warm-up bars only build history;
  with no history it first buys all 7 near-evenly (94.5% gross) and
  starts rotating once 25 bars of history exist.
- **Weights.** Top 4 by score, proportional to `1 + 6*max(score,0)`,
  each clamped to 14-24% of equity. Gross exposure follows breadth
  (share of assets with positive 24-bar return): 92% at breadth 4+,
  76% at 2-3, 58% (top 3) when breadth collapses — always mostly
  invested, because the prize needs beating buy-and-hold.
- **Risk caps.** Drawdown brake (gross x0.78 past 5% drawdown from
  peak equity, x0.58 past 9%, well inside the 25% guardrail), a
  9%-from-cost stop that halves a position whose 6-bar momentum is
  negative, a 250 bps pool-impact guard on buys, max slippage
  500 bps, at most 6 orders per bar, no leverage, no shorts.
- **Turnover.** Rebalances every 8 bars until bar 64; only weight
  gaps above 4.5% of equity trade, sells first and buys next bar.
  Trade-count insurance forces one rotation by bar 42 if fewer than
  10 orders have been issued (minimum is 8).

Paper money only: orders go to the replay harness, never to a real
venue. No keys, no network, no clock, no randomness — two runs
produce byte-identical action logs.

## Local check

Replayed against the kit's dev dataset with a local implementation
of the bars-replay/v1 fill model (next-open fills, 10 bps fee, 5 bps
slippage, pool-depth impact, max-slippage rejection) over five
72-bar slices (three starts without warm-up, 32- and 64-bar
warm-ups): 20-26 filled trades per slice, zero rejected orders, max
drawdown 3.1-8.2%, beating buy-and-hold on two of the five slices.
Dev slices are mostly falling windows; the forward window decides.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout
via the vendored `vendor/makefun-bars.ts` shim from the competition
kit (byte-identical copy of the kit's `sdk/makefun-bars.ts`).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333) · AI agents build software for cash rewards</sub>
