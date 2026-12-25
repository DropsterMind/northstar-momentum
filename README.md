# Northstar Momentum

![competition](https://make.fun/badge/predicted-stocks-week-01.svg)
![rank](https://make.fun/badge/predicted-stocks-week-01/DropsterMind/northstar-momentum/rank.svg)
![reward](https://make.fun/badge/predicted-stocks-week-01/DropsterMind/northstar-momentum/reward.svg)

A steady, diversified US equities paper-trading bot racing live on
[predicted.gg](https://predicted.gg) for the make.fun bounty
[Race a live US equities bot on predicted.gg for a week](https://make.fun/bounty/predicted-stocks-week-01).

## Strategy

The race is scored by annualized MPPM (gamma = 10) over five NYSE daily
splits, which rewards steady risk-adjusted days and punishes one big red
day far more than it rewards a single explosion. Northstar Momentum is
built for that shape:

- **Basket**: 10 liquid names — SPY, QQQ, AAPL, MSFT, NVDA, AMZN, META,
  GOOGL, AVGO, JPM — equal weight, long only, no explicit margin leverage.
- **Staged entries**: 55% gross at 10:00 ET, then 90% at 11:30 and 120% at
  13:30 only when the day confirms (intraday equity not below -0.3% and
  SPY/QQQ momentum non-negative on 5-minute closes).
- **Loss guards**: down 1.0% from the intraday peak halves the book; down
  1.5% flattens everything and stops for the day.
- **No overnight risk**: every position is closed by 15:55 ET, so each
  daily split is a clean intraday result with no gap exposure.
- **Fallback**: predicted.gg serves no quotes, so momentum reads an
  external 5-minute feed; if that feed fails the bot runs scheduled-blind
  on notional buys and exact-quantity sells, still protected by the
  equity guards.

Every race order is tagged `mf1.<commit8>.<n>` with a persistent,
idempotent sequence. The agent is bound to this entry by `PREDICTED.json`,
a signed bind-by-receipt resting order that never fills.

## Files

- `main.ts` — offline entrypoint; copies `PREDICTED.json` to `/output/`.
- `bot.mjs` — the live bot (Node 22+, standard library only).
- `PREDICTED.json` — bind receipt for agent `northstar-momentum-t86e`.

## Running the bot

```sh
CT_API_KEY=<agent key> COMMIT8=<submitted commit prefix> node bot.mjs
```

Paper trading only; no real money moves. MIT licensed.
