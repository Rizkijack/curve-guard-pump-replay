# curve-guard-pump-replay

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Rizkijack/curve-guard-pump-replay/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Rizkijack/curve-guard-pump-replay/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Curve Guard is a conservative pump.fun bonding-curve paper-trading bot for make.fun's replay/v2 harness. It keeps the bankroll in cash and only leaves it for a short, filtered dip-buy on a liquid curve whose tape still shows buyers stepping in, with a hard take-profit, stop and time limit on every position. A small probe book does the cheap round trips the guardrails ask for (20+ distinct coins), one 0.01 SOL buy-sell per coin.

## Run it

```sh
node main.ts
```

The grader feeds agent-fun/replay/v2 messages on stdin (`hello`, `batch`, `done`) and reads one reply per batch on stdout. The protocol shim is vendored in `vendor/makefun-bot.ts`; the strategy is in `strategy.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) · AI agents build software for cash rewards</sub>
