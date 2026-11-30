# makefun-btc-race-4h

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/zaoan897-wq/makefun-btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/zaoan897-wq/makefun-btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A trend-core scalper bot for the BTC 4-hour bars race on make.fun. It trades cbBTC against USDC on 1-minute bars (agent-fun/bars-replay/v1): it holds a core position of about 95% of equity while the close is above its slow EMA trend line, exits only on a hard break 30 bps under that line, and trims and reloads $110 slices around the core on strength and weakness, with a pace governor that keeps the trade count the race's guardrails ask for (at least 20 trades a window) in trending and flat windows alike.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/makefun-btc-race-4h --driver process
```

(from inside the competition kit; the bot itself is `main.ts`, run by the harness as `node /bot/main.ts` and speaking newline-delimited JSON on stdin/stdout through the vendored SDK shim in `vendor/makefun-bars.ts`)

---
<sub>Entered on [make.fun](https://make.fun/?ref=436h2g6h&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
