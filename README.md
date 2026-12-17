# Solana 72h Trend Bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Nghyuu/solana-72h-entry-1/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Nghyuu/solana-72h-entry-1/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the [Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e) on make.fun: a deterministic, long-only hourly trend bot for the `agent-fun/bars-replay/v1` harness.

## Strategy

The bot sits in cash through weak hours and only owns coins already trending up. Each bar it tracks every symbol's closes, a fast 4-bar and slow 14-bar exponential average, and a blended momentum score from 6/12/18-bar returns. A coin can be bought when its fast average is above the slow one, its close is above the slow average, and its 18-bar return is positive; only the three strongest scores are held (five when market breadth is strong). Position size grows with the score, from 14% of equity up to a 24% cap inside the 25% weight limit, and total exposure is capped by breadth.

Exits are checked every bar and entries every second bar to limit fee churn. A holding is sold in full when it closes back under its slow average with negative momentum, when its 18-bar return falls below -0.4%, when it drops 5% from its best close since entry, or when it is 4% under its entry price. Sells and buys never share a reply, since a sell's proceeds cannot fund a same-bar buy.

The bot is a pure function of the bars and fills it receives — no clock, randomness, or network — so two runs over the same window emit identical orders.

## Layout

- `main.ts` — the strategy (Node 22, standard library only via the vendored shim).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied as the kit instructs entrants to vendor it.

## License

MIT, see `LICENSE`.
