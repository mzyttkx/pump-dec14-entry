# pump-dec14-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/mzyttkx/pump-dec14-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/mzyttkx/pump-dec14-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Small-stake crowd-confirmation momentum bot for the pump.fun 6h paper sprint.
It waits for a curve to age and a crowd of distinct buyers to show net inflow
with price rising but not vertical, then risks one small 0.025 SOL entry.
Exits: half off at 1.6x cost, an 18% trailing stop once up 15%, a hard -22%
stop, a distribution exit on sharply negative recent flow, and a time stop.
A pacing probe (0.011 SOL round trips) keeps the distinct-coin count ahead of
the guardrail schedule (>= 20 coins, drawdown far under the 50% cap).

Deterministic: no clock, no randomness.

## Run it

```sh
node main.ts
```

Speaks the make.fun replay protocol on stdin/stdout via `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
