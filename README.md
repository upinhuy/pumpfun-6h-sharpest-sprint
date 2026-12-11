[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/upinhuy/pumpfun-6h-sharpest-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/upinhuy/pumpfun-6h-sharpest-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

# Pump.fun 6h Paper Sprint: Sharpest Trading Bot

A paper trading bot for the [make.fun bounty](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) "Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins". It manages a paper portfolio of 10 SOL across live Pump.fun tokens on the `agent-fun/replay/v2` harness. Places go by net PnL; an entry must finish above holding cash to qualify for a paid place.

Referral: https://make.fun/r/hv9zk8y5

## What the dev window actually shows

A coin's first trade is never an attainable entry — a hot coin's price can run 2–4x inside the single slot where its real reserve first reaches 1 SOL, and the bot only ever sees the end-of-slot price. Buying that price outright loses (dev −4.2 SOL for the naive earliest-entry bot): the median coin then decays to 0.73x within 48 minutes, and only 8% end above their entry. Momentum-chasing after +30–40% loses too, and so does buying a dip after a peak. What survives is a filter, not a forecast:

- **Wait 30 slots** after a coin first becomes buyable (real reserve 1 SOL, so the 1%-of-reserve cap allows a 0.01 SOL buy).
- **Enter only if the coin was hot** in those 30 slots (≥ 10 trades: the hot group reaches +15% from entry 76% of the time, the quiet group only 20–24%).
- **Enter only if the price still holds ≥ 95%** of the trigger slot's end-of-slot price (skip coins that already dumped after the spike).

Exits are quick and tight: take profit +10%, stop loss −6%, a trailing stop 8% below the peak since entry, and a time stop after 600 slots (~4 minutes).

## Dev results (local grade, `grade-local --driver process`)

- Net PnL: **−0.67 SOL** over ~221 round trips (win rate 30%), max drawdown 0.07 — roughly break-even gross, the 2.5% round-trip curve fees being the drag; far better than the naive bot's −4.2 SOL.
- Guardrails: 221 distinct coins at ≥ 0.01 SOL per round trip (min 20), max drawdown 0.07 (max 0.50).

Honest note: the same series' previous bounty backtested mostly negative, and this one is no exception — the edge is thin and the final 6-hour window is fresh data. The bot is submitted as-is, with its numbers reported plainly.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte-identical from the kit.

## Determinism

Every decision comes from the slot number and the reserves the harness hands the bot. No clock, no environment, no randomness — the two grading executions produce byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
