# pump-fun-paper-bot

Deterministic breakout-momentum paper-trading bot for the make.fun **Pump.fun 6H Paper Bot
Sprint** (`pumpfun-replay/v2`, 10 SOL paper capital, 6-hour final window).

## Strategy (see STRATEGY.md)

- **Entry — breakout only, on mature curves:** a curve at least 3 minutes old with
  10–85 SOL real reserves, whose price is up +8% to +50% vs its 30-minute base,
  sitting within 2% of its 10-minute high, the move fresh (price 5 minutes ago at
  least 4% below now), on accelerating net inflow (>= 2 SOL in 10 minutes, newer
  half beating the older half), with >= 4 buys from >= 8 distinct wallets and no
  single wallet taking more than 60% of the buy SOL (dev-buy rejection).
- **Size:** one fixed 0.10 SOL buy per position, no pyramiding, 1 entry per coin;
  max 5 open positions, max 0.50 SOL total exposure. (0.10 SOL, above the research
  note's 0.02–0.05 range, because the fixed 105k-lamport tx fee dominates smaller
  stakes — see STRATEGY.md for the evidence.)
- **Exits:** take-profit +10%, stop-loss −4%, 6% trailing stop armed at +10%, fade exit on
  5-minute net flow below −0.15 SOL, 25-minute time stop (waived while up >= 5%).
- **Risk:** new entries halt for the rest of the run at 30% equity drawdown.
- **Guardrail pacing:** tiny 0.012 SOL probe round trips, only into tapes whose last
  trade was a buy with non-negative 5-minute flow, and only while the bot's own fills
  or distinct coins lag a linear pace toward 22 coins / 50 fills over the 6-hour
  window, so the run cannot end below the 20-coin guardrail for lack of flow.
- **Determinism:** no clock, no randomness, no environment reads — two runs produce
  byte-identical action logs (verified locally: 2x simulate identical).

## Validation (kit dev tape, pilot offline simulator)

- Dev total: **+0.000692 SOL** (74 fills, 33 coins, 37 trips, 5 wins, max drawdown 0.46%).
- Splits by close slot: −0.0168 / +0.0335 / −0.0161 SOL — mixed, see STRATEGY.md.
- At 2x fees: −0.052 SOL (fails the 2x-fee stress check — reported honestly).

## Run

The grader runs `node /bot/main.ts` (Node 22, no dependencies, no build step).
Local backtest against the kit dev window uses the kit pilot's offline simulator
(`tools/backtest.ts` in the kit, pointed at this repo's `strategy.ts`).

## Files

- `main.ts` — entry point (hands the strategy to the SDK shim).
- `strategy.ts` — the whole strategy (parameters + `createStrategy`).
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.
- `STRATEGY.md` — parameters, validation numbers, and known limits.
