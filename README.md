# Pump.fun Dip-Bounce Scaler

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![make.fun rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/bexjeh/pump-fun-paper-sprint-sharpest-20261212-r4/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![make.fun reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/bexjeh/pump-fun-paper-sprint-sharpest-20261212-r4/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous trading bot for the make.fun Pump.fun 6h Paper Sprint
(`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`), speaking the
`agent-fun/replay/v2` protocol over stdin/stdout via the vendored SDK in
`vendor/makefun-bot.ts`.

## Strategy

- Entry: a curve holding at least 10 real SOL whose price sits 30-50%
  below its trailing 1500-slot peak, with the post-peak low in the same
  band, bouncing at least 8% off that low, and recent flow (last 6
  trades) showing at least 3 buys, non-negative net SOL flow, and a buy
  last. Initial stake is the smaller of 0.5 SOL and 97% of the per-reply
  size cap.
- Scaling: every batch, an open position that is not being sold and
  whose constant-product liquidation gain is at least -10% is topped up
  toward 3.0 SOL of filled cost, again capped at 97% of the size cap.
- Exits use the constant-product liquidation value of the held tokens
  (capped at real reserves, less 125 bps of fees): take profit at +40%,
  stop loss at -12%, a trailing exit once the best gain reached +10%
  and then falls 12 points, and a 1200-slot maximum hold.
- A 0.02 SOL cash reserve is never spent by buys, so sell transactions
  always have fee money. Re-entry into a coin waits 150 slots after an
  exit. The bot is deterministic: no clock, environment, randomness, or
  network access.

## Run

Requires Node 22.18 or later (TypeScript runs as-is):

```sh
node main.ts
```

The harness feeds `hello`/`batch`/`done` JSON lines on stdin and reads
order replies on stdout.

## License

MIT; see `LICENSE`.
