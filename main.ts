// Breadth-and-pullback paper-trading bot for the make.fun pumpfun-replay
// harness (agent-fun/replay/v2). Paper money only; no real funds move.
//
// Why this shape: a pump.fun bonding curve that keeps rising is usually
// carried by many distinct wallets, not one. A single-wallet pump, a creator
// quietly selling into strength, or a curve whose real SOL reserve is
// draining are the classic ways a momentum entry dies. So every curve is
// scored on four independent witnesses before any buy:
//
//   1. breadth      distinct buyers, and the largest buyer's share of all
//                   buy SOL (concentration = one wallet can dump on us);
//   2. flow         decayed buy/sell SOL share at two horizons, so a fresh
//                   turn in flow is visible before the slow average moves;
//   3. trend        a fast/slow EMA pair on the virtual-reserve price, plus
//                   distance from the peak price (chasing a vertical top is
//                   how the 1.25%-each-way curve fees get paid for nothing);
//   4. reserve      real SOL in the curve: enough that the harness size cap
//                   (1% of real reserve) allows a meaningful stake and an
//                   exit has somewhere to go, not so much that the easy
//                   multiple is already behind it.
//
// Two entry regimes share those witnesses: continuation (trend and flow
// aligned near the peak) and pullback (price 8-22% under the peak while
// fast flow has already turned back up). Stakes scale with the score and
// shrink when account equity is in drawdown. Exits bank part of a winner
// early, trail the rest, and cut fast on creator selling, whale sells,
// reserve collapse, flow reversal, or stagnation, so the five position
// slots keep recycling. Late in the window the entry bar lowers in steps
// only as far as the >= 20 distinct-coin round-trip guardrail requires,
// and new entries stop near the end so nothing is bought just to be
// flattened at a fee.
//
// Deterministic: no clock, randomness, network or environment reads. Slot
// numbers from the batches are the only time base, so the two grading
// executions produce byte-identical action logs. Nothing here looks ahead:
// every statistic folds in only events already delivered.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry tuning -----------------------------------------------------------
const RESERVE_MIN_SOL = 11; // below this the 1% size cap starves the stake
const RESERVE_MAX_SOL = 85; // beyond this the curve is late-stage
const MIN_BUYERS = 14; // distinct buyer wallets
const MIN_TRADES = 30; // trade events observed
const MAX_TOP_BUYER_SHARE = 0.4; // largest buyer / all buy SOL
const MAX_CREATOR_SOLD_SOL = 0.25; // creator already exiting: stay away
const STAKE_MIN_SOL = 0.16;
const STAKE_MAX_SOL = 0.55;
const MAX_ENTRIES = 42; // fees bleed on churn; 5 slots recycle instead
const MAX_BUYS_PER_BATCH = 2; // do not spend every slot on one slot's noise
const BUY_SLIPPAGE_BPS = 3000;

// continuation regime
const CONT_FAST_SHARE = 0.66;
const CONT_SLOW_SHARE = 0.57;
const CONT_TREND_MIN = 1.03;
const CONT_TREND_MAX = 1.38; // more than this is vertical, not trending
const CONT_PEAK_FLOOR = 0.9; // price within 10% of its peak

// pullback regime
const PULL_FAST_SHARE = 0.62;
const PULL_FLOW_TURN = 0.05; // fast share must lead slow share by this
const PULL_PEAK_HI = 0.92; // at least 8% under the peak...
const PULL_PEAK_LO = 0.76; // ...but not in free fall
const PULL_TREND_MIN = 0.985; // slow trend not broken

// ---- exit tuning ------------------------------------------------------------
const PARTIAL_TP = 1.38; // bank 55% at +38% over cost, once
const PARTIAL_FRACTION = 0.55;
const FULL_TP = 2.1; // +110%: take it all and recycle the slot
const STOP_LOSS = 0.86; // -14% under cost: thesis wrong, leave
const TRAIL_ARM = 1.24; // trailing exit arms after a +24% peak value
const TRAIL_KEEP = 0.82; // sell when value falls to 82% of peak value
const REVERSAL_SHARE = 0.4; // fast buy share under this = flow flipped
const WHALE_SELL_FRAC = 0.08; // one sell >= 8% of real reserve while held
const RESERVE_COLLAPSE_SOL = 2; // exit liquidity gone
const STAGNANT_SLOTS = 4500; // ~30 min without progress: leave
const MAX_HOLD_SLOTS = 9500; // ~63 min: leave unless strongly in profit
const SELL_SLIPPAGE_BPS = 6000;

// ---- window / guardrail pacing ----------------------------------------------
const WINDOW_SLOTS = 54000; // 6 h at roughly 0.4 s per Solana slot
const MIN_DISTINCT = 20; // guardrail: round trips on at least this many coins
const NO_ENTRY_AFTER = 0.93; // fraction of window; flattening fees only past it

interface CurveStats {
  emaFast: number;
  emaSlow: number;
  peak: number;
  peakReserveSol: number;
  buyers: Map<string, number>; // wallet -> total buy SOL
  buySolTotal: number;
  trades: number;
  buyFlowFast: number; // decayed SOL, fast horizon
  sellFlowFast: number;
  buyFlowSlow: number; // decayed SOL, slow horizon
  sellFlowSlow: number;
  creator: string;
  creatorSoldSol: number;
  creatorSoldSlot: number; // last slot the creator sold, -1 if never
  lastWhaleSellSlot: number; // last slot a whale-sized sell landed, -1 if none
  lastSlot: number;
}

interface HeldInfo {
  sinceSlot: number;
  peakValue: number; // best mark-to-market value seen, lamports
  partialDone: boolean;
  creatorSoldAtEntry: number; // creatorSoldSol baseline when we bought
}

const stats = new Map<string, CurveStats>();
const held = new Map<string, HeldInfo>();
const everBought = new Set<string>(); // mints we sent a buy for (once each)
const filledBuys = new Set<string>(); // mints whose buy actually filled
let firstSlot = -1;
let entriesSent = 0;
let peakEquity = 0; // best marked equity seen, lamports

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function share(buy: number, sell: number): number {
  const total = buy + sell;
  return total <= 0 ? 0.5 : buy / total;
}

function topBuyerShare(s: CurveStats): number {
  if (s.buySolTotal <= 0) return 1;
  let top = 0;
  for (const sol of s.buyers.values()) if (sol > top) top = sol;
  return top / s.buySolTotal;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsedFrac = (batch.slot - firstSlot) / WINDOW_SLOTS;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Record which buys truly filled; the guardrail counts round trips,
    // and a rejected or failed buy is not one.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') filledBuys.add(f.mint);
    }

    // Fold this batch's trades into the per-curve statistics. Reserves on a
    // TradeEvent are post-trade, so price and reserve read straight off it.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      touched.add(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = {
          emaFast: price,
          emaSlow: price,
          peak: price,
          peakReserveSol: reserveSol,
          buyers: new Map<string, number>(),
          buySolTotal: 0,
          trades: 0,
          buyFlowFast: 0,
          sellFlowFast: 0,
          buyFlowSlow: 0,
          sellFlowSlow: 0,
          creator: e.creator,
          creatorSoldSol: 0,
          creatorSoldSlot: -1,
          lastWhaleSellSlot: -1,
          lastSlot: batch.slot,
        };
        stats.set(e.mint, s);
      }
      s.trades += 1;
      s.lastSlot = batch.slot;
      if (reserveSol > s.peakReserveSol) s.peakReserveSol = reserveSol;
      if (price > 0) {
        s.emaFast += 0.16 * (price - s.emaFast);
        s.emaSlow += 0.04 * (price - s.emaSlow);
        if (price > s.peak) s.peak = price;
      }
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      s.buyFlowFast *= 0.9;
      s.sellFlowFast *= 0.9;
      s.buyFlowSlow *= 0.985;
      s.sellFlowSlow *= 0.985;
      if (e.is_buy) {
        s.buyFlowFast += sol;
        s.buyFlowSlow += sol;
        s.buySolTotal += sol;
        s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0) + sol);
      } else {
        s.sellFlowFast += sol;
        s.sellFlowSlow += sol;
        if (reserveSol > 0 && sol >= WHALE_SELL_FRAC * reserveSol) {
          s.lastWhaleSellSlot = batch.slot;
        }
        if (e.user === s.creator) {
          s.creatorSoldSol += sol;
          s.creatorSoldSlot = batch.slot;
        }
      }
    }

    // Marked equity for the drawdown brake: cash plus positions at the
    // latest curve price. Approximate on purpose; it only scales stakes.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      equity += Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // ---- exits first: free slots before considering new buys ---------------
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const s = stats.get(mint);
      let info = held.get(mint);
      if (info === undefined) {
        info = {
          sinceSlot: batch.slot,
          peakValue: 0,
          partialDone: false,
          creatorSoldAtEntry: s?.creatorSoldSol ?? 0,
        };
        held.set(mint, info);
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * price;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0 || value <= 0) continue;
      if (value > info.peakValue) info.peakValue = value;
      const ratio = value / cost;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const aged = batch.slot - info.sinceSlot;
      const creatorSoldSince =
        s !== undefined && s.creatorSoldSlot >= info.sinceSlot
          ? s.creatorSoldSol - info.creatorSoldAtEntry
          : 0;

      let sellFraction = 0; // 0 = hold, otherwise share of tokens to sell
      if (ratio <= STOP_LOSS) sellFraction = 1;
      else if (reserveSol < RESERVE_COLLAPSE_SOL) sellFraction = 1;
      else if (creatorSoldSince >= 0.3) sellFraction = 1; // creator dumping
      else if (ratio >= FULL_TP) sellFraction = 1;
      else if (
        s !== undefined &&
        s.lastWhaleSellSlot >= info.sinceSlot &&
        batch.slot - s.lastWhaleSellSlot <= 60 &&
        ratio < 1.2
      )
        sellFraction = 1; // a whale just left; do not be the exit liquidity
      else if (info.peakValue >= TRAIL_ARM * cost && value <= TRAIL_KEEP * info.peakValue)
        sellFraction = 1; // trailing give-back
      else if (
        s !== undefined &&
        share(s.buyFlowFast, s.sellFlowFast) <= REVERSAL_SHARE &&
        ratio < 1.15 &&
        aged > 250
      )
        sellFraction = 1; // flow flipped against us
      else if (
        s !== undefined &&
        s.peakReserveSol > 0 &&
        reserveSol < 0.5 * s.peakReserveSol &&
        ratio < 1.05 &&
        aged > 250
      )
        sellFraction = 1; // reserve draining: the crowd is leaving
      else if (aged >= MAX_HOLD_SLOTS && ratio < 1.3) sellFraction = 1;
      else if (aged >= STAGNANT_SLOTS && ratio < 1.08) sellFraction = 1;
      else if (!info.partialDone && ratio >= PARTIAL_TP) sellFraction = PARTIAL_FRACTION;

      if (sellFraction > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        const tokens =
          sellFraction >= 1
            ? pos.token_amount
            : (pos.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          if (sellFraction >= 1) held.delete(mint);
          else info.partialDone = true;
        }
      }
    }
    // Forget bookkeeping for positions the harness already closed.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- entries -------------------------------------------------------------
    // Guardrail pacing: distinct filled buys versus where the clock says we
    // should be. Loosen only when behind pace, in two steps, and never past
    // the point where a new buy could not round-trip before flattening.
    const distinct = filledBuys.size;
    const paceTarget = MIN_DISTINCT * Math.min(elapsedFrac / 0.8, 1);
    const behind = paceTarget - distinct;
    const loosen = elapsedFrac > 0.72 && behind > 3 ? 2 : elapsedFrac > 0.45 && behind > 2 ? 1 : 0;
    const guardrailUrgent = distinct < MIN_DISTINCT && elapsedFrac > NO_ENTRY_AFTER;

    const minBuyers = loosen === 2 ? 5 : loosen === 1 ? 8 : MIN_BUYERS;
    const minTrades = loosen === 2 ? 8 : loosen === 1 ? 16 : MIN_TRADES;
    const reserveMin = loosen === 2 ? 3.5 : loosen === 1 ? 6 : RESERVE_MIN_SOL;
    const contFast = loosen === 2 ? 0.52 : loosen === 1 ? 0.58 : CONT_FAST_SHARE;
    const stakeScale = loosen === 2 ? 0.45 : loosen === 1 ? 0.7 : 1;

    // Drawdown brake: halve stakes past -18% from peak equity, and stop
    // opening new risk past -32% unless the guardrail still needs coins
    // (the 50% drawdown guardrail outranks one more trade).
    const ddScale = drawdown > 0.32 ? 0 : drawdown > 0.18 ? 0.5 : 1;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch free their slot only once filled; do not count
    // them yet, so a buy never assumes a slot that may not open.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];

    const mayEnter =
      slotsFree > 0 &&
      entriesSent < MAX_ENTRIES &&
      (elapsedFrac <= NO_ENTRY_AFTER || guardrailUrgent) &&
      (ddScale > 0 || (loosen === 2 && distinct < MIN_DISTINCT));

    if (mayEnter) {
      for (const mint of touched) {
        if (everBought.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (curve === undefined || s === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < reserveMin || reserveSol > RESERVE_MAX_SOL) continue;
        if (s.buyers.size < minBuyers || s.trades < minTrades) continue;
        if (topBuyerShare(s) > MAX_TOP_BUYER_SHARE && loosen === 0) continue;
        if (s.creatorSoldSol > MAX_CREATOR_SOLD_SOL && loosen < 2) continue;
        if (s.emaSlow <= 0 || s.peak <= 0) continue;

        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const trend = s.emaFast / s.emaSlow;
        const peakFrac = price / s.peak;
        const fastShare = share(s.buyFlowFast, s.sellFlowFast);
        const slowShare = share(s.buyFlowSlow, s.sellFlowSlow);

        const continuation =
          fastShare >= contFast &&
          slowShare >= CONT_SLOW_SHARE - loosen * 0.04 &&
          trend >= CONT_TREND_MIN - loosen * 0.015 &&
          trend <= CONT_TREND_MAX &&
          peakFrac >= CONT_PEAK_FLOOR - loosen * 0.04;
        const pullback =
          loosen === 0 &&
          fastShare >= PULL_FAST_SHARE &&
          fastShare >= slowShare + PULL_FLOW_TURN &&
          trend >= PULL_TREND_MIN &&
          trend <= CONT_TREND_MAX &&
          peakFrac >= PULL_PEAK_LO &&
          peakFrac <= PULL_PEAK_HI;
        if (!continuation && !pullback) continue;

        // Score: flow conviction first, then breadth, then trend quality.
        // Pullbacks get a small bonus for the cheaper entry price; a coin
        // whose reserve is near its peak is healthier than one draining.
        const breadth = Math.min(s.buyers.size, 45) / 45;
        const reserveHealth =
          s.peakReserveSol > 0 ? Math.min(reserveSol / s.peakReserveSol, 1) : 0.5;
        const score =
          2.2 * fastShare +
          0.9 * slowShare +
          0.8 * breadth +
          0.7 * Math.min(Math.max(trend - 1, 0), 0.35) +
          0.4 * reserveHealth +
          (pullback && !continuation ? 0.12 : 0);

        // Stake scales with score, then the harness cap (1% of real
        // reserve) and the guardrail minimum (>= 0.01 SOL a coin; stay
        // comfortably above it) have the final say.
        const targetSol =
          (STAKE_MIN_SOL + (STAKE_MAX_SOL - STAKE_MIN_SOL) * Math.min(Math.max((score - 1.6) / 1.6, 0), 1)) *
          stakeScale *
          (ddScale === 0 ? 0.4 : ddScale);
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.round(targetSol * SOL));
        if (amount > cap) amount = cap;
        if (amount < LAMPORTS_PER_SOL / 50n) continue; // under 0.02 SOL: skip
        candidates.push({ mint, score, amount });
      }
    }

    // Best score first; mint order breaks ties so replies are deterministic
    // regardless of map iteration order.
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let buysThisBatch = 0;
    for (const c of candidates) {
      if (slotsFree <= 0 || entriesSent >= MAX_ENTRIES) break;
      if (buysThisBatch >= MAX_BUYS_PER_BATCH) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < c.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      everBought.add(c.mint);
      entriesSent += 1;
      buysThisBatch += 1;
      slotsFree -= 1;
      freeCash -= c.amount + txFee;
    }

    return orders;
  },
});
