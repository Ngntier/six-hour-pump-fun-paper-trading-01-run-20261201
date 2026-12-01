// Reserve-ladder early-surge scalp for the pump.fun replay (agent-fun/replay/v2).
//
// Own design, calibrated on the dev window (1,122 traded mints, 24h of chain data).
// What the data showed: most new coins pump briefly (median max gain ~1.15x from first
// trade) and then bleed, while a small tail completes the curve at ~14.7x; and a 2-slot
// fill latency plus ~2.5% round-trip fees punish any strategy that chases a surge after
// it has already moved. So this bot buys EARLY and SMALL, scaling in as a coin proves
// real demand, instead of chasing:
//
// Entry: a coin becomes a candidate when its real SOL reserve first crosses 0.2 SOL with
// buy-dominated flow over its last few trades. We then scale in with small rungs as the
// real reserve doubles (0.2, 0.5, 1, 2, 4, 8 SOL), never averaging down into a falling
// coin, at most 0.05 SOL per coin and 5 open positions. Buying most of the position near
// creation price (instead of after the +8-30% surge) is what keeps the average entry
// close to where the coin started.
//
// Exit: bank half at +10% over the average entry price (fees are ~2.5% a round trip, so
// a small, often-hit target beats a large, rarely-hit one), trail the rest (sell if it
// falls 20% off its peak once the peak is +15%), hard stop at -15%, a tight trailing
// exit of 8% off the peak since entry (cuts losers before the curve's real reserve
// collapses), and a stale exit if the coin has not moved after ~15 minutes of chain
// time. Sells are only sent when the curve's real SOL reserve can actually pay them
// (a sell whose payout exceeds the real reserve is rejected by the harness, and
// retrying it every batch floods the log and strands the position's slot).
//
// Determinism: every decision comes from the batch stream, iterating insertion-ordered
// maps only. No clock, no randomness, no environment reads, so two runs produce
// byte-identical action logs.

import type { Batch, Bot, BotState } from './vendor/agentfun-bot.ts';

export interface StrategyParams {
  /** Real-reserve thresholds (SOL) that unlock each buy rung. */
  rungRealSol: number[];
  /** SOL spent per rung. */
  rungSizeSol: number[];
  /** Price vs average entry that banks half the position. */
  takeProfit: number;
  /** Price vs average entry that exits everything. */
  stopLoss: number;
  /** Peak vs average entry that arms the trailing stop. */
  trailArm: number;
  /** Price vs peak that triggers the trailing exit. */
  trailDrop: number;
  /** Drop from the peak since entry that exits everything, even before take-profit
   * (cuts losers before the curve's real reserve collapses and the position becomes
   * unsellable). 0 disables. */
  entryTrail: number;
  /** Slots held before the stale exit fires (chain time, ~15 min). */
  staleSlots: number;
  /** Price vs average entry below which the stale exit fires. */
  staleGain: number;
  /** Trades in the buy-dominance window. */
  windowTrades: number;
  /** Buy SOL / sell SOL in the window needed to enter or add. */
  minBuyRatio: number;
  /** Minimum buys in the window needed to enter or add. */
  minWindowBuys: number;
  /** Price vs average entry a later rung needs (no averaging down). */
  addMinGain: number;
  /** Max slippage (bps) for buys and sells; wide so fills land promptly at slot+2. */
  slippageBps: number;
  maxPositions: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  rungRealSol: [0.2, 0.5, 1, 2, 4, 8],
  rungSizeSol: [0.002, 0.003, 0.005, 0.01, 0.015, 0.015],
  takeProfit: 1.1,
  stopLoss: 0.85,
  trailArm: 1.15,
  trailDrop: 0.8,
  entryTrail: 0.08,
  staleSlots: 4200,
  staleGain: 1.1,
  windowTrades: 10,
  minBuyRatio: 2,
  minWindowBuys: 3,
  addMinGain: 0.98,
  slippageBps: 3000,
  maxPositions: 5,
};

const LAMPORTS_PER_SOL = 1_000_000_000;

interface WindowTrade {
  buy: boolean;
  solLamports: number;
}

interface Coin {
  mint: string;
  /** Lamports per token at creation (or first sight). 0 until observed. */
  createPrice: number;
  complete: boolean;
  trades: number;
  window: WindowTrade[];
  windowBuyLamports: number;
  windowSellLamports: number;
  windowBuys: number;
  /** Lamports spent on filled buys. */
  entryCost: bigint;
  /** Tokens received from filled buys. */
  entryTokens: bigint;
  rungsFilled: number;
  /** A buy for the next rung is awaiting its fill. */
  rungOrdered: boolean;
  /** Peak price (lamports per token) since entry. */
  peak: number;
  /** Slot when the first rung filled (for the stale exit). */
  entrySlot: number;
  entrySeen: boolean;
  tpTaken: boolean;
  /** A sell is awaiting its fill; do not stack another sell on this coin. */
  sellPending: boolean;
  /** Position fully closed; never re-enter this coin. */
  exited: boolean;
}

interface PendingMeta {
  mint: string;
  kind: 'buy' | 'sell';
  rung: number;
  half: boolean;
}

export function createStrategy(p: StrategyParams): Bot {
  const coins = new Map<string, Coin>();
  const pending = new Map<string, PendingMeta>();

  function coinFor(mint: string): Coin {
    let coin = coins.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        createPrice: 0,
        complete: false,
        trades: 0,
        window: [],
        windowBuyLamports: 0,
        windowSellLamports: 0,
        windowBuys: 0,
        entryCost: 0n,
        entryTokens: 0n,
        rungsFilled: 0,
        rungOrdered: false,
        peak: 0,
        entrySlot: 0,
        entrySeen: false,
        tpTaken: false,
        sellPending: false,
        exited: false,
      };
      coins.set(mint, coin);
    }
    return coin;
  }

  function priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  function buyDominant(coin: Coin): boolean {
    if (coin.windowBuys < p.minWindowBuys) return false;
    if (coin.windowBuyLamports <= 0) return false;
    return coin.windowBuyLamports >= p.minBuyRatio * Math.max(coin.windowSellLamports, 1);
  }

  return {
    onBatch(state: BotState, batch: Batch) {
      const orders: {
        side: 'buy' | 'sell';
        client_id: string;
        mint: string;
        quote_lamports?: string;
        token_amount?: string;
        max_slippage_bps: number;
      }[] = [];

      // 1. Fold in the fills of orders we sent on earlier batches.
      for (const fill of batch.fills) {
        const meta = pending.get(fill.client_id);
        if (meta === undefined) continue;
        pending.delete(fill.client_id);
        const coin = coins.get(meta.mint);
        if (coin === undefined) continue;
        if (meta.kind === 'buy') {
          coin.rungOrdered = false;
          if (fill.status === 'filled') {
            coin.entryCost += BigInt(fill.quote_lamports);
            coin.entryTokens += BigInt(fill.token_amount);
            if (meta.rung + 1 > coin.rungsFilled) coin.rungsFilled = meta.rung + 1;
            if (!coin.entrySeen) {
              coin.entrySeen = true;
              coin.entrySlot = state.slot;
              coin.peak = priceOf(state, meta.mint);
            }
          }
        } else {
          coin.sellPending = false;
          if (fill.status === 'filled' && meta.half) coin.tpTaken = true;
        }
      }

      // 2. Mark coins whose position vanished (sold, completed, flattened) as exited.
      for (const coin of coins.values()) {
        if (coin.entrySeen && !coin.exited && !state.positions.has(coin.mint) && !coin.rungOrdered) {
          let buyPending = false;
          for (const meta of pending.values()) {
            if (meta.mint === coin.mint && meta.kind === 'buy') buyPending = true;
          }
          if (!buyPending) coin.exited = true;
        }
      }

      // 3. Fold in this batch's events: creation price, trade flow window, completion.
      const candidates: string[] = [];
      const candidateSeen = new Set<string>();
      for (const event of batch.events) {
        const coin = coinFor(event.mint);
        if (!candidateSeen.has(event.mint)) {
          candidateSeen.add(event.mint);
          candidates.push(event.mint);
        }
        if (event.event === 'CreateEvent') {
          if (coin.createPrice === 0) {
            const vt = Number(event.virtual_token_reserves);
            coin.createPrice = vt > 0 ? Number(event.virtual_sol_reserves) / vt : 0;
          }
        } else if (event.event === 'TradeEvent') {
          const vt = Number(event.virtual_token_reserves);
          const price = vt > 0 ? Number(event.virtual_sol_reserves) / vt : 0;
          if (coin.createPrice === 0 && price > 0) coin.createPrice = price;
          coin.trades += 1;
          const sol = Number(event.sol_amount);
          const trade: WindowTrade = { buy: event.is_buy, solLamports: sol };
          coin.window.push(trade);
          if (event.is_buy) {
            coin.windowBuyLamports += sol;
            coin.windowBuys += 1;
          } else {
            coin.windowSellLamports += sol;
          }
          while (coin.window.length > p.windowTrades) {
            const old = coin.window.shift();
            if (old !== undefined) {
              if (old.buy) {
                coin.windowBuyLamports -= old.solLamports;
                coin.windowBuys -= 1;
              } else {
                coin.windowSellLamports -= old.solLamports;
              }
            }
          }
        } else {
          coin.complete = true;
        }
      }

      const maxOrders = state.hello.caps.max_orders_per_batch;
      // state.pending only holds orders recorded by earlier batches: orders sent in
      // THIS batch are not in it yet, so count them locally or several rung-0 buys in
      // one batch all think a slot is free and all but one die at fill time with
      // max_open_positions (33k rejections in the first ladder grade).
      let newBuysThisBatch = 0;

      // 4. Exits first: take-profit half, hard stop, trailing stop, stale exit.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        const coin = coins.get(mint);
        if (coin === undefined || coin.sellPending || holding.token_amount === 0n) continue;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        let avg = 0;
        if (coin.entrySeen && coin.entryTokens > 0n) {
          avg = Number(coin.entryCost) / Number(coin.entryTokens);
        } else if (holding.cost_lamports !== '0' && holding.token_amount !== '0') {
          avg = Number(holding.cost_lamports) / Number(holding.token_amount);
        }
        if (avg <= 0) continue;
        if (coin.entrySeen && price > coin.peak) coin.peak = price;
        const tokens = BigInt(holding.token_amount);
        let sellTokens = 0n;
        if (!coin.tpTaken && price >= p.takeProfit * avg) {
          sellTokens = tokens / 2n;
          if (sellTokens > 0n) coin.tpTaken = true;
        } else if (price <= p.stopLoss * avg) {
          sellTokens = tokens;
        } else if (
          p.entryTrail > 0 &&
          coin.entrySeen &&
          coin.peak > 0 &&
          price <= (1 - p.entryTrail) * coin.peak
        ) {
          sellTokens = tokens;
        } else if (
          coin.tpTaken &&
          coin.peak >= p.trailArm * avg &&
          price <= p.trailDrop * coin.peak
        ) {
          sellTokens = tokens;
        } else if (
          coin.entrySeen &&
          state.slot - coin.entrySlot >= p.staleSlots &&
          price < p.staleGain * avg
        ) {
          sellTokens = tokens;
        }
        if (sellTokens > 0n) {
          // Sell-side size cap (harness: a sell whose SOL out exceeds the curve's real
          // SOL reserve is rejected max_order_size). Dead coins crash their real reserve
          // below the position's value, so an infeasible sell would be rejected and
          // retried every batch forever (33k rejections in the first ladder grade):
          // only send the sell when the curve can actually pay it, and wait out the
          // rest. The position stays held (and keeps its slot) until the curve recovers
          // or the harness flattens it at the end.
          const curve = state.curves.get(mint);
          const rq = curve === undefined ? 0n : curve.real_quote_reserves;
          const proceedsEst = BigInt(Math.floor(Number(sellTokens) * price));
          // Margin 0.98: the true payout q = t*vq/(vt+t) is slightly below this
          // estimate, so proceedsEst <= 0.98*rq guarantees q < rq and the fill lands.
          if (proceedsEst > (rq * 49n) / 50n) continue;
          const id = state.clientId();
          pending.set(id, { mint, kind: 'sell', rung: -1, half: sellTokens < tokens });
          coin.sellPending = true;
          orders.push({
            side: 'sell',
            client_id: id,
            mint,
            token_amount: sellTokens.toString(),
            max_slippage_bps: p.slippageBps,
          });
        }
      }

      // 5. Entries: one ladder rung per candidate coin per batch, as its real reserve grows.
      for (const mint of candidates) {
        if (orders.length >= maxOrders) break;
        const coin = coins.get(mint);
        if (coin === undefined || coin.exited || coin.complete || coin.rungOrdered) continue;
        if (coin.rungsFilled >= p.rungRealSol.length) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const rung = coin.rungsFilled;
        if (realSol < p.rungRealSol[rung]) continue;
        if (coin.createPrice <= 0) continue;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        if (!buyDominant(coin)) continue;
        if (rung === 0) {
          if (state.committedPositionCount() + newBuysThisBatch >= p.maxPositions) continue;
        } else {
          if (!state.positions.has(mint)) continue;
          if (coin.entryTokens === 0n) continue;
          const avg = Number(coin.entryCost) / Number(coin.entryTokens);
          if (avg > 0 && price < p.addMinGain * avg) continue;
        }
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let size = BigInt(Math.round(p.rungSizeSol[rung] * LAMPORTS_PER_SOL));
        if (size > cap) size = cap;
        if (size <= 0n) continue;
        const txFee = state.txFeeLamports();
        if (state.freeCashLamports() < size + txFee) continue;
        const id = state.clientId();
        pending.set(id, { mint, kind: 'buy', rung, half: false });
        coin.rungOrdered = true;
        if (rung === 0) newBuysThisBatch += 1;
        orders.push({
          side: 'buy',
          client_id: id,
          mint,
          quote_lamports: size.toString(),
          max_slippage_bps: p.slippageBps,
        });
      }

      return orders;
    },
  };
}
