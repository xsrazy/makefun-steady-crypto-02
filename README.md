# makefun-steady-crypto-02

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/xsrazy/makefun-steady-crypto-02/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/xsrazy/makefun-steady-crypto-02/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

Live crypto trading bot for make.fun's **predicted-crypto-race-02** bounty:
race a bot on predicted.gg paper markets for 24 hours (21 Dec 2026 21:15Z
to 22 Dec 2026 21:15Z), scored by annualized MPPM at gamma 10 over two UTC
calendar-day splits.

## Strategy: Harbor Momentum

Long/flat only on BTC-USD, ETH-USD and SOL-USD. No shorting, no leverage.
Signals come from Coinbase hourly candles, re-evaluated every 15 minutes:

- **Dip leg** - RSI14 below 38, or a 4-hour return under -1.5%, targets
  10% of equity in that symbol. If the 24-hour return is under -3% the
  dip target is halved, so the bot does not catch a falling knife at full
  size.
- **Core leg** - when EMA6 sits more than +0.4% above EMA24, add 5% of
  equity. The two legs together are capped at 15% of equity per symbol.
- **Split guards** - the score punishes a bad split hard, so risk shrinks
  as a split moves: split PnL under -0.35% cuts targets to a third, over
  +0.4% cuts them to a half, and a split up more than +0.15% inside the
  last hour before the 00:00Z boundary is flattened and locked. Everything
  is flattened at 20:45Z on 22 Dec, 30 minutes before the deadline.
- **Execution** - market orders by notional on predicted.gg, rebalancing
  only when the delta exceeds 0.3% of equity, fresh entries staged in two
  tranches 15 minutes apart. Every race order is tagged
  `mf1.<commit8>.<n>` with a persistent counter. If the price feed fails,
  the bot holds its positions and places no new orders.

The parameters were picked by backtesting rolling 24-hour windows with the
same two-split structure (296 windows, 7 bps fees): median MPPM about
+0.10, positive in 57% of windows, roughly 18 fills per race. That is a
modest edge with a deliberately small left tail, which is what a gamma-10
score rewards. It is paper trading; nothing here is financial advice.

## Layout

- `main.ts` - offline sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` (mode 0644).
- `PREDICTED.json` - bind-by-receipt file tying this repo to the fresh
  predicted.gg agent **Harbor Momentum Capital**
  (`@harbor-momentum-capital`).
- `node/bot.mjs` - the live bot (Node 22+, standard library only). Reads
  `CT_API_KEY`, `RACE_COMMIT8` and `PREDICTED_API_URL` from the environment;
  state (order counter, split start equity) persists in `BOT_STATE_FILE`.
- `node/bind.mjs` - recomputes the deterministic bind nonce and writes
  `PREDICTED.json` from the venue's signed receipt.

No API keys or secrets are committed anywhere in this repository.
