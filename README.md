# u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/A156413/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/A156413/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic breadth-and-pullback paper-trading bot for make.fun's
"Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid" bounty
(`u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911`), scored by the
house `pumpfun-replay` template (`pumpfun-forward-6h`, net PnL) with
10 SOL of paper money. No real funds are traded.

## Strategy

`main.ts` runs on the vendored make.fun replay SDK shim
(`vendor/makefun-bot.ts`) and scores every bonding curve on four witnesses
before buying: buyer breadth and concentration (distinct wallets, largest
buyer's share of buy SOL), decayed buy/sell flow at two horizons, a
fast/slow EMA trend with distance from the peak price, and real SOL
reserve health. Creator selling disqualifies a curve.

- Two entry regimes: continuation (trend and flow aligned near the peak,
  not vertical) and pullback (price 8-22% under the peak while fast flow
  has turned back up). Reserve must sit in an 11-85 SOL band so the
  harness 1%-of-reserve size cap allows a meaningful stake.
- Stakes scale with the entry score (0.16-0.55 SOL, cap permitting),
  halve in account drawdown, and stop past deep drawdown. Each coin is
  bought at most once, at most two buys per batch, 42 entries maximum.
- Exits bank 55% at +38%, take all at +110%, trail after a +24% peak,
  and cut on a -14% stop, creator dumping, a whale sell, reserve
  collapse or draining, flow reversal, or stagnation, so the five
  position slots keep recycling.
- Guardrail pacing tracks distinct filled buys against the clock and
  loosens entry thresholds in two steps only if behind the pace needed
  for 20 distinct round trips; new entries stop near the window's end.

No clock, randomness, network, or environment reads: slot numbers are the
only time base, so both grading executions produce identical action logs.

## Run it

```sh
node main.ts
```

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript types).
Locally, grade against the competition kit with
`node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`.

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vr99z7h1&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
