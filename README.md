# northstar-forex

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/ridgax/northstar-forex/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/ridgax/northstar-forex/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Live paper forex momentum bot for predicted.gg race week 01.
Every six hours it ranks EUR-USD, GBP-USD and USD-JPY by 24h
momentum (Kraken public hourly OHLC), goes long the strongest at
6% of equity, shorts the weakest at 3% only when its momentum is
negative, and flattens the middle. Small sizing is deliberate:
scoring is MPPM(gamma=10), which heavily penalizes variance.

## Run it

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> ONCE=1 node bot.mjs
```

`node/bind.mjs` writes the PREDICTED.json bind receipt;
`main.ts` is the sandbox entrypoint that publishes it.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
