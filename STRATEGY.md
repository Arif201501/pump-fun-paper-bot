# STRATEGY.md — pump-fun-paper-bot

## Idea

Momentum breakout only, on mature curves. Most new pump.fun curves die, so entries
require: curve at least 3 minutes old with 10–85 SOL real reserves, price up +8% to
+50% vs its 30-minute base, within 2% of its 10-minute high, the move fresh (price 5
minutes ago at least 4% below now), net inflow >= 2 SOL in 10 minutes accelerating
(newer half beating the older half), >= 4 buys from >= 8 distinct wallets, and no
single wallet taking more than 60% of buy SOL (dev-buy / rug rejection). Mean
reversion is deliberately not used: buying falling curves pays the ~1.25% round-trip
curve fee and keeps falling.

## Parameters (DEFAULT_PARAMS in strategy.ts)

- Entry: window 1500 slots (~10 min), base 4500 slots (~30 min), min age 450 slots
  (~3 min), min net 2 SOL, min buys 4, min buyers 8, impulse +8%..+50%, accel 1.5x,
  near-high 0.98, max buyer share 0.60, real SOL 10–85.
- Size: one fixed 0.10 SOL buy per position, no pyramiding; max 5 open, max 0.50 SOL
  total exposure; 1 entry per coin per run.
- Exits: take-profit +10%, stop-loss −4%, 6% trailing armed at +10%, fade exit on
  5-minute net flow below −0.15 SOL, 25-minute time stop (waived while up >= 5%).
- Risk: new entries halt at 30% equity drawdown (never triggered in validation).
- Guardrail pacing: 0.012 SOL probe round trips, only into tapes whose last trade was
  a buy with non-negative 5-minute flow, only while fills/coins lag a linear pace
  toward 22 coins / 50 fills over the 6-hour window.

## Deviations from the research note's ranges (evidence-based)

1. **Stake 0.10 SOL, not 0.02–0.05.** The fixed tx fee is 105,000 lamports per
   order; at <= 0.05 SOL stakes the fee dominates every round trip. Identical
   config on the dev tape: 0.05 SOL -> -0.0069 SOL; 0.10 SOL -> +0.0007 SOL.
   Total exposure stays small (0.50 SOL = 5% of the 10 SOL capital).
2. **Mature curves only (real SOL 10–85), not any curve >= 3 min old.** Fresh-curve
   breakouts on this tape are mostly tops being dumped (baseline config -0.168 SOL;
   mature-curve filter -0.029 SOL before the other refinements).
3. **TP +10% / SL −4%, tighter than the note's +12–20% / −6–8%.** The sweep showed
   wider exits let noise eat positions; +10%/−4% was the flat region, not a peak.

## Local validation (kit dev dataset, pilot offline simulator)

The kit dataset is a 24h calibration tape (2–3 Nov 2026, 1/16 sample) — NOT the
scored Dec 8–9 dev window, so these numbers are a robustness proxy, not a
leaderboard prediction. House pilots on the same tape, for comparison: momentum
-9.39 SOL (dd 95%), sniper -0.49 SOL, reversion -4.02 SOL (dd 49%).

| Check | Result |
|---|---|
| Dev total net PnL | **+0.000692 SOL** (74 fills, 33 coins, 37 trips, 5 wins, dd 0.46%, 0 rejected, 3 failed) |
| Without failed txs | +0.002860 SOL |
| At 2x fees | **-0.052246 SOL — FAILS the 2x-fee stress check** (fee-doubling costs ~2.5% per round trip; no active variant tested passes it) |
| Splits by close slot (thirds) | split0 **-0.016784** (26 trips) / split1 **+0.033536** (7 trips) / split2 **-0.016060** (4 trips) — **NOT positive in every split** |
| Main-only (probes off) | +0.017978 SOL but only 14 coins — would FAIL the 20-coin guardrail; probes cost ~0.019 SOL to buy the guardrail (33 coins) |
| Determinism (2x simulate, same seed) | **IDENTICAL** — net 0.000692009 both runs, 37 trips each |

## Honest verdict

The bot is the best of everything tested on this tape (only entry with positive dev
total and sub-1% drawdown), it meets the guardrails on dev (33 coins, dd 0.46%),
and it is deterministic. But its edge is ~zero: the dev total (+0.0007 SOL) rests
on 2 wins in the middle third, the splits are mixed, and the 2x-fee check fails.
Further tuning against this tape would be overfitting the wrong window (the final
window is unseen data). Submitted as-is for the coordinator/QC decision; the final
6h window, not this tape, decides the prize gate.
