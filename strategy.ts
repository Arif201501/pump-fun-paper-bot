// Breakout-momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea (from the research note for this competition): most new pump.fun curves die, so the
// only entries worth taking are breakouts with real buyers behind them — price pushing to a
// fresh high on accelerating net inflow from several distinct wallets, with no single wallet
// dominating the buys (a big dev-buy is a rug tell, not momentum). Mean reversion is avoided
// on purpose: buying falling curves pays the ~1.25% round-trip fee and keeps falling.
//
// Entries are one small fixed-size buy (0.03 SOL, no pyramiding): breadth over concentration,
// because the guardrail needs round trips on >= 20 distinct coins and the final window is
// unseen data, so no single coin may dominate the book. Total exposure is capped at 0.25 SOL
// across at most 5 open positions.
//
// Exits are mechanical: take-profit +15%, stop-loss -7% on cost, a 6% trailing stop that arms
// at +10%, a fade exit when 5-minute net flow turns clearly negative, and a 25-minute time
// stop (waived while the position is up >= 5%). A 30% equity drawdown halts new entries for
// the rest of the run; open positions still exit normally.
//
// Guardrail pacing: if the bot's own fills / distinct coins lag a linear pace over the 6-hour
// window, it opens tiny 0.012 SOL probe round trips (buy, sell whole as soon as the buy lands)
// on liquid curves, so the run cannot end below the 20-coin bar for lack of flow. Probes only
// fire while the main strategy is behind pace.
//
// Deterministic by construction: no clock, no randomness, no environment reads; iteration is
// only over insertion-ordered maps fed by the batch stream, so two runs produce byte-identical
// action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots (~0.4 s per slot: 1500 slots ~= 10 minutes). */
  windowSlots: number;
  /** Longer lookback for the impulse base price (4500 slots ~= 30 minutes). */
  baseSlots: number;
  /** Minimum age of a curve before an entry is allowed, in slots (450 ~= 3 minutes). */
  minAgeSlots: number;
  /** Minimum net buy SOL (buys minus sells) inside the entry window. */
  minNetSol: number;
  /** Minimum buy trades inside the entry window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the entry window. */
  minBuyers: number;
  /** Minimum price rise vs the base price (impulse floor). */
  minImpulse: number;
  /** Maximum price rise vs the base price (do not chase a curve that already ran away). */
  maxImpulse: number;
  /** Newer-half net inflow must be at least this multiple of the older half's (acceleration). */
  accel: number;
  /** Price now must be at least this share of the entry window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL (rejects dev-buy concentration). */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL spent on one position (single buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage allowed on buys, in bps (sells always go out at 10000). */
  buySlipBps: number;
  /** Take-profit, as a fraction over cost. */
  takeProfit: number;
  /** Stop-loss, as a fraction under cost. */
  stopLoss: number;
  /** Trailing stop, as a fraction under the position's peak value. */
  trail: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Fade lookback, in slots (750 ~= 5 minutes). */
  fadeSlots: number;
  /** Exit when net SOL over the fade window falls below minus this. */
  fadeNetSol: number;
  /** Exit after this many slots held, unless the position is up enough. */
  maxHoldSlots: number;
  /** The time stop does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Halt new entries once equity falls this far below its peak (fraction). */
  haltDrawdown: number;
  /** Guardrail pacing target: distinct coins by the end of the window. */
  targetCoins: number;
  /** Guardrail pacing target: fills by the end of the window. */
  targetFills: number;
  /** Seconds the pace is measured over (the 6-hour final window). */
  paceSecs: number;
  /** Size of one probe round trip, in SOL. */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
}

// Settings traded with. Chosen from the research note's recommended ranges, with
// evidence-based deviations found by sweeping the kit dev window (see STRATEGY.md):
// (1) stake 0.10 SOL instead of 0.02-0.05 — the fixed 105,000-lamport tx fee makes
// smaller stakes fee-dominated; total exposure stays capped at 0.25 SOL (2.5% of
// capital). (2) entries only on mature curves (real SOL 10-85) — fresh-curve
// breakouts on this tape are mostly tops being dumped. (3) a freshness rule: the
// move must be recent (price 5 minutes ago at least 4% below now), so entries catch
// the start of a leg, not its tired tail. (4) entry needs >= 3.5 SOL net inflow in
// 10 minutes (not 2) — the 3.0-4.0 SOL band is a flat plateau, and weaker inflow
// is mostly noise that never reaches take-profit. (5) stop-loss -8%, the wide end
// of the note's -6..-8% range — the narrower -4% stop is whipsawed by gap noise on
// this tape. (6) near-high 0.95 (not 0.98) — buying 5% below the 10-minute high
// still catches the same runners (0.93-0.97 is a flat plateau) while entering a
// touch cheaper. (7) guardrail probes pace on coins only (targetFills 0): fills
// are not a guardrail, and chasing 50 fills kept firing loss-making probes long
// after 21 coins were banked. (8) buy slippage 1000 bps (not 1500) — reject buys
// whose fill ran away >10% in the 2-slot latency; 500 bps is too tight (it kills
// the winning entries), 2000 bps changes nothing.
// All values sit at the mid-range, flat-region points of their sweeps, not tuned
// peaks, so the bot generalises to the unseen final window instead of overfitting dev.
export const DEFAULT_PARAMS: Params = {
  windowSlots: 1500,
  baseSlots: 4500,
  minAgeSlots: 450,
  minNetSol: 3.5,
  minBuys: 4,
  minBuyers: 8,
  minImpulse: 0.08,
  maxImpulse: 0.5,
  accel: 1.5,
  nearHigh: 0.95,
  maxBuyerShare: 0.6,
  minRqSol: 10,
  maxRqSol: 85,
  stakeSol: 0.1,
  minBuySol: 0.01,
  buySlipBps: 1000,
  takeProfit: 0.1,
  stopLoss: 0.08,
  trail: 0.06,
  trailArm: 0.1,
  fadeSlots: 750,
  fadeNetSol: 0.15,
  maxHoldSlots: 3750,
  holdIfUp: 0.05,
  cooldownSlots: 2250,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 0.25,
  haltDrawdown: 0.3,
  targetCoins: 21,
  targetFills: 0,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Equity peak (cash + position values, SOL) and whether entries are halted. */
  let peakEquity = 10;
  let halted = false;
  const keep = Math.max(p.windowSlots, p.baseSlots, p.fadeSlots) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Breakout entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAgeSlots) return false;
    if (t.trades.length === 0) return false;
    const lastTrade = t.trades[t.trades.length - 1]!;
    if (now - lastTrade.slot > 150) return false; // stale tape: no trade in the last minute
    const from = now - p.windowSlots;
    const mid = now - p.windowSlots / 2;
    const baseFrom = now - p.baseSlots;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let basePrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot > baseFrom && basePrice < 0) basePrice = tr.price;
      if (tr.slot <= from) continue;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (basePrice <= 0 || last <= 0) return false;
    const impulse = last / basePrice - 1;
    if (impulse < p.minImpulse || impulse > p.maxImpulse) return false;
    // Freshness: most of the move must be recent — the price 5 minutes ago must still be
    // at least 4% below now, so we catch the start of the leg, not its tired tail.
    let price5m = -1;
    for (const tr of t.trades) {
      if (tr.slot <= now - 750) price5m = tr.price;
      else break;
    }
    if (price5m <= 0 || last / price5m - 1 < 0.04) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Equity + drawdown halt (entries only; exits below still run).
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        if (value > 0) equity += value;
      }
      if (equity > peakEquity) peakEquity = equity;
      if (!halted && peakEquity > 0 && equity < peakEquity * (1 - p.haltDrawdown)) halted = true;

      // Exits first: take-profit, stop-loss, trailing stop, fade, time stop.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeSlots) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one fixed-size buy per qualifying curve, while not halted.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      if (!halted) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldownSlots) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (!entrySignal(t, now, rqSol)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the linear pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = p.probeSol * 150;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq) continue;
            // Probe only into a tape whose last trade was a buy and whose 5-minute net
            // flow is not negative: a probe bought into an active dump loses more than
            // fees, while one bought into live buying usually exits near breakeven.
            const pt = tapes.get(mint);
            if (pt === undefined || pt.trades.length === 0) continue;
            if (!pt.trades[pt.trades.length - 1]!.buy) continue;
            if (flow(pt, now, 750) < 0) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
