# Quiet Harbor Dip Ledger

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/nandorp28/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/nandorp28/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

Entry for the [Hourly Solana Trading Bot Challenge (Dec 22)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04) on make.fun.

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly
Solana bars protocol (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
It stays almost fully invested in the whole basket so a rising tape never
leaves it in cash, leans the spare weight toward the most oversold, calmer
names over the last 24 hours instead of chasing winners, rebalances at most
every 18 bars and only on moves large enough to pay their fees, caps every
position safely under 25%, and trims exposure only if its own equity
drawdown gets deep. No network, no randomness, Node standard library only:
`main.ts` speaks the line protocol directly.

## Run

```sh
node main.ts
```

It reads `hello` / `batch` / `done` JSON lines on stdin and answers each
batch with one `reply` line of orders on stdout.
