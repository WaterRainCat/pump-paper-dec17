# Idea notes

## Core observation

On pump.fun bonding curves, the median fresh coin dumps, and the ~2.5%
round-trip curve fees (95 bps protocol + 30 bps creator, per side) plus
the 2-slot fill latency make unconditional buying negative expectancy:
you decide on slot s, fill at s+2, and the burst you reacted to is usually
already the local top. Buying strength at size is the main way to lose in
this replay; earlier experiments with large-stake flow momentum lost
several SOL on the dev window, and create-slot sniping averaged negative
because bundled launches complete most of their move inside the creation
slot, before any capturable fill.

The one conditional subset that was reliably positive in prior dev-window
studies: coins whose creator had already launched another coin in the same
window that reached >= 10 SOL of real reserves. Repeat creators with a
track record appear to bring an audience (or at least repeatable launch
mechanics), and their next coin scalps better than a random launch. That
is the only sleeve that gets real size here.

## Design choices

- **Pyramid into profit, never average down.** The 1%-of-reserves order
  cap makes the first entry tiny (0.02 SOL at 2 SOL reserves). Adding up
  to 5 orders / 0.70 SOL per coin, only while the position is in profit
  and at least 40 slots after the last add, is how size is reached on
  coins that are actually working.
- **Creator-dumping gate.** If the creator is already selling their own
  coin hard (> 0.5 SOL cumulative and more than half of recent buy flow),
  the repeat-creator signal is void — that is the rug shape. This gate
  was kept after dev grading; broader dump-from-peak and buyer-
  concentration gates on the sized/momentum sleeves were tried and
  removed because they cut winners (dev PnL fell from ~+0.33 to +0.15
  SOL when combined with tighter exits).
- **Momentum and filler sleeves trade minimum size on purpose.** Their
  job is the 20-coin round-trip guardrail, not profit. Momentum requires
  broad participation (>= 8 distinct buyers, sell flow <= 40% of buys) so
  the minimum stakes are not spent on one-wallet wash pumps. Filler only
  activates if round-trip pace lags, and adds organic-flow quality gates
  (buyer count, top-buyer share, not far below peak reserves).
- **Exit band wider than the fee drag.** +14% take / -11% stop / 14%
  trailing stop once up > 5%: tight scalps (+10%/-8%) and tighter stops
  tested worse, because 2-slot latency means stops fill after the move.
  Time stop (400 slots, must be up > 2%) and stale stop (350 slots, no
  trades) recycle the 5 position slots; a 4:1 sell-flow collapse exit
  catches dumps between price checks.
- **Buy slippage 1500 bps, sell 5000 bps.** Tight buy slippage causes
  adverse selection (fills only when price did not run); exits must fill.
- **Portfolio caps.** <= 3 SOL deployed, 1 SOL cash reserve, halt new
  sized entries below 92% equity. Dev max drawdown was 2.7%, far inside
  the 50% guardrail, at negligible PnL cost.
- **One shot per coin.** No re-entry after an exit; revenge trades on a
  coin that already dumped are how small losses compound.

## Alternatives rejected

- **Equal-weight early buying / hold-cash variants:** bleed fees or fail
  the round-trip guardrail.
- **Sniping the creation batch:** capturable price is post-pump; negative.
- **Mean reversion / dip buying:** negative in every bucket tested.
- **Name/symbol/URI features:** no stable signal; keyword buckets were
  noise.
- **Smart-buyer following:** plausible, but identifying smart wallets
  inside a 6 h window from a 1/16 mint sample is data-starved; creator
  track record is the same idea with a cleaner signal.

## Risks / honesty

- The creator-repeat edge is one conditional subset; in the final 6 h
  window creator history must accumulate inside the window, so fewer
  qualifying coins are expected than in the ~24 h dev window. The
  momentum/filler sleeves keep the guardrail and roughly break even.
- Dev grade (+0.334 SOL, 152 round trips, 2.72% max drawdown) is a single
  sample with a 90% interval crossing zero; without the top 3 coins it is
  -0.03 SOL. It shows the bot behaves and clears guardrails, not that the
  final window will be profitable.
- Parameters were sanity-checked against dev grading, not exhaustively
  optimised, to avoid overfitting one window.
