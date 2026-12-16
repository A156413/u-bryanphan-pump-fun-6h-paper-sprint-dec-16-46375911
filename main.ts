// Six-hour pump.fun paper sprint bot (agent-fun/replay/v2).
//
// Paper money only. The hello message fixes the rules of this run: 10 SOL
// of capital, at most five open positions, each buy capped at 1% of a
// curve's real SOL reserve, sixteen orders per batch at most, and every
// order decided on one slot filling two slots later. Scoring is net PnL
// after curve and transaction fees, with a guardrail that wants round
// trips on at least twenty different coins and drawdown under half.
//
// My read of bonding-curve microstructure, in one paragraph: most new
// coins die within minutes, and the ones that keep climbing are carried
// by a widening crowd, not by a single wallet marking its own price up.
// So before spending anything I ask four questions of each curve that a
// batch touches. How many distinct wallets have bought, and does one of
// them own the whole bid? Is the recent SOL flow still net buying, at
// both a fast and a slow decay? Is price trending without having gone
// vertical (a vertical print is where the roughly 1.25% each-way curve
// fee gets paid for a top tick)? And is there enough real SOL in the
// reserve that the 1% cap permits a stake worth the fees, while the
// curve is still young enough to have room above it?
//
// Entries come in two flavours that share those witnesses: riding a
// confirmed uptrend that is still near its high, and buying a shallow
// pullback once fast flow has already turned back to net buying. The
// creator selling into strength vetoes either flavour outright, because
// the creator knows more about the coin than the flow does.
//
// Exits are deliberately impatient. Five slots is the scarcest resource
// in a six-hour window, so a position that stops working is sold to free
// its slot: hard stop, trailing give-back after a real gain, partial
// banking into strength, and immediate cuts on creator dumping, a whale
// exit, reserve collapse, or flow flipping to net selling. A position
// that merely sits there is also sold; dead money earns nothing and the
// flattening fee at the end is charged either way.
//
// Determinism is a hard requirement (the grader runs the bot twice and
// compares action logs byte for byte), so there is no clock, no random
// source, no network and no environment read anywhere below. Slot
// numbers carried by each batch are the only notion of time, ties break
// on mint address, and every statistic folds in only events the harness
// has already delivered -- nothing looks ahead.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);

// ---- entry gates ------------------------------------------------------------
// Reserve band: under ~10 SOL real reserve the 1% cap keeps a buy below
// 0.1 SOL, where two tx fees plus curve fees eat the edge; over ~80 SOL
// the curve is late and most of the multiple is behind it.
const RESERVE_FLOOR_SOL = 10;
const RESERVE_CEILING_SOL = 80;
// Revision after the first local grade (+0.040 SOL, guardrails met with
// exactly twenty round trips): loosening this breadth floor to 14 buyers
// / 28 trades was tried and re-graded worse (+0.019 SOL, same twenty
// coins), so the original floor stands and the late-window loosening
// steps remain the guardrail safety net.
const MIN_DISTINCT_BUYERS = 15;
const MIN_TRADE_EVENTS = 32;
const MAX_LEAD_BUYER_SHARE = 0.38; // one wallet's share of all buy SOL
const CREATOR_SOLD_VETO_SOL = 0.2; // creator already leaving: no entry
const STAKE_FLOOR_SOL = 0.18;
const STAKE_CEILING_SOL = 0.75; // revision: dev gains concentrated in the
// top-scored coins, so let a high score stake more (cap permitting)
const MAX_TOTAL_ENTRIES = 44; // churn pays fees; recycle five slots instead
const MAX_BUYS_ONE_BATCH = 2; // never spend every slot on one slot's noise
const BUY_SLIPPAGE_BPS = 2500; // generous: latency is two slots, price moves

// Trend-riding entry: flow and EMA trend agree, price near its high but
// the fast/slow EMA gap says the move is a slope, not a spike.
const RIDE_FAST_FLOW = 0.67;
const RIDE_SLOW_FLOW = 0.58;
const RIDE_TREND_MIN = 1.035;
const RIDE_TREND_MAX = 1.36;
const RIDE_NEAR_PEAK = 0.9;

// Pullback entry: price 8-23% under the high, fast flow already back to
// net buying and leading the slow flow, slow trend not yet broken.
const DIP_FAST_FLOW = 0.63;
const DIP_FLOW_LEAD = 0.05;
const DIP_PEAK_HIGH = 0.92;
const DIP_PEAK_LOW = 0.77;
const DIP_TREND_MIN = 0.99;

// ---- exit rules -------------------------------------------------------------
const BANK_AT = 1.4; // sell part of the position at +40% over cost, once
const BANK_FRACTION = 0.55;
const TAKE_ALL_AT = 2.15; // +115%: bank everything, recycle the slot
const HARD_STOP = 0.855; // -14.5% under cost: the thesis was wrong. A
// tighter -12% stop was tried in revision and re-graded worse (whipsaw
// exits paid the curve fee twice), so the wider stop stands.
const TRAIL_ARMS_AT = 1.26; // trailing exit arms after a +26% peak value
const TRAIL_GIVEBACK = 0.81; // sell at 81% of that peak value
const FLOW_FLIP_SHARE = 0.4; // fast buy share under this = net selling
const WHALE_SELL_RESERVE_FRAC = 0.08; // one sell this big vs reserve: leave
const RESERVE_GONE_SOL = 2; // exit liquidity has evaporated
const DEAD_MONEY_SLOTS = 4200; // ~28 min without progress: free the slot
const LONGEST_HOLD_SLOTS = 9000; // ~60 min unless strongly in profit
const SELL_SLIPPAGE_BPS = 6000; // exits must fill; slippage is the lesser evil

// ---- window pacing ----------------------------------------------------------
const WINDOW_SLOTS = 54000; // six hours at roughly 0.4 s per Solana slot
const GUARDRAIL_DISTINCT = 20; // round trips needed on this many coins
const ENTRIES_STOP_AT = 0.93; // past here a buy only earns a flattening fee

interface CurveView {
  fastEma: number;
  slowEma: number;
  peakPrice: number;
  peakReserveSol: number;
  buyerTotals: Map<string, number>; // wallet -> lifetime buy SOL
  sellerCount: number;
  seenSellers: Set<string>;
  buySolLifetime: number;
  tradeEvents: number;
  fastBuyFlow: number; // decayed SOL, short horizon
  fastSellFlow: number;
  slowBuyFlow: number; // decayed SOL, long horizon
  slowSellFlow: number;
  creator: string;
  creatorSoldSol: number;
  creatorLastSellSlot: number;
  whaleLastSellSlot: number;
  firstSeenSlot: number;
  lastTradeSlot: number;
}

interface PositionView {
  entrySlot: number;
  peakValueLamports: number;
  bankedAlready: boolean;
  creatorSoldAtEntry: number;
}

const curves = new Map<string, CurveView>();
const positions = new Map<string, PositionView>();
const attempted = new Set<string>(); // mints we already sent a buy for
const filledDistinct = new Set<string>(); // mints whose buy actually filled
let windowStartSlot = -1;
let entriesSent = 0;
let bestEquityLamports = 0;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function buyShare(buyFlow: number, sellFlow: number): number {
  const total = buyFlow + sellFlow;
  return total <= 0 ? 0.5 : buyFlow / total;
}

function leadBuyerShare(view: CurveView): number {
  if (view.buySolLifetime <= 0) return 1;
  let lead = 0;
  for (const sol of view.buyerTotals.values()) {
    if (sol > lead) lead = sol;
  }
  return lead / view.buySolLifetime;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

await runBot({
  onBatch(state, batch) {
    if (windowStartSlot < 0) windowStartSlot = batch.slot;
    const elapsed = (batch.slot - windowStartSlot) / WINDOW_SLOTS;
    const orders: OrderInput[] = [];
    const touchedThisBatch = new Set<string>();

    // A rejected or failed buy is not a round trip, so the guardrail
    // counter only credits fills the harness reports as filled.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        filledDistinct.add(fill.mint);
      }
    }

    // Fold this batch's trade events into the per-curve views. Reserves
    // on a TradeEvent are post-trade, so price and real reserve can be
    // read straight off the event without reconstructing anything.
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      touchedThisBatch.add(event.mint);
      const price = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      const reserveSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
      let view = curves.get(event.mint);
      if (view === undefined) {
        view = {
          fastEma: price,
          slowEma: price,
          peakPrice: price,
          peakReserveSol: reserveSol,
          buyerTotals: new Map<string, number>(),
          sellerCount: 0,
          seenSellers: new Set<string>(),
          buySolLifetime: 0,
          tradeEvents: 0,
          fastBuyFlow: 0,
          fastSellFlow: 0,
          slowBuyFlow: 0,
          slowSellFlow: 0,
          creator: event.creator,
          creatorSoldSol: 0,
          creatorLastSellSlot: -1,
          whaleLastSellSlot: -1,
          firstSeenSlot: batch.slot,
          lastTradeSlot: batch.slot,
        };
        curves.set(event.mint, view);
      }
      view.tradeEvents += 1;
      view.lastTradeSlot = batch.slot;
      if (reserveSol > view.peakReserveSol) view.peakReserveSol = reserveSol;
      if (price > 0) {
        view.fastEma += 0.17 * (price - view.fastEma);
        view.slowEma += 0.045 * (price - view.slowEma);
        if (price > view.peakPrice) view.peakPrice = price;
      }
      const sol = Number(BigInt(event.sol_amount)) / LAMPORTS;
      // Decay both flow horizons on every event of this curve, so a
      // burst of activity ages old flow out in event time, not wall time.
      view.fastBuyFlow *= 0.9;
      view.fastSellFlow *= 0.9;
      view.slowBuyFlow *= 0.985;
      view.slowSellFlow *= 0.985;
      if (event.is_buy) {
        view.fastBuyFlow += sol;
        view.slowBuyFlow += sol;
        view.buySolLifetime += sol;
        view.buyerTotals.set(event.user, (view.buyerTotals.get(event.user) ?? 0) + sol);
      } else {
        view.fastSellFlow += sol;
        view.slowSellFlow += sol;
        if (!view.seenSellers.has(event.user)) {
          view.seenSellers.add(event.user);
          view.sellerCount += 1;
        }
        if (reserveSol > 0 && sol >= WHALE_SELL_RESERVE_FRAC * reserveSol) {
          view.whaleLastSellSlot = batch.slot;
        }
        if (event.user === view.creator) {
          view.creatorSoldSol += sol;
          view.creatorLastSellSlot = batch.slot;
        }
      }
    }

    // Marked equity (cash plus positions at latest curve price) feeds
    // only the drawdown brake, so an approximation is fine here.
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      equity +=
        Number(holding.token_amount) *
        curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    if (equity > bestEquityLamports) bestEquityLamports = equity;
    const drawdown = bestEquityLamports > 0 ? 1 - equity / bestEquityLamports : 0;

    // ---- exits first, so a freed slot is visible to the entry pass ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const view = curves.get(mint);
      let tracked = positions.get(mint);
      if (tracked === undefined) {
        tracked = {
          entrySlot: batch.slot,
          peakValueLamports: 0,
          bankedAlready: false,
          creatorSoldAtEntry: view?.creatorSoldSol ?? 0,
        };
        positions.set(mint, tracked);
      }
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(holding.token_amount) * price;
      const cost = Number(holding.cost_lamports);
      if (cost <= 0 || value <= 0) continue;
      if (value > tracked.peakValueLamports) tracked.peakValueLamports = value;
      const ratio = value / cost;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const ageSlots = batch.slot - tracked.entrySlot;
      const creatorSoldSinceEntry =
        view !== undefined && view.creatorLastSellSlot >= tracked.entrySlot
          ? view.creatorSoldSol - tracked.creatorSoldAtEntry
          : 0;

      // First matching rule wins; the order runs from "thesis dead" to
      // "take some profit", so a banking rule never masks a stop.
      let sellShare = 0;
      if (ratio <= HARD_STOP) sellShare = 1;
      else if (reserveSol < RESERVE_GONE_SOL) sellShare = 1;
      else if (creatorSoldSinceEntry >= 0.3) sellShare = 1;
      else if (ratio >= TAKE_ALL_AT) sellShare = 1;
      else if (
        view !== undefined &&
        view.whaleLastSellSlot >= tracked.entrySlot &&
        batch.slot - view.whaleLastSellSlot <= 60 &&
        ratio < 1.2
      ) {
        sellShare = 1; // a whale just left; refuse to be exit liquidity
      } else if (
        tracked.peakValueLamports >= TRAIL_ARMS_AT * cost &&
        value <= TRAIL_GIVEBACK * tracked.peakValueLamports
      ) {
        sellShare = 1; // trailing give-back after a real gain
      } else if (
        view !== undefined &&
        buyShare(view.fastBuyFlow, view.fastSellFlow) <= FLOW_FLIP_SHARE &&
        ratio < 1.15 &&
        ageSlots > 250
      ) {
        sellShare = 1; // flow flipped to net selling against us
      } else if (
        view !== undefined &&
        view.peakReserveSol > 0 &&
        reserveSol < 0.5 * view.peakReserveSol &&
        ratio < 1.05 &&
        ageSlots > 250
      ) {
        sellShare = 1; // reserve draining: the crowd is walking away
      } else if (ageSlots >= LONGEST_HOLD_SLOTS && ratio < 1.3) sellShare = 1;
      else if (ageSlots >= DEAD_MONEY_SLOTS && ratio < 1.08) sellShare = 1;
      else if (!tracked.bankedAlready && ratio >= BANK_AT) sellShare = BANK_FRACTION;

      if (sellShare > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        const tokens =
          sellShare >= 1
            ? holding.token_amount
            : (holding.token_amount * BigInt(Math.round(sellShare * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          if (sellShare >= 1) positions.delete(mint);
          else tracked.bankedAlready = true;
        }
      }
    }
    // Drop bookkeeping for anything the harness has already closed.
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }

    // ---- guardrail pacing -------------------------------------------------
    // Distinct filled buys versus where the clock says we should be if
    // the twenty-coin guardrail is to be met comfortably. Thresholds
    // loosen in two steps only when genuinely behind pace, and stakes
    // shrink as they loosen: a coin bought to satisfy a guardrail should
    // be a small coin.
    const distinct = filledDistinct.size;
    const paceTarget = GUARDRAIL_DISTINCT * Math.min(elapsed / 0.8, 1);
    const behindPace = paceTarget - distinct;
    const loosen =
      elapsed > 0.72 && behindPace > 3 ? 2 : elapsed > 0.45 && behindPace > 2 ? 1 : 0;
    const guardrailUrgent = distinct < GUARDRAIL_DISTINCT && elapsed > ENTRIES_STOP_AT;

    const minBuyers = loosen === 2 ? 6 : loosen === 1 ? 9 : MIN_DISTINCT_BUYERS;
    const minTrades = loosen === 2 ? 9 : loosen === 1 ? 18 : MIN_TRADE_EVENTS;
    const reserveFloor = loosen === 2 ? 3.5 : loosen === 1 ? 6 : RESERVE_FLOOR_SOL;
    const rideFastFlow = loosen === 2 ? 0.53 : loosen === 1 ? 0.59 : RIDE_FAST_FLOW;
    const loosenStakeScale = loosen === 2 ? 0.45 : loosen === 1 ? 0.7 : 1;

    // Drawdown brake: half stakes past -18% from peak marked equity, no
    // new risk past -32% unless the guardrail still needs coins (the
    // 50% drawdown guardrail outranks any single trade).
    const drawdownScale = drawdown > 0.32 ? 0 : drawdown > 0.18 ? 0.5 : 1;

    // ---- entry pass -------------------------------------------------------
    // Sells sent in this same batch free their slot only once filled, so
    // they are not counted as free here: a buy must never assume a slot
    // that may not open.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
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
      entriesSent < MAX_TOTAL_ENTRIES &&
      (elapsed <= ENTRIES_STOP_AT || guardrailUrgent) &&
      (drawdownScale > 0 || (loosen === 2 && distinct < GUARDRAIL_DISTINCT));

    if (mayEnter) {
      for (const mint of touchedThisBatch) {
        // One attempt per coin, ever: re-entering a coin we already
        // traded adds fees without adding a distinct round trip.
        if (attempted.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const view = curves.get(mint);
        if (curve === undefined || view === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserveSol < reserveFloor || reserveSol > RESERVE_CEILING_SOL) continue;
        if (view.buyerTotals.size < minBuyers || view.tradeEvents < minTrades) continue;
        if (loosen === 0 && leadBuyerShare(view) > MAX_LEAD_BUYER_SHARE) continue;
        if (loosen < 2 && view.creatorSoldSol > CREATOR_SOLD_VETO_SOL) continue;
        if (view.slowEma <= 0 || view.peakPrice <= 0) continue;

        const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const trend = view.fastEma / view.slowEma;
        const peakFraction = price / view.peakPrice;
        const fastShare = buyShare(view.fastBuyFlow, view.fastSellFlow);
        const slowShare = buyShare(view.slowBuyFlow, view.slowSellFlow);

        const riding =
          fastShare >= rideFastFlow &&
          slowShare >= RIDE_SLOW_FLOW - loosen * 0.04 &&
          trend >= RIDE_TREND_MIN - loosen * 0.015 &&
          trend <= RIDE_TREND_MAX &&
          peakFraction >= RIDE_NEAR_PEAK - loosen * 0.04;
        const dipping =
          loosen === 0 &&
          fastShare >= DIP_FAST_FLOW &&
          fastShare >= slowShare + DIP_FLOW_LEAD &&
          trend >= DIP_TREND_MIN &&
          trend <= RIDE_TREND_MAX &&
          peakFraction >= DIP_PEAK_LOW &&
          peakFraction <= DIP_PEAK_HIGH;
        if (!riding && !dipping) continue;

        // Score blends the witnesses: flow conviction first, then how
        // wide the buyer crowd is, trend quality, reserve health, and a
        // small bonus for a pullback's cheaper entry price. A curve
        // whose reserve sits near its own peak is still being funded;
        // one far under it is being drained.
        const breadth = Math.min(view.buyerTotals.size, 45) / 45;
        const reserveHealth =
          view.peakReserveSol > 0 ? Math.min(reserveSol / view.peakReserveSol, 1) : 0.5;
        const score =
          2.2 * fastShare +
          0.9 * slowShare +
          0.8 * breadth +
          0.7 * Math.min(Math.max(trend - 1, 0), 0.35) +
          0.4 * reserveHealth +
          (dipping && !riding ? 0.12 : 0);

        // Stake scales with score, then the harness cap (1% of real
        // reserve) and a floor comfortably above the guardrail's
        // 0.01 SOL round-trip minimum have the final say.
        const targetSol =
          (STAKE_FLOOR_SOL +
            (STAKE_CEILING_SOL - STAKE_FLOOR_SOL) * clamp01((score - 1.6) / 1.6)) *
          loosenStakeScale *
          (drawdownScale === 0 ? 0.4 : drawdownScale);
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.round(targetSol * LAMPORTS));
        if (amount > cap) amount = cap;
        if (amount < LAMPORTS_PER_SOL / 50n) continue; // under 0.02 SOL: skip
        candidates.push({ mint, score, amount });
      }
    }

    // Best score first; mint address breaks ties so the reply is the
    // same regardless of map iteration order.
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let buysThisBatch = 0;
    for (const candidate of candidates) {
      if (slotsFree <= 0 || entriesSent >= MAX_TOTAL_ENTRIES) break;
      if (buysThisBatch >= MAX_BUYS_ONE_BATCH) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < candidate.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      attempted.add(candidate.mint);
      entriesSent += 1;
      buysThisBatch += 1;
      slotsFree -= 1;
      freeCash -= candidate.amount + txFee;
    }

    return orders;
  },
});
