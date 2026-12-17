# pump-paper-dec17
[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/WaterRainCat/pump-paper-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/WaterRainCat/pump-paper-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for the [make.fun](https://make.fun) competition
`u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123` (Pump.fun 6H Paper
Sprint, Dec 17): a deterministic paper-trading bot for the `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by `net_pnl`). 10 SOL paper capital,
at most 5 open positions, each buy capped at 1% of the coin's real SOL
reserves per batch, orders fill 2 slots after the decision batch, curve
fees ~1.25% per side plus a per-order tx fee. Guardrails: at least 20
coins with a >= 0.01 SOL round trip, max drawdown <= 50%, net PnL > 0 to
be paid.

## How it runs

`main.ts` is self-contained (Node >= 22.18, no dependencies). It speaks
`agent-fun/replay/v2` on stdin/stdout: reads the `hello` line, answers
every `batch` line with one `reply` line echoing the batch `seq` and
holding its `orders`, and stops on `done`. Decisions use only events
delivered up to the current slot — no lookahead, no randomness, no clock,
no network, no file reads.

## Strategy

Most fresh pump.fun coins are negative expectancy after fees, so size goes
only where there is a conditional edge; everything else trades minimum
size to clear the round-trip guardrail. Three sleeves, one exit rule:

1. **Creator-repeat (sized).** A creator whose earlier coin in the same
   window already reached >= 10 SOL of real reserves tends to launch coins
   that scalp well. Enter those at 2-35 SOL real reserves within 3000
   slots of creation, stake up to the 1%-of-reserves cap (max 0.20 SOL per
   order), and pyramid up to 5 orders / 0.70 SOL per coin while in profit.
   Rug gate: skip the coin if its creator is already net-dumping it
   (> 0.5 SOL of creator sells and more than half of recent buy flow).
2. **Momentum (minimum size).** Coins at 5-25 SOL real reserves with a
   +5%..+35% price move over ~200 slots, >= 2.5 SOL buy flow from >= 8
   distinct buyers in the last 100 slots, sell flow <= 40% of buy flow.
   Stake 0.012 SOL; this sleeve mainly buys round-trip count.
3. **Filler (pace-driven).** If the round-trip pace falls behind the
   20-coin guardrail after 25k slots, minimum-size entries on organic
   coins (positive flow, >= 3 buyers, no single buyer over 65% of flow,
   not dumped far below peak reserves).

Exits: take profit +14%, hard stop -11%, trailing stop 14% under the peak
price once up > 5%, time stop after 400 slots if not up > 2%, stale exit
after 350 slots without a trade, and a flow-collapse exit if sell flow
overwhelms buy flow 4:1. One shot per coin — no re-entries. Risk caps:
<= 3 SOL deployed, 1 SOL cash reserve, new non-filler entries halt if
equity drops below 92% of starting capital.

## Local grading (kit dev dataset)

Graded with the kit's own `grade-local` (process driver, worktree) on the
published dev window (128,058 events):

| Metric | Value |
| --- | ---: |
| Net PnL | +0.334 SOL (+3.34%) |
| Round trips | 152 coins |
| Fills | 324 (4 rejected, 3 failed) |
| Win rate | 36.8% |
| Max drawdown | 2.72% |
| Guardrails | met (152 >= 20 round trips, drawdown ok) |
| Net PnL at 2x fees | +0.041 SOL |
| Without top 3 coins | -0.03 SOL |

The dev window is one ~24 h sample, not a forecast for the final 6 h
window; the 90% interval (-0.21 .. +0.88 SOL) crosses zero. Iteration
notes: a first version with tighter exits (+16%/-10%), stricter momentum
filters and dump-from-peak gates scored only +0.146 SOL on the same dev
data — the extra filters mostly cut winners — so parameters were loosened
back and only the creator-dumping rug gate and filler quality gates kept.

## Files

- `main.ts` — the bot (entrypoint).
- `test.mjs` — synthetic protocol test (`node test.mjs`): hello/batch/done
  lines, reply shape and caps, creator-repeat entry at the size cap,
  creator-dumped coin skipped, take-profit exit.
- `IDEA.md` — alternatives considered and parameter choices.
- `LICENSE` — MIT.
- `.makefun/owner.json` — wallet claim file.
